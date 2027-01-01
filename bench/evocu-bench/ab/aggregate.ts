// bench/evocu-bench/ab/aggregate.ts
// Metrics for the A/B runner: success rate, end-to-end median wall time, reasoning tokens, retries,
// prompt-cache hit rate, miss input tokens; aggregated per (task, group), per group and overall; plus the gate.

import type { AbRunRecord, AbTaskId, AbUsage, GroupId } from './types.ts';

export const WALL_TIME_REDUCTION_GATE_PCT = 20;
export const SUCCESS_DROP_GATE_PP = 2;
const EPS = 1e-9;

export interface AbAggregate {
  group: GroupId | 'ALL';
  task: AbTaskId | 'ALL';
  runs: number;
  successes: number;
  /** successes / runs; null when there are no runs. */
  successRate: number | null;
  /** Median end-to-end duration over all runs (null when no runs). */
  medianWallMsAll: number | null;
  /** Median end-to-end duration over successful runs only (null when no successful run). */
  medianWallMsSuccess: number | null;
  /** Mean of run.usage.reasoningTokens over runs that reported it; null when none did. */
  avgReasoningTokens: number | null;
  /** Mean retries per run = mean of audit-live.tsv ok=0 rows per run; null when no runs. */
  avgRetries: number | null;
  /** ΣcacheRead / (Σinput + ΣcacheRead + ΣcacheWrite); null when the denominator is 0. */
  cacheHitRate: number | null;
  /** Un-cached input tokens: Σ inputTokens. */
  missInputTokens: number;
  totals: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; reasoningTokens: number | null };
}

/** Median of a numeric list (even count: mean of the two middle values); null for an empty list. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** Prompt-cache hit rate = cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens); 0 denominator → null. */
export function cacheHitRate(usage: Pick<AbUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): number | null {
  const denominator = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  if (!(denominator > 0)) return null;
  return usage.cacheReadTokens / denominator;
}

export function aggregateRuns(runs: AbRunRecord[], group: GroupId | 'ALL', task: AbTaskId | 'ALL'): AbAggregate {
  const selected = runs.filter((run) => (group === 'ALL' || run.group === group) && (task === 'ALL' || run.task === task));
  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, reasoningTokens: null as number | null };
  let sawReasoning = false;
  let reasoningSum = 0;
  for (const run of selected) {
    totals.inputTokens += run.usage.inputTokens;
    totals.outputTokens += run.usage.outputTokens;
    totals.cacheReadTokens += run.usage.cacheReadTokens;
    totals.cacheWriteTokens += run.usage.cacheWriteTokens;
    totals.totalTokens += run.usage.totalTokens;
    if (run.usage.reasoningTokens !== null) {
      sawReasoning = true;
      reasoningSum += run.usage.reasoningTokens;
    }
  }
  totals.reasoningTokens = sawReasoning ? reasoningSum : null;
  const successes = selected.filter((run) => run.success);
  const reasoningValues = selected.map((run) => run.usage.reasoningTokens).filter((value): value is number => value !== null);
  return {
    group,
    task,
    runs: selected.length,
    successes: successes.length,
    successRate: selected.length > 0 ? successes.length / selected.length : null,
    medianWallMsAll: median(selected.map((run) => run.durationMs)),
    medianWallMsSuccess: median(successes.map((run) => run.durationMs)),
    avgReasoningTokens: mean(reasoningValues),
    avgRetries: mean(selected.map((run) => run.audit.retries)),
    cacheHitRate: cacheHitRate(totals),
    missInputTokens: totals.inputTokens,
    totals,
  };
}

/** Per (task, group) aggregates in tasks × groups order. */
export function aggregateTaskGroups(runs: AbRunRecord[], tasks: AbTaskId[], groups: GroupId[]): AbAggregate[] {
  const out: AbAggregate[] = [];
  for (const task of tasks) for (const group of groups) out.push(aggregateRuns(runs, group, task));
  return out;
}

