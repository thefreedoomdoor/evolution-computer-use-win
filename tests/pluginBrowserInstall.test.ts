// tests/pluginBrowserInstall.test.ts
// v0.7.1: npm 包不带 Chromium 二进制；插件加载后自动下载；设置页安装/卸载与自动下载偏好。
import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- plugin/lib/routes.js is ESM JavaScript without type declarations
import { createSettingsApi } from '../plugin/lib/routes.js';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const made: string[] = [];
function temp(prefix = 'evocu-v071-'): string { const dir = mkdtempSync(join(tmpdir(), prefix)); made.push(dir); return dir; }
const savedRoot = process.env.EVOCU_CHROMIUM_ROOT;
const savedAuto = process.env.EVOCU_BROWSER_AUTO_INSTALL;
test.after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
  if (savedRoot === undefined) delete process.env.EVOCU_CHROMIUM_ROOT; else process.env.EVOCU_CHROMIUM_ROOT = savedRoot;
  if (savedAuto === undefined) delete process.env.EVOCU_BROWSER_AUTO_INSTALL; else process.env.EVOCU_BROWSER_AUTO_INSTALL = savedAuto;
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
const SAME_ORIGIN = { 'sec-fetch-site': 'same-origin', origin: 'http://127.0.0.1:1234', host: '127.0.0.1:1234' };
function route(api: any, path: string) {
  const found = api.routes.find((r: any) => r.path === path);
  assert.ok(found, `route ${path} exists`);
  return found.handler as (req: any, res: any) => void;
}
function installRuntime(chromiumRoot: string): void {
  const entry = join(chromiumRoot, 'win64-159.0.8154.112', 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, 'fake-exe');
  writeFileSync(join(chromiumRoot, 'manifest.json'), JSON.stringify({ entry: 'win64-159.0.8154.112/chrome-headless-shell-win64/chrome-headless-shell.exe', entrySha256: '00'.repeat(32) }));
}
function makeApi(run: (kind: string, args: string[]) => Promise<{ ok: boolean; output?: string }> | { ok: boolean; output?: string } = () => ({ ok: true, output: 'fake output' })) {
  const dataDir = temp();
  const calls: Array<{ kind: string; args: string[] }> = [];
  const api = createSettingsApi({
    dataDir,
    runBrowserScript: async (kind: string, args: string[]) => { calls.push({ kind, args }); return await run(kind, args); },
  });
  return { api, dataDir, calls };
}

test('插件加载后的自动下载只在缺失时启动一次，并写入 browserInstall 状态与 plugin-status', async () => {
  const runtimeRoot = temp('evocu-v071-missing-');
  process.env.EVOCU_CHROMIUM_ROOT = runtimeRoot;
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const { api, calls } = makeApi();
  const result = await api.maybeAutoInstallBrowser();
  assert.equal(result.started, true);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ kind: 'auto', args: [] }]);
  const status = await call(route(api, '/plugin-status'), { method: 'GET', headers: SAME_ORIGIN });
  assert.equal(status.status, 200);
  assert.equal(status.json.value.autoInstall, true);
  assert.equal(status.json.value.browserInstall.state, 'done');
  assert.equal(status.json.value.browserInstall.kind, 'auto');
  assert.equal(status.json.value.browserInstall.message, '内置浏览器已自动下载完成。');
  assert.equal(status.json.value.browserInstall.output, 'fake output');
  assert.equal(status.json.value.browser.ready, false);
});

test('自动下载：运行时就绪时跳过，偏好关闭与环境变量关闭也跳过', async () => {
  const runtimeRoot = temp('evocu-v071-ready-');
  installRuntime(runtimeRoot);
  process.env.EVOCU_CHROMIUM_ROOT = runtimeRoot;
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const ready = makeApi();
  assert.deepEqual(await ready.api.maybeAutoInstallBrowser(), { started: false, reason: 'ready' });
  assert.equal(ready.calls.length, 0);

  process.env.EVOCU_CHROMIUM_ROOT = temp('evocu-v071-missing2-');
  const disabled = makeApi();
  writeFileSync(join(disabled.dataDir, 'browser-ui.json'), JSON.stringify({ headed: true, autoInstall: false }) + '\n');
  assert.deepEqual(await disabled.api.maybeAutoInstallBrowser(), { started: false, reason: 'disabled-pref' });
  assert.equal(disabled.calls.length, 0);

  const envOff = makeApi();
  process.env.EVOCU_BROWSER_AUTO_INSTALL = '0';
  assert.deepEqual(await envOff.api.maybeAutoInstallBrowser(), { started: false, reason: 'disabled-env' });
  assert.equal(envOff.calls.length, 0);
});

