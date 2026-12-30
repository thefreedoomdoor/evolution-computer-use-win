// tests/pluginV08Routes.test.ts
// v0.8.0：操作草稿审阅、人工盲接管、浏览器来源与只读桥接、插件冲突检测。
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

function temp(t: TestContext, prefix = 'evocu-v08-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  return dir;
}

function writeJsonFile(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

function readJsonFile(file: string): any {
  return JSON.parse(readFileSync(file, 'utf8'));
}

type Reply = { status: number; json?: any };
/** 假 req（EventEmitter）/ res：微任务先挂监听，setImmediate 再推请求体。 */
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

const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:1234', host: '127.0.0.1:1234' };

function route(api: any, path: string) {
  const found = api.routes.find((r: any) => r.path === path);
  assert.ok(found, `route ${path} exists`);
  return found.handler as (req: any, res: any) => void;
}
function get(api: any, path: string): Promise<Reply> {
  return call(route(api, path), { method: 'GET', headers: SAME_ORIGIN });
}
function post(api: any, path: string, body: unknown): Promise<Reply> {
  return call(route(api, path), { method: 'POST', headers: SAME_ORIGIN, body });
}
/** 建一套隔离的 API：dataDir 与 profileDir 都是临时目录，绝不碰真实用户目录。 */
function makeApi(t: TestContext, options: Record<string, unknown> = {}) {
  const dataDir = temp(t);
  const profileDir = temp(t, 'evocu-v08-profile-');
  const api = createSettingsApi({ dataDir, profileDir, ...options });
  return { api, dataDir, profileDir };
}

function seedProcedure(dataDir: string, relPath: string, value: unknown): string {
  const file = join(dataDir, 'procedures', relPath + '.json');
  writeJsonFile(file, value);
  return file;
}

function draftProcedure(overrides: Record<string, unknown> = {}) {
  return {
    name: '登记来访',
    category: 'web',
    description: '在登记页填来访信息',
    params: [],
    steps: [
      { type: 'open', url: 'https://example.test/register' },
      { type: 'type', text: '张三' },
    ],
    draft: true,
    draftNote: '自动学会的新步骤',
    ...overrides,
  };
}

// ---------------- 1) 操作草稿审阅 ----------------

test('GET /procedures/drafts：列出草稿及与旧版差异，非草稿与备份文件不出现，空目录返回空列表', async (t) => {
  const { api, dataDir } = makeApi(t);
  const empty = await get(api, '/procedures/drafts');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ok: true, drafts: [] });

  const file = seedProcedure(dataDir, 'web/登记来访', draftProcedure());
  const old = { name: '登记来访', category: 'web', description: '旧版', params: [], steps: [{ type: 'open', url: 'https://example.test/register' }] };
  seedProcedure(dataDir, 'web/登记来访.v1', old);
  seedProcedure(dataDir, 'web/已有操作', { name: '已有操作', category: 'web', description: '已批准', params: [], steps: [{ type: 'open', url: 'https://example.test/x' }] });

  const reply = await get(api, '/procedures/drafts');
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, true);
  assert.equal(reply.json.drafts.length, 1);
  const stat = statSync(file);
  assert.deepEqual(reply.json.drafts[0], {
    path: 'web/登记来访',
    category: 'web',
    name: '登记来访',
    description: '在登记页填来访信息',
    where: 'page',
    draftNote: '自动学会的新步骤',
    steps: 2,
    revision: `${stat.mtimeMs}:${stat.size}`,
    diff: ['+ 第 2 步 {"type":"type","text":"张三"}'],
  });
});

test('GET /procedures/drafts：没有旧版本时 diff 标为无可对比，where 沿用文件里的值', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedProcedure(dataDir, 'desktop/桌面登记', draftProcedure({ name: '桌面登记', category: 'desktop', where: 'desktop' }));
  const reply = await get(api, '/procedures/drafts');
  assert.equal(reply.status, 200);
  assert.equal(reply.json.drafts.length, 1);
  assert.equal(reply.json.drafts[0].path, 'desktop/桌面登记');
  assert.equal(reply.json.drafts[0].where, 'desktop');
  assert.equal(reply.json.drafts[0].steps, 2);
  assert.deepEqual(reply.json.drafts[0].diff, ['（没有旧版本可对比）']);
});

