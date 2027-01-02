// tests/procedureControlFlow.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProcedure, ProcedureError } from '../src/procedures/format.ts';
import { buildRepairPack, failureText, repairPackText, runProcedure, type Driver } from '../src/procedures/run.ts';
import type { DesktopInput } from '../src/desktop/desktop.ts';

const page = (steps: unknown[]) => parseProcedure({ name: 'probe', description: '探路', params: {}, steps });
const picture = { data: Buffer.from('png'), mediaType: 'image/png' as const };

function fakeDriver(overrides: Partial<Driver> = {}) {
  const calls: string[] = [];
  const driver: Driver = {
    open: async url => { calls.push(`open ${url}`); },
    click: async target => { calls.push(`click ${JSON.stringify(target)}`); },
    type: async (target, text) => { calls.push(`type ${text}`); },
    press: async key => { calls.push(`press ${key}`); },
    wait: async condition => { calls.push(`wait ${JSON.stringify(condition)}`); },
    has: async () => true,
    extract: async () => [],
    evaluate: async () => 1,
    brief: async () => '当前页 · probe',
    ...overrides,
  };
  return { driver, calls };
}

const bad = (steps: unknown[], pattern: RegExp) => assert.throws(
  () => page(steps),
  (error: Error) => error instanceof ProcedureError && pattern.test(error.message),
);

test('repeatUntil requires maxIterations within 1..20', () => {
  bad([{ repeatUntil: { steps: [{ press: 'Tab' }] } }], /^steps\[0\]\.repeatUntil\.maxIterations：必须写 maxIterations（1 到 20 的整数）$/);
  bad([{ repeatUntil: { maxIterations: 0, steps: [{ press: 'Tab' }] } }], /^steps\[0\]\.repeatUntil\.maxIterations：应该是 1 到 20 的整数$/);
  bad([{ repeatUntil: { maxIterations: 21, steps: [{ press: 'Tab' }] } }], /^steps\[0\]\.repeatUntil\.maxIterations：应该是 1 到 20 的整数$/);
});

test('control steps refuse nesting deeper than 2 levels', () => {
  const nest = (level: number): unknown => level === 0 ? { press: 'Tab' } : { ifExists: { anchor: { text: 'x' }, then: [nest(level - 1)] } };
  bad([nest(3)], /^steps\[0\]\.ifExists\.then\[0\]\.ifExists\.then\[0\]：控制流最多嵌套 2 层（ifExists \/ repeatUntil）$/);
  const loop = (level: number): unknown => level === 0 ? { press: 'Tab' } : { repeatUntil: { maxIterations: 2, steps: [loop(level - 1)] } };
  bad([loop(3)], /控制流最多嵌套 2 层/);
});

test('repeatUntil refuses outward steps anywhere inside it', () => {
  bad([{ repeatUntil: { maxIterations: 3, steps: [{ click: { text: '下一项' }, outward: true }] } }], /^steps\[0\]\.repeatUntil\.steps\[0\]\.outward：repeatUntil 里不能有 outward: true 的步骤（循环可能失控）$/);
  bad([{ repeatUntil: { maxIterations: 3, steps: [{ ifExists: { anchor: { text: 'x' }, then: [{ click: { text: '提交' }, outward: true }] } }] } }], /repeatUntil 里不能有 outward: true 的步骤（循环可能失控）$/);
});

test('outward steps refuse onError skip/repair, directly or through control flow', () => {
  bad([{ click: { text: '发送' }, outward: true, onError: 'skip' }], /^steps\[0\]\.onError：有 outward: true 的步骤不能用 onError "skip"，只能 stop$/);
  bad([{ click: { text: '发送' }, outward: true, onError: 'repair' }], /^steps\[0\]\.onError：有 outward: true 的步骤不能用 onError "repair"，只能 stop$/);
  bad([{ ifExists: { anchor: { text: 'x' }, then: [{ click: { text: '发送' }, outward: true }] }, onError: 'skip' }], /^steps\[0\]\.onError：有 outward: true 的步骤不能用 onError "skip"，只能 stop$/);
});

test('ifExists / repeatUntil validate their branch arrays', () => {
  bad([{ ifExists: { anchor: { text: 'x' }, then: [] } }], /^steps\[0\]\.ifExists\.then：要有 1 到 40 步$/);
  bad([{ ifExists: { anchor: { text: 'x' }, then: [{ press: 'Tab' }], else: [] } }], /^steps\[0\]\.ifExists\.else：要有 1 到 40 步$/);
  bad([{ repeatUntil: { maxIterations: 2, steps: [] } }], /^steps\[0\]\.repeatUntil\.steps：要有 1 到 40 步$/);
  bad([{ ifExists: { anchor: { text: 'x' }, timeoutMs: 60001, then: [{ press: 'Tab' }] } }], /^steps\[0\]\.ifExists\.timeoutMs：应该是 0 到 60000 的整数毫秒$/);
});

