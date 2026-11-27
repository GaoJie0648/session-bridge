import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { defaultHome } from './config.js';
import { retryBusy, withFileLock } from './file-lock.js';
import { SAFE_SESSION_ID, parseJson } from './util.js';

// pending：對方佇列暫時收不到的自動回覆，下次寄信給同一 session 時先重送
export const STATES = ['new', 'pending', 'active', 'done'];
const PROVIDER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const MESSAGE_ID =/^\d+-[0-9a-f]{8}$/;

export const defaultMailboxRoot = defaultHome;

// 位址會組成目錄名稱，必須先擋掉不合法的 source 或 session id
const boxName = ({ source, id }) => {
  if (!PROVIDER_NAME.test(String(source ?? '')) || !SAFE_SESSION_ID.test(String(id ?? ''))) {
    throw new Error(`不是有效的 session 位址：${source} ${id}`);
  }
  return `${source}-${id.toLowerCase()}`;
};

const fileName = (messageId) => {
  if (!MESSAGE_ID.test(messageId)) throw new Error(`不是有效的訊息 id：${messageId}`);
  return `${messageId}.json`;
};

const ifMissing = (fallback) => (error) => {
  if (error.code === 'ENOENT') return fallback;
  throw error;
};

const sentAtOf = (name) => Number(name.split('-')[0]);

export const newMessageId = () => `${Date.now()}-${randomUUID().slice(0, 8)}`;

/**
 * 每個 session 一個信箱目錄，訊息依狀態放在 new / active / done 子目錄，以改名搬移確保只被取走一次
 * @param {string} root
 */
export const createMailbox = (root = defaultMailboxRoot()) => {
  const boxDir = (address) => path.join(root, boxName(address));
  const stateDir = (address, state) => path.join(boxDir(address), state);
  const waiterFile = (address) => path.join(boxDir(address), 'waiter');

  const namesIn = async (dir) => (await fs.readdir(dir).catch(ifMissing([]))).filter((name) => name.endsWith('.json'));

  const list = async (address, state, since = 0) => {
    const dir = stateDir(address, state);
    const wanted = (await namesIn(dir)).filter((name) => sentAtOf(name) >= since).toSorted();
    const contents = await Promise.all(wanted.map((name) => fs.readFile(path.join(dir, name), 'utf8').catch(ifMissing(''))));
    return contents.map(parseJson).filter(Boolean);
  };

  const add = async ({ id = newMessageId(), from, to, text, auto = false, expectsReply = !auto, fromCwd }, state = 'new') => {
    const now = Date.now();
    const message = {
      id,
      from,
      to,
      text,
      auto,
      expectsReply,
      ...(fromCwd ? { fromCwd } : {}),
      sentAt: new Date(now).toISOString(),
    };
    const dir = stateDir(to, state);
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, fileName(message.id));
    await fs.writeFile(`${file}.tmp`, JSON.stringify(message));
    await fs.rename(`${file}.tmp`, file);
    return message;
  };

  /** @returns {Promise<boolean>} 訊息已被別人搬走時回傳 false */
  const move = async (address, messageId, from, to) => {
    await fs.mkdir(stateDir(address, to), { recursive: true });
    const name = fileName(messageId);
    return retryBusy(() => fs.rename(path.join(stateDir(address, from), name), path.join(stateDir(address, to), name)))
      .then(() => true, ifMissing(false));
  };

  /** 以新內容取代同狀態下的訊息檔（寫暫存檔再改名，避免讀到一半的內容） */
  const mark = async (address, messageId, state, patch) => {
    const file = path.join(stateDir(address, state), fileName(messageId));
    const message = parseJson(await fs.readFile(file, 'utf8'));
    if (!message) throw new Error(`訊息檔已損毀：${messageId}`);
    await fs.writeFile(`${file}.tmp`, JSON.stringify({ ...message, ...patch }));
    await retryBusy(() => fs.rename(`${file}.tmp`, file));
  };

  // 投遞結果另存一個小檔（不經改名），本機搬檔失敗時下次能看出已經送過
  const deliveryFile = (address, messageId) => path.join(stateDir(address, 'pending'), `${fileName(messageId)}.delivered`);
  // 以暫存檔加改名更新，避免改寫到一半中斷而留下空紀錄
  const noteDelivery = async (address, messageId, delivery) => {
    const file = deliveryFile(address, messageId);
    const temporary = `${file}.${randomUUID()}.tmp`;
    await fs.writeFile(temporary, delivery);
    await retryBusy(() => fs.rename(temporary, file));
  };
  const deliveryOf = (address, messageId) => fs.readFile(deliveryFile(address, messageId), 'utf8').catch(ifMissing(null));
  const clearDelivery = (address, messageId) => retryBusy(() => fs.unlink(deliveryFile(address, messageId)))
    .catch(ifMissing(undefined));

  /** 訊息已不在 pending 卻還留著的投遞紀錄（搬檔後、清除紀錄前中斷），回傳 { id, delivery } */
  const orphanDeliveries = async (address) => {
    const dir = stateDir(address, 'pending');
    const names = await fs.readdir(dir).catch(ifMissing([]));
    const orphans = names.filter((name) => name.endsWith('.json.delivered') && !names.includes(name.slice(0, -'.delivered'.length)));
    return Promise.all(orphans.map(async (name) => ({
      id: name.slice(0, -'.json.delivered'.length),
      delivery: await fs.readFile(path.join(dir, name), 'utf8').catch(ifMissing(null)),
    })));
  };

  /** 同一個信箱的同一類工作跨程序依序執行，kind 只用固定字串 */
  const withLock = (address, kind, action, options) =>
    withFileLock(path.join(boxDir(address), `${kind}.lock`), action, options);

  /** 刪除早於 before（毫秒時間戳）的已完成訊息 */
  const prune = async (address, before) => {
    const dir = stateDir(address, 'done');
    const expired = (await namesIn(dir)).filter((name) => sentAtOf(name) < before);
    await Promise.all(expired.map((name) => fs.unlink(path.join(dir, name)).catch(ifMissing(undefined))));
  };

  const claimWaiter = async (address) => {
    const token = randomUUID();
    await fs.mkdir(boxDir(address), { recursive: true });
    await fs.writeFile(waiterFile(address), token);
    return token;
  };

  const waiterToken = (address) => fs.readFile(waiterFile(address), 'utf8').catch(ifMissing(''));

  /** @returns {Promise<{ state: string, message: object } | null>} */
  const find = async (address, messageId) => {
    const name = fileName(messageId);
    for (const state of STATES) {
      const raw = await fs.readFile(path.join(stateDir(address, state), name), 'utf8').catch(ifMissing(null));
      const message = raw && parseJson(raw);
      if (message) return { state, message };
    }
    return null;
  };

  return {
    root, list, add, move, mark, prune, find, claimWaiter, waiterToken, withLock,
    noteDelivery, deliveryOf, clearDelivery, orphanDeliveries,
    newDir: (address) => stateDir(address, 'new'),
  };
};
