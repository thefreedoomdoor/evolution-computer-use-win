// src/shared/benchMetrics.ts
// Pure metric aggregator for v0.6 A/B benchmarking (comparing full-screenshot loop vs delta/batch fast loop).
// Never invents or estimates unseen numbers: all totals come strictly from recorded samples.

export interface TaskRunSample {
  taskId: string;
  mode: 'baseline-shot' | 'v06-delta-batch';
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
}

export interface ModeSummary {
  mode: TaskRunSample['mode'];
  runs: number;
  successRate: number;
  avgRoundTrips: number;
  avgTotalMs: number;
  avgCaptureMs: number;
  avgImages: number;
  totalPromptTokens: number;
  totalCacheReadTokens: number;
  cacheHitRatio: number;
}

export interface BenchmarkComparison {
  baseline: ModeSummary;
  candidate: ModeSummary;
  roundTripReductionPct: number;
  latencyReductionPct: number;
  imageReductionPct: number;
  cacheHitDelta: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function summarizeSamples(mode: TaskRunSample['mode'], samples: readonly TaskRunSample[]): ModeSummary {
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
    };
  }
  const n = rows.length;
  const successes = rows.filter((r) => r.succeeded).length;
  const sum = (pick: (r: TaskRunSample) => number) => rows.reduce((acc, r) => acc + pick(r), 0);
  const totalPromptTokens = sum((r) => r.promptTokens);
  const totalCacheReadTokens = sum((r) => r.cacheReadTokens);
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
  };
}

function reductionPct(base: number, next: number): number {
  if (base <= 0) return 0;
  return round2(((base - next) / base) * 100);
}

export function compareBenchmarkModes(samples: readonly TaskRunSample[]): BenchmarkComparison {
  const baseline = summarizeSamples('baseline-shot', samples);
  const candidate = summarizeSamples('v06-delta-batch', samples);
  return {
    baseline,
    candidate,
    roundTripReductionPct: reductionPct(baseline.avgRoundTrips, candidate.avgRoundTrips),
    latencyReductionPct: reductionPct(baseline.avgTotalMs, candidate.avgTotalMs),
    imageReductionPct: reductionPct(baseline.avgImages, candidate.avgImages),
    cacheHitDelta: round2(candidate.cacheHitRatio - baseline.cacheHitRatio),
  };
}
