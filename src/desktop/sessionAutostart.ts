/**
 * G3: per-user autostart isolation for a child session's login.
 *
 * Only uses the reversible Windows StartupApproved switch (the same flag the
 * Task Manager startup page uses). It never deletes a Run/RunOnce value and
 * never deletes a Startup folder file. The original StartupApproved bytes are
 * kept in the snapshot and written back on restore; if there was no value
 * before, restore deletes only the StartupApproved value this module created.
 *
 * Every OS access is injectable (runScript / now / pidAlive / bootTime) so the
 * unit tests never read or write the real registry.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AUTOSTART_SNAPSHOT_VERSION = 1;
export const AUTOSTART_STORE_DIRNAME = 'session-autostart';
export const AUTOSTART_SCRIPT_PATH = fileURLToPath(new URL('../../scripts/session-autostart.ps1', import.meta.url));
export const AUTOSTART_SCRIPT_TIMEOUT_MS = 30_000;
export const AUTOSTART_RESTORE_ATTEMPTS = 3;
export const AUTOSTART_BOOT_TIME_TOLERANCE_MS = 5 * 60 * 1000;

export const HKCU_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const HKCU_RUNONCE_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';
export const HKCU_STARTUP_APPROVED_RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
export const HKCU_STARTUP_APPROVED_STARTUP_FOLDER_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder';
export const HKLM_RUN_KEY = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const HKLM_RUNONCE_KEY = 'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce';

export type AutostartKind = 'hkcu-run' | 'hkcu-runonce' | 'startup-folder' | 'task';
export type AutostartSnapshotState = 'prepared' | 'active' | 'restored';

/** One item recorded in the snapshot. originalEnabled is the pre-isolation state. */
export interface AutostartSnapshotItem {
  kind: AutostartKind;
  id: string;
  path: string;
  displayName: string;
  originalEnabled: boolean;
  changed: boolean;
  /** StartupApproved registry key (only items with a reversible switch carry it). */
  approvedKey?: string;
  approvedName?: string;
  /** base64 of the original StartupApproved bytes; null means "value did not exist". */
  approvedBefore?: string | null;
}

export interface AutostartSnapshot {
  version: 1;
  createdAt: number;
  pid: number;
  sessionId: string;
  state: AutostartSnapshotState;
  items: AutostartSnapshotItem[];
}

/** Raw scan output produced by scripts/session-autostart.ps1 -Action enumerate. */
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

export interface AutostartPlanMeta { createdAt?: number; pid?: number; sessionId?: string; }

export function planIsolation(scan: AutostartScanReport, meta: AutostartPlanMeta = {}): AutostartSnapshot {
  const createdAt = typeof meta.createdAt === 'number' && Number.isFinite(meta.createdAt) ? meta.createdAt : Date.now();
  const pid = typeof meta.pid === 'number' ? meta.pid : process.pid;
  const sessionId = typeof meta.sessionId === 'string' ? meta.sessionId : '';
  return {
    version: AUTOSTART_SNAPSHOT_VERSION,
    createdAt,
    pid,
    sessionId,
    state: 'prepared',
    items: scan.candidates.map((c) => ({
      kind: c.kind,
      id: c.id,
      path: c.path,
      displayName: c.displayName,
      originalEnabled: c.originalEnabled,
      changed: false,
      approvedKey: c.approvedKey,
      approvedName: c.approvedName,
      approvedBefore: c.approvedBefore,
    })),
  };
}

export interface AutostartScriptItem {
  id: string;
  kind: AutostartKind;
  path: string;
  displayName: string;
  approvedKey?: string;
  approvedName?: string;
  approvedBefore?: string | null;
}

export interface AutostartScriptRequest {
  action: 'enumerate' | 'disable' | 'restore';
  payload?: unknown;
}

export type AutostartScriptRunner = (request: AutostartScriptRequest) => Record<string, unknown>;

export interface AutostartDeps {
  now?: () => number;
  runScript?: AutostartScriptRunner;
  pidAlive?: (pid: number) => boolean;
  bootTime?: number | (() => number);
  timeoutMs?: number;
}

export interface AutostartEnumerateDeps extends AutostartDeps {
  rawSnapshot?: AutostartRawSnapshot;
}

