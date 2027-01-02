// src/browser/bridgeHost.ts
// Cross-process lifecycle host for BridgeBroker inside the MCP / computer-use process.
// Reads `<dataDir>/browser-bridge.json` (disabled by default: zero port, zero overhead),
// enforces a single-owner PID lock (`<dataDir>/bridge-owner.lock`) so multiple MCP processes
// sharing one dataDir never spawn competing brokers or steal each other's control signals,
// and consumes targeted control commands written by the DSH settings page in `<dataDir>/bridge-control.json`.
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BRIDGE_CONTROL_FILE,
  BRIDGE_OWNER_LOCK_FILE,
  BridgeBroker,
  DEFAULT_BRIDGE_TTL_MS,
  type BridgeSensitiveEvent,
} from './bridgeBroker.ts';

export const BROWSER_BRIDGE_PREF_FILE = 'browser-bridge.json';
export const DEFAULT_BRIDGE_POLL_MS = 1000;

export interface BrowserBridgePref {
  enabled: boolean;
  allowEval: boolean;
  ttlMinutes: number;
  pairingToken: string;
  halted: boolean;
}

export const DEFAULT_BROWSER_BRIDGE_PREF: BrowserBridgePref = {
  enabled: false,
  allowEval: false,
  ttlMinutes: 30,
  pairingToken: '',
  halted: false,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === 'EPERM';
  }
}

export function readBrowserBridgePref(dataDir: string): BrowserBridgePref {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, BROWSER_BRIDGE_PREF_FILE), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(raw)) return { ...DEFAULT_BROWSER_BRIDGE_PREF };
    const ttlRaw = typeof raw['ttlMinutes'] === 'number' && Number.isFinite(raw['ttlMinutes'])
      ? Math.round(Math.min(240, Math.max(1, raw['ttlMinutes'])))
      : 30;
    return {
      enabled: raw['enabled'] === true,
      allowEval: raw['allowEval'] === true,
      ttlMinutes: ttlRaw,
      pairingToken: typeof raw['pairingToken'] === 'string' && raw['pairingToken'].trim()
        ? raw['pairingToken'].trim().slice(0, 128)
        : '',
      halted: raw['halted'] === true,
    };
  } catch {
    return { ...DEFAULT_BROWSER_BRIDGE_PREF };
  }
}

export interface BridgeHostOptions {
  dataDir: string;
  pollMs?: number;
  port?: number;
  pid?: number;
  isPidAlive?: (pid: number) => boolean;
  onSensitiveBlocked?: (event: BridgeSensitiveEvent) => void;
  onHalt?: (reason: string) => void;
  onTabLocked?: (info: { tabId: string; reason: string }) => void;
}

export interface BridgeHost {
  broker(): BridgeBroker | undefined;
  isOwner(): boolean;
  sync(): Promise<void>;
  start(): void;
  stop(): Promise<void>;
}

