// src/desktop/desktopLock.ts
// 轻量跨进程桌面互斥锁：防止 onAlarm 定时任务与交互式会话并发交错键鼠输入。
// 基于原子创建（O_CREAT | O_EXCL）锁文件 + 随机 token（防 PID 复用误删）+
// 心跳续租（防止长 batch 执行中途租约过期被抢锁）。
// Windows 下 process.kill(pid, 0) 报 EPERM 必须判为进程存活。

import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const DESKTOP_LOCK_FILE = 'desktop.lock';
export const DEFAULT_DESKTOP_LOCK_LEASE_MS = 15_000;

export interface DesktopLockRecord {
  pid: number;
  token: string;
  owner: string;
  acquiredAt: number;
  expiresAt: number;
  mode?: string;
}

export interface DesktopLockOptions {
  /** 锁文件路径；若传 dataDir，自动拼成 <dataDir>/desktop.lock。 */
  file?: string;
  dataDir?: string;
  /** 占用来源说明，例如 'interactive' / 'routines'。 */
  owner: string;
  mode?: string;
  /** 租约时长（毫秒），默认 15s；心跳按 leaseMs / 3 自动续租。 */
  leaseMs?: number;
  /** 可注入时钟与 PID 探测（供单测使用）。 */
  pid?: number;
  now?: () => number;
  isPidAlive?: (pid: number) => boolean;
  /** 是否启动后台心跳定时器（默认 true）。 */
  heartbeat?: boolean;
  /** 退避等待（供单测注入，避免真的等）。 */
  sleep?: (ms: number) => void;
  /** 判定旧锁过期后、重读确认并抢占前的测试钩子（模拟并发抢占）。 */
  beforeReclaim?: () => void;
}

export interface DesktopLockHandle {
  file: string;
  token: string;
  pid: number;
  renew(): boolean;
  release(): void;
  /** 心跳续租或显式 renew 失败后变 false；调用方在继续下一步前必须检查。 */
  isHeld(): boolean;
  /** 失锁原因；仍持有时为空串。 */
  lostReason(): string;
}

export class DesktopBusyError extends Error {
  readonly code = 'DESKTOP_BUSY';
  readonly holderPid: number;
  readonly holderOwner: string;
  readonly acquiredAt: number;
  readonly expiresAt: number;
  constructor(holder: DesktopLockRecord, now: number) {
    const heldSec = Math.max(0, Math.round((now - holder.acquiredAt) / 1000));
    const modePart = holder.mode ? `，模式=${holder.mode}` : '';
    super(`DESKTOP_BUSY: 桌面正被另一个任务占用（PID=${holder.pid}，来源=${holder.owner}${modePart}，已持续 ${heldSec}s），请稍后重试或先停止占用任务。`);
    this.name = 'DesktopBusyError';
    this.holderPid = holder.pid;
    this.holderOwner = holder.owner;
    this.acquiredAt = holder.acquiredAt;
    this.expiresAt = holder.expiresAt;
  }
}

/** Windows 下 EPERM 代表进程存在但无权发信号，必须判为存活。 */
export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function resolveLockFile(options: DesktopLockOptions): string {
  if (options.file) return options.file;
  if (options.dataDir) return join(options.dataDir, DESKTOP_LOCK_FILE);
  throw new Error('acquireDesktopLock 需要提供 file 或 dataDir');
}

function readRecord(file: string): DesktopLockRecord | undefined {
  try {
    const raw = readFileSync(file, 'utf8').trim();
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<DesktopLockRecord>;
    if (
      typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 ||
      typeof parsed.token !== 'string' || !parsed.token ||
      typeof parsed.owner !== 'string' ||
      typeof parsed.acquiredAt !== 'number' || !Number.isFinite(parsed.acquiredAt) ||
      typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)
    ) {
      return undefined;
    }
    return parsed as DesktopLockRecord;
  } catch {
    return undefined;
  }
}

function atomicWriteRecord(file: string, record: DesktopLockRecord): void {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, JSON.stringify(record), 'utf8');
  try {
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw error;
  }
}

const MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 15;

function defaultSleep(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms)); } catch { /* ignore */ }
}

function busyError(message: string): Error & { code: string } {
  const error = new Error(`DESKTOP_BUSY: ${message}`) as Error & { code: string };
  error.code = 'DESKTOP_BUSY';
  return error;
}

function lockLostError(handle: DesktopLockHandle): Error & { code: string } {
  const error = new Error(`DESKTOP_LOCK_LOST: 桌面互斥锁已失效（${handle.lostReason() || '租约未续上'}），这一步可能与其他任务交错，请重试。`) as Error & { code: string };
  error.code = 'DESKTOP_LOCK_LOST';
  return error;
}

/**
 * 尝试原子获取跨进程桌面互斥锁。
 * - 若已有存活且未过期的锁，抛 DesktopBusyError（DESKTOP_BUSY）。
 * - 若锁已过期或持有者 PID 已死亡，重读确认仍是同一把旧锁后才改名抢占。
 * - 空文件/半写入文件按 busy 退避重试，绝不搬走别人可能刚创建的新锁。
 */
