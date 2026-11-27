import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { logError, parseJson } from './util.js';

const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const DEFAULT_DELAYS = [20, 50, 100, 200, 400];
// 持有者已結束就立刻接手；仍存活時，連續重送數則（每則最多約 30 秒）也不該超過十分鐘
const STALE_MS = 10 * 60 * 1000;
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

const isStale = async (file) => {
  const holder = parseJson(await fs.readFile(file, 'utf8').catch(() => ''));
  if (!holder) return false;
  return !Number.isSafeInteger(holder.pid) || !isAlive(holder.pid) || Date.now() - holder.at > STALE_MS;
};

// 先把過期的鎖改名移走再刪：兩個程序同時接手時只有一個能改名成功
const evict = async (file) => {
  const moved = `${file}.${randomUUID()}.stale`;
  await fs.rename(file, moved).then(() => fs.unlink(moved), () => {});
};

const acquire = async (file, { timeoutMs, pollMs }) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const handle = await fs.open(file, 'wx');
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }));
      await handle.close();
      return;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    if (await isStale(file)) {
      await evict(file);
      continue;
    }
    if (Date.now() >= deadline) throw new Error('對方的信箱正在被其他程序處理（忙碌中），請稍後再試。');
    await delay(pollMs);
  }
};

/**
 * 以檔案鎖讓跨程序的同一段工作依序執行
 * @template T
 * @param {string} file
 * @param {() => Promise<T>} action
 * @returns {Promise<T>}
 */
export const withFileLock = async (file, action, { timeoutMs = TIMEOUT_MS, pollMs = 50 } = {}) => {
  await acquire(file, { timeoutMs, pollMs });
  try {
    return await action();
  } finally {
    await retryBusy(() => fs.unlink(file)).catch(logError);
  }
};
