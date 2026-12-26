// tests/sessionEnvIntegration.test.ts
// W1-Integrator 接线测试：init 的只读 sessionEnv 检查项、computer_use 健康汇总、/session 路由门禁。
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppIndex } from '../src/apps/index.ts';
import { runInit } from '../src/init.ts';
import { createComputerUse } from '../src/index.ts';
import {
  SESSION_ENV_CONFIRM_REQUIRED_MESSAGE,
  SESSION_ENV_UAC_CANCELLED_MESSAGE,
  repairSessionEnv,
  type SessionEnvRepairResult,
  type SessionEnvReport,
} from '../src/desktop/sessionEnv.ts';
// 纯 JS 插件模块，无 .d.ts；运行时没问题，tsc 需要个提示。
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

const made: string[] = [];
function temp(): string { const dir = mkdtempSync(join(tmpdir(), 'evocu-session-env-integration-')); made.push(dir); return dir; }
test.after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

type Reply = { status: number; json?: any };
function call(handler: (req: any, res: any) => void, opts: { method: string; url?: string; headers?: Record<string, string>; body?: unknown }): Promise<Reply> {
  return new Promise((resolve) => {
    const req = new EventEmitter() as any;
    req.method = opts.method;
    req.url = opts.url ?? '/';
    req.headers = opts.headers ?? {};
    const res: any = {
      statusCode: 0, headersSent: false, headers: {} as Record<string, string>,
      setHeader(k: string, v: string) { this.headers[k.toLowerCase()] = v; },
      end(text?: string) { this.headersSent = true; resolve({ status: this.statusCode, json: text ? JSON.parse(text) : undefined }); },
    };
    setImmediate(() => {
      if (opts.body !== undefined) req.emit('data', Buffer.from(JSON.stringify(opts.body)));
      req.emit('end');
    });
    handler(req, res);
  });
}

function route(api: any, path: string) {
  const found = api.routes.find((r: any) => r.path === path);
  assert.ok(found, `route ${path} exists`);
  return found.handler as (req: any, res: any) => void;
}

function makeReport(): SessionEnvReport {
  return {
    ok: true,
    checkedAt: '2026-12-16T00:00:00.000Z',
    diagnosis: {
      status: 'needs-repair',
      ready: false,
      findings: [{ code: 'childSessionsDisabled', level: 'warn', message: '子会话还没启用。', repairable: true }],
      guidance: ['先征得用户同意，再运行子会话环境修复。'],
      fallbackModes: ['background', 'l3'],
      summary: '子会话环境还没准备好。',
    },
    snapshot: null,
  };
}

function makeReadyReport(): SessionEnvReport {
  return {
    ok: true,
    checkedAt: '2026-12-16T00:00:01.000Z',
    diagnosis: {
      status: 'ready',
      ready: true,
      findings: [{ code: 'childSessionsEnabled', level: 'ok', message: '子会话已启用。' }],
      guidance: [],
      fallbackModes: [],
      summary: '子会话环境已就绪。',
    },
    snapshot: null,
  };
}

function projection(report: SessionEnvReport) {
  return {
    ok: report.ok,
    status: report.diagnosis.status,
    ready: report.diagnosis.ready,
    summary: report.diagnosis.summary,
    guidance: report.diagnosis.guidance,
    findings: report.diagnosis.findings,
    checkedAt: report.checkedAt,
    ...(report.error === undefined ? {} : { error: report.error }),
  };
}

const repaired: SessionEnvRepairResult = {
  ok: true, status: 'repaired', message: '已修复，请重启。', needsRestart: true,
  notes: ['已写入修复项'], rollback: [], reaskRequired: false, checkedAt: '2026-12-16T00:00:02.000Z',
};

function fakeSessionEnv(report: SessionEnvReport, result: SessionEnvRepairResult = repaired) {
  const calls: any[] = [];
  let probes = 0;
  const mod = {
    SESSION_ENV_CONFIRM_REQUIRED_MESSAGE,
    SESSION_ENV_UAC_CANCELLED_MESSAGE,
    probeSessionEnv: async () => { probes++; return report; },
    repairSessionEnv: async (args: any) => { calls.push(args); return result; },
  };
  return { mod, calls, probes: () => probes, result };
}

