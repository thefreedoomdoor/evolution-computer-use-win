import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createBrowser } from '../src/browser/browser.ts';
import {
  HEADED_ENTRY_REL,
  HEADED_SOURCE_URL,
  HEADED_VERSION,
  effectiveHeadedMode,
  headedRuntimeRoot,
  headedRuntimeStatus,
  readBrowserHeadedPref,
  readBrowserRuntimeModeFile,
  writeBrowserHeadedPref,
} from '../src/browser/headed.ts';
import { bundledLaunchArgs, quoteWindowsArg } from '../src/browser/runtime.ts';
import { createComputerUse } from '../src/computer.ts';
import { createMainDesktopSign } from '../src/desktop/sessionBanner.ts';
import { Faults } from '../src/shared/faults.ts';
import type { Cdp } from '../src/browser/cdp.ts';

function fakeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-headed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function installFakeHeaded(dataDir: string, options: { content?: string; version?: string; entry?: string; entrySha256?: string } = {}): string {
  const root = headedRuntimeRoot(dataDir, {});
  const exe = join(root, HEADED_ENTRY_REL);
  mkdirSync(join(root, `win64-${HEADED_VERSION}`, 'chrome-win64'), { recursive: true });
  const content = options.content ?? 'fake-chrome-binary';
  writeFileSync(exe, Buffer.from(content));
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({
    schema: 1,
    name: 'chrome-for-testing-headed',
    version: options.version ?? HEADED_VERSION,
    platform: 'win64',
    entry: options.entry ?? HEADED_ENTRY_REL,
    entrySha256: options.entrySha256 ?? sha256(content),
    archiveSha256: 'b'.repeat(64),
    sourceUrl: HEADED_SOURCE_URL,
  }), 'utf8');
  return exe;
}

test('headedRuntimeStatus handles missing, corrupt, and valid installs cleanly', t => {
  const dir = fakeTempDir(t);
  const missing = headedRuntimeStatus(dir, {});
  assert.equal(missing.installed, false);
  assert.equal(missing.sourceUrl, HEADED_SOURCE_URL);

  const root = headedRuntimeRoot(dir, {});
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'manifest.json'), '{not-json', 'utf8');
  assert.equal(headedRuntimeStatus(dir, {}).installed, false);

  // Path traversal entry must be rejected.
  writeFileSync(join(root, 'manifest.json'), JSON.stringify({
    schema: 1,
    name: 'chrome-for-testing-headed',
    version: HEADED_VERSION,
    platform: 'win64',
    entry: '../escape.exe',
    entrySha256: 'a'.repeat(64),
    archiveSha256: 'b'.repeat(64),
    sourceUrl: HEADED_SOURCE_URL,
  }), 'utf8');
  assert.equal(headedRuntimeStatus(dir, {}).installed, false);

  const exe = installFakeHeaded(dir);
  const ok = headedRuntimeStatus(dir, {});
  assert.equal(ok.installed, true);
  assert.equal(ok.version, HEADED_VERSION);
  assert.equal(ok.binary, exe);
});

test('headedRuntimeStatus rejects a tampered binary and a mismatched manifest version or entry', t => {
  const dir = fakeTempDir(t);
  const exe = installFakeHeaded(dir, { content: 'original-binary' });
  const expected = sha256('original-binary');
  assert.equal(headedRuntimeStatus(dir, {}).installed, true);
  // Same size, different bytes: the size:mtimeMs cache key must notice the new mtime and re-hash.
  writeFileSync(exe, Buffer.from('tampered-binary'));
  const future = new Date(Date.now() + 2000);
  utimesSync(exe, future, future);
  const tampered = headedRuntimeStatus(dir, {});
  assert.equal(tampered.installed, false);
  assert.equal(tampered.code, 'BROWSER_RUNTIME_HASH_MISMATCH');
  assert.equal(tampered.binary, null);
  assert.equal(tampered.detail, `图形界面浏览器 chrome.exe SHA-256 不匹配：期望 ${expected}，实际 ${sha256('tampered-binary')}，请重新安装`);

  const versionDir = fakeTempDir(t);
  installFakeHeaded(versionDir, { version: '1.0.0' });
  const wrongVersion = headedRuntimeStatus(versionDir, {});
  assert.equal(wrongVersion.installed, false);
  assert.equal(wrongVersion.code, 'BROWSER_RUNTIME_MANIFEST_INVALID');
  assert.equal(wrongVersion.detail, `图形界面浏览器版本不符：期望 ${HEADED_VERSION}，清单是 1.0.0，请重新安装`);

  const entryDir = fakeTempDir(t);
  const otherEntry = `win64-${HEADED_VERSION}/chrome-win64/other.exe`;
  installFakeHeaded(entryDir, { entry: otherEntry });
  const wrongEntry = headedRuntimeStatus(entryDir, {});
  assert.equal(wrongEntry.installed, false);
  assert.equal(wrongEntry.code, 'BROWSER_RUNTIME_MANIFEST_INVALID');
  assert.equal(wrongEntry.detail, `图形界面浏览器入口不符：期望 ${HEADED_ENTRY_REL}，清单是 ${otherEntry}，请重新安装`);
});

