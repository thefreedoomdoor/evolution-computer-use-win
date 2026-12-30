// tests/sessionLauncher.test.ts
// W2-B contract tests for src/desktop/sessionLauncher.ts and scripts/child-session-launch.ps1.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SESSION_HELLO_KEY_BYTES,
  SESSION_HELLO_TIMEOUT_MESSAGE,
  SESSION_LAUNCH_FAILED_MESSAGE,
  SESSION_LAUNCH_SCRIPT,
  SESSION_LAUNCH_TIMEOUT_MESSAGE,
  SESSION_PIPE_PREFIX,
  SESSION_UAC_CANCELLED_MESSAGE,
  buildSessionLaunchArgs,
  createSessionLaunchPipe,
  deliverSessionHelper,
  nextSessionLaunchTier,
  parseSessionLaunchResult,
  runElevatedLaunchLadder,
  sessionLaunchFailureMessage,
  shouldKeepDirectLaunch,
  type SessionLaunchAttempt,
  type SessionLaunchLink,
  type SessionLaunchPipe,
  type SessionLaunchResult,
  type SessionLaunchTier,
} from '../src/desktop/sessionLauncher.ts';
import { createReadableSessionPipe } from '../src/computer.ts';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/child-session-launch.ps1', import.meta.url));
const SCRIPT_SOURCE = readFileSync(SCRIPT_PATH, 'utf8');
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';

function makeResult(overrides: Partial<SessionLaunchResult> = {}): SessionLaunchResult {
  return {
    ok: false,
    tier: null,
    elevated: false,
    pid: 0,
    errorCode: 0,
    message: '',
    attempts: [],
    uacCancelled: false,
    ...overrides,
  };
}

function makeAttempt(tier: SessionLaunchTier, ok: boolean, overrides: Partial<SessionLaunchAttempt> = {}): SessionLaunchAttempt {
  return {
    tier,
    ok,
    elevated: ok && tier !== 'unelevated',
    pid: ok ? 100 : 0,
    errorCode: ok ? 0 : 1,
    message: ok ? 'ok' : 'failed',
    ...overrides,
  };
}

function makeFakePipe(link: SessionLaunchLink | null = null, counter?: { closed: number }): SessionLaunchPipe {
  return {
    pipeName: 'evolution-cu-session-test',
    helloKey: 'ab'.repeat(SESSION_HELLO_KEY_BYTES),
    path: '\\\\.\\pipe\\evolution-cu-session-test',
    waitForHello: () => (link !== null ? Promise.resolve(link) : new Promise<SessionLaunchLink>(() => {})),
    close: () => {
      if (counter !== undefined) counter.closed += 1;
    },
  };
}

const FAKE_LINK: SessionLaunchLink = {
  write: () => {},
  end: () => {},
  onClose: () => {},
};

function connectPipe(path: string): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const socket = connect(path);
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

function waitForSocketClose(socket: Socket): Promise<void> {
  return new Promise<void>((resolve) => socket.once('close', () => resolve()));
}

// --- PowerShell script static contract --------------------------------------

test('child-session-launch.ps1: PowerShell AST parses with 0 errors', () => {
  const escaped = SCRIPT_PATH.replace(/'/g, "''");
  const command = "$t = $null; $e = $null; [System.Management.Automation.Language.Parser]::ParseFile('" + escaped + "', [ref]$t, [ref]$e) | Out-Null; Write-Output ('AST_ERRORS=' + $e.Count); $e | ForEach-Object { Write-Output ($_.Message + ' @line ' + $_.Extent.StartLineNumber) }";
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { encoding: 'utf8', timeout: 120000 });
  if (result.error) throw result.error;
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  assert.equal(lines[0], 'AST_ERRORS=0');
  assert.equal(lines.length, 1);
});

test('child-session-launch.ps1 is pure ASCII (nonAscii=0)', () => {
  let nonAscii = 0;
  for (let i = 0; i < SCRIPT_SOURCE.length; i += 1) {
    if (SCRIPT_SOURCE.charCodeAt(i) > 127) nonAscii += 1;
  }
  assert.equal(nonAscii, 0);
});

