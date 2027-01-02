// tests/pluginDistillReview.test.ts
// v0.9.0：自动蒸馏流程草稿（procedures/_drafts）的审阅路由：列出、批准入库、丢弃、路径与冲突防护。
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { parseProcedure } from '../src/procedures/format.ts';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

function temp(t: TestContext, prefix = 'evocu-distill-'): string {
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
function call(handler: (req: any, res: any) => void, opts: { method: string; url?: string; headers?: Record<string, string>; body?: unknown; rawBody?: string }): Promise<Reply> {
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
      if (opts.rawBody !== undefined) req.emit('data', Buffer.from(opts.rawBody));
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
function get(api: any, path: string): Promise<Reply> {
  return call(route(api, path), { method: 'GET', headers: SAME_ORIGIN });
}
function post(api: any, path: string, body: unknown): Promise<Reply> {
  return call(route(api, path), { method: 'POST', headers: SAME_ORIGIN, body });
}
/** 建一套隔离的 API：dataDir 与 profileDir 都是临时目录，绝不碰真实用户目录。 */
function makeApi(t: TestContext) {
  const dataDir = temp(t);
  const profileDir = temp(t, 'evocu-distill-profile-');
  const api = createSettingsApi({ dataDir, profileDir });
  return { api, dataDir, profileDir };
}

const PAGE_STEPS = [
  { open: 'https://register.example.test/' },
  { type: { into: { role: 'textbox', name: '姓名' }, text: '{{arg_1}}' } },
  { click: { role: 'button', name: '提交' }, outward: true },
];
const PAGE_PARAMS = { arg_1: { type: 'string', required: true, description: '来访人姓名' } };

function pageDraft(overrides: Record<string, unknown> = {}) {
  return {
    id: 'd-1',
    createdAt: '2027-01-01T10:00:00.000Z',
    draft: true,
    autoDistilled: true,
    tainted: false,
    riskFlags: ['outward'],
    examples: { arg_1: '张三' },
    name: '登记来访',
    category: 'web',
    description: '在登记页填来访信息',
    where: 'page',
    steps: PAGE_STEPS,
    params: PAGE_PARAMS,
    ...overrides,
  };
}

function seedAutoDraft(dataDir: string, id: string, value: unknown): string {
  const file = join(dataDir, 'procedures', '_drafts', id + '.json');
  writeJsonFile(file, value);
  return file;
}

function seedProcedure(dataDir: string, relPath: string, value: unknown): string {
  const file = join(dataDir, 'procedures', relPath + '.json');
  writeJsonFile(file, value);
  return file;
}

// ---------------- 1) 列草稿 ----------------

test('GET /procedure-drafts：空目录返回空列表；只列 _drafts 里 draft:true 的草稿并按 createdAt 倒序投影', async (t) => {
  const { api, dataDir } = makeApi(t);
  const empty = await get(api, '/procedure-drafts');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { ok: true, drafts: [] });

  seedAutoDraft(dataDir, 'd-old', pageDraft({ id: 'd-old', createdAt: '2027-01-01T09:00:00.000Z', name: '旧草稿' }));
  seedAutoDraft(dataDir, 'd-new', pageDraft({
    id: 'd-new',
    createdAt: '2027-01-01T11:00:00.000Z',
    tainted: true,
    riskFlags: ['tainted', 'outward', 'pixel-only', 7, 'foreground'],
    examples: { arg_1: '李四', bad: 3 },
    where: 'desktop',
  }));
  // 不该出现在列表里：备份、隐藏文件、坏 JSON、非草稿、正常操作
  seedAutoDraft(dataDir, 'd-new.v1', pageDraft({ id: 'd-new' }));
  writeFileSync(join(dataDir, 'procedures', '_drafts', '.tmp.json'), '{}', 'utf8');
  writeFileSync(join(dataDir, 'procedures', '_drafts', 'broken.json'), '{ not json', 'utf8');
  seedAutoDraft(dataDir, 'd-plain', pageDraft({ id: 'd-plain', draft: false }));
  seedProcedure(dataDir, 'web/已有操作', { name: '已有操作', category: 'web', description: '不是草稿', params: {}, steps: PAGE_STEPS });

  const reply = await get(api, '/procedure-drafts');
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, true);
  assert.deepEqual(reply.json.drafts.map((draft: any) => draft.id), ['d-new', 'd-old']);
  assert.deepEqual(reply.json.drafts[0], {
    id: 'd-new',
    name: '登记来访',
    category: 'web',
    where: 'desktop',
    description: '在登记页填来访信息',
    stepCount: 3,
    params: PAGE_PARAMS,
    riskFlags: ['tainted', 'outward', 'pixel-only', 'foreground'],
    tainted: true,
    createdAt: '2027-01-01T11:00:00.000Z',
    examples: { arg_1: '李四' },
  });
  assert.equal(reply.json.drafts[1].tainted, false);
  assert.equal(reply.json.drafts[1].where, 'page');
  assert.deepEqual(reply.json.drafts[1].riskFlags, ['outward']);
});

