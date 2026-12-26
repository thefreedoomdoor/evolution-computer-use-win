// tests/sessionCleanup.test.ts
// T1: Windows 生产默认 sessionEnumerate / sessionLogoff（WTS 枚举 + WTSLogoffSession）与安全边界。
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildWindowsSessionEnumerateScript,
  buildWindowsSessionLogoffScript,
  createSessionTracker,
  createWindowsSessionCleanup,
  enumerateWindowsOtherSessions,
  logoffWindowsSession,
  selectWindowsOtherSessions,
  WINDOWS_SESSION_SCRIPT_TIMEOUT_MS,
  type WindowsSessionCleanupDeps,
  type WindowsWtsSnapshot,
} from '../src/desktop/sessionTracker.ts';

const USER = 'Alice';
const eligible = (sessionId: number) => ({ sessionId, isCurrentUser: true, isConsole: false, isCurrentProcess: false });
const baseSnapshot = (): WindowsWtsSnapshot => ({
  currentSessionId: 2,
  consoleSessionId: 1,
  sessions: [
    { sessionId: 1, userName: USER, winStationName: 'Console', state: 0 },
    { sessionId: 2, userName: USER, winStationName: 'RDP-Tcp#0', state: 0 },
    { sessionId: 3, userName: 'Bob', winStationName: 'RDP-Tcp#1', state: 4 },
    { sessionId: 4, userName: USER, winStationName: 'RDP-Tcp#2', state: 4 },
    { sessionId: 5, userName: USER, winStationName: 'Services', state: 4 },
    { sessionId: 6, userName: USER, winStationName: 'RDP-Tcp#3', state: 6 },
    { sessionId: 7, userName: USER, winStationName: 'RDP-Tcp#4', state: 5 },
    { sessionId: 8, userName: ' alice ', winStationName: 'RDP-Tcp#5', state: 1 },
  ],
});

test('selectWindowsOtherSessions：只挑当前用户、非 console、非当前进程、非监听/空闲的会话', () => {
  assert.deepEqual(selectWindowsOtherSessions(baseSnapshot(), USER), [eligible(4), eligible(8)]);
});

test('selectWindowsOtherSessions：consoleSessionId 与 currentSessionId 各自排除，重复 id 只留一次', () => {
  const snapshot: WindowsWtsSnapshot = {
    currentSessionId: 9,
    consoleSessionId: 1,
    sessions: [
      { sessionId: 1, userName: USER, winStationName: 'RDP-Tcp#9', state: 4 },
      { sessionId: 9, userName: USER, winStationName: 'RDP-Tcp#10', state: 4 },
      { sessionId: 10, userName: USER, winStationName: 'RDP-Tcp#11', state: 4 },
      { sessionId: 10, userName: USER, winStationName: 'RDP-Tcp#12', state: 4 },
    ],
  };
  assert.deepEqual(selectWindowsOtherSessions(snapshot, USER), [eligible(10)]);
});

