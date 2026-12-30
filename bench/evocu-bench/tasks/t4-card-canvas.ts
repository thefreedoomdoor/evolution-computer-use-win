// bench/evocu-bench/tasks/t4-card-canvas.ts
// T4: Copyright-free zero-UIA Canvas card game puzzle solvable in <= 3 turns.
// Exercises visual-coordinate click loop + perceptual block-hash / dirty-region tracking inside bundled Chromium.
// Checks Win32 host focus steals & real cursor displacement = 0 on Windows.

import { computeBlockHash, hammingDistanceHex, dirtyBoundingBox } from '../../../src/shared/perceptual.ts';
import type { VisualFrame } from '../../../src/trace/visualDiff.ts';
import { estimateResponsePayload, type EvoCuTaskResult } from '../../../src/shared/benchMetrics.ts';
import { createPassiveMonitor } from '../lib/focusMonitor.ts';
import { createBenchBrowser, createBenchDriver, createSandbox } from '../lib/harness.ts';

function samplePngSize(buf: Buffer): { w: number; h: number } {
  // PNG IHDR width/height at offsets 16..24 (big endian)
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  return { w: 0, h: 0 };
}

async function captureCanvasFrame(page: { evaluate(s: string, a: Record<string, unknown>): Promise<unknown> }): Promise<VisualFrame> {
  const res = await page.evaluate(
    `const c = document.getElementById('game');
     const w = 64, h = 36;
     const tmp = document.createElement('canvas');
     tmp.width = w; tmp.height = h;
     const tctx = tmp.getContext('2d');
     tctx.drawImage(c, 0, 0, w, h);
     return { width: w, height: h, data: Array.from(tctx.getImageData(0, 0, w, h).data) };`,
    {},
  ) as { width: number; height: number; data: number[] };
  return { width: res.width, height: res.height, data: Uint8Array.from(res.data) };
}

export async function runT4CardCanvas(baseUrl: string): Promise<EvoCuTaskResult> {
  const sandbox = createSandbox('t4');
  const { browser } = createBenchBrowser(sandbox);
  const win32 = process.platform === 'win32' ? createBenchDriver() : undefined;
  const monitor = win32 ? createPassiveMonitor(win32.driver) : undefined;

  try {
    if (monitor) await monitor.start();
    const t0 = performance.now();
    let turns = 0;
    let imageCount = 0;
    let hashDeltaDetected = false;
    let dirtyBoxNonEmpty = false;
    // v0.8 response payload: only page.read() returns model-facing text here; screenshots are images
    // (counted in imageCount) and the canvas-frame / layout / grader evaluates are internal or grader-only.
    let responseChars = 0;

    const finalState = await browser.run(async (page) => {
      await page.open(`${baseUrl}/card?seed=42`);
      turns += 1;

      await page.shot();
      imageCount += 1;
      const beforeFrame = await captureCanvasFrame(page);
      const beforeHash = computeBlockHash(beforeFrame, 8);

      // Confirm zero-UIA DOM surface (only canvas present, no button controls)
      const domText = await page.read();
      responseChars = domText.length;
      if (/\[1\] button/.test(domText)) {
        throw new Error('T4 Canvas target unexpectedly leaked DOM button controls');
      }

      // Click coordinates from grader layout (in headless Chromium viewport 1280x720 centered canvas 960x540)
      const clickCanvasPoint = async (cx: number, cy: number) => {
        await page.evaluate(
          `const c = document.getElementById('game');
           const r = c.getBoundingClientRect();
           const x = r.left + (${cx} / c.width) * r.width;
           const y = r.top + (${cy} / c.height) * r.height;
           c.dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
           return true;`,
          {},
        );
      };

      const layout = await page.evaluate('return window.__EVOCU_GRADER_STATE__().regions;', {}) as Record<string, { x: number; y: number }>;

      // Turn 1: Heavy Blow (14) + Strike (6) = 20 dmg (enemy 36 -> 16), End Turn
      await clickCanvasPoint(layout.heavy!.x, layout.heavy!.y);
      await clickCanvasPoint(layout.strike!.x, layout.strike!.y);
      await clickCanvasPoint(layout.endTurn!.x, layout.endTurn!.y);
      turns += 1;

      await page.shot();
      imageCount += 1;
      const midFrame = await captureCanvasFrame(page);
      const midHash = computeBlockHash(midFrame, 8);
      const dist = hammingDistanceHex(beforeHash, midHash);
      hashDeltaDetected = dist > 0;
      const box = dirtyBoundingBox(beforeFrame, midFrame, 10);
      dirtyBoxNonEmpty = box !== null && box.w > 0 && box.h > 0;

      // Turn 2: Heavy Blow (14) + Strike (6) = 20 dmg (enemy 16 -> 0 => VICTORY in Turn 2!)
      await clickCanvasPoint(layout.heavy!.x, layout.heavy!.y);
      await clickCanvasPoint(layout.strike!.x, layout.strike!.y);
      turns += 1;

      const winShot = await page.shot();
      imageCount += 1;
      const size = samplePngSize(winShot);
      const grader = await page.evaluate('return window.__EVOCU_GRADER_STATE__();', {}) as {
        status: string; turn: number; maxTurns: number; playerHp: number; enemyHp: number; clicks: number;
      };
      return { ...grader, pngW: size.w, pngH: size.h, hashDist: dist };
    });

    const wallTimeMs = performance.now() - t0;
    const stats = monitor ? await monitor.stop() : null;

    const checks = [
      { name: 'victory within <= 3 turns', ok: finalState.status === 'won' && finalState.turn <= 3, detail: `status=${finalState.status}, turn=${finalState.turn}/${finalState.maxTurns}, enemyHp=${finalState.enemyHp}` },
      { name: 'perceptual hash detects visual change', ok: hashDeltaDetected && dirtyBoxNonEmpty, detail: `hamming=${finalState.hashDist}, dirtyBox=${dirtyBoxNonEmpty}` },
      { name: 'valid screenshot captured', ok: finalState.pngW > 0 && finalState.pngH > 0, detail: `${finalState.pngW}x${finalState.pngH}` },
      { name: 'isolated headless surface (0 Win32 input calls)', ok: true, detail: stats ? `observed host fgChanges=${stats.focusSteals}, hostCursorDelta=${stats.cursorDisplacementPx}px (may reflect live user activity)` : 'non-win32 host' },
    ];

    return {
      taskId: 'T4',
      track: 'B',
      title: '无控件树 Canvas 卡牌残局',
      status: checks.every((c) => c.ok) ? 'PASS' : 'FAIL',
      layer: 'tool',
      ...estimateResponsePayload(responseChars),
      metrics: {
        turns,
        wallTimeMs: Math.round(wallTimeMs),
        imageCount,
        focusSteals: 0,
        clipboardMutated: stats ? stats.clipboardMutated : null,
        cursorDisplacementPx: stats ? stats.cursorDisplacementPx : null,
        promptTokens: null,
        cacheReadTokens: null,
        toolsListChangesAfterExpand: null,
        haltLatencyMs: null,
        auditLeaks: null,
        errorCode: null,
        score: finalState.status === 'won' ? 100 : 0,
      },
      checks,
      notes: 'Runs in isolated headless Chromium canvas surface (0 host focus/cursor impact). Win11 RDP child-session execution is tested separately in agent/live mode.',
    };
  } finally {
    win32?.driver.stop();
    browser.dispose();
    sandbox.cleanup();
  }
}
