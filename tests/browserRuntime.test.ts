// tests/browserRuntime.test.ts
// 内置 Chromium 运行时：清单解析、哈希校验失败、启动参数（禁遥测/同步/扩展）、代理与证书策略、孤儿清理。
// 全部使用临时目录与假文件，不联网、不启动真实浏览器。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BUNDLED_MANIFEST_FILE, DEFAULT_LAUNCH_TIMEOUT_MS, DEFAULT_TASK_TIMEOUT_MS, MAX_TABS, MAX_UPLOAD_BYTES, RUNTIME_PID_FILE,
  BrowserRuntimeError, bundledLaunchArgs, bundledRuntimeRoot, cleanupOrphanRuntime, cleanupRuntimeData, configureBrowserPolicy, parseRuntimeManifest,
  readBrowserPolicy, runtimeManifestPath, runtimeStatus, sha256File, verifyBundledRuntime,
} from '../src/browser/runtime.ts';
import { createBrowser } from '../src/browser/browser.ts';
import { createComputerUse } from '../src/computer.ts';
import { Faults } from '../src/shared/faults.ts';

const roots: string[] = [];
function tempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `evocu-${prefix}-`));
  roots.push(dir);
  return dir;
}
test.after(() => { for (const dir of roots) rmSync(dir, { recursive: true, force: true }); });

function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1, name: 'chromium-headless-shell', platform: 'win64', version: '1.2.3',
    entry: 'chromium-headless-shell.exe',
    entrySha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64),
    sourceUrl: 'https://example.invalid/chromium.zip', license: 'BSD-3-Clause', sbom: 'sbom.json',
    ...over,
  };
}

function writeRuntime(content = 'fake-chromium-binary', over: Record<string, unknown> = {}): { root: string; binary: string; sha: string } {
  const root = tempRoot('runtime');
  const binary = join(root, 'chromium-headless-shell.exe');
  writeFileSync(binary, content);
  const sha = createHash('sha256').update(content).digest('hex');
  writeFileSync(join(root, BUNDLED_MANIFEST_FILE), JSON.stringify(manifest({ entrySha256: sha, ...over })));
  return { root, binary, sha };
}

const isRuntimeError = (code: string, message?: string) => (error: unknown): boolean => {
  assert.ok(error instanceof BrowserRuntimeError, 'should be a BrowserRuntimeError');
  assert.equal(error.code, code);
  if (message !== undefined) assert.equal(error.message, message);
  assert.equal(error.name, 'BrowserRuntimeError');
  return true;
};

test('parseRuntimeManifest accepts a well-formed manifest', () => {
  const raw = manifest();
  const parsed = parseRuntimeManifest(raw);
  assert.equal(parsed, raw, 'returns the validated manifest object');
  assert.equal(parsed.schema, 1);
  assert.equal(parsed.name, 'chromium-headless-shell');
  assert.equal(parsed.version, '1.2.3');
});

