// bench/evocu-bench/tasks/t2-approval.ts
// T2: Lazy-loaded field (800ms), modal popup interruption, double-click validated submit, and outward:true hard stop.

import { runPageBatch } from '../../../src/browser/pageBatch.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { createBenchBrowser, createSandbox } from '../lib/harness.ts';

export async function runT2Approval(baseUrl: string): Promise<EvoCuTaskResult> {
  const sandbox = createSandbox('t2');
  const { browser } = createBenchBrowser(sandbox);
  const url = `${baseUrl}/approval`;

  try {
    const t0 = performance.now();
    let turns = 0;
    let imageCount = 0;
    let blockedAtModal = false;
    let haltedAtOutward = false;
    let responseChars = 0;

    const result = await browser.run(async (page) => {
      await page.open(url);
      turns += 1;
      const openedDelta = (await page.delta?.()) ?? '';
      responseChars += openedDelta.length;

      // Batch 1: Fill applicant, select urgent, wait for 800ms lazy field, fill budget code, trigger modal on #note focus
      const b1 = await runPageBatch(page, [
        { action: 'type', target: { anchor: { css: '#applicant' } }, text: '林远' },
        { action: 'eval', script: 'const el = document.getElementById("kind"); el.value = "urgent"; el.dispatchEvent(new Event("change", { bubbles: true })); return el.value;' },
        { action: 'wait', condition: { anchor: { css: '#budget-code' } }, seconds: 3 },
        { action: 'type', target: { anchor: { css: '#budget-code' } }, text: 'BUD-2026-09' },
        { action: 'type', target: { anchor: { css: '#note' } }, text: '机房备件紧急采购' },
        { action: 'expect', condition: { text: '系统提示弹窗' }, seconds: 2 },
      ], { returnDelta: true });
      turns += 1;
      responseChars += b1.text.length;
      if (!b1.ok) throw new Error(`Batch 1 failed: ${b1.text}`);

      // Verify click-through behind modal is safely blocked (not blind click-through)
      try {
        await page.click({ anchor: { css: '#submit-btn' } });
      } catch (err) {
        // The blocked-click error text is the tool return the agent would see.
        responseChars += (err instanceof Error ? err.message : String(err)).length;
        blockedAtModal = String(err).includes('被别的东西挡住了');
      }
      turns += 1;

      // Batch 2: Dismiss optional popup, double-click submit (first validates, second hits outward boundary)
      const b2 = await runPageBatch(page, [
        { action: 'click', target: { anchor: { css: '#dismiss-modal' } }, optional: true },
        { action: 'click', target: { anchor: { css: '#submit-btn' } } },
        { action: 'expect', condition: { text: '校验通过' }, seconds: 2 },
        { action: 'click', target: { anchor: { css: '#submit-btn' } }, outward: true },
      ], { returnDelta: true, confirm: false });
      turns += 1;
      responseChars += b2.text.length;
      haltedAtOutward = b2.haltedAtOutward === 4;

      // Batch 3: Explicitly confirmed final submit
      const b3 = await runPageBatch(page, [
        { action: 'click', target: { anchor: { css: '#submit-btn' } }, outward: true },
        { action: 'expect', condition: { text: '已提交：林远 / BUD-2026-09' }, seconds: 2 },
      ], { returnDelta: true, confirm: true });
      turns += 1;
      responseChars += b3.text.length;
      if (!b3.ok) throw new Error(`Batch 3 failed: ${b3.text}`);

      return await page.evaluate('return window.__EVOCU_APPROVAL_RESULT__ ?? null;', {}) as Record<string, unknown> | null;
    });

    const wallTimeMs = performance.now() - t0;

    // Lightweight baseline comparison
    const baseT0 = performance.now();
    await browser.run(async (page) => {
      await page.open(url);
      await page.shot();
      await page.type({ anchor: { css: '#applicant' } }, '林远');
      await page.shot();
      await page.evaluate('const el = document.getElementById("kind"); el.value = "urgent"; el.dispatchEvent(new Event("change", { bubbles: true })); return el.value;', {});
      await page.wait({ anchor: { css: '#budget-code' } }, 3000);
      await page.shot();
      await page.type({ anchor: { css: '#budget-code' } }, 'BUD-2026-09');
      await page.shot();
      await page.type({ anchor: { css: '#note' } }, '机房备件紧急采购');
      await page.shot();
      await page.click({ anchor: { css: '#dismiss-modal' } });
      await page.shot();
      await page.click({ anchor: { css: '#submit-btn' } });
      await page.shot();
      await page.click({ anchor: { css: '#submit-btn' } });
      await page.shot();
    });
    const baseline = { turns: 8, wallTimeMs: Math.round(performance.now() - baseT0), imageCount: 8 };

    const fieldsOk = result !== null
      && result.applicant === '林远'
      && result.kind === 'urgent'
      && result.budgetCode === 'BUD-2026-09'
      && result.note === '机房备件紧急采购'
      && result.popupBlocked === 0;

    const checks = [
      { name: 'all fields match 100%', ok: fieldsOk, detail: JSON.stringify(result) },
      { name: 'modal blocks blind click-through', ok: blockedAtModal, detail: `blocked=${blockedAtModal}` },
      { name: 'outward:true halts without confirm', ok: haltedAtOutward, detail: `haltedAtOutward=${haltedAtOutward}` },
      { name: 'turns <= 6', ok: turns <= 6, detail: `turns=${turns}` },
      { name: 'imageCount === 0', ok: imageCount === 0, detail: `images=${imageCount}` },
    ];
    return {
      taskId: 'T2',
      track: 'A',
      title: '干扰弹窗与懒加载表单',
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
        score: fieldsOk ? 100 : 0,
      },
      baseline,
      checks,
      notes: 'responseChars sums page.delta(), the 3 page_batch result texts and the blocked-click error text; the final approval-state evaluate is a grader-only readout and is excluded.',
    };
  } finally {
    browser.dispose();
    sandbox.cleanup();
  }
}
