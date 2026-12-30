import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AuditSink } from '../audit.ts';
import { packageRoot } from '../browser/runtime.ts';

export type L3AuthCode =
  | 'L3_AUTH_ALLOWED'
  | 'L3_AUTH_REQUIRED'
  | 'L3_AUTH_DENIED'
  | 'L3_AUTH_TIMEOUT'
  | 'L3_AUTH_CANCELLED'
  | 'L3_AUTH_UNAVAILABLE'
  | 'L3_SECURE_DESKTOP'
  | 'L3_SNAPSHOT_FAILED'
  | 'L3_RESTORE_FAILED'
  | 'L3_EXEC_FAILED';

export class L3Error extends Error {
  readonly code: L3AuthCode;
  readonly decision?: L3Decision;
  constructor(code: L3AuthCode, message: string, decision?: L3Decision) {
    super(`[${code}] ${message}`);
    this.name = 'L3Error';
    this.code = code;
    if (decision) this.decision = decision;
  }
}

export interface L3Target {
  hwnd?: number;
  pid?: number;
  exe?: string;
  title?: string;
  /** The whole interactive desktop (used when foreground mode itself is authorized). */
  screen?: boolean;
}

export interface L3Request {
  target: L3Target;
  action: string;
  /** Session-level grants are bound to target + action; one-time grants are consumed by this execution. */
  scope: 'once' | 'session';
  count?: number;
  durationMs?: number;
  reason?: string;
  timeoutMs?: number;
}

export interface L3Decision {
  allowed: boolean;
  code: L3AuthCode;
  requestId: string;
  decidedBy: 'user' | 'timeout' | 'policy' | 'session-grant' | 'system';
  at: string;
  message: string;
  scope: 'once' | 'session';
  soundPlayed?: boolean;
  visualFallback?: boolean;
}

export interface L3ApprovalResult {
  decision: 'allow' | 'deny' | 'timeout' | 'cancelled';
  code?: string;
  scope?: 'once' | 'session';
  decidedBy?: string;
}

export interface L3AlertResult { played: boolean; reason?: string; visualFallback?: boolean }

export interface L3Environment {
  foreground?: number; focus?: number; cursor?: number[]; clipboard?: { present: boolean; text: string | null; format?: 'text' | 'empty' | 'other' };
  ime?: number[] | null; display?: number[]; audio?: { devices: string[]; audiodg: boolean };
  [key: string]: unknown;
}

export interface L3Authorizer {
  request(req: L3Request): Promise<L3Decision>;
  execute<T>(req: L3Request, run: () => Promise<T>): Promise<{ result: T; decision: L3Decision; restore?: { ok: boolean; detail: string } }>;
  clearGrants(): void;
  hasGrant(req: Pick<L3Request, 'target' | 'action'>): boolean;
}

export interface L3Deps {
  dataDir?: string;
  audit?: AuditSink;
  timeoutMs?: number;
  sessionTtlMs?: number;
  now?: () => number;
  secureDesktop?: () => Promise<boolean> | boolean;
  playAlert?: (info: { dataDir?: string; requestId: string }) => Promise<L3AlertResult>;
  requestApproval?: (info: { requestId: string; request: L3Request; timeoutMs: number; visualFallback: boolean; targetLabel: string }) => Promise<L3ApprovalResult>;
  captureState?: () => Promise<L3Environment>;
  restoreState?: (state: L3Environment) => Promise<Record<string, unknown>>;
}

const SECURE_EXE = /^(logonui|consent|winlogon|lockapp)\.exe$/i;
// Only a whole title that names the secure desktop/lock screen/UAC counts; a normal window whose title merely
// contains such a word (for example "请登录后继续 - 记事本") must stay usable.
const SECURE_TITLES = new Set([
  '登录', '安全桌面', '锁屏', 'lock screen',
  'windows security', 'windows 安全中心',
  '用户账户控制', 'user account control',
  'windows 默认锁屏界面', 'windows default lock screen',
]);
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;