test('selectWindowsOtherSessions：坏快照、空用户名与坏条目一律跳过', () => {
  const snapshot = {
    currentSessionId: 2,
    consoleSessionId: 1,
    sessions: [
      { sessionId: 0, userName: USER, winStationName: 'RDP-Tcp#1', state: 4 },
      { sessionId: -1, userName: USER, winStationName: 'RDP-Tcp#1', state: 4 },
      { sessionId: 1.5, userName: USER, winStationName: 'RDP-Tcp#1', state: 4 },
      { sessionId: 0x100000000, userName: USER, winStationName: 'RDP-Tcp#1', state: 4 },
      { sessionId: Number.NaN, userName: USER, winStationName: 'RDP-Tcp#1', state: 4 },
      { sessionId: '11', userName: USER, winStationName: 'RDP-Tcp#1', state: 4 },
      { sessionId: 12, userName: '', winStationName: 'RDP-Tcp#7', state: 4 },
      { sessionId: 13, userName: USER, winStationName: '', state: 4 },
      { sessionId: 14, userName: USER, winStationName: 'CONSOLE', state: 4 },
      { sessionId: 15, userName: USER, winStationName: ' Console ', state: 4 },
      { sessionId: 16, userName: USER, winStationName: 'Services', state: 4 },
      { sessionId: 17, userName: USER, winStationName: 'RDP-Tcp#8', state: 5 },
      { sessionId: 18, userName: USER, winStationName: 'RDP-Tcp#9', state: 6 },
      { sessionId: 19, userName: USER, winStationName: 'RDP-Tcp#10', state: 10 },
      { sessionId: 20, userName: USER, winStationName: 'RDP-Tcp#11', state: -1 },
      { sessionId: 21, userName: USER, winStationName: 'RDP-Tcp#12', state: '4' },
      { sessionId: 22, userName: USER, winStationName: 'RDP-Tcp#13' },
      { sessionId: 23, userName: 'Alice', winStationName: 'RDP-Tcp#14', state: 4 },
      { sessionId: 23, userName: 'Alice', winStationName: 'RDP-Tcp#15', state: 4 },
    ],
  };
  assert.deepEqual(selectWindowsOtherSessions(snapshot as unknown as WindowsWtsSnapshot, USER), [eligible(13), eligible(23)]);
  assert.deepEqual(selectWindowsOtherSessions(null, USER), []);
  assert.deepEqual(selectWindowsOtherSessions(undefined, USER), []);
  assert.deepEqual(selectWindowsOtherSessions({} as WindowsWtsSnapshot, USER), []);
  assert.deepEqual(selectWindowsOtherSessions({ sessions: 'x' } as unknown as WindowsWtsSnapshot, USER), []);
  assert.deepEqual(selectWindowsOtherSessions(baseSnapshot(), ''), []);
  assert.deepEqual(selectWindowsOtherSessions(baseSnapshot(), '   '), []);
});

test('Windows 脚本：枚举与注销脚本走 WTS API，注销脚本不内嵌明文用户名', () => {
  const enumerateScript = buildWindowsSessionEnumerateScript();
  for (const token of ['WTSEnumerateSessionsW', 'WTSQuerySessionInformationW', 'WTSFreeMemory', 'WTSGetActiveConsoleSessionId', 'GetCurrentProcessId', 'ProcessIdToSessionId']) {
    assert.ok(enumerateScript.includes(token), '枚举脚本缺少 ' + token);
  }
  assert.equal(enumerateScript.split('\n')[0], "$ErrorActionPreference = 'Stop'");
  assert.equal(enumerateScript.split('\n').at(-1), '[EvocuWtsEnumerate]::EnumerateJson()');
  const logoffScript = buildWindowsSessionLogoffScript(4, USER);
  for (const token of ['WTSEnumerateSessionsW', 'WTSQuerySessionInformationW', 'WTSFreeMemory', 'WTSGetActiveConsoleSessionId', 'ProcessIdToSessionId', 'WTSLogoffSession(IntPtr.Zero, sessionId, false)', '"console-session"', '"current-session"', '"console-station"', '"services-station"', '"not-current-user"', '"logoff-failed-"']) {
    assert.ok(logoffScript.includes(token), '注销脚本缺少 ' + token);
  }
  assert.equal(logoffScript.split('\n')[0], "$ErrorActionPreference = 'Stop'");
  assert.equal(logoffScript.split('\n').at(-1), '[EvocuWtsLogoff]::LogoffJson(4, $targetUser)');
  const encoded = Buffer.from(USER, 'utf8').toString('base64');
  assert.ok(logoffScript.includes("FromBase64String('" + encoded + "'"));
  assert.equal(logoffScript.includes(USER), false);
  assert.equal(buildWindowsSessionLogoffScript(8, 'Bob').split('\n').at(-1), '[EvocuWtsLogoff]::LogoffJson(8, $targetUser)');
});

