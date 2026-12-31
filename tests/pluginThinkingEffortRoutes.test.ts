// tests/pluginThinkingEffortRoutes.test.ts
// v0.9：thinking-effort.json 读写、GET/POST /thinking-effort、/plugin-status.thinkingEffort、
// 以及与 appearance.json / app-policies.json / browser-ui.json 互不影响的字段保留回归。
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';
// @ts-expect-error -- plugin/lib/settings.js is ESM JavaScript without type declarations
import { readThinkingEffortFile, thinkingEffortPath, writeThinkingEffortFile } from '../plugin/lib/settings.js';
import * as engine from '../src/core/thinking-effort.ts';

function temp(t: TestContext, prefix = 'evocu-thinking-'): string {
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
type CallOptions = { method: string; url?: string; headers?: Record<string, string>; body?: unknown; rawBody?: string };
/** 假 req（EventEmitter）/ res：微任务先挂监听，setImmediate 再推请求体。 */
function call(handler: (req: any, res: any) => void, opts: CallOptions): Promise<Reply> {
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
      if (opts.rawBody !== undefined) req.emit('data', Buffer.from(opts.rawBody, 'utf8'));
      else if (opts.body !== undefined) req.emit('data', Buffer.from(JSON.stringify(opts.body)));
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
function get(api: any, path: string, opts: { headers?: Record<string, string> } = {}): Promise<Reply> {
  return call(route(api, path), { method: 'GET', headers: opts.headers ?? SAME_ORIGIN });
}
function post(api: any, path: string, body: unknown, opts: { headers?: Record<string, string> } = {}): Promise<Reply> {
  return call(route(api, path), { method: 'POST', headers: opts.headers ?? SAME_ORIGIN, body });
}

/** 建一套隔离的 API：dataDir / profileDir 都是临时目录；默认注入真实纯函数引擎（不依赖 lib 构建产物）。 */
function makeApi(t: TestContext, options: Record<string, unknown> = {}) {
  const dataDir = temp(t);
  const profileDir = temp(t, 'evocu-thinking-profile-');
  const { thinkingEffort, ...rest } = options as { thinkingEffort?: unknown };
  const api = createSettingsApi({
    dataDir,
    profileDir,
    thinkingEffort: thinkingEffort === undefined ? { engine } : thinkingEffort,
    ...rest,
  });
  return { api, dataDir, profileDir };
}

function withEnv(t: TestContext, patch: Record<string, string | undefined>): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key];
    if (patch[key] === undefined) delete process.env[key];
    else process.env[key] = patch[key];
  }
  t.after(() => {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

const ALL_TRIGGERS_ON = {
  l3_foreground: true,
  procedure_repair: true,
  last_step_failed: true,
  stagnant_screen: true,
  outward_action: true,
  tainted_session: true,
  handoff_resume: true,
  pixel_guess: true,
};

const DEFAULT_CONFIG = {
  allowedEfforts: [],
  allowUnsupportedEfforts: false,
  autoSwitch: true,
  fastEffort: null,
  elevatedEffort: null,
  downshiftAfterSteadySteps: 2,
  upshiftCooldownSteps: 3,
  maxOtherLaneDeltaTokens: 60000,
  triggers: ALL_TRIGGERS_ON,
  allowSubagentOverride: true,
};

const STANDARD_LADDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function seedThinking(dataDir: string, value: unknown): string {
  const file = thinkingEffortPath(dataDir);
  writeJsonFile(file, value);
  return file;
}

// ---------------- 1) settings.js 文件读写 ----------------

test('settings.js：thinkingEffortPath 指向 dataDir/thinking-effort.json，读写只碰自己的文件', (t) => {
  const dataDir = temp(t);
  assert.equal(thinkingEffortPath(dataDir), join(dataDir, 'thinking-effort.json'));
  assert.deepEqual(readThinkingEffortFile(dataDir), {}, '文件不存在返回空对象');

  writeThinkingEffortFile(dataDir, { allowedEfforts: ['low', 'high'], fastEffort: 'low' });
  const file = join(dataDir, 'thinking-effort.json');
  assert.deepEqual(readJsonFile(file), { thinkingEffort: { allowedEfforts: ['low', 'high'], fastEffort: 'low' } });
  assert.deepEqual(readThinkingEffortFile(dataDir), { thinkingEffort: { allowedEfforts: ['low', 'high'], fastEffort: 'low' } });
  assert.deepEqual(readdirSync(dataDir).sort(), ['thinking-effort.json'], '没有 .tmp 残留，也没写别的文件');
});

test('settings.js：损坏/非对象/缺 thinkingEffort 的文件一律返回 {} 不抛', (t) => {
  const dataDir = temp(t);
  const file = join(dataDir, 'thinking-effort.json');
  writeFileSync(file, 'not json {{{', 'utf8');
  assert.deepEqual(readThinkingEffortFile(dataDir), {});
  writeFileSync(file, JSON.stringify({ thinkingEffort: ['low'] }), 'utf8');
  assert.deepEqual(readThinkingEffortFile(dataDir), {});
  writeFileSync(file, JSON.stringify([1, 2, 3]), 'utf8');
  assert.deepEqual(readThinkingEffortFile(dataDir), {});
  writeFileSync(file, JSON.stringify({ other: true }), 'utf8');
  assert.deepEqual(readThinkingEffortFile(dataDir), {});
});

// ---------------- 2) GET /thinking-effort ----------------

test('GET /thinking-effort：文件不存在 → 默认 allowedEfforts: []、8 触发器 true、2/3/60000，字段齐全且不写文件', async (t) => {
  const { api, dataDir } = makeApi(t);
  const reply = await get(api, '/thinking-effort');
  assert.equal(reply.status, 200);
  assert.deepEqual(Object.keys(reply.json), [
    'ok', 'value', 'status', 'model', 'effectiveEfforts', 'roles', 'ladder', 'presets', 'tiers', 'configSource',
  ]);
  assert.equal(reply.json.ok, true);
  assert.deepEqual(reply.json.value, DEFAULT_CONFIG);
  assert.equal(reply.json.status, null);
  assert.equal(reply.json.model, null);
  assert.deepEqual(reply.json.effectiveEfforts, []);
  assert.deepEqual(reply.json.roles, { fastEffort: null, elevatedEffort: null });
  assert.deepEqual(reply.json.ladder, STANDARD_LADDER);
  assert.deepEqual(reply.json.configSource, 'file');

  assert.equal(reply.json.presets.length, 5);
  assert.deepEqual(reply.json.presets[0], { id: 'dual', label: '推荐双车道 (low + high)', allowedEfforts: ['low', 'high'] });
  assert.deepEqual(reply.json.presets.map((p: any) => p.id), ['dual', 'fast-dual', 'triple', 'all', 'none']);
  assert.deepEqual(reply.json.presets[4], { id: 'none', label: '清空 (跟随宿主)', allowedEfforts: [] });

  assert.equal(reply.json.tiers.length, 7);
  assert.deepEqual(reply.json.tiers.map((tier: any) => tier.id), STANDARD_LADDER);
  assert.deepEqual(reply.json.tiers[0], { id: 'off', label: 'Off', cn: '关闭', desc: '不启用思考，延迟与成本最低。', color: '#94a3b8' });
  assert.deepEqual(reply.json.tiers, engine.THINKING_TIERS);

  assert.equal(existsSync(join(dataDir, 'thinking-effort.json')), false, 'GET 不写文件');
  assert.equal(existsSync(join(dataDir, 'appearance.json')), false);
  assert.equal(existsSync(join(dataDir, 'app-policies.json')), false);
});

test('GET /thinking-effort：宿主 activeModel 过滤有效池、校正角色、ladder 带模型声明的额外档位', async (t) => {
  const activeModel = {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'ultra', name: 'Ultra' }],
    defaultEffort: 'high',
    currentEffort: 'low',
  };
  const hostStatus = { allowedEfforts: ['high', 'low', 'ultra', 'max'], lane: 'multi', hostSupported: true, activeModel, configSource: 'file' };
  const { api, dataDir } = makeApi(t, { thinkingEffort: { engine, status: () => hostStatus } });
  seedThinking(dataDir, {
    thinkingEffort: {
      allowedEfforts: ['high', 'low', 'ultra', 'max'],
      fastEffort: 'high',
      elevatedEffort: 'max',
      allowUnsupportedEfforts: false,
      triggers: { last_step_failed: false, outward_action: false },
    },
  });
  const reply = await get(api, '/thinking-effort');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.status, hostStatus, 'status 原样透传宿主状态');
  assert.deepEqual(reply.json.model, activeModel);
  assert.deepEqual(reply.json.value.allowedEfforts, ['high', 'low', 'ultra', 'max']);
  assert.deepEqual(reply.json.effectiveEfforts, ['low', 'high', 'ultra'], '未声明且未允许强行点亮的 max 被过滤，按档位升序');
  assert.deepEqual(reply.json.roles, { fastEffort: 'high', elevatedEffort: 'ultra' }, '高档 max 不在有效池 → 取最高有效档 ultra');
  assert.deepEqual(reply.json.ladder, [...STANDARD_LADDER, 'ultra'], '模型额外档位 ultra 追加在标准 7 档之后');
  assert.deepEqual(reply.json.value.triggers, { ...ALL_TRIGGERS_ON, last_step_failed: false, outward_action: false });
  assert.equal(reply.json.configSource, 'file');
});

