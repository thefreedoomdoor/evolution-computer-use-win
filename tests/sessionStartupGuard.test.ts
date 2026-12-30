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
  formatStartupGuardWatchLogs,
  isWhitelistedAutostartEntry,
  isStartupGuardFullPath,
  isStartupGuardInterpreterExecutable,
  parseStartupCommandExecutable,
  parseStartupCommandScript,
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

test('interpreter hosts are never startup-guard targets', () => {
  assert.equal(isStartupGuardInterpreterExecutable('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'), true);
  assert.equal(isStartupGuardInterpreterExecutable('C:\\Windows\\System32\\cmd.EXE'), true);
  assert.equal(isStartupGuardInterpreterExecutable('C:\\Windows\\System32\\rundll32.exe'), true);
  assert.equal(isStartupGuardInterpreterExecutable('C:\\Apps\\QQ.exe'), false);
  assert.equal(isStartupGuardInterpreterExecutable(''), false);
});

test('parseStartupCommandScript returns the script an interpreter startup command runs', () => {
  assert.equal(parseStartupCommandScript('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -File C:\\Apps\\start.ps1'), 'C:\\Apps\\start.ps1');
  assert.equal(parseStartupCommandScript('powershell.exe -NoProfile -File "C:\\Apps\\My App\\start.ps1" -Quiet'), 'C:\\Apps\\My App\\start.ps1');
  assert.equal(parseStartupCommandScript('pwsh.exe -f C:\\Apps\\start.ps1'), 'C:\\Apps\\start.ps1');
  assert.equal(parseStartupCommandScript('cmd.exe /c C:\\Apps\\start.bat'), 'C:\\Apps\\start.bat');
  assert.equal(parseStartupCommandScript('cmd /c "C:\\Apps\\My App\\start.bat"'), 'C:\\Apps\\My App\\start.bat');
  assert.equal(parseStartupCommandScript('wscript.exe //Nologo C:\\Apps\\start.vbs'), 'C:\\Apps\\start.vbs');
  assert.equal(parseStartupCommandScript('rundll32.exe C:\\Apps\\tool.dll,Entry'), 'C:\\Apps\\tool.dll');
  assert.equal(parseStartupCommandScript('powershell.exe -Command "Start-Process notepad"'), '');
  assert.equal(parseStartupCommandScript('powershell.exe -EncodedCommand AAAA'), '');
  assert.equal(parseStartupCommandScript('C:\\Apps\\QQ.exe --x'), '');
  assert.equal(parseStartupCommandScript(''), '');
});

test('startup guard requires a drive, UNC or environment-rooted executable path', () => {
  assert.equal(isStartupGuardFullPath('C:\\Apps\\QQ.exe'), true);
  assert.equal(isStartupGuardFullPath('\\\\server\\share\\QQ.exe'), true);
  assert.equal(isStartupGuardFullPath('%ProgramFiles%\\Apps\\QQ.exe'), true);
  assert.equal(isStartupGuardFullPath('QQ.exe'), false);
  assert.equal(isStartupGuardFullPath('.\\QQ.exe'), false);
  assert.equal(isStartupGuardFullPath('\\Apps\\QQ.exe'), false);
  assert.equal(isStartupGuardFullPath(''), false);
});

test('planSessionStartupGuard turns hkcu-run candidates into executable targets', () => {
  const report = scanAutostart(candidateRaw(['QQ', 'WeChat']));
  const plan = planSessionStartupGuard(report);
  assert.deepEqual(plan.targets.map((t) => ({ id: t.id, executablePath: t.executablePath, shortcutPath: t.shortcutPath, names: t.names, scriptPath: t.scriptPath })), [
    { id: 'hkcu-run:QQ', executablePath: 'C:\\Apps\\QQ.exe', shortcutPath: '', names: ['qq.exe', 'qq'], scriptPath: '' },
    { id: 'hkcu-run:WeChat', executablePath: 'C:\\Apps\\WeChat.exe', shortcutPath: '', names: ['wechat.exe', 'wechat'], scriptPath: '' },
  ]);
  assert.deepEqual(plan.warnings, []);
});

test('planSessionStartupGuard keeps a Startup-folder .lnk as a shortcut target resolved at watch time', () => {
  const report = scanAutostart(emptyRaw({ userStartupFolder: [{ name: 'StartTool.lnk', path: 'C:\\Users\\me\\Startup\\StartTool.lnk' }] }));
  const plan = planSessionStartupGuard(report);
  assert.equal(plan.targets.length, 1);
  assert.equal(plan.targets[0].id, 'startup-folder:StartTool.lnk');
  assert.equal(plan.targets[0].executablePath, '');
  assert.equal(plan.targets[0].shortcutPath, 'C:\\Users\\me\\Startup\\StartTool.lnk');
  assert.deepEqual(plan.targets[0].names, ['starttool', 'starttool.exe']);
  assert.equal(plan.targets[0].scriptPath, '');
});

