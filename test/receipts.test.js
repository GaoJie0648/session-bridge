import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { RequestConflict, createReceipts } from '../src/receipts.js';

let home;
let receipts;
let calls;

const request = (params = { text: '請檢查' }, requestId = 'req-1') => ({
  op: 'send_message', scope: 'claude:abc', requestId, params,
});
const counted = (result = 'ok') => async () => {
  calls += 1;
  return result;
};

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-bridge-receipts-'));
  receipts = createReceipts(home);
  calls = 0;
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe('request_id receipts', () => {
  test('runs every time when no request_id is given', async () => {
    await receipts.runOnce(request({}, null), counted());
    await receipts.runOnce(request({}, null), counted());
    assert.equal(calls, 2);
  });

  test('replays the saved result for the same request_id and parameters', async () => {
    const first = await receipts.runOnce(request(), counted('已送出 1'));
    const second = await receipts.runOnce(request(), counted('已送出 2'));
    assert.equal(calls, 1);
    assert.equal(first, '已送出 1');
    assert.equal(second, '已送出 1');
  });

  test('ignores key order and undefined fields when comparing parameters', async () => {
    await receipts.runOnce(request({ a: 1, b: 2, c: undefined }), counted());
    await receipts.runOnce(request({ b: 2, a: 1 }), counted());
    assert.equal(calls, 1);
  });

  test('rejects the same request_id with different parameters', async () => {
    await receipts.runOnce(request({ text: '甲' }), counted());
    await assert.rejects(receipts.runOnce(request({ text: '乙' }), counted()), RequestConflict);
    assert.equal(calls, 1);
  });

  test('scopes request ids by operation and caller', async () => {
    await receipts.runOnce(request(), counted());
    await receipts.runOnce({ ...request(), scope: 'codex:xyz' }, counted());
    await receipts.runOnce({ ...request(), op: 'start_task' }, counted());
    assert.equal(calls, 3);
  });

  test('allows a retry after a definite failure before any side effect', async () => {
    await assert.rejects(receipts.runOnce(request(), async () => { throw new Error('找不到 session'); }));
    await receipts.runOnce(request(), counted());
    assert.equal(calls, 1);
  });

  test('refuses to rerun when the earlier outcome is uncertain', async () => {
    const timedOut = Object.assign(new Error('codex queue 逾時'), { uncertain: true });
    await assert.rejects(receipts.runOnce(request(), async () => { throw timedOut; }));
    await assert.rejects(receipts.runOnce(request(), counted()), /結果不確定/);
    assert.equal(calls, 0);
  });

  test('keeps no error text that might echo message content in an uncertain receipt', async () => {
    const timedOut = Object.assign(new Error('codex queue 逾時：請檢查 TOKEN-123'), { uncertain: true });
    await assert.rejects(receipts.runOnce(request(), async () => { throw timedOut; }));
    const [file] = fs.readdirSync(path.join(home, 'receipts'));
    assert.doesNotMatch(fs.readFileSync(path.join(home, 'receipts', file), 'utf8'), /TOKEN-123/);
  });

  test('treats a failure after commit as uncertain and reports reserved ids', async () => {
    const run = async ({ commit }) => {
      await commit();
      throw new Error('啟動失敗');
    };
    await assert.rejects(receipts.runOnce({ ...request(), reserved: { taskId: 't-1' } }, run));
    await assert.rejects(receipts.runOnce({ ...request(), reserved: { taskId: 't-2' } }, counted()), /t-1/);
    assert.equal(calls, 0);
  });

  test('reports a request that is still running instead of starting it twice', async () => {
    let release;
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    const slow = receipts.runOnce(request(), () => new Promise((resolve) => {
      release = resolve;
      markStarted();
    }));
    await started;
    await assert.rejects(receipts.runOnce(request(), counted()), /仍在處理中/);
    release('done');
    assert.equal(await slow, 'done');
  });

  test('treats a running receipt left by a dead process as uncertain', async () => {
    await receipts.runOnce(request(), counted());
    const [file] = fs.readdirSync(path.join(home, 'receipts'));
    const target = path.join(home, 'receipts', file);
    const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
    fs.writeFileSync(target, JSON.stringify({ ...saved, state: 'running', pid: 2 ** 31 - 2, result: undefined }));

    await assert.rejects(receipts.runOnce(request(), counted()), /結果不確定/);
    assert.equal(calls, 1);
  });

  test('stores and replays through custom save and replay functions', async () => {
    const options = { save: (task) => ({ taskId: task.id }), replay: async ({ taskId }) => ({ id: taskId, replayed: true }) };
    await receipts.runOnce(request(), async () => ({ id: 'task-9', prompt: '很長的內容' }), options);
    const again = await receipts.runOnce(request(), counted(), options);
    assert.deepEqual(again, { id: 'task-9', replayed: true });
  });

  test('prunes receipts older than the retention period', async () => {
    await receipts.runOnce(request(), counted());
    const dir = path.join(home, 'receipts');
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const name of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, name), old, old);

    assert.equal(await receipts.prune(), 1);
    assert.equal(fs.readdirSync(dir).length, 0);
  });
});
