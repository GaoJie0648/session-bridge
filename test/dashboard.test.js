import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { collectSnapshot } from '../src/dashboard/snapshot.js';
import { initialState, reduce } from '../src/dashboard/state.js';
import { renderFollow, renderList } from '../src/dashboard/render.js';
import { displayWidth, fit } from '../src/dashboard/text.js';
import { buildPaneCommand, openRow } from '../src/dashboard/open.js';
import { runCli } from '../src/cli.js';
import { createTaskStore } from '../src/task-store.js';

const NOW = Date.parse('2026-11-28T12:00:00Z');
const ago = (ms) => new Date(NOW - ms).toISOString();
const ID = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let home;
let projectA;
let projectB;
let store;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'session-bridge-dash-'));
  projectA = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dash-a-')));
  projectB = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dash-b-')));
  store = createTaskStore(home);
});
afterEach(async () => {
  await Promise.all([home, projectA, projectB].map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const addTask = async ({ n, cwd = projectA, provider = 'codex', prompt = `任務 ${n}`, ...patch }) => {
  await store.create({ provider, cwd, prompt, id: ID(n) });
  return store.write({ ...(await store.read(ID(n))), ...patch });
};

const fakeRegistry = ({ recent = [], live = [] } = {}) => ({
  names: ['codex', 'claude', 'agy'],
  get: (name) => ({ name, liveSessions: name === 'claude' ? async () => live : undefined }),
  recent,
});

const snapshot = (registry, options = {}) => collectSnapshot({
  store,
  registry,
  listRecent: async () => registry.recent,
  cwd: projectA,
  now: NOW,
  ...options,
});

describe('text width', () => {
  test('counts CJK characters as two columns', () => {
    assert.equal(displayWidth('中a'), 3);
  });

  test('fit truncates by display width and pads short text', () => {
    assert.equal(fit('中文字串', 5), '中文…');
    assert.equal(displayWidth(fit('中文字串', 5)), 5);
    assert.equal(fit('ab', 4), 'ab  ');
  });
});

describe('collectSnapshot', () => {
  test('lists tasks of the current project with attention first, then active, then recent finished', async () => {
    await addTask({ n: 1, status: 'completed', updatedAt: ago(5_000) });
    await addTask({ n: 2, status: 'running', executionMode: 'managed', managedPid: process.pid, updatedAt: ago(1_000) });
    await addTask({ n: 3, status: 'needs_user_action', updatedAt: ago(60_000) });
    await addTask({ n: 4, cwd: projectB, status: 'running', updatedAt: ago(1_000) });

    const result = await snapshot(fakeRegistry());

    assert.deepEqual(result.tasks.map((row) => row.id), [ID(3), ID(2), ID(1)]);
    assert.equal(result.tasks[0].attention, true);
    assert.equal(result.tasks[1].active, true);
  });

  test('tasks untouched for over a day stop counting as active or waiting for you', async () => {
    await addTask({ n: 8, status: 'launched', updatedAt: ago(3 * 86_400_000) });
    await addTask({ n: 9, status: 'needs_user_action', updatedAt: ago(7 * 86_400_000) });
    const rows = (await snapshot(fakeRegistry())).tasks;
    assert.ok(rows.every((row) => !row.active && !row.attention && row.stale));
  });

  test('includes other projects when all is set', async () => {
    await addTask({ n: 4, cwd: projectB, status: 'running', updatedAt: ago(1_000) });
    const result = await snapshot(fakeRegistry(), { all: true });
    assert.deepEqual(result.tasks.map((row) => row.id), [ID(4)]);
  });

  test('marks a managed task whose worker died as failed', async () => {
    await addTask({ n: 5, status: 'running', executionMode: 'managed', managedPid: 2 ** 31 - 2, updatedAt: ago(1_000) });
    const [row] = (await snapshot(fakeRegistry())).tasks;
    assert.equal(row.status, 'failed');
    assert.equal(row.attention, true);
  });

  test('keeps only the most recent finished tasks', async () => {
    for (let n = 10; n < 25; n += 1) await addTask({ n, status: 'completed', updatedAt: ago(n * 1_000) });
    const result = await snapshot(fakeRegistry(), { finishedLimit: 3 });
    assert.deepEqual(result.tasks.map((row) => row.id), [ID(10), ID(11), ID(12)]);
  });

  test('lists recent sessions not owned by a task, filtered by project, with Claude live status', async () => {
    await addTask({ n: 6, status: 'running', sessions: { codex: ID(100) }, updatedAt: ago(1_000) });
    const recent = [
      { source: 'codex', id: ID(100), title: 'task session', cwd: projectA, updatedAt: ago(1_000), file: 'a' },
      { source: 'claude', id: ID(101), title: '手動開的 Claude', cwd: path.join(projectA, 'sub'), updatedAt: ago(2_000), file: 'b' },
      { source: 'agy', id: ID(102), title: 'other project', cwd: projectB, updatedAt: ago(3_000), file: 'c' },
    ];
    const live = [{ id: ID(101), pid: 1, status: 'busy', cwd: projectA, updatedAt: NOW }];

    const result = await snapshot(fakeRegistry({ recent, live }));

    assert.deepEqual(result.sessions.map((row) => row.id), [ID(101)]);
    assert.equal(result.sessions[0].live, 'busy');
  });

  test('a failing session source does not hide tasks', async () => {
    await addTask({ n: 7, status: 'running', updatedAt: ago(1_000) });
    const result = await collectSnapshot({
      store, registry: fakeRegistry(), cwd: projectA, now: NOW,
      listRecent: async () => { throw new Error('boom'); },
    });
    assert.equal(result.tasks.length, 1);
    assert.deepEqual(result.sessions, []);
    assert.match(result.warning, /boom/);
  });
});

describe('dashboard state', () => {
  const rows = { tasks: [{ id: 'a' }, { id: 'b' }], sessions: [{ id: 'c' }] };

  test('moves the selection within bounds', () => {
    let state = initialState();
    for (const key of ['down', 'down', 'down', 'down']) state = reduce(state, { name: key }, rows).state;
    assert.equal(state.selected, 2);
    state = reduce(state, { name: 'up' }, rows).state;
    assert.equal(state.selected, 1);
  });

  test('enter follows the selected row and escape returns to the list', () => {
    const { state, effect } = reduce(initialState(), { name: 'return' }, rows);
    assert.equal(state.view, 'follow');
    assert.deepEqual(effect, { type: 'follow', row: { id: 'a' } });
    assert.equal(reduce(state, { name: 'escape' }, rows).state.view, 'list');
  });

  test('o opens the selected row, a toggles all projects, q quits', () => {
    const moved = reduce(initialState(), { name: 'down' }, rows).state;
    assert.deepEqual(reduce(moved, { name: 'o' }, rows).effect, { type: 'open', row: { id: 'b' }, force: false });
    const toggled = reduce(initialState(), { name: 'a' }, rows);
    assert.equal(toggled.state.all, true);
    assert.deepEqual(toggled.effect, { type: 'refresh' });
    assert.deepEqual(reduce(initialState(), { name: 'q' }, rows).effect, { type: 'quit' });
    assert.deepEqual(reduce(initialState(), { name: 'c', ctrl: true }, rows).effect, { type: 'quit' });
  });

  test('keeps the selection valid when rows disappear', () => {
    const state = { ...initialState(), selected: 5 };
    assert.equal(reduce(state, { name: 'noop' }, rows).state.selected, 2);
  });
});

describe('render', () => {
  const snap = {
    generatedAt: NOW,
    tasks: [
      { kind: 'task', id: ID(1), provider: 'agy', status: 'needs_user_action', attention: true, active: false, title: '等待權限確認的任務', updatedAt: ago(60_000), executionMode: 'managed' },
      { kind: 'task', id: ID(2), provider: 'codex', status: 'running', attention: false, active: true, title: '執行中', updatedAt: ago(2_000), executionMode: 'managed' },
    ],
    sessions: [{ kind: 'session', id: ID(3), source: 'claude', live: 'busy', title: '手動 session', updatedAt: ago(5_000) }],
  };

  test('shows counts, markers and stays within the terminal width', () => {
    const lines = renderList(snap, { ...initialState(), selected: 1 }, { width: 60, height: 20, now: NOW });
    assert.match(lines[0], /執行中 1/);
    assert.match(lines[0], /待確認 1/);
    assert.ok(lines.some((line) => line.startsWith('>') && line.includes('codex')));
    assert.ok(lines.some((line) => line.includes('claude') && line.includes('忙碌')));
    assert.ok(lines.every((line) => displayWidth(line) <= 60));
    assert.ok(lines.length <= 20);
  });

  test('keeps columns aligned and labels stale tasks', () => {
    const stale = { ...snap.tasks[1], id: ID(4), status: 'launched', active: false, stale: true };
    const lines = renderList({ ...snap, tasks: [snap.tasks[1], stale] }, initialState(), { width: 80, height: 20, now: NOW });
    assert.ok(lines.some((line) => line.startsWith('> codex  執行中')));
    assert.ok(lines.some((line) => line.startsWith('  codex  逾時')));
  });

  test('follow view shows the latest entries that fit', () => {
    const entries = Array.from({ length: 50 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `第 ${i} 則` }));
    const lines = renderFollow({ id: ID(2), provider: 'codex', title: '執行中' }, entries, { width: 40, height: 10 });
    assert.ok(lines.length <= 10);
    assert.match(lines.join('\n'), /第 49 則/);
    assert.doesNotMatch(lines.join('\n'), /第 0 則/);
    assert.ok(lines.every((line) => displayWidth(line) <= 40));
  });
});

describe('open', () => {
  const launches = [];
  const registry = {
    get: (name) => ({
      buildLaunchSpec: ({ resumeSessionId, model }) => ({ executable: `${name}.exe`, args: ['resume', resumeSessionId, ...(model ? ['-m', model] : [])], promptFlag: null }),
    }),
  };
  const launcher = async (options) => { launches.push(options); return { launcher: 'wt:tab' }; };
  beforeEach(() => { launches.length = 0; });

  test('refuses to open a task that is still running', async () => {
    const row = { kind: 'task', id: ID(1), provider: 'codex', status: 'running', active: true, executionMode: 'managed', sessionId: ID(9), cwd: projectA };
    await assert.rejects(openRow(row, { registry, launcher, home, now: NOW }), /執行/);
    assert.equal(launches.length, 0);
  });

  test('refuses a task that has no native session yet', async () => {
    const row = { kind: 'task', id: ID(1), provider: 'codex', status: 'failed', active: false, sessionId: null, cwd: projectA };
    await assert.rejects(openRow(row, { registry, launcher, home, now: NOW }), /session/);
  });

  test('opens a finished task in a native terminal without sending a prompt', async () => {
    const row = { kind: 'task', id: ID(1), provider: 'codex', status: 'completed', active: false, executionMode: 'managed', sessionId: ID(9), cwd: projectA, model: 'gpt-x' };
    await openRow(row, { registry, launcher, home, now: NOW });
    assert.equal(launches.length, 1);
    assert.equal(launches[0].executable, 'codex.exe');
    assert.deepEqual(launches[0].args, ['resume', ID(9), '-m', 'gpt-x']);
    assert.equal(launches[0].prompt, undefined);
    assert.equal(launches[0].cwd, projectA);
    assert.equal(launches[0].env.SESSION_BRIDGE_TASK_ID, undefined);
  });

  test('points a terminal task to its tab unless forced', async () => {
    const row = { kind: 'task', id: ID(1), provider: 'agy', status: 'completed', active: false, executionMode: 'terminal', sessionId: ID(9), cwd: projectA };
    await assert.rejects(openRow(row, { registry, launcher, home, now: NOW }), /bridge:agy 00000000/);
    await openRow(row, { registry, launcher, home, now: NOW, force: true });
    assert.equal(launches.length, 1);
  });

  test('refuses a session that is live or just active', async () => {
    const live = { kind: 'session', id: ID(3), source: 'claude', live: 'idle', cwd: projectA, updatedAt: ago(600_000) };
    await assert.rejects(openRow(live, { registry, launcher, home, now: NOW }), /開啟/);
    const busy = { kind: 'session', id: ID(4), source: 'codex', live: null, cwd: projectA, updatedAt: ago(5_000) };
    await assert.rejects(openRow(busy, { registry, launcher, home, now: NOW }), /活動/);
    const quiet = { kind: 'session', id: ID(5), source: 'codex', live: null, cwd: projectA, updatedAt: ago(600_000) };
    await openRow(quiet, { registry, launcher, home, now: NOW });
    assert.deepEqual(launches[0].args, ['resume', ID(5)]);
  });

  test('builds a Windows Terminal split pane running the dashboard', () => {
    const spec = buildPaneCommand({ wtPath: 'wt.exe', cwd: projectA, node: 'node.exe', cli: 'C:/x/cli.js', all: true });
    assert.equal(spec.command, 'wt.exe');
    assert.deepEqual(spec.args, ['-w', '0', 'split-pane', '-V', '--title', 'session-bridge', '-d', projectA, 'node.exe', 'C:/x/cli.js', 'top', '--all']);
  });

  test('explains how to run the dashboard when Windows Terminal is missing', () => {
    assert.throws(() => buildPaneCommand({ wtPath: null, cwd: projectA, node: 'node', cli: 'cli.js' }), /session-bridge-cli top/);
  });
});

describe('runDashboard', () => {
  const fakeTerminal = async () => {
    const { PassThrough } = await import('node:stream');
    const input = Object.assign(new PassThrough(), { isTTY: true, raw: [], setRawMode(value) { this.raw.push(value); } });
    const written = [];
    const output = { columns: 60, rows: 12, write: (text) => written.push(text), on() {}, off() {} };
    return { input, output, written };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  test('draws the list, follows a row and restores the terminal on q', async () => {
    const { runDashboard } = await import('../src/dashboard/app.js');
    const { input, output, written } = await fakeTerminal();
    const row = { kind: 'task', id: ID(1), provider: 'codex', status: 'running', active: true, attention: false, title: '儀表板測試', updatedAt: new Date().toISOString(), executionMode: 'managed' };
    const followed = [];
    const done = runDashboard({
      input, output, intervalMs: 10_000,
      collect: async () => ({ generatedAt: Date.now(), all: false, tasks: [row], sessions: [] }),
      readEntries: async (target) => { followed.push(target.id); return [{ role: 'assistant', text: '最新回覆' }]; },
      open: async () => {},
    });
    await tick();
    assert.match(written.join(''), /儀表板測試/);
    input.write('\r');
    await tick();
    assert.deepEqual(followed, [ID(1)]);
    assert.match(written.at(-1), /最新回覆/);
    input.emit('keypress', undefined, { name: 'escape' });
    await tick();
    input.write('q');
    await done;
    assert.deepEqual(input.raw, [true, false]);
    assert.match(written.at(-1), /\x1b\[\?1049l/);
  });

  test('shows why opening failed instead of crashing', async () => {
    const { runDashboard } = await import('../src/dashboard/app.js');
    const { input, output, written } = await fakeTerminal();
    const row = { kind: 'session', id: ID(3), source: 'codex', provider: 'codex', live: null, title: 's', updatedAt: new Date().toISOString() };
    const done = runDashboard({
      input, output, intervalMs: 10_000,
      collect: async () => ({ generatedAt: Date.now(), all: false, tasks: [], sessions: [row] }),
      readEntries: async () => [],
      open: async () => { throw new Error('一分鐘內還有活動'); },
    });
    await tick();
    input.write('o');
    await tick();
    assert.match(written.at(-1), /一分鐘內還有活動/);
    input.write('q');
    await done;
  });

  test('refuses to start without an interactive terminal', async () => {
    const { runDashboard } = await import('../src/dashboard/app.js');
    await assert.rejects(runDashboard({ input: { isTTY: false }, output: {}, collect: async () => ({}) }), /互動式終端/);
  });
});

test('top explains it needs an interactive terminal when stdin is piped', async () => {
  if (process.stdin.isTTY) return;
  await assert.rejects(runCli(['top'], { home }), /互動式終端/);
});
