// tests/sessionStartupGuard.test.ts — v24：只读启动项扫描与子会话启动项看护
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  HKCU_RUN_KEY,
  HKCU_STARTUP_APPROVED_RUN_KEY,
  HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY,
  HKLM_RUN_KEY,
  STARTUP_GUARD_POLL_MS,
  STARTUP_GUARD_SCRIPT_PATH,
  STARTUP_GUARD_WINDOW_MS,
  beginSessionStartupGuard,
  enumerateAutostartEntries,
  isWhitelistedAutostartEntry,
  parseStartupCommandExecutable,
  planSessionStartupGuard,
  scanAutostart,
  startupApprovedStatus,
  startupGuardNamesFromExecutable,
} from '../src/desktop/sessionStartupGuard.ts';
import type { AutostartRawSnapshot, SessionStartupGuardStartRequest } from '../src/desktop/sessionStartupGuard.ts';

const b64 = (...values: number[]): string => Buffer.from(values).toString('base64');
const ENABLED_FLAG = b64(2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
const DISABLED_FLAG = b64(3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);

function emptyRaw(overrides: AutostartRawSnapshot = {}): AutostartRawSnapshot {
  return {
    userRun: [], userRunOnce: [], userStartupFolder: [],
    approvedRun: [], approvedStartupFolder: [],
    machineRun: [], machineRunOnce: [], machineStartupFolder: [],
    scheduledTasks: [], services: [], uwpStartupTasks: [],
    ...overrides,
  };
}

function candidateRaw(names: string[] = ['MilkApp']): AutostartRawSnapshot {
  return emptyRaw({ userRun: names.map((name) => ({ name, command: 'C:\\Apps\\' + name + '.exe' })) });
}

test('scanAutostart lists enabled non-whitelisted HKCU Run values as reversible candidates', () => {
  const report = scanAutostart(emptyRaw({
    userRun: [{ name: 'MilkApp', command: 'C:\\Apps\\milk.exe' }],
    approvedRun: [{ name: 'MILKAPP', bytes: ENABLED_FLAG }],
  }));
  assert.equal(report.candidates.length, 1);
  const c = report.candidates[0];
  assert.equal(c.kind, 'hkcu-run');
  assert.equal(c.id, 'hkcu-run:MilkApp');
  assert.equal(c.path, HKCU_RUN_KEY + '\\MilkApp');
  assert.equal(c.displayName, 'MilkApp');
  assert.equal(c.command, 'C:\\Apps\\milk.exe');
  assert.equal(c.originalEnabled, true);
  assert.equal(c.disableVia, 'startup-approved');
  assert.equal(c.approvedKey, HKCU_STARTUP_APPROVED_RUN_KEY);
  assert.equal(c.approvedName, 'MilkApp');
  assert.equal(c.approvedBefore, ENABLED_FLAG);
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.reportOnly, []);
  assert.deepEqual(report.warnings, []);
});

test('scanAutostart maps a Startup folder .lnk to a candidate with the StartupFolder approval key', () => {
  const report = scanAutostart(emptyRaw({
    userStartupFolder: [{ name: 'StartTool.lnk', path: 'C:\\Users\\me\\Startup\\StartTool.lnk' }],
  }));
  assert.equal(report.candidates.length, 1);
  const c = report.candidates[0];
  assert.equal(c.kind, 'startup-folder');
  assert.equal(c.id, 'startup-folder:StartTool.lnk');
  assert.equal(c.path, 'C:\\Users\\me\\Startup\\StartTool.lnk');
  assert.equal(c.approvedKey, HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY);
  assert.equal(c.approvedBefore, null);
});

test('scanAutostart skips whitelisted, already-disabled and unknown StartupApproved entries', () => {
  const report = scanAutostart(emptyRaw({
    userRun: [
      { name: 'SecurityHealth', command: 'C:\\Windows\\System32\\SecurityHealthSystray.exe' },
      { name: 'OffApp', command: 'C:\\Apps\\off.exe' },
      { name: 'WeirdApp', command: 'C:\\Apps\\weird.exe' },
    ],
    approvedRun: [
      { name: 'OffApp', bytes: DISABLED_FLAG },
      { name: 'WeirdApp', bytes: b64(1, 0, 0) },
    ],
  }));
  assert.equal(report.candidates.length, 0);
  assert.deepEqual(report.skipped.map((s) => s.reason), ['whitelisted', 'already-disabled', 'startup-approved-unknown']);
  assert.equal(report.warnings.length, 1);
  assert.match(report.warnings[0], /WeirdApp/);
});

