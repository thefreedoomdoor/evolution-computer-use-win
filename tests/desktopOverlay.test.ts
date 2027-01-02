import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { tryClaimOverlayLock, refreshOverlayLock, releaseOverlayLock, startThoughtOverlay } from '../src/desktop/overlay.ts';
import { createDesktop, IMAGE_EDGE, ZOOM_EDGE } from '../src/desktop/desktop.ts';
import { createScreen } from '../src/desktop/screen.ts';
import { cellRect, formatMarkIndex, iou, mergeMarks, parseCell, resolveCell } from '../src/desktop/marks.ts';
import type { L3Authorizer, L3Request } from '../src/desktop/l3.ts';

type Args = Record<string, unknown>;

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

// --- v0.9 visual grounding: SoM marks, mark click, grid cell zoom, monitor metadata and negative virtual coordinates. ---
// All offline: fake drivers answer like the helper does, no real window or screen is touched.

const MONITORS = {
  monitors: [
    { id: 1, deviceName: '\\\\.\\DISPLAY1', primary: true, x: 0, y: 0, w: 1920, h: 1080, dpiX: 144, dpiY: 144, scale: 1.5 },
    { id: 2, deviceName: '\\\\.\\DISPLAY2', primary: false, x: -1920, y: 0, w: 1920, h: 1080, dpiX: 96, dpiY: 96, scale: 1 },
  ],
  primary: 1,
  virtual: { x: -1920, y: 0, w: 3840, h: 1080 },
};
const DESKTOP_WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const DESKTOP_TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };
const DESKTOP_OCR = {
  available: true, engine: 'winrt-ocr', language: 'zh-Hans', width: 1280, height: 1024,
  lines: [
    { text: '发送', x: 166, y: 166, w: 148, h: 68, words: [] },
    { text: '聊天', x: 1000, y: 900, w: 100, h: 40, words: [] },
  ],
};
const DESKTOP_UIA = {
  hwnd: DESKTOP_WECHAT.hwnd, name: '微信', count: 4, truncated: false,
  elements: [
    { ref: '0/0', role: 'Button', name: '发送', x: 300, y: 250, width: 200, height: 100, enabled: true, offscreen: false, patterns: ['Invoke'], hasBounds: true },
    { ref: '0/1', role: 'Button', name: '禁用按钮', x: 300, y: 250, width: 200, height: 100, enabled: false, offscreen: false, patterns: ['Invoke'], hasBounds: true },
    { ref: '0/2', role: 'Text', name: '普通文字', x: 100, y: 100, width: 100, height: 30, enabled: true, offscreen: false, patterns: [], hasBounds: true },
    { ref: '0/3', role: 'Button', name: '屏外按钮', x: 300, y: 250, width: 200, height: 100, enabled: true, offscreen: true, patterns: ['Invoke'], hasBounds: true },
  ],
};

function desktopFake(overrides: Record<string, (args: Args) => unknown> = {}) {
  const calls: [string, Args][] = [];
  let picture = 0;
  const answers: Record<string, (args: Args) => unknown> = {
    windows: () => ({ windows: [DESKTOP_TERMINAL, DESKTOP_WECHAT], foreground: DESKTOP_TERMINAL.hwnd }),
    shot: a => {
      writeFileSync(String(a.file), 'png' + (++picture));
      const w = Number(a.w) || 0, h = Number(a.h) || 0;
      if (!w || !h) return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280, left: 100, top: 50 };
      const grow = Number(a.grow) || 1, edge = Number(a.edge) || 1280;
      const k = Math.min(grow, edge / Math.max(w, h));
      return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)), clientWidth: 1600, clientHeight: 1280, left: 100, top: 50 };
    },
    class: () => ({ className: 'Notepad' }),
    cursor: () => ({ cursor: [0, 0] }),
    monitors: () => MONITORS,
    winstate: () => ({ hwnd: DESKTOP_WECHAT.hwnd, title: DESKTOP_WECHAT.title, exe: DESKTOP_WECHAT.exe, pid: DESKTOP_WECHAT.pid, left: 100, top: 50, width: 1750, height: 1400, visible: true }),
    ocr: () => DESKTOP_OCR,
    uia: () => ({ uia: DESKTOP_UIA }),
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); const fn = answers[op]; return (fn ? fn(args) : {}) as Record<string, unknown>; } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 50 });
  return { desktop, calls, by: (op: string) => calls.filter(([o]) => o === op).map(([, a]) => a) };
}