test('browser headed preference defaults to false and respects env overrides', t => {
  const dir = fakeTempDir(t);
  assert.equal(readBrowserHeadedPref(dir), false);
  assert.equal(effectiveHeadedMode(dir, {}), false);

  writeBrowserHeadedPref(dir, true);
  assert.equal(readBrowserHeadedPref(dir), true);
  assert.equal(effectiveHeadedMode(dir, {}), true);
  assert.equal(effectiveHeadedMode(dir, { EVOCU_BROWSER_HEADLESS: '1' }), false);

  writeBrowserHeadedPref(dir, false);
  assert.equal(effectiveHeadedMode(dir, { EVOCU_BROWSER_HEADLESS: '0' }), true);
});

test('bundledLaunchArgs adds --new-window only when headless is false', () => {
  const policy = {
    downloads: 'deny' as const,
    maxUploadBytes: 10,
    maxTabs: 8,
    taskTimeoutMs: 1000,
    launchTimeoutMs: 1000,
    proxy: null,
    ignoreCertificateErrors: false,
    headless: true,
  };
  assert.equal(bundledLaunchArgs('C:/p', policy, { headless: true }).includes('--new-window'), false);
  assert.equal(bundledLaunchArgs('C:/p', policy, { headless: false }).includes('--new-window'), true);
});

test('createBrowser uses headed Chromium when installed and enabled, and falls back to headless when missing', async t => {
  const dir = fakeTempDir(t);
  const profileDir = join(dir, 'browser');
  mkdirSync(profileDir, { recursive: true });
  const launched: Array<{ binary: string; headless: boolean | undefined }> = [];
  const headlessBin = join(dir, 'headless.exe');
  const fakeCdp: Cdp = {
    async send() { return { result: { value: { url: 'about:blank', title: '', controls: [], text: '' } } } as never; },
    on() { return () => {}; },
    close() {},
    closed: false,
  };

  let runningNow = 0;
  const browser = createBrowser({
    dataDir: dir,
    profileDir,
    faults: new Faults(),
    running: async () => runningNow,
    targets: async () => [{ id: 't1', type: 'page', url: 'about:blank', title: '', webSocketDebuggerUrl: 'ws://127.0.0.1/t1' }],
    connect: async () => fakeCdp,
    runtime: {
      status: () => ({ state: 'ready', source: 'bundled', binary: headlessBin, version: HEADED_VERSION }),
      verify: async () => ({
        source: 'bundled', binary: headlessBin, version: HEADED_VERSION, root: dir, manifestPath: join(dir, 'm.json'),
        manifest: { schema: 1, name: 'chromium-headless-shell', version: HEADED_VERSION, platform: 'win64', entry: 'headless.exe', entrySha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64), sourceUrl: 'https://example.com', license: 'LICENSE', sbom: 'SBOM.json' },
      }),
      launch: async (binary, _p, opts) => {
        launched.push({ binary, headless: opts?.headless });
        runningNow = 9222;
        return 9222;
      },
    },
  });

  // Preference enabled before headed is installed -> safely falls back to headless shell.
  writeBrowserHeadedPref(dir, true);
  await browser.run(async p => p.location());
  assert.deepEqual(launched[0], { binary: headlessBin, headless: true });
  assert.equal(readBrowserRuntimeModeFile(profileDir), false);
  assert.equal(browser.status().headed, false);

  // Install headed Chromium -> next call hot-switches to headed binary while keeping the same profileDir.
  const headedExe = installFakeHeaded(dir);
  await browser.run(async p => p.location());
  assert.deepEqual(launched[1], { binary: headedExe, headless: false });
  assert.equal(readBrowserRuntimeModeFile(profileDir), true);
  assert.equal(browser.status().headed, true);

  // Switch back to headless -> hot-switches back cleanly.
  writeBrowserHeadedPref(dir, false);
  await browser.run(async p => p.location());
  assert.deepEqual(launched[2], { binary: headlessBin, headless: true });
  assert.equal(readBrowserRuntimeModeFile(profileDir), false);
  assert.equal(browser.status().headed, false);
  browser.dispose();
});