test('GET /thinking-effort：allowUnsupportedEfforts=true 时未声明档位保留在有效池，单档角色锁定', async (t) => {
  const activeModel = { provider: 'p', model: 'm', efforts: [{ id: 'low' }] };
  const hostStatus = { activeModel, configSource: 'file' };
  const { api, dataDir } = makeApi(t, { thinkingEffort: { engine, status: () => hostStatus } });
  seedThinking(dataDir, { thinkingEffort: { allowedEfforts: ['low', 'max'], allowUnsupportedEfforts: true } });
  const reply = await get(api, '/thinking-effort');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.effectiveEfforts, ['low', 'max']);
  assert.deepEqual(reply.json.roles, { fastEffort: 'low', elevatedEffort: 'max' });
  assert.deepEqual(reply.json.ladder, STANDARD_LADDER, '模型没声明额外档位时 ladder 就是标准 7 档');

  const { api: api2, dataDir: dir2 } = makeApi(t, { thinkingEffort: { engine, status: () => ({ activeModel: { provider: 'p', model: 'm', efforts: [{ id: 'low' }, { id: 'high' }] } }) } });
  seedThinking(dir2, { thinkingEffort: { allowedEfforts: ['low'] } });
  const single = await get(api2, '/thinking-effort');
  assert.deepEqual(single.json.effectiveEfforts, ['low']);
  assert.deepEqual(single.json.roles, { fastEffort: 'low', elevatedEffort: 'low' }, '单档：快档=高档=锁定');
});

