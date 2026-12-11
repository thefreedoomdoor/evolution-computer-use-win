// tests/desktopClipboard.test.ts
// Clipboard as the agent meets it: read the user's shared text, replace it, paste it into a window's focused control.
// Everything here is a fake driver, so every message and argument is pinned without Windows or a real clipboard.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop, type Desktop } from '../src/desktop/desktop.ts';
import { INPUTS } from '../src/desktop/turns.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';

type Args = Record<string, unknown>;
const wrong = (input: Args) => input as unknown as Parameters<Desktop['act']>[0];
const WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };

function fake(windows: (typeof WECHAT)[], overrides: Record<string, (args: Args) => unknown> = {}) {
  const calls: [string, Args][] = [];
  let picture = 0;
  const answers: Record<string, (args: Args) => unknown> = {
    windows: () => ({ windows, foreground: TERMINAL.hwnd }),
    shot: args => { writeFileSync(String(args.file), `png${++picture}`); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; },
    class: () => ({ className: 'Notepad' }),
    clipget: () => ({ present: true, text: '用户复制的文字' }),
    clipset: () => ({}),
    paste: () => ({}),
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}): Promise<Record<string, unknown>> => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>; } };
  return { calls, driver, ops: () => calls.map(([op]) => op) };
}
function setup(windows: (typeof WECHAT)[] = [TERMINAL, WECHAT], overrides: Record<string, (args: Args) => unknown> = {}) {
  const f = fake(windows, overrides);
  return { ...f, desktop: createDesktop({ driver: f.driver, running: async () => false, settleMs: 0, appearMs: 50 }) };
}
const opened = async (s: ReturnType<typeof setup>, app = '微信') => { await s.desktop.act({ action: 'open', app }); return s; };

// --- positive ---

test('clipboard get returns the text the helper read, and needs no open window', async () => {
  const s = setup();
  const read = await s.desktop.act({ action: 'clipboard', op: 'get' });
  assert.equal(read.text, '剪贴板里的文字（7 个字符）：\n用户复制的文字');
  assert.deepEqual(s.calls.find(([op]) => op === 'clipget')![1], {}, 'reading the clipboard takes no arguments');
  assert.ok(!s.ops().includes('windows'), 'reading the clipboard never lists windows');
});

test('clipboard set replaces the shared text and says how much it wrote', async () => {
  const s = setup();
  const wrote = await s.desktop.act({ action: 'clipboard', op: 'set', text: '新的内容' });
  assert.deepEqual(s.calls.find(([op]) => op === 'clipset')![1], { text: '新的内容' });
  assert.equal(wrote.text, '已把 4 个字符放进剪贴板（这会替换掉用户原来复制的内容）。');
});

test('paste posts WM_PASTE into the window and shows a fresh picture', async () => {
  const s = await opened(setup());
  const before = s.ops().filter(op => op === 'shot').length;
  const pasted = await s.desktop.act({ action: 'paste' });
  assert.deepEqual(s.calls.find(([op]) => op === 'paste')![1], { hwnd: WECHAT.hwnd });
  assert.equal(s.ops().filter(op => op === 'shot').length, before + 1, 'one fresh picture after the paste');
  assert.match(pasted.text, /^已粘贴剪贴板的内容。微信 的截图附在结果里（1280×1024）。/);
  assert.match(String(pasted.image!.data), /^png\d+$/);
});

// --- boundary ---

test('clipboard get says so when the clipboard holds no text', async () => {
  const s = setup([TERMINAL, WECHAT], { clipget: () => ({ present: false, text: '' }) });
  const read = await s.desktop.act({ action: 'clipboard', op: 'get' });
  assert.equal(read.text, '剪贴板里现在没有文字（可能是图片、文件或空的）。');
});

test('clipboard get names an empty string as empty, not as missing', async () => {
  const s = setup([TERMINAL, WECHAT], { clipget: () => ({ present: true, text: '' }) });
  const read = await s.desktop.act({ action: 'clipboard', op: 'get' });
  assert.equal(read.text, '剪贴板里是空的文字。');
});

test('clipboard set accepts an empty string (clearing the clipboard is a real command)', async () => {
  const s = setup();
  const wrote = await s.desktop.act({ action: 'clipboard', op: 'set', text: '' });
  assert.deepEqual(s.calls.find(([op]) => op === 'clipset')![1], { text: '' });
  assert.equal(wrote.text, '已把 0 个字符放进剪贴板（这会替换掉用户原来复制的内容）。');
});

test('paste can click first and submit afterwards', async () => {
  const s = await opened(setup());
  await s.desktop.act({ action: 'paste', x: 100, y: 200, submit: true });
  const click = s.calls.find(([op]) => op === 'click');
  assert.ok(click, 'a click lands before the paste when x and y are given');
  assert.ok(s.ops().includes('paste'), 'the paste still runs after the click');
  assert.ok(s.ops().includes('key'), 'submit presses Enter after the paste');
});

// --- refusal ---

test('clipboard refuses to guess which operation to run', async () => {
  const s = setup();
  await assert.rejects(s.desktop.act({ action: 'clipboard' }), /clipboard 要给 op：get 读取、set 写入（配合 text）/);
  await assert.rejects(s.desktop.act({ action: 'clipboard', op: 'frobnicate' }), /clipboard 要给 op：get 读取、set 写入/);
  assert.ok(!s.ops().includes('clipget') && !s.ops().includes('clipset'), 'an unknown op never reaches the helper');
});

test('clipboard set needs a string text, and a number is refused', async () => {
  const s = setup();
  await assert.rejects(s.desktop.act({ action: 'clipboard', op: 'set' }), /clipboard op=set 要给 text（要放进剪贴板的文字，可以是空的）/);
  await assert.rejects(s.desktop.act(wrong({ action: 'clipboard', op: 'set', text: 42 })), /clipboard op=set 要给 text/);
  assert.ok(!s.ops().includes('clipset'));
});

test('a clipboard the helper cannot open is reported as 没做成 with its reason', async () => {
  const s = setup([TERMINAL, WECHAT], { clipset: () => { throw new Error('剪贴板被别的程序占着，这次没写进去'); } });
  await assert.rejects(s.desktop.act({ action: 'clipboard', op: 'set', text: 'x' }), /^Error: 没做成：剪贴板被别的程序占着，这次没写进去$/);
});

test('paste refuses a Chromium window that ignores posted input', async () => {
  const s = await opened(setup([TERMINAL, { ...WECHAT, exe: 'msedge' }], { class: () => ({ className: 'Chrome_WidgetWin_1' }) }), '微信');
  await assert.rejects(s.desktop.act({ action: 'paste' }), /这个程序（Chromium\/Electron\/Edge）是浏览器内核.*page_open/);
  assert.ok(!s.ops().includes('paste'), 'nothing is posted to a window that would drop it');
});

test('the desktop tool tells the model that clipboard and paste exist', () => {
  const tools = computerTools({ desktop: { act: async () => ({ text: '' }) }, library: { dir: 'D:/stub/operations' } } as unknown as ToolsDeps);
  const spec = tools.find(tool => tool.name === 'desktop');
  assert.ok(spec);
  assert.match(spec!.description, /clipboard（op=get 读剪贴板里的文字/);
  assert.match(spec!.description, /paste（把剪贴板内容粘贴进当前窗口的输入框/);
  assert.equal(INPUTS.paste, '粘贴', 'the turn recorder knows the name of this action');
  assert.equal(INPUTS.clipboard, undefined, 'reading the clipboard is not a turn on a window');
});
