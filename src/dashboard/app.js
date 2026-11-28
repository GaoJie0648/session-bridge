import readline from 'node:readline';

import { renderFollow, renderList } from './render.js';
import { initialState, reduce } from './state.js';

const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l';
const LEAVE_SCREEN = '\x1b[?25h\x1b[?1049l';
const HOME = '\x1b[H';
const CLEAR_LINE = '\x1b[K';
const CLEAR_BELOW = '\x1b[J';
const DEFAULT_INTERVAL_MS = 2000;

const errorText = (error) => (error instanceof Error ? error.message : String(error));

/**
 * 執行互動式儀表板，直到使用者按 q 或 Ctrl+C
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
  let busy = false;
  let timer = null;
  let closed = false;

  const size = () => ({ width: Math.max(20, (output.columns ?? 80) - 1), height: Math.max(5, output.rows ?? 24) });
  const draw = () => {
    if (closed) return;
    const lines = state.view === 'follow'
      ? renderFollow(state.follow, entries, { ...size(), message: state.message })
      : renderList(snapshot, state, { ...size(), now: Date.now() });
    output.write(`${HOME}${lines.map((line) => `${line}${CLEAR_LINE}`).join('\r\n')}${CLEAR_BELOW}`);
  };
  const note = (message) => { state = { ...state, message }; };

  const refresh = async () => {
    if (busy) return;
    busy = true;
    try {
      snapshot = await collect(state.all);
      if (state.view === 'follow') entries = await readEntries(state.follow);
    } catch (error) {
      note(`刷新失敗：${errorText(error)}`);
    } finally {
      busy = false;
      draw();
    }
  };

  const finish = () => {
    closed = true;
    clearInterval(timer);
    input.off('keypress', onKey);
    output.off?.('resize', draw);
    input.setRawMode(false);
    input.pause();
    output.write(LEAVE_SCREEN);
    resolve();
  };

  const runEffect = async (effect) => {
    if (effect.type === 'quit') return finish();
    if (effect.type === 'refresh') return refresh();
    if (effect.type === 'follow') {
      entries = [];
      return refresh();
    }
    try {
      await open(effect.row, effect.force);
      note('已在新的終端分頁開啟。');
    } catch (error) {
      note(errorText(error));
    }
    return draw();
  };

  function onKey(_text, key = {}) {
    const next = reduce(state, key, snapshot);
    state = next.state;
    if (next.effect) runEffect(next.effect).catch((error) => { note(errorText(error)); draw(); });
    else draw();
  }

  readline.emitKeypressEvents(input);
  input.setRawMode(true);
  input.resume();
  input.on('keypress', onKey);
  output.on?.('resize', draw);
  output.write(ENTER_SCREEN);
  timer = setInterval(refresh, intervalMs);
  refresh();
});
