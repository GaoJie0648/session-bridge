import fs from 'node:fs/promises';
import path from 'node:path';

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

/** 回傳仍在執行的持有者 PID，沒有則為 null */
export const liveOwner = async (home, source, id) => {
  const text = await fs.readFile(ownerFile(home, source, id), 'utf8').catch(() => null);
  const pid = Number.parseInt(String(text ?? '').trim(), 10);
  return Number.isSafeInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
};

export const ownedMessage = (pid) =>
  `這個 session 已由 session-bridge 開在另一個終端（PowerShell PID ${pid}），請直接切過去，或先結束那邊的 CLI。`;