const SCREEN_GAME = { hwnd: 656506, owner: 0, pid: 28624, exe: 'StarRail', title: '崩坏：星穹铁道', minimized: false, width: 2560, height: 1600 };
const SCREEN_OCR = {
  available: true, engine: 'winrt-ocr', language: 'zh-Hans', width: 1024, height: 288,
  lines: [
    { text: '发送', x: 33, y: 17, w: 46, h: 22, words: [] },
    { text: '设置', x: 900, y: 240, w: 60, h: 24, words: [] },
  ],
};
const SCREEN_UIA = {
  hwnd: SCREEN_GAME.hwnd, name: SCREEN_GAME.title, count: 2, truncated: false,
  elements: [
    { ref: '0/0', role: 'Button', name: '发送', x: -1800, y: 60, width: 180, height: 90, enabled: true, offscreen: false, patterns: ['Invoke'], hasBounds: true },
    { ref: '0/1', role: 'Button', name: '禁用按钮', x: -1800, y: 60, width: 180, height: 90, enabled: false, offscreen: false, patterns: ['Invoke'], hasBounds: true },
  ],
};

function screenFake(tuning: { uia?: unknown; ocr?: unknown } = {}) {
  const calls: [string, string, Args][] = [];
  let picture = 0;
  const answers: Record<string, (args: Args) => unknown> = {
    windows: () => ({ windows: [SCREEN_GAME], foreground: SCREEN_GAME.hwnd }),
    apps: () => ({ apps: [{ name: '记事本', appId: 'x' }] }),
    tray: () => ({ result: 'missing' }),
    refocus: () => ({ refocused: true }),
    rclick: () => ({}),
    rdrag: () => ({}),
    rmove: () => ({}),
    rtype: () => ({}),
    rkey: () => ({}),
    rscroll: () => ({}),
    sign: () => ({}),
    monitors: () => MONITORS,
    uia: () => ({ uia: tuning.uia ?? SCREEN_UIA }),
    ocr: () => tuning.ocr ?? SCREEN_OCR,
    screen: a => {
      writeFileSync(String(a.file), 'jpg' + (++picture));
      const mon = String(a.monitor ?? 'all');
      const table: Record<string, { fullW: number; fullH: number; left: number; top: number; imgW: number; imgH: number }> = {
        all: { fullW: 3840, fullH: 1080, left: -1920, top: 0, imgW: 1024, imgH: 288 },
        '1': { fullW: 1920, fullH: 1080, left: 0, top: 0, imgW: 1024, imgH: 576 },
        primary: { fullW: 1920, fullH: 1080, left: 0, top: 0, imgW: 1024, imgH: 576 },
        '2': { fullW: 1920, fullH: 1080, left: -1920, top: 0, imgW: 1024, imgH: 576 },
      };
      const m = table[mon];
      if (!m) throw new Error('unknown monitor ' + mon);
      const w = Number(a.w) || 0, h = Number(a.h) || 0;
      const edge = Number(a.edge) || 1024, grow = Number(a.grow) || 1;
      let width = m.imgW, height = m.imgH;
      if (w > 0 && h > 0) {
        const k = Math.min(grow, edge / Math.max(w, h));
        width = Math.max(1, Math.round(w * k));
        height = Math.max(1, Math.round(h * k));
      }
      return {
        width, height, clientWidth: m.fullW, clientHeight: m.fullH, left: m.left, top: m.top,
        print: String(picture % 250).padStart(2, '0').repeat(256),
      };
    },
  };
  const helper = (who: string) => ({ call: async (op: string, args: Args = {}) => {
    calls.push([who, op, args]);
    const fn = answers[op];
    if (!fn) throw new Error('unexpected op ' + op);
    return fn(args) as Record<string, unknown>;
  } });
  return {
    calls, hands: helper('hands'), eyes: helper('eyes'),
    by: (who: string, op: string) => calls.filter(([w, o]) => w === who && o === op).map(([, , a]) => a),
  };
}