test('GET /thinking-effort：EVOCU_THINKING_MODE/ALLOWED 有效时 configSource 为 env 且覆盖 allowedEfforts', async (t) => {
  withEnv(t, { EVOCU_THINKING_MODE: 'adaptive', EVOCU_THINKING_ALLOWED: undefined });
  const { api, dataDir } = makeApi(t);
  seedThinking(dataDir, { thinkingEffort: { allowedEfforts: ['medium'] } });
  const reply = await get(api, '/thinking-effort');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.value.allowedEfforts, ['low', 'high'], 'EVOCU_THINKING_MODE=adaptive → low+high');
  assert.equal(reply.json.configSource, 'env');

  withEnv(t, { EVOCU_THINKING_MODE: undefined, EVOCU_THINKING_ALLOWED: 'xhigh, LOW' });
  const { api: api2, dataDir: dir2 } = makeApi(t);
  const reply2 = await get(api2, '/thinking-effort');
  assert.deepEqual(reply2.json.value.allowedEfforts, ['xhigh', 'low'], 'EVOCU_THINKING_ALLOWED 原序保留');
  assert.equal(reply2.json.configSource, 'env');
});

test('GET /thinking-effort：env 无效值不改变 configSource，宿主 status.configSource 优先于 env', async (t) => {
  withEnv(t, { EVOCU_THINKING_MODE: 'bogus', EVOCU_THINKING_ALLOWED: 'BAD!,??' });
  const { api } = makeApi(t);
  const reply = await get(api, '/thinking-effort');
  assert.equal(reply.json.configSource, 'file', '无效 env 不算覆盖');
  assert.deepEqual(reply.json.value.allowedEfforts, []);

  withEnv(t, { EVOCU_THINKING_MODE: 'adaptive' });
  const hostStatus = { activeModel: { provider: 'p', model: 'm', efforts: [{ id: 'low' }, { id: 'high' }] }, configSource: 'file' };
  const { api: api2 } = makeApi(t, { thinkingEffort: { engine, status: () => hostStatus } });
  const reply2 = await get(api2, '/thinking-effort');
  assert.equal(reply2.json.configSource, 'file', '宿主 status.configSource 优先');
});

test('GET /thinking-effort：宿主 status 抛异常时当 null，不阻断 GET', async (t) => {
  const { api } = makeApi(t, { thinkingEffort: { engine, status: () => { throw new Error('boom'); } } });
  const reply = await get(api, '/thinking-effort');
  assert.equal(reply.status, 200);
  assert.equal(reply.json.status, null);
  assert.equal(reply.json.model, null);
  assert.deepEqual(reply.json.value, DEFAULT_CONFIG);
});

// ---------------- 3) POST /thinking-effort ----------------

test('POST /thinking-effort：部分更新合并当前配置、triggers 逐键合并、未知顶层键忽略、原子写无 tmp 残留', async (t) => {
  const { api, dataDir } = makeApi(t);
  const file = seedThinking(dataDir, {
    thinkingEffort: {
      allowedEfforts: ['low', 'high'],
      fastEffort: 'low',
      elevatedEffort: 'high',
      downshiftAfterSteadySteps: 4,
      triggers: { last_step_failed: false, outward_action: false },
    },
  });
  const reply = await post(api, '/thinking-effort', {
    thinkingEffort: {
      allowedEfforts: ['low', 'medium', 'high'],
      upshiftCooldownSteps: 5,
      triggers: { stagnant_screen: false },
      unknownTop: 123,
    },
  });
  assert.equal(reply.status, 200);
  assert.deepEqual(Object.keys(reply.json), ['ok', 'value', 'status', 'message']);
  assert.equal(reply.json.ok, true);
  assert.equal(reply.json.message, '已保存思考强度设置。');
  assert.equal(reply.json.status, null);
  const value = reply.json.value;
  assert.deepEqual(value.allowedEfforts, ['low', 'medium', 'high']);
  assert.equal(value.fastEffort, 'low', '当前快档仍在池中 → 保留');
  assert.equal(value.elevatedEffort, 'high', '当前高档仍在池中 → 保留');
  assert.equal(value.downshiftAfterSteadySteps, 4, '未提交字段沿用当前文件值');
  assert.equal(value.upshiftCooldownSteps, 5);
  assert.equal(value.maxOtherLaneDeltaTokens, 60000);
  assert.equal(value.allowUnsupportedEfforts, false);
  assert.equal(value.autoSwitch, true);
  assert.equal(value.allowSubagentOverride, true);
  assert.deepEqual(value.triggers, { ...ALL_TRIGGERS_ON, last_step_failed: false, outward_action: false, stagnant_screen: false });
  assert.equal('unknownTop' in value, false);

  const onDisk = readJsonFile(file);
  assert.deepEqual(onDisk, { thinkingEffort: value }, '落盘内容与响应一致');
  assert.deepEqual(readdirSync(dataDir).sort(), ['thinking-effort.json'], '原子写没有 .tmp 残留');
});

