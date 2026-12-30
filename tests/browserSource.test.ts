// tests/browserSource.test.ts
// 浏览器来源偏好（browser-ui.json）、systemFallback 与系统默认浏览器只读桥接。
// 全部用临时目录、本地假 HTTP + 假 CDP WebSocket：不联网、不启动真实浏览器。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { createBrowser, readBrowserSourcePref, parseBrowserSourcePref, type BrowserSourcePref } from '../src/browser/browser.ts';
import { BridgeError, bridgeTabSocket, listBridgeTabs } from '../src/browser/bridge.ts';
import type { Page } from '../src/browser/page.ts';
import type { RuntimeStatus } from '../src/browser/runtime.ts';
import { Faults } from '../src/shared/faults.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';

const DEFAULTS: BrowserSourcePref = { source: 'bundled', systemFallback: false, bridge: { port: 9222, tabId: '' } };
const CTX = { signal: new AbortController().signal };

function tempDir(t: test.TestContext, prefix = 'evocu-browser-source-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePref(dataDir: string, value: unknown): void {
  writeFileSync(join(dataDir, 'browser-ui.json'), typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function bridgeBrowser(t: test.TestContext, port: number, tabId: string): ReturnType<typeof createBrowser> {
  const dataDir = tempDir(t);
  writePref(dataDir, { headed: false, source: 'system-bridge', systemFallback: false, bridge: { port, tabId } });
  const browser = createBrowser({ dataDir, profileDir: join(dataDir, 'browser'), faults: new Faults() });
  t.after(() => browser.stop());
  return browser;
}

async function unusedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function startHttp(t: test.TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<number> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const port = (server.address() as { port: number }).port;
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return port;
}

interface FakeTab { id: string; title: string; url: string }
interface FakeBridge {
  port: number;
  tabs: FakeTab[];
  connections: WsSocket[];
  requests: string[];
  close(): Promise<void>;
}

function cdpReply(method: string, params: Record<string, unknown>): { result?: unknown; error?: { message: string } } {
  if (method === 'Runtime.evaluate') {
    const expression = typeof params['expression'] === 'string' ? params['expression'] : '';
    if (expression.includes('({ title: document.title, url: location.href })')) {
      return { result: { result: { value: { title: '示例标题', url: 'https://example.test/page' } } } };
    }
    if (expression.includes('window.__evolutionCU.snapshot(')) {
      return { result: { result: { value: { url: 'https://example.test/page', title: '示例标题', controls: [{ ref: 1, role: 'button', name: '确定', view: true, value: '' }], text: '页面正文' } } } };
    }
    if (expression.includes('window.__evolutionCU.has(')) return { result: { result: { value: true } } };
    if (expression.includes('window.__evolutionCU.extract(')) return { result: { result: { value: [{ 标题: '第一条' }] } } };
    return { result: { result: { value: null } } };
  }
  if (method === 'Page.captureScreenshot') return { result: { data: Buffer.from('fake-png').toString('base64') } };
  return { result: {} };
}

async function startFakeBridge(t: test.TestContext, initial: FakeTab[] = [{ id: 'tab-a', title: '示例标签页', url: 'https://example.test/page' }]): Promise<FakeBridge> {
  const wsServer = new WebSocketServer({ port: 0 });
  await new Promise<void>(resolve => wsServer.once('listening', () => resolve()));
  const wsPort = (wsServer.address() as { port: number }).port;
  const tabs = initial.map(tab => ({ ...tab }));
  const connections: WsSocket[] = [];
  const requests: string[] = [];
  wsServer.on('connection', socket => {
    connections.push(socket);
    socket.on('message', raw => {
      let message: { id?: number; method?: string; params?: Record<string, unknown> };
      try { message = JSON.parse(String(raw)); } catch { return; }
      if (typeof message.id !== 'number' || typeof message.method !== 'string') return;
      socket.send(JSON.stringify({ id: message.id, ...cdpReply(message.method, message.params ?? {}) }));
    });
  });
  const httpServer = createServer((request, response) => {
    requests.push(`${request.method ?? 'GET'} ${request.url ?? ''}`);
    if (request.url === '/json/list') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify([
        ...tabs.map(tab => ({ id: tab.id, type: 'page', title: tab.title, url: tab.url, webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/${tab.id}` })),
        { id: 'sw-1', type: 'service_worker', title: 'sw', url: 'https://example.test/sw.js', webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/page/sw` },
      ]));
      return;
    }
    if (request.url === '/json/version') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ Browser: 'Chrome/159.0', webSocketDebuggerUrl: `ws://127.0.0.1:${wsPort}/devtools/browser/1` }));
      return;
    }
    if (request.url === '/json/new' || request.url?.startsWith('/json/close/') || request.url?.startsWith('/json/activate/')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{}');
      return;
    }
    response.writeHead(404, { 'content-type': 'text/plain' });
    response.end('not found');
  });
  await new Promise<void>((resolve, reject) => { httpServer.once('error', reject); httpServer.listen(0, '127.0.0.1', () => resolve()); });
  const port = (httpServer.address() as { port: number }).port;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    for (const socket of connections) { try { socket.terminate(); } catch { /* already gone */ } }
    await new Promise<void>(resolve => wsServer.close(() => resolve()));
    httpServer.closeAllConnections();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  };
  t.after(() => close());
  return { port, tabs, connections, requests, close };
}

