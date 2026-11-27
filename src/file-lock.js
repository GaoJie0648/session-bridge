import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { logError, parseJson } from './util.js';

const BUSY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'EINVAL']);
const DEFAULT_DELAYS = [20, 50, 100, 200, 400];
// 檔案鎖只在沒有系統鎖的平台使用：持有者已結束就接手；仍存活卻持有這麼久，多半是程序 id 被系統重用
const STALE_MS = 30 * 60 * 1000;
const EMPTY_STALE_MS = 5000;
const TIMEOUT_MS = 60 * 1000;

const busyError = () => new Error('對方的信箱正在被其他程序處理（忙碌中），請稍後再試。');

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

// Windows 的 named pipe 與 Linux 的 abstract socket 由系統持有：程序結束（含被強制終止）就自動釋放，不必判斷過期
// 以實體路徑產生鎖名：透過 junction 或符號連結指到同一個目錄時要拿到同一把鎖。鎖檔本身多半還不存在，往上找到存在的目錄再接回剩下的部分
const canonicalPath = async (file) => {
  const resolved = path.resolve(file);
  // 只有路徑不存在才往上找；其他錯誤（如解析 junction 時被拒）中止取鎖，不能用別名產生第二把鎖
  const real = await fs.realpath(resolved).catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (real) return real;
  const parent = path.dirname(resolved);
  return parent === resolved ? resolved : path.join(await canonicalPath(parent), path.basename(resolved));
};

const systemLockName = async (file, platform) => {
  const real = await canonicalPath(file);
  const key = platform === 'win32' ? real.toLowerCase() : real;
  const digest = createHash('sha256').update(key).digest('hex').slice(0, 40);
  return platform === 'win32' ? `\\\\.\\pipe\\session-bridge-lock-${digest}` : `\0session-bridge-lock-${digest}`;
};

const tryListen = (name) => new Promise((resolve, reject) => {
  const server = net.createServer((socket) => socket.destroy());
  server.once('error', (error) => (error.code === 'EADDRINUSE' ? resolve(null) : reject(error)));
  server.listen(name, () => {
    server.unref();
    resolve(server);
  });
});

const acquireSystem = async (file, { timeoutMs, pollMs, platform }) => {
  const name = await systemLockName(file, platform);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const server = await tryListen(name);
    if (server) return () => new Promise((resolve) => { server.close(() => resolve()); });
    if (Date.now() >= deadline) throw busyError();
    await delay(pollMs);
  }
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
  const taken = await retryBusy(() => fs.rename(file, moved)).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  if (!taken) return;
  const text = await fs.readFile(moved, 'utf8').catch(() => null);
  if (text !== expected) await fs.link(moved, file).catch(logError);
  await retryBusy(() => fs.unlink(moved)).catch(logError);
};

const acquireFile = async (file, { timeoutMs, pollMs }) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const record = { pid: process.pid, at: Date.now(), token: randomUUID() };
  const mine = JSON.stringify(record);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await publish(file, record)) return () => removeIfSame(file, mine);
    const current = await readLock(file);
    const stale = Boolean(current) && isStale(current);
    if (stale) await removeIfSame(file, current.text);
    if (Date.now() >= deadline) throw busyError();
    if (!stale) await delay(pollMs);
  }
};

const defaultStrategy = (platform) => (platform === 'win32' || platform === 'linux' ? 'system' : 'file');

/**
 * 讓跨程序的同一段工作依序執行；Windows 與 Linux 用系統鎖，其他平台退回檔案鎖
 * @template T
 * @param {string} file 鎖的識別路徑（檔案鎖時就是鎖檔本身）
 * @param {() => Promise<T>} action
 * @param {{ timeoutMs?: number, pollMs?: number, strategy?: 'system' | 'file', platform?: string }} [options]
 * @returns {Promise<T>}
 */
export const withFileLock = async (file, action, {
  timeoutMs = TIMEOUT_MS, pollMs = 50, platform = process.platform, strategy = defaultStrategy(platform),
} = {}) => {
  const acquire = strategy === 'system' ? acquireSystem : acquireFile;
  const release = await acquire(file, { timeoutMs, pollMs, platform });
  try {
    return await action();
  } finally {
    await release().catch(logError);
  }
};