test('scanAutostart never treats RunOnce as a candidate', () => {
  const report = scanAutostart(emptyRaw({ userRunOnce: [{ name: 'OnceUp', command: 'C:\\Apps\\once.exe' }] }));
  assert.equal(report.candidates.length, 0);
  assert.deepEqual(report.skipped.map((s) => s.reason), ['runonce-no-reversible-switch']);
  assert.equal(report.skipped[0].kind, 'hkcu-runonce');
  assert.match(report.skipped[0].path, /RunOnce\\OnceUp$/);
});

test('scanAutostart only reports machine, task, service and UWP sources', () => {
  const report = scanAutostart(emptyRaw({
    machineRun: [{ name: 'MachineApp', command: 'C:\\m.exe' }],
    machineRunOnce: [{ name: 'MachineOnce', command: 'C:\\m1.exe' }],
    machineStartupFolder: [{ name: 'Common.lnk', path: 'C:\\ProgramData\\Startup\\Common.lnk' }],
    scheduledTasks: [{ name: 'TaskA', path: '\\Microsoft\\', enabled: true }],
    services: [{ name: 'svc-a', displayName: 'Svc A', startMode: 'Auto' }],
    uwpStartupTasks: [{ name: 'Uwp', command: 'UwpApp' }],
  }));
  assert.equal(report.candidates.length, 0);
  assert.deepEqual(report.reportOnly.map((i) => i.kind), ['machine-run', 'machine-runonce', 'machine-startup-folder', 'scheduled-task', 'service', 'uwp-startup']);
  assert.deepEqual(report.reportOnly.map((i) => i.reason), ['machine-level-report-only', 'machine-level-report-only', 'machine-level-report-only', 'scheduled-task-report-only', 'service-not-touched', 'uwp-startup-p2-report-only']);
  assert.equal(report.reportOnly[0].path, HKLM_RUN_KEY + '\\MachineApp');
});

test('scanAutostart handles null and empty scan data without throwing', () => {
  assert.deepEqual(scanAutostart(null), { candidates: [], skipped: [], reportOnly: [], warnings: ['autostart 扫描结果为空'] });
  assert.deepEqual(scanAutostart(undefined), { candidates: [], skipped: [], reportOnly: [], warnings: ['autostart 扫描结果为空'] });
  const empty = scanAutostart({});
  assert.deepEqual(empty, { candidates: [], skipped: [], reportOnly: [], warnings: [] });
});

test('startupApprovedStatus reads the first byte and treats a missing value as enabled', () => {
  assert.equal(startupApprovedStatus(null), 'enabled');
  assert.equal(startupApprovedStatus(undefined), 'enabled');
  assert.equal(startupApprovedStatus(ENABLED_FLAG), 'enabled');
  assert.equal(startupApprovedStatus(DISABLED_FLAG), 'disabled');
  assert.equal(startupApprovedStatus(b64(1, 0, 0)), 'unknown');
  assert.equal(startupApprovedStatus(''), 'unknown');
});

test('isWhitelistedAutostartEntry matches by display name or command path', () => {
  assert.equal(isWhitelistedAutostartEntry('SecurityHealth'), true);
  assert.equal(isWhitelistedAutostartEntry('ctfmon.exe'), true);
  assert.equal(isWhitelistedAutostartEntry('Windows Defender'), true);
  assert.equal(isWhitelistedAutostartEntry('Notepad'), false);
  assert.equal(isWhitelistedAutostartEntry('Whatever', 'C:\\Windows\\System32\\ctfmon.exe'), true);
  assert.equal(isWhitelistedAutostartEntry('Whatever', 'C:\\Windows\\System32\\SecurityHealthSystray.exe'), true);
});
test('parseStartupCommandExecutable handles quoted, unquoted .exe and bare first-token commands', () => {
  assert.equal(parseStartupCommandExecutable('"C:\\Program Files (x86)\\Steam\\steam.exe" -silent'), 'C:\\Program Files (x86)\\Steam\\steam.exe');
  assert.equal(parseStartupCommandExecutable('C:\\Apps\\QQ.exe /background'), 'C:\\Apps\\QQ.exe');
  assert.equal(parseStartupCommandExecutable('C:\\Apps\\My App\\app.exe --x'), 'C:\\Apps\\My App\\app.exe');
  assert.equal(parseStartupCommandExecutable('rundll32.exe foo.dll'), 'rundll32.exe');
  assert.equal(parseStartupCommandExecutable('   '), '');
});

test('startupGuardNamesFromExecutable returns the leaf with and without .exe', () => {
  assert.deepEqual(startupGuardNamesFromExecutable('C:\\Program Files\\Steam\\Steam.exe'), ['steam.exe', 'steam']);
  assert.deepEqual(startupGuardNamesFromExecutable(''), []);
});

