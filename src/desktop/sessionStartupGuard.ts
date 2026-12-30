/**
 * v24: read-only startup-entry guard for a child Windows session.
 *
 * Windows has one per-user startup switch shared by the main and child session.
 * Writing it (v20) disabled the real machine's startup apps too, so this module
 * NEVER writes the registry or startup folders. It only enumerates the enabled
 * candidates and, for the logon settling window after the child session logs in,
 * stops the matching processes that live inside that child session only.
 */
import { execFileSync, spawn } from 'node:child_process';
import { join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STARTUP_GUARD_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/session-startup-guard.ps1', import.meta.url));
export const STARTUP_GUARD_SCRIPT_TIMEOUT_MS = 30_000;
// Startup entries launch from explorer over the first minute or more after logon
// (2026-12-22 repro: explorer 20:14:27, Steam 20:14:53, GameViewer 20:15:26). The
// old 20s window stopped before those launches; keep the guard up for 3 minutes.
export const STARTUP_GUARD_WINDOW_MS = 180_000;
export const STARTUP_GUARD_POLL_MS = 200;

export const HKCU_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const HKCU_RUNONCE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
export const HKCU_STARTUP_APPROVED_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
export const HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder';
export const HKLM_RUN_KEY = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const HKLM_RUNONCE_KEY = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';

/** Raw scan output produced by scripts/session-startup-guard.ps1 -Action enumerate. */
export interface AutostartRawRunValue { name?: string; command?: string }
export interface AutostartRawFolderEntry { name?: string; path?: string }
export interface AutostartRawApproval { name?: string; bytes?: string | null }
export interface AutostartRawTask { name?: string; path?: string; enabled?: boolean; publisher?: string }
export interface AutostartRawService { name?: string; displayName?: string; startMode?: string }
export interface AutostartRawSnapshot {
  warnings?: string[];
  userRun?: AutostartRawRunValue[];
  userRunOnce?: AutostartRawRunValue[];
  userStartupFolder?: AutostartRawFolderEntry[];
  approvedRun?: AutostartRawApproval[];
  approvedStartupFolder?: AutostartRawApproval[];
  machineRun?: AutostartRawRunValue[];
  machineRunOnce?: AutostartRawRunValue[];
  machineStartupFolder?: AutostartRawFolderEntry[];
  scheduledTasks?: AutostartRawTask[];
  services?: AutostartRawService[];
  uwpStartupTasks?: AutostartRawRunValue[];
}

export interface AutostartCandidate {
  kind: 'hkcu-run' | 'startup-folder';
  id: string;
  path: string;
  displayName: string;
  command: string;
  originalEnabled: true;
  disableVia: 'startup-approved';
  approvedKey: string;
  approvedName: string;
  approvedBefore: string | null;
}

export interface AutostartReportItem {
  kind: string;
  id: string;
  path: string;
  displayName: string;
  reason: string;
}

export interface AutostartScanReport {
  candidates: AutostartCandidate[];
  skipped: AutostartReportItem[];
  reportOnly: AutostartReportItem[];
  warnings: string[];
}

export type StartupApprovedStatus = 'enabled' | 'disabled' | 'unknown';

const AUTOSTART_WHITELIST_PATTERNS: readonly RegExp[] = [
  /^SecurityHealth/i,
  /^Windows\s*Security\s+notification\s+icon$/i,
  /^Windows\s+Defender$/i,
  /^ctfmon(\.exe)?$/i,
  /^RtkAudUService/i,
  /^igfxTray/i,
  /^HotKeysCmds$/i,
  /^Persistence$/i,
];

export function isWhitelistedAutostartEntry(displayName: string, command?: string): boolean {
  const name = (displayName ?? '').trim();
  if (name !== '' && AUTOSTART_WHITELIST_PATTERNS.some((re) => re.test(name))) return true;
  if (command) {
    const lower = command.toLowerCase();
    if (lower.includes('securityhealthsystray') || lower.includes('\\windows defender\\') || lower.includes('\\ctfmon.exe')) return true;
  }
  return false;
}

/**
 * StartupApproved binary: first byte 0x02 = enabled, 0x03 = disabled.
 * A missing value means the default state, i.e. enabled.
 */
export function startupApprovedStatus(base64Bytes: string | null | undefined): StartupApprovedStatus {
  if (base64Bytes === null || base64Bytes === undefined) return 'enabled';
  if (base64Bytes === '') return 'unknown';
  const bytes = Buffer.from(base64Bytes, 'base64');
  if (bytes.length === 0) return 'unknown';
  if (bytes[0] === 0x02) return 'enabled';
  if (bytes[0] === 0x03) return 'disabled';
  return 'unknown';
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function approvalBytesMap(list: AutostartRawApproval[] | undefined): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const entry of list ?? []) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    map.set(name.toLowerCase(), typeof entry?.bytes === 'string' ? entry.bytes : null);
  }
  return map;
}