test('GET /procedure-drafts：缺省字段有稳定兜底（category→未分类、where→page、steps/params/examples/riskFlags 非数组时收敛）', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedAutoDraft(dataDir, 'd-bare', { id: 'd-bare', draft: true, autoDistilled: true, name: '裸草稿', category: '  ', where: '', riskFlags: 'tainted', examples: 'nope', steps: 'nope', params: [] });
  const reply = await get(api, '/procedure-drafts');
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json.drafts, [{
    id: 'd-bare',
    name: '裸草稿',
    category: '未分类',
    where: 'page',
    description: '',
    stepCount: 0,
    params: {},
    riskFlags: [],
    tainted: false,
    createdAt: '',
    examples: {},
  }]);
});

// ---------------- 2) 批准入库 ----------------

test('POST /procedure-drafts/approve：可同时改名称/分类/描述，写入正常操作库且符合 parseProcedure，成功后删除草稿', async (t) => {
  const { api, dataDir } = makeApi(t);
  const draftFile = seedAutoDraft(dataDir, 'd-1', pageDraft({ riskFlags: ['outward', 'foreground'], tainted: true }));

  const reply = await post(api, '/procedure-drafts/approve', { id: 'd-1', name: '来访登记', category: 'front-desk', description: '新的说明' });
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.json, {
    ok: true,
    path: 'front-desk/来访登记',
    message: '已批准 front-desk/来访登记 并入库，现在可以用 procedure_run 跑了。',
    drafts: [],
  });

  const target = join(dataDir, 'procedures', 'front-desk', '来访登记.json');
  assert.equal(existsSync(target), true);
  const saved = readJsonFile(target);
  assert.deepEqual(saved, {
    name: '来访登记',
    category: 'front-desk',
    description: '新的说明',
    params: PAGE_PARAMS,
    steps: PAGE_STEPS,
  });
  for (const key of ['id', 'createdAt', 'draft', 'autoDistilled', 'tainted', 'riskFlags', 'examples', 'where']) {
    assert.equal(key in saved, false, `approved file drops ${key}`);
  }
  const parsed = parseProcedure(saved, 'front-desk');
  assert.equal(parsed.name, '来访登记');
  assert.equal(parsed.category, 'front-desk');
  assert.equal(parsed.where, undefined);
  assert.equal(existsSync(draftFile), false, 'draft removed after approval');
  assert.equal(existsSync(join(dataDir, 'procedures', '_drafts')), true, '_drafts folder stays');
});

test('POST /procedure-drafts/approve：不传覆盖字段时沿用草稿本身；桌面草稿保留 where 且可被 parseProcedure 接受', async (t) => {
  const { api, dataDir } = makeApi(t);
  const desktopSteps = [{ open: '微信' }, { click: { x: 253, y: 878 } }];
  seedAutoDraft(dataDir, 'd-desk', pageDraft({
    id: 'd-desk',
    name: '发朋友圈',
    category: 'wechat',
    description: '在微信里发一条朋友圈',
    where: 'desktop',
    steps: desktopSteps,
    params: {},
    tainted: true,
    riskFlags: ['tainted', 'foreground', 'pixel-only'],
  }));
  const reply = await post(api, '/procedure-drafts/approve', { id: 'd-desk' });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.path, 'wechat/发朋友圈');
  const saved = readJsonFile(join(dataDir, 'procedures', 'wechat', '发朋友圈.json'));
  assert.deepEqual(saved, {
    name: '发朋友圈',
    category: 'wechat',
    description: '在微信里发一条朋友圈',
    params: {},
    where: 'desktop',
    steps: desktopSteps,
  });
  const parsed = parseProcedure(saved, 'wechat');
  assert.equal(parsed.where, 'desktop');
  assert.equal(parsed.steps.length, 2);
});

test('POST /procedure-drafts/approve：草稿缺分类时落到「未分类」文件夹', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedAutoDraft(dataDir, 'd-nocat', pageDraft({ id: 'd-nocat', name: '随手记', category: '', where: 'page' }));
  const reply = await post(api, '/procedure-drafts/approve', { id: 'd-nocat' });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.path, '未分类/随手记');
  const saved = readJsonFile(join(dataDir, 'procedures', '未分类', '随手记.json'));
  assert.equal(saved.category, '未分类');
  assert.equal(parseProcedure(saved, '未分类').name, '随手记');
});

// ---------------- 3) 冲突 409 ----------------