test('POST /procedures/approve：批准草稿、清除 draft/draftNote、旧草稿备份为下一个版本号', async (t) => {
  const { api, dataDir } = makeApi(t);
  const draft = draftProcedure();
  const file = seedProcedure(dataDir, 'web/登记来访', draft);
  const old = { name: '登记来访', category: 'web', description: '旧版', params: [], steps: [] };
  seedProcedure(dataDir, 'web/登记来访.v1', old);

  const list = await get(api, '/procedures/drafts');
  const revision = list.json.drafts[0].revision;
  const reply = await post(api, '/procedures/approve', { path: 'web/登记来访', revision });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, {
    ok: true,
    path: 'web/登记来访',
    message: '已批准 web/登记来访，现在可以用 procedure_run 跑了。',
    drafts: [],
  });
  const current = readJsonFile(file);
  assert.equal('draft' in current, false);
  assert.equal('draftNote' in current, false);
  assert.deepEqual(current, {
    name: '登记来访',
    category: 'web',
    description: '在登记页填来访信息',
    params: [],
    steps: draft.steps,
  });
  const backup = join(dataDir, 'procedures', 'web', '登记来访.v2.json');
  assert.equal(existsSync(backup), true);
  assert.deepEqual(readJsonFile(backup), draft);
  assert.deepEqual(readJsonFile(join(dataDir, 'procedures', 'web', '登记来访.v1.json')), old);
  assert.deepEqual((await get(api, '/procedures/drafts')).json.drafts, []);
});

test('POST /procedures/approve：非草稿 400、不存在 404、revision 过期 409 且不写备份', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedProcedure(dataDir, 'web/已有操作', { name: '已有操作', category: 'web', description: '', params: [], steps: [] });
  const notDraft = await post(api, '/procedures/approve', { path: 'web/已有操作' });
  assert.equal(notDraft.status, 400);
  assert.deepEqual(notDraft.json, { ok: false, message: '这个操作不是草稿，不用批准。' });

  const missing = await post(api, '/procedures/approve', { path: 'web/不存在' });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.json, { ok: false, message: '没有 web/不存在 这个操作。' });

  const file = seedProcedure(dataDir, 'web/登记来访', draftProcedure());
  const revision = (await get(api, '/procedures/drafts')).json.drafts[0].revision;
  const changed = draftProcedure({
    steps: [{ type: 'open', url: 'https://example.test/register' }, { type: 'type', text: '张三' }, { type: 'click', text: '提交' }],
  });
  writeFileSync(file, JSON.stringify(changed, null, 2) + '\n', 'utf8');
  const stale = await post(api, '/procedures/approve', { path: 'web/登记来访', revision });
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.json, { ok: false, message: '这个操作刚被改过，请刷新后再看。' });
  assert.equal(readJsonFile(file).draft, true);
  assert.equal(existsSync(join(dataDir, 'procedures', 'web', '登记来访.v1.json')), false, '过期时不写备份');
});

test('POST /procedures/reject：有非草稿旧版时恢复它并报告版本号', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedProcedure(dataDir, 'web/登记来访', draftProcedure());
  const old = { name: '登记来访', category: 'web', description: '旧版', params: [], steps: [{ type: 'open', url: 'https://example.test/register' }] };
  seedProcedure(dataDir, 'web/登记来访.v1', old);
  const revision = (await get(api, '/procedures/drafts')).json.drafts[0].revision;
  const reply = await post(api, '/procedures/reject', { path: 'web/登记来访', revision });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, {
    ok: true,
    path: 'web/登记来访',
    restored: 1,
    message: '已拒绝 web/登记来访，已恢复第 1 版。',
    drafts: [],
  });
  assert.deepEqual(readJsonFile(join(dataDir, 'procedures', 'web', '登记来访.json')), old);
});

test('POST /procedures/reject：没有旧版时删除当前草稿', async (t) => {
  const { api, dataDir } = makeApi(t);
  const file = seedProcedure(dataDir, 'web/临时', draftProcedure({ name: '临时' }));
  const reply = await post(api, '/procedures/reject', { path: 'web/临时' });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, {
    ok: true,
    path: 'web/临时',
    restored: null,
    message: '已拒绝并删除 web/临时（没有旧版本可恢复）。',
    drafts: [],
  });
  assert.equal(existsSync(file), false);
});