/**
 * Pure classification of the raw registry/folder scan.
 * Candidates are only enabled non-whitelisted HKCU Run entries and Startup
 * folder files (the two sources with a reversible StartupApproved switch).
 */
export function scanAutostart(raw: AutostartRawSnapshot | null | undefined): AutostartScanReport {
  const warnings: string[] = [];
  const skipped: AutostartReportItem[] = [];
  const reportOnly: AutostartReportItem[] = [];
  const candidates: AutostartCandidate[] = [];
  if (raw === null || raw === undefined || typeof raw !== 'object') {
    return { candidates, skipped, reportOnly, warnings: ['autostart 扫描结果为空'] };
  }
  if (Array.isArray(raw.warnings)) {
    for (const w of raw.warnings) if (typeof w === 'string' && w.trim() !== '') warnings.push(w.trim());
  }
  const approvedRun = approvalBytesMap(raw.approvedRun);
  const approvedFolder = approvalBytesMap(raw.approvedStartupFolder);
  const userRun = Array.isArray(raw.userRun) ? raw.userRun : [];
  const userRunOnce = Array.isArray(raw.userRunOnce) ? raw.userRunOnce : [];
  const userFolder = Array.isArray(raw.userStartupFolder) ? raw.userStartupFolder : [];

  for (const entry of userRun) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    const command = textOf(entry?.command);
    const id = 'hkcu-run:' + name;
    const path = HKCU_RUN_KEY + '\\' + name;
    if (isWhitelistedAutostartEntry(name, command)) {
      skipped.push({ kind: 'hkcu-run', id, path, displayName: name, reason: 'whitelisted' });
      continue;
    }
    const lower = name.toLowerCase();
    const approvedBefore = approvedRun.has(lower) ? (approvedRun.get(lower) ?? null) : null;
    const status = startupApprovedStatus(approvedBefore);
    if (status === 'disabled') {
      skipped.push({ kind: 'hkcu-run', id, path, displayName: name, reason: 'already-disabled' });
      continue;
    }
    if (status === 'unknown') {
      skipped.push({ kind: 'hkcu-run', id, path, displayName: name, reason: 'startup-approved-unknown' });
      warnings.push('StartupApproved 状态无法识别，跳过：' + path);
      continue;
    }
    candidates.push({
      kind: 'hkcu-run', id, path, displayName: name, command,
      originalEnabled: true, disableVia: 'startup-approved',
      approvedKey: HKCU_STARTUP_APPROVED_RUN_KEY, approvedName: name, approvedBefore,
    });
  }

  for (const entry of userFolder) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    const path = textOf(entry?.path) || name;
    const id = 'startup-folder:' + name;
    if (isWhitelistedAutostartEntry(name, path)) {
      skipped.push({ kind: 'startup-folder', id, path, displayName: name, reason: 'whitelisted' });
      continue;
    }
    const lower = name.toLowerCase();
    const approvedBefore = approvedFolder.has(lower) ? (approvedFolder.get(lower) ?? null) : null;
    const status = startupApprovedStatus(approvedBefore);
    if (status === 'disabled') {
      skipped.push({ kind: 'startup-folder', id, path, displayName: name, reason: 'already-disabled' });
      continue;
    }
    if (status === 'unknown') {
      skipped.push({ kind: 'startup-folder', id, path, displayName: name, reason: 'startup-approved-unknown' });
      warnings.push('StartupApproved 状态无法识别，跳过：' + path);
      continue;
    }
    candidates.push({
      kind: 'startup-folder', id, path, displayName: name, command: path,
      originalEnabled: true, disableVia: 'startup-approved',
      approvedKey: HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY, approvedName: name, approvedBefore,
    });
  }

  for (const entry of userRunOnce) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    const id = 'hkcu-runonce:' + name;
    const path = HKCU_RUNONCE_KEY + '\\' + name;
    // No documented reversible StartupApproved switch exists for RunOnce. Never delete it.
    skipped.push({ kind: 'hkcu-runonce', id, path, displayName: name, reason: 'runonce-no-reversible-switch' });
  }

  const addMachineRuns = (list: AutostartRawRunValue[] | undefined, kind: string, baseKey: string): void => {
    for (const entry of list ?? []) {
      const name = textOf(entry?.name);
      if (name === '') continue;
      reportOnly.push({ kind, id: kind + ':' + name, path: baseKey + '\\' + name, displayName: name, reason: 'machine-level-report-only' });
    }
  };
  addMachineRuns(raw.machineRun, 'machine-run', HKLM_RUN_KEY);
  addMachineRuns(raw.machineRunOnce, 'machine-runonce', HKLM_RUNONCE_KEY);
  for (const entry of Array.isArray(raw.machineStartupFolder) ? raw.machineStartupFolder : []) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    reportOnly.push({ kind: 'machine-startup-folder', id: 'machine-startup-folder:' + name, path: textOf(entry?.path) || name, displayName: name, reason: 'machine-level-report-only' });
  }
  for (const entry of Array.isArray(raw.scheduledTasks) ? raw.scheduledTasks : []) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    const path = textOf(entry?.path) || name;
    reportOnly.push({ kind: 'scheduled-task', id: 'scheduled-task:' + path + name, path, displayName: name, reason: 'scheduled-task-report-only' });
  }
  for (const entry of Array.isArray(raw.services) ? raw.services : []) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    reportOnly.push({ kind: 'service', id: 'service:' + name, path: name, displayName: textOf(entry?.displayName) || name, reason: 'service-not-touched' });
  }
  for (const entry of Array.isArray(raw.uwpStartupTasks) ? raw.uwpStartupTasks : []) {
    const name = textOf(entry?.name);
    if (name === '') continue;
    reportOnly.push({ kind: 'uwp-startup', id: 'uwp-startup:' + name, path: textOf(entry?.command) || name, displayName: name, reason: 'uwp-startup-p2-report-only' });
  }

  return { candidates, skipped, reportOnly, warnings };
}


