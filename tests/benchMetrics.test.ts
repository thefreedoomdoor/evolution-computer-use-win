import assert from 'node:assert/strict';
import test from 'node:test';
import { compareBenchmarkModes, summarizeSamples } from '../src/shared/benchMetrics.ts';

test('compareBenchmarkModes aggregates recorded samples accurately without inventing missing data', () => {
  const empty = summarizeSamples('baseline-shot', []);
  assert.equal(empty.runs, 0);
  assert.equal(empty.cacheHitRatio, 0);

  const comparison = compareBenchmarkModes([
    { taskId: 't1', mode: 'baseline-shot', roundTrips: 8, totalMs: 12000, captureMs: 1600, llmMs: 9000, actionMs: 1400, promptTokens: 10000, cacheReadTokens: 3000, imageCount: 8, succeeded: true },
    { taskId: 't1', mode: 'v06-delta-batch', roundTrips: 2, totalMs: 3600, captureMs: 200, llmMs: 2400, actionMs: 1000, promptTokens: 2000, cacheReadTokens: 1600, imageCount: 0, succeeded: true },
  ]);
  assert.equal(comparison.roundTripReductionPct, 75);
  assert.equal(comparison.latencyReductionPct, 70);
  assert.equal(comparison.imageReductionPct, 100);
  assert.equal(comparison.baseline.cacheHitRatio, 0.3);
  assert.equal(comparison.candidate.cacheHitRatio, 0.8);
  assert.equal(comparison.cacheHitDelta, 0.5);
});