test('v0.9 marks: IoU dedupes UIA over OCR, reading order numbers 1..N (max 80), index lines are exact', () => {
  const box = { x: 0, y: 0, w: 100, h: 50 };
  assert.equal(iou(box, box), 1);
  assert.equal(iou(box, { x: 200, y: 0, w: 100, h: 50 }), 0);
  const uia = [
    { type: 'Button', label: '第二', rect: { x: 500, y: 0, w: 100, h: 40 } },
    { type: 'Button', label: '第一', rect: { x: 100, y: 0, w: 100, h: 40 } },
    { type: 'Button', label: '发送', rect: { x: 0, y: 200, w: 100, h: 50 } },
  ];
  const ocr = [
    { type: 'text', label: '发送', rect: { x: 2, y: 201, w: 98, h: 48 } },
    { type: 'text', label: '底部', rect: { x: 0, y: 500, w: 80, h: 30 } },
  ];
  const marks = mergeMarks(uia, ocr);
  assert.deepEqual(marks.map(m => [m.id, m.type, m.label, m.x, m.y, m.w, m.h]), [
    [1, 'Button', '第一', 100, 0, 100, 40],
    [2, 'Button', '第二', 500, 0, 100, 40],
    [3, 'Button', '发送', 0, 200, 100, 50],
    [4, 'text', '底部', 0, 500, 80, 30],
  ]);
  assert.equal(formatMarkIndex(marks), '[1] Button 第一 (150,20)\n[2] Button 第二 (550,20)\n[3] Button 发送 (50,225)\n[4] text 底部 (40,515)');
  const many = Array.from({ length: 100 }, (_, i) => ({ type: 'Button', label: 'b' + (i + 1), rect: { x: (i % 10) * 20, y: Math.floor(i / 10) * 20, w: 8, h: 8 } }));
  const capped = mergeMarks(many, []);
  assert.equal(capped.length, 80);
  assert.deepEqual([capped[0]!.id, capped[79]!.id, capped[0]!.label], [1, 80, 'b1']);
});

test('v0.9 grid cells: parseCell normalizes and rejects bad cells; cellRect and resolveCell map cells to full-image pixels', () => {
  assert.deepEqual(parseCell('d4', '12x8'), { cell: 'D4', col: 3, row: 4 });
  assert.deepEqual(parseCell('H6', '8x6'), { cell: 'H6', col: 7, row: 6 });
  assert.deepEqual(parseCell('B3', '6x6'), { cell: 'b3', col: 1, row: 3 });
  assert.throws(() => parseCell('D0', '12x8'), { message: 'cell 要给格子名，比如 "D4"（字母列 + 数字行）；收到的是「D0」' });
  assert.throws(() => parseCell('M1', '12x8'), { message: 'cell 的列要在 A–L 之间（12x8 网格共 12 列）；收到的是「M1」' });
  assert.throws(() => parseCell('A9', '12x8'), { message: 'cell 的行要在 1–8 之间（12x8 网格共 8 行）；收到的是「A9」' });
  assert.throws(() => parseCell('g1', '6x6'), { message: 'cell 的列要在 a–f 之间（6x6 网格共 6 列）；收到的是「g1」' });
  assert.deepEqual(cellRect(parseCell('D4', '12x8'), '12x8', 1280, 1024), { x: 320, y: 384, w: 107, h: 128 });
  assert.deepEqual(cellRect(parseCell('C4', '6x6'), '6x6', 600, 600), { x: 200, y: 300, w: 100, h: 100 });
  const state = { target: 'window:1', kind: '12x8' as const, frame: { Fx: 100, Fy: 50, Fw: 1200, Fh: 800, width: 1200, height: 800 } };
  assert.throws(() => resolveCell('A1', undefined, 'window:1'), { message: '还没叠过网格：先 desktop shot overlay:"grid"（可加 grid:"12x8" 或 "8x6"）再 zoom cell' });
  assert.throws(() => resolveCell('A1', state, 'window:2'), { message: '上次网格不是当前画面的：先 desktop shot overlay:"grid" 重新叠网格再 zoom cell' });
  const resolved = resolveCell('A1', state, 'window:1');
  assert.deepEqual(resolved.full, { x: 100, y: 50, w: 100, h: 100 });
  assert.equal(resolved.hint, '按格放大：A1（12x8 网格第 1 列、第 1 行）。局部图上的细分网格是 a–f 列 × 1–6 行，可再用 desktop(zoom, cell: "b3") 按子格放大，或按上面的换算公式用整图坐标点击。');
});