/** One program to look for in the freshly logged-in child session (never in the main session). */
export interface SessionStartupGuardTarget {
  id: string;
  displayName: string;
  executablePath: string;
  shortcutPath: string;
  names: string[];
  /** Exact script path an interpreter startup entry runs ('' for direct executable targets). */
  scriptPath?: string;
}

export interface SessionStartupGuardPlan {
  targets: SessionStartupGuardTarget[];
  warnings: string[];
}

export interface SessionStartupGuardStartRequest {
  sessionId: number;
  targets: SessionStartupGuardTarget[];
  windowMs: number;
  pollMs: number;
}

export interface SessionStartupGuardHandle { stop(): void; }

export interface StartupGuardDeps {
  rawSnapshot?: AutostartRawSnapshot;
  runScript?: (request: { action: 'enumerate' }) => Record<string, unknown>;
  start?: (request: SessionStartupGuardStartRequest) => SessionStartupGuardHandle;
  windowMs?: number;
  pollMs?: number;
  timeoutMs?: number;
  onLog?: (line: string) => void;
}

/** First executable of a Run command: quoted path, unquoted path ending .exe, or first token. */
export function parseStartupCommandExecutable(command: string): string {
  const text = (command ?? '').trim();
  if (text === '') return '';
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    return end > 1 ? text.slice(1, end).trim() : text.slice(1).trim();
  }
  const withExe = /^(.+?\.exe)(?=\s|$)/i.exec(text);
  if (withExe) return withExe[1].trim();
  return text.split(/\s+/)[0].replace(/^"|"$/g, '').trim();
}

