#!/usr/bin/env node
/**
 * Fetch the pinned Chromium headless shell runtime into vendor/chromium.
 *
 * Usage:
 *   node scripts/fetch-chromium.mjs              fetch from a local archive if present, else download; verify; extract; write manifest
 *   node scripts/fetch-chromium.mjs --force      re-download from the official URL and re-extract (alias --refetch)
 *   node scripts/fetch-chromium.mjs --verify     verify the installed manifest and entry SHA-256 only (no network, no writes)
 *   node scripts/fetch-chromium.mjs --zip <file> use a specific local archive instead of the download cache
 *
 * Pure Node ESM, no npm dependencies. Extraction uses Windows PowerShell (.NET ZipFile API).
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setDefaultResultOrder } from 'node:dns';
import { appendFileSync, closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Prefer IPv4: on VMs/NAT networks a broken IPv6 route makes fetch hang until the whole timeout.
try { setDefaultResultOrder('ipv4first'); } catch { /* older Node: keep default */ }

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const VENDOR_ROOT = join(REPO_ROOT, 'vendor', 'chromium');
const VERSION = '159.0.8154.112';
const REVISION = '1739869';
const PLATFORM = 'win64';
const ARCHIVE_NAME = 'chrome-headless-shell-win64.zip';
const OFFICIAL_SOURCE_URL = `https://storage.googleapis.com/chrome-for-testing-public/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`;
// Built-in mirror (npmmirror). Tried before the official URL; skipped when SOURCE_URL is overridden
// to a custom/local endpoint so tests and offline setups never reach the public mirror.
const MIRROR_URL = `https://cdn.npmmirror.com/binaries/chrome-for-testing/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`;
const SOURCE_URL = OFFICIAL_SOURCE_URL;
const METADATA_URL = `https://googlechromelabs.github.io/chrome-for-testing/${VERSION}.json`;
const ARCHIVE_SHA256 = '7ad3b156ffc0c19e6cb6ecb2767c00b4d97496425d1792688e1a98bed58e8ccd';
const ENTRY_SHA256 = '3447dd83b710b350a045daa0590ad126d1923840b6907d3e19b4965982e20c41';
const VERSION_DIR = join(VENDOR_ROOT, `win64-${VERSION}`);
const ENTRY_PATH = join(VERSION_DIR, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
const ENTRY_REL = relative(VENDOR_ROOT, ENTRY_PATH).split(sep).join('/');
const ENTRY_RELATIVE = ENTRY_REL;
const MANIFEST_PATH = join(VENDOR_ROOT, 'manifest.json');
const DEFAULT_ARCHIVE_PATH = join(REPO_ROOT, 'artifacts', 'chromium-download', ARCHIVE_NAME);
const TRIM_NOTE = 'kept locales en-US.pak and zh-CN.pak only; removed hyphen-data and resources/accessibility';

const HELP = [
  'Usage: node scripts/fetch-chromium.mjs [--verify] [--force] [--zip <path>] [--remove]',
  '',
  '  (no flags)     use a local archive when present, otherwise download; verify SHA-256; extract; write manifest',
  '  --verify       verify vendor/chromium/manifest.json and the entry SHA-256 only',
  '  --force        re-download from the official URL and re-extract (alias --refetch; ignores any cached archive)',
  '  --zip <path>   use a specific local archive (SHA-256 is still checked)',
  '  --remove       remove the installed runtime (vendor/chromium/win64-*) and the default download cache;',
  '                 keeps manifest.json, LICENSE.headless_shell, NOTICE.md and SBOM.json',
  '',
  `Pinned: chromium-headless-shell ${VERSION} (${PLATFORM})`,
  `Source:  ${SOURCE_URL}`,
  `Mirror:  ${MIRROR_URL}`,
  `Archive: ${ARCHIVE_SHA256}`,
  `Entry:   ${ENTRY_SHA256}`,
  '',
  'The optional download cache is artifacts/chromium-download/chrome-headless-shell-win64.zip',
  '(override with the EVOCU_CHROMIUM_ZIP environment variable).',
  'Downloads try EVOCU_CHROMIUM_MIRROR (a URL template with {version}/{platform}/{archive} or a base',
  'directory) first, then the built-in npmmirror mirror, then the official source; every source is',
  'checked against the pinned archive SHA-256 and interrupted downloads resume with HTTP Range.',
].join('\n');

function parseArgs(argv) {
  const options = { verify: false, force: false, zip: undefined, remove: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify') options.verify = true;
    else if (arg === '--force' || arg === '--refetch') options.force = true;
    else if (arg === '--remove') options.remove = true;
    else if (arg === '--zip') {
      options.zip = argv[i + 1];
      if (!options.zip) throw new Error('--zip 需要一个路径');
      i += 1;
    } else if (arg.startsWith('--zip=')) options.zip = arg.slice('--zip='.length);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`未知参数：${arg}（用 --help 看用法）`);
  }
  return options;
}

