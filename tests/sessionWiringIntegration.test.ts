// tests/sessionWiringIntegration.test.ts
// W2-Integrator: sessionHost + sessionLauncher + session + sessionTracker wiring in computer.ts,
// the desktop_mode session confirm gate, and the sameOrigin POST /session/preview + /session/stop routes.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createComputerUse } from '../src/index.ts';
import { forgetPolicies } from '../src/policies.ts';
import * as sp from '../src/desktop/sessionPreview.ts';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

const browser = () => ({
  run: async () => '', scratch: async () => '', show: async () => {},
  status: () => ({ state: 'stopped' as const, binary: 'msedge.exe' }), stop() {},
});

function sessionFakes() {
  const calls = {
    connect: 0, disconnect: 0, dispose: 0,
    record: [] as number[], clear: [] as number[],
    cleanup: [] as { activeId: number | null | undefined; others: unknown[]; logoffIsFn: boolean }[],
  };
  const eventListeners: Array<(event: any) => void> = [];
  const host = {
    connect: async () => { calls.connect++; return { childSessionId: 4242, credentialLevel: 'basic', termServiceProcessId: 7, reused: false }; },
    disconnect: async () => { calls.disconnect++; },
    dispose: () => { calls.dispose++; },
    preview: async () => ({}), status: () => ({}), getSnapshot: () => ({}),
    onEvent: (listener: (event: any) => void) => {
      eventListeners.push(listener);
      return () => { const at = eventListeners.indexOf(listener); if (at >= 0) eventListeners.splice(at, 1); };
    },
  };
  const writes: string[] = [];
  const ops: Array<[string, Record<string, unknown>]> = [];
  const lineHandlers: Array<(line: string) => void> = [];
  const link = {
    write(text: string) {
      writes.push(text);
      const request = JSON.parse(text) as { id?: number; op?: string; args?: Record<string, unknown> };
      if (typeof request.op === 'string') ops.push([request.op, request.args ?? {}]);
      if (typeof request.id === 'number') {
        queueMicrotask(() => {
          for (const handler of lineHandlers) handler(JSON.stringify({ id: request.id, data: {} }));
        });
      }
    },
    end() {},
    onClose() {},
    onLine(handler: (line: string) => void) {
      lineHandlers.push(handler);
      return () => { const at = lineHandlers.indexOf(handler); if (at >= 0) lineHandlers.splice(at, 1); };
    },
  };
  const delivery = { ok: true, tier: 'self', elevated: false, pid: 1, errorCode: '', message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link };
  const tracker = {
    recordSession(id: number) { calls.record.push(id); },
    clearSession(id: number) { calls.clear.push(id); },
    cleanupOrphanedSessions(enumerate: () => unknown[], logoff: unknown, activeId?: number | null) {
      calls.cleanup.push({ activeId, others: enumerate(), logoffIsFn: typeof logoff === 'function' });
      return [];
    },
  };
  return { calls, host, link, delivery, tracker, writes, ops, eventListeners };
}

function makeComputer(t: TestContext, extra: Record<string, unknown> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-wiring-int-'));
  const beforeAudit = process.env.EVOCU_AUDIT_DIR;
  process.env.EVOCU_AUDIT_DIR = join(dataDir, 'audit');
  t.after(() => {
    if (beforeAudit === undefined) delete process.env.EVOCU_AUDIT_DIR; else process.env.EVOCU_AUDIT_DIR = beforeAudit;
    rmSync(dataDir, { recursive: true, force: true });
  });
  const fakes = sessionFakes();
  const computer = createComputerUse({
    dataDir, browser: browser() as never, platform: 'win32', inbox: false,
    desktopDriver: () => ({ call: async () => ({}), running: () => true, stop: () => {} }),
    sessionHost: fakes.host as never,
    sessionDeliver: async () => fakes.delivery as never,
    sessionTracker: fakes.tracker as never,
    ...extra,
  } as never);
  t.after(() => { computer.stop(); });
  return { computer, fakes, dataDir };
}