/** Process names PowerShell reports for an executable: with and without .exe, lowercase. */
export function startupGuardNamesFromExecutable(executablePath: string): string[] {
  const cleaned = (executablePath ?? '').trim().replace(/^"|"$/g, '');
  if (cleaned === '') return [];
  const leaf = cleaned.split(/[\\/]/).pop() ?? cleaned;
  const base = leaf.toLowerCase();
  const names = new Set<string>();
  if (base !== '') names.add(base);
  const stem = base.replace(/\.exe$/i, '');
  if (stem !== '') names.add(stem);
  return [...names];
}

function splitStartupCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (const ch of command) {
    if (ch === '"') { inQuotes = !inQuotes; hasToken = true; continue; }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false; }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/** Script or program argument an interpreter startup command runs; '' when it is inline code or absent. */
export function parseStartupCommandScript(command: string): string {
  const text = (command ?? '').trim();
  if (text === '') return '';
  const tokens = splitStartupCommandTokens(text);
  if (tokens.length < 2) return '';
  const exeLeaf = win32.basename(tokens[0].trim()).toLowerCase();
  const exe = exeLeaf.endsWith('.exe') ? exeLeaf : exeLeaf + '.exe';
  const rest = tokens.slice(1).map((token) => token.trim());
  const isSwitch = (token: string): boolean => token.startsWith('/') || token.startsWith('-');
  if (exe === 'powershell.exe' || exe === 'pwsh.exe') {
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i].toLowerCase();
      if (token === '-file' || token === '-f') return rest[i + 1] ?? '';
      if (token === '-command' || token === '-c' || token === '-encodedcommand' || token === '-ec' || token === '-e') return '';
    }
    return '';
  }
  if (exe === 'cmd.exe') {
    for (let i = 0; i < rest.length; i += 1) {
      const token = rest[i].toLowerCase();
      if (token === '/c' || token === '/k') {
        const payload = (rest[i + 1] ?? '').trim();
        const inner = splitStartupCommandTokens(payload);
        if (inner.length > 1) {
          const leaf = (payload.split(/[\\/]/).pop() ?? '').trim().toLowerCase();
          if (/\.(exe|com|bat|cmd|ps1|vbs|vbe|js|jse|wsf|hta|msi)$/.test(leaf)) return payload;
        }
        return inner.length > 0 ? inner[0] : payload;
      }
    }
    return '';
  }
  if (exe === 'wscript.exe' || exe === 'cscript.exe' || exe === 'rundll32.exe' || exe === 'regsvr32.exe' || exe === 'mshta.exe') {
    for (const token of rest) {
      if (token === '' || isSwitch(token)) continue;
      const comma = token.indexOf(',');
      return comma > 0 ? token.slice(0, comma).trim() : token;
    }
    return '';
  }
  return '';
}

/** Host executables that are shared with the desktop helper, the child-session host and this guard itself. */
export const STARTUP_GUARD_INTERPRETER_EXECUTABLES: readonly string[] = [
  'powershell.exe', 'pwsh.exe', 'cmd.exe', 'wscript.exe', 'cscript.exe',
  'rundll32.exe', 'regsvr32.exe', 'mshta.exe', 'conhost.exe', 'explorer.exe',
  'msiexec.exe',
];

