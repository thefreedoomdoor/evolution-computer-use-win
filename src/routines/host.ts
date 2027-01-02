// src/routines/host.ts
// Cross-process single-owner lifecycle host for the v1.0.0 unattended Routines scheduler.
// Mirrors BridgeHost: stays completely idle when `routines.json` is disabled, acquires
// `<dataDir>/routines-owner.lock` so competing MCP processes never duplicate scheduled runs,
// and consumes `runNow` control signals written by the DSH settings page.
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isProcessAlive } from '../browser/bridgeHost.ts';
import {
  ROUTINES_CONTROL_FILE,
  readRoutinesConfig,
} from './store.ts';
import {
  createRoutineScheduler,
  type RoutineSchedulerDeps,
} from './scheduler.ts';

export const ROUTINES_OWNER_LOCK_FILE = 'routines-owner.lock';
export const DEFAULT_ROUTINE_HOST_POLL_MS = 2000;

export interface RoutineHostOptions extends RoutineSchedulerDeps {
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function createRoutineHost(options: RoutineHostOptions) {
  const { dataDir } = options;
  const selfPid = options.pid ?? process.pid;
  const pidAlive = options.isPidAlive ?? isProcessAlive;
  const pollMs = Math.max(50, options.pollMs ?? DEFAULT_ROUTINE_HOST_POLL_MS);
  const lockPath = join(dataDir, ROUTINES_OWNER_LOCK_FILE);

  const scheduler = createRoutineScheduler({ ...options, pollMs });
  let ownsLock = false;
  let lastControlAt = '';
  let timer: ReturnType<typeof setInterval> | undefined;
  let syncing: Promise<void> | undefined;
  let stopped = false;

  function readLockPid(): number | null {
    try {
      const raw = JSON.parse(readFileSync(lockPath, 'utf8').replace(/^\uFEFF/, '')) as unknown;
      if (isRecord(raw) && typeof raw['pid'] === 'number' && Number.isSafeInteger(raw['pid']) && raw['pid'] > 0) {
        return raw['pid'];
      }
      return null;
    } catch {
      return null;
    }
  }

  function tryAcquireLock(): boolean {
    if (ownsLock) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(lockPath, 'wx');
        try {
          writeFileSync(fd, JSON.stringify({ pid: selfPid, startedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
        } finally {
          closeSync(fd);
        }
        ownsLock = true;
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return false;
        const holder = readLockPid();
        if (holder === selfPid) { ownsLock = true; return true; }
        if (holder !== null && pidAlive(holder)) return false;
        try { rmSync(lockPath, { force: true }); } catch { return false; }
      }
    }
    return false;
  }

  function releaseLock(): void {
    if (!ownsLock) return;
    ownsLock = false;
    const holder = readLockPid();
    if (holder === selfPid || holder === null) {
      try { rmSync(lockPath, { force: true }); } catch { /* best effort */ }
    }
  }

  async function consumeControl(): Promise<void> {
    const controlPath = join(dataDir, ROUTINES_CONTROL_FILE);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(controlPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return;
    }
    if (!isRecord(raw)) return;
    const at = typeof raw['at'] === 'string' ? raw['at'] : '';
    if (at && at === lastControlAt) return;
    if (at) lastControlAt = at;
    try { rmSync(controlPath, { force: true }); } catch { /* best effort */ }
    if (raw['action'] === 'runNow' && typeof raw['jobId'] === 'string' && raw['jobId'].trim()) {
      await scheduler.runNow(raw['jobId'].trim()).catch(() => { /* failure is already persisted in runs dir */ });
    }
  }

  async function doSync(): Promise<void> {
    if (stopped) return;
    const config = readRoutinesConfig(dataDir);
    if (!config.enabled) {
      releaseLock();
      return;
    }
    if (!tryAcquireLock()) return;
    await consumeControl();
    await scheduler.tick();
  }

  function sync(): Promise<void> {
    if (syncing) return syncing;
    const run = doSync().catch(() => { /* keep host alive; retry on next poll */ });
    syncing = run;
    void run.finally(() => {
      if (syncing === run) syncing = undefined;
    });
    return run;
  }

  return {
    isOwner: () => ownsLock,
    sync,
    runNow: (jobId: string) => scheduler.runNow(jobId),
    markRepaired: (procedurePath: string, version?: number) => scheduler.markRepaired(procedurePath, version),
    snapshot: () => scheduler.snapshot(),
    start(): void {
      if (stopped || timer) return;
      void sync();
      timer = setInterval(() => { void sync(); }, pollMs);
      timer.unref?.();
    },
    stop(): void {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      scheduler.stop();
      releaseLock();
    },
  };
}

export type RoutineHost = ReturnType<typeof createRoutineHost>;
