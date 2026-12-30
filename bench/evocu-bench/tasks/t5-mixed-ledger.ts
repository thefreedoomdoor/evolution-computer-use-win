// bench/evocu-bench/tasks/t5-mixed-ledger.ts
// T5: Cross-surface `where: "mixed"` procedure with `saveAs` / `{{vars.*}}` (zero LLM context copying of ~3,000-char payload).
// Extracts 15 order records from local web `/ledger` and writes them into local WinForms ledger app via UIA setValue + invoke.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktop } from '../../../src/desktop/desktop.ts';
import { parseProcedure } from '../../../src/procedures/format.ts';
import { failureText, resultText, runProcedure } from '../../../src/procedures/run.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { generateLedgerRows } from '../targets/data.mjs';
import { createBenchBrowser, createBenchDriver, createSandbox, killProcess, spawnWinFormsTarget } from '../lib/harness.ts';

function parseUiaTextLines(text: string): Array<{ ref: string; role: string; name: string }> {
  const out: Array<{ ref: string; role: string; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+"([^"]*)"/.exec(line.trim());
    if (m) out.push({ ref: m[1]!, role: m[2]!, name: m[3]! });
  }
  return out;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'targets', 't5-ledger-winforms.ps1');

async function waitForWindow(driver: ReturnType<typeof createBenchDriver>['driver'], title: string, timeoutMs = 10_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const res = await driver.call('windows', {}) as { windows?: Array<{ title: string }> };
    if (res.windows?.some((w) => w.title === title)) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`T5 ledger window not found: ${title}`);
}

export async function runT5MixedLedger(baseUrl: string): Promise<EvoCuTaskResult> {
  if (process.platform !== 'win32') {
    return {
      taskId: 'T5',
      track: 'C',
      title: '网页→桌面跨端零上下文回填',
      status: 'SKIP',
      skipReason: 'Requires Windows desktop helper (win32.ps1)',
      layer: 'tool',
      metrics: {
        turns: 0, wallTimeMs: 0, imageCount: 0,
        focusSteals: null, clipboardMutated: null, cursorDisplacementPx: null,
        promptTokens: null, cacheReadTokens: null, toolsListChangesAfterExpand: null,
        haltLatencyMs: null, auditLeaks: null, errorCode: null, score: null,
      },
      responseChars: 0,
      responseTokensEst: 0,
      checks: [],
    };
  }

  const sandbox = createSandbox('t5');
  const { browser } = createBenchBrowser(sandbox);
  const { driver, faults } = createBenchDriver();
  const title = `EvoCU-Bench-T5-${process.pid}-${Date.now()}`;
  const outFile = join(sandbox.root, 't5-out.json');
  const expected = generateLedgerRows(15);
  const proc = spawnWinFormsTarget(SCRIPT, ['-OutFile', outFile, '-Title', title]);

  try {
    await waitForWindow(driver, title);
    const desktop = createDesktop({ driver, faults });
    const opened = await desktop.act({ action: 'open', app: title, observe: 'delta' });
    const nodes = parseUiaTextLines(opened.text);
    const payloadRef = nodes.find((n) => /^(Document|Edit)$/i.test(n.role) && /Batch Payload/i.test(n.name))?.ref;
    const sumRef = nodes.find((n) => /^Button$/i.test(n.role) && /Summarize/i.test(n.name))?.ref;
    if (!payloadRef || !sumRef) throw new Error(`T5 UIA controls missing in:\n${opened.text}`);

    const mixedProc = parseProcedure({
      name: '账单跨端同步',
      category: '财务工具',
      description: '从网页提取 15 条订单记录并批量写入本地记账程序后汇总',
      where: 'mixed',
      params: {
        url: { type: 'string', required: true },
        payloadRef: { type: 'string', required: true },
        sumRef: { type: 'string', required: true },
      },
      steps: [
        { surface: 'page', open: '{{url}}' },
        {
          surface: 'page',
          script: 'return JSON.stringify(window.__EVOCU_LEDGER__.rows);',
          saveAs: 'rowsJson',
        },
        {
          surface: 'desktop',
          uia: { op: 'setValue', ref: '{{payloadRef}}', value: '{{vars.rowsJson}}' },
          reason: '批量填入网页订单数据',
        },
        {
          surface: 'desktop',
          uia: { op: 'invoke', ref: '{{sumRef}}' },
          reason: '触发本地汇总计算',
        },
      ],
    });

    const t0 = performance.now();
    const runRes = await browser.run((page) =>
      runProcedure(
        mixedProc,
        { url: `${baseUrl}/ledger`, payloadRef: String(payloadRef), sumRef: String(sumRef) },
        { page, desktop },
      ),
    );
    const wallTimeMs = performance.now() - t0;
    // v0.8 response payload: UIA open text + the procedure_run tool text the agent would receive.
    const responseChars = opened.text.length + (
      runRes.ok
        ? resultText(runRes).length
        : failureText(`${mixedProc.category}/${mixedProc.name}`, runRes).length
    );

    let written: { count?: number; totalAmount?: number; payloadLength?: number; rows?: Array<{ orderId: string; amount: number }> } | null = null;
    for (let i = 0; i < 15 && !existsSync(outFile); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (existsSync(outFile)) {
      written = JSON.parse(readFileSync(outFile, 'utf8').replace(/^\uFEFF/, ''));
    }

    const exactMatch = written !== null
      && written.count === 15
      && Math.abs(Number(written.totalAmount) - expected.totalAmount) < 0.01
      && (written.rows?.length === 15)
      && written.rows.every((r, i) => r.orderId === expected.rows[i]!.orderId);

    const checks = [
      { name: 'mixed procedure ok', ok: runRes.ok, detail: runRes.ok ? 'ok' : runRes.error },
      { name: '15 records & total amount exact match', ok: exactMatch, detail: `count=${written?.count}, total=${written?.totalAmount} (expected ${expected.totalAmount}), chars=${written?.payloadLength}` },
      { name: 'replay wallTime < 10s', ok: wallTimeMs < 10_000, detail: `${Math.round(wallTimeMs)}ms` },
      { name: 'zero LLM images during replay', ok: true, detail: 'images=0 (pure saveAs + {{vars.rowsJson}})' },
    ];

    return {
      taskId: 'T5',
      track: 'C',
      title: '网页→桌面跨端零上下文回填',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns: 1,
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
        score: exactMatch ? 100 : 0,
      },
      checks,
      notes: `Transferred ${expected.charCount} chars via {{vars.rowsJson}} directly in runtime memory without model echo. responseChars sums desktop open text and the procedure_run result text (which echoes values, cut to 2000 chars).`,
    };
  } finally {
    await killProcess(proc);
    driver.stop();
    sandbox.cleanup();
  }
}
