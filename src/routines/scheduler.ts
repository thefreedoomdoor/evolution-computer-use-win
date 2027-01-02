// src/routines/scheduler.ts
// Unattended v1.0.0 Routines scheduler: interval & cron scheduling, quiet hours,
// concurrency cap, per-run timeout abort, catch-up after sleep (max once),
// circuit-breaker auto-pause, and self-healing repair ticket generation.
import { durableWrite } from '../shared/files.ts';
import {
  addRepairTicket,
  appendRoutineRun,
  computeNextRunMs,
  isInQuietHours,
  readRoutinesConfig,
  resolveTicketsForProcedure,
  validateRoutineProcedure,
  writeRoutinesConfig,
  type RoutineJob,
  type RoutineRepairTicket,
  type RoutineRunRecord,
  type RoutinesConfig,
} from './store.ts';
import type { Procedure } from '../procedures/format.ts';

export interface RoutineExecutionOutcome {
  ok: boolean;
  summary: string;
  fallbackVersion?: number;
  error?: string;
  failedStep?: number;
  snapshotSummary?: string;
}

export interface RoutineSchedulerDeps {
  dataDir: string;
  /** Resolve a procedure by `<category>/<name>`. */
  loadProcedure: (procedurePath: string) => Procedure | undefined;
  /** Execute one routine job in its isolated tab/session with abort signal. */
  execute: (job: RoutineJob, procedure: Procedure, signal: AbortSignal) => Promise<RoutineExecutionOutcome>;
  /** Called whenever a job trips the circuit breaker and creates a repair ticket. */
  onTicketCreated?: (ticket: RoutineRepairTicket) => void;
  /** Optional clock override for deterministic unit tests. */
  now?: () => number;
  /** Tick interval in ms (default 15s). */
  pollMs?: number;
}

interface JobRuntimeState {
  nextRunAtMs: number;
  consecutiveFailures: number;
  running: boolean;
  lastStatus?: RoutineRunRecord['status'];
  lastSummary?: string;
}