test('enumerateWindowsOtherSessions：调用枚举脚本并解析 JSON，容忍噪声与 BOM', () => {
  const calls: { script: string; timeoutMs: number }[] = [];
  const deps: WindowsSessionCleanupDeps = {
    platform: 'win32',
    currentUserName: () => USER,
    timeoutMs: 1234,
    runScript: (script, timeoutMs) => {
      calls.push({ script, timeoutMs });
      return '\uFEFFnoise line\n' + JSON.stringify(baseSnapshot()) + '\n';
    },
  };
  assert.deepEqual(enumerateWindowsOtherSessions(deps), [eligible(4), eligible(8)]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].script, buildWindowsSessionEnumerateScript());
  assert.equal(calls[0].timeoutMs, 1234);
  const defaultCalls: { script: string; timeoutMs: number }[] = [];
  assert.deepEqual(enumerateWindowsOtherSessions({
    platform: 'win32',
    currentUserName: USER,
    runScript: (script, timeoutMs) => { defaultCalls.push({ script, timeoutMs }); return JSON.stringify(baseSnapshot()); },
  }), [eligible(4), eligible(8)]);
  assert.equal(defaultCalls[0].timeoutMs, WINDOWS_SESSION_SCRIPT_TIMEOUT_MS);
});

test('enumerateWindowsOtherSessions：非 win32/空用户名/脚本失败/坏 JSON 一律返回空列表', () => {
  const make = (runScript: () => string): WindowsSessionCleanupDeps => ({
    platform: 'win32',
    currentUserName: USER,
    runScript: () => runScript(),
  });
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => { throw new Error('powershell 失败'); })), []);
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => '')), []);
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => 'not json')), []);
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => '{"sessions":"nope"}')), []);
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => '[]')), []);
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => 'null')), []);
  assert.deepEqual(enumerateWindowsOtherSessions(make(() => '{"currentSessionId":2,"consoleSessionId":1,"sessions":[]}')), []);
  let invoked = 0;
  const skip = (platform: NodeJS.Platform | undefined, currentUserName: string): WindowsSessionCleanupDeps => ({
    platform,
    currentUserName,
    runScript: () => { invoked += 1; return JSON.stringify(baseSnapshot()); },
  });
  assert.deepEqual(enumerateWindowsOtherSessions(skip('linux', USER)), []);
  assert.deepEqual(enumerateWindowsOtherSessions(skip('darwin', USER)), []);
  assert.deepEqual(enumerateWindowsOtherSessions(skip('win32', '')), []);
  assert.deepEqual(enumerateWindowsOtherSessions(skip('win32', '   ')), []);
  assert.equal(invoked, 0);
});

test('logoffWindowsSession：console/当前进程/他人/系统站/监听/空闲/不存在/非法 id 全部拒绝且不跑注销脚本', () => {
  const calls: { script: string; timeoutMs: number }[] = [];
  const deps: WindowsSessionCleanupDeps = {
    platform: 'win32',
    currentUserName: USER,
    runScript: (script, timeoutMs) => { calls.push({ script, timeoutMs }); return JSON.stringify(baseSnapshot()); },
  };
  for (const id of [1, 2, 3, 5, 6, 7, 99]) assert.equal(logoffWindowsSession(id, deps), false);
  assert.equal(calls.length, 7);
  assert.equal(calls.every((call) => call.script === buildWindowsSessionEnumerateScript()), true);
  for (const id of [0, -1, 1.5, 0x100000000, Number.NaN]) assert.equal(logoffWindowsSession(id, deps), false);
  assert.equal(calls.length, 7);
});