test('POST /thinking-effort：角色自动校正（快档→最低有效档、高档→最高有效档、单档锁定）', async (t) => {
  const { api, dataDir } = makeApi(t);
  const reply = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['max', 'low', 'medium'] } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.value.fastEffort, 'low');
  assert.equal(reply.json.value.elevatedEffort, 'max');
  assert.deepEqual(reply.json.value.triggers, ALL_TRIGGERS_ON, '未提交 triggers 时沿用默认全开');
  assert.deepEqual(readJsonFile(thinkingEffortPath(dataDir)).thinkingEffort, reply.json.value);

  const { api: api2 } = makeApi(t);
  const single = await post(api2, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['medium'] } });
  assert.equal(single.status, 200);
  assert.equal(single.json.value.fastEffort, 'medium');
  assert.equal(single.json.value.elevatedEffort, 'medium');

  const { api: api3 } = makeApi(t);
  const cleared = await post(api3, '/thinking-effort', { thinkingEffort: { allowedEfforts: [] } });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.value.fastEffort, null);
  assert.equal(cleared.json.value.elevatedEffort, null);
  assert.deepEqual(cleared.json.value.allowedEfforts, []);
});

test('POST /thinking-effort：非法档位 id / 数值范围 / 角色不在池 / 未知触发器 / 错类型 → 400 精确中文 message 且不写文件', async (t) => {
  const { api, dataDir } = makeApi(t);
  const file = thinkingEffortPath(dataDir);
  const cases: Array<{ label: string; thinkingEffort: unknown; message: string }> = [
    { label: '非法档位 id', thinkingEffort: { allowedEfforts: ['High'] }, message: 'allowedEfforts 含非法档位 id：High' },
    { label: 'allowedEfforts 错类型', thinkingEffort: { allowedEfforts: 'low' }, message: 'allowedEfforts 必须是字符串数组' },
    { label: 'allowedEfforts 含非字符串', thinkingEffort: { allowedEfforts: ['low', 3] }, message: 'allowedEfforts 必须是字符串数组' },
    { label: '快档不在池', thinkingEffort: { allowedEfforts: ['low'], fastEffort: 'high' }, message: '快档必须是空或 allowedEfforts 中的档位' },
    { label: '高档不在池', thinkingEffort: { elevatedEffort: 'low' }, message: '高档必须是空或 allowedEfforts 中的档位' },
    { label: 'downshift 范围', thinkingEffort: { downshiftAfterSteadySteps: 6 }, message: 'downshiftAfterSteadySteps 必须是 1–5 的整数' },
    { label: 'downshift 错类型', thinkingEffort: { downshiftAfterSteadySteps: '2' }, message: 'downshiftAfterSteadySteps 必须是 1–5 的整数' },
    { label: 'upshift 范围', thinkingEffort: { upshiftCooldownSteps: 0 }, message: 'upshiftCooldownSteps 必须是 1–6 的整数' },
    { label: 'maxOtherLane 范围', thinkingEffort: { maxOtherLaneDeltaTokens: 4999 }, message: 'maxOtherLaneDeltaTokens 必须是 5000–200000 的整数' },
    { label: 'maxOtherLane 上界', thinkingEffort: { maxOtherLaneDeltaTokens: 200001 }, message: 'maxOtherLaneDeltaTokens 必须是 5000–200000 的整数' },
    { label: '未知触发器', thinkingEffort: { triggers: { nope: true } }, message: '未知触发器：nope' },
    { label: '触发器值错类型', thinkingEffort: { triggers: { last_step_failed: 'yes' } }, message: '触发器 last_step_failed 必须是布尔值' },
    { label: 'triggers 错类型', thinkingEffort: { triggers: 'all' }, message: 'triggers 必须是对象' },
    { label: 'autoSwitch 错类型', thinkingEffort: { autoSwitch: 'true' }, message: 'autoSwitch 必须是布尔值' },
    { label: 'allowUnsupportedEfforts 错类型', thinkingEffort: { allowUnsupportedEfforts: 1 }, message: 'allowUnsupportedEfforts 必须是布尔值' },
    { label: 'allowSubagentOverride 错类型', thinkingEffort: { allowSubagentOverride: 'yes' }, message: 'allowSubagentOverride 必须是布尔值' },
  ];
  for (const item of cases) {
    const reply = await post(api, '/thinking-effort', { thinkingEffort: item.thinkingEffort });
    assert.equal(reply.status, 400, item.label);
    assert.equal(reply.json.ok, false, item.label);
    assert.equal(reply.json.message, item.message, item.label);
    assert.equal(existsSync(file), false, `${item.label}：校验失败不写文件`);
  }
});