test('POST /procedure-drafts/approve：目标已存在返回 409 且不动草稿与旧文件；改名后可入库', async (t) => {
  const { api, dataDir } = makeApi(t);
  const draftFile = seedAutoDraft(dataDir, 'd-1', pageDraft());
  const existing = { name: '登记来访', category: 'web', description: '原有操作', params: {}, steps: PAGE_STEPS };
  const existingFile = seedProcedure(dataDir, 'web/登记来访', existing);

  const conflict = await post(api, '/procedure-drafts/approve', { id: 'd-1' });
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, { ok: false, message: '已经有一个叫 web/登记来访 的操作了，换个名字或分类再试。' });
  assert.deepEqual(readJsonFile(existingFile), existing, 'existing operation untouched');
  assert.equal(existsSync(draftFile), true, 'draft kept for retry');

  const renamed = await post(api, '/procedure-drafts/approve', { id: 'd-1', name: '登记来访二' });
  assert.equal(renamed.status, 200);
  assert.equal(renamed.json.path, 'web/登记来访二');
  assert.deepEqual(readJsonFile(existingFile), existing);
  assert.equal(readJsonFile(join(dataDir, 'procedures', 'web', '登记来访二.json')).description, '在登记页填来访信息');
  assert.equal(existsSync(draftFile), false);
});

// ---------------- 4) 校验与路径穿越拒绝 ----------------

test('POST /procedure-drafts/approve：id 路径穿越/分隔符/空值被 400 拒绝，不写任何文件', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedAutoDraft(dataDir, 'd-1', pageDraft());
  const dataRoot = dirname(dataDir);
  for (const id of ['', '   ', '../escape', '..\\escape', 'a/b', 'nested/../d-1', '..', '/abs', '.hidden', '有空格']) {
    const reply = await post(api, '/procedure-drafts/approve', { id, name: '安全名' });
    assert.equal(reply.status, 400, `id ${JSON.stringify(id)} refused`);
    assert.equal(reply.json.ok, false);
  }
  assert.equal(existsSync(join(dataDir, 'procedures', 'escape.json')), false);
  assert.equal(existsSync(join(dataRoot, 'escape.json')), false);
  assert.equal(existsSync(join(dataDir, 'procedures', 'security', '安全名.json')), false);
  assert.equal(readdirSync(join(dataDir, 'procedures', '_drafts')).length, 1, 'draft untouched');

  const missing = await post(api, '/procedure-drafts/approve', { id: '   ' });
  assert.deepEqual({ status: missing.status, json: missing.json }, { status: 400, json: { ok: false, message: '缺少草稿编号。' } });
  const badId = await post(api, '/procedure-drafts/approve', { id: '../escape' });
  assert.deepEqual({ status: badId.status, json: badId.json }, { status: 400, json: { ok: false, message: '草稿编号不合法。' } });
  const absent = await post(api, '/procedure-drafts/approve', { id: 'missing' });
  assert.deepEqual({ status: absent.status, json: absent.json }, { status: 404, json: { ok: false, message: '没有 missing 这个流程草稿。' } });
});

