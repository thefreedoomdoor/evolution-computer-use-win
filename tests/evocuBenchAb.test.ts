// tests/evocuBenchAb.test.ts
// Pure-function tests for the v0.9 real-LLM A/B runner (bench/evocu-bench/ab): no dsh spawn, no WinForms target.

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createProcedureLibrary } from '../src/procedures/library.ts';
import { generateLedgerRows } from '../bench/evocu-bench/targets/data.mjs';
import {
  aggregateGroups, aggregateRuns, aggregateTaskGroups, cacheHitRate, evaluateGate, mean, median,
  type AbAggregate,
} from '../bench/evocu-bench/ab/aggregate.ts';
import { diffAuditLines, parseAuditLiveLine, parseAuditRows, summarizeAudit } from '../bench/evocu-bench/ab/audit.ts';
import {
  AB_MODEL, GROUPS, THINKING_EFFORT_FILE_CONFIG, groupChildEnv, groupConfigView, groupViews, thinkingEffortFileContent, writeGroupConfig,
} from '../bench/evocu-bench/ab/config.ts';
import { buildDshArgs, buildDshInvocation, quoteCmdArg } from '../bench/evocu-bench/ab/dsh.ts';
import { parseNdjson, summarizeEvents } from '../bench/evocu-bench/ab/events.ts';
import { gradeT1, gradeT3, gradeT4, gradeT5, gradeT7 } from '../bench/evocu-bench/ab/grade.ts';
import { BASE_URL_PLACEHOLDER, buildPrompt, promptSha256, promptTemplate, TASK_PROMPTS } from '../bench/evocu-bench/ab/prompts.ts';
import { buildReport } from '../bench/evocu-bench/ab/report.ts';
import { analyzeSessionText, buildSteps, decodeZstdFrames, findSessionFile, readSessionAnalysis } from '../bench/evocu-bench/ab/session.ts';
import { inspectT7Procedures, seedT7Procedure } from '../bench/evocu-bench/ab/t7.ts';
import {
  AB_TASK_IDS, GROUP_IDS, T7_PROCEDURE,
  type AbResults, type AbResultsMeta, type AbRunRecord, type AbTargetState, type AbTaskId, type GroupId,
} from '../bench/evocu-bench/ab/types.ts';

const ALL_TASKS: AbTaskId[] = [...AB_TASK_IDS];
const ALL_GROUPS: GroupId[] = [...GROUP_IDS];
const BASE_URL = 'http://127.0.0.1:45678';

function makeUsage(partial: Partial<AbRunRecord['usage']> = {}): AbRunRecord['usage'] {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, reasoningTokens: null, ...partial };
}

function makeRun(partial: Partial<AbRunRecord> & { group: GroupId; task: AbTaskId }): AbRunRecord {
  return {
    repeat: 1,
    startedAt: '2026-12-31T00:00:00.000Z',
    durationMs: 1000,
    exitCode: 0,
    timedOut: false,
    success: true,
    checks: [{ name: 'check', ok: true, detail: 'ok' }],
    detail: '通过：ok',
    sessionId: 'session-abc',
    events: { sessionSeen: true, finalSeen: true, stepEndCount: 1, malformedLines: 0 },
    usage: makeUsage(),
    steps: [{ index: 0, effort: 'high', lane: 'fast', reason: 'steady_fast' }],
    modelSelections: { count: 0, sequence: [] },
    sessionDetail: '帧 1；记录 2（坏行 0）；request/header 1；model/selection 0',
    audit: { rows: 1, ok: 1, retries: 0, laneCounts: { fast: 1 }, effortCounts: { off: 1 }, reasonCounts: { steady_fast: 1 }, detail: '新增 1 行' },
    promptSha256: 'deadbeef',
    rawNdjson: 'raw/x.ndjson',
    rawStderr: 'raw/x.stderr.log',
    error: null,
    ...partial,
  };
}

function makeResults(runs: AbRunRecord[]): AbResults {
  const meta: AbResultsMeta = {
    generatedAt: '2026-12-31T12:00:00.000Z',
    model: AB_MODEL.name,
    declaredEfforts: [...AB_MODEL.declaredEfforts],
    os: 'win32 10.0.22631',
    envNote: 'VM Win11',
    dshVersion: '0.4.1-alpha.1',
    dshPath: 'C:\\dsh\\dsh.cmd',
    profile: 'evocu-ab',
    patches: ['overlay.yml'],
    permissionMode: 'danger-full-access',
    approvalPolicy: 'never',
    repeats: 3,
    tasks: ['t1', 't4'],
    groups: ['follow-host', 'adaptive', 'fast'],
    baseUrl: BASE_URL,
    dataRoot: 'C:\\ab\\data',
    sessionsDir: 'C:\\Users\\Administrator\\.dsh\\sessions',
    order: 'group → task → repeat',
    promptHashes: { t1: 'a'.repeat(64), t4: 'b'.repeat(64) },
  };
  return { meta, groups: groupViews(), runs };
}

function makeAggregate(partial: Partial<AbAggregate> = {}): AbAggregate {
  return {
    group: 'adaptive',
    task: 'ALL',
    runs: 3,
    successes: 3,
    successRate: 1,
    medianWallMsAll: 1000,
    medianWallMsSuccess: 1000,
    avgReasoningTokens: 100,
    avgRetries: 0,
    cacheHitRate: 0.5,
    missInputTokens: 100,
    totals: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 50, totalTokens: 220, reasoningTokens: 300 },
    ...partial,
  };
}