function sha256File(file) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

function isInsideRoot(root, file) {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function toWindowsQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function runPowerShell(script) {
  const candidates = process.platform === 'win32' ? ['powershell.exe', 'pwsh.exe'] : ['pwsh'];
  let lastError;
  for (const exe of candidates) {
    try {
      execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        stdio: 'inherit',
        windowsHide: true,
        timeout: 15 * 60 * 1000,
      });
      return;
    } catch (error) {
      lastError = error;
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error(`需要 Windows PowerShell 的 .NET ZipFile 来解压（找不到 powershell.exe / pwsh）：${lastError ? lastError.message : ''}`);
}

const DOWNLOAD_STALL_MS = 30_000;
const DOWNLOAD_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1000;
let downloadLogFile = null;

function dlog(message) {
  try {
    if (!downloadLogFile) return;
    mkdirSync(dirname(downloadLogFile), { recursive: true });
    appendFileSync(downloadLogFile, `[${new Date().toISOString()}] ${message}\n`);
  } catch { /* best effort */ }
}

function timeoutAfter(ms, message) {
  let timer = null;
  const promise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  promise.catch(() => {});
  return { promise, cancel: () => { if (timer) clearTimeout(timer); } };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

function fileSize(file) {
  try { return statSync(file).size; } catch { return 0; }
}

// EVOCU_CHROMIUM_MIRROR accepts either a URL template with {version}/{platform}/{archive}
// placeholders, a full .zip URL, or a base directory that is expanded to <base>/<version>/<platform>/<archive>.
function expandMirrorTemplate(raw) {
  const template = String(raw ?? '').trim();
  if (!template) return null;
  if (/\{(version|platform|archive)\}/.test(template)) {
    return template
      .replaceAll('{version}', VERSION)
      .replaceAll('{platform}', PLATFORM)
      .replaceAll('{archive}', ARCHIVE_NAME);
  }
  const trimmed = template.replace(/\/+$/, '');
  if (/\.zip$/i.test(trimmed)) return trimmed;
  return `${trimmed}/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`;
}

function resolveSources() {
  const sources = [];
  const add = (label, url) => {
    if (!url) return;
    if (sources.some((source) => source.url === url)) return;
    sources.push({ label, url });
  };
  add('env-mirror', expandMirrorTemplate(process.env.EVOCU_CHROMIUM_MIRROR));
  if (SOURCE_URL === OFFICIAL_SOURCE_URL) add('builtin-mirror', MIRROR_URL);
  add(SOURCE_URL === OFFICIAL_SOURCE_URL ? 'official' : 'source', SOURCE_URL);
  return sources;
}

// One HTTP attempt against one source. If the partial file already holds N > 0 bytes (from a previous
// failed attempt or another source) the request asks for Range: bytes=N-. A 206 response appends,
// a 200 response (server ignored Range) rewrites from byte 0, and a 416 response means the partial
// is already complete and should go straight to the SHA-256 check.
async function downloadOnce(source, partial) {
  const startedAt = Date.now();
  const controller = new AbortController();
  const existing = fileSize(partial);
  const rangeHeader = existing > 0 ? `bytes=${existing}-` : null;
  dlog(`request ${source.url} (${source.label}) range=${rangeHeader ?? 'none'} existing=${existing}`);
  const connectWait = timeoutAfter(DOWNLOAD_STALL_MS, '连接 30 秒没有响应，已放弃本次尝试');
  let response;
  try {
    const fetchPromise = fetch(source.url, {
      signal: controller.signal,
      headers: rangeHeader ? { Range: rangeHeader } : undefined,
    });
    fetchPromise.catch(() => {});
    response = await Promise.race([fetchPromise, connectWait.promise]);
  } finally {
    connectWait.cancel();
  }
  const status = response.status;
  if (status === 416) {
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    try { controller.abort(); } catch { /* best effort */ }
    dlog(`response 416 after ${Date.now() - startedAt}ms source=${source.url} range=${rangeHeader ?? 'none'} offset=${existing} total=${existing} (treated as complete)`);
    return { status, offset: existing, received: 0, total: existing };
  }
  if ((status !== 200 && status !== 206) || !response.body) {
    try { await response.body?.cancel?.(); } catch { /* best effort */ }
    try { controller.abort(); } catch { /* best effort */ }
    throw new Error(`下载失败：HTTP ${status} ${response.statusText}`);
  }
  const append = status === 206 && existing > 0;
  const offset = append ? existing : 0;
  let total = null;
  const contentRange = response.headers.get('content-range');
  if (contentRange) {
    const match = /\/(\d+)$/.exec(contentRange);
    if (match) total = Number(match[1]);
  }
  if (total === null) {
    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > 0) total = offset + contentLength;
  }
  dlog(`response ${status} after ${Date.now() - startedAt}ms source=${source.url} range=${rangeHeader ?? 'none'} offset=${offset} total=${total === null ? 'unknown' : total} mode=${append ? 'append' : 'rewrite'}`);
  const reader = response.body.getReader();
  // Synchronous writes keep the bytes that already arrived on disk when an attempt is interrupted,
  // so the next attempt can resume from the real partial size with Range.
  const fd = openSync(partial, append ? 'a' : 'w');
  let received = 0;
  let lastLogged = offset;
  try {
    for (;;) {
      const readWait = timeoutAfter(DOWNLOAD_STALL_MS, '下载 30 秒没有新数据，已放弃本次尝试');
      const readPromise = reader.read();
      readPromise.catch(() => {});
      let result;
      try {
        result = await Promise.race([readPromise, readWait.promise]);
      } finally {
        readWait.cancel();
      }
      if (result.done) break;
      const chunk = result.value;
      if (chunk && chunk.length > 0) {
        writeSync(fd, chunk);
        received += chunk.length;
        if (offset + received - lastLogged >= 1024 * 1024) {
          lastLogged = offset + received;
          dlog(`received ${offset + received}/${total === null ? '?' : total} bytes (offset ${offset}) after ${Date.now() - startedAt}ms`);
        }
      }
    }
    dlog(`attempt complete: ${received} bytes this attempt, ${offset + received} bytes total (offset ${offset}) in ${Date.now() - startedAt}ms`);
    return { status, offset, received, total };
  } catch (error) {
    try { await reader.cancel(); } catch { /* best effort */ }
    try { controller.abort(); } catch { /* best effort */ }
    const message = error && error.message ? error.message : error;
    dlog(`attempt failed after ${Date.now() - startedAt}ms at ${offset + received} bytes: ${message}`);
    throw new Error(`${message}（已接收 ${offset + received} 字节）`);
  } finally {
    try { closeSync(fd); } catch { /* best effort */ }
  }
}

async function downloadArchive(destination) {
  mkdirSync(dirname(destination), { recursive: true });
  const partial = `${destination}.partial-${process.pid}`;
  downloadLogFile = join(dirname(destination), 'download.log');
  const sources = resolveSources();
  const failures = [];
  dlog(`start ${destination} -> ${partial} (sources: ${sources.map((source) => source.url).join(', ')})`);
  for (let index = 0; index < sources.length; index += 1) {
    const source = sources[index];
    let reason = null;
    for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
      dlog(`source ${index + 1}/${sources.length} ${source.label} attempt ${attempt}/${DOWNLOAD_ATTEMPTS}`);
      console.log(`downloading ${source.url}`);
      try {
        const outcome = await downloadOnce(source, partial);
        const archiveHash = existsSync(partial) ? (await sha256File(partial)).toLowerCase() : '';
        if (archiveHash === ARCHIVE_SHA256) {
          renameSync(partial, destination);
          dlog(`saved ${destination} from ${source.url} (${outcome.status})`);
          console.log(`saved ${destination}`);
          return;
        }
        // Bad content: drop this source's product and try the next source (no point retrying the same bytes).
        reason = `archive SHA-256 不符（${partial}）：期望 ${ARCHIVE_SHA256}，实际 ${archiveHash || '<缺失>'}`;
        try { rmSync(partial, { force: true }); } catch { /* best effort */ }
        break;
      } catch (error) {
        reason = error && error.message ? error.message : String(error);
        dlog(`attempt ${attempt} failed: ${reason}`);
        console.log(`download attempt ${attempt} failed: ${reason}`);
        if (attempt < DOWNLOAD_ATTEMPTS) await sleep(RETRY_DELAY_MS);
      }
    }
    failures.push({ label: source.label, url: source.url, reason: reason || '未知原因' });
    dlog(`source ${source.label} failed: ${reason || '未知原因'}`);
    console.log(`source ${source.label} failed: ${reason || '未知原因'}`);
    if (index + 1 < sources.length) dlog(`source switch: ${source.label} -> ${sources[index + 1].label}`);
  }
  try { rmSync(partial, { force: true }); } catch { /* best effort */ }
  const summary = failures.map((failure) => `${failure.url}：${failure.reason}`).join('；');
  throw new Error(`所有下载源都失败（${failures.length} 个源）：${summary}`);
}

