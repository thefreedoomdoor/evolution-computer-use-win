import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectCdp, type Cdp } from './cdp.ts';

/** Error codes are part of the page_* contract: a caller can branch on them without parsing prose. */
export type BrowserRuntimeCode =
  | 'BROWSER_RUNTIME_MISSING'
  | 'BROWSER_RUNTIME_UNSUPPORTED'
  | 'BROWSER_RUNTIME_MANIFEST_INVALID'
  | 'BROWSER_RUNTIME_BINARY_MISSING'
  | 'BROWSER_RUNTIME_HASH_MISMATCH'
  | 'BROWSER_RUNTIME_START_FAILED'
  | 'BROWSER_RUNTIME_START_TIMEOUT'
  | 'BROWSER_POLICY_INVALID'
  | 'BROWSER_POLICY_FAILED'
  | 'BROWSER_RUNTIME_CLEANUP_FAILED';

export class BrowserRuntimeError extends Error {
  readonly code: BrowserRuntimeCode;
  constructor(code: BrowserRuntimeCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'BrowserRuntimeError';
    this.code = code;
  }
}

export interface ChromiumManifest {
  schema: 1;
  name: 'chromium-headless-shell';
  version: string;
  platform: 'win64';
  entry: string;
  entrySha256: string;
  archiveSha256: string;
  sourceUrl: string;
  license: string;
  sbom: string;
  builtAt?: string;
  /** Optional full Chromium entry for a future headed build; the bundled default is the headless shell. */
  headedEntry?: string;
  headedEntrySha256?: string;
}

export interface BundledRuntimeInfo {
  source: 'bundled';
  binary: string;
  version: string;
  root: string;
  manifestPath: string;
  manifest: ChromiumManifest;
  headedBinary?: string;
}

export interface RuntimeStatus {
  state: 'ready' | 'missing' | 'corrupt' | 'unsupported';
  source: 'bundled' | 'system' | null;
  binary: string | null;
  version: string | null;
  code?: BrowserRuntimeCode;
  detail?: string;
  hint?: string;
}

export interface BrowserRuntimePolicy {
  downloads: 'deny';
  maxUploadBytes: number;
  maxTabs: number;
  taskTimeoutMs: number;
  launchTimeoutMs: number;
  proxy: string | null;
  ignoreCertificateErrors: boolean;
  headless: boolean;
}

export const BUNDLED_MANIFEST_FILE = 'manifest.json';
export const RUNTIME_PID_FILE = 'runtime.pid';
export const PROFILE_MARKER_FILE = '.evocu-profile';
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_TABS = 8;
export const DEFAULT_TASK_TIMEOUT_MS = 120_000;
export const DEFAULT_LAUNCH_TIMEOUT_MS = 20_000;

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const verified = new Map<string, { key: string; ok: boolean; detail?: string }>();

export function packageRoot(): string {
  return PACKAGE_ROOT;
}

export function bundledRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['EVOCU_CHROMIUM_ROOT']?.trim();
  return override ? resolve(override) : join(PACKAGE_ROOT, 'vendor', 'chromium');
}

export function runtimeManifestPath(root = bundledRuntimeRoot()): string {
  return join(root, BUNDLED_MANIFEST_FILE);
}

function isHex64(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value);
}

export function parseRuntimeManifest(raw: unknown): ChromiumManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '内置浏览器清单不是对象。');
  const m = raw as Record<string, unknown>;
  if (m.schema !== 1 || m.name !== 'chromium-headless-shell' || m.platform !== 'win64') {
    throw new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '内置浏览器清单的 schema/name/platform 不受支持。');
  }
  for (const key of ['version', 'entry', 'sourceUrl', 'license', 'sbom'] as const) {
    if (typeof m[key] !== 'string' || !(m[key] as string).trim()) throw new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', `内置浏览器清单缺少 ${key}。`);
  }
  if (!isHex64(m.entrySha256) || !isHex64(m.archiveSha256)) throw new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '内置浏览器清单的 SHA-256 格式不对。');
  if (m.headedEntry !== undefined && (typeof m.headedEntry !== 'string' || !isHex64(m.headedEntrySha256))) {
    throw new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '内置浏览器清单的 headedEntry/headedEntrySha256 不完整。');
  }
  return m as unknown as ChromiumManifest;
}