test('POST /thinking-effort：请求体缺 thinkingEffort 对象 400、非法 JSON 400、非 GET/POST 405', async (t) => {
  const { api, dataDir } = makeApi(t);
  for (const body of [{}, { thinkingEffort: null }, { thinkingEffort: [] }, { thinkingEffort: 'low' }, [1, 2], 'low']) {
    const reply = await post(api, '/thinking-effort', body);
    assert.equal(reply.status, 400);
    assert.deepEqual(reply.json, { ok: false, message: '请求体缺失 thinkingEffort 对象' });
  }
  const bad = await call(route(api, '/thinking-effort'), { method: 'POST', headers: SAME_ORIGIN, rawBody: '{not json' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { ok: false, message: '请求体不是合法 JSON' });
  const wrongMethod = await call(route(api, '/thinking-effort'), { method: 'DELETE', headers: SAME_ORIGIN });
  assert.equal(wrongMethod.status, 405);
  assert.deepEqual(wrongMethod.json, { ok: false, message: 'method not allowed' });
  assert.equal(existsSync(thinkingEffortPath(dataDir)), false, '失败的请求不写文件');
});

test('POST /thinking-effort：跨站写请求被 403 拒绝，文件不落盘', async (t) => {
  const { api, dataDir } = makeApi(t);
  const reply = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['low'] } }, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(reply.status, 403);
  assert.deepEqual(reply.json, { ok: false, message: '拒绝跨站请求' });
  assert.equal(existsSync(thinkingEffortPath(dataDir)), false);
});

test('POST /thinking-effort：通知宿主 setConfig 并返回其后的宿主 status；setConfig 抛错被吞掉', async (t) => {
  const calls: unknown[] = [];
  let hostStatus: Record<string, unknown> = { hostSupported: true, lane: 'follow-host', lastDecision: null, configSource: 'file', activeModel: null };
  let shouldThrow = false;
  const { api, dataDir } = makeApi(t, {
    thinkingEffort: {
      engine,
      status: () => hostStatus,
      setConfig: (next: unknown) => {
        if (shouldThrow) throw new Error('host boom');
        calls.push(next);
        hostStatus = { ...hostStatus, lane: 'dual', lastDecision: { lane: 'fast', effort: 'low', reason: 'steady_downshift', at: '2026-12-31T00:00:00.000Z' } };
      },
    },
  });
  const reply = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['low', 'high'] } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.message, '已保存思考强度设置。');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], reply.json.value, 'setConfig 收到规范化后的完整配置');
  assert.deepEqual(reply.json.status, hostStatus, '返回 setConfig 之后重新取的宿主 status');
  assert.equal(reply.json.status.lane, 'dual');
  assert.deepEqual(readJsonFile(thinkingEffortPath(dataDir)), { thinkingEffort: reply.json.value });

  shouldThrow = true;
  const reply2 = await post(api, '/thinking-effort', { thinkingEffort: { upshiftCooldownSteps: 4 } });
  assert.equal(reply2.status, 200, '宿主 setConfig 抛错不影响已保存配置');
  assert.equal(reply2.json.value.upshiftCooldownSteps, 4);
  assert.equal(readJsonFile(thinkingEffortPath(dataDir)).thinkingEffort.upshiftCooldownSteps, 4);
});

test('POST /thinking-effort：写文件失败回 500 且不报成功', async (t) => {
  const originalError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalError; });
  const { api, dataDir } = makeApi(t);
  mkdirSync(join(dataDir, 'thinking-effort.json'), { recursive: true }); // 目标路径被目录占住 → rename 失败
  const reply = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['low'] } });
  assert.equal(reply.status, 500);
  assert.equal(reply.json.ok, false);
  assert.match(reply.json.message, /^保存思考强度设置失败：/);
  assert.deepEqual(readdirSync(dataDir).filter((name: string) => name.endsWith('.tmp')), [], '失败后临时文件被清理');
});

test('POST /thinking-effort：损坏的 thinking-effort.json 回退默认后能保存覆盖，GET 也跟着恢复', async (t) => {
  const { api, dataDir } = makeApi(t);
  const file = thinkingEffortPath(dataDir);
  writeFileSync(file, 'not json {{{', 'utf8');
  const broken = await get(api, '/thinking-effort');
  assert.equal(broken.status, 200);
  assert.deepEqual(broken.json.value, DEFAULT_CONFIG);

  const saved = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['low', 'high'] } });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.value.allowedEfforts, ['low', 'high']);
  assert.deepEqual(readJsonFile(file), { thinkingEffort: saved.json.value });
  const again = await get(api, '/thinking-effort');
  assert.deepEqual(again.json.value, saved.json.value);
});

test('POST 全量配置往返：GET 拿到的配置原样 POST 回去，值与文件一致', async (t) => {
  const { api, dataDir } = makeApi(t);
  const before = await get(api, '/thinking-effort');
  const payload = {
    ...before.json.value,
    allowedEfforts: ['low', 'high'],
    fastEffort: 'low',
    elevatedEffort: 'high',
    autoSwitch: false,
    allowUnsupportedEfforts: true,
    maxOtherLaneDeltaTokens: 24000,
    triggers: { ...ALL_TRIGGERS_ON, pixel_guess: false },
  };
  const saved = await post(api, '/thinking-effort', { thinkingEffort: payload });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.json.value, payload);
  const after = await get(api, '/thinking-effort');
  assert.deepEqual(after.json.value, payload);
  assert.deepEqual(readJsonFile(thinkingEffortPath(dataDir)), { thinkingEffort: payload });
});