// --- 1. browser-ui.json 偏好解析 ---

test('readBrowserSourcePref 缺文件、坏 JSON、非对象都回到默认值', t => {
  const dir = tempDir(t);
  assert.deepEqual(readBrowserSourcePref(dir), DEFAULTS);
  writePref(dir, '{not json');
  assert.deepEqual(readBrowserSourcePref(dir), DEFAULTS);
  writePref(dir, '[]');
  assert.deepEqual(readBrowserSourcePref(dir), DEFAULTS);
  writePref(dir, 'null');
  assert.deepEqual(readBrowserSourcePref(dir), DEFAULTS);
  writePref(dir, '"text"');
  assert.deepEqual(readBrowserSourcePref(dir), DEFAULTS);
  writePref(dir, { headed: true, autoInstall: false });
  assert.deepEqual(readBrowserSourcePref(dir), DEFAULTS, '只有 headed/autoInstall 时来源保持默认');
});

test('readBrowserSourcePref 读取 source / systemFallback / bridge.port / bridge.tabId，并宽容坏字段', t => {
  const dir = tempDir(t);
  writePref(dir, {
    headed: true, autoInstall: false, source: 'system-bridge', systemFallback: true,
    bridgeConsent: { at: '2026-12-30T00:00:00.000Z', version: '0.8.0' },
    bridge: { port: 9333, tabId: 'TAB-1' },
  });
  assert.deepEqual(readBrowserSourcePref(dir), { source: 'system-bridge', systemFallback: true, bridge: { port: 9333, tabId: 'TAB-1' } });

  writeFileSync(join(dir, 'browser-ui.json'), '\uFEFF' + JSON.stringify({ source: 'system-bridge', bridge: { port: 9444, tabId: 't' } }), 'utf8');
  assert.deepEqual(readBrowserSourcePref(dir), { source: 'system-bridge', systemFallback: false, bridge: { port: 9444, tabId: 't' } });

  assert.deepEqual(parseBrowserSourcePref({ source: 'edge', systemFallback: 'yes', bridge: 'x' }), DEFAULTS);
  assert.deepEqual(parseBrowserSourcePref({ source: 'system-bridge' }), { source: 'system-bridge', systemFallback: false, bridge: { port: 9222, tabId: '' } });
  for (const bad of [0, -1, 65536, 9222.5, '9333', null, true]) {
    assert.equal(parseBrowserSourcePref({ bridge: { port: bad, tabId: 5 } }).bridge.port, 9222, `port ${String(bad)} falls back to 9222`);
  }
  assert.equal(parseBrowserSourcePref({ bridge: { tabId: 5 } }).bridge.tabId, '');
});

// --- 2. systemFallback 偏好 ---