function insideRoot(root: string, file: string): boolean {
  const rel = relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..');
}

function binaryPath(root: string, entry: string): string {
  const file = resolve(root, entry);
  if (!insideRoot(root, file)) throw new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', '内置浏览器入口跑出了 vendor 目录。');
  return file;
}

function statusHint(code: BrowserRuntimeCode): string {
  if (code === 'BROWSER_RUNTIME_UNSUPPORTED') return '当前内置 Chromium 只支持 Windows x64；ARM64 运行时尚未随包提供。';
  if (code === 'BROWSER_RUNTIME_MISSING' || code === 'BROWSER_RUNTIME_BINARY_MISSING' || code === 'BROWSER_RUNTIME_MANIFEST_INVALID') {
    return '在 DSH 插件设置页的「专用浏览器」卡片点「下载并安装专用浏览器」（安装插件后通常会自动后台下载），或运行 node scripts/fetch-chromium.mjs 拉取固定版本。';
  }
  if (code === 'BROWSER_RUNTIME_HASH_MISMATCH') return '内置浏览器文件被改动或损坏：在 DSH 插件设置页点「检查/修复专用浏览器」，或运行 node scripts/fetch-chromium.mjs --force 重新拉取。';
  return '查看运行时清单与日志；内置运行时不可用时 page_* 会明确失败，不会回退到用户日常浏览器。';
}

export function runtimeStatus(options: { root?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; arch?: string; force?: boolean } = {}): RuntimeStatus {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== 'win32' || arch !== 'x64') {
    return { state: 'unsupported', source: 'bundled', binary: null, version: null, code: 'BROWSER_RUNTIME_UNSUPPORTED', detail: `平台 ${platform}/${arch} 不受支持`, hint: statusHint('BROWSER_RUNTIME_UNSUPPORTED') };
  }
  const root = options.root ?? bundledRuntimeRoot(options.env);
  const manifestPath = runtimeManifestPath(root);
  if (!existsSync(manifestPath)) {
    return { state: 'missing', source: 'bundled', binary: null, version: null, code: 'BROWSER_RUNTIME_MISSING', detail: `找不到内置浏览器清单 ${manifestPath}`, hint: statusHint('BROWSER_RUNTIME_MISSING') };
  }
  let manifest: ChromiumManifest;
  try {
    manifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, '')));
  } catch (error) {
    const code = error instanceof BrowserRuntimeError ? error.code : 'BROWSER_RUNTIME_MANIFEST_INVALID';
    return { state: 'corrupt', source: 'bundled', binary: null, version: null, code, detail: error instanceof Error ? error.message : String(error), hint: statusHint(code) };
  }
  let binary: string;
  try { binary = binaryPath(root, manifest.entry); }
  catch (error) {
    return { state: 'corrupt', source: 'bundled', binary: null, version: manifest.version, code: 'BROWSER_RUNTIME_MANIFEST_INVALID', detail: error instanceof Error ? error.message : String(error), hint: statusHint('BROWSER_RUNTIME_MANIFEST_INVALID') };
  }
  if (!existsSync(binary)) {
    return { state: 'corrupt', source: 'bundled', binary, version: manifest.version, code: 'BROWSER_RUNTIME_BINARY_MISSING', detail: `内置 Chromium 入口不存在：${binary}`, hint: statusHint('BROWSER_RUNTIME_BINARY_MISSING') };
  }
  // A cached mismatch only describes the file it hashed: size:mtimeMs is the cache key, so a repaired (or replaced)
  // binary is re-judged instead of staying corrupt for the life of the process. `force` bypasses the negative cache.
  let key: string | undefined;
  try { const stat = statSync(binary); key = `${stat.size}:${stat.mtimeMs}`; } catch { /* unreadable: let verify report it */ }
  const check = verified.get(binary);
  if (!options.force && check && !check.ok && key !== undefined && check.key === key) {
    return { state: 'corrupt', source: 'bundled', binary, version: manifest.version, code: 'BROWSER_RUNTIME_HASH_MISMATCH', detail: check.detail, hint: statusHint('BROWSER_RUNTIME_HASH_MISMATCH') };
  }
  return { state: 'ready', source: 'bundled', binary, version: manifest.version };
}