// ---------------- 4) engine 缺失 ----------------

test('引擎缺失：GET/POST /thinking-effort 返回 500 精确文案，/plugin-status.thinkingEffort 给安全默认值', async (t) => {
  withEnv(t, { EVOCU_THINKING_MODE: undefined, EVOCU_THINKING_ALLOWED: undefined });
  const { api, dataDir } = makeApi(t, { thinkingEffort: { engine: null } });
  const missing = { ok: false, message: '缺少 lib/core/thinking-effort.js，请先运行 npm run build。' };
  const got = await get(api, '/thinking-effort');
  assert.equal(got.status, 500);
  assert.deepEqual(got.json, missing);
  const saved = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['low'] } });
  assert.equal(saved.status, 500);
  assert.deepEqual(saved.json, missing);
  assert.equal(existsSync(thinkingEffortPath(dataDir)), false, '引擎缺失时不写文件');

  const status = await get(api, '/plugin-status');
  assert.equal(status.status, 200);
  assert.deepEqual(status.json.value.thinkingEffort, {
    allowedEfforts: [],
    effectiveEfforts: [],
    allowUnsupportedEfforts: false,
    autoSwitch: true,
    fastEffort: null,
    elevatedEffort: null,
    hysteresis: { downshiftAfterSteadySteps: 2, upshiftCooldownSteps: 3, maxOtherLaneDeltaTokens: 60000 },
    triggers: ALL_TRIGGERS_ON,
    lane: 'follow-host',
    hostSupported: false,
    activeModelSupportsEffort: null,
    fallbackReason: 'plugin_lib_missing',
    activeModel: null,
    lastDecision: null,
    configSource: 'file',
  });
});

// ---------------- 5) /plugin-status.thinkingEffort ----------------

test('GET /plugin-status：只新增 thinkingEffort 字段且放在末尾，其它字段顺序不变', async (t) => {
  const { api } = makeApi(t);
  const reply = await get(api, '/plugin-status');
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, true);
  assert.deepEqual(Object.keys(reply.json.value), [
    'ok', 'checkedAt', 'verifyHashes', 'browser', 'browserInstall', 'autoInstall', 'browserSource',
    'proceduresDrafts', 'handoff', 'conflicts', 'headedBrowser', 'headedEnabled', 'checks',
    'lastSelftest', 'canInstallBrowser', 'canInstallHeaded', 'thinkingEffort',
  ]);
  assert.deepEqual(reply.json.value.thinkingEffort, {
    allowedEfforts: [],
    effectiveEfforts: [],
    allowUnsupportedEfforts: false,
    autoSwitch: true,
    fastEffort: null,
    elevatedEffort: null,
    hysteresis: { downshiftAfterSteadySteps: 2, upshiftCooldownSteps: 3, maxOtherLaneDeltaTokens: 60000 },
    triggers: ALL_TRIGGERS_ON,
    lane: 'follow-host',
    hostSupported: false,
    activeModelSupportsEffort: null,
    fallbackReason: null,
    activeModel: null,
    lastDecision: null,
    configSource: 'file',
  });
});

test('GET /plugin-status.thinkingEffort：无宿主模块时回退只读文件（配置/滞回/触发器/环境变量）', async (t) => {
  withEnv(t, { EVOCU_THINKING_MODE: undefined, EVOCU_THINKING_ALLOWED: undefined });
  const { api, dataDir } = makeApi(t);
  seedThinking(dataDir, {
    thinkingEffort: {
      allowedEfforts: ['low', 'high'],
      fastEffort: 'low',
      elevatedEffort: 'high',
      downshiftAfterSteadySteps: 4,
      upshiftCooldownSteps: 5,
      maxOtherLaneDeltaTokens: 22000,
      autoSwitch: false,
      allowUnsupportedEfforts: true,
      triggers: { tainted_session: false, pixel_guess: false },
    },
  });
  const reply = await get(api, '/plugin-status');
  assert.equal(reply.status, 200);
  const info = reply.json.value.thinkingEffort;
  assert.deepEqual(info.allowedEfforts, ['low', 'high']);
  assert.deepEqual(info.effectiveEfforts, [], '没有宿主 activeModel，无法声明确认 → 有效池为空');
  assert.equal(info.allowUnsupportedEfforts, true);
  assert.equal(info.autoSwitch, false);
  assert.equal(info.fastEffort, null);
  assert.equal(info.elevatedEffort, null);
  assert.deepEqual(info.hysteresis, { downshiftAfterSteadySteps: 4, upshiftCooldownSteps: 5, maxOtherLaneDeltaTokens: 22000 });
  assert.deepEqual(info.triggers, { ...ALL_TRIGGERS_ON, tainted_session: false, pixel_guess: false });
  assert.equal(info.lane, 'unsupported');
  assert.equal(info.hostSupported, false);
  assert.equal(info.activeModelSupportsEffort, null);
  assert.equal(info.fallbackReason, null);
  assert.equal(info.activeModel, null);
  assert.equal(info.lastDecision, null);
  assert.equal(info.configSource, 'file');

  withEnv(t, { EVOCU_THINKING_MODE: 'fast' });
  const envReply = await get(api, '/plugin-status');
  assert.deepEqual(envReply.json.value.thinkingEffort.allowedEfforts, ['minimal', 'high']);
  assert.equal(envReply.json.value.thinkingEffort.configSource, 'env');
});

