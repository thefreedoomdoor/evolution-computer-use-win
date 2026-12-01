import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Background typing picks its target from the window itself: the thread's own focus when the window has one, else the
// window's first visible text control, else a refusal. This compiles the real IsTextControl / TypingTarget / Type
// methods out of the helper source inside a stub Desk, so the assertions run against production code rather than a
// copy of it. The fixture opens no window, starts no helper and posts nothing outside its own stub.
test('background typing posts to the window\'s own text control and refuses a window that has none', {
  skip: process.platform !== 'win32' && 'requires Windows PowerShell to compile the helper',
}, () => {
  const source = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
  const fixture = fileURLToPath(new URL('./fixtures/desktop-background-type.ps1', import.meta.url));
  const root = process.env.SystemRoot;
  assert.ok(root, 'Windows SystemRoot is needed to locate PowerShell');
  const powershell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const result = spawnSync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', fixture, '-Source', source,
  ], { windowsHide: true, encoding: 'utf8', timeout: 120_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, 'offline background-typing assertions failed\n' + (result.stdout ?? '') + (result.stderr ?? ''));
  assert.equal((result.stdout ?? '').trim(), 'DESKTOP_BACKGROUND_TYPE_OK 31');
});
