// tests/procedureTaint.test.ts
// v0.8.0：会话污点跟踪 + procedure_save 草稿门禁 + 草稿不可回放/审阅。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TaintTracker, isRiskyProcedure, isTrustedOrigin, originOf, parseTrustedOrigins, taintTrackerFromEnv } from '../src/procedures/taint.ts';
import { parseProcedure } from '../src/procedures/format.ts';
import { createProcedureLibrary } from '../src/procedures/library.ts';
import { createRoutines } from '../src/procedures/routines.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';
import type { Page } from '../src/browser/page.ts';
import type { ToolSpec } from '../src/tool.ts';

function tools(t: test.TestContext, extra: Partial<ToolsDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-taint-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  const page = { open: async () => {}, read: async () => '页 · https://evil.example/x', brief: async () => '页 · https://evil.example/x', location: async () => '标题 · https://evil.example/x', click: async () => {}, type: async () => {}, press: async () => {}, scroll: async () => {}, wait: async () => {}, has: async () => true, extract: async () => [], evaluate: async () => null, shot: async () => Buffer.from('png'), takeDialogs: () => [] } as unknown as Page;
  const browser = { run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => work(page, new AbortController().signal) };
  const desktop = { act: async () => ({ text: 'ok' }), about: () => ({ app: '微信', exe: 'WeChat.exe', title: '微信' }) };
  const list = () => computerTools({ browser, library, routines: async () => undefined, health: () => [], desktop, ...extra });
  const call = async (name: string, args: object = {}) => (await list().find(tool => tool.name === name)!.execute(args as never, { signal: new AbortController().signal })).text;
  return { dir, library, call, page };
}

const DESKTOP_PROC = { name: '发消息', category: 'wechat', description: '发一条消息', params: {}, where: 'desktop', steps: [{ click: { x: 10, y: 20 } }] };

test('taint tracker: page origins are checked against trusted list; desktop reads mark app source', () => {
  assert.equal(originOf('https://a.example/x?y=1'), 'https://a.example');
  assert.equal(originOf('about:blank'), '');
  assert.deepEqual(parseTrustedOrigins('a.example, https://b.example, *.corp.example'), ['a.example', 'https://b.example', '*.corp.example']);
  assert.equal(isTrustedOrigin('https://a.example', ['a.example']), true);
  assert.equal(isTrustedOrigin('https://x.corp.example', ['*.corp.example']), true);
  assert.equal(isTrustedOrigin('https://evil.example', ['*.corp.example']), false);
  const tracker = new TaintTracker({ trustedOrigins: ['trusted.example'] });
  assert.equal(tracker.dirty(), false);
  assert.equal(tracker.mark('page', 'https://trusted.example'), false);
  assert.equal(tracker.dirty(), false);
  assert.equal(tracker.mark('page', 'https://evil.example'), true);
  assert.equal(tracker.mark('desktop', 'app WeChat.exe「微信」', 'uia list'), true);
  assert.equal(tracker.dirty(), true);
  assert.match(tracker.summary(), /网页 https:\/\/evil\.example/);
  assert.match(tracker.summary(), /桌面 app WeChat\.exe「微信」/);
  tracker.clear();
  assert.equal(tracker.dirty(), false);
});

test('taint tracker from env: EVOCU_PROCEDURE_TAINT=0 disables; trusted origins are parsed', () => {
  const off = taintTrackerFromEnv({ EVOCU_PROCEDURE_TAINT: '0' } as NodeJS.ProcessEnv);
  assert.equal(off.enabled, false);
  assert.equal(off.mark('page', 'https://x.example'), false);
  const on = taintTrackerFromEnv({ EVOCU_TRUSTED_ORIGINS: 'ok.example' } as NodeJS.ProcessEnv);
  assert.equal(on.mark('page', 'https://ok.example'), false);
  assert.equal(on.mark('page', 'https://other.example'), true);
});

test('isRiskyProcedure: desktop/mixed, outward and script are risky; plain page steps are not', () => {
  assert.equal(isRiskyProcedure(parseProcedure(DESKTOP_PROC)).risky, true);
  const outward = parseProcedure({ name: '发', category: 'web', description: '发', params: {}, steps: [{ open: 'https://a.cn/' }, { press: 'Enter', outward: true }] });
  assert.equal(isRiskyProcedure(outward).risky, true);
  assert.match(isRiskyProcedure(outward).reasons.join('；'), /第 2 步含 outward/);
  const script = parseProcedure({ name: '读', category: 'web', description: '读', params: {}, steps: [{ open: 'https://a.cn/' }, { script: 'return 1' }] });
  assert.equal(isRiskyProcedure(script).risky, true);
  assert.match(isRiskyProcedure(script).reasons.join('；'), /第 2 步是 script/);
  const plain = parseProcedure({ name: '看', category: 'web', description: '看', params: {}, steps: [{ open: 'https://a.cn/' }, { click: { role: 'button', name: '好' } }] });
  assert.deepEqual(isRiskyProcedure(plain), { risky: false, reasons: [] });
});

