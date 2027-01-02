// src/routines/store.ts
// Persistent configuration, schedule validation (interval/cron/quietHours), run history,
// and self-healing repair tickets for v1.0.0 unattended Routines.
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { durableWrite } from '../shared/files.ts';
import type { Procedure } from '../procedures/format.ts';

export const ROUTINES_SCHEMA_VERSION = 1;
export const ROUTINES_FILE = 'routines.json';
export const ROUTINES_RUNS_DIR = 'routines-runs';
export const ROUTINES_CONTROL_FILE = 'routines-control.json';
export const REPAIR_TICKETS_FILE = 'repair-tickets.json';

export type RoutineTargetMode = 'isolated-browser' | 'background' | 'session';
export type RoutineCatchUp = 'skip' | 'once';

export type RoutineSchedule =
  | { kind: 'interval'; minutes: number }
  | { kind: 'cron'; expression: string };

export interface QuietHours {
  /** 24h HH:MM, e.g. "00:00" or "23:00". */
  start: string;
  /** 24h HH:MM, e.g. "08:00" or "07:00". */
  end: string;
}

export interface RoutineJob {
  id: string;
  procedure: string;
  schedule: RoutineSchedule;
  targetMode: RoutineTargetMode;
  enabled: boolean;
  timeoutSec: number;
  maxConsecutiveFailures: number;
  catchUp: RoutineCatchUp;
  quietHours?: QuietHours;
  pausedReason?: string;
}

export interface RoutinesConfig {
  schemaVersion: 1;
  version: 1;
  enabled: boolean;
  maxConcurrentRuns: number;
  jobs: RoutineJob[];
}

export type RoutineRunStatus = 'ok' | 'fallback-ok' | 'failed' | 'timeout' | 'skipped-quiet' | 'blocked-policy';

export interface RoutineRunRecord {
  id: string;
  jobId: string;
  procedure: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: RoutineRunStatus;
  summary: string;
  fallbackVersion?: number;
  error?: string;
  failedStep?: number;
  ticketId?: string;
}

export interface RoutineRepairTicket {
  id: string;
  jobId: string;
  procedure: string;
  createdAt: string;
  status: 'open' | 'resolved';
  consecutiveFailures: number;
  error: string;
  failedStep?: number;
  snapshotSummary?: string;
  artifactPath: string;
  resolvedAt?: string;
  resolvedVersion?: number;
}

export const DEFAULT_ROUTINES_CONFIG: RoutinesConfig = {
  schemaVersion: 1,
  version: 1,
  enabled: false,
  maxConcurrentRuns: 2,
  jobs: [],
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
};

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function isValidTimeHHMM(value: unknown): value is string {
  return typeof value === 'string' && TIME_RE.test(value.trim());
}

export function isInQuietHours(quietHours: QuietHours | undefined, date: Date): boolean {
  if (!quietHours || !isValidTimeHHMM(quietHours.start) || !isValidTimeHHMM(quietHours.end)) return false;
  const parseMinutes = (hhmm: string) => {
    const [h, m] = hhmm.split(':').map(Number);
    return h! * 60 + m!;
  };
  const start = parseMinutes(quietHours.start);
  const end = parseMinutes(quietHours.end);
  if (start === end) return false;
  const current = date.getHours() * 60 + date.getMinutes();
  // Supports overnight ranges such as 23:00 -> 07:00
  return start < end ? current >= start && current < end : current >= start || current < end;
}

function parseCronField(field: string, min: number, max: number): Set<number> | null {
  const out = new Set<number>();
  const parts = field.split(',');
  for (const raw of parts) {
    const part = raw.trim();
    if (!part) return null;
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) return null;
    const base = stepSplit[0]!;
    const step = stepSplit.length === 2 ? Number(stepSplit[1]) : 1;
    if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1) return null;
    let start = min;
    let end = max;
    if (base !== '*') {
      if (base.includes('-')) {
        const range = base.split('-');
        if (range.length !== 2) return null;
        start = Number(range[0]);
        end = Number(range[1]);
      } else {
        start = Number(base);
        end = stepSplit.length === 2 ? max : start;
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < min || end > max || start > end) {
        return null;
      }
    }
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out.size ? out : null;
}

const CRON_LIMITS: Array<[number, number]> = [
  [0, 59], // minute
  [0, 23], // hour
  [1, 31], // day of month
  [1, 12], // month
  [0, 6],  // day of week (0 = Sunday)
];

export function isValidCronExpression(expression: string): boolean {
  if (typeof expression !== 'string') return false;
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((field, idx) => parseCronField(field, CRON_LIMITS[idx]![0], CRON_LIMITS[idx]![1]) !== null);
}