test('a tampered headed binary is never spawned; the browser falls back to the bundled headless shell', async t => {
  const dir = fakeTempDir(t);
  const profileDir = join(dir, 'browser');
  mkdirSync(profileDir, { recursive: true });
  const launched: Array<{ binary: string; headless: boolean | undefined }> = [];
  const headlessBin = join(dir, 'headless.exe');
  const fakeCdp: Cdp = {
    async send() { return { result: { value: { url: 'about:blank', title: '', controls: [], text: '' } } } as never; },
    on() { return () => {}; }, close() {}, closed: false,
  };
  let runningNow = 0;
  const browser = createBrowser({
    dataDir: dir, profileDir, faults: new Faults(), running: async () => runningNow,
    targets: async () => [{ id: 't1', type: 'page', url: 'about:blank', title: '', webSocketDebuggerUrl: 'ws://127.0.0.1/t1' }],
    connect: async () => fakeCdp,
    runtime: {
      status: () => ({ state: 'ready', source: 'bundled', binary: headlessBin, version: HEADED_VERSION }),
      verify: async () => ({
        source: 'bundled', binary: headlessBin, version: HEADED_VERSION, root: dir, manifestPath: join(dir, 'm.json'),
        manifest: { schema: 1, name: 'chromium-headless-shell', version: HEADED_VERSION, platform: 'win64', entry: 'headless.exe', entrySha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64), sourceUrl: 'https://example.com', license: 'LICENSE', sbom: 'SBOM.json' },
      }),
      launch: async (binary, _p, opts) => { launched.push({ binary, headless: opts?.headless }); runningNow = 9222; return 9222; },
    },
  });
  writeBrowserHeadedPref(dir, true);
  const exe = installFakeHeaded(dir, { content: 'original-binary' });
  writeFileSync(exe, Buffer.from('tampered-binary'));
  const future = new Date(Date.now() + 2000);
  utimesSync(exe, future, future);
  await browser.run(async p => p.location());
  assert.deepEqual(launched, [{ binary: headlessBin, headless: true }], 'the tampered headed exe was not spawned');
  assert.equal(browser.status().headed, false);
  browser.dispose();
});

test('createMainDesktopSign plain mode renders DSH正在操作专用浏览器 with glow disabled', async () => {
  const calls: Array<{ op: string; args: Record<string, unknown> }> = [];
  const sign = createMainDesktopSign({
    call: async (op, args = {}) => { calls.push({ op, args }); },
  });
  await sign(true, '专用浏览器', undefined, 'plain');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.op, 'sign');
  assert.equal(calls[0]!.args.hwnd, 0);
  assert.equal(calls[0]!.args.glow, false);
  assert.equal(calls[0]!.args.text, 'DSH正在操作专用浏览器');
  await sign(false);
  assert.deepEqual(calls[1]!.args, { show: false });
});

test('computer.call shows browser banner for page_* calls and hides on stop without failing tools', async t => {
  const dir = fakeTempDir(t);
  const events: Array<{ show: boolean; app?: string }> = [];
  const fakeBrowser = {
    run: async <T>(work: (page: never, signal: AbortSignal) => Promise<T>) => work({
      open: async () => {},
      read: async () => '页 · http://example.com',
      takeDialogs: () => [],
    } as never, new AbortController().signal),
    show: async () => {},
    tabs: async () => [],
    switchTab: async () => {},
    closePage: async () => ({ closed: false, id: null }),
    status: () => ({ state: 'stopped' as const, binary: null }),
    stop: () => {},
  };
  const computer = createComputerUse({
    dataDir: dir,
    browser: fakeBrowser as never,
    messages: false,
    browserSign: async (show, app) => {
      events.push({ show, app });
      if (show) throw new Error('overlay busy');
    },
  });
  const res = await computer.call('page_read', {});
  assert.equal(res.text, '页 · http://example.com');
  assert.deepEqual(events[0], { show: true, app: '专用浏览器' });
  computer.stop();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events[1], { show: false, app: undefined });
});