export function defaultPowerShellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir;
  if (root && root.length > 0) return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return 'powershell.exe';
}

export function defaultRunAutostartScript(request: AutostartScriptRequest, timeoutMs: number = AUTOSTART_SCRIPT_TIMEOUT_MS): Record<string, unknown> {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', AUTOSTART_SCRIPT_PATH, '-Action', request.action];
  if (request.payload !== undefined) {
    args.push('-PayloadBase64', Buffer.from(JSON.stringify(request.payload), 'utf8').toString('base64'));
  }
  const stdout = execFileSync(defaultPowerShellPath(), args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
  const trimmed = String(stdout).trim();
  if (trimmed === '') throw new Error('session-autostart.ps1 没有输出');
  let parsed: unknown;
  try { parsed = JSON.parse(trimmed); } catch { throw new Error('session-autostart.ps1 输出不是合法 JSON: ' + trimmed.slice(0, 200)); }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('session-autostart.ps1 输出不是 JSON 对象');
  return parsed as Record<string, unknown>;
}

function runnerFor(deps: AutostartDeps): AutostartScriptRunner {
  if (deps.runScript) return deps.runScript;
  return (request) => defaultRunAutostartScript(request, deps.timeoutMs);
}

export function enumerateAutostartEntries(deps: AutostartEnumerateDeps = {}): AutostartScanReport {
  if (deps.rawSnapshot !== undefined) return scanAutostart(deps.rawSnapshot);
  const response = runnerFor(deps)({ action: 'enumerate' });
  return scanAutostart(response as unknown as AutostartRawSnapshot);
}

export interface AutostartItemFailure {
  id: string;
  path: string;
  error: string;
}

export interface AutostartApplyReport {
  changed: string[];
  failed: AutostartItemFailure[];
  warnings: string[];
}

export interface AutostartRestoreReport {
  restored: string[];
  failed: AutostartItemFailure[];
  warnings: string[];
  fault?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function scriptItemFor(item: AutostartSnapshotItem): AutostartScriptItem {
  return {
    id: item.id,
    kind: item.kind,
    path: item.path,
    displayName: item.displayName,
    approvedKey: item.approvedKey,
    approvedName: item.approvedName,
    approvedBefore: item.approvedBefore ?? null,
  };
}

interface ScriptMutationEntry { ok: boolean; error?: string }

function collectMutationEntries(response: Record<string, unknown>): Map<string, ScriptMutationEntry> {
  const map = new Map<string, ScriptMutationEntry>();
  const rawResults = response.results;
  const list: unknown[] = Array.isArray(rawResults) ? rawResults : (rawResults && typeof rawResults === 'object' ? [rawResults] : []);
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object') continue;
    const row = raw as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id : '';
    if (id === '') continue;
    map.set(id, { ok: row.ok === true, error: typeof row.error === 'string' && row.error !== '' ? row.error : undefined });
  }
  return map;
}

function collectWarnings(response: Record<string, unknown>): string[] {
  const raw = response.warnings;
  if (typeof raw === 'string' && raw !== '') return [raw];
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string' && x !== '');
  return [];
}

/**
 * Ask the script to write the StartupApproved disabled flag for every item
 * that is still enabled and not yet changed. A failure is reported, never
 * thrown: session startup must continue even when a flag write is denied.
 */
export function applyIsolation(snapshot: AutostartSnapshot, deps: AutostartDeps = {}, onItemChanged?: (snapshot: AutostartSnapshot) => void): AutostartApplyReport {
  const report: AutostartApplyReport = { changed: [], failed: [], warnings: [] };
  const targets = snapshot.items.filter((item) => item.originalEnabled && !item.changed);
  if (targets.length === 0) return report;
  let response: Record<string, unknown>;
  try {
    response = runnerFor(deps)({ action: 'disable', payload: { items: targets.map(scriptItemFor) } });
  } catch (error) {
    for (const target of targets) report.failed.push({ id: target.id, path: target.path, error: errorText(error) });
    return report;
  }
  report.warnings.push(...collectWarnings(response));
  const entries = collectMutationEntries(response);
  const globalError = response.ok === false ? errorText(response.error) : '';
  for (const target of targets) {
    const entry = entries.get(target.id);
    if (entry?.ok) {
      target.changed = true;
      report.changed.push(target.id);
      if (onItemChanged) {
        try { onItemChanged(snapshot); } catch (error) { report.warnings.push('写入快照失败：' + errorText(error)); }
      }
    } else {
      report.failed.push({ id: target.id, path: target.path, error: entry?.error ?? (globalError || '禁用动作没有返回该条目的结果') });
    }
  }
  return report;
}

/**
 * Restore every item marked changed. Retries AUTOSTART_RESTORE_ATTEMPTS total
 * attempts. Success clears changed; exhausted retries produce fault text.
 */
export function restoreIsolation(snapshot: AutostartSnapshot, deps: AutostartDeps = {}): AutostartRestoreReport {
  const report: AutostartRestoreReport = { restored: [], failed: [], warnings: [] };
  let pending = snapshot.items.filter((item) => item.changed);
  if (pending.length === 0) return report;
  const runner = runnerFor(deps);
  const lastErrors = new Map<string, string>();
  for (let attempt = 1; attempt <= AUTOSTART_RESTORE_ATTEMPTS && pending.length > 0; attempt += 1) {
    let response: Record<string, unknown>;
    try {
      response = runner({ action: 'restore', payload: { items: pending.map(scriptItemFor) } });
    } catch (error) {
      for (const item of pending) lastErrors.set(item.id, errorText(error));
      continue;
    }
    for (const warning of collectWarnings(response)) if (!report.warnings.includes(warning)) report.warnings.push(warning);
    const entries = collectMutationEntries(response);
    const globalError = response.ok === false ? errorText(response.error) : '';
    const next: AutostartSnapshotItem[] = [];
    for (const item of pending) {
      const entry = entries.get(item.id);
      if (entry?.ok) {
        item.changed = false;
        report.restored.push(item.id);
      } else {
        lastErrors.set(item.id, entry?.error ?? (globalError || '恢复动作没有返回该条目的结果'));
        next.push(item);
      }
    }
    pending = next;
  }
  if (pending.length > 0) {
    for (const item of pending) report.failed.push({ id: item.id, path: item.path, error: lastErrors.get(item.id) ?? '恢复失败' });
    report.fault = '有 ' + report.failed.length + ' 项开机自启项未能恢复：' + report.failed.map((f) => f.path).join('、');
  }
  return report;
}

export function autostartStoreDir(dataDir: string): string {
  return join(dataDir, AUTOSTART_STORE_DIRNAME);
}

export function autostartSnapshotPath(dataDir: string, id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) throw new Error('非法的 autostart 快照 id：' + id);
  return join(autostartStoreDir(dataDir), id + '.json');
}