export function matchesCron(expression: string, date: Date): boolean {
  const fields = String(expression ?? '').trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const values = [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  return fields.every((field, idx) => {
    const allowed = parseCronField(field, CRON_LIMITS[idx]![0], CRON_LIMITS[idx]![1]);
    return allowed !== null && allowed.has(values[idx]!);
  });
}

export function computeNextRunMs(schedule: RoutineSchedule, fromMs: number): number | null {
  if (schedule.kind === 'interval') {
    const minutes = clampInt(schedule.minutes, 30, 1, 7 * 24 * 60);
    return fromMs + minutes * 60 * 1000;
  }
  if (!isValidCronExpression(schedule.expression)) return null;
  const cursor = new Date(fromMs);
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);
  // Scan up to 366 days ahead (minute granularity).
  const limit = 366 * 24 * 60;
  for (let i = 0; i < limit; i++) {
    if (matchesCron(schedule.expression, cursor)) return cursor.getTime();
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  return null;
}

export function parseRoutinesConfig(raw: unknown): RoutinesConfig {
  if (!isRecord(raw)) return { ...DEFAULT_ROUTINES_CONFIG, jobs: [] };
  const rawJobs = Array.isArray(raw['jobs']) ? raw['jobs'] : [];
  const seen = new Set<string>();
  const jobs: RoutineJob[] = [];
  for (const item of rawJobs) {
    if (!isRecord(item)) continue;
    const id = typeof item['id'] === 'string' ? item['id'].trim() : '';
    const procedure = typeof item['procedure'] === 'string' ? item['procedure'].trim() : '';
    if (!id || !procedure || seen.has(id) || /[/\\]/.test(id)) continue;
    seen.add(id);

    const schedRaw = isRecord(item['schedule']) ? item['schedule'] : {};
    let schedule: RoutineSchedule;
    if (schedRaw['kind'] === 'cron' && typeof schedRaw['expression'] === 'string' && isValidCronExpression(schedRaw['expression'])) {
      schedule = { kind: 'cron', expression: schedRaw['expression'].trim() };
    } else {
      schedule = { kind: 'interval', minutes: clampInt(schedRaw['minutes'], 30, 1, 7 * 24 * 60) };
    }

    const targetRaw = item['targetMode'];
    // Safety invariant: `foreground` / L3 is never allowed in unattended routines; coerce invalid values to isolated-browser.
    const targetMode: RoutineTargetMode =
      targetRaw === 'background' || targetRaw === 'session' ? targetRaw : 'isolated-browser';

    const qhRaw = isRecord(item['quietHours']) ? item['quietHours'] : null;
    const quietHours: QuietHours | undefined =
      qhRaw && isValidTimeHHMM(qhRaw['start']) && isValidTimeHHMM(qhRaw['end'])
        ? { start: qhRaw['start'].trim(), end: qhRaw['end'].trim() }
        : undefined;

    jobs.push({
      id,
      procedure,
      schedule,
      targetMode,
      enabled: item['enabled'] !== false,
      timeoutSec: clampInt(item['timeoutSec'], 90, 5, 3600),
      maxConsecutiveFailures: clampInt(item['maxConsecutiveFailures'], 3, 1, 20),
      catchUp: item['catchUp'] === 'skip' ? 'skip' : 'once',
      ...(quietHours ? { quietHours } : {}),
      ...(typeof item['pausedReason'] === 'string' && item['pausedReason'].trim() ? { pausedReason: item['pausedReason'].trim() } : {}),
    });
  }

  return {
    schemaVersion: 1,
    version: 1,
    enabled: raw['enabled'] === true,
    maxConcurrentRuns: clampInt(raw['maxConcurrentRuns'], 2, 1, 8),
    jobs,
  };
}

export type RoutinePolicyCode =
  | 'ROUTINE_DRAFT_FORBIDDEN'
  | 'ROUTINE_OUTWARD_FORBIDDEN'
  | 'ROUTINE_REQUIRED_PARAMS'
  | 'ROUTINE_FOREGROUND_FORBIDDEN';

export interface RoutinePolicyCheck {
  ok: boolean;
  code?: RoutinePolicyCode;
  message?: string;
}

/** Recursively check whether any procedure step (including control-flow branches) carries `outward: true`. */
function hasOutwardStep(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false;
  for (const step of steps) {
    if (!isRecord(step)) continue;
    if (step['outward'] === true) return true;
    if (isRecord(step['ifExists'])) {
      if (hasOutwardStep(step['ifExists']['then']) || hasOutwardStep(step['ifExists']['else'])) return true;
    }
    if (isRecord(step['repeatUntil'])) {
      if (hasOutwardStep(step['repeatUntil']['steps'])) return true;
    }
  }
  return false;
}

/**
 * Deterministic safety gate enforced before scheduling or running any routine job:
 *   - No draft procedures
 *   - No `outward: true` steps
 *   - No required parameters
 *   - No `where: 'screen'` or `targetMode: 'foreground'` (unattended L3 is forbidden)
 */
export function validateRoutineProcedure(procedure: Procedure, targetMode?: string): RoutinePolicyCheck {
  if (procedure.draft === true) {
    return { ok: false, code: 'ROUTINE_DRAFT_FORBIDDEN', message: '草稿流程不能加入无人值守定时任务，请先批准入库' };
  }
  if (targetMode === 'foreground' || procedure.where === 'screen') {
    return { ok: false, code: 'ROUTINE_FOREGROUND_FORBIDDEN', message: '定时任务严禁无人值守切入 L3 前台模式，仅允许 isolated-browser / background / session' };
  }
  if (hasOutwardStep(procedure.steps)) {
    return { ok: false, code: 'ROUTINE_OUTWARD_FORBIDDEN', message: '含 outward（外发/提交）步骤的流程禁止无人值守定时执行' };
  }
  const params = procedure.params ?? {};
  for (const [name, spec] of Object.entries(params)) {
    if (spec?.required === true) {
      return { ok: false, code: 'ROUTINE_REQUIRED_PARAMS', message: `流程存在必填参数「${name}」，不能作为无参定时任务执行` };
    }
  }
  return { ok: true };
}

export function readRoutinesConfig(dataDir: string): RoutinesConfig {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, ROUTINES_FILE), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return parseRoutinesConfig(raw);
  } catch {
    return { ...DEFAULT_ROUTINES_CONFIG, jobs: [] };
  }
}

