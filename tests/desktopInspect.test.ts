// tests/desktopInspect.test.ts
// M0: inspect_window classifies a window (accessible / no-tree / game / browser) from exe, class and whether uia returned
// controls — read-only, so the model knows whether to read text, screenshot, or use its own CDP browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyWindow, inspectWindow, namedWindows, type InspectIO } from '../src/desktop/inspect.ts';
import type { Listed } from '../src/desktop/desktop.ts';

const win = (hwnd: number, exe: string, title: string, extra: Partial<Listed> = {}): Listed =>
  ({ hwnd, owner: 0, pid: hwnd, exe, title, minimized: false, width: 800, height: 600, ...extra });

function io(windows: Listed[], answers: { className?: string; elements?: Record<string, unknown>[]; failUia?: boolean }, current?: { hwnd: number; app: string }): InspectIO {
  return {
    windows: async () => windows,
    call: async (op) => {
      if (op === 'class') return { className: answers.className ?? '' };
      if (op === 'uia') { if (answers.failUia) throw new Error('超时'); return { elements: answers.elements ?? [] }; }
      return {};
    },
    ...(current ? { current: () => current } : {}),
  };
}

test('classification follows exe, class, then whether any controls came back', () => {
  assert.equal(classifyWindow('msedge.exe', 'Chrome_WidgetWin_1', 40), 'browser', 'a browser engine is a browser even with a tree');
  assert.equal(classifyWindow('game.exe', 'UnityWndClass', 0), 'game');
  assert.equal(classifyWindow('notepad.exe', 'Notepad', 5), 'accessible');
  assert.equal(classifyWindow('weird.exe', 'Custom', 0), 'no-tree');
});

test('an accessible app is told to read controls by ref, screenshot only as fallback', async () => {
  const text = await inspectWindow({}, io(
    [win(1, 'notepad.exe', '无标题 - 记事本')],
    { className: 'Notepad', elements: [{ ref: '1/0', role: 'button', name: '确定' }] },
  ));
  assert.match(text, /可访问程序，读到 1 个控件/);
  assert.match(text, /按 ref 操作/);
  assert.match(text, /1\/0 button "确定"/);
});

test('a browser is steered to page_* instead of uia list', async () => {
  const text = await inspectWindow({ app: 'Edge' }, io(
    [win(7, 'msedge.exe', 'Edge')],
    { className: 'Chrome_WidgetWin_1', elements: [{ ref: '1/0', role: 'pane', name: '' }] },
  ));
  assert.match(text, /这是浏览器/);
  assert.match(text, /page_\*/);
  assert.match(text, /不要对它 uia list/);
});

test('a window with no controls falls back to screenshots, and a failed uia is said, not faked', async () => {
  const noTree = await inspectWindow({}, io([win(2, 'legacy.exe', '老程序')], { className: 'Custom', elements: [] }));
  assert.match(noTree, /没有可列出的控件——只能截图/);
  const failed = await inspectWindow({}, io([win(3, 'qt.exe', 'Qt')], { failUia: true }));
  assert.match(failed, /UIA 读取失败或超时——只能截图/);
});

test('inspect uses the bound window, else the largest, and refuses a name that is not open', async () => {
  const windows = [win(10, 'a.exe', 'A', { width: 300, height: 200 }), win(20, 'b.exe', 'B', { width: 1200, height: 900 })];
  const bound = await inspectWindow({}, io(windows, { className: 'X', elements: [] }, { hwnd: 10, app: 'A' }));
  assert.match(bound, /窗口「A」/);
  const largest = await inspectWindow({}, io(windows, { className: 'X', elements: [] }));
  assert.match(largest, /窗口「B」/);
  await assert.rejects(inspectWindow({ app: '不存在' }, io(windows, { className: 'X' })), (error: Error) =>
    error.message === '找不到叫「不存在」的窗口：先 desktop open 它，或 desktop open 看现在开着哪些窗口');
});

test('namedWindows matches title, then exe, then a title prefix', () => {
  const windows = [win(1, 'Weixin.exe', '微信'), win(2, 'msedge.exe', 'GitHub - Edge')];
  assert.equal(namedWindows(windows, '微信')[0]!.hwnd, 1);
  assert.equal(namedWindows(windows, 'weixin')[0]!.hwnd, 1, 'exe without .exe');
  assert.equal(namedWindows(windows, 'GitHub')[0]!.hwnd, 2, 'title prefix');
  assert.deepEqual(namedWindows(windows, ''), []);
});
