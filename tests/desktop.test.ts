// tests/desktop.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop, resolveSystemExecutable, SETTLE_MS } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
const WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };
const START_MENU = [{ name: '微信', appId: 'D:\\微信\\Weixin\\Weixin.exe' }, { name: '记事本', appId: 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App' }];

/** The Windows helper as it answered on the partner's computer: pictures are 1280 wide of a 1600-pixel client area. */
function fake(windows: typeof WECHAT[], overrides: Record<string, (args: Args) => Args> = {}) {
  const calls: [string, Args][] = [];
  let picture = 0;
  const answers: Record<string, (args: Args) => Args> = {
    windows: () => ({ windows, foreground: TERMINAL.hwnd }),
    // Each picture differs, the way real screenshots do; identical bytes would (correctly) trip the unchanged-screen hint.
    shot: args => { writeFileSync(String(args.file), `png${++picture}`); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; },
    cursor: () => ({ cursor: [10, 20] }),
    tray: () => ({ result: 'missing', cursor: [10, 20] }),
    apps: () => ({ apps: START_MENU }),
    refocus: () => ({ refocused: true }),
    restore: () => ({ restored: true }),
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args); } };
  return { calls, driver, ops: () => calls.map(([op]) => op) };
}
function setup(windows: typeof WECHAT[] = [TERMINAL, WECHAT], overrides: Record<string, (args: Args) => Args> = {}, running: string[] = []) {
  const f = fake(windows, overrides);
  return { ...f, desktop: createDesktop({ driver: f.driver, running: async exe => running.includes(exe), settleMs: 0, appearMs: 50 }) };
}

test('an open window is pictured; her pixels are mapped to the window and she sees the result', async () => {
  const s = setup();
  const opened = await s.desktop.act({ action: 'open', app: '微信' });
  assert.match(opened.text, /^微信 的截图附在结果里（1280×1024）。按图上的像素用 desktop click 带 x、y/);
  assert.match(String(opened.image!.data), /^png\d+$/);
  assert.equal(s.calls.find(([op]) => op === 'shot')![1].hwnd, WECHAT.hwnd);
  const clicked = await s.desktop.act({ action: 'click', x: 200, y: 400 });
  assert.deepEqual(s.calls.find(([op]) => op === 'click')![1], { hwnd: WECHAT.hwnd, x: 250, y: 500, right: false, count: 1, hold: 0 });
  assert.match(clicked.text, /^已点击。图上的红圈是刚才点到的地方，没点中就看偏了多少，改了再点。微信 的截图附在结果里/);
  const marked = s.calls.filter(([op]) => op === 'shot').at(-1)![1];
  assert.deepEqual([marked.markX, marked.markY], [250, 500], 'the click is drawn where it landed, in window pixels');
  assert.equal(s.calls.find(([op]) => op === 'shot')![1].markX, -1, 'a plain picture has no mark');
  assert.ok(clicked.image, 'a fresh picture after every action');
  await s.desktop.act({ action: 'click', x: 1, y: 1, double: true, right: true });
  assert.deepEqual(s.calls.filter(([op]) => op === 'click')[1]![1], { hwnd: WECHAT.hwnd, x: 1, y: 1, right: true, count: 2, hold: 0 });
  // A long press holds the button down for so long, and she is told it was held.
  const held = await s.desktop.act({ action: 'click', x: 1, y: 1, hold: 1.5 });
  assert.equal(s.calls.filter(([op]) => op === 'click')[2]![1].hold, 1500);
  assert.match(held.text, /^已长按，按住 1.5 秒。/);
  const key = await s.desktop.act({ action: 'press', key: 'w', hold: 2 });
  assert.deepEqual(s.calls.filter(([op]) => op === 'key').at(-1)![1], { hwnd: WECHAT.hwnd, vk: 0x57, modifiers: [], hold: 2000 });
  assert.match(key.text, /^已按 w，按住 2 秒。/);
  const clicks = s.calls.filter(([op]) => op === 'click').length;
  await assert.rejects(s.desktop.act({ action: 'click', x: 1, y: 1, hold: 30 }), /hold 是按住的秒数，大于 0、最多 10/);
  await assert.rejects(s.desktop.act({ action: 'press', key: 'w', hold: 0 }), /hold 是按住的秒数/);
  assert.equal(s.calls.filter(([op]) => op === 'click').length, clicks, 'nothing pressed for a hold out of range');
  // A drag: pressed at one end (held first if asked), let go at the other, both mapped like a click; the mark is where it ended.
  const drag = await s.desktop.act({ action: 'drag', x: 200, y: 400, x2: 600, y2: 400, hold: 1 });
  assert.deepEqual(s.calls.find(([op]) => op === 'drag')![1], { hwnd: WECHAT.hwnd, x: 250, y: 500, x2: 750, y2: 500, right: false, hold: 1000 });
  assert.match(drag.text, /^已按住 1 秒再拖过去。/);
  assert.deepEqual([s.calls.filter(([op]) => op === 'shot').at(-1)![1].markX, s.calls.filter(([op]) => op === 'shot').at(-1)![1].markY], [750, 500]);
  await assert.rejects(s.desktop.act({ action: 'drag', x: 200, y: 400 }), /要给 x、y/, 'a drag needs where it ends');
  assert.equal(s.ops().includes('refocus'), false, 'nothing took the focus, so nothing is given back');
});