test('POST /procedure-drafts/approve：name/category 路径穿越、空值、非法字符、保留名与 _drafts 分类全部 400', async (t) => {
  const { api, dataDir } = makeApi(t);
  const draftFile = seedAutoDraft(dataDir, 'd-1', pageDraft());
  const nameBad = [
    { name: '', message: '名称不能为空。' },
    { name: '   ', message: '名称不能为空。' },
    { name: '../自身', message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: 'a/b', message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: 'a\\b', message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: '目录', message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: '名'.repeat(41), message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: '带 空格', message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: 'a.b', message: '名称只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」。' },
    { name: 42, message: '名称不能为空。' },
  ];
  for (const item of nameBad) {
    const reply = await post(api, '/procedure-drafts/approve', { id: 'd-1', name: item.name });
    assert.deepEqual({ status: reply.status, json: reply.json }, { status: 400, json: { ok: false, message: item.message } }, `name ${JSON.stringify(item.name)}`);
  }
  const categoryBad = [
    { category: '', message: '分类不能为空。' },
    { category: '  ', message: '分类不能为空。' },
    { category: '../evil', message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' },
    { category: 'a/b', message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' },
    { category: 'a\\b', message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' },
    { category: '目录', message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' },
    { category: '_drafts', message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' },
    { category: '带 空格', message: '分类只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「目录」或「_drafts」。' },
    { category: 9, message: '分类不能为空。' },
  ];
  for (const item of categoryBad) {
    const reply = await post(api, '/procedure-drafts/approve', { id: 'd-1', name: '安全名', category: item.category });
    assert.deepEqual({ status: reply.status, json: reply.json }, { status: 400, json: { ok: false, message: item.message } }, `category ${JSON.stringify(item.category)}`);
  }
  assert.equal(existsSync(draftFile), true, 'draft still there after refusals');
  assert.equal(existsSync(join(dataDir, 'procedures', 'evil')), false);
  assert.equal(existsSync(join(dirname(dataDir), 'evil')), false);
  assert.equal(readdirSync(join(dataDir, 'procedures', '_drafts')).length, 1);
});

test('POST /procedure-drafts/approve：坏草稿（非草稿标志、空步骤/超 40 步、非法 where）被 400 拒绝', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedAutoDraft(dataDir, 'd-flag', pageDraft({ id: 'd-flag', draft: false, name: '非草稿' }));
  seedAutoDraft(dataDir, 'd-empty', pageDraft({ id: 'd-empty', name: '空步骤', steps: [] }));
  seedAutoDraft(dataDir, 'd-long', pageDraft({ id: 'd-long', name: '超长', steps: Array.from({ length: 41 }, () => ({ press: 'tab' })) }));
  seedAutoDraft(dataDir, 'd-where', pageDraft({ id: 'd-where', name: '坏来源', where: 'phone' }));

  const flag = await post(api, '/procedure-drafts/approve', { id: 'd-flag' });
  assert.deepEqual({ status: flag.status, json: flag.json }, { status: 400, json: { ok: false, message: '这个文件不是待批准的流程草稿。' } });
  const empty = await post(api, '/procedure-drafts/approve', { id: 'd-empty' });
  assert.deepEqual({ status: empty.status, json: empty.json }, { status: 400, json: { ok: false, message: '草稿的步骤为空或超过 40 步，不能入库。' } });
  const tooLong = await post(api, '/procedure-drafts/approve', { id: 'd-long' });
  assert.deepEqual({ status: tooLong.status, json: tooLong.json }, { status: 400, json: { ok: false, message: '草稿的步骤为空或超过 40 步，不能入库。' } });
  const badWhere = await post(api, '/procedure-drafts/approve', { id: 'd-where' });
  assert.deepEqual({ status: badWhere.status, json: badWhere.json }, { status: 400, json: { ok: false, message: '草稿的 where 不合法，不能入库。' } });
  for (const id of ['d-flag', 'd-empty', 'd-long', 'd-where']) {
    assert.equal(existsSync(join(dataDir, 'procedures', '_drafts', id + '.json')), true, `${id} kept`);
  }
  assert.deepEqual(readdirSync(join(dataDir, 'procedures')).filter((name) => name !== '_drafts'), [], 'nothing written to normal library');
});

test('方法限制：GET /procedure-drafts 只收 GET，approve/discard 只收 POST（405）', async (t) => {
  const { api } = makeApi(t);
  const listPost = await call(route(api, '/procedure-drafts'), { method: 'POST', headers: SAME_ORIGIN, body: {} });
  assert.deepEqual({ status: listPost.status, json: listPost.json }, { status: 405, json: { ok: false, message: 'method not allowed' } });
  const approveGet = await get(api, '/procedure-drafts/approve');
  assert.deepEqual({ status: approveGet.status, json: approveGet.json }, { status: 405, json: { ok: false, message: 'method not allowed' } });
  const discardGet = await get(api, '/procedure-drafts/discard');
  assert.deepEqual({ status: discardGet.status, json: discardGet.json }, { status: 405, json: { ok: false, message: 'method not allowed' } });
});

// ---------------- 5) 丢弃 ----------------

test('POST /procedure-drafts/discard：删除草稿并返回剩余列表；重复丢弃 404；路径穿越 id 400 且不误删', async (t) => {
  const { api, dataDir } = makeApi(t);
  const fileA = seedAutoDraft(dataDir, 'd-1', pageDraft({ id: 'd-1' }));
  const fileB = seedAutoDraft(dataDir, 'd-2', pageDraft({ id: 'd-2', createdAt: '2027-01-01T12:00:00.000Z' }));
  const neighbor = seedProcedure(dataDir, 'web/别动', { name: '别动', category: 'web', description: '', params: {}, steps: PAGE_STEPS });

  for (const id of ['../web/别动', '..', 'a/b', '..\\web\\别动']) {
    const refused = await post(api, '/procedure-drafts/discard', { id });
    assert.deepEqual({ status: refused.status, json: refused.json }, { status: 400, json: { ok: false, message: '草稿编号不合法。' } }, `discard id ${id}`);
  }
  const emptyId = await post(api, '/procedure-drafts/discard', { id: '' });
  assert.deepEqual({ status: emptyId.status, json: emptyId.json }, { status: 400, json: { ok: false, message: '缺少草稿编号。' } });
  assert.equal(existsSync(neighbor), true, 'neighbor outside _drafts untouched');

  const reply = await post(api, '/procedure-drafts/discard', { id: 'd-1' });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.ok, true);
  assert.equal(reply.json.id, 'd-1');
  assert.equal(reply.json.message, '已丢弃流程草稿 d-1。');
  assert.equal(reply.json.drafts.length, 1);
  assert.equal(reply.json.drafts[0].id, 'd-2');
  assert.equal(reply.json.drafts[0].createdAt, '2027-01-01T12:00:00.000Z');
  assert.equal(existsSync(fileA), false);
  assert.equal(existsSync(fileB), true);

  const again = await post(api, '/procedure-drafts/discard', { id: 'd-1' });
  assert.deepEqual({ status: again.status, json: again.json }, { status: 404, json: { ok: false, message: '没有 d-1 这个流程草稿。' } });
  const gone = await post(api, '/procedure-drafts/discard', { id: 'never' });
  assert.deepEqual({ status: gone.status, json: gone.json }, { status: 404, json: { ok: false, message: '没有 never 这个流程草稿。' } });
});

// ---------------- 6) _drafts 不污染普通操作与 v0.8 草稿 ----------------

test('procedures/_drafts 不被当成普通操作目录或 v0.8 待审阅草稿；批准入库不会给已存在操作写备份', async (t) => {
  const { api, dataDir } = makeApi(t);
  seedAutoDraft(dataDir, 'd-1', pageDraft({ id: 'd-1' }));
  const legacyDraftFile = seedProcedure(dataDir, 'web/旧草稿', { name: '旧草稿', category: 'web', description: 'v0.8 草稿', params: {}, steps: PAGE_STEPS, draft: true, draftNote: '旧草稿' });
  seedProcedure(dataDir, 'web/正常操作', { name: '正常操作', category: 'web', description: '正常', params: {}, steps: PAGE_STEPS });

  const legacy = await get(api, '/procedures/drafts');
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.json.drafts.map((draft: any) => draft.path), ['web/旧草稿']);
  assert.equal(legacy.json.drafts.some((draft: any) => draft.category === '_drafts' || String(draft.path).includes('d-1')), false);

  const auto = await get(api, '/procedure-drafts');
  assert.equal(auto.status, 200);
  assert.deepEqual(auto.json.drafts.map((draft: any) => draft.id), ['d-1']);

  const approved = await post(api, '/procedure-drafts/approve', { id: 'd-1', name: '新流程', category: 'web' });
  assert.equal(approved.status, 200);
  const webFiles = readdirSync(join(dataDir, 'procedures', 'web')).sort();
  assert.deepEqual(webFiles, ['新流程.json', '旧草稿.json', '正常操作.json']);
  assert.equal(existsSync(legacyDraftFile), true, 'v0.8 draft untouched');
  const legacyAfter = await get(api, '/procedures/drafts');
  assert.deepEqual(legacyAfter.json.drafts.map((draft: any) => draft.path), ['web/旧草稿']);
  const autoAfter = await get(api, '/procedure-drafts');
  assert.deepEqual(autoAfter.json.drafts, []);
});

// ---------------- 7) 审阅页 UI（client.js DistilledDraftsPanel 交互） ----------------

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_PATH = join(ROOT, 'plugin', 'lib', 'client.js');
const CLIENT_SOURCE = readFileSync(CLIENT_PATH, 'utf8');
const API = '/api/dsh-evolution-desktop-mode';

type Json = any;
type Component = (props: Json) => Json;
type Responder = (url: string, init: Json) => Promise<Json>;
type FetchCall = { url: string; init: Json };
type HookSlot =
  | { kind: 'state'; value: Json }
  | { kind: 'ref'; ref: { current: Json } }
  | { kind: 'effect'; deps: Json[] | undefined; cleanup: (() => void) | undefined }
  | { kind: 'memo'; deps: Json[] | undefined; value: Json };

function respondJson(status: number, payload: Json): Promise<Json> {
  return Promise.resolve({ status, json: () => Promise.resolve(payload) });
}

function depsChanged(prev: Json[] | undefined, next: Json[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  return next.some((value, index) => !Object.is(value, prev[index]));
}

// 极简 React hooks 运行时（与 pluginClientPreview.test.ts 同一套约定）：createElement / useState / useRef / useEffect / useMemo。
function createReactRuntime() {
  class HookScope {
    hooks: HookSlot[] = [];
    index = 0;
    dirty = false;
    pendingEffects: Array<() => void> = [];
    component: Component;
    props: Json;
    constructor(component: Component, props: Json) {
      this.component = component;
      this.props = props;
    }
    render(): Json {
      this.index = 0;
      this.pendingEffects = [];
      return this.component(this.props);
    }
    runPendingEffects(): void {
      const pending = this.pendingEffects.splice(0);
      for (const effect of pending) effect();
    }
  }

  let activeScope: HookScope | null = null;

  function useState(initial: Json): [Json, (next: Json) => void] {
    const scope = activeScope;
    if (!scope) throw new Error('useState 只能在组件渲染期间调用');
    const index = scope.index++;
    let slot = scope.hooks[index];
    if (!slot) {
      slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
      scope.hooks[index] = slot;
    }
    if (slot.kind !== 'state') throw new Error('hook 顺序不一致（useState）');
    const stateSlot = slot;
    const setState = (next: Json) => {
      const value = typeof next === 'function' ? next(stateSlot.value) : next;
      if (!Object.is(value, stateSlot.value)) {
        stateSlot.value = value;
        scope.dirty = true;
      }
    };
    return [stateSlot.value, setState];
  }

  function useRef(initial: Json): { current: Json } {
    const scope = activeScope;
    if (!scope) throw new Error('useRef 只能在组件渲染期间调用');
    const index = scope.index++;
    let slot = scope.hooks[index];
    if (!slot) {
      slot = { kind: 'ref', ref: { current: initial } };
      scope.hooks[index] = slot;
    }
    if (slot.kind !== 'ref') throw new Error('hook 顺序不一致（useRef）');
    return slot.ref;
  }

  function useEffect(effect: () => void | (() => void), deps?: Json[]): void {
    const scope = activeScope;
    if (!scope) throw new Error('useEffect 只能在组件渲染期间调用');
    const index = scope.index++;
    const slot = scope.hooks[index];
    if (slot && slot.kind !== 'effect') throw new Error('hook 顺序不一致（useEffect）');
    if (slot && !depsChanged(slot.deps, deps)) return;
    scope.pendingEffects.push(() => {
      if (slot && typeof slot.cleanup === 'function') slot.cleanup();
      const cleanup = effect();
      scope.hooks[index] = { kind: 'effect', deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    });
  }

  function useMemo(factory: () => Json, deps?: Json[]): Json {
    const scope = activeScope;
    if (!scope) throw new Error('useMemo 只能在组件渲染期间调用');
    const index = scope.index++;
    const slot = scope.hooks[index];
    if (slot && slot.kind !== 'memo') throw new Error('hook 顺序不一致（useMemo）');
    if (slot && !depsChanged(slot.deps, deps)) return slot.value;
    const value = factory();
    scope.hooks[index] = { kind: 'memo', deps, value };
    return value;
  }

  function useCallback(callback: Json, deps?: Json[]): Json {
    return useMemo(() => callback, deps);
  }

  function createElement(type: Json, props: Json, ...children: Json[]): Json {
    const merged: Json = { ...(props || {}) };
    if (children.length === 1) merged.children = children[0];
    else if (children.length > 1) merged.children = children;
    return { type, props: merged };
  }

  const react = { createElement, useState, useRef, useEffect, useMemo, useCallback };

  function renderOnce(component: Component, props: Json): Json {
    const scope = new HookScope(component, props);
    const previous = activeScope;
    activeScope = scope;
    try {
      return scope.render();
    } finally {
      activeScope = previous;
    }
  }

  function createRoot(component: Component, props: Json = {}) {
    const scope = new HookScope(component, props);
    let tree: Json = null;
    const render = () => {
      const previous = activeScope;
      activeScope = scope;
      try {
        tree = scope.render();
      } finally {
        activeScope = previous;
      }
      scope.runPendingEffects();
      return tree;
    };
    render();
    return {
      get tree() { return tree; },
      async settle(): Promise<void> {
        for (let i = 0; i < 20; i++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (scope.dirty) {
            scope.dirty = false;
            render();
          } else if (i > 0) {
            return;
          }
        }
        throw new Error('组件状态没有稳定下来');
      },
      unmount(): void {
        for (const hook of scope.hooks) {
          if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') hook.cleanup();
        }
      },
    };
  }

  function expand(node: Json): Json {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((item) => expand(item));
    if (typeof node !== 'object' || !('type' in node)) return node;
    if (typeof node.type === 'function') return expand(renderOnce(node.type, node.props || {}));
    const props = node.props || {};
    const expandedProps = { ...props };
    if (props.children !== undefined) expandedProps.children = expand(props.children);
    return { type: node.type, props: expandedProps };
  }

  return { react, renderOnce, createRoot, expand };
}

function textOf(node: Json): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map((item) => textOf(item)).join('');
  if (typeof node === 'object' && node.props) return textOf(node.props.children);
  return '';
}

function findAll(node: Json, predicate: (element: Json) => boolean, out: Json[] = []): Json[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && node.props.children !== undefined) findAll(node.props.children, predicate, out);
  return out;
}

function createPanelHarness(initialResponder?: Responder) {
  const runtime = createReactRuntime();
  const calls: FetchCall[] = [];
  let respond: Responder = initialResponder || (() => respondJson(200, { ok: false, message: 'unexpected fetch' }));
  const loaded: Array<{ factory: (require: (name: string) => Json) => Json }> = [];
  const sandbox: Record<string, Json> = {
    window: { __ModuleLoader__: { load(config: Json) { loaded.push(config); } } },
    fetch: (url: string, init?: Json) => {
      const normalized = init === undefined ? null : init;
      calls.push({ url, init: normalized });
      return respond(url, normalized);
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  runInNewContext(CLIENT_SOURCE, sandbox, { filename: CLIENT_PATH });
  assert.equal(loaded.length, 1, 'client.js 应只向 __ModuleLoader__ 注册一个模块');
  const exports = loaded[0].factory((name: string) => {
    if (name === 'react') return runtime.react;
    throw new Error('意外的 require：' + name);
  });
  const panel = exports.DistilledDraftsPanel as Component;
  assert.equal(typeof panel, 'function', 'DistilledDraftsPanel 应是导出的组件');
  const root = runtime.createRoot(panel, {});
  return {
    runtime,
    calls,
    root,
    setResponder(next: Responder) { respond = next; },
    view(): Json { return runtime.expand(root.tree); },
  };
}

type PanelHarness = ReturnType<typeof createPanelHarness>;

function callsTo(harness: PanelHarness, url: string): FetchCall[] {
  return harness.calls.filter((item) => item.url === API + url);
}
function postsTo(harness: PanelHarness, url: string): FetchCall[] {
  return harness.calls.filter((item) => item.url === API + url && item.init && item.init.method === 'POST');
}
function panelTexts(harness: PanelHarness): string[] {
  const out: string[] = [];
  const collect = (node: Json): void => {
    if (node === null || node === undefined || typeof node === 'boolean') return;
    if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return; }
    if (Array.isArray(node)) { for (const item of node) collect(item); return; }
    if (node.props && node.props.children !== undefined) collect(node.props.children);
  };
  collect(harness.view());
  return out;
}
function buttonByLabel(harness: PanelHarness, label: string): Json {
  const matches = findAll(harness.view(), (el) => el.type === 'button' && textOf(el) === label);
  assert.equal(matches.length, 1, '应恰好有一个按钮「' + label + '」');
  return matches[0];
}
function clickLabel(harness: PanelHarness, label: string): void {
  buttonByLabel(harness, label).props.onClick({ stopPropagation() {}, preventDefault() {} });
}
function alerts(harness: PanelHarness): string[] {
  return findAll(harness.view(), (el) => Boolean(el.props) && el.props.role === 'alert').map((el) => textOf(el));
}
function inputsOf(harness: PanelHarness): Json[] {
  return findAll(harness.view(), (el) => el.type === 'input');
}

const UI_DRAFT = {
  id: 'd-1',
  name: '登记来访',
  category: 'web',
  where: 'page',
  description: '在登记页填来访信息',
  stepCount: 3,
  params: { arg_1: { type: 'string', required: true, description: '来访人姓名' } },
  riskFlags: ['tainted', 'outward', 'pixel-only', 'foreground'],
  tainted: true,
  createdAt: '2027-01-01T10:00:00.000Z',
  examples: { arg_1: '张三' },
};

test('审阅页蒸馏草稿 UI：加载草稿显示步骤/参数/示例值与四类风险徽标，编辑名称/分类/描述后点「批准入库」提交编辑值', async (t) => {
  let list = [UI_DRAFT];
  const harness = createPanelHarness((url, init) => {
    if (url === API + '/procedure-drafts' && (!init || !init.method)) return respondJson(200, { ok: true, drafts: list });
    if (url === API + '/procedure-drafts/approve' && init && init.method === 'POST') {
      list = [];
      return respondJson(200, { ok: true, path: 'front/来访登记', message: '已批准 front/来访登记 并入库，现在可以用 procedure_run 跑了。', drafts: [] });
    }
    return respondJson(200, { ok: false, message: 'unexpected ' + url });
  });
  t.after(() => harness.root.unmount());
  await harness.root.settle();

  const texts = panelTexts(harness);
  assert.ok(texts.includes('待批准流程草稿（自动蒸馏）'));
  assert.ok(texts.includes('d-1'));
  assert.ok(texts.includes('3 步 · 来源 page · 2027-01-01T10:00:00.000Z'));
  for (const badge of ['污点', '外发', '纯坐标', '前台']) assert.ok(texts.includes(badge), 'risk badge ' + badge);
  assert.ok(texts.includes('参数：{{arg_1}}（string，必填） 来访人姓名'));
  assert.ok(texts.includes('示例值：arg_1=张三'));
  assert.ok(texts.includes('污点会话蒸馏出的草稿不会自动生效，只能经你手动批准入库。'));
  assert.deepEqual(callsTo(harness, '/procedure-drafts').length, 1);
  assert.equal(callsTo(harness, '/procedure-drafts')[0].init.cache, 'no-store');

  const inputs = inputsOf(harness);
  assert.equal(inputs.length, 3, '名称/分类/描述三个输入框');
  assert.deepEqual(inputs.map((input) => input.props.value), ['登记来访', 'web', '在登记页填来访信息']);
  assert.deepEqual(inputs.map((input) => input.props.placeholder), ['流程名称（入库文件名）', '分类文件夹名', '流程说明（可选）']);
  inputs[0].props.onChange({ target: { value: '来访登记' } });
  await harness.root.settle();
  inputsOf(harness)[1].props.onChange({ target: { value: 'front' } });
  await harness.root.settle();
  inputsOf(harness)[2].props.onChange({ target: { value: '新说明' } });
  await harness.root.settle();
  assert.deepEqual(inputsOf(harness).map((input) => input.props.value), ['来访登记', 'front', '新说明']);

  clickLabel(harness, '批准入库');
  await harness.root.settle();
  const posts = postsTo(harness, '/procedure-drafts/approve');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].init.body), { id: 'd-1', name: '来访登记', category: 'front', description: '新说明' });
  assert.equal(posts[0].init.headers['content-type'], 'application/json');
  assert.equal(posts[0].init.cache, 'no-store');
  const after = panelTexts(harness);
  assert.ok(after.includes('已批准 front/来访登记 并入库，现在可以用 procedure_run 跑了。'));
  assert.ok(after.includes('没有待批准的流程草稿'));
  assert.equal(callsTo(harness, '/procedure-drafts').length, 2, '批准成功后自动刷新列表');
});

