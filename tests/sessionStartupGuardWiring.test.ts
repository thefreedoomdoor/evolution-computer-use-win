// tests/sessionStartupGuardWiring.test.ts — v24：computer.ts 在 connect 前后编排只读启动项扫描与子会话内看护
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createComputerUse } from '../src/index.ts';
import type { SessionStartupGuardStartRequest } from '../src/desktop/sessionStartupGuard.ts';

const browser = () => ({
  run: async () => '', scratch: async () => '', show: async () => {},
  status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {},
});

function rawFor(names: string[]) {
  return {
    ok: true, warnings: [],
    userRun: names.map((name) => ({ name, command: 'C:\\Apps\\' + name + '.exe' })),
    userRunOnce: [], userStartupFolder: [], approvedRun: [], approvedStartupFolder: [],
    machineRun: [], machineRunOnce: [], machineStartupFolder: [],
    scheduledTasks: [], services: [], uwpStartupTasks: [],
  };
}

function sessionFakes(order: string[], opts: { connectError?: string } = {}) {
  const calls = { connect: 0, disconnect: 0, dispose: 0, record: [] as number[], clear: [] as number[], cleanup: 0 };
  const host = {
    connect: async () => {
      calls.connect++; order.push('connect');
      if (opts.connectError) throw new Error(opts.connectError);
      return { childSessionId: 4242, credentialLevel: 'basic', termServiceProcessId: 7, reused: false };
    },
    disconnect: async () => { calls.disconnect++; order.push('disconnect'); },
    dispose: () => { calls.dispose++; },
    preview: async () => ({}), status: () => ({}), getSnapshot: () => ({}), onEvent: () => () => {},
  };
  const lineHandlers: Array<(line: string) => void> = [];
  const link = {
    write(text: string) {
      const request = JSON.parse(text) as { id?: number; op?: string; args?: Record<string, unknown> };
      if (typeof request.op === 'string') order.push('op:' + request.op);
      if (typeof request.id === 'number') {
        queueMicrotask(() => { for (const handler of lineHandlers) handler(JSON.stringify({ id: request.id, data: {} })); });
      }
    },
    end() {},
    onClose() {},
    onLine(handler: (line: string) => void) {
      lineHandlers.push(handler);
      return () => { const at = lineHandlers.indexOf(handler); if (at >= 0) lineHandlers.splice(at, 1); };
    },
  };
  const delivery = { ok: true, tier: 'self', elevated: false, pid: 1, errorCode: '', message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link };
  const tracker = {
    recordSession(id: number) { calls.record.push(id); },
    clearSession(id: number) { calls.clear.push(id); },
    cleanupOrphanedSessions() { calls.cleanup++; return []; },
  };
  return { calls, host, link, delivery, tracker };
}

function makeComputer(t: TestContext, order: string[], extra: Record<string, unknown> = {}, connectError?: string) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-startup-guard-wiring-'));
  const beforeAudit = process.env.EVOCU_AUDIT_DIR;
  process.env.EVOCU_AUDIT_DIR = join(dataDir, 'audit');
  t.after(() => {
    if (beforeAudit === undefined) delete process.env.EVOCU_AUDIT_DIR; else process.env.EVOCU_AUDIT_DIR = beforeAudit;
    rmSync(dataDir, { recursive: true, force: true });
  });
  const fakes = sessionFakes(order, connectError ? { connectError } : {});
  const computer = createComputerUse({
    dataDir, browser: browser() as never, platform: 'win32', inbox: false,
    desktopDriver: () => ({ call: async () => ({}), running: () => true, stop: () => {} }),
    sessionHost: fakes.host as never,
    sessionDeliver: async () => { order.push('deliver'); return fakes.delivery as never; },
    sessionTracker: fakes.tracker as never,
    ...extra,
  } as never);
  t.after(() => { computer.stop(); });
  return { computer, fakes, dataDir };
}

function makeGuard(order: string[], names: string[] = ['QQ', 'WeChat']) {
  const requests: SessionStartupGuardStartRequest[] = [];
  let stops = 0;
  const deps = {
    windowMs: 1111,
    pollMs: 77,
    runScript: (request: { action: 'enumerate' }) => { order.push('enumerate'); assert.equal(request.action, 'enumerate'); return rawFor(names); },
    start: (request: SessionStartupGuardStartRequest) => { order.push('guard-start'); requests.push(request); return { stop() { order.push('guard-stop'); stops += 1; } }; },
  };
  return { deps, requests, stops: () => stops };
}

test('starting a session enumerates once before connect and starts one child-session guard after connect', async (t) => {
  const order: string[] = [];
  const guard = makeGuard(order);
  const { computer, dataDir } = makeComputer(t, order, { sessionAutostartDeps: guard.deps });
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'session');
  assert.ok(started.text.includes('session'), started.text);
  assert.equal(order.filter((x) => x === 'enumerate').length, 1);
  assert.ok(order.indexOf('enumerate') < order.indexOf('connect'));
  assert.ok(order.indexOf('connect') < order.indexOf('guard-start'));
  assert.ok(order.indexOf('guard-start') < order.indexOf('deliver'));
  assert.equal(order.filter((x) => x === 'guard-start').length, 1);
  assert.equal(guard.requests.length, 1);
  assert.equal(guard.requests[0].sessionId, 4242);
  assert.deepEqual(guard.requests[0].targets.map((target) => target.id), ['hkcu-run:QQ', 'hkcu-run:WeChat']);
  assert.equal(guard.requests[0].windowMs, 1111);
  assert.equal(guard.requests[0].pollMs, 77);
  assert.equal(guard.stops(), 0);
  assert.equal(existsSync(join(dataDir, 'session-autostart')), false);
  await computer.setDesktopMode('background');
  assert.equal(guard.stops(), 1);
  assert.ok(order.indexOf('guard-stop') >= 0);
  assert.ok(computer.faults.list().every((text) => !text.includes('开机自启')));
});

