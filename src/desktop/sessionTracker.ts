import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { uptime as osUptime, userInfo } from 'node:os';
import { dirname } from 'node:path';

/** 判定两次开机时刻属于同一次开机的±5 分钟容差。 */
export const BOOT_TIME_TOLERANCE_MS = 5 * 60 * 1000;

const MAX_SESSION_ID = 0xffffffff;

/** 落盘的一条被追踪子会话：sessionId + 记录时的开机时刻（Date.now() 毫秒时钟）。 */
export interface TrackedSessionEntry {
  sessionId: number;
  bootTimeUtc: number;
}

/** 可注入的时钟依赖：默认 Date.now() 与 node:os 的 uptime()。 */
export interface SessionTrackerDeps {
  /** 当前时间（毫秒）。默认 Date.now。 */
  now?: () => number;
  /** 系统已运行秒数。默认 node:os 的 uptime。 */
  uptime?: () => number;
}

/**
 * cleanupOrphanedSessions 的候选会话：可直接给数字，也可带上归属/控制台/当前进程标记。
 * 非本人（isCurrentUser: false）、控制台（isConsole: true）或当前进程（isCurrentProcess: true）的会话绝不注销。
 */
export interface OtherSession {
  sessionId: number;
  /** false = 不是当前登录用户的会话，绝不注销。默认 true。 */
  isCurrentUser?: boolean;
  /** true = 控制台会话（用户正在用的桌面），绝不注销。默认 false。 */
  isConsole?: boolean;
  /** true = 当前进程所在的会话，绝不注销。默认 false。 */
  isCurrentProcess?: boolean;
}

export type OtherSessionCandidate = number | OtherSession;
export type EnumerateOtherSessions = () => readonly OtherSessionCandidate[];
export type LogoffSession = (sessionId: number) => boolean;
export type SessionTracker = ReturnType<typeof createSessionTracker>;

function assertValidSessionId(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0 || value > MAX_SESSION_ID) {
    throw new RangeError(`${name} 必须是 1–4294967295 之间的整数：${String(value)}`);
  }
}

function readSessionId(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= MAX_SESSION_ID ? value : null;
}

