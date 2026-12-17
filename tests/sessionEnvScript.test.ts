// tests/sessionEnvScript.test.ts
// W1-A contract tests for scripts/child-session-env.ps1 (read-only probe + guarded repair).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { diagnoseSessionEnv, normalizeSessionEnvSnapshot } from '../src/desktop/sessionEnv.ts';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/child-session-env.ps1', import.meta.url));
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, 'utf8');
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';

const PROBE_REGION_MARKER = '# --- PROBE REGION: read-only. No registry writes and no WTSEnableChildSessions call below. ---';
const REPAIR_REGION_MARKER = '# --- REPAIR REGION: every system write lives below this line. ---';
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

interface ScriptRun { status: number | null; stdout: string; stderr: string; }

function runScript(args: string[]): ScriptRun {
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', SCRIPT_PATH, ...args], {
    timeout: 180000,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

let cachedProbe: Record<string, any> | null = null;

function getProbe(): Record<string, any> {
  if (cachedProbe === null) {
    const run = runScript(['-Action', 'probe']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, '');
    cachedProbe = JSON.parse(run.stdout) as Record<string, any>;
  }
  return cachedProbe;
}

function assertObjectKeys(value: unknown, expected: string[], label: string): Record<string, any> {
  assert.equal(typeof value, 'object', label + ' must be an object');
  assert.notEqual(value, null, label + ' must not be null');
  assert.equal(Array.isArray(value), false, label + ' must not be an array');
  assert.deepEqual(Object.keys(value as Record<string, unknown>).sort(), [...expected].sort(), label + ' keys');
  return value as Record<string, any>;
}

function splitRegions(): { readOnly: string; repair: string } {
  const probeIndex = SCRIPT_SOURCE.indexOf(PROBE_REGION_MARKER);
  const repairIndex = SCRIPT_SOURCE.indexOf(REPAIR_REGION_MARKER);
  assert.ok(probeIndex >= 0, 'missing PROBE REGION marker');
  assert.ok(repairIndex > probeIndex, 'missing REPAIR REGION marker');
  return { readOnly: SCRIPT_SOURCE.slice(0, repairIndex), repair: SCRIPT_SOURCE.slice(repairIndex) };
}

const WRITE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'Set/Remove-LocalMachine*', pattern: /\b(?:Set|New|Remove)-LocalMachine\w+\b/ },
  { name: 'New/Remove-NetFirewallRule', pattern: /\b(?:New|Remove)-NetFirewallRule\b/ },
  { name: 'Set/Start/Stop/Restart-Service', pattern: /\b(?:Set|Start|Stop|Restart)-Service\b/ },
  { name: 'registry .SetValue/.DeleteValue/.CreateSubKey', pattern: /\.(?:SetValue|DeleteValue|CreateSubKey)\s*\(/ },
  { name: 'WTSEnableChildSessions call', pattern: /\[ChildEnvNative\]::WTSEnableChildSessions\s*\(/ },
];

test('PowerShell AST parse reports 0 errors for child-session-env.ps1', () => {
  const pathArg = SCRIPT_PATH.replace(/'/g, "''");
  const command = [
    "$ErrorActionPreference = 'Stop'",
    '$tokens = $null; $errors = $null',
    "[System.Management.Automation.Language.Parser]::ParseFile('" + pathArg + "', [ref]$tokens, [ref]$errors) | Out-Null",
    "Write-Output ('TOKENS=' + $tokens.Count)",
    "Write-Output ('ERRORS=' + $errors.Count)",
    "foreach ($e in $errors) { Write-Output ('ERROR=' + $e.Message) }",
  ].join('; ');
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', command], { timeout: 180000, encoding: 'utf8' });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const errors = /^ERRORS=(\d+)$/m.exec(result.stdout);
  const tokens = /^TOKENS=(\d+)$/m.exec(result.stdout);
  assert.ok(errors, result.stdout);
  assert.ok(tokens, result.stdout);
  assert.equal(Number(errors[1]), 0, result.stdout);
  assert.ok(Number(tokens[1]) > 0);
});

test('child-session-env.ps1 is pure ASCII (nonAscii=0)', () => {
  let nonAscii = 0;
  for (let i = 0; i < SCRIPT_SOURCE.length; i += 1) {
    if (SCRIPT_SOURCE.charCodeAt(i) > 127) nonAscii += 1;
  }
  assert.equal(nonAscii, 0);
  assert.equal(SCRIPT_SOURCE.charCodeAt(0) === 0xfeff, false);
});

test('guard: probe region has zero registry/service/firewall writes and never calls WTSEnableChildSessions', () => {
  const { readOnly } = splitRegions();
  for (const item of WRITE_PATTERNS) {
    assert.equal(item.pattern.test(readOnly), false, 'probe region matched ' + item.name);
  }
});

test('guard: the repair region exists and contains all write operations', () => {
  const { readOnly, repair } = splitRegions();
  assert.ok(repair.length > 0);
  for (const item of WRITE_PATTERNS) {
    assert.equal([...readOnly.matchAll(new RegExp(item.pattern.source, 'g'))].length, 0, item.name + ' in probe region');
    assert.ok([...repair.matchAll(new RegExp(item.pattern.source, 'g'))].length > 0, item.name + ' missing from repair region');
  }
});

test('guard: LimitBlankPasswordUse is never written (no silent change)', () => {
  const lines = SCRIPT_SOURCE.split(/\r?\n/).filter((line) => line.includes('LimitBlankPasswordUse'));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].trim(), "$limitBlankPasswordUse = Get-RegistryDword $script:LsaKey 'LimitBlankPasswordUse'");
  assert.equal(/\b(?:Set|New|Remove)-(?:LocalMachine|ItemProperty|Item)\b|\.(?:SetValue|DeleteValue|CreateSubKey)\s*\(/.test(lines[0]), false);
  assert.equal(/LimitBlankPasswordUse[^\r\n]*(?:Set-LocalMachineDword|SetValue|DeleteValue|CreateSubKey)/.test(SCRIPT_SOURCE), false);
  assert.equal(/(?:Set-LocalMachineDword|SetValue|DeleteValue|CreateSubKey)[^\r\n]*LimitBlankPasswordUse/.test(SCRIPT_SOURCE), false);
});

test('positive: -Action probe exits 0 with a single JSON object on stdout', () => {
  const run = runScript(['-Action', 'probe']);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  const report = JSON.parse(run.stdout) as Record<string, any>;
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.ok, true);
  assert.equal(report.action, 'probe');
  assert.equal(typeof report.collectedAt, 'string');
  assert.equal(Number.isFinite(Date.parse(String(report.collectedAt))), true);
  assert.equal(typeof report.isAdministrator, 'boolean');
});

