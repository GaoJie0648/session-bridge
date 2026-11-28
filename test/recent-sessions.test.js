import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createClaudeProvider } from '../src/providers/claude.js';
import { createDefaultRegistry, createRegistry, listRecentAcrossProviders } from '../src/providers/registry.js';
import { CLAUDE_ID, CLAUDE_OTHER_ID, CODEX_ID, CODEX_SUBAGENT_ID, createFixture } from './fixtures.js';

const setMtime = (file, date) => fs.utimesSync(file, date, date);

const write = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

test('Codex finds sessions by mtime, including ones resumed from an older date directory', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const now = new Date(2026, 0, 1, 0, 10);
  const since = new Date(2026, 0, 1, 0, 5);
  t.mock.timers.enable({ apis: ['Date'], now });
  const provider = createDefaultRegistry(fixture).get('codex');
  const writeSession = (day, id, date) => {
    const file = path.join(fixture.codexRoot, 'sessions', ...day, `rollout-${id}.jsonl`);
    write(file, JSON.stringify({ type: 'session_meta', payload: { id, timestamp: date.toISOString() } }) + '\n');
    setMtime(file, date);
    return file;
  };
  const sessionsDir = path.join(fixture.codexRoot, 'sessions');
  for (const file of fs.readdirSync(sessionsDir, { recursive: true })) {
    if (file.endsWith('.jsonl')) setMtime(path.join(sessionsDir, file), new Date(2000, 0, 1));
  }
  const previousDay = ['2025', '12', '31'];
  const recent = writeSession(previousDay, CODEX_ID, since);
  const today = writeSession(['2026', '01', '01'], CODEX_SUBAGENT_ID, now);
  const old = writeSession(previousDay, CODEX_SUBAGENT_ID, new Date(+since - 1_000));
  const resumed = writeSession(['2025', '12', '27'], '019a0000-0000-7000-8000-000000000001', now);
  const expected = (await provider.listSessions()).filter(({ file }) => [recent, today, resumed].includes(file));
  assert.equal(expected.length, 3);
  const reads = t.mock.method(fs, 'createReadStream');

  const sessions = await provider.listRecentSessions({ since: +since });

  assert.deepEqual(sessions.toSorted((a, b) => a.file.localeCompare(b.file)),
    expected.toSorted((a, b) => a.file.localeCompare(b.file)));
  const filesRead = reads.mock.calls.map(({ arguments: [file] }) => file);
  assert.ok([recent, today, resumed].every((file) => filesRead.includes(file)));
  assert.ok(!filesRead.includes(old));
});

test('Claude only opens transcripts whose mtime meets the cutoff', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const provider = createDefaultRegistry(fixture).get('claude');
  const old = path.join(fixture.claudeRoot, 'C--work-other', `${CLAUDE_OTHER_ID}.jsonl`);
  const since = new Date('2026-10-09T07:00:00Z');
  setMtime(old, new Date(+since - 1_000));
  const expected = (await provider.listSessions()).filter(({ file }) => file === fixture.claudeFile);
  assert.equal(expected.length, 1);
  const reads = t.mock.method(fs, 'createReadStream');

  assert.deepEqual(await provider.listRecentSessions({ since: +since }), expected);
  assert.deepEqual(reads.mock.calls.map(({ arguments: [file] }) => file), [fixture.claudeFile]);
});

test('Antigravity only opens transcripts whose mtime meets the cutoff', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const provider = createDefaultRegistry({ ...fixture, home: fixture.bridgeHome }).get('agy');
  const since = new Date('2026-10-10T07:00:00Z');
  const transcript = ['.system_generated', 'logs', 'transcript.jsonl'];
  const old = write(path.join(fixture.agyRoot, CLAUDE_OTHER_ID, ...transcript), fs.readFileSync(fixture.agyFile));
  setMtime(old, new Date(+since - 1_000));
  const expected = (await provider.listSessions()).filter(({ file }) => file === fixture.agyFile);
  assert.equal(expected.length, 1);
  const reads = t.mock.method(fs, 'createReadStream');

  assert.deepEqual(await provider.listRecentSessions({ since: +since }), expected);
  assert.deepEqual(reads.mock.calls.map(({ arguments: [file] }) => file), [fixture.agyFile]);
});

