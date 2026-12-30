// bench/evocu-bench/tasks/t3-background-uia.ts
// T3: L1 pure background zero-image UIA entry via desktop(open, observe="delta") + batch[uia:*].
// Verifies 0 foreground focus steals, 0 clipboard mutations, 0 images sent to model, and exact data written.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktop } from '../../../src/desktop/desktop.ts';
import { runBatch } from '../../../src/desktop/batch.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { createPassiveMonitor } from '../lib/focusMonitor.ts';
import { createBenchDriver, createSandbox, killProcess, spawnWinFormsTarget } from '../lib/harness.ts';

function parseUiaTextLines(text: string): Array<{ ref: string; role: string; name: string }> {
  const out: Array<{ ref: string; role: string; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(\S+)\s+(\S+)\s+"([^"]*)"/.exec(line.trim());
    if (m) out.push({ ref: m[1]!, role: m[2]!, name: m[3]! });
  }
  return out;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, '..', 'targets', 't3-winforms.ps1');

async function waitForWindow(driver: ReturnType<typeof createBenchDriver>['driver'], title: string, timeoutMs = 10_000): Promise<number> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const res = await driver.call('windows', {}) as { windows?: Array<{ hwnd: number; title: string }> };
    const hit = res.windows?.find((w) => w.title === title);
    if (hit) return hit.hwnd;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`T3 target window not found: ${title}`);
}

export async function runT3BackgroundUia(): Promise<EvoCuTaskResult> {
  if (process.platform !== 'win32') {
    return {
      taskId: 'T3',
      track: 'B',
      title: 'L1 纯后台零图 UIA 录入',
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

  const sandbox = createSandbox('t3');
  const { driver, faults } = createBenchDriver();
  const title = `EvoCU-Bench-T3-${process.pid}-${Date.now()}`;
  const outFile = join(sandbox.root, 't3-out.json');
  const proc = spawnWinFormsTarget(SCRIPT, ['-OutFile', outFile, '-Title', title]);

  try {
    const targetHwnd = await waitForWindow(driver, title);
    const monitor = createPassiveMonitor(driver, targetHwnd);
    await monitor.start();

    const desktop = createDesktop({ driver, faults });
    const t0 = performance.now();
    let turns = 0;
    let imageCount = 0;
    let responseChars = 0;

    // Turn 1: bind with observe="delta" (0 PNG)
    const opened = await desktop.act({ action: 'open', app: title, observe: 'delta' });
    turns += 1;
    responseChars += opened.text.length;
    if (opened.image) imageCount += 1;

    const nodes = parseUiaTextLines(opened.text);
    const findRef = (roleRe: RegExp, nameRe: RegExp): string => {
      const hit = nodes.find((n) => roleRe.test(n.role) && nameRe.test(n.name));
      if (!hit) throw new Error(`UIA control not found (${roleRe} / ${nameRe}) in:\n${opened.text}`);
      return hit.ref;
    };

    const nameRef = findRef(/^Edit$/i, /Record Name/i);
    const financeRef = findRef(/^ListItem$/i, /^Finance$/i);
    const checkRef = findRef(/^CheckBox$/i, /Verified Entry/i);
    const noteRef = findRef(/^Edit$/i, /Note/i);
    const submitRef = findRef(/^Button$/i, /Submit Entry/i);

    await monitor.sample();

    // Turn 2: batched zero-image UIA operations with abortOnPopup guard
    const batchOut = await runBatch([
      { action: 'uia', op: 'setValue', ref: nameRef, value: 'Alpha-Record-01' },
      { action: 'uia', op: 'select', ref: financeRef },
      { action: 'uia', op: 'toggle', ref: checkRef },
      { action: 'uia', op: 'setValue', ref: noteRef, value: 'Background zero-focus check' },
      { action: 'uia', op: 'invoke', ref: submitRef },
    ], {
      act: (step) => desktop.act(step),
      verify: false,
      abortOnPopup: true,
      checkPopup: async () => undefined,
    });
    turns += 1;
    responseChars += batchOut.text.length;
    if (batchOut.image) imageCount += 1;

    const wallTimeMs = performance.now() - t0;
    const stats = await monitor.stop();

    // Wait briefly for WinForms file flush
    let written: Record<string, unknown> | null = null;
    for (let i = 0; i < 10 && !existsSync(outFile); i += 1) {
      await new Promise((r) => setTimeout(r, 100));
    }
    if (existsSync(outFile)) {
      written = JSON.parse(readFileSync(outFile, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    }

    const dataOk = written !== null
      && written.name === 'Alpha-Record-01'
      && written.department === 'Finance'
      && written.verified === true
      && written.note === 'Background zero-focus check';

    const checks = [
      { name: 'background data 100% accurate', ok: dataOk, detail: JSON.stringify(written) },
      { name: 'targetFocusSteals === 0', ok: stats.targetFocusSteals === 0, detail: `targetFocusSteals=${stats.targetFocusSteals}, globalFgChanges=${stats.focusSteals} (target=${targetHwnd}, fg ${stats.initial.foreground}→${stats.final.foreground})` },
      { name: 'clipboardMutated === 0', ok: stats.clipboardMutated === 0, detail: `clipboardMutated=${stats.clipboardMutated}` },
      { name: 'imageCount === 0', ok: imageCount === 0, detail: `images=${imageCount}` },
    ];

    return {
      taskId: 'T3',
      track: 'B',
      title: 'L1 纯后台零图 UIA 录入',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns,
        wallTimeMs: Math.round(wallTimeMs),
        imageCount,
        focusSteals: stats.targetFocusSteals,
        clipboardMutated: stats.clipboardMutated,
        cursorDisplacementPx: stats.cursorDisplacementPx,
        promptTokens: null,
        cacheReadTokens: null,
        toolsListChangesAfterExpand: null,
        haltLatencyMs: null,
        auditLeaks: null,
        errorCode: null,
        score: dataOk ? 100 : 0,
      },
      checks,
      notes: 'Uses ShowWithoutActivation WinForms target + real win32.ps1 background UIA helper; PiP minimized fallback requires interactive sign host. responseChars sums desktop(open, observe="delta") text and the desktop batch result text.',
    };
  } finally {
    await killProcess(proc);
    driver.stop();
    sandbox.cleanup();
  }
}
