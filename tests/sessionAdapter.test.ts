// tests/sessionAdapter.test.ts
// Session-mode desktop adapter: all window/UIA/shot/input calls go through the child-session helper pipe.
// A fake helper records every call and writes tiny PNG placeholders; no real desktop is touched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createSessionDesktop, type SessionAuditEntry } from '../src/desktop/session.ts';
import { STOPPED } from '../src/desktop/turns.ts';
import { VK } from '../src/desktop/desktop.ts';

const WINDOW = { hwnd: 501, owner: 0, pid: 4242, exe: 'notepad.exe', title: '记账', minimized: false, width: 800, height: 600 };
const UIA = {
  name: '记账', count: 2, truncated: false,
  elements: [
    { ref: '1', role: 'Button', name: '保存', automationId: 'btnSave', patterns: ['Invoke'], x: 10, y: 20, width: 80, height: 24 },
    { ref: '2', role: 'Edit', name: '备注', automationId: '', patterns: [], x: 0, y: 0, width: 0, height: 0 },
  ],
};
const UIA_TEXT = '窗口「记账」的界面元素 2 个（全部）\n1 Button "保存" id=btnSave [Invoke] @10,20 80x24\n2 Edit "备注" id= [] @0,0 0x0';

type Call = [string, Record<string, unknown>];

function makeFake(initial: Array<typeof WINDOW> = [WINDOW]) {
  const calls: Call[] = [];
  let windows = [...initial];
  let stops = 0;
  const handlers: Record<string, (args: Record<string, unknown>) => Record<string, unknown>> = {
    windows: () => ({ windows, foreground: windows[0]?.hwnd ?? 0 }),
    shot: args => { writeFileSync(String(args.file), Buffer.from('shot-bytes')); return { width: 800, height: 600, clientWidth: 800, clientHeight: 600, left: 100, top: 50 }; },
    screen: args => { writeFileSync(String(args.file), Buffer.from('screen-bytes')); return { width: 1000, height: 500, clientWidth: 1000, clientHeight: 500, left: 0, top: 0 }; },
    uia: () => ({ uia: UIA }),
    url: () => ({ isolated: true }),
  };
  const helper = {
    call: async (op: string, args: Record<string, unknown> = {}) => {
      calls.push([op, args]);
      const handler = handlers[op];
      return handler ? handler(args) : {};
    },
    stop: () => { stops += 1; },
  };
  return { helper, calls, stops: () => stops, setWindows: (next: Array<typeof WINDOW>) => { windows = [...next]; } };
}

test('uia list is the zero-image success path and all calls go through the child helper', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  const list = await s.act({ action: 'uia', op: 'list' });
  assert.equal(list.text, UIA_TEXT);
  assert.equal(list.image, undefined);
  assert.deepEqual(f.calls.map(([op]) => op), ['windows', 'uia']);
  assert.deepEqual(f.calls[1]![1], { hwnd: WINDOW.hwnd, op: 'list' });
  const set = await s.act({ action: 'uia', op: 'setValue', ref: '2', value: '已改' });
  assert.equal(set.text, '已对「记账」执行 setValue。');
  assert.equal(set.image, undefined);
  assert.deepEqual(f.calls.at(-1), ['uia', { hwnd: WINDOW.hwnd, op: 'setValue', ref: '2', value: '已改' }]);
  assert.equal((await s.windows())[0]!.hwnd, WINDOW.hwnd);
});

test('window shot then rclick/rtype use child-session SendInput with screen coordinates', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  const shot = await s.act({ action: 'shot' });
  assert.equal(shot.text, '窗口「记账」的截图附在结果里（800×600）。按图上的像素用 rclick 带 x、y。');
  assert.equal(shot.image?.mediaType, 'image/png');
  assert.equal(shot.image?.data.toString(), 'shot-bytes');
  const shotCall = f.calls.find(([op]) => op === 'shot')!;
  assert.equal(shotCall[1].hwnd, WINDOW.hwnd);
  assert.equal(shotCall[1].edge, 1024);
  const click = await s.act({ action: 'rclick', x: 10, y: 20 });
  assert.deepEqual(f.calls.find(([op]) => op === 'rclick')![1], { x: 110, y: 70, right: false, count: 1, hold: 0 });
  assert.equal(click.text, '已点击。\n窗口「记账」的截图附在结果里（800×600）。按图上的像素用 rclick 带 x、y。');
  const typed = await s.act({ action: 'rtype', text: '你好', submit: true });
  assert.deepEqual(f.calls.filter(([op]) => op === 'rtype').at(-1)![1], { text: '你好' });
  assert.deepEqual(f.calls.filter(([op]) => op === 'rkey').at(-1)![1], { vk: VK.return, modifiers: [] });
  assert.equal(typed.text, '已输入并回车。\n窗口「记账」的截图附在结果里（800×600）。按图上的像素用 rclick 带 x、y。');
});