test('a panel the program opened beside its window is named after each picture, and opened by its title', async () => {
  const composer = { hwnd: 1903374, owner: WECHAT.hwnd, pid: WECHAT.pid, exe: 'Weixin', title: '朋友圈', minimized: false, width: 2000, height: 2000 };
  const s = setup([TERMINAL, composer, WECHAT]);
  const main = await s.desktop.act({ action: 'open', app: '微信' });
  assert.equal(s.calls.find(([op]) => op === 'shot')![1].hwnd, WECHAT.hwnd, 'the main window, though the panel is larger');
  assert.match(main.text, /\n微信 还开着别的窗口：「朋友圈」，不在这张截图里；要操作它就 desktop open 它的标题。$/);
  const panel = await s.desktop.act({ action: 'open', app: '朋友圈' });
  assert.equal(s.calls.filter(([op]) => op === 'shot').at(-1)![1].hwnd, composer.hwnd);
  assert.match(panel.text, /^朋友圈 的截图[^\n]*\n朋友圈 还开着别的窗口：「微信」/);
});

test('a window that opens or closes after her input is told, with how soon, so she knows a replay must wait for it', async () => {
  const windows = [TERMINAL, WECHAT];
  const picker = { hwnd: 777, owner: WECHAT.hwnd, pid: WECHAT.pid, exe: 'Weixin', title: '选择文件', minimized: false, width: 900, height: 700 };
  const s = setup(windows, { click: () => { windows.push(picker); return {}; } });
  assert.doesNotMatch((await s.desktop.act({ action: 'open', app: '微信' })).text, /窗口变了/, 'opening is not a change');
  const clicked = await s.desktop.act({ action: 'click', x: 10, y: 10 });
  assert.match(clicked.text, /\n窗口变了：出现了「选择文件」（在上一次点击之后 \d+\.\d 秒内）。窗口是过一会儿才变的；存成操作时，用到它的那一步前面要加 wait/);
  assert.doesNotMatch((await s.desktop.act({ action: 'shot' })).text, /窗口变了/, 'said once');
  windows.pop();
  assert.match((await s.desktop.act({ action: 'press', key: 'escape' })).text, /窗口变了：关掉了「选择文件」（在上一次按键之后/);
});

test('a point outside the picture is refused before the window is touched', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(s.desktop.act({ action: 'click', x: 1300, y: 10 }), /要在截图里面（1280×1024）/);
  // 像素下标是 0..宽-1：等于宽/高就已经在图外（之前 > 放过了一像素）。
  await assert.rejects(s.desktop.act({ action: 'click', x: 1280, y: 10 }), /要在截图里面（1280×1024）/, 'x 等于宽度也拒绝');
  await assert.rejects(s.desktop.act({ action: 'click', x: 10, y: 1024 }), /要在截图里面（1280×1024）/, 'y 等于高度也拒绝');
  await assert.rejects(s.desktop.act({ action: 'click' }), /要给 x、y/);
  assert.equal(s.ops().includes('click'), false);
});