export function makeAutostartSnapshotId(createdAt: number, pid: number): string {
  return 'autostart-' + createdAt + '-' + pid + '-' + randomUUID().slice(0, 8);
}

/** Atomic write: temp file in the same directory then rename; 0600-equivalent mode. */
export function writeAutostartSnapshot(filePath: string, snapshot: AutostartSnapshot): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const text = JSON.stringify(snapshot, null, 2) + '\n';
  const tmpPath = filePath + '.' + process.pid + '.' + randomUUID().slice(0, 8) + '.tmp';
  writeFileSync(tmpPath, text, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmpPath, filePath);
  } catch (error) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup failure */ }
    throw error;
  }
  try { chmodSync(filePath, 0o600); } catch { /* chmod is a no-op on Windows */ }
}

export type AutostartSnapshotParseResult =
  | { ok: true; snapshot: AutostartSnapshot }
  | { ok: false; reason: string };

const AUTOSTART_KINDS: readonly string[] = ['hkcu-run', 'hkcu-runonce', 'startup-folder', 'task'];
const AUTOSTART_STATES: readonly string[] = ['prepared', 'active', 'restored'];

/** Strict parse: a corrupt/incomplete record is never guessed, it is rejected. */
export function parseAutostartSnapshot(raw: unknown): AutostartSnapshotParseResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, reason: '快照不是 JSON 对象' };
  const value = raw as Record<string, unknown>;
  if (value.version !== AUTOSTART_SNAPSHOT_VERSION) return { ok: false, reason: '快照 version 不是 1' };
  if (typeof value.createdAt !== 'number' || !Number.isFinite(value.createdAt)) return { ok: false, reason: '快照缺少有效的 createdAt' };
  if (typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0) return { ok: false, reason: '快照缺少有效的 pid' };
  if (typeof value.sessionId !== 'string') return { ok: false, reason: '快照缺少 sessionId' };
  if (typeof value.state !== 'string' || !AUTOSTART_STATES.includes(value.state)) return { ok: false, reason: '快照 state 无效' };
  if (!Array.isArray(value.items)) return { ok: false, reason: '快照缺少 items 数组' };
  const items: AutostartSnapshotItem[] = [];
  for (let i = 0; i < value.items.length; i += 1) {
    const rawItem: unknown = value.items[i];
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) return { ok: false, reason: 'items[' + i + '] 不是对象' };
    const item = rawItem as Record<string, unknown>;
    if (typeof item.kind !== 'string' || !AUTOSTART_KINDS.includes(item.kind)) return { ok: false, reason: 'items[' + i + '].kind 无效' };
    if (typeof item.id !== 'string' || item.id === '') return { ok: false, reason: 'items[' + i + '].id 缺失' };
    if (typeof item.path !== 'string' || item.path === '') return { ok: false, reason: 'items[' + i + '].path 缺失' };
    if (typeof item.displayName !== 'string') return { ok: false, reason: 'items[' + i + '].displayName 缺失' };
    if (typeof item.originalEnabled !== 'boolean') return { ok: false, reason: 'items[' + i + '].originalEnabled 缺失，拒绝猜测' };
    if (typeof item.changed !== 'boolean') return { ok: false, reason: 'items[' + i + '].changed 缺失' };
    const normalized: AutostartSnapshotItem = {
      kind: item.kind as AutostartKind,
      id: item.id,
      path: item.path,
      displayName: item.displayName,
      originalEnabled: item.originalEnabled,
      changed: item.changed,
    };
    if (typeof item.approvedKey === 'string') normalized.approvedKey = item.approvedKey;
    if (typeof item.approvedName === 'string') normalized.approvedName = item.approvedName;
    if ('approvedBefore' in item) {
      if (item.approvedBefore !== null && typeof item.approvedBefore !== 'string') return { ok: false, reason: 'items[' + i + '].approvedBefore 无效' };
      normalized.approvedBefore = item.approvedBefore as string | null;
    }
    items.push(normalized);
  }
  return {
    ok: true,
    snapshot: {
      version: AUTOSTART_SNAPSHOT_VERSION,
      createdAt: value.createdAt,
      pid: value.pid,
      sessionId: value.sessionId,
      state: value.state as AutostartSnapshotState,
      items,
    },
  };
}

