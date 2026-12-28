// bench/evocu-bench/lib/harness.ts
// Isolated benchmark sandbox helper: never touches real ~/.evolution-computer-use or user profile.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createBrowser, type Browser } from '../../../src/browser/browser.ts';
import { createDesktopDriver, type DesktopDriver } from '../../../src/desktop/driver.ts';
import { Faults } from '../../../src/shared/faults.ts';

export interface BenchSandbox {
  root: string;
  dataDir: string;
  auditDir: string;
  proceduresDir: string;
  profileDir: string;
  policiesFile: string;
  stopFile: string;
  setStopped(stopped: boolean): void;
  isStopped(): boolean;
  cleanup(): void;
}

export function createSandbox(tag: string): BenchSandbox {
  const root = mkdtempSync(join(tmpdir(), `evocu-bench-${tag}-`));
  const dataDir = join(root, 'data');
  const auditDir = join(root, 'audit');
  const proceduresDir = join(root, 'procedures');
  const profileDir = join(root, 'browser-profile');
  const policiesFile = join(root, 'app-policies.json');
  const stopFile = join(dataDir, 'desktop-stopped');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(auditDir, { recursive: true });
  mkdirSync(proceduresDir, { recursive: true });
  mkdirSync(profileDir, { recursive: true });

  let stopped = false;
  return {
    root,
    dataDir,
    auditDir,
    proceduresDir,
    profileDir,
    policiesFile,
    stopFile,
    setStopped(val: boolean) {
      stopped = val;
      if (val) writeFileSync(stopFile, new Date().toISOString(), 'utf8');
      else rmSync(stopFile, { force: true });
    },
    isStopped() {
      return stopped;
    },
    cleanup() {
      try { rmSync(root, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    },
  };
}

export function createBenchBrowser(sandbox: BenchSandbox): { browser: Browser; faults: Faults } {
  const faults = new Faults();
  const browser = createBrowser({
    profileDir: sandbox.profileDir,
    dataDir: sandbox.dataDir,
    faults,
    allowSystemFallback: false,
  });
  return { browser, faults };
}

export function createBenchDriver(): { driver: DesktopDriver; faults: Faults } {
  const faults = new Faults();
  const driver = createDesktopDriver({
    faults,
    as: { fault: 'bench-helper', name: 'EvoCU-Bench 助手', stopped: 'EvoCU-Bench 助手已停' },
  });
  return { driver, faults };
}

export function spawnWinFormsTarget(scriptPath: string, args: string[]): ChildProcess {
  return spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
    { stdio: 'ignore', windowsHide: true },
  );
}

export async function killProcess(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try { proc.kill(); } catch { /* ignore */ }
  await new Promise<void>((resolve) => {
    const t = setTimeout(resolve, 1500);
    t.unref?.();
    proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}