export function sha256File(file: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(file);
    stream.on('error', reject);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

export async function verifyBundledRuntime(options: { root?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; arch?: string; force?: boolean } = {}): Promise<BundledRuntimeInfo> {
  const status = runtimeStatus(options);
  if (status.state !== 'ready' || !status.binary) {
    const code = status.code ?? 'BROWSER_RUNTIME_MISSING';
    throw new BrowserRuntimeError(code, `${status.detail ?? '内置 Chromium 运行时不可用'}${status.hint ? `；修复：${status.hint}` : ''}`);
  }
  const root = options.root ?? bundledRuntimeRoot(options.env);
  const manifestPath = runtimeManifestPath(root);
  let manifest: ChromiumManifest;
  try { manifest = parseRuntimeManifest(JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''))); }
  catch (error) { throw error instanceof BrowserRuntimeError ? error : new BrowserRuntimeError('BROWSER_RUNTIME_MANIFEST_INVALID', String(error)); }
  const binary = status.binary;
  const stat = statSync(binary);
  const key = `${stat.size}:${stat.mtimeMs}`;
  const cached = verified.get(binary);
  if (options.force || !cached || cached.key !== key) {
    const actual = await sha256File(binary);
    const ok = actual.toLowerCase() === manifest.entrySha256.toLowerCase();
    const detail = ok ? undefined : `入口 SHA-256 不匹配：期望 ${manifest.entrySha256}，实际 ${actual}`;
    verified.set(binary, { key, ok, ...(detail ? { detail } : {}) });
    if (!ok) throw new BrowserRuntimeError('BROWSER_RUNTIME_HASH_MISMATCH', `${detail}；修复：${statusHint('BROWSER_RUNTIME_HASH_MISMATCH')}`);
  }
  let headedBinary: string | undefined;
  if (manifest.headedEntry && manifest.headedEntrySha256) {
    const candidate = binaryPath(root, manifest.headedEntry);
    if (existsSync(candidate)) {
      const hstat = statSync(candidate);
      const hkey = `${hstat.size}:${hstat.mtimeMs}`;
      const hcached = verified.get(candidate);
      if (options.force || !hcached || hcached.key !== hkey) {
        const actual = await sha256File(candidate);
        const ok = actual.toLowerCase() === manifest.headedEntrySha256.toLowerCase();
        verified.set(candidate, { key: hkey, ok, ...(ok ? {} : { detail: `headedEntry SHA-256 不匹配：期望 ${manifest.headedEntrySha256}，实际 ${actual}` }) });
        if (!ok) throw new BrowserRuntimeError('BROWSER_RUNTIME_HASH_MISMATCH', `headedEntry SHA-256 不匹配：期望 ${manifest.headedEntrySha256}，实际 ${actual}`);
      }
      headedBinary = candidate;
    }
  }
  return { source: 'bundled', binary, version: manifest.version, root, manifestPath, manifest, ...(headedBinary ? { headedBinary } : {}) };
}