export function readAutostartSnapshotFile(filePath: string): AutostartSnapshotParseResult {
  let text: string;
  try { text = readFileSync(filePath, 'utf8'); } catch (error) { return { ok: false, reason: '读取失败：' + errorText(error) }; }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { ok: false, reason: '快照不是合法 JSON' }; }
  return parseAutostartSnapshot(raw);
}

function isNotExistsError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === 'ENOENT';
}

export interface AutostartBeginOptions extends AutostartDeps {
  dataDir: string;
  sessionId: string;
  pid?: number;
  id?: string;
  createdAt?: number;
  rawSnapshot?: AutostartRawSnapshot;
}

export interface AutostartBeginResult {
  id: string;
  snapshotPath: string;
  snapshot: AutostartSnapshot | null;
  changed: string[];
  failed: AutostartItemFailure[];
  skippedCount: number;
  warnings: string[];
  summary: string;
}

/**
 * Begin isolation: enumerate -> plan -> atomic snapshot -> disable changed items
 * (snapshot rewritten with changed:true right after each success). Never throws
 * for a scan or flag failure; the caller continues with the session.
 */
export function beginAutostartIsolation(options: AutostartBeginOptions): AutostartBeginResult {
  const nowFn = options.now ?? Date.now;
  const createdAt = typeof options.createdAt === 'number' ? options.createdAt : nowFn();
  const pid = typeof options.pid === 'number' ? options.pid : process.pid;
  const id = options.id ?? makeAutostartSnapshotId(createdAt, pid);
  const snapshotPath = autostartSnapshotPath(options.dataDir, id);
  const warnings: string[] = [];
  let scan: AutostartScanReport;
  try {
    scan = enumerateAutostartEntries({ now: options.now, runScript: options.runScript, timeoutMs: options.timeoutMs, rawSnapshot: options.rawSnapshot });
  } catch (error) {
    warnings.push('自启枚举失败（不致命）：' + errorText(error));
    return { id, snapshotPath, snapshot: null, changed: [], failed: [], skippedCount: 0, warnings, summary: '自启枚举失败，未做开机自启隔离' };
  }
  warnings.push(...scan.warnings);
  const snapshot = planIsolation(scan, { createdAt, pid, sessionId: options.sessionId });
  try {
    writeAutostartSnapshot(snapshotPath, snapshot);
  } catch (error) {
    warnings.push('自启快照写入失败（不致命）：' + errorText(error));
    return { id, snapshotPath, snapshot, changed: [], failed: [], skippedCount: scan.skipped.length + scan.reportOnly.length, warnings, summary: '自启快照写入失败，未做开机自启隔离' };
  }
  const report = applyIsolation(snapshot, options, (current) => writeAutostartSnapshot(snapshotPath, current));
  warnings.push(...report.warnings);
  if (report.changed.length > 0) {
    snapshot.state = 'active';
    try { writeAutostartSnapshot(snapshotPath, snapshot); } catch (error) { warnings.push('自启快照状态写回失败：' + errorText(error)); }
  }
  const skippedCount = scan.skipped.length + scan.reportOnly.length;
  const summary = '已临时禁用 ' + report.changed.length + ' 项开机自启（跳过 ' + skippedCount + ' 项系统项）';
  return { id, snapshotPath, snapshot, changed: report.changed, failed: report.failed, skippedCount, warnings, summary };
}