test('systemFallback=true 且内置运行时不可用时允许系统 Edge/Chrome fallback，关闭时保持缺失', t => {
  const root = tempDir(t, 'evocu-fallback-');
  const edge = join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
  mkdirSync(join(root, 'Microsoft', 'Edge', 'Application'), { recursive: true });
  writeFileSync(edge, '');
  const keys = ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'] as const;
  const saved = keys.map(key => [key, process.env[key]] as const);
  for (const key of keys) process.env[key] = root;
  const savedAllow = process.env['EVOCU_BROWSER_ALLOW_SYSTEM'];
  delete process.env['EVOCU_BROWSER_ALLOW_SYSTEM'];
  t.after(() => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (savedAllow === undefined) delete process.env['EVOCU_BROWSER_ALLOW_SYSTEM']; else process.env['EVOCU_BROWSER_ALLOW_SYSTEM'] = savedAllow;
  });
  const missing: RuntimeStatus = { state: 'missing', source: 'bundled', binary: null, version: null, code: 'BROWSER_RUNTIME_MISSING', detail: '无内置', hint: 'hint' };
  const pref = (systemFallback: boolean): BrowserSourcePref => ({ source: 'bundled', systemFallback, bridge: { port: 9222, tabId: '' } });

  const allowed = createBrowser({ profileDir: join(root, 'p1'), faults: new Faults(), runtime: { status: () => missing }, uiPref: () => pref(true) });
  assert.equal(allowed.status().state, 'stopped');
  assert.equal(allowed.status().source, 'system');
  assert.equal(allowed.status().binary, edge);
  assert.equal(allowed.status().version, null);

  const plain = createBrowser({ profileDir: join(root, 'p2'), faults: new Faults(), runtime: { status: () => missing }, uiPref: () => pref(false) });
  assert.equal(plain.status().state, 'missing');
  assert.equal(plain.status().source, 'bundled');
  assert.equal(plain.status().binary, null);

  // 同一判定也来自 <dataDir>/browser-ui.json（不注入 uiPref 钩子）。
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  writePref(dataDir, { source: 'bundled', systemFallback: true, bridge: { port: 9222, tabId: '' } });
  const fromFile = createBrowser({ dataDir, profileDir: join(dataDir, 'browser'), faults: new Faults(), runtime: { status: () => missing } });
  assert.equal(fromFile.status().state, 'stopped');
  assert.equal(fromFile.status().source, 'system');
  assert.equal(fromFile.status().binary, edge);
});

// --- 3. 桥接辅助函数 ---

test('listBridgeTabs 只映射 page 标签，bridgeTabSocket 取所选标签页的 websocket', async t => {
  const bridge = await startFakeBridge(t, [
    { id: 'tab-a', title: '标签 A', url: 'https://example.test/a' },
    { id: 'tab-b', title: '标签 B', url: 'https://example.test/b' },
  ]);
  assert.deepEqual(await listBridgeTabs(bridge.port), [
    { id: 'tab-a', title: '标签 A', url: 'https://example.test/a' },
    { id: 'tab-b', title: '标签 B', url: 'https://example.test/b' },
  ]);
  const ws = await bridgeTabSocket(bridge.port, 'tab-b');
  assert.match(ws, /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/page\/tab-b$/);
  await assert.rejects(bridgeTabSocket(bridge.port, 'no-such-tab'), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, 'BRIDGE_TAB_MISSING');
    assert.equal(error.message, 'BRIDGE_TAB_MISSING：选中的标签页已经不在（no-such-tab），请在设置页重新选择标签页');
    return true;
  });
  await assert.rejects(bridgeTabSocket(bridge.port, 'sw-1'), (error: unknown) => {
    assert.equal((error as BridgeError).message, 'BRIDGE_TAB_MISSING：选中的标签页已经不在（sw-1），请在设置页重新选择标签页');
    return true;
  });
  assert.equal(bridge.requests.every(request => request === 'GET /json/list'), true);
});

