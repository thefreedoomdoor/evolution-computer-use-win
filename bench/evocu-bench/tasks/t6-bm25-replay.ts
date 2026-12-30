// bench/evocu-bench/tasks/t6-bm25-replay.ts
// T6: 30 bilingual distractor procedures across 5 categories -> BM25 Top-3 recall -> save & zero-model replay.

import { createProcedureLibrary } from '../../../src/procedures/library.ts';
import { catalogText } from '../../../src/procedures/catalog.ts';
import { parseProcedure, type PageProcedure } from '../../../src/procedures/format.ts';
import { failureText, resultText, runProcedure } from '../../../src/procedures/run.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { createBenchBrowser, createSandbox } from '../lib/harness.ts';

const DISTRACTOR_CATEGORIES = [
  { name: '工单协作', guide: '内部工单流转、派单与状态查询' },
  { name: '财务报销', guide: '差旅报销审批、发票校验与月度汇总' },
  { name: 'CRM客户', guide: '销售线索跟进、客户档案更新与回访记录' },
  { name: 'DevOps部署', guide: 'CI流水线发布、日志巡检与告警静音' },
  { name: 'HR人事', guide: '入职建档、考勤异常申诉与休假审批' },
];

export function buildT6TicketProcedure(): PageProcedure {
  return parseProcedure({
    name: '创建研发工单',
    category: '工单协作',
    description: '在工单中心创建并提交一条新工单，提取最新工单列表',
    params: {
      url: { type: 'string', required: true },
      title: { type: 'string', required: true },
      owner: { type: 'string', required: true },
      tag: { type: 'string', required: true },
    },
    steps: [
      { open: '{{url}}' },
      { check: { text: '工单中心' } },
      { type: { into: { css: '#ticket-title' }, text: '{{title}}' } },
      { type: { into: { css: '#ticket-owner' }, text: '{{owner}}' } },
      { type: { into: { css: '#ticket-tag' }, text: '{{tag}}' } },
      { click: { css: '#submit-ticket' } },
      { wait: { text: '{{title}}', seconds: 3 } },
      { check: { text: '已创建' } },
      {
        extract: {
          list: { css: '.ticket-list .ticket-item' },
          fields: {
            id: { css: '.t-id' },
            title: { css: '.t-title' },
            state: { css: '.t-state' },
          },
        },
        saveAs: 'tickets',
      },
      { check: { text: 'TK-1003' } },
      { script: 'return document.querySelectorAll(".ticket-item").length;', as: 'ticketCount' },
      { check: { text: 'TK-' } },
    ],
  }) as PageProcedure;
}

export async function runT6Bm25Replay(baseUrl: string): Promise<EvoCuTaskResult> {
  const sandbox = createSandbox('t6');
  const library = createProcedureLibrary(sandbox.proceduresDir);
  const { browser } = createBenchBrowser(sandbox);
  const ticketUrl = `${baseUrl}/tickets?mode=v1`;

  try {
    // Seed 30 confusing bilingual distractors (6 per category)
    let seeded = 0;
    for (const cat of DISTRACTOR_CATEGORIES) {
      library.saveGuide(cat.name, cat.guide);
      for (let i = 1; i <= 6; i += 1) {
        const proc = parseProcedure({
          name: `${cat.name}任务_${i}`,
          category: cat.name,
          description: `${cat.name} routine flow ticket sync batch query item #${i}`,
          params: {},
          steps: [{ open: 'http://127.0.0.1/' }],
        });
        library.save(JSON.stringify(proc));
        seeded += 1;
      }
    }

    // Save the real 12-step ticket workflow
    const targetProc = buildT6TicketProcedure();
    library.save(JSON.stringify(targetProc));

    // Phase 1 baseline: step-by-step manual browser actions with screenshots
    const baseT0 = performance.now();
    let baseShots = 0;
    await browser.run(async (page) => {
      await page.open(ticketUrl);
      await page.shot(); baseShots += 1;
      await page.type({ anchor: { css: '#ticket-title' } }, '支付网关超时修复');
      await page.shot(); baseShots += 1;
      await page.type({ anchor: { css: '#ticket-owner' } }, '周宁');
      await page.shot(); baseShots += 1;
      await page.type({ anchor: { css: '#ticket-tag' } }, 'P1');
      await page.shot(); baseShots += 1;
      await page.click({ anchor: { css: '#submit-ticket' } });
      await page.shot(); baseShots += 1;
      await page.read();
      await page.shot(); baseShots += 1;
    });
    const baseMs = performance.now() - baseT0;

    // Phase 2: BM25 Top-3 recall + zero-model replay
    const t0 = performance.now();
    // v0.8 response payload: catalogText answers (what computer_use returns) + the replay tool text.
    let responseChars = 0;
    const recallQueries = ['研发工单', '工单中心 提交工单', 'ticket 工单'];
    const recallHits = recallQueries.filter((q) => {
      const answer = catalogText(library, q);
      responseChars += answer.length;
      return answer.includes('工单协作') && answer.includes('创建研发工单');
    });
    const recallRate = recallHits.length / recallQueries.length;

    const replayRes = await browser.run((page) =>
      runProcedure(
        targetProc,
        { url: ticketUrl, title: '支付网关超时修复', owner: '周宁', tag: 'P1' },
        page,
      ),
    );
    const replayMs = performance.now() - t0;
    responseChars += replayRes.ok
      ? resultText(replayRes).length
      : failureText(`${targetProc.category}/${targetProc.name}`, replayRes).length;
    const reductionPct = baseMs > 0 ? Math.round(((baseMs - replayMs) / baseMs) * 100) : 0;

    const checks = [
      { name: '30 distractors seeded', ok: seeded === 30, detail: `seeded=${seeded}` },
      { name: 'BM25 Top-3 recall === 100%', ok: recallRate === 1, detail: `${recallHits.length}/${recallQueries.length} queries hit 工单协作/创建研发工单` },
      { name: 'zero-model replay succeeded', ok: replayRes.ok && replayRes.rows.length === 3, detail: replayRes.ok ? `rows=${replayRes.rows.length}, ticketCount=${replayRes.values.ticketCount}` : replayRes.error },
      { name: 'replay latency reduced >= 70% vs baseline', ok: reductionPct >= 70, detail: `replay=${Math.round(replayMs)}ms vs baseline=${Math.round(baseMs)}ms (-${reductionPct}%)` },
    ];

    return {
      taskId: 'T6',
      track: 'D',
      title: '30 干扰库检索 + 零模型重放',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns: 2, // 1 recall + 1 procedure_run
        wallTimeMs: Math.round(replayMs),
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
        score: Math.round(recallRate * 100),
      },
      baseline: { turns: 6, wallTimeMs: Math.round(baseMs), imageCount: baseShots },
      checks,
      notes: 'responseChars sums the 3 catalogText recall answers and the zero-model procedure replay result text; the baseline screenshot loop is a separate comparison and is excluded.',
    };
  } finally {
    browser.dispose();
    sandbox.cleanup();
  }
}
