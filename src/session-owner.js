import fs from 'node:fs/promises';
import path from 'node:path';

import { withFileLock } from './file-lock.js';
import { readJsonOr } from './util.js';

// 啟動腳本寫下持有者 PID 之前的空檔；這段時間內一律視為開啟中
const LAUNCHING_MS = 30 * 1000;

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * 原生 CLI 開在前台終端時，啟動腳本把自己的 PID 寫在這裡，CLI 結束後刪除；
 * 終端被直接關掉時檔案會留下，但 PID 已不存在
 */
export const ownerFile = (home, source, id) =>
  path.join(home, 'cache', 'owners', `${source}-${String(id).toLowerCase()}.pid`);

/** 首次啟動還不知道 session id，先以任務記錄持有者 */
export const taskOwnerFile = (taskDir) => path.join(taskDir, 'owner.pid');

export const openDir = (home, source, id) =>
  path.join(home, 'cache', 'open', `${source}-${String(id).toLowerCase()}`);

/** 'alive'：持有者仍在執行；'gone'：曾經開過但已結束；'unknown'：沒有紀錄 */
export const ownerState = async (file) => {
  const text = await fs.readFile(file, 'utf8').catch(() => null);
  if (text === null) return { state: 'unknown', pid: null };
  const pid = Number.parseInt(text.trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 && isAlive(pid) ? { state: 'alive', pid } : { state: 'gone', pid: null };
};

/** 回傳仍在執行的持有者 PID，沒有則為 null */
export const liveOwner = async (home, source, id) => {
  const { state, pid } = await ownerState(ownerFile(home, source, id));
  return state === 'alive' ? pid : null;
};

export const ownedMessage = (pid) =>
  `這個 session 已由 session-bridge 開在另一個終端（PowerShell PID ${pid}），請直接切過去，或先結束那邊的 CLI。`;

/**
 * top 與 resume_task 共用：在同一把鎖內確認沒有持有者、不在開啟中，再啟動。
 * mark 為 true 時寫下開啟標記，蓋住啟動腳本寫入 PID 之前的空檔
 */
export const claimSession = ({ home, source, id, now = Date.now(), mark = true }, launch) => {
  const dir = openDir(home, source, id);
  return withFileLock(path.join(dir, 'open.lock'), async () => {
    const owner = await liveOwner(home, source, id);
    if (owner) throw new Error(ownedMessage(owner));
    const marker = path.join(dir, 'opened.json');
    const previous = await readJsonOr(marker, null).catch(() => null);
    if (previous && now - previous.at < LAUNCHING_MS) throw new Error('這個 session 正在開啟中，請稍候再試。');
    if (mark) {
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(marker, JSON.stringify({ at: now }));
    }
    return launch();
  }, { timeoutMs: 1000 });
};
