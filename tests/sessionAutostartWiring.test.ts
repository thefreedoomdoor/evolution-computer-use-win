// tests/sessionAutostartWiring.test.ts
// G3: computer.ts wires beginAutostartIsolation before host.connect, restores in finally on every path,
// recovers stale snapshots before starting, and never touches the real registry under a mocked host.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { createComputerUse } from '../src/index.ts';
import type { AutostartDeps, AutostartScriptRequest } from '../src/desktop/sessionAutostart.ts';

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
    disconnect: async () => { calls.disconnect++; },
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
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-autostart-wiring-'));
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
    sessionDeliver: async () => fakes.delivery as never,
    sessionTracker: fakes.tracker as never,
    ...extra,
  } as never);
  t.after(() => { computer.stop(); });
  return { computer, fakes, dataDir };
}

function makeRunner(order: string[], options: { failDisableFor?: string; failRestore?: boolean } = {}) {
  const requests: AutostartScriptRequest[] = [];
  const runScript = (request: AutostartScriptRequest): Record<string, unknown> => {
    requests.push(request);
    if (request.action === 'enumerate') { order.push('enumerate'); return rawFor(['QQ', 'WeChat']); }
    order.push(request.action);
    const items = ((request.payload as { items?: Array<{ id: string }> } | undefined)?.items) ?? [];
    if (request.action === 'restore' && options.failRestore) {
      return { ok: true, results: items.map((item) => ({ id: item.id, ok: false, error: '拒绝访问' })) };
    }
    return { ok: true, results: items.map((item) => ({ id: item.id, ok: !(options.failDisableFor && item.id.includes(options.failDisableFor)) })) };
  };
  return { requests, runScript };
}

const deps = (runScript: AutostartDeps['runScript'], extra: Partial<AutostartDeps> = {}): AutostartDeps => ({ runScript, pidAlive: () => false, now: () => 1_000_000, bootTime: () => 0, ...extra });

test('starting a session disables autostart before host.connect and restores it when the session is up', async (t) => {
  const order: string[] = [];
  const runner = makeRunner(order);
  const { computer, dataDir } = makeComputer(t, order, { sessionAutostartDeps: deps(runner.runScript) });
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(computer.desktopMode(), 'session');
  assert.deepEqual(order.slice(0, 3), ['enumerate', 'disable', 'connect']);
  assert.equal(order.filter((x) => x === 'restore').length, 1);
  assert.ok(order.indexOf('restore') > order.indexOf('connect'));
  const disabled = runner.requests.find((request) => request.action === 'disable');
  assert.deepEqual((disabled?.payload as { items: Array<{ id: string }> }).items.map((item) => item.id), ['hkcu-run:QQ', 'hkcu-run:WeChat']);
  assert.ok(!existsSync(join(dataDir, 'session-autostart')) || readdirSync(join(dataDir, 'session-autostart')).length === 0);
  assert.ok(computer.faults.list().every((text) => !text.includes('开机自启')));
  assert.ok(started.text.includes('session'), started.text);
});

test('a failed connect still restores the disabled autostart items and leaves no snapshot', async (t) => {
  const order: string[] = [];
  const runner = makeRunner(order);
  const { computer, dataDir } = makeComputer(t, order, { sessionAutostartDeps: deps(runner.runScript) }, 'host connect exploded');
  const why = await computer.setDesktopMode('session');
  assert.equal(typeof why, 'string');
  assert.equal(computer.desktopMode(), 'off');
  assert.deepEqual(order.slice(0, 3), ['enumerate', 'disable', 'connect']);
  assert.equal(order.filter((x) => x === 'restore').length, 1);
  assert.equal(readdirSync(join(dataDir, 'session-autostart')).length, 0);
});

test('an autostart restore failure becomes a visible fault and keeps the snapshot for the next start', async (t) => {
  const order: string[] = [];
  const runner = makeRunner(order, { failRestore: true });
  const { computer, dataDir } = makeComputer(t, order, { sessionAutostartDeps: deps(runner.runScript) });
  const why = await computer.setDesktopMode('session');
  assert.equal(why, undefined);
  const faults = computer.faults.list().filter((text) => text.includes('开机自启'));
  assert.equal(faults.length, 1);
  assert.match(faults[0], /有 2 项开机自启项未能恢复/);
  const files = readdirSync(join(dataDir, 'session-autostart'));
  assert.equal(files.length, 1);
  const snapshot = JSON.parse(readFileSync(join(dataDir, 'session-autostart', files[0]), 'utf8'));
  assert.equal(snapshot.state, 'active');
});

test('a stale snapshot from a dead process is restored before the next session starts', async (t) => {
  const order: string[] = [];
  const runner = makeRunner(order);
  const { computer, dataDir } = makeComputer(t, order, { sessionAutostartDeps: deps(runner.runScript) });
  const dir = join(dataDir, 'session-autostart');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stale.json'), JSON.stringify({
    version: 1, createdAt: 500, pid: 999999, sessionId: '2', state: 'active',
    items: [{ kind: 'hkcu-run', id: 'hkcu-run:QQ', path: 'HKCU\\Run\\QQ', displayName: 'QQ', originalEnabled: true, changed: true, approvedKey: 'HKCU\\StartupApproved\\Run', approvedName: 'QQ', approvedBefore: null }],
  }));
  const why = await computer.setDesktopMode('session');
  assert.equal(why, undefined);
  assert.equal(order[0], 'restore');
  assert.ok(order.indexOf('enumerate') > 0);
  assert.deepEqual(readdirSync(dir).filter((name) => name === 'stale.json'), []);
});

test('a mocked host without injected autostart deps never runs any autostart script', async (t) => {
  const order: string[] = [];
  const { computer, dataDir } = makeComputer(t, order);
  await computer.setDesktopMode('session');
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(existsSync(join(dataDir, 'session-autostart')), false);
  assert.ok(order.every((entry) => !['enumerate', 'disable', 'restore'].includes(entry)));
});

test('an enumerate failure does not block session startup', async (t) => {
  const order: string[] = [];
  const failing: AutostartDeps = { runScript: (request) => { order.push(request.action); if (request.action === 'enumerate') throw new Error('脚本不存在'); return { ok: true, results: [] }; }, pidAlive: () => false };
  const { computer } = makeComputer(t, order, { sessionAutostartDeps: failing });
  const why = await computer.setDesktopMode('session');
  assert.equal(why, undefined);
  assert.equal(computer.desktopMode(), 'session');
  assert.deepEqual(order.filter((x) => ['enumerate', 'disable', 'connect'].includes(x)), ['enumerate', 'connect']);
});

test('cli.ts recovers stale autostart snapshots when the MCP server starts', () => {
  const source = readFileSync(new URL('../src/cli.ts', import.meta.url), 'utf8');
  assert.ok(source.includes("import { recoverStaleAutostartStores } from './desktop/sessionAutostart.ts';"));
  assert.ok(source.includes('recoverStaleAutostartStores({ dataDir: options.data })'));
});