test('child-session-launch.ps1: all three tiers + token contract are present', () => {
  const required = [
    'CreateProcessAsUserW',
    'WTSQueryUserToken',
    'TokenLinkedToken',
    'IsUserAccountSid',
    'S-1-5-21-',
    'S-1-12-1-',
    'explorer',
    'sihost',
    'ctfmon',
    'taskhostw',
    '-StagedJob',
    'schtasks.exe /Create',
    'schtasks.exe /Run',
    'schtasks.exe /Delete',
    'OpenSCManagerW',
    'CreateServiceW',
    'StartServiceW',
    'DeleteService',
    'shouldKeepDirectLaunch',
  ];
  for (const token of required) {
    assert.equal(SCRIPT_SOURCE.includes(token), true, 'missing token: ' + token);
  }
  assert.equal(SCRIPT_SOURCE.includes('/RU SYSTEM'), true);
  assert.equal(SCRIPT_SOURCE.includes('/RL HIGHEST'), true);
});

test('guard scan: the forbidden CreateProcessWithTokenW API is never used', () => {
  assert.equal(SCRIPT_SOURCE.includes('CreateProcessWithTokenW'), false);
  assert.equal(/CreateProcessWithTokenW\s*\(/.test(SCRIPT_SOURCE), false);
  assert.equal(/CreateProcessWithTokenW\s*\(/.test(readFileSync(new URL('../src/desktop/sessionLauncher.ts', import.meta.url), 'utf8')), false);
});

test('child-session-launch.ps1: every helper it starts is created hidden (no PowerShell windows pile up)', () => {
  // Console helper: STARTUPINFO must ask for SW_HIDE, otherwise CreateProcessAsUserW makes the child
  // session console visible and every delivery leaves a PowerShell window on the child desktop.
  const startup = SCRIPT_SOURCE.slice(SCRIPT_SOURCE.indexOf('private static SessionLaunchOutcome TryCreateProcessAsUser'));
  assert.equal(startup.includes('si.dwFlags = 0x00000001'), true);
  assert.equal(startup.includes('si.wShowWindow = 0;'), true);
  // Helper command line, task .cmd, service binary, UAC worker arguments and the worker Start-Process.
  const windowStyle = SCRIPT_SOURCE.match(/-WindowStyle/g) ?? [];
  assert.equal(windowStyle.length, 5);
  const helperLine = SCRIPT_SOURCE.slice(SCRIPT_SOURCE.indexOf('function Get-HelperCommandLine'), SCRIPT_SOURCE.indexOf('function Get-HelperCommandLine') + 1200);
  assert.equal(helperLine.includes("'-WindowStyle'"), true);
  assert.equal(helperLine.includes("'Hidden'"), true);
  // The UAC worker is the one process the user used to see: it must not open a console either.
  assert.equal(/Start-Process[^\n]*-Verb RunAs[^\n]*-WindowStyle Hidden/.test(SCRIPT_SOURCE), true);
});

test('child-session-launch.ps1: the hello key is handed over a SYSTEM/Administrators-only pipe, never a same-user file', () => {
  assert.equal(SCRIPT_SOURCE.includes('HandoffJob'), false);
  assert.equal(SCRIPT_SOURCE.includes('child-session-handoff.json'), false);
  assert.equal(SCRIPT_SOURCE.includes("$script:HandoffPipePrefix = 'EvolutionCuSessionHandoff-'"), true);
  assert.equal(SCRIPT_SOURCE.includes("'-HandoffPipe'"), true);
  assert.equal(SCRIPT_SOURCE.includes('function New-HandoffPipe'), true);
  assert.equal(SCRIPT_SOURCE.includes('function Test-HandoffPipeClient'), true);
  assert.equal(SCRIPT_SOURCE.includes('GetNamedPipeClientProcessId'), true);
  assert.equal(SCRIPT_SOURCE.includes('PipeAccessRule'), true);
  assert.equal(SCRIPT_SOURCE.includes('PipeAccessRights]::FullControl'), true);
  assert.equal(SCRIPT_SOURCE.includes('NamedPipeServerStream'), true);
  assert.equal(SCRIPT_SOURCE.includes('NamedPipeClientStream'), true);
  assert.equal(/\$handoffPipe\s*=/.test(SCRIPT_SOURCE), false);
  const writeIdx = SCRIPT_SOURCE.indexOf('$handoffServer.Write($handoffBytes, 0, $handoffBytes.Length)');
  const drainIdx = SCRIPT_SOURCE.indexOf('[EvolutionCuHandoff.PipeClientGuard]::WaitDrain($handoffServer, 5000)', writeIdx);
  const disconnectIdx = SCRIPT_SOURCE.indexOf('$handoffServer.Disconnect()', writeIdx);
  assert.equal(writeIdx > 0 && drainIdx > writeIdx && disconnectIdx > drainIdx, true);
  assert.equal(SCRIPT_SOURCE.includes('public static bool WaitDrain(System.IO.Pipes.NamedPipeServerStream pipe, int timeoutMs)'), true);
  assert.equal(SCRIPT_SOURCE.includes('handoff pipe drain timed out'), true);
  assert.equal(SCRIPT_SOURCE.includes("client_guard="), true);
});

test('child-session-launch.ps1: the staging directory is verified by owner, protected DACL, reparse point and a pinned script hash', () => {
  assert.equal(SCRIPT_SOURCE.includes('function Test-ReparsePointInPath'), true);
  assert.equal(SCRIPT_SOURCE.includes('AreAccessRulesProtected'), true);
  assert.equal(SCRIPT_SOURCE.includes('GetOwner([System.Security.Principal.SecurityIdentifier]).Value'), true);
  assert.equal(SCRIPT_SOURCE.includes("SetOwner((New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')))"), true);
  assert.equal(SCRIPT_SOURCE.includes('param([string]$ScriptPath, [string]$ExpectedSha256)'), true);
  assert.equal(SCRIPT_SOURCE.includes('New-PrivilegedStage -ScriptPath $script:ScriptPath -ExpectedSha256 $baselineHash'), true);
  assert.equal(SCRIPT_SOURCE.includes('The session launcher script changed before it could be staged.'), true);
  assert.equal(SCRIPT_SOURCE.includes('The session launcher script could not be hashed.'), true);
  assert.equal(SCRIPT_SOURCE.includes('The session launcher could not create the handoff pipe.'), true);
  assert.equal(SCRIPT_SOURCE.includes("StartsWith($stageRoot + '\\'"), true);
  const protect = SCRIPT_SOURCE.slice(SCRIPT_SOURCE.indexOf('function Protect-PrivilegedDirectory'), SCRIPT_SOURCE.indexOf('function Get-PrivilegedStageRoot'));
  assert.equal(protect.includes('catch'), false);
  assert.equal(protect.includes('SetOwner'), true);
});

// --- pure contract helpers ---------------------------------------------------

test('shouldKeepDirectLaunch: guard truth table', () => {
  assert.equal(shouldKeepDirectLaunch(false, false, false), false);
  assert.equal(shouldKeepDirectLaunch(false, true, true), false);
  assert.equal(shouldKeepDirectLaunch(true, true, true), true);
  assert.equal(shouldKeepDirectLaunch(true, true, false), true);
  assert.equal(shouldKeepDirectLaunch(true, false, false), true);
  assert.equal(shouldKeepDirectLaunch(true, false, true), false);
});

test('nextSessionLaunchTier: direct -> task -> service -> null', () => {
  assert.equal(nextSessionLaunchTier(null), 'direct');
  assert.equal(nextSessionLaunchTier('direct'), 'task');
  assert.equal(nextSessionLaunchTier('task'), 'service');
  assert.equal(nextSessionLaunchTier('service'), null);
  assert.equal(nextSessionLaunchTier('unelevated'), null);
});

test('parseSessionLaunchResult: finds the last JSON line amid PowerShell noise and parses attempts', () => {
  const record = {
    ok: true,
    tier: 'task',
    elevated: true,
    pid: 4321,
    errorCode: 0,
    message: 'launched',
    attempts: [
      { tier: 'direct', ok: false, elevated: false, pid: 0, errorCode: 5, message: 'denied' },
      { tier: 'task', ok: true, elevated: true, pid: 4321, errorCode: 0, message: 'ok' },
    ],
    uacCancelled: false,
  };
  const stdout = 'a noise line\r\n' + JSON.stringify(record) + '\r\nmore noise\n';
  assert.deepEqual(parseSessionLaunchResult(stdout), record);
});

test('parseSessionLaunchResult: errorCode 1223 implies uacCancelled; missing numbers default to zero', () => {
  const parsed = parseSessionLaunchResult(JSON.stringify({ ok: false, tier: 'task', errorCode: 1223, message: 'cancelled' }));
  assert.notEqual(parsed, null);
  assert.equal(parsed?.uacCancelled, true);
  assert.equal(parsed?.pid, 0);
  assert.equal(parsed?.elevated, false);
  assert.deepEqual(parsed?.attempts, []);
});

test('parseSessionLaunchResult: null for no record, invalid tier is null, non-boolean ok is ignored', () => {
  assert.equal(parseSessionLaunchResult(''), null);
  assert.equal(parseSessionLaunchResult('just noise'), null);
  assert.equal(parseSessionLaunchResult(JSON.stringify({ ok: 'yes' })), null);
  const parsed = parseSessionLaunchResult(JSON.stringify({ ok: true, tier: 'bogus' }));
  assert.equal(parsed?.tier, null);
});

test('sessionLaunchFailureMessage: UAC cancel/1223 wins, otherwise the result message, otherwise the generic text', () => {
  assert.equal(sessionLaunchFailureMessage(makeResult({ errorCode: 1223 })), SESSION_UAC_CANCELLED_MESSAGE);
  assert.equal(sessionLaunchFailureMessage(makeResult({ uacCancelled: true, message: 'x' })), SESSION_UAC_CANCELLED_MESSAGE);
  assert.equal(sessionLaunchFailureMessage(makeResult({ message: 'boom' })), 'boom');
  assert.equal(sessionLaunchFailureMessage(makeResult()), SESSION_LAUNCH_FAILED_MESSAGE);
});

test('buildSessionLaunchArgs: exact argument order and optional flags', () => {
  const got = buildSessionLaunchArgs(
    { sessionId: 42, helperPath: 'C:\\x\\win32.ps1', workDir: 'C:\\work', timeoutMs: 120000, helperArgs: ['--foo', 'bar'] },
    'evolution-cu-session-abc',
    'C:\\stage',
  );
  assert.deepEqual(got, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    SESSION_LAUNCH_SCRIPT,
    '-SessionId',
    '42',
    '-Pipe',
    'evolution-cu-session-abc',
    '-KeyStdin',
    '-HelperPath',
    'C:\\x\\win32.ps1',
    '-StageDir',
    'C:\\stage',
    '-WaitSeconds',
    '120',
    '-WorkDir',
    'C:\\work',
    '-HelperArgs',
    '--foo bar',
  ]);
  const bare = buildSessionLaunchArgs({ sessionId: 1, helperPath: 'h.ps1', timeoutMs: 1500 }, 'p', 's');
  assert.equal(bare.includes('-WorkDir'), false);
  assert.equal(bare.includes('-HelperArgs'), false);
  assert.equal(bare.includes('-Key'), false);
  assert.equal(bare[bare.indexOf('-WaitSeconds') + 1], '2');
  assert.equal(bare[0], '-NoProfile');
});

test('buildSessionLaunchArgs: the hello key never appears on the command line', () => {
  const helloKey = 'ab'.repeat(SESSION_HELLO_KEY_BYTES);
  const got = buildSessionLaunchArgs(
    { sessionId: 9, helperPath: 'C:\\x\\win32.ps1', workDir: 'C:\\work', timeoutMs: 9000, helperArgs: ['a'] },
    'evolution-cu-session-xyz',
    'C:\\stage',
  );
  assert.equal(got.includes(helloKey), false);
  assert.equal(got.includes('-Key'), false);
  assert.equal(got[got.indexOf('-KeyStdin') + 1], '-HelperPath');
});

// --- named pipe handshake (real Windows named pipe) --------------------------

test('named pipe: a correct 24-byte hello key is accepted and yields a usable link', { skip: WINDOWS_ONLY }, async () => {
  const pipe = createSessionLaunchPipe();
  assert.equal(pipe.pipeName.startsWith(SESSION_PIPE_PREFIX), true);
  assert.equal(pipe.helloKey.length, SESSION_HELLO_KEY_BYTES * 2);
  assert.equal(pipe.path, '\\\\.\\pipe\\' + pipe.pipeName);

  const pending = pipe.waitForHello(5000);
  const socket = await connectPipe(pipe.path);
  socket.write(JSON.stringify({ hello: pipe.helloKey }) + '\n');

  const link = await pending;
  const received = new Promise<string>((resolve) => socket.once('data', (chunk) => resolve(String(chunk))));
  link.write('hello back');
  assert.equal(await received, 'hello back');

  const closed = waitForSocketClose(socket);
  link.end();
  await closed;
  pipe.close();
});

test('named pipe: a wrong hello key is destroyed and the server keeps waiting for the right one', { skip: WINDOWS_ONLY }, async () => {
  const pipe = createSessionLaunchPipe();
  const pending = pipe.waitForHello(5000);

  const bad = await connectPipe(pipe.path);
  bad.on('error', () => {});
  const badClosed = waitForSocketClose(bad);
  bad.write(JSON.stringify({ hello: 'not-the-key' }) + '\n');
  await badClosed;

  const good = await connectPipe(pipe.path);
  good.write(JSON.stringify({ hello: pipe.helloKey }) + '\n');
  const link = await pending;
  assert.notEqual(link, null);
  link.end();
  pipe.close();
});

test('named pipe: waitForHello times out with the exact hello-timeout message', async () => {
  const pipe = createSessionLaunchPipe();
  await assert.rejects(pipe.waitForHello(30), (error: unknown) => {
    assert.equal((error as Error).message, SESSION_HELLO_TIMEOUT_MESSAGE);
    return true;
  });
  pipe.close();
});

test('readable session pipe: close() before hello rejects waitForHello with the closed message', { skip: WINDOWS_ONLY }, async () => {
  const pipe = createReadableSessionPipe();
  const pending = pipe.waitForHello(5000);
  pipe.close();
  await assert.rejects(pending, (error: unknown) => {
    assert.equal((error as Error).message, '子会话命名管道已关闭。');
    return true;
  });
  pipe.close();
});

test('readable session pipe: close() after handshake keeps the handed-over link usable', { skip: WINDOWS_ONLY }, async () => {
  const pipe = createReadableSessionPipe();
  const pending = pipe.waitForHello(5000);
  const socket = await connectPipe(pipe.path);
  socket.write(JSON.stringify({ hello: pipe.helloKey }) + '\n');
  const link = await pending;
  pipe.close();
  const received = new Promise<string>((resolve) => socket.once('data', (chunk) => resolve(String(chunk))));
  link.write('{"id":7}\n');
  assert.equal(await received, '{"id":7}\n');
  link.end();
});

test('deliverSessionHelper: the success path closes the pipe but keeps the real readable link alive', { skip: WINDOWS_ONLY }, async () => {
  const pipe = createReadableSessionPipe();
  const opened: { socket: Socket | null } = { socket: null };
  const result = await deliverSessionHelper(
    { sessionId: 42, helperPath: 'C:\\x\\win32.ps1', stageDir: 'C:\\stage', timeoutMs: 5000, helloTimeoutMs: 5000 },
    {
      createPipe: () => pipe,
      runLauncher: async () => {
        opened.socket = await connectPipe(pipe.path);
        opened.socket.write(JSON.stringify({ hello: pipe.helloKey }) + '\n');
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, tier: 'direct', elevated: false, pid: 321, errorCode: 0, message: 'launched', attempts: [] }) + '\n',
          stderr: '',
        };
      },
    },
  );
  assert.equal(result.ok, true);
  assert.ok(opened.socket);
  assert.ok(result.link);
  const socket = opened.socket;
  const received = new Promise<string>((resolve) => socket.once('data', (chunk) => resolve(String(chunk))));
  result.link.write('{"id":9}\n');
  assert.equal(await received, '{"id":9}\n');
  socket.destroy();
  result.link.end();
});