function readBootTime(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

function isEligibleOther(candidate: OtherSession): boolean {
  return candidate.isCurrentUser !== false && candidate.isConsole !== true && candidate.isCurrentProcess !== true;
}

/**
 * 追踪本进程拥有、启动后需要负责清理的 Windows 子会话（对齐 OwnedChildSessionTracker.cs）。
 *
 * 文件是 JSON 数组 [{ sessionId, bootTimeUtc }]。开机基准 = Date.now() - os.uptime() * 1000；
 * |bootTimeUtc - 当前开机基准| <= 5 分钟的才有效。Windows 重启会复用 session id，跨重启的旧
 * 记录必须直接丢弃，绝不能拿去注销碰巧同号的新会话。读写都是 best-effort：文件坏了当空表。
 */
export function createSessionTracker(filePath: string, deps: SessionTrackerDeps = {}) {
  const now = deps.now ?? Date.now;
  const uptime = deps.uptime ?? osUptime;

  /** 当前这一次开机的基准时刻：Date.now() - os.uptime() * 1000。 */
  function currentBootTime(): number {
    return now() - uptime() * 1000;
  }

  function loadValidEntries(currentBoot: number): TrackedSessionEntry[] {
    try {
      const text = readFileSync(filePath, 'utf8');
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) return [];
      const byId = new Map<number, TrackedSessionEntry>();
      for (const item of parsed) {
        if (item === null || typeof item !== 'object') continue;
        const raw = item as Record<string, unknown>;
        const sessionId = readSessionId(raw.sessionId ?? raw.SessionId);
        const bootTimeUtc = readBootTime(raw.bootTimeUtc ?? raw.BootTimeUtc);
        if (sessionId === null || bootTimeUtc === null) continue;
        if (Math.abs(bootTimeUtc - currentBoot) > BOOT_TIME_TOLERANCE_MS) continue;
        byId.set(sessionId, { sessionId, bootTimeUtc });
      }
      return [...byId.values()];
    } catch {
      return [];
    }
  }

  function deleteFileSafe(): void {
    try {
      rmSync(filePath, { force: true });
    } catch {
      // 删除是 best-effort，和 C# 的 DeleteFileSafe 一样吞掉。
    }
  }

  function saveEntries(entries: readonly TrackedSessionEntry[]): void {
    if (entries.length === 0) {
      deleteFileSafe();
      return;
    }
    const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      const dir = dirname(filePath);
      if (dir) mkdirSync(dir, { recursive: true });
      // 先写同目录临时文件再原子替换，避免写到一半崩溃留下坏 JSON 导致所有记录丢失。
      writeFileSync(tempPath, JSON.stringify(entries), 'utf8');
      renameSync(tempPath, filePath);
    } catch {
      // Non-fatal: tracking is best-effort.
      try { rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    }
  }

  function recordSession(sessionId: number): void {
    if (sessionId === 0) return;
    assertValidSessionId(sessionId, 'sessionId');
    const currentBoot = currentBootTime();
    const entries = loadValidEntries(currentBoot).filter((entry) => entry.sessionId !== sessionId);
    entries.push({ sessionId, bootTimeUtc: currentBoot });
    saveEntries(entries);
  }

  function clearSession(sessionId: number): void {
    if (sessionId === 0) return;
    assertValidSessionId(sessionId, 'sessionId');
    const currentBoot = currentBootTime();
    const entries = loadValidEntries(currentBoot);
    const remaining = entries.filter((entry) => entry.sessionId !== sessionId);
    if (remaining.length !== entries.length) saveEntries(remaining);
  }

  function cleanupOrphanedSessions(
    enumerateOther: EnumerateOtherSessions,
    logoff: LogoffSession,
    activeId?: number | null,
  ): number[] {
    if (typeof enumerateOther !== 'function') throw new TypeError('enumerateOther 必须是函数');
    if (typeof logoff !== 'function') throw new TypeError('logoff 必须是函数');
    if (activeId !== undefined && activeId !== null) assertValidSessionId(activeId, 'activeId');

    const currentBoot = currentBootTime();
    const entries = loadValidEntries(currentBoot);
    if (entries.length === 0) {
      deleteFileSafe();
      return [];
    }

    let observed: readonly OtherSessionCandidate[] = [];
    try {
      observed = enumerateOther() ?? [];
    } catch {
      // 瞬时枚举失败不能当作“所有记录都消失了”：保留文件，下次再清理。
      return [];
    }
    const otherById = new Map<number, OtherSession>();
    for (const candidate of observed) {
      if (typeof candidate === 'number') {
        if (readSessionId(candidate) !== null) otherById.set(candidate, { sessionId: candidate });
        continue;
      }
      if (candidate === null || typeof candidate !== 'object') continue;
      if (!isEligibleOther(candidate)) continue;
      if (readSessionId(candidate.sessionId) !== null) otherById.set(candidate.sessionId, candidate);
    }

    const cleaned: number[] = [];
    const remaining: TrackedSessionEntry[] = [];
    for (const entry of entries) {
      if (activeId !== undefined && activeId !== null && entry.sessionId === activeId) {
        remaining.push(entry);
        continue;
      }
      // 不在枚举里的记录保留：WTS 瞬时漏报不能导致孤儿会话永远失去追踪。
      if (!otherById.has(entry.sessionId)) { remaining.push(entry); continue; }
      let loggedOff = false;
      try {
        loggedOff = logoff(entry.sessionId) === true;
      } catch {
        loggedOff = false;
      }
      if (loggedOff) cleaned.push(entry.sessionId);
      else remaining.push(entry);
    }

    saveEntries(remaining);
    return cleaned;
  }

  return { recordSession, clearSession, cleanupOrphanedSessions };
}

/** WTS 枚举快照里的一个会话。 */
export interface WindowsWtsSession {
  sessionId: number;
  userName?: string;
  winStationName?: string;
  state?: number;
}

/** 一次 WTS 枚举的结果：当前进程所在会话、活动控制台会话与全部会话。 */
export interface WindowsWtsSnapshot {
  currentSessionId?: number;
  consoleSessionId?: number;
  sessions?: readonly WindowsWtsSession[];
}