test('POST /procedures/reject：非草稿 400，越界或非扫描路径 404 且不动文件', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedProcedure(dataDir, 'web/已有操作', { name: '已有操作', category: 'web', description: '', params: [], steps: [] });
  const notDraft = await post(api, '/procedures/reject', { path: 'web/已有操作' });
  assert.equal(notDraft.status, 400);
  assert.deepEqual(notDraft.json, { ok: false, message: '这个操作不是草稿，不能用拒绝。' });

  const file = seedProcedure(dataDir, 'web/登记来访', draftProcedure());
  const outside = join(dataDir, 'procedures', 'x.json');
  writeJsonFile(outside, draftProcedure({ name: 'x' }));
  const badPaths = ['../x', 'a/b/c', outside.replace(/\.json$/, ''), 'web\\..\\x'];
  for (const bad of badPaths) {
    const reply = await post(api, '/procedures/reject', { path: bad });
    assert.equal(reply.status, 404, `path ${bad}`);
    assert.equal(reply.json.ok, false);
    assert.equal(reply.json.message, `没有 ${bad} 这个操作。`);
  }
  assert.deepEqual(readJsonFile(file), draftProcedure());
  assert.equal(existsSync(outside), true);
});

// ---------------- 2) Handoff ----------------

function handoffState(overrides: Record<string, unknown> = {}) {
  return {
    id: 'h1',
    prompt: '请扫码',
    path: 'web/登记',
    step: 2,
    surface: 'page',
    startedAt: '2026-12-30T00:00:00.000Z',
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    status: 'waiting',
    ...overrides,
  };
}

test('GET /handoff：读取等待中的手动接管与剩余秒数，无文件时 active:false', async (t) => {
  const { api, dataDir } = makeApi(t);
  const empty = await get(api, '/handoff');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ok: true, active: false, handoff: null });

  const state = handoffState();
  writeJsonFile(join(dataDir, 'handoff.json'), state);
  const reply = await get(api, '/handoff');
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, true);
  assert.equal(reply.json.active, true);
  const { remainingSeconds, ...rest } = reply.json.handoff;
  assert.deepEqual(rest, {
    id: 'h1',
    prompt: '请扫码',
    path: 'web/登记',
    step: 2,
    surface: 'page',
    startedAt: '2026-12-30T00:00:00.000Z',
    deadlineAt: state.deadlineAt,
    status: 'waiting',
  });
  assert.equal(Number.isInteger(remainingSeconds), true);
  assert.ok(remainingSeconds >= 0 && remainingSeconds <= 60, `remainingSeconds=${remainingSeconds}`);
});

test('POST /handoff/continue 与 cancel：写控制文件、id 不匹配 409、没有 handoff 409', async (t) => {
  const { api, dataDir } = makeApi(t);
  const noHandoff = await post(api, '/handoff/continue', { id: 'h1' });
  assert.equal(noHandoff.status, 409);
  assert.deepEqual(noHandoff.json, { ok: false, message: '当前没有等待你手动操作的步骤。' });
  const noHandoffCancel = await post(api, '/handoff/cancel', { id: 'h1' });
  assert.equal(noHandoffCancel.status, 409);
  assert.equal(noHandoffCancel.json.message, '当前没有等待你手动操作的步骤。');

  writeJsonFile(join(dataDir, 'handoff.json'), handoffState());
  const mismatch = await post(api, '/handoff/continue', { id: 'h2' });
  assert.equal(mismatch.status, 409);
  assert.deepEqual(mismatch.json, { ok: false, message: '这次手动接管已经过期或不是同一个。' });
  assert.equal(existsSync(join(dataDir, 'handoff-control.json')), false);

  const controlFile = join(dataDir, 'handoff-control.json');
  const continued = await post(api, '/handoff/continue', { id: 'h1' });
  assert.equal(continued.status, 200);
  assert.deepEqual(continued.json, { ok: true, action: 'continue', message: '已继续；接下来会做只读校验。' });
  const control = readJsonFile(controlFile);
  assert.deepEqual(Object.keys(control).sort(), ['action', 'at', 'id']);
  assert.equal(control.id, 'h1');
  assert.equal(control.action, 'continue');
  assert.equal(typeof control.at, 'string');
  assert.equal(Number.isFinite(Date.parse(control.at)), true);

  const cancelled = await post(api, '/handoff/cancel', { id: 'h1' });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(cancelled.json, { ok: true, action: 'cancel', message: '已取消这次手动接管。' });
  const afterCancel = readJsonFile(controlFile);
  assert.equal(afterCancel.id, 'h1');
  assert.equal(afterCancel.action, 'cancel');
});