test('probe structure: top-level contract and evidence block keys are present', () => {
  const report = getProbe();
  assertObjectKeys(report, [
    'schemaVersion', 'ok', 'action', 'collectedAt', 'isAdministrator', 'os', 'wtsapi32', 'childSessions',
    'activeChildSession', 'services', 'termServiceDll', 'rdp', 'graphics', 'login', 'mstscax', 'reboot',
    'issues', 'diagnostics', 'summary',
  ], 'probe');
  const shapes: Record<string, string[]> = {
    os: ['is64Bit', 'major', 'minor', 'build', 'revision', 'version', 'isSystemVersionSupported', 'isSupported', 'productName', 'editionId', 'productType', 'displayName', 'isWindows11', 'isHomeEdition', 'allowRemoteConnections', 'homeEditionNote'],
    wtsapi32: ['loaded', 'exports', 'allPresent', 'missingExports'],
    childSessions: ['enabled', 'enabledQueryOk', 'childSessionId', 'currentSessionId'],
    termServiceDll: ['raw', 'expanded', 'expected', 'exists', 'isNative', 'rdpWrapperDetected'],
    rdp: ['fDenyTSConnections', 'fDenyTSConnectionsPolicy', 'fDenyTSConnectionsEffective', 'portNumber', 'fEnableWinStation', 'portListening', 'listeningAddresses', 'localhostResolvesLoopback', 'localhostAddresses'],
    graphics: ['enumerateHwBeforeSw', 'avcHardwareEncodePreferred', 'imageQuality', 'dwmFrameInterval', 'sessionFrameRate'],
    login: ['devicePasswordLessBuildVersion', 'limitBlankPasswordUse', 'limitBlankPasswordUseEffective', 'blankPasswordBlocked'],
    mstscax: ['dllPath', 'dllExists', 'progId', 'clsid', 'available'],
    reboot: ['pending', 'pendingFileRename', 'cbsRebootPending', 'windowsUpdateRebootRequired'],
    summary: ['isWindows64Bit', 'isSystemVersionSupported', 'systemVersionDisplay', 'isAdministrator', 'isChildSessionsEnabled', 'isRdpHardwareGpuEnabled', 'sessionFrameRate', 'termServiceStatus', 'isTermServiceRunning', 'scheduleServiceStatus', 'isScheduleServiceRunning', 'activeChildSessionId', 'isAgentConnected', 'diagnosticMessages'],
  };
  for (const [name, keys] of Object.entries(shapes)) assertObjectKeys(report[name], keys, name);
  assertObjectKeys(report.services, ['termService', 'schedule'], 'services');
  assertObjectKeys(report.services.termService, ['exists', 'status', 'startType'], 'services.termService');
  assertObjectKeys(report.services.schedule, ['exists', 'status', 'startType'], 'services.schedule');
  assert.deepEqual(Object.keys(report.wtsapi32.exports).sort(), ['WTSEnableChildSessions', 'WTSGetChildSessionId', 'WTSIsChildSessionsEnabled', 'WTSQueryUserToken'].sort());
  for (const value of Object.values(report.wtsapi32.exports)) assert.equal(typeof value, 'boolean');
  assert.equal(Array.isArray(report.issues), true);
  assert.equal(Array.isArray(report.diagnostics), true);
  for (const message of report.issues) assert.equal(typeof message, 'string');
  for (const message of report.diagnostics) assert.equal(typeof message, 'string');
  assert.equal(Array.isArray(report.summary.diagnosticMessages), true);
});

