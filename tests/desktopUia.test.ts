// tests/desktopUia.test.ts
// One end-to-end run of UI Automation against a window this process builds itself: a real WinForms window, the real
// helper (src/desktop/win32.ps1) over its real stdin/stdout pipe, and checks that read the window's own state back.
// Nothing here touches a window of the user's, and no real mouse or keyboard input is produced.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/desktop-uia.ps1', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** The fixture runs a real window and a real helper; it is meaningless off Windows. */
const win = { skip: process.platform !== 'win32' ? 'Windows only' : false };

const tail = (text: string) => (text.length > 4000 ? text.slice(-4000) : text);

test('UI Automation drives a real window through the real helper', win, () => {
  const run = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', FIXTURE, REPO_ROOT,
  ], { timeout: 180000, encoding: 'utf8' });

  assert.equal(run.error, undefined, `the fixture could not start: ${run.error?.message ?? ''}`);
  const stdout = String(run.stdout ?? '');
  const stderr = String(run.stderr ?? '');
  assert.equal(run.status, 0, `the fixture exited ${run.status}.\nstdout:\n${tail(stdout)}\nstderr:\n${tail(stderr)}`);
  assert.doesNotMatch(stdout, /^FAIL:/m, `the fixture reported a failure.\nstdout:\n${tail(stdout)}\nstderr:\n${tail(stderr)}`);
  assert.equal(
    stdout.trim().split('\n').pop(),
    'DESKTOP_UIA_OK 21',
    `every check has to run, not a subset.\nstdout:\n${tail(stdout)}\nstderr:\n${tail(stderr)}`,
  );
});