export function readBrowserPolicy(env: NodeJS.ProcessEnv = process.env): BrowserRuntimePolicy {
  const rawProxy = env['EVOCU_BROWSER_PROXY']?.trim() || env['HTTPS_PROXY']?.trim() || env['HTTP_PROXY']?.trim() || env['ALL_PROXY']?.trim() || '';
  if (rawProxy) {
    let ok = false;
    if (!/[\s"';,\x00-\x1f\x7f]/.test(rawProxy)) {
      try {
        const parsed = new URL(rawProxy);
        ok = ['http:', 'https:', 'socks4:', 'socks5:'].includes(parsed.protocol) && Boolean(parsed.hostname);
      } catch { ok = false; }
    }
    if (!ok) {
      const redacted = rawProxy.replace(/\/\/[^/@\s]+@/, '//***@');
      throw new BrowserRuntimeError('BROWSER_POLICY_INVALID', `浏览器代理地址不合法：${redacted}（只接受 http/https/socks4/socks5 URL）。`);
    }
  }
  const ignore = env['EVOCU_BROWSER_IGNORE_CERT_ERRORS'] === '1';
  const headless = env['EVOCU_BROWSER_HEADLESS'] !== '0';
  return {
    downloads: 'deny',
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxTabs: MAX_TABS,
    taskTimeoutMs: DEFAULT_TASK_TIMEOUT_MS,
    launchTimeoutMs: DEFAULT_LAUNCH_TIMEOUT_MS,
    proxy: rawProxy || null,
    ignoreCertificateErrors: ignore,
    headless,
  };
}

/** Flags for the bundled Chromium headless shell: isolated profile, no telemetry/sync/extensions/background services. */
export function bundledLaunchArgs(profileDir: string, policy: BrowserRuntimePolicy = readBrowserPolicy(), options: { headless?: boolean } = {}): string[] {
  const headless = options.headless ?? policy.headless;
  const args = [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--disable-extensions', '--disable-component-extensions-with-background-pages', '--disable-default-apps',
    '--disable-translate', '--disable-background-mode',
    '--disable-breakpad', '--disable-crash-reporter', '--disable-domain-reliability',
    '--disable-client-side-phishing-detection', '--no-pings', '--disable-dev-shm-usage',
    '--disable-features=Translate,MediaRouter,OptimizationHints,AutofillServerCommunication,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,PrivacySandboxSettings4',
    '--deny-permission-prompts', '--mute-audio', '--autoplay-policy=user-gesture-required',
    '--renderer-process-limit=4', '--disk-cache-size=52428800', '--window-size=1280,900', '--lang=zh-CN',
  ];
  if (policy.proxy) args.push(`--proxy-server=${policy.proxy}`, '--proxy-bypass-list=127.0.0.1;localhost;::1');
  if (policy.ignoreCertificateErrors) args.push('--ignore-certificate-errors');
  // Headed Chromium opens a visible window so the user can watch the agent work; the bundled headless shell has no UI.
  if (!headless) args.push('--new-window');
  args.push('about:blank');
  return args;
}

/** Windows CommandLineToArgvW quoting for the hidden helper's -ArgumentList string. */
export function quoteWindowsArg(arg: string): string {
  if (arg === '' || /[\s"]/.test(arg)) return '"' + arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  return arg;
}

function portFile(profileDir: string): string { return join(profileDir, 'DevToolsActivePort'); }
function readPort(profileDir: string): number {
  try {
    const port = Number(readFileSync(portFile(profileDir), 'utf8').split('\n')[0]);
    return Number.isSafeInteger(port) && port > 0 ? port : 0;
  } catch { return 0; }
}

function safeRm(target: string): void {
  const resolved = resolve(target);
  const parsed = resolved.split(/[\\/]/).filter(Boolean);
  if (parsed.length < 2) throw new BrowserRuntimeError('BROWSER_RUNTIME_CLEANUP_FAILED', `拒绝清理过短的路径：${resolved}`);
  rmSync(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

function isOwnedProcess(pid: number, profileDir: string): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (process.platform !== 'win32') return false;
  try {
    const script = `$pidNow = [int]$env:EVOCU_CHECK_PID; $dir = [string]$env:EVOCU_CHECK_DIR; $p = Get-CimInstance Win32_Process -Filter "ProcessId=$pidNow" -ErrorAction SilentlyContinue; if (-not $p -or -not $p.CommandLine) { exit 0 }; $cmd = [string]$p.CommandLine; $needle = "--user-data-dir=$dir"; $idx = $cmd.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase); $qneedle = '--user-data-dir="' + $dir + '"'; if ($cmd.IndexOf($qneedle, [StringComparison]::OrdinalIgnoreCase) -ge 0) { 'yes'; exit 0 }; if ($idx -ge 0) { $end = $idx + $needle.Length; if ($end -ge $cmd.Length -or $cmd[$end] -eq ' ' -or $cmd[$end] -eq '"') { 'yes' } }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 10_000,
      env: { ...process.env, EVOCU_CHECK_PID: String(pid), EVOCU_CHECK_DIR: profileDir },
    });
    return out.trim() === 'yes';
  } catch { return false; }
}

export function killOwnedRuntime(profileDir: string): void {
  const pidPath = join(profileDir, RUNTIME_PID_FILE);
  let pid = 0;
  try { pid = Number(readFileSync(pidPath, 'utf8').trim()); } catch { /* no pid file */ }
  if (pid > 0 && isOwnedProcess(pid, profileDir)) {
    try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 15_000 }); } catch { /* best effort */ }
  }
  rmSync(pidPath, { force: true });
}

export function cleanupOrphanRuntime(profileDir: string): void {
  if (!existsSync(profileDir)) return;
  killOwnedRuntime(profileDir);
  rmSync(portFile(profileDir), { force: true });
}

export async function configureBrowserPolicy(port: number, options: { timeoutMs?: number; fetchImpl?: typeof fetch; connect?: (url: string, options?: { timeoutMs?: number }) => Promise<Cdp> } = {}): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let version: { webSocketDebuggerUrl?: string };
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(options.timeoutMs ?? 10_000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    version = await response.json() as { webSocketDebuggerUrl?: string };
  } catch (error) {
    throw new BrowserRuntimeError('BROWSER_POLICY_FAILED', `连不上内置浏览器策略端点：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!version.webSocketDebuggerUrl) throw new BrowserRuntimeError('BROWSER_POLICY_FAILED', '内置浏览器没有返回 browser WebSocket 地址。');
  const cdp = await (options.connect ?? connectCdp)(version.webSocketDebuggerUrl, { timeoutMs: options.timeoutMs ?? 10_000 });
  try {
    await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: false });
  } catch (error) {
    throw new BrowserRuntimeError('BROWSER_POLICY_FAILED', `下载策略设置失败：${error instanceof Error ? error.message : String(error)}`);
  } finally { cdp.close(); }
}

export async function launchBundledBrowser(binary: string, profileDir: string, options: { timeoutMs?: number; policy?: BrowserRuntimePolicy; headless?: boolean; configure?: (port: number) => Promise<void> } = {}): Promise<number> {
  const policy = options.policy ?? readBrowserPolicy();
  const timeoutMs = options.timeoutMs ?? policy.launchTimeoutMs;
  mkdirSync(profileDir, { recursive: true });
  const marker = join(profileDir, PROFILE_MARKER_FILE);
  if (!existsSync(marker)) writeFileSync(marker, JSON.stringify({ managedBy: 'evolution-computer-use-win', createdAt: new Date().toISOString() }), 'utf8');
  cleanupOrphanRuntime(profileDir);
  rmSync(portFile(profileDir), { force: true });
  const headless = options.headless ?? policy.headless;
  const args = bundledLaunchArgs(profileDir, policy, { headless });
  let childError: Error | undefined;
  const pidPath = join(profileDir, RUNTIME_PID_FILE);
  let directPid: number | undefined;
  let helperExited = false;
  let helperErrorFile = '';
  // chrome-headless-shell.exe is a console-subsystem binary. On Windows 11 a detached spawn gives it its own
  // *visible* console window even with `windowsHide: true` (libuv's hide flag does not suppress the new console),
  // while a non-detached spawn avoids the window but dies with the host process. Headless launches therefore go
  // through a hidden PowerShell helper: Start-Process -WindowStyle Hidden starts the browser detached with no
  // console window at all. Headed chrome.exe is a GUI-subsystem binary and needs no helper.
  if (process.platform === 'win32' && headless) {
    const argline = args.map(quoteWindowsArg).join(' ');
    helperErrorFile = join(profileDir, '.spawn-error.txt');
    rmSync(pidPath, { force: true });
    rmSync(helperErrorFile, { force: true });
    const helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(PACKAGE_ROOT, 'scripts', 'spawn-hidden.ps1')], {
      stdio: 'ignore', windowsHide: true,
      env: {
        ...process.env,
        EVOCU_SPAWN_BIN: binary,
        EVOCU_SPAWN_ARG_LINE_B64: Buffer.from(argline, 'utf8').toString('base64'),
        EVOCU_SPAWN_HIDDEN: '1',
        EVOCU_SPAWN_PIDFILE: pidPath,
        EVOCU_SPAWN_ERRFILE: helperErrorFile,
      },
    });
    helper.once('error', error => { childError = error; });
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, Math.min(10_000, timeoutMs));
      helper.once('exit', () => { clearTimeout(timer); helperExited = true; resolve(); });
      helper.once('error', () => { clearTimeout(timer); resolve(); });
    });
  } else {
    // chrome.exe / msedge.exe are GUI-subsystem binaries: detached + windowsHide keeps their own window visible
    // and creates no console window.
    const child = spawn(binary, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.once('error', error => { childError = error; });
    child.unref();
    directPid = child.pid;
    if (child.pid) { try { writeFileSync(pidPath, String(child.pid), 'utf8'); } catch { /* best effort */ } }
  }
  const deadline = Date.now() + timeoutMs;
  let port = 0;
  const readPid = (): number => { try { return Number(readFileSync(pidPath, 'utf8').trim()) || 0; } catch { return 0; } };
  const killSpawned = () => {
    killOwnedRuntime(profileDir);
    const pid = readPid() || directPid || 0;
    if (pid > 0) {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 10_000 }); } catch { /* best effort */ }
    }
  };
  while (Date.now() < deadline) {
    if (childError) { killSpawned(); throw new BrowserRuntimeError('BROWSER_RUNTIME_START_FAILED', `内置 Chromium 启动失败：${childError.message}；修复：检查杀毒软件是否拦截，或运行 node scripts/fetch-chromium.mjs --verify。`); }
    port = readPort(profileDir);
    if (port) break;
    if (helperExited && readPid() === 0) {
      let detail = '';
      try { detail = readFileSync(helperErrorFile, 'utf8').trim(); } catch { /* no helper error recorded */ }
      killSpawned();
      throw new BrowserRuntimeError('BROWSER_RUNTIME_START_FAILED', `内置 Chromium 启动失败：${detail || '启动助手没有交出浏览器进程号'}；修复：检查杀毒软件是否拦截，或运行 node scripts/fetch-chromium.mjs --verify。`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!port) { killSpawned(); throw new BrowserRuntimeError('BROWSER_RUNTIME_START_TIMEOUT', `内置 Chromium 在 ${timeoutMs}ms 内没有打开调试端口；修复：检查本机端口/安全软件拦截，或关闭残留 chrome-headless-shell 进程后重试。`); }
  try { await (options.configure ?? configureBrowserPolicy)(port); }
  catch (error) { killSpawned(); throw error; }
  return port;
}

export function cleanupRuntimeData(profileDir: string, cacheDir?: string): void {
  try {
    cleanupOrphanRuntime(profileDir);
    if (existsSync(profileDir)) safeRm(profileDir);
    if (cacheDir && existsSync(cacheDir)) safeRm(cacheDir);
  } catch (error) {
    if (error instanceof BrowserRuntimeError) throw error;
    throw new BrowserRuntimeError('BROWSER_RUNTIME_CLEANUP_FAILED', error instanceof Error ? error.message : String(error));
  }
}
