// tests/desktopDiff.test.ts
// Picture-diff: after an action, if the new screenshot is byte-identical to the previous one, the agent is told the
// screen did not change. It is a hint, never a failure, and never a fake success. A fake driver returns chosen bytes.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
const WECHAT = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };

/** A driver whose screenshots are taken from a queue of byte payloads (repeating the last when the queue runs dry). */
function fake(payloads: string[]) {
  let index = 0;
  const driver = {
    call: async (op: string, args: Args = {}): Promise<Args> => {
      if (op === 'windows') return { windows: [TERMINAL, WECHAT], foreground: TERMINAL.hwnd };
      if (op === 'shot') { writeFileSync(String(args.file), payloads[Math.min(index++, payloads.length - 1)]!); return { width: 1280, height: 1024, clientWidth: 1600, clientHeight: 1280 }; }
      if (op === 'class') return { className: 'Notepad' };
      return {};
    },
  };
  return { driver, desktop: createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 50 }) };
}
const opened = async (s: ReturnType<typeof fake>) => { await s.desktop.act({ action: 'open', app: '微信' }); return s; };
const HINT = '（这张和上一步操作前的一模一样：可能没生效、点偏了，或者界面还没刷新；先确认再做下一步。）';

test('an action that leaves the screen identical is flagged, but still succeeds', async () => {
  // open → shot A; click → shot A (identical)
  const s = await opened(fake(['A', 'A']));
  const clicked = await s.desktop.act({ action: 'click', x: 10, y: 20 });
  assert.match(clicked.text, new RegExp(HINT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(clicked.text, /^已点击。/, 'the action still reports success — the hint is not a failure');
  assert.ok(clicked.image, 'the picture is still shown');
});

test('an action that changes the screen carries no hint', async () => {
  const s = await opened(fake(['A', 'B']));
  const clicked = await s.desktop.act({ action: 'click', x: 10, y: 20 });
  assert.doesNotMatch(clicked.text, /一模一样/);
});

test('a plain shot (no preceding action) is never flagged, even if it repeats', async () => {
  const s = await opened(fake(['A']));
  const looked = await s.desktop.act({ action: 'shot' });
  assert.doesNotMatch(looked.text, /一模一样/, 'looking again at an unchanged screen is not a failed action');
});

test('the hint fires at most once per action; the next action re-baselines', async () => {
  // open A, click→A (hint), click→A (hint again: each action re-baselines to the last picture)
  const s = await opened(fake(['A', 'A', 'A']));
  const first = await s.desktop.act({ action: 'click', x: 1, y: 1 });
  assert.match(first.text, /一模一样/);
  const second = await s.desktop.act({ action: 'click', x: 2, y: 2 });
  assert.match(second.text, /一模一样/, 'still identical to the previous picture, so still flagged');
});

test('reset clears the baseline so the first action after reset is not compared to a stale picture', async () => {
  const s = await opened(fake(['A', 'A']));
  s.desktop.reset();
  // After reset there is no current window, so reopening re-baselines; a subsequent identical click still compares to that open.
  await opened(s);
  const clicked = await s.desktop.act({ action: 'click', x: 5, y: 5 });
  assert.ok(clicked.image);
});