test('端口连不上或 /json/list 非 2xx 时桥接辅助函数精确报 BRIDGE_NOT_READY', async t => {
  const port = await unusedPort();
  const expected = `BRIDGE_NOT_READY：连不上本机浏览器调试端口（127.0.0.1:${port}）；请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${port}），插件不会启动或修改你的浏览器`;
  await assert.rejects(listBridgeTabs(port), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, 'BRIDGE_NOT_READY');
    assert.equal(error.message, expected);
    return true;
  });
  await assert.rejects(bridgeTabSocket(port, 'tab-a'), (error: unknown) => {
    assert.equal((error as Error).message, expected);
    return true;
  });

  const badPort = await startHttp(t, (_request, response) => { response.writeHead(503, { 'content-type': 'text/plain' }); response.end('down'); });
  const badExpected = `BRIDGE_NOT_READY：连不上本机浏览器调试端口（127.0.0.1:${badPort}）；请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${badPort}），插件不会启动或修改你的浏览器`;
  await assert.rejects(listBridgeTabs(badPort), (error: unknown) => {
    assert.equal((error as Error).message, badExpected);
    return true;
  });
  await assert.rejects(bridgeTabSocket(badPort, 'tab-a'), (error: unknown) => {
    assert.equal((error as Error).message, badExpected);
    return true;
  });
});

// --- 4. 只读单标签桥接 ---

test('桥接模式只读操作成功，写操作全部 BRIDGE_READ_ONLY 且不重连不打断连接', async t => {
  const bridge = await startFakeBridge(t);
  const browser = bridgeBrowser(t, bridge.port, 'tab-a');

  assert.equal(await browser.run(page => page.read()), '示例标题 · https://example.test/page\n[1] button 确定\n—— 页面文字 ——\n页面正文');
  assert.equal(await browser.run(page => page.brief()), '示例标题 · https://example.test/page\n[1] button 确定\n—— 页面文字 ——\n页面正文');
  assert.equal(await browser.run(page => page.location()), '示例标题 · https://example.test/page');
  assert.equal(await browser.run(page => page.has({ text: '页面正文' })), true);
  await browser.run(page => page.wait({ text: '页面正文' }, 1000));
  assert.deepEqual(await browser.run(page => page.extract({ list: { css: 'li' }, fields: { title: { css: 'a' } } })), [{ 标题: '第一条' }]);
  assert.deepEqual(await browser.run(page => page.shot()), Buffer.from('fake-png'));
  assert.match(await browser.run(page => page.delta!()), /^示例标题 · https:\/\/example\.test\/page/);
  assert.deepEqual(await browser.run(async page => page.takeDialogs()), []);
  const connectionsAfterRead = bridge.connections.length;
  assert.equal(connectionsAfterRead, 1, '一次连接服务所有只读调用');

  const readOnlyAction = 'BRIDGE_READ_ONLY：桥接模式只读：不点击、不输入、不切标签页';
  const forbidden: Array<{ name: string; call: (page: Page) => Promise<unknown> }> = [
    { name: 'click', call: page => page.click({ ref: 1 }) },
    { name: 'type', call: page => page.type({ ref: 1 }, 'hi') },
    { name: 'press', call: page => page.press('Enter') },
    { name: 'scroll', call: page => page.scroll('down') },
    { name: 'bringToFront', call: page => page.bringToFront() },
  ];
  for (const entry of forbidden) {
    await assert.rejects(browser.run(page => entry.call(page)), (error: unknown) => {
      assert.ok(error instanceof BridgeError, `${entry.name} throws BridgeError`);
      assert.equal(error.code, 'BRIDGE_READ_ONLY');
      assert.equal(error.message, readOnlyAction, entry.name);
      return true;
    });
  }
  await assert.rejects(browser.run(page => page.evaluate('return 1', {})), (error: unknown) => {
    assert.equal((error as Error).message, 'BRIDGE_READ_ONLY：桥接模式只读：不执行页面脚本');
    return true;
  });
  await assert.rejects(browser.run(page => page.open('https://example.test/next')), (error: unknown) => {
    assert.equal((error as Error).message, 'BRIDGE_READ_ONLY：桥接模式只读：不打开或切换页面');
    return true;
  });

  assert.equal(bridge.connections.length, connectionsAfterRead, '被拒绝的写操作不断开、不重连');
  assert.equal(await browser.run(page => page.location()), '示例标题 · https://example.test/page', '拒绝后仍可继续只读');
  assert.equal(bridge.requests.some(request => /\/json\/(new|close|activate)/.test(request)), false, '桥接模式从不新开、关闭或切换标签页');
});

