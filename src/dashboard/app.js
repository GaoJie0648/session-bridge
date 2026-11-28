import readline from 'node:readline';

import { renderFollow, renderList } from './render.js';
import { initialState, reduce } from './state.js';
import { clip } from './text.js';

const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l';
const LEAVE_SCREEN = '\x1b[?25h\x1b[?1049l';
const HOME = '\x1b[H';
const CLEAR_LINE = '\x1b[K';
const CLEAR_BELOW = '\x1b[J';
const DEFAULT_INTERVAL_MS = 2000;

const errorText = (error) => (error instanceof Error ? error.message : String(error));
const rowKey = (row) => (row ? `${row.kind}:${row.provider}:${row.id}` : null);
const rowsOf = (snapshot) => [...snapshot.tasks, ...snapshot.sessions];

/**
 * 執行互動式儀表板，直到使用者按 q、Ctrl+C 或輸入結束；任何離開路徑都會還原終端
 * @param {{ collect: (all: boolean) => Promise<object>, all?: boolean, readEntries: (row: object) => Promise<object[]>,
 *   open: (row: object, force: boolean) => Promise<unknown>, input?: object, output?: object, intervalMs?: number }} deps
 */
export const runDashboard = ({
  collect, readEntries, open, input = process.stdin, output = process.stdout, intervalMs = DEFAULT_INTERVAL_MS, all = false,
}) => new Promise((resolve, reject) => {
  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    reject(new Error('儀表板需要在互動式終端執行；可改用 session-bridge-cli tasks 查看任務。'));
    return;
  }
  let state = { ...initialState(), all };
  let snapshot = { generatedAt: Date.now(), all, tasks: [], sessions: [] };
  let entries = [];
  let refreshing = false;
  let queued = false;
  let opening = false;
  let timer = null;
  let closed = false;

  const size = () => ({ width: Math.max(20, (output.columns ?? 80) - 1), height: Math.max(5, output.rows ?? 24) });
  const draw = () => {
    if (closed) return;
    const { width, height } = size();
    try {
      const lines = state.view === 'follow'
        ? renderFollow(state.follow, entries, { width, height, message: state.message })
        : renderList(snapshot, state, { width, height, now: Date.now() });
      output.write(`${HOME}${lines.map((line) => `${line}${CLEAR_LINE}`).join('\r\n')}${CLEAR_BELOW}`);
    } catch (error) {
      output.write(`${HOME}${clip(`畫面繪製失敗：${errorText(error)}`, width)}${CLEAR_BELOW}`);
    }
  };
  const note = (message) => { state = { ...state, message }; };

  // 選取以穩定的列識別保留，列表重排時不會跳到別的 session
  const applySnapshot = (next) => {
    const selectedKey = rowKey(rowsOf(snapshot)[state.selected]);
    const index = rowsOf(next).findIndex((row) => rowKey(row) === selectedKey);
    snapshot = next;
    if (index >= 0) state = { ...state, selected: index };
  };

  const refresh = async () => {
    if (refreshing) {
      queued = true;
      return;
    }
    refreshing = true;
    const asked = { all: state.all, follow: rowKey(state.follow) };
    try {
      const next = await collect(asked.all);
      if (asked.all === state.all) applySnapshot(next);
      if (asked.follow && asked.follow === rowKey(state.follow)) {
        const read = await readEntries(state.follow);
        if (asked.follow === rowKey(state.follow)) entries = read;
      }
    } catch (error) {
      note(`刷新失敗：${errorText(error)}`);
    } finally {
      refreshing = false;
      draw();
    }
    if (queued && !closed) {
      queued = false;
      await refresh();
    }
  };

  function finish() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    input.off('keypress', onKey);
    input.off('end', finish);
    output.off?.('resize', draw);
    try {
      input.setRawMode(false);
      input.pause();
    } finally {
      output.write(LEAVE_SCREEN);
      resolve();
    }
  }

  const runOpen = async ({ row, force }) => {
    if (opening) return note('正在開啟上一個 session，請稍候。');
    opening = true;
    try {
      await open(row, force);
      note('已在新的終端分頁開啟。');
    } catch (error) {
      note(errorText(error));
    } finally {
      opening = false;
    }
    return undefined;
  };

  const runEffect = async (effect) => {
    if (effect.type === 'quit') return finish();
    if (effect.type === 'refresh') return refresh();
    if (effect.type === 'follow') {
      entries = [];
      draw();
      return refresh();
    }
    draw();
    await runOpen(effect);
    return draw();
  };

  function onKey(_text, key = {}) {
    try {
      const next = reduce(state, key, snapshot);
      state = next.state;
      if (next.effect) runEffect(next.effect).catch((error) => { note(errorText(error)); draw(); });
      else draw();
    } catch (error) {
      note(errorText(error));
      draw();
    }
  }

  try {
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    input.on('keypress', onKey);
    input.once('end', finish);
    output.on?.('resize', draw);
    output.write(ENTER_SCREEN);
    timer = setInterval(refresh, intervalMs);
    refresh();
  } catch (error) {
    finish();
    reject(error);
  }
});