async function waitFor(check: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout: ' + label);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

test('desktop_mode session is confirm-gated; confirming starts the session and records it; off cleans up', async (t) => {
  const { computer, fakes } = makeComputer(t);
  const blocked = await computer.call('desktop_mode', { mode: 'session' });
  assert.equal(blocked.text, '还没有切换：session 模式在独立的子会话容器里用真实输入，不占主桌面键鼠，首次开启要先问用户同不同意（会走管理员授权），同意了再带 confirm: true 调用。');
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(fakes.calls.connect, 0);
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(fakes.calls.connect, 1);
  assert.deepEqual(fakes.calls.record, [4242]);
  assert.equal(fakes.calls.clear.length, 0);
  const off = await computer.call('desktop_mode', { mode: 'off' });
  assert.equal(off.text, '已关闭桌面控制。');
  assert.equal(computer.desktopMode(), 'off');
  assert.deepEqual(fakes.calls.clear, [4242]);
  assert.equal(fakes.calls.cleanup.length, 1);
  assert.equal(fakes.calls.cleanup[0].activeId, 4242);
  assert.equal(fakes.calls.cleanup[0].logoffIsFn, true);
  assert.equal(fakes.calls.disconnect, 1);
  assert.equal(fakes.calls.dispose, 1);
});

test('preview buffer ids carry a fresh random nonce for every started session', async (t) => {
  const base = sp.createInMemorySessionPreviewBackend();
  const ids: string[] = [];
  const backend = {
    map(request: sp.SessionPreviewMapRequest) { ids.push(request.id); return base.map(request); },
    unmap(mapping: sp.SessionPreviewMapping) { base.unmap(mapping); },
  };
  const { computer, fakes } = makeComputer(t, { sessionPreviewBackend: backend });
  await computer.previewSession(true, 60);
  await computer.previewSession(false);
  await waitFor(() => fakes.calls.clear.length === 1, 'first preview cleanup');
  await computer.previewSession(true, 60);
  await computer.previewSession(false);
  await waitFor(() => fakes.calls.clear.length === 2, 'second preview cleanup');
  assert.equal(ids.length, 2);
  assert.match(ids[0], /^session_4242_\d+_[0-9a-f]{16}$/);
  assert.match(ids[1], /^session_4242_\d+_[0-9a-f]{16}$/);
  assert.notEqual(ids[0], ids[1]);
});

test('an app policy with mode session borrows the child session for that app', async (t) => {
  const { computer, fakes, dataDir } = makeComputer(t);
  const policyFile = join(dataDir, 'app-policies.json');
  writeFileSync(policyFile, JSON.stringify({ version: 1, apps: [{ match: 'app:游戏', label: '游戏', mode: 'session' }] }));
  const beforePolicies = process.env.EVOCU_POLICIES_FILE;
  process.env.EVOCU_POLICIES_FILE = policyFile;
  forgetPolicies();
  t.after(() => {
    if (beforePolicies === undefined) delete process.env.EVOCU_POLICIES_FILE; else process.env.EVOCU_POLICIES_FILE = beforePolicies;
    forgetPolicies();
  });
  const background = await computer.call('desktop_mode', { mode: 'background' });
  assert.equal(background.text, '已切换到后台模式：只向目标窗口投递输入，不动用户的鼠标、不抢焦点。');
  assert.equal(computer.desktopMode(), 'background');
  const routed = await computer.call('desktop', { action: 'open', app: '游戏', url: 'https://example.com' });
  assert.equal(routed.text, '已在子会话里打开 https://example.com（用子会话的默认浏览器）。');
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(fakes.calls.connect, 1);
  assert.deepEqual(fakes.calls.record, [4242]);
  assert.deepEqual(fakes.ops, [['url', { url: 'https://example.com', isolated: true }]]);
  const described = computer.tools().find((tool) => tool.name === 'desktop')!.description;
  assert.ok(described.startsWith('操作用户的电脑（session 模式：独立子会话容器里用真实输入'));
  assert.match(described, /子会话自己的默认浏览器/);
});

test('idle timeout cleans the session through sessionTracker', async (t) => {
  const { computer, fakes, dataDir } = makeComputer(t, { sessionIdleMs: 25, sessionEnumerate: () => [777], sessionLogoff: () => false });
  const policyFile = join(dataDir, 'app-policies.json');
  writeFileSync(policyFile, JSON.stringify({ version: 1, apps: [{ match: 'app:游戏', label: '游戏', mode: 'session' }] }));
  const beforePolicies = process.env.EVOCU_POLICIES_FILE;
  process.env.EVOCU_POLICIES_FILE = policyFile;
  forgetPolicies();
  t.after(() => {
    if (beforePolicies === undefined) delete process.env.EVOCU_POLICIES_FILE; else process.env.EVOCU_POLICIES_FILE = beforePolicies;
    forgetPolicies();
  });
  await computer.call('desktop_mode', { mode: 'background' });
  await computer.call('desktop', { action: 'open', app: '游戏', url: 'https://example.com' });
  assert.equal(computer.desktopMode(), 'session');
  await waitFor(() => fakes.calls.clear.length === 1, 'idle cleanup');
  assert.deepEqual(fakes.calls.clear, [4242]);
  assert.equal(fakes.calls.cleanup.length, 1);
  assert.equal(fakes.calls.cleanup[0].activeId, 4242);
  assert.deepEqual(fakes.calls.cleanup[0].others, [777]);
  assert.equal(fakes.calls.disconnect, 1);
  assert.equal(fakes.calls.dispose, 1);
  assert.equal(computer.desktopMode(), 'background');
});

test('previewSession starts a temporary preview session when none is running and closing the preview stops it', async (t) => {
  const { computer, fakes } = makeComputer(t);
  assert.equal(computer.desktopMode(), 'off');
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.visible, true);
  assert.equal(shown.running, true);
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(fakes.calls.connect, 1);

  const hidden = await computer.previewSession(false);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.running, false);
  await waitFor(() => fakes.calls.clear.length === 1, 'preview-only session cleanup');
  assert.deepEqual(fakes.calls.clear, [4242]);
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(fakes.calls.disconnect, 1);
  assert.equal(fakes.calls.dispose, 1);
});