test('自动下载失败时状态为 failed 并给出可重试提示', async () => {
  process.env.EVOCU_CHROMIUM_ROOT = temp('evocu-v071-failroot-');
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const { api } = makeApi(() => ({ ok: false, output: 'download failed' }));
  const result = await api.maybeAutoInstallBrowser();
  assert.equal(result.started, true);
  assert.equal(result.ok, false);
  const status = await call(route(api, '/plugin-status'), { method: 'GET', headers: SAME_ORIGIN });
  assert.equal(status.json.value.browserInstall.state, 'failed');
  assert.equal(status.json.value.browserInstall.message, '自动下载内置浏览器失败，可在下方「下载并安装专用浏览器」重试。');
  assert.equal(status.json.value.browserInstall.output, 'download failed');
});

test('自动下载进行中：再触发返回 busy，POST /browser/install 返回 409 且文案不变', async () => {
  process.env.EVOCU_CHROMIUM_ROOT = temp('evocu-v071-busy-');
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  let release: (value: { ok: boolean; output: string }) => void = () => {};
  const gate = new Promise<{ ok: boolean; output: string }>((resolve) => { release = resolve; });
  const { api, calls } = makeApi(() => gate);
  const pending = api.maybeAutoInstallBrowser();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [{ kind: 'auto', args: [] }]);
  assert.deepEqual(await api.maybeAutoInstallBrowser(), { started: false, reason: 'busy' });
  const busyReply = await call(route(api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: {} });
  assert.equal(busyReply.status, 409);
  assert.deepEqual(busyReply.json, { ok: false, code: 'busy', message: '正在下载或校验专用浏览器，请稍候。' });
  const running = await call(route(api, '/plugin-status'), { method: 'GET', headers: SAME_ORIGIN });
  assert.equal(running.json.value.browserInstall.state, 'running');
  assert.equal(running.json.value.browserInstall.kind, 'auto');
  release({ ok: true, output: 'done' });
  const finished = await pending;
  assert.equal(finished.ok, true);
  assert.equal(calls.length, 1);
});

test('POST /browser/install：verifyOnly 传 --verify、force 传 --force、默认无参数，原有成功文案不变', async () => {
  process.env.EVOCU_CHROMIUM_ROOT = temp('evocu-v071-args-');
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const { api, calls } = makeApi();
  const verify = await call(route(api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: { verifyOnly: true } });
  assert.equal(verify.status, 200);
  assert.equal(verify.json.message, '专用浏览器校验通过。');
  assert.equal(verify.json.status.browserInstall.state, 'done');
  const force = await call(route(api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: { force: true } });
  assert.equal(force.json.message, '专用浏览器已就绪。');
  const plain = await call(route(api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: {} });
  assert.equal(plain.json.message, '专用浏览器已就绪。');
  assert.deepEqual(calls.map((item) => item.args), [['--verify'], ['--force'], []]);
  assert.deepEqual(calls.map((item) => item.kind), ['manual', 'manual', 'manual']);
});

