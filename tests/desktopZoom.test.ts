// tests/desktopZoom.test.ts
// Progressive zoom: frame a region of the image you were just given (the full shot or the last zoom frame) and get a
// sharper crop; each frame maps its pixels back to the FULL image, which is what click/type take. Crop sizes are computed
// the way the helper does (k = min(grow, edge/max(part))), so the numbers are deterministic. No real window.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop, MAX_ZOOM_LEVEL, IMAGE_EDGE, ZOOM_EDGE } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
const WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };

/** A driver whose shot computes the output size exactly like win32.ps1's Render: k = min(grow, edge / max(w,h)). */
function fake() {
  const calls: [string, Args][] = [];
  const windows = [TERMINAL, WECHAT];
  let picture = 0, lost = false;
  const answers: Record<string, (a: Args) => unknown> = {
    windows: () => ({ windows: lost ? [TERMINAL] : windows.map(w => ({ ...w })), foreground: TERMINAL.hwnd }),
    shot: a => {
      writeFileSync(String(a.file), `png${++picture}`);
      const w = Number(a.w) || 0, h = Number(a.h) || 0;
      if (!w || !h) return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1200 };
      const grow = Number(a.grow) || 1, edge = Number(a.edge) || 1280;
      const k = Math.min(grow, edge / Math.max(w, h));
      return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)), clientWidth: 1600, clientHeight: 1200 };
    },
    class: () => ({ className: 'Notepad' }),
    cursor: () => ({ cursor: [0, 0] }),
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>; } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 50 });
  return { desktop, calls, ops: () => calls.map(([op]) => op), loseWindow: () => { lost = true; }, lastShot: () => calls.filter(([op]) => op === 'shot').at(-1)![1] };
}
const opened = async (s: ReturnType<typeof fake>) => { await s.desktop.act({ action: 'open', app: '微信' }); return s; };

// --- 正向：逐级放大，坐标回映到整图，click 仍以整图为基准 ---

test('zoom deepens level by level and each frame reports the mapping back to the full image', async () => {
  const s = await opened(fake());
  const z1 = await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 });
  const asked1 = s.lastShot();
  assert.deepEqual([asked1.x, asked1.y, asked1.w, asked1.h, asked1.grow], [125, 125, 375, 250, 4], 'level 1 crops the window region (full-image × 1.25)');
  assert.equal(z1.text, '第 1 级放大（整图 1280×1024）。这块在整图上的左上角是 (100,100)，大小 300×200；这张局部图 1280×853。要看这块里第 (px,py) 点对应整图哪里：整图 x = 100 + px×300/1280，整图 y = 100 + py×200/853；再用 desktop click 传整图坐标。');

  // Zoom again on the 1280×853 frame: its (0,0,320,240) maps back to full (100,100,75,56) → window (125,125,94,70) → 376×280.
  const z2 = await s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 320, y2: 240 });
  const asked2 = s.lastShot();
  assert.deepEqual([asked2.x, asked2.y, asked2.w, asked2.h], [125, 125, 94, 70], 'level 2 crops deeper, still inside the window');
  assert.equal(z2.text, '第 2 级放大（整图 1280×1024）。这块在整图上的左上角是 (100,100)，大小 75×56；这张局部图 376×280。要看这块里第 (px,py) 点对应整图哪里：整图 x = 100 + px×75/376，整图 y = 100 + py×56/280；再用 desktop click 传整图坐标。');

  // A click after zooming still takes FULL-image pixels: (100,100) → window (125,125), unchanged by the zoom frame.
  await s.desktop.act({ action: 'click', x: 100, y: 100 });
  const clicked = s.calls.find(([op]) => op === 'click')![1];
  assert.deepEqual([clicked.hwnd, clicked.x, clicked.y], [WECHAT.hwnd, 125, 125]);
});

test('the mapping is geometrically correct: the frame centre lands on the region centre', () => {
  // L2 frame 376×280 showing full rect (100,100,75,56): centre px (188,140) → full (137.5,128) → window ×1.25 = (171.875,160);
  // the window region was (125,125,94,70) whose centre is (172,160). They agree, so the reported formula recovers the point.
  const fullX = 100 + 188 * 75 / 376, fullY = 100 + 140 * 56 / 280;
  assert.equal(Math.round(fullX * 1.25), 172);
  assert.equal(Math.round(fullY * 1.25), 160);
});

test('the full shot uses the small edge, while zoom crops keep the sharp edge', async () => {
  const s = await opened(fake());
  const fullShot = s.calls.filter(([op]) => op === 'shot')[0]![1];
  assert.equal(fullShot.edge, IMAGE_EDGE, 'the full-window shot is taken at the smaller edge (fewer vision tokens)');
  assert.equal(IMAGE_EDGE, 1024);
  await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 });
  assert.equal(s.lastShot().edge, ZOOM_EDGE, 'a zoomed crop stays at the sharper edge');
  assert.equal(ZOOM_EDGE, 1280);
});

// --- 边界：倍率/尺寸上限、无效区域、重新看整图重置级别 ---

test('a fresh full shot resets zooming to level 1', async () => {
  const s = await opened(fake());
  await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 });   // level 1
  await s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 320, y2: 240 });       // level 2
  await s.desktop.act({ action: 'shot' });                                     // back to level 0
  const again = await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 });
  assert.match(again.text, /^第 1 级放大（整图 1280×1024）/);
});

test('zooming so deep a frame would be too small is refused with a clear reason', async () => {
  const s = await opened(fake());
  await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 });           // level 1, 1280×853
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 20, y2: 20 }), /^Error: 这块放大后只有 24×24 像素，太糊了；给大一点的区域，或直接回整图点。$/);
});

test('the zoom level is capped', async () => {
  const s = await opened(fake());
  for (let i = 0; i < MAX_ZOOM_LEVEL; i++) {
    await s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 1280, y2: 1024 });             // frame whole image each time
  }
  await assert.rejects(
    s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 1280, y2: 1024 }),
    new RegExp(`^Error: 已经放大到第 ${MAX_ZOOM_LEVEL} 级，再放大会糊；先 desktop shot 重新看整窗，或直接在整图上点。$`),
  );
});

test('a region barely too small in full-image pixels is refused before the shot', async () => {
  const s = await opened(fake());
  await s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 });
  // On the 1280×853 frame, 16px ≈ 3.75 full-image px — under the 4px floor.
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 16, y2: 16 }), /这块太小了（在整图上只有 4×4 像素）/);
});

// --- 拒绝路径：未看整图、越界、无效顺序、窗口不在 ---

test('zoom needs a full shot first', async () => {
  const s = fake();
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 0, y: 0, x2: 100, y2: 100 }), /^Error: 还没看过这个窗口：先 desktop shot$/);
});

test('a region outside the current image is refused by its bounds', async () => {
  const s = await opened(fake());
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 1200, y: 100, x2: 1300, y2: 200 }), /^Error: zoom 的区域要在当前这张图里面（1280×1024）$/);
});

test('an inverted region is refused', async () => {
  const s = await opened(fake());
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 300, y: 100, x2: 100, y2: 200 }), /zoom 要给左上角 x、y 和右下角 x2、y2，且 x2 要大于 x、y2 要大于 y/);
});

test('a window that went away is reported, not turned into a fake frame', async () => {
  const s = await opened(fake());
  s.loseWindow();
  await assert.rejects(s.desktop.act({ action: 'zoom', x: 100, y: 100, x2: 400, y2: 300 }), /微信 的窗口不见了（关掉了、最小化了或收进了托盘）：先 desktop open 它/);
});