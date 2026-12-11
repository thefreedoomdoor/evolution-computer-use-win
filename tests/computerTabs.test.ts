// tests/computerTabs.test.ts
// Tabs: a popup or window.open'd page is listed and can be adopted. A fake browser + fake targets; no real browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Faults } from '../src/shared/faults.ts';
import { createBrowser } from '../src/browser/browser.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';
import { createProcedureLibrary } from '../src/procedures/library.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Cdp, Target } from '../src/browser/cdp.ts';

function fakeCdp(log: string[], name: string): Cdp {
  let closed = false;
  return { send: async method => { log.push(`${name}:${method}`); return {} as never; }, on: () => () => {}, close: () => { closed = true; }, get closed() { return closed; } };
}
const tab = (id: string, url = 'about:blank'): Target => ({ id, type: 'page', url, title: `标题-${id}`, webSocketDebuggerUrl: `ws://x/${id}` });

test('tabs lists every page target and marks the current one', async () => {
  const log: string[] = [];
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/'), tab('b', 'https://b/')],
    connect: async url => fakeCdp(log, url.endsWith('a') ? 'a' : 'b') });
  await browser.run(page => page.bringToFront()); // adopts tab a
  const tabs = await browser.tabs();
  assert.deepEqual(tabs.map(item => ({ id: item.id, current: item.current })), [{ id: 'a', current: true }, { id: 'b', current: false }]);
  assert.equal(tabs[0].title, '标题-a');
});

test('a real page is preferred over a leftover about:blank when adopting', async () => {
  const log: string[] = [];
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('blank', 'about:blank'), tab('real', 'https://real/')],
    connect: async url => fakeCdp(log, url.endsWith('real') ? 'real' : 'blank') });
  await browser.run(page => page.bringToFront());
  assert.deepEqual(log, ['real:Page.bringToFront'], 'the non-blank tab is adopted');
});

test('switchTab adopts another tab, reconnecting to it and bringing it forward', async () => {
  const log: string[] = [];
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/'), tab('b', 'https://b/')],
    connect: async url => fakeCdp(log, url.endsWith('a') ? 'a' : 'b') });
  await browser.run(page => page.bringToFront());
  log.length = 0;
  await browser.switchTab('b');
  assert.deepEqual(log, ['b:Page.bringToFront'], 'the new tab is connected and brought forward');
  const tabs = await browser.tabs();
  assert.equal(tabs.find(item => item.id === 'b')!.current, true);
});

test('switchTab to the tab already current does nothing', async () => {
  const log: string[] = [];
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/')], connect: async () => fakeCdp(log, 'a') });
  await browser.run(page => page.bringToFront());
  log.length = 0;
  await browser.switchTab('a');
  assert.deepEqual(log, [], 'no reconnect for the tab already in use');
});

test('switchTab refuses a tab id that is gone', async () => {
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/')], connect: async () => fakeCdp([], 'a') });
  await assert.rejects(browser.switchTab('gone'), /没有编号为 gone 的标签页了，先 page_tabs 看当前的标签页/);
});

// --- tool layer ---

function tools(tabs: { id: string; title: string; url: string; current: boolean; windowId?: number }[], switched: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'computer-tabs-'));
  const browser = {
    run: <T>(work: (p: never, s: AbortSignal) => Promise<T>) => work({} as never, new AbortController().signal),
    tabs: async () => tabs,
    switchTab: async (id: string) => { switched.push(id); },
  };
  return { list: computerTools({ browser, library: createProcedureLibrary(dir) } as unknown as ToolsDeps), dir };
}

