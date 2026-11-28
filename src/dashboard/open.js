import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import { withFileLock } from '../file-lock.js';
import { isActive } from '../managed-task.js';
import { lookupSession } from '../providers/registry.js';
import { liveOwner, ownedMessage, ownerFile } from '../session-owner.js';
import { currentTaskState } from '../tasks.js';
import { detectWindowsTerminal, launchInTerminal } from '../terminal.js';
import { readJsonOr } from '../util.js';

// 剛寫入過的 session 多半還開在某個終端裡
const JUST_ACTIVE_MS = 60 * 1000;
// 啟動腳本寫下持有者 PID 之前的空檔；這段時間內一律視為啟動中
const LAUNCHING_MS = 30 * 1000;
const PANE_TITLE = 'session-bridge';
const FORCE_HINT = '確定沒有開啟時按 O 強制接手。';
const WINDOWS_LOCAL_PATH = /^[A-Za-z]:[\\/]/;

const refuse = (message) => { throw new Error(message); };

// Windows Terminal 會把參數裡的分號當成下一個子命令的開頭
const assertWtSafe = (...values) => {
  if (values.some((value) => String(value).includes(';'))) refuse('路徑含有分號（;），Windows Terminal 會把它當成指令分隔，無法安全開啟。');
};

// 工作目錄來自 session 紀錄；網路分享路徑光是 stat 就可能送出 SMB 驗證，所以在任何檔案系統存取前擋下
const assertLocalPath = (dir, platform) => {
  if (!dir || !path.isAbsolute(dir)) refuse(`找不到這個 session 的工作目錄：${dir || '（未記錄）'}`);
  if (platform === 'win32' && !WINDOWS_LOCAL_PATH.test(dir)) refuse(`只接手本機磁碟上的 session，這個工作目錄不是本機路徑：${dir}`);
};

const requireDir = async (dir, platform) => {
  assertLocalPath(dir, platform);
  if (!(await fs.stat(dir).catch(() => null))?.isDirectory()) refuse(`找不到這個 session 的工作目錄：${dir}`);
  assertWtSafe(dir);
  return dir;
};

// 執行檔要是已安裝的絕對路徑；裸指令名稱在 Windows 會先找工作目錄，可能執行到專案裡的同名程式
const requireExecutable = async (executable, source) => {
  const stat = path.isAbsolute(executable) ? await fs.stat(executable).catch(() => null) : null;
  if (!stat?.isFile()) refuse(`找不到 ${source} 的安裝路徑，無法安全接手；請確認已安裝，或以 SESSION_BRIDGE_${source.toUpperCase()} 指定執行檔的完整路徑。`);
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

// 同一把鎖內確認沒有持有者、不在啟動中，再寫標記並啟動；確認得到的衝突連 O 也不放行
const claimAndLaunch = async ({ home, target, dir, now }, launch) => withFileLock(path.join(dir, 'open.lock'), async () => {
  const owner = await liveOwner(home, target.source, target.sessionId);
  if (owner) refuse(ownedMessage(owner));
  const marker = path.join(dir, 'opened.json');
  const previous = await readJsonOr(marker, null).catch(() => null);
  if (previous && now - previous.at < LAUNCHING_MS) refuse('這個 session 正在從儀表板開啟，請稍候再試。');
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
  const cwd = await requireDir(target.cwd, platform);
  if (platform === 'win32' && !wtPath) refuse('找不到 Windows Terminal（wt），無法安全開啟新分頁。');
  if (!force) await refuseIfJustActive(registry, target, now);
  const dir = path.join(home, 'cache', 'open', `${target.source}-${target.sessionId.toLowerCase()}`);
  assertWtSafe(dir);
  const spec = registry.get(target.source).buildLaunchSpec({
    cwd, model: target.model, effort: target.effort, resumeSessionId: target.sessionId,
  });
  await requireExecutable(spec.executable, target.source);
  return claimAndLaunch({ home, target, dir, now }, () => launcher({
    taskDir: dir,
    cwd,
    title: `bridge:${target.source} ${target.sessionId.slice(0, 8)}`,
    executable: spec.executable,
    args: spec.args,
    env: { SESSION_BRIDGE_HOME: home },
    mode: 'tab',
    wtPath,
    ownerFile: ownerFile(home, target.source, target.sessionId),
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