test('a minimized window is restored without taking the focus', async () => {
  const windows = [TERMINAL, { ...WECHAT, minimized: true }];
  const s = setup(windows, { restore: () => { windows[1] = WECHAT; return { restored: true }; } });
  const minimized = s.calls;
  const opened = await s.desktop.act({ action: 'open', app: 'weixin' });
  assert.deepEqual(minimized.find(([op]) => op === 'restore')![1], { hwnd: WECHAT.hwnd });
  assert.match(opened.text, /^它原来最小化着，已经还原，没有抢用户的焦点。\nweixin 的截图/);
});

test('a program closed to the tray is opened from its tray icon, and the focus goes back to the partner', async () => {
  const windows = [TERMINAL];
  const s = setup(windows, { tray: () => { windows.push(WECHAT); return { result: 'opened', cursor: [10, 20] }; } });
  const opened = await s.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(s.calls.find(([op]) => op === 'tray')![1], { name: '微信' });
  assert.deepEqual(s.calls.find(([op]) => op === 'refocus')![1], { hwnd: TERMINAL.hwnd });
  assert.match(opened.text, /^它收在托盘里，已经从托盘图标点开；焦点还给了用户原来的窗口。\n微信 的截图/);
  assert.equal(s.ops().includes('launch'), false, 'never a second copy');
});

test('a program that takes the front again after the hand-back is handed back again, and a failure is said', async () => {
  const windows = [TERMINAL];
  let front = TERMINAL.hwnd, stolen = 1;
  const s = setup(windows, {
    windows: () => ({ windows, foreground: front }),
    tray: () => { windows.push(WECHAT); front = WECHAT.hwnd; return { result: 'opened', cursor: [10, 20] }; },
    // WeChat comes to the front once more right after the first hand-back.
    refocus: args => { front = stolen-- > 0 ? WECHAT.hwnd : Number(args.hwnd); return { refocused: true }; },
  });
  assert.match((await s.desktop.act({ action: 'open', app: '微信' })).text, /焦点还给了用户原来的窗口/);
  assert.equal(s.ops().filter(op => op === 'refocus').length, 2);
  const stubbornWindows = [TERMINAL];
  let stubbornFront = TERMINAL.hwnd;
  const stubborn = setup(stubbornWindows, {
    windows: () => ({ windows: stubbornWindows, foreground: stubbornFront }),
    tray: () => { stubbornWindows.push(WECHAT); stubbornFront = WECHAT.hwnd; return { result: 'opened', cursor: [10, 20] }; },
  });
  assert.match((await stubborn.desktop.act({ action: 'open', app: '微信' })).text, /焦点没能还给用户原来的窗口/);
  assert.equal(stubborn.ops().filter(op => op === 'refocus').length, 3);
});

test('a pointer that moved while the tray was clicked is said, since it may not be the partner', async () => {
  const windows = [TERMINAL];
  const s = setup(windows, { tray: () => { windows.push(WECHAT); return { result: 'opened', cursor: [900, 700] }; } });
  assert.match((await s.desktop.act({ action: 'open', app: '微信' })).text, /用户的鼠标位置变了/);
});

test('running with no window and no tray icon is never launched again', async () => {
  const s = setup([TERMINAL], {}, ['Weixin']);
  await assert.rejects(s.desktop.act({ action: 'open', app: '微信' }), /微信 开着，但没有窗口，托盘里也找不到它的图标；再启动会多开一个/);
  assert.equal(s.ops().includes('launch'), false);
});

test('a program that is not running is launched from the Start menu, and the focus goes back', async () => {
  const windows = [TERMINAL];
  const s = setup(windows, { launch: () => { windows.push(WECHAT); return {}; } });
  const opened = await s.desktop.act({ action: 'open', app: '微信' });
  assert.deepEqual(s.calls.find(([op]) => op === 'launch')![1], { appId: 'D:\\微信\\Weixin\\Weixin.exe' });
  assert.match(opened.text, /^微信 没开，已经启动；焦点还给了用户原来的窗口。\n/);
});

test('a name nobody has is said; without a name she sees what is open', async () => {
  const s = setup();
  await assert.rejects(s.desktop.act({ action: 'open', app: '画图' }), /找不到叫「画图」的程序：开着的窗口、托盘图标和开始菜单里都没有/);
  assert.equal((await s.desktop.act({ action: 'open' })).text, '开着的窗口：Windows PowerShell、微信。收在托盘里的、没开的，写它的名字也能打开。');
});