test('Claude reports valid live sessions and treats EPERM as a live PID', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const configDir = path.join(fixture.dir, 'claude-config');
  const provider = createClaudeProvider({ configDir });
  assert.deepEqual(await provider.liveSessions(), []);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
  await once(child, 'exit');
  const protectedPid = 2_147_483_647;
  const kill = process.kill;
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(signal, 0);
    if (pid === protectedPid) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return kill(pid, signal);
  });
  const active = { sessionId: CLAUDE_ID.toUpperCase(), pid: process.pid, status: 'idle', cwd: fixture.dir, updatedAt: 1_795_810_795_371 };
  const waiting = { ...active, sessionId: CLAUDE_OTHER_ID, pid: protectedPid, status: 'waiting' };
  const writeLive = (name, content) => write(path.join(configDir, 'sessions', name), content);
  writeLive('1.json', JSON.stringify(active));
  writeLive('2.json', JSON.stringify(waiting));
  writeLive('3.json', JSON.stringify({ ...active, pid: child.pid, status: 'busy' }));
  writeLive('4.json', '{');
  writeLive('5.json', JSON.stringify({ ...active, status: 'unknown' }));
  writeLive('6.txt', JSON.stringify(active));

  const expected = [active, waiting].map(({ sessionId, ...entry }) => ({ ...entry, id: sessionId.toLowerCase() }));
  assert.deepEqual((await provider.liveSessions()).toSorted((a, b) => a.id.localeCompare(b.id)), expected);
  assert.deepEqual((await createClaudeProvider({ env: { CLAUDE_CONFIG_DIR: configDir } }).liveSessions())
    .toSorted((a, b) => a.id.localeCompare(b.id)), expected);
});

test('the registry starts providers in parallel, logs failures, and sorts surviving sessions', async (t) => {
  const since = Date.parse('2026-10-10T05:00:00Z');
  const older = { id: CODEX_ID, updatedAt: '2026-10-10T09:00:00+03:00' };
  const newer = { id: CLAUDE_ID, updatedAt: '2026-10-10T07:00:00Z' };
  const started = [];
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  const registry = createRegistry([
    { name: 'codex', listRecentSessions: async (options) => {
      started.push(options);
      await Promise.resolve();
      assert.equal(started.length, 2);
      return [older];
    } },
    { name: 'agy', listRecentSessions: () => { throw new Error('無法讀取 session'); } },
    { name: 'legacy' },
    { name: 'claude', listRecentSessions: async (options) => {
      started.push(options);
      return [newer];
    } },
  ]);

  assert.deepEqual(await listRecentAcrossProviders(registry, { since }), [newer, older]);
  assert.deepEqual(started, [{ since }, { since }]);
  assert.match(stderr.mock.calls[0].arguments[0], /無法讀取 session/);
});

test('Codex ignores sessions whose metadata id is not a plain UUID', async (t) => {
  const fixture = createFixture();
  t.after(fixture.cleanup);
  const id = `x’y-${CODEX_ID}`;
  const file = path.join(fixture.codexRoot, 'sessions', '2026', '11', '28', `rollout-${id}.jsonl`);
  write(file, JSON.stringify({ type: 'session_meta', payload: { id, timestamp: new Date().toISOString() } }) + '\n');
  const provider = createDefaultRegistry(fixture).get('codex');
  assert.ok(!(await provider.listSessions()).some((session) => session.id === id));
  assert.ok(!(await provider.listRecentSessions({ since: 0 })).some((session) => session.id === id));
});
