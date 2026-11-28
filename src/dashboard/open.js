import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { launchInTerminal } from '../terminal.js';

// 剛寫入過的 session 多半還開在某個終端裡，預設不再開第二個
const JUST_ACTIVE_MS = 60 * 1000;
const PANE_TITLE = 'session-bridge';

const refuse = (message) => { throw new Error(message); };

const taskTarget = (row, force) => {
  if (row.active && row.executionMode === 'managed') refuse('這個背景任務仍在執行，回合結束後才能接手。');
  if (!row.sessionId) refuse('這個任務還沒有建立原生 session，無法接手。');
  if (!force && row.executionMode !== 'managed') {
    refuse(`這個任務開在前台終端分頁「bridge:${row.provider} ${row.id.slice(0, 8)}」，請直接切過去；分頁已關閉時按 O 強制接手。`);
  }
  return { source: row.provider, sessionId: row.sessionId, cwd: row.cwd, model: row.model, effort: row.effort };
};

const sessionTarget = (row, force, now) => {
  if (!force && row.live) refuse('這個 session 已在其他視窗開啟，請直接切過去；確定沒有開啟時按 O 強制接手。');
  if (!force && now - Date.parse(row.updatedAt) < JUST_ACTIVE_MS) {
    refuse('這個 session 一分鐘內還有活動，可能仍開在其他終端；確定沒有開啟時按 O 強制接手。');
  }
  return { source: row.source, sessionId: row.id, cwd: row.cwd };
};

const existingDir = async (dir, fallback) =>
  (dir && path.isAbsolute(dir) && (await fs.stat(dir).catch(() => null))?.isDirectory()) ? dir : fallback;

/**
 * 在新的終端分頁以原生 CLI 接續選取的 session，不送出任何 prompt
 * @param {object} row 儀表板的任務列或 session 列
 */
export const openRow = async (row, {
  registry, home, launcher = launchInTerminal, now = Date.now(), force = false, fallbackCwd = process.cwd(),
}) => {
  const target = row.kind === 'task' ? taskTarget(row, force) : sessionTarget(row, force, now);
  const spec = registry.get(target.source).buildLaunchSpec({
    cwd: target.cwd, model: target.model, effort: target.effort, resumeSessionId: target.sessionId,
  });
  return launcher({
    taskDir: path.join(home, 'cache', 'open', `${target.source}-${target.sessionId}`),
    cwd: await existingDir(target.cwd, fallbackCwd),
    title: `bridge:${target.source} ${target.sessionId.slice(0, 8)}`,
    executable: spec.executable,
    args: spec.args,
    env: { SESSION_BRIDGE_HOME: home },
    mode: 'tab',
  });
};

/** 組出在目前 Windows Terminal 視窗右側分割窗格執行儀表板的指令 */
export const buildPaneCommand = ({ wtPath, cwd, node, cli, all = false }) => {
  if (!wtPath) refuse('找不到 Windows Terminal（wt），請在另一個終端直接執行 session-bridge-cli top。');
  return {
    command: wtPath,
    args: ['-w', '0', 'split-pane', '-V', '--title', PANE_TITLE, '-d', cwd, node, cli, 'top', ...(all ? ['--all'] : [])],
  };
};

export const openDashboardPane = async (options, spawnFn = spawn) => {
  const spec = buildPaneCommand(options);
  const child = spawnFn(spec.command, spec.args, { detached: true, stdio: 'ignore', windowsHide: false });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  return '已在右側分割窗格開啟 session-bridge 儀表板。';
};
