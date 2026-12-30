// tests/desktopHelperGate.test.ts
// Assert-ForegroundInput and Run are extracted verbatim from src/desktop/win32.ps1 and run against a recording
// [Desk] stub: the real-input ops are refused before touching anything unless the helper was started with
// -Pipe and -Key (foreground/session helper). No mouse or keyboard input is ever produced.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURE = fileURLToPath(new URL('./fixtures/desktop-foreground-gate.ps1', import.meta.url));
const HELPER = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const win = { skip: process.platform !== 'win32' ? 'Windows only' : false };
const REAL_OPS = ['rdrag', 'rclick', 'rtype', 'rkey', 'rscroll', 'rmove', 'rclose'];
const refusedMessage = (op: string) => `REAL_INPUT_FOREGROUND_ONLY: ${op} sends real mouse/keyboard input and is only allowed in the foreground helper started with -Pipe and -Key; the background helper refuses it. Use desktop_mode foreground with user consent (L3 authorization), or a background action (uia, click, type, paste).`;

interface Outcome { threw: boolean; message?: string; result?: Record<string, unknown>; }

test('real input ops are refused in the background helper and allowed only with -Pipe and -Key', win, () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-gate-'));
  try {
    const out = join(dir, 'out.json');
    const run = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', FIXTURE, HELPER, out], { encoding: 'utf8', timeout: 60000 });
    assert.equal(run.error, undefined, `the fixture could not start: ${run.error?.message ?? ''}`);
    assert.equal(run.status, 0, `the fixture exited ${run.status}.\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`);
    const r = JSON.parse(readFileSync(out, 'utf8')) as {
      background: Record<string, Outcome>; backgroundCalls: string[];
      partial: Record<string, string>; partialCalls: string[];
      foreground: Record<string, Outcome>; foregroundCalls: string[];
      nonReal: Record<string, string>;
    };
    for (const op of REAL_OPS) {
      assert.equal(r.background[op]!.threw, true, `${op} must be refused in the background helper`);
      assert.equal(r.background[op]!.message, refusedMessage(op));
      assert.equal(r.background[op]!.result, undefined, `${op} must not return a success reply`);
      assert.equal(r.foreground[op]!.threw, false, `${op} is allowed in the foreground helper`);
      assert.deepEqual(r.foreground[op]!.result, {}, `${op} reaches the real-input stub and nothing else`);
    }
    assert.deepEqual(r.backgroundCalls, [], 'the background helper never reaches a real input call');
    assert.equal(r.partial.pipeNoKey, refusedMessage('rclick'), '-Pipe alone is not enough');
    assert.equal(r.partial.keyNoPipe, refusedMessage('rclick'), '-Key alone is not enough');
    assert.deepEqual(r.partialCalls, [], 'no real input call is made without both -Pipe and -Key');
    assert.deepEqual(r.foregroundCalls, REAL_OPS, 'the foreground helper runs each real input op once');
    for (const op of ['click', 'type', 'uia', 'windows', 'status']) {
      assert.equal(r.nonReal[op], 'allowed', `${op} is a background op and is not gated`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});