test('keys: names people write and combinations; anything else is refused before the window is touched', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  await s.desktop.act({ action: 'press', key: 'Enter' });
  await s.desktop.act({ action: 'press', key: 'ctrl+f' });
  await s.desktop.act({ action: 'press', key: 'f5' });
  assert.deepEqual(s.calls.filter(([op]) => op === 'key').map(([, args]) => [args.vk, args.modifiers]), [[0x0d, []], [0x46, [0x11]], [0x74, []]]);
  await assert.rejects(s.desktop.act({ action: 'press', key: 'win+r' }), /不认识按键 win\+r/);
  await assert.rejects(s.desktop.act({ action: 'press', key: 'printscreen' }), /不认识按键/);
  assert.equal(s.calls.filter(([op]) => op === 'key').length, 3);
});

test('typing goes where she points first, then return if she submits', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const typed = await s.desktop.act({ action: 'type', x: 80, y: 40, text: '你好', submit: true });
  assert.deepEqual(s.calls.slice(-5).map(([op, args]) => [op, op === 'type' ? args.text : op === 'key' ? args.vk : op === 'click' ? [args.x, args.y] : '']), [['click', [100, 50]], ['type', '你好'], ['key', 0x0d], ['windows', ''], ['shot', '']]);
  assert.match(typed.text, /^已输入并回车。/);
  await assert.rejects(s.desktop.act({ action: 'type', text: '' }), /text 不能是空的/);
});

test('scrolling goes to the middle of the window unless she points', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  await s.desktop.act({ action: 'scroll', direction: 'down' });
  assert.deepEqual(s.calls.find(([op]) => op === 'scroll')![1], { hwnd: WECHAT.hwnd, x: 800, y: 640, up: -3, right: 0 });
  await assert.rejects(s.desktop.act({ action: 'scroll', direction: 'sideways' }), /direction 只能是/);
});

test('a zoom is a part of the window at its own pixels, enlarged', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const zoomed = await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 300, y2: 200 });
  const asked = s.calls.filter(([op]) => op === 'shot').at(-1)![1];
  assert.deepEqual([asked.x, asked.y, asked.w, asked.h, asked.grow], [125, 125, 250, 125, 4]);
  assert.match(zoomed.text, /^第 1 级放大（整图 1280×1024）。这块在整图上的左上角是 \(100,100\)，大小 200×100/);
  assert.match(zoomed.text, /再用 desktop click 传整图坐标/);
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 300, y: 100, x2: 100, y2: 200 }), /左上角/);
});

test('a window that went away is never pictured: she is told instead', async () => {
  const windows = [TERMINAL, WECHAT];
  const s = setup(windows);
  await s.desktop.act({ action: 'open', app: '微信' });
  windows.pop();
  const shots = s.calls.filter(([op]) => op === 'shot').length;
  await assert.rejects(s.desktop.act({ action: 'shot' }), /微信 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它/);
  await assert.rejects(s.desktop.act({ action: 'click', x: 1, y: 1 }), /还没有打开窗口/);
  assert.equal(s.calls.filter(([op]) => op === 'shot').length, shots);
});

test('a refusal from the helper is said as one; what she did is kept without what she typed', async () => {
  const s = setup(undefined, { click: () => { throw new Error('window 67996 is gone'); } });
  await assert.rejects(s.desktop.act({ action: 'shot' }), /还没有打开窗口/);
  await s.desktop.act({ action: 'open', app: '微信' });
  await assert.rejects(s.desktop.act({ action: 'click', x: 1, y: 1 }), /^Error: 没做成：window 67996 is gone$/);
  await s.desktop.act({ action: 'type', text: '秘密' });
  await assert.rejects(s.desktop.act({ action: 'fly' }), /不认识的 action：fly/);
  assert.deepEqual(s.desktop.recent().map(({ action, ok, app }) => [action, ok, app]), [['type', true, '微信'], ['click', false, '微信'], ['open', true, '微信'], ['shot', false, undefined]]);
  assert.doesNotMatch(JSON.stringify(s.desktop.recent()), /秘密/);
});

