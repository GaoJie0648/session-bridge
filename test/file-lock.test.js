import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { retryBusy, withFileLock } from '../src/file-lock.js';

const lockModule = pathToFileURL(path.resolve('src/file-lock.js')).href;
const systemSupported = ['win32', 'linux'].includes(process.platform);

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-bridge-lock-'));
  file = path.join(dir, 'deliver.lock');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const serialised = async (strategy) => {
  const order = [];
  const job = (name) => withFileLock(file, async () => {
    order.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push(`${name}:end`);
  }, { pollMs: 5, strategy });
  await Promise.all([job('a'), job('b'), job('c')]);
  return order.map((step) => step.split(':')[1]);
};

// 另開一個程序持有同一把鎖，印出 ready 後一直等，直到被終止
const holdInChild = async () => {
  const script = `import { withFileLock } from ${JSON.stringify(lockModule)};
await withFileLock(${JSON.stringify(file)}, () => { console.log('ready'); setInterval(() => {}, 1000); return new Promise(() => {}); });`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => child.stdout.once('data', resolve));
  return child;
};

describe('system lock (named pipe / abstract socket)', { skip: !systemSupported }, () => {
  test('runs callers in one process one at a time', async () => {
    assert.deepEqual(await serialised('system'), ['start', 'end', 'start', 'end', 'start', 'end']);
  });

  test('is busy while another process holds it and free once that process is killed', async () => {
    const child = await holdInChild();
    try {
      await assert.rejects(withFileLock(file, async () => 'never', { pollMs: 5, timeoutMs: 100 }), /忙碌/);
    } finally {
      child.kill('SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
    }
    assert.equal(await withFileLock(file, async () => 'free', { pollMs: 5, timeoutMs: 2000 }), 'free');
  });

  test('releases the lock when the callback throws', async () => {
    await assert.rejects(withFileLock(file, async () => { throw new Error('boom'); }), /boom/);
    assert.equal(await withFileLock(file, async () => 'again', { timeoutMs: 200 }), 'again');
  });

  test('treats a path reached through a junction or symlink as the same lock', async () => {
    const real = path.join(dir, 'real');
    const alias = path.join(dir, 'alias');
    fs.mkdirSync(real);
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
    let release;
    let held;
    const holding = new Promise((resolve) => { held = resolve; });
    const holder = withFileLock(path.join(real, 'box', 'deliver.lock'), () => new Promise((resolve) => { release = resolve; held(); }));
    await holding;
    try {
      await assert.rejects(withFileLock(path.join(alias, 'box', 'deliver.lock'), async () => 'never', { pollMs: 5, timeoutMs: 50 }), /忙碌/);
    } finally {
      release();
      await holder;
    }
  });
});

describe('file lock fallback', () => {
  const options = { pollMs: 5, strategy: 'file' };

  test('runs callers one at a time and removes the lock file afterwards', async () => {
    assert.deepEqual(await serialised('file'), ['start', 'end', 'start', 'end', 'start', 'end']);
    assert.equal(fs.existsSync(file), false);
  });

  test('takes over a lock left by a process that no longer exists', async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 31 - 2, at: Date.now(), token: 'dead' }));
    assert.equal(await withFileLock(file, async () => 'taken', options), 'taken');
  });

  test('does not delete a lock that another holder took over in the meantime', async () => {
    await withFileLock(file, async () => {
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'someone-else' }));
    }, options);
    assert.match(fs.readFileSync(file, 'utf8'), /someone-else/);
  });

  test('two waiters taking over one dead lock still run one at a time', async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: 2 ** 31 - 2, at: Date.now(), token: 'dead' }));
    let inside = 0;
    let overlap = false;
    const job = () => withFileLock(file, async () => {
      inside += 1;
      if (inside > 1) overlap = true;
      await new Promise((resolve) => setTimeout(resolve, 15));
      inside -= 1;
    }, { ...options, pollMs: 1 });

    await Promise.all([job(), job(), job()]);

    assert.equal(overlap, false);
  });

  test('treats an old empty lock file left by an interrupted writer as stale', async () => {
    fs.writeFileSync(file, '');
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(file, old, old);
    assert.equal(await withFileLock(file, async () => 'taken', { ...options, timeoutMs: 200 }), 'taken');
  });

  test('gives up with a clear error when a live holder keeps the lock', async () => {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'live' }));
    await assert.rejects(withFileLock(file, async () => 'never', { ...options, timeoutMs: 30 }), /忙碌/);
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
