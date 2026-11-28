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
import { ownerFile, taskOwnerFile } from '../src/session-owner.js';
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

  test('keeps a background task whose worker died long after its last update waiting for you', async () => {
    await addTask({ n: 5, status: 'running', executionMode: 'managed', managedPid: 2 ** 31 - 2, updatedAt: ago(3 * 3_600_000) });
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
  let live = [];
  let files = {};
  let bin = {};
  let scripts = {};
  const registry = {
    isValidSessionId: (source, id) => /^[0-9a-f-]{36}$/.test(id),
    get: (name) => ({
      liveSessions: name === 'claude' ? async () => live : undefined,
      findSession: async (id) => (files[id] ? { id, file: files[id] } : null),
      listSessions: async () => [],
      buildLaunchSpec: ({ resumeSessionId, model }) => ({ executable: bin[name] ?? process.execPath, args: [...(scripts[name] ? [scripts[name]] : []), 'resume', resumeSessionId, ...(model ? ['-m', model] : [])], promptFlag: null }),
    }),
  };
  const launcher = async (options) => { launches.push(options); return { launcher: 'wt:tab' }; };
  const open = (row, options = {}) => openRow(row, { registry, store, launcher, home, now: Date.now(), wtPath: 'wt.exe', ...options });
  const taskRow = (n) => ({ kind: 'task', id: ID(n), provider: 'codex' });
  const oldFile = async (name) => {
    const file = path.join(home, name);
    await fs.writeFile(file, '{}');
    const old = new Date(Date.now() - 600_000);
    await fs.utimes(file, old, old);
    return file;
  };
  beforeEach(() => { launches.length = 0; live = []; files = {}; bin = {}; scripts = {}; });

  test('re-reads the task and refuses one that is running now, even with force', async () => {
    await addTask({ n: 1, status: 'running', executionMode: 'managed', managedPid: process.pid, sessions: { codex: ID(9) } });
    await assert.rejects(open({ ...taskRow(1), status: 'completed', active: false }, { force: true }), /執行/);
    assert.equal(launches.length, 0);
  });

  test('re-checks the task inside the claim when a resume_task started it in the meantime', async () => {
    files[ID(9)] = await oldFile('codex.jsonl');
    await addTask({ n: 1, status: 'completed', executionMode: 'managed', sessions: { codex: ID(9) } });
    let reads = 0;
    const racing = {
      dir: store.dir,
      read: async (id) => {
        reads += 1;
        if (reads === 2) await store.update(id, { status: 'launched', managedPid: process.pid });
        return store.read(id);
      },
    };
    await assert.rejects(open(taskRow(1), { store: racing }), /執行/);
    assert.equal(launches.length, 0);
  });

  test('refuses a task that has no native session yet', async () => {
    await addTask({ n: 1, status: 'failed', executionMode: 'managed' });
    await assert.rejects(open(taskRow(1)), /session/);
  });

  test('opens a finished background task in a native terminal without a prompt', async () => {
    files[ID(9)] = await oldFile('codex.jsonl');
    await addTask({ n: 1, status: 'completed', executionMode: 'managed', sessions: { codex: ID(9) }, model: 'gpt-x' });
    await open(taskRow(1));
    assert.equal(launches.length, 1);
    assert.equal(launches[0].executable, process.execPath);
    assert.deepEqual(launches[0].ownerFiles, [ownerFile(home, 'codex', ID(9))]);
    assert.deepEqual(launches[0].args, ['resume', ID(9), '-m', 'gpt-x']);
    assert.equal(launches[0].prompt, undefined);
    assert.equal(launches[0].cwd, projectA);
    assert.equal(launches[0].wtPath, 'wt.exe');
    assert.equal(launches[0].env.SESSION_BRIDGE_TASK_ID, undefined);
  });

  test('two racing opens start one terminal, and force cannot skip the launch window', async () => {
    files[ID(9)] = await oldFile('codex.jsonl');
    await addTask({ n: 1, status: 'completed', executionMode: 'managed', sessions: { codex: ID(9) } });
    const results = await Promise.allSettled([open(taskRow(1)), open(taskRow(1))]);
    assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
    assert.match(results.find((r) => r.status === 'rejected').reason.message, /正在開啟中/);
    await assert.rejects(open(taskRow(1), { force: true }), /正在開啟中/);
    await open(taskRow(1), { now: Date.now() + 31_000 });
    assert.equal(launches.length, 2);
  });

  test('a session whose launcher is still running cannot be opened again, even with force', async () => {
    files[ID(9)] = await oldFile('codex.jsonl');
    await addTask({ n: 1, status: 'completed', executionMode: 'managed', sessions: { codex: ID(9) } });
    await fs.mkdir(path.dirname(ownerFile(home, 'codex', ID(9))), { recursive: true });
    await fs.writeFile(ownerFile(home, 'codex', ID(9)), String(process.pid));
    await assert.rejects(open(taskRow(1), { force: true }), new RegExp(`PID ${process.pid}`));
    await fs.writeFile(ownerFile(home, 'codex', ID(9)), String(2 ** 31 - 2));
    await open(taskRow(1));
    assert.equal(launches.length, 1);
  });

  test('refuses a session written to within the last minute unless forced', async () => {
    files[ID(9)] = path.join(home, 'fresh.jsonl');
    await fs.writeFile(files[ID(9)], '{}');
    await addTask({ n: 1, status: 'completed', executionMode: 'managed', sessions: { codex: ID(9) } });
    await assert.rejects(open(taskRow(1)), /一分鐘內/);
  });

  test('points a terminal task to its tab unless forced', async () => {
    files[ID(9)] = await oldFile('agy.jsonl');
    await addTask({ n: 1, provider: 'agy', status: 'completed', executionMode: 'terminal', sessions: { agy: ID(9) } });
    await assert.rejects(open({ ...taskRow(1), provider: 'agy' }), /bridge:agy 00000000/);
    await open({ ...taskRow(1), provider: 'agy' }, { force: true });
    assert.equal(launches.length, 1);
  });

  test('a terminal task with a live launcher is refused even with force, and opens once it has exited', async () => {
    files[ID(9)] = await oldFile('agy.jsonl');
    await addTask({ n: 2, provider: 'agy', status: 'completed', executionMode: 'terminal', sessions: { agy: ID(9) } });
    const row = { ...taskRow(2), provider: 'agy' };
    await fs.writeFile(taskOwnerFile(store.dir(ID(2))), String(process.pid));
    await assert.rejects(open(row, { force: true }), new RegExp(`PID ${process.pid}`));
    await fs.writeFile(taskOwnerFile(store.dir(ID(2))), String(2 ** 31 - 2));
    await open(row);
    assert.equal(launches.length, 1);
  });

  test('re-checks Claude live status before opening a session', async () => {
    const file = await oldFile('claude.jsonl');
    const row = { kind: 'session', id: ID(3), source: 'claude', live: null, cwd: projectA, file };
    live = [{ id: ID(3), status: 'idle' }];
    await assert.rejects(open(row), /其他視窗/);
    live = [];
    await open(row);
    assert.equal(launches.length, 1);
  });

  test('always asks for force on Codex or agy sessions it cannot confirm are closed', async () => {
    const file = await oldFile('codex.jsonl');
    const row = { kind: 'session', id: ID(5), source: 'codex', live: null, cwd: projectA, file };
    await assert.rejects(open(row), /無法確認/);
    await open(row, { force: true });
    assert.deepEqual(launches[0].args, ['resume', ID(5)]);
  });

  test('refuses invalid session ids, missing or unsafe directories, and missing Windows Terminal', async () => {
    const file = await oldFile('claude.jsonl');
    const row = { kind: 'session', id: ID(3), source: 'claude', live: null, cwd: projectA, file };
    await assert.rejects(open({ ...row, id: `x’y-${ID(3)}` }), /id/);
    await assert.rejects(open({ ...row, cwd: path.join(projectA, 'missing') }), /工作目錄/);
    const semicolon = path.join(projectA, 'a;b');
    await fs.mkdir(semicolon);
    await assert.rejects(open({ ...row, cwd: semicolon }), /;/);
    await assert.rejects(open(row, { wtPath: null, platform: 'win32' }), /Windows Terminal/);
    await assert.rejects(open({ ...row, cwd: '\\\\evil-host\\share\\repo' }, { platform: 'win32' }), /本機/);
    await assert.rejects(open({ ...row, cwd: '//evil-host/share/repo' }, { platform: 'win32' }), /本機/);
    bin = { claude: 'claude' };
    await assert.rejects(open(row), /安裝路徑/);
    bin = {};
    scripts = { claude: 'codex.js' };
    await assert.rejects(open(row), /安裝路徑/);
    scripts = {};
    const link = path.join(projectB, 'link');
    await fs.symlink(projectA, link, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(open({ ...row, cwd: link }), /符號連結或 junction/);
    assert.equal(launches.length, 0);
  });

  test('builds a Windows Terminal split pane running the dashboard', () => {
    const spec = buildPaneCommand({ wtPath: 'wt.exe', cwd: projectA, node: 'node.exe', cli: 'C:/x/cli.js', all: true, intervalMs: 5000 });
    assert.equal(spec.command, 'wt.exe');
    assert.deepEqual(spec.args, ['-w', '0', 'split-pane', '-V', '--title', 'session-bridge', '-d', projectA, 'node.exe', 'C:/x/cli.js', 'top', '--interval', '5000', '--all']);
  });

  test('refuses a split pane when Windows Terminal is missing or a path contains a semicolon', () => {
    assert.throws(() => buildPaneCommand({ wtPath: null, cwd: projectA, node: 'node', cli: 'cli.js' }), /session-bridge-cli top/);
    assert.throws(() => buildPaneCommand({ wtPath: 'wt.exe', cwd: 'C:/a;b', node: 'node', cli: 'cli.js' }), /;/);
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

  test('ignores a slow transcript read that finishes after switching to another session', async () => {
    const { runDashboard } = await import('../src/dashboard/app.js');
    const { input, output, written } = await fakeTerminal();
    const rowA = { kind: 'session', id: ID(1), provider: 'codex', source: 'codex', live: null, title: 'A', updatedAt: new Date().toISOString() };
    const rowB = { ...rowA, id: ID(2), title: 'B' };
    let releaseA;
    const done = runDashboard({
      input, output, intervalMs: 10_000,
      collect: async () => ({ generatedAt: Date.now(), all: false, tasks: [], sessions: [rowA, rowB] }),
      readEntries: (row) => (row.id === ID(1)
        ? new Promise((resolve) => { releaseA = () => resolve([{ role: 'assistant', text: 'A 的舊內容' }]); })
        : Promise.resolve([{ role: 'assistant', text: 'B 的內容' }])),
      open: async () => {},
    });
    await tick();
    input.emit('keypress', undefined, { name: 'return' });
    await tick();
    input.emit('keypress', undefined, { name: 'escape' });
    input.emit('keypress', undefined, { name: 'down' });
    input.emit('keypress', undefined, { name: 'return' });
    releaseA();
    await tick();
    await tick();
    assert.match(written.at(-1), /B 的內容/);
    assert.doesNotMatch(written.at(-1), /A 的舊內容/);
    input.emit('keypress', undefined, { name: 'c', ctrl: true });
    await done;
  });

  test('survives a huge multi-line message and restores the terminal when input ends', async () => {
    const { runDashboard } = await import('../src/dashboard/app.js');
    const { input, output, written } = await fakeTerminal();
    const row = { kind: 'session', id: ID(3), provider: 'codex', source: 'codex', live: null, title: 's', updatedAt: new Date().toISOString() };
    const done = runDashboard({
      input, output, intervalMs: 10_000,
      collect: async () => ({ generatedAt: Date.now(), all: false, tasks: [], sessions: [row] }),
      readEntries: async () => [{ role: 'assistant', text: `${'行\n'.repeat(300_000)}最後一行` }],
      open: async () => {},
    });
    await tick();
    input.emit('keypress', undefined, { name: 'return' });
    await tick();
    assert.match(written.at(-1), /最後一行/);
    input.end();
    await done;
    assert.deepEqual(input.raw, [true, false]);
    assert.match(written.at(-1), /\x1b\[\?1049l/);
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