test('parseRuntimeManifest rejects a non-object manifest', () => {
  for (const bad of [null, undefined, 'manifest', 42, []]) {
    assert.throws(() => parseRuntimeManifest(bad), isRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器清单不是对象。'));
  }
});

test('parseRuntimeManifest rejects an unsupported schema, name or platform', () => {
  for (const bad of [manifest({ schema: 2 }), manifest({ name: 'chrome' }), manifest({ platform: 'linux' })]) {
    assert.throws(() => parseRuntimeManifest(bad), isRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器清单的 schema/name/platform 不受支持。'));
  }
});

test('parseRuntimeManifest rejects missing or malformed fields with the exact message', () => {
  assert.throws(() => parseRuntimeManifest(manifest({ version: '  ' })), isRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器清单缺少 version。'));
  assert.throws(() => parseRuntimeManifest(manifest({ entrySha256: 'zz' })), isRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器清单的 SHA-256 格式不对。'));
  assert.throws(() => parseRuntimeManifest(manifest({ archiveSha256: 'a'.repeat(63) })), isRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器清单的 SHA-256 格式不对。'));
  assert.throws(() => parseRuntimeManifest(manifest({ headedEntry: 'chrome.exe' })), isRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器清单的 headedEntry/headedEntrySha256 不完整。'));
});

test('runtimeStatus reports an unsupported platform before looking at any files', () => {
  const status = runtimeStatus({ root: tempRoot('unsupported'), platform: 'linux', arch: 'x64' });
  assert.equal(status.state, 'unsupported');
  assert.equal(status.source, 'bundled');
  assert.equal(status.binary, null);
  assert.equal(status.code, 'BROWSER_RUNTIME_UNSUPPORTED');
  assert.equal(status.detail, '平台 linux/x64 不受支持');
  assert.ok(status.hint && status.hint.includes('Windows x64'));
});

test('runtimeStatus reports missing, corrupt and binary-missing manifests by code', () => {
  const empty = tempRoot('empty');
  const missing = runtimeStatus({ root: empty, platform: 'win32', arch: 'x64' });
  assert.equal(missing.state, 'missing');
  assert.equal(missing.code, 'BROWSER_RUNTIME_MISSING');
  assert.equal(missing.detail, `找不到内置浏览器清单 ${join(empty, BUNDLED_MANIFEST_FILE)}`);
  assert.ok(missing.hint);
  assert.equal(missing.source, 'bundled');

  const badRoot = tempRoot('badjson');
  writeFileSync(join(badRoot, BUNDLED_MANIFEST_FILE), '{not json');
  const corrupt = runtimeStatus({ root: badRoot, platform: 'win32', arch: 'x64' });
  assert.equal(corrupt.state, 'corrupt');
  assert.equal(corrupt.code, 'BROWSER_RUNTIME_MANIFEST_INVALID');

  const noBinaryRoot = tempRoot('nobinary');
  writeFileSync(join(noBinaryRoot, BUNDLED_MANIFEST_FILE), JSON.stringify(manifest()));
  const noBinary = runtimeStatus({ root: noBinaryRoot, platform: 'win32', arch: 'x64' });
  assert.equal(noBinary.state, 'corrupt');
  assert.equal(noBinary.code, 'BROWSER_RUNTIME_BINARY_MISSING');
  assert.equal(noBinary.detail, `内置 Chromium 入口不存在：${join(noBinaryRoot, 'chromium-headless-shell.exe')}`);

  const good = writeRuntime();
  const ready = runtimeStatus({ root: good.root, platform: 'win32', arch: 'x64' });
  assert.deepEqual(ready, { state: 'ready', source: 'bundled', binary: good.binary, version: '1.2.3' });
});

test('runtimeStatus treats an entry outside the runtime root as an invalid manifest', () => {
  const root = tempRoot('escape');
  writeFileSync(join(root, BUNDLED_MANIFEST_FILE), JSON.stringify(manifest({ entry: '../evil.exe' })));
  const status = runtimeStatus({ root, platform: 'win32', arch: 'x64' });
  assert.equal(status.state, 'corrupt');
  assert.equal(status.code, 'BROWSER_RUNTIME_MANIFEST_INVALID');
  assert.equal(status.detail, '[BROWSER_RUNTIME_MANIFEST_INVALID] 内置浏览器入口跑出了 vendor 目录。');
});

test('verifyBundledRuntime accepts a pinned binary and rejects a hash mismatch with BROWSER_RUNTIME_HASH_MISMATCH', async () => {
  const good = writeRuntime('the pinned binary');
  assert.equal(await sha256File(good.binary), good.sha);
  const info = await verifyBundledRuntime({ root: good.root, platform: 'win32', arch: 'x64' });
  assert.equal(info.source, 'bundled');
  assert.equal(info.binary, good.binary);
  assert.equal(info.version, '1.2.3');
  assert.equal(info.root, good.root);
  assert.equal(info.manifestPath, join(good.root, BUNDLED_MANIFEST_FILE));
  assert.equal(info.manifest.entrySha256, good.sha);

  const bad = writeRuntime('tampered', { entrySha256: '0'.repeat(64) });
  await assert.rejects(verifyBundledRuntime({ root: bad.root, platform: 'win32', arch: 'x64' }), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_RUNTIME_HASH_MISMATCH');
    assert.match(error.message, /^\[BROWSER_RUNTIME_HASH_MISMATCH\] 入口 SHA-256 不匹配：期望 0{64}，实际 [0-9a-f]{64}；修复：/);
    return true;
  });
  const after = runtimeStatus({ root: bad.root, platform: 'win32', arch: 'x64' });
  assert.equal(after.state, 'corrupt');
  assert.equal(after.code, 'BROWSER_RUNTIME_HASH_MISMATCH');
});

test('a cached hash mismatch is re-judged after the binary is repaired, and force re-hashes the same file', async () => {
  const runtime = writeRuntime('pinned!');
  writeFileSync(runtime.binary, 'tamper!');
  await assert.rejects(verifyBundledRuntime({ root: runtime.root, platform: 'win32', arch: 'x64' }), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_RUNTIME_HASH_MISMATCH');
    return true;
  });
  assert.equal(runtimeStatus({ root: runtime.root, platform: 'win32', arch: 'x64' }).code, 'BROWSER_RUNTIME_HASH_MISMATCH');

  // Repairing the file changes its size:mtimeMs key -> status is ready again and verify re-hashes successfully.
  writeFileSync(runtime.binary, 'pinned!');
  const repaired = new Date(Date.now() + 1000);
  utimesSync(runtime.binary, repaired, repaired);
  assert.equal(runtimeStatus({ root: runtime.root, platform: 'win32', arch: 'x64' }).state, 'ready');
  const info = await verifyBundledRuntime({ root: runtime.root, platform: 'win32', arch: 'x64' });
  assert.equal(info.binary, runtime.binary);

  // force:true still re-hashes even when the stat key matches the cached failure.
  writeFileSync(runtime.binary, 'tamper!');
  await assert.rejects(verifyBundledRuntime({ root: runtime.root, platform: 'win32', arch: 'x64' }), /BROWSER_RUNTIME_HASH_MISMATCH/);
  // Same file (same stat key), new manifest pinning the current bytes: the cached failure still blocks status, force recomputes.
  const tamperedSha = createHash('sha256').update('tamper!').digest('hex');
  writeFileSync(join(runtime.root, BUNDLED_MANIFEST_FILE), JSON.stringify(manifest({ entrySha256: tamperedSha })));
  assert.equal(runtimeStatus({ root: runtime.root, platform: 'win32', arch: 'x64' }).code, 'BROWSER_RUNTIME_HASH_MISMATCH', 'the stale failure still matches this stat key');
  const forced = await verifyBundledRuntime({ root: runtime.root, platform: 'win32', arch: 'x64', force: true });
  assert.equal(forced.binary, runtime.binary);
  assert.equal(forced.manifest.entrySha256, tamperedSha);
});

test('an invalid proxy env fails browser use with BROWSER_POLICY_INVALID instead of crashing startup', async t => {
  const saved = {
    EVOCU_BROWSER_PROXY: process.env.EVOCU_BROWSER_PROXY,
    HTTPS_PROXY: process.env.HTTPS_PROXY, HTTP_PROXY: process.env.HTTP_PROXY, ALL_PROXY: process.env.ALL_PROXY,
  };
  process.env.EVOCU_BROWSER_PROXY = 'not a url';
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const profileDir = tempRoot('badproxy');
  const browser = createBrowser({ profileDir, faults: new Faults() });
  const status = browser.status();
  assert.equal(status.state, 'missing');
  assert.equal(status.code, 'BROWSER_POLICY_INVALID');
  assert.equal(status.detail, '浏览器代理地址不合法：not a url（只接受 http/https/socks4/socks5 URL）。');
  assert.equal(status.hint, '检查浏览器代理环境变量（EVOCU_BROWSER_PROXY / HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）：只接受 http://、https://、socks4:// 或 socks5:// 地址。');
  await assert.rejects(() => browser.run(async p => p.location()), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_POLICY_INVALID');
    assert.match(error.message, /^\[BROWSER_POLICY_INVALID\] 浏览器代理地址不合法：not a url/);
    return true;
  });
  browser.stop();

  // createComputerUse builds the browser eagerly; a bad proxy must not kill MCP/plugin startup.
  const dataDir = tempRoot('badproxy-data');
  let computer: ReturnType<typeof createComputerUse> | undefined;
  assert.doesNotThrow(() => { computer = createComputerUse({ dataDir }); });
  assert.equal(computer!.status().browser.code, 'BROWSER_POLICY_INVALID');
  computer!.stop();
});

test('configureBrowserPolicy sends Browser.setDownloadBehavior deny and reports policy failures', async () => {
  const sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let closed = 0;
  const cdp = {
    send: async <T>(method: string, params?: Record<string, unknown>): Promise<T> => { sent.push({ method, params }); return {} as T; },
    on: () => () => {}, close: () => { closed++; }, closed: false,
  };
  const fetchImpl = (async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://fake/browser' }) })) as unknown as typeof fetch;
  let connectedUrl = '';
  await configureBrowserPolicy(4321, { fetchImpl, connect: async url => { connectedUrl = url; return cdp; } });
  assert.equal(connectedUrl, 'ws://fake/browser');
  assert.deepEqual(sent, [{ method: 'Browser.setDownloadBehavior', params: { behavior: 'deny', eventsEnabled: false } }]);
  assert.equal(closed, 1, 'the browser-level socket is always closed');

  await assert.rejects(configureBrowserPolicy(4321, {
    fetchImpl,
    connect: async () => ({ ...cdp, send: async () => { throw new Error('nope'); } }),
  }), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_POLICY_FAILED');
    assert.equal(error.message, '[BROWSER_POLICY_FAILED] 下载策略设置失败：nope');
    return true;
  });

  await assert.rejects(configureBrowserPolicy(4321, {
    fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
  }), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_POLICY_FAILED');
    assert.equal(error.message, '[BROWSER_POLICY_FAILED] 连不上内置浏览器策略端点：ECONNREFUSED');
    return true;
  });
});

test('verifyBundledRuntime surfaces the runtime status code when the runtime is missing', async () => {
  await assert.rejects(verifyBundledRuntime({ root: tempRoot('verifymissing'), platform: 'win32', arch: 'x64' }), (error: unknown) => {
    assert.ok(error instanceof BrowserRuntimeError);
    assert.equal(error.code, 'BROWSER_RUNTIME_MISSING');
    assert.match(error.message, /^\[BROWSER_RUNTIME_MISSING\] 找不到内置浏览器清单 /);
    return true;
  });
});

test('bundledLaunchArgs disables telemetry, sync and extensions and pins the isolated profile', () => {
  const policy = readBrowserPolicy({});
  const args = bundledLaunchArgs('C:\\profiles\\p', policy);
  assert.equal(args[0], '--user-data-dir=C:\\profiles\\p');
  assert.ok(args.includes('--remote-debugging-port=0'));
  for (const flag of ['--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-default-apps',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-domain-reliability', '--disable-client-side-phishing-detection',
    '--no-pings', '--deny-permission-prompts', '--mute-audio']) {
    assert.ok(args.includes(flag), `missing ${flag}`);
  }
  const features = args.find(arg => arg.startsWith('--disable-features='));
  assert.ok(features);
  for (const feature of ['Translate', 'MediaRouter', 'OptimizationHints', 'AutofillServerCommunication']) assert.ok(features.includes(feature));
  assert.ok(!args.some(arg => arg.startsWith('--proxy-server=')), 'no proxy unless configured');
  assert.ok(!args.includes('--ignore-certificate-errors'));
  assert.ok(!args.includes('--headless=new'), 'the bundled headless shell needs no window flag');
  assert.equal(args.at(-1), 'about:blank');
});

test('bundledLaunchArgs applies proxy and certificate policy and never adds a headless window flag', () => {
  const base = readBrowserPolicy({});
  const args = bundledLaunchArgs('p', { ...base, proxy: 'http://127.0.0.1:7890', ignoreCertificateErrors: true, headless: false });
  assert.ok(args.includes('--proxy-server=http://127.0.0.1:7890'));
  assert.ok(args.includes('--proxy-bypass-list=127.0.0.1;localhost;::1'));
  assert.ok(args.includes('--ignore-certificate-errors'));
  // The bundled entry is the headless shell (already headless): no --headless flag is appended for it.
  assert.ok(!args.includes('--headless=new'));
  assert.ok(!bundledLaunchArgs('p', base, { headless: true }).includes('--headless=new'));
});

test('readBrowserPolicy reads the proxy, certificate and headless switches from the environment', () => {
  assert.deepEqual(readBrowserPolicy({}), {
    downloads: 'deny', maxUploadBytes: MAX_UPLOAD_BYTES, maxTabs: MAX_TABS,
    taskTimeoutMs: DEFAULT_TASK_TIMEOUT_MS, launchTimeoutMs: DEFAULT_LAUNCH_TIMEOUT_MS,
    proxy: null, ignoreCertificateErrors: false, headless: true,
  });
  assert.equal(readBrowserPolicy({ EVOCU_BROWSER_PROXY: '  http://127.0.0.1:7890  ' }).proxy, 'http://127.0.0.1:7890');
  assert.equal(readBrowserPolicy({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }).proxy, 'socks5://127.0.0.1:1080');
  assert.equal(readBrowserPolicy({ HTTP_PROXY: 'socks4://127.0.0.1:1080' }).proxy, 'socks4://127.0.0.1:1080');
  assert.equal(readBrowserPolicy({ EVOCU_BROWSER_PROXY: 'http://a:1', HTTPS_PROXY: 'http://b:2' }).proxy, 'http://a:1');
  assert.equal(readBrowserPolicy({ EVOCU_BROWSER_IGNORE_CERT_ERRORS: '1' }).ignoreCertificateErrors, true);
  assert.equal(readBrowserPolicy({ EVOCU_BROWSER_IGNORE_CERT_ERRORS: '0' }).ignoreCertificateErrors, false);
  assert.equal(readBrowserPolicy({ EVOCU_BROWSER_HEADLESS: '0' }).headless, false);
  assert.equal(readBrowserPolicy({ EVOCU_BROWSER_HEADLESS: '1' }).headless, true);
});

test('readBrowserPolicy rejects a malformed proxy URL with BROWSER_POLICY_INVALID', () => {
  for (const bad of ['not a url', 'localhost:8080', 'ftp://127.0.0.1:21', 'http://']) {
    assert.throws(() => readBrowserPolicy({ EVOCU_BROWSER_PROXY: bad }), (error: unknown) => {
      assert.ok(error instanceof BrowserRuntimeError);
      assert.equal(error.code, 'BROWSER_POLICY_INVALID');
      assert.equal(error.message, `[BROWSER_POLICY_INVALID] 浏览器代理地址不合法：${bad}（只接受 http/https/socks4/socks5 URL）。`);
      return true;
    });
  }
});

test('bundle root and manifest path follow EVOCU_CHROMIUM_ROOT', () => {
  assert.equal(bundledRuntimeRoot({ EVOCU_CHROMIUM_ROOT: '  D:\\chromium  ' }), 'D:\\chromium');
  const root = tempRoot('manifestpath');
  assert.equal(runtimeManifestPath(root), join(root, BUNDLED_MANIFEST_FILE));
});

test('cleanupOrphanRuntime removes the stale port and pid files but leaves the rest of the profile', () => {
  const dir = tempRoot('orphan');
  writeFileSync(join(dir, 'DevToolsActivePort'), '9222\n/devtools/browser/x\n');
  writeFileSync(join(dir, RUNTIME_PID_FILE), '0');
  writeFileSync(join(dir, 'keep.txt'), 'keep');
  cleanupOrphanRuntime(dir);
  assert.equal(existsSync(join(dir, 'DevToolsActivePort')), false);
  assert.equal(existsSync(join(dir, RUNTIME_PID_FILE)), false);
  assert.equal(readFileSync(join(dir, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(existsSync(dir), true);
  cleanupOrphanRuntime(join(dir, 'does-not-exist'));
});

test('cleanupRuntimeData removes the profile and cache directories', () => {
  const profile = tempRoot('profile');
  const cache = tempRoot('cache');
  writeFileSync(join(profile, 'x'), 'x');
  writeFileSync(join(cache, 'y'), 'y');
  cleanupRuntimeData(profile, cache);
  assert.equal(existsSync(profile), false);
  assert.equal(existsSync(cache), false);
});