test('桥接模式 tabs 只读列出标签，switchTab/closePage/scratch/show 报 BRIDGE_READ_ONLY', async t => {
  const bridge = await startFakeBridge(t);
  const browser = bridgeBrowser(t, bridge.port, 'tab-a');
  await browser.run(page => page.location());

  assert.deepEqual(await browser.tabs(), [{ id: 'tab-a', title: '示例标签页', url: 'https://example.test/page', current: true }]);
  const readOnlyAction = 'BRIDGE_READ_ONLY：桥接模式只读：不点击、不输入、不切标签页';
  await assert.rejects(browser.switchTab('tab-a'), (error: unknown) => { assert.equal((error as Error).message, readOnlyAction); return true; });
  await assert.rejects(browser.closePage(), (error: unknown) => { assert.equal((error as Error).message, readOnlyAction); return true; });
  await assert.rejects(browser.closePage('tab-a'), (error: unknown) => { assert.equal((error as Error).message, readOnlyAction); return true; });
  await assert.rejects(browser.show(), (error: unknown) => { assert.equal((error as Error).message, readOnlyAction); return true; });
  await assert.rejects(browser.scratch(async () => 'x'), (error: unknown) => {
    assert.equal((error as Error).message, 'BRIDGE_READ_ONLY：桥接模式只读：不打开或切换页面');
    return true;
  });
  assert.equal(bridge.requests.some(request => /\/json\/(new|close|activate)/.test(request)), false);
});

test('桥接模式 status 报 source=bridge 与只读桥接 detail', async t => {
  const bridge = await startFakeBridge(t);
  const browser = bridgeBrowser(t, bridge.port, 'tab-a');
  const before = browser.status();
  assert.equal(before.source, 'bridge');
  assert.equal(before.state, 'stopped');
  assert.equal(before.binary, null);
  assert.equal(before.detail, `只读桥接：tab-a（127.0.0.1:${bridge.port}）`);

  await browser.run(page => page.location());
  assert.deepEqual(browser.status(), {
    state: 'running', binary: null, source: 'bridge', version: null,
    detail: `只读桥接：示例标签页（127.0.0.1:${bridge.port}）`,
  });
});

test('桥接端口没监听报精确的 BRIDGE_NOT_READY，status 给出同文 detail/hint', async t => {
  const port = await unusedPort();
  const browser = bridgeBrowser(t, port, 'tab-a');
  const expected = `BRIDGE_NOT_READY：连不上本机浏览器调试端口（127.0.0.1:${port}）；请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${port}），插件不会启动或修改你的浏览器`;
  await assert.rejects(browser.run(page => page.read()), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, 'BRIDGE_NOT_READY');
    assert.equal(error.message, expected);
    return true;
  });
  const detail = `连不上本机浏览器调试端口（127.0.0.1:${port}）；请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${port}），插件不会启动或修改你的浏览器`;
  const status = browser.status();
  assert.equal(status.source, 'bridge');
  assert.equal(status.state, 'missing');
  assert.equal(status.code, 'BRIDGE_NOT_READY');
  assert.equal(status.detail, detail);
  assert.equal(status.hint, detail);
  assert.equal(status.binary, null);
});

