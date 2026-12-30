// src/browser/headed.ts
// On-demand GUI (headed) Chromium runtime stored in the user data dir so plugin upgrades keep it intact
// and the Release tarball stays lean. Default remains the bundled headless shell.
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrowserRuntimeCode } from './runtime.ts';

export const HEADED_VERSION = '159.0.8154.112';
export const HEADED_PLATFORM = 'win64';
export const HEADED_ARCHIVE_NAME = 'chrome-win64.zip';
export const HEADED_SOURCE_URL = `https://storage.googleapis.com/chrome-for-testing-public/${HEADED_VERSION}/${HEADED_PLATFORM}/${HEADED_ARCHIVE_NAME}`;
export const HEADED_ENTRY_REL = `win64-${HEADED_VERSION}/chrome-win64/chrome.exe`;
export const HEADED_MANIFEST_FILE = 'manifest.json';
export const BROWSER_UI_PREF_FILE = 'browser-ui.json';
export const RUNTIME_MODE_FILE = 'runtime.mode';

export interface HeadedManifest {
  schema: 1;
  name: 'chrome-for-testing-headed';
  version: string;
  platform: 'win64';
  entry: string;
  entrySha256: string;
  archiveSha256: string;
  sourceUrl: string;
  installedAt?: string;
}

export interface HeadedRuntimeStatus {
  installed: boolean;
  version: string | null;
  binary: string | null;
  sizeMB: number | null;
  root: string;
  manifestPath: string;
  sourceUrl: string;
  detail: string;
  /** Machine-readable reason when a manifest or binary check rejects the install (part of the status contract). */
  code?: BrowserRuntimeCode;
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

function insideRoot(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..');
}

const verifiedHeaded = new Map<string, { key: string; sha: string }>();

/** SHA-256 in bounded chunks; synchronous because headedRuntimeStatus is called from browser.status(). */
function sha256FileSync(file: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(file, 'r');
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally { closeSync(fd); }
  return hash.digest('hex');
}

export function headedRuntimeRoot(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env['EVOCU_CHROMIUM_HEADED_ROOT']?.trim();
  return override ? resolve(override) : join(dataDir, 'chromium-headed');
}

export function headedManifestPath(dataDir: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(headedRuntimeRoot(dataDir, env), HEADED_MANIFEST_FILE);
}

export function parseHeadedManifest(raw: unknown): HeadedManifest | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const m = raw as Record<string, unknown>;
  if (m.schema !== 1 || m.name !== 'chrome-for-testing-headed' || m.platform !== HEADED_PLATFORM) return null;
  if (typeof m.version !== 'string' || !m.version.trim()) return null;
  if (typeof m.entry !== 'string' || !m.entry.trim()) return null;
  if (typeof m.sourceUrl !== 'string' || !m.sourceUrl.trim()) return null;
  if (!isHex64(m.entrySha256) || !isHex64(m.archiveSha256)) return null;
  return m as unknown as HeadedManifest;
}