function index(apps: number, mode: 'full' | 'incremental' = 'full'): AppIndex {
  return {
    version: 1, updatedAt: new Date().toISOString(), machine: 'test',
    scan: { mode, startedAt: '', finishedAt: '', durationMs: 12, dirsScanned: 3, exeFound: apps, appEntries: apps },
    apps: Array.from({ length: apps }, (_, i) => ({ id: `a${i}`, name: `App${i}`, exe: `C:\\App${i}\\app${i}.exe`, source: 'program-files' as const, lastSeen: '', exists: true })),
    dirs: {},
  };
}

const browser = () => ({
  run: async () => '', scratch: async () => '', show: async () => {},
  status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {},
});

// ---------- /session 路由 ----------

test('GET /session/status：同源 200，返回只读诊断字段，不触发 repair', async () => {
  const report = makeReport();
  const fake = fakeSessionEnv(report);
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  assert.ok(api.routes.some((r: any) => r.path === '/session/status'));
  assert.ok(api.routes.some((r: any) => r.path === '/session/repair'));
  const reply = await call(route(api, '/session/status'), { method: 'GET' });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, { ok: true, value: report, running: false });
  assert.equal(reply.json.value.diagnosis.status, 'needs-repair');
  assert.equal(reply.json.value.diagnosis.ready, false);
  assert.deepEqual(reply.json.value.diagnosis.findings, report.diagnosis.findings);
  assert.deepEqual(reply.json.value.diagnosis.guidance, report.diagnosis.guidance);
  assert.equal(reply.json.value.diagnosis.summary, report.diagnosis.summary);
  assert.equal(reply.json.value.checkedAt, report.checkedAt);
  assert.equal(fake.probes(), 1);
  assert.equal(fake.calls.length, 0);
});

test('GET /session/status：跨站请求被 sameOrigin 拒绝，不探测', async () => {
  const fake = fakeSessionEnv(makeReport());
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  const variants: Record<string, string>[] = [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { origin: 'http://evil.example', host: '127.0.0.1:1234' },
    { origin: 'null', host: '127.0.0.1:1234' },
  ];
  for (const headers of variants) {
    const reply = await call(route(api, '/session/status'), { method: 'GET', headers });
    assert.equal(reply.status, 403);
    assert.deepEqual(reply.json, { ok: false, message: '拒绝跨站请求' });
  }
  assert.equal(fake.probes(), 0);
  assert.equal(fake.calls.length, 0);
});

test('GET /session/status：非 GET/HEAD 返回 405', async () => {
  const fake = fakeSessionEnv(makeReport());
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  const reply = await call(route(api, '/session/status'), { method: 'POST', body: {} });
  assert.equal(reply.status, 405);
  assert.deepEqual(reply.json, { ok: false, message: 'method not allowed' });
  assert.equal(fake.probes(), 0);
});

test('POST /session/repair：缺 confirm:true 一律 400 拒绝，不调用 repairSessionEnv', async () => {
  const fake = fakeSessionEnv(makeReport());
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  const bodies = [{}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }, { confirm: null }];
  for (const body of bodies) {
    const reply = await call(route(api, '/session/repair'), { method: 'POST', body });
    assert.equal(reply.status, 400);
    assert.deepEqual(reply.json, { ok: false, status: 'refused', message: SESSION_ENV_CONFIRM_REQUIRED_MESSAGE });
  }
  const noBody = await call(route(api, '/session/repair'), { method: 'POST' });
  assert.equal(noBody.status, 400);
  assert.deepEqual(noBody.json, { ok: false, status: 'refused', message: SESSION_ENV_CONFIRM_REQUIRED_MESSAGE });
  assert.equal(fake.calls.length, 0);
  assert.equal(fake.probes(), 0);
});

test('POST /session/repair：confirm:true 正常路径，结果与 JSON 逐字段一致', async () => {
  const fake = fakeSessionEnv(makeReport());
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  const reply = await call(route(api, '/session/repair'), { method: 'POST', body: { confirm: true } });
  assert.equal(reply.status, 200);
  assert.deepEqual(fake.calls, [{ confirm: true }]);
  assert.deepEqual(reply.json, { ok: true, status: 'repaired', message: repaired.message, value: repaired });
});