test('probe semantics: OS display correction, wtsapi inventory and summary mirror the blocks', () => {
  const report = getProbe();
  assert.equal(typeof report.os.is64Bit, 'boolean');
  assert.equal(typeof report.os.build, 'number');
  assert.equal(report.os.version, [report.os.major, report.os.minor, report.os.build, report.os.revision].join('.'));
  assert.equal(report.os.isWindows11, report.os.build >= 22000);
  assert.equal(report.os.isSystemVersionSupported, report.os.isSupported);
  assert.equal(report.wtsapi32.allPresent, Object.values(report.wtsapi32.exports).every(Boolean));
  assert.equal(report.wtsapi32.missingExports.length, Object.values(report.wtsapi32.exports).filter((value) => !value).length);
  assert.equal(report.activeChildSession, typeof report.childSessions.childSessionId === 'number' && report.childSessions.childSessionId > 0);
  assert.equal(report.summary.isWindows64Bit, report.os.is64Bit);
  assert.equal(report.summary.isSystemVersionSupported, report.os.isSystemVersionSupported);
  assert.equal(report.summary.systemVersionDisplay, report.os.displayName);
  assert.equal(report.summary.isAdministrator, report.isAdministrator);
  assert.equal(report.summary.isChildSessionsEnabled, report.childSessions.enabled);
  assert.equal(report.summary.sessionFrameRate, report.graphics.sessionFrameRate);
  assert.equal(report.summary.termServiceStatus, report.services.termService.status);
  assert.equal(report.summary.isTermServiceRunning, report.services.termService.status === 'Running');
  assert.equal(report.summary.scheduleServiceStatus, report.services.schedule.status);
  assert.equal(report.summary.isScheduleServiceRunning, report.services.schedule.status === 'Running');
  assert.equal(report.summary.activeChildSessionId, report.childSessions.childSessionId);
  assert.equal([30, 60, 120].includes(report.graphics.sessionFrameRate), true);
});

test('integration: diagnoseSessionEnv consumes the live probe and normalizes it', () => {
  const report = getProbe();
  const diagnosis = diagnoseSessionEnv(report);
  assert.equal(['blocked', 'needs-repair', 'needs-restart', 'ready'].includes(diagnosis.status), true);
  assert.equal(diagnosis.ready, diagnosis.status === 'ready');
  assert.equal(Array.isArray(diagnosis.findings), true);
  assert.ok(diagnosis.findings.length > 0);
  for (const finding of diagnosis.findings) {
    assert.equal(typeof finding.code, 'string');
    assert.equal(['ok', 'info', 'warn', 'block'].includes(finding.level), true);
    assert.equal(typeof finding.message, 'string');
  }
  assert.equal(Array.isArray(diagnosis.guidance), true);
  assert.equal(typeof diagnosis.summary, 'string');
  const snapshot = normalizeSessionEnvSnapshot(report);
  if (snapshot === null) throw new Error('normalizeSessionEnvSnapshot returned null');
  assert.equal(snapshot.is64Bit, report.os.is64Bit);
  assert.equal(snapshot.currentBuild, report.os.build);
  assert.equal(snapshot.displayName, report.os.displayName);
  assert.equal(snapshot.wtsapiAvailable, report.wtsapi32.allPresent);
  assert.equal(snapshot.childSessionsEnabled, report.childSessions.enabled);
  assert.equal(snapshot.termServiceStatus, report.services.termService.status);
  assert.equal(snapshot.rdpPort, report.rdp.portNumber);
  assert.equal(snapshot.sessionFrameRate, report.graphics.sessionFrameRate);
});

function extractFunctionSource(name: string): string {
  const start = SCRIPT_SOURCE.indexOf('function ' + name + ' {');
  assert.ok(start >= 0, 'missing function ' + name);
  let depth = 0;
  for (let i = SCRIPT_SOURCE.indexOf('{', start); i < SCRIPT_SOURCE.length; i += 1) {
    const ch = SCRIPT_SOURCE[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return SCRIPT_SOURCE.slice(start, i + 1);
    }
  }
  throw new Error('unbalanced braces in ' + name);
}

