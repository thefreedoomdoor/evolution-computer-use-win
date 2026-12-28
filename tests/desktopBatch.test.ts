// tests/desktopBatch.test.ts
// M1: a batch is one tool call that runs a sure sequence of desktop steps, quiet but the last, with one picture at the
// end. Parsing rejects anything a batch must not do; a failing step is reported with how far it got, never faked.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBatch, runBatch, BATCH_MAX } from '../src/desktop/batch.ts';
import type { DesktopInput } from '../src/desktop/desktop.ts';

const img = (tag = 'png') => ({ data: Buffer.from(tag), mediaType: 'image/png' as const });

test('a batch runs steps in order, quiet but the last, and takes one picture at the end', async () => {
  const steps = parseBatch(JSON.stringify([
    { action: 'click', x: 10, y: 20 },
    { action: 'type', text: '你好' },
    { action: 'press', key: 'enter' },
  ]));
  const calls: DesktopInput[] = [];
  const outcome = await runBatch(steps, { act: async step => { calls.push(step); return { text: `做了 ${step.action}`, ...(step.quiet ? {} : { image: img() }) }; } });
  assert.deepEqual(calls.map(step => [step.action, step.quiet]), [['click', true], ['type', true], ['press', false]], 'only the last step looks');
  assert.equal(outcome.text, '第 1 步 click：做了 click\n第 2 步 type：做了 type\n第 3 步 press：做了 press\n最后一步的截图附在结果里。');
  assert.ok(outcome.image, 'the last step’s picture comes back');
});

test('a wait step pauses locally and is never sent to the desktop', async () => {
  const steps = parseBatch(JSON.stringify([{ action: 'click' }, { action: 'wait', seconds: 0 }, { action: 'press', key: 'enter' }]));
  const sent: string[] = [];
  const outcome = await runBatch(steps, { act: async step => { sent.push(step.action); return { text: 'ok' }; } });
  assert.deepEqual(sent, ['click', 'press'], 'the desktop never sees the wait');
  assert.equal(outcome.text, '第 1 步 click：ok\n第 2 步：等待 0 秒\n第 3 步 press：ok');
});

test('the batch reason fills in steps that did not bring their own', async () => {
  const steps = parseBatch(JSON.stringify([{ action: 'click' }, { action: 'type', text: 'x', reason: '自己的' }]));
  const reasons: (string | undefined)[] = [];
  await runBatch(steps, { reason: '整批', act: async step => { reasons.push(step.reason); return { text: 'ok' }; } });
  assert.deepEqual(reasons, ['整批', '自己的']);
});

test('parseBatch rejects anything a batch must not do, with a sentence the model can act on', () => {
  const cases: [unknown, string][] = [
    ['', 'steps 必须是一个 JSON 数组字符串，例如 [{"action":"click","x":10,"y":20},{"action":"type","text":"hi"}]'],
    ['not json', 'steps 必须是一个 JSON 数组字符串，例如 [{"action":"click","x":10,"y":20},{"action":"type","text":"hi"}]'],
    [JSON.stringify({}), 'steps 必须是一个 JSON 数组字符串，例如 [{"action":"click","x":10,"y":20},{"action":"type","text":"hi"}]'],
    [JSON.stringify([]), 'steps 不能是空的：至少放一步'],
    [JSON.stringify(Array.from({ length: BATCH_MAX + 1 }, () => ({ action: 'click' }))), `一批最多 ${BATCH_MAX} 步，这次给了 ${BATCH_MAX + 1} 步`],
    [JSON.stringify([1]), '第 1 步不是一个对象'],
    [JSON.stringify([{ x: 1 }]), '第 1 步缺少 action'],
    [JSON.stringify([{ action: 'open' }]), '第 1 步的 action=open 不能在 batch 里用：batch 只做确定的一串输入动作（click/drag/move/type/press/scroll/uia/paste/wait/expect）'],
    [JSON.stringify([{ action: 'wait', seconds: 1 }]), '这一批全是 wait，没有要做的动作'],
  ];
  for (const [raw, message] of cases) assert.throws(() => parseBatch(raw), (error: Error) => error.message === message);
});

test('a failing step stops the batch and says exactly how far it got', async () => {
  const steps = parseBatch(JSON.stringify([{ action: 'click' }, { action: 'type', text: 'x' }, { action: 'press', key: 'enter' }]));
  await assert.rejects(
    runBatch(steps, { act: async step => { if (step.action === 'type') throw new Error('窗口不见了'); return { text: 'ok' }; } }),
    (error: Error) => error.message === '第 1 步 click：ok\n第 2 步 type 失败：窗口不见了\n（已完成 1/3 步，后面的没有做）',
  );
});

test('stopOnError false keeps going; verify false never returns a picture', async () => {
  const steps = parseBatch(JSON.stringify([{ action: 'click' }, { action: 'type', text: 'x' }, { action: 'press', key: 'enter' }]));
  const outcome = await runBatch(steps, {
    stopOnError: false, verify: false,
    act: async step => { if (step.action === 'type') throw new Error('不行'); return { text: 'ok', ...(step.quiet ? {} : { image: img() }) }; },
  });
  assert.equal(outcome.text, '第 1 步 click：ok\n第 2 步 type 失败：不行\n第 3 步 press：ok');
  assert.equal(outcome.image, undefined, 'verify:false takes no picture, so every step stays quiet');
});

test('expect validates locally, optional skips failures, outward halts without confirm, abortOnPopup stops between steps', async () => {
  const steps = parseBatch(JSON.stringify([
    { action: 'click', x: 1, y: 2 },
    { action: 'expect', title: '记事本' },
    { action: 'click', x: 9, y: 9, optional: true },
    { action: 'press', key: 'enter', outward: true },
  ]));

  await assert.rejects(
    runBatch(steps, {
      act: async step => { if (step.x === 9) throw new Error('弹窗不存在'); return { text: 'ok' }; },
      checkExpect: async () => ({ ok: true, detail: '标题匹配' }),
    }),
    /已停在边界前/,
  );

  const ok = await runBatch(steps, {
    confirm: true,
    act: async step => { if (step.x === 9) throw new Error('弹窗不存在'); return { text: 'ok' }; },
    checkExpect: async () => ({ ok: true, detail: '标题匹配' }),
  });
  assert.ok(ok.text.includes('第 2 步 expect：通过（标题匹配）'));
  assert.ok(ok.text.includes('第 3 步 click（optional 跳过）：弹窗不存在'));
  assert.ok(ok.text.includes('第 4 步 press：ok'));

  let checks = 0;
  await assert.rejects(
    runBatch(parseBatch(JSON.stringify([{ action: 'click' }, { action: 'type', text: 'a' }])), {
      abortOnPopup: true,
      act: async () => ({ text: 'ok' }),
      checkPopup: async () => (++checks === 1 ? '更新提示' : undefined),
    }),
    /检测到非预期弹窗：更新提示/,
  );
});

test('runBatch aborts immediately during wait and before next step when isHalted flips true', async () => {
  let halted = false;
  let acted = 0;
  const steps = parseBatch(JSON.stringify([
    { action: 'click', x: 1, y: 2 },
    { action: 'wait', seconds: 5 },
    { action: 'type', text: 'never' },
  ]));
  const start = Date.now();
  const timer = setTimeout(() => { halted = true; }, 80);
  await assert.rejects(
    runBatch(steps, {
      isHalted: () => halted,
      act: async () => { acted += 1; return { text: 'ok' }; },
    }),
    /检测到急停（desktop-stopped）/,
  );
  clearTimeout(timer);
  assert.equal(acted, 1);
  assert.ok(Date.now() - start < 1500);
});