// ---------------- 3) 浏览器来源与只读桥接 ----------------

test('POST /browser/source：system-bridge 需 confirmRisk，bundled 清授权与 tabId，非法 source 400', async (t) => {
  const { api, dataDir } = makeApi(t);
  const prefFile = join(dataDir, 'browser-ui.json');

  const needConfirm = await post(api, '/browser/source', { source: 'system-bridge' });
  assert.equal(needConfirm.status, 409);
  assert.deepEqual(needConfirm.json, {
    ok: false,
    code: 'confirm-required',
    message: '切换到系统默认浏览器（只读桥接）前，需要先确认风险弹窗。',
  });
  assert.equal(existsSync(prefFile), false);
  const notTrue = await post(api, '/browser/source', { source: 'system-bridge', confirmRisk: 'yes' });
  assert.equal(notTrue.status, 409);
  assert.equal(notTrue.json.code, 'confirm-required');

  const bridge = await post(api, '/browser/source', { source: 'system-bridge', confirmRisk: true });
  assert.equal(bridge.status, 200);
  assert.equal(bridge.json.ok, true);
  assert.equal(bridge.json.source, 'system-bridge');
  assert.equal(bridge.json.message, '已切换到系统默认浏览器（只读桥接）：只读、单标签，请在下方选择标签页。');
  const savedBridge = readJsonFile(prefFile);
  assert.equal(savedBridge.source, 'system-bridge');
  assert.equal(typeof savedBridge.bridgeConsent, 'object');
  assert.deepEqual(Object.keys(savedBridge.bridgeConsent).sort(), ['at', 'version']);
  assert.equal(Number.isFinite(Date.parse(savedBridge.bridgeConsent.at)), true);
  assert.equal(savedBridge.bridgeConsent.version, '0.8.0');

  const bundled = await post(api, '/browser/source', { source: 'bundled' });
  assert.equal(bundled.status, 200);
  assert.equal(bundled.json.ok, true);
  assert.equal(bundled.json.source, 'bundled');
  assert.equal(bundled.json.message, '已切回专用浏览器。');
  const savedBundled = readJsonFile(prefFile);
  assert.equal(savedBundled.source, 'bundled');
  assert.equal('bridgeConsent' in savedBundled, false);
  assert.equal(savedBundled.bridge.tabId, '');
  const status = await get(api, '/plugin-status');
  assert.equal(status.status, 200);
  assert.deepEqual(status.json.value.browserSource, {
    source: 'bundled',
    systemFallback: false,
    bridge: { port: 9222, tabId: '' },
    bridgeConsent: null,
  });

  for (const body of [{ source: 'chrome' }, {}, { source: 1 }]) {
    const bad = await post(api, '/browser/source', body);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, message: 'source 只能是 bundled 或 system-bridge。' });
  }
});

test('POST /browser/system-fallback：保存布尔开关、非法值 400，并保留旧的 headed/autoInstall 字段', async (t) => {
  const { api, dataDir } = makeApi(t);
  const prefFile = join(dataDir, 'browser-ui.json');
  writeJsonFile(prefFile, { headed: true, autoInstall: false });

  const on = await post(api, '/browser/system-fallback', { enabled: true });
  assert.equal(on.status, 200);
  assert.equal(on.json.ok, true);
  assert.equal(on.json.systemFallback, true);
  assert.equal(on.json.message, '已开启「临时借用本机 Edge/Chrome（独立 profile）」。');
  assert.deepEqual(readJsonFile(prefFile), { headed: true, autoInstall: false, systemFallback: true });

  const off = await post(api, '/browser/system-fallback', { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.json.systemFallback, false);
  assert.equal(off.json.message, '已关闭「临时借用本机 Edge/Chrome」。');
  assert.deepEqual(readJsonFile(prefFile), { headed: true, autoInstall: false, systemFallback: false });

  for (const body of [{ enabled: 'yes' }, { enabled: 1 }, {}]) {
    const bad = await post(api, '/browser/system-fallback', body);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, message: 'enabled 必须是 true 或 false。' });
  }
  const status = await get(api, '/plugin-status');
  assert.equal(status.status, 200);
  assert.equal(status.json.value.autoInstall, false);
  assert.equal(status.json.value.headedEnabled, true);
  assert.equal(status.json.value.browserSource.systemFallback, false);
});