/** Windows 会话清理依赖：测试可注入平台、用户名和脚本执行器；生产默认用本机 PowerShell + WTS API。 */
export interface WindowsSessionCleanupDeps {
  platform?: NodeJS.Platform;
  currentUserName?: string | (() => string | undefined);
  runScript?: (script: string, timeoutMs: number) => string;
  timeoutMs?: number;
}

/** 生产默认 PowerShell 脚本的超时（毫秒）。 */
export const WINDOWS_SESSION_SCRIPT_TIMEOUT_MS = 15_000;

function normalizeUserName(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

/**
 * 从 WTS 快照里挑出当前用户、非 console、非当前进程的其它会话。
 * 站名 Console/Services（真实子会话的站名可能为空，按用户与状态判定）、状态 Listen/Idle 或越界、他人会话、console 会话、当前会话、非法或重复 id 一律剔除。
 */
export function selectWindowsOtherSessions(
  snapshot: WindowsWtsSnapshot | null | undefined,
  currentUserName: string | null | undefined,
): OtherSession[] {
  const user = normalizeUserName(currentUserName);
  if (!user || !snapshot || typeof snapshot !== 'object' || !Array.isArray(snapshot.sessions)) return [];
  const consoleId = typeof snapshot.consoleSessionId === 'number' && Number.isInteger(snapshot.consoleSessionId) ? snapshot.consoleSessionId : -1;
  const currentId = typeof snapshot.currentSessionId === 'number' && Number.isInteger(snapshot.currentSessionId) ? snapshot.currentSessionId : -1;
  const seen = new Set<number>();
  const picked: OtherSession[] = [];
  for (const raw of snapshot.sessions) {
    if (!raw || typeof raw !== 'object') continue;
    const sessionId = raw.sessionId;
    if (typeof sessionId !== 'number' || !Number.isInteger(sessionId) || sessionId <= 0 || sessionId > MAX_SESSION_ID) continue;
    if (sessionId === consoleId || sessionId === currentId) continue;
    if (seen.has(sessionId)) continue;
    const station = typeof raw.winStationName === 'string' ? raw.winStationName.trim().toLowerCase() : '';
    if (station === 'console' || station === 'services') continue;
    const state = raw.state;
    if (typeof state !== 'number' || !Number.isInteger(state) || state < 0 || state > 9 || state === 5 || state === 6) continue;
    if (normalizeUserName(raw.userName) !== user) continue;
    seen.add(sessionId);
    picked.push({ sessionId, isCurrentUser: true, isConsole: false, isCurrentProcess: false });
  }
  return picked;
}

/** 生成只读枚举 WTS 会话的 PowerShell 脚本（不修改任何会话）。 */
export function buildWindowsSessionEnumerateScript(): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class EvocuWtsEnumerate {',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct WTS_SESSION_INFO {',
    '    public int SessionId;',
    '    public IntPtr pWinStationName;',
    '    public int State;',
    '  }',
    '  [DllImport("wtsapi32.dll", SetLastError = true)]',
    '  public static extern bool WTSEnumerateSessionsW(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);',
    '  [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
    '  public static extern bool WTSQuerySessionInformationW(IntPtr hServer, int sessionId, int infoClass, out IntPtr ppBuffer, out int pBytes);',
    '  [DllImport("wtsapi32.dll")]',
    '  public static extern void WTSFreeMemory(IntPtr pMemory);',
    '  [DllImport("kernel32.dll")]',
    '  public static extern int WTSGetActiveConsoleSessionId();',
    '  [DllImport("kernel32.dll")]',
    '  public static extern uint GetCurrentProcessId();',
    '  [DllImport("kernel32.dll")]',
    '  public static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);',
    '  static string Query(int sessionId, int infoClass) {',
    '    IntPtr buffer; int bytes;',
    '    if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, infoClass, out buffer, out bytes)) return "";',
    '    try {',
    '      if (buffer == IntPtr.Zero || bytes <= 0) return "";',
    '      return Marshal.PtrToStringUni(buffer) ?? "";',
    '    } finally { WTSFreeMemory(buffer); }',
    '  }',
    '  static string Escape(string value) {',
    '    if (value == null) return "";',
    '    StringBuilder sb = new StringBuilder(value.Length + 8);',
    '    for (int i = 0; i < value.Length; i++) {',
    '      char c = value[i];',
    '      if (c == (char)92) { sb.Append((char)92); sb.Append((char)92); }',
    '      else if (c == (char)34) { sb.Append((char)92); sb.Append((char)34); }',
    '      else if (c < (char)32) { sb.Append((char)92); sb.Append((char)117); sb.Append(((int)c).ToString("x4")); }',
    '      else sb.Append(c);',
    '    }',
    '    return sb.ToString();',
    '  }',
    '  static string Q(string value) { return ((char)34) + Escape(value) + ((char)34); }',
    '  public static string EnumerateJson() {',
    '    uint pid = GetCurrentProcessId();',
    '    uint currentSession = 0;',
    '    ProcessIdToSessionId(pid, out currentSession);',
    '    int console = WTSGetActiveConsoleSessionId();',
    '    IntPtr info; int count;',
    '    if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out info, out count)) throw new InvalidOperationException("WTSEnumerateSessionsW failed: " + Marshal.GetLastWin32Error());',
    '    StringBuilder sb = new StringBuilder();',
    '    sb.Append("{").Append(Q("currentSessionId")).Append(":").Append((int)currentSession);',
    '    sb.Append(",").Append(Q("consoleSessionId")).Append(":").Append(console);',
    '    sb.Append(",").Append(Q("sessions")).Append(":[");',
    '    try {',
    '      int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));',
    '      bool first = true;',
    '      for (int i = 0; i < count; i++) {',
    '        IntPtr p = new IntPtr(info.ToInt64() + i * size);',
    '        WTS_SESSION_INFO item = (WTS_SESSION_INFO)Marshal.PtrToStructure(p, typeof(WTS_SESSION_INFO));',
    '        string station = item.pWinStationName == IntPtr.Zero ? "" : (Marshal.PtrToStringUni(item.pWinStationName) ?? "");',
    '        string user = Query(item.SessionId, 5);',
    '        if (!first) sb.Append(",");',
    '        first = false;',
    '        sb.Append("{").Append(Q("sessionId")).Append(":").Append(item.SessionId);',
    '        sb.Append(",").Append(Q("userName")).Append(":").Append(Q(user));',
    '        sb.Append(",").Append(Q("winStationName")).Append(":").Append(Q(station));',
    '        sb.Append(",").Append(Q("state")).Append(":").Append(item.State).Append("}");',
    '      }',
    '    } finally { WTSFreeMemory(info); }',
    '    sb.Append("]}");',
    '    return sb.ToString();',
    '  }',
    '}',
    "'@",
    '[EvocuWtsEnumerate]::EnumerateJson()',
  ].join('\n');
}

