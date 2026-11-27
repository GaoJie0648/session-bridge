import assert from 'node:assert/strict';
import test from 'node:test';
import { createDefaultRegistry } from '../src/providers/registry.js';
import { AGY_ID, CLAUDE_ID, CODEX_ID, createFixture } from './fixtures.js';

test('direct lookup returns the same session metadata for each provider', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const registry = createDefaultRegistry({ ...fixture, home: fixture.bridgeHome });
  for (const [source, id] of [['agy', AGY_ID], ['claude', CLAUDE_ID], ['codex', CODEX_ID]]) {
    const provider = registry.get(source);
    const expected = (await provider.listSessions()).find((session) => session.id === id);
    assert.ok(expected);
    assert.deepEqual(await provider.findSession(id.toUpperCase()), expected);
  }
});

import fs from 'node:fs/promises';
import path from 'node:path';
import { createUsageTools } from '../src/usage.js';

test('summary reuses persisted usage, invalidates changes and repairs corrupt cache', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  let reads = 0;
  const provider = {
    name: 'test',
    listSessions: async () => [{ file: fixture.agyFile, updatedAt: new Date().toISOString() }],
    readUsage: async () => ({ turns: ++reads }),
  };
  const summary = async () => (await createUsageTools({
    registry: { all: () => [provider] }, home: fixture.bridgeHome,
  }).getUsage()).providers.test.turns;
  assert.equal(await summary(), 1);
  assert.equal(await summary(), 1);
  await fs.appendFile(fixture.agyFile, ' ');
  assert.equal(await summary(), 2);
  await fs.writeFile(path.join(fixture.bridgeHome, 'cache', 'usage.json'), '{');
  assert.equal(await summary(), 3);
  assert.equal(await summary(), 3);
});

import { EventEmitter } from 'node:events';
import { createMailbox } from '../src/mailbox.js';
import { waitForMessages } from '../src/waiter.js';

test('waiter remembers duplicate notifications during its first scan and closes the watch', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  let notify;
  let closed = false;
  let scans = 0;
  const messages = await waitForMessages({
    mailbox: createMailbox(fixture.bridgeHome),
    address: { source: 'claude', id: CLAUDE_ID },
    watch: (dir, listener) => {
      assert.equal(path.basename(dir), 'new');
      notify = listener;
      return Object.assign(new EventEmitter(), { close: () => { closed = true; } });
    },
    messaging: { takeNew: async () => {
      if (++scans > 1) return ['hello'];
      notify();
      notify();
      return [];
    } },
    isAbandoned: () => false,
    sleep: () => assert.fail('pending notification should trigger an immediate rescan'),
    maxPolls: 3,
  });
  assert.deepEqual(messages, ['hello']);
  assert.ok(closed);
});

test('fallback poll uses only the time remaining until the deadline', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  let time = 0;
  const waits = [];
  const messages = await waitForMessages({
    mailbox: createMailbox(fixture.bridgeHome),
    address: { source: 'claude', id: CLAUDE_ID },
    messaging: { takeNew: async () => [] },
    watch: () => { throw new Error('unsupported'); },
    now: () => time,
    sleep: async (ms) => { waits.push(ms); time += ms; },
    isAbandoned: () => false,
    maxWaitMs: 45_000,
  });
  assert.deepEqual(waits, [20_000, 20_000, 5_000]);
  assert.deepEqual(messages, []);
});

test('agy direct lookup excludes linked session directories just like listing', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const linkedId = '10101010-0000-0000-0000-000000000000';
  await fs.symlink(path.join(fixture.agyRoot, AGY_ID), path.join(fixture.agyRoot, linkedId), 'junction');
  const provider = createDefaultRegistry({ ...fixture, home: fixture.bridgeHome }).get('agy');
  assert.ok(!(await provider.listSessions()).some(({ id }) => id === linkedId));
  assert.equal(await provider.findSession(linkedId), null);
});

test('interleaved summaries retain both cache entries', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const summary = (file, readUsage) => createUsageTools({
    home: fixture.bridgeHome,
    registry: { all: () => [{
      name: 'test',
      listSessions: async () => [{ file, updatedAt: new Date().toISOString() }],
      readUsage,
    }] },
  }).getUsage();
  const first = () => summary(fixture.agyFile, async () => ({ turns: 1 }));
  await summary(fixture.claudeFile, async () => {
    await first();
    return { turns: 2 };
  });
  const file = path.join(fixture.bridgeHome, 'cache', 'usage.json');
  const saved = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(saved[fixture.agyFile]?.usage.turns, 1);
  assert.equal(saved[fixture.claudeFile]?.usage.turns, 2);
});

test('temporary file events wake the waiter without spending a fallback poll', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  let scans = 0;
  let notify;
  let timerSignal;
  const messages = await waitForMessages({
    mailbox: createMailbox(fixture.bridgeHome),
    address: { source: 'claude', id: CLAUDE_ID },
    watch: (_, listener) => {
      notify = listener;
      return Object.assign(new EventEmitter(), { close() {} });
    },
    messaging: { takeNew: async () => ++scans === 3 ? ['delivered'] : [] },
    isAbandoned: () => false,
    sleep: (_, signal) => {
      timerSignal = signal;
      queueMicrotask(notify);
      return new Promise(() => {});
    },
    maxPolls: 1,
  });
  assert.deepEqual(messages, ['delivered']);
  assert.equal(timerSignal.aborted, true);
});