test('桥接未选标签页时首次操作报精确的 BRIDGE_NOT_READY（即使端口没监听）', async t => {
  const port = await unusedPort();
  const browser = bridgeBrowser(t, port, '');
  await assert.rejects(browser.run(page => page.read()), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, 'BRIDGE_NOT_READY');
    assert.equal(error.message, 'BRIDGE_NOT_READY：还没有选择要只读的标签页，请先在 DSH 设置页「浏览器来源」里点「检测端口 / 刷新标签页」并选中一个标签页');
    return true;
  });
  const status = browser.status();
  assert.equal(status.source, 'bridge');
  assert.equal(status.state, 'missing');
  assert.equal(status.code, 'BRIDGE_NOT_READY');
  assert.equal(status.detail, '还没有选择要只读的标签页，请先在 DSH 设置页「浏览器来源」里点「检测端口 / 刷新标签页」并选中一个标签页');
});

test('桥接选中的标签页不见了报精确的 BRIDGE_TAB_MISSING，status 同步反映', async t => {
  const bridge = await startFakeBridge(t);
  const browser = bridgeBrowser(t, bridge.port, 'tab-gone');
  await assert.rejects(browser.run(page => page.read()), (error: unknown) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, 'BRIDGE_TAB_MISSING');
    assert.equal(error.message, 'BRIDGE_TAB_MISSING：选中的标签页已经不在（tab-gone），请在设置页重新选择标签页');
    return true;
  });
  const status = browser.status();
  assert.equal(status.source, 'bridge');
  assert.equal(status.state, 'missing');
  assert.equal(status.code, 'BRIDGE_TAB_MISSING');
  assert.equal(status.detail, '选中的标签页已经不在（tab-gone），请在设置页重新选择标签页');
  assert.equal(status.hint, '请先在 DSH 设置页「浏览器来源」里点「刷新标签页」并重新选中一个标签页');
});

test('桥接 stop 只断开连接，不关闭、不新开用户浏览器的标签页，之后可重新连接', async t => {
  const bridge = await startFakeBridge(t);
  const browser = bridgeBrowser(t, bridge.port, 'tab-a');
  assert.equal(await browser.run(page => page.location()), '示例标题 · https://example.test/page');
  assert.equal(bridge.connections.length, 1);
  browser.stop();
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(bridge.connections.length, 1);
  assert.equal(bridge.requests.some(request => /\/json\/(new|close|activate)/.test(request)), false, 'stop 不调用任何关闭/新开接口');
  assert.equal(await browser.run(page => page.location()), '示例标题 · https://example.test/page', '重新连接同一标签页');
  assert.equal(bridge.connections.length, 2);
});

// --- 5. 工具层失败路径（不动连接、不重试） ---

test('page_click / page_eval / page_open 在桥接模式按精确只读文案失败且不影响后续读取', async t => {
  const bridge = await startFakeBridge(t);
  const browser = bridgeBrowser(t, bridge.port, 'tab-a');
  const tools = computerTools({ browser, library: { dir: 'D:/stub/operations' }, routines: async () => undefined, health: () => [] } as unknown as ToolsDeps);
  const tool = (name: string) => {
    const found = tools.find(entry => entry.name === name);
    assert.ok(found, `${name} tool exists`);
    return found;
  };
  const read = tool('page_read');
  const clicked = tool('page_click');
  const evaluated = tool('page_eval');
  const opened = tool('page_open');

  const text = await read.execute({}, CTX);
  assert.match(text.text, /^示例标题 · https:\/\/example\.test\/page/);
  await assert.rejects(clicked.execute({ ref: 1 }, CTX), (error: unknown) => {
    assert.equal((error as Error).message, 'BRIDGE_READ_ONLY：桥接模式只读：不点击、不输入、不切标签页');
    return true;
  });
  await assert.rejects(evaluated.execute({ script: 'return 1' }, CTX), (error: unknown) => {
    assert.equal((error as Error).message, 'BRIDGE_READ_ONLY：桥接模式只读：不执行页面脚本');
    return true;
  });
  await assert.rejects(opened.execute({ url: 'https://example.test/next' }, CTX), (error: unknown) => {
    assert.equal((error as Error).message, 'BRIDGE_READ_ONLY：桥接模式只读：不打开或切换页面');
    return true;
  });
  assert.equal(bridge.connections.length, 1, '失败不重连、不打断现有连接');
  assert.match((await read.execute({}, CTX)).text, /^示例标题 · https:\/\/example\.test\/page/);
});
