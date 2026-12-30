// tests/desktopOcrScreen.test.ts
// v0.8.0: the same OCR perception (locate_text / click_text / shot ocr:true) on foreground Screen and child-session desktop.
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { createScreen } from '../src/desktop/screen.ts';
import { createSessionDesktop } from '../src/desktop/session.ts';

type Args = Record<string, unknown>;
const OCR_NO_LANGUAGE_PACK = 'OCR_NO_LANGUAGE_PACK：系统没有安装 OCR 语言包，读不了画面上的文字（装系统 OCR 语言包）：在 Windows「设置 → 时间和语言 → 语言」里添加中文或英文语言后重试。';

const screenPage = (overrides: Args = {}): Args => ({
  available: true, engine: 'winrt-ocr', language: 'zh-Hans', width: 1280, height: 800,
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

const sessionPage = (overrides: Args = {}): Args => ({
  available: true, engine: 'winrt-ocr', language: 'zh-Hans', width: 1000, height: 500,
  lines: [
    { text: '文件 编辑 保存', x: 20, y: 30, w: 100, h: 20, words: [
      { text: '文件', x: 20, y: 30, w: 30, h: 20 },
      { text: '编辑', x: 55, y: 30, w: 25, h: 20 },
      { text: '保存', x: 85, y: 30, w: 35, h: 20 },
    ] },
    { text: '另存为', x: 600, y: 300, w: 60, h: 20, words: [{ text: '另存为', x: 600, y: 300, w: 60, h: 20 }] },
    { text: '保存', x: 900, y: 400, w: 40, h: 18, words: [{ text: '保存', x: 900, y: 400, w: 40, h: 18 }] },
  ],
  ...overrides,
});

/** Foreground helpers: `hands` (admin: screen/OCR/real input) and `eyes` (windows). No real process is started. */
function screenHelpers(options: { ocr?: (args: Args) => Args; screen?: (args: Args) => Args } = {}) {
  const calls: [string, string, Args][] = [];
  const ocrFiles: string[] = [];
  let picture = 0;
  const helper = (who: string) => ({ call: async (op: string, args: Args = {}) => {
    calls.push([who, op, args]);
    if (op === 'windows') return { windows: [], foreground: 0 };
    if (op === 'apps') return { apps: [] };
    if (op === 'tray') return { result: 'missing' };
    if (op === 'refocus') return { refocused: true };
    // A screen of 2560×1600 whose left edge is at -2560, pictured 1280×800.
    if (op === 'screen') { writeFileSync(String(args.file), `png${++picture}`); return (options.screen ?? (() => ({ width: 1280, height: 800, clientWidth: 2560, clientHeight: 1600, left: -2560, top: 0 })))(args); }
    if (op === 'ocr') {
      assert.equal(existsSync(String(args.file)), true, 'the screenshot file is still there while OCR runs');
      ocrFiles.push(String(args.file));
      return (options.ocr ?? (() => screenPage()))(args);
    }
    return {};
  } });
  return {
    calls, ocrFiles, hands: helper('hands'), eyes: helper('eyes'),
    by: (who: string) => calls.filter(([each]) => each === who).map(([, op, args]) => [op, args] as const),
  };
}

function screenApp(options: { ocr?: (args: Args) => Args; screen?: (args: Args) => Args } = {}) {
  const h = screenHelpers(options);
  return { ...h, screen: createScreen({ hands: h.hands, eyes: h.eyes, settleMs: 0, lingerMs: 20 }) };
}

test('Screen locate_text lists matching word boxes with centers and appends the compact layout', async () => {
  const s = screenApp();
  const result = await s.screen.act({ action: 'locate_text', text: '保存' });
  assert.equal(result.text, [
    '[1] 「保存」(x=85,y=30,w=35,h=20) 中心(103,40)',
    '[2] 「保存」(x=900,y=500,w=40,h=18) 中心(920,509)',
    '文字布局（图片 1280×800）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=400 x=600] 另存为',
    '[y=500 x=900] 保存',
  ].join('\n'));
  assert.equal(result.image, undefined);
  const screenCalls = s.by('hands').filter(([op]) => op === 'screen');
  const shotCall = screenCalls.at(-1)!;
  const ocrCall = s.by('hands').find(([op]) => op === 'ocr')!;
  assert.deepEqual(ocrCall[1], { file: shotCall[1].file }, 'OCR runs on the fresh screenshot file');
  assert.deepEqual([shotCall[1].x, shotCall[1].y, shotCall[1].w, shotCall[1].h, shotCall[1].markX, shotCall[1].markY], [0, 0, 0, 0, -1, -1]);
  assert.equal(existsSync(String(shotCall[1].file)), false, 'the temporary PNG is removed after OCR');
  assert.equal(s.by('hands').some(([op]) => op === 'rclick'), false, 'locate_text never clicks');
});

test('Screen locate_text caps matches with max and returns only the layout when text is omitted', async () => {
  const s = screenApp();
  const one = await s.screen.act({ action: 'locate_text', text: '保存', max: 1 });
  assert.equal(one.text.split('\n')[0], '[1] 「保存」(x=85,y=30,w=35,h=20) 中心(103,40)');
  assert.equal(one.text.split('\n')[1], '文字布局（图片 1280×800）：');
  const layout = await s.screen.act({ action: 'locate_text' });
  assert.equal(layout.text, [
    '文字布局（图片 1280×800）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=400 x=600] 另存为',
    '[y=500 x=900] 保存',
  ].join('\n'));
});

test('Screen shot with ocr:true returns the text layout and never an image', async () => {
  const s = screenApp();
  const layout = await s.screen.act({ action: 'locate_text' });
  const seen = await s.screen.act({ action: 'shot', ocr: true });
  assert.equal(seen.text, layout.text);
  assert.equal(seen.image, undefined);
  const shot = s.by('hands').filter(([op]) => op === 'screen').at(-1)!;
  assert.deepEqual([shot[1].x, shot[1].y, shot[1].w, shot[1].h, shot[1].markX, shot[1].markY], [0, 0, 0, 0, -1, -1]);
});

test('Screen locate_text reports no match with the nearest lines', async () => {
  const page = screenPage({ lines: [
    { text: '文件 编辑 保存', x: 20, y: 30, w: 100, h: 20, words: [] },
    { text: '打印预览', x: 20, y: 80, w: 80, h: 20, words: [] },
    { text: '另存为', x: 600, y: 400, w: 60, h: 20, words: [] },
  ] });
  const s = screenApp({ ocr: () => page });
  await assert.rejects(s.screen.act({ action: 'locate_text', text: '打印设置' }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「打印设置」；最接近的行：「打印预览」、「文件 编辑 保存」、「另存为」');
  assert.equal(existsSync(s.ocrFiles.at(-1)!), false, 'the temporary PNG is removed even on failure');
});

test('Screen OCR unavailable is reported as OCR_NO_LANGUAGE_PACK or OCR_UNAVAILABLE, never faked', async () => {
  const noPack = screenApp({ ocr: () => ({ available: false, code: 'OCR_NO_LANGUAGE_PACK' }) });
  await assert.rejects(noPack.screen.act({ action: 'locate_text', text: '保存' }), (error: Error) => error.message === OCR_NO_LANGUAGE_PACK);
  await assert.rejects(noPack.screen.act({ action: 'shot', ocr: true }), (error: Error) => error.message === OCR_NO_LANGUAGE_PACK);
  assert.equal(existsSync(noPack.ocrFiles.at(-1)!), false, 'the temporary PNG is removed when OCR is unavailable');
  const unavailable = screenApp({ ocr: () => ({ available: false, code: 'OCR_UNAVAILABLE', detail: 'WinRT 初始化失败' }) });
  await assert.rejects(unavailable.screen.act({ action: 'locate_text' }), (error: Error) => error.message === 'OCR_UNAVAILABLE：WinRT 初始化失败');
  const bare = screenApp({ ocr: () => ({ available: false }) });
  await assert.rejects(bare.screen.act({ action: 'shot', ocr: true }), (error: Error) => error.message === 'OCR_UNAVAILABLE：系统 OCR 不可用');
  const thrown = screenApp({ ocr: () => { throw new Error('OCR_UNAVAILABLE：WinRT 初始化失败'); } });
  await assert.rejects(thrown.screen.act({ action: 'locate_text', text: '保存' }), (error: Error) => error.message === 'OCR_UNAVAILABLE：WinRT 初始化失败');
});

test('Screen click_text clicks the mapped center through the ordinary rclick path, honouring match/double/right/hold', async () => {
  const s = screenApp();
  // Establish the view first: screen pixels = picture pixels × 2, screen left edge at -2560.
  await s.screen.act({ action: 'shot' });
  const first = await s.screen.act({ action: 'click_text', text: '保存' });
  assert.deepEqual(s.by('hands').find(([op]) => op === 'rclick')![1], { x: -2354, y: 80, right: false, count: 1, hold: 0 });
  assert.equal(first.text, '共 2 处匹配，点了第 1 处。已点击。图上的红圈是刚才点到的地方，没点中就看偏了多少，改了再点。整个屏幕的截图附在结果里（1280×800）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。');
  const lastScreen = s.by('hands').filter(([op]) => op === 'screen').at(-1)!;
  assert.deepEqual([lastScreen[1].markX, lastScreen[1].markY], [206, 80], 'the red circle marks the clicked picture point');
  const second = await s.screen.act({ action: 'click_text', text: '保存', match: 2, double: true, right: true, hold: 1.5 });
  assert.deepEqual(s.by('hands').filter(([op]) => op === 'rclick')[1]![1], { x: -720, y: 1018, right: true, count: 2, hold: 1500 });
  assert.match(second.text, /^共 2 处匹配，点了第 2 处。已长按，按住 1.5 秒。/);
  const single = await s.screen.act({ action: 'click_text', text: '另存为' });
  assert.match(single.text, /^已点击。(?!.*处匹配)/);
});

test('Screen click_text rejects missing text, no match, invalid match and out-of-range match without clicking', async () => {
  const s = screenApp();
  await assert.rejects(s.screen.act({ action: 'click_text' }), (error: Error) => error.message === 'click_text 要给 text（要点击的文字）');
  await assert.rejects(s.screen.act({ action: 'click_text', text: '保存', match: 0 }), (error: Error) => error.message === 'match 是从 1 开始的第几个匹配（默认 1）');
  await assert.rejects(s.screen.act({ action: 'click_text', text: '不存在的字' }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「不存在的字」；最接近的行：「文件 编辑 保存」、「另存为」、「保存」');
  await assert.rejects(s.screen.act({ action: 'click_text', text: '保存', match: 3 }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「保存」的第 3 处（共 2 处匹配）');
  assert.equal(s.by('hands').some(([op]) => op === 'rclick'), false, 'nothing is clicked when the match is invalid');
});

const WINDOW = { hwnd: 501, owner: 0, pid: 4242, exe: 'notepad.exe', title: '记账', minimized: false, width: 800, height: 600 };

/** Child-session helper pipe: every call goes through `helper.call`; no real process is started. */
function sessionFake(options: { ocr?: (args: Args) => Args } = {}) {
  const calls: [string, Args][] = [];
  const ocrFiles: string[] = [];
  const handlers: Record<string, (args: Args) => Args> = {
    windows: () => ({ windows: [WINDOW], foreground: WINDOW.hwnd }),
    shot: args => { writeFileSync(String(args.file), 'shot-bytes'); return { width: 800, height: 600, clientWidth: 1600, clientHeight: 1200, left: 100, top: 50 }; },
    screen: args => { writeFileSync(String(args.file), 'screen-bytes'); return { width: 1000, height: 500, clientWidth: 2000, clientHeight: 1000, left: 100, top: 50 }; },
    ocr: args => {
      assert.equal(existsSync(String(args.file)), true, 'the screenshot file is still there while OCR runs');
      ocrFiles.push(String(args.file));
      return (options.ocr ?? (() => sessionPage()))(args);
    },
  };
  const helper = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); const handler = handlers[op]; return handler ? handler(args) : {}; } };
  const session = createSessionDesktop({ helper, sessionId: 7 });
  return { calls, ocrFiles, session, ops: () => calls.map(([op]) => op), by: (op: string) => calls.filter(([each]) => each === op).map(([, args]) => args) };
}

test('Session locate_text lists matches and layout through the child-session helper', async () => {
  const f = sessionFake();
  const result = await f.session.act({ action: 'locate_text', text: '保存' });
  assert.equal(result.text, [
    '[1] 「保存」(x=85,y=30,w=35,h=20) 中心(103,40)',
    '[2] 「保存」(x=900,y=400,w=40,h=18) 中心(920,409)',
    '文字布局（图片 1000×500）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=300 x=600] 另存为',
    '[y=400 x=900] 保存',
  ].join('\n'));
  assert.equal(result.image, undefined);
  const screenCall = f.by('screen').at(-1)!;
  assert.deepEqual(f.by('ocr').at(-1), { file: screenCall.file }, 'OCR runs on the fresh whole-screen picture');
  assert.equal(existsSync(String(screenCall.file)), false, 'the temporary PNG is removed after OCR');
  assert.equal(f.ops().includes('rclick'), false, 'locate_text never clicks');
  const layout = await f.session.act({ action: 'locate_text' });
  assert.equal(layout.text, [
    '文字布局（图片 1000×500）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=300 x=600] 另存为',
    '[y=400 x=900] 保存',
  ].join('\n'));
  const one = await f.session.act({ action: 'locate_text', text: '保存', max: 1 });
  assert.equal(one.text.split('\n')[0], '[1] 「保存」(x=85,y=30,w=35,h=20) 中心(103,40)');
  assert.equal(one.text.split('\n')[1], '文字布局（图片 1000×500）：');
});

test('Session shot with ocr:true returns the window layout and never an image', async () => {
  const f = sessionFake({ ocr: () => sessionPage({ width: 800, height: 600 }) });
  const seen = await f.session.act({ action: 'shot', ocr: true });
  assert.equal(seen.text, [
    '文字布局（图片 800×600）：',
    '[y=30 x=20] 文件 编辑 保存',
    '[y=300 x=600] 另存为',
    '[y=400 x=900] 保存',
  ].join('\n'));
  assert.equal(seen.image, undefined);
  const shot = f.by('shot').at(-1)!;
  assert.equal(shot.hwnd, WINDOW.hwnd);
  assert.deepEqual(f.by('ocr').at(-1), { file: shot.file });
  assert.equal(existsSync(String(shot.file)), false, 'the temporary PNG is removed after OCR');
});

test('Session click_text clicks the mapped center through the ordinary rclick path, honouring match/double/right/hold', async () => {
  const f = sessionFake();
  const first = await f.session.act({ action: 'click_text', text: '保存' });
  // Screen picture pixels × 2, screen left/top at (100, 50): center (103,40) → local (206,80) → screen (306,130).
  assert.deepEqual(f.by('rclick')[0], { x: 306, y: 130, right: false, count: 1, hold: 0 });
  assert.equal(first.text, '共 2 处匹配，点了第 1 处。已点击。\n窗口「记账」的截图附在结果里（800×600）。按图上的像素用 rclick 带 x、y。');
  const second = await f.session.act({ action: 'click_text', text: '保存', match: 2, double: true, right: true, hold: 1.5, quiet: true });
  assert.deepEqual(f.by('rclick')[1], { x: 1940, y: 868, right: true, count: 2, hold: 1500 });
  assert.equal(second.text, '共 2 处匹配，点了第 2 处。已长按，按住 1.5 秒。');
  const single = await f.session.act({ action: 'click_text', text: '另存为', quiet: true });
  assert.equal(single.text, '已点击。');
  assert.equal(f.by('rclick').length, 3);
});

test('Session locate_text and click_text reject no match, invalid match and unavailable OCR', async () => {
  const f = sessionFake();
  await assert.rejects(f.session.act({ action: 'locate_text', text: '不存在的字' }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「不存在的字」；最接近的行：「文件 编辑 保存」、「另存为」、「保存」');
  await assert.rejects(f.session.act({ action: 'click_text' }), (error: Error) => error.message === 'click_text 要给 text（要点击的文字）');
  await assert.rejects(f.session.act({ action: 'click_text', text: '保存', match: 0 }), (error: Error) => error.message === 'match 是从 1 开始的第几个匹配（默认 1）');
  await assert.rejects(f.session.act({ action: 'click_text', text: '保存', match: 3 }), (error: Error) =>
    error.message === 'OCR_TEXT_NOT_FOUND：没找到「保存」的第 3 处（共 2 处匹配）');
  assert.equal(f.ops().includes('rclick'), false, 'nothing is clicked when the match is invalid');
  assert.equal(existsSync(f.ocrFiles.at(-1)!), false, 'the temporary PNG is removed even on failure');
  const noPack = sessionFake({ ocr: () => ({ available: false, code: 'OCR_NO_LANGUAGE_PACK' }) });
  await assert.rejects(noPack.session.act({ action: 'locate_text', text: '保存' }), (error: Error) => error.message === OCR_NO_LANGUAGE_PACK);
  await assert.rejects(noPack.session.act({ action: 'shot', ocr: true }), (error: Error) => error.message === OCR_NO_LANGUAGE_PACK);
  assert.equal(existsSync(noPack.ocrFiles.at(-1)!), false, 'the temporary PNG is removed when OCR is unavailable');
  const unavailable = sessionFake({ ocr: () => ({ available: false, code: 'OCR_UNAVAILABLE', detail: 'WinRT 初始化失败' }) });
  await assert.rejects(unavailable.session.act({ action: 'shot', ocr: true }), (error: Error) => error.message === 'OCR_UNAVAILABLE：WinRT 初始化失败');
  const bare = sessionFake({ ocr: () => ({ available: false }) });
  await assert.rejects(bare.session.act({ action: 'locate_text', text: '保存' }), (error: Error) => error.message === 'OCR_UNAVAILABLE：系统 OCR 不可用');
});
