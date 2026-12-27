// tests/browserClose.test.ts
// page_close 幂等；browser 默认优先内置运行时，缺失时明确失败，系统浏览器只在显式 fallback 下出现。
// 全部用假 runtime 钩子和假 CDP，不联网、不启动真实浏览器。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrowser } from '../src/browser/browser.ts';
import { Faults } from '../src/shared/faults.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';
import type { Cdp, Target } from '../src/browser/cdp.ts';
import { BrowserRuntimeError, type BundledRuntimeInfo, type ChromiumManifest, type RuntimeStatus } from '../src/browser/runtime.ts';

const tab = (id: string): Target => ({ id, type: 'page', url: `https://example.test/${id}`, title: `标题-${id}`, webSocketDebuggerUrl: `ws://x/${id}` });
function fakeCdp(log: string[], name: string): Cdp {
  let closed = false;
  return { send: async method => { log.push(`${name}:${method}`); return {} as never; }, on: () => () => {}, close: () => { closed = true; log.push(`${name}:close`); }, get closed() { return closed; } };
}
const CTX = { signal: new AbortController().signal };

test('page_close is idempotent when the browser is not running', async () => {
  let closed = 0;
  const browser = createBrowser({ profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 0, close: async () => { closed++; } });
  assert.deepEqual(await browser.closePage('t1'), { closed: false, id: 't1' });
  assert.deepEqual(await browser.closePage(), { closed: false, id: null });
  assert.equal(closed, 0);
});

test('page_close closes a listed tab by id and a repeat is a no-op', async () => {
  let list: Target[] = [tab('a'), tab('b')];
  const closed: string[] = [];
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => list,
    close: async (_port, id) => { closed.push(id); list = list.filter(entry => entry.id !== id); },
  });
  assert.deepEqual(await browser.closePage('b'), { closed: true, id: 'b' });
  assert.deepEqual(closed, ['b']);
  assert.deepEqual(await browser.closePage('b'), { closed: false, id: 'b' });
  assert.deepEqual(closed, ['b'], 'the second call does not close anything again');
});

test('without an id page_close closes the main tab, else the only tab, else returns closed:false', async () => {
  let list: Target[] = [tab('a'), tab('b')];
  const closed: string[] = [];
  const log: string[] = [];
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => list,
    close: async (_port, id) => { closed.push(id); list = list.filter(entry => entry.id !== id); },
    connect: async url => fakeCdp(log, url.endsWith('/a') ? 'a' : 'b'),
  });
  assert.deepEqual(await browser.closePage(), { closed: false, id: null }, 'two tabs and no main tab is ambiguous');
  assert.deepEqual(closed, []);

  await browser.run(page => page.bringToFront()); // adopts tab a as the main tab
  assert.deepEqual(await browser.closePage(), { closed: true, id: 'a' }, 'no id closes the main tab');
  assert.deepEqual(await browser.closePage(), { closed: true, id: 'b' }, 'then the only remaining tab');
  assert.deepEqual(await browser.closePage(), { closed: false, id: null });
  assert.deepEqual(closed, ['a', 'b']);
});

test('closing a tab that is already gone drops the main pointer without error', async () => {
  let list: Target[] = [tab('a')];
  const closed: string[] = [];
  const log: string[] = [];
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => list, close: async (_port, id) => { closed.push(id); },
    connect: async () => fakeCdp(log, 'a'),
  });
  await browser.run(page => page.bringToFront());
  list = [];
  assert.deepEqual(await browser.closePage('a'), { closed: false, id: 'a' });
  assert.equal(closed.length, 0);
  assert.equal(browser.status().state, 'stopped', 'the main pointer was dropped');
  assert.deepEqual(await browser.closePage('a'), { closed: false, id: 'a' });
});

test('page_close tool returns the idempotent text and rejects an empty id', async () => {
  const calls: (string | undefined)[] = [];
  let step = 0;
  const browser = {
    run: async () => '',
    closePage: async (id?: string) => {
      calls.push(id);
      step++;
      if (step === 1) return { closed: true, id: id ?? 'a' };
      if (step === 2) return { closed: false, id: id ?? null };
      return { closed: false, id: null };
    },
  };
  const tools = computerTools({ browser, library: { dir: 'D:/stub/operations' }, routines: async () => undefined, health: () => [] } as unknown as ToolsDeps);
  const close = tools.find(tool => tool.name === 'page_close');
  assert.ok(close, 'page_close is offered when the browser has closePage');
  assert.equal((await close.execute({ id: ' t1 ' }, CTX)).text, '已关闭标签页 t1。');
  assert.deepEqual(calls, ['t1']);
  assert.equal((await close.execute({ id: 'gone' }, CTX)).text, '标签页 gone 已经关闭（幂等，没有报错）。');
  assert.equal((await close.execute({}, CTX)).text, '标签页 已经关闭（幂等，没有报错）。');
  await assert.rejects(close.execute({ id: '   ' }, CTX), /\[PAGE_INVALID_ARG\] id 不能是空字符串/);

  const without = computerTools({ browser: { run: async () => '' }, library: { dir: 'D:/stub/operations' }, routines: async () => undefined, health: () => [] } as unknown as ToolsDeps);
  assert.equal(without.some(tool => tool.name === 'page_close'), false, 'no page_close without closePage');
});

