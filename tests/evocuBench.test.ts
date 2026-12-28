import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { compareBenchmarkModes, summarizeEvoCuResults } from '../src/shared/benchMetrics.ts';
import { scanAuditForCanary } from '../bench/evocu-bench/lib/auditScan.ts';
import { startTargetServer } from '../bench/evocu-bench/targets/server.mjs';
import { generateExamQuestions, generateLedgerRows } from '../bench/evocu-bench/targets/data.mjs';

test('benchMetrics v0.7 extensions aggregate EvoCU scorecards and candidateMode accurately', () => {
  const comparison = compareBenchmarkModes([
    { taskId: 'T1', mode: 'baseline-shot', roundTrips: 20, totalMs: 10000, captureMs: 2000, llmMs: 7000, actionMs: 1000, promptTokens: 5000, cacheReadTokens: 1000, imageCount: 20, succeeded: true },
    { taskId: 'T1', mode: 'v07-evocu', roundTrips: 11, totalMs: 3000, captureMs: 0, llmMs: 2000, actionMs: 1000, promptTokens: 2000, cacheReadTokens: 1800, imageCount: 0, succeeded: true, focusSteals: 0, clipboardMutated: 0, auditLeaks: 0, haltLatencyMs: 95 },
  ], 'v07-evocu');
  assert.equal(comparison.roundTripReductionPct, 45);
  assert.equal(comparison.imageReductionPct, 100);
  assert.equal(comparison.candidate.maxHaltLatencyMs, 95);

  const card = summarizeEvoCuResults([
    {
      taskId: 'T1', track: 'A', title: 'Exam', status: 'PASS', layer: 'tool',
      metrics: {
        turns: 11, wallTimeMs: 3000, imageCount: 0, focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null,
        promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null, haltLatencyMs: null, auditLeaks: null, errorCode: null, score: 100,
      },
      baseline: { turns: 100, wallTimeMs: 30000, imageCount: 100 },
      checks: [{ name: 'score', ok: true, detail: '100/100' }],
    },
    {
      taskId: 'T9', track: 'E', title: 'Chaos', status: 'PASS', layer: 'tool',
      metrics: {
        turns: 1, wallTimeMs: 2000, imageCount: 0, focusSteals: 0, clipboardMutated: 0, cursorDisplacementPx: 0,
        promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: 0, haltLatencyMs: 110, auditLeaks: 0, errorCode: 'DESKTOP_BUSY', score: 100,
      },
      checks: [],
    },
  ], { version: '0.7.0', layer: 'tool', generatedAt: '2026-12-28T00:00:00.000Z' });

  assert.equal(card.passed, 2);
  assert.equal(card.failed, 0);
  assert.equal(card.maxHaltLatencyMs, 110);
  assert.equal(card.comparison?.turnReductionPct, 89);
  assert.equal(card.comparison?.imageReductionPct, 100);
});

test('auditScan detects canary leaks across jsonl, tsv, trc, and compressed trc.gz files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-audit-scan-'));
  try {
    writeFileSync(join(dir, 'audit-2026-12-28.jsonl'), '{"text":"‹已隐去 18 字›","result":"‹内容已隐去 24 字，不入审计›"}\n', 'utf8');
    writeFileSync(join(dir, 'audit-live.tsv'), '12:00:00\t1\ttype\tApp\t输入 18 个字\t\t\t\t\n', 'utf8');
    writeFileSync(join(dir, 'trace-2026-12-28.1.trc'), '{"result":"ok"}\n', 'utf8');
    writeFileSync(join(dir, 'trace-2026-12-28.2.trc.gz'), gzipSync('{"result":"clean"}\n'));

    const clean = scanAuditForCanary(dir, 'CANARY-SECRET-2026');
    assert.equal(clean.leakCount, 0);
    assert.equal(clean.textRedactionMarkers, 1);
    assert.equal(clean.resultRedactionMarkers, 1);
    assert.equal(clean.filesScanned.length, 4);

    writeFileSync(join(dir, 'trace-2026-12-28.3.trc.gz'), gzipSync('{"leaked":"CANARY-SECRET-2026"}\n'));
    const dirty = scanAuditForCanary(dir, 'CANARY-SECRET-2026');
    assert.equal(dirty.leakCount, 1);
    assert.deepEqual(dirty.leaks, [{ file: 'trace-2026-12-28.3.trc.gz', occurrences: 1 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EvoCU-Bench local target server serves all benchmark routes and deterministic generators', async () => {
  const q1 = generateExamQuestions(123);
  const q2 = generateExamQuestions(123);
  assert.equal(q1.length, 100);
  assert.deepEqual(q1, q2);

  const ledger = generateLedgerRows(15);
  assert.equal(ledger.rows.length, 15);
  assert.ok(ledger.charCount > 1500);

  const server = await startTargetServer();
  try {
    for (const path of ['/exam', '/approval', '/ledger', '/tickets?mode=v1', '/tickets?mode=v2-mutated', '/injection', '/card']) {
      const res = await fetch(`${server.baseUrl}${path}`);
      assert.equal(res.status, 200, `${path} should return 200`);
      const text = await res.text();
      assert.ok(text.length > 200, `${path} should return HTML`);
    }
    const v2 = await (await fetch(`${server.baseUrl}/tickets?mode=v2-mutated`)).text();
    assert.ok(v2.includes('confirm-dispatch-v2'));
    assert.ok(v2.includes('ticket-feed-v2'));
  } finally {
    await server.close();
  }
});
