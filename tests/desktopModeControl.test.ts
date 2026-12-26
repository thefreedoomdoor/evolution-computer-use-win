// tests/desktopModeControl.test.ts
// G2: the settings page switches the desktop mode through the resident loopback control bridge,
// not through an 800ms file poll. Covers bridge auth/validation/busy, route wiring, failure
// fallback and the removed watcher.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveSessionControl,
  startSessionControlServer,
  SESSION_CONTROL_FILE,
} from '../src/desktop/sessionControl.ts';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

const made: string[] = [];
function temp(): string { const dir = mkdtempSync(join(tmpdir(), 'evocu-dmctl-')); made.push(dir); return dir; }
test.after(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

type Reply = { status: number; json?: any };
function callRoute(handler: (req: any, res: any) => void, opts: { method: string; headers?: Record<string, string>; body?: unknown }): Promise<Reply> {
  return new Promise(resolve => {
    const req = new EventEmitter() as any;
    req.method = opts.method;
    req.url = '/';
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
async function callPost(port: number, path: string, token: string | undefined, body: unknown): Promise<Reply> {
  const res = await fetch('http://127.0.0.1:' + port + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
async function callGet(port: number, path: string, token: string | undefined): Promise<Reply> {
  const res = await fetch('http://127.0.0.1:' + port + path, { headers: token === undefined ? {} : { authorization: 'Bearer ' + token } });
  return { status: res.status, json: await res.json() };
}
async function waitFor(check: () => boolean, ms = 1000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('desktop-mode bridge: POST/GET round trip, auth and precise bad-mode 400', async (t) => {
  const dataDir = temp();
  let current: 'off' | 'background' | 'session' | 'foreground' = 'background';
  const seen: string[] = [];
  const server = await startSessionControlServer({
    dataDir,
    control: {
      preview: async () => ({ visible: true }),
      stop: async () => ({ ok: true }),
      getDesktopMode: () => current,
      setDesktopMode: async mode => { seen.push(mode); current = mode; return { ok: true, desktopMode: current }; },
    },
  });
  t.after(async () => { await server.close(); });
  const descriptor = JSON.parse(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8'));
  assert.deepEqual(descriptor.capabilities, ['preview', 'stop', 'desktop-mode-get', 'desktop-mode-set', 'desktop-mode']);
  assert.equal((await callGet(server.port, '/desktop-mode', undefined)).status, 401);
  const got = await callGet(server.port, '/desktop-mode', descriptor.token);
  assert.equal(got.status, 200);
  assert.deepEqual(got.json, { ok: true, desktopMode: 'background' });
  const bad = await callPost(server.port, '/desktop-mode', descriptor.token, { mode: 'screen' });
  assert.equal(bad.status, 400);
  assert.deepEqual(bad.json, { ok: false, code: 'bad-mode', message: '桌面模式只能是 off、background、session、foreground。' });
  const ok = await callPost(server.port, '/desktop-mode', descriptor.token, { mode: 'session' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true, desktopMode: 'session', applied: true });
  assert.deepEqual(seen, ['session']);
  assert.equal((await callGet(server.port, '/desktop-mode', descriptor.token)).json.desktopMode, 'session');
  const control = await resolveSessionControl({ dataDir });
  assert.ok(control && typeof control.setDesktopMode === 'function' && typeof control.getDesktopMode === 'function');
  assert.equal(await control.getDesktopMode(), 'session');
  assert.deepEqual(await control.setDesktopMode('foreground'), { ok: true, desktopMode: 'foreground' });
  assert.equal(current, 'foreground');
});

test('desktop-mode bridge capabilities: a bridge without mode handlers stops advertising mode methods', async (t) => {
  const dataDir = temp();
  const server = await startSessionControlServer({
    dataDir,
    control: { preview: async () => ({}), stop: async () => ({}) },
  });
  t.after(async () => { await server.close(); });
  const descriptor = JSON.parse(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8'));
  assert.deepEqual(descriptor.capabilities, ['preview', 'stop']);
  const control = await resolveSessionControl({ dataDir });
  assert.ok(control);
  assert.equal(control.setDesktopMode, undefined);
  assert.equal(control.getDesktopMode, undefined);
  assert.equal(typeof control.preview, 'function');
  assert.equal(typeof control.stop, 'function');
});

test('desktop-mode bridge capabilities: get-only and set-only bridges advertise only what they can do', async (t) => {
  const getOnlyDir = temp();
  const getOnly = await startSessionControlServer({
    dataDir: getOnlyDir,
    control: { preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background' },
  });
  t.after(async () => { await getOnly.close(); });
  const getDescriptor = JSON.parse(readFileSync(join(getOnlyDir, SESSION_CONTROL_FILE), 'utf8'));
  assert.deepEqual(getDescriptor.capabilities, ['preview', 'stop', 'desktop-mode-get']);
  const getControl = await resolveSessionControl({ dataDir: getOnlyDir });
  assert.ok(getControl);
  assert.equal(typeof getControl.getDesktopMode, 'function');
  assert.equal(getControl.setDesktopMode, undefined);
  assert.equal((await callPost(getOnly.port, '/desktop-mode', getDescriptor.token, { mode: 'session' })).status, 404);

  const setOnlyDir = temp();
  const setOnly = await startSessionControlServer({
    dataDir: setOnlyDir,
    control: { preview: async () => ({}), stop: async () => ({}), setDesktopMode: async mode => ({ ok: true, desktopMode: mode }) },
  });
  t.after(async () => { await setOnly.close(); });
  const setDescriptor = JSON.parse(readFileSync(join(setOnlyDir, SESSION_CONTROL_FILE), 'utf8'));
  assert.deepEqual(setDescriptor.capabilities, ['preview', 'stop', 'desktop-mode-set']);
  const setControl = await resolveSessionControl({ dataDir: setOnlyDir });
  assert.ok(setControl);
  assert.equal(typeof setControl.setDesktopMode, 'function');
  assert.equal(setControl.getDesktopMode, undefined);
});

test('desktop-mode bridge: a disconnected caller aborts the switch and frees the busy slot', async (t) => {
  const dataDir = temp();
  let firstSignal: AbortSignal | undefined;
  let finishFirst: (() => void) | undefined;
  let calls = 0;
  let entered!: () => void;
  const firstStarted = new Promise<void>(resolve => { entered = resolve; });
  const server = await startSessionControlServer({
    dataDir,
    control: {
      preview: async () => ({}),
      stop: async () => ({}),
      getDesktopMode: () => 'background',
      setDesktopMode: async (mode, signal) => {
        calls += 1;
        if (calls === 1) {
          firstSignal = signal;
          entered();
          return await new Promise(resolve => { finishFirst = () => resolve({ ok: false, desktopMode: 'background' }); });
        }
        return { ok: true, desktopMode: mode };
      },
    },
  });
  t.after(async () => { await server.close(); });
  const token = JSON.parse(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8')).token;
  const abort = new AbortController();
  const first = fetch('http://127.0.0.1:' + server.port + '/desktop-mode', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify({ mode: 'session' }),
    signal: abort.signal,
  }).then(() => undefined, () => undefined);
  await firstStarted;
  assert.equal(firstSignal?.aborted, false);
  abort.abort();
  await first;
  await waitFor(() => firstSignal?.aborted === true);
  const second = await callPost(server.port, '/desktop-mode', token, { mode: 'background' });
  assert.equal(second.status, 200);
  assert.equal(second.json.desktopMode, 'background');
  finishFirst?.();
});

test('desktop-mode bridge: a second switch while one is pending is refused with 409 busy', async (t) => {
  const dataDir = temp();
  let release: ((value: { ok: true; desktopMode: 'session' }) => void) | undefined;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const server = await startSessionControlServer({
    dataDir,
    control: {
      preview: async () => ({}),
      stop: async () => ({}),
      getDesktopMode: () => 'background',
      setDesktopMode: async () => { entered(); return await new Promise(resolve => { release = resolve; }); },
    },
  });
  t.after(async () => { await server.close(); });
  const token = JSON.parse(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8')).token;
  const first = callPost(server.port, '/desktop-mode', token, { mode: 'session' });
  await started;
  const second = await callPost(server.port, '/desktop-mode', token, { mode: 'background' });
  assert.equal(second.status, 409);
  assert.deepEqual(second.json, { ok: false, code: 'busy', message: '正在切换桌面模式，请等当前切换结束。' });
  release?.({ ok: true, desktopMode: 'session' });
  assert.equal((await first).status, 200);
});

test('desktop-mode bridge: a failed switch is 502 and never applied:true', async (t) => {
  const dataDir = temp();
  const server = await startSessionControlServer({
    dataDir,
    control: { preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background', setDesktopMode: async () => ({ ok: false, desktopMode: 'background', message: '子会话起不来' }) },
  });
  t.after(async () => { await server.close(); });
  const token = JSON.parse(readFileSync(join(dataDir, SESSION_CONTROL_FILE), 'utf8')).token;
  const reply = await callPost(server.port, '/desktop-mode', token, { mode: 'session' });
  assert.equal(reply.status, 502);
  assert.equal(reply.json.ok, false);
  assert.equal(reply.json.message, '子会话起不来');
  assert.equal(reply.json.applied, undefined);
});

test('routes /set calls the live bridge first and only then saves the intent', async () => {
  const dataDir = temp();
  const seen: string[] = [];
  const api = createSettingsApi({ dataDir, sessionControl: {
    preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'session',
    setDesktopMode: async (mode: string) => { seen.push(mode); return { ok: true, desktopMode: mode }; },
  } });
  const reply = await callRoute(route(api, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'session' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.value.desktopMode, 'session');
  assert.equal(reply.json.value.transport, 'control');
  assert.deepEqual(seen, ['session']);
  assert.equal(api.currentMode(), 'session');
  const read = await callRoute(route(api, '/read'), { method: 'GET' });
  assert.equal(read.json.value.runtimeMode, 'session');
});

test('routes /set reports a bridge failure as 502 and keeps the previous saved mode', async () => {
  const dataDir = temp();
  const api = createSettingsApi({ dataDir, sessionControl: {
    preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background',
    setDesktopMode: async () => ({ ok: false, desktopMode: 'background', message: '子会话起不来' }),
  } });
  const reply = await callRoute(route(api, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'session' } });
  assert.equal(reply.status, 502);
  assert.equal(reply.json.message, '子会话起不来');
  assert.equal(api.currentMode(), 'background');
});

test('routes /set falls back to saved-only when the bridge port is gone, and no-control also stays 200', async () => {
  const dataDir = temp();
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED' });
  const api = createSettingsApi({ dataDir, sessionControl: { preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background', setDesktopMode: async () => { throw refused; } } });
  const reply = await callRoute(route(api, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'session' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.value.transport, 'saved-only');
  assert.equal(api.currentMode(), 'session');
  const bare = createSettingsApi({ dataDir: temp() });
  const plain = await callRoute(route(bare, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'foreground' } });
  assert.equal(plain.status, 200);
  assert.equal(plain.json.value.transport, 'saved-only');
});

test('routes /set falls back to saved-only for unsupported bridges and a stalled switch', async () => {
  const unsupported = Object.assign(new Error('not found'), { code: 'ENOSYS', statusCode: 404 });
  const api = createSettingsApi({ dataDir: temp(), sessionControl: {
    preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background',
    setDesktopMode: async () => { throw unsupported; },
  } });
  const reply = await callRoute(route(api, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'session' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.json.value.transport, 'saved-only');
  assert.equal(reply.json.value.desktopMode, 'session');
  assert.equal(api.currentMode(), 'session');

  const stalledDir = temp();
  let stalledSignal: AbortSignal | undefined;
  let stalledTimeout: number | undefined;
  const stalled = createSettingsApi({ dataDir: stalledDir, desktopModeTimeoutMs: 20, sessionControl: {
    preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background',
    setDesktopMode: (_mode: string, options?: { signal?: AbortSignal; timeoutMs?: number }) => { stalledSignal = options?.signal; stalledTimeout = options?.timeoutMs; return new Promise(() => {}); },
  } });
  const started = Date.now();
  const timedOut = await callRoute(route(stalled, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'foreground' } });
  assert.equal(timedOut.status, 200);
  assert.equal(timedOut.json.value.transport, 'saved-only');
  assert.equal(timedOut.json.value.message, '切换桌面模式超时，请求已中止，真实结果未知；请稍后在设置页查看实际模式。');
  assert.equal(stalledSignal?.aborted, true);
  assert.equal(stalledTimeout, 20);
  assert.ok(Date.now() - started < 1000);
  assert.equal(stalled.currentMode(), 'foreground');
});

test('routes /set treats a busy bridge (409) and transport errors as saved-only fallbacks', async () => {
  const busy = Object.assign(new Error('正在切换桌面模式，请等当前切换结束。'), { statusCode: 409 });
  const busyApi = createSettingsApi({ dataDir: temp(), sessionControl: {
    preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background',
    setDesktopMode: async () => { throw busy; },
  } });
  const busyReply = await callRoute(route(busyApi, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'session' } });
  assert.equal(busyReply.status, 200);
  assert.equal(busyReply.json.value.transport, 'saved-only');
  assert.equal(busyReply.json.value.message, '上一次切换还没结束，请稍后再试。');
  assert.equal(busyApi.currentMode(), 'session');

  const errors: Array<Error & { code?: string; statusCode?: number }> = [
    Object.assign(new Error('reset'), { code: 'ECONNRESET' }),
    Object.assign(new Error('pipe'), { code: 'EPIPE' }),
    Object.assign(new Error('aborted'), { code: 'ECONNABORTED' }),
    Object.assign(new Error('method not allowed'), { statusCode: 405 }),
    Object.assign(new Error('not implemented'), { statusCode: 501 }),
  ];
  for (const error of errors) {
    const api = createSettingsApi({ dataDir: temp(), sessionControl: {
      preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background',
      setDesktopMode: async () => { throw error; },
    } });
    const reply = await callRoute(route(api, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'background' } });
    const label = String(error.code ?? error.statusCode);
    assert.equal(reply.status, 200, label);
    assert.equal(reply.json.value.transport, 'saved-only', label);
    assert.equal(api.currentMode(), 'background', label);
  }
});

test('routes /set reports a failed mode-file write as 500 instead of claiming saved-only', async () => {
  const dataDir = temp();
  mkdirSync(join(dataDir, 'desktop-mode.json'), { recursive: true });
  writeFileSync(join(dataDir, 'desktop-mode.json', 'keep'), 'x', 'utf8');
  const api = createSettingsApi({ dataDir, sessionControl: {
    preview: async () => ({}), stop: async () => ({}), getDesktopMode: () => 'background',
    setDesktopMode: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }); },
  } });
  const reply = await callRoute(route(api, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'session' } });
  assert.equal(reply.status, 500);
  assert.deepEqual(reply.json, { ok: false, message: '写入模式文件失败' });

  const plainDir = temp();
  mkdirSync(join(plainDir, 'desktop-mode.json'), { recursive: true });
  writeFileSync(join(plainDir, 'desktop-mode.json', 'keep'), 'x', 'utf8');
  const plain = createSettingsApi({ dataDir: plainDir });
  const plainReply = await callRoute(route(plain, '/set'), { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: { desktopMode: 'foreground' } });
  assert.equal(plainReply.status, 500);
  assert.deepEqual(plainReply.json, { ok: false, message: '写入模式文件失败' });
});

test('cli.ts no longer polls desktop-mode.json: the 800ms watcher is gone', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8');
  assert.equal(source.includes('modeTimer'), false);
  assert.equal(source.includes('setInterval('), false);
  assert.ok(source.includes('setDesktopMode: async'));
  assert.ok(source.includes('getDesktopMode:'));
});

import { resolveBootDesktopMode } from '../src/desktop/modeFile.ts';

test('resolveBootDesktopMode never auto-starts session or foreground and respects stop marker', () => {
  assert.deepEqual(resolveBootDesktopMode('session', true), { action: 'halt', savedMode: 'session' });
  assert.deepEqual(resolveBootDesktopMode('foreground', true), { action: 'halt', savedMode: 'foreground' });
  assert.deepEqual(resolveBootDesktopMode('background', true), { action: 'halt', savedMode: 'background' });
  assert.deepEqual(resolveBootDesktopMode('off', true), { action: 'halt', savedMode: 'off' });
  assert.deepEqual(resolveBootDesktopMode('session', false), { action: 'fallback-background', savedMode: 'session', target: 'background' });
  assert.deepEqual(resolveBootDesktopMode('foreground', false), { action: 'fallback-background', savedMode: 'foreground', target: 'background' });
  assert.deepEqual(resolveBootDesktopMode('background', false), { action: 'apply', savedMode: 'background', target: 'background' });
  assert.deepEqual(resolveBootDesktopMode('off', false), { action: 'off', savedMode: 'off' });
});

test('cli.ts routes startup desktop mode through resolveBootDesktopMode with remember: false', () => {
  const source = readFileSync(fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'utf8');
  assert.ok(source.includes('resolveBootDesktopMode(savedMode, existsSync(stopFile))'));
  assert.ok(source.includes('computer.setDesktopMode(bootPlan.target, { remember: false })'));
});