test('a failed connect stops before starting a guard and leaves no state', async (t) => {
  const order: string[] = [];
  const guard = makeGuard(order);
  const { computer } = makeComputer(t, order, { sessionAutostartDeps: guard.deps }, 'connect exploded');
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'off');
  assert.ok(started.text.includes('connect exploded'), started.text);
  assert.equal(order.filter((x) => x === 'enumerate').length, 1);
  assert.equal(guard.requests.length, 0);
  assert.equal(guard.stops(), 0);
});

test('a scan failure is logged and never blocks starting the session', async (t) => {
  const order: string[] = [];
  const logs: string[] = [];
  let starts = 0;
  const deps = { runScript: (request: { action: 'enumerate' }) => { order.push('enumerate-fail'); assert.equal(request.action, 'enumerate'); throw new Error('scan boom'); }, start: () => { starts += 1; return { stop() {} }; } };
  const { computer } = makeComputer(t, order, { sessionAutostartDeps: deps, log: (line: string) => logs.push(line) });
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(starts, 0);
  assert.ok(logs.some((line) => line.includes('子会话启动项扫描失败：scan boom')), logs.join('|'));
});

test('a guard start failure is logged and never blocks starting the session', async (t) => {
  const order: string[] = [];
  const logs: string[] = [];
  const deps = { runScript: () => rawFor(['QQ']), start: () => { throw new Error('guard boom'); } };
  const { computer } = makeComputer(t, order, { sessionAutostartDeps: deps, log: (line: string) => logs.push(line) });
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'session');
  assert.ok(logs.some((line) => line.includes('子会话启动项看护没起来：guard boom')), logs.join('|'));
});

test('a mocked host without injected guard deps never enumerates or spawns a guard', async (t) => {
  const order: string[] = [];
  const { computer } = makeComputer(t, order);
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(order.includes('enumerate'), false);
  assert.equal(order.includes('guard-start'), false);
});

test('stopping the computer stops the active child-session guard immediately', async (t) => {
  const order: string[] = [];
  const guard = makeGuard(order);
  const { computer } = makeComputer(t, order, { sessionAutostartDeps: guard.deps });
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(guard.stops(), 0);
  computer.stop();
  assert.equal(guard.stops(), 1);
});

test('a second session can start another guard after the previous one stopped', async (t) => {
  const order: string[] = [];
  const guard = makeGuard(order);
  const { computer } = makeComputer(t, order, { sessionAutostartDeps: guard.deps });
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  await computer.setDesktopMode('background');
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(guard.requests.length, 2);
  assert.equal(guard.stops(), 1);
});

test('a failed helper delivery logs off the child session and stops the guard', async (t) => {
  const order: string[] = [];
  const guard = makeGuard(order);
  const logs: string[] = [];
  const logoff: number[] = [];
  const { computer, dataDir } = makeComputer(t, order, {
    sessionAutostartDeps: guard.deps,
    log: (line: string) => logs.push(line),
    sessionDeliver: async () => {
      order.push('deliver');
      return { ok: false, tier: 'self', elevated: false, pid: 0, errorCode: 'E_DELIVER', message: '子会话 helper 投递失败：用户取消了 UAC 提权。', attempts: [], hello: false, pipeName: '', helloKey: '', stageDir: '', link: null } as never;
    },
    sessionLogoff: (id: number) => { order.push('logoff:' + id); logoff.push(id); return true; },
  });
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'off');
  assert.ok(started.text.includes('UAC'), started.text);
  assert.deepEqual(logoff, [4242]);
  assert.equal(guard.stops(), 1);
  assert.ok(order.indexOf('guard-start') < order.indexOf('deliver'));
  assert.ok(order.indexOf('deliver') < order.indexOf('logoff:4242'));
  assert.ok(logs.some((line) => line.includes('已注销未接管的子会话：4242')), logs.join('|'));
  assert.equal(existsSync(join(dataDir, 'session-autostart')), false);
});

test('a start aborted while helper delivery is pending logs off the child session and stops the guard', async (t) => {
  const order: string[] = [];
  const guard = makeGuard(order);
  const logoff: number[] = [];
  let resolveDelivery: ((value: unknown) => void) | undefined;
  const { computer, fakes } = makeComputer(t, order, {
    sessionAutostartDeps: guard.deps,
    sessionDeliver: () => { order.push('deliver'); return new Promise((resolve) => { resolveDelivery = resolve; }); },
    sessionLogoff: (id: number) => { order.push('logoff:' + id); logoff.push(id); return true; },
  });
  const pending = computer.call('desktop_mode', { mode: 'session', confirm: true });
  for (let i = 0; i < 200 && typeof resolveDelivery !== 'function'; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof resolveDelivery, 'function');
  assert.equal(guard.stops(), 0);
  computer.stop();
  assert.equal(guard.stops(), 1);
  resolveDelivery!(fakes.delivery);
  const result = await pending;
  assert.equal(computer.desktopMode(), 'off');
  assert.ok(result.text.includes('中止'), result.text);
  assert.deepEqual(logoff, [4242]);
  assert.ok(order.indexOf('deliver') < order.indexOf('logoff:4242'));
});