test('POST /session/repair：confirm:true 可带 frameRate 30/60/120，非法值 400 且不调用', async () => {
  const fake = fakeSessionEnv(makeReport());
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  for (const frameRate of [30, 60, 120]) {
    const reply = await call(route(api, '/session/repair'), { method: 'POST', body: { confirm: true, frameRate } });
    assert.equal(reply.status, 200);
  }
  assert.deepEqual(fake.calls, [{ confirm: true, frameRate: 30 }, { confirm: true, frameRate: 60 }, { confirm: true, frameRate: 120 }]);
  fake.calls.length = 0;
  for (const frameRate of [0, 59, '60', null]) {
    const reply = await call(route(api, '/session/repair'), { method: 'POST', body: { confirm: true, frameRate } });
    assert.equal(reply.status, 400);
    assert.deepEqual(reply.json, { ok: false, message: 'frameRate 只能是 30、60 或 120' });
  }
  assert.equal(fake.calls.length, 0);
});

test('POST /session/repair：非对象请求体 400，跨站 403，非 POST 405', async () => {
  const fake = fakeSessionEnv(makeReport());
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: fake.mod });
  for (const body of [[], 'yes', 1, null]) {
    const reply = await call(route(api, '/session/repair'), { method: 'POST', body });
    assert.equal(reply.status, 400);
    assert.deepEqual(reply.json, { ok: false, message: '请求体必须是 JSON 对象' });
  }
  const cross = await call(route(api, '/session/repair'), { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { confirm: true } });
  assert.equal(cross.status, 403);
  assert.deepEqual(cross.json, { ok: false, message: '拒绝跨站请求' });
  const get = await call(route(api, '/session/repair'), { method: 'GET' });
  assert.equal(get.status, 405);
  assert.deepEqual(get.json, { ok: false, message: 'method not allowed' });
  assert.equal(fake.calls.length, 0);
});

test('POST /session/repair：UAC 取消的中文提示原样传递', async () => {
  const report = makeReport();
  let received: any;
  const mod = {
    SESSION_ENV_CONFIRM_REQUIRED_MESSAGE,
    SESSION_ENV_UAC_CANCELLED_MESSAGE,
    probeSessionEnv: async () => report,
    async repairSessionEnv(args: any) {
      received = args;
      return repairSessionEnv({
        ...args,
        now: () => 0,
        runRepair: async () => ({ exitCode: 1, stdout: '', stderr: '', cancelled: true }),
      });
    },
  };
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: mod });
  const reply = await call(route(api, '/session/repair'), { method: 'POST', body: { confirm: true } });
  assert.deepEqual(received, { confirm: true });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, false);
  assert.equal(reply.json.status, 'cancelled');
  assert.equal(reply.json.message, SESSION_ENV_UAC_CANCELLED_MESSAGE);
  assert.equal(reply.json.value.status, 'cancelled');
  assert.equal(reply.json.value.message, SESSION_ENV_UAC_CANCELLED_MESSAGE);
  assert.equal(reply.json.value.checkedAt, '1970-01-01T00:00:00.000Z');
});

test('GET /session/status：probe 抛错回 500，不泄露堆栈', async () => {
  const mod = {
    SESSION_ENV_CONFIRM_REQUIRED_MESSAGE,
    SESSION_ENV_UAC_CANCELLED_MESSAGE,
    probeSessionEnv: async () => { throw new Error('boom'); },
    repairSessionEnv: async () => repaired,
  };
  const api = createSettingsApi({ dataDir: temp(), sessionEnv: mod });
  const reply = await call(route(api, '/session/status'), { method: 'GET' });
  assert.equal(reply.status, 500);
  assert.deepEqual(reply.json, { ok: false, message: '子会话环境检查失败：boom' });
});

// ---------- init 的只读 sessionEnv 检查项 ----------

