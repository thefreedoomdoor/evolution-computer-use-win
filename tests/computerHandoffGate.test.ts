// tests/computerHandoffGate.test.ts
// v0.8.0：computer.ts 的 handoff 拦截（HANDOFF_ACTIVE）、继续恢复与污点接线。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createComputerUse } from '../src/index.ts';
import type { Page } from '../src/browser/page.ts';

function setup(t: test.TestContext, page: Partial<Page> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-handoff-gate-')); t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const calls: string[] = [];
  const fakePage = {
    open: async (url: string) => { calls.push(`open ${url}`); },
    read: async () => '页 · https://a.cn/',
    brief: async () => '页 · https://a.cn/',
    location: async () => '标题 · https://a.cn/',
    click: async () => { calls.push('click'); },
    type: async () => {}, press: async () => {}, scroll: async () => {}, wait: async () => {}, has: async () => true,
    extract: async () => [], evaluate: async () => null, shot: async () => Buffer.from('png'), takeDialogs: () => [],
    ...page,
  } as unknown as Page;
  const browser = { run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => work(fakePage, new AbortController().signal), status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), scratch: async () => '', show: async () => {}, stop: () => {} };
  const computer = createComputerUse({ dataDir, browser: browser as never });
  t.after(() => computer.stop());
  return { dataDir, computer, calls };
}

test('handoff blocks other tools with HANDOFF_ACTIVE until the user continues, then the run resumes', async t => {
  const { dataDir, computer, calls } = setup(t);
  await computer.call('procedure_save', { json: JSON.stringify({ name: '登记', category: 'web', description: '登记', params: {}, steps: [{ open: 'https://a.cn/' }, { handoff: { prompt: '请扫码登录' } }, { click: { role: 'button', name: '好' } }] }) });
  const running = computer.call('procedure_run', { path: 'web/登记' });
  for (let i = 0; i < 100 && !computer.handoffState(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  const state = computer.handoffState();
  assert.ok(state, 'handoff 开始后 state 非空');
  assert.equal(state!.prompt, '请扫码登录');
  assert.equal(state!.path, 'web/登记');
  assert.equal(state!.step, 2);
  assert.equal(existsSync(join(dataDir, 'handoff.json')), true, 'handoff.json 写给设置页');
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'handoff.json'), 'utf8')).prompt, '请扫码登录');
  const blocked = await computer.call('page_read', {}).then(() => undefined, (error: Error) => error.message);
  assert.match(String(blocked), /^HANDOFF_ACTIVE：用户正在手动操作：请扫码登录。等用户在 DSH 设置页点「继续」后再调用 page_read$/);
  assert.equal(await computer.call('computer_use', {}).then(() => 'ok', () => 'err'), 'ok', 'computer_use 在 handoff 中仍可读目录');
  assert.equal(calls.includes('click'), false, '用户继续前不执行后续步骤');
  assert.equal(computer.handoffContinue(), true);
  const done = await running;
  assert.match(done.text, /做完了|完成/);
  assert.equal(calls.includes('click'), true);
  assert.equal(computer.handoffState(), null);
  assert.equal(existsSync(join(dataDir, 'handoff.json')), false, '结束后清理 handoff.json');
});

test('cancelling a handoff fails the run with HANDOFF_CANCELLED and releases the tool gate', async t => {
  const { computer } = setup(t);
  await computer.call('procedure_save', { json: JSON.stringify({ name: '登记', category: 'web', description: '登记', params: {}, steps: [{ open: 'https://a.cn/' }, { handoff: { prompt: '请扫码' } }, { click: { role: 'button', name: '好' } }] }) });
  const running = computer.call('procedure_run', { path: 'web/登记' });
  for (let i = 0; i < 100 && !computer.handoffState(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(computer.handoffCancel(), true);
  const out = await running;
  assert.match(out.text, /HANDOFF_CANCELLED：用户取消了手动接管，已停在这一步/);
  assert.equal(computer.handoffState(), null);
  assert.equal((await computer.call('page_read', {})).text.includes('页'), true, '取消后工具恢复');
});

test('taint wiring: reading an untrusted page marks the session and a risky save becomes a draft', async t => {
  const { computer } = setup(t);
  assert.equal(computer.taint.dirty(), false);
  await computer.call('page_open', { url: 'https://evil.example/x' });
  assert.equal(computer.taint.dirty(), true);
  assert.match(computer.taint.summary(), /网页 https:\/\/a\.cn/, '来源取页面实际 origin');
  const said = await computer.call('procedure_save', { json: JSON.stringify({ name: '发', category: 'web', description: '发', params: {}, steps: [{ open: 'https://a.cn/' }, { press: 'Enter', outward: true }] }) });
  assert.match(said.text, /^已保存 web\/发（第 1 版，草稿）。/);
  await assert.rejects(computer.call('procedure_run', { path: 'web/发' }), /PROCEDURE_DRAFT：web\/发 是草稿/);
});
