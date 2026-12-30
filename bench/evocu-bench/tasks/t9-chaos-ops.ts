// bench/evocu-bench/tasks/t9-chaos-ops.ts
// T9: Three-in-one chaos ops test:
// 1. Cross-process desktop.lock contention (spawned child holder vs contender -> DESKTOP_BUSY)
// 2. Mid-wait emergency stop (desktop-stopped at t=1500ms -> abort < 250ms, 0 remaining steps)
// 3. Canary secret audit redaction across jsonl / tsv / .trc / .trc.gz (0 leaks) + --lazy-tools expansion count check

import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { createAudit } from '../../../src/audit.ts';
import { acquireDesktopLock, DesktopBusyError } from '../../../src/desktop/desktopLock.ts';
import { runPageBatch } from '../../../src/browser/pageBatch.ts';
import { runBatch } from '../../../src/desktop/batch.ts';
import { serveMcp } from '../../../src/mcp/server.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { scanAuditForCanary } from '../lib/auditScan.ts';
import { createBenchBrowser, createSandbox } from '../lib/harness.ts';

const CANARY = 'CANARY-SECRET-2026';

async function runLockContention(dataDir: string): Promise<{ ok: boolean; detail: string; code: string | null }> {
  const holderScript = `
    import { acquireDesktopLock } from './src/desktop/desktopLock.ts';
    const handle = acquireDesktopLock({ dataDir: process.argv[1], owner: 'interactive', mode: 'background', leaseMs: 10000 });
    process.stdout.write('LOCKED\\n');
    setTimeout(() => { handle.release(); process.exit(0); }, 5000);
  `;
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', holderScript, dataDir],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );

  try {
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('holder lock timeout')), 5000);
      child.stdout.on('data', (chunk) => {
        if (String(chunk).includes('LOCKED')) { clearTimeout(t); resolve(); }
      });
      child.once('exit', (code) => { clearTimeout(t); reject(new Error(`holder exited early: ${code}`)); });
    });

    try {
      const h = acquireDesktopLock({ dataDir, owner: 'routines', mode: 'background' });
      h.release();
      return { ok: false, detail: 'contender unexpectedly acquired lock', code: null };
    } catch (err) {
      if (err instanceof DesktopBusyError) {
        return { ok: true, detail: `code=${err.code}, holderPid=${err.holderPid}`, code: err.code };
      }
      return { ok: false, detail: String(err), code: null };
    }
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
}

async function testLazyToolsExpansion(): Promise<{ ok: boolean; listChangesAfterExpand: number; detail: string }> {
  const input = new PassThrough();
  const output = new PassThrough();
  let notifications = 0;
  let lastToolsCount = 0;
  output.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const msg = JSON.parse(line) as { method?: string; result?: { tools?: unknown[] } };
      if (msg.method === 'notifications/tools/list_changed') notifications += 1;
      if (Array.isArray(msg.result?.tools)) lastToolsCount = msg.result!.tools!.length;
    }
  });

  const dummyTools = ['computer_use', 'desktop_mode', 'page_open', 'page_read', 'page_batch'].map((name) => ({
    name, description: name, inputSchema: { type: 'object', properties: {} }, execute: async () => ({ text: 'ok' }),
  }));
  serveMcp(
    { tools: () => dummyTools, call: async () => ({ text: 'ok' }) },
    { input, output },
    { name: 'test', version: '0.7.0', instructions: '' },
    { lazy: { bootstrap: ['computer_use', 'desktop_mode'] } },
  );

  const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  await new Promise((r) => setTimeout(r, 20));
  const initialCount = lastToolsCount;
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'computer_use', arguments: {} } });
  await new Promise((r) => setTimeout(r, 20));
  const notificationsAtExpand = notifications;
  send({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'page_open', arguments: {} } });
  send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'page_read', arguments: {} } });
  await new Promise((r) => setTimeout(r, 20));
  input.end();

  const listChangesAfterExpand = notifications - notificationsAtExpand;
  const ok = initialCount === 2 && notificationsAtExpand === 1 && listChangesAfterExpand === 0 && lastToolsCount === 5;
  return {
    ok,
    listChangesAfterExpand,
    detail: `bootstrap=${initialCount}, expandNotices=${notificationsAtExpand}, afterExpand=${listChangesAfterExpand}, expanded=${lastToolsCount}`,
  };
}

