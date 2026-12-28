import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { tryClaimOverlayLock, refreshOverlayLock, releaseOverlayLock, startThoughtOverlay } from '../src/desktop/overlay.ts';

const dir = () => mkdtempSync(join(tmpdir(), 'evocu-lock-'));

test('first claim wins, the same holder re-claims, another live pid is held', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    // hold it as this very process, so the holder is provably alive
    assert.equal(tryClaimOverlayLock(file, process.pid), 'claimed');
    assert.equal(parseInt(readFileSync(file, 'utf8'), 10), process.pid);
    // the same process asking again still owns it
    assert.equal(tryClaimOverlayLock(file, process.pid), 'claimed');
    // a different process must not steal a fresh lock held by a live pid
    assert.equal(tryClaimOverlayLock(file, 1111), 'held');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a dead holder is taken over', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    // a pid that is certainly not alive
    writeFileSync(file, '999999');
    assert.equal(tryClaimOverlayLock(file, 2222), 'claimed');
    assert.equal(parseInt(readFileSync(file, 'utf8'), 10), 2222);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a holder that stopped refreshing is stale after the window', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    writeFileSync(file, String(process.pid));
    // fresh: our own live pid holds it
    assert.equal(tryClaimOverlayLock(file, 3333), 'held');
    // pretend 10 minutes passed: the lock is stale, so takeover wins even for a live holder
    assert.equal(tryClaimOverlayLock(file, 3333, Date.now() + 600_000), 'claimed');
    // 抢下来的过期锁应该立刻删掉，数据目录里不能攒 .stale 垃圾
    assert.deepEqual(readdirSync(d).filter((n) => n.includes('.stale')), []);
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('refresh and release only touch your own lock', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    // hold it as this very process, so the holder is provably alive
    assert.equal(tryClaimOverlayLock(file, process.pid), 'claimed');
    assert.equal(refreshOverlayLock(file, process.pid), true);
    assert.equal(refreshOverlayLock(file, 5555), false);
    releaseOverlayLock(file, 5555);
    // not released: another pid still cannot claim a fresh lock held by a live process
    assert.equal(tryClaimOverlayLock(file, 6666), 'held');
    releaseOverlayLock(file, process.pid);
    assert.equal(tryClaimOverlayLock(file, 6666), 'claimed');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('refresh bumps the lock mtime and never truncates its content', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    assert.equal(tryClaimOverlayLock(file, process.pid), 'claimed');
    const size = statSync(file).size;
    for (let i = 1; i <= 200; i++) {
      assert.equal(refreshOverlayLock(file, process.pid, Date.now() + i * 1000), true);
      // 刷新期间内容必须始终是完整 pid：早先 writeFileSync 会截断成 0 字节，
      // 别的进程读到空串就把持锁者当成已死，两块浮窗因此来回倒手。
      assert.equal(readFileSync(file, 'utf8'), String(process.pid));
      assert.equal(statSync(file).size, size);
    }
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('an empty lock that was just created is not stolen, a stale one is', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    writeFileSync(file, '');
    const now = Date.now();
    // 刚创建、内容还没落盘：不能当成「持锁者已死」
    assert.equal(tryClaimOverlayLock(file, 4444, now), 'held');
    // 一秒后仍是空的（内容真丢了）：按过期接管
    assert.equal(tryClaimOverlayLock(file, 4444, now + 1000), 'claimed');
    assert.equal(readFileSync(file, 'utf8'), '4444');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('refresh by a foreign pid is refused and leaves the lock intact', () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  try {
    assert.equal(tryClaimOverlayLock(file, process.pid), 'claimed');
    assert.equal(refreshOverlayLock(file, 8888), false);
    assert.equal(readFileSync(file, 'utf8'), String(process.pid));
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('a concurrent reader never observes an empty lock while the holder refreshes', async () => {
  const d = dir();
  const file = join(d, 'overlay.lock');
  const { spawn } = await import('node:child_process');
  try {
    assert.equal(tryClaimOverlayLock(file, process.pid), 'claimed');
    const script = "const fs=require('node:fs');let n=0,bad=0;const end=Date.now()+1200;"
      + "while(Date.now()<end){n++;if(fs.readFileSync(process.argv[1],'utf8').trim()==='')bad++;}"
      + "process.stdout.write(JSON.stringify({n,bad}));";
    const child = spawn(process.execPath, ['-e', script, file], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    const timer = setInterval(() => { refreshOverlayLock(file, process.pid); }, 1);
    await new Promise((resolve) => child.on('close', resolve));
    clearInterval(timer);
    const result = JSON.parse(out) as { n: number; bad: number };
    assert.ok(result.n > 100, '读锁的进程应该有足够多的采样，实际 ' + result.n);
    assert.equal(result.bad, 0, '读锁的进程一次都不该读到空内容');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

test('release on a missing lock is quiet', () => {
  const d = dir();
  const file = join(d, 'nope.lock');
  try {
    releaseOverlayLock(file, 7777);
    assert.equal(tryClaimOverlayLock(file, 7777), 'claimed');
  } finally { rmSync(d, { recursive: true, force: true }); }
});

const delay = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
const waitFor = async (check: () => boolean, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out');
    await delay(10);
  }
};

type FakeMessage = { id?: number; command?: string; enabled?: boolean; [key: string]: unknown };

/** 假助手：不收 input 流之外的任何环境，收到命令就回带 id 的应答；不启动真实 PowerShell。 */
const makeFakeHelper = () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const events = new EventEmitter();
  const messages: FakeMessage[] = [];
  let killed = false;
  let buffer = '';
  const proc = Object.assign(events, {
    stdin, stdout, stderr,
    kill: () => { killed = true; events.emit('exit', 0, null); return true; },
  }) as unknown as ChildProcess;
  stdin.on('data', (chunk: Buffer | string) => {
    buffer += chunk.toString();
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let message: FakeMessage;
      try { message = JSON.parse(line) as FakeMessage; } catch { continue; }
      messages.push(message);
      if (message.id !== undefined) stdout.write(JSON.stringify({ id: message.id }) + '\n');
    }
  });
  return { proc, stdin, stdout, stderr, messages, isKilled: () => killed };
};

test('overlay spawns one helper on the first tick, forwards progress, and stop closes it', async () => {
  const d = dir();
  const lock = join(d, 'overlay.lock');
  const fake = makeFakeHelper();
  let spawns = 0;
  let overlay: ReturnType<typeof startThoughtOverlay> | undefined;
  try {
    overlay = startThoughtOverlay({
      activityFile: join(d, 'activity.json'),
      lockFile: lock,
      spawn: () => { spawns++; return fake.proc; },
    });
    await waitFor(() => spawns === 1);
    assert.equal(overlay.child, fake.proc);
    assert.equal(overlay.owning, true);
    assert.equal(readFileSync(lock, 'utf8'), String(process.pid));
    await waitFor(() => fake.messages.some((m) => m.command === 'progress'));
    const progress = fake.messages.find((m) => m.command === 'progress');
    assert.equal(progress?.enabled, false);
    assert.equal(progress?.command, 'progress');
    overlay.stop();
    await waitFor(() => fake.isKilled());
    assert.equal(overlay.child, undefined);
    assert.equal(overlay.owning, false);
    assert.equal(existsSync(lock), false);
  } finally {
    overlay?.stop();
    rmSync(d, { recursive: true, force: true });
  }
});

test('stop before the 500ms initial tick clears the timer: no spawn and no zombie lock', async () => {
  const d = dir();
  const lock = join(d, 'overlay.lock');
  const fake = makeFakeHelper();
  let spawns = 0;
  let overlay: ReturnType<typeof startThoughtOverlay> | undefined;
  try {
    overlay = startThoughtOverlay({
      activityFile: join(d, 'activity.json'),
      lockFile: lock,
      spawn: () => { spawns++; return fake.proc; },
    });
    assert.equal(spawns, 0);
    assert.equal(overlay.owning, false);
    overlay.stop();
    await delay(750);
    assert.equal(spawns, 0, 'stop 之后初始 500ms tick 不应再认领并启动助手');
    assert.equal(overlay.owning, false);
    assert.equal(overlay.child, undefined);
    assert.equal(existsSync(lock), false, 'stop 之后不应重新出现锁文件');
  } finally {
    overlay?.stop();
    rmSync(d, { recursive: true, force: true });
  }
});

test('stop after the first tick is idempotent and no later tick re-spawns the helper', async () => {
  const d = dir();
  const lock = join(d, 'overlay.lock');
  const fake = makeFakeHelper();
  let spawns = 0;
  let overlay: ReturnType<typeof startThoughtOverlay> | undefined;
  try {
    overlay = startThoughtOverlay({
      activityFile: join(d, 'activity.json'),
      lockFile: lock,
      spawn: () => { spawns++; return fake.proc; },
    });
    await waitFor(() => spawns === 1);
    overlay.stop();
    overlay.stop();
    await waitFor(() => fake.isKilled());
    assert.equal(existsSync(lock), false);
    await delay(1200);
    assert.equal(spawns, 1, '停止后后续 tick 不应再启动助手');
    assert.equal(overlay.owning, false);
    assert.equal(overlay.child, undefined);
    assert.equal(existsSync(lock), false);
  } finally {
    overlay?.stop();
    rmSync(d, { recursive: true, force: true });
  }
});

test('stdin write errors are listened for, settle pending commands, and stop still releases the lock', async () => {
  const d = dir();
  const lock = join(d, 'overlay.lock');
  const logs: string[] = [];
  const attempts: string[] = [];
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      attempts.push(chunk.toString());
      callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    },
  });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const events = new EventEmitter();
  let killed = false;
  const proc = Object.assign(events, {
    stdin, stdout, stderr,
    kill: () => { killed = true; events.emit('exit', 0, null); return true; },
  }) as unknown as ChildProcess;
  let overlay: ReturnType<typeof startThoughtOverlay> | undefined;
  try {
    overlay = startThoughtOverlay({
      activityFile: join(d, 'activity.json'),
      lockFile: lock,
      log: (text) => logs.push(text),
      spawn: () => proc,
    });
    await waitFor(() => attempts.length > 0);
    await delay(50);
    assert.ok(attempts.join('').includes('"command":"progress"'), '首次 tick 应尝试发送 progress');
    assert.ok(logs.some((line) => line.includes('stdin 写入失败')), 'stdin 错误应被监听并记录，实际 ' + JSON.stringify(logs));
    overlay.stop();
    await waitFor(() => killed);
    assert.equal(overlay.owning, false);
    assert.equal(overlay.child, undefined);
    assert.equal(existsSync(lock), false);
  } finally {
    overlay?.stop();
    rmSync(d, { recursive: true, force: true });
  }
});

test('fs.watch pushes activity.json updates far faster than the 3s heartbeat timer', async () => {
  const d = dir();
  const lock = join(d, 'overlay.lock');
  const activityFile = join(d, 'activity.json');
  const fake = makeFakeHelper();
  let overlay: ReturnType<typeof startThoughtOverlay> | undefined;
  try {
    overlay = startThoughtOverlay({
      activityFile,
      lockFile: lock,
      spawn: () => fake.proc,
    });
    await waitFor(() => fake.messages.some((m) => m.command === 'progress'));
    const start = Date.now();
    writeFileSync(activityFile, JSON.stringify({
      active: true,
      updatedAt: start,
      sessionId: 's1',
      turn: 1,
      progress: { status: 'running', step: 2, action: 'watch-fast' },
    }), 'utf8');
    await waitFor(() => fake.messages.some((m) => m.command === 'progress' && m.enabled === true && (m.progress as { action?: string })?.action === 'watch-fast'), 1200);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1200, `expected fs.watch push < 1200ms, got ${elapsed}ms`);
  } finally {
    overlay?.stop();
    rmSync(d, { recursive: true, force: true });
  }
});

test('onVisibility fires true/false transitions once in sync with thought/audit overlay', async () => {
  const d = dir();
  const lock = join(d, 'overlay.lock');
  const activityFile = join(d, 'activity.json');
  const fake = makeFakeHelper();
  const states: boolean[] = [];
  let overlay: ReturnType<typeof startThoughtOverlay> | undefined;
  try {
    overlay = startThoughtOverlay({
      activityFile,
      lockFile: lock,
      spawn: () => fake.proc,
      onVisibility: visible => states.push(visible),
    });
    await waitFor(() => fake.messages.some((m) => m.command === 'progress'));
    assert.deepEqual(states, [], 'starts hidden without spurious false');
    writeFileSync(activityFile, JSON.stringify({
      active: true,
      updatedAt: Date.now(),
      sessionId: 's1',
      turn: 1,
      progress: { status: 'running', step: 1, action: 'thinking' },
    }), 'utf8');
    await waitFor(() => states.length === 1, 1200);
    assert.deepEqual(states, [true]);
    // Updating while already visible does not duplicate the transition.
    writeFileSync(activityFile, JSON.stringify({
      active: true,
      updatedAt: Date.now(),
      sessionId: 's1',
      turn: 1,
      progress: { status: 'running', step: 2, action: 'acting' },
    }), 'utf8');
    await delay(150);
    assert.deepEqual(states, [true]);
    // Disabling overlay hides all three together.
    writeFileSync(activityFile, JSON.stringify({
      active: false,
      overlayEnabled: false,
      updatedAt: Date.now(),
    }), 'utf8');
    await waitFor(() => states.length === 2, 1200);
    assert.deepEqual(states, [true, false]);
  } finally {
    overlay?.stop();
    rmSync(d, { recursive: true, force: true });
  }
});
