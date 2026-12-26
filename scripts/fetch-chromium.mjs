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
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const VENDOR_ROOT = join(REPO_ROOT, 'vendor', 'chromium');
const VERSION = '159.0.8154.112';
const REVISION = '1739869';
const PLATFORM = 'win64';
const ARCHIVE_NAME = 'chrome-headless-shell-win64.zip';
const SOURCE_URL = `https://storage.googleapis.com/chrome-for-testing-public/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`;
const METADATA_URL = `https://googlechromelabs.github.io/chrome-for-testing/${VERSION}.json`;
const ARCHIVE_SHA256 = '7ad3b156ffc0c19e6cb6ecb2767c00b4d97496425d1792688e1a98bed58e8ccd';
const ENTRY_SHA256 = '3447dd83b710b350a045daa0590ad126d1923840b6907d3e19b4965982e20c41';
const VERSION_DIR = join(VENDOR_ROOT, `win64-${VERSION}`);
const ENTRY_PATH = join(VERSION_DIR, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
const ENTRY_RELATIVE = relative(VENDOR_ROOT, ENTRY_PATH).split(sep).join('/');
const MANIFEST_PATH = join(VENDOR_ROOT, 'manifest.json');
const DEFAULT_ARCHIVE_PATH = join(REPO_ROOT, 'artifacts', 'chromium-download', ARCHIVE_NAME);
const TRIM_NOTE = 'kept locales en-US.pak and zh-CN.pak only; removed hyphen-data and resources/accessibility';

const HELP = [
  'Usage: node scripts/fetch-chromium.mjs [--verify] [--force] [--zip <path>]',
  '',
  '  (no flags)     use a local archive when present, otherwise download; verify SHA-256; extract; write manifest',
  '  --verify       verify vendor/chromium/manifest.json and the entry SHA-256 only',
  '  --force        re-download from the official URL and re-extract (alias --refetch; ignores any cached archive)',
  '  --zip <path>   use a specific local archive (SHA-256 is still checked)',
  '',
  `Pinned: chromium-headless-shell ${VERSION} (${PLATFORM})`,
  `Source:  ${SOURCE_URL}`,
  `Archive: ${ARCHIVE_SHA256}`,
  `Entry:   ${ENTRY_SHA256}`,
  '',
  'The optional download cache is artifacts/chromium-download/chrome-headless-shell-win64.zip',
  '(override with the EVOCU_CHROMIUM_ZIP environment variable).',
].join('\n');

function parseArgs(argv) {
  const options = { verify: false, force: false, zip: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify') options.verify = true;
    else if (arg === '--force' || arg === '--refetch') options.force = true;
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

async function downloadArchive(destination) {
  mkdirSync(dirname(destination), { recursive: true });
  const partial = `${destination}.partial-${process.pid}`;
  console.log(`downloading ${SOURCE_URL}`);
  try {
    const response = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(300_000) });
    if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status} ${response.statusText}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    renameSync(partial, destination);
  } catch (error) {
    try { rmSync(partial, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  console.log(`saved ${destination}`);
}

function findCachedArchive() {
  const candidates = [process.env.EVOCU_CHROMIUM_ZIP, DEFAULT_ARCHIVE_PATH, join(VENDOR_ROOT, ARCHIVE_NAME)];
  for (const candidate of candidates) {
    if (candidate && candidate.trim() && existsSync(candidate)) return resolve(candidate);
  }
  return null;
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
  if (!existsSync(ENTRY_PATH)) throw new Error(`解压后没有找到入口：${ENTRY_PATH}`);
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

main().catch((error) => {
  console.error(`fetch-chromium: ${error.message}`);
  process.exitCode = 1;
});