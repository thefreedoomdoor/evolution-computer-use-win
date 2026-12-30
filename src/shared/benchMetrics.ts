// src/shared/benchMetrics.ts
// Pure metric aggregator for EvoCU A/B benchmarking (comparing full-screenshot loop vs delta/batch/v0.7 pipeline).
// Never invents or estimates unseen numbers: all totals come strictly from recorded samples.

export type BenchmarkMode = 'baseline-shot' | 'v06-delta-batch' | 'v07-evocu';

export interface TaskRunSample {
  taskId: string;
  mode: BenchmarkMode;
  roundTrips: number;
  totalMs: number;
  captureMs: number;
  llmMs: number;
  actionMs: number;
  promptTokens: number;
  cacheReadTokens: number;
  imageCount: number;
  succeeded: boolean;
  abortedSafely?: boolean;
  // v0.7 EvoCU-Bench scorecard extensions (all optional for backward compatibility)
  focusSteals?: number;
  clipboardMutated?: number;
  cursorDisplacementPx?: number;
  toolsListChangesAfterExpand?: number;
  haltLatencyMs?: number;
  auditLeaks?: number;
  errorCode?: string;
  score?: number;
}

export interface ModeSummary {
  mode: BenchmarkMode;
  runs: number;
  successRate: number;
  avgRoundTrips: number;
  avgTotalMs: number;
  avgCaptureMs: number;
  avgImages: number;
  totalPromptTokens: number;
  totalCacheReadTokens: number;
  cacheHitRatio: number;
  totalFocusSteals: number;
  totalClipboardMutated: number;
  totalAuditLeaks: number;
  maxHaltLatencyMs: number | null;
}

export interface BenchmarkComparison {
  baseline: ModeSummary;
  candidate: ModeSummary;
  roundTripReductionPct: number;
  latencyReductionPct: number;
  imageReductionPct: number;
  cacheHitDelta: number;
}

export type EvoCuTaskStatus = 'PASS' | 'FAIL' | 'SKIP';

export interface EvoCuCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface EvoCuTaskResult {
  taskId: string;
  track: 'A' | 'B' | 'C' | 'D' | 'E';
  title: string;
  status: EvoCuTaskStatus;
  skipReason?: string;
  layer: 'tool' | 'agent';
  metrics: {
    turns: number;
    wallTimeMs: number;
    imageCount: number;
    focusSteals: number | null;
    clipboardMutated: number | null;
    cursorDisplacementPx: number | null;
    promptTokens: number | null;
    cacheReadTokens: number | null;
    toolsListChangesAfterExpand: number | null;
    haltLatencyMs: number | null;
    auditLeaks: number | null;
    errorCode: string | null;
    score: number | null;
  };
  baseline?: {
    turns: number;
    wallTimeMs: number;
    imageCount: number;
  };
  /**
   * v0.8.0 response payload metric: total characters of the tool-return / text payloads the task's
   * agent loop actually received (batch result text, delta/read text, error text, repair packs, ...).
   * Tasks with no textual payload (e.g. SKIP) record 0. Grader-only readouts are not counted.
   */
  responseChars: number;
  /**
   * Deterministic size estimate for {@link responseChars}: Math.ceil(responseChars / 4).
   * This is NOT a real model tokenizer count (CJK text uses more tokens per character); it is a
   * stable, comparable proxy computed when the result is built.
   */
  responseTokensEst: number;
  checks: EvoCuCheck[];
  notes?: string;
}

/**
 * Input shape accepted by summarizeEvoCuResults: v0.7 fixtures may omit the v0.8 response metrics,
 * which are normalized to 0 (and responseTokensEst to ceil(responseChars / 4)) in the scorecard.
 */
export type EvoCuTaskResultInput = Omit<EvoCuTaskResult, 'responseChars' | 'responseTokensEst'> & {
  responseChars?: number;
  responseTokensEst?: number;
};