// --- deliverSessionHelper: validation, success, rejection paths -------------

test('deliverSessionHelper: invalid session id is rejected before a pipe is created', async () => {
  let created = 0;
  const result = await deliverSessionHelper(
    { sessionId: 0, helperPath: 'x' },
    { createPipe: () => { created += 1; return makeFakePipe(); } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, '子会话 ID 无效：0');
  assert.equal(created, 0);
});

test('deliverSessionHelper: empty helper path is rejected with the exact message', async () => {
  const result = await deliverSessionHelper({ sessionId: 1, helperPath: '' });
  assert.equal(result.ok, false);
  assert.equal(result.message, '子会话 helper 路径为空。');
});

test('deliverSessionHelper: a stage dir containing whitespace is rejected before creating a pipe', async () => {
  let created = 0;
  const result = await deliverSessionHelper(
    { sessionId: 1, helperPath: 'x', stageDir: 'C:\\stage dir' },
    { createPipe: () => { created += 1; return makeFakePipe(); } },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, 'StageDir 不能含空白字符：C:\\stage dir');
  assert.equal(created, 0);
});

test('deliverSessionHelper: success path parses the script result and returns the hello link', async () => {
  const counter = { closed: 0 };
  const link: SessionLaunchLink = { write: () => {}, end: () => {}, onClose: () => {} };
  const result = await deliverSessionHelper(
    { sessionId: 42, helperPath: 'C:\\x\\win32.ps1', stageDir: 'C:\\stage', timeoutMs: 5000, helloTimeoutMs: 5000 },
    {
      createPipe: () => makeFakePipe(link, counter),
      runLauncher: async () => ({
        exitCode: 0,
        stdout: 'noise\n' + JSON.stringify({ ok: true, tier: 'direct', elevated: true, pid: 321, errorCode: 0, message: 'launched', attempts: [] }) + '\n',
        stderr: '',
      }),
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.tier, 'direct');
  assert.equal(result.elevated, true);
  assert.equal(result.pid, 321);
  assert.equal(result.hello, true);
  assert.equal(result.link, link);
  assert.equal(counter.closed, 1);
});

test('deliverSessionHelper: UAC cancelled result maps to the exact UAC message and keeps errorCode 1223', async () => {
  const result = await deliverSessionHelper(
    { sessionId: 1, helperPath: 'x', stageDir: 'C:\\stage', timeoutMs: 2000, helloTimeoutMs: 1000 },
    {
      createPipe: () => makeFakePipe(),
      runLauncher: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ ok: false, tier: 'task', elevated: false, pid: 0, errorCode: 1223, message: 'cancelled', attempts: [], uacCancelled: true }),
        stderr: '',
      }),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, SESSION_UAC_CANCELLED_MESSAGE);
  assert.equal(result.errorCode, 1223);
  assert.equal(result.hello, false);
});