test('setOverlayActive keeps the top capsule shown alongside thought/audit overlays and hides all three together', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-sync-banner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const events: Array<{ show: boolean; app: string | undefined }> = [];
  const computer = createComputerUse({
    dataDir: dir,
    browser: {
      run: async (fn: (page: never, signal: AbortSignal) => Promise<unknown>) => fn({
        location: () => 'http://example.com',
        takeDialogs: () => [],
        read: async () => '页 · http://example.com',
      } as never, new AbortController().signal),
      show: async () => {},
      tabs: async () => [],
      switchTab: async () => {},
      closePage: async () => ({ closed: false, id: null }),
      status: () => ({ state: 'stopped' as const, binary: null }),
      stop: () => {},
    } as never,
    messages: false,
    browserSign: async (show, app) => { events.push({ show, app }); },
  });
  computer.setOverlayActive(true);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events, [{ show: true, app: '电脑' }]);
  await computer.call('page_read', {});
  assert.deepEqual(events, [
    { show: true, app: '电脑' },
    { show: true, app: '专用浏览器' },
  ], 'upgrades capsule label smoothly with zero hide/flicker');
  computer.setOverlayActive(false);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events.at(-1), { show: false, app: undefined });
  computer.stop();
});

test('headless browser launches go through the hidden PowerShell helper; headed and system launches hide the console', () => {
  const runtime = readFileSync(new URL('../src/browser/runtime.ts', import.meta.url), 'utf8');
  assert.equal(runtime.includes("detached: true, stdio: 'ignore', windowsHide: true"), true);
  assert.equal(runtime.includes('windowsHide: headless'), false, 'runtime 不应按 headless 决定隐藏控制台');
  assert.equal(runtime.includes('spawn-hidden.ps1'), true, 'headless 走隐藏启动助手');
  assert.equal(runtime.includes('EVOCU_SPAWN_HIDDEN'), true, 'headless 请求隐藏控制台窗口');
  assert.equal(runtime.includes('EVOCU_SPAWN_ARG_LINE_B64'), true, '参数经 base64 命令行传给助手');
  const edge = readFileSync(new URL('../src/browser/edge.ts', import.meta.url), 'utf8');
  assert.equal(edge.includes("detached: true, stdio: 'ignore', windowsHide: true"), true);
  assert.equal(edge.includes('windowsHide: policy.headless'), false);
  const helper = readFileSync(new URL('../scripts/spawn-hidden.ps1', import.meta.url), 'utf8');
  assert.equal(helper.includes('Start-Process'), true);
  assert.equal(helper.includes('WindowStyle'), true, '助手以隐藏窗口启动浏览器');
  assert.equal(helper.includes('EVOCU_SPAWN_PIDFILE'), true, '助手把浏览器 PID 写回文件');
});

test('quoteWindowsArg quotes only arguments that need it', () => {
  assert.equal(quoteWindowsArg('--no-first-run'), '--no-first-run');
  assert.equal(quoteWindowsArg('--user-data-dir=C:\\profile'), '--user-data-dir=C:\\profile');
  assert.equal(quoteWindowsArg('--user-data-dir=C:\\a b\\c'), '"--user-data-dir=C:\\a b\\c"');
  assert.equal(quoteWindowsArg('a "b" c'), '"a \\"b\\" c"');
  assert.equal(quoteWindowsArg('C:\\dir\\'), 'C:\\dir\\');
});

test('fetch-chromium-headed.mjs prints help and refuses unsafe short dest', () => {
  const help = execFileSync(process.execPath, ['scripts/fetch-chromium-headed.mjs', '--help'], { encoding: 'utf8' });
  assert.match(help, /chrome-win64\.zip/);
  assert.throws(() => {
    execFileSync(process.execPath, ['scripts/fetch-chromium-headed.mjs', '--dest', 'C:\\'], { encoding: 'utf8', stdio: 'pipe' });
  });
});
