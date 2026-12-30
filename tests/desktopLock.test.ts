// tests/desktopLock.test.ts
// M1: cross-process desktop mutex tests (atomic acquire, DESKTOP_BUSY contention, EPERM=alive,
// heartbeat lease renewal, token-based PID-reuse protection, stale lock reclamation).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireDesktopLock,
  defaultIsPidAlive,
  DesktopBusyError,
  withDesktopLock,
  type DesktopLockHandle,
  type DesktopLockRecord,
} from '../src/desktop/desktopLock.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'evocu-lock-'));
}

test('withDesktopLock acquires atomically, writes record, and removes lock on exit', async () => {
  const dir = tempDir();
  try {
    let lockPath = '';
    const value = await withDesktopLock({ dataDir: dir, owner: 'interactive', mode: 'background', heartbeat: false }, async (handle) => {
      lockPath = handle.file;
      assert.equal(existsSync(lockPath), true);
      const record = JSON.parse(readFileSync(lockPath, 'utf8')) as DesktopLockRecord;
      assert.equal(record.pid, process.pid);
      assert.equal(record.token, handle.token);
      assert.equal(record.owner, 'interactive');
      assert.equal(record.mode, 'background');
      return 42;
    });
    assert.equal(value, 42);
    assert.equal(existsSync(lockPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acquireDesktopLock rejects concurrent live holder with DESKTOP_BUSY', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    const now = 1_000_000;
    const first = acquireDesktopLock({ file, owner: 'routines', mode: 'background', pid: 1234, leaseMs: 10_000, now: () => now, isPidAlive: () => true, heartbeat: false });
    try {
      assert.throws(
        () => acquireDesktopLock({ file, owner: 'interactive', pid: 5678, leaseMs: 10_000, now: () => now + 2_000, isPidAlive: () => true, heartbeat: false }),
        (error: unknown) => {
          assert.equal(error instanceof DesktopBusyError, true);
          const busy = error as DesktopBusyError;
          assert.equal(busy.code, 'DESKTOP_BUSY');
          assert.equal(busy.holderPid, 1234);
          assert.equal(busy.holderOwner, 'routines');
          assert.match(busy.message, /DESKTOP_BUSY/);
          assert.match(busy.message, /PID=1234/);
          assert.match(busy.message, /routines/);
          assert.match(busy.message, /2s/);
          return true;
        },
      );
    } finally {
      first.release();
    }
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renew extends lease and token guard prevents deleting or overwriting a replacement lock', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    let clock = 10_000;
    const first = acquireDesktopLock({ file, owner: 'batch', pid: 111, leaseMs: 5_000, now: () => clock, isPidAlive: () => true, heartbeat: false });
    clock = 14_000;
    assert.equal(first.renew(), true);
    const renewed = JSON.parse(readFileSync(file, 'utf8')) as DesktopLockRecord;
    assert.equal(renewed.expiresAt, 19_000);

    // Simulate expiry + PID reuse by a new owner with a fresh token.
    const second = acquireDesktopLock({ file, owner: 'interactive', pid: 111, leaseMs: 5_000, now: () => 25_000, isPidAlive: () => true, heartbeat: false });
    assert.notEqual(second.token, first.token);
    // Stale holder must neither renew nor delete the new holder's lock.
    assert.equal(first.renew(), false);
    first.release();
    assert.equal(existsSync(file), true);
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as DesktopLockRecord).token, second.token);
    second.release();
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stale lock with dead PID is atomically reclaimed', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    const dead: DesktopLockRecord = { pid: 99999, token: 'dead', owner: 'crashed', acquiredAt: 1000, expiresAt: 99_999 };
    writeFileSync(file, JSON.stringify(dead), 'utf8');
    const handle = acquireDesktopLock({ file, owner: 'fresh', pid: 222, now: () => 2000, isPidAlive: (pid) => pid === 222, heartbeat: false });
    assert.equal(handle.pid, 222);
    handle.release();
    assert.equal(existsSync(file), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an empty or half-written lock file is busy: retried with backoff, never moved away', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    writeFileSync(file, '', 'utf8');
    const sleeps: number[] = [];
    assert.throws(
      () => acquireDesktopLock({ file, owner: 'me', heartbeat: false, now: () => 1000, isPidAlive: () => true, sleep: ms => sleeps.push(ms) }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'DESKTOP_BUSY');
        assert.equal((error as Error).message, 'DESKTOP_BUSY: 桌面锁文件为空或正在写入（可能是另一个任务刚创建锁），请稍后重试。');
        return true;
      },
    );
    assert.deepEqual(sleeps, [15, 30, 45], 'busy backoff retries three times instead of stealing');
    assert.equal(readFileSync(file, 'utf8'), '', 'the empty file is left untouched');

    writeFileSync(file, '{"pid":', 'utf8');
    assert.throws(
      () => acquireDesktopLock({ file, owner: 'me', heartbeat: false, now: () => 1000, isPidAlive: () => true, sleep: () => {} }),
      (error: unknown) => (error as { code?: string }).code === 'DESKTOP_BUSY',
    );
    assert.equal(readFileSync(file, 'utf8'), '{"pid":', 'the half-written file is left untouched');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a lock that finishes writing during backoff is seen as a live holder, not stolen', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    writeFileSync(file, '', 'utf8');
    const live: DesktopLockRecord = { pid: 4242, token: 'live', owner: 'other', acquiredAt: 1000, expiresAt: 50_000 };
    let wrote = false;
    assert.throws(
      () => acquireDesktopLock({
        file, owner: 'me', pid: 1, heartbeat: false, now: () => 2000, isPidAlive: () => true,
        sleep: () => { if (!wrote) { wrote = true; writeFileSync(file, JSON.stringify(live), 'utf8'); } },
      }),
      (error: unknown) => {
        assert.equal(error instanceof DesktopBusyError, true);
        assert.equal((error as DesktopBusyError).holderPid, 4242);
        return true;
      },
    );
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as DesktopLockRecord).token, 'live');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reclaiming a stale lock re-reads first and refuses to move a fresh lock that replaced it', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    const dead: DesktopLockRecord = { pid: 99999, token: 'dead', owner: 'crashed', acquiredAt: 1000, expiresAt: 1500 };
    const fresh: DesktopLockRecord = { pid: 4242, token: 'fresh', owner: 'other', acquiredAt: 2000, expiresAt: 60_000 };
    writeFileSync(file, JSON.stringify(dead), 'utf8');
    let swapped = false;
    assert.throws(
      () => acquireDesktopLock({
        file, owner: 'me', pid: 2, heartbeat: false, now: () => 3000, isPidAlive: () => true, sleep: () => {},
        beforeReclaim: () => { if (!swapped) { swapped = true; writeFileSync(file, JSON.stringify(fresh), 'utf8'); } },
      }),
      (error: unknown) => {
        assert.equal(error instanceof DesktopBusyError, true);
        assert.equal((error as DesktopBusyError).holderPid, 4242);
        return true;
      },
    );
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as DesktopLockRecord).token, 'fresh', 'the fresh lock was never moved or deleted');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed explicit renew marks the handle lost and release cannot touch a replacement lock', () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    const handle = acquireDesktopLock({ file, owner: 'batch', pid: 111, leaseMs: 5_000, now: () => 1000, isPidAlive: () => true, heartbeat: false });
    assert.equal(handle.isHeld(), true);
    assert.equal(handle.lostReason(), '');
    assert.equal(handle.renew(), true);
    rmSync(file);
    assert.equal(handle.renew(), false);
    assert.equal(handle.isHeld(), false);
    assert.equal(handle.lostReason(), '锁文件已被删除或内容损坏，无法续租');
    assert.equal(handle.renew(), false, 'a lost handle stays lost');
    handle.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a heartbeat renewal failure marks the lock lost and withDesktopLock reports failure instead of success', async () => {
  const dir = tempDir();
  try {
    const file = join(dir, 'desktop.lock');
    const now = 10_000;
    let handleRef: DesktopLockHandle | undefined;
    await assert.rejects(
      withDesktopLock({ file, owner: 'batch', pid: process.pid, leaseMs: 600, now: () => now, isPidAlive: () => true }, async handle => {
        handleRef = handle;
        assert.equal(handle.isHeld(), true);
        const taken: DesktopLockRecord = { pid: process.pid, token: 'other', owner: 'other', acquiredAt: now, expiresAt: now + 60_000 };
        writeFileSync(file, JSON.stringify(taken), 'utf8');
        for (let i = 0; i < 40 && handle.isHeld(); i += 1) await new Promise(resolve => setTimeout(resolve, 50));
        assert.equal(handle.isHeld(), false);
        assert.equal(handle.lostReason(), '锁已被另一个任务接管');
        return 'done';
      }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'DESKTOP_LOCK_LOST');
        assert.match((error as Error).message, /^DESKTOP_LOCK_LOST: /);
        return true;
      },
    );
    assert.ok(handleRef);
    assert.equal(handleRef!.isHeld(), false);
    assert.equal((JSON.parse(readFileSync(file, 'utf8')) as DesktopLockRecord).token, 'other', 'release must not delete the new holder');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('defaultIsPidAlive treats EPERM as alive (Windows permission boundary)', () => {
  const orig = process.kill;
  try {
    process.kill = ((_pid: number, _sig?: string | number) => {
      const err = new Error('operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    }) as typeof process.kill;
    assert.equal(defaultIsPidAlive(4321), true);

    process.kill = ((_pid: number, _sig?: string | number) => {
      const err = new Error('no such process') as NodeJS.ErrnoException;
      err.code = 'ESRCH';
      throw err;
    }) as typeof process.kill;
    assert.equal(defaultIsPidAlive(4321), false);
  } finally {
    process.kill = orig;
  }
});
