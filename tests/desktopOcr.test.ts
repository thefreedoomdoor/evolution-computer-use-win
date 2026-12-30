// tests/desktopOcr.test.ts
// v0.8.0 desktop perception: OCR locate_text/click_text, shot ocr:true, Desktop.locate/winState, and inspect OCR advice.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop, type Listed } from '../src/desktop/desktop.ts';
import { inspectWindow, type InspectIO } from '../src/desktop/inspect.ts';

type Args = Record<string, unknown>;
const APP = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const OTHER = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };

const ocrPage = (overrides: Args = {}): Args => ({
  available: true, engine: 'winrt-ocr', language: 'zh-Hans', width: 1280, height: 1024,
  lines: [
    { text: '文件 编辑 保存', x: 20, y: 30, w: 100, h: 20, words: [
      { text: '文件', x: 20, y: 30, w: 30, h: 20 },
      { text: '编辑', x: 55, y: 30, w: 25, h: 20 },
      { text: '保存', x: 85, y: 30, w: 35, h: 20 },
    ] },
    { text: '另存为', x: 600, y: 400, w: 60, h: 20, words: [{ text: '另存为', x: 600, y: 400, w: 60, h: 20 }] },
    { text: '保存', x: 900, y: 500, w: 40, h: 18, words: [{ text: '保存', x: 900, y: 500, w: 40, h: 18 }] },
  ],
  ...overrides,
});

function fake(overrides: Record<string, (args: Args) => Args> = {}, windows = [OTHER, APP]) {
  const calls: [string, Args][] = [];
  let picture = 0;
  const answers: Record<string, (args: Args) => Args> = {
    windows: () => ({ windows, foreground: OTHER.hwnd }),
    shot: args => { writeFileSync(String(args.file), `png${++picture}`); return { width: 1280, height: 1024, clientWidth: 1280, clientHeight: 1024 }; },
    ocr: () => ocrPage(),
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args); } };
  return { calls, driver, ops: () => calls.map(([op]) => op) };
}
function setup(overrides: Record<string, (args: Args) => Args> = {}) {
  const f = fake(overrides);
  return { ...f, desktop: createDesktop({ driver: f.driver, running: async () => false, settleMs: 0, appearMs: 50 }) };
}

test('locate_text lists matching word boxes with centers and appends the compact layout', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const result = await s.desktop.act({ action: 'locate_text', text: '保存' });
  assert.equal(result.text, [
    '[1] 「保存」(x=85,y=30,w=35,h=20) 中心(103,40)',
    '[2] 「保存」(x=900,y=500,w=40,h=18) 中心(920,509)',
    '文字布局（图片 1280×1024）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=400 x=600] 另存为',
    '[y=500 x=900] 保存',
  ].join('\n'));
  assert.equal(result.image, undefined);
  const ocrCall = s.calls.find(([op]) => op === 'ocr')!;
  const shotCall = s.calls.filter(([op]) => op === 'shot').at(-1)!;
  assert.deepEqual(ocrCall[1], { file: shotCall[1].file }, 'OCR runs on the fresh screenshot file');
  assert.equal(shotCall[1].hwnd, APP.hwnd);
  assert.equal(s.ops().includes('click'), false, 'locate_text never clicks');
});

test('locate_text caps listed matches with max and returns only the layout when text is omitted', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const one = await s.desktop.act({ action: 'locate_text', text: '保存', max: 1 });
  assert.equal(one.text.split('\n')[0], '[1] 「保存」(x=85,y=30,w=35,h=20) 中心(103,40)');
  assert.equal(one.text.split('\n')[1], '文字布局（图片 1280×1024）：');
  const layout = await s.desktop.act({ action: 'locate_text' });
  assert.equal(layout.text, [
    '文字布局（图片 1280×1024）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=400 x=600] 另存为',
    '[y=500 x=900] 保存',
  ].join('\n'));
});

