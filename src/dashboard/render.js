import { clip, displayWidth, fit, wrap } from './text.js';

const STATUS = {
  launched: '啟動中',
  running: '執行中',
  waiting_background: '等背景',
  needs_user_action: '待確認',
  waiting_for_workspace_trust: '待信任',
  completed: '完成',
  failed: '失敗',
};
const LIVE = { busy: '忙碌', idle: '閒置', waiting: '等待' };
const ROLE = { user: '使用者', assistant: '助理', tool: '工具' };
const LIST_KEYS = '↑↓ 選擇  Enter 跟看  o 接手  O 強制接手  a 切換專案範圍  r 刷新  q 離開';
const FOLLOW_KEYS = 'Esc 返回  o 接手  O 強制接手';

export const formatAge = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
};

const row = (selected, columns, width) => {
  const fixed = `${selected ? '>' : ' '} ${fit(columns.provider, 6)} ${fit(columns.status, 6)} ${fit(columns.age, 4)} `;
  return clip(fixed + fit(columns.title, Math.max(0, width - displayWidth(fixed))), width);
};

const taskLine = (task, selected, { width, now }) => row(selected, {
  provider: task.provider,
  status: task.stale ? '逾時' : (STATUS[task.status] ?? task.status),
  age: formatAge(now - Date.parse(task.updatedAt)),
  title: `${task.executionMode === 'managed' ? '[背景] ' : ''}${task.title}${task.error ? ` — ${task.error}` : ''}`,
}, width);

const sessionLine = (session, selected, { width, now }) => row(selected, {
  provider: session.source,
  status: LIVE[session.live] ?? '近期',
  age: formatAge(now - Date.parse(session.updatedAt)),
  title: session.title,
}, width);

const header = (snapshot, width) => {
  const count = (test) => snapshot.tasks.filter(test).length;
  const scope = snapshot.all ? '所有專案' : '目前專案';
  return clip(`session-bridge  執行中 ${count((t) => t.active)} · 待確認 ${count((t) => t.attention)} · 其他 session ${snapshot.sessions.length}  [${scope}]`, width);
};

const bodyLines = (snapshot, selected, options) => {
  const lines = [{ text: fit(`任務（${snapshot.tasks.length}）`, options.width) }];
  snapshot.tasks.forEach((task, index) => lines.push({ text: taskLine(task, index === selected, options), index }));
  if (snapshot.tasks.length === 0) lines.push({ text: fit('  （沒有任務）', options.width) });
  lines.push({ text: fit(`其他近期 session（${snapshot.sessions.length}）`, options.width) });
  snapshot.sessions.forEach((session, offset) => {
    const index = snapshot.tasks.length + offset;
    lines.push({ text: sessionLine(session, index === selected, options), index });
  });
  if (snapshot.sessions.length === 0) lines.push({ text: fit('  （近 30 分鐘沒有其他 session 活動）', options.width) });
  return lines;
};

// 列表比畫面長時捲動，讓選取列保持可見
const visible = (lines, selected, room) => {
  const at = Math.max(0, lines.findIndex((line) => line.index === selected));
  const start = Math.min(Math.max(0, at - room + 1), Math.max(0, lines.length - room));
  return lines.slice(start, start + room).map((line) => line.text);
};

/** 列表畫面：標題、任務、其他 session、訊息與按鍵說明，每行剛好 width 格 */
export const renderList = (snapshot, state, { width, height, now = Date.now() }) => {
  const notes = [state.message, snapshot.warning].filter(Boolean).map((note) => fit(note, width));
  const footer = [...notes, clip(LIST_KEYS, width)];
  const room = Math.max(1, height - 2 - footer.length);
  const body = visible(bodyLines(snapshot, state.selected, { width, now }), state.selected, room);
  return [header(snapshot, width), '-'.repeat(width), ...body, ...footer].slice(0, height);
};

/** 跟看畫面：只顯示放得下的最新幾則對話 */
export const renderFollow = (target, entries, { width, height, message }) => {
  const footer = [...(message ? [fit(message, width)] : []), clip(FOLLOW_KEYS, width)];
  const room = Math.max(1, height - 2 - footer.length);
  const lines = [];
  for (const entry of [...entries].reverse()) {
    // 只取畫面放得下的尾段，超長訊息不會整段折行
    const text = String(entry.text ?? '').slice(-room * width * 2);
    const block = wrap(`[${ROLE[entry.role] ?? entry.role}] ${text}`, width).slice(-(room - lines.length));
    lines.unshift(...block);
    if (lines.length >= room) break;
  }
  const body = lines.length ? lines.slice(-room).map((line) => clip(line, width)) : [fit('（還沒有對話內容）', width)];
  const title = clip(`跟看 ${target.provider} ${String(target.id).slice(0, 8)}  ${target.title ?? ''}`, width);
  return [title, '-'.repeat(width), ...body, ...footer].slice(0, height);
};