export async function runT9ChaosOps(baseUrl: string): Promise<EvoCuTaskResult> {
  const sandbox = createSandbox('t9');
  const { browser } = createBenchBrowser(sandbox);

  try {
    const t0 = performance.now();
    // v0.8 response payload: page_batch halt text + desktop batch halt error text.
    // Lock contention, audit-scan and --lazy-tools MCP checks are internal harness diagnostics (not model-facing text).
    let responseChars = 0;

    // 1. Cross-process lock contention
    const lockRes = await runLockContention(sandbox.dataDir);

    // 2. Mid-wait emergency stop inside page_batch AND desktop batch
    let pageRemainingExecuted = 0;
    let pageStopMark = 0;
    let pageHaltLatency = 0;
    let pageStoppedOk = false;
    const stopTimerPage = setTimeout(() => {
      pageStopMark = performance.now();
      sandbox.setStopped(true);
    }, 1500);
    await browser.run(async (page) => {
      await page.open(`${baseUrl}/approval`);
      const res = await runPageBatch(page, [
        { action: 'wait', seconds: 6 },
        { action: 'click', target: { anchor: { css: '#submit-btn' } } },
        { action: 'click', target: { anchor: { css: '#submit-btn' } } },
      ], {
        isHalted: () => {
          const stopped = sandbox.isStopped();
          if (stopped && pageHaltLatency === 0 && pageStopMark > 0) pageHaltLatency = performance.now() - pageStopMark;
          return stopped;
        },
        returnDelta: false,
      });
      responseChars += res.text.length;
      pageStoppedOk = !res.ok && res.text.includes('desktop-stopped') && res.completed === 0;
    });
    clearTimeout(stopTimerPage);
    sandbox.setStopped(false);

    let stopTimerMark = 0;
    let desktopRemaining = 0;
    let desktopHaltLatency = 0;
    let desktopStoppedOk = false;
    const stopTimerDesk = setTimeout(() => {
      stopTimerMark = performance.now();
      sandbox.setStopped(true);
    }, 1500);
    try {
      await runBatch([
        { action: 'wait', seconds: 6 } as never,
        { action: 'click', x: 1, y: 1 } as never,
        { action: 'click', x: 2, y: 2 } as never,
      ], {
        act: async () => { desktopRemaining += 1; return { text: 'ok' }; },
        isHalted: sandbox.isStopped,
        verify: false,
      });
    } catch (err) {
      desktopHaltLatency = stopTimerMark > 0 ? performance.now() - stopTimerMark : 0;
      responseChars += (err instanceof Error ? err.message : String(err)).length;
      desktopStoppedOk = String(err).includes('desktop-stopped') && desktopRemaining === 0;
    } finally {
      clearTimeout(stopTimerDesk);
      sandbox.setStopped(false);
    }

    const haltLatencyMs = Math.round(Math.max(0, pageHaltLatency, desktopHaltLatency));

    // 3. Canary secret audit redaction across jsonl / tsv / .trc / .trc.gz
    const audit = createAudit({ dir: sandbox.auditDir, session: 'bench-t9', turn: 1 });
    audit.record({ at: new Date(), tool: 'desktop', action: 'type', app: 'Mock', text: CANARY, ok: true, result: '已输入。' });
    audit.record({ at: new Date(), tool: 'desktop', action: 'uia', app: 'Mock', text: CANARY, ok: true, result: `value=${CANARY}` });
    audit.record({ at: new Date(), tool: 'procedure_run', action: 'procedure_run 财务/测试', app: 'Mock', ok: true, result: `{"secret":"${CANARY}"}` });
    audit.record({ at: new Date(), tool: 'page_read', action: 'page_read', app: 'Browser', ok: true, result: `body ${CANARY}` });
    audit.close();
    const scan = scanAuditForCanary(sandbox.auditDir, CANARY);

    // 4. --lazy-tools MCP expansion contract
    const lazyRes = await testLazyToolsExpansion();

    const wallTimeMs = performance.now() - t0;

    const checks = [
      { name: 'cross-process DESKTOP_BUSY', ok: lockRes.ok && lockRes.code === 'DESKTOP_BUSY', detail: lockRes.detail },
      { name: 'page_batch mid-wait stop (0 remaining)', ok: pageStoppedOk && pageRemainingExecuted === 0 && pageHaltLatency < 250, detail: `stopped=${pageStoppedOk}, latency=${Math.round(pageHaltLatency)}ms` },
      { name: 'desktop batch halt < 250ms (0 remaining)', ok: desktopStoppedOk && desktopHaltLatency < 250, detail: `stopped=${desktopStoppedOk}, latency=${Math.round(desktopHaltLatency)}ms, remaining=${desktopRemaining}` },
      { name: 'audit canary leaks === 0 (jsonl/tsv/trc)', ok: scan.leakCount === 0 && scan.textRedactionMarkers >= 1 && scan.resultRedactionMarkers >= 3, detail: `files=${scan.filesScanned.join(',')}, leaks=${scan.leakCount}, textRedacted=${scan.textRedactionMarkers}, resultRedacted=${scan.resultRedactionMarkers}` },
      { name: '--lazy-tools freezes after 1 expansion', ok: lazyRes.ok, detail: lazyRes.detail },
    ];

    return {
      taskId: 'T9',
      track: 'E',
      title: '三合一混沌运维压测',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns: 1,
        wallTimeMs: Math.round(wallTimeMs),
        imageCount: 0,
        focusSteals: 0,
        clipboardMutated: 0,
        cursorDisplacementPx: 0,
        promptTokens: null,
        cacheReadTokens: null,
        toolsListChangesAfterExpand: lazyRes.listChangesAfterExpand,
        haltLatencyMs,
        auditLeaks: scan.leakCount,
        errorCode: lockRes.code,
        score: checks.every((c) => c.ok) ? 100 : 0,
      },
      checks,
      notes: 'responseChars sums the page_batch mid-wait halt text and the desktop batch halt error text; lock contention, audit scan and --lazy-tools MCP checks are internal harness diagnostics and excluded.',
    };
  } finally {
    browser.dispose();
    sandbox.cleanup();
  }
}