test('fullscreen screen sets its own view and boundary misuse is rejected exactly', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  const screen = await s.act({ action: 'screen' });
  assert.equal(screen.text, '整个屏幕的截图附在结果里（1000×500）。按图上的像素用 rclick 带 x、y。');
  assert.equal(screen.image?.data.toString(), 'screen-bytes');
  await assert.rejects(s.act({ action: 'rclick', x: 1001, y: 1 }), err => err instanceof Error && err.message === 'x、y 要在截图里面（1000×500）');
  await s.act({ action: 'rclick', x: 5, y: 6 });
  assert.deepEqual(f.calls.filter(([op]) => op === 'rclick').at(-1)![1], { x: 5, y: 6, right: false, count: 1, hold: 0 });
  await assert.rejects(s.act({ action: 'rscroll', direction: 'diagonal' }), err => err instanceof Error && err.message === 'direction 只能是 up、down、left 或 right');
  await assert.rejects(s.act({ action: 'rtype', text: '' }), err => err instanceof Error && err.message === 'text 不能是空的');
  await assert.rejects(s.act({ action: 'uia', op: 'fly' }), err => err instanceof Error && err.message === '不认识的 uia op：fly；可用：list、invoke、setValue、select、toggle、expand、collapse、scrollIntoView、getText、wait');
});

test('batch of 25 steps takes exactly one picture and is capped', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  await s.act({ action: 'shot' });
  const before = f.calls.filter(([op]) => op === 'shot').length;
  const steps: Array<Record<string, unknown>> = Array.from({ length: 24 }, () => ({ action: 'click', x: 10, y: 20 }));
  steps.push({ action: 'type', text: '完成' });
  const out = await s.act({ action: 'batch', steps: JSON.stringify(steps) });
  assert.equal(f.calls.filter(([op]) => op === 'shot').length - before, 1);
  assert.equal(f.calls.filter(([op]) => op === 'rclick').length, 24);
  assert.equal(out.image?.data.toString(), 'shot-bytes');
  assert.match(out.text, /第 1 步 click：已点击。/);
  assert.match(out.text, /第 25 步 type：已输入。\n窗口「记账」的截图附在结果里（800×600）。按图上的像素用 rclick 带 x、y。\n最后一步的截图附在结果里。$/);
  const tooMany = JSON.stringify(Array.from({ length: 26 }, () => ({ action: 'click', x: 1, y: 1 })));
  await assert.rejects(s.act({ action: 'batch', steps: tooMany }), err => err instanceof Error && err.message === '一批最多 25 步，这次给了 26 步');
});

test('halt blocks the next action at once, stops the helper, and release restores work', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  await s.act({ action: 'uia', op: 'list' });
  const before = f.calls.length;
  const out = s.halt();
  assert.equal(typeof out.cut, 'boolean');
  assert.equal(s.halted(), true);
  assert.equal(f.stops(), 1);
  await assert.rejects(s.act({ action: 'uia', op: 'list' }), err => err instanceof Error && err.message === STOPPED);
  assert.equal(f.calls.length, before);
  s.release();
  assert.equal(s.halted(), false);
  const again = await s.act({ action: 'uia', op: 'list' });
  assert.equal(again.text, UIA_TEXT);
});

