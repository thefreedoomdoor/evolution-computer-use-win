import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseProcedure } from '../src/procedures/format.ts';
import { runProcedure } from '../src/procedures/run.ts';
import { createProcedureLibrary, type ProcedureLibrary } from '../src/procedures/library.ts';
import { computerTools, type ToolsDeps } from '../src/tools.ts';
import type { DesktopInput } from '../src/desktop/desktop.ts';

const signal = new AbortController().signal;
const tool = (library: ProcedureLibrary, name: string, live: Partial<ToolsDeps> = {}) => computerTools({
  browser: { run: async () => { throw new Error('the browser is not used'); } }, library, routines: async () => undefined, health: () => [], ...live,
}).find(entry => entry.name === name)!;

const POST = {
  name: '发朋友圈', category: 'wechat', description: '在微信里发一条只有文字的朋友圈', where: 'desktop',
  params: { text: { type: 'string', required: true } },
  steps: [
    { open: '微信' }, { click: { x: 39, y: 470 } }, { wait: { seconds: 0.01 } }, { open: '朋友圈' },
    { type: { text: '{{text}}', x: 300, y: 150 } }, { press: 'ctrl+a' }, { scroll: { direction: 'down' } },
    { click: { x: 253, y: 878 }, outward: true },
  ],
};
const picture = { data: Buffer.from('png'), mediaType: 'image/png' as const };
function hands(fail?: (input: DesktopInput) => string | undefined) {
  const done: DesktopInput[] = [];
  return { done, act: async (input: DesktopInput) => { const why = fail?.(input); if (why) throw new Error(why); done.push(input); return { text: 'ok', image: picture }; } };
}

test('a desktop operation is saved with its own steps, and what does not belong there is refused', () => {
  const parsed = parseProcedure(POST);
  assert.equal(parsed.where, 'desktop');
  assert.deepEqual(parsed.steps.at(-1), { click: { x: 253, y: 878 }, outward: true });
  const refused = (change: object, why: RegExp) => assert.throws(() => parseProcedure({ ...POST, ...change }), why);
  refused({ onAlarm: true }, /onAlarm：桌面上的操作不能用/);
  refused({ where: 'web' }, /where：只能是 desktop/);
  refused({ steps: [{ extract: { list: { css: '.a' }, fields: { a: { css: '.b' } } } }] }, /每一步只能有一个动作（open、click、drag、type、press、scroll、wait、uia、handoff）/);
  refused({ steps: [{ press: 'win+r' }] }, /steps\[0\]\.press：不认识按键 win\+r/);
  refused({ steps: [{ type: { text: 'x', x: 3 } }] }, /steps\[0\]\.type\.y：应该是截图上的像素/);
  refused({ steps: [{ click: { x: 1, y: 2, anchor: { name: '保存', nmae: 'x' } } }] }, /不认识 nmae/);
  refused({ steps: [{ click: { x: 1, y: 2, anchor: {} } }] }, /桌面上至少要有 automationId、controlType、name、text/);
  refused({ steps: [{ wait: { text: '好了' } }] }, /不认识 text/);
  refused({ steps: [{ open: '{{who}}' }] }, /\{\{who\}\} 不是已声明的参数/);
  assert.equal(parseProcedure({ ...POST, where: undefined, steps: [{ open: 'https://a.cn/' }] }).where, undefined, 'a page operation is as before');
});

test('a desktop operation replays through her hands, with her arguments filled in', async () => {
  const h = hands();
  const result = await runProcedure(parseProcedure(POST), { text: '扒' }, h);
  assert.deepEqual(result, { ok: true, rows: [], values: {} });
  assert.deepEqual(h.done, [
    { action: 'open', app: '微信' }, { action: 'click', x: 39, y: 470 }, { action: 'open', app: '朋友圈' },
    { action: 'type', text: '扒', x: 300, y: 150 }, { action: 'press', key: 'ctrl+a' }, { action: 'scroll', direction: 'down' },
    { action: 'click', x: 253, y: 878 },
  ]);
});