test('deliverSessionHelper: missing JSON yields the exact failure message with exit code and stderr detail', async () => {
  const result = await deliverSessionHelper(
    { sessionId: 1, helperPath: 'x', stageDir: 'C:\\stage', timeoutMs: 2000, helloTimeoutMs: 1000 },
    {
      createPipe: () => makeFakePipe(),
      runLauncher: async () => ({ exitCode: 3, stdout: 'not json', stderr: 'boom' }),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, SESSION_LAUNCH_FAILED_MESSAGE + '（退出码 3）：boom');
});

test('deliverSessionHelper: parsed success but no hello -> exact hello-timeout message', async () => {
  const rejectingPipe: SessionLaunchPipe = {
    ...makeFakePipe(),
    waitForHello: () => Promise.reject(new Error(SESSION_HELLO_TIMEOUT_MESSAGE)),
  };
  const result = await deliverSessionHelper(
    { sessionId: 1, helperPath: 'x', stageDir: 'C:\\stage', timeoutMs: 2000, helloTimeoutMs: 50 },
    {
      createPipe: () => rejectingPipe,
      runLauncher: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, tier: 'direct', elevated: true, pid: 5, errorCode: 0, message: 'launched', attempts: [] }),
        stderr: '',
      }),
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, SESSION_HELLO_TIMEOUT_MESSAGE);
  assert.equal(result.hello, false);
});