test('planSessionStartupGuard keeps interpreter startup entries with their exact script path', () => {
  const report = scanAutostart(emptyRaw({
    userRun: [
      { name: 'PowerShellStartup', command: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -File C:\\Apps\\start.ps1' },
      { name: 'CmdStartup', command: 'cmd.exe /c C:\\Apps\\start.bat' },
      { name: 'BareQQ', command: 'QQ.exe' },
      { name: 'GoodApp', command: '"C:\\Program Files\\Good App\\good.exe" --minimized' },
    ],
  }));
  const plan = planSessionStartupGuard(report);
  assert.deepEqual(plan.targets, [
    {
      id: 'hkcu-run:PowerShellStartup',
      displayName: 'PowerShellStartup',
      executablePath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      shortcutPath: '',
      names: ['powershell.exe', 'powershell'],
      scriptPath: 'C:\\Apps\\start.ps1',
    },
    {
      id: 'hkcu-run:CmdStartup',
      displayName: 'CmdStartup',
      executablePath: 'cmd.exe',
      shortcutPath: '',
      names: ['cmd.exe', 'cmd'],
      scriptPath: 'C:\\Apps\\start.bat',
    },
    {
      id: 'hkcu-run:GoodApp',
      displayName: 'GoodApp',
      executablePath: 'C:\\Program Files\\Good App\\good.exe',
      shortcutPath: '',
      names: ['good.exe', 'good'],
      scriptPath: '',
    },
  ]);
  assert.deepEqual(plan.warnings, [
    '启动项没有完整可执行路径，跳过看护：BareQQ',
  ]);
});

test('planSessionStartupGuard skips interpreter entries whose script path cannot be pinned down', () => {
  const report = scanAutostart(emptyRaw({
    userRun: [
      { name: 'InlinePowerShell', command: 'powershell.exe -Command "Start-Process notepad"' },
      { name: 'RelativeScript', command: 'powershell.exe -File start.ps1' },
    ],
  }));
  const plan = planSessionStartupGuard(report);
  assert.deepEqual(plan.targets, []);
  assert.deepEqual(plan.warnings, [
    '解释器启动项的脚本路径无法确定，跳过看护：InlinePowerShell',
    '解释器启动项的脚本路径无法确定，跳过看护：RelativeScript',
  ]);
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
  assert.equal(STARTUP_GUARD_WINDOW_MS, 180_000);
  assert.equal(seen?.pollMs, STARTUP_GUARD_POLL_MS);
});

test('the startup guard script is read-only and never writes startup registry data', () => {
  const text = readFileSync(STARTUP_GUARD_SCRIPT_PATH, 'utf8');
  for (const forbidden of ['Set-ItemProperty', 'New-ItemProperty', 'Remove-ItemProperty', 'Set-Content', 'Add-Content', 'reg add', 'reg delete']) {
    assert.equal(text.includes(forbidden), false, 'session-startup-guard.ps1 不该出现 ' + forbidden);
  }
  assert.equal(existsSync(new URL('../src/desktop/sessionAutostart.ts', import.meta.url)), false);
  assert.ok(text.includes('$WindowMs = 180000'), 'session-startup-guard.ps1 默认看护窗口应为 180 秒');
  assert.equal(existsSync(new URL('../scripts/session-autostart.ps1', import.meta.url)), false);
});

test('formatStartupGuardWatchLogs: killed / failed / skipped lines keep the exact wording', () => {
  const lines = formatStartupGuardWatchLogs(JSON.stringify({
    ok: true,
    killed: [{ name: 'QQ', pid: 7001 }],
    failed: [{ name: 'WeChat', pid: 7002, error: 'Access is denied' }],
    skipped: [{ id: 'hkcu-run:x', reason: 'no-full-path' }],
  }));
  assert.deepEqual(lines, [
    '子会话启动项看护已清理：QQ(7001)',
    '子会话启动项看护清理失败：WeChat(7002): Access is denied',
    '子会话启动项看护已跳过：hkcu-run:x(no-full-path)',
  ]);
});

test('formatStartupGuardWatchLogs: empty output logs nothing and non-JSON falls back to the raw text', () => {
  assert.deepEqual(formatStartupGuardWatchLogs(''), []);
  assert.deepEqual(formatStartupGuardWatchLogs('  \r\n'), []);
  assert.deepEqual(formatStartupGuardWatchLogs('not json'), ['not json']);
  assert.deepEqual(formatStartupGuardWatchLogs(JSON.stringify({ ok: true, killed: [], failed: [], skipped: [] })), []);
});

test('session-startup-guard.ps1: a failed kill is recorded once even when the poll retries', () => {
  const text = readFileSync(STARTUP_GUARD_SCRIPT_PATH, 'utf8');
  assert.equal(text.includes('$failedSeen = @{}'), true);
  assert.equal(text.includes('if (-not $failedSeen.ContainsKey($pidNow)) {'), true);
});