test('a preview-only session does not expose session mode or session tools', async (t) => {
  const { computer } = makeComputer(t);
  const before = computer.tools();
  await computer.previewSession(true, 60);
  assert.equal(computer.desktopMode(), 'off');
  assert.deepEqual(computer.tools(), before);
  await computer.previewSession(false);
});

test('selecting session mode promotes a preview-only session and survives closing the preview', async (t) => {
  const { computer, fakes } = makeComputer(t);
  await computer.previewSession(true, 60);
  assert.equal(fakes.calls.connect, 1);
  const selected = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(selected.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(fakes.calls.connect, 1);
  assert.equal(computer.desktopMode(), 'session');
  const hidden = await computer.previewSession(false);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.running, true);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.deepEqual(fakes.calls.clear, []);
  assert.equal(computer.desktopMode(), 'session');
});

test('closing the preview keeps an explicit session running', async (t) => {
  const { computer, fakes } = makeComputer(t);
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(fakes.calls.connect, 1);
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.visible, true);
  assert.equal(shown.running, true);
  const hidden = await computer.previewSession(false);
  assert.equal(hidden.visible, false);
  assert.equal(hidden.running, true);
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(fakes.calls.connect, 1);
  assert.equal(fakes.calls.clear.length, 0);

  const stopped = await computer.stopSessionFromUi();
  assert.deepEqual(stopped, { ok: true, status: 'stopped', message: '已停止子会话。' });
  await waitFor(() => fakes.calls.clear.length === 1, 'ui stop cleanup');
  assert.equal(computer.desktopMode(), 'off');
});

test('stopSessionFromUi reports not-running when no child session exists', async (t) => {
  const { computer, fakes } = makeComputer(t);
  const stopped = await computer.stopSessionFromUi();
  assert.deepEqual(stopped, { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' });
  assert.equal(fakes.calls.disconnect, 0);
  assert.equal(fakes.calls.clear.length, 0);
});

test('a new session start waits until the previous stop finishes cleanup', async (t) => {
  const { computer, fakes } = makeComputer(t);
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  fakes.host.disconnect = async () => {
    fakes.calls.disconnect++;
    await gate;
  };
  const stopped = await computer.stopSessionFromUi();
  assert.deepEqual(stopped, { ok: true, status: 'stopped', message: '已停止子会话。' });
  const startPromise = computer.call('desktop_mode', { mode: 'session', confirm: true });
  await waitFor(() => fakes.calls.disconnect === 1, 'old session disconnect');
  assert.equal(fakes.calls.connect, 1, 'new connect must wait for the old stop to release the host');
  release();
  const started = await startPromise;
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(fakes.calls.connect, 2);
  await waitFor(() => fakes.calls.clear.length === 1, 'old session cleanup');
  assert.equal(fakes.calls.clear.length, 1, 'old stop must not clear the new session record');
  assert.deepEqual(fakes.calls.record, [4242, 4242]);
});

test('preview-hidden from the child host closes the temporary preview and stops its session', async (t) => {
  const { computer, fakes } = makeComputer(t);
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.visible, true);
  assert.equal(fakes.eventListeners.length, 1);
  fakes.eventListeners[0]!({ type: 'preview-hidden', snapshot: {} });
  await waitFor(() => fakes.calls.clear.length === 1, 'preview-hidden cleanup');
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(fakes.calls.clear[0], 4242);
  assert.equal(fakes.calls.disconnect, 1);
  assert.equal(fakes.calls.dispose, 1);
});

test('preview-hidden from the child host keeps an explicit session running', async (t) => {
  const { computer, fakes } = makeComputer(t);
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.running, true);
  fakes.eventListeners[0]!({ type: 'preview-hidden', snapshot: {} });
  await new Promise<void>((resolve) => setTimeout(resolve, 40));
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(fakes.calls.clear.length, 0);
  const stopped = await computer.stopSessionFromUi();
  assert.deepEqual(stopped, { ok: true, status: 'stopped', message: '已停止子会话。' });
  await waitFor(() => fakes.calls.clear.length === 1, 'ui stop cleanup');
});

test('an explicitly chosen session mode survives the idle threshold', async (t) => {
  const { computer, fakes } = makeComputer(t, { sessionIdleMs: 20 });
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  await new Promise<void>((resolve) => setTimeout(resolve, 90));
  assert.equal(computer.desktopMode(), 'session');
  assert.deepEqual(fakes.calls.clear, []);
  assert.equal(fakes.calls.disconnect, 0);
});

test('computer.stop runs the exit cleanup through sessionTracker', async (t) => {
  const { computer, fakes } = makeComputer(t);
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  computer.stop();
  await waitFor(() => fakes.calls.clear.length === 1, 'exit cleanup');
  assert.deepEqual(fakes.calls.clear, [4242]);
  assert.equal(fakes.calls.cleanup.length, 1);
  assert.equal(fakes.calls.cleanup[0].activeId, 4242);
  assert.equal(fakes.calls.disconnect, 1);
  assert.equal(fakes.calls.dispose, 1);
});

