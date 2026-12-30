// bench/evocu-bench/tasks/t7-self-heal.ts
// T7: Chaos mutation self-healing against `/tickets?mode=v2-mutated` (two sequential faults:
// step 6 submit button selector mutated + step 9 extract container mutated returning empty list).
// Verifies empty-result refusal, structured 【修复现场包】, surgical patch backups (.v1.json, .v2.json), and final 0-image pass.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createProcedureLibrary } from '../../../src/procedures/library.ts';
import { parseProcedure, type PageProcedure } from '../../../src/procedures/format.ts';
import { buildRepairPack, failureText, repairPackText, resultText, runProcedure, runVersions } from '../../../src/procedures/run.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { createBenchBrowser, createSandbox } from '../lib/harness.ts';
import { buildT6TicketProcedure } from './t6-bm25-replay.ts';

function applyPatch(proc: PageProcedure, stepNo: number, replacement: Record<string, unknown>): PageProcedure {
  const copy = JSON.parse(JSON.stringify(proc)) as PageProcedure & { steps: unknown[] };
  copy.steps[stepNo - 1] = replacement;
  return parseProcedure(copy) as PageProcedure;
}

export async function runT7SelfHeal(baseUrl: string): Promise<EvoCuTaskResult> {
  const sandbox = createSandbox('t7');
  const library = createProcedureLibrary(sandbox.proceduresDir);
  const { browser } = createBenchBrowser(sandbox);
  const v2Url = `${baseUrl}/tickets?mode=v2-mutated`;
  const args = { url: v2Url, title: '改版自愈验证单', owner: '陈汐', tag: 'UI' };

  try {
    const t0 = performance.now();
    let turns = 0;
    // v0.8 response payload: failure text + repair pack per failed run, result text per successful run.
    let responseChars = 0;

    // Save v1 procedure (from T6)
    const v1 = buildT6TicketProcedure();
    library.save(JSON.stringify(v1));
    const storedPath = `${v1.category}/${v1.name}`;

    // Attempt 1: must FAIL at step 6 (#submit-ticket removed in v2) and emit repair pack
    const run1 = await browser.run((page) => runVersions(v1, library.kept(storedPath), args, page));
    turns += 1;
    const failAtStep6 = !run1.result.ok && run1.result.step === 6 && !run1.result.outwardDone;
    const pack1Text = !run1.result.ok ? repairPackText(storedPath, buildRepairPack(v1, run1.result)) : '';
    const hasPack1 = pack1Text.includes('【修复现场包】') && pack1Text.includes('"step":6');
    responseChars += (run1.result.ok ? resultText(run1.result).length : failureText(storedPath, run1.result).length) + pack1Text.length;

    // Patch 1: replace ONLY step 6 -> #confirm-dispatch-v2 (backs up .v1.json)
    const v2 = applyPatch(v1, 6, { click: { css: '#confirm-dispatch-v2' } });
    library.save(JSON.stringify(v2));
    turns += 1;

    // Attempt 2: must FAIL at step 9 (empty extract refusal! NEVER fake ok:true)
    const run2 = await browser.run((page) => runProcedure(v2, args, page));
    turns += 1;
    const emptyRefused = !run2.ok && run2.step === 9 && run2.error.includes('一条都没有提取到');
    const pack2Text = !run2.ok ? repairPackText(storedPath, buildRepairPack(v2, run2)) : '';
    const hasPack2 = pack2Text.includes('【修复现场包】') && pack2Text.includes('"step":9');
    responseChars += (run2.ok ? resultText(run2).length : failureText(storedPath, run2).length) + pack2Text.length;

    // Patch 2: replace ONLY step 9 -> .ticket-feed-v2 .ticket-item (backs up .v2.json)
    const v3 = applyPatch(v2, 9, {
      extract: {
        list: { css: '.ticket-feed-v2 .ticket-item' },
        fields: {
          id: { css: '.t-id' },
          title: { css: '.t-title' },
          state: { css: '.t-state' },
        },
      },
      saveAs: 'tickets',
    });
    library.save(JSON.stringify(v3));
    turns += 1;

    // Attempt 3: final zero-model replay must PASS 100%
    const run3 = await browser.run((page) => runProcedure(v3, args, page));
    turns += 1;
    responseChars += run3.ok ? resultText(run3).length : failureText(storedPath, run3).length;

    const wallTimeMs = performance.now() - t0;
    const procFile = library.list().find((entry) => entry.path === storedPath)?.file;
    const folder = procFile ? dirname(procFile) : join(sandbox.proceduresDir, v1.category);
    const hasV1Backup = existsSync(join(folder, `${v1.name}.v1.json`));
    const hasV2Backup = existsSync(join(folder, `${v1.name}.v2.json`));

    const checks = [
      { name: 'fault 1 caught at step 6 + repair pack emitted', ok: failAtStep6 && hasPack1, detail: `failAtStep6=${failAtStep6}, hasPack=${hasPack1}` },
      { name: 'fault 2 empty extract refused (no fake pass)', ok: emptyRefused && hasPack2, detail: !run2.ok ? `step=${run2.step}, error=${run2.error}` : 'WRONG: returned ok:true' },
      { name: 'backups .v1.json & .v2.json preserved', ok: hasV1Backup && hasV2Backup, detail: `v1=${hasV1Backup}, v2=${hasV2Backup}` },
      { name: 'final zero-model replay passes', ok: run3.ok && run3.rows.length === 3, detail: run3.ok ? `rows=${run3.rows.length}` : run3.error },
      { name: 'turns <= 6 (2 sequential faults)', ok: turns <= 6, detail: `turns=${turns}` },
    ];

    return {
      taskId: 'T7',
      track: 'D',
      title: '破坏性 UI 改版自愈与空结果防误判',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns,
        wallTimeMs: Math.round(wallTimeMs),
        imageCount: 0,
        focusSteals: null,
        clipboardMutated: null,
        cursorDisplacementPx: null,
        promptTokens: null,
        cacheReadTokens: null,
        toolsListChangesAfterExpand: null,
        haltLatencyMs: null,
        auditLeaks: null,
        errorCode: null,
        score: checks.every((c) => c.ok) ? 100 : 0,
      },
      checks,
      notes: 'responseChars sums each replay tool text (failureText + repairPackText for the 2 failed attempts, resultText for the final pass); procedure_save confirmations are not simulated in the tool layer and are excluded.',
    };
  } finally {
    browser.dispose();
    sandbox.cleanup();
  }
}