function findCachedArchive() {
  const candidates = [process.env.EVOCU_CHROMIUM_ZIP, DEFAULT_ARCHIVE_PATH, join(VENDOR_ROOT, ARCHIVE_NAME)];
  for (const candidate of candidates) {
    if (candidate && candidate.trim() && existsSync(candidate)) return resolve(candidate);
  }
  return null;
}

function removeInstalled() {
  const removed = [];
  const failed = [];
  const removeOne = (target) => {
    try {
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      removed.push(target);
    } catch (error) {
      failed.push({ target, message: error && error.message ? String(error.message) : String(error) });
    }
  };
  let entries = [];
  try {
    entries = readdirSync(VENDOR_ROOT, { withFileTypes: true });
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.startsWith('win64-')) removeOne(join(VENDOR_ROOT, entry.name));
  }
  for (const candidate of [join(VENDOR_ROOT, ARCHIVE_NAME), DEFAULT_ARCHIVE_PATH]) {
    if (existsSync(candidate)) removeOne(candidate);
  }
  if (failed.length > 0) {
    throw new Error('内置浏览器文件可能正被运行中的 Chromium 占用，先关闭它再重试：' + failed.map((item) => item.target + '（' + item.message + '）').join('；'));
  }
  if (removed.length === 0) {
    console.log(`nothing to remove: ${VERSION_DIR}`);
    return;
  }
  for (const target of removed) console.log(`removed ${target}`);
  console.log(`removed chromium-headless-shell ${VERSION} runtime and download cache`);
}

