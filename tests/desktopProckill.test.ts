// tests/desktopProckill.test.ts
// The real KillProcess function extracted from src/desktop/win32.ps1 runs against recording stubs of
// Get-Process/Stop-Process: wildcard names are refused before resolution, and the critical-process refusal is
// checked against the resolved ProcessName. No process is created or killed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/desktop-prockill.ps1', import.meta.url));
const HELPER = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const win = { skip: process.platform !== 'win32' ? 'Windows only' : false };

interface CaseResult { threw: boolean; message?: string; result?: Record<string, unknown>; stopped: number[]; nameCalls: string[]; }
const WILDCARD = 'WILDCARD_NAME_REFUSED: prockill name must be an exact process name, without *, ?, [ or ]';

test('the helper KillProcess refuses wildcard names and checks the resolved ProcessName', win, () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-prockill-'));
  try {
    const out = join(dir, 'out.json');
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', FIXTURE, HELPER, out], { encoding: 'utf8', timeout: 60000 });
    assert.equal(run.error, undefined, `the fixture could not start: ${run.error?.message ?? ''}`);
    assert.equal(run.status, 0, `the fixture exited ${run.status}.\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const r = JSON.parse(readFileSync(out, 'utf8')) as Record<string, CaseResult>;
    for (const key of ['wildcard-star', 'wildcard-question', 'wildcard-bracket', 'wildcard-close']) {
      assert.equal(r[key]!.threw, true, `${key} must be refused`);
      assert.equal(r[key]!.message, WILDCARD);
      assert.deepEqual(r[key]!.stopped, [], `${key} must not stop any process`);
      assert.deepEqual(r[key]!.nameCalls, [], `${key} must not hand a wildcard to Get-Process`);
    }
    assert.deepEqual(r['critical-literal']!.result, { refused: true, name: 'lsass' });
    assert.deepEqual(r['critical-literal']!.stopped, []);
    assert.deepEqual(r['critical-literal-exe']!.result, { refused: true, name: 'LSASS' });
    assert.deepEqual(r['exact-kill']!.result, { killed: 2, name: 'notepad' });
    assert.deepEqual(r['exact-kill']!.stopped, [1, 2]);
    assert.deepEqual(r['exact-kill-exe']!.result, { killed: 2, name: 'notepad' });
    assert.deepEqual(r['no-match']!.result, { killed: 0, name: 'missing' });
    assert.deepEqual(r['no-match']!.stopped, []);
    assert.deepEqual(r['resolved-critical']!.result, { refused: true, name: 'lsass' }, 'critical check uses the resolved ProcessName');
    assert.deepEqual(r['resolved-critical']!.stopped, []);
    assert.deepEqual(r['pid-critical']!.result, { refused: true, name: 'csrss' });
    assert.deepEqual(r['pid-critical']!.stopped, []);
    assert.deepEqual(r['pid-normal']!.result, { killed: 1, pid: 5, name: 'notepad' });
    assert.deepEqual(r['pid-normal']!.stopped, [5]);
    assert.equal(r['pid-missing']!.threw, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});