test('v0.9 desktop som: UIA controls and OCR text merge, dedupe (UIA wins), sort, draw marks and report monitor metadata', async () => {
  const h = desktopFake();
  await h.desktop.act({ action: 'open', app: '微信' });
  const som = await h.desktop.act({ action: 'shot', overlay: 'som' });
  const lines = som.text.split('\n');
  assert.ok(lines.includes('已叠加编号标注：2 个。'));
  assert.ok(lines.includes('标记索引（整图像素；括号里是框中心）：'));
  assert.ok(lines.includes('[1] Button 发送 (240,200)'));
  assert.ok(lines.includes('[2] text 聊天 (1050,920)'));
  assert.ok(lines.includes('图上的编号和边框是这次标注的可交互控件/文字，编号 1..2；直接点编号用 desktop(click, mark: <id>)，或按索引里的像素坐标点击。'));
  assert.ok(lines.includes('窗口所在显示器 #1，主屏 \\\\.\\DISPLAY1：1920×1080，左上 (0,0)，scale 1.5（virtualOrigin (-1920,0)，虚拟桌面 3840×1080）'));
  assert.match(lines[lines.length - 1]!, /^微信 的截图附在结果里（1280×1024）。/);
  assert.equal(som.text.includes('禁用按钮'), false);
  assert.equal(som.text.includes('普通文字'), false);
  assert.equal(som.text.includes('屏外按钮'), false);
  const drawn = h.by('shot').at(-1)!;
  assert.deepEqual(drawn.marks, [
    { id: 1, x: 160, y: 160, w: 160, h: 80, label: '[1]' },
    { id: 2, x: 1000, y: 900, w: 100, h: 40, label: '[2]' },
  ]);
  assert.deepEqual([drawn.overlay, drawn.grid], ['som', undefined]);
  assert.ok(som.image !== undefined);
});

test('v0.9 desktop click mark: resolves the mark centre through the window scale; missing, unknown and empty marks are clear errors', async () => {
  const h = desktopFake();
  await h.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(h.desktop.act({ action: 'click', mark: 1 }), { message: '还没有编号标注：先 desktop shot overlay:"som" 看带编号的截图，再 click mark' });
  await h.desktop.act({ action: 'shot', overlay: 'som' });
  const clicked = await h.desktop.act({ action: 'click', mark: 2 });
  assert.equal(clicked.text.startsWith('已点击。'), true);
  assert.deepEqual(h.by('click').at(-1), { hwnd: 67996, x: 1313, y: 1150, right: false, count: 1, hold: 0 });
  await assert.rejects(h.desktop.act({ action: 'click', mark: 9 }), { message: '没有编号 9 的标注（这次标注共 2 个，编号 1..2）；先 desktop shot overlay:"som" 重新标注' });
  await assert.rejects(h.desktop.act({ action: 'click', mark: 'x' as unknown as number }), { message: 'mark 要给编号（数字，从 1 开始）' });
  const empty = desktopFake({
    uia: () => ({ uia: { hwnd: DESKTOP_WECHAT.hwnd, name: '微信', count: 0, truncated: false, elements: [] } }),
    ocr: () => ({ available: true, engine: 'winrt-ocr', width: 1280, height: 1024, lines: [] }),
  });
  await empty.desktop.act({ action: 'open', app: '微信' });
  assert.match((await empty.desktop.act({ action: 'shot', overlay: 'som' })).text, /已叠加编号标注：0 个。/);
  await assert.rejects(empty.desktop.act({ action: 'click', mark: 1 }), { message: '这次 som 标注没有可点的编号（画面里没有可标注的控件或文字）；先 desktop shot overlay:"som" 重新标注，或直接按坐标点' });
});