export function writeRoutinesConfig(dataDir: string, config: RoutinesConfig): RoutinesConfig {
  const normalized = parseRoutinesConfig(config);
  mkdirSync(dataDir, { recursive: true });
  durableWrite(join(dataDir, ROUTINES_FILE), JSON.stringify(normalized, null, 2) + '\n');
  return normalized;
}

function safeJobDir(dataDir: string, jobId: string): string {
  const clean = jobId.replace(/[^a-zA-Z0-9._-]/g, '_');
  return join(dataDir, ROUTINES_RUNS_DIR, clean);
}

function stampForFile(iso: string): string {
  return iso.replace(/[:.]/g, '-');
}

export function appendRoutineRun(dataDir: string, record: RoutineRunRecord): string {
  const dir = safeJobDir(dataDir, record.jobId);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, `${stampForFile(record.startedAt)}-${record.id}.json`);
  durableWrite(filePath, JSON.stringify(record, null, 2) + '\n');
  return filePath;
}

export function listRoutineRuns(dataDir: string, jobId?: string, limit = 50): RoutineRunRecord[] {
  const root = join(dataDir, ROUTINES_RUNS_DIR);
  const dirs = jobId ? [safeJobDir(dataDir, jobId)] : (() => {
    try { return readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(root, d.name)); }
    catch { return []; }
  })();
  const records: RoutineRunRecord[] = [];
  for (const dir of dirs) {
    let files: string[] = [];
    try { files = readdirSync(dir).filter(f => f.endsWith('.json')); } catch { continue; }
    for (const file of files) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, file), 'utf8')) as RoutineRunRecord;
        if (parsed && typeof parsed.jobId === 'string' && typeof parsed.startedAt === 'string') {
          records.push(parsed);
        }
      } catch { /* skip corrupt run file */ }
    }
  }
  records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return records.slice(0, Math.max(1, limit));
}

export function readRepairTickets(dataDir: string): RoutineRepairTicket[] {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, REPAIR_TICKETS_FILE), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return Array.isArray(raw) ? raw.filter(isRecord) as unknown as RoutineRepairTicket[] : [];
  } catch {
    return [];
  }
}

export function writeRepairTickets(dataDir: string, tickets: RoutineRepairTicket[]): void {
  mkdirSync(dataDir, { recursive: true });
  durableWrite(join(dataDir, REPAIR_TICKETS_FILE), JSON.stringify(tickets, null, 2) + '\n');
}

export function addRepairTicket(dataDir: string, ticket: RoutineRepairTicket): RoutineRepairTicket {
  const tickets = readRepairTickets(dataDir);
  tickets.unshift(ticket);
  // Keep latest 100 tickets
  if (tickets.length > 100) tickets.length = 100;
  writeRepairTickets(dataDir, tickets);
  return ticket;
}

export function resolveTicketsForProcedure(dataDir: string, procedurePath: string, version?: number, nowIso = new Date().toISOString()): number {
  const tickets = readRepairTickets(dataDir);
  let resolved = 0;
  for (const ticket of tickets) {
    if (ticket.status === 'open' && ticket.procedure === procedurePath) {
      ticket.status = 'resolved';
      ticket.resolvedAt = nowIso;
      if (version !== undefined) ticket.resolvedVersion = version;
      resolved += 1;
    }
  }
  if (resolved > 0) writeRepairTickets(dataDir, tickets);
  return resolved;
}

export function buildRepairPrompt(ticket: RoutineRepairTicket): string {
  const lines = [
    `请修复已自动熔断暂停的例行任务「${ticket.jobId}」对应的流程 \`${ticket.procedure}\`。`,
    `- 失败原因：${ticket.error}`,
    ...(ticket.failedStep !== undefined ? [`- 失败步骤：第 ${ticket.failedStep} 步`] : []),
    `- 连续失败次数：${ticket.consecutiveFailures}`,
    `- 现场包路径：\`${ticket.artifactPath}\``,
    ...(ticket.snapshotSummary ? [`- 现场摘要：${ticket.snapshotSummary}`] : []),
    '请先读取现场包与目标页面/窗口，修复后用 `procedure_save` 生成新版本，再回到设置页「例行任务」恢复调度。',
  ];
  return lines.join('\n');
}
