/**
 * W2-A tests for scripts/child-session-host.ps1 and src/desktop/sessionHost.ts.
 * No real RDP connection, no real input, no real system mutation: every host
 * interaction is a FakeHost. The only external process is Windows PowerShell
 * used to parse the .ps1 for AST errors and ASCII purity.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  SessionHostError,
  sessionHostCrashedMessage,
} from '../src/desktop/sessionHost.ts';
import type {
  SessionHost,
  SessionHostChild,
  SessionHostConnectOptions,
  SessionHostConnectResult,
  SessionHostEvent,
} from '../src/desktop/sessionHost.ts';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/child-session-host.ps1', import.meta.url));
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, 'utf8');
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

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

test('child-session-host.ps1: chrome drag release comes from a WH_MOUSE_LL button hook instead of a sampled key state', () => {
  for (const needle of ['ChildSessionMouseState', 'SetWindowsHookEx(14', 'public static volatile int Down', 'if (m == 0x0201) Down = 1; else if (m == 0x0202) Down = 0;']) {
    assert.equal(SCRIPT_SOURCE.includes(needle), true, needle);
  }
  assert.equal(SCRIPT_SOURCE.includes('if ([ChildSessionMouseState]::Installed) { $down = [ChildSessionMouseState]::Down -ne 0 } else { $down = ([ChildSessionInput]::GetAsyncKeyState(1) -band 0x8000) -ne 0 }'), true);
  assert.ok(SCRIPT_SOURCE.indexOf('ChildSessionMouseState]::Install()') < SCRIPT_SOURCE.indexOf('$script:ChromeWatch.Start()'));
});

class FakeHost implements SessionHostChild {
  readonly written: string[] = [];
  readonly lineListeners = new Set<(line: string) => void>();
  readonly exitListeners = new Set<(code: number | null) => void>();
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
