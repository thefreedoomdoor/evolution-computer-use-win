// tests/sessionStartupGuardMatch.test.ts — v24: guard matching refuses leaf-only kills and helper processes
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const GUARD_SCRIPT = fileURLToPath(new URL('../scripts/session-startup-guard.ps1', import.meta.url));
const MATCH_FIXTURE = fileURLToPath(new URL('./fixtures/session-startup-guard-match.ps1', import.meta.url));
const SHORTCUTS_FIXTURE = fileURLToPath(new URL('./fixtures/session-startup-guard-shortcuts.ps1', import.meta.url));
const WATCH_FIXTURE = fileURLToPath(new URL('./fixtures/session-startup-guard-watch.ps1', import.meta.url));
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function runFixture(fixture: string, args: string[] = []): any {
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', fixture, ...args], {
    timeout: 60000,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'powershell failed: ' + result.stderr + '\n' + result.stdout);
  const lines = result.stdout.trim().split(/\r?\n/).filter((line) => line.trim() !== '');
  assert.equal(lines.length, 1, 'expected one JSON line: ' + result.stdout);
  return JSON.parse(lines[0]);
}

test('guard matches a full executable path or an exact interpreter script and refuses helpers and self', { skip: WINDOWS_ONLY }, () => {
  const json = runFixture(MATCH_FIXTURE, ['-GuardPath', GUARD_SCRIPT]);
  assert.equal(json.match, 'hkcu-run:QQ');
  assert.equal(json.caseAndSlash, 'hkcu-run:QQ');
  assert.equal(json.otherDirectory, null);
  assert.equal(json.emptyProcessPath, null);
  assert.equal(json.bareNamedTarget, null);
  assert.equal(json.interpreterScriptMatch, 'hkcu-run:PowerShellScript');
  assert.equal(json.interpreterOtherScript, null);
  assert.equal(json.interpreterDirectTarget, null);
  assert.equal(json.interpreterScriptEvasion, 'hkcu-run:PowerShellScript');
  assert.equal(json.interpreterHelperProtected, null);
  assert.equal(json.cmdScriptMatch, 'hkcu-run:CmdScript');
  assert.equal(json.cmdProtectedScript, null);
  assert.equal(json.helperCommandLine, 'hkcu-run:QQ');
  assert.equal(json.hostCommandLine, 'hkcu-run:QQ');
  assert.equal(json.hostMainCommandLine, 'hkcu-run:QQ');
  assert.equal(json.hostDataDirCommandLine, 'hkcu-run:QQ');
  assert.equal(json.hostExeProtected, null);
  assert.equal(json.selfProcess, null);
  assert.equal(json.protectedAncestor, null);
  assert.equal(json.nodeWithoutCommandLine, null);
  assert.equal(json.nodeWithCommandLine, 'hkcu-run:Node');
  assert.equal(json.nodeProtectedEntry, null);
  assert.equal(json.selfInProtectedIds, true);
});

test('guard resolves Startup-folder shortcuts read-only and skips interpreter, missing and bare targets', { skip: WINDOWS_ONLY }, () => {
  const workDir = mkdtempSync(join(tmpdir(), 'evocu-guard-shortcut-'));
  try {
    const json = runFixture(SHORTCUTS_FIXTURE, ['-GuardPath', GUARD_SCRIPT, '-WorkDir', workDir]);
    const targets = new Map<string, any>(json.targets.map((t: any) => [String(t.id), t]));
    assert.deepEqual([...targets.keys()], ['startup-folder:StartTool.lnk', 'hkcu-run:EnvApp']);
    assert.equal(targets.get('startup-folder:StartTool.lnk').executablePath, 'C:\\Apps\\StartTool.exe');
    assert.match(String(targets.get('hkcu-run:EnvApp').executablePath), /\\System32\\notepad\.exe$/i);
    const skipped = new Map<string, string>(json.skipped.map((s: any) => [String(s.id), String(s.reason)]));
    assert.equal(skipped.get('startup-folder:PowerShell.lnk'), 'interpreter-host');
    assert.equal(skipped.get('startup-folder:Missing.lnk'), 'no-full-path');
    assert.equal(skipped.get('hkcu-run:Bare'), 'no-full-path');
    assert.equal(skipped.get('hkcu-run:RootRelative'), 'no-full-path');
    assert.equal(skipped.size, 4);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('watch action stops only the exact full-path match in the target session', { skip: WINDOWS_ONLY }, () => {
  const payload = {
    targets: [
      { id: 'hkcu-run:QQ', executablePath: 'C:\\Apps\\QQ.exe', shortcutPath: '', names: ['qq.exe', 'qq'], scriptPath: '' },
      { id: 'hkcu-run:PowerShell', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', shortcutPath: '', names: ['powershell.exe', 'powershell'], scriptPath: '' },
      { id: 'hkcu-run:PowerShellScript', executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', shortcutPath: '', names: ['powershell.exe', 'powershell'], scriptPath: 'C:\\Apps\\start.ps1' },
      { id: 'hkcu-run:Bare', executablePath: '', shortcutPath: '', names: ['bare.exe', 'bare'], scriptPath: '' },
    ],
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
  const json = runFixture(WATCH_FIXTURE, ['-GuardPath', GUARD_SCRIPT, '-PayloadBase64', encoded, '-SessionId', '7']);
  assert.equal(json.guard.ok, true);
  assert.equal(json.guard.action, 'watch');
  assert.equal(json.guard.sessionId, 7);
  assert.equal(Array.isArray(json.guard.killed), true);
  assert.deepEqual(json.guard.killed, [
    { pid: 7001, name: 'QQ', targetId: 'hkcu-run:QQ' },
    { pid: 7003, name: 'powershell', targetId: 'hkcu-run:PowerShellScript' },
    { pid: 7004, name: 'QQ', targetId: 'hkcu-run:QQ' },
  ]);
  assert.deepEqual(Array.isArray(json.stopped) ? json.stopped : [json.stopped], [7001, 7003, 7004]);
  const skipped = new Map<string, string>(json.guard.skipped.map((s: any) => [String(s.id), String(s.reason)]));
  assert.deepEqual([...skipped.entries()], [['hkcu-run:PowerShell', 'interpreter-host'], ['hkcu-run:Bare', 'no-full-path']]);
});