test('a desktop step that fails stops the run and says whether something may have gone out', async () => {
  const early = await runProcedure(parseProcedure(POST), { text: '扒' }, hands(input => input.app === '朋友圈' ? '找不到叫「朋友圈」的程序' : undefined));
  assert.deepEqual(early.ok ? null : [early.step, early.action, early.outwardDone], [4, '打开 朋友圈', false]);
  const late = await runProcedure(parseProcedure(POST), { text: '扒' }, hands(input => input.x === 253 ? '没做成：window is gone' : undefined));
  assert.deepEqual(late.ok ? null : [late.step, late.action, late.outwardDone], [8, '点（253, 878）', true]);
  await assert.rejects(runProcedure(parseProcedure(POST), { text: '扒' }, { open: async () => {} } as never), /是用户电脑上的操作，要在桌面控制里跑/);
});

// Her first saved desktop operation, as she wrote it: no pause before the windows a click opens, nothing marked outward.
const HERS = { ...POST, steps: [{ open: '微信' }, { click: { x: 1171, y: 73 } }, { open: '选择文件' }, { type: { text: 'a.png', x: 628, y: 705 } }, { press: 'return' }, { open: '朋友圈' }, { click: { x: 254, y: 848 } }] };

test('saving tells her where a replay would not wait and what may go out unmarked; a replay that hits it says so', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  const save = tool(library, 'procedure_save');
  const said = (await save.execute({ json: JSON.stringify(HERS) }, { signal })).text;
  assert.match(said, /^已保存 wechat\/发朋友圈（第 1 版），可以用 procedure_run 跑了。\n先看看这几处：\n/);
  assert.match(said, /- 第 3 步 open「选择文件」紧跟在上一步后面，回放时中间不停/);
  assert.match(said, /- 第 6 步 open「朋友圈」/);
  assert.match(said, /- 没有一步标 outward/);
  assert.doesNotMatch((await save.execute({ json: JSON.stringify(POST) }, { signal })).text, /先看看/, 'nothing to say about a careful one');
  const failed = await runProcedure(parseProcedure(HERS), { text: 'x' }, hands(input => input.app === '选择文件' ? '找不到叫「选择文件」的程序' : undefined));
  assert.match(failed.ok ? '' : failed.error, /找不到叫「选择文件」的程序（回放时步与步之间不停，可能是窗口还没出来；在这一步前面加 wait）$/);
});

test('procedure_run replays a desktop operation and hands back the picture it ended on', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify(POST));
  const result = await tool(library, 'procedure_run', { desktop: hands() }).execute({ path: 'wechat/发朋友圈', args: { text: '扒' }, confirm: true }, { signal });
  assert.equal(result.text, '做完了。\n最后一张截图附在结果里，看看做成了没有。');
  assert.deepEqual(result.images?.map(image => image.caption), ['这是操作跑完时用户电脑上的截图。']);
  await assert.rejects(tool(library, 'procedure_run').execute({ path: 'wechat/发朋友圈', args: { text: '扒' } }, { signal }), /要用户先打开桌面控制/);
});

test('a desktop replay that sends something is refused until the caller confirms the screen', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify(POST));
  const h = hands();
  // POST's last step is a click marked outward: without confirm:true nothing may run (the screen may have moved).
  await assert.rejects(
    tool(library, 'procedure_run', { desktop: h }).execute({ path: 'wechat/发朋友圈', args: { text: '扒' } }, { signal }),
    /确认现在还是那个界面.*confirm:true/s,
  );
  assert.equal(h.done.length, 0, '没有确认就一步都没跑');
});

// Daily rewards in a game that only foreground mode can reach: a long press, a drag, a key held.
const DAILY = {
  name: '每日奖励', category: 'starrail', description: '领列车补给和每日实训', where: 'screen', params: {},
  steps: [{ open: '崩坏：星穹铁道' }, { click: { x: 640, y: 752, hold: 1 } }, { drag: { x: 300, y: 500, x2: 700, y2: 500, hold: 0.5 } }, { press: 'w', hold: 2 }, { press: 'escape' }],
};