const PAGES = [
  { id: 't1', type: 'page', title: '登记页', url: 'https://example.test/register' },
  { id: 't2', type: 'page', title: '第二页', url: 'https://example.test/two' },
  { id: 'w1', type: 'service_worker', title: '后台脚本', url: 'https://example.test/sw.js' },
];
/** 起一个 127.0.0.1 临时服务，返回端口；测试结束自动关闭。 */
function listen(t: TestContext, respond: (req: any, res: any) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer(respond);
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      t.after(() => new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }));
      resolve(port);
    });
  });
}
async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test('POST /browser/bridge/tabs：只返回 page 目标并保存端口；非 2xx 与未监听 502 BRIDGE_NOT_READY', async (t) => {
  const { api, dataDir } = makeApi(t);
  const prefFile = join(dataDir, 'browser-ui.json');
  const port = await listen(t, (req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(PAGES));
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  const ok = await post(api, '/browser/bridge/tabs', { port });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, {
    ok: true,
    port,
    tabs: [
      { id: 't1', title: '登记页', url: 'https://example.test/register' },
      { id: 't2', title: '第二页', url: 'https://example.test/two' },
    ],
    selected: '',
  });
  assert.equal(readJsonFile(prefFile).bridge.port, port);

  await post(api, '/browser/bridge/select', { tabId: 't1' });
  const again = await post(api, '/browser/bridge/tabs', { port });
  assert.equal(again.status, 200);
  assert.equal(again.json.selected, 't1');

  const badPort = await listen(t, (req, res) => { res.writeHead(500); res.end('nope'); });
  const notOk = await post(api, '/browser/bridge/tabs', { port: badPort });
  assert.equal(notOk.status, 502);
  assert.equal(notOk.json.ok, false);
  assert.equal(notOk.json.code, 'BRIDGE_NOT_READY');
  assert.equal(notOk.json.message, `连不上本机浏览器的调试端口（127.0.0.1:${badPort}）。请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${badPort}）；插件不会启动或修改你的浏览器。`);

  const deadPort = await closedPort();
  const dead = await post(api, '/browser/bridge/tabs', { port: deadPort });
  assert.equal(dead.status, 502);
  assert.equal(dead.json.ok, false);
  assert.equal(dead.json.code, 'BRIDGE_NOT_READY');
  assert.equal(dead.json.message.includes('连不上本机浏览器的调试端口'), true);
  assert.equal(dead.json.message, `连不上本机浏览器的调试端口（127.0.0.1:${deadPort}）。请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${deadPort}）；插件不会启动或修改你的浏览器。`);
  assert.equal(readJsonFile(prefFile).bridge.port, port);
});

test('POST /browser/bridge/tabs：port 必须是 1 到 65535 的整数', async (t) => {
  const { api, dataDir } = makeApi(t);
  for (const port of [0, 65536, 1.5, '9222', null, -1]) {
    const reply = await post(api, '/browser/bridge/tabs', { port });
    assert.equal(reply.status, 400, `port ${String(port)}`);
    assert.deepEqual(reply.json, { ok: false, message: 'port 应该是 1 到 65535 的整数。' });
  }
  assert.equal(existsSync(join(dataDir, 'browser-ui.json')), false);
});

test('POST /browser/bridge/select 与 disconnect：保存/清空 tabId 且保留 port', async (t) => {
  const { api, dataDir } = makeApi(t);
  const prefFile = join(dataDir, 'browser-ui.json');
  const port = await listen(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('[]');
  });
  const tabs = await post(api, '/browser/bridge/tabs', { port });
  assert.equal(tabs.status, 200);
  assert.deepEqual(tabs.json.tabs, []);

  const selected = await post(api, '/browser/bridge/select', { tabId: 't1' });
  assert.equal(selected.status, 200);
  assert.deepEqual(selected.json, { ok: true, tabId: 't1', message: '已绑定标签页（只读）：t1' });
  assert.deepEqual(readJsonFile(prefFile).bridge, { port, tabId: 't1' });

  for (const body of [{ tabId: '' }, { tabId: '   ' }, { tabId: 5 }, {}]) {
    const bad = await post(api, '/browser/bridge/select', body);
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, message: 'tabId 必须是非空字符串。' });
  }

  const disconnected = await post(api, '/browser/bridge/disconnect', {});
  assert.equal(disconnected.status, 200);
  assert.deepEqual(disconnected.json, { ok: true, tabId: '', message: '已断开只读桥接（保留端口设置）。' });
  assert.deepEqual(readJsonFile(prefFile).bridge, { port, tabId: '' });
});