test('audit records carry the session channel marker and sessionId', async () => {
  const entries: SessionAuditEntry[] = [];
  const f = makeFake();
  const s = createSessionDesktop({
    helper: f.helper, sessionId: 88,
    audit: { record: entry => { entries.push(entry); }, screenshots: () => false },
  });
  const list = await s.act({ action: 'uia', op: 'list' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.mode, 'session');
  assert.equal(entries[0]!.sessionId, 88);
  assert.equal(entries[0]!.tool, 'desktop');
  assert.equal(entries[0]!.action, 'uia');
  assert.equal(entries[0]!.ok, true);
  assert.equal(entries[0]!.result, list.text);
  await s.act({ action: 'shot' });
  assert.equal(entries[1]!.mode, 'session');
  assert.equal(entries[1]!.sessionId, 88);
  assert.equal(entries[1]!.image, undefined);
});

test('a window that disappeared is an error, never a fabricated success', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  await s.act({ action: 'shot' });
  f.setWindows([]);
  const rc = f.calls.filter(([op]) => op === 'rclick').length;
  await assert.rejects(s.act({ action: 'rclick', x: 1, y: 1 }), err => err instanceof Error && err.message === '窗口「记账」不见了（关掉了、最小化了或收进了托盘）：先 open 它');
  assert.equal(f.calls.filter(([op]) => op === 'rclick').length, rc);
  await assert.rejects(s.act({ action: 'shot' }), err => err instanceof Error && err.message === '窗口「记账」不见了（关掉了、最小化了或收进了托盘）：先 open 它');
});

test('open url launches the child session default browser with an isolated profile, not the main-desktop agent browser', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  const out = await s.act({ action: 'open', url: 'https://example.com' });
  assert.deepEqual(f.calls, [['url', { url: 'https://example.com', isolated: true }]]);
  assert.equal(out.text, '已在子会话里打开 https://example.com（用子会话独立的浏览器配置，不占主桌面）。');
});

test('open url falls back to the child-session default browser when isolation is unavailable', async () => {
  const s = createSessionDesktop({
    helper: { call: async (op, args) => { assert.equal(op, 'url'); assert.deepEqual(args, { url: 'https://example.com', isolated: true }); return {}; } },
    sessionId: 7,
  });
  const out = await s.act({ action: 'open', url: 'https://example.com' });
  assert.equal(out.text, '已在子会话里打开 https://example.com（用子会话的默认浏览器）。');
});

test('open url surfaces the helper failure and never pretends the page opened', async () => {
  const s = createSessionDesktop({
    helper: { call: async (op) => { assert.equal(op, 'url'); throw new Error('子会话里没有可用的默认浏览器'); } },
    sessionId: 7,
  });
  await assert.rejects(s.act({ action: 'open', url: 'https://example.com' }), /子会话里没有可用的默认浏览器/);
});

test('a plain second look at the same child-session window still carries its picture', async () => {
  const f = makeFake();
  const s = createSessionDesktop({ helper: f.helper, sessionId: 7 });
  const first = await s.act({ action: 'shot' });
  assert.equal(first.image?.data.toString(), 'shot-bytes');
  const again = await s.act({ action: 'shot' });
  assert.equal(again.image?.data.toString(), 'shot-bytes', 'a plain shot always carries its picture, unchanged pixels included');
  assert.doesNotMatch(again.text, /一模一样/);
  const clicked = await s.act({ action: 'rclick', x: 5, y: 6 });
  assert.equal(clicked.image?.data.toString(), 'shot-bytes', 'a picture after an action still comes back');
});

test('a covered child-session window is flagged as possibly stale, and keeps its picture', async () => {
  const helper = {
    call: async (op: string, args: Record<string, unknown>) => {
      if (op === 'windows') return { windows: [WINDOW], foreground: 0 };
      if (op === 'shot') {
        writeFileSync(String(args.file), Buffer.from('covered'));
        return { width: 800, height: 600, clientWidth: 800, clientHeight: 600, left: 100, top: 50, covered: true, foreground: false };
      }
      return {};
    },
  };
  const s = createSessionDesktop({ helper, sessionId: 7 });
  const seen = await s.act({ action: 'shot' });
  assert.equal(seen.image?.data.toString(), 'covered');
  assert.match(seen.text, /被别的窗口挡着、也不是最前面的，有些程序被挡住会停止刷新，这张图可能不是最新的/);
});