/** True when the executable is an interpreter/host that shares its image with helper or system processes. */
export function isStartupGuardInterpreterExecutable(executablePath: string): boolean {
  const cleaned = (executablePath ?? '').trim().replace(/^"|"$/g, '');
  if (cleaned === '') return false;
  const leaf = win32.basename(cleaned).toLowerCase();
  if (leaf === '') return false;
  const withExe = leaf.endsWith('.exe') ? leaf : leaf + '.exe';
  return STARTUP_GUARD_INTERPRETER_EXECUTABLES.includes(withExe);
}

/** True for a drive/UNC/environment-rooted path. A bare leaf like QQ.exe is never enough to stop a process. */
export function isStartupGuardFullPath(executablePath: string): boolean {
  const cleaned = (executablePath ?? '').trim().replace(/^"|"$/g, '');
  if (cleaned === '') return false;
  return /^[A-Za-z]:[\\/]/.test(cleaned)
    || /^\\\\[^\\]+\\[^\\]+/.test(cleaned)
    || /^%[^%]+%[\\/]/.test(cleaned);
}

export function planSessionStartupGuard(scan: AutostartScanReport | null | undefined): SessionStartupGuardPlan {
  const warnings = scan && Array.isArray(scan.warnings) ? [...scan.warnings] : [];
  const targets: SessionStartupGuardTarget[] = [];
  if (!scan || !Array.isArray(scan.candidates)) return { targets, warnings };
  for (const candidate of scan.candidates) {
    if (candidate.kind === 'hkcu-run') {
      const executablePath = parseStartupCommandExecutable(candidate.command);
      const names = startupGuardNamesFromExecutable(executablePath);
      if (names.length === 0) { warnings.push('启动项没有可识别的可执行文件，跳过看护：' + candidate.displayName); continue; }
      if (isStartupGuardInterpreterExecutable(executablePath)) {
        const scriptPath = parseStartupCommandScript(candidate.command);
        if (scriptPath === '' || !isStartupGuardFullPath(scriptPath)) { warnings.push('解释器启动项的脚本路径无法确定，跳过看护：' + candidate.displayName); continue; }
        targets.push({ id: candidate.id, displayName: candidate.displayName, executablePath, shortcutPath: '', names, scriptPath });
        continue;
      }
      if (!isStartupGuardFullPath(executablePath)) { warnings.push('启动项没有完整可执行路径，跳过看护：' + candidate.displayName); continue; }
      targets.push({ id: candidate.id, displayName: candidate.displayName, executablePath, shortcutPath: '', names, scriptPath: '' });
      continue;
    }
    if (candidate.kind === 'startup-folder') {
      const shortName = candidate.displayName.replace(/\.lnk$/i, '').trim().toLowerCase();
      const names = shortName === '' ? [] : [...new Set([shortName, shortName + '.exe'])];
      if (names.length === 0) continue;
      if (isStartupGuardInterpreterExecutable(shortName)) { warnings.push('启动项由解释器宿主启动，默认跳过看护：' + candidate.displayName); continue; }
      targets.push({ id: candidate.id, displayName: candidate.displayName, executablePath: '', shortcutPath: candidate.path, names, scriptPath: '' });
    }
  }
  return { targets, warnings };
}

export function defaultPowerShellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  if (root && root.length > 0) return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return 'powershell.exe';
}

