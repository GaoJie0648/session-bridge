import { fileURLToPath } from 'node:url';

import { maybeAutoPrune } from './cleanup.js';
import { STATES, newMessageId } from './mailbox.js';
import { logError, truncate } from './util.js';

const cliScriptPath = fileURLToPath(new URL('./cli.js', import.meta.url)).replaceAll('\\', '/');

// 訊息可能成為 CLI 參數，保留安全上限
const TEXT_MAX = 8000;
const PAIR_LIMIT = 30;
const RECIPIENT_LIMIT = 60;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const DONE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const NO_TEXT_REPLY = '（對方的回合已結束，但沒有文字回覆。）';
const MARKER = /\[session-bridge:(\d+-[0-9a-f]{8})\]/g;
// Stop hook 有執行時限（agy 30 秒），回覆先存進 pending，收件端忙碌時不久等
const AUTO_LOCK_WAIT_MS = 5000;
const STOP_LOCK_WAIT_MS = 10_000;
const KNOWN_DELIVERY = new Set(['delivered', 'uncertain']);

const same = (a, b) => a.source === b.source && a.id.toLowerCase() === b.id.toLowerCase();
const nameOf = ({ source, id }) => `${source} ${id}`;
const addressOf = ({ source, id }) => ({ source, id });

// 本文若夾帶標記，收件端的 hook 會誤把別則訊息標成處理中
const defuse = (text) => text.replaceAll('[session-bridge:', '[session-bridge\u200b:');

// 舊版寄出的訊息沒有 expectsReply 欄位，視為要回覆
const wantsReply = ({ auto, expectsReply }) => !auto && expectsReply !== false;

export const verifyHint = (from) =>
  `如需核對交辦是否出自使用者本人，可呼叫 session-bridge 的 read_session(source="${from.source}", id="${from.id}", roles=["user"]) 查看原話。`;

const footerOf = (message) => {
  const { from, to } = message;
  const replyWith = `send_message：from_source=${to.source}、from_id=${to.id}、to_source=${from.source}、to_id=${from.id}`;
  if (message.auto) {
    return '（這是對方回合結束時自動轉寄的最後回覆，不需要回覆；要接著交辦再用 send_message。）';
  }
  if (!wantsReply(message)) {
    return `（${verifyHint(from)}不需要回覆，你這回合的回覆也不會轉寄給對方；有事要告訴對方再用 session-bridge 的 ${replyWith}。）`;
  }
  return `（${verifyHint(from)}要回覆請用 session-bridge 的 ${replyWith}；若沒有另外回覆，你這回合結束時的最後回覆會自動轉寄給對方。）`;
};

export const renderMessage = (message) => {
  const cwdPart = message.fromCwd ? `（cwd=${message.fromCwd}）` : '';
  return [
    `[session-bridge:${message.id}] 來自 ${nameOf(message.from)} 的協作訊息${cwdPart}：`,
    '',
    defuse(message.text),
    '',
    footerOf(message),
  ].join('\n');
};

/**
 * @param {{
 *   mailbox: ReturnType<typeof import('./mailbox.js').createMailbox>,
 *   registry?: ReturnType<typeof import('./providers/registry.js').createRegistry>,
 *   deliverToCodex?: (threadId: string, text: string) => Promise<void>,
 *   findSession?: (source: string, id: string) => Promise<{ source: string, id: string, cwd?: string }>,
 *   pairLimit?: number,
 *   recipientLimit?: number,
 *   autoLockWaitMs?: number,
 * }} config
 */