export function createRoutineScheduler(deps: RoutineSchedulerDeps) {
  const { dataDir } = deps;
  const now = deps.now ?? (() => Date.now());
  const pollMs = Math.max(50, deps.pollMs ?? 15_000);

  const states = new Map<string, JobRuntimeState>();
  let activeRuns = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking = false;
  let seq = 0;

  const newRunId = () => `r-${now().toString(36)}-${++seq}`;
  const newTicketId = () => `t-${now().toString(36)}-${++seq}`;

  function ensureState(job: RoutineJob, currentMs: number): JobRuntimeState {
    let st = states.get(job.id);
    if (!st) {
      st = {
        nextRunAtMs: computeNextRunMs(job.schedule, currentMs) ?? (currentMs + 30 * 60 * 1000),
        consecutiveFailures: 0,
        running: false,
      };
      states.set(job.id, st);
    }
    return st;
  }

  async function runJobInternal(job: RoutineJob, config: RoutinesConfig, options: { manual?: boolean } = {}): Promise<RoutineRunRecord> {
    const startMs = now();
    const st = ensureState(job, startMs);
    const procedure = deps.loadProcedure(job.procedure);
    if (!procedure) {
      const finishedMs = now();
      const rec: RoutineRunRecord = {
        id: newRunId(),
        jobId: job.id,
        procedure: job.procedure,
        startedAt: new Date(startMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startMs),
        status: 'failed',
        summary: `找不到流程 ${job.procedure}`,
        error: `找不到流程 ${job.procedure}`,
      };
      const artifactPath = appendRoutineRun(dataDir, rec);
      st.consecutiveFailures += 1;
      st.lastStatus = rec.status;
      st.lastSummary = rec.summary;
      if (st.consecutiveFailures >= job.maxConsecutiveFailures) {
        tripCircuitBreaker(job, config, st, rec, artifactPath);
      }
      return rec;
    }

    const policy = validateRoutineProcedure(procedure, job.targetMode);
    if (!policy.ok) {
      const finishedMs = now();
      const rec: RoutineRunRecord = {
        id: newRunId(),
        jobId: job.id,
        procedure: job.procedure,
        startedAt: new Date(startMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startMs),
        status: 'blocked-policy',
        summary: policy.message ?? '违反定时任务安全策略',
        error: `${policy.code}：${policy.message}`,
      };
      appendRoutineRun(dataDir, rec);
      st.lastStatus = rec.status;
      st.lastSummary = rec.summary;
      return rec;
    }

    if (!options.manual && isInQuietHours(job.quietHours, new Date(startMs))) {
      const finishedMs = now();
      const rec: RoutineRunRecord = {
        id: newRunId(),
        jobId: job.id,
        procedure: job.procedure,
        startedAt: new Date(startMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: 0,
        status: 'skipped-quiet',
        summary: `静音时段跳过（${job.quietHours!.start}–${job.quietHours!.end}）`,
      };
      st.lastStatus = rec.status;
      st.lastSummary = rec.summary;
      return rec;
    }

    st.running = true;
    activeRuns += 1;
    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = job.timeoutSec * 1000;
    const timerHandle = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`定时任务超时（${job.timeoutSec} 秒）`));
    }, timeoutMs);
    timerHandle.unref?.();

    let rec: RoutineRunRecord;
    let snapshotSummary: string | undefined;
    try {
      const outcome = await Promise.race([
        deps.execute(job, procedure, controller.signal),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => {
            reject(controller.signal.reason instanceof Error ? controller.signal.reason : new Error(`定时任务超时（${job.timeoutSec} 秒）`));
          }, { once: true });
        }),
      ]);
      const finishedMs = now();
      snapshotSummary = outcome.snapshotSummary;
      if (outcome.ok) {
        st.consecutiveFailures = 0;
        rec = {
          id: newRunId(),
          jobId: job.id,
          procedure: job.procedure,
          startedAt: new Date(startMs).toISOString(),
          finishedAt: new Date(finishedMs).toISOString(),
          durationMs: Math.max(0, finishedMs - startMs),
          status: outcome.fallbackVersion !== undefined ? 'fallback-ok' : 'ok',
          summary: outcome.summary || '运行成功',
          ...(outcome.fallbackVersion !== undefined ? { fallbackVersion: outcome.fallbackVersion } : {}),
        };
      } else {
        st.consecutiveFailures += 1;
        rec = {
          id: newRunId(),
          jobId: job.id,
          procedure: job.procedure,
          startedAt: new Date(startMs).toISOString(),
          finishedAt: new Date(finishedMs).toISOString(),
          durationMs: Math.max(0, finishedMs - startMs),
          status: 'failed',
          summary: outcome.summary || outcome.error || '运行失败',
          error: outcome.error || outcome.summary || '运行失败',
          ...(outcome.failedStep !== undefined ? { failedStep: outcome.failedStep } : {}),
        };
      }
    } catch (err) {
      const finishedMs = now();
      st.consecutiveFailures += 1;
      const msg = err instanceof Error ? err.message : String(err);
      rec = {
        id: newRunId(),
        jobId: job.id,
        procedure: job.procedure,
        startedAt: new Date(startMs).toISOString(),
        finishedAt: new Date(finishedMs).toISOString(),
        durationMs: Math.max(0, finishedMs - startMs),
        status: timedOut ? 'timeout' : 'failed',
        summary: timedOut ? `超时中止（${job.timeoutSec} 秒）` : msg,
        error: msg,
      };
    } finally {
      clearTimeout(timerHandle);
      st.running = false;
      activeRuns = Math.max(0, activeRuns - 1);
    }

    const artifactPath = appendRoutineRun(dataDir, rec);
    st.lastStatus = rec.status;
    st.lastSummary = rec.summary;

    if ((rec.status === 'failed' || rec.status === 'timeout') && st.consecutiveFailures >= job.maxConsecutiveFailures) {
      const ticket = tripCircuitBreaker(job, config, st, rec, artifactPath, snapshotSummary);
      rec.ticketId = ticket.id;
      durableWrite(artifactPath, JSON.stringify(rec, null, 2) + '\n');
    }

    return rec;
  }

  function tripCircuitBreaker(
    job: RoutineJob,
    config: RoutinesConfig,
    st: JobRuntimeState,
    rec: RoutineRunRecord,
    artifactPath: string,
    snapshotSummary?: string,
  ): RoutineRepairTicket {
    const ticket: RoutineRepairTicket = {
      id: newTicketId(),
      jobId: job.id,
      procedure: job.procedure,
      createdAt: new Date(now()).toISOString(),
      status: 'open',
      consecutiveFailures: st.consecutiveFailures,
      error: rec.error || rec.summary,
      ...(rec.failedStep !== undefined ? { failedStep: rec.failedStep } : {}),
      ...(snapshotSummary ? { snapshotSummary } : {}),
      artifactPath,
    };
    addRepairTicket(dataDir, ticket);
    // Auto-pause the job in persisted config to prevent retry storms / account risk.
    const latest = readRoutinesConfig(dataDir);
    const target = latest.jobs.find(j => j.id === job.id);
    if (target) {
      target.enabled = false;
      target.pausedReason = `连续失败 ${st.consecutiveFailures} 次已自动熔断（待修复工单 ${ticket.id}）`;
      writeRoutinesConfig(dataDir, latest);
    } else {
      job.enabled = false;
      job.pausedReason = `连续失败 ${st.consecutiveFailures} 次已自动熔断（待修复工单 ${ticket.id}）`;
      writeRoutinesConfig(dataDir, config);
    }
    deps.onTicketCreated?.(ticket);
    return ticket;
  }

  /** Advance the scheduler to `currentMs`; executes all due jobs respecting concurrency and catchUp. */
  async function tick(currentMs = now()): Promise<RoutineRunRecord[]> {
    if (ticking) return [];
    ticking = true;
    try {
      const config = readRoutinesConfig(dataDir);
      if (!config.enabled) return [];

      const due: RoutineJob[] = [];
      for (const job of config.jobs) {
        if (!job.enabled) continue;
        const st = ensureState(job, currentMs);
        if (st.running) continue;
        if (currentMs >= st.nextRunAtMs) {
          // Always schedule the next slot strictly from `currentMs` (catchUp runs at most once after sleep).
          const next = computeNextRunMs(job.schedule, currentMs) ?? (currentMs + 60 * 60 * 1000);
          const missedMany = job.schedule.kind === 'interval'
            ? currentMs - st.nextRunAtMs >= job.schedule.minutes * 60 * 1000
            : currentMs - st.nextRunAtMs >= 60 * 1000;
          st.nextRunAtMs = next;
          if (missedMany && job.catchUp === 'skip') continue;
          due.push(job);
        }
      }

      if (!due.length) return [];

      const results: RoutineRunRecord[] = [];
      const slots = Math.max(0, config.maxConcurrentRuns - activeRuns);
      const batch = due.slice(0, slots);
      // Run batch concurrently up to `maxConcurrentRuns`.
      const settled = await Promise.all(batch.map(job => runJobInternal(job, config)));
      results.push(...settled);
      return results;
    } finally {
      ticking = false;
    }
  }

  async function runNow(jobId: string): Promise<RoutineRunRecord> {
    const config = readRoutinesConfig(dataDir);
    const job = config.jobs.find(item => item.id === jobId);
    if (!job) throw new Error(`找不到例行任务：${jobId}`);
    const st = ensureState(job, now());
    if (st.running) throw new Error(`例行任务 ${jobId} 正在运行中`);
    return await runJobInternal(job, config, { manual: true });
  }

  /** Reset failure counters and resolve open repair tickets once a procedure is updated. */
  function markRepaired(procedurePath: string, version?: number): { resolvedTickets: number; resetJobs: string[] } {
    const resolvedTickets = resolveTicketsForProcedure(dataDir, procedurePath, version, new Date(now()).toISOString());
    const config = readRoutinesConfig(dataDir);
    const resetJobs: string[] = [];
    for (const job of config.jobs) {
      if (job.procedure !== procedurePath) continue;
      const st = states.get(job.id);
      if (st) st.consecutiveFailures = 0;
      if (job.pausedReason) {
        delete job.pausedReason;
        resetJobs.push(job.id);
      }
    }
    if (resetJobs.length > 0) writeRoutinesConfig(dataDir, config);
    return { resolvedTickets, resetJobs };
  }

  /** Set initial nextRunAtMs for a job (used by tests and explicit rescheduling). */
  function scheduleAt(jobId: string, whenMs: number): void {
    const config = readRoutinesConfig(dataDir);
    const job = config.jobs.find(item => item.id === jobId);
    if (!job) return;
    ensureState(job, whenMs).nextRunAtMs = whenMs;
  }

  function snapshot() {
    const config = readRoutinesConfig(dataDir);
    const currentMs = now();
    return config.jobs.map(job => {
      const st = ensureState(job, currentMs);
      return {
        id: job.id,
        procedure: job.procedure,
        enabled: job.enabled,
        targetMode: job.targetMode,
        schedule: job.schedule,
        running: st.running,
        consecutiveFailures: st.consecutiveFailures,
        nextRunAt: new Date(st.nextRunAtMs).toISOString(),
        lastStatus: st.lastStatus ?? null,
        lastSummary: st.lastSummary ?? null,
        ...(job.pausedReason ? { pausedReason: job.pausedReason } : {}),
      };
    });
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => { void tick(); }, pollMs);
    timer.unref?.();
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  return {
    tick,
    runNow,
    markRepaired,
    scheduleAt,
    snapshot,
    start,
    stop,
    get activeRuns() { return activeRuns; },
  };
}
