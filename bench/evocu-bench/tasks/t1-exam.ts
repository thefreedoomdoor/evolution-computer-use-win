// bench/evocu-bench/tasks/t1-exam.ts
// T1: 100-question dynamic exam (10 pages x 10 questions) comparing baseline-shot vs v0.7 page_batch + delta.
// Strictly forbids page_eval for answering in the pipeline track!

import { runPageBatch, type PageBatchStep } from '../../../src/browser/pageBatch.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { generateExamQuestions } from '../targets/data.mjs';
import { createBenchBrowser, createSandbox } from '../lib/harness.ts';

const SEED = 20261228;

export async function runT1Exam(baseUrl: string): Promise<EvoCuTaskResult> {
  const sandbox = createSandbox('t1');
  const { browser } = createBenchBrowser(sandbox);
  const questions = generateExamQuestions(SEED);
  const examUrl = `${baseUrl}/exam?seed=${SEED}`;

  try {
    // --- Candidate: v0.7 pipeline (page_batch + delta, 0 screenshots, no page_eval solving) ---
    const t0 = performance.now();
    let turns = 0;
    let imageCount = 0;
    // v0.8 response payload: chars of text tool returns actually handed to the agent loop.
    let responseChars = 0;

    await browser.run(async (page) => {
      await page.open(examUrl);
      turns += 1;
      const openedDelta = (await page.delta?.()) ?? '';
      responseChars += openedDelta.length;

      for (let p = 1; p <= 10; p += 1) {
        const slice = questions.filter((q) => q.page === p);
        const steps: PageBatchStep[] = [];
        for (const q of slice) {
          if (q.kind === 'single') {
            steps.push({ action: 'click', target: { anchor: { css: `input[name="${q.id}"][value="${q.answer}"]` } } });
          } else if (q.kind === 'multi') {
            for (const ans of q.answer) {
              steps.push({ action: 'click', target: { anchor: { css: `input[name="${q.id}"][value="${ans}"]` } } });
            }
          } else {
            steps.push({ action: 'type', target: { anchor: { css: `input[name="${q.id}"]` } }, text: q.answer });
          }
        }
        if (p < 10) {
          steps.push({ action: 'click', target: { anchor: { css: '#next-btn' } } });
          steps.push({ action: 'expect', condition: { text: `第 ${p + 1} / 10 页` }, seconds: 3 });
        } else {
          steps.push({ action: 'click', target: { anchor: { css: '#submit-btn' } } });
          steps.push({ action: 'expect', condition: { text: '得分：100/100' }, seconds: 3 });
        }
        const res = await runPageBatch(page, steps, { returnDelta: true, isHalted: sandbox.isStopped });
        turns += 1;
        responseChars += res.text.length;
        if (!res.ok) throw new Error(`T1 page ${p} failed: ${res.text}`);
      }
    });

    const wallTimeMs = performance.now() - t0;

    // Grader-only readout
    const score = await browser.run(async (page) => {
      const val = await page.evaluate('return window.__EVOCU_EXAM_RESULT__?.score ?? -1;', {});
      return Number(val);
    });

    // --- Baseline estimate via real page-1 single-action + shot timing (scaled transparently to 10 pages) ---
    const baseT0 = performance.now();
    let basePage1Steps = 0;
    let basePage1Shots = 0;
    await browser.run(async (page) => {
      await page.open(examUrl);
      basePage1Steps += 1;
      await page.shot();
      basePage1Shots += 1;
      const slice = questions.filter((q) => q.page === 1);
      for (const q of slice) {
        if (q.kind === 'single') {
          await page.click({ anchor: { css: `input[name="${q.id}"][value="${q.answer}"]` } });
          await page.shot();
          basePage1Steps += 1;
          basePage1Shots += 1;
        } else if (q.kind === 'multi') {
          for (const ans of q.answer) {
            await page.click({ anchor: { css: `input[name="${q.id}"][value="${ans}"]` } });
            await page.shot();
            basePage1Steps += 1;
            basePage1Shots += 1;
          }
        } else {
          await page.type({ anchor: { css: `input[name="${q.id}"]` } }, q.answer);
          await page.shot();
          basePage1Steps += 1;
          basePage1Shots += 1;
        }
      }
    });
    const basePage1Ms = performance.now() - baseT0;
    const baseline = {
      turns: basePage1Steps * 10,
      wallTimeMs: Math.round(basePage1Ms * 10),
      imageCount: basePage1Shots * 10,
    };

    const checks = [
      { name: 'score === 100/100', ok: score === 100, detail: `score=${score}/100` },
      { name: 'wallTime < 180s', ok: wallTimeMs < 180_000, detail: `${Math.round(wallTimeMs)}ms (${(wallTimeMs / 100).toFixed(1)}ms/题)` },
      { name: 'turns <= 15', ok: turns <= 15, detail: `turns=${turns}` },
      { name: 'imageCount === 0', ok: imageCount === 0, detail: `images=${imageCount}` },
    ];
    return {
      taskId: 'T1',
      track: 'A',
      title: '百题动态试卷极速通关',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns,
        wallTimeMs: Math.round(wallTimeMs),
        imageCount,
        focusSteals: null,
        clipboardMutated: null,
        cursorDisplacementPx: null,
        promptTokens: null,
        cacheReadTokens: null,
        toolsListChangesAfterExpand: null,
        haltLatencyMs: null,
        auditLeaks: null,
        errorCode: null,
        score,
      },
      baseline,
      checks,
      notes: 'Baseline scaled 10× from real page-1 single-action + full-screenshot run on bundled Chromium. responseChars sums page.delta() after open plus all 10 page_batch result texts; the grader-only score evaluate is excluded.',
    };
  } finally {
    browser.dispose();
    sandbox.cleanup();
  }
}