test('deliverSessionHelper: timeout emits the exact timeout message, closes the pipe and removes the stage dir', async () => {
  const stage = mkdtempSync(join(tmpdir(), 'ecusl-timeout-'));
  const counter = { closed: 0 };
  const result = await deliverSessionHelper(
    { sessionId: 3, helperPath: 'x', stageDir: stage, timeoutMs: 20, helloTimeoutMs: 5000 },
    { createPipe: () => makeFakePipe(null, counter), runLauncher: () => new Promise(() => {}) },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, SESSION_LAUNCH_TIMEOUT_MESSAGE);
  assert.equal(counter.closed, 1);
  assert.equal(existsSync(stage), false);
});

test('deliverSessionHelper: a timedOut launcher run also returns the timeout message', async () => {
  const result = await deliverSessionHelper(
    { sessionId: 3, helperPath: 'x', stageDir: 'C:\\stage', timeoutMs: 20, helloTimeoutMs: 5000 },
    {
      createPipe: () => makeFakePipe(),
      runLauncher: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    },
  );
  assert.equal(result.message, SESSION_LAUNCH_TIMEOUT_MESSAGE);
});

test('deliverSessionHelper: a throwing launcher is caught and reported as the exact generic failure', async () => {
  const result = await deliverSessionHelper(
    { sessionId: 1, helperPath: 'x', stageDir: 'C:\\stage', timeoutMs: 2000 },
    {
      createPipe: () => makeFakePipe(),
      runLauncher: async () => { throw new Error('boom'); },
    },
  );
  assert.equal(result.ok, false);
  assert.equal(result.message, SESSION_LAUNCH_FAILED_MESSAGE + '：boom');
});

