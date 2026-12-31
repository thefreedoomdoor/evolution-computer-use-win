// tests/fetchChromiumRemove.test.ts
// v0.7.1: fetch-chromium.mjs --remove 只删运行时与下载缓存，保留 manifest/许可证/SBOM；npm 包不再带 Chromium 二进制。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SCRIPT = join(REPO_ROOT, 'scripts', 'fetch-chromium.mjs');
const KEPT = ['manifest.json', 'LICENSE.headless_shell', 'NOTICE.md', 'SBOM.json'];

function copyScript(root: string): string {
  const target = join(root, 'scripts', 'fetch-chromium.mjs');
  mkdirSync(dirname(target), { recursive: true });
  cpSync(SCRIPT, target);
  return target;
}
function run(script: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
}

test('fetch-chromium --remove: removes win64 runtimes, staging dirs and download caches, keeps manifest/license/notice/sbom', () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-remove-'));
  try {
    const script = copyScript(root);
    const vendor = join(root, 'vendor', 'chromium');
    const entryDir = join(vendor, 'win64-159.0.8154.112', 'chrome-headless-shell-win64');
    mkdirSync(entryDir, { recursive: true });
    writeFileSync(join(entryDir, 'chrome-headless-shell.exe'), 'fake-exe');
    mkdirSync(join(vendor, 'win64-150.0.0.1'), { recursive: true });
    mkdirSync(join(vendor, 'win64-159.0.8154.112.staging-99'), { recursive: true });
    for (const file of KEPT) writeFileSync(join(vendor, file), file);
    writeFileSync(join(vendor, 'chrome-headless-shell-win64.zip'), 'vendor-cache');
    const defaultCache = join(root, 'artifacts', 'chromium-download', 'chrome-headless-shell-win64.zip');
    mkdirSync(dirname(defaultCache), { recursive: true });
    writeFileSync(defaultCache, 'download-cache');
    const userZip = join(root, 'user-provided.zip');
    writeFileSync(userZip, 'user-zip');

    const result = run(script, ['--remove'], { EVOCU_CHROMIUM_ZIP: userZip });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(existsSync(join(vendor, 'win64-159.0.8154.112')), false);
    assert.equal(existsSync(join(vendor, 'win64-150.0.0.1')), false);
    assert.equal(existsSync(join(vendor, 'win64-159.0.8154.112.staging-99')), false);
    assert.equal(existsSync(join(vendor, 'chrome-headless-shell-win64.zip')), false);
    assert.equal(existsSync(defaultCache), false);
    for (const file of KEPT) assert.equal(existsSync(join(vendor, file)), true, file + ' 应保留');
    assert.equal(existsSync(userZip), true, 'EVOCU_CHROMIUM_ZIP 指定的用户归档不删');
    assert.equal(result.stdout.includes('removed ' + join(vendor, 'win64-159.0.8154.112')), true, result.stdout);
    assert.equal(result.stdout.includes('removed chromium-headless-shell 159.0.8154.112 runtime and download cache'), true, result.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium --remove: nothing installed prints nothing to remove and exits 0', () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-remove-empty-'));
  try {
    const script = copyScript(root);
    const result = run(script, ['--remove']);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(result.stdout.trim(), 'nothing to remove: ' + join(root, 'vendor', 'chromium', 'win64-159.0.8154.112'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetch-chromium --help documents --remove', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.includes('Usage: node scripts/fetch-chromium.mjs [--verify] [--force] [--zip <path>] [--remove]'), true);
  assert.equal(result.stdout.includes('--remove       remove the installed runtime (vendor/chromium/win64-*) and the default download cache;'), true);
});

test('fetch-chromium fresh install: extraction checks the staged entry inside the staging directory', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  assert.equal(source.includes("const ENTRY_REL = relative(VENDOR_ROOT, ENTRY_PATH).split(sep).join('/');"), true);
  assert.equal(source.includes('if (!existsSync(ENTRY_PATH)) throw new Error(`解压后没有找到入口：${ENTRY_PATH}`);'), false);
  assert.equal(source.includes('const stagedEntry = join(destination, ENTRY_REL.slice(`win64-${VERSION}/`.length));'), true);
  assert.equal(source.includes('if (!existsSync(stagedEntry)) throw new Error(`解压后没有找到入口：${stagedEntry}`);'), true);
});

test('fetch-chromium download: stalled connections are retried, IPv4 is preferred', () => {
  const source = readFileSync(SCRIPT, 'utf8');
  assert.equal(source.includes('const DOWNLOAD_STALL_MS = 30_000;'), true);
  assert.equal(source.includes('const DOWNLOAD_ATTEMPTS = 3;'), true);
  assert.equal(source.includes("setDefaultResultOrder('ipv4first')"), true);
  assert.equal(source.includes('下载 30 秒没有新数据，已放弃本次尝试'), true);
});

test('npm package files: vendor only ships manifest/license/notice/sbom, never Chromium binaries', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string; files: string[] };
  assert.equal(pkg.version, '0.9.0-beta1');
  assert.equal(pkg.files.includes('vendor'), false, 'files 不能整目录包含 vendor（会带进 win64-*/exe）');
  const vendorEntries = pkg.files.filter((entry) => entry.includes('vendor'));
  assert.deepEqual(vendorEntries, [
    'vendor/chromium/manifest.json',
    'vendor/chromium/LICENSE.headless_shell',
    'vendor/chromium/NOTICE.md',
    'vendor/chromium/SBOM.json',
  ]);
  for (const entry of pkg.files) {
    assert.equal(/win64-|chrome-headless-shell\.exe|\.exe$/i.test(entry), false, 'files 不应包含可执行文件：' + entry);
  }
  for (const entry of vendorEntries) assert.equal(existsSync(join(REPO_ROOT, entry)), true, entry + ' 应存在');
});

