// tests/procedureAnchorGuard.test.ts
// v0.8.0：桌面语义锚点（UIA/OCR 优先、坐标回退 + anchor-miss）与过期状态拒绝（DESKTOP_STATE_CHANGED）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProcedure } from '../src/procedures/format.ts';
import { runProcedure, stateDelta, type Hands, type WindowState } from '../src/procedures/run.ts';
import type { DesktopInput } from '../src/desktop/desktop.ts';

const STABLE: WindowState = { hwnd: 42, title: '微信', exe: 'WeChat.exe', left: 0, top: 0, width: 800, height: 600 };

function desktopProc(steps: unknown[]) {
  return parseProcedure({ name: '发', category: 'wechat', description: '发', params: {}, where: 'desktop', steps });
}

function recorder(locate?: Hands['locate'], winState?: Hands['winState']) {
  const calls: DesktopInput[] = [];
  const hands: Hands = {
    act: async (input: DesktopInput) => { calls.push(input); return { text: 'ok' }; },
    ...(locate ? { locate } : {}),
    ...(winState ? { winState } : {}),
  };
  return { calls, hands };
}

test('stateDelta: title/exe/hwnd/size changes are reported; small size jitter is tolerated', () => {
  assert.equal(stateDelta(STABLE, { ...STABLE, width: 805, height: 603 }), undefined);
  assert.equal(stateDelta(STABLE, { ...STABLE, width: 830 }), '窗口尺寸从 800×600 变成了 830×600');
  assert.equal(stateDelta(STABLE, { ...STABLE, title: '别的' }), '窗口从「微信」变成了「别的」');
  assert.equal(stateDelta(STABLE, { ...STABLE, exe: 'Other.exe' }), '程序从 WeChat.exe 变成了 Other.exe');
  assert.equal(stateDelta(STABLE, { ...STABLE, hwnd: 43 }), '窗口句柄从 42 变成了 43');
  assert.equal(stateDelta(STABLE, { ...STABLE, hwnd: 0 }), '窗口已经不在了');
});

test('anchor first: the resolved point is clicked; a miss falls back to the stored pixel with anchor-miss note', async () => {
  const procedure = desktopProc([{ click: { x: 10, y: 20, anchor: { name: '发送' } } }]);
  const hit = recorder(async () => ({ x: 300, y: 400 }));
  const ok = await runProcedure(procedure, {}, hit.hands);
  assert.deepEqual(ok, { ok: true, rows: [], values: {} });
  assert.deepEqual(hit.calls.map(c => [c.action, c.x, c.y]), [['click', 300, 400]]);
  const miss = recorder(async () => undefined);
  const fell = await runProcedure(procedure, {}, miss.hands);
  assert.equal(fell.ok, true);
  assert.deepEqual(fell.ok ? fell.notes : undefined, ['anchor-miss：锚点 name=发送 没找到，用的存档坐标 (10, 20)']);
  assert.deepEqual(miss.calls.map(c => [c.action, c.x, c.y]), [['click', 10, 20]]);
});

test('anchor on type fills the point; strictAnchor fails with DESKTOP_ANCHOR_MISS; missing locate falls back', async () => {
  const procedure = desktopProc([{ type: { text: '你好', x: 5, y: 6, anchor: { automationId: 'edit' } } }]);
  const hit = recorder(async () => ({ x: 100, y: 200 }));
  await runProcedure(procedure, {}, hit.hands);
  assert.deepEqual(hit.calls.map(c => [c.action, c.x, c.y, c.text]), [['type', 100, 200, '你好']]);
  const strict = desktopProc([{ click: { x: 1, y: 2, anchor: { text: '发送' }, strictAnchor: true } }]);
  const failed = await runProcedure(strict, {}, recorder(async () => undefined).hands);
  assert.equal(failed.ok, false);
  assert.equal((failed as { error: string }).error, 'DESKTOP_ANCHOR_MISS：锚点 text=发送 没找到（strictAnchor），已停在这一步；先确认界面再继续');
  const noLocate = await runProcedure(desktopProc([{ click: { x: 7, y: 8, anchor: { controlType: 'button', name: '好' } } }]), {}, recorder().hands);
  assert.equal(noLocate.ok, true);
  assert.deepEqual(noLocate.ok ? noLocate.notes : undefined, ['anchor-miss：锚点 controlType=button name=好 没找到，用的存档坐标 (7, 8)']);
});

test('state guard: a title or size change mid-run aborts the remaining steps with DESKTOP_STATE_CHANGED', async () => {
  const procedure = desktopProc([{ click: { x: 1, y: 1 } }, { click: { x: 2, y: 2 } }, { click: { x: 3, y: 3 } }]);
  let poll = 0;
  const changed = recorder(undefined, async () => { poll += 1; return poll <= 1 ? STABLE : { ...STABLE, title: '别的窗口' }; });
  const failed = await runProcedure(procedure, {}, changed.hands);
  assert.equal(failed.ok, false);
  assert.equal((failed as { step: number }).step, 2);
  assert.equal((failed as { error: string }).error, 'DESKTOP_STATE_CHANGED：窗口从「微信」变成了「别的窗口」；已停在第 2 步，先确认界面再继续');
  assert.equal(changed.calls.length, 1, '第二步没执行');
  let sizePoll = 0;
  const resized = recorder(undefined, async () => { sizePoll += 1; return sizePoll <= 1 ? STABLE : { ...STABLE, width: 1000 }; });
  const sizeFailed = await runProcedure(procedure, {}, resized.hands);
  assert.equal(sizeFailed.ok, false);
  assert.equal((sizeFailed as { error: string }).error, 'DESKTOP_STATE_CHANGED：窗口尺寸从 800×600 变成了 1000×600；已停在第 2 步，先确认界面再继续');
  let jitterPoll = 0;
  const jitter = recorder(undefined, async () => { jitterPoll += 1; return jitterPoll <= 1 ? STABLE : { ...STABLE, width: 806, height: 604 }; });
  assert.equal((await runProcedure(procedure, {}, jitter.hands)).ok, true);
  let gonePoll = 0;
  const gone = recorder(undefined, async () => { gonePoll += 1; return gonePoll <= 1 ? STABLE : { ...STABLE, hwnd: 0 }; });
  const goneResult = await runProcedure(procedure, {}, gone.hands);
  assert.equal((goneResult as { error: string }).error, 'DESKTOP_STATE_CHANGED：窗口已经不在了；已停在第 2 步，先确认界面再继续');
});

test('state guard is skipped for screen/session runs and when the operation opens its window', async () => {
  const screen = parseProcedure({ name: '整屏', category: 'scr', description: '整屏', params: {}, where: 'screen', steps: [{ click: { x: 1, y: 1 } }, { click: { x: 2, y: 2 } }] });
  const calls: DesktopInput[] = [];
  const screenHands: Hands = {
    act: async (input) => { calls.push(input); return { text: 'ok' }; },
    winState: async () => { throw new Error('screen 不该查绑定窗口状态'); },
  };
  const ok = await runProcedure(screen, {}, screenHands);
  assert.equal(ok.ok, true);
  const openProc = desktopProc([{ open: '微信' }, { click: { x: 1, y: 1 } }, { click: { x: 2, y: 2 } }]);
  let n = 0;
  const openHands: Hands = {
    act: async () => ({ text: 'ok' }),
    winState: async () => { n += 1; return n <= 1 ? STABLE : { ...STABLE, title: '新窗口' }; },
  };
  // open 之后基线重建：新窗口是“新基线”，后续步骤不被当成突变。
  const openOk = await runProcedure(openProc, {}, openHands);
  assert.equal(openOk.ok, true);
});
