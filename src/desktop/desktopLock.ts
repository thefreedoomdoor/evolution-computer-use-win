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
}

export interface DesktopLockHandle {
  file: string;
  token: string;
  pid: number;
  renew(): boolean;
  release(): void;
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

/**
 * 尝试原子获取跨进程桌面互斥锁。
 * - 若已有存活且未过期的锁，抛 DesktopBusyError（DESKTOP_BUSY）。
 * - 若锁已过期或持有者 PID 已死亡（且不是正在创建中的空文件），原子改名抢占。
 */
export function acquireDesktopLock(options: DesktopLockOptions): DesktopLockHandle {
  const file = resolveLockFile(options);
  const pid = options.pid ?? process.pid;
  const nowFn = options.now ?? Date.now;
  const aliveFn = options.isPidAlive ?? defaultIsPidAlive;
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

  for (let attempt = 0; attempt < 3; attempt += 1) {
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
      const renew = (): boolean => {
        if (released) return false;
        const current = readRecord(file);
        if (!current || current.token !== token) return false;
        try {
          atomicWriteRecord(file, { ...current, expiresAt: nowFn() + leaseMs });
          return true;
        } catch {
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
      return { file, token, pid, renew, release };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error;
    }

    const holder = readRecord(file);
    if (holder) {
      const alive = aliveFn(holder.pid);
      const expired = at >= holder.expiresAt;
      if (alive && !expired) throw new DesktopBusyError(holder, at);
    } else if (attempt === 0) {
      // 文件刚被另一进程创建但内容尚未落盘时给极短让步再判定
      continue;
    }

    const stale = `${file}.${randomBytes(4).toString('hex')}.stale`;
    try {
      renameSync(file, stale);
      try { unlinkSync(stale); } catch { /* ignore */ }
    } catch {
      // 另一进程抢先处理，进入下轮重读
    }
  }

  const last = readRecord(file);
  if (last) throw new DesktopBusyError(last, nowFn());
  throw new Error('DESKTOP_BUSY: 获取桌面互斥锁失败，请重试。');
}

/** 在跨进程桌面互斥锁保护下执行异步任务，自动续租并在结束时归还锁。 */
export async function withDesktopLock<T>(options: DesktopLockOptions, fn: (handle: DesktopLockHandle) => Promise<T>): Promise<T> {
  const handle = acquireDesktopLock(options);
  try {
    return await fn(handle);
  } finally {
    handle.release();
  }
}