test('the default browser path is the bundled runtime, not a system browser lookup', async () => {
  const calls: string[] = [];
  const manifest: ChromiumManifest = {
    schema: 1, name: 'chromium-headless-shell', platform: 'win64', version: '1.0.0',
    entry: 'chromium-headless-shell.exe', entrySha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64),
    sourceUrl: 'https://example.invalid/x', license: 'BSD-3-Clause', sbom: 'sbom.json',
  };
  const info: BundledRuntimeInfo = {
    source: 'bundled', binary: 'bundled.exe', version: '1.0.0', root: 'C:\\vendor\\chromium',
    manifestPath: 'C:\\vendor\\chromium\\manifest.json', manifest,
  };
  let statusCalls = 0;
  const ready: RuntimeStatus = { state: 'ready', source: 'bundled', binary: 'bundled.exe', version: '1.0.0' };
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), running: async () => 0,
    runtime: {
      status: () => { statusCalls++; return ready; },
      verify: async () => { calls.push('verify'); return info; },
      launch: async (binary, profileDir) => { calls.push(`launch:${binary}:${profileDir}`); return 4321; },
      configure: async () => { calls.push('configure'); },
    },
    targets: async port => { calls.push(`targets:${port}`); return [tab('a')]; },
    windowIds: async () => new Map(),
  });
  const tabs = await browser.tabs();
  assert.deepEqual(tabs.map(entry => entry.id), ['a']);
  assert.deepEqual(calls, ['verify', 'launch:bundled.exe:P', 'targets:4321']);
  assert.equal(statusCalls, 1);
  assert.deepEqual(browser.status(), { state: 'stopped', binary: 'bundled.exe', source: 'bundled', version: '1.0.0', headed: false });
});

test('a missing bundled runtime fails with its exact code and hint instead of falling back to the system browser', async () => {
  const calls: string[] = [];
  const missing: RuntimeStatus = { state: 'missing', source: 'bundled', binary: null, version: null, code: 'BROWSER_RUNTIME_MISSING', detail: '找不到内置浏览器清单 X', hint: '运行 fetch 脚本' };
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), running: async () => 0,
    runtime: { status: () => missing, verify: async () => { calls.push('verify'); return {} as BundledRuntimeInfo; }, launch: async () => { calls.push('launch'); return 1; } },
    targets: async () => { calls.push('targets'); return []; },
  });
  const st = browser.status();
  assert.equal(st.state, 'missing');
  assert.equal(st.source, 'bundled');
  assert.equal(st.code, 'BROWSER_RUNTIME_MISSING');
  assert.equal(st.detail, missing.detail);
  assert.equal(st.hint, missing.hint);
  await assert.rejects(browser.tabs(), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_RUNTIME_MISSING');
    assert.equal(error.message, '[BROWSER_RUNTIME_MISSING] 找不到内置浏览器清单 X；修复：运行 fetch 脚本');
    return true;
  });
  assert.deepEqual(calls, [], 'no verify, launch or target lookup happens for a missing runtime');
});

test('a system browser is reported only behind an explicit fallback flag', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-edge-'));
  const edge = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  mkdirSync(join(root, 'Microsoft', 'Edge', 'Application'), { recursive: true });
  writeFileSync(edge, '');
  const keys = ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'] as const;
  const saved = keys.map(key => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = root;
  const savedAllow = process.env['EVOCU_BROWSER_ALLOW_SYSTEM'];
  delete process.env['EVOCU_BROWSER_ALLOW_SYSTEM'];
  try {
    const missing: RuntimeStatus = { state: 'missing', source: 'bundled', binary: null, version: null, code: 'BROWSER_RUNTIME_MISSING', detail: '无内置', hint: 'hint' };
    const plain = createBrowser({ profileDir: 'P', faults: new Faults(), runtime: { status: () => missing } });
    const plainStatus = plain.status();
    assert.equal(plainStatus.state, 'missing');
    assert.equal(plainStatus.source, 'bundled');
    assert.equal(plainStatus.binary, null);

    const allowed = createBrowser({ profileDir: 'P', faults: new Faults(), runtime: { status: () => missing }, allowSystemFallback: true });
    const allowedStatus = allowed.status();
    assert.equal(allowedStatus.state, 'stopped');
    assert.equal(allowedStatus.source, 'system');
    assert.equal(allowedStatus.binary, edge);
    assert.equal(allowedStatus.version, null);

    process.env['EVOCU_BROWSER_ALLOW_SYSTEM'] = '1';
    const viaEnv = createBrowser({ profileDir: 'P', faults: new Faults(), runtime: { status: () => missing } });
    assert.equal(viaEnv.status().source, 'system');
  } finally {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (savedAllow === undefined) delete process.env['EVOCU_BROWSER_ALLOW_SYSTEM']; else process.env['EVOCU_BROWSER_ALLOW_SYSTEM'] = savedAllow;
    rmSync(root, { recursive: true, force: true });
  }
});