test('fetch-chromium download: a body that never sends data times out, retries and fails cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-fetch-stall-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/zip', 'content-length': '1000000' });
    res.flushHeaders();
    // Send headers and then never write a body chunk.
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  try {
    const address = server.address();
    const port = address && typeof address === 'object' ? address.port : 0;
    const script = copyScript(root);
    let source = readFileSync(script, 'utf8');
    source = source.replace(/const SOURCE_URL = .*;/, `const SOURCE_URL = 'http://127.0.0.1:${port}/chrome-headless-shell-win64.zip';`);
    source = source.replace('const DOWNLOAD_STALL_MS = 30_000;', 'const DOWNLOAD_STALL_MS = 400;');
    source = source.replace('const DOWNLOAD_ATTEMPTS = 3;', 'const DOWNLOAD_ATTEMPTS = 2;');
    writeFileSync(script, source);
    const started = Date.now();
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
      const child = spawn(process.execPath, [script], { cwd: root });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (data) => { stdout += data; });
      child.stderr.on('data', (data) => { stderr += data; });
      const killTimer = setTimeout(() => child.kill(), 20_000);
      child.on('close', (code) => { clearTimeout(killTimer); resolveRun({ code, stdout, stderr }); });
    });
    const elapsed = Date.now() - started;
    assert.equal(result.code, 1);
    assert.equal(result.stderr.includes('下载 30 秒没有新数据，已放弃本次尝试'), true, result.stderr);
    assert.equal(result.stdout.includes('download attempt 1 failed:'), true, result.stdout);
    assert.equal(result.stdout.includes('download attempt 2 failed:'), true, result.stdout);
    assert.equal(elapsed < 12_000, true, `stalled download must give up quickly, took ${elapsed}ms`);
    const downloadDir = join(root, 'artifacts', 'chromium-download');
    const log = readFileSync(join(downloadDir, 'download.log'), 'utf8');
    assert.equal(log.includes('attempt failed'), true);
    assert.equal(readdirSync(downloadDir).filter((name) => name.includes('.partial-')).length, 0);
  } finally {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
