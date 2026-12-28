// bench/evocu-bench/lib/focusMonitor.ts
// Passive Win32 monitor using the existing helper (no hooks, never steals focus or mutates clipboard).

import type { DesktopDriver } from '../../../src/desktop/driver.ts';

export interface PassiveSnapshot {
  foreground: number;
  clipboard: string;
  cursor: [number, number];
}

export interface PassiveMonitor {
  start(): Promise<void>;
  sample(): Promise<void>;
  stop(): Promise<{
    focusSteals: number;
    targetFocusSteals: number;
    clipboardMutated: number;
    cursorDisplacementPx: number;
    initial: PassiveSnapshot;
    final: PassiveSnapshot;
  }>;
}

async function readSnapshot(driver: DesktopDriver): Promise<PassiveSnapshot> {
  const winRes = await driver.call('windows', {}) as { foreground?: number };
  let clipboard = '';
  try {
    const clipRes = await driver.call('clipget', {}) as { text?: string };
    clipboard = typeof clipRes?.text === 'string' ? clipRes.text : '';
  } catch {
    clipboard = '';
  }
  const curRes = await driver.call('cursor', {}) as { cursor?: number[] };
  const c = Array.isArray(curRes?.cursor) ? curRes.cursor : [0, 0];
  return {
    foreground: Number(winRes?.foreground ?? 0),
    clipboard,
    cursor: [Number(c[0] ?? 0), Number(c[1] ?? 0)],
  };
}

export function createPassiveMonitor(driver: DesktopDriver, targetHwnd?: number): PassiveMonitor {
  let initial: PassiveSnapshot = { foreground: 0, clipboard: '', cursor: [0, 0] };
  let lastFg = 0;
  let lastClip = '';
  let focusSteals = 0;
  let targetFocusSteals = 0;
  let clipboardMutated = 0;
  let maxCursorDist = 0;

  const track = (snap: PassiveSnapshot) => {
    if (snap.foreground !== lastFg) {
      focusSteals += 1;
      if (targetHwnd && snap.foreground === targetHwnd) targetFocusSteals += 1;
      lastFg = snap.foreground;
    }
    if (snap.clipboard !== lastClip) {
      clipboardMutated += 1;
      lastClip = snap.clipboard;
    }
    const dx = snap.cursor[0] - initial.cursor[0];
    const dy = snap.cursor[1] - initial.cursor[1];
    const dist = Math.hypot(dx, dy);
    if (dist > maxCursorDist) maxCursorDist = dist;
  };

  return {
    async start() {
      initial = await readSnapshot(driver);
      lastFg = initial.foreground;
      lastClip = initial.clipboard;
      focusSteals = 0;
      targetFocusSteals = 0;
      clipboardMutated = 0;
      maxCursorDist = 0;
    },
    async sample() {
      track(await readSnapshot(driver));
    },
    async stop() {
      const final = await readSnapshot(driver);
      track(final);
      return {
        focusSteals,
        targetFocusSteals,
        clipboardMutated,
        cursorDisplacementPx: Math.round(maxCursorDist * 100) / 100,
        initial,
        final,
      };
    },
  };
}
