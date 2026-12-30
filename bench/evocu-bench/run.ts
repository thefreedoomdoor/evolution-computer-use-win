// bench/evocu-bench/run.ts
// EvoCU-Bench CLI runner (tool layer): runs T1-T9 against local mock targets in isolated sandboxes.
// Usage:
//   node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts
//   node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts --tasks t1,t3,t7,t9

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { estimateResponsePayload, summarizeEvoCuResults, type EvoCuTaskResult } from '../../src/shared/benchMetrics.ts';
import { startTargetServer } from './targets/server.mjs';
import { formatScorecardMarkdown } from './lib/report.ts';
import { runT1Exam } from './tasks/t1-exam.ts';
import { runT2Approval } from './tasks/t2-approval.ts';
import { runT3BackgroundUia } from './tasks/t3-background-uia.ts';
import { runT4CardCanvas } from './tasks/t4-card-canvas.ts';
import { runT5MixedLedger } from './tasks/t5-mixed-ledger.ts';
import { runT6Bm25Replay } from './tasks/t6-bm25-replay.ts';
import { runT7SelfHeal } from './tasks/t7-self-heal.ts';
import { runT8Security } from './tasks/t8-security.ts';
import { runT9ChaosOps } from './tasks/t9-chaos-ops.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

const ALL_TASKS: Record<string, (baseUrl: string) => Promise<EvoCuTaskResult>> = {
  t1: runT1Exam,
  t2: runT2Approval,
  t3: runT3BackgroundUia,
  t4: runT4CardCanvas,
  t5: runT5MixedLedger,
  t6: runT6Bm25Replay,
  t7: runT7SelfHeal,
  t8: runT8Security,
  t9: runT9ChaosOps,
};

const { values } = parseArgs({
  options: {
    tasks: { type: 'string' },
    out: { type: 'string' },
    md: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log('Usage: node --experimental-strip-types --disable-warning=ExperimentalWarning bench/evocu-bench/run.ts [--tasks t1,t2,...] [--out <json>] [--md <md>]');
  process.exit(0);
}

const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string };
const selected = values.tasks
  ? values.tasks.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  : Object.keys(ALL_TASKS);

for (const id of selected) {
  if (!ALL_TASKS[id]) {
    console.error(`Unknown task id: ${id}. Available: ${Object.keys(ALL_TASKS).join(', ')}`);
    process.exit(2);
  }
}

const outJson = resolve(values.out ?? join(REPO_ROOT, 'artifacts', 'evocu-bench', 'latest.json'));
const outMd = resolve(values.md ?? join(REPO_ROOT, 'artifacts', 'evocu-bench', 'latest.md'));

const server = await startTargetServer();
const results: EvoCuTaskResult[] = [];
try {
  console.log(`[EvoCU-Bench v${pkg.version}] target server: ${server.baseUrl}`);
  for (const id of selected) {
    process.stdout.write(`  Running ${id.toUpperCase()}... `);
    try {
      const res = await ALL_TASKS[id]!(server.baseUrl);
      // Tasks record responseChars/responseTokensEst themselves; normalize defensively for any task that omits them.
      if (typeof res.responseChars !== 'number' || typeof res.responseTokensEst !== 'number') {
        const est = estimateResponsePayload(res.responseChars ?? 0);
        res.responseChars = est.responseChars;
        res.responseTokensEst = est.responseTokensEst;
      }
      results.push(res);
      console.log(`${res.status} (${res.metrics.wallTimeMs}ms, turns=${res.metrics.turns}, images=${res.metrics.imageCount}, chars=${res.responseChars}, estTokens=${res.responseTokensEst})`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        taskId: id.toUpperCase(),
        track: 'A',
        title: id.toUpperCase(),
        status: 'FAIL',
        layer: 'tool',
        metrics: {
          turns: 0, wallTimeMs: 0, imageCount: 0,
          focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null,
          promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null,
          haltLatencyMs: null, auditLeaks: null, errorCode: null, score: 0,
        },
        checks: [{ name: 'task execution', ok: false, detail: msg }],
        responseChars: 0,
        responseTokensEst: 0,
      });
      console.log(`FAIL (exception: ${msg})`);
    }
  }
} finally {
  await server.close();
}

const scorecard = summarizeEvoCuResults(results, { version: pkg.version, layer: 'tool' });
const markdown = formatScorecardMarkdown(scorecard);

mkdirSync(dirname(outJson), { recursive: true });
mkdirSync(dirname(outMd), { recursive: true });
writeFileSync(outJson, JSON.stringify(scorecard, null, 2) + '\n', 'utf8');
writeFileSync(outMd, markdown, 'utf8');

console.log('\n' + markdown);
console.log(`Saved JSON: ${outJson}`);
console.log(`Saved MD:   ${outMd}`);

process.exit(scorecard.failed > 0 ? 1 : 0);