test('planSessionStartupGuard turns hkcu-run candidates into executable targets', () => {
  const report = scanAutostart(candidateRaw(['QQ', 'WeChat']));
  const plan = planSessionStartupGuard(report);
  assert.deepEqual(plan.targets.map((t) => ({ id: t.id, executablePath: t.executablePath, shortcutPath: t.shortcutPath, names: t.names })), [
    { id: 'hkcu-run:QQ', executablePath: 'C:\\Apps\\QQ.exe', shortcutPath: '', names: ['qq.exe', 'qq'] },
    { id: 'hkcu-run:WeChat', executablePath: 'C:\\Apps\\WeChat.exe', shortcutPath: '', names: ['wechat.exe', 'wechat'] },
  ]);
  assert.deepEqual(plan.warnings, []);
});

test('planSessionStartupGuard turns a Startup-folder .lnk into a name-based target', () => {
  const report = scanAutostart(emptyRaw({ userStartupFolder: [{ name: 'StartTool.lnk', path: 'C:\\Users\\me\\Startup\\StartTool.lnk' }] }));
  const plan = planSessionStartupGuard(report);
  assert.equal(plan.targets.length, 1);
  assert.equal(plan.targets[0].id, 'startup-folder:StartTool.lnk');
  assert.equal(plan.targets[0].shortcutPath, 'C:\\Users\\me\\Startup\\StartTool.lnk');
  assert.deepEqual(plan.targets[0].names, ['starttool', 'starttool.exe']);
});

test('planSessionStartupGuard warns when a candidate has no executable name', () => {
  const report = scanAutostart(emptyRaw({ userRun: [{ name: 'NoPath', command: '' }] }));
  const plan = planSessionStartupGuard(report);
  assert.equal(plan.targets.length, 0);
  assert.ok(plan.warnings.some((line) => line.includes('NoPath')));
  assert.deepEqual(planSessionStartupGuard(null), { targets: [], warnings: [] });
});

test('enumerateAutostartEntries uses the injected read-only runScript', () => {
  const actions: string[] = [];
  const report = enumerateAutostartEntries({ runScript: (request) => { actions.push(request.action); return candidateRaw(['QQ']) as unknown as Record<string, unknown>; } });
  assert.deepEqual(actions, ['enumerate']);
  assert.equal(report.candidates[0].id, 'hkcu-run:QQ');
  assert.equal(enumerateAutostartEntries({ rawSnapshot: candidateRaw(['QQ']) }).candidates.length, 1);
});

test('beginSessionStartupGuard starts with the sanitized plan and stops when asked', () => {
  const plan = planSessionStartupGuard(scanAutostart(candidateRaw(['QQ'])));
  const requests: SessionStartupGuardStartRequest[] = [];
  let stops = 0;
  const handle = beginSessionStartupGuard(4242, plan, { windowMs: 1234, pollMs: 56, start: (request) => { requests.push(request); return { stop() { stops += 1; } }; } });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].sessionId, 4242);
  assert.deepEqual(requests[0].targets.map((t) => t.id), ['hkcu-run:QQ']);
  assert.equal(requests[0].windowMs, 1234);
  assert.equal(requests[0].pollMs, 56);
  handle.stop();
  assert.equal(stops, 1);
});

test('beginSessionStartupGuard is a no-op for an empty plan and defaults the watch window', () => {
  let starts = 0;
  const none = beginSessionStartupGuard(1, { targets: [], warnings: [] }, { start: () => { starts += 1; return { stop() {} }; } });
  none.stop();
  assert.equal(starts, 0);
  const plan = planSessionStartupGuard(scanAutostart(candidateRaw(['QQ'])));
  let seen: SessionStartupGuardStartRequest | undefined;
  beginSessionStartupGuard(1, plan, { start: (request) => { seen = request; return { stop() {} }; } });
  assert.equal(seen?.windowMs, STARTUP_GUARD_WINDOW_MS);
  assert.equal(seen?.pollMs, STARTUP_GUARD_POLL_MS);
});

test('the startup guard script is read-only and never writes startup registry data', () => {
  const text = readFileSync(STARTUP_GUARD_SCRIPT_PATH, 'utf8');
  for (const forbidden of ['Set-ItemProperty', 'New-ItemProperty', 'Remove-ItemProperty', 'Set-Content', 'Add-Content', 'reg add', 'reg delete']) {
    assert.equal(text.includes(forbidden), false, 'session-startup-guard.ps1 不该出现 ' + forbidden);
  }
  assert.equal(existsSync(new URL('../src/desktop/sessionAutostart.ts', import.meta.url)), false);
  assert.equal(existsSync(new URL('../scripts/session-autostart.ps1', import.meta.url)), false);
});
