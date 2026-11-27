import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { logError, parseJson } from './util.js';

const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'EINVAL']);
const DEFAULT_DELAYS = [20, 50, 100, 200, 400];
// 持有者已結束就立刻接手；仍存活卻持有這麼久，多半是程序 id 被系統重用
const STALE_MS = 30 * 60 * 1000;
// 只有不支援 link 的檔案系統會出現空鎖檔，寫入者中斷超過幾秒仍是空的就當作遺留
const EMPTY_STALE_MS = 5000;
const TIMEOUT_MS = 60 * 1000;

/** Windows 上防毒或其他程序短暫開著檔案時，改名與刪除會暫時失敗，稍候重試即可 */
export const retryBusy = async (action, { delays = DEFAULT_DELAYS } = {}) => {
  for (const wait of delays) {
    try {
      return await action();
    } catch (error) {
      if (!BUSY_CODES.has(error.code)) throw error;
      await delay(wait);
    }
  }
  return action();
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const readLock = async (file) => {
  const [text, stat] = await Promise.all([fs.readFile(file, 'utf8').catch(() => null), fs.stat(file).catch(() => null)]);
  return text === null || !stat ? null : { text, holder: parseJson(text), mtimeMs: stat.mtimeMs };
};

const isStale = ({ holder, mtimeMs }) => {
  if (!holder) return Date.now() - mtimeMs > EMPTY_STALE_MS;
  return !Number.isSafeInteger(holder.pid) || !isAlive(holder.pid) || Date.now() - holder.at > STALE_MS;
};

// 先寫完整暫存檔再以 link 發布，其他程序讀到的鎖一定帶有持有者資訊
const publish = async (file, record) => {
  const text = JSON.stringify(record);
  const temporary = `${file}.${record.token}.tmp`;
  await fs.writeFile(temporary, text);
  try {
    await fs.link(temporary, file);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    if (!LINK_UNSUPPORTED.has(error.code)) throw error;
    return fs.writeFile(file, text, { flag: 'wx' }).then(() => true, (fallback) => {
      if (fallback.code === 'EEXIST') return false;
      throw fallback;
    });
  } finally {
    await retryBusy(() => fs.unlink(temporary)).catch(logError);
  }
};

// 只移除內容仍是 expected 的那一份鎖：先改名移開再核對，若已換成別人的新鎖就放回原位
const removeIfSame = async (file, expected) => {
  const moved = `${file}.${randomUUID()}.old`;
  if (!(await fs.rename(file, moved).then(() => true, () => false))) return;
  const text = await fs.readFile(moved, 'utf8').catch(() => null);
  if (text !== expected) await fs.link(moved, file).catch(() => {});
  await retryBusy(() => fs.unlink(moved)).catch(logError);
};

const acquire = async (file, { timeoutMs, pollMs }) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const record = { pid: process.pid, at: Date.now(), token: randomUUID() };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await publish(file, record)) return JSON.stringify(record);
    const current = await readLock(file);
    const stale = Boolean(current) && isStale(current);
    if (stale) await removeIfSame(file, current.text);
    if (Date.now() >= deadline) throw new Error('對方的信箱正在被其他程序處理（忙碌中），請稍後再試。');
    if (!stale) await delay(pollMs);
  }
};

/**
 * 以檔案鎖讓跨程序的同一段工作依序執行
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} action
 * @param {{ timeoutMs?: number, pollMs?: number }} [options]
 * @returns {Promise<T>}
 */
export const withFileLock = async (file, action, { timeoutMs = TIMEOUT_MS, pollMs = 50 } = {}) => {
  const mine = await acquire(file, { timeoutMs, pollMs });
  try {
    return await action();
  } finally {
    await removeIfSame(file, mine).catch(logError);
  }
};