test('programs whose toolkit only takes real input are refused before a synthetic click, without switching to the command line', async () => {
  const cases: [string, string][] = [
    ['SunAwtFrame', 'Java/AWT/Swing'],
    ['SunAwtDialog', 'Java/AWT/Swing'],
    ['TkTopLevel', 'Tk'],
    ['Chrome_WidgetWin_1', 'Chromium/Electron/Edge'],
    ['WailsWebviewWindow', 'WebView2（Wails/Go 等）'],
    ['Qt652QWindowIcon', 'Qt'],
    ['GlassWndClass', 'JavaFX'],
  ];
  for (const [className, label] of cases) {
    const s = setup(undefined, { class: () => ({ className }) });
    await s.desktop.act({ action: 'open', app: '微信' });
    await assert.rejects(s.desktop.act({ action: 'click', x: 10, y: 10 }), (error: Error) => {
      if (!error.message.includes(label)) return false;
      // Chromium/Edge is a browser: the refusal steers to the agent's own browser (page_*), not uia on the shell.
      return label === 'Chromium/Electron/Edge'
        ? error.message.includes('浏览器内核') && error.message.includes('page_open')
        : error.message.includes('不处理后台模拟');
    });
    assert.equal(s.ops().includes('click'), false, `${className}: the helper is never asked to post a click that cannot work`);
  }
});

test('actions run one at a time, in order', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const s = setup();
  const slow = createDesktop({ driver: { call: async (op, args) => { if (op === 'click') await gate; return s.driver.call(op, args); } }, running: async () => false, settleMs: 0 });
  await slow.act({ action: 'open', app: '微信' });
  const first = slow.act({ action: 'click', x: 1, y: 1 });
  const second = slow.act({ action: 'press', key: 'tab' });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(s.ops().includes('key'), false, 'the key waits for the click');
  release();
  await Promise.all([first, second]);
  assert.ok(s.ops().indexOf('click') < s.ops().indexOf('key'));
});

test('open with a url goes to the agent browser behind everything and pictures that window', async () => {
  const BROWSER = { hwnd: 900, pid: 77, exe: 'msedge', title: '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili - 用户配置 1 - Microsoft Edge', minimized: false, width: 1265, height: 1372 };
  let shown = [TERMINAL];
  const f = fake(shown, { windows: () => ({ windows: shown, foreground: TERMINAL.hwnd }) });
  const browsed: string[] = [];
  const desktop = createDesktop({
    driver: f.driver, settleMs: 0,
    browse: async url => { browsed.push(url); shown = [TERMINAL, BROWSER]; return '哔哩哔哩 (゜-゜)つロ 干杯~-bilibili'; },
  });
  const result = await desktop.act({ action: 'open', app: 'Microsoft Edge', url: 'https://www.bilibili.com/' });
  assert.deepEqual(browsed, ['https://www.bilibili.com/'], 'the page is opened by the agent browser over CDP');
  assert.equal(f.ops().includes('url'), false, 'ShellExecute is not used, so nothing is brought to the front');
  const shot = f.calls.find(([op]) => op === 'shot')!;
  assert.equal(shot[1].hwnd, BROWSER.hwnd, 'the picture is the agent browser window');
  assert.match(result.text, /已在后台浏览器打开 https:\/\/www\.bilibili\.com\/.*前台窗口没有变/);
});

test('quiet skips the after-shot for a burst of sure actions, and a normal action still pictures', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const shotsBefore = s.ops().filter(op => op === 'shot').length;
  const quiet = await s.desktop.act({ action: 'click', x: 10, y: 20, quiet: true });
  assert.equal(quiet.text, '已点击。');
  assert.equal(quiet.image, undefined, 'quiet takes no picture');
  assert.equal(s.ops().filter(op => op === 'shot').length, shotsBefore, 'no extra shot for the quiet step');
  assert.ok(s.ops().includes('click'), 'the click itself still ran');
  const loud = await s.desktop.act({ action: 'click', x: 30, y: 40 });
  assert.ok(loud.image, 'a normal action still returns the picture');
  assert.equal(s.ops().filter(op => op === 'shot').length, shotsBefore + 1);
});

test('the settle wait is kept short for faster steps', () => {
  assert.equal(SETTLE_MS, 200, 'the repaint settle was lowered from 400ms to keep each step quick');
});