test('GET /plugin-status.thinkingEffort：宿主 status() 优先，抛错时回退只读文件', async (t) => {
  const hostStatus = {
    allowedEfforts: ['low', 'high'],
    effectiveEfforts: ['low', 'high'],
    allowUnsupportedEfforts: false,
    autoSwitch: true,
    fastEffort: 'low',
    elevatedEffort: 'high',
    hysteresis: { downshiftAfterSteadySteps: 2, upshiftCooldownSteps: 3, maxOtherLaneDeltaTokens: 60000 },
    triggers: ALL_TRIGGERS_ON,
    lane: 'dual',
    hostSupported: true,
    activeModelSupportsEffort: true,
    fallbackReason: null,
    activeModel: { provider: 'deepseek-official', model: 'deepseek-flash', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high', currentEffort: 'low' },
    lastDecision: { lane: 'elevated', effort: 'high', reason: 'trigger_last_step_failed', at: '2026-12-31T00:00:00.000Z', mappedFrom: 'xhigh' },
    configSource: 'file',
  };
  const { api } = makeApi(t, { thinkingEffort: { engine, status: () => hostStatus } });
  const reply = await get(api, '/plugin-status');
  assert.deepEqual(reply.json.value.thinkingEffort, hostStatus, '宿主真实状态原样透传');

  const { api: api2, dataDir: dir2 } = makeApi(t, { thinkingEffort: { engine, status: () => { throw new Error('status broke'); } } });
  seedThinking(dir2, { thinkingEffort: { allowedEfforts: ['low'] } });
  const fallback = await get(api2, '/plugin-status');
  assert.equal(fallback.status, 200);
  assert.equal(fallback.json.value.thinkingEffort.hostSupported, false);
  assert.deepEqual(fallback.json.value.thinkingEffort.allowedEfforts, ['low']);
  assert.equal(fallback.json.value.thinkingEffort.configSource, 'file');
});

// ---------------- 6) 字段保留回归（与既有设置文件互不影响） ----------------

test('字段保留①：预置 appearance.json（含 pip）与 app-policies.json（含 maxMode）→ POST /thinking-effort → 两文件字节完全不变', async (t) => {
  const { api, dataDir } = makeApi(t);
  const appearanceFile = join(dataDir, 'appearance.json');
  const policiesFile = join(dataDir, 'app-policies.json');
  writeJsonFile(appearanceFile, {
    version: 1,
    pip: { enabled: true, width: 320, height: 200, opacity: 80, position: 'top-left' },
    banner: { text: '自定义横幅' },
  });
  writeJsonFile(policiesFile, {
    version: 1,
    apps: [{ match: 'exe:game.exe', label: '游戏', mode: 'session', maxMode: 'foreground' }],
  });
  const appearanceBefore = readFileSync(appearanceFile);
  const policiesBefore = readFileSync(policiesFile);

  const saved = await post(api, '/thinking-effort', {
    thinkingEffort: { allowedEfforts: ['low', 'high'], fastEffort: 'low', elevatedEffort: 'high' },
  });
  assert.equal(saved.status, 200);
  assert.equal(readFileSync(appearanceFile).equals(appearanceBefore), true, 'appearance.json 字节不变');
  assert.equal(readFileSync(policiesFile).equals(policiesBefore), true, 'app-policies.json 字节不变');
  assert.equal(existsSync(join(dataDir, 'browser-ui.json')), false, '没有多写 browser-ui.json');
  assert.equal(existsSync(join(dataDir, 'thinking-effort.json')), true);

  const appearance = await get(api, '/appearance');
  assert.deepEqual(appearance.json.value.pip, { enabled: true, width: 320, height: 200, opacity: 80, position: 'top-left' });
  assert.equal(appearance.json.value.banner.text, '自定义横幅');
  const policies = await get(api, '/policies');
  assert.deepEqual(policies.json.value.apps[0], { match: 'exe:game.exe', label: '游戏', mode: 'session', maxMode: 'foreground' });
});

test('字段保留②：预置 thinking-effort.json → POST /appearance、/policies、/browser/* → thinking-effort.json 字节不变', async (t) => {
  const { api, dataDir } = makeApi(t);
  const thinkingFile = seedThinking(dataDir, {
    thinkingEffort: {
      allowedEfforts: ['low', 'high'],
      fastEffort: 'low',
      elevatedEffort: 'high',
      triggers: { l3_foreground: false },
    },
  });
  const thinkingBefore = readFileSync(thinkingFile);

  const appearance = await post(api, '/appearance', { pip: { enabled: true, width: 300, height: 180, opacity: 90, position: 'top-right' } });
  assert.equal(appearance.status, 200);
  const policies = await post(api, '/policies', { version: 1, apps: [{ match: 'exe:game.exe', mode: 'session', maxMode: 'foreground' }] });
  assert.equal(policies.status, 200);
  const fallback = await post(api, '/browser/system-fallback', { enabled: true });
  assert.equal(fallback.status, 200);
  assert.equal(existsSync(join(dataDir, 'browser-ui.json')), true, 'browser-ui.json 写在自己的文件里');

  assert.equal(readFileSync(thinkingFile).equals(thinkingBefore), true, 'thinking-effort.json 字节不变');
  const got = await get(api, '/thinking-effort');
  assert.deepEqual(got.json.value.allowedEfforts, ['low', 'high']);
  assert.equal(got.json.value.fastEffort, 'low');
  assert.equal(got.json.value.elevatedEffort, 'high');
  assert.deepEqual(got.json.value.triggers, { ...ALL_TRIGGERS_ON, l3_foreground: false });
});

test('字段保留③：pip / maxMode / thinkingEffort 同时在，连续保存各设置后全部往返不丢键', async (t) => {
  const { api, dataDir } = makeApi(t);
  const appearanceFile = join(dataDir, 'appearance.json');
  const policiesFile = join(dataDir, 'app-policies.json');
  writeJsonFile(appearanceFile, { version: 1, pip: { enabled: true, width: 360, height: 220, opacity: 70, position: 'bottom-left' } });
  writeJsonFile(policiesFile, { version: 1, apps: [{ match: 'exe:game.exe', label: '游戏', mode: 'session', maxMode: 'background' }] });
  seedThinking(dataDir, { thinkingEffort: { allowedEfforts: ['low', 'high'], fastEffort: 'low', elevatedEffort: 'high' } });

  const savedThinking = await post(api, '/thinking-effort', { thinkingEffort: { maxOtherLaneDeltaTokens: 20000, triggers: { pixel_guess: false } } });
  assert.equal(savedThinking.status, 200);
  assert.equal(savedThinking.json.value.maxOtherLaneDeltaTokens, 20000);
  assert.equal(savedThinking.json.value.fastEffort, 'low', '部分更新保留既有角色');

  const savedAppearance = await post(api, '/appearance', { banner: { text: '改过的横幅' } });
  assert.equal(savedAppearance.status, 200);
  const savedPolicies = await post(api, '/policies', { version: 1, apps: [{ match: 'exe:game.exe', label: '游戏', mode: 'session', maxMode: 'background' }] });
  assert.equal(savedPolicies.status, 200);

  const thinking = await get(api, '/thinking-effort');
  assert.deepEqual(thinking.json.value.allowedEfforts, ['low', 'high']);
  assert.equal(thinking.json.value.fastEffort, 'low');
  assert.equal(thinking.json.value.elevatedEffort, 'high');
  assert.equal(thinking.json.value.maxOtherLaneDeltaTokens, 20000);
  assert.equal(thinking.json.value.triggers.pixel_guess, false);
  assert.equal(thinking.json.value.triggers.l3_foreground, true);

  const appearance = await get(api, '/appearance');
  assert.deepEqual(appearance.json.value.pip, { enabled: true, width: 360, height: 220, opacity: 70, position: 'bottom-left' });
  assert.equal(appearance.json.value.banner.text, '改过的横幅');
  const policies = await get(api, '/policies');
  assert.deepEqual(policies.json.value.apps[0], { match: 'exe:game.exe', label: '游戏', mode: 'session', maxMode: 'background' });

  assert.deepEqual(readJsonFile(thinkingEffortPath(dataDir)).thinkingEffort, thinking.json.value);
  assert.deepEqual(readJsonFile(appearanceFile).pip, appearance.json.value.pip);
  assert.deepEqual(readJsonFile(policiesFile).apps[0], policies.json.value.apps[0]);
});

test('/thinking-effort 不读写其它设置文件，其它设置接口也不创建或改动 thinking-effort.json', async (t) => {
  const { api, dataDir } = makeApi(t);
  const thinkingFile = thinkingEffortPath(dataDir);
  // 只调其它设置接口：不创建 thinking-effort.json
  assert.equal((await post(api, '/appearance', { banner: { text: '横幅A' } })).status, 200);
  assert.equal((await post(api, '/policies', { version: 1, apps: [{ match: 'exe:a.exe', mode: 'background' }] })).status, 200);
  assert.equal((await get(api, '/read')).status, 200);
  assert.equal((await post(api, '/set', { desktopMode: 'background' })).status, 200);
  assert.equal(existsSync(thinkingFile), false, '其它设置接口不创建 thinking-effort.json');

  // 再只调 thinking-effort：不创建 appearance/app-policies/browser-ui
  rmSync(join(dataDir, 'appearance.json'), { force: true });
  rmSync(join(dataDir, 'app-policies.json'), { force: true });
  rmSync(join(dataDir, 'activity-settings.json'), { force: true });
  rmSync(join(dataDir, 'desktop-mode.json'), { force: true });
  const saved = await post(api, '/thinking-effort', { thinkingEffort: { allowedEfforts: ['low', 'high'] } });
  assert.equal(saved.status, 200);
  assert.equal(existsSync(join(dataDir, 'appearance.json')), false);
  assert.equal(existsSync(join(dataDir, 'app-policies.json')), false);
  assert.equal(existsSync(join(dataDir, 'browser-ui.json')), false);
  assert.equal(existsSync(join(dataDir, 'activity-settings.json')), false);
  const names = readdirSync(dataDir).filter((name: string) => name !== 'procedures' && name !== 'fonts');
  assert.deepEqual(names, ['thinking-effort.json'], '只写了 thinking-effort.json 一个设置文件');
});