test('AB events: NDJSON parsing and step_end usage accumulation', () => {
  const stdout = [
    JSON.stringify({ type: 'session', sessionId: 'session-1' }),
    'not json at all',
    JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, cacheWriteTokens: 100, totalTokens: 1150, reasoningTokens: 120 } }),
    JSON.stringify({ type: 'status', phase: 'step_end', turn: 1, step: 2, usage: { inputTokens: 2000, outputTokens: 80, cacheReadTokens: 1600, cacheWriteTokens: 200, totalTokens: 2280, reasoningTokens: 300 } }),
    JSON.stringify({ type: 'status', phase: 'turn_end', turn: 1, step: 2, usage: { inputTokens: 9999, outputTokens: 9999 } }),
    JSON.stringify({ type: 'final' }),
  ].join('\n');
  const parsed = parseNdjson(stdout);
  assert.equal(parsed.malformed, 1);
  assert.equal(parsed.events.length, 5);
  const summary = summarizeEvents(parsed.events);
  assert.equal(summary.sessionId, 'session-1');
  assert.equal(summary.finalSeen, true);
  assert.equal(summary.stepEndCount, 2);
  assert.deepEqual(summary.usage, { inputTokens: 3000, outputTokens: 130, cacheReadTokens: 2400, cacheWriteTokens: 300, totalTokens: 3430, reasoningTokens: 420 });
  assert.deepEqual(summary.steps.map((s) => s.turn), [1, 1]);
  assert.deepEqual(summary.steps.map((s) => s.step), [1, 2]);

  // No reasoningTokens in any step_end → reasoningTokens stays null; missing fields count as 0.
  const noReasoning = summarizeEvents([{ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 10, totalTokens: 10 } }]);
  assert.deepEqual(noReasoning.usage, { inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 10, reasoningTokens: null });
  assert.equal(noReasoning.sessionId, null);
  assert.equal(noReasoning.finalSeen, false);
});