test('v0.9 desktop overlay none keeps the existing shot text and calls no extra helper ops', async () => {
  const h = desktopFake();
  await h.desktop.act({ action: 'open', app: '微信' });
  const plain = await h.desktop.act({ action: 'shot' });
  assert.match(plain.text, /^微信 的截图附在结果里（1280×1024）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。/);
  const args = h.by('shot').at(-1)!;
  assert.deepEqual([args.overlay, args.marks, args.grid, args.markX, args.markY], [undefined, undefined, undefined, -1, -1]);
  assert.equal(h.by('monitors').length, 0);
  assert.equal(h.by('uia').length, 0);
  assert.equal(h.by('ocr').length, 0);
});

test('v0.9 desktop grid and cell zoom: D4 maps to the exact window region, with 6x6 subgrid; bad cells and options are refused', async () => {
  const h = desktopFake();
  await h.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(h.desktop.act({ action: 'zoom', cell: 'D4' }), { message: '还没叠过网格：先 desktop shot overlay:"grid"（可加 grid:"12x8" 或 "8x6"）再 zoom cell' });
  const grid = await h.desktop.act({ action: 'shot', overlay: 'grid' });
  const glines = grid.text.split('\n');
  assert.ok(glines.includes('已叠加网格。'));
  assert.ok(glines.includes('图上叠了 12x8 网格：列 A–L，行 1–8。要放大哪一格就用 desktop(zoom, cell: "D4")（字母列 + 数字行）；放大后会叠 a–f × 1–6 的细分网格。'));
  assert.ok(glines.includes('窗口所在显示器 #1，主屏 \\\\.\\DISPLAY1：1920×1080，左上 (0,0)，scale 1.5（virtualOrigin (-1920,0)，虚拟桌面 3840×1080）'));
  const gargs = h.by('shot').at(-1)!;
  assert.deepEqual([gargs.overlay, gargs.grid, gargs.marks], ['grid', '12x8', undefined]);
  await assert.rejects(h.desktop.act({ action: 'zoom', cell: 'M1' }), { message: 'cell 的列要在 A–L 之间（12x8 网格共 12 列）；收到的是「M1」' });
  await assert.rejects(h.desktop.act({ action: 'zoom', cell: 'A9' }), { message: 'cell 的行要在 1–8 之间（12x8 网格共 8 行）；收到的是「A9」' });
  const z = await h.desktop.act({ action: 'zoom', cell: 'D4' });
  assert.equal(z.text, '第 1 级放大（整图 1280×1024）。这块在整图上的左上角是 (320,384)，大小 107×128；这张局部图 536×640。要看这块里第 (px,py) 点对应整图哪里：整图 x = 320 + px×107/536，整图 y = 384 + py×128/640；再用 desktop click 传整图坐标。\n按格放大：D4（12x8 网格第 4 列、第 4 行）。局部图上的细分网格是 a–f 列 × 1–6 行，可再用 desktop(zoom, cell: "b3") 按子格放大，或按上面的换算公式用整图坐标点击。');
  const zargs = h.by('shot').at(-1)!;
  assert.deepEqual([zargs.x, zargs.y, zargs.w, zargs.h, zargs.grow, zargs.edge, zargs.overlay, zargs.grid], [400, 480, 134, 160, 4, ZOOM_EDGE, 'grid', '6x6']);
  await assert.rejects(h.desktop.act({ action: 'zoom', cell: 'g1' }), { message: 'cell 的列要在 a–f 之间（6x6 网格共 6 列）；收到的是「g1」' });
});

test('v0.9 desktop invalid overlay/grid and monitor on a window are refused with clear wording', async () => {
  const h = desktopFake();
  await h.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(h.desktop.act({ action: 'shot', overlay: 'box' }), { message: 'overlay 只能是 none、som 或 grid' });
  await assert.rejects(h.desktop.act({ action: 'shot', overlay: 'grid', grid: '10x10' }), { message: 'grid 只能是 12x8 或 8x6' });
  await assert.rejects(h.desktop.act({ action: 'shot', monitor: 'primary' }), { message: 'monitor 只能用于 screen（全屏/前台/子会话）模式选择显示器；窗口模式用 desktop open 绑定窗口，截图永远是那个窗口的客户区，不能选显示器。' });
});