test('logoffWindowsSession：只对合格会话运行注销脚本，失败/异常/坏 JSON 返回 false', () => {
  const calls: { script: string; timeoutMs: number }[] = [];
  let behavior: { kind: 'reply'; text: string } | { kind: 'throw'; error: Error } = { kind: 'reply', text: '{"ok":true}' };
  const deps: WindowsSessionCleanupDeps = {
    platform: 'win32',
    currentUserName: USER,
    timeoutMs: 4321,
    runScript: (script, timeoutMs) => {
      calls.push({ script, timeoutMs });
      if (!script.includes('LogoffJson(')) return JSON.stringify(baseSnapshot());
      if (behavior.kind === 'throw') throw behavior.error;
      return behavior.text;
    },
  };
  assert.equal(logoffWindowsSession(4, deps), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].script, buildWindowsSessionEnumerateScript());
  assert.equal(calls[1].script, buildWindowsSessionLogoffScript(4, USER));
  assert.equal(calls[1].timeoutMs, 4321);
  behavior = { kind: 'reply', text: '{"ok":false,"reason":"logoff-failed-5"}' };
  assert.equal(logoffWindowsSession(4, deps), false);
  behavior = { kind: 'reply', text: 'not json' };
  assert.equal(logoffWindowsSession(4, deps), false);
  behavior = { kind: 'reply', text: '{"ok":"true"}' };
  assert.equal(logoffWindowsSession(8, deps), false);
  behavior = { kind: 'throw', error: new Error('powershell 拒绝') };
  assert.equal(logoffWindowsSession(4, deps), false);
  let invoked = 0;
  const offDeps: WindowsSessionCleanupDeps = {
    platform: 'linux',
    currentUserName: USER,
    runScript: () => { invoked += 1; return JSON.stringify(baseSnapshot()); },
  };
  assert.equal(logoffWindowsSession(4, offDeps), false);
  assert.equal(logoffWindowsSession(4, { ...offDeps, platform: 'win32', currentUserName: '  ' }), false);
  assert.equal(invoked, 0);
});

test('createWindowsSessionCleanup + createSessionTracker：只注销合格孤儿并跳过 activeId', (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-session-cleanup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const NOW = 1_700_000_000_000;
  const calls: { script: string; timeoutMs: number }[] = [];
  const deps: WindowsSessionCleanupDeps = {
    platform: 'win32',
    currentUserName: USER,
    timeoutMs: 9999,
    runScript: (script, timeoutMs) => {
      calls.push({ script, timeoutMs });
      if (script.includes('LogoffJson(')) return '{"ok":true}';
      return JSON.stringify(baseSnapshot());
    },
  };
  const cleanup = createWindowsSessionCleanup(deps);
  const file1 = join(dir, 'owned-child-sessions-1.json');
  const tracker1 = createSessionTracker(file1, { now: () => NOW, uptime: () => 100 });
  for (const id of [1, 2, 3, 4, 8]) tracker1.recordSession(id);
  const cleaned1 = tracker1.cleanupOrphanedSessions(cleanup.enumerate, cleanup.logoff, 8);
  assert.deepEqual(cleaned1, [4]);
  const logoffScripts = calls.filter((call) => call.script.includes('LogoffJson('));
  assert.equal(logoffScripts.length, 1);
  assert.equal(logoffScripts[0].script, buildWindowsSessionLogoffScript(4, USER));
  assert.equal(logoffScripts[0].timeoutMs, 9999);
  assert.equal(calls.filter((call) => call.script === buildWindowsSessionEnumerateScript()).length, 2);
  const remaining1 = (JSON.parse(readFileSync(file1, 'utf8')) as { sessionId: number }[]).map((entry) => entry.sessionId);
  // 枚举里没出现的会话不能证明它已退出：保留记录，等下一次枚举/进程消失再清理。
  assert.deepEqual(remaining1, [1, 2, 3, 8]);
  calls.length = 0;
  const file2 = join(dir, 'owned-child-sessions-2.json');
  const tracker2 = createSessionTracker(file2, { now: () => NOW, uptime: () => 100 });
  for (const id of [4, 8]) tracker2.recordSession(id);
  const cleaned2 = tracker2.cleanupOrphanedSessions(cleanup.enumerate, cleanup.logoff, 4);
  assert.deepEqual(cleaned2, [8]);
  const logoffScripts2 = calls.filter((call) => call.script.includes('LogoffJson('));
  assert.equal(logoffScripts2.length, 1);
  assert.equal(logoffScripts2[0].script, buildWindowsSessionLogoffScript(8, USER));
  const remaining2 = (JSON.parse(readFileSync(file2, 'utf8')) as { sessionId: number }[]).map((entry) => entry.sessionId);
  assert.deepEqual(remaining2, [4]);
  calls.length = 0;
  const file3 = join(dir, 'owned-child-sessions-3.json');
  const tracker3 = createSessionTracker(file3, { now: () => NOW, uptime: () => 100 });
  assert.deepEqual(tracker3.cleanupOrphanedSessions(cleanup.enumerate, cleanup.logoff), []);
  assert.equal(calls.length, 0);
});