test('page_tabs prints one numbered line per tab, marking the current one', async () => {
  const { list, dir } = tools([{ id: 'a', title: '首页', url: 'https://a/', current: true }, { id: 'b', title: '登录', url: 'https://b/', current: false }], []);
  try {
    const out = await list.find(tool => tool.name === 'page_tabs')!.execute({}, { signal: new AbortController().signal } as never);
    assert.equal(out.text, '1. 【当前】首页 · https://a/\n2. 登录 · https://b/\n（浏览器没给窗口分组，按标签顺序列出；page_switch 用上面的序号）');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('page_switch switches to the tab at that 1-based index', async () => {
  const switched: string[] = [];
  const { list, dir } = tools([{ id: 'a', title: '首页', url: 'https://a/', current: true }, { id: 'b', title: '登录', url: 'https://b/', current: false }], switched);
  try {
    const out = await list.find(tool => tool.name === 'page_switch')!.execute({ index: 2 }, { signal: new AbortController().signal } as never);
    assert.deepEqual(switched, ['b']);
    assert.equal(out.text, '已切到「登录」· https://b/');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('page_switch refuses an index past the last tab, and a non-integer index', async () => {
  const { list, dir } = tools([{ id: 'a', title: '首页', url: 'https://a/', current: true }], []);
  try {
    const tool = list.find(item => item.name === 'page_switch')!;
    await assert.rejects(tool.execute({ index: 2 }, { signal: new AbortController().signal } as never), /只有 1 个标签页，没有第 2 个/);
    await assert.rejects(tool.execute({ index: 0 }, { signal: new AbortController().signal } as never), /index 是 page_tabs 里的序号，从 1 开始/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the tab tools are absent when the host browser cannot list tabs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'computer-tabs-'));
  try {
    const list = computerTools({ browser: { run: async () => '' }, library: createProcedureLibrary(dir) } as unknown as ToolsDeps);
    assert.equal(list.find(tool => tool.name === 'page_tabs'), undefined);
    assert.equal(list.find(tool => tool.name === 'page_switch'), undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- tab ↔ window grouping ---

test('page_tabs groups tabs by their OS window and numbers them consistently', async () => {
  const { list, dir } = tools([
    { id: 'a', title: '首页', url: 'https://a/', current: true, windowId: 11 },
    { id: 'b', title: '登录', url: 'https://b/', current: false, windowId: 22 },
    { id: 'c', title: '文档', url: 'https://c/', current: false, windowId: 11 },
  ], []);
  try {
    const out = await list.find(tool => tool.name === 'page_tabs')!.execute({}, { signal: new AbortController().signal } as never);
    assert.equal(out.text, '窗口 1（windowId=11）：\n  1. 【当前】首页 · https://a/\n  2. 文档 · https://c/\n窗口 2（windowId=22）：\n  3. 登录 · https://b/');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('page_switch uses the same grouped order as page_tabs', async () => {
  const switched: string[] = [];
  const { list, dir } = tools([
    { id: 'a', title: '首页', url: 'https://a/', current: true, windowId: 11 },
    { id: 'b', title: '登录', url: 'https://b/', current: false, windowId: 22 },
    { id: 'c', title: '文档', url: 'https://c/', current: false, windowId: 11 },
  ], switched);
  try {
    const out = await list.find(tool => tool.name === 'page_switch')!.execute({ index: 2 }, { signal: new AbortController().signal } as never);
    assert.deepEqual(switched, ['c'], 'grouped order is a(1), c(2), b(3)');
    assert.equal(out.text, '已切到「文档」· https://c/');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a single window is one group; a tab without a window id goes under 未分组窗口 last', async () => {
  const one = tools([
    { id: 'a', title: '首页', url: 'https://a/', current: true, windowId: 11 },
    { id: 'b', title: '登录', url: 'https://b/', current: false, windowId: 11 },
  ], []);
  try {
    const out = await one.list.find(tool => tool.name === 'page_tabs')!.execute({}, { signal: new AbortController().signal } as never);
    assert.equal(out.text, '窗口 1（windowId=11）：\n  1. 【当前】首页 · https://a/\n  2. 登录 · https://b/');
  } finally { rmSync(one.dir, { recursive: true, force: true }); }
  const mixed = tools([
    { id: 'a', title: '首页', url: 'https://a/', current: true, windowId: 11 },
    { id: 'b', title: '登录', url: 'https://b/', current: false },
  ], []);
  try {
    const out = await mixed.list.find(tool => tool.name === 'page_tabs')!.execute({}, { signal: new AbortController().signal } as never);
    assert.equal(out.text, '窗口 1（windowId=11）：\n  1. 【当前】首页 · https://a/\n未分组窗口：\n  2. 登录 · https://b/');
  } finally { rmSync(mixed.dir, { recursive: true, force: true }); }
});

test('tabs() carries the window id from Browser.getWindowForTarget; a target without one stays ungrouped', async () => {
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/'), tab('b', 'https://b/')],
    windowIds: async () => new Map([['a', 141]]),
    connect: async () => fakeCdp([], 'x') });
  const tabs = await browser.tabs();
  assert.deepEqual(tabs.map(t => [t.id, t.windowId]), [['a', 141], ['b', undefined]]);
});

test('tabs() stays usable when the window lookup fails (best effort)', async () => {
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/')],
    windowIds: async () => { throw new Error('browser socket gone'); },
    connect: async () => fakeCdp([], 'x') });
  const tabs = await browser.tabs();
  assert.deepEqual(tabs.map(t => [t.id, t.windowId]), [['a', undefined]]);
});
