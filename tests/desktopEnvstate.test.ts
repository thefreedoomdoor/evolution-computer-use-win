// tests/desktopEnvstate.test.ts
// The real envstate/restorestate branches of src/desktop/win32.ps1 run against a recording [Desk] stub: clipboard
// formats are distinguished, an empty snapshot whose clipboard was changed gets cleared, non-text snapshots are
// reported as unrestorable with a machine-readable note, and only items that were really restored are returned.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/desktop-envstate.ps1', import.meta.url));
const HELPER = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const win = { skip: process.platform !== 'win32' ? 'Windows only' : false };
interface RestoreCase { outcome: Record<string, unknown>; calls: string[]; }

test('envstate records clipboard format and restorestate reports only what it truly restored', win, () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-envstate-'));
  try {
    const out = join(dir, 'out.json');
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', FIXTURE, HELPER, out], { encoding: 'utf8', timeout: 60000 });
    assert.equal(run.error, undefined, `the fixture could not start: ${run.error?.message ?? ''}`);
    assert.equal(run.status, 0, `the fixture exited ${run.status}.\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const r = JSON.parse(readFileSync(out, 'utf8')) as Record<string, unknown> & Record<string, RestoreCase>;
    assert.equal(r['env-empty-format'], 'empty');
    assert.equal(r['env-empty-present'], false);
    assert.equal(r['env-other-format'], 'other');
    assert.equal(r['env-other-present'], false);
    assert.equal(r['env-text-format'], 'text');
    assert.equal(r['env-text-present'], true);
    assert.equal(r['env-text-value'], 'abc');

    assert.deepEqual(r['restore-other']!.outcome, { foreground: true, cursor: true, clipboard: false, ime: true, notes: ['clipboard-non-text'] });
    assert.deepEqual(r['restore-other']!.calls, ['refocus:42', 'cursor:3,4', 'ime:42:1:1'], 'a non-text clipboard is reported, never overwritten');

    assert.deepEqual(r['restore-empty-changed']!.outcome, { clipboard: true });
    assert.deepEqual(r['restore-empty-changed']!.calls, ['clipget', 'cliphashdata', 'clipclear'], 'an empty snapshot clears whatever the action put on the clipboard');

    assert.deepEqual(r['restore-empty-unchanged']!.outcome, { clipboard: true });
    assert.deepEqual(r['restore-empty-unchanged']!.calls, ['clipget', 'cliphashdata']);

    assert.deepEqual(r['restore-text']!.outcome, { clipboard: true });
    assert.deepEqual(r['restore-text']!.calls, ['clipget', 'clipset:orig']);

    assert.deepEqual(r['restore-text-same']!.outcome, { clipboard: true });
    assert.deepEqual(r['restore-text-same']!.calls, ['clipget']);

    assert.deepEqual(r['restore-foreground-only']!.outcome, { foreground: true }, 'untouched items are not claimed');
    assert.deepEqual(r['restore-foreground-only']!.calls, ['refocus:42']);

    assert.deepEqual(r['restore-no-foreground']!.outcome, { clipboard: true });
    assert.deepEqual(r['restore-no-foreground']!.calls, ['clipget', 'cliphashdata'], 'no foreground snapshot means no refocus at all');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});