test('halt runs the cleanup through sessionTracker too', async (t) => {
  const { computer, fakes } = makeComputer(t);
  await computer.call('desktop_mode', { mode: 'session', confirm: true });
  computer.halt();
  await waitFor(() => fakes.calls.clear.length === 1, 'halt cleanup');
  assert.deepEqual(fakes.calls.clear, [4242]);
  assert.equal(fakes.calls.cleanup.length, 1);
  assert.equal(fakes.calls.cleanup[0].activeId, 4242);
  assert.equal(fakes.calls.disconnect, 1);
  assert.equal(fakes.calls.dispose, 1);
});

test('session from foreground drops the foreground screen and the desktop tool reads as session mode', async (t) => {
  const foregroundDriver = () => ({ call: async () => ({}), running: () => true, stop: () => {}, start: async () => {} });
  const { computer, fakes } = makeComputer(t, { foregroundDriver });
  const fg = await computer.call('desktop_mode', { mode: 'foreground', confirm: true });
  assert.equal(fg.text, '已切换到前台模式：整个屏幕，使用真实的鼠标和键盘。');
  assert.equal(computer.desktopMode(), 'foreground');
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(fakes.calls.connect, 1);
  const described = computer.tools().find((tool) => tool.name === 'desktop')!.description;
  assert.ok(described.startsWith('操作用户的电脑（session 模式：独立子会话容器里用真实输入'));
  const opened = await computer.call('desktop', { action: 'open', url: 'https://example.com' });
  assert.equal(opened.text, '已在子会话里打开 https://example.com（用子会话的默认浏览器）。');
});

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
  assert.ok(found, 'route ' + path + ' exists');
  return found.handler as (req: any, res: any) => void;
}

test('POST /session/preview shows and hides the child session preview; malformed calls are 400/403/405', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-route-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const seen: boolean[] = [];
  const api = createSettingsApi({ dataDir, sessionControl: { preview: async (visible: boolean) => { seen.push(visible); return { visible }; }, stop: async () => ({ ok: true, status: 'stopped', message: '已停止子会话。' }) } });
  const handler = route(api, '/session/preview');
  const ok = await call(handler, { method: 'POST', body: { visible: true } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, value: { visible: true } });
  assert.deepEqual(seen, [true]);
  const noVisible = await call(handler, { method: 'POST', body: {} });
  assert.deepEqual(noVisible, { status: 400, json: { ok: false, message: 'visible 必须是布尔值' } });
  const notObject = await call(handler, { method: 'POST', body: [1] });
  assert.deepEqual(notObject, { status: 400, json: { ok: false, message: '请求体必须是 JSON 对象' } });
  const cross = await call(handler, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { visible: true } });
  assert.deepEqual(cross, { status: 403, json: { ok: false, message: '拒绝跨站请求' } });
  const wrongOrigin = await call(handler, { method: 'POST', headers: { origin: 'http://evil.example', host: '127.0.0.1:13383' }, body: { visible: true } });
  assert.deepEqual(wrongOrigin, { status: 403, json: { ok: false, message: '拒绝跨站请求' } });
  const wrongMethod = await call(handler, { method: 'GET' });
  assert.deepEqual(wrongMethod, { status: 405, json: { ok: false, message: 'method not allowed' } });
  assert.deepEqual(seen, [true], 'rejected calls never reach the session control');
});

