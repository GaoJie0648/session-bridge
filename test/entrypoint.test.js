import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-bridge-link-'));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

// npm link 與 npm i -g 的 bin 會經過連結指到 src；從連結路徑執行時入口仍要啟動
test('the CLI runs when started through a linked directory', () => {
  const link = path.join(dir, 'linked');
  fs.symlinkSync(path.resolve('.'), link, process.platform === 'win32' ? 'junction' : 'dir');

  const result = spawnSync(process.execPath, [path.join(link, 'src', 'cli.js'), '--help'], { encoding: 'utf8' });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /session-bridge-cli/);
});