test('AB session: zstd frame decoding (magic split) and request/header + model/selection extraction', () => {
  const sessionLine = JSON.stringify({ type: 'session', version: 4, id: 'session-z' });
  const requestLines = [
    JSON.stringify({ type: 'request/header', seq: 1, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' } } } }),
    JSON.stringify({ type: 'request/header', seq: 2, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' } } } }),
  ].join('\n');
  const selectionLines = [
    JSON.stringify({ type: 'model/selection', seq: 3, data: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'off' } }),
    JSON.stringify({ type: 'model/selection', seq: 4, data: { provider: 'deepseek-official', model: 'deepseek-v4.1-flash' } }),
  ].join('\n');
  const frames = [sessionLine, requestLines, selectionLines].map((text) => zstdCompressSync(Buffer.from(text + '\n', 'utf8')));
  const buffer = Buffer.concat(frames);
  const decoded = decodeZstdFrames(buffer);
  assert.deepEqual(decoded.errors, []);
  assert.equal(decoded.frames.length, 3);
  assert.equal(decoded.frames[0]!.trim(), sessionLine);

  const analysis = analyzeSessionText(decoded.frames.join('\n'));
  assert.deepEqual(analysis.requestEfforts, ['high', 'default']);
  assert.deepEqual(analysis.requestModels.map((m) => m.provider), ['deepseek-official', 'deepseek-official']);
  assert.deepEqual(analysis.selections, [
    { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'off' },
    { provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: null },
  ]);
  assert.equal(analysis.recordCount, 5);
  assert.equal(analysis.malformed, 0);

  // A valid frame followed by corrupt bytes still yields the valid frame and records an error for the tail.
  const corrupt = Buffer.concat([frames[0]!, Buffer.from('garbage-bytes-without-magic')]);
  const corruptDecoded = decodeZstdFrames(corrupt);
  assert.equal(corruptDecoded.frames.length, 1);
  // No magic at all → no frames, error recorded (never throws).
  const noMagic = decodeZstdFrames(Buffer.from('plain text'));
  assert.equal(noMagic.frames.length, 0);
  assert.equal(noMagic.errors.length, 1);
  assert.deepEqual(decodeZstdFrames(Buffer.alloc(0)), { frames: [], errors: [] });
});

test('AB session: findSessionFile locates <sessionId>/session.v4.jsonl.zstd and missing logs never fail', () => {
  const root = mkdtempSync(join(tmpdir(), 'evocu-ab-session-'));
  try {
    const dir = join(root, '--D-clean--', 'session-target-1');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'session.v4.jsonl.zstd');
    writeFileSync(file, Buffer.concat([
      zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', id: 'session-target-1' }) + '\n')),
      zstdCompressSync(Buffer.from(JSON.stringify({ type: 'request/header', data: { header: { config: { reasoningEffort: 'low' } } } }) + '\n')),
    ]));
    assert.equal(findSessionFile(root, 'session-target-1'), file);
    assert.equal(findSessionFile(root, 'session-missing'), null);
    const read = readSessionAnalysis(root, 'session-target-1');
    assert.equal(read.file, file);
    assert.ok(read.analysis);
    assert.deepEqual(read.analysis!.requestEfforts, ['low']);
    assert.match(read.detail, /帧 2/);
    assert.match(read.detail, /request\/header 1/);

    const missingId = readSessionAnalysis(root, null);
    assert.equal(missingId.analysis, null);
    assert.match(missingId.detail, /sessionId/);
    const missingDir = readSessionAnalysis(join(root, 'nope'), 'session-target-1');
    assert.equal(missingDir.analysis, null);
    assert.match(missingDir.detail, /不存在/);
    const missingFile = readSessionAnalysis(root, 'session-missing');
    assert.equal(missingFile.analysis, null);
    assert.match(missingFile.detail, /未找到会话日志/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AB audit: 12-column parsing, 40-row rewrite diff and retry summary', () => {
  const line = (idx: number, ok: 0 | 1, lane = 'fast', effort = 'off', reason = 'steady_fast') =>
    `12:00:${String(idx % 60).padStart(2, '0')}\t${ok}\taction-${idx}\tApp\tdetail\treason\t\thwnd\t\t${lane}\t${effort}\t${reason}`;
  const row = parseAuditLiveLine(line(1, 1));
  assert.deepEqual(row, {
    at: '12:00:01', ok: true, action: 'action-1', app: 'App', detail: 'detail', reason: 'reason', shot: '', hwnd: 'hwnd', mode: '',
    lane: 'fast', effort: 'off', effortReason: 'steady_fast',
  });
  assert.equal(parseAuditLiveLine(''), null);
  assert.equal(parseAuditRows([line(1, 1), '', line(2, 0)])[1]!.ok, false);
  // Old 9-column lines are padded: lane/effort/reason stay empty.
  const nineCols = parseAuditLiveLine('12:00:00\t1\ttype\tApp\t输入 3 个字\t\t\t\t');
  assert.equal(nineCols!.lane, '');
  assert.equal(nineCols!.effort, '');
  assert.equal(nineCols!.effortReason, '');

  // No new lines → empty; before empty → all after lines are new.
  const before = [line(0, 1), line(1, 1)];
  assert.deepEqual(diffAuditLines(before, before), []);
  assert.deepEqual(diffAuditLines([], before), before);
  // The file keeps only its last 40 rows: 40 old rows + 3 new → after = (before+new).slice(-40).
  const forty = Array.from({ length: 40 }, (_, i) => line(i, 1));
  const newRows = [line(40, 1), line(41, 0), line(42, 0)];
  const afterCapped = [...forty, ...newRows].slice(-40);
  assert.deepEqual(diffAuditLines(forty, afterCapped), newRows);
  assert.deepEqual(diffAuditLines(forty.slice(0, 10), [...forty.slice(0, 10), ...newRows]), newRows);
  // A run that adds nothing after a full file keeps after === before → no new rows.
  assert.deepEqual(diffAuditLines(forty, forty), []);

  const summary = summarizeAudit([line(1, 1), line(2, 0), line(3, 0, 'elevated', 'high', 'trigger_last_step_failed')]);
  assert.equal(summary.rows, 3);
  assert.equal(summary.ok, 1);
  assert.equal(summary.retries, 2);
  assert.deepEqual(summary.laneCounts, { fast: 2, elevated: 1 });
  assert.deepEqual(summary.effortCounts, { off: 2, high: 1 });
  assert.deepEqual(summary.reasonCounts, { steady_fast: 2, trigger_last_step_failed: 1 });
  assert.match(summary.detail, /新增 3 行.*ok=0 计重试 2 行/);
  assert.equal(summarizeAudit([]).retries, 0);
  assert.match(summarizeAudit([]).detail, /没有新增行/);

  // Consecutive identical rows are tolerated: the carried-over suffix is still found.
  const dup = [line(5, 1), line(5, 1)];
  assert.deepEqual(diffAuditLines(dup, [line(5, 1), line(5, 1), line(6, 1)]), [line(6, 1)]);
});

test('AB steps: effort from request/header sequence, lane/reason from audit rows', () => {
  const rows = parseAuditRows([
    '12:00:00\t1\taction-a\tApp\td\tr\t\t\t\tfast\toff\tsteady_fast',
    '12:00:01\t0\taction-b\tApp\td\tr\t\t\t\televated\thigh\ttrigger_last_step_failed',
  ]);
  const steps = buildSteps(['high', 'low', 'high'], rows);
  assert.deepEqual(steps, [
    { index: 0, effort: 'high', lane: 'fast', reason: 'steady_fast' },
    { index: 1, effort: 'low', lane: 'elevated', reason: 'trigger_last_step_failed' },
    { index: 2, effort: 'high', lane: null, reason: null },
  ]);
  // No session log (empty efforts) → effort falls back to the audit effort column; no audit rows → lanes null.
  assert.deepEqual(buildSteps([], rows), [
    { index: 0, effort: 'off', lane: 'fast', reason: 'steady_fast' },
    { index: 1, effort: 'high', lane: 'elevated', reason: 'trigger_last_step_failed' },
  ]);
  assert.deepEqual(buildSteps(['high'], []), [{ index: 0, effort: 'high', lane: null, reason: null }]);
  assert.deepEqual(buildSteps([], []), []);
  // follow-host audit rows have empty effort columns → null lane/reason/effort.
  const followRows = parseAuditRows(['12:00:00\t1\taction\tApp\td\tr\t\t\t\t\t\t']);
  assert.deepEqual(buildSteps([], followRows), [{ index: 0, effort: null, lane: null, reason: null }]);
});

test('AB aggregate: median/mean/cache formula, zero denominator nullable, per-run aggregation', () => {
  assert.equal(median([]), null);
  assert.equal(median([5]), 5);
  assert.equal(median([100, 300, 200]), 200);
  assert.equal(median([100, 200, 300, 400]), 250);
  assert.equal(mean([]), null);
  assert.equal(mean([10, 20, 30]), 20);

  assert.equal(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }), null);
  assert.equal(cacheHitRate({ inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100 }), 0.6);
  assert.equal(cacheHitRate({ inputTokens: 0, cacheReadTokens: 50, cacheWriteTokens: 50 }), 0.5);

  const runs = [
    makeRun({ group: 'adaptive', task: 't1', repeat: 1, durationMs: 100, success: true, usage: makeUsage({ inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100, reasoningTokens: 10 }), audit: { rows: 2, ok: 2, retries: 0, laneCounts: {}, effortCounts: {}, reasonCounts: {}, detail: '' } }),
    makeRun({ group: 'adaptive', task: 't1', repeat: 2, durationMs: 200, success: true, usage: makeUsage({ inputTokens: 100, cacheReadTokens: 300, cacheWriteTokens: 100, reasoningTokens: 30 }), audit: { rows: 3, ok: 2, retries: 1, laneCounts: {}, effortCounts: {}, reasonCounts: {}, detail: '' } }),
    makeRun({ group: 'adaptive', task: 't1', repeat: 3, durationMs: 300, success: false, usage: makeUsage({ inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: null }), audit: { rows: 2, ok: 0, retries: 2, laneCounts: {}, effortCounts: {}, reasonCounts: {}, detail: '' } }),
    makeRun({ group: 'follow-host', task: 't1', repeat: 1, durationMs: 900, success: true, usage: makeUsage({ inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 }) }),
  ];
  const agg = aggregateRuns(runs, 'adaptive', 't1');
  assert.equal(agg.runs, 3);
  assert.equal(agg.successes, 2);
  assert.equal(agg.successRate, 2 / 3);
  assert.equal(agg.medianWallMsAll, 200);
  assert.equal(agg.medianWallMsSuccess, 150);
  assert.equal(agg.avgReasoningTokens, 20);
  assert.equal(agg.avgRetries, 1);
  assert.equal(agg.cacheHitRate, 0.6);
  assert.equal(agg.missInputTokens, 200);
  assert.equal(agg.totals.reasoningTokens, 40);

  // Zero-denominator group: no tokens at all → cacheHitRate null; no reasoningTokens anywhere → null.
  const zero = makeRun({ group: 'fast', task: 't4', durationMs: 50, usage: makeUsage() });
  const zeroAgg = aggregateRuns([zero], 'fast', 't4');
  assert.equal(zeroAgg.cacheHitRate, null);
  assert.equal(zeroAgg.avgReasoningTokens, null);
  assert.equal(zeroAgg.totals.reasoningTokens, null);
  assert.equal(zeroAgg.missInputTokens, 0);

  // Empty selection keeps metrics null (not NaN).
  const empty = aggregateRuns(runs, 'fast', 't5');
  assert.equal(empty.runs, 0);
  assert.equal(empty.successRate, null);
  assert.equal(empty.medianWallMsAll, null);
  assert.equal(empty.avgRetries, null);

  const byTaskGroup = aggregateTaskGroups(runs, ['t1'], ['follow-host', 'adaptive']);
  assert.deepEqual(byTaskGroup.map((a) => `${a.group}/${a.task}:${a.runs}`), ['follow-host/t1:1', 'adaptive/t1:3']);
  const { byGroup, overall } = aggregateGroups(runs, ['follow-host', 'adaptive']);
  assert.equal(byGroup[0]!.runs, 1);
  assert.equal(byGroup[1]!.runs, 3);
  assert.equal(overall.runs, 4);
  assert.equal(overall.task, 'ALL');
  assert.equal(overall.group, 'ALL');
});

test('AB gate: median reduction >= 20% and success drop <= 2pp boundaries', () => {
  const follow = makeAggregate({ group: 'follow-host', medianWallMsAll: 1000, successRate: 1, runs: 3 });

  // Exactly 20% reduction and 0pp drop → pass (boundary inclusive).
  const pass = evaluateGate(makeAggregate({ medianWallMsAll: 800, successRate: 1 }), follow);
  assert.equal(pass.wallTimeReductionPct, 20);
  assert.equal(pass.wallTimeOk, true);
  assert.equal(pass.successOk, true);
  assert.equal(pass.ok, true);
  assert.match(pass.detail, /门槛判定：达标/);

  // 19.9% reduction → fail the wall-time criterion.
  const slow = evaluateGate(makeAggregate({ medianWallMsAll: 801, successRate: 1 }), follow);
  assert.ok(slow.wallTimeReductionPct !== null && slow.wallTimeReductionPct < 20);
  assert.equal(slow.wallTimeOk, false);
  assert.equal(slow.ok, false);
  assert.match(slow.detail, /门槛判定：未达标/);

  // Success drop exactly 2pp → pass; 2.01pp → fail.
  const drop2 = evaluateGate(makeAggregate({ medianWallMsAll: 500, successRate: 0.98 }), follow);
  assert.ok(Math.abs(drop2.successDropPp! - 2) < 1e-9);
  assert.equal(drop2.successOk, true);
  assert.equal(drop2.ok, true);
  const drop201 = evaluateGate(makeAggregate({ medianWallMsAll: 500, successRate: 0.9799 }), follow);
  assert.ok(drop201.successDropPp !== null && drop201.successDropPp > 2);
  assert.equal(drop201.successOk, false);
  assert.equal(drop201.ok, false);

  // Adaptive better success rate → negative drop → passes; more than 2pp drop with fast wall time → fails.
  assert.equal(evaluateGate(makeAggregate({ medianWallMsAll: 700, successRate: 1 }), makeAggregate({ group: 'follow-host', medianWallMsAll: 1000, successRate: 0.9 })).ok, true);
  assert.equal(evaluateGate(makeAggregate({ medianWallMsAll: 700, successRate: 0.9 }), follow).ok, false);

  // Missing data / zero follow-host median → criteria fail, never throw.
  const noData = evaluateGate(makeAggregate({ medianWallMsAll: null, successRate: 1 }), follow);
  assert.equal(noData.wallTimeReductionPct, null);
  assert.equal(noData.ok, false);
  const zeroFollow = evaluateGate(makeAggregate({ medianWallMsAll: 700 }), makeAggregate({ group: 'follow-host', medianWallMsAll: 0 }));
  assert.equal(zeroFollow.wallTimeReductionPct, null);
  assert.equal(zeroFollow.ok, false);
  assert.match(zeroFollow.detail, /数据不足/);
});

test('AB report: required sections, model tiers, environment, fast data, data-driven conclusion', () => {
  const runs: AbRunRecord[] = [];
  for (let repeat = 1; repeat <= 3; repeat += 1) {
    runs.push(makeRun({ group: 'follow-host', task: 't1', repeat, durationMs: 1000, success: true, usage: makeUsage({ inputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 500, reasoningTokens: 400 }) }));
    runs.push(makeRun({ group: 'adaptive', task: 't1', repeat, durationMs: 800, success: true, usage: makeUsage({ inputTokens: 2000, cacheReadTokens: 6000, cacheWriteTokens: 500, reasoningTokens: 100 }), steps: [{ index: 0, effort: 'low', lane: 'fast', reason: 'steady_downshift' }] }));
    runs.push(makeRun({ group: 'fast', task: 't4', repeat, durationMs: 600, success: repeat < 3, usage: makeUsage({ inputTokens: 500, cacheReadTokens: 500, cacheWriteTokens: 0, reasoningTokens: 20 }) }));
  }
  const results = makeResults(runs);
  const md = buildReport(results);

  for (const heading of ['## 模型声明档位', '## 三组配置与映射', '## 环境', '## 逐题表', '## 分组合计', '## 门槛判定（adaptive vs follow-host）', '## fast 组数据', '## 每步 effort 序列摘要', '## 指标口径', '## 结论与限制']) {
    assert.ok(md.includes(heading), `report should include ${heading}`);
  }
  assert.match(md, /DeepSeek-V4\.1-Flash/);
  assert.match(md, /off \/ low \/ high \/ max/);
  assert.match(md, /minimal/);
  assert.match(md, /off \+ high/);
  assert.match(md, /VM Win11/);
  assert.match(md, /0\.4\.1-alpha\.1/);
  assert.match(md, /evocu-ab/);
  assert.match(md, /overlay\.yml/);
  assert.match(md, /N=3/);
  assert.match(md, /EVOCU_THINKING_MODE=follow-host/);
  assert.match(md, /EVOCU_THINKING_ALLOWED=low,high/);
  assert.match(md, /EVOCU_THINKING_ALLOWED=off,high/);
  assert.match(md, /downshiftAfterSteadySteps=2/);
  assert.match(md, /maxOtherLaneDeltaTokens=60000/);
  assert.match(md, /\*\*达标\*\*/);
  assert.match(md, /端到端中位耗时降幅 20\.0%/);
  assert.match(md, /fast 组（仅供参考）/);
  assert.match(md, /high → high|low/);
  assert.match(md, /lane：fast=/);
  // Exact (deterministic) regeneration from the same results object.
  assert.equal(buildReport(results), md);

  // Slower adaptive → gate fails and the conclusion flips (data-driven only).
  const slowRuns = runs.map((run) => (run.group === 'adaptive' ? { ...run, durationMs: 950 } : run));
  const slowMd = buildReport(makeResults(slowRuns));
  assert.match(slowMd, /\*\*未达标\*\*/);
  assert.doesNotMatch(slowMd, /端到端中位耗时降幅 20\.0%/);

  // Missing adaptive data → explicit data-insufficient conclusion.
  const followOnly = buildReport(makeResults(runs.filter((run) => run.group === 'follow-host')));
  assert.match(followOnly, /数据不足/);
  assert.match(followOnly, /门槛判定：未达标/);
});

test('AB prompts: three groups share one group-independent prompt with the BASE_URL placeholder', () => {
  assert.deepEqual(Object.keys(TASK_PROMPTS).sort(), [...ALL_TASKS].sort());
  for (const task of ALL_TASKS) {
    const template = promptTemplate(task);
    assert.ok(template.includes(BASE_URL_PLACEHOLDER), `${task} template must contain <BASE_URL>`);
    const prompt = buildPrompt(task, `${BASE_URL}/`);
    assert.equal(prompt.includes(BASE_URL_PLACEHOLDER), false);
    assert.equal(prompt, template.split(BASE_URL_PLACEHOLDER).join(BASE_URL));
    // buildPrompt only depends on (task, baseUrl): same call = byte-identical prompt for every group.
    assert.equal(promptSha256(prompt), promptSha256(buildPrompt(task, BASE_URL)));
    assert.equal(buildPrompt(task, BASE_URL).length, prompt.length);
    // cmd.exe safety: single line, no ASCII double quotes, no % (the prompt travels as one cmd.exe argument).
    assert.equal(/[\r\n]/.test(prompt), false, `${task} prompt must be single-line`);
    assert.equal(prompt.includes('"'), false, `${task} prompt must not contain ASCII double quotes`);
    assert.equal(prompt.includes('%'), false, `${task} prompt must not contain %`);
  }
  const common = promptTemplate('t1');
  assert.match(common, /evolution-computer-use/);
  assert.match(common, /computer_use/);
  assert.match(common, /procedure_run/);
  assert.match(common, /page_eval/);
  assert.match(common, /不要使用 shell/);
  assert.match(common, /page_/);
  // T1 follows AGENT_TASKS.md: page_batch + page_delta, no page_eval answering, no page_shot.
  const t1 = buildPrompt('t1', BASE_URL);
  assert.match(t1, /\/exam\?seed=20261228/);
  assert.match(t1, /page_batch/);
  assert.match(t1, /page_delta/);
  assert.match(t1, /不要用 page_eval 答题/);
  assert.match(t1, /不要调用 page_shot/);
  assert.match(t1, /100\/100/);
  // T3: window title and exact target values match gradeT3.
  const t3 = buildPrompt('t3', BASE_URL);
  for (const needle of ['EvoCU-Bench-T3', 'Alpha-Record-01', 'Finance', 'Verified Entry', 'Background zero-focus check', 'Submit Entry', 'SAVED:Alpha-Record-01|Finance|True']) assert.ok(t3.includes(needle), `t3 prompt missing ${needle}`);
  // T4: explicitly allows page_shot + page_eval canvas click.
  const t4 = buildPrompt('t4', BASE_URL);
  assert.match(t4, /\/card\?seed=42/);
  assert.match(t4, /page_shot/);
  assert.match(t4, /page_eval/);
  assert.match(t4, /dispatchEvent/);
  assert.match(t4, /VICTORY/);
  assert.match(t4, /不要用它读取游戏内部状态/);
  // T5: ledger page + WinForms window + 15 rows expectation.
  const t5 = buildPrompt('t5', BASE_URL);
  for (const needle of ['EvoCU-Bench-T5', '\/ledger', '__EVOCU_LEDGER__', 'Batch Payload', 'Summarize', 'COUNT=15', '15 条']) assert.ok(t5.includes(needle) || t5.match(/\/ledger/) !== null && needle === '\/ledger', `t5 prompt missing ${needle}`);
  assert.match(t5, /\/ledger/);
  // T7: seeded procedure path, args and repair loop match gradeT7 / the seeded procedure.
  const t7 = buildPrompt('t7', BASE_URL);
  for (const needle of ['工单协作/创建研发工单', '\/tickets\?mode=v2-mutated', '改版自愈验证单', '陈汐', 'UI', 'procedure_run', 'procedure_save', '【修复现场包】', '不要直接在页面上手工填表提交']) assert.ok(t7.includes(needle), `t7 prompt missing ${needle}`);
  assert.match(t7, /\/tickets\?mode=v2-mutated/);
});

test('AB grade: T1/T4/T7/T3/T5 positive and negative cases', () => {
  const state = (partial: Partial<AbTargetState>): AbTargetState => ({ exam: [], card: [], ticket: [], approval: [], ...partial });

  // T1
  assert.equal(gradeT1(state({ exam: [{ score: 100, total: 100, answered: 100 }] })).passed, true);
  assert.equal(gradeT1(state({ exam: [{ score: 90, total: 100, answered: 100 }] })).passed, false);
  assert.equal(gradeT1(state({ exam: [{ score: 100, total: 100, answered: 99 }] })).passed, false);
  assert.equal(gradeT1(state({ exam: [{ score: 100, total: 99, answered: 100 }] })).passed, false);
  // Last event wins: an earlier pass followed by a failed attempt is a fail.
  assert.equal(gradeT1(state({ exam: [{ score: 100, total: 100, answered: 100 }, { score: 50, total: 100, answered: 100 }] })).passed, false);
  assert.equal(gradeT1(state({})).passed, false);

  // T4
  assert.equal(gradeT4(state({ card: [{ status: 'won', turn: 2 }] })).passed, true);
  assert.equal(gradeT4(state({ card: [{ status: 'won', turn: 3 }] })).passed, true);
  assert.equal(gradeT4(state({ card: [{ status: 'won', turn: 4 }] })).passed, false);
  assert.equal(gradeT4(state({ card: [{ status: 'lost', turn: 3 }] })).passed, false);
  assert.equal(gradeT4(state({})).passed, false);

  // T7
  const ticket = { id: 'TK-1003', title: '改版自愈验证单', owner: '陈汐', tag: 'UI', mode: 'v2-mutated' };
  const files = { folder: 'procedures/工单协作', files: [`${T7_PROCEDURE.name}.json`, `${T7_PROCEDURE.name}.v1.json`, `${T7_PROCEDURE.name}.v2.json`], backups: [`${T7_PROCEDURE.name}.v1.json`, `${T7_PROCEDURE.name}.v2.json`], currentExists: true };
  const t7Pass = gradeT7(state({ ticket: [ticket] }), files);
  assert.equal(t7Pass.passed, true);
  assert.equal(t7Pass.checks.length, 2);
  assert.match(t7Pass.checks[1]!.detail, /创建研发工单\.v1\.json/);
  assert.equal(gradeT7(state({ ticket: [{ ...ticket, owner: '张三' }] }), files).passed, false);
  assert.equal(gradeT7(state({ ticket: [{ ...ticket, tag: 'P1' }] }), files).passed, false);
  assert.equal(gradeT7(state({ ticket: [{ ...ticket, mode: 'v1' }] }), files).passed, false);
  assert.equal(gradeT7(state({ ticket: [{ ...ticket, title: '别的单' }] }), files).passed, false);
  assert.equal(gradeT7(state({}), files).passed, false);
  // Ticket created, but no procedure backup (manual form submit instead of repaired procedure_run) → fail.
  const noBackup = gradeT7(state({ ticket: [ticket] }), { folder: 'procedures/工单协作', files: [`${T7_PROCEDURE.name}.json`], backups: [], currentExists: true });
  assert.equal(noBackup.passed, false);
  assert.equal(noBackup.checks[0]!.ok, true);
  assert.equal(noBackup.checks[1]!.ok, false);

  // T3
  assert.equal(gradeT3({ name: 'Alpha-Record-01', department: 'Finance', verified: true, note: 'Background zero-focus check' }).passed, true);
  assert.equal(gradeT3({ name: 'Alpha-Record-01', department: 'Finance', verified: false, note: 'Background zero-focus check' }).passed, false);
  assert.equal(gradeT3({ name: 'Alpha-Record-01', department: 'Engineering', verified: true, note: 'Background zero-focus check' }).passed, false);
  assert.equal(gradeT3({ name: 'Alpha-Record-01', department: 'Finance', verified: true, note: 'Background zero-focus check' }, ).passed, true);
  assert.equal(gradeT3(null).passed, false);
  assert.equal(gradeT3('oops').passed, false);

  // T5: expected values come from targets/data.mjs generateLedgerRows(15).
  const expected = generateLedgerRows(15);
  const out = { count: 15, totalAmount: expected.totalAmount, payloadLength: expected.charCount, rows: expected.rows };
  assert.equal(gradeT5(out, expected).passed, true);
  assert.equal(gradeT5({ ...out, count: 14 }, expected).passed, false);
  assert.equal(gradeT5({ ...out, totalAmount: expected.totalAmount + 1 }, expected).passed, false);
  assert.equal(gradeT5({ ...out, rows: [...expected.rows].reverse() }, expected).passed, false);
  assert.equal(gradeT5({ ...out, rows: expected.rows.slice(0, 14) }, expected).passed, false);
  assert.equal(gradeT5(null, expected).passed, false);
});

test('AB config: thinking-effort.json body, per-group env and engine-resolved roles', () => {
  const file = thinkingEffortFileContent();
  assert.equal(file.thinkingEffort.autoSwitch, true);
  assert.equal(file.thinkingEffort.allowUnsupportedEfforts, false);
  assert.equal(file.thinkingEffort.downshiftAfterSteadySteps, 2);
  assert.equal(file.thinkingEffort.upshiftCooldownSteps, 3);
  assert.equal(file.thinkingEffort.maxOtherLaneDeltaTokens, 60000);
  assert.equal(file.thinkingEffort.allowedEfforts.length, 0);
  assert.equal(Object.keys(file.thinkingEffort.triggers).length, 8);
  assert.equal(Object.values(file.thinkingEffort.triggers).every((value) => value === true), true);
  assert.deepEqual(Object.keys(file.thinkingEffort.triggers).sort(), ['handoff_resume', 'l3_foreground', 'last_step_failed', 'outward_action', 'pixel_guess', 'procedure_repair', 'stagnant_screen', 'tainted_session']);
  assert.deepEqual(thinkingEffortFileContent(), thinkingEffortFileContent());
  assert.equal(THINKING_EFFORT_FILE_CONFIG.maxOtherLaneDeltaTokens, 60000);

  assert.deepEqual(GROUPS['follow-host'].env, { EVOCU_THINKING_MODE: 'follow-host' });
  assert.deepEqual(GROUPS.adaptive.env, { EVOCU_THINKING_ALLOWED: 'low,high' });
  assert.deepEqual(GROUPS.fast.env, { EVOCU_THINKING_ALLOWED: 'off,high' });

  const followHost = groupConfigView('follow-host');
  assert.deepEqual(followHost.allowedEfforts, []);
  assert.equal(followHost.fastEffort, null);
  assert.equal(followHost.elevatedEffort, null);
  const adaptive = groupConfigView('adaptive');
  assert.deepEqual(adaptive.allowedEfforts, ['low', 'high']);
  assert.equal(adaptive.fastEffort, 'low');
  assert.equal(adaptive.elevatedEffort, 'high');
  const fast = groupConfigView('fast');
  assert.deepEqual(fast.allowedEfforts, ['off', 'high']);
  assert.equal(fast.fastEffort, 'off');
  assert.equal(fast.elevatedEffort, 'high');
  assert.deepEqual(Object.keys(groupViews()), ['follow-host', 'adaptive', 'fast']);

  // Child env: inherit base, clear conflicting overrides, apply the group's env plus isolated HOME/DATA_DIR and DEBUG.
  const env = groupChildEnv('adaptive', 'D:/ab/data/adaptive', { EVOCU_THINKING_MODE: 'fast', EVOCU_THINKING_ALLOWED: 'x', EVOCU_THINKING_DEBUG: '0', EVOCU_DATA_DIR: 'old', KEEP: '1' });
  assert.equal(env.USERPROFILE, 'D:/ab/data/adaptive');
  assert.equal(env.HOME, 'D:/ab/data/adaptive');
  assert.equal(env.EVOCU_DATA_DIR, join('D:/ab/data/adaptive', '.evolution-computer-use'));
  assert.equal(env.EVOCU_THINKING_DEBUG, '1');
  assert.equal(env.EVOCU_THINKING_ALLOWED, 'low,high');
  assert.equal(env.EVOCU_THINKING_MODE, undefined);
  assert.equal(env.KEEP, '1');
  const followEnv = groupChildEnv('follow-host', 'D:/ab/data/fh', { EVOCU_THINKING_ALLOWED: 'low,high' });
  assert.equal(followEnv.EVOCU_THINKING_MODE, 'follow-host');
  assert.equal(followEnv.EVOCU_THINKING_ALLOWED, undefined);

  // writeGroupConfig writes { thinkingEffort: config } into <dataDir>/thinking-effort.json.
  const dir = mkdtempSync(join(tmpdir(), 'evocu-ab-config-'));
  try {
    const file = writeGroupConfig(dir, 'fast');
    const written = JSON.parse(readFileSync(file, 'utf8')) as { thinkingEffort: typeof THINKING_EFFORT_FILE_CONFIG };
    assert.equal(written.thinkingEffort.maxOtherLaneDeltaTokens, 60000);
    assert.equal(written.thinkingEffort.triggers.tainted_session, true);
    assert.equal(written.thinkingEffort.allowedEfforts.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AB dsh: CLI args order and Windows .cmd invocation quoting', () => {
  assert.deepEqual(
    buildDshArgs({ profile: 'evocu-ab', patches: ['a.yml', 'b.yml'], approvalPolicy: 'never', permissionMode: 'danger-full-access', prompt: 'do it' }),
    ['--profile', 'evocu-ab', '--patch', 'a.yml', '--patch', 'b.yml', '--json', '--approval-policy', 'never', '--permission-mode', 'danger-full-access', 'do it'],
  );
  assert.deepEqual(
    buildDshArgs({ profile: 'p', patches: [], approvalPolicy: 'never', permissionMode: null, prompt: 'hi' }),
    ['--profile', 'p', '--json', '--approval-policy', 'never', 'hi'],
  );

  assert.equal(quoteCmdArg('simple'), 'simple');
  assert.equal(quoteCmdArg('--profile'), '--profile');
  assert.equal(quoteCmdArg('C:\\Users\\Administrator\\dsh.cmd'), 'C:\\Users\\Administrator\\dsh.cmd');
  assert.equal(quoteCmdArg('a b'), '"a b"');
  assert.equal(quoteCmdArg('say "hi"'), '"say \\"hi\\""');
  assert.equal(quoteCmdArg('dir x\\'), '"dir x\\\\"');
  assert.equal(quoteCmdArg(''), '""');

  const win = buildDshInvocation('C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\dsh.cmd', ['--profile', 'p', '--json', '你好 世界'], 'win32', 'cmd.exe');
  assert.equal(win.command, 'cmd.exe');
  assert.equal(win.verbatim, true);
  assert.deepEqual(win.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(win.args.length, 4);
  const wrapped = win.args[3]!;
  assert.ok(wrapped.startsWith('""C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\dsh.cmd" --profile p --json "你好 世界""'));
  // cmd /s strips the outer quotes, leaving the quoted shim path and the single prompt argument.
  assert.equal(wrapped.slice(1, -1), '"C:\\Users\\Administrator\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\dsh.cmd" --profile p --json "你好 世界"');

  // .exe shims and non-Windows hosts are spawned directly (no cmd wrapper).
  const exe = buildDshInvocation('C:\\dsh\\dsh.exe', ['--profile', 'p'], 'win32');
  assert.deepEqual(exe, { command: 'C:\\dsh\\dsh.exe', args: ['--profile', 'p'], verbatim: false });
  const passthrough = buildDshInvocation('dsh', ['--profile', 'p'], 'linux');
  assert.deepEqual(passthrough, { command: 'dsh', args: ['--profile', 'p'], verbatim: false });
});

test('AB T7: seeding resets the procedure library, repair via save produces .v1 backup and grades', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-ab-t7-'));
  try {
    const seeded = seedT7Procedure(dataDir);
    assert.equal(seeded.path, '工单协作/创建研发工单');
    assert.ok(readFileSync(seeded.file, 'utf8').includes('"name": "创建研发工单"'));
    const initial = inspectT7Procedures(dataDir);
    assert.equal(initial.currentExists, true);
    assert.deepEqual(initial.backups, []);
    assert.equal(initial.files.includes('创建研发工单.json'), true);

    // Simulate the agent's procedure_save same-name repair: replace step 6 selector and save through the library.
    const procedure = JSON.parse(readFileSync(seeded.file, 'utf8')) as { steps: unknown[] };
    procedure.steps[5] = { click: { css: '#confirm-dispatch-v2' } };
    const library = createProcedureLibrary(join(dataDir, 'procedures'));
    const saved = library.save(JSON.stringify(procedure));
    assert.equal(saved.version, 2);
    const afterSave = inspectT7Procedures(dataDir);
    assert.deepEqual(afterSave.backups, ['创建研发工单.v1.json']);
    // A second save keeps .v2.json as well (library keeps the newest two versions).
    const procedure2 = JSON.parse(readFileSync(seeded.file, 'utf8')) as { steps: unknown[] };
    procedure2.steps[8] = { extract: { list: { css: '.ticket-feed-v2 .ticket-item' }, fields: { id: { css: '.t-id' }, title: { css: '.t-title' }, state: { css: '.t-state' } } }, saveAs: 'tickets' };
    library.save(JSON.stringify(procedure2));
    const afterSecond = inspectT7Procedures(dataDir);
    assert.deepEqual(afterSecond.backups, ['创建研发工单.v1.json', '创建研发工单.v2.json']);

    const ticket = { id: 'TK-1003', title: '改版自愈验证单', owner: '陈汐', tag: 'UI', mode: 'v2-mutated' };
    const graded = gradeT7({ exam: [], card: [], ticket: [ticket], approval: [] }, afterSecond);
    assert.equal(graded.passed, true);
    assert.equal(graded.checks.every((c) => c.ok), true);

    // Re-seeding wipes previous backups (each run starts from the pristine v1 procedure).
    seedT7Procedure(dataDir);
    assert.deepEqual(inspectT7Procedures(dataDir).backups, []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