test('v0.9 screen overlay none keeps the existing shot text and calls no extra helper ops', async () => {
  const h = screenFake();
  const screen = createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0 });
  const result = await screen.act({ action: 'shot' });
  assert.equal(result.text, '整个屏幕的截图附在结果里（1024×288）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。');
  const args = h.by('hands', 'screen').at(-1)!;
  assert.deepEqual([args.overlay, args.marks, args.grid, args.monitor], [undefined, undefined, undefined, undefined]);
  assert.equal(h.by('hands', 'monitors').length, 0);
  assert.ok(result.image !== undefined);
});

test('v0.9 screen som: foreground UIA and OCR merge, draw marks, and click mark uses the negative virtual origin', async () => {
  const h = screenFake();
  const screen = createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0 });
  const som = await screen.act({ action: 'shot', overlay: 'som' });
  const lines = som.text.split('\n');
  assert.ok(lines.includes('已叠加编号标注：2 个。'));
  assert.ok(lines.includes('标记索引（整图像素；括号里是框中心）：'));
  assert.ok(lines.includes('[1] Button 发送 (56,28)'));
  assert.ok(lines.includes('[2] text 设置 (930,252)'));
  assert.ok(lines.includes('图上的编号和边框是这次标注的可交互控件/文字，编号 1..2；直接点编号用 desktop(click, mark: <id>)，或按索引里的像素坐标点击。'));
  assert.match(lines[lines.length - 1]!, /^整个屏幕的截图附在结果里（1024×288）。/);
  assert.equal(som.text.includes('禁用按钮'), false);
  const finalScreen = h.by('hands', 'screen').at(-1)!;
  assert.deepEqual(finalScreen.marks, [
    { id: 1, x: 32, y: 16, w: 48, h: 24, label: '[1]' },
    { id: 2, x: 900, y: 240, w: 60, h: 24, label: '[2]' },
  ]);
  assert.deepEqual([finalScreen.overlay, finalScreen.grid, finalScreen.monitor], ['som', undefined, undefined]);
  await assert.rejects(screen.act({ action: 'click', mark: 9 }), { message: '没有编号 9 的标注（这次标注共 2 个，编号 1..2）；先 desktop shot overlay:"som" 重新标注' });
  const clicked = await screen.act({ action: 'click', mark: 1 });
  assert.equal(clicked.text.startsWith('已点击。'), true);
  assert.deepEqual(h.by('hands', 'rclick').at(-1), { x: -1710, y: 105, right: false, count: 1, hold: 0 });
});

test('v0.9 screen grid and cell zoom: C5 maps to the exact screen region, with 12x8 and 6x6 grids; bad cells are refused', async () => {
  const h = screenFake();
  const screen = createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0 });
  await screen.act({ action: 'shot' });
  await assert.rejects(screen.act({ action: 'zoom', cell: 'D4' }), { message: '还没叠过网格：先 desktop shot overlay:"grid"（可加 grid:"12x8" 或 "8x6"）再 zoom cell' });
  const grid = await screen.act({ action: 'shot', overlay: 'grid' });
  assert.equal(grid.text, '已叠加网格。\n图上叠了 12x8 网格：列 A–L，行 1–8。要放大哪一格就用 desktop(zoom, cell: "D4")（字母列 + 数字行）；放大后会叠 a–f × 1–6 的细分网格。\n整个屏幕的截图附在结果里（1024×288）。');
  const gargs = h.by('hands', 'screen').at(-1)!;
  assert.deepEqual([gargs.overlay, gargs.grid, gargs.monitor], ['grid', '12x8', undefined]);
  await assert.rejects(screen.act({ action: 'zoom', cell: 'M1' }), { message: 'cell 的列要在 A–L 之间（12x8 网格共 12 列）；收到的是「M1」' });
  await assert.rejects(screen.act({ action: 'zoom', cell: 'A9' }), { message: 'cell 的行要在 1–8 之间（12x8 网格共 8 行）；收到的是「A9」' });
  const k = Math.min(4, IMAGE_EDGE / 319);
  const pw = Math.round(319 * k), ph = Math.round(135 * k);
  const z = await screen.act({ action: 'zoom', cell: 'C5' });
  assert.equal(z.text, '格 C5：这块在整图上的左上角是 (171,144)，大小 85×36；这张局部图 ' + pw + '×' + ph + '。要看这块里第 (px,py) 点对应整图哪里：整图 x = 171 + px×85/' + pw + '，整图 y = 144 + py×36/' + ph + '；再用 desktop click 传整图坐标。\n按格放大：C5（12x8 网格第 3 列、第 5 行）。局部图上的细分网格是 a–f 列 × 1–6 行，可再用 desktop(zoom, cell: "b3") 按子格放大，或按上面的换算公式用整图坐标点击。');
  const zargs = h.by('hands', 'screen').at(-1)!;
  assert.deepEqual([zargs.x, zargs.y, zargs.w, zargs.h, zargs.grow, zargs.edge, zargs.overlay, zargs.grid, zargs.monitor], [641, 540, 319, 135, 4, IMAGE_EDGE, 'grid', '6x6', undefined]);
  await assert.rejects(screen.act({ action: 'shot', overlay: 'box' }), { message: 'overlay 只能是 none、som 或 grid' });
  await assert.rejects(screen.act({ action: 'shot', overlay: 'grid', grid: '10x10' }), { message: 'grid 只能是 12x8 或 8x6' });
});