export function createBridgeHost(options: BridgeHostOptions): BridgeHost {
  const { dataDir } = options;
  const selfPid = options.pid ?? process.pid;
  const pidAlive = options.isPidAlive ?? isProcessAlive;
  const pollMs = options.pollMs ?? DEFAULT_BRIDGE_POLL_MS;
  const lockPath = join(dataDir, BRIDGE_OWNER_LOCK_FILE);

  let activeBroker: BridgeBroker | undefined;
  let activeTtlMs = DEFAULT_BRIDGE_TTL_MS;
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

  function tryAcquireOwnerLock(): boolean {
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
        if (holder === selfPid) {
          ownsLock = true;
          return true;
        }
        if (holder !== null && pidAlive(holder)) {
          return false;
        }
        // Reclaim stale lock from a dead process or corrupt file.
        try { rmSync(lockPath, { force: true }); } catch { return false; }
      }
    }
    return false;
  }

  function releaseOwnerLock(): void {
    if (!ownsLock) return;
    ownsLock = false;
    const holder = readLockPid();
    if (holder === selfPid || holder === null) {
      try { rmSync(lockPath, { force: true }); } catch { /* best effort */ }
    }
  }

  function consumeControl(broker: BridgeBroker): void {
    const controlPath = join(dataDir, BRIDGE_CONTROL_FILE);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(controlPath, 'utf8').replace(/^\uFEFF/, ''));
    } catch {
      return;
    }
    if (!isRecord(raw)) return;
    // Never steal a control file addressed to another live broker process.
    const targetPid = raw['targetPid'];
    if (typeof targetPid === 'number' && Number.isSafeInteger(targetPid) && targetPid > 0 && targetPid !== selfPid && pidAlive(targetPid)) {
      return;
    }
    const at = typeof raw['at'] === 'string' ? raw['at'] : '';
    if (at && at === lastControlAt) return;
    if (at) lastControlAt = at;
    const action = raw['action'];
    if (action === 'rotateToken') {
      const requested = typeof raw['pairingToken'] === 'string' ? raw['pairingToken'] : undefined;
      broker.rotatePairingToken(requested);
    } else if (action === 'revoke') {
      const tabId = typeof raw['tabId'] === 'string' ? raw['tabId'].trim() : '';
      if (tabId) broker.revokeTab(tabId, '用户已在 DSH 设置页收回授权');
    } else if (action === 'halt') {
      broker.halt('用户在 DSH 设置页触发全局急停');
    } else if (action === 'clearHalt') {
      broker.clearHalt();
    }
    try { rmSync(controlPath, { force: true }); } catch { /* best effort */ }
  }

  async function doSync(): Promise<void> {
    if (stopped) return;
    const pref = readBrowserBridgePref(dataDir);
    if (!pref.enabled) {
      if (activeBroker) {
        const prev = activeBroker;
        activeBroker = undefined;
        await prev.stop();
      }
      releaseOwnerLock();
      return;
    }
    // Single-owner guard: only one MCP process per dataDir may listen and own bridge-port/state/control.
    if (!tryAcquireOwnerLock()) {
      if (activeBroker) {
        const prev = activeBroker;
        activeBroker = undefined;
        await prev.stop();
      }
      return;
    }
    const desiredTtlMs = pref.ttlMinutes * 60 * 1000;
    if (activeBroker && activeTtlMs !== desiredTtlMs) {
      const prev = activeBroker;
      activeBroker = undefined;
      await prev.stop();
    }
    if (!activeBroker) {
      activeTtlMs = desiredTtlMs;
      const broker = new BridgeBroker({
        dataDir,
        ...(options.port !== undefined ? { port: options.port } : {}),
        ...(pref.pairingToken ? { pairingToken: pref.pairingToken } : {}),
        defaultTtlMs: desiredTtlMs,
        allowEval: pref.allowEval,
        ...(options.onSensitiveBlocked ? { onSensitiveBlocked: options.onSensitiveBlocked } : {}),
        ...(options.onHalt ? { onHalt: options.onHalt } : {}),
        ...(options.onTabLocked ? { onTabLocked: options.onTabLocked } : {}),
      });
      await broker.start();
      if (stopped) {
        await broker.stop();
        releaseOwnerLock();
        return;
      }
      if (pref.halted) broker.halt('桥接处于急停状态（请在设置页点击「解除急停」）');
      activeBroker = broker;
      consumeControl(broker);
    } else {
      activeBroker.setAllowEval(pref.allowEval);
      if (pref.halted && !activeBroker.isHalted) {
        activeBroker.halt('用户在 DSH 设置页触发全局急停');
      }
      consumeControl(activeBroker);
    }
  }

  function sync(): Promise<void> {
    if (syncing) return syncing;
    const run = doSync().catch(() => { /* keep host running; next poll retries */ });
    syncing = run;
    void run.finally(() => {
      if (syncing === run) syncing = undefined;
    });
    return run;
  }

  return {
    broker: () => activeBroker,
    isOwner: () => ownsLock,
    sync,
    start(): void {
      if (stopped || timer) return;
      void sync();
      timer = setInterval(() => { void sync(); }, pollMs);
      timer.unref?.();
    },
    async stop(): Promise<void> {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (syncing) {
        await syncing.catch(() => {});
      }
      if (activeBroker) {
        const prev = activeBroker;
        activeBroker = undefined;
        await prev.stop();
      }
      releaseOwnerLock();
    },
  };
}