test('ifExists runs then when the anchor shows and else when it does not', async () => {
  const proc = page([{ ifExists: { anchor: { role: 'button', name: '继续' }, timeoutMs: 0, then: [{ click: { role: 'button', name: '继续' } }], else: [{ click: { role: 'button', name: '取消' } }] } }]);
  const shown = fakeDriver({ has: async () => true });
  const a = await runProcedure(proc, {}, shown.driver);
  assert.equal(a.ok, true);
  assert.deepEqual(shown.calls, ['click {"anchor":{"role":"button","name":"继续"}}']);
  const hidden = fakeDriver({ has: async () => false });
  const b = await runProcedure(proc, {}, hidden.driver);
  assert.equal(b.ok, true);
  assert.deepEqual(hidden.calls, ['click {"anchor":{"role":"button","name":"取消"}}']);
});

test('ifExists without else does nothing when the anchor is missing', async () => {
  const proc = page([{ ifExists: { anchor: { role: 'button', name: '广告' }, timeoutMs: 0, then: [{ click: { role: 'button', name: '广告' } }] } }, { press: 'Tab' }]);
  const { driver, calls } = fakeDriver({ has: async () => false });
  const res = await runProcedure(proc, {}, driver);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, ['press Tab']);
});

test('repeatUntil stops as soon as stopWhen holds', async () => {
  const proc = page([{ repeatUntil: { maxIterations: 5, stopWhen: { text: '完成' }, steps: [{ press: 'Tab' }] } }]);
  let rounds = 0;
  const { driver, calls } = fakeDriver({
    press: async key => { calls.push(`press ${key}`); rounds += 1; },
    has: async condition => rounds >= 2 && condition.text === '完成',
  });
  const res = await runProcedure(proc, {}, driver);
  assert.equal(res.ok, true);
  assert.equal(rounds, 2);
  assert.deepEqual(calls, ['press Tab', 'press Tab']);
});

test('repeatUntil is capped by maxIterations when stopWhen never holds', async () => {
  const proc = page([{ repeatUntil: { maxIterations: 3, stopWhen: { text: '永远不到' }, steps: [{ press: 'Tab' }] } }]);
  const { driver, calls } = fakeDriver({ has: async () => false });
  const res = await runProcedure(proc, {}, driver);
  assert.equal(res.ok, true);
  assert.deepEqual(calls, ['press Tab', 'press Tab', 'press Tab']);
});

test('onError skip records a note and keeps going; default stop fails at the step', async () => {
  const clickFail = async () => { throw new Error('页面上找不到 button「找不到」'); };
  const skipped = await runProcedure(
    page([{ click: { role: 'button', name: '找不到' }, onError: 'skip' }, { press: 'Tab' }]),
    {},
    fakeDriver({ click: clickFail }).driver,
  );
  assert.equal(skipped.ok, true);
  if (skipped.ok) assert.deepEqual(skipped.notes, ['第 1 步（点 button 「找不到」）出错已跳过（onError: "skip"）：页面上找不到 button「找不到」']);
  const stopped = await runProcedure(
    page([{ click: { role: 'button', name: '找不到' } }, { press: 'Tab' }]),
    {},
    fakeDriver({ click: clickFail }).driver,
  );
  assert.equal(stopped.ok, false);
  if (!stopped.ok) {
    assert.equal(stopped.step, 1);
    assert.equal(stopped.error, '页面上找不到 button「找不到」');
    assert.equal(stopped.outwardDone, false);
  }
});

test('onError on a control step skips the whole step', async () => {
  const res = await runProcedure(
    page([{ repeatUntil: { maxIterations: 2, steps: [{ click: { role: 'button', name: '坏了' } }] }, onError: 'skip' }, { press: 'Tab' }]),
    {},
    fakeDriver({ click: async () => { throw new Error('页面上找不到 button「坏了」'); } }).driver,
  );
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.notes?.length, 1);
});

