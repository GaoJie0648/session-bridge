import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { isActive } from '../managed-task.js';
import { lookupSession } from '../providers/registry.js';
import { claimSession, openDir, ownedMessage, ownerFile, ownerState, taskOwnerFile } from '../session-owner.js';
import { currentTaskState } from '../tasks.js';
import { detectWindowsTerminal, launchInTerminal } from '../terminal.js';

// 剛寫入過的 session 多半還開在某個終端裡
const JUST_ACTIVE_MS = 60 * 1000;
const PANE_TITLE = 'session-bridge';
const FORCE_HINT = '確定沒有開啟時按 O 強制接手。';
const WINDOWS_LOCAL_PATH = /^[A-Za-z]:[\\/]/;
const SCRIPT_ENTRY = /\.[cm]?js$/i;

const refuse = (message) => { throw new Error(message); };

// Windows Terminal 會把參數裡的分號當成下一個子命令的開頭
const assertWtSafe = (...values) => {
  if (values.some((value) => String(value).includes(';'))) refuse('路徑含有分號（;），Windows Terminal 會把它當成指令分隔，無法安全開啟。');
};

const assertLocalPath = (target, platform, what) => {
  if (!target || !path.isAbsolute(target)) refuse(`${what}不是完整的絕對路徑：${target || '（未記錄）'}`);
  if (platform === 'win32' && !WINDOWS_LOCAL_PATH.test(target)) refuse(`${what}不是本機磁碟路徑：${target}`);
};

// 工作目錄來自 session 紀錄；網路分享光是 stat 就可能送出 SMB 驗證，所以先確認是本機路徑，
// 再逐段以 lstat（不跟隨連結）確認沒有符號連結或 junction 把路徑導到別處
const requireDir = async (dir, platform) => {
  assertLocalPath(dir, platform, '這個 session 的工作目錄');
  assertWtSafe(dir);
  const resolved = path.resolve(dir);
  const { root } = path.parse(resolved);
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let stat = await fs.lstat(root).catch(() => null);
  for (let index = 1; index <= parts.length; index += 1) {
    const prefix = path.join(root, ...parts.slice(0, index));
    stat = await fs.lstat(prefix).catch(() => null);
    if (!stat) refuse(`找不到這個 session 的工作目錄：${dir}`);
    if (stat.isSymbolicLink()) refuse(`工作目錄的路徑含有符號連結或 junction（${prefix}），為避免被導到網路位置，請改在原生 CLI 中直接續接。`);
  }
  if (!stat?.isDirectory()) refuse(`找不到這個 session 的工作目錄：${dir}`);
  return dir;
};

// 執行檔與腳本入口都要是已安裝的本機絕對路徑；相對路徑會從 session 的工作目錄解析，可能執行到專案裡的同名程式
const requireLaunchable = async ({ executable, args }, source, platform) => {
  const entries = [executable, ...(SCRIPT_ENTRY.test(args[0] ?? '') ? [args[0]] : [])];
  for (const entry of entries) {
    const local = path.isAbsolute(entry) && (platform !== 'win32' || WINDOWS_LOCAL_PATH.test(entry));
    if (!local || !(await fs.stat(entry).catch(() => null))?.isFile()) {
      refuse(`找不到 ${source} 的安裝路徑，無法安全接手；請確認已安裝，或以 SESSION_BRIDGE_${source.toUpperCase()} 指定執行檔的完整路徑。`);
    }
  }
};

const taskTarget = async (row, { store, force }) => {
  const task = currentTaskState(await store.read(row.id));
  if (task.executionMode === 'managed' && isActive(task)) refuse('這個背景任務仍在執行，回合結束後才能接手。');
  const sessionId = task.sessions?.[task.provider];
  if (!sessionId) refuse('這個任務還沒有建立原生 session，無法接手。');
  const owner = await ownerState(taskOwnerFile(store.dir(task.id)));
  if (owner.state === 'alive') refuse(ownedMessage(owner.pid));
  // 舊版啟動的前台分頁沒有持有者紀錄，無法確認是否已關閉
  if (!force && task.executionMode !== 'managed' && owner.state === 'unknown') {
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

/**
 * 在新的 Windows Terminal 分頁以原生 CLI 接續選取的 session，不送出任何 prompt；開啟前重新確認狀態。
 * 已確認仍開著或正在開啟的 session 一律拒絕；O（force）只略過無法確認的情況
 * @param {object} row 儀表板的任務列或 session 列
 */
export const openRow = async (row, {
  registry, store, home, launcher = launchInTerminal, now = Date.now(), force = false,
  wtPath = detectWindowsTerminal(), platform = process.platform,
}) => {
  const target = row.kind === 'task' ? await taskTarget(row, { store, force }) : await sessionTarget(row, { registry, force });
  if (!registry.isValidSessionId(target.source, target.sessionId)) refuse('session id 格式不正確，拒絕開啟。');
  const cwd = await requireDir(target.cwd, platform);
  if (platform === 'win32' && !wtPath) refuse('找不到 Windows Terminal（wt），無法安全開啟新分頁。');
  if (!force) await refuseIfJustActive(registry, target, now);
  const dir = openDir(home, target.source, target.sessionId);
  assertWtSafe(dir);
  const spec = registry.get(target.source).buildLaunchSpec({
    cwd, model: target.model, effort: target.effort, resumeSessionId: target.sessionId,
  });
  await requireLaunchable(spec, target.source, platform);
  return claimSession({ home, source: target.source, id: target.sessionId, now }, async () => {
    // 鎖外讀到的任務狀態可能已被同時進行的 resume_task 改掉，鎖內再確認一次
    if (row.kind === 'task') {
      const current = await taskTarget(row, { store, force });
      if (current.source !== target.source || current.sessionId !== target.sessionId) refuse('任務的 session 剛剛變更，請重新整理後再試。');
    }
    return launchFor({ target, dir, cwd, spec, home, wtPath, launcher });
  });
};

const launchFor = ({ target, dir, cwd, spec, home, wtPath, launcher }) => launcher({
  taskDir: dir,
  cwd,
  title: `bridge:${target.source} ${target.sessionId.slice(0, 8)}`,
  executable: spec.executable,
  args: spec.args,
  env: { SESSION_BRIDGE_HOME: home },
  mode: 'tab',
  wtPath,
  ownerFiles: [ownerFile(home, target.source, target.sessionId)],
});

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