export function defaultRunStartupGuardScript(request: { action: 'enumerate' }, timeoutMs: number = STARTUP_GUARD_SCRIPT_TIMEOUT_MS): Record<string, unknown> {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', STARTUP_GUARD_SCRIPT_PATH, '-Action', request.action];
  const stdout = execFileSync(defaultPowerShellPath(), args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const trimmed = String(stdout).trim();
  if (trimmed === '') throw new Error('session-startup-guard.ps1 没有输出');
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { throw new Error('session-startup-guard.ps1 输出不是合法 JSON: ' + trimmed.slice(0, 200)); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('session-startup-guard.ps1 输出不是 JSON 对象');
  return parsed as Record<string, unknown>;
}

export function enumerateAutostartEntries(deps: StartupGuardDeps = {}): AutostartScanReport {
  if (deps.rawSnapshot !== undefined) return scanAutostart(deps.rawSnapshot);
  if (deps.runScript) return scanAutostart(deps.runScript({ action: 'enumerate' }) as unknown as AutostartRawSnapshot);
  return scanAutostart(defaultRunStartupGuardScript({ action: 'enumerate' }, deps.timeoutMs) as unknown as AutostartRawSnapshot);
}

/** 把看护 watch 的 stdout 转成给用户看的日志行；不是 JSON 就如实给出原文。 */
export function formatStartupGuardWatchLogs(stdout: string): string[] {
  const trimmed = String(stdout ?? '').trim();
  if (trimmed === '') return [];
  try {
    const result = JSON.parse(trimmed) as {
      killed?: Array<{ name?: string; pid?: number }>;
      failed?: Array<{ name?: string; pid?: number; error?: string }>;
      skipped?: Array<{ id?: string; reason?: string }>;
    };
    const lines: string[] = [];
    if (Array.isArray(result.killed) && result.killed.length > 0) {
      lines.push('子会话启动项看护已清理：' + result.killed.map((item) => String(item.name ?? '') + '(' + String(item.pid ?? '') + ')').join('、'));
    }
    if (Array.isArray(result.failed) && result.failed.length > 0) {
      lines.push('子会话启动项看护清理失败：' + result.failed.map((item) => String(item.name ?? '') + '(' + String(item.pid ?? '') + '): ' + String(item.error ?? '')).join('；'));
    }
    if (Array.isArray(result.skipped) && result.skipped.length > 0) {
      lines.push('子会话启动项看护已跳过：' + result.skipped.map((item) => String(item.id ?? '') + '(' + String(item.reason ?? '') + ')').join('、'));
    }
    return lines;
  } catch {
    return [trimmed.slice(0, 2000)];
  }
}

function defaultStartSessionStartupGuard(request: SessionStartupGuardStartRequest, onLog?: (line: string) => void): SessionStartupGuardHandle {
  const payload = Buffer.from(JSON.stringify({ targets: request.targets }), 'utf8').toString('base64');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', STARTUP_GUARD_SCRIPT_PATH, '-Action', 'watch', '-SessionId', String(request.sessionId), '-WindowMs', String(request.windowMs), '-PollMs', String(request.pollMs), '-PayloadBase64', payload];
  let child: ReturnType<typeof spawn> | undefined;
  let stopped = false;
  try {
    child = spawn(defaultPowerShellPath(), args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout?.on('data', (chunk: unknown) => { out = (out + String(chunk)).slice(-200_000); });
    child.stderr?.on('data', (chunk: unknown) => { const text = String(chunk).trim(); if (text) onLog?.(text.slice(0, 4000)); });
    child.on('error', (error: Error) => { onLog?.('启动子会话启动项看护失败：' + error.message); });
    child.on('exit', () => {
      for (const line of formatStartupGuardWatchLogs(out)) onLog?.(line);
    });
    child.unref?.();
  } catch (error) {
    onLog?.('启动子会话启动项看护失败：' + (error as Error).message);
    return { stop() {} };
  }
  return { stop() { if (stopped) return; stopped = true; try { child?.kill(); } catch { /* ignore */ } } };
}

export function beginSessionStartupGuard(sessionId: number, plan: SessionStartupGuardPlan, deps: StartupGuardDeps = {}): SessionStartupGuardHandle {
  if (!plan || !Array.isArray(plan.targets) || plan.targets.length === 0) return { stop() {} };
  const request: SessionStartupGuardStartRequest = {
    sessionId,
    targets: plan.targets,
    windowMs: deps.windowMs ?? STARTUP_GUARD_WINDOW_MS,
    pollMs: deps.pollMs ?? STARTUP_GUARD_POLL_MS,
  };
  if (deps.start) return deps.start(request);
  return defaultStartSessionStartupGuard(request, deps.onLog);
}
