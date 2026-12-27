#!/usr/bin/env node
/**
 * On-demand installer for the full GUI (headed) Chrome for Testing runtime (159.0.8154.112, win64).
 * Stored in the user data directory (~/.evolution-computer-use/chromium-headed) by default so:
 *   1. The plugin Release tarball stays lean (no +350 MB bloat).
 *   2. Upgrading the plugin does not wipe out the downloaded GUI browser.
 *
 * Usage:
 *   node scripts/fetch-chromium-headed.mjs --dest <dir>              download (or reuse cached zip), extract, verify, write manifest
 *   node scripts/fetch-chromium-headed.mjs --dest <dir> --verify     verify manifest and chrome.exe SHA-256 only
 *   node scripts/fetch-chromium-headed.mjs --dest <dir> --force      re-download from official URL
 *   node scripts/fetch-chromium-headed.mjs --dest <dir> --zip <file> install from a local zip archive
 *   node scripts/fetch-chromium-headed.mjs --dest <dir> --remove     remove installed headed Chromium and manifest
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const VERSION = '159.0.8154.112';
const PLATFORM = 'win64';
const ARCHIVE_NAME = 'chrome-win64.zip';
const SOURCE_URL = `https://storage.googleapis.com/chrome-for-testing-public/${VERSION}/${PLATFORM}/${ARCHIVE_NAME}`;
const ENTRY_SUBPATH = join('chrome-win64', 'chrome.exe');
const ENTRY_RELATIVE = `win64-${VERSION}/chrome-win64/chrome.exe`;
const MANIFEST_NAME = 'manifest.json';

function defaultDest() {
  const override = process.env.EVOCU_CHROMIUM_HEADED_ROOT?.trim();
  if (override) return resolve(override);
  const dataDir = process.env.EVOCU_DATA_DIR?.trim() || join(homedir(), '.evolution-computer-use');
  return join(resolve(dataDir), 'chromium-headed');
}

function parseArgs(argv) {
  const options = { dest: defaultDest(), verify: false, force: false, remove: false, zip: undefined, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--verify') options.verify = true;
    else if (arg === '--force' || arg === '--refetch') options.force = true;
    else if (arg === '--remove' || arg === '--uninstall') options.remove = true;
    else if (arg === '--dest') {
      options.dest = resolve(argv[i + 1] || '');
      if (!argv[i + 1]) throw new Error('--dest 需要一个目录路径');
      i += 1;
    } else if (arg.startsWith('--dest=')) options.dest = resolve(arg.slice('--dest='.length));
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

function isSafeDest(dir) {
  const parts = resolve(dir).split(/[\\/]/).filter(Boolean);
  return parts.length >= 2;
}

function isInsideRoot(root, file) {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..');
}

function toWindowsQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function sha256File(file) {
  return new Promise((resolvePromise, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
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
    const response = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(600_000) });
    if (!response.ok || !response.body) throw new Error(`下载失败：HTTP ${response.status} ${response.statusText}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
    renameSync(partial, destination);
  } catch (error) {
    try { rmSync(partial, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  console.log(`saved ${destination}`);
}

function extractArchive(archive, destination) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type -AssemblyName System.IO.Compression.FileSystem',
    `[System.IO.Compression.ZipFile]::ExtractToDirectory(${toWindowsQuote(archive)}, ${toWindowsQuote(destination)})`,
  ].join('; ');
  runPowerShell(script);
}

async function verifyInstalled(dest) {
  const manifestPath = join(dest, MANIFEST_NAME);
  if (!existsSync(manifestPath)) throw new Error(`缺少 ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  if (manifest.schema !== 1 || manifest.name !== 'chrome-for-testing-headed' || manifest.platform !== PLATFORM || manifest.version !== VERSION) {
    throw new Error(`manifest 不匹配：${manifest.name ?? '?'} ${manifest.version ?? '?'}`);
  }
  const entry = resolve(dest, manifest.entry || '');
  if (!isInsideRoot(dest, entry) || !existsSync(entry)) throw new Error(`入口文件不存在：${entry}`);
  const actual = (await sha256File(entry)).toLowerCase();
  if (actual !== String(manifest.entrySha256 || '').toLowerCase()) {
    throw new Error(`chrome.exe SHA-256 不符：期望 ${manifest.entrySha256}，实际 ${actual}`);
  }
  return { manifest, entry };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(`Usage: node scripts/fetch-chromium-headed.mjs [--dest <dir>] [--verify|--force|--remove|--zip <file>]\nSource: ${SOURCE_URL}`);
    return;
  }
  if (!isSafeDest(options.dest)) throw new Error(`拒绝操作过短的目录：${options.dest}`);
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error(`图形界面 Chromium 仅支持 Windows x64（当前：${process.platform}/${process.arch}）`);
  }

  const versionDir = join(options.dest, `win64-${VERSION}`);
  const manifestPath = join(options.dest, MANIFEST_NAME);
  const cacheZip = join(options.dest, '.download-cache', ARCHIVE_NAME);

  if (options.remove) {
    rmSync(versionDir, { recursive: true, force: true });
    rmSync(manifestPath, { force: true });
    rmSync(join(options.dest, '.download-cache'), { recursive: true, force: true });
    try {
      if (existsSync(options.dest) && readdirSync(options.dest).length === 0) {
        rmSync(options.dest, { recursive: true, force: true });
      }
    } catch { /* best effort */ }
    console.log(`removed chrome-for-testing-headed from ${options.dest}`);
    return;
  }

  if (options.verify) {
    const { manifest, entry } = await verifyInstalled(options.dest);
    console.log(`verify OK: ${manifest.name} ${manifest.version} (${manifest.platform})`);
    console.log(`  entry: ${entry}`);
    return;
  }

  if (!options.force && !options.zip) {
    try {
      const { manifest } = await verifyInstalled(options.dest);
      console.log(`already installed: ${manifest.name} ${manifest.version} — use --force to re-download`);
      return;
    } catch { /* proceed with install */ }
  }

  let archive = null;
  if (options.zip) {
    archive = resolve(options.zip);
    if (!existsSync(archive)) throw new Error(`--zip 指定的文件不存在：${archive}`);
  } else if (!options.force && existsSync(cacheZip)) {
    archive = cacheZip;
  }
  if (!archive) {
    archive = cacheZip;
    await downloadArchive(archive);
  }

  const archiveSha256 = (await sha256File(archive)).toLowerCase();
  mkdirSync(options.dest, { recursive: true });
  const stagingDir = `${versionDir}.staging-${process.pid}`;
  rmSync(stagingDir, { recursive: true, force: true });
  mkdirSync(stagingDir, { recursive: true });
  try {
    extractArchive(archive, stagingDir);
    const stagedEntry = join(stagingDir, ENTRY_SUBPATH);
    if (!existsSync(stagedEntry)) throw new Error(`解压后没有找到 ${stagedEntry}`);
    const entrySha256 = (await sha256File(stagedEntry)).toLowerCase();
    rmSync(versionDir, { recursive: true, force: true });
    renameSync(stagingDir, versionDir);
    const manifest = {
      schema: 1,
      name: 'chrome-for-testing-headed',
      version: VERSION,
      platform: PLATFORM,
      entry: ENTRY_RELATIVE,
      entrySha256,
      archiveSha256,
      sourceUrl: SOURCE_URL,
      installedAt: new Date().toISOString(),
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    console.log(`installed chrome-for-testing-headed ${VERSION}: ${join(versionDir, ENTRY_SUBPATH)}`);
    console.log(`manifest: ${manifestPath}`);
  } catch (error) {
    try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw error;
  }
}

main().catch((error) => {
  console.error(`fetch-chromium-headed: ${error.message}`);
  process.exitCode = 1;
});
