import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { withFileLock } from '../file-lock.js';
import { isActive } from '../managed-task.js';
import { lookupSession } from '../providers/registry.js';
import { currentTaskState } from '../tasks.js';
import { detectWindowsTerminal, launchInTerminal } from '../terminal.js';
import { readJsonOr } from '../util.js';

// 剛寫入過的 session 多半還開在某個終端裡
const JUST_ACTIVE_MS = 60 * 1000;
// 從儀表板開過的 session，這段時間內再開要明確強制
const REOPEN_GUARD_MS = 10 * 60 * 1000;
const PANE_TITLE = 'session-bridge';
const FORCE_HINT = '確定沒有開啟時按 O 強制接手。';

const refuse = (message) => { throw new Error(message); };

// Windows Terminal 會把參數裡的分號當成下一個子命令的開頭
const assertWtSafe = (...values) => {
  if (values.some((value) => String(value).includes(';'))) refuse('路徑含有分號（;），Windows Terminal 會把它當成指令分隔，無法安全開啟。');
};

const taskTarget = async (row, { store, force }) => {
  const task = currentTaskState(await store.read(row.id));
  if (task.executionMode === 'managed' && isActive(task)) refuse('這個背景任務仍在執行，回合結束後才能接手。');
  const sessionId = task.sessions?.[task.provider];
  if (!sessionId) refuse('這個任務還沒有建立原生 session，無法接手。');
  if (!force && task.executionMode !== 'managed') {
    refuse(`這個任務開在前台終端分頁「bridge:${task.provider} ${task.id.slice(0, 8)}」，請直接切過去；分頁已關閉時按 O 強制接手。`);
  }
  return { source: task.provider, sessionId, cwd: task.cwd, model: task.model, effort: task.effort };
};

const sessionTarget = async (row, { registry, force }) => {
  const provider = registry.get(row.source);
  if (!force && !provider.liveSessions) refuse(`無法確認這個 ${row.source} session 是否仍開在其他終端；${FORCE_HINT}`);
  const live = provider.liveSessions ? await provider.liveSessions() : [];
  if (!force && live.some((item) => item.id === String(row.id).toLowerCase())) refuse(`這個 session 已在其他視窗開啟，請直接切過去；${FORCE_HINT}`);
  return { source: row.source, sessionId: row.id, cwd: row.cwd, file: row.file };
};

const refuseIfJustActive = async (registry, target, now) => {
  const file = target.file ?? (await lookupSession(registry.get(target.source), target.sessionId))?.file;
  const stat = file ? await fs.stat(file).catch(() => null) : null;
  if (stat && now - stat.mtimeMs < JUST_ACTIVE_MS) refuse(`這個 session 一分鐘內還有活動，可能仍開在其他終端；${FORCE_HINT}`);
};

const requireDir = async (dir) => {
  const stat = dir && path.isAbsolute(dir) ? await fs.stat(dir).catch(() => null) : null;
  if (!stat?.isDirectory()) refuse(`找不到這個 session 的工作目錄：${dir || '（未記錄）'}`);
  return dir;
};

// 同一把鎖內檢查與寫入標記並啟動，連按兩次或兩個儀表板同時開也只會開出一個
const claimAndLaunch = async ({ dir, force, now }, launch) => withFileLock(path.join(dir, 'open.lock'), async () => {
  const marker = path.join(dir, 'opened.json');
  const previous = await readJsonOr(marker, null).catch(() => null);
  if (!force && previous && now - previous.at < REOPEN_GUARD_MS) refuse(`這個 session 剛從儀表板開啟過；若那個分頁已關閉，按 O 強制接手。`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(marker, JSON.stringify({ at: now }));
  return launch();
}, { timeoutMs: 1000 });

/**
 * 在新的 Windows Terminal 分頁以原生 CLI 接續選取的 session，不送出任何 prompt；開啟前重新確認狀態
 * @param {object} row 儀表板的任務列或 session 列
 */
export const openRow = async (row, {
  registry, store, home, launcher = launchInTerminal, now = Date.now(), force = false,
  wtPath = detectWindowsTerminal(), platform = process.platform,
}) => {
  const target = row.kind === 'task' ? await taskTarget(row, { store, force }) : await sessionTarget(row, { registry, force });
  if (!registry.isValidSessionId(target.source, target.sessionId)) refuse('session id 格式不正確，拒絕開啟。');
  const cwd = await requireDir(target.cwd);
  assertWtSafe(cwd);
  if (platform === 'win32' && !wtPath) refuse('找不到 Windows Terminal（wt），無法安全開啟新分頁。');
  if (!force) await refuseIfJustActive(registry, target, now);
  const dir = path.join(home, 'cache', 'open', `${target.source}-${target.sessionId.toLowerCase()}`);
  assertWtSafe(dir);
  const spec = registry.get(target.source).buildLaunchSpec({
    cwd, model: target.model, effort: target.effort, resumeSessionId: target.sessionId,
  });
  return claimAndLaunch({ dir, force, now }, () => launcher({
    taskDir: dir,
    cwd,
    title: `bridge:${target.source} ${target.sessionId.slice(0, 8)}`,
    executable: spec.executable,
    args: spec.args,
    env: { SESSION_BRIDGE_HOME: home },
    mode: 'tab',
    wtPath,
  }));
};

/** 組出在目前 Windows Terminal 視窗右側分割窗格執行儀表板的指令 */
export const buildPaneCommand = ({ wtPath, cwd, node, cli, all = false, intervalMs }) => {
  if (!wtPath) refuse('找不到 Windows Terminal（wt），請在另一個終端直接執行 session-bridge-cli top。');
  assertWtSafe(cwd, node, cli);
  return {
    command: wtPath,
    args: [
      '-w', '0', 'split-pane', '-V', '--title', PANE_TITLE, '-d', cwd, node, cli, 'top',
      ...(intervalMs ? ['--interval', String(intervalMs)] : []),
      ...(all ? ['--all'] : []),
    ],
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