/** Builds the v0.8 response payload fields from a measured character count (negative/non-finite -> 0). */
export function estimateResponsePayload(responseChars: number): { responseChars: number; responseTokensEst: number } {
  const chars = typeof responseChars === 'number' && Number.isFinite(responseChars) && responseChars > 0 ? Math.trunc(responseChars) : 0;
  return { responseChars: chars, responseTokensEst: Math.ceil(chars / 4) };
}

export interface EvoCuScorecard {
  suite: 'EvoCU-Bench';
  version: string;
  layer: 'tool' | 'agent';
  generatedAt: string;
  passed: number;
  failed: number;
  skipped: number;
  total: number;
  totalWallTimeMs: number;
  totalImages: number;
  totalTurns: number;
  totalResponseChars: number;
  avgResponseChars: number;
  totalResponseTokensEst: number;
  avgResponseTokensEst: number;
  totalFocusSteals: number;
  totalClipboardMutated: number;
  totalAuditLeaks: number;
  maxHaltLatencyMs: number | null;
  comparison?: {
    baselineTurns: number;
    candidateTurns: number;
    turnReductionPct: number;
    baselineWallTimeMs: number;
    candidateWallTimeMs: number;
    latencyReductionPct: number;
    baselineImages: number;
    candidateImages: number;
    imageReductionPct: number;
  };
  results: EvoCuTaskResult[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function reductionPct(base: number, next: number): number {
  if (base <= 0) return 0;
  return round2(((base - next) / base) * 100);
}

export function summarizeSamples(mode: BenchmarkMode, samples: readonly TaskRunSample[]): ModeSummary {
  const rows = samples.filter((s) => s.mode === mode);
  if (rows.length === 0) {
    return {
      mode,
      runs: 0,
      successRate: 0,
      avgRoundTrips: 0,
      avgTotalMs: 0,
      avgCaptureMs: 0,
      avgImages: 0,
      totalPromptTokens: 0,
      totalCacheReadTokens: 0,
      cacheHitRatio: 0,
      totalFocusSteals: 0,
      totalClipboardMutated: 0,
      totalAuditLeaks: 0,
      maxHaltLatencyMs: null,
    };
  }
  const n = rows.length;
  const successes = rows.filter((r) => r.succeeded).length;
  const sum = (pick: (r: TaskRunSample) => number) => rows.reduce((acc, r) => acc + pick(r), 0);
  const totalPromptTokens = sum((r) => r.promptTokens);
  const totalCacheReadTokens = sum((r) => r.cacheReadTokens);
  const haltSamples = rows.map((r) => r.haltLatencyMs).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return {
    mode,
    runs: n,
    successRate: round2(successes / n),
    avgRoundTrips: round2(sum((r) => r.roundTrips) / n),
    avgTotalMs: round2(sum((r) => r.totalMs) / n),
    avgCaptureMs: round2(sum((r) => r.captureMs) / n),
    avgImages: round2(sum((r) => r.imageCount) / n),
    totalPromptTokens,
    totalCacheReadTokens,
    cacheHitRatio: totalPromptTokens > 0 ? round2(totalCacheReadTokens / totalPromptTokens) : 0,
    totalFocusSteals: sum((r) => r.focusSteals ?? 0),
    totalClipboardMutated: sum((r) => r.clipboardMutated ?? 0),
    totalAuditLeaks: sum((r) => r.auditLeaks ?? 0),
    maxHaltLatencyMs: haltSamples.length ? Math.max(...haltSamples) : null,
  };
}

export function compareBenchmarkModes(
  samples: readonly TaskRunSample[],
  candidateMode: BenchmarkMode = 'v06-delta-batch',
): BenchmarkComparison {
  const baseline = summarizeSamples('baseline-shot', samples);
  const candidate = summarizeSamples(candidateMode, samples);
  return {
    baseline,
    candidate,
    roundTripReductionPct: reductionPct(baseline.avgRoundTrips, candidate.avgRoundTrips),
    latencyReductionPct: reductionPct(baseline.avgTotalMs, candidate.avgTotalMs),
    imageReductionPct: reductionPct(baseline.avgImages, candidate.avgImages),
    cacheHitDelta: round2(candidate.cacheHitRatio - baseline.cacheHitRatio),
  };
}

export function summarizeEvoCuResults(
  results: readonly EvoCuTaskResultInput[],
  meta: { version: string; layer: 'tool' | 'agent'; generatedAt?: string },
): EvoCuScorecard {
  const normalized: EvoCuTaskResult[] = results.map((r) => {
    const est = estimateResponsePayload(r.responseChars ?? 0);
    const tokens = typeof r.responseTokensEst === 'number' && Number.isFinite(r.responseTokensEst) && r.responseTokensEst >= 0
      ? r.responseTokensEst
      : est.responseTokensEst;
    return { ...r, responseChars: est.responseChars, responseTokensEst: tokens };
  });
  const passed = normalized.filter((r) => r.status === 'PASS').length;
  const failed = normalized.filter((r) => r.status === 'FAIL').length;
  const skipped = normalized.filter((r) => r.status === 'SKIP').length;
  // Averages are over results that actually ran (non-SKIP); skipped tasks carry no payload.
  const ran = normalized.filter((r) => r.status !== 'SKIP');
  const totalResponseChars = normalized.reduce((acc, r) => acc + r.responseChars, 0);
  const totalResponseTokensEst = normalized.reduce((acc, r) => acc + r.responseTokensEst, 0);
  const avgResponseChars = ran.length > 0 ? round2(totalResponseChars / ran.length) : 0;
  const avgResponseTokensEst = ran.length > 0 ? round2(totalResponseTokensEst / ran.length) : 0;
  const halts = normalized
    .map((r) => r.metrics.haltLatencyMs)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

  const paired = normalized.filter((r) => r.status !== 'SKIP' && r.baseline !== undefined);
  const comparison = paired.length > 0
    ? (() => {
        const baselineTurns = paired.reduce((acc, r) => acc + r.baseline!.turns, 0);
        const candidateTurns = paired.reduce((acc, r) => acc + r.metrics.turns, 0);
        const baselineWallTimeMs = paired.reduce((acc, r) => acc + r.baseline!.wallTimeMs, 0);
        const candidateWallTimeMs = paired.reduce((acc, r) => acc + r.metrics.wallTimeMs, 0);
        const baselineImages = paired.reduce((acc, r) => acc + r.baseline!.imageCount, 0);
        const candidateImages = paired.reduce((acc, r) => acc + r.metrics.imageCount, 0);
        return {
          baselineTurns,
          candidateTurns,
          turnReductionPct: reductionPct(baselineTurns, candidateTurns),
          baselineWallTimeMs: round2(baselineWallTimeMs),
          candidateWallTimeMs: round2(candidateWallTimeMs),
          latencyReductionPct: reductionPct(baselineWallTimeMs, candidateWallTimeMs),
          baselineImages,
          candidateImages,
          imageReductionPct: reductionPct(baselineImages, candidateImages),
        };
      })()
    : undefined;

  return {
    suite: 'EvoCU-Bench',
    version: meta.version,
    layer: meta.layer,
    generatedAt: meta.generatedAt ?? new Date().toISOString(),
    passed,
    failed,
    skipped,
    total: normalized.length,
    totalWallTimeMs: round2(normalized.reduce((acc, r) => acc + r.metrics.wallTimeMs, 0)),
    totalImages: normalized.reduce((acc, r) => acc + r.metrics.imageCount, 0),
    totalTurns: normalized.reduce((acc, r) => acc + r.metrics.turns, 0),
    totalResponseChars,
    avgResponseChars,
    totalResponseTokensEst,
    avgResponseTokensEst,
    totalFocusSteals: normalized.reduce((acc, r) => acc + (r.metrics.focusSteals ?? 0), 0),
    totalClipboardMutated: normalized.reduce((acc, r) => acc + (r.metrics.clipboardMutated ?? 0), 0),
    totalAuditLeaks: normalized.reduce((acc, r) => acc + (r.metrics.auditLeaks ?? 0), 0),
    maxHaltLatencyMs: halts.length ? Math.max(...halts) : null,
    ...(comparison ? { comparison } : {}),
    results: normalized,
  };
}