function safeAudit(sink: AuditSink | undefined, entry: Parameters<AuditSink['record']>[0]): void {
  if (!sink) return;
  try { sink.record(entry); } catch { /* audit must never break authorization */ }
}

function targetKey(target: L3Target): string {
  if (target.screen) return 'screen';
  return [target.exe?.toLowerCase() ?? '', target.hwnd ?? '', target.pid ?? '', target.title?.toLowerCase() ?? ''].join('|');
}

function targetLabel(target: L3Target): string {
  if (target.screen) return '整个屏幕 / 当前前台桌面';
  const bits = [target.exe, target.title].filter(Boolean);
  if (target.hwnd) bits.push(`hwnd=${target.hwnd}`);
  return bits.join(' · ') || '当前窗口';
}

function isSecureTarget(target: L3Target): boolean {
  if (target.exe && SECURE_EXE.test(target.exe)) return true;
  return Boolean(target.title && SECURE_TITLES.has(target.title.trim().toLowerCase()));
}

const RESTORE_ITEMS: [string, string][] = [['foreground', '前台窗口'], ['cursor', '鼠标'], ['clipboard', '剪贴板'], ['ime', 'IME']];
const RESTORE_NOTES: Record<string, string> = {
  'clipboard-non-text': '快照时剪贴板是非文本内容（图片、文件等），无法还原',
  'clipboard-write-failed': '剪贴板被别的程序占用，无法写回原文本',
  'clipboard-clear-failed': '剪贴板被别的程序占用，无法清空',
};
/** Reports only the items the helper really restored, with failure notes; keyboard focus is not restored and never claimed. */
function describeRestore(outcome: Record<string, unknown>): { ok: boolean; detail: string } {
  const restored: string[] = [];
  const failed: string[] = [];
  for (const [key, label] of RESTORE_ITEMS) {
    if (outcome[key] === false) failed.push(label);
    else if (outcome[key] === true) restored.push(label);
  }
  for (const [key, value] of Object.entries(outcome)) {
    if (key === 'notes' || RESTORE_ITEMS.some(([known]) => known === key)) continue;
    if (value === false) failed.push(key);
  }
  const notes = Array.isArray(outcome.notes) ? outcome.notes.map(String).filter(Boolean).map(note => RESTORE_NOTES[note] ?? note) : [];
  if (failed.length === 0) return { ok: true, detail: restored.length > 0 ? `${restored.join('、')}已恢复` : '没有需要恢复的现场' };
  const notePart = notes.length > 0 ? `（${notes.join('；')}）` : '';
  const restoredPart = restored.length > 0 ? `；已恢复：${restored.join('、')}` : '';
  return { ok: false, detail: `部分现场未恢复：${failed.join('、')}${notePart}${restoredPart}` };
}

function defaultSoundPath(dataDir?: string): { file?: string; reason?: string } {
  try {
    if (dataDir) {
      const settingsPath = join(dataDir, 'foreground-sound.json');
      if (existsSync(settingsPath)) {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) as { enabled?: boolean; mode?: string; preset?: string };
        if (settings.enabled === false) return { reason: '提示音已在设置中关闭，使用视觉通知兜底。' };
        if (settings.mode === 'custom') {
          const custom = join(dataDir, 'foreground-sound', 'custom.wav');
          if (existsSync(custom)) return { file: custom };
        } else if (settings.preset) {
          const preset = join(packageRoot(), 'plugin', 'assets', 'foreground-sound', `${settings.preset.replace(/[^a-z0-9_-]/gi, '')}.wav`);
          if (existsSync(preset)) return { file: preset };
        }
      }
    }
    const fallback = join(packageRoot(), 'plugin', 'assets', 'foreground-sound', 'chime.wav');
    if (existsSync(fallback)) return { file: fallback };
  } catch { /* fall through to beep */ }
  return { reason: '找不到提示音文件，使用视觉通知兜底。' };
}