test('a failure inside repeatUntil carries the exact nested path everywhere', async () => {
  const proc = page([
    { wait: { text: '开始' } },
    { repeatUntil: { maxIterations: 3, steps: [{ click: { role: 'button', name: '下一项' } }] } },
  ]);
  const res = await runProcedure(proc, {}, fakeDriver({ click: async () => { throw new Error('页面上找不到 button「下一项」'); } }).driver);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.step, 2);
  assert.equal(res.path, 'step[1].repeatUntil[iter=1].step[0]');
  assert.equal(res.nested, true);
  assert.equal(res.expected, '{"role":"button","name":"下一项"}');
  assert.match(failureText('probe/run', res), /第 2 步（点 button 「下一项」，位置 step\[1\]\.repeatUntil\[iter=1\]\.step\[0\]）/);
  const pack = buildRepairPack(proc, res);
  assert.equal(pack.path, 'step[1].repeatUntil[iter=1].step[0]');
  assert.equal(pack.expected, '{"role":"button","name":"下一项"}');
  assert.match(repairPackText('probe/run', pack), /step\[1\]\.repeatUntil\[iter=1\]\.step\[0\]/);
});

test('a failure inside ifExists carries the then path', async () => {
  const proc = page([{ ifExists: { anchor: { text: '面板' }, timeoutMs: 0, then: [{ click: { role: 'button', name: '坏了' } }] } }]);
  const res = await runProcedure(proc, {}, fakeDriver({ click: async () => { throw new Error('页面上找不到 button「坏了」'); } }).driver);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.step, 1);
  assert.equal(res.path, 'step[0].ifExists.then[0]');
  assert.equal(res.nested, true);
  assert.equal(buildRepairPack(proc, res).path, 'step[0].ifExists.then[0]');
});

test('a second iteration failure reports the iteration it failed in', async () => {
  const proc = page([{ repeatUntil: { maxIterations: 4, steps: [{ click: { role: 'button', name: '下一项' } }] } }]);
  let rounds = 0;
  const res = await runProcedure(proc, {}, fakeDriver({
    click: async () => { rounds += 1; if (rounds === 2) throw new Error('页面上找不到 button「下一项」'); },
  }).driver);
  assert.equal(res.ok, false);
  if (res.ok) return;
  assert.equal(res.path, 'step[0].repeatUntil[iter=2].step[0]');
});

test('desktop control flow: ifExists via locate, stopWhen via UIA text, onError skip', async () => {
  const seen: DesktopInput[] = [];
  let listRounds = 0;
  let found = false;
  const hands = {
    act: async (input: DesktopInput) => {
      seen.push(input);
      if (input.action === 'click' && input.x === 9) throw new Error('窗口里找不到坐标 (9, 9) 的控件');
      if (input.action === 'uia' && input.op === 'list') { listRounds += 1; return { text: listRounds >= 2 ? '已保存' : '未保存', image: picture }; }
      return { text: 'ok', image: picture };
    },
    locate: async () => found ? { x: 10, y: 20 } : undefined,
  };
  const proc = parseProcedure({
    name: 'desk_probe', description: '桌面探路', where: 'desktop', params: {},
    steps: [
      { ifExists: { anchor: { name: '浮层' }, timeoutMs: 0, then: [{ click: { x: 5, y: 6 } }] } },
      { repeatUntil: { maxIterations: 4, stopWhen: { text: '已保存' }, steps: [{ uia: { op: 'getText', ref: '1' } }] } },
      { click: { x: 9, y: 9 }, onError: 'skip' },
    ],
  });
  const res = await runProcedure(proc, {}, hands);
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.notes?.length, 1);
  assert.equal(seen.some(input => input.action === 'click' && input.x === 5), false);
  const getTexts = seen.filter(input => input.action === 'uia' && input.op === 'getText');
  assert.equal(getTexts.length, 2);
  found = true;
  const again = await runProcedure(proc, {}, hands);
  assert.equal(again.ok, true);
});

test('mixed control flow runs a page ifExists branch on the desktop surface', async () => {
  const desktopCalls: DesktopInput[] = [];
  const proc = parseProcedure({
    name: 'mix_probe', description: '混合探路', where: 'mixed', params: {},
    steps: [
      { surface: 'page', ifExists: { anchor: { text: '登录' }, timeoutMs: 0, then: [{ surface: 'desktop', click: { x: 1, y: 2 } }] } },
    ],
  });
  const { driver: pageDriver } = fakeDriver({ has: async () => true });
  const hands = {
    act: async (input: DesktopInput) => { desktopCalls.push(input); return { text: 'ok', image: picture }; },
  };
  const res = await runProcedure(proc, {}, { page: pageDriver, desktop: hands });
  assert.equal(res.ok, true);
  assert.deepEqual(desktopCalls.map(input => input.action), ['click']);
});
