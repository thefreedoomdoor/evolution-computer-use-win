// tests/desktopStateGuard.test.ts
// v0.8.0: a batch notices the bound window changing between steps (winstate) and stops before acting on a different UI.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBatch, runBatch } from '../src/desktop/batch.ts';

type State = { hwnd: number; title: string; exe: string; left: number; top: number; width: number; height: number };
const base = (overrides: Partial<State> = {}): State => ({ hwnd: 100, title: '旧标题', exe: 'app.exe', left: 0, top: 0, width: 800, height: 600, ...overrides });
const steps = () => parseBatch(JSON.stringify([{ action: 'click', x: 1, y: 2 }, { action: 'click', x: 3, y: 4 }, { action: 'click', x: 5, y: 6 }]));
const okAct = async () => ({ text: 'ok' });

test('a title change between steps stops the batch with DESKTOP_STATE_CHANGED and the step number', async () => {
  const states = [base(), base({ title: '新标题' }), base({ title: '新标题' })];
  let checks = 0, acted = 0;
  await assert.rejects(
    runBatch(steps(), {
      act: async () => { acted += 1; return { text: 'ok' }; },
      winState: async () => states[Math.min(checks++, states.length - 1)],
    }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：窗口从「旧标题」变成了「新标题」；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
  assert.equal(acted, 1, 'the second step never runs');
  assert.equal(checks, 2, 'the baseline is taken once, then compared before step 2');
});

test('window size changes beyond max(8, 2%) stop the batch; changes within stay', async () => {
  let i = 0;
  await assert.rejects(
    runBatch(steps(), { act: okAct, winState: async () => [base(), base({ width: 900 })][Math.min(i++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：窗口尺寸从 800×600 变为 900×600；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
  let wi = 0;
  const within = [base(), base({ width: 816, height: 612 }), base({ width: 816, height: 612 })];
  const loose = await runBatch(steps(), { act: okAct, winState: async () => within[Math.min(wi++, 2)] });
  assert.equal(loose.text, '第 1 步 click：ok\n第 2 步 click：ok\n第 3 步 click：ok', 'width +16px = 2% of 800 and height +12px = 2% of 600 are within the guard');
  assert.equal(wi, 3);
  let bi = 0;
  await assert.rejects(
    runBatch(steps(), { act: okAct, winState: async () => [base(), base({ width: 817 })][Math.min(bi++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：窗口尺寸从 800×600 变为 817×600；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
  let si = 0;
  await assert.rejects(
    runBatch(steps(), { act: okAct, winState: async () => [base({ width: 200, height: 150 }), base({ width: 200, height: 200 })][Math.min(si++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：窗口尺寸从 200×150 变为 200×200；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
    'height changes are guarded too',
  );
});

test('hwnd/exe changes stop the batch; hwnd 0 is treated as gone', async () => {
  let i = 0;
  await assert.rejects(
    runBatch(steps(), { act: okAct, winState: async () => [base(), base({ hwnd: 200 })][Math.min(i++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：窗口句柄从 100 变成了 200；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
  i = 0;
  await assert.rejects(
    runBatch(steps(), { act: okAct, winState: async () => [base(), base({ hwnd: 0 })][Math.min(i++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：窗口句柄从 100 变成了 0；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
  i = 0;
  await assert.rejects(
    runBatch(steps(), { act: okAct, winState: async () => [base(), base({ exe: 'other.exe' })][Math.min(i++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 click 失败：DESKTOP_STATE_CHANGED：程序从 app.exe 变成了 other.exe；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
});

test('an undefined winState skips that step check and never aborts', async () => {
  const answers: (State | undefined)[] = [base(), undefined, base()];
  let checks = 0, acted = 0;
  const outcome = await runBatch(steps(), {
    act: async () => { acted += 1; return { text: 'ok' }; },
    winState: async () => answers[Math.min(checks++, answers.length - 1)],
  });
  assert.equal(outcome.text, '第 1 步 click：ok\n第 2 步 click：ok\n第 3 步 click：ok');
  assert.equal(acted, 3);
  assert.equal(checks, 3);
});

test('the baseline is the first winState that returns a value', async () => {
  const answers: (State | undefined)[] = [undefined, base(), base()];
  let checks = 0;
  const outcome = await runBatch(steps(), { act: okAct, winState: async () => answers[Math.min(checks++, answers.length - 1)] });
  assert.equal(outcome.text, '第 1 步 click：ok\n第 2 步 click：ok\n第 3 步 click：ok');
  assert.equal(checks, 3);
});

test('without winState the batch behaves exactly as before; abortOnStateChange:false ignores changes', async () => {
  const outcome = await runBatch(steps(), { act: okAct });
  assert.equal(outcome.text, '第 1 步 click：ok\n第 2 步 click：ok\n第 3 步 click：ok');
  let checks = 0;
  const loose = await runBatch(steps(), {
    abortOnStateChange: false,
    act: okAct,
    winState: async () => { checks += 1; return base({ title: `t${checks}` }); },
  });
  assert.equal(loose.text, '第 1 步 click：ok\n第 2 步 click：ok\n第 3 步 click：ok');
  assert.equal(checks, 0, 'state checks are skipped when abortOnStateChange is false');
});

test('wait and expect steps are checked too, and a state change stops even with stopOnError false', async () => {
  const withWait = parseBatch(JSON.stringify([{ action: 'click' }, { action: 'wait', seconds: 0 }, { action: 'click' }]));
  let i = 0;
  await assert.rejects(
    runBatch(withWait, { act: okAct, winState: async () => [base(), base({ title: '新' })][Math.min(i++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 wait 失败：DESKTOP_STATE_CHANGED：窗口从「旧标题」变成了「新」；已停在第 2 步，先确认界面再继续\n（已完成 1/2 步，后面的没有做）',
  );
  const withExpect = parseBatch(JSON.stringify([{ action: 'click' }, { action: 'expect', title: 'x' }, { action: 'click' }]));
  i = 0;
  await assert.rejects(
    runBatch(withExpect, { act: okAct, checkExpect: async () => ({ ok: true }), winState: async () => [base(), base({ title: '新' })][Math.min(i++, 1)] }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 expect 失败：DESKTOP_STATE_CHANGED：窗口从「旧标题」变成了「新」；已停在第 2 步，先确认界面再继续\n（已完成 1/3 步，后面的没有做）',
  );
  i = 0;
  await assert.rejects(
    runBatch(steps(), { stopOnError: false, act: okAct, winState: async () => [base(), base({ title: '新' })][Math.min(i++, 1)] }),
    (error: Error) => error.message.includes('DESKTOP_STATE_CHANGED：窗口从「旧标题」变成了「新」；已停在第 2 步，先确认界面再继续'),
    'state change is a hard stop, not a per-step failure',
  );
});