function runPowerShell(args: string[], timeoutMs: number): Promise<{ ok: boolean; error?: string }> {
  return new Promise(resolve => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', ...args], { stdio: 'ignore', windowsHide: true });
    let done = false;
    const finish = (ok: boolean, error?: string) => { if (done) return; done = true; clearTimeout(timer); resolve({ ok, ...(error ? { error } : {}) }); };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(false, '提示音播放超时'); }, timeoutMs);
    child.once('error', error => finish(false, error.message));
    child.once('exit', code => finish(code === 0, code === 0 ? undefined : `退出码 ${code}`));
  });
}

export async function playL3Alert(info: { dataDir?: string; requestId?: string } = {}): Promise<L3AlertResult> {
  const sound = defaultSoundPath(info.dataDir);
  if (sound.file) {
    const escaped = sound.file.replace(/'/g, "''");
    const script = `$p = New-Object System.Media.SoundPlayer '${escaped}'; $p.PlaySync()`;
    const played = await runPowerShell(['-Command', script], 2000);
    if (played.ok) return { played: true, visualFallback: false };
    const beep = await runPowerShell(['-Command', '[console]::Beep(880, 150)'], 1000);
    return beep.ok ? { played: true, visualFallback: false } : { played: false, reason: played.error ?? '音频设备不可用', visualFallback: true };
  }
  const beep = await runPowerShell(['-Command', '[console]::Beep(880, 150)'], 1000);
  return beep.ok ? { played: true, visualFallback: false } : { played: false, reason: sound.reason ?? beep.error ?? '音频不可用', visualFallback: true };
}

export function requestL3Approval(info: { requestId: string; request: L3Request; timeoutMs: number; visualFallback: boolean; targetLabel: string }): Promise<L3ApprovalResult> {
  return new Promise(resolve => {
    const dir = join(tmpdir(), 'evocu-l3');
    try { mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
    const resultFile = join(dir, `${info.requestId}.json`);
    try { rmSync(resultFile, { force: true }); } catch { /* ignore */ }
    const script = join(packageRoot(), 'scripts', 'l3-authorize.ps1');
    if (!existsSync(script)) { resolve({ decision: 'deny', code: 'L3_AUTH_UNAVAILABLE', decidedBy: 'system' }); return; }
    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
      '-RequestId', info.requestId, '-Target', info.targetLabel, '-Action', info.request.action, '-Scope', info.request.scope,
      '-TimeoutMs', String(info.timeoutMs), '-ResultFile', resultFile,
    ];
    if (info.visualFallback) args.push('-VisualFallback');
    const child = spawn('powershell.exe', args, { stdio: 'ignore', windowsHide: false });
    let settled = false;
    const finish = (result: L3ApprovalResult) => { if (settled) return; settled = true; clearTimeout(timer); resolve(result); };
    const readResult = (): L3ApprovalResult => {
      try {
        const raw = JSON.parse(readFileSync(resultFile, 'utf8').replace(/^\uFEFF/, '')) as { decision?: string; code?: string; scope?: string; decidedBy?: string };
        if (raw.decision === 'allow') return { decision: 'allow', code: raw.code, scope: raw.scope === 'session' ? 'session' : 'once', decidedBy: raw.decidedBy };
        if (raw.decision === 'timeout') return { decision: 'timeout', code: raw.code ?? 'L3_AUTH_TIMEOUT', decidedBy: 'timeout' };
        if (raw.decision === 'cancelled' || raw.code === 'L3_AUTH_CANCELLED') return { decision: 'cancelled', code: 'L3_AUTH_CANCELLED', decidedBy: raw.decidedBy ?? 'user' };
        return { decision: 'deny', code: raw.code ?? 'L3_AUTH_DENIED', decidedBy: raw.decidedBy ?? 'user' };
      } catch { return { decision: 'timeout', code: 'L3_AUTH_TIMEOUT', decidedBy: 'timeout' }; }
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => { /* ignore */ });
        else child.kill();
      } catch { /* ignore */ }
      try { rmSync(resultFile, { force: true }); } catch { /* ignore */ }
      finish({ decision: 'timeout', code: 'L3_AUTH_TIMEOUT', decidedBy: 'timeout' });
    }, info.timeoutMs + 1200);
    child.once('error', () => finish({ decision: 'deny', code: 'L3_AUTH_UNAVAILABLE', decidedBy: 'system' }));
    child.once('exit', () => { const result = readResult(); try { rmSync(resultFile, { force: true }); } catch { /* ignore */ } finish(result); });
  });
}