export function headedRuntimeStatus(dataDir: string, env: NodeJS.ProcessEnv = process.env): HeadedRuntimeStatus {
  const root = headedRuntimeRoot(dataDir, env);
  const manifestPath = join(root, HEADED_MANIFEST_FILE);
  if (!existsSync(manifestPath)) {
    return {
      installed: false,
      version: null,
      binary: null,
      sizeMB: null,
      root,
      manifestPath,
      sourceUrl: HEADED_SOURCE_URL,
      detail: '未安装（可选：安装后可在设置页开启「显示浏览器窗口」观看 Agent 操作）',
      code: 'BROWSER_RUNTIME_MISSING',
    };
  }
  try {
    const manifest = parseHeadedManifest(JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')));
    if (!manifest) {
      return {
        installed: false,
        version: null,
        binary: null,
        sizeMB: null,
        root,
        manifestPath,
        sourceUrl: HEADED_SOURCE_URL,
        detail: '图形界面浏览器清单无效，请重新安装',
        code: 'BROWSER_RUNTIME_MANIFEST_INVALID',
      };
    }
    if (manifest.version !== HEADED_VERSION) {
      return {
        installed: false, version: manifest.version, binary: null, sizeMB: null, root, manifestPath, sourceUrl: HEADED_SOURCE_URL,
        code: 'BROWSER_RUNTIME_MANIFEST_INVALID',
        detail: `图形界面浏览器版本不符：期望 ${HEADED_VERSION}，清单是 ${manifest.version}，请重新安装`,
      };
    }
    if (manifest.entry !== HEADED_ENTRY_REL) {
      return {
        installed: false, version: manifest.version, binary: null, sizeMB: null, root, manifestPath, sourceUrl: HEADED_SOURCE_URL,
        code: 'BROWSER_RUNTIME_MANIFEST_INVALID',
        detail: `图形界面浏览器入口不符：期望 ${HEADED_ENTRY_REL}，清单是 ${manifest.entry}，请重新安装`,
      };
    }
    const binary = resolve(root, manifest.entry);
    if (!insideRoot(root, binary) || !existsSync(binary)) {
      return {
        installed: false,
        version: manifest.version,
        binary: null,
        sizeMB: null,
        root,
        manifestPath,
        sourceUrl: HEADED_SOURCE_URL,
        detail: `清单已存在（${manifest.version}），但 chrome.exe 缺失，请重新安装`,
        code: 'BROWSER_RUNTIME_BINARY_MISSING',
      };
    }
    const stat = statSync(binary);
    const key = `${stat.size}:${stat.mtimeMs}`;
    let check = verifiedHeaded.get(binary);
    if (!check || check.key !== key) {
      check = { key, sha: sha256FileSync(binary) };
      verifiedHeaded.set(binary, check);
    }
    if (check.sha.toLowerCase() !== manifest.entrySha256.toLowerCase()) {
      return {
        installed: false, version: manifest.version, binary: null, sizeMB: Math.round((stat.size / (1024 * 1024)) * 10) / 10,
        root, manifestPath, sourceUrl: HEADED_SOURCE_URL, code: 'BROWSER_RUNTIME_HASH_MISMATCH',
        detail: `图形界面浏览器 chrome.exe SHA-256 不匹配：期望 ${manifest.entrySha256}，实际 ${check.sha}，请重新安装`,
      };
    }
    const sizeMB = Math.round((stat.size / (1024 * 1024)) * 10) / 10;
    return {
      installed: true,
      version: manifest.version,
      binary,
      sizeMB,
      root,
      manifestPath,
      sourceUrl: manifest.sourceUrl,
      detail: `已安装 ${manifest.version}（chrome.exe ${sizeMB} MB）`,
    };
  } catch (error) {
    return {
      installed: false,
      version: null,
      binary: null,
      sizeMB: null,
      root,
      manifestPath,
      sourceUrl: HEADED_SOURCE_URL,
      detail: `图形界面浏览器状态读取失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export function browserUiPrefPath(dataDir: string): string {
  return join(dataDir, BROWSER_UI_PREF_FILE);
}

export function readBrowserHeadedPref(dataDir: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(browserUiPrefPath(dataDir), 'utf8').replace(/^\uFEFF/, '')) as { headed?: unknown } | null;
    return Boolean(raw && typeof raw === 'object' && raw.headed === true);
  } catch {
    return false;
  }
}

export function writeBrowserHeadedPref(dataDir: string, headed: boolean): void {
  const file = browserUiPrefPath(dataDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ headed: Boolean(headed) }, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

/** Explicit EVOCU_BROWSER_HEADLESS overrides saved UI preference; default is headless (false). */
export function effectiveHeadedMode(dataDir: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env['EVOCU_BROWSER_HEADLESS']?.trim();
  if (flag === '0') return true;
  if (flag === '1') return false;
  return readBrowserHeadedPref(dataDir);
}

export function readBrowserRuntimeModeFile(profileDir: string): boolean | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(profileDir, RUNTIME_MODE_FILE), 'utf8').replace(/^\uFEFF/, '')) as { headed?: unknown } | null;
    if (raw && typeof raw === 'object' && typeof raw.headed === 'boolean') return raw.headed;
    return undefined;
  } catch {
    return undefined;
  }
}

export function writeBrowserRuntimeModeFile(profileDir: string, headed: boolean): void {
  try {
    if (!existsSync(profileDir)) return;
    writeFileSync(join(profileDir, RUNTIME_MODE_FILE), JSON.stringify({ headed: Boolean(headed) }), 'utf8');
  } catch { /* best effort */ }
}

export function clearBrowserRuntimeModeFile(profileDir: string): void {
  try { rmSync(join(profileDir, RUNTIME_MODE_FILE), { force: true }); } catch { /* best effort */ }
}
