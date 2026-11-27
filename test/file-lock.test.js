import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { retryBusy, withFileLock } from '../src/file-lock.js';

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-bridge-lock-'));
  file = path.join(dir, 'deliver.lock');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('cross-process file lock', () => {
  test('runs callers one at a time and releases the lock afterwards', async () => {
    const order = [];
    const job = (name) => withFileLock(file, async () => {
      order.push(`${name}:start`);
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push(`${name}:end`);
    }, { pollMs: 5 });

    await Promise.all([job('a'), job('b')]);

    assert.deepEqual(order.map((step) => step.split(':')[1]), ['start', 'end', 'start', 'end']);
    assert.equal(fs.existsSync(file), false);
  });

  test('releases the lock when the callback throws', async () => {
    await assert.rejects(withFileLock(file, async () => { throw new Error('boom'); }), /boom/);
    assert.equal(await withFileLock(file, async () => 'again'), 'again');
  });

  test('takes over a lock left by a process that no longer exists', async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 31 - 2, at: Date.now() }));
    assert.equal(await withFileLock(file, async () => 'taken', { pollMs: 5 }), 'taken');
  });

  test('gives up with a clear error when the holder keeps the lock too long', async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await assert.rejects(withFileLock(file, async () => 'never', { pollMs: 5, timeoutMs: 30 }), /忙碌/);
  });
});

describe('retryBusy', () => {
  test('retries transient Windows sharing errors and then succeeds', async () => {
    let calls = 0;
    const result = await retryBusy(async () => {
      calls += 1;
      if (calls < 3) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return 'ok';
    }, { delays: [0, 0, 0] });
    assert.equal(result, 'ok');
    assert.equal(calls, 3);
  });

  test('does not retry other errors', async () => {
    let calls = 0;
    await assert.rejects(retryBusy(async () => {
      calls += 1;
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }, { delays: [0, 0] }), /missing/);
    assert.equal(calls, 1);
  });
});