test('v0.9 screen monitors: metadata with virtualOrigin, single-monitor crops, negative coordinates, switching back to all, and bad monitor errors', async () => {
  const h = screenFake();
  const screen = createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0 });
  const primary = await screen.act({ action: 'shot', monitor: 'primary' });
  assert.equal(primary.text, '显示器 #1，主屏 \\\\.\\DISPLAY1：1920×1080，左上 (0,0)，scale 1.5；virtualOrigin (-1920,0)，虚拟桌面 3840×1080\n整个屏幕的截图附在结果里（1024×576）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。');
  assert.equal(h.by('hands', 'screen').at(-1)!.monitor, '1');
  const second = await screen.act({ action: 'shot', monitor: 2 });
  assert.equal(second.text, '显示器 #2 \\\\.\\DISPLAY2：1920×1080，左上 (-1920,0)，scale 1；virtualOrigin (-1920,0)，虚拟桌面 3840×1080\n整个屏幕的截图附在结果里（1024×576）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。');
  assert.equal(h.by('hands', 'screen').at(-1)!.monitor, '2');
  await screen.act({ action: 'click', x: 512, y: 288 });
  assert.deepEqual(h.by('hands', 'rclick').at(-1), { x: -960, y: 540, right: false, count: 1, hold: 0 });
  const all = await screen.act({ action: 'shot', monitor: 'all' });
  assert.equal(all.text, '显示器 2 块：显示器 #1，主屏 \\\\.\\DISPLAY1：1920×1080，左上 (0,0)，scale 1.5；显示器 #2 \\\\.\\DISPLAY2：1920×1080，左上 (-1920,0)，scale 1；virtualOrigin (-1920,0)，虚拟桌面 3840×1080\n整个屏幕的截图附在结果里（1024×288）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。');
  await screen.act({ action: 'click', x: 128, y: 72 });
  assert.deepEqual(h.by('hands', 'rclick').at(-1), { x: -1440, y: 270, right: false, count: 1, hold: 0 });
  await assert.rejects(screen.act({ action: 'shot', monitor: 9 }), { message: '没有编号为 9 的显示器（现有：1、2）' });
  const fresh = createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0 });
  await assert.rejects(fresh.act({ action: 'shot', monitor: 'foo' }), { message: 'monitor 只能是 primary、all 或显示器编号（正整数，如 "2"）' });
});

test('v0.9 screen click mark still goes through the L3 gate: denial prevents rclick', async () => {
  const h = screenFake();
  const requests: L3Request[] = [];
  const l3 = {
    request: async () => { throw new Error('not used'); },
    execute: async (req: L3Request) => { requests.push(req); throw new Error('L3 拒绝'); },
    clearGrants: () => {},
    hasGrant: () => false,
  } as unknown as L3Authorizer;
  const screen = createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0, l3, l3Target: () => ({ screen: true }) });
  await screen.act({ action: 'shot', overlay: 'som' });
  await assert.rejects(screen.act({ action: 'click', mark: 1 }), /L3 拒绝/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.action, 'click');
  assert.deepEqual(requests[0]!.target, { screen: true });
  assert.equal(h.by('hands', 'rclick').length, 0);
});