export function acquireDesktopLock(options: DesktopLockOptions): DesktopLockHandle {
  const file = resolveLockFile(options);
  const pid = options.pid ?? process.pid;
  const nowFn = options.now ?? Date.now;
  const aliveFn = options.isPidAlive ?? defaultIsPidAlive;
  const sleepFn = options.sleep ?? defaultSleep;
  const leaseMs = Math.max(500, Math.round(options.leaseMs ?? DEFAULT_DESKTOP_LOCK_LEASE_MS));
  const token = randomBytes(12).toString('hex');
  mkdirSync(dirname(file), { recursive: true });

  const makeRecord = (at: number): DesktopLockRecord => ({
    pid,
    token,
    owner: options.owner,
    acquiredAt: at,
    expiresAt: at + leaseMs,
    ...(options.mode ? { mode: options.mode } : {}),
  });
  /** A lock is reclaimable only when its holder is dead or its lease has expired. */
  const isStale = (holder: DesktopLockRecord, at: number): boolean => !(aliveFn(holder.pid) && at < holder.expiresAt);
  const retry = (attempt: number): boolean => {
    if (attempt + 1 >= MAX_ATTEMPTS) return false;
    sleepFn(RETRY_BASE_MS * (attempt + 1));
    return true;
  };

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const at = nowFn();
    const record = makeRecord(at);
    try {
      const fd = openSync(file, 'wx');
      try {
        writeSync(fd, JSON.stringify(record));
      } finally {
        closeSync(fd);
      }
      let released = false;
      let lost = false;
      let reason = '';
      const markLost = (why: string): void => { if (!lost) { lost = true; reason = why; } };
      const renew = (): boolean => {
        if (released) return false;
        if (lost) return false;
        const current = readRecord(file);
        if (!current) { markLost('锁文件已被删除或内容损坏，无法续租'); return false; }
        if (current.token !== token) { markLost('锁已被另一个任务接管'); return false; }
        try {
          atomicWriteRecord(file, { ...current, expiresAt: nowFn() + leaseMs });
          return true;
        } catch (error) {
          markLost('续租写入失败：' + (error instanceof Error ? error.message : String(error)));
          return false;
        }
      };
      const timer = options.heartbeat === false
        ? undefined
        : setInterval(() => { renew(); }, Math.max(200, Math.floor(leaseMs / 3)));
      timer?.unref?.();
      const release = (): void => {
        if (released) return;
        released = true;
        if (timer) clearInterval(timer);
        const current = readRecord(file);
        if (!current || current.token !== token) return;
        try { unlinkSync(file); } catch { /* already removed */ }
      };
      return { file, token, pid, renew, release, isHeld: () => !released && !lost, lostReason: () => reason };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }

    const holder = readRecord(file);
    if (!holder) {
      // Empty or half-written lock file: another process may be creating or renewing it. Back off and retry; never
      // move it away, or a lock that just finished writing would be stolen.
      if (retry(attempt)) continue;
      throw busyError('桌面锁文件为空或正在写入（可能是另一个任务刚创建锁），请稍后重试。');
    }
    const atCheck = nowFn();
    if (!isStale(holder, atCheck)) throw new DesktopBusyError(holder, atCheck);

    if (options.beforeReclaim) options.beforeReclaim();
    // Re-read before reclaiming: only the same token, still stale, may be moved.
    const again = readRecord(file);
    if (!again) {
      if (retry(attempt)) continue;
      throw busyError('桌面锁文件为空或正在写入（可能是另一个任务刚创建锁），请稍后重试。');
    }
    if (again.token !== holder.token) {
      // Someone replaced the stale lock while we were deciding: re-evaluate instead of moving their new lock.
      if (retry(attempt)) continue;
      throw new DesktopBusyError(again, nowFn());
    }
    const atAgain = nowFn();
    if (!isStale(again, atAgain)) throw new DesktopBusyError(again, atAgain);

    const stale = `${file}.${randomBytes(4).toString('hex')}.stale`;
    try {
      renameSync(file, stale);
    } catch {
      // Another process handled it first; re-evaluate on the next attempt.
      if (retry(attempt)) continue;
      continue;
    }
    const moved = readRecord(stale);
    if (moved && moved.token !== holder.token) {
      // A fresh lock slipped in between our last read and the rename: put it back and report contention.
      try { renameSync(stale, file); } catch { /* ignore */ }
      if (retry(attempt)) continue;
      throw new DesktopBusyError(moved, nowFn());
    }
    try { unlinkSync(stale); } catch { /* ignore */ }
  }

  const last = readRecord(file);
  if (last) throw new DesktopBusyError(last, nowFn());
  throw busyError('获取桌面互斥锁失败，请重试。');
}

/** 在跨进程桌面互斥锁保护下执行异步任务，自动续租并在结束时归还锁；失锁时中止并报错。 */
export async function withDesktopLock<T>(options: DesktopLockOptions, fn: (handle: DesktopLockHandle) => Promise<T>): Promise<T> {
  const handle = acquireDesktopLock(options);
  try {
    if (!handle.isHeld()) throw lockLostError(handle);
    const value = await fn(handle);
    if (!handle.isHeld()) throw lockLostError(handle);
    return value;
  } finally {
    handle.release();
  }
}