// A session container has its own whole virtual desktop, so its procedure replays like a whole-screen one.
const SESSION = {
  name: '会话发消息', category: 'wechat', description: '在会话容器里打开微信发一条文字', where: 'session', params: { text: { type: 'string', required: true } },
  window: { exe: 'Weixin.exe', title: '微信' },
  steps: [{ open: '微信' }, { type: { text: '{{text}}', x: 300, y: 150 }, outward: true }, { click: { x: 253, y: 878 }, outward: true }],
};

test('an operation found on the whole screen is saved with long presses and drags, and replays on a fresh picture of the screen', async () => {
  const procedure = parseProcedure(DAILY);
  assert.equal(procedure.where, 'screen');
  const h = hands();
  assert.deepEqual(await runProcedure(procedure, {}, h), { ok: true, rows: [], values: {} });
  assert.deepEqual(h.done, [
    { action: 'shot' }, { action: 'open', app: '崩坏：星穹铁道' }, { action: 'click', x: 640, y: 752, hold: 1 },
    { action: 'drag', x: 300, y: 500, x2: 700, y2: 500, hold: 0.5 }, { action: 'press', key: 'w', hold: 2 }, { action: 'press', key: 'escape' },
  ], 'measured on a picture of this screen first');
  assert.throws(() => parseProcedure({ ...DAILY, steps: [{ press: 'w', hold: 30 }] }), /steps\[0\]\.hold.*最多 10/);
  assert.throws(() => parseProcedure({ ...DAILY, steps: [{ drag: { x: 1, y: 1 } }] }), /steps\[0\]\.drag\.x2/);
  assert.throws(() => parseProcedure({ ...DAILY, where: 'phone' }), /只能是 desktop（后台模式走通的）、screen（前台模式走通的）、session（会话容器里走通的）或 mixed（浏览器\+桌面混合）/);
});

test('procedure_run replays a whole-screen operation only in foreground mode, and says how to get there', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'screen-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify(DAILY));
  const make = (live: { desktop?: ReturnType<typeof hands>; screen?: ReturnType<typeof hands> }) => tool(library, 'procedure_run', live);
  const background = hands();
  await assert.rejects(make({ desktop: background }).execute({ path: 'starrail/每日奖励', args: {} }, { signal }), /前台模式），要请用户把桌面控制切到前台模式/);
  assert.equal(background.done.length, 0, 'background mode never tries it');
  const screen = hands(), window = hands();
  assert.match((await make({ desktop: window, screen }).execute({ path: 'starrail/每日奖励', args: {} }, { signal })).text, /^做完了。/);
  assert.equal(screen.done.length, 6); assert.equal(window.done.length, 0);
});

test('a desktop operation parses an optional window fingerprint; a page operation rejects one', () => {
  const parsed = parseProcedure({ ...POST, window: { exe: 'Weixin.exe' } });
  assert.deepEqual(parsed.where === 'desktop' ? parsed.window : null, { exe: 'Weixin.exe' });
  assert.throws(() => parseProcedure({ name: 'p', description: 'x', params: {}, steps: [{ open: 'https://x' }], window: { exe: 'a' } }), /只有桌面操作能写 window/);
  assert.throws(() => parseProcedure({ ...POST, window: {} }), /window：要写 exe 或 title/);
});

test('a replay stops when the bound program is not the one the operation was saved on', async () => {
  const proc = parseProcedure({ ...POST, window: { exe: 'Weixin.exe' } });
  const wrong = { done: [] as DesktopInput[], act: async (input: DesktopInput) => { wrong.done.push(input); return { text: 'ok', image: picture }; }, about: () => ({ exe: 'Other.exe', title: '别的窗口' }) };
  const bad = await runProcedure(proc, { text: '扒' }, wrong);
  assert.equal(bad.ok, false);
  assert.match(bad.ok ? '' : bad.error, /现在前台不是保存这个操作时的程序/);
  assert.deepEqual(wrong.done.map(step => step.action), ['open'], '它第一步 open 之后就停下了，没有乱点');
  const right = { done: [] as DesktopInput[], act: async (input: DesktopInput) => { right.done.push(input); return { text: 'ok', image: picture }; }, about: () => ({ exe: 'Weixin.exe', title: '微信' }) };
  assert.equal((await runProcedure(proc, { text: '扒' }, right)).ok, true);
});