test('desktop primitives: displays, registry read, process kill, notify, waitfor', async () => {
  const s = setup(undefined, {
    displays: () => ({ displays: [{ device: '\\\\.\\DISPLAY1', primary: true, x: 0, y: 0, width: 1920, height: 1080, workingX: 0, workingY: 0, workingWidth: 1920, workingHeight: 1040 }] }),
    registry: (args: Args) => args.name === 'Path' ? ({ found: true, value: 'C:\\x', kind: 'String' }) : ({ found: false }),
    prockill: (args: Args) => args.name === 'svchost' ? ({ refused: true, name: 'svchost' }) : ({ killed: 2, name: String(args.name ?? '') }),
    notify: () => ({ shown: true }),
  });
  assert.match((await s.desktop.act({ action: 'displays' })).text, /显示器 1 块/);
  assert.match((await s.desktop.act({ action: 'registry', hive: 'HKCU', path: 'Environment', name: 'Path' })).text, /C:\\x/);
  assert.match((await s.desktop.act({ action: 'registry', hive: 'HKCU', path: 'Environment', name: 'Missing' })).text, /没找到/);
  assert.match((await s.desktop.act({ action: 'prockill', name: 'notepad' })).text, /已结束 2 个/);
  await assert.rejects(s.desktop.act({ action: 'prockill', name: 'svchost' }), /拒绝结束系统关键进程/);
  assert.match((await s.desktop.act({ action: 'notify', text: 'ok' })).text, /弹出通知/);
  assert.match((await s.desktop.act({ action: 'waitfor', text: '微信', seconds: 1 })).text, /等到了/);
  await assert.rejects(s.desktop.act({ action: 'waitfor', text: '不存在的东西', seconds: 0.5 }), /没有等到/);
  await assert.rejects(s.desktop.act({ action: 'registry', hive: 'zzz', path: 'x' }), /hive/);
});

test('prockill refuses wildcard names before calling the helper and still kills exact names', async () => {
  const s = setup(undefined, { prockill: (args: Args) => ({ killed: 1, name: String(args.name ?? '') }) });
  for (const name of ['note*', 'note?', 'note[0]', ']note', '  note*  ']) {
    await assert.rejects(s.desktop.act({ action: 'prockill', name }), (error: unknown) => {
      assert.equal((error as Error).message, 'prockill 的 name 只能是精确的进程名，不能包含通配符 *、?、[ 或 ]');
      return true;
    });
  }
  assert.equal(s.ops().includes('prockill'), false, 'no wildcard request ever reaches the helper');
  assert.equal((await s.desktop.act({ action: 'prockill', name: 'notepad' })).text, '已结束 1 个「notepad」进程。');
  assert.deepEqual(s.calls.find(([op]) => op === 'prockill')![1], { name: 'notepad' });
  assert.equal((await s.desktop.act({ action: 'prockill', name: 'notepad.exe' })).text, '已结束 1 个「notepad.exe」进程。', 'a literal .exe name is still a literal, not a pattern');
  assert.deepEqual(s.calls.filter(([op]) => op === 'prockill').map(([, args]) => args), [{ name: 'notepad' }, { name: 'notepad.exe' }]);
});

test('a plain second look still carries its picture even when the pixels are the same', async () => {
  let bytes = 'a';
  const s = setup(undefined, {
    shot: (args: Args) => { writeFileSync(String(args.file), bytes); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; },
  });
  assert.ok((await s.desktop.act({ action: 'open', app: '微信' })).image, 'the first look always comes with its picture');
  const again = await s.desktop.act({ action: 'shot' });
  assert.equal(String(again.image?.data), 'a', 'a plain shot always carries its picture, unchanged pixels included');
  assert.doesNotMatch(again.text, /一模一样/);
  bytes = 'b';
  assert.equal(String((await s.desktop.act({ action: 'shot' })).image?.data), 'b', 'a picture that really changed comes back');
});

test('a picture of a covered window says the frame may be stale, and is sent even when the bytes repeat', async () => {
  const s = setup(undefined, {
    shot: (args: Args) => { writeFileSync(String(args.file), 'covered'); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280, covered: true, foreground: false }; },
  });
  const first = await s.desktop.act({ action: 'open', app: '微信' });
  assert.ok(first.image, 'a covered capture is still shown, with the doubt attached');
  assert.match(first.text, /被别的窗口挡着、也不是最前面的，有些程序被挡住会停止刷新，这张图可能不是最新的/);
  const again = await s.desktop.act({ action: 'shot' });
  assert.ok(again.image, 'the picture is the answer to a plain shot; the doubt says whether it can be trusted');
});