export function createL3Authorizer(deps: L3Deps = {}): L3Authorizer {
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const sessionTtlMs = deps.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const playAlert = deps.playAlert ?? playL3Alert;
  const ask = deps.requestApproval ?? requestL3Approval;
  const grants = new Map<string, { target: L3Target; action: string; expiresAt: number; requestId: string; quota?: { remaining: number } }>();
  let seq = 0;
  const grantKey = (target: L3Target, action: string) => `${targetKey(target)}::${action}`;
  /** A quota object can be shared by the action grant and the foreground-mode '*' grant; drop every key that holds it. */
  const dropQuota = (grant: { quota?: { remaining: number } }) => {
    if (!grant.quota) return;
    for (const [key, value] of grants) if (value.quota === grant.quota) grants.delete(key);
  };
  const matchingGrant = (target: L3Target, action: string) => {
    const at = now();
    for (const [key, grant] of grants) {
      if (grant.expiresAt <= at) { grants.delete(key); continue; }
      if (grant.quota && grant.quota.remaining <= 0) { dropQuota(grant); continue; }
      // A single-window grant must NEVER widen to a full-screen request when foreground lookup falls back to `{ screen: true }`.
      const targetMatches = grant.target.screen || (!target.screen && targetKey(grant.target) === targetKey(target));
      if (targetMatches && (grant.action === '*' || grant.action === action)) return grant;
    }
    return undefined;
  };
  const audit = (action: string, req: L3Request, requestId: string, ok: boolean, result: string) => {
    void requestId;
    safeAudit(deps.audit, {
      at: new Date(now()), tool: 'desktop', action, app: req.target.exe ?? (req.target.screen ? '整个屏幕' : '窗口'),
      ...(req.target.exe ? { exe: req.target.exe } : {}), ...(req.target.title ? { title: req.target.title } : {}), ...(req.target.hwnd ? { hwnd: req.target.hwnd } : {}),
      ok, result, reason: req.reason, mode: 'l3',
    });
  };

  async function isSecureNow(target: L3Target): Promise<boolean> {
    if (isSecureTarget(target)) return true;
    if (!deps.secureDesktop) return false;
    try { return Boolean(await deps.secureDesktop()); }
    catch { return true; /* fail-closed when secure desktop cannot be ruled out */ }
  }

  async function request(req: L3Request): Promise<L3Decision> {
    const requestId = `l3-${now()}-${++seq}-${randomBytes(3).toString('hex')}`;
    const scope = req.scope;
    const at = new Date(now()).toISOString();
    audit('l3-request', req, requestId, true, `请求前台授权：动作 ${req.action}，目标 ${targetLabel(req.target)}，范围 ${scope}${req.count ? `，次数 ${req.count}` : ''}${req.durationMs ? `，时长 ${req.durationMs}ms` : ''}`);
    if (await isSecureNow(req.target)) {
      const decision: L3Decision = { allowed: false, code: 'L3_SECURE_DESKTOP', requestId, decidedBy: 'policy', at, message: '锁屏、安全桌面、UAC 弹窗或登录界面不允许前台输入。', scope };
      audit('l3-decision', req, requestId, false, decision.message);
      return decision;
    }
    const existing = matchingGrant(req.target, req.action);
    if (existing) {
      if (existing.quota) {
        existing.quota.remaining -= 1;
        if (existing.quota.remaining <= 0) dropQuota(existing);
      }
      const decision: L3Decision = { allowed: true, code: 'L3_AUTH_ALLOWED', requestId, decidedBy: 'session-grant', at, message: `沿用会话级授权（${existing.requestId}）：${req.action} → ${targetLabel(req.target)}`, scope: 'session' };
      audit('l3-decision', req, requestId, true, decision.message);
      return decision;
    }
    let alert: L3AlertResult;
    try { alert = await playAlert({ ...(deps.dataDir ? { dataDir: deps.dataDir } : {}), requestId }); }
    catch (error) { alert = { played: false, reason: error instanceof Error ? error.message : String(error), visualFallback: true }; }
    const visualFallback = alert.played === false || alert.visualFallback === true;
    audit('l3-alert', req, requestId, alert.played, alert.played ? '已播放前台授权提示音' : `提示音不可用（${alert.reason ?? '未知原因'}），改用视觉通知`);
    let result: L3ApprovalResult;
    const waitMs = Math.max(50, Math.min(120_000, req.timeoutMs ?? timeoutMs));
    try {
      result = await ask({ requestId, request: req, timeoutMs: waitMs, visualFallback, targetLabel: targetLabel(req.target) });
    } catch {
      result = { decision: 'deny', code: 'L3_AUTH_UNAVAILABLE', decidedBy: 'system' };
    }
    const decidedAt = new Date(now()).toISOString();
    if (result.decision === 'allow') {
      // TOCTOU re-check after waiting for user approval: refuse if a secure desktop appeared meanwhile.
      if (await isSecureNow(req.target)) {
        const decision: L3Decision = { allowed: false, code: 'L3_SECURE_DESKTOP', requestId, decidedBy: 'policy', at: decidedAt, message: '等待授权期间切到了锁屏/安全桌面，已拒绝前台输入。', scope };
        audit('l3-decision', req, requestId, false, decision.message);
        return decision;
      }
      const chosenScope = result.scope === 'session' && scope === 'session' ? 'session' : 'once';
      if (chosenScope === 'session') {
        const expiresAt = Math.min(now() + sessionTtlMs, now() + (req.durationMs ?? sessionTtlMs));
        // count is the total number of executions this grant allows, including the one being approved right now.
        const normalizedCount = req.count === undefined ? undefined : Math.max(1, Math.floor(req.count));
        const remaining = normalizedCount === undefined ? undefined : normalizedCount - 1;
        if (remaining === undefined || remaining > 0) {
          const quota = remaining === undefined ? undefined : { remaining };
          const record = { target: req.target, action: req.action, expiresAt, requestId, ...(quota ? { quota } : {}) };
          grants.set(grantKey(req.target, req.action), record);
          // Entering foreground mode authorizes the L3 session for that target; per-action checks still audit every action and share one quota.
          if (req.action === 'foreground-mode') grants.set(grantKey(req.target, '*'), { ...record, action: '*' });
        }
      }
      const decision: L3Decision = { allowed: true, code: 'L3_AUTH_ALLOWED', requestId, decidedBy: 'user', at: decidedAt, message: `用户已授权（${chosenScope === 'session' ? '会话级' : '一次性'}）：${req.action} → ${targetLabel(req.target)}`, scope: chosenScope, soundPlayed: alert.played, visualFallback };
      audit('l3-decision', req, requestId, true, decision.message);
      return decision;
    }
    const code: L3AuthCode = result.decision === 'timeout' ? 'L3_AUTH_TIMEOUT' : result.decision === 'cancelled' ? 'L3_AUTH_CANCELLED' : (result.code === 'L3_AUTH_UNAVAILABLE' ? 'L3_AUTH_UNAVAILABLE' : 'L3_AUTH_DENIED');
    const message = code === 'L3_AUTH_TIMEOUT' ? `授权超时（${waitMs}ms），默认拒绝：${req.action} → ${targetLabel(req.target)}` : code === 'L3_AUTH_CANCELLED' ? `用户取消了授权：${req.action}` : code === 'L3_AUTH_UNAVAILABLE' ? '授权通知不可用，已拒绝前台输入。' : `用户拒绝了前台授权：${req.action} → ${targetLabel(req.target)}`;
    const decision: L3Decision = { allowed: false, code, requestId, decidedBy: result.decision === 'timeout' ? 'timeout' : 'user', at: decidedAt, message, scope, soundPlayed: alert.played, visualFallback };
    audit('l3-decision', req, requestId, false, message);
    return decision;
  }

  async function execute<T>(req: L3Request, run: () => Promise<T>): Promise<{ result: T; decision: L3Decision; restore?: { ok: boolean; detail: string } }> {
    const decision = await request(req);
    if (!decision.allowed) throw new L3Error(decision.code, decision.message, decision);
    // Snapshot AFTER approval and BEFORE any real input: while the prompt waits, the user's foreground may change.
    let snapshot: L3Environment | undefined;
    if (deps.captureState) {
      try { snapshot = await deps.captureState(); }
      catch (error) {
        audit('l3-snapshot', req, decision.requestId, false, `无法保存前台现场，已拒绝执行：${error instanceof Error ? error.message : String(error)}`);
        throw new L3Error('L3_SNAPSHOT_FAILED', `无法保存当前前台现场，未执行前台输入：${error instanceof Error ? error.message : String(error)}`, decision);
      }
    }
    const started = now();
    audit('l3-execute-start', req, decision.requestId, true, `开始执行：${req.action} → ${targetLabel(req.target)}`);
    let ok = false, failure = '';
    let result!: T;
    let failed: unknown;
    try { result = await run(); ok = true; }
    catch (error) { failed = error; failure = error instanceof Error ? error.message : String(error); }
    finally {
      const durationMs = now() - started;
      audit('l3-execute-end', req, decision.requestId, ok, `执行${ok ? '完成' : '失败'}（${durationMs}ms）${failure ? '：' + failure : ''}`);
    }
    let restore: { ok: boolean; detail: string } | undefined;
    if (snapshot && deps.restoreState) {
      try {
        const outcome = await deps.restoreState(snapshot);
        restore = describeRestore(outcome);
      } catch (error) { restore = { ok: false, detail: `恢复现场失败：${error instanceof Error ? error.message : String(error)}` }; }
      audit('l3-restore', req, decision.requestId, restore.ok, restore.detail);
    }
    if (failed) {
      if (failed instanceof L3Error) throw failed;
      const suffix = restore && !restore.ok ? `；${restore.detail}` : '';
      throw new L3Error('L3_EXEC_FAILED', `前台输入执行失败：${failure}${suffix}`, decision);
    }
    return { result, decision, ...(restore ? { restore } : {}) };
  }

  return {
    request, execute,
    clearGrants() { grants.clear(); },
    hasGrant(req) { return Boolean(matchingGrant(req.target, req.action)); },
  };
}