test('POST /session/preview is 400 not-running without a session and 400 invalid-state when preview fails', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-route-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const bare = createSettingsApi({ dataDir });
  const noSession = await call(route(bare, '/session/preview'), { method: 'POST', body: { visible: false } });
  assert.deepEqual(noSession, { status: 400, json: { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' } });
  const api = createSettingsApi({ dataDir, sessionControl: { preview: async () => { throw new Error('预览窗口没准备好'); } } });
  const failed = await call(route(api, '/session/preview'), { method: 'POST', body: { visible: true } });
  assert.deepEqual(failed, { status: 400, json: { ok: false, status: 'invalid-state', message: '子会话预览失败：预览窗口没准备好' } });
});

test('POST /session/stop needs confirm, calls stop, and rejects cross-site/without a session', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-route-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let stops = 0;
  const api = createSettingsApi({ dataDir, sessionControl: { stop: async () => { stops++; return { ok: true, status: 'stopped', message: '已停止子会话。' }; } } });
  const handler = route(api, '/session/stop');
  const noConfirm = await call(handler, { method: 'POST', body: {} });
  assert.deepEqual(noConfirm, { status: 400, json: { ok: false, status: 'refused', message: '停止子会话需要明确确认：请带 confirm: true。' } });
  assert.equal(stops, 0);
  const ok = await call(handler, { method: 'POST', body: { confirm: true } });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, status: 'stopped', message: '已停止子会话。', value: { ok: true, status: 'stopped', message: '已停止子会话。' } });
  assert.equal(stops, 1);
  const cross = await call(handler, { method: 'POST', headers: { 'sec-fetch-site': 'cross-site' }, body: { confirm: true } });
  assert.deepEqual(cross, { status: 403, json: { ok: false, message: '拒绝跨站请求' } });
  assert.equal(stops, 1, 'cross-site rejected before stop');
  const bare = createSettingsApi({ dataDir });
  const noSession = await call(route(bare, '/session/stop'), { method: 'POST', body: { confirm: true } });
  assert.deepEqual(noSession, { status: 400, json: { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' } });
  const badMethod = await call(handler, { method: 'GET' });
  assert.deepEqual(badMethod, { status: 405, json: { ok: false, message: 'method not allowed' } });
});

test('POST /session/stop maps a thrown stop to 400 invalid-state without a raw error', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-route-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const api = createSettingsApi({ dataDir, sessionControl: { stop: async () => { throw new Error('子会话已经断开'); } } });
  const failed = await call(route(api, '/session/stop'), { method: 'POST', body: { confirm: true } });
  assert.deepEqual(failed, { status: 400, json: { ok: false, status: 'invalid-state', message: '子会话停止失败：子会话已经断开' } });
});

test('POST /session/stop reports 400 not-running when the active bridge says no session exists', async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-session-route-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const api = createSettingsApi({ dataDir, sessionControl: { stop: async () => ({ ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' }) } });
  const stopped = await call(route(api, '/session/stop'), { method: 'POST', body: { confirm: true } });
  assert.deepEqual(stopped, { status: 400, json: { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。', value: { ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' } } });
});

function recordingHost(events: string[], options: { gate?: Promise<void>; connectError?: Error } = {}) {
  return {
    connect: async () => {
      events.push('connect');
      if (options.connectError) throw options.connectError;
      if (options.gate) await options.gate;
      return { childSessionId: 4242, credentialLevel: 'basic', termServiceProcessId: 7, reused: false };
    },
    disconnect: async () => { events.push('disconnect'); },
    dispose: () => { events.push('dispose'); },
    preview: async () => ({}), status: () => ({}), getSnapshot: () => ({}), onEvent: () => () => {},
  };
}

function recordingTracker(record: number[], clear: number[] = []) {
  return {
    recordSession(id: number) { record.push(id); },
    clearSession(id: number) { clear.push(id); },
    cleanupOrphanedSessions() { return []; },
  };
}

test('concurrent desktop_mode session calls share one in-flight start and connect only once', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const record: number[] = [];
  const host = recordingHost(events, { gate });
  const { computer } = makeComputer(t, { sessionHost: host as never, sessionTracker: recordingTracker(record) as never });
  const first = computer.call('desktop_mode', { mode: 'session', confirm: true });
  const second = computer.call('desktop_mode', { mode: 'session', confirm: true });
  await waitFor(() => events.includes('connect'), 'first connect started');
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  assert.equal(events.filter((event) => event === 'connect').length, 1);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(b.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.deepEqual(events, ['connect']);
  assert.deepEqual(record, [4242]);
  assert.equal(computer.desktopMode(), 'session');
});

test('a failed delivery releases the host disconnect-then-dispose, records nothing, and clears the start lock', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  const deliveries = [
    { ok: false, tier: 'self', elevated: false, pid: 1, errorCode: 'timeout', message: '子会话 helper 投递超时。', attempts: [], hello: false, pipeName: '', helloKey: '', stageDir: '', link: undefined },
    { ok: false, tier: 'self', elevated: false, pid: 1, errorCode: 'failed', message: '', attempts: [], hello: false, pipeName: '', helloKey: '', stageDir: '', link: undefined },
  ];
  let delivers = 0;
  const { computer } = makeComputer(t, {
    sessionHost: recordingHost(events) as never,
    sessionTracker: recordingTracker(record) as never,
    sessionDeliver: async () => deliveries[delivers++] as never,
  });
  const first = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(first.text, '没能切换：子会话 helper 投递超时。');
  assert.deepEqual(events, ['connect', 'disconnect', 'dispose']);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
  const second = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(second.text, '没能切换：子会话 helper 投递失败。');
  assert.deepEqual(events, ['connect', 'disconnect', 'dispose', 'connect', 'disconnect', 'dispose']);
  assert.equal(delivers, 2);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
});

test('a delivery link without onLine releases the host and reports the unreadable pipe', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  const delivery = { ok: true, tier: 'self', elevated: false, pid: 1, errorCode: '', message: '', attempts: [], hello: true, pipeName: 'p', helloKey: 'k', stageDir: '', link: {} };
  const { computer } = makeComputer(t, {
    sessionHost: recordingHost(events) as never,
    sessionTracker: recordingTracker(record) as never,
    sessionDeliver: async () => delivery as never,
  });
  const result = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(result.text, '没能切换：子会话 helper 的管道读不了应答。');
  assert.deepEqual(events, ['connect', 'disconnect', 'dispose']);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
});

test('a rejected host.connect releases the host and surfaces the error without an unhandled rejection', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  const host = recordingHost(events, { connectError: new Error('connect 拒绝') });
  const { computer, dataDir } = makeComputer(t, { sessionHost: host as never, sessionTracker: recordingTracker(record) as never });
  const result = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(result.text, '没能切换：connect 拒绝');
  assert.deepEqual(events, ['connect', 'disconnect', 'dispose']);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(existsSync(join(dataDir, 'session-control.json')), false);
});

test('stop during an in-flight start aborts it, releases the host, and creates no control bridge', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const events: string[] = [];
  const record: number[] = [];
  const host = recordingHost(events, { gate });
  const { computer, dataDir } = makeComputer(t, { sessionHost: host as never, sessionTracker: recordingTracker(record) as never });
  const started = computer.call('desktop_mode', { mode: 'session', confirm: true });
  await waitFor(() => events.includes('connect'), 'connect started');
  computer.stop();
  release();
  const result = await started;
  assert.equal(result.text, '没能切换：子会话启动被中止：已经收到停止请求。');
  // 收到停止请求时就 dispose 了宿主（挂起的 connect 立刻被拒），之后本地收尾再 disconnect + dispose 一次。
  assert.deepEqual(events, ['connect', 'dispose', 'disconnect', 'dispose']);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(existsSync(join(dataDir, 'session-control.json')), false);
});


