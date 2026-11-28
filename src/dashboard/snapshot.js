import { currentTaskState } from '../tasks.js';
import { isWithin, logError } from '../util.js';

const NEEDS_USER = new Set(['needs_user_action', 'waiting_for_workspace_trust']);
const ACTIVE = new Set(['launched', 'running', 'waiting_background']);
const RECENT_MS = 30 * 60 * 1000;
// 超過一天沒有任何更新的執行中或待確認任務，多半是 hook 沒回報或已被放棄
const STALE_MS = 24 * 60 * 60 * 1000;
const FINISHED_LIMIT = 8;

const firstLine = (text) => String(text ?? '').split(/\r?\n/).find((line) => line.trim()) ?? '';

const toTaskRow = (task, now) => {
  const age = now - Date.parse(task.updatedAt);
  const pending = NEEDS_USER.has(task.status) || ACTIVE.has(task.status);
  const fresh = age < STALE_MS;
  return {
    kind: 'task',
    id: task.id,
    provider: task.provider,
    status: task.status,
    executionMode: task.executionMode ?? 'terminal',
    attention: fresh && (NEEDS_USER.has(task.status) || (task.status === 'failed' && (age < RECENT_MS || task.workerDied))),
    active: fresh && ACTIVE.has(task.status),
    stale: pending && !fresh,
    title: firstLine(task.prompt),
    sessionId: task.sessions?.[task.provider] ?? null,
    cwd: task.cwd,
    model: task.model ?? null,
    effort: task.effort ?? null,
    error: task.error ?? null,
    updatedAt: task.updatedAt,
  };
};

const newestFirst = (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt);

const orderTasks = (rows, finishedLimit) => {
  const attention = rows.filter((row) => row.attention);
  const active = rows.filter((row) => !row.attention && row.active);
  const finished = rows.filter((row) => !row.attention && !row.active).slice(0, finishedLimit);
  return [...attention, ...active, ...finished];
};

const liveStatuses = async (registry) => {
  const lists = await Promise.all(registry.names.map(async (name) => {
    const live = registry.get(name).liveSessions;
    if (!live) return [];
    return (await live().catch((error) => { logError(error); return []; }))
      .map((item) => [`${name}:${String(item.id).toLowerCase()}`, item.status]);
  }));
  return new Map(lists.flat());
};

const toSessionRow = (session, live) => ({
  kind: 'session',
  id: session.id,
  provider: session.source,
  source: session.source,
  title: session.title,
  cwd: session.cwd,
  file: session.file,
  live: live.get(`${session.source}:${session.id.toLowerCase()}`) ?? null,
  updatedAt: session.updatedAt,
});

const recentSessions = async ({ registry, listRecent, since, owned, inScope }) => {
  const [sessions, live] = await Promise.all([listRecent({ since }), liveStatuses(registry)]);
  return sessions
    .filter((session) => !owned.has(`${session.source}:${session.id.toLowerCase()}`) && inScope(session.cwd))
    .map((session) => toSessionRow(session, live))
    .sort(newestFirst);
};

/**
 * 收集儀表板一次刷新所需的資料：派發的任務與近期有活動、不屬於任務的 session
 * @param {{ store: object, registry: object, listRecent: (options: { since: number }) => Promise<object[]>,
 *   cwd: string, all?: boolean, now?: number, finishedLimit?: number }} options
 */
export const collectSnapshot = async ({
  store, registry, listRecent, cwd, all = false, now = Date.now(), finishedLimit = FINISHED_LIMIT,
}) => {
  const inScope = (dir) => all || isWithin(dir, cwd);
  // 背景程序死掉是現在才推導出來的，任務的更新時間仍是舊的，另外標記以免被當成早已結束
  const tasks = (await store.list()).map((raw) => {
    const task = currentTaskState(raw);
    return task.status === raw.status ? task : { ...task, workerDied: true };
  });
  const owned = new Set(tasks.flatMap((task) => Object.entries(task.sessions ?? {})
    .map(([source, id]) => `${source}:${String(id).toLowerCase()}`)));
  const rows = tasks.filter((task) => inScope(task.cwd)).map((task) => toTaskRow(task, now)).sort(newestFirst);
  const base = { generatedAt: now, all, tasks: orderTasks(rows, finishedLimit) };
  try {
    return { ...base, sessions: await recentSessions({ registry, listRecent, since: now - RECENT_MS, owned, inScope }) };
  } catch (error) {
    return { ...base, sessions: [], warning: `近期 session 讀取失敗：${error.message}` };
  }
};