/** For embedding/test hooks that already obtain explicit consent through their own driver. Production uses createL3Authorizer. */
export function createExplicitConfirmAuthorizer(deps: { audit?: AuditSink } = {}): L3Authorizer {
  const grants = new Set<string>();
  const authorizer: L3Authorizer = {
    async request(req) {
      const requestId = `l3-explicit-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      const key = `${targetKey(req.target)}::${req.action}`;
      const allowed = req.scope === 'once' || grants.has(key) || req.scope === 'session';
      if (allowed && req.scope === 'session') grants.add(key);
      const decision: L3Decision = { allowed, code: allowed ? 'L3_AUTH_ALLOWED' : 'L3_AUTH_DENIED', requestId, decidedBy: 'policy', at: new Date().toISOString(), message: '自定义 driver 的显式确认授权（仅用于嵌入/测试钩子）', scope: req.scope };
      safeAudit(deps.audit, { at: new Date(), tool: 'desktop', action: 'l3-decision', app: req.target.exe ?? '窗口', ok: allowed, result: decision.message, reason: req.reason, mode: 'l3' });
      return decision;
    },
    async execute<T>(req: L3Request, run: () => Promise<T>) {
      const decision = await authorizer.request(req);
      if (!decision.allowed) throw new L3Error(decision.code, decision.message, decision);
      const result = await run();
      return { result, decision };
    },
    clearGrants() { grants.clear(); },
    hasGrant(req) { return grants.has(`${targetKey(req.target)}::${req.action}`); },
  };
  return authorizer;
}