/** 生成注销单个子会话的 PowerShell 脚本：C# 端会重新枚举并校验 console/当前进程/用户/状态后才调用 WTSLogoffSession。 */
export function buildWindowsSessionLogoffScript(sessionId: number, userName: string): string {
  const targetUserBase64 = Buffer.from(userName, 'utf8').toString('base64');
  return [
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -TypeDefinition @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class EvocuWtsLogoff {',
    '  [StructLayout(LayoutKind.Sequential)]',
    '  public struct WTS_SESSION_INFO {',
    '    public int SessionId;',
    '    public IntPtr pWinStationName;',
    '    public int State;',
    '  }',
    '  [DllImport("wtsapi32.dll", SetLastError = true)]',
    '  public static extern bool WTSEnumerateSessionsW(IntPtr hServer, int Reserved, int Version, out IntPtr ppSessionInfo, out int pCount);',
    '  [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
    '  public static extern bool WTSQuerySessionInformationW(IntPtr hServer, int sessionId, int infoClass, out IntPtr ppBuffer, out int pBytes);',
    '  [DllImport("wtsapi32.dll", SetLastError = true)]',
    '  public static extern bool WTSLogoffSession(IntPtr hServer, int SessionId, bool bWait);',
    '  [DllImport("wtsapi32.dll")]',
    '  public static extern void WTSFreeMemory(IntPtr pMemory);',
    '  [DllImport("kernel32.dll")]',
    '  public static extern int WTSGetActiveConsoleSessionId();',
    '  [DllImport("kernel32.dll")]',
    '  public static extern uint GetCurrentProcessId();',
    '  [DllImport("kernel32.dll")]',
    '  public static extern bool ProcessIdToSessionId(uint processId, out uint sessionId);',
    '  static string Query(int sessionId, int infoClass) {',
    '    IntPtr buffer; int bytes;',
    '    if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, infoClass, out buffer, out bytes)) return "";',
    '    try {',
    '      if (buffer == IntPtr.Zero || bytes <= 0) return "";',
    '      return Marshal.PtrToStringUni(buffer) ?? "";',
    '    } finally { WTSFreeMemory(buffer); }',
    '  }',
    '  static string Escape(string value) {',
    '    if (value == null) return "";',
    '    StringBuilder sb = new StringBuilder(value.Length + 8);',
    '    for (int i = 0; i < value.Length; i++) {',
    '      char c = value[i];',
    '      if (c == (char)92) { sb.Append((char)92); sb.Append((char)92); }',
    '      else if (c == (char)34) { sb.Append((char)92); sb.Append((char)34); }',
    '      else if (c < (char)32) { sb.Append((char)92); sb.Append((char)117); sb.Append(((int)c).ToString("x4")); }',
    '      else sb.Append(c);',
    '    }',
    '    return sb.ToString();',
    '  }',
    '  static string Q(string value) { return ((char)34) + Escape(value) + ((char)34); }',
    '  static string Fail(string reason) { return "{" + Q("ok") + ":false," + Q("reason") + ":" + Q(reason) + "}"; }',
    '  public static string LogoffJson(int sessionId, string expectedUser) {',
    '    if (sessionId <= 0) return Fail("invalid-session");',
    '    string wanted = expectedUser == null ? "" : expectedUser.Trim();',
    '    if (wanted.Length == 0) return Fail("invalid-user");',
    '    uint pid = GetCurrentProcessId();',
    '    uint currentSession = 0;',
    '    ProcessIdToSessionId(pid, out currentSession);',
    '    int console = WTSGetActiveConsoleSessionId();',
    '    if (sessionId == console) return Fail("console-session");',
    '    if (sessionId == (int)currentSession) return Fail("current-session");',
    '    IntPtr info; int count;',
    '    if (!WTSEnumerateSessionsW(IntPtr.Zero, 0, 1, out info, out count)) return Fail("enumerate-failed");',
    '    bool found = false;',
    '    string reason = "not-found";',
    '    try {',
    '      int size = Marshal.SizeOf(typeof(WTS_SESSION_INFO));',
    '      for (int i = 0; i < count; i++) {',
    '        IntPtr p = new IntPtr(info.ToInt64() + i * size);',
    '        WTS_SESSION_INFO item = (WTS_SESSION_INFO)Marshal.PtrToStructure(p, typeof(WTS_SESSION_INFO));',
    '        if (item.SessionId != sessionId) continue;',
    '        found = true;',
    '        string station = item.pWinStationName == IntPtr.Zero ? "" : (Marshal.PtrToStringUni(item.pWinStationName) ?? "");',
    '        string stationLower = station.Trim().ToLowerInvariant();',
    '        if (stationLower == "console") { reason = "console-station"; break; }',
    '        if (stationLower == "services") { reason = "services-station"; break; }',
    '        if (item.State < 0 || item.State > 9 || item.State == 5 || item.State == 6) { reason = "state"; break; }',
    '        string user = Query(item.SessionId, 5).Trim();',
    '        if (user.Length == 0 || !string.Equals(user, wanted, StringComparison.OrdinalIgnoreCase)) { reason = "not-current-user"; break; }',
    '        reason = "";',
    '        break;',
    '      }',
    '    } finally { WTSFreeMemory(info); }',
    '    if (!found) return Fail("not-found");',
    '    if (reason.Length != 0) return Fail(reason);',
    '    if (!WTSLogoffSession(IntPtr.Zero, sessionId, false)) return Fail("logoff-failed-" + Marshal.GetLastWin32Error());',
    '    return "{" + Q("ok") + ":true}";',
    '  }',
    '}',
    "'@",
    "$targetUser = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('" + targetUserBase64 + "'))",
    '[EvocuWtsLogoff]::LogoffJson(' + String(sessionId) + ', $targetUser)',
  ].join('\n');
}

function defaultRunWindowsSessionScript(script: string, timeoutMs: number): string {
  const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  return String(output);
}

interface ResolvedCleanupDeps {
  platform: NodeJS.Platform;
  userName: string;
  runScript: (script: string, timeoutMs: number) => string;
  timeoutMs: number;
}

function resolveCleanupDeps(deps: WindowsSessionCleanupDeps): ResolvedCleanupDeps {
  const platform = deps.platform ?? process.platform;
  let userName = '';
  try {
    const raw = deps.currentUserName;
    if (typeof raw === 'function') userName = raw() ?? '';
    else if (typeof raw === 'string') userName = raw;
    else userName = userInfo().username ?? '';
  } catch {
    userName = '';
  }
  return {
    platform,
    userName: userName.trim(),
    runScript: deps.runScript ?? defaultRunWindowsSessionScript,
    timeoutMs: deps.timeoutMs ?? WINDOWS_SESSION_SCRIPT_TIMEOUT_MS,
  };
}

function parseLastJsonLine<T>(output: unknown): T | undefined {
  const text = typeof output === 'string' ? output.replace(/^\uFEFF/, '').trim() : '';
  if (!text) return undefined;
  const tryParse = (candidate: string): T | undefined => {
    try { return JSON.parse(candidate) as T; } catch { return undefined; }
  };
  const whole = tryParse(text);
  if (whole !== undefined) return whole;
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const parsed = tryParse(lines[i]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

/** 生产默认枚举：用本机 WTS API 列出当前用户的其它非 console 会话；任何失败都返回空列表。 */
export function enumerateWindowsOtherSessions(deps: WindowsSessionCleanupDeps = {}): OtherSession[] {
  try {
    const resolved = resolveCleanupDeps(deps);
    if (resolved.platform !== 'win32' || !resolved.userName) return [];
    const output = resolved.runScript(buildWindowsSessionEnumerateScript(), resolved.timeoutMs);
    const snapshot = parseLastJsonLine<WindowsWtsSnapshot>(output);
    return selectWindowsOtherSessions(snapshot, resolved.userName);
  } catch {
    return [];
  }
}

/** 生产默认注销：先重新枚举确认目标仍是当前用户、非 console、非当前进程的会话，再由 WTS 脚本二次校验并调 WTSLogoffSession。 */
export function logoffWindowsSession(sessionId: number, deps: WindowsSessionCleanupDeps = {}): boolean {
  try {
    if (typeof sessionId !== 'number' || !Number.isInteger(sessionId) || sessionId <= 0 || sessionId > MAX_SESSION_ID) return false;
    const resolved = resolveCleanupDeps(deps);
    if (resolved.platform !== 'win32' || !resolved.userName) return false;
    const eligible = enumerateWindowsOtherSessions(deps);
    if (!eligible.some(candidate => candidate.sessionId === sessionId)) return false;
    const output = resolved.runScript(buildWindowsSessionLogoffScript(sessionId, resolved.userName), resolved.timeoutMs);
    const result = parseLastJsonLine<{ ok?: unknown }>(output);
    return Boolean(result && result.ok === true);
  } catch {
    return false;
  }
}

/** 生产默认清理对：给 computer.ts 的 stopSession 用。 */
export function createWindowsSessionCleanup(deps: WindowsSessionCleanupDeps = {}): { enumerate: EnumerateOtherSessions; logoff: LogoffSession } {
  return {
    enumerate: () => enumerateWindowsOtherSessions(deps),
    logoff: (sessionId: number) => logoffWindowsSession(sessionId, deps),
  };
}