// ---------------- 4) 冲突检测与 plugin-status 扩展字段 ----------------

test('GET /plugin-status：包含 browserSource、proceduresDrafts 与 handoff', async (t) => {
  const { api, dataDir } = makeApi(t);
  writeJsonFile(join(dataDir, 'browser-ui.json'), {
    source: 'system-bridge',
    systemFallback: true,
    bridge: { port: 9333, tabId: 't1' },
    bridgeConsent: { at: '2026-12-30T00:00:00.000Z', version: '0.8.0' },
  });
  seedProcedure(dataDir, 'web/登记来访', draftProcedure());
  const state = handoffState();
  writeJsonFile(join(dataDir, 'handoff.json'), state);
  const reply = await get(api, '/plugin-status');
  assert.equal(reply.status, 200);
  const value = reply.json.value;
  assert.deepEqual(value.browserSource, {
    source: 'system-bridge',
    systemFallback: true,
    bridge: { port: 9333, tabId: 't1' },
    bridgeConsent: { at: '2026-12-30T00:00:00.000Z', version: '0.8.0' },
  });
  assert.equal(value.proceduresDrafts, 1);
  assert.equal(value.handoff.id, 'h1');
  assert.equal(value.handoff.prompt, '请扫码');
  assert.equal(value.handoff.path, 'web/登记');
  assert.equal(value.handoff.step, 2);
  assert.equal(value.handoff.surface, 'page');
  assert.equal(value.handoff.status, 'waiting');
  assert.ok(value.handoff.remainingSeconds >= 0);
  assert.deepEqual(value.conflicts, []);
});

test('GET /plugin-status conflicts：报告其它电脑操控插件，跳过本插件自身', async (t) => {
  const profileDir = temp(t, 'evocu-v08-conflict-');
  const api = createSettingsApi({ dataDir: temp(t), profileDir });
  writeJsonFile(join(profileDir, 'package.json'), {
    name: 'temp-profile',
    dependencies: { 'dsh-computer-use': '1.0.0' },
    dsh: { profile: { bundles: ['evolution-computer-use-win', 'gui-agent-x'] } },
  });
  writeFileSync(join(profileDir, 'cordis.patch.yml'), [
    'plugins:',
    '  - id: evolution-desktop-mode',
    "    name: 'evolution-computer-use-win/plugin'",
    "  - name: 'other-desktop-use-tool'",
    "  - name: 'filesystem-tool'",
    '',
  ].join('\n'), 'utf8');
  const reply = await get(api, '/plugin-status');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.value.conflicts, [
    { name: 'dsh-computer-use', source: 'dependencies' },
    { name: 'gui-agent-x', source: 'bundles' },
    { name: 'other-desktop-use-tool', source: 'cordis.patch.yml' },
  ]);
  const names = reply.json.value.conflicts.map((item: any) => item.name);
  assert.equal(names.includes('evolution-computer-use-win'), false);
  assert.equal(names.includes('evolution-computer-use-win/plugin'), false);
  assert.equal(names.includes('evolution-desktop-mode'), false);
  assert.equal(names.includes('filesystem-tool'), false);
});

test('GET /plugin-status conflicts：空 profile 目录返回空数组', async (t) => {
  const { api } = makeApi(t);
  const reply = await get(api, '/plugin-status');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.value.conflicts, []);
});

test('POST /conflicts/disable-self：把 desktopMode 写成 off 并提示重启 DSH', async (t) => {
  const { api, dataDir } = makeApi(t);
  const reply = await post(api, '/conflicts/disable-self', {});
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, true);
  assert.equal(reply.json.message, '已停用本插件（桌面模式写为 off）。请在 DSH 插件页停用其他电脑操控插件，然后重启 DSH。');
  assert.deepEqual(readJsonFile(join(dataDir, 'desktop-mode.json')), { desktopMode: 'off' });
  assert.equal(api.currentMode(), 'off');
});
