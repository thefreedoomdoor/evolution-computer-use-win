// tests/desktopPark.test.ts
// Go-2: park a window the task opened off every monitor (so it does not cover the user) and restore it. Only a window
// this task opened may be parked — a window that was already open is the user's and is never moved. Fake driver only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
interface W { hwnd: number; owner: number; pid: number; exe: string; title: string; minimized: boolean; width: number; height: number }
const win = (hwnd: number, title: string, pid: number): W => ({ hwnd, owner: 0, pid, exe: title.toLowerCase(), title, minimized: false, width: 800, height: 600 });

/** A desktop with one pre-existing (baseline) window; `launch` adds a fresh one (as `open path` would). */
function desk(overrides: Record<string, (args: Args) => unknown> = {}) {
  const windows: W[] = [win(100, 'DSH', 1)];
  const calls: [string, Args][] = [];
  let launches = 0, shots = 0;
  const answers: Record<string, (a: Args) => unknown> = {
    windows: () => ({ windows: windows.map(w => ({ ...w })), foreground: 100 }),
    shot: a => { writeFileSync(String(a.file), `png${++shots}`); return { width: 1024, height: 768, clientWidth: 1600, clientHeight: 1200 }; },
    launch: () => { const hwnd = 9000 + (++launches); windows.push(win(hwnd, '记事本', 50 + launches)); return {}; },
    class: () => ({ className: 'Notepad' }),
    offscreen: () => ({ moved: true }),
    onscreen: () => ({ moved: true }),
    cursor: () => ({ cursor: [0, 0] }),
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>; } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 150 });
  return { desktop, calls, ops: () => calls.map(([op]) => op) };
}

// --- 正向：本任务新开的窗口移到屏外后仍可截图，再放回 ---

test('a window this task opened is parked off-screen, still capturable, then restored', async () => {
  const d = desk();
  await d.desktop.act({ action: 'open', path: 'C:\\Windows\\notepad.exe' }); // fresh window 9001, task-opened
  const off = await d.desktop.act({ action: 'offscreen' });
  assert.equal(off.text, '已把「notepad」的窗口移到屏幕外（不遮挡用户），它仍然可读可点；要放回来用 desktop onscreen。');
  assert.deepEqual(d.calls.find(([op]) => op === 'offscreen')![1], { hwnd: 9001 });
  const pic = await d.desktop.act({ action: 'shot' });
  assert.ok(pic.image, 'the off-screen window is still pictured');
  const on = await d.desktop.act({ action: 'onscreen' });
  assert.equal(on.text, '已把「notepad」的窗口放回原来的位置。');
  assert.deepEqual(d.calls.find(([op]) => op === 'onscreen')![1], { hwnd: 9001 });
});

// --- 边界：任务开始前就开着的窗口不动 ---

test('a window that was already open is never parked', async () => {
  const d = desk();
  await d.desktop.act({ action: 'open', app: 'DSH' }); // binds the baseline window 100
  await assert.rejects(d.desktop.act({ action: 'offscreen' }), (error: Error) =>
    error.message === '只把本任务里用 open 打开、当前绑定的窗口移到屏幕外；「DSH」是任务开始前就开着的窗口，不动它。');
  assert.ok(!d.ops().includes('offscreen'), 'the helper is never asked to move the user’s window');
});

// --- 拒绝路径：无窗口 / helper 移不动 ---

test('parking needs an open window', async () => {
  const d = desk();
  await assert.rejects(d.desktop.act({ action: 'offscreen' }), /^Error: 还没有打开窗口：先 desktop open 一个程序$/);
});

test('a helper that cannot move the window is reported, not faked', async () => {
  const d = desk({ offscreen: () => ({ moved: false }) });
  await d.desktop.act({ action: 'open', path: 'C:\\Windows\\notepad.exe' });
  await assert.rejects(d.desktop.act({ action: 'offscreen' }), (error: Error) => error.message === '没能把「notepad」的窗口移到屏幕外');
});

test('a helper that cannot restore the window is reported, not faked', async () => {
  const d = desk({ onscreen: () => ({ moved: false }) });
  await d.desktop.act({ action: 'open', path: 'C:\\Windows\\notepad.exe' });
  await assert.rejects(d.desktop.act({ action: 'onscreen' }), (error: Error) => error.message === '没能把「notepad」的窗口放回屏幕');
});