test('a session operation is saved, replays on a fresh picture of the session desktop, and its outward steps still need confirm:true', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'session-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parsed = parseProcedure(SESSION);
  assert.equal(parsed.where, 'session');
  assert.deepEqual(parsed.where === 'session' ? parsed.window : null, { exe: 'Weixin.exe', title: '微信' });
  const h = hands();
  const ok = await runProcedure(parsed, { text: '扒' }, h);
  assert.deepEqual(ok, { ok: true, rows: [], values: {} });
  assert.deepEqual(h.done, [
    { action: 'shot' }, { action: 'open', app: '微信' }, { action: 'type', text: '扒', x: 300, y: 150 },
    { action: 'click', x: 253, y: 878 },
  ], 'session takes a fresh picture of its desktop first, exactly like a whole-screen operation');
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify(SESSION));
  const blocked = hands();
  await assert.rejects(
    tool(library, 'procedure_run', { session: blocked, desktop: hands() }).execute({ path: 'wechat/会话发消息', args: { text: '扒' } }, { signal }),
    (error: Error) => {
      assert.equal(error.message, 'wechat/会话发消息 回放会把东西真的点下去/发出去（第 2 步 输入；第 3 步 点击）。回放照着存下来的像素坐标盲点，窗口位置或大小变了就可能点到别处；确认现在还是那个界面、就是要这么做，带 confirm:true 再跑一次。');
      return true;
    },
  );
  assert.equal(blocked.done.length, 0, '没有 confirm:true 就一步都没跑，即使会话容器提供整屏桌面');
});

test('a session replay stops when the bound program is not the one the operation was saved on', async () => {
  const proc = parseProcedure(SESSION);
  const wrong = { done: [] as DesktopInput[], act: async (input: DesktopInput) => { wrong.done.push(input); return { text: 'ok', image: picture }; }, about: () => ({ exe: 'Other.exe', title: '别的窗口' }) };
  const bad = await runProcedure(proc, { text: '扒' }, wrong);
  assert.equal(bad.ok, false);
  assert.equal(bad.ok ? '' : bad.error, '现在前台不是保存这个操作时的程序（保存时 Weixin.exe「微信」，现在是 Other.exe「别的窗口」）；照旧回放会点到别处，先把那个窗口切回来，或重新跑一遍再保存。');
  assert.deepEqual(wrong.done.map(step => step.action), ['shot', 'open'], '取过会话桌面画面、open 完就停下，没有在错误的窗口里输入或点击');
  const right = { done: [] as DesktopInput[], act: async (input: DesktopInput) => { right.done.push(input); return { text: 'ok', image: picture }; }, about: () => ({ exe: 'weixin.exe', title: '微信' }) };
  assert.equal((await runProcedure(proc, { text: '扒' }, right)).ok, true, 'exe 比较大小写不敏感，同一程序允许回放');
});

test('saving a desktop operation records the window it was made on, when the first step opens it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'desktop-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const library = createProcedureLibrary(dir);
  const h = hands();
  const desk = { act: h.act, about: () => ({ app: '微信', exe: 'Weixin.exe', title: '微信' }) };
  await tool(library, 'procedure_save', { desktop: desk }).execute({ json: JSON.stringify(POST) }, { signal });
  const saved = library.get('wechat/发朋友圈')!;
  assert.deepEqual(saved.where === 'desktop' ? saved.window : null, { exe: 'Weixin.exe', title: '微信' });
});

test('runProcedure stops immediately between steps and during wait when isHalted flips true', async () => {
  const proc = parseProcedure({
    name: '急停测试',
    category: 'wechat',
    description: '等待中被急停',
    params: {},
    where: 'desktop',
    steps: [
      { wait: { seconds: 5 } },
      { click: { x: 10, y: 20 } },
    ],
  });
  let halted = false;
  const h = hands();
  const start = Date.now();
  const timer = setTimeout(() => { halted = true; }, 80);
  const res = await runProcedure(proc, {}, h, undefined, () => halted);
  clearTimeout(timer);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.step, 1);
    assert.equal(res.error, '检测到急停（desktop-stopped），已立即中止剩余步骤');
  }
  assert.equal(h.done.length, 0);
  assert.ok(Date.now() - start < 1500);
});

