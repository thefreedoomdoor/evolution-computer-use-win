// tests/computerAutoDistill.test.ts
// v0.9.0：computer.ts 的自动蒸馏触发钩子——任务走通后落 _drafts 草稿、最后一步失败不触发、污点会话强制标 tainted。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createComputerUse } from '../src/index.ts';
import { TaintTracker } from '../src/procedures/taint.ts';
import { listAutoDrafts, removeAutoDraft } from '../src/procedures/distill.ts';
import type { Page } from '../src/browser/page.ts';
import type { Anchor } from '../src/procedures/format.ts';

interface SetupOptions { trusted?: boolean; failClick?: boolean }

function setup(t: test.TestContext, options: SetupOptions = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-auto-distill-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let lastAnchor: Anchor | undefined;
  let clicks = 0;
  const fakePage = {
    open: async () => {},
    read: async () => '标题 · https://a.cn/list?q=1',
    brief: async () => '标题 · https://a.cn/list?q=1',
    location: async () => '标题 · https://a.cn/list?q=1',
    click: async () => { clicks += 1; if (options.failClick) throw new Error('点不动'); lastAnchor = { role: 'button', name: '查询' }; },
    type: async () => { lastAnchor = { role: 'textbox', name: '关键词' }; },
    press: async () => { lastAnchor = undefined; },
    scroll: async () => {}, wait: async () => {}, has: async () => true,
    extract: async () => [], evaluate: async () => null, shot: async () => Buffer.from('png'),
    takeDialogs: () => [],
    takeAnchor: () => { const anchor = lastAnchor; lastAnchor = undefined; return anchor; },
  } as unknown as Page;
  const browser = {
    run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => work(fakePage, new AbortController().signal),
    status: () => ({ state: 'stopped' as const, binary: 'chrome.exe' }),
    stop: () => {},
  };
  const computer = createComputerUse({
    dataDir, browser: browser as never, inbox: false,
    ...(options.trusted ? { taint: new TaintTracker({ trustedOrigins: ['*'] }) } : {}),
  });
  t.after(() => computer.stop());
  return { dataDir, computer, clicksOf: () => clicks };
}

test('a successful page task distills into a draft under procedures/_drafts without entering the library', async t => {
  const { dataDir, computer } = setup(t, { trusted: true });
  await computer.call('page_open', { url: 'https://a.cn/list?q=1' });
  await computer.call('page_click', { ref: 1 });
  await computer.call('page_type', { ref: 2, text: '蓝色' });
  const drafts = listAutoDrafts(dataDir);
  assert.equal(drafts.length, 1, '第 3 个动作成功后生成 1 份草稿');
  await computer.call('page_press', { key: 'Enter' });
  assert.equal(listAutoDrafts(dataDir).length, 1, '后续动作不重复生成草稿');
  const draft = drafts[0]!;
  assert.equal(draft.draft, true);
  assert.equal(draft.autoDistilled, true);
  assert.equal(draft.tainted, false, '可信来源不标污点');
  assert.deepEqual(draft.riskFlags, []);
  assert.equal(draft.where, 'page');
  assert.equal(draft.name, '自动蒸馏流程');
  assert.equal(draft.category, '自动蒸馏');
  assert.deepEqual(draft.examples, { query: 'q=1', arg_1: '蓝色' });
  assert.deepEqual(Object.keys(draft.params).sort(), ['arg_1', 'query']);
  assert.deepEqual(draft.steps, [
    { open: 'https://a.cn/list?{{query}}' },
    { click: { role: 'button', name: '查询' } },
    { type: { into: { role: 'textbox', name: '关键词' }, text: '{{arg_1}}' } },
  ]);
  const names = computer.library.categories().map(category => category.name);
  assert.equal(names.includes('_drafts'), false, '草稿目录不算分类');
  assert.equal(computer.library.list().length, 0, '草稿不进操作库');
});