interface PendingRenameScenario { array: boolean; values: string[]; }

function runPendingRenameScenarios(scenarios: PendingRenameScenario[]): boolean[] {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-pending-'));
  try {
    const helperPath = join(dir, 'pending-rename.ps1');
    const scenariosPath = join(dir, 'pending-rename.json');
    writeFileSync(scenariosPath, JSON.stringify(scenarios), 'utf8');
    const helper = [
      'param([string]$ScenarioPath)',
      "$ErrorActionPreference = 'Stop'",
      extractFunctionSource('Test-PendingRenameNeedsReboot'),
      extractFunctionSource('Test-HasPendingFileRename'),
      '$script:Stub = $null',
      'function Get-RegistryValue { param([string]$SubKey, [string]$Name) return $script:Stub }',
      '$scenarios = Get-Content -LiteralPath $ScenarioPath -Raw | ConvertFrom-Json',
      'if ($null -eq $scenarios) { $scenarios = @() }',
      '$out = @()',
      'foreach ($scenario in $scenarios) {',
      '    if ($scenario.array) { $script:Stub = [string[]]@($scenario.values) }',
      '    elseif (@($scenario.values).Count -eq 0) { $script:Stub = $null }',
      '    else { $script:Stub = [string]$scenario.values[0] }',
      '    $out += [bool](Test-HasPendingFileRename)',
      '}',
      'ConvertTo-Json -InputObject @($out) -Compress',
    ].join('\n');
    writeFileSync(helperPath, helper, 'utf8');
    const run = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', helperPath, '-ScenarioPath', scenariosPath], {
      timeout: 120000,
      encoding: 'utf8',
    });
    if (run.error) throw run.error;
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout) as boolean | boolean[];
    return Array.isArray(parsed) ? parsed : [parsed];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('regression: app-store pending renames never report a reboot, system files still do', { skip: WINDOWS_ONLY }, () => {
  const gaming = '*1\\??\\C:\\Windows\\System32\\gamingservicesproxy_19.dll.0';
  const scenarios: PendingRenameScenario[] = [
    { array: true, values: [gaming, ''] },
    { array: true, values: ['\\??\\C:\\Program Files\\WindowsApps\\Vendor.App_1.0.0.0_x64__abc\\app.dll'] },
    { array: false, values: [gaming] },
    { array: true, values: [] },
    { array: false, values: [] },
    { array: true, values: ['\\??\\C:\\Windows\\System32\\termsrv.dll', ''] },
    { array: true, values: [gaming, '\\??\\C:\\Windows\\System32\\termsrv.dll'] },
  ];
  assert.deepEqual(runPendingRenameScenarios(scenarios), [false, false, false, false, false, true, true]);
});

test('boundary: omitted -Action defaults to probe and all three -FrameRate values are accepted', () => {
  const defaultRun = runScript([]);
  assert.equal(defaultRun.status, 0, defaultRun.stderr);
  assert.equal(JSON.parse(defaultRun.stdout).action, 'probe');
  for (const rate of ['30', '60', '120']) {
    const run = runScript(['-Action', 'probe', '-FrameRate', rate]);
    assert.equal(run.status, 0, rate + ': ' + run.stderr);
    assert.equal(run.stderr, '');
    assert.equal(JSON.parse(run.stdout).action, 'probe');
  }
});

test('rejection: unknown -Action exits 2 with exact stderr and empty stdout', () => {
  const run = runScript(['-Action', 'bogus']);
  assert.equal(run.status, 2);
  assert.equal(run.stderr.replace(/\r?\n$/, ''), 'child-session-env: unknown -Action; use -Action probe or -Action repair.');
  assert.equal(run.stdout, '');
});

test('rejection: invalid -FrameRate exits 2 with exact stderr and empty stdout', () => {
  for (const rate of ['29', '59', '121']) {
    const run = runScript(['-Action', 'probe', '-FrameRate', rate]);
    assert.equal(run.status, 2);
    assert.equal(run.stderr.replace(/\r?\n$/, ''), 'child-session-env: -FrameRate must be 30, 60 or 120.');
    assert.equal(run.stdout, '');
  }
});

const probeIsAdmin = getProbe().isAdministrator === true;

test('rejection: -Action repair without elevation exits 1 with exact stderr before any write', { skip: probeIsAdmin }, () => {
  const run = runScript(['-Action', 'repair']);
  assert.equal(run.status, 1);
  assert.equal(run.stderr.replace(/\r?\n$/, ''), 'child-session-env: -Action repair requires an elevated administrator session.');
  assert.equal(run.stdout, '');
});
