// tests/desktopTaskWindows.test.ts
// Task windows: at the end of a desktop task, windows the agent opened during it are closed; windows that were open
// before the task are never closed; a window it did not open is left alone; one that will not close is said so.
// Everything here is a fake driver (a mutable window list), so no real window is touched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop, type Desktop } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
interface W { hwnd: number; owner: number; pid: number; exe: string; title: string; minimized: boolean; width: number; height: number }
const win = (hwnd: number, title: string, pid = 1): W => ({ hwnd, owner: 0, pid, exe: title.split(' ')[0]!.toLowerCase(), title, minimized: false, width: 800, height: 600 });

/** A desktop whose windows live in one array: `launch` adds a window, `close` removes one unless it is marked stubborn. */
function desk(initial: W[]) {
  const windows = [...initial];
  const calls: [string, Args][] = [];
  const stubborn = new Set<number>();
  let launches = 0, shots = 0;
  const answers: Record<string, (a: Args) => unknown> = {
    windows: () => ({ windows: windows.map(w => ({ ...w })), foreground: initial[0]?.hwnd ?? 0 }),
    shot: a => { writeFileSync(String(a.file), `png${++shots}`); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; },
    launch: () => { const hwnd = 9000 + (++launches); windows.push(win(hwnd, `启动的程序${launches}`, 50 + launches)); return {}; },
    openfile: () => { const hwnd = 9000 + (++launches); windows.push(win(hwnd, `打开的文档${launches}`, 60 + launches)); return {}; },
    close: a => { const hwnd = Number(a.hwnd); if (!stubborn.has(hwnd)) { const i = windows.findIndex(w => w.hwnd === hwnd); if (i >= 0) windows.splice(i, 1); } return {}; },
    class: () => ({ className: 'Notepad' }),
    cursor: () => ({ cursor: [0, 0] }),
    apps: () => ({ apps: [] }),
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>; } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 150 });
  return { desktop, windows, calls, stubborn, ops: () => calls.map(([op]) => op) };
}
const ids = (w: W[]) => w.map(entry => entry.hwnd).sort((a, b) => a - b);

// --- 正向：任务中新开的窗口在任务结束时被关闭 ---

test('a window opened during the task is closed at the end, and the before-task windows stay', async () => {
  const d = desk([win(100, 'DSH Host'), win(200, 'Editor')]);
  await d.desktop.act({ action: 'open', path: 'C:\\Apps\\thing.exe' });      // launches window 9001 (task-new)
  assert.deepEqual(ids(d.windows), [100, 200, 9001], 'the launch produced a new window');
  const said = await d.desktop.act({ action: 'finish' });
  assert.equal(said.text, '任务结束，已关闭本任务新开的 1 个窗口。');
  assert.deepEqual(ids(d.windows), [100, 200], 'the task window is gone, the baseline windows remain');
});

test('two windows opened in one task are both closed, and the count is said', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\a.exe' });
  await d.desktop.act({ action: 'open', path: 'C:\\b.exe' });
  const said = await d.desktop.act({ action: 'finish' });
  assert.equal(said.text, '任务结束，已关闭本任务新开的 2 个窗口。');
  assert.deepEqual(ids(d.windows), [100]);
});

// --- 边界：基线窗口 / 不属于本任务的窗口 / 重复 finish ---

test('opening an already-open (baseline) program does not mark it for closing', async () => {
  const d = desk([win(100, 'DSH Host'), win(200, 'Editor')]);
  await d.desktop.act({ action: 'open', app: 'Editor' });        // binds the existing Editor window
  const said = await d.desktop.act({ action: 'finish' });
  assert.equal(said.text, '本任务没有新打开需要关闭的窗口（一开始就开着的窗口都保持原样）。');
  assert.deepEqual(ids(d.windows), [100, 200], 'the baseline Editor window is untouched');
});

test('a window that appeared but the agent did not open is not closed', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\a.exe' }); // baseline = [100]; task window = 9001
  d.windows.push(win(777, '用户自己开的窗口'));                  // appeared during the task, but not via the agent
  const said = await d.desktop.act({ action: 'finish' });
  assert.equal(said.text, '任务结束，已关闭本任务新开的 1 个窗口。');
  assert.deepEqual(ids(d.windows), [100, 777], 'only the opened window closed; the user-opened one stays');
});

test('a second finish does nothing, and never re-closes baseline windows', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\a.exe' });
  await d.desktop.act({ action: 'finish' });
  const again = await d.desktop.act({ action: 'finish' });
  assert.equal(again.text, '本任务没有新打开需要关闭的窗口（一开始就开着的窗口都保持原样）。');
  assert.deepEqual(ids(d.windows), [100]);
});

// --- 拒绝路径：关不掉的窗口如实报告，不伪造成功 ---

test('a window that refuses to close is reported by name, not counted as closed', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\stubborn.exe' });  // window 9001
  d.stubborn.add(9001);                                              // it ignores close requests
  const said = await d.desktop.act({ action: 'finish' });
  assert.equal(said.text, '「启动的程序1」 关不掉（可能不接受关闭请求，比如模态对话框），请手动关闭。');
  assert.doesNotMatch(said.text, /已关闭/, 'never claims a success it did not have');
  assert.deepEqual(ids(d.windows), [100, 9001], 'the stubborn window is still open');
});

test('some closing and some refusing are both told honestly', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\ok.exe' });
  await d.desktop.act({ action: 'open', path: 'C:\\no.exe' });
  d.stubborn.add(9002);
  const said = await d.desktop.act({ action: 'finish' });
  assert.match(said.text, /已关闭本任务新开的 1 个窗口/);
  assert.match(said.text, /「启动的程序2」 关不掉/);
  assert.deepEqual(ids(d.windows), [100, 9002]);
});

// --- endTask() 直接调用与 reset 清空 ---

test('endTask() returns the same result the finish action shows', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\a.exe' });
  assert.equal(await d.desktop.endTask(), '任务结束，已关闭本任务新开的 1 个窗口。');
});

test('reset() clears the task tracking, so a window opened after reset is judged afresh', async () => {
  const d = desk([win(100, 'DSH Host')]);
  await d.desktop.act({ action: 'open', path: 'C:\\a.exe' });  // 9001 tracked
  d.desktop.reset();
  // After reset the next task's baseline is re-captured; a finish with no new opens closes nothing.
  const said = await d.desktop.act({ action: 'finish' });
  assert.equal(said.text, '本任务没有新打开需要关闭的窗口（一开始就开着的窗口都保持原样）。');
  assert.ok(ids(d.windows).includes(9001), 'the previously opened window is left as it was after reset');
});