test('a failed session start is not retried by the next tool step until the user switches modes again', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  const failure = { ok: false, tier: 'self', elevated: false, pid: 1, errorCode: 'failed', message: '', attempts: [], hello: false, pipeName: '', helloKey: '', stageDir: '', link: undefined };
  const attempts: string[] = [];
  const { computer, dataDir } = makeComputer(t, {
    sessionHost: recordingHost(events) as never,
    sessionTracker: recordingTracker(record) as never,
    sessionDeliver: async () => { attempts.push('deliver'); return failure as never; },
  });
  const policyFile = join(dataDir, 'app-policies.json');
  writeFileSync(policyFile, JSON.stringify({ version: 1, apps: [{ match: 'app:游戏', label: '游戏', mode: 'session' }] }));
  const beforePolicies = process.env.EVOCU_POLICIES_FILE;
  process.env.EVOCU_POLICIES_FILE = policyFile;
  forgetPolicies();
  t.after(() => {
    if (beforePolicies === undefined) delete process.env.EVOCU_POLICIES_FILE; else process.env.EVOCU_POLICIES_FILE = beforePolicies;
    forgetPolicies();
  });
  await computer.call('desktop_mode', { mode: 'background' });
  // First step tries to start the session and fails.
  await assert.rejects(
    () => computer.call('desktop', { action: 'open', app: '游戏' }),
    /session 模式/,
  );
  assert.equal(events.filter((event) => event === 'connect').length, 1);
  assert.equal(attempts.length, 1);
  // The next step must not deliver the helper again (that used to open one more UAC window each time).
  await assert.rejects(
    () => computer.call('desktop', { action: 'open', app: '游戏' }),
    /session 模式/,
  );
  assert.equal(events.filter((event) => event === 'connect').length, 1);
  assert.equal(attempts.length, 1);
  assert.equal(computer.desktopMode(), 'background');
  // An explicit switch is a fresh user decision and retries right away.
  const explicit = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(explicit.text, '没能切换：子会话 helper 投递失败。');
  assert.equal(events.filter((event) => event === 'connect').length, 2);
  assert.equal(attempts.length, 2);
});
test('stop and mode switch close the control bridge and log off the managed child session once', async (t) => {
  const logs: string[] = [];
  const logoffs: number[] = [];
  const extra = {
    log: (line: string) => { logs.push(line); },
    sessionEnumerate: () => [4242, 777],
    sessionLogoff: (id: number) => { logoffs.push(id); return id === 4242; },
  };
  const { computer, fakes, dataDir } = makeComputer(t, extra);
  const descriptor = join(dataDir, 'session-control.json');
  const started = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(started.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(existsSync(descriptor), true);
  computer.stop();
  await waitFor(() => !existsSync(descriptor) && logs.includes('已注销本次子会话（exit）：4242'), 'exit cleanup');
  assert.deepEqual(logoffs, [4242]);
  assert.deepEqual(fakes.calls.clear, [4242]);
  assert.deepEqual(fakes.calls.cleanup, [{ activeId: 4242, others: [4242, 777], logoffIsFn: true }]);
  const restarted = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(restarted.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(existsSync(descriptor), true);
  const off = await computer.call('desktop_mode', { mode: 'off' });
  assert.equal(off.text, '已关闭桌面控制。');
  assert.equal(existsSync(descriptor), false);
  assert.deepEqual(logoffs, [4242, 4242]);
  assert.deepEqual(fakes.calls.clear, [4242, 4242]);
  assert.equal(logs.includes('已注销本次子会话（switch）：4242'), true);
  assert.equal(computer.desktopMode(), 'off');
});

function withDeadline<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), 2000); });
  return Promise.race([promise, deadline]).finally(() => { if (timer) clearTimeout(timer); });
}

type FakeConnection = { childSessionId: number; credentialLevel: string; termServiceProcessId: number; reused: boolean };
const connection4242 = (): FakeConnection => ({ childSessionId: 4242, credentialLevel: 'basic', termServiceProcessId: 7, reused: false });

// 像真实宿主一样：第一次 connect 挂起，直到 dispose 才以「宿主已经释放」拒绝；之后的 connect 由 next 决定。
function abortableHost(events: string[], next: () => Promise<FakeConnection>) {
  let rejectConnect: ((error: Error) => void) | undefined;
  let connects = 0;
  return {
    connect: () => {
      events.push('connect');
      connects += 1;
      if (connects > 1) return next();
      return new Promise<never>((_, reject) => { rejectConnect = reject; });
    },
    disconnect: async () => { events.push('disconnect'); },
    dispose: () => {
      events.push('dispose');
      const reject = rejectConnect;
      rejectConnect = undefined;
      reject?.(new Error('子会话宿主已经释放：请重新创建。'));
    },
    preview: async () => ({}), status: () => ({}), getSnapshot: () => ({}), onEvent: () => () => {},
  };
}

// 打开预览要等一会儿才回话的宿主：关闭预览排队的停止会在等待期间先跑。
function slowPreviewHost(previewDelayMs: number) {
  const calls = { connect: 0, disconnect: 0, dispose: 0 };
  const host = {
    connect: async () => { calls.connect += 1; return connection4242(); },
    disconnect: async () => { calls.disconnect += 1; },
    dispose: () => { calls.dispose += 1; },
    preview: async (visible: boolean) => { if (visible) await new Promise((resolve) => setTimeout(resolve, previewDelayMs)); return {}; },
    status: () => ({}), getSnapshot: () => ({}), onEvent: () => () => {},
  };
  return { host, calls };
}

test('a stop requested while host.connect is pending aborts the pending connect and the next switch starts right away', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  const { computer, dataDir } = makeComputer(t, {
    sessionHost: abortableHost(events, async () => connection4242()) as never,
    sessionTracker: recordingTracker(record) as never,
  });
  const started = computer.call('desktop_mode', { mode: 'session', confirm: true });
  await waitFor(() => events.includes('connect'), 'connect started');
  const stopped = await computer.stopSessionFromUi();
  assert.deepEqual(stopped, { ok: true, status: 'stopped', message: '已停止子会话。' });
  const result = await withDeadline(started, '停止请求没有让挂起的 connect 结束');
  assert.equal(result.text, '没能切换：子会话启动被中止：已经收到停止请求。');
  // 停止请求一到就 dispose 宿主，挂起的 connect 立刻被拒；随后本地收尾再 disconnect + dispose 一次。
  assert.deepEqual(events, ['connect', 'dispose', 'disconnect', 'dispose']);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'off');
  assert.equal(existsSync(join(dataDir, 'session-control.json')), false);
  // 中止不是失败：没有残留的 sessionStarting，紧接着再切 session 能重新连接并落地。
  const retried = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(retried.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(computer.desktopMode(), 'session');
  assert.deepEqual(record, [4242]);
  assert.deepEqual(events, ['connect', 'dispose', 'disconnect', 'dispose', 'connect']);
});

test('a stop requested while a policy-driven host.connect is pending writes no retry cooldown for the next step', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  const { computer, dataDir } = makeComputer(t, {
    sessionHost: abortableHost(events, async () => { throw new Error('connect 拒绝'); }) as never,
    sessionTracker: recordingTracker(record) as never,
  });
  const policyFile = join(dataDir, 'app-policies.json');
  writeFileSync(policyFile, JSON.stringify({ version: 1, apps: [{ match: 'app:游戏', label: '游戏', mode: 'session' }] }));
  const beforePolicies = process.env.EVOCU_POLICIES_FILE;
  process.env.EVOCU_POLICIES_FILE = policyFile;
  forgetPolicies();
  t.after(() => {
    if (beforePolicies === undefined) delete process.env.EVOCU_POLICIES_FILE; else process.env.EVOCU_POLICIES_FILE = beforePolicies;
    forgetPolicies();
  });
  await computer.call('desktop_mode', { mode: 'background' });
  const opening = computer.call('desktop', { action: 'open', app: '游戏' }).then(
    () => { throw new Error('停止请求之后这一步不该成功'); },
    (error: unknown) => error as Error,
  );
  await waitFor(() => events.includes('connect'), 'connect started');
  const stopped = await computer.stopSessionFromUi();
  assert.deepEqual(stopped, { ok: true, status: 'stopped', message: '已停止子会话。' });
  const failure = await withDeadline(opening, '停止请求没有让挂起的 connect 结束');
  assert.equal(failure.message, '这个程序按你的设置要用 session 模式，但没能打开子会话：子会话启动被中止：已经收到停止请求。');
  assert.deepEqual(events, ['connect', 'dispose', 'disconnect', 'dispose']);
  // 中止不写 5 分钟冷却：下一步按策略再启动必须真的重新 connect，而不是直接拿到冷却里的中止结论。
  await assert.rejects(
    () => computer.call('desktop', { action: 'open', app: '游戏' }),
    /但没能打开子会话：connect 拒绝/,
  );
  assert.equal(events.filter((event) => event === 'connect').length, 2);
  assert.deepEqual(record, []);
  assert.equal(computer.desktopMode(), 'background');
});