test('deliverSessionHelper: real named pipe round trip (mock launcher sends hello)', { skip: WINDOWS_ONLY }, async () => {
  const stage = mkdtempSync(join(tmpdir(), 'ecusl-live-'));
  let socket: Socket | null = null;
  const result = await deliverSessionHelper(
    { sessionId: 7, helperPath: 'C:\\x\\win32.ps1', stageDir: stage, timeoutMs: 5000, helloTimeoutMs: 5000 },
    {
      runLauncher: async (args: string[], _timeoutMs: number, helloKey: string) => {
        const pipeName = args[args.indexOf('-Pipe') + 1]!;
        assert.equal(args.includes(helloKey), false);
        assert.equal(args.includes('-Key'), false);
        socket = await connectPipe('\\\\.\\pipe\\' + pipeName);
        socket.write(JSON.stringify({ hello: helloKey }) + '\n');
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, tier: 'direct', elevated: true, pid: 777, errorCode: 0, message: 'launched', attempts: [] }),
          stderr: '',
        };
      },
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.hello, true);
  assert.equal(result.pid, 777);
  assert.ok(result.link);
  result.link?.end();
  if (socket !== null) (socket as Socket).destroy();
  assert.equal(existsSync(stage), false);
});

// --- runElevatedLaunchLadder: task -> service fallback ----------------------

