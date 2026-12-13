// tests/desktopUiaText.test.ts
// M3: uia actions are text-first — after setValue/invoke they read the control back and say what it now holds, and they
// no longer take a screenshot unless the agent asks for one with shot:true.
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop } from '../src/desktop/desktop.ts';

type Args = Record<string, unknown>;
const win = { hwnd: 500, owner: 0, pid: 5, exe: 'x.exe', title: 'X', minimized: false, width: 800, height: 600 };

function desk(overrides: Record<string, (args: Args) => unknown> = {}) {
  const calls: [string, Args][] = [];
  let shots = 0;
  const answers: Record<string, (a: Args) => unknown> = {
    windows: () => ({ windows: [win], foreground: 500 }),
    class: () => ({ className: 'X' }),
    uia: a => a.op === 'getText'
      ? { uia: { has: true, text: '你好', how: 'value' } }
      : { uia: { name: '编辑框', role: 'edit' } },
    // Unique bytes per picture, so the picture-diff does not mistake two shots for "unchanged".
    shot: a => { writeFileSync(String(a.file), `png${++shots}`); return { width: 1024, height: 768, clientWidth: 1600, clientHeight: 1200 }; },
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args) as Record<string, unknown>; } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 150 });
  return { desktop, calls, ops: () => calls.map(([op]) => op) };
}

test('setValue reads the control back and takes no picture by default', async () => {
  const d = desk();
  await d.desktop.act({ action: 'open', app: 'X' });
  const before = d.ops().length;
  const result = await d.desktop.act({ action: 'uia', op: 'setValue', ref: '1/0', value: '你好' });
  assert.equal(result.text, '已对「编辑框」（edit）执行 setValue。 读回：「你好」');
  assert.equal(result.image, undefined, 'text is enough: no screenshot');
  assert.ok(!d.ops().slice(before).includes('shot'), 'the uia action itself never asks for a picture');
});

test('an explicit shot:true attaches the picture after a uia action', async () => {
  const d = desk();
  await d.desktop.act({ action: 'open', app: 'X' });
  const result = await d.desktop.act({ action: 'uia', op: 'invoke', ref: '1/0', shot: true });
  assert.ok(result.image, 'shot:true asks for a picture');
  assert.ok(d.ops().includes('shot'));
});

test('when the control has no text the read-back is simply left out, not faked', async () => {
  const d = desk({ uia: a => a.op === 'getText' ? { uia: { has: false } } : { uia: { name: '编辑框', role: 'edit' } } });
  await d.desktop.act({ action: 'open', app: 'X' });
  const result = await d.desktop.act({ action: 'uia', op: 'setValue', ref: '1/0', value: '' });
  assert.equal(result.text, '已对「编辑框」（edit）执行 setValue。', 'no "读回" line when there is nothing to read');
});