export interface AutostartEndOptions extends AutostartDeps {
  dataDir: string;
  id: string;
}

export interface AutostartEndResult {
  id: string;
  snapshotPath: string;
  found: boolean;
  deleted: boolean;
  restored: string[];
  failed: AutostartItemFailure[];
  warnings: string[];
  summary: string;
  fault?: string;
}

/**
 * End isolation: restore every changed item, mark restored and remove the
 * snapshot. Idempotent: a missing file is a benign no-op. When a restore
 * still fails, the snapshot file is kept and fault text is returned.
 */
export function endAutostartIsolation(options: AutostartEndOptions): AutostartEndResult {
  const snapshotPath = autostartSnapshotPath(options.dataDir, options.id);
  const result: AutostartEndResult = { id: options.id, snapshotPath, found: false, deleted: false, restored: [], failed: [], warnings: [], summary: '' };
  if (!existsSync(snapshotPath)) { result.summary = '没有待恢复的开机自启快照'; return result; }
  result.found = true;
  const parsed = readAutostartSnapshotFile(snapshotPath);
  if (!parsed.ok) {
    result.warnings.push('开机自启快照无效，保留文件不猜：' + parsed.reason);
    result.summary = '开机自启快照无效';
    return result;
  }
  const snapshot = parsed.snapshot;
  if (snapshot.state === 'restored') {
    try { rmSync(snapshotPath, { force: true }); result.deleted = true; } catch (error) { result.warnings.push('删除快照文件失败：' + errorText(error)); }
    result.summary = '开机自启快照已标记为 restored';
    return result;
  }
  const report = restoreIsolation(snapshot, options);
  result.restored = report.restored;
  result.failed = report.failed;
  result.warnings.push(...report.warnings);
  if (report.failed.length === 0) {
    snapshot.state = 'restored';
    try { writeAutostartSnapshot(snapshotPath, snapshot); } catch (error) { result.warnings.push('写回 restored 状态失败：' + errorText(error)); }
    try { rmSync(snapshotPath, { force: true }); result.deleted = true; } catch (error) { result.warnings.push('删除快照文件失败：' + errorText(error)); }
    result.summary = '已恢复 ' + report.restored.length + ' 项开机自启';
  } else {
    try { writeAutostartSnapshot(snapshotPath, snapshot); } catch (error) { result.warnings.push('写回快照失败：' + errorText(error)); }
    result.fault = report.fault;
    result.summary = report.fault ?? ('有 ' + report.failed.length + ' 项开机自启项未能恢复');
  }
  return result;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function resolveBootTime(value: number | (() => number) | undefined, now: number): number {
  let raw: unknown = value;
  try { if (typeof value === 'function') raw = value(); } catch { raw = undefined; }
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  try { return now - uptime() * 1000; } catch { return 0; }
}

export interface AutostartRecoverySkipped {
  file: string;
  id: string;
  reason: string;
}

export interface AutostartRecoveryReport {
  scanned: number;
  restored: string[];
  deleted: string[];
  skipped: AutostartRecoverySkipped[];
  warnings: string[];
  faults: string[];
  events: string[];
}

export interface RecoverStaleAutostartStoresOptions extends AutostartDeps {
  dataDir: string;
}

/**
 * Crash recovery: scan <dataDir>/session-autostart/*.json. A record is stale
 * when its pid is not alive OR createdAt is before boot time. Stale records
 * are restored and deleted; records whose pid is alive are skipped. A corrupt
 * record is reported and left alone (never guessed).
 */
export function recoverStaleAutostartStores(options: RecoverStaleAutostartStoresOptions): AutostartRecoveryReport {
  const report: AutostartRecoveryReport = { scanned: 0, restored: [], deleted: [], skipped: [], warnings: [], faults: [], events: [] };
  const dir = autostartStoreDir(options.dataDir);
  let files: string[];
  try { files = readdirSync(dir).filter((name) => name.endsWith('.json')).sort(); }
  catch (error) { if (!isNotExistsError(error)) report.warnings.push('读取 autostart 目录失败：' + errorText(error)); return report; }
  const now = (options.now ?? Date.now)();
  const bootTime = resolveBootTime(options.bootTime, now);
  const pidAlive = options.pidAlive ?? isProcessAlive;
  for (const file of files) {
    report.scanned += 1;
    const filePath = join(dir, file);
    const id = file.slice(0, -'.json'.length);
    const parsed = readAutostartSnapshotFile(filePath);
    if (!parsed.ok) { report.warnings.push('跳过坏快照 ' + file + '：' + parsed.reason); continue; }
    const snapshot = parsed.snapshot;
    if (snapshot.state === 'restored') {
      try { rmSync(filePath, { force: true }); report.deleted.push(id); } catch (error) { report.warnings.push('删除已恢复快照失败：' + errorText(error)); }
      continue;
    }
    let alive: boolean;
    try { alive = pidAlive(snapshot.pid); } catch (error) { report.warnings.push('检查 pid 失败，跳过 ' + id + '：' + errorText(error)); continue; }
    const preBoot = snapshot.createdAt < bootTime;
    if (alive && !preBoot) { report.skipped.push({ file, id, reason: 'pid-alive' }); continue; }
    const restoreReport = restoreIsolation(snapshot, options);
    if (restoreReport.failed.length === 0) {
      snapshot.state = 'restored';
      try { writeAutostartSnapshot(filePath, snapshot); } catch (error) { report.warnings.push('写回恢复状态失败：' + errorText(error)); }
      try { rmSync(filePath, { force: true }); report.deleted.push(id); } catch (error) { report.warnings.push('删除恢复快照失败：' + errorText(error)); }
      report.restored.push(id);
      report.events.push('autostart-restored-on-startup ' + id);
    } else {
      try { writeAutostartSnapshot(filePath, snapshot); } catch (error) { report.warnings.push('写回快照失败：' + errorText(error)); }
      report.faults.push(restoreReport.fault ?? ('有 ' + restoreReport.failed.length + ' 项开机自启项未能恢复'));
    }
  }
  return report;
}

export function recoverStaleAutostartIsolations(options: RecoverStaleAutostartStoresOptions): AutostartRecoveryReport {
  return recoverStaleAutostartStores(options);
}