test('runElevatedLaunchLadder: a failed task automatically falls back to the service tier', async () => {
  const calls: string[] = [];
  const result = await runElevatedLaunchLadder({
    direct: async () => { calls.push('direct'); return makeAttempt('direct', false); },
    task: async () => { calls.push('task'); return makeAttempt('task', false); },
    service: async () => { calls.push('service'); return makeAttempt('service', true, { pid: 808 }); },
    unelevated: async () => { calls.push('unelevated'); return makeAttempt('unelevated', true); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.tier, 'service');
  assert.equal(result.pid, 808);
  assert.deepEqual(calls, ['direct', 'task', 'service']);
  assert.equal(result.attempts.length, 3);
});

test('runElevatedLaunchLadder: an elevated direct success stops the ladder immediately', async () => {
  const calls: string[] = [];
  const result = await runElevatedLaunchLadder({
    direct: async () => { calls.push('direct'); return makeAttempt('direct', true, { elevated: true, pid: 11 }); },
    task: async () => { calls.push('task'); return makeAttempt('task', true); },
    service: async () => { calls.push('service'); return makeAttempt('service', true); },
    unelevated: async () => { calls.push('unelevated'); return makeAttempt('unelevated', true); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.tier, 'direct');
  assert.deepEqual(calls, ['direct']);
  assert.equal(result.attempts.length, 1);
});

test('runElevatedLaunchLadder: an unelevated direct success does not keep the direct tier (guard continues to task)', async () => {
  const calls: string[] = [];
  const result = await runElevatedLaunchLadder({
    direct: async () => { calls.push('direct'); return makeAttempt('direct', true, { elevated: false }); },
    task: async () => { calls.push('task'); return makeAttempt('task', true, { elevated: true, pid: 22 }); },
    service: async () => { calls.push('service'); return makeAttempt('service', true); },
    unelevated: async () => { calls.push('unelevated'); return makeAttempt('unelevated', true); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.tier, 'task');
  assert.deepEqual(calls, ['direct', 'task']);
});

test('runElevatedLaunchLadder: falls through to the unelevated tier last, then reports the last failure', async () => {
  const calls: string[] = [];
  const all = await runElevatedLaunchLadder({
    direct: async () => { calls.push('direct'); return makeAttempt('direct', false); },
    task: async () => { calls.push('task'); return makeAttempt('task', false); },
    service: async () => { calls.push('service'); return makeAttempt('service', false); },
    unelevated: async () => { calls.push('unelevated'); return makeAttempt('unelevated', true, { pid: 33 }); },
  });
  assert.equal(all.ok, true);
  assert.equal(all.tier, 'unelevated');
  assert.deepEqual(calls, ['direct', 'task', 'service', 'unelevated']);

  const failed = await runElevatedLaunchLadder({
    direct: async () => makeAttempt('direct', false),
    task: async () => makeAttempt('task', false),
    service: async () => makeAttempt('service', false),
    unelevated: async () => makeAttempt('unelevated', false, { errorCode: 1223, message: 'user cancelled' }),
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.tier, null);
  assert.equal(failed.uacCancelled, true);
  assert.equal(failed.message, 'user cancelled');
  assert.equal(failed.attempts.length, 4);
});

// --- privileged staging + handoff pipe guard (real PowerShell, temporary directories) ---

const STAGE_GUARD_FIXTURE = fileURLToPath(new URL('./fixtures/sessionStageGuard.ps1', import.meta.url));

test('privileged staging guard: owner, protected DACL, deny ACE, reparse point, pinned hash, pipe DACL and client guard', { skip: WINDOWS_ONLY }, () => {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', STAGE_GUARD_FIXTURE, '-ScriptPath', SCRIPT_PATH], { encoding: 'utf8', timeout: 240000 });
  if (result.error) throw result.error;
  assert.equal(result.stderr.trim(), '');
  assert.equal(result.status, 0, result.stdout);
  const values = new Map<string, string>();
  for (const line of result.stdout.split(/\r?\n/)) {
    if (line.length === 0) continue;
    const at = line.indexOf('=');
    assert.notEqual(at, -1, 'unexpected fixture line: ' + line);
    values.set(line.slice(0, at), line.slice(at + 1));
  }
  const read = (key: string): string => {
    const value = values.get(key);
    assert.notEqual(value, undefined, 'missing fixture key: ' + key);
    return value as string;
  };
  const admin = read('ADMIN') === 'True';
  // Rejection paths hold for both a standard user and an elevated shell.
  assert.equal(read('TEST_DEFAULT'), 'False');
  assert.equal(read('TEST_FOREIGN'), 'False');
  assert.equal(read('TEST_DENY'), 'False');
  assert.equal(read('TEST_REPARSE'), 'False');
  assert.equal(read('REPARSE_CHILD'), 'False');
  assert.equal(read('REPARSE_CLEAN'), 'True');
  assert.equal(read('STAGE_PATH_REPARSE'), 'False');
  assert.equal(read('STAGE_PATH_PLAIN'), 'True');
  assert.equal(read('PROTECT_EMPTY_THROWS'), 'True');
  assert.equal(read('PROTECT_MISSING_THROWS'), 'True');
  assert.equal(read('REPARSE_PROGRAMDATA_THROWS'), 'True');
  assert.equal(read('PREEXISTING_THROWS'), 'True');
  assert.equal(read('HASH_LENGTH'), '64');
  assert.equal(read('STAGE_WRONG_HASH_NULL'), 'True');
  assert.equal(read('STAGE_BAD_FORMAT_NULL'), 'True');
  assert.equal(read('STAGE_EMPTY_HASH_NULL'), 'True');
  assert.equal(read('STAGE_TAMPER_NULL'), 'True');
  assert.equal(read('TRUSTED_OUTSIDE_NULL'), 'True');
  assert.equal(read('PIPE_CREATE'), 'True');
  assert.equal(read('PIPE_PROTECTED'), 'True');
  assert.equal(read('PIPE_RULES'), 'S-1-5-18,S-1-5-32-544');
  assert.equal(read('PIPE_GUARD_NULL'), 'False');
  assert.equal(read('PIPE_GUARD_ZERO'), 'False');
  // The positive paths need an elevated token: a standard user can neither own a
  // SYSTEM/Administrators directory nor open a pipe that only they may use.
  if (admin) {
    assert.equal(read('CLEAN_OWNER'), 'S-1-5-32-544');
    assert.equal(read('TEST_CLEAN'), 'True');
    assert.equal(read('STAGE_ROOT_OK'), 'True');
    assert.equal(read('STAGE_ROOT_TEST'), 'True');
    assert.equal(read('STAGE_OK'), 'True');
    assert.equal(read('STAGE_HASH'), read('STAGE_STAGED_HASH'));
    assert.equal(read('STAGE_DIR_TEST'), 'True');
    assert.equal(read('PIPE_CLIENT_CONNECTED'), 'True');
    assert.equal(read('PIPE_GUARD_SELF'), 'True');
    assert.equal(read('PIPE_GUARD_OTHER'), 'False');
  } else {
    assert.equal(read('TEST_CLEAN'), 'False');
    assert.equal(read('STAGE_ROOT_OK'), 'False');
    assert.equal(read('STAGE_OK'), 'False');
    assert.equal(read('PIPE_CLIENT_CONNECTED'), 'False');
  }
});