test('fewer than three actions or a failed last action writes no draft', async t => {
  const { dataDir, computer } = setup(t, { trusted: true, failClick: true });
  await computer.call('page_open', { url: 'https://a.cn/list?q=1' });
  assert.equal(listAutoDrafts(dataDir).length, 0, '1 个动作不触发');
  await assert.rejects(computer.call('page_click', { ref: 1 }), /点不动/);
  assert.equal(listAutoDrafts(dataDir).length, 0, '失败的最后一步不触发');
  const other = setup(t, { trusted: true });
  await other.computer.call('page_open', { url: 'https://a.cn/x' });
  await other.computer.call('page_click', { ref: 1 });
  assert.equal(listAutoDrafts(other.dataDir).length, 0, '2 个动作不触发');
  await other.computer.call('page_press', { key: 'Enter' });
  assert.equal(listAutoDrafts(other.dataDir).length, 1, '第 3 个动作成功后触发');
});

test('a tainted session forces the tainted flag and riskFlags on the draft', async t => {
  const { dataDir, computer } = setup(t);
  await computer.call('page_open', { url: 'https://a.cn/x' });
  assert.equal(computer.taint.dirty(), true);
  await computer.call('page_click', { ref: 1 });
  await computer.call('page_press', { key: 'Enter' });
  const drafts = listAutoDrafts(dataDir);
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.tainted, true);
  assert.equal(drafts[0]!.riskFlags.includes('tainted'), true);
  assert.equal(drafts[0]!.riskFlags.includes('outward'), false, '普通点击不算外发');
});

test('a running task keeps updating the same draft until the task ends', async t => {
  const { dataDir, computer } = setup(t, { trusted: true });
  await computer.call('page_open', { url: 'https://a.cn/list?q=1' });
  await computer.call('page_click', { ref: 1 });
  await computer.call('page_type', { ref: 2, text: '蓝色' });
  let drafts = listAutoDrafts(dataDir);
  assert.equal(drafts.length, 1);
  const id = drafts[0]!.id;
  assert.equal(drafts[0]!.steps.length, 3);
  await computer.call('page_press', { key: 'Enter' });
  drafts = listAutoDrafts(dataDir);
  assert.equal(drafts.length, 1, '任务进行中不重复生成草稿，而是原地更新同一份');
  assert.equal(drafts[0]!.id, id);
  assert.equal(drafts[0]!.steps.length, 4, '后续成功动作把步骤补进同一份草稿');
  removeAutoDraft(dataDir, id);
  await computer.call('page_open', { url: 'https://a.cn/second' });
  await computer.call('page_click', { ref: 1 });
  await computer.call('page_press', { key: 'Enter' });
  const next = listAutoDrafts(dataDir);
  assert.equal(next.length, 1, '草稿批准/丢弃后，新任务重新开轨迹');
  assert.notEqual(next[0]!.id, id);
  assert.equal((next[0]!.steps[0] as any).open, 'https://a.cn/second');
});

test('page_batch ref steps distill with resolved anchors and retained scripts', async t => {
  const { dataDir, computer } = setup(t, { trusted: true });
  await computer.call('page_open', { url: 'https://a.cn/form' });
  const steps = JSON.stringify([
    { action: 'type', ref: 1, text: '林远' },
    { action: 'click', ref: 2 },
    { action: 'eval', script: 'return 1;' },
  ]);
  await computer.call('page_batch', { steps });
  const drafts = listAutoDrafts(dataDir);
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0]!.steps, [
    { open: 'https://a.cn/form' },
    { type: { into: { role: 'textbox', name: '关键词' }, text: '{{arg_1}}' } },
    { click: { role: 'button', name: '查询' } },
    { script: 'return 1;' },
  ]);
  assert.deepEqual(drafts[0]!.examples, { arg_1: '林远' });
  assert.equal(drafts[0]!.riskFlags.includes('script'), true);
});