/** Per-group totals (all tasks) plus the overall total (group 'ALL', task 'ALL'). */
export function aggregateGroups(runs: AbRunRecord[], groups: GroupId[]): { byGroup: AbAggregate[]; overall: AbAggregate } {
  return {
    byGroup: groups.map((group) => aggregateRuns(runs, group, 'ALL')),
    overall: aggregateRuns(runs, 'ALL', 'ALL'),
  };
}

export interface GateDecision {
  ok: boolean;
  followHost: AbAggregate;
  adaptive: AbAggregate;
  followHostMedianMs: number | null;
  adaptiveMedianMs: number | null;
  /** (follow-host median - adaptive median) / follow-host median * 100; null when either median is missing or follow-host median <= 0. */
  wallTimeReductionPct: number | null;
  followHostSuccessRate: number | null;
  adaptiveSuccessRate: number | null;
  /** (follow-host success rate - adaptive success rate) * 100, in percentage points; negative = adaptive is better. */
  successDropPp: number | null;
  wallTimeOk: boolean;
  successOk: boolean;
  detail: string;
}

/**
 * Merge gate (plan §8.3): adaptive vs follow-host — end-to-end median wall time reduction >= 20% AND
 * success-rate drop <= 2 percentage points. Boundary values are inclusive (>=20, <=2).
 */
export function evaluateGate(adaptive: AbAggregate, followHost: AbAggregate): GateDecision {
  const followHostMedianMs = followHost.medianWallMsAll;
  const adaptiveMedianMs = adaptive.medianWallMsAll;
  const wallTimeReductionPct = followHostMedianMs !== null && adaptiveMedianMs !== null && followHostMedianMs > 0
    ? ((followHostMedianMs - adaptiveMedianMs) / followHostMedianMs) * 100
    : null;
  const followHostSuccessRate = followHost.successRate;
  const adaptiveSuccessRate = adaptive.successRate;
  const successDropPp = followHostSuccessRate !== null && adaptiveSuccessRate !== null
    ? (followHostSuccessRate - adaptiveSuccessRate) * 100
    : null;
  const wallTimeOk = wallTimeReductionPct !== null && wallTimeReductionPct >= WALL_TIME_REDUCTION_GATE_PCT - EPS;
  const successOk = successDropPp !== null && successDropPp <= SUCCESS_DROP_GATE_PP + EPS;
  const ok = wallTimeOk && successOk;
  const parts: string[] = [];
  if (wallTimeReductionPct === null) {
    parts.push(`端到端中位耗时降幅：数据不足（follow-host 中位 ${followHostMedianMs === null ? '缺' : `${Math.round(followHostMedianMs)}ms`}，adaptive 中位 ${adaptiveMedianMs === null ? '缺' : `${Math.round(adaptiveMedianMs)}ms`}），判据 ≥ ${WALL_TIME_REDUCTION_GATE_PCT}% ✗`);
  } else {
    parts.push(`端到端中位耗时降幅 ${wallTimeReductionPct.toFixed(1)}%（follow-host ${Math.round(followHostMedianMs!)}ms → adaptive ${Math.round(adaptiveMedianMs!)}ms），判据 ≥ ${WALL_TIME_REDUCTION_GATE_PCT}% ${wallTimeOk ? '✓' : '✗'}`);
  }
  if (successDropPp === null) {
    parts.push('成功率跌幅：数据不足，判据 ≤ 2 个百分点 ✗');
  } else {
    parts.push(`成功率跌幅 ${successDropPp.toFixed(1)} 个百分点（follow-host ${(followHostSuccessRate! * 100).toFixed(1)}% → adaptive ${(adaptiveSuccessRate! * 100).toFixed(1)}%），判据 ≤ ${SUCCESS_DROP_GATE_PP} 个百分点 ${successOk ? '✓' : '✗'}`);
  }
  parts.push(ok ? '门槛判定：达标' : '门槛判定：未达标');
  return { ok, followHost, adaptive, followHostMedianMs, adaptiveMedianMs, wallTimeReductionPct, followHostSuccessRate, adaptiveSuccessRate, successDropPp, wallTimeOk, successOk, detail: parts.join('；') };
}