test('a tiny window carrying the same title does not win over the program main window', async () => {
  const panel = { hwnd: 111, pid: 7, exe: 'QQ', title: 'QQ', minimized: false, width: 160, height: 28 };
  const main = { hwnd: 222, pid: 7, exe: 'QQ', title: 'QQ', minimized: false, width: 1200, height: 800 };
  const s = setup([panel, main]);
  const opened = await s.desktop.act({ action: 'open', app: 'QQ' });
  assert.equal(s.calls.find(([op]) => op === 'shot')![1].hwnd, main.hwnd);
  assert.match(opened.text, /QQ 的截图附在结果里/);
  const alone = setup([panel], {
    shot: (args: Args) => { writeFileSync(String(args.file), 'panel'); return { width: 160, height: 28, clientWidth: 160, clientHeight: 28 }; },
  });
  assert.match((await alone.desktop.act({ action: 'open', app: 'QQ' })).text, /这个窗口只有 160×28，很小：程序常留着同名的辅助窗口，这里可能不是主窗口/);
});

test('open with path honors observe=none and observe=delta with zero screenshots', async () => {
  const launched = { hwnd: 555, pid: 99, exe: 'Demo.exe', title: 'EVOCU Demo Window', minimized: false, width: 640, height: 480 };
  let didLaunch = false;
  const s = setup([], {
    windows: () => ({ windows: didLaunch ? [launched] : [], foreground: 0 }),
    launch: () => { didLaunch = true; return {}; },
    uia: () => ({ uia: { elements: [{ ref: '1', role: 'Edit', name: 'Token', value: '' }] } }),
  });
  const deltaRes = await s.desktop.act({ action: 'open', path: 'C:\\demo\\Demo.exe', observe: 'delta' });
  assert.equal(deltaRes.image, undefined, 'observe=delta must return 0 screenshots');
  assert.match(deltaRes.text, /已启动 C:\\demo\\Demo\.exe；/);
  assert.match(deltaRes.text, /Edit "Token"/);
  assert.equal(s.calls.some(([op]) => op === 'shot'), false, 'must not call shot when observe=delta');

  didLaunch = false;
  const s2 = setup([], {
    windows: () => ({ windows: didLaunch ? [launched] : [], foreground: 0 }),
    launch: () => { didLaunch = true; return {}; },
  });
  const noneRes = await s2.desktop.act({ action: 'open', path: 'C:\\demo\\Demo.exe', observe: 'none' });
  assert.equal(noneRes.image, undefined, 'observe=none must return 0 screenshots');
  assert.equal(noneRes.text, '已启动 C:\\demo\\Demo.exe；已绑定窗口「EVOCU Demo Window」。');
  assert.equal(s2.calls.some(([op]) => op === 'shot'), false);
});

test('resolveSystemExecutable resolves safe built-in names only and rejects traversal or shell metacharacters', () => {
  const fakeExists = (file: string) => file.toLowerCase().endsWith('\\system32\\notepad.exe');
  assert.equal(resolveSystemExecutable('notepad', { SystemRoot: 'C:\\Windows' }, fakeExists), 'C:\\Windows\\System32\\notepad.exe');
  assert.equal(resolveSystemExecutable('notepad.exe', { SystemRoot: 'C:\\Windows' }, fakeExists), 'C:\\Windows\\System32\\notepad.exe');
  assert.equal(resolveSystemExecutable('..\\notepad', { SystemRoot: 'C:\\Windows' }, fakeExists), undefined);
  assert.equal(resolveSystemExecutable('notepad && calc', { SystemRoot: 'C:\\Windows' }, fakeExists), undefined);
  assert.equal(resolveSystemExecutable('画图', { SystemRoot: 'C:\\Windows' }, fakeExists), undefined);
});

test('desktop type warns when x/y are omitted and stays concise when coordinates are provided', async () => {
  const s = setup();
  await s.desktop.act({ action: 'open', app: '微信' });
  const withoutPos = await s.desktop.act({ action: 'type', text: 'abc', observe: 'none' });
  assert.equal(withoutPos.text, '已输入。（未指定 x、y；后台模式若目标编辑区未获焦点可能未写入，请看截图确认或传 x、y 先点编辑区，也可改用 uia setValue。）');
  const withPos = await s.desktop.act({ action: 'type', text: 'abc', x: 100, y: 100, observe: 'none' });
  assert.equal(withPos.text, '已输入。');
});