export const createMessaging = ({
  mailbox,
  registry,
  deliverToCodex,
  findSession,
  pairLimit = PAIR_LIMIT,
  recipientLimit = RECIPIENT_LIMIT,
  autoLockWaitMs = AUTO_LOCK_WAIT_MS,
}) => {
  const deliverOf = (source) => {
    if (registry?.has(source)) return registry.get(source).deliverMessage ?? null;
    if (source === 'codex' && deliverToCodex) return deliverToCodex;
    return null;
  };

  const received = async (address, since) =>
    (await Promise.all(STATES.map((state) => mailbox.list(address, state, since)))).flat();

  const assertWithinLimits = async (sender, recipient) => {
    const since = Date.now() - RATE_WINDOW_MS;
    const [toRecipient, toSender] = await Promise.all([received(recipient, since), received(sender, since)]);
    const exchanged =
      toRecipient.filter((message) => same(message.from, sender)).length +
      toSender.filter((message) => same(message.from, recipient)).length;
    if (exchanged >= pairLimit) {
      throw new Error(`這兩個 session 一小時內已互傳 ${pairLimit} 則訊息，達到上限；請向使用者回報，由使用者決定是否繼續。`);
    }
    if (toRecipient.length >= recipientLimit) {
      throw new Error(`${nameOf(recipient)} 一小時內已收到 ${recipientLimit} 則訊息，達到上限；請向使用者回報，由使用者決定是否繼續。`);
    }
  };

  const moveAll = async (address, messages, from, toOf) => {
    const results = await Promise.allSettled(
      messages.map((message) => mailbox.move(address, message.id, from, toOf(message))),
    );
    results.filter((result) => result.status === 'rejected').forEach((result) => logError(result.reason));
    return messages.filter((_, index) => results[index].status === 'fulfilled' && results[index].value);
  };

  // 先記下投遞結果再搬檔：搬檔失敗只影響本機狀態，下次重送前直接補搬，不會再送一次
  const settle = async ({ to, id }, delivery) => {
    await mailbox.noteDelivery(to, id, delivery);
    try {
      await mailbox.move(to, id, 'pending', 'done');
      if (delivery === 'uncertain') await mailbox.mark(to, id, 'done', { delivery });
      await mailbox.clearDelivery(to, id);
    } catch (error) {
      logError(error);
    }
  };

  // 搬檔後中斷留下的紀錄：補寫不確定狀態再清掉，讓狀態查詢與清理都正確
  const sweepOrphans = async (to) => {
    for (const { id, delivery } of await mailbox.orphanDeliveries(to)) {
      try {
        if (delivery === 'uncertain' && (await mailbox.find(to, id))?.state === 'done') {
          await mailbox.mark(to, id, 'done', { delivery });
        }
        await mailbox.clearDelivery(to, id);
      } catch (error) {
        logError(error);
      }
    }
  };

  // 只有明確失敗才留在 pending；結果不確定時寧可不重送，避免對方收到兩次
  const attempt = async (deliver, message) => {
    const noted = await mailbox.deliveryOf(message.to, message.id);
    if (noted !== null) {
      // 上次投遞到一半程序就結束了（或紀錄無法辨識），對方可能已經收到
      await settle(message, KNOWN_DELIVERY.has(noted) ? noted : 'uncertain');
      return true;
    }
    await mailbox.noteDelivery(message.to, message.id, 'delivering');
    try {
      await deliver(message.to.id, renderMessage(message));
    } catch (error) {
      logError(error);
      if (!error.uncertain) {
        await mailbox.clearDelivery(message.to, message.id);
        return false;
      }
      await settle(message, 'uncertain');
      return true;
    }
    await settle(message, 'delivered');
    return true;
  };

  /** 依寄出順序重送，遇到失敗就停；每送完一則重新列出，等鎖期間新存入的回覆也會一起送 */
  const deliverPending = async (to, deliver, seen = new Set()) => {
    const next = (await mailbox.list(to, 'pending')).find((message) => !seen.has(message.id));
    if (!next) {
      await sweepOrphans(to);
      return true;
    }
    if (!(await attempt(deliver, next))) return false;
    return deliverPending(to, deliver, new Set([...seen, next.id]));
  };

  // 結果不確定時保留訊息並標記，讓狀態查詢如實回報；明確失敗才撤回；清理失敗不能蓋掉原本的錯誤
  const abandonSend = async (message, settled, error) => {
    const state = settled ? 'done' : 'new';
    if (error.uncertain) {
      await mailbox.mark(message.to, message.id, state, { delivery: 'uncertain' }).catch(logError);
    } else if (!settled) {
      await mailbox.move(message.to, message.id, 'new', 'done').catch(logError);
    }
  };

  // 回覆先存進 pending；收件端忙碌時留給持鎖者或下一次寄信重送，不讓 Stop hook 卡到被終止
  const postAuto = async (draft, deliver) => {
    const message = await mailbox.add(draft, 'pending');
    await mailbox.withLock(draft.to, 'deliver', () => deliverPending(draft.to, deliver), { timeoutMs: autoLockWaitMs })
      .catch(logError);
    return message;
  };

  const postDirect = async (draft, deliver) => {
    const flushed = await deliverPending(draft.to, deliver);
    if (!flushed) {
      throw new Error(`${nameOf(draft.to)} 的佇列目前無法接收，先前的自動回覆尚未送出；請稍後再寄。`);
    }
    const settled = !wantsReply(draft);
    const message = await mailbox.add(draft, settled ? 'done' : 'new');
    try {
      await deliver(message.to.id, renderMessage(message));
    } catch (error) {
      await abandonSend(message, settled, error);
      throw error;
    }
    return message;
  };

  // 直接投遞的收件端跨程序排隊，避免兩個程序同時送出同一則待重送回覆或打亂順序
  const post = (draft) => {
    const deliver = deliverOf(draft.to.source);
    if (!deliver) return mailbox.add(draft, 'new');
    if (draft.auto) return postAuto(draft, deliver);
    return mailbox.withLock(draft.to, 'deliver', () => postDirect(draft, deliver));
  };

  const send = async ({ from, to, text, expectsReply }) => {
    if (same(from, to)) throw new Error('不能傳訊息給自己。');
    if (text.length > TEXT_MAX) {
      throw new Error(`訊息過長（${text.length} 字），上限 ${TEXT_MAX} 字；較長的內容請寫入檔案後傳路徑。`);
    }
    const senderSession = await findSession(from.source, from.id);
    const recipientSession = await findSession(to.source, to.id);
    const sender = addressOf(senderSession);
    const recipient = addressOf(recipientSession);
    await assertWithinLimits(sender, recipient);
    const answered = (await mailbox.list(sender, 'active')).filter((incoming) => same(incoming.from, recipient));
    const message = await post({
      from: sender,
      to: recipient,
      fromCwd: senderSession.cwd,
      text,
      expectsReply: expectsReply ?? answered.length === 0,
    });
    await moveAll(sender, answered, 'active', () => 'done');
    // 訊息已送出，之後的清理失敗不能讓呼叫端以為沒送到而重送
    await mailbox.prune(recipient, Date.now() - DONE_RETENTION_MS).catch(logError);
    if (mailbox.root) await maybeAutoPrune(mailbox.root);

    const hasDirectDelivery = Boolean(deliverOf(recipient.source));
    const delivery = hasDirectDelivery
      ? '已排入對方的佇列：對方閒置時會立刻開始處理，忙碌時會在目前回合結束後處理；若對方的 session 沒有開著，要等它下次開啟。'
      : '已送入對方的信箱：若對方已設定自動收信 hook 會於回合結束時收到，否則可呼叫 check_inbox 讀取。';
    const senderProvider = registry?.has(sender.source) ? registry.get(sender.source) : null;
    const senderNeedsWaitHint = Boolean(
      message.expectsReply && senderProvider && !senderProvider.deliverMessage && !senderProvider.supportsInboxWaiter,
    );
    const followUp = message.expectsReply
      ? senderNeedsWaitHint
        ? `對方回覆後會送入你的信箱（回合結束或下次呼叫時由 hook 自動帶入）；若希望閒置時自動喚醒收信，可在背景執行：node "${cliScriptPath}" wait ${sender.source} ${sender.id}`
        : '對方的回覆會自動送回這個 session，不需要輪詢。'
      : '這則不要求回覆，對方不會回報；需要對方回答時請加上 expects_reply=true。';
    const statusHint = `想確認對方是否已讀取，可呼叫 get_message_status(to_source="${recipient.source}", to_id="${recipient.id}", message_id="${message.id}")。`;
    return `已送出 ${message.id} 給 ${nameOf(recipient)}。${delivery}${followUp}${statusHint}`;
  };

  const takeNew = async (address) => {
    const fresh = await mailbox.list(address, 'new');
    const taken = await moveAll(address, fresh, 'new', (message) => (wantsReply(message) ? 'active' : 'done'));
    return taken.map(renderMessage);
  };

  const onPromptSubmit = async ({ source, id, prompt }) => {
    const self = { source, id };
    const wanted = [...String(prompt ?? '').matchAll(MARKER)].map((match) => ({ id: match[1] }));
    await moveAll(self, wanted, 'new', () => 'active');
  };

  // 回覆 id 先寫進原請求：hook 在結案前被終止時，下一次 Stop 沿用同一封回覆，不會另寄一封
  // 原請求連到的回覆是否已存在；讀不到（權限等錯誤）時回傳 null，代表無法確認
  const replyState = async (to, message) => {
    if (!message.replyId) return 'open';
    try {
      return (await mailbox.find(to, message.replyId)) ? 'linked' : 'open';
    } catch (error) {
      logError(error);
      return null;
    }
  };

  // 只結案回覆已存在的請求；之後才進來的請求另外回覆。回傳這次可以結案的請求，失敗時不丟出
  const answer = async (self, { to, requests }, text) => {
    const states = await Promise.all(requests.map((message) => replyState(to, message)));
    const answered = requests.filter((_, index) => states[index] === 'linked');
    const open = requests.filter((_, index) => states[index] === 'open');
    // 有回覆狀態無法確認時先不發布，以免用同一個 id 再送一次；這些請求維持處理中
    if (open.length === 0 || states.includes(null)) return answered;
    const replyId = open.find((message) => message.replyId)?.replyId ?? newMessageId();
    try {
      const unlinked = open.filter((message) => message.replyId !== replyId);
      await Promise.all(unlinked.map((message) => mailbox.mark(self, message.id, 'active', { replyId })));
      await post({ id: replyId, from: self, to, text, auto: true });
      return requests;
    } catch (error) {
      logError(error);
      return answered;
    }
  };

  // 同一個 session 重疊的 Stop hook 依序處理，後到的看到已結案就不會再寄一封
  const onStop = ({ source, id, lastMessage }) => mailbox.withLock({ source, id }, 'stop', async () => {
    const self = { source, id };
    const active = await mailbox.list(self, 'active');
    const groups = active
      .map((message) => message.from)
      .filter((from, index, all) => all.findIndex((other) => same(other, from)) === index)
      .map((to) => ({ to, requests: active.filter((message) => same(message.from, to)) }));
    const text = truncate(lastMessage || NO_TEXT_REPLY, TEXT_MAX);
    // 回覆存不下來的請求維持處理中，下一回合結束時再回報
    const closable = await Promise.all(groups.map((group) => answer(self, group, text)));
    await moveAll(self, closable.flat(), 'active', () => 'done');
    return groups.filter((_, index) => closable[index].length > 0).map((group) => group.to);
  }, { timeoutMs: STOP_LOCK_WAIT_MS });

  return { send, post, takeNew, onPromptSubmit, onStop };
};