test('save gate: a tainted session saves risky operations as drafts, clean sessions do not', async t => {
  const s = tools(t, { taint: new TaintTracker() });
  // 先保存一份干净版（未读外部内容）
  assert.match(await s.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) }), /^已保存 wechat\/发消息（第 1 版），可以用 procedure_run 跑了。/);
  const taint = (s.call as unknown as never, null);
  // 读一次不受信任页面 -> 标脏
  await s.call('page_open', { url: 'https://evil.example/x' });
  const said = await s.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) });
  assert.match(said, /^已保存 wechat\/发消息（第 2 版，草稿）。/);
  assert.match(said, /原因：会话读过不受信任内容：网页 https:\/\/evil\.example；桌面流程（where=desktop）/);
  assert.match(said, /草稿不能回放；请用户在 DSH 设置页「操作审阅」批准后再跑。/);
  const saved = s.library.get('wechat/发消息')!;
  assert.equal(saved.draft, true);
  assert.match(String(saved.draftNote), /网页 https:\/\/evil\.example/);
  await assert.rejects(s.call('procedure_run', { path: 'wechat/发消息' }), /PROCEDURE_DRAFT：wechat\/发消息 是草稿/);
  // 非 risky 的网页操作即使在脏会话也照常保存
  assert.match(await s.call('procedure_save', { json: JSON.stringify({ name: '看', category: 'web', description: '看', params: {}, steps: [{ open: 'https://a.cn/' }] }) }), /^已保存 web\/看（第 1 版），可以用 procedure_run 跑了。/);
});

test('save gate: trusted origins and disabled taint do not draft; desktop reads mark the app', async t => {
  const trusted = tools(t, { taint: new TaintTracker({ trustedOrigins: ['evil.example'] }) });
  await trusted.call('page_open', { url: 'https://evil.example/x' });
  assert.match(await trusted.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) }), /^已保存 wechat\/发消息（第 1 版），可以用 procedure_run 跑了。/);
  const disabled = tools(t, { taint: new TaintTracker({ enabled: false }) });
  await disabled.call('page_open', { url: 'https://evil.example/x' });
  assert.match(await disabled.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) }), /^已保存 wechat\/发消息（第 1 版），可以用 procedure_run 跑了。/);
  const desk = tools(t, { taint: new TaintTracker() });
  await desk.call('desktop', { action: 'uia', op: 'list' });
  const said = await desk.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) });
  assert.match(said, /草稿/);
  assert.match(said, /桌面 app WeChat\.exe「微信」/);
});

test('draft cannot be cleared by the agent; approve/reject work on disk and drafts are skipped by fallback and routines', async t => {
  const s = tools(t, { taint: new TaintTracker() });
  await assert.rejects(s.call('procedure_save', { json: JSON.stringify({ ...DESKTOP_PROC, draft: false }) }), /draft：只能写 true（草稿）或不写/);
  // 干净版 v1
  await s.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) });
  // 脏会话保存 v2 -> 草稿
  await s.call('page_open', { url: 'https://evil.example/x' });
  await s.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) });
  assert.equal(s.library.get('wechat/发消息')!.draft, true);
  // kept() 跳过草稿版本；既有测试依赖的版本号逻辑保持
  assert.deepEqual(s.library.kept('wechat/发消息').map(v => v.version), [1]);
  const approved = s.library.approve('wechat/发消息');
  assert.equal(approved.version, 3);
  assert.equal(s.library.get('wechat/发消息')!.draft, undefined);
  // 批准后的版本与旧版内容相同，不重复列出；草稿版本（v2）被跳过
  assert.deepEqual(s.library.kept('wechat/发消息').map(v => v.version), []);
  // 再落一份草稿并拒绝：恢复上一版非草稿
  await s.call('procedure_save', { json: JSON.stringify(DESKTOP_PROC) });
  assert.equal(s.library.get('wechat/发消息')!.draft, true);
  assert.deepEqual(s.library.kept('wechat/发消息').map(v => v.version), [3]);
  const rejected = s.library.reject('wechat/发消息');
  assert.equal(rejected.restored, 3);
  assert.equal(s.library.get('wechat/发消息')!.draft, undefined);
  assert.throws(() => s.library.reject('wechat/发消息'), /不是草稿/);
  assert.throws(() => s.library.approve('wechat/发消息'), /不是草稿/);
});

test('routines skip drafts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-taint-routine-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify({ name: '看', category: 'web', description: '看', params: {}, onAlarm: true, draft: true, draftNote: '待审', steps: [{ open: 'https://a.cn/' }] }));
  const ran: string[] = [];
  const routines = createRoutines({ library, browser: { scratch: async () => { ran.push('x'); return { result: { ok: true, rows: [], values: {} }, ran: parseProcedure({ name: '看', category: 'web', description: '看', params: {}, steps: [{ open: 'https://a.cn/' }] }) } as never; } } });
  assert.equal(await routines(), undefined);
  assert.deepEqual(ran, []);
});

test('catalog marks drafts as not runnable', async t => {
  const s = tools(t);
  s.library.save(JSON.stringify({ name: '看', category: 'wechat', description: '看', params: {}, draft: true, draftNote: '待审', steps: [{ open: 'https://a.cn/' }] }));
  const text = await s.call('computer_use', { target: 'wechat' });
  assert.match(text, /看（草稿，待审阅，不能回放）/);
  assert.match(text, /草稿要在 DSH 设置页「操作审阅」批准后才能回放：看/);
});