test('selecting session mode while a preview-only start is still connecting promotes that start', async (t) => {
  const events: string[] = [];
  const record: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { computer } = makeComputer(t, {
    sessionHost: recordingHost(events, { gate }) as never,
    sessionTracker: recordingTracker(record) as never,
  });
  const preview = computer.previewSession(true, 60);
  await waitFor(() => events.includes('connect'), 'connect started');
  const selected = computer.call('desktop_mode', { mode: 'session', confirm: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const [shown, mode] = await Promise.all([preview, selected]);
  assert.equal(shown.visible, true);
  assert.equal(shown.running, true);
  assert.equal(mode.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(computer.desktopMode(), 'session');
  assert.equal(events.filter((event) => event === 'connect').length, 1);
  assert.deepEqual(record, [4242]);
  // 这次启动被合并成显式常驻会话：关预览不再把它停掉。
  const hidden = await computer.previewSession(false);
  assert.equal(hidden.running, true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(events, ['connect']);
  assert.equal(computer.desktopMode(), 'session');
});

test('opening the preview while an explicit session start is connecting keeps it explicit', async (t) => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const { computer } = makeComputer(t, { sessionHost: recordingHost(events, { gate }) as never });
  const selected = computer.call('desktop_mode', { mode: 'session', confirm: true });
  await waitFor(() => events.includes('connect'), 'connect started');
  const preview = computer.previewSession(true, 60);
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const [mode, shown] = await Promise.all([selected, preview]);
  assert.equal(mode.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  assert.equal(shown.visible, true);
  assert.equal(shown.running, true);
  assert.equal(computer.desktopMode(), 'session');
  // 预览请求没有把显式会话降级成预览专用：关预览后会话还在。
  const hidden = await computer.previewSession(false);
  assert.equal(hidden.running, true);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(events, ['connect']);
  assert.equal(computer.desktopMode(), 'session');
});

test('promoting a running preview-only session to session mode refreshes the tool table', async (t) => {
  let changes = 0;
  const { computer } = makeComputer(t, { onToolsChanged: () => { changes += 1; } });
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.visible, true);
  const desktopTool = () => computer.tools().find(tool => tool.name === 'desktop');
  // 临时预览会话不暴露桌面工具（既不是后台模式也不是 session 模式）。
  assert.equal(desktopTool(), undefined);
  const changesBefore = changes;
  const selected = await computer.call('desktop_mode', { mode: 'session', confirm: true });
  assert.equal(selected.text, '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。');
  // 转正后 revision() 变了：必须通知宿主刷新工具表，工具说明也换成 session 版。
  assert.equal(changes, changesBefore + 1);
  assert.match(desktopTool()!.description, /^操作用户的电脑（session 模式/);
});

test('reopening the preview while its close stop is still queued is not killed by that stop', async (t) => {
  const { host, calls } = slowPreviewHost(30);
  const clear: number[] = [];
  const { computer } = makeComputer(t, { sessionHost: host as never, sessionTracker: recordingTracker([], clear) as never });
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.visible, true);
  const hidden = await computer.previewSession(false);
  assert.equal(hidden.visible, false);
  // 宿主回话要 30ms：关闭排队的停止会在重开还在等宿主时先跑。
  const reopened = computer.previewSession(true, 60);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(clear, []);
  assert.equal(calls.disconnect, 0);
  const result = await reopened;
  assert.equal(result.visible, true);
  assert.equal(result.running, true);
  assert.equal(calls.connect, 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.deepEqual(clear, []);
  assert.equal(calls.disconnect, 0);
  // 再关一次才真的停掉。
  const closed = await computer.previewSession(false);
  assert.equal(closed.running, false);
  await waitFor(() => clear.length === 1, 'preview-only session cleanup');
  assert.deepEqual(clear, [4242]);
  assert.equal(calls.disconnect, 1);
  assert.equal(calls.dispose, 1);
});

test('closing the preview still stops the preview-only session when host.preview(false) throws', async (t) => {
  const calls = { connect: 0, disconnect: 0, dispose: 0 };
  const clear: number[] = [];
  const host = {
    connect: async () => { calls.connect += 1; return connection4242(); },
    disconnect: async () => { calls.disconnect += 1; },
    dispose: () => { calls.dispose += 1; },
    preview: async (visible: boolean) => { if (!visible) throw new Error('预览通道断了'); return {}; },
    status: () => ({}), getSnapshot: () => ({}), onEvent: () => () => {},
  };
  const { computer } = makeComputer(t, { sessionHost: host as never, sessionTracker: recordingTracker([], clear) as never });
  const shown = await computer.previewSession(true, 60);
  assert.equal(shown.visible, true);
  await assert.rejects(() => computer.previewSession(false), /预览通道断了/);
  // 关预览报错也要收尾：临时预览会话照常停掉、不留在后台。
  await waitFor(() => clear.length === 1, 'preview-only session cleanup after failed close');
  assert.deepEqual(clear, [4242]);
  assert.equal(calls.disconnect, 1);
  assert.equal(calls.dispose, 1);
  assert.equal(computer.desktopMode(), 'off');
});