test('desktop uia step saves text into {{vars.*}} for downstream desktop steps', async () => {
  const proc = parseProcedure({
    name: 'uia_chain', category: 'notes', description: '读控件写入另一个', where: 'desktop', params: {},
    steps: [
      { uia: { op: 'getText', ref: '1' }, saveAs: 'copied' },
      { uia: { op: 'setValue', ref: '2', value: '{{vars.copied}}' } },
    ],
  });
  const done: DesktopInput[] = [];
  const res = await runProcedure(proc, {}, {
    act: async input => {
      done.push(input);
      return { text: input.op === 'getText' ? '来自记事本的文本' : 'ok', image: picture };
    },
  });
  assert.equal(res.ok, true);
  if (res.ok) assert.deepEqual(res.values, { copied: '来自记事本的文本' });
  assert.deepEqual(done, [
    { action: 'uia', op: 'getText', ref: '1' },
    { action: 'uia', op: 'setValue', ref: '2', value: '来自记事本的文本' },
  ]);
});

test('mixed procedure passes vars between browser and desktop surfaces, enforces executor and confirm checks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mixed-procedure-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mixed = {
    name: 'web_to_desk', category: 'flow', description: '网页抓标题再写入桌面', where: 'mixed', params: {},
    steps: [
      { surface: 'page', script: 'return document.title', saveAs: 'title' },
      { surface: 'desktop', uia: { op: 'setValue', ref: '1', value: '{{vars.title}}' }, outward: true },
      { surface: 'desktop', uia: { op: 'getText', ref: '1' }, saveAs: 'verified' },
      { surface: 'page', check: { text: '{{vars.verified}}' } },
    ],
  };
  const parsed = parseProcedure(mixed);
  const pageCalls: string[] = [];
  const deskCalls: DesktopInput[] = [];
  const pageDriver = {
    open: async () => {},
    click: async () => {},
    type: async () => {},
    press: async () => {},
    wait: async (condition: { text?: string }) => { pageCalls.push(`wait:${condition.text ?? ''}`); },
    has: async () => true,
    extract: async () => [],
    evaluate: async () => '订单-42',
    brief: async () => 'page brief',
  };
  const desktopHands = {
    act: async (input: DesktopInput) => {
      deskCalls.push(input);
      return { text: input.op === 'getText' ? '已存:订单-42' : 'ok', image: picture };
    },
  };
  const res = await runProcedure(parsed, {}, { page: pageDriver, desktop: desktopHands });
  assert.equal(res.ok, true);
  if (res.ok) assert.deepEqual(res.values, { title: '订单-42', verified: '已存:订单-42' });
  assert.deepEqual(deskCalls, [
    { action: 'uia', op: 'setValue', ref: '1', value: '订单-42' },
    { action: 'uia', op: 'getText', ref: '1' },
  ]);
  assert.deepEqual(pageCalls, ['wait:已存:订单-42']);

  // Missing required surface fails loudly, never silently skips.
  const missing = await runProcedure(parsed, {}, { page: pageDriver });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.equal(missing.error, 'flow/web_to_desk 第 2 步需要 desktop 执行器，但当前未打开/未就绪');

  // Tool wiring enforces confirm:true and desktop lock for mixed procedures with outward desktop steps.
  const library = createProcedureLibrary(dir);
  library.save(JSON.stringify(mixed));
  let lockUsed = 0;
  const blocked = tool(library, 'procedure_run', {
    browser: { run: async fn => fn(pageDriver as never, signal) },
    desktop: desktopHands,
    withDesktopLock: async fn => { lockUsed++; return fn(); },
  });
  await assert.rejects(
    blocked.execute({ path: 'flow/web_to_desk', args: {} }, { signal }),
    /确认现在还是那个界面.*confirm:true/s,
  );
  assert.equal(lockUsed, 0);
  const ran = await blocked.execute({ path: 'flow/web_to_desk', args: {}, confirm: true }, { signal });
  assert.equal(lockUsed, 1);
  assert.match(ran.text, /"title":"订单-42"/);
  assert.match(ran.text, /"verified":"已存:订单-42"/);
  assert.equal(ran.images?.length, 1);
});
