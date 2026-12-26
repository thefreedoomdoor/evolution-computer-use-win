// tests/desktopBrowserSteer.test.ts
// A browser (Chromium/Electron/Edge) in background mode is steered to the agent's own browser (page_*), not to UIA
// on the shell and not to posting input. Other real-input-only toolkits keep the UIA guidance. Exact strings.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
const WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };

const BROWSER = '这个程序（Chromium/Electron/Edge）是浏览器内核，后台模式的消息注入动不了它；UIA 也只列得出浏览器外壳（标签、菜单），列不出网页内容。网页任务不要对它 uia list：改用 agent 自己的专用浏览器（CDP）——desktop action=open 带 url，或直接 page_open 打开这个网址，再用 page_read/page_click/page_type/page_eval 操作，需要登录时用 page_shot 把登录页/二维码截给用户扫。不要改用命令行，也不要自行切前台。只有确实要操作用户「已经打开的」这扇 Edge 页面时，才请用户同意切到前台模式（或把该应用策略设为“只能前台”）。若是新开、无状态的网页任务而 page_* 也不行，优先请用户同意切到 session 模式：desktop_mode(mode="session", confirm=true)，或把该应用策略设为 “session”（不占主桌面键鼠）。';
const JAVA = '这个程序（Java/AWT/Swing）不处理后台模拟的点击，后台模式的消息注入动不了它。不要改用命令行，也不要自行切到前台。先试 uia：desktop action=uia op=list 看它的控件和编号，再按 ref 用 invoke/setValue 等操作；uia 也不行，优先请用户同意切到 session 模式：desktop_mode(mode="session", confirm=true)，或把该应用策略设为 “session”（不占主桌面键鼠，适合新开/无状态任务）；只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切到前台模式（或把该应用策略设为“只能前台”）。';

function fake(className: string) {
  const calls: [string, Args][] = [];
  const driver = {
    call: async (op: string, args: Args = {}) => {
      calls.push([op, args]);
      if (op === 'windows') return { windows: [WECHAT], foreground: WECHAT.hwnd };
      if (op === 'shot') { writeFileSync(String(args.file), 'png'); return { width: 1024, height: 768, clientWidth: 1600, clientHeight: 1200 }; }
      if (op === 'class') return { className };
      return {};
    },
  };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 50 });
  return { desktop, calls, ops: () => calls.map(([op]) => op) };
}
const opened = async (s: ReturnType<typeof fake>) => { await s.desktop.act({ action: 'open', app: '微信' }); return s; };

// --- 正向：浏览器内核被引导去 page_* ---

test('a Chromium window steers a click to page_*, with the exact browser message', async () => {
  const s = await opened(fake('Chrome_WidgetWin_1'));
  await assert.rejects(s.desktop.act({ action: 'click', x: 10, y: 10 }), (error: Error) => error.message === BROWSER);
  assert.equal(s.ops().includes('click'), false, 'no synthetic click is posted to a browser that would drop it');
});

test('the browser message names page_open/page_read and forbids uia list on the shell', () => {
  assert.ok(BROWSER.includes('page_open'), 'points to the agent browser');
  assert.ok(BROWSER.includes('不要对它 uia list'), 'does not send the agent to uia the browser shell');
  assert.ok(BROWSER.includes('只有确实要操作用户「已经打开的」这扇 Edge 页面时'), 'foreground is only for the user’s own open page');
});

// --- 边界：其它“只认真实输入”的框架仍走 uia 指引 ---

test('a Java/AWT window keeps the UIA guidance, not the browser text', async () => {
  const s = await opened(fake('SunAwtFrame'));
  await assert.rejects(s.desktop.act({ action: 'click', x: 10, y: 10 }), (error: Error) => error.message === JAVA);
});

// --- 拒绝路径：粘贴/按键等同样被拦，且一律不发输入 ---

test('paste on a Chromium window gets the same browser steer and posts nothing', async () => {
  const s = await opened(fake('Chrome_WidgetWin_1'));
  await assert.rejects(s.desktop.act({ action: 'paste' }), (error: Error) => error.message === BROWSER);
  assert.equal(s.ops().includes('paste'), false);
});