test('审阅页蒸馏草稿 UI：批准被 409 拒绝时显示错误且保留草稿；「丢弃」发送 id 并显示结果；刷新按钮重新拉取', async (t) => {
  let list = [UI_DRAFT];
  const harness = createPanelHarness((url, init) => {
    if (url === API + '/procedure-drafts' && (!init || !init.method)) return respondJson(200, { ok: true, drafts: list });
    if (url === API + '/procedure-drafts/approve' && init && init.method === 'POST') return respondJson(409, { ok: false, message: '已经有一个叫 web/登记来访 的操作了，换个名字或分类再试。' });
    if (url === API + '/procedure-drafts/discard' && init && init.method === 'POST') {
      list = [];
      return respondJson(200, { ok: true, id: 'd-1', message: '已丢弃流程草稿 d-1。', drafts: [] });
    }
    return respondJson(200, { ok: false, message: 'unexpected ' + url });
  });
  t.after(() => harness.root.unmount());
  await harness.root.settle();

  clickLabel(harness, '批准入库');
  await harness.root.settle();
  assert.deepEqual(alerts(harness), ['已经有一个叫 web/登记来访 的操作了，换个名字或分类再试。']);
  assert.ok(panelTexts(harness).includes('d-1'), 'conflict keeps the draft card');
  assert.equal(inputsOf(harness).length, 3, 'edit inputs still available after conflict');

  clickLabel(harness, '刷新流程草稿');
  await harness.root.settle();
  assert.equal(callsTo(harness, '/procedure-drafts').length, 2);
  assert.deepEqual(alerts(harness), [], 'refresh clears stale error');

  clickLabel(harness, '丢弃');
  await harness.root.settle();
  const posts = postsTo(harness, '/procedure-drafts/discard');
  assert.equal(posts.length, 1);
  assert.deepEqual(JSON.parse(posts[0].init.body), { id: 'd-1' });
  const texts = panelTexts(harness);
  assert.ok(texts.includes('已丢弃流程草稿 d-1。'));
  assert.ok(texts.includes('没有待批准的流程草稿'));
  assert.equal(postsTo(harness, '/procedure-drafts/approve').length, 1, 'approve was only attempted once');
});

test('审阅页蒸馏草稿 UI：列表接口报错或本机接口无响应时显示错误提示，刷新可重试', async (t) => {
  let mode: 'down' | 'fail' | 'ok' = 'down';
  const harness = createPanelHarness((url) => {
    if (url !== API + '/procedure-drafts') return respondJson(200, { ok: false, message: 'unexpected ' + url });
    if (mode === 'down') return Promise.reject(new Error('ECONNREFUSED'));
    if (mode === 'fail') return respondJson(500, { ok: false, message: '读不到草稿目录' });
    return respondJson(200, { ok: true, drafts: [] });
  });
  t.after(() => harness.root.unmount());
  await harness.root.settle();
  assert.deepEqual(alerts(harness), ['读取待批准流程草稿失败：本机接口没有响应']);

  mode = 'fail';
  clickLabel(harness, '刷新流程草稿');
  await harness.root.settle();
  assert.deepEqual(alerts(harness), ['读不到草稿目录']);

  mode = 'ok';
  clickLabel(harness, '刷新流程草稿');
  await harness.root.settle();
  assert.deepEqual(alerts(harness), []);
  assert.ok(panelTexts(harness).includes('没有待批准的流程草稿'));
});