test('init：默认跑只读 sessionEnv 检查并写进报告与 markdown，不因此失败', async t => {
  const dataDir = temp(); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const report = makeReport();
  let probes = 0;
  const lines: string[] = [];
  const result = await runInit({
    dataDir, browser: {} as never, selftest: false, report: 'init',
    scan: async () => index(1),
    sessionEnvProbe: async () => { probes++; return report; },
    log: (line: string) => lines.push(line),
  });
  assert.equal(probes, 1);
  assert.equal(result.ok, true);
  assert.deepEqual(result.sessionEnv, projection(report));
  assert.equal('snapshot' in result.sessionEnv!, false);
  assert.ok(lines.includes('只读检查子会话环境…'));
  assert.ok(lines.includes(`子会话环境：${report.diagnosis.summary}`));
  const md = readFileSync(result.reportMarkdown!, 'utf8');
  assert.match(md, /^## 子会话环境（只读）$/m);
  assert.ok(md.includes('- 状态：needs-repair'));
  assert.ok(md.includes('- 就绪：否'));
  assert.ok(md.includes(`- 说明：${report.diagnosis.summary}`));
  assert.ok(md.includes('- 建议：先征得用户同意，再运行子会话环境修复。'));
  const source = readFileSync(fileURLToPath(new URL('../src/init.ts', import.meta.url)), 'utf8');
  assert.equal(source.includes('repairSessionEnv'), false, 'init 只做只读检查，不调用 repair');
});

test('init：sessionEnv 探测抛错不拖垮 init，记为 blocked', async t => {
  const dataDir = temp(); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const result = await runInit({
    dataDir, browser: {} as never, selftest: false, report: 'none',
    scan: async () => index(1),
    sessionEnvProbe: async () => { throw new Error('boom'); },
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessionEnv!.ok, false);
  assert.equal(result.sessionEnv!.status, 'blocked');
  assert.equal(result.sessionEnv!.ready, false);
  assert.equal(result.sessionEnv!.summary, '子会话环境检查失败：boom');
  assert.equal(result.sessionEnv!.error, 'boom');
  assert.deepEqual(result.sessionEnv!.guidance, []);
  assert.deepEqual(result.sessionEnv!.findings, []);
  assert.equal(typeof result.sessionEnv!.checkedAt, 'string');
});

test('init：sessionEnv:false 时跳过探测，报告里没有 sessionEnv 项', async t => {
  const dataDir = temp(); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let probes = 0;
  const result = await runInit({
    dataDir, browser: {} as never, selftest: false, report: 'none', sessionEnv: false,
    scan: async () => index(1),
    sessionEnvProbe: async () => { probes++; return makeReport(); },
  });
  assert.equal(probes, 0);
  assert.equal(result.sessionEnv, undefined);
  assert.equal('sessionEnv' in result, false);
});

test('init：就绪时 sessionEnv.ready 为 true 且 ok 保持 true', async t => {
  const dataDir = temp(); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const report = makeReadyReport();
  const result = await runInit({
    dataDir, browser: {} as never, selftest: false, report: 'none',
    scan: async () => index(1), sessionEnvProbe: async () => report,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sessionEnv!.ok, true);
  assert.equal(result.sessionEnv!.status, 'ready');
  assert.equal(result.sessionEnv!.ready, true);
  assert.deepEqual(result.sessionEnv!.guidance, []);
});

// ---------- computer_use 健康报告汇总子会话就绪度 ----------

test('computer_use 健康报告汇总子会话就绪度：未就绪挂 fault，就绪后清除', async t => {
  const dataDir = temp(); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let report = makeReport();
  let probes = 0;
  const computer = createComputerUse({
    dataDir, browser: browser() as never, platform: 'win32', inbox: false,
    sessionEnvProbe: async () => { probes++; return report; },
    desktopDriver: () => ({ call: async () => ({}), running: () => true, stop: () => {} }),
    foregroundDriver: () => ({ call: async () => ({}), running: () => true, stop: () => {}, start: async () => {} }),
  });
  t.after(() => computer.stop());
  await computer.init({ full: false, selftest: false, scan: async () => index(1) });
  const fault = `子会话环境未就绪（needs-repair）：${report.diagnosis.summary}`;
  assert.equal(probes, 1);
  assert.deepEqual(computer.status().faults, [fault]);
  assert.deepEqual(computer.sessionEnvCheck(), projection(report));
  const bad = await computer.call('computer_use', {});
  assert.ok(bad.text.includes('现在有问题的：'));
  assert.ok(bad.text.includes(`- ${fault}`));
  const ready = makeReadyReport();
  report = ready;
  await computer.init({ full: false, selftest: false, scan: async () => index(1) });
  assert.equal(probes, 2);
  assert.deepEqual(computer.status().faults, []);
  assert.deepEqual(computer.sessionEnvCheck(), projection(ready));
  const good = await computer.call('computer_use', {});
  assert.equal(good.text.includes('子会话环境'), false);
});