test('shot with ocr:true returns the same text layout and no image', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const layout = await s.desktop.act({ action: 'locate_text' });
  const seen = await s.desktop.act({ action: 'shot', ocr: true });
  assert.equal(seen.text, layout.text);
  assert.equal(seen.image, undefined);
  const shot = s.calls.filter(([op]) => op === 'shot').at(-1)!;
  assert.deepEqual([shot[1].x, shot[1].y, shot[1].w, shot[1].h, shot[1].markX, shot[1].markY], [0, 0, 0, 0, -1, -1]);
});

test('locate_text with no match throws OCR_TEXT_NOT_FOUND with the nearest lines', async () => {
  const page = ocrPage({ lines: [
    { text: '文件 编辑 保存', x: 20, y: 30, w: 100, h: 20, words: [] },
    { text: '打印预览', x: 20, y: 80, w: 80, h: 20, words: [] },
    { text: '另存为', x: 600, y: 400, w: 60, h: 20, words: [] },
  ] });
  const s = setup({ ocr: () => page });
  await s.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(s.desktop.act({ action: 'locate_text', text: '打印设置' }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「打印设置」；最接近的行：「打印预览」、「文件 编辑 保存」、「另存为」');
});

test('OCR unavailable is reported as OCR_NO_LANGUAGE_PACK or OCR_UNAVAILABLE, never faked', async () => {
  const noPack = setup({ ocr: () => ({ available: false, code: 'OCR_NO_LANGUAGE_PACK' }) });
  await noPack.desktop.act({ action: 'open', app: '微信' });
  const expected = 'OCR_NO_LANGUAGE_PACK：系统没有安装 OCR 语言包，读不了画面上的文字（装系统 OCR 语言包）：在 Windows「设置 → 时间和语言 → 语言」里添加中文或英文语言后重试。';
  await assert.rejects(noPack.desktop.act({ action: 'locate_text', text: '保存' }), (error: Error) => error.message === expected);
  await assert.rejects(noPack.desktop.act({ action: 'shot', ocr: true }), (error: Error) => error.message === expected);
  const unavailable = setup({ ocr: () => ({ available: false, code: 'OCR_UNAVAILABLE', detail: 'WinRT 初始化失败' }) });
  await unavailable.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(unavailable.desktop.act({ action: 'locate_text' }), (error: Error) => error.message === 'OCR_UNAVAILABLE：WinRT 初始化失败');
  const bare = setup({ ocr: () => ({ available: false }) });
  await bare.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(bare.desktop.act({ action: 'shot', ocr: true }), (error: Error) => error.message === 'OCR_UNAVAILABLE：系统 OCR 不可用');
});

test('click_text clicks the center of the matched word box through the ordinary click path', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const first = await s.desktop.act({ action: 'click_text', text: '保存' });
  assert.deepEqual(s.calls.find(([op]) => op === 'click')![1], { hwnd: APP.hwnd, x: 103, y: 40, right: false, count: 1, hold: 0 });
  assert.match(first.text, /^共 2 处匹配，点了第 1 处。已点击。/);
  const second = await s.desktop.act({ action: 'click_text', text: '保存', match: 2, double: true, right: true, hold: 1.5 });
  assert.deepEqual(s.calls.filter(([op]) => op === 'click')[1]![1], { hwnd: APP.hwnd, x: 920, y: 509, right: true, count: 2, hold: 1500 });
  assert.match(second.text, /^共 2 处匹配，点了第 2 处。已长按，按住 1.5 秒。/);
});

test('click_text reports missing text, no match, and an out-of-range match', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(s.desktop.act({ action: 'click_text' }), (error: Error) => error.message === 'click_text 要给 text（要点击的文字）');
  await assert.rejects(s.desktop.act({ action: 'click_text', text: '不存在的字' }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「不存在的字」；最接近的行：「文件 编辑 保存」、「另存为」、「保存」');
  await assert.rejects(s.desktop.act({ action: 'click_text', text: '保存', match: 3 }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「保存」的第 3 处（共 2 处匹配）');
  await assert.rejects(s.desktop.act({ action: 'click_text', text: '保存', match: 0 }), (error: Error) => error.message === 'match 是从 1 开始的第几个匹配（默认 1）');
  assert.equal(s.ops().includes('click'), false, 'nothing is clicked when the match is invalid');
});

test('Desktop.locate prefers automationId, then controlType+name, then name, and uses the box center', async () => {
  const elements = [
    { ref: '1/0', role: 'Text', name: '取消', automationId: '', x: 10, y: 10, width: 20, height: 10 },
    { ref: '1/1', role: 'Button', name: '保存', automationId: 'btnSave', x: 100, y: 200, width: 80, height: 30 },
    { ref: '1/2', role: 'Button', name: '保存', automationId: 'btnSaveAs', x: 300, y: 200, width: 80, height: 30 },
    { ref: '1/3', role: 'Button', name: '取消', automationId: 'btnCancel', x: 500, y: 200, width: 40, height: 20 },
    { ref: '1/4', role: 'Button', name: 'OK', automationId: 'btnOk', x: 42, y: 24 },
  ];
  const s = setup({ uia: () => ({ elements }) });
  await s.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(await s.desktop.locate({ automationId: 'BTNSAVEAS', name: '保存' }), { x: 340, y: 215 }, 'automationId wins over an earlier name match');
  assert.deepEqual(await s.desktop.locate({ controlType: 'button', name: '取消' }), { x: 520, y: 210 }, 'controlType+name picks the button, not the text row');
  assert.deepEqual(await s.desktop.locate({ name: '取消' }), { x: 20, y: 15 }, 'name alone takes the first matching element');
  assert.deepEqual(await s.desktop.locate({ name: 'OK' }), { x: 42, y: 24 }, 'no w/h means the element x,y itself');
  const uiaCall = s.calls.find(([op]) => op === 'uia')!;
  assert.deepEqual(uiaCall[1], { hwnd: APP.hwnd, op: 'list', max: 200 });
});

test('Desktop.locate falls back to OCR text and returns undefined when OCR is unavailable or unbound', async () => {
  const s = setup({ uia: () => ({ elements: [] }) });
  assert.equal(await s.desktop.locate({ text: '保存' }), undefined);
  assert.deepEqual(s.ops(), [], 'no bound window: no helper calls');
  await s.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(await s.desktop.locate({ name: '不存在的按钮', text: '保存' }), { x: 103, y: 40 });
  const uiaOnly = setup({ uia: () => ({ elements: [{ name: '保存', role: 'Button', x: 1, y: 2, width: 10, height: 10 }] }) });
  await uiaOnly.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(await uiaOnly.desktop.locate({ name: '保存', text: '保存' }), { x: 6, y: 7 }, 'UIA hit short-circuits OCR');
  assert.equal(uiaOnly.calls.filter(([op]) => op === 'ocr').length, 0);
  const noOcr = setup({ uia: () => ({ elements: [] }), ocr: () => ({ available: false, code: 'OCR_NO_LANGUAGE_PACK' }) });
  await noOcr.desktop.act({ action: 'open', app: '微信' });
  assert.equal(await noOcr.desktop.locate({ text: '保存' }), undefined, 'OCR unavailable is undefined, not an error');
  const uiaDown = setup({ uia: () => { throw new Error('UIA 超时'); }, ocr: () => ocrPage() });
  await uiaDown.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(await uiaDown.desktop.locate({ text: '保存' }), { x: 103, y: 40 }, 'failed UIA falls back to OCR');
});

test('Desktop.winState returns the bound window geometry and undefined when unbound or gone', async () => {
  const state = { hwnd: APP.hwnd, title: '微信', exe: 'Weixin.exe', left: 10, top: 20, width: 1750, height: 1400 };
  const s = setup({ winstate: () => state });
  assert.equal(await s.desktop.winState(), undefined);
  assert.equal(s.calls.length, 0);
  await s.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(await s.desktop.winState(), state);
  assert.deepEqual(s.calls.find(([op]) => op === 'winstate')![1], { hwnd: APP.hwnd });
  const gone = setup({ winstate: () => ({ hwnd: 0 }) });
  await gone.desktop.act({ action: 'open', app: '微信' });
  assert.equal(await gone.desktop.winState(), undefined, 'hwnd=0 means the window is gone');
  const failing = setup({ winstate: () => { throw new Error('bad'); } });
  await failing.desktop.act({ action: 'open', app: '微信' });
  assert.equal(await failing.desktop.winState(), undefined, 'helper failure is undefined, never a made-up geometry');
});

const win = (hwnd: number, exe: string, title: string, extra: Partial<Listed> = {}): Listed =>
  ({ hwnd, owner: 0, pid: hwnd, exe, title, minimized: false, width: 800, height: 600, ...extra });
function inspectIO(answers: { className?: string; elements?: Record<string, unknown>[]; failUia?: boolean }, extra: Partial<InspectIO> = {}): InspectIO {
  return {
    windows: async () => [win(2, 'legacy.exe', '老程序')],
    call: async op => {
      if (op === 'class') return { className: answers.className ?? 'Custom' };
      if (op === 'uia') { if (answers.failUia) throw new Error('超时'); return { elements: answers.elements ?? [] }; }
      return {};
    },
    ...extra,
  };
}

test('inspectWindow appends OCR guidance for no-tree/game/browser windows when ocr is provided', async () => {
  const rows = ['[y=30 x=20] 文件 编辑 保存', '[y=400 x=600] 另存为'];
  const noTree = await inspectWindow({}, inspectIO({}, { ocr: async () => ({ available: true, language: 'zh-Hans', lines: rows }) }));
  assert.ok(noTree.endsWith('\nOCR 可用（desktop action=locate_text / click_text，语言 zh-Hans）：\n[y=30 x=20] 文件 编辑 保存\n[y=400 x=600] 另存为'));
  const many = await inspectWindow({}, inspectIO({}, { ocr: async () => ({ available: true, language: 'en-US', lines: Array.from({ length: 12 }, (_, i) => `line ${i + 1}`) }) }));
  assert.ok(many.endsWith('OCR 可用（desktop action=locate_text / click_text，语言 en-US）：\nline 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8'));
  const unavailable = await inspectWindow({}, inspectIO({}, { ocr: async () => ({ available: false, code: 'OCR_NO_LANGUAGE_PACK' }) }));
  assert.ok(unavailable.endsWith('\nOCR 不可用：OCR_NO_LANGUAGE_PACK'));
  const game = await inspectWindow({}, {
    windows: async () => [win(3, 'game.exe', '游戏')],
    call: async op => op === 'class' ? { className: 'UnityWndClass' } : { elements: [] },
    ocr: async () => ({ available: true, language: 'zh-Hans', lines: ['开始游戏'] }),
  });
  assert.ok(game.endsWith('\nOCR 可用（desktop action=locate_text / click_text，语言 zh-Hans）：\n开始游戏'));
  const browser = await inspectWindow({ app: 'Edge' }, {
    windows: async () => [win(7, 'msedge.exe', 'Edge')],
    call: async op => op === 'class' ? { className: 'Chrome_WidgetWin_1' } : { elements: [{ ref: '1/0', role: 'pane', name: '' }] },
    ocr: async () => ({ available: true, language: 'zh-Hans', lines: ['页面文字'] }),
  });
  assert.ok(browser.endsWith('\nOCR 可用（desktop action=locate_text / click_text，语言 zh-Hans）：\n页面文字'));
  let asked = 0;
  const accessible = await inspectWindow({}, inspectIO({ elements: [{ ref: '1/0', role: 'button', name: '确定' }] }, {
    ocr: async () => { asked += 1; return { available: true, language: 'zh-Hans', lines: ['不该出现'] }; },
  }));
  assert.equal(asked, 0, 'an accessible window is never OCR-guided');
  assert.doesNotMatch(accessible, /OCR/);
  const plain = await inspectWindow({}, inspectIO({}));
  assert.doesNotMatch(plain, /OCR/, 'without ocr the output is unchanged');
});

test('desktop action=inspect passes the bound window OCR summary to inspect_window', async () => {
  const s = setup({ uia: () => ({ elements: [] }) });
  await s.desktop.act({ action: 'open', app: '微信' });
  const inspected = await s.desktop.act({ action: 'inspect' });
  assert.match(inspected.text, /OCR 可用（desktop action=locate_text \/ click_text，语言 zh-Hans）：/);
  assert.match(inspected.text, /\[y=30 x=20\] 文件 编辑 保存/);
});
