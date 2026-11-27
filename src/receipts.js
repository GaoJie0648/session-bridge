import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { defaultHome } from './config.js';
import { retryBusy } from './file-lock.js';
import { atomicJson, logError, readJsonOr } from './util.js';

export const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// 超過這段時間仍標示執行中，多半是程序 id 被系統重用，改視為結果不確定
const RUNNING_MAX_MS = 10 * 60 * 1000;
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EXDEV', 'EINVAL']);

export class RequestConflict extends Error {}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const canonical = (value) => {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort()
    .filter((key) => value[key] !== undefined)
    .map((key) => [key, canonical(value[key])]));
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const stillRunning = (record) => record.state === 'running' && Number.isSafeInteger(record.pid)
  && isAlive(record.pid) && Date.now() - Date.parse(record.createdAt) < RUNNING_MAX_MS;

const idsOf = (reserved) => {
  const entries = Object.entries(reserved ?? {});
  return entries.length ? `（${entries.map(([key, value]) => `${key}=${value}`).join('、')}）` : '';
};

const answerExisting = (existing, record, replay) => {
  const name = `request_id「${record.requestId}」`;
  if (!existing) throw new Error(`${name}的前一次請求仍在處理中，請稍後再查詢。`);
  if (existing.fingerprint !== record.fingerprint) {
    throw new RequestConflict(`${name}已用於內容不同的請求；新的請求請換一個 request_id。`);
  }
  if (existing.state === 'completed') return replay(existing.result);
  if (stillRunning(existing)) {
    throw new Error(`${name}的前一次請求仍在處理中${idsOf(existing.reserved)}，請稍後再查詢，不要換 request_id 重送。`);
  }
  throw new Error(`${name}的前一次請求結果不確定${idsOf(existing.reserved)}，為避免重複執行不會重跑；請先確認對方是否已收到或任務是否已建立。`);
};

// 先寫完整暫存檔再以 link 占位：目標已存在時 link 會失敗，其他程序讀到的一定是完整內容
const claim = async (file, record) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600 });
  try {
    await fs.link(temporary, file);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    if (!LINK_UNSUPPORTED.has(error.code)) throw error;
    return fs.writeFile(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 })
      .then(() => true, (fallback) => (fallback.code === 'EEXIST' ? false : Promise.reject(fallback)));
  } finally {
    await retryBusy(() => fs.unlink(temporary)).catch(logError);
  }
};

const rewrite = (file, record) => retryBusy(() => atomicJson(file, record));

// 已可能產生副作用（commit 之後或結果不確定）時保留收據，否則刪掉讓同一個 id 可以重試。
// 錯誤訊息可能含對方 CLI 回顯的內容，收據只記狀態不記文字
const settleFailure = (file, record, error, committed) => (committed || error.uncertain
  ? rewrite(file, { ...record, state: 'uncertain' })
  : retryBusy(() => fs.unlink(file))).catch(logError);

const pruneDir = async (dir, now) => {
  const names = await fs.readdir(dir).catch((error) => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
  const stale = await Promise.all(names.map(async (name) => {
    const stat = await fs.stat(path.join(dir, name)).catch(() => null);
    return stat && now - stat.mtimeMs > RETENTION_MS ? name : null;
  }));
  const removed = await Promise.all(stale.filter(Boolean)
    .map((name) => fs.unlink(path.join(dir, name)).then(() => 1, () => 0)));
  return removed.reduce((sum, count) => sum + count, 0);
};

/**
 * 以呼叫端提供的 request_id 讓送訊與派工只執行一次
 * @param {string} home
 */
export const createReceipts = (home = defaultHome()) => {
  const dir = path.join(home, 'receipts');

  const runOnce = async ({ op, scope, requestId, params, reserved = {} }, run, { save = (r) => r, replay = async (r) => r } = {}) => {
    if (requestId == null) return run({ commit: async () => {}, reserved });
    if (!REQUEST_ID.test(requestId)) throw new Error('request_id 只能包含英數字、- 與 _，最多 128 字。');
    const file = path.join(dir, `${sha256(JSON.stringify([op, scope, requestId]))}.json`);
    const record = {
      op, scope, requestId, reserved,
      fingerprint: sha256(JSON.stringify(canonical(params))),
      state: 'running',
      pid: process.pid,
      createdAt: new Date().toISOString(),
    };
    if (!(await claim(file, record))) {
      return answerExisting(await readJsonOr(file, null).catch(() => null), record, replay);
    }
    let committed = false;
    try {
      const result = await run({ commit: async () => { committed = true; }, reserved });
      await rewrite(file, { ...record, state: 'completed', result: save(result) }).catch(logError);
      return result;
    } catch (error) {
      await settleFailure(file, record, error, committed);
      throw error;
    }
  };

  /** 刪除超過保留期限的收據，回傳刪除數量 */
  const prune = (now = Date.now()) => pruneDir(dir, now);

  return { runOnce, prune };
};