test('POST /browser/install {remove:true}：已安装时卸载成功，未安装时提示无需卸载，失败返回 500', async () => {
  const runtimeRoot = temp('evocu-v071-remove-');
  installRuntime(runtimeRoot);
  process.env.EVOCU_CHROMIUM_ROOT = runtimeRoot;
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const installed = makeApi();
  const removed = await call(route(installed.api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: { remove: true } });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.message, '卸载内置浏览器完成。');
  assert.deepEqual(installed.calls, [{ kind: 'remove', args: ['--remove'] }]);
  assert.equal(removed.json.status.browserInstall.kind, 'remove');
  assert.equal(removed.json.status.browserInstall.state, 'done');

  process.env.EVOCU_CHROMIUM_ROOT = temp('evocu-v071-remove-missing-');
  const notInstalled = makeApi();
  const nothing = await call(route(notInstalled.api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: { remove: true } });
  assert.equal(nothing.status, 200);
  assert.equal(nothing.json.message, '内置浏览器未安装，无需卸载。');
  assert.equal(nothing.json.status.browserInstall.state, 'done');
  assert.equal(nothing.json.status.browserInstall.message, '内置浏览器未安装，无需卸载。');

  const failing = makeApi(() => ({ ok: false, output: 'file in use' }));
  const failed = await call(route(failing.api, '/browser/install'), { method: 'POST', headers: SAME_ORIGIN, body: { remove: true } });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.code, 'install-failed');
  assert.equal(failed.json.message, '卸载内置浏览器失败。');
  assert.equal(failed.json.status.browserInstall.state, 'failed');
});

test('POST /browser/auto-install：保存偏好且保留 headed，开启时缺运行时会触发自动下载', async () => {
  const runtimeRoot = temp('evocu-v071-pref-');
  process.env.EVOCU_CHROMIUM_ROOT = runtimeRoot;
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const { api, dataDir, calls } = makeApi();
  writeFileSync(join(dataDir, 'browser-ui.json'), JSON.stringify({ headed: true, autoInstall: true }) + '\n');
  const off = await call(route(api, '/browser/auto-install'), { method: 'POST', headers: SAME_ORIGIN, body: { enabled: false } });
  assert.equal(off.status, 200);
  assert.equal(off.json.ok, true);
  assert.equal(off.json.autoInstall, false);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'browser-ui.json'), 'utf8')), { headed: true, autoInstall: false });
  assert.equal(calls.length, 0);

  const on = await call(route(api, '/browser/auto-install'), { method: 'POST', headers: SAME_ORIGIN, body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(on.json.autoInstall, true);
  assert.equal(on.json.triggered, true);
  assert.deepEqual(calls, [{ kind: 'auto', args: [] }]);
  assert.deepEqual(JSON.parse(readFileSync(join(dataDir, 'browser-ui.json'), 'utf8')), { headed: true, autoInstall: true });

  const bad = await call(route(api, '/browser/auto-install'), { method: 'POST', headers: SAME_ORIGIN, body: { enabled: 'yes' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.message, 'autoInstall 必须是 true 或 false。');
  const get = await call(route(api, '/browser/auto-install'), { method: 'GET', headers: SAME_ORIGIN });
  assert.equal(get.status, 405);
});

test('browser-ui.json 只有旧的 headed 字段时 autoInstall 默认为 true；坏 JSON 也回到默认', async () => {
  process.env.EVOCU_CHROMIUM_ROOT = temp('evocu-v071-pref-default-');
  delete process.env.EVOCU_BROWSER_AUTO_INSTALL;
  const { api, dataDir } = makeApi();
  writeFileSync(join(dataDir, 'browser-ui.json'), JSON.stringify({ headed: true }) + '\n');
  let status = await call(route(api, '/plugin-status'), { method: 'GET', headers: SAME_ORIGIN });
  assert.equal(status.json.value.autoInstall, true);
  writeFileSync(join(dataDir, 'browser-ui.json'), '{not json');
  status = await call(route(api, '/plugin-status'), { method: 'GET', headers: SAME_ORIGIN });
  assert.equal(status.json.value.autoInstall, true);
  assert.equal(status.json.value.browserInstall.state, 'idle');
  assert.equal(status.json.value.browserInstall.kind, '');
});

test('plugin/lib/index.js: apply 用 setImmediate 异步调度自动下载，不阻塞插件加载', () => {
  const source = readFileSync(join(REPO_ROOT, 'plugin', 'lib', 'index.js'), 'utf8');
  assert.equal(source.includes('const pending = api.maybeAutoInstallBrowser();'), true);
  assert.equal(source.includes('const timer = setImmediate(() => {'), true);
  assert.equal(source.includes("if (timer && typeof timer.unref === 'function') timer.unref();"), true);
  assert.equal(source.includes("console.error('[evolution-desktop-mode] 自动下载内置浏览器失败：', error);"), true);
});
