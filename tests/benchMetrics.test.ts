import assert from 'node:assert/strict';
import test from 'node:test';
import { compareBenchmarkModes, estimateResponsePayload, summarizeEvoCuResults, summarizeSamples } from '../src/shared/benchMetrics.ts';
import type { EvoCuTaskResultInput } from '../src/shared/benchMetrics.ts';
import { formatScorecardMarkdown } from '../bench/evocu-bench/lib/report.ts';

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

test('estimateResponsePayload is a deterministic ceil(chars/4) estimator and clamps non-positive input', () => {
  assert.deepEqual(estimateResponsePayload(0), { responseChars: 0, responseTokensEst: 0 });
  assert.deepEqual(estimateResponsePayload(1), { responseChars: 1, responseTokensEst: 1 });
  assert.deepEqual(estimateResponsePayload(5), { responseChars: 5, responseTokensEst: 2 });
  assert.deepEqual(estimateResponsePayload(4000), { responseChars: 4000, responseTokensEst: 1000 });
  assert.deepEqual(estimateResponsePayload(-5), { responseChars: 0, responseTokensEst: 0 });
  assert.deepEqual(estimateResponsePayload(Number.NaN), { responseChars: 0, responseTokensEst: 0 });
});

function taskResult(overrides: Partial<EvoCuTaskResultInput> & Pick<EvoCuTaskResultInput, 'taskId' | 'title'>): EvoCuTaskResultInput {
  return {
    track: 'A',
    status: 'PASS',
    layer: 'tool',
    metrics: {
      turns: 1, wallTimeMs: 100, imageCount: 0, focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null,
      promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null, haltLatencyMs: null, auditLeaks: null, errorCode: null, score: 100,
    },
    checks: [],
    ...overrides,
  };
}

const responseFixtures: EvoCuTaskResultInput[] = [
  taskResult({ taskId: 'T1', title: 'Exam', responseChars: 100, responseTokensEst: 25, metrics: { turns: 11, wallTimeMs: 3000, imageCount: 0, focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null, promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null, haltLatencyMs: null, auditLeaks: null, errorCode: null, score: 100 } }),
  taskResult({ taskId: 'T2', title: 'Approval', responseChars: 5, metrics: { turns: 2, wallTimeMs: 500, imageCount: 0, focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null, promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null, haltLatencyMs: null, auditLeaks: null, errorCode: null, score: 100 } }),
  taskResult({ taskId: 'T3', title: 'UIA', status: 'SKIP', skipReason: 'Requires Windows desktop helper (win32.ps1)', responseChars: 0, responseTokensEst: 0, metrics: { turns: 0, wallTimeMs: 0, imageCount: 0, focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null, promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null, haltLatencyMs: null, auditLeaks: null, errorCode: null, score: null } }),
  // Legacy v0.7 fixture: no responseChars / responseTokensEst fields at all.
  taskResult({ taskId: 'T4', title: 'Canvas', metrics: { turns: 1, wallTimeMs: 100, imageCount: 2, focusSteals: 0, clipboardMutated: 0, cursorDisplacementPx: 0, promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null, haltLatencyMs: null, auditLeaks: null, errorCode: null, score: 100 } }),
];

test('summarizeEvoCuResults aggregates v0.8 response payload totals and non-SKIP averages, normalizing legacy results', () => {
  const card = summarizeEvoCuResults(responseFixtures, { version: '0.8.0', layer: 'tool', generatedAt: '2026-12-30T00:00:00.000Z' });

  assert.equal(card.passed, 3);
  assert.equal(card.failed, 0);
  assert.equal(card.skipped, 1);
  assert.equal(card.total, 4);
  // T1=100 + T2=5 + T3=0 + legacy T4=0
  assert.equal(card.totalResponseChars, 105);
  // T1=25 (explicit) + T2=ceil(5/4)=2 (derived) + T3=0 + T4=0
  assert.equal(card.totalResponseTokensEst, 27);
  // Averages are over the 3 non-SKIP tasks: 105 / 3 and 27 / 3
  assert.equal(card.avgResponseChars, 35);
  assert.equal(card.avgResponseTokensEst, 9);
  // Legacy fixture is normalized on the scorecard
  assert.equal(card.results[2]!.status, 'SKIP');
  assert.equal(card.results[2]!.responseChars, 0);
  assert.equal(card.results[2]!.responseTokensEst, 0);
  assert.equal(card.results[3]!.responseChars, 0);
  assert.equal(card.results[3]!.responseTokensEst, 0);
  assert.equal(card.results[0]!.responseChars, 100);
  assert.equal(card.results[0]!.responseTokensEst, 25);
  assert.equal(card.results[1]!.responseTokensEst, 2);

  const allSkipped = summarizeEvoCuResults([responseFixtures[2]!], { version: '0.8.0', layer: 'tool', generatedAt: '2026-12-30T00:00:00.000Z' });
  assert.equal(allSkipped.avgResponseChars, 0);
  assert.equal(allSkipped.avgResponseTokensEst, 0);
});

test('formatScorecardMarkdown renders response payload columns, totals line and summary row', () => {
  const card = summarizeEvoCuResults(responseFixtures, { version: '0.8.0', layer: 'tool', generatedAt: '2026-12-30T00:00:00.000Z' });
  const md = formatScorecardMarkdown(card);

  assert.ok(md.includes('# EvoCU-Bench v0.8.0 Scorecard (tool layer)'));
  assert.ok(md.includes('- Totals: turns=`14`, wall=`3600ms`, images=`2`, responseChars=`105`, responseTokensEst=`27`, focusSteals=`0`, clipboardMutated=`0`, auditLeaks=`0`, maxHaltLatency=`-`'));
  assert.ok(md.includes('- Response payload (non-SKIP average): responseChars=`35`, responseTokensEst=`9`'));
  assert.ok(md.includes('| Task | Track | Status | Turns | Wall (ms) | Images | 返回字符 | 估算 Tokens | Focus Steal | Clip Mut | Audit Leak | Halt (ms) | Score / Code |'));
  assert.ok(md.includes('| --- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |'));
  assert.ok(md.includes('| T1 Exam | A | **PASS** | 11 | 3000 | 0 | 100 | 25 | - | - | - | - | 100 |'));
  assert.ok(md.includes('| T2 Approval | A | **PASS** | 2 | 500 | 0 | 5 | 2 | - | - | - | - | 100 |'));
  assert.ok(md.includes('| **合计** | - | 3/4 PASS | 14 | 3600 | 2 | 105 | 27 | 0 | 0 | 0 | - | - |'));
  assert.ok(md.includes('> 返回字符 = 该题工具返回的文本负载总字符数（不含图片）；估算 Tokens = ceil(返回字符 / 4)，是确定性估算，不是真实模型 token 计数（中文实际 token 数更高）。'));
});
