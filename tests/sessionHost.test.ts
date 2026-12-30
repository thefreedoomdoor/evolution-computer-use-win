/**
 * W2-A tests for scripts/child-session-host.ps1 and src/desktop/sessionHost.ts.
 * No real RDP connection, no real input, no real system mutation: every host
 * interaction is a FakeHost. The only external process is Windows PowerShell
 * used to parse the .ps1 for AST errors and ASCII purity.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createSessionHost,
  isTermServiceRestart,
  SESSION_HOST_CONNECT_TIMEOUT_MESSAGE,
  SESSION_HOST_CREDENTIAL_CANCELLED_MESSAGE,
  SESSION_HOST_DISPOSED_MESSAGE,
  SESSION_HOST_NOT_READY_MESSAGE,
  SESSION_HOST_REQUEST_TIMEOUT_MESSAGE,
  spawnPowerShellHost,
  SessionHostError,
  sessionHostCrashedMessage,
  sessionHostFailedMessage,
} from '../src/desktop/sessionHost.ts';
import type {
  SessionHost,
  SessionHostChild,
  SessionHostConnectOptions,
  SessionHostConnectResult,
  SessionHostEvent,
  SessionHostSpawnProcess,
} from '../src/desktop/sessionHost.ts';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/child-session-host.ps1', import.meta.url));
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, 'utf8');
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function psFunctionBody(source: string, name: string): string {
  const start = source.indexOf(`function ${name} {`);
  assert.notEqual(start, -1, `function ${name}`);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

test('child-session-host.ps1: PowerShell AST parse reports 0 errors and a non-empty token stream', () => {
  const escapedPath = SCRIPT_PATH.replace(/'/g, "''");
  const command = [
    "$ErrorActionPreference = 'Stop'",
    '$tokens = $null; $errors = $null',
    "[System.Management.Automation.Language.Parser]::ParseFile('" + escapedPath + "', [ref]$tokens, [ref]$errors) | Out-Null",
    "Write-Output ('TOKENS=' + $tokens.Count)",
    "Write-Output ('ERRORS=' + $errors.Count)",
    "foreach ($e in $errors) { Write-Output ('ERROR=' + $e.Message) }",
  ].join('; ');
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', command], { timeout: 180000, encoding: 'utf8' });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0);
  const tokenMatch = /^TOKENS=(\d+)$/m.exec(result.stdout);
  const errorsMatch = /^ERRORS=(\d+)$/m.exec(result.stdout);
  assert.ok(tokenMatch !== null, result.stdout);
  assert.ok(errorsMatch !== null, result.stdout);
  assert.ok(Number(tokenMatch![1]) > 0);
  assert.equal(Number(errorsMatch![1]), 0, result.stdout);
  assert.equal(result.stdout.includes('ERROR='), false);
});

test('child-session-host.ps1: pure ASCII (nonAscii=0)', () => {
  let nonAscii = 0;
  for (let i = 0; i < SCRIPT_SOURCE.length; i += 1) {
    if (SCRIPT_SOURCE.charCodeAt(i) > 127) nonAscii += 1;
  }
  assert.equal(nonAscii, 0);
});

test('child-session-host.ps1: frozen contract literals are present and no hidden-window shortcut exists', () => {
  const required = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'ChildSessionAxHost',
    '8B918B82-7985-4C24-89DF-C33AD2BBFBCD',
    'MsTscAx.MsTscAx.10',
    'ConnectToChildSession',
    'UseCurrentToken',
    'CredUIPromptForWindowsCredentials',
    'NetUserGetInfo',
    'GetUserNameExW',
    'DPAPI',
    'DescribeRdpServiceState',
    'GetTermServiceProcessId',
    'ShowInTaskbar',
    'Opacity',
    '-32000',
    'command',
    'preview',
    'status',
    'disconnect',
  ];
  for (const needle of required) {
    assert.equal(SCRIPT_SOURCE.includes(needle), true, needle);
  }
  assert.equal(/\.Hide\s*\(/.test(SCRIPT_SOURCE), false);
  assert.equal(/Minimized/i.test(SCRIPT_SOURCE), false);
});

test('child-session-host.ps1: reads configured non-default RDP port and applies RDPPort on connect', () => {
  assert.equal(SCRIPT_SOURCE.includes('function Get-ConfiguredRdpPort'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:RdpOcx.AdvancedSettings2.RDPPort = $rdpPort'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:RdpOcx.AdvancedSettings7.RDPPort = $rdpPort'), true);
  assert.equal(SCRIPT_SOURCE.includes("$parts.Add('RdpPort=' + $diagPort)"), true);
});

test('child-session-host.ps1: listens for RDP disconnect and surfaces failure reason on next CredUI prompt', () => {
  assert.equal(SCRIPT_SOURCE.includes("Register-ObjectEvent -InputObject $script:RdpOcx -EventName 'OnDisconnected'"), true);
  assert.equal(SCRIPT_SOURCE.includes('function Get-RdpDisconnectHint'), true);
  assert.equal(SCRIPT_SOURCE.includes('function Get-RdpConnectedState'), true);
  assert.equal(SCRIPT_SOURCE.includes('function Get-RecentRdpDisconnectReason'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:ConnectSawConnecting -and $state -eq 0'), true);
  assert.equal(SCRIPT_SOURCE.includes('Request-CredUiCredential -UserName $lockedName -Detail $script:LastConnectError'), true);
  assert.equal(SCRIPT_SOURCE.includes('$l1Timeout = [Math]::Min(8, $ConnectTimeoutSeconds)'), true);
  assert.equal(SCRIPT_SOURCE.includes('function Reset-RdpClientState'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:RdpOcx.AdvancedSettings2.EnableAutoReconnect = $false'), true);
  assert.equal(SCRIPT_SOURCE.includes("[sid=' + $last + ', prev=' + $PreviousSessionId + ', rdpState=' + $lastState + ', extReason=' + $lastExt + ']"), true);
});

test('child-session-host.ps1: credential ladder and warm-reuse primitives are present', () => {
  const required = [
    'MsTscAx.MsTscAx.11',
    'MsTscAx.MsTscAx.12',
    'MsTscAx.MsTscAx.9',
    'CredReadW',
    'CredWriteW',
    'CredDeleteW',
    'CredPackAuthenticationBufferW',
    'ProtectedData',
    'LimitBlankPasswordUse',
    'evolution-cu/child-session/localhost',
    'TERMSRV/localhost',
    'WTSQuerySessionInformationW',
    'IsSessionConnected',
    'Set-LoopbackCertificateTrust',
    '$script:Reused',
    'reused',
  ];
  for (const needle of required) {
    assert.equal(SCRIPT_SOURCE.includes(needle), true, needle);
  }
});

test('child-session-host.ps1: preview window is borderless with its own drag bar, close button and resize grip', () => {
  assert.equal(SCRIPT_SOURCE.includes('FormBorderStyle]::None'), true);
  assert.equal(SCRIPT_SOURCE.includes('FormBorderStyle]::Sizable'), false);
  for (const needle of ['ChromeDragStart', 'ChromeDragMove', 'ChromeDragEnd', 'ChromeGrip', 'SizeNWSE', 'ChromeClose.Add_Click', '$script:Form.Close()']) {
    assert.equal(SCRIPT_SOURCE.includes(needle), true, needle);
  }
});

test('child-session-host.ps1: chrome input polls GetAsyncKeyState because the connected RDP ActiveX swallows button messages', () => {
  for (const needle of ['GetAsyncKeyState', 'ChildSessionInput', 'ChromeWatch', 'ChromeUpTicks', 'ChromeAction.Kind -eq \'drag\'', 'ChromeAction.Kind -eq \'resize\'', '$script:ChromeWatch.Start()']) {
    assert.equal(SCRIPT_SOURCE.includes(needle), true, needle);
  }
  assert.equal(SCRIPT_SOURCE.includes('if ($null -eq $script:ChromeAction)'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:ChromeWatch.Interval = 20'), true);
});

test('child-session-host.ps1: avoids any global WH_MOUSE_LL hook and uses local GetAsyncKeyState rising-edge polling', () => {
  assert.equal(SCRIPT_SOURCE.includes('SetWindowsHookEx(14'), false);
  assert.equal(SCRIPT_SOURCE.includes('UnhookWindowsHookEx'), false);
  assert.equal(SCRIPT_SOURCE.includes('ChildSessionMouseState'), false);
  assert.equal(SCRIPT_SOURCE.includes('$down = ([ChildSessionInput]::GetAsyncKeyState(1) -band 0x8000) -ne 0'), true);
  assert.equal(SCRIPT_SOURCE.includes('if ($script:ChromeWasDown) { return }'), true);
});

test('child-session-host.ps1: the chrome poll timer only runs while the preview is visible', () => {
  const init = psFunctionBody(SCRIPT_SOURCE, 'Initialize-RdpControl');
  assert.equal(init.includes('$script:ChromeWatch.Start()'), false);
  const startFn = psFunctionBody(SCRIPT_SOURCE, 'Start-ChromeWatch');
  assert.equal(startFn.includes('$script:ChromeWatch.Start()'), true);
  assert.equal(startFn.includes('$script:ChromeWasDown = $false'), true);
  const stopFn = psFunctionBody(SCRIPT_SOURCE, 'Stop-ChromeWatch');
  assert.equal(stopFn.includes('$script:ChromeWatch.Stop()'), true);
  assert.equal(stopFn.includes('$script:ChromeWasDown = $false'), true);
  const preview = psFunctionBody(SCRIPT_SOURCE, 'Set-PreviewVisible');
  const visibleBranch = preview.indexOf('if ($Visible) {');
  const shown = preview.indexOf('$script:Form.Opacity = 1', visibleBranch);
  const startCall = preview.indexOf('Start-ChromeWatch', shown);
  const hiddenBranch = preview.indexOf('} else {', shown);
  const stopCall = preview.indexOf('Stop-ChromeWatch', hiddenBranch);
  assert.ok(visibleBranch !== -1 && shown > visibleBranch && startCall > shown);
  assert.ok(hiddenBranch > startCall && stopCall > hiddenBranch);
  assert.equal((SCRIPT_SOURCE.match(/\$script:ChromeWatch\.Start\(\)/g) ?? []).length, 1);
  assert.equal((SCRIPT_SOURCE.match(/\$script:ChromeWatch\.Stop\(\)/g) ?? []).length, 1);
  assert.ok(SCRIPT_SOURCE.includes('} finally {\n    Stop-ChromeWatch\n    Restore-LoopbackCertificateTrust'));
});

test('child-session-host.ps1: chrome actions only start on a fresh press over the chrome, not in the RDP area', () => {
  assert.equal(SCRIPT_SOURCE.includes('$start = $pt'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:ChromeClose.PointToClient($start)'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:ChromeGrip.PointToClient($start)'), true);
  assert.equal(SCRIPT_SOURCE.includes('$script:Chrome.PointToClient($start)'), true);
  assert.equal(SCRIPT_SOURCE.includes('Cursor = $start'), true);
  const tickStart = SCRIPT_SOURCE.indexOf('$script:ChromeWatch.Add_Tick({');
  const tickDecisionEnd = SCRIPT_SOURCE.indexOf('$script:ChromeUpTicks++');
  assert.ok(tickStart !== -1 && tickDecisionEnd > tickStart);
  const pressDecision = SCRIPT_SOURCE.slice(tickStart, tickDecisionEnd);
  assert.equal(pressDecision.includes('PointToClient($pt)'), false);
});

test('child-session-host.ps1: preview form is shown without activation (ShowWithoutActivation, WS_EX_NOACTIVATE, SW_SHOWNOACTIVATE)', () => {
  assert.equal(SCRIPT_SOURCE.includes('public sealed class ChildSessionForm : Form'), true);
  assert.equal(SCRIPT_SOURCE.includes('protected override bool ShowWithoutActivation { get { return true; } }'), true);
  assert.equal(SCRIPT_SOURCE.includes('cp.ExStyle |= 0x08000000;'), true);
  assert.equal(SCRIPT_SOURCE.includes('return ShowWindow(hWnd, 4);'), true);
  assert.equal(SCRIPT_SOURCE.includes('New-Object ChildSessionForm'), true);
  assert.equal(SCRIPT_SOURCE.includes('New-Object System.Windows.Forms.Form'), false);
  const init = psFunctionBody(SCRIPT_SOURCE, 'Initialize-RdpControl');
  const showIdx = init.indexOf('$script:Form.Show()');
  assert.ok(showIdx !== -1);
  assert.ok(init.indexOf('[void][ChildSessionNative]::ShowNoActivate($script:Form.Handle)', showIdx) > showIdx);
  const preview = psFunctionBody(SCRIPT_SOURCE, 'Set-PreviewVisible');
  assert.ok(preview.indexOf('$script:Form.Opacity = 1') < preview.indexOf('[void][ChildSessionNative]::ShowNoActivate($script:Form.Handle)'));
  assert.equal(preview.includes('.Activate('), false);
  assert.equal(preview.includes('.Focus('), false);
  assert.equal((SCRIPT_SOURCE.match(/\[ChildSessionNative\]::ShowNoActivate\(\$script:Form\.Handle\)/g) ?? []).length, 2);
});

test('child-session-host.ps1: saved credentials only use the tool-owned target and never touch TERMSRV/localhost', () => {
  const getSaved = psFunctionBody(SCRIPT_SOURCE, 'Get-SavedCredential');
  const clearSaved = psFunctionBody(SCRIPT_SOURCE, 'Clear-SavedCredential');
  for (const body of [getSaved, clearSaved]) {
    assert.equal(body.includes('TERMSRV/localhost'), false);
    assert.equal(body.includes('evolution-cu/child-session/localhost'), true);
  }
  assert.equal(/DeleteCredential\([^)]*TERMSRV/.test(SCRIPT_SOURCE), false);
  assert.equal(/TryReadCredential\([^)]*TERMSRV/.test(SCRIPT_SOURCE), false);
});

test('child-session-host.ps1: clearing saved credentials also prunes the empty tool-owned credential subkey', () => {
  const clearSaved = psFunctionBody(SCRIPT_SOURCE, 'Clear-SavedCredential');
  assert.ok(clearSaved.includes('Remove-EmptyCredentialSubkey'));
  const prune = psFunctionBody(SCRIPT_SOURCE, 'Remove-EmptyCredentialSubkey');
  assert.ok(prune.includes('Software\\Microsoft\\Windows\\CurrentVersion\\Credentials\\evolution-cu\\child-session\\localhost'));
  assert.ok(prune.includes('Software\\Microsoft\\Windows\\CurrentVersion\\Credentials'));
  assert.ok(prune.includes('$child.SubKeyCount -eq 0 -and $child.ValueCount -eq 0'));
  assert.ok(prune.includes('$parent.DeleteSubKey($leaf, $false)'));
  assert.equal(prune.includes('TERMSRV/localhost'), false);
});

test('child-session-host.ps1: DPAPI reads CurrentUser first, migrates legacy LocalMachine, and tightens the ACL before writing', () => {
  assert.equal(SCRIPT_SOURCE.includes('DataProtectionScope]::CurrentUser'), true);
  assert.equal(SCRIPT_SOURCE.includes('DataProtectionScope]::LocalMachine'), true);
  const getDpapi = psFunctionBody(SCRIPT_SOURCE, 'Get-DpapiCredential');
  const saveDpapi = psFunctionBody(SCRIPT_SOURCE, 'Save-DpapiCredential');
  const scopesIdx = getDpapi.indexOf('$scopes = @(');
  assert.notEqual(scopesIdx, -1);
  const currentIdx = getDpapi.indexOf('DataProtectionScope]::CurrentUser', scopesIdx);
  const machineIdx = getDpapi.indexOf('DataProtectionScope]::LocalMachine', scopesIdx);
  assert.ok(currentIdx !== -1 && machineIdx !== -1 && currentIdx < machineIdx);
  assert.ok(getDpapi.includes('if (-not (Save-DpapiCredential -UserName $parts[0] -Password $parts[1])) { return $null }'));
  assert.ok(saveDpapi.includes('DataProtectionScope]::CurrentUser'));
  assert.ok(saveDpapi.includes('Set-PrivateFileAcl -Path $tempPath'));
  assert.ok(saveDpapi.includes('Set-PrivateFileAcl -Path $filePath'));
  const aclTempIdx = saveDpapi.indexOf('Set-PrivateFileAcl -Path $tempPath');
  const writeTempIdx = saveDpapi.indexOf('WriteAllBytes($tempPath, $protected)');
  assert.ok(aclTempIdx !== -1 && writeTempIdx !== -1 && aclTempIdx < writeTempIdx);
  const acl = psFunctionBody(SCRIPT_SOURCE, 'Set-PrivateFileAcl');
  assert.ok(acl.includes('FileSecurity'));
  assert.ok(acl.includes('SetAccessRuleProtection($true, $false)'));
  assert.ok(acl.includes('FileSystemAccessRule'));
  assert.ok(acl.includes('WindowsIdentity]::GetCurrent().Name'));
  assert.ok(acl.includes('AreAccessRulesProtected'));
  assert.equal(/catch\s*\{\s*\}/.test(acl), false);
});

test('child-session-host.ps1: warm reuse must really connect and Wait rejects the previous session id', () => {
  const wait = psFunctionBody(SCRIPT_SOURCE, 'Wait-ChildSessionConnected');
  assert.ok(wait.includes('param([int]$TimeoutSeconds, [int]$PreviousSessionId = -1, [switch]$RequireRdpConnected)'));
  assert.ok(wait.includes('Test-ChildSessionConnectionReady -SessionId $sid -PreviousSessionId $PreviousSessionId'));
  assert.ok(wait.includes('Test-ChildSessionConnectionReady -SessionId $last -PreviousSessionId $PreviousSessionId'));
  const ready = psFunctionBody(SCRIPT_SOURCE, 'Test-ChildSessionConnectionReady');
  assert.ok(ready.includes('if ($SessionId -eq $PreviousSessionId) { return $false }'));
  assert.ok(ready.includes('if ($RequireRdpConnected -and -not (Test-RdpClientConnected)) { return $false }'));
  const rdp = psFunctionBody(SCRIPT_SOURCE, 'Test-RdpClientConnected');
  assert.ok(rdp.includes('$script:RdpOcx.Connected'));
  const connect = psFunctionBody(SCRIPT_SOURCE, 'Connect-ChildSession');
  assert.ok(connect.includes('$reuseExisting = ($existing -gt 0 -and [ChildSessionNative]::IsSessionConnected($existing))'));
  assert.ok(connect.includes('$script:Reused = $false'));
  assert.ok(connect.includes('if ($reuseExisting) { $waitPrevious = -1 }'));
  assert.equal(connect.split('-RequireRdpConnected:$reuseExisting').length - 1, 3);
  assert.ok(connect.includes('if ($reuseExisting -and $sid -eq $existing) { $script:Reused = $true }'));
  const connectIdx = connect.indexOf('$script:RdpOcx.Connect()');
  const reusedIdx = connect.indexOf('$script:Reused = $true');
  assert.ok(connectIdx !== -1 && reusedIdx !== -1 && connectIdx < reusedIdx);
  const legacyShortcut = /if \(\$existing -gt 0 -and \[ChildSessionNative\]::IsSessionConnected\(\$existing\)\) \{\s*\$script:ChildSessionId = \$existing/;
  assert.equal(legacyShortcut.test(connect), false);
});

test('child-session-host.ps1: child session starts a hidden idle PowerShell shell instead of explorer so Run entries never launch there', () => {
  const program = psFunctionBody(SCRIPT_SOURCE, 'Get-ChildSessionShellProgram');
  assert.ok(program.includes('powershell.exe'));
  assert.ok(program.includes('-WindowStyle Hidden'));
  assert.ok(program.includes('Start-Sleep'));
  const apply = psFunctionBody(SCRIPT_SOURCE, 'Set-ChildSessionShellProgram');
  assert.ok(apply.includes('SecuredSettings.StartProgram'));
  const connect = psFunctionBody(SCRIPT_SOURCE, 'Connect-ChildSession');
  const shellIdx = connect.indexOf('Set-ChildSessionShellProgram -Program (Get-ChildSessionShellProgram)');
  const firstConnect = connect.indexOf('$script:RdpOcx.Connect()');
  assert.ok(shellIdx !== -1 && firstConnect !== -1 && shellIdx < firstConnect);
  const ready = psFunctionBody(SCRIPT_SOURCE, 'Test-ChildSessionDesktopReady');
  assert.ok(ready.includes('Get-Process -Name explorer,powershell'));
});

test('child-session-host.ps1: loopback cert trust snapshots the original CertHash, never overwrites a user value, and restores on disconnect/finally', () => {
  const readState = psFunctionBody(SCRIPT_SOURCE, 'Read-CertTrustState');
  assert.ok(readState.includes('GetValueNames()'));
  assert.ok(readState.includes("GetValue('CertHash', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)"));
  assert.ok(readState.includes('$raw -isnot [byte[]]'));
  assert.ok(readState.includes('Ok = $false'));
  const setTrust = psFunctionBody(SCRIPT_SOURCE, 'Set-LoopbackCertificateTrust');
  const snapshotIdx = setTrust.indexOf('$script:CertTrustSnapshot = $state');
  const setValueIdx = setTrust.indexOf("SetValue('CertHash'");
  assert.ok(snapshotIdx !== -1 && setValueIdx !== -1 && snapshotIdx < setValueIdx);
  assert.ok(setTrust.includes('if ($snap.KeyExisted -and $snap.HadValue)'));
  assert.ok(setTrust.includes('Never overwrite an existing user CertHash'));
  assert.ok(setTrust.includes('$script:CertTrustChanged = $true'));
  const restoreFn = psFunctionBody(SCRIPT_SOURCE, 'Restore-LoopbackCertificateTrust');
  assert.ok(restoreFn.includes("SetValue('CertHash', $snap.Value, [Microsoft.Win32.RegistryValueKind]::Binary)"));
  assert.ok(restoreFn.includes("DeleteValue('CertHash', $false)"));
  assert.ok(restoreFn.includes("DeleteSubKey('localhost', $false)"));
  assert.ok(restoreFn.includes('if (-not $script:CertTrustChanged) { return }'));
  assert.ok(SCRIPT_SOURCE.includes('if (-not $okConnect) { Restore-LoopbackCertificateTrust }'));
  const disconnectStart = SCRIPT_SOURCE.indexOf("$command -eq 'disconnect'");
  assert.notEqual(disconnectStart, -1);
  const disconnectEnd = SCRIPT_SOURCE.indexOf('Write-JsonLine $reply', disconnectStart);
  assert.ok(disconnectEnd > disconnectStart);
  assert.ok(SCRIPT_SOURCE.slice(disconnectStart, disconnectEnd).includes('Restore-LoopbackCertificateTrust'));
  assert.ok(SCRIPT_SOURCE.includes('} finally {\n    Stop-ChromeWatch\n    Restore-LoopbackCertificateTrust'));
});

class FakeHost implements SessionHostChild {
  readonly written: string[] = [];
  readonly lineListeners = new Set<(line: string) => void>();
  readonly exitListeners = new Set<(code: number | null) => void>();
  readonly errorListeners = new Set<(error: Error) => void>();
  killCalls = 0;

  writeLine(line: string): void {
    this.written.push(line);
  }
  onLine(listener: (line: string) => void): () => void {
    this.lineListeners.add(listener);
    return () => { this.lineListeners.delete(listener); };
  }
  onExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => { this.exitListeners.delete(listener); };
  }
  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => { this.errorListeners.delete(listener); };
  }
  kill(): void {
    this.killCalls += 1;
  }
  emit(value: unknown): void {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    for (const listener of [...this.lineListeners]) listener(text);
  }
  exit(code: number | null = 0): void {
    for (const listener of [...this.exitListeners]) listener(code);
  }
  fail(error: Error): void {
    for (const listener of [...this.errorListeners]) listener(error);
  }
  messages(): Record<string, unknown>[] {
    return this.written.map((line) => JSON.parse(line) as Record<string, unknown>);
  }
  lastMessage(): Record<string, unknown> {
    return this.messages()[this.messages().length - 1]!;
  }
}

function connectReply(id: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1, id, ok: true, command: 'connect', state: 'ready',
    childSessionId: 4, credentialLevel: 'current-token', termServiceProcessId: 111, reused: false,
    ...overrides,
  };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await flush();
  }
}

async function connectHost(
  host: SessionHost,
  fake: FakeHost,
  overrides: Record<string, unknown> = {},
  options?: SessionHostConnectOptions,
): Promise<SessionHostConnectResult> {
  const pending = host.connect(options);
  await flush();
  const id = fake.lastMessage().id as number;
  fake.emit(connectReply(id, overrides));
  return await pending;
}

test('createSessionHost: connect sends a v1 connect command and becomes ready', async () => {
  const fake = new FakeHost();
  let spawnCount = 0;
  const host = createSessionHost({ spawnHost: () => { spawnCount += 1; return fake; }, connectTimeoutMs: 1000 });
  const pending = host.connect({ width: 1024, height: 768, preview: true });
  await flush();
  assert.equal(spawnCount, 1);
  const sent = fake.messages()[0]!;
  assert.equal(sent.v, 1);
  assert.equal(sent.command, 'connect');
  assert.deepEqual(sent.options, { width: 1024, height: 768, preview: true });
  fake.emit(connectReply(sent.id as number, { childSessionId: 7, termServiceProcessId: 321 }));
  const result = await pending;
  assert.deepEqual(result, { childSessionId: 7, credentialLevel: 'current-token', termServiceProcessId: 321, reused: false });
  const snapshot = host.getSnapshot();
  assert.equal(snapshot.state, 'ready');
  assert.equal(snapshot.childSessionId, 7);
  assert.equal(snapshot.credentialLevel, 'current-token');
  assert.equal(snapshot.termServiceProcessId, 321);
  assert.equal(snapshot.previewVisible, true);
  assert.equal(snapshot.lastError, null);
  host.dispose();
});

test('createSessionHost: a second connect reuses the ready session without writing again', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  const first = await connectHost(host, fake, { childSessionId: 12 });
  assert.equal(first.reused, false);
  const before = fake.written.length;
  const second = await host.connect();
  assert.equal(second.reused, true);
  assert.equal(second.childSessionId, 12);
  assert.equal(fake.written.length, before);
  host.dispose();
});

test('createSessionHost: host-reported reused=true is surfaced', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  const result = await connectHost(host, fake, { reused: true, childSessionId: 33 });
  assert.equal(result.reused, true);
  assert.equal(result.childSessionId, 33);
  host.dispose();
});

test('createSessionHost: concurrent connect calls share one in-flight promise', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  const a = host.connect();
  const b = host.connect();
  assert.equal(a, b);
  await flush();
  assert.equal(fake.written.length, 1);
  fake.emit(connectReply(fake.messages()[0]!.id as number));
  await a;
  assert.equal(host.getSnapshot().state, 'ready');
  host.dispose();
});

test('createSessionHost: 516 disconnect automatically captures DescribeRdpServiceState and a TermService restart', async () => {
  const fake = new FakeHost();
  const diagText = 'TermService=Running/Manual | ServiceDll=C:\\WINDOWS\\System32\\termsrv.dll | Port3389Listening=True';
  let describeCalls = 0;
  let pidCalls = 0;
  const host = createSessionHost({
    spawnHost: () => fake,
    describeRdpServiceState: () => { describeCalls += 1; return diagText; },
    getTermServiceProcessId: () => { pidCalls += 1; return 5555; },
    connectTimeoutMs: 1000,
  });
  await connectHost(host, fake, { childSessionId: 4, termServiceProcessId: 4444 });
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));
  fake.emit({ v: 1, event: 'disconnect', reasonCode: 516, message: 'RDP child session link was lost unexpectedly (reasonCode 516).' });
  await waitFor(() => events.some((event) => event.type === 'disconnect'));
  const ev = events.find((event) => event.type === 'disconnect');
  if (ev === undefined || ev.type !== 'disconnect') throw new Error('missing disconnect event');
  assert.equal(ev.disconnect.reasonCode, 516);
  assert.equal(ev.disconnect.message, 'RDP child session link was lost unexpectedly (reasonCode 516).');
  assert.deepEqual(ev.disconnect.diagnosis, {
    serviceState: diagText,
    termServiceProcessIdAtConnect: 4444,
    termServiceProcessIdNow: 5555,
    termServiceRestarted: true,
  });
  assert.equal(describeCalls, 1);
  assert.equal(pidCalls, 1);
  const snapshot = host.getSnapshot();
  assert.equal(snapshot.state, 'disconnected');
  assert.equal(snapshot.childSessionId, null);
  assert.equal(snapshot.lastDisconnect?.reasonCode, 516);
  host.dispose();
});

test('createSessionHost: 516 diagnosis termServiceRestarted=false when the process id is unchanged', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({
    spawnHost: () => fake,
    describeRdpServiceState: () => 'TermService=Running',
    getTermServiceProcessId: () => 4444,
    connectTimeoutMs: 1000,
  });
  await connectHost(host, fake, { termServiceProcessId: 4444 });
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));
  fake.emit({ v: 1, event: 'disconnect', reasonCode: 516, message: 'lost' });
  await waitFor(() => events.some((event) => event.type === 'disconnect'));
  const ev = events.find((event) => event.type === 'disconnect');
  if (ev === undefined || ev.type !== 'disconnect') throw new Error('missing disconnect event');
  assert.equal(ev.disconnect.diagnosis?.termServiceRestarted, false);
  assert.equal(ev.disconnect.diagnosis?.termServiceProcessIdAtConnect, 4444);
  assert.equal(ev.disconnect.diagnosis?.termServiceProcessIdNow, 4444);
  host.dispose();
});

test('createSessionHost: a non-516 disconnect does not call the diagnostics', async () => {
  const fake = new FakeHost();
  let describeCalls = 0;
  const host = createSessionHost({
    spawnHost: () => fake,
    describeRdpServiceState: () => { describeCalls += 1; return 'should not be read'; },
    connectTimeoutMs: 1000,
  });
  await connectHost(host, fake);
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));
  fake.emit({ v: 1, event: 'disconnect', reasonCode: 5, message: 'bye' });
  await flush();
  const ev = events.find((event) => event.type === 'disconnect');
  if (ev === undefined || ev.type !== 'disconnect') throw new Error('missing disconnect event');
  assert.equal(ev.disconnect.diagnosis, null);
  assert.equal(describeCalls, 0);
  assert.equal(host.getSnapshot().state, 'disconnected');
  host.dispose();
});

test('createSessionHost: a failing diagnosis is captured as error text instead of throwing', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({
    spawnHost: () => fake,
    describeRdpServiceState: () => { throw new Error('boom'); },
    connectTimeoutMs: 1000,
  });
  await connectHost(host, fake, { termServiceProcessId: 9 });
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));
  fake.emit({ v: 1, event: 'disconnect', reasonCode: 516, message: 'lost' });
  await waitFor(() => events.some((event) => event.type === 'disconnect'));
  const ev = events.find((event) => event.type === 'disconnect');
  if (ev === undefined || ev.type !== 'disconnect') throw new Error('missing disconnect event');
  assert.equal(ev.disconnect.diagnosis?.error, 'boom');
  assert.equal(ev.disconnect.diagnosis?.serviceState, '');
  assert.equal(ev.disconnect.diagnosis?.termServiceRestarted, false);
  host.dispose();
});

test('createSessionHost: credential cancellation rejects CREDENTIAL_CANCELLED with the exact text and can retry', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  const pending = host.connect();
  await flush();
  const first = fake.messages()[0]!;
  fake.emit({ v: 1, id: first.id, ok: false, command: 'connect', errorCode: 'CREDENTIAL_CANCELLED', message: SESSION_HOST_CREDENTIAL_CANCELLED_MESSAGE });
  await assert.rejects(pending, (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'CREDENTIAL_CANCELLED');
    assert.equal(error.message, SESSION_HOST_CREDENTIAL_CANCELLED_MESSAGE);
    return true;
  });
  assert.equal(host.getSnapshot().state, 'idle');
  assert.equal(host.getSnapshot().lastError, SESSION_HOST_CREDENTIAL_CANCELLED_MESSAGE);
  assert.equal(fake.written.every((line) => !/password/i.test(line)), true);
  const retry = host.connect();
  await flush();
  fake.emit(connectReply(fake.messages()[1]!.id as number));
  const result = await retry;
  assert.equal(result.childSessionId, 4);
  assert.equal(host.getSnapshot().state, 'ready');
  host.dispose();
});

test('createSessionHost: preview, status, disconnect lifecycle', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  await connectHost(host, fake, { childSessionId: 12, termServiceProcessId: 888 });

  const previewPending = host.preview(true);
  await flush();
  const previewMessage = fake.messages()[1]!;
  assert.equal(previewMessage.command, 'preview');
  assert.equal(previewMessage.visible, true);
  fake.emit({ v: 1, id: previewMessage.id, ok: true, command: 'preview', visible: true });
  assert.deepEqual(await previewPending, { visible: true });
  assert.equal(host.getSnapshot().previewVisible, true);

  const statusPending = host.status();
  await flush();
  const statusMessage = fake.messages()[2]!;
  assert.equal(statusMessage.command, 'status');
  fake.emit({ v: 1, id: statusMessage.id, ok: true, command: 'status', state: 'ready', childSessionId: 12, credentialLevel: 'credential-manager', previewVisible: true, termServiceProcessId: 888 });
  const statusSnapshot = await statusPending;
  assert.equal(statusSnapshot.state, 'ready');
  assert.equal(statusSnapshot.credentialLevel, 'credential-manager');
  assert.equal(statusSnapshot.previewVisible, true);

  const disconnectPending = host.disconnect();
  await flush();
  const disconnectMessage = fake.messages()[3]!;
  assert.equal(disconnectMessage.command, 'disconnect');
  fake.emit({ v: 1, id: disconnectMessage.id, ok: true, command: 'disconnect', disconnected: true });
  assert.deepEqual(await disconnectPending, { disconnected: true });
  assert.equal(host.getSnapshot().state, 'disconnected');
  assert.equal(host.getSnapshot().childSessionId, null);
  assert.equal(host.getSnapshot().previewVisible, false);

  const before = fake.written.length;
  assert.deepEqual(await host.disconnect(), { disconnected: false });
  assert.equal(fake.written.length, before);
  await assert.rejects(host.preview(true), (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'SESSION_HOST_NOT_READY');
    assert.equal(error.message, SESSION_HOST_NOT_READY_MESSAGE);
    return true;
  });
  host.dispose();
});

test('createSessionHost: preview-hidden event clears previewVisible without disconnecting', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  await connectHost(host, fake, { childSessionId: 12, termServiceProcessId: 888 });
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));

  const previewPending = host.preview(true);
  await flush();
  const previewMessage = fake.messages()[1]!;
  fake.emit({ v: 1, id: previewMessage.id, ok: true, command: 'preview', visible: true });
  assert.deepEqual(await previewPending, { visible: true });
  assert.equal(host.getSnapshot().previewVisible, true);

  fake.emit({ v: 1, event: 'preview-hidden' });
  await waitFor(() => events.some((event) => event.type === 'preview-hidden'));
  const hidden = events.find((event) => event.type === 'preview-hidden');
  if (hidden === undefined || hidden.type !== 'preview-hidden') throw new Error('missing preview-hidden event');
  assert.equal(hidden.snapshot.previewVisible, false);
  assert.equal(host.getSnapshot().previewVisible, false);
  assert.equal(host.getSnapshot().state, 'ready');
  assert.equal(events.some((event) => event.type === 'disconnect'), false);
  host.dispose();
});

test('createSessionHost: connect timeout rejects SESSION_HOST_TIMEOUT, marks failed, and ignores the late reply', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 20, requestTimeoutMs: 50 });
  const pending = host.connect();
  await assert.rejects(pending, (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'SESSION_HOST_TIMEOUT');
    assert.equal(error.message, SESSION_HOST_CONNECT_TIMEOUT_MESSAGE);
    return true;
  });
  assert.equal(host.getSnapshot().state, 'failed');
  assert.equal(host.getSnapshot().lastError, SESSION_HOST_CONNECT_TIMEOUT_MESSAGE);
  const oldId = fake.messages()[0]!.id as number;
  fake.emit(connectReply(oldId));
  await flush();
  assert.equal(host.getSnapshot().state, 'failed');
  const retry = host.connect();
  await flush();
  assert.equal(fake.written.length, 2);
  assert.notEqual(fake.messages()[1]!.id, oldId);
  fake.emit(connectReply(fake.messages()[1]!.id as number));
  await retry;
  assert.equal(host.getSnapshot().state, 'ready');
  host.dispose();
});

test('createSessionHost: a non-connect request timeout uses the generic timeout text', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000, requestTimeoutMs: 20 });
  await connectHost(host, fake);
  await assert.rejects(host.status(), (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'SESSION_HOST_TIMEOUT');
    assert.equal(error.message, SESSION_HOST_REQUEST_TIMEOUT_MESSAGE);
    return true;
  });
  host.dispose();
});

test('createSessionHost: host crash rejects pending requests with SESSION_HOST_CRASHED, then connect respawns', async () => {
  const fakes = [new FakeHost(), new FakeHost()];
  let spawnIndex = 0;
  const host = createSessionHost({ spawnHost: () => fakes[spawnIndex++]!, connectTimeoutMs: 1000 });
  await connectHost(host, fakes[0]!);
  const pendingStatus = host.status();
  await flush();
  fakes[0]!.exit(1);
  await assert.rejects(pendingStatus, (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'SESSION_HOST_CRASHED');
    assert.equal(error.message, sessionHostCrashedMessage(1));
    return true;
  });
  assert.equal(host.getSnapshot().state, 'failed');
  assert.equal(host.getSnapshot().lastError, '子会话宿主进程意外退出（exitCode=1），连接已断开。');
  assert.equal(host.getSnapshot().childSessionId, null);
  const retry = host.connect();
  await flush();
  assert.equal(spawnIndex, 2);
  assert.equal(fakes[1]!.written.length, 1);
  fakes[1]!.emit(connectReply(fakes[1]!.messages()[0]!.id as number));
  await retry;
  assert.equal(host.getSnapshot().state, 'ready');
  host.dispose();
});

test('createSessionHost: idleTimeoutMs releases the host as suspended and the next connect respawns', async () => {
  const fakes = [new FakeHost(), new FakeHost()];
  let spawnIndex = 0;
  const host = createSessionHost({ spawnHost: () => fakes[spawnIndex++]!, connectTimeoutMs: 1000, idleTimeoutMs: 20 });
  await connectHost(host, fakes[0]!);
  await waitFor(() => host.getSnapshot().state === 'suspended');
  assert.equal(fakes[0]!.killCalls, 1);
  const retry = host.connect();
  await flush();
  assert.equal(spawnIndex, 2);
  fakes[1]!.emit(connectReply(fakes[1]!.messages()[0]!.id as number));
  await retry;
  assert.equal(host.getSnapshot().state, 'ready');
  host.dispose();
});

test('createSessionHost: dispose() kills the host, rejects pending requests, and blocks later calls', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  await connectHost(host, fake);
  const pendingStatus = host.status();
  await flush();
  host.dispose();
  await assert.rejects(pendingStatus, (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'SESSION_HOST_DISPOSED');
    assert.equal(error.message, SESSION_HOST_DISPOSED_MESSAGE);
    return true;
  });
  assert.equal(fake.killCalls, 1);
  assert.equal(host.getSnapshot().state, 'disposed');
  await assert.rejects(host.connect(), (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.message, SESSION_HOST_DISPOSED_MESSAGE);
    return true;
  });
  host.dispose();
  assert.equal(fake.killCalls, 1);
});

test('createSessionHost: connects validation rejects bad width, height, preview and timeout', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  await assert.rejects(host.connect({ width: 0 }), (error: unknown) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal((error as Error).message, 'connect 的 width 必须是 1 到 10000 的整数。');
    return true;
  });
  await assert.rejects(host.connect({ height: 10001 }), (error: unknown) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal((error as Error).message, 'connect 的 height 必须是 1 到 10000 的整数。');
    return true;
  });
  await assert.rejects(host.connect({ preview: 'yes' as unknown as boolean }), (error: unknown) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal((error as Error).message, 'connect 的 preview 必须是布尔值。');
    return true;
  });
  await assert.rejects(host.connect({ timeoutMs: 0 }), (error: unknown) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal((error as Error).message, 'connect 的 timeoutMs 必须是正数。');
    return true;
  });
  assert.equal(fake.written.length, 0);
  host.dispose();
});

test('createSessionHost: preview before connect and non-boolean visible are rejected', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  await assert.rejects(host.preview(true), (error: unknown) => {
    assert.equal(error instanceof SessionHostError, true);
    if (!(error instanceof SessionHostError)) return true;
    assert.equal(error.code, 'SESSION_HOST_NOT_READY');
    assert.equal(error.message, SESSION_HOST_NOT_READY_MESSAGE);
    return true;
  });
  await connectHost(host, fake);
  await assert.rejects(host.preview('yes' as unknown as boolean), (error: unknown) => {
    assert.equal(error instanceof TypeError, true);
    assert.equal((error as Error).message, 'preview 的 visible 必须是布尔值。');
    return true;
  });
  host.dispose();
});

test('isTermServiceRestart: boundary cases mirror the reference predicate', () => {
  assert.equal(isTermServiceRestart(5, 5), false);
  assert.equal(isTermServiceRestart(5, 6), true);
  assert.equal(isTermServiceRestart(0, 6), false);
  assert.equal(isTermServiceRestart(-1, 6), false);
  assert.equal(isTermServiceRestart(null, 6), false);
  assert.equal(isTermServiceRestart(5, null), false);
  assert.equal(isTermServiceRestart(5, 0), true);
});

test('createSessionHost: malformed host lines and unknown ids are ignored without breaking the session', async () => {
  const logs: string[] = [];
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000, log: (line) => logs.push(line) });
  await connectHost(host, fake);
  fake.emit('{not json');
  fake.emit('[]');
  fake.emit({ v: 1, id: 999999, ok: true });
  assert.equal(host.getSnapshot().state, 'ready');
  assert.ok(logs.length >= 3);
  host.dispose();
});

test('createSessionHost: onEvent listener can unsubscribe', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  let called = 0;
  const off = host.onEvent(() => { called += 1; });
  await connectHost(host, fake);
  assert.ok(called > 0);
  const before = called;
  off();
  fake.emit({ v: 1, event: 'disconnect', reasonCode: 5, message: 'bye' });
  assert.equal(called, before);
  host.dispose();
});

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise.then((value) => ({ settled: true as const, value })),
      new Promise<{ settled: false }>((resolve) => {
        timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

class FakeSpawnedProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killCalls = 0;
  kill(): boolean {
    this.killCalls += 1;
    return true;
  }
}

test('createSessionHost: a host spawn error rejects the pending connect immediately and publishes failed', async () => {
  const fakes = [new FakeHost(), new FakeHost()];
  let spawnIndex = 0;
  const host = createSessionHost({ spawnHost: () => fakes[spawnIndex++]!, connectTimeoutMs: 300_000 });
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));
  const pending = host.connect();
  await flush();
  assert.equal(fakes[0]!.written.length, 1);
  const failure = new Error('spawn powershell.exe ENOENT');
  fakes[0]!.fail(failure);
  const outcome = await settleWithin(pending.then(() => 'resolved', (error: unknown) => error), 1000);
  assert.equal(outcome.settled, true, 'connect must reject on spawn error without waiting for the 300s timeout');
  if (!outcome.settled) return;
  const error = outcome.value;
  assert.equal(error instanceof SessionHostError, true);
  if (!(error instanceof SessionHostError)) return;
  assert.equal(error.code, 'SESSION_HOST_FAILED');
  assert.equal(error.message, '子会话宿主进程出错：spawn powershell.exe ENOENT，连接已断开。');
  assert.equal(error.message, sessionHostFailedMessage(failure));
  const snapshot = host.getSnapshot();
  assert.equal(snapshot.state, 'failed');
  assert.equal(snapshot.lastError, error.message);
  assert.equal(snapshot.childSessionId, null);
  assert.equal(fakes[0]!.killCalls, 1);
  const lastState = events.filter((event) => event.type === 'state').at(-1);
  assert.equal(lastState?.snapshot.state, 'failed');
  const retry = host.connect();
  await flush();
  assert.equal(spawnIndex, 2);
  assert.equal(fakes[1]!.written.length, 1);
  fakes[1]!.emit(connectReply(fakes[1]!.messages()[0]!.id as number));
  await retry;
  assert.equal(host.getSnapshot().state, 'ready');
  assert.equal(host.getSnapshot().lastError, null);
  host.dispose();
});

test('createSessionHost: a stdin EPIPE error rejects an in-flight request and ignores later stale exits', async () => {
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, connectTimeoutMs: 1000 });
  await connectHost(host, fake, { childSessionId: 4 });
  const events: SessionHostEvent[] = [];
  host.onEvent((event) => events.push(event));
  const pendingStatus = host.status();
  await flush();
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  fake.fail(epipe);
  const outcome = await settleWithin(pendingStatus.then(() => 'resolved', (error: unknown) => error), 1000);
  assert.equal(outcome.settled, true);
  if (!outcome.settled) return;
  const error = outcome.value;
  assert.equal(error instanceof SessionHostError, true);
  if (!(error instanceof SessionHostError)) return;
  assert.equal(error.code, 'SESSION_HOST_FAILED');
  assert.equal(error.message, '子会话宿主进程出错：write EPIPE，连接已断开。');
  const snapshot = host.getSnapshot();
  assert.equal(snapshot.state, 'failed');
  assert.equal(snapshot.lastError, error.message);
  assert.equal(snapshot.childSessionId, null);
  assert.equal(fake.killCalls, 1);
  assert.equal(events.filter((event) => event.type === 'state').at(-1)?.snapshot.state, 'failed');
  const eventCount = events.length;
  fake.exit(1);
  fake.fail(new Error('late error'));
  await flush();
  assert.equal(events.length, eventCount);
  assert.equal(host.getSnapshot().state, 'failed');
  host.dispose();
});

test('spawnPowerShellHost: stdin error and child error are logged and forwarded without crashing', async () => {
  const child = new FakeSpawnedProcess();
  const logs: string[] = [];
  const seen: { value: { command: string; args: readonly string[]; options: { stdio: ['pipe', 'pipe', 'pipe']; windowsHide: boolean } } | null } = { value: null };
  const spawnProcess = ((command: string, args: readonly string[], options: { stdio: ['pipe', 'pipe', 'pipe']; windowsHide: boolean }) => {
    seen.value = { command, args, options };
    return child;
  }) as unknown as SessionHostSpawnProcess;
  const adapter = spawnPowerShellHost('C:\\fake-script.ps1', (line) => logs.push(line), spawnProcess);
  const args = seen.value;
  assert.equal(args?.command, 'powershell.exe');
  assert.deepEqual(args?.args, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', 'C:\\fake-script.ps1']);
  assert.deepEqual(args?.options, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const errors: Error[] = [];
  const offError = adapter.onError!((error) => errors.push(error));
  assert.equal(child.stdin.listenerCount('error'), 1);
  const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
  assert.doesNotThrow(() => { child.stdin.emit('error', epipe); });
  assert.deepEqual(logs, ['[child-session-host stdin] write EPIPE']);
  assert.deepEqual(errors, [epipe]);
  const spawnError = new Error('spawn powershell.exe ENOENT');
  assert.doesNotThrow(() => { child.emit('error', spawnError); });
  assert.deepEqual(logs, ['[child-session-host stdin] write EPIPE', '[child-session-host] spawn powershell.exe ENOENT']);
  assert.deepEqual(errors, [epipe, spawnError]);
  offError();
  assert.doesNotThrow(() => { child.stdin.emit('error', new Error('write EPIPE')); });
  assert.equal(errors.length, 2);
  const exits: (number | null)[] = [];
  adapter.onExit((code) => exits.push(code));
  child.emit('exit', 7, null);
  assert.deepEqual(exits, [7]);
  const lines: string[] = [];
  adapter.onLine((line) => lines.push(line));
  child.stdout.write('line-a\nline-b\n');
  await flush();
  assert.deepEqual(lines, ['line-a', 'line-b']);
  const input: string[] = [];
  child.stdin.on('data', (chunk: Buffer | string) => input.push(String(chunk)));
  adapter.writeLine('{"v":1}');
  await flush();
  assert.deepEqual(input, ['{"v":1}\n']);
  adapter.kill();
  assert.equal(child.killCalls, 1);
  child.stdout.end();
  child.stderr.end();
  child.stdin.end();
});

test('createSessionHost: default diagnosis runs asynchronously and does not block the event loop', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-sessionhost-'));
  const scriptPath = join(dir, 'describe-fixture.ps1');
  writeFileSync(scriptPath, [
    "param([string]$Action = '')",
    'Start-Sleep -Milliseconds 500',
    "if ($Action -eq 'describe') {",
    "  Write-Output '{\"text\":\"TermService=Running (fixture)\",\"termServiceProcessId\":4242}'",
    '}',
    '',
  ].join('\n'), 'utf8');
  const fake = new FakeHost();
  const host = createSessionHost({ spawnHost: () => fake, scriptPath, connectTimeoutMs: 1000 });
  try {
    await connectHost(host, fake, { termServiceProcessId: 777 });
    const events: SessionHostEvent[] = [];
    let ticks = 0;
    let ticksAtDisconnect = -1;
    host.onEvent((event) => {
      events.push(event);
      if (event.type === 'disconnect') ticksAtDisconnect = ticks;
    });
    const interval = setInterval(() => { ticks += 1; }, 25);
    try {
      fake.emit({ v: 1, event: 'disconnect', reasonCode: 516, message: 'lost' });
      // The default diagnosis spawns powershell.exe twice (DescribeRdpServiceState then TermService PID),
      // each bounded by readScriptState's 20s execFile timeout. A loaded VM can take >15s for both spawns,
      // so wait long enough for the full 2 x 20s worst case plus scheduling margin; the assertions stay strict.
      await waitFor(() => events.some((event) => event.type === 'disconnect'), 60_000);
    } finally {
      clearInterval(interval);
    }
    const ev = events.find((event) => event.type === 'disconnect');
    if (ev === undefined || ev.type !== 'disconnect') throw new Error('missing disconnect event');
    assert.deepEqual(ev.disconnect.diagnosis, {
      serviceState: 'TermService=Running (fixture)',
      termServiceProcessIdAtConnect: 777,
      termServiceProcessIdNow: 4242,
      termServiceRestarted: true,
    });
    assert.ok(ticksAtDisconnect >= 1, 'a timer ticked before the diagnosis finished; sync execFileSync would show 0 ticks');
    assert.equal(host.getSnapshot().state, 'disconnected');
  } finally {
    host.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