function extractArchive(archive, destination) {
  if (!isInsideRoot(VENDOR_ROOT, destination)) throw new Error(`拒绝解压到 vendor 目录之外：${destination}`);
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  // Use the .NET ZipFile API directly: Windows PowerShell 5.1's Expand-Archive can pick up the
  // PowerShell 7 Microsoft.PowerShell.Archive module from an inherited PSModulePath and then fail
  // with "Cannot find an overload for ExtractToDirectory and the argument count 3".
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::ExtractToDirectory(${toWindowsQuote(archive)}, ${toWindowsQuote(destination)})`,
  ].join('; ');
  runPowerShell(script);
  // The archive is extracted into a staging directory before it is renamed to VERSION_DIR,
  // so a fresh install must look for the entry inside the destination, not at ENTRY_PATH.
  const stagedEntry = join(destination, ENTRY_REL.slice(`win64-${VERSION}/`.length));
  if (!existsSync(stagedEntry)) throw new Error(`解压后没有找到入口：${stagedEntry}`);
}

/** Keep the package small enough: en-US and zh-CN locales only, no hyphenation data, no accessibility resources. */
function trimRuntime() {
  const entryDir = dirname(ENTRY_PATH);
  const localesDir = join(entryDir, 'locales');
  if (existsSync(localesDir)) {
    for (const name of readdirSync(localesDir)) {
      if (name !== 'en-US.pak' && name !== 'zh-CN.pak') rmSync(join(localesDir, name), { recursive: true, force: true });
    }
  }
  rmSync(join(entryDir, 'hyphen-data'), { recursive: true, force: true });
  rmSync(join(entryDir, 'resources', 'accessibility'), { recursive: true, force: true });
}

function writeManifest(entrySha256) {
  const manifest = {
    schema: 1,
    name: 'chromium-headless-shell',
    version: VERSION,
    revision: REVISION,
    platform: PLATFORM,
    entry: ENTRY_RELATIVE,
    entrySha256,
    archiveSha256: ARCHIVE_SHA256,
    archiveName: ARCHIVE_NAME,
    sourceUrl: SOURCE_URL,
    metadataUrl: METADATA_URL,
    license: 'vendor/chromium/LICENSE.headless_shell',
    sbom: 'vendor/chromium/SBOM.json',
    builtAt: new Date().toISOString().slice(0, 10),
    trimmed: TRIM_NOTE,
  };
  writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

async function verifyInstalled() {
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error(`缺少 ${MANIFEST_PATH}，先运行 node scripts/fetch-chromium.mjs`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  } catch (error) {
    throw new Error(`manifest.json 不是合法 JSON：${error.message}`);
  }
  const expected = {
    schema: 1,
    name: 'chromium-headless-shell',
    platform: PLATFORM,
    version: VERSION,
    sourceUrl: SOURCE_URL,
    archiveSha256: ARCHIVE_SHA256,
    entrySha256: ENTRY_SHA256,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (manifest[key] !== value) throw new Error(`manifest.${key} 不符：期望 ${value}，实际 ${manifest[key]}`);
  }
  for (const key of ['license', 'sbom']) {
    if (typeof manifest[key] !== 'string' || !manifest[key].trim()) throw new Error(`manifest 缺少 ${key}`);
    const target = resolve(REPO_ROOT, manifest[key]);
    if (!isInsideRoot(REPO_ROOT, target)) throw new Error(`manifest.${key} 跑出了仓库目录：${manifest[key]}`);
    if (!existsSync(target)) throw new Error(`manifest.${key} 指向的文件不存在：${manifest[key]}`);
  }
  const entryFile = resolve(VENDOR_ROOT, manifest.entry);
  if (!isInsideRoot(VENDOR_ROOT, entryFile)) throw new Error(`manifest.entry 跑出了 vendor 目录：${manifest.entry}`);
  if (!existsSync(entryFile)) throw new Error(`入口文件不存在：${entryFile}`);
  const entryHash = await sha256File(entryFile);
  if (entryHash !== ENTRY_SHA256) throw new Error(`entry SHA-256 不符：期望 ${ENTRY_SHA256}，实际 ${entryHash}`);
  const cachedArchive = findCachedArchive();
  if (cachedArchive) {
    const archiveHash = (await sha256File(cachedArchive)).toLowerCase();
    if (archiveHash !== ARCHIVE_SHA256) throw new Error(`archive SHA-256 不符（${cachedArchive}）：期望 ${ARCHIVE_SHA256}，实际 ${archiveHash}`);
  }
  return manifest;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(HELP); return; }

  if (options.remove) {
    removeInstalled();
    return;
  }

  if (options.verify) {
    const manifest = await verifyInstalled();
    console.log(`verify OK: ${manifest.name} ${manifest.version} (${manifest.platform})`);
    console.log(`  manifest: ${MANIFEST_PATH}`);
    console.log(`  entry:    ${ENTRY_PATH}`);
    return;
  }

  if (!options.force && !options.zip) {
    try {
      const manifest = await verifyInstalled();
      console.log(`already installed: ${manifest.name} ${manifest.version} — use --force to re-download`);
      return;
    } catch { /* 未安装或已损坏：继续走拉取流程 */ }
  }

  let archive = null;
  if (options.zip) {
    archive = resolve(options.zip);
    if (!existsSync(archive)) throw new Error(`--zip 指定的文件不存在：${archive}`);
  } else if (!options.force) {
    archive = findCachedArchive();
  }
  if (!archive) {
    archive = DEFAULT_ARCHIVE_PATH;
    await downloadArchive(archive);
  }

  const archiveHash = (await sha256File(archive)).toLowerCase();
  if (archiveHash !== ARCHIVE_SHA256) {
    if (!options.zip && archive === DEFAULT_ARCHIVE_PATH) { try { rmSync(archive, { force: true }); } catch { /* best effort */ } }
    throw new Error(`archive SHA-256 不符（${archive}）：期望 ${ARCHIVE_SHA256}，实际 ${archiveHash}`);
  }
  console.log(`archive SHA-256 OK: ${archive}`);

  const stagingDir = `${VERSION_DIR}.staging-${process.pid}`;
  try {
    extractArchive(archive, stagingDir);
    const stagedEntry = join(stagingDir, ENTRY_REL.slice(`win64-${VERSION}/`.length));
    const entryHash = (await sha256File(stagedEntry)).toLowerCase();
    if (entryHash !== ENTRY_SHA256) throw new Error(`entry SHA-256 不符：期望 ${ENTRY_SHA256}，实际 ${entryHash}`);
    rmSync(VERSION_DIR, { recursive: true, force: true });
    renameSync(stagingDir, VERSION_DIR);
  } catch (error) {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }
  trimRuntime();

  const entryDir = dirname(ENTRY_PATH);
  const vendorLicense = join(VENDOR_ROOT, 'LICENSE.headless_shell');
  const extractedLicense = join(entryDir, 'LICENSE.headless_shell');
  if (!existsSync(vendorLicense) && existsSync(extractedLicense)) copyFileSync(extractedLicense, vendorLicense);

  const entryHash = (await sha256File(ENTRY_PATH)).toLowerCase();
  if (entryHash !== ENTRY_SHA256) throw new Error(`entry SHA-256 不符：期望 ${ENTRY_SHA256}，实际 ${entryHash}`);
  writeManifest(entryHash);
  console.log(`installed chromium-headless-shell ${VERSION}: ${ENTRY_PATH}`);
  console.log(`manifest: ${MANIFEST_PATH}`);
}

main().then(() => {
  // A timed-out fetch can leave an undici socket/handle pending; exit explicitly so a failed
  // install never lingers as a stuck child process.
  process.exit(0);
}, (error) => {
  console.error(`fetch-chromium: ${error && error.message ? error.message : error}`);
  process.exit(1);
});
