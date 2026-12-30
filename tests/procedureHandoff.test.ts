// tests/procedureHandoff.test.ts
// v0.8.0：handoff 步骤（Schema、运行、只读校验、取消/超时/急停）与 HandoffController 跨进程文件通道。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseProcedure } from '../src/procedures/format.ts';
import { runProcedure, type Driver, type Hands } from '../src/procedures/run.ts';
import { HandoffController, type HandoffInput, type HandoffOutcome } from '../src/procedures/handoff.ts';
import type { DesktopInput, DesktopResult } from '../src/desktop/desktop.ts';

const pageProc = (steps: unknown[]) => parseProcedure({ name: '登记', category: 'web', description: '登记', params: {}, steps });

function pageDriver(waitImpl: Driver['wait'] = async () => {}): { driver: Driver; calls: string[]; waits: unknown[] } {
  const calls: string[] = [];
  const waits: unknown[] = [];
  const driver: Driver = {
    open: async (url) => { calls.push(`open ${url}`); },
    click: async () => { calls.push('click'); },
    type: async () => { calls.push('type'); },
    press: async () => { calls.push('press'); },
    wait: async (condition, timeoutMs) => { waits.push({ condition, timeoutMs }); await waitImpl(condition, timeoutMs); },
    has: async () => true,
    extract: async () => [],
    evaluate: async () => null,
    brief: async () => '页 · https://a.cn/',
  };
  return { driver, calls, waits };
}

function hook(outcome: HandoffOutcome): { hook: { begin(input: HandoffInput): Promise<HandoffOutcome> }; seen: HandoffInput[] } {
  const seen: HandoffInput[] = [];
  return { hook: { begin: async (input: HandoffInput) => { seen.push(input); return outcome; } }, seen };
}

test('parse: handoff step is accepted for page/desktop/mixed and refuses outward/timeout/unknown verify', () => {
  const page = pageProc([{ open: 'https://a.cn/' }, { handoff: { prompt: '请扫码登录', timeoutSeconds: 120, verify: { text: '已登录', url: 'https://a.cn/home' } } }, { click: { role: 'button', name: '好' } }]);
  assert.deepEqual(page.steps[1], { handoff: { prompt: '请扫码登录', timeoutSeconds: 120, verify: { text: '已登录', url: 'https://a.cn/home' } } });
  const desk = parseProcedure({ name: '扫码', category: 'wechat', description: '扫码', params: {}, where: 'desktop', steps: [{ handoff: { prompt: '扫码', verify: { text: '已登录' } } }] });
  assert.deepEqual(desk.steps[0], { handoff: { prompt: '扫码', verify: { text: '已登录' } } });
  const mixed = parseProcedure({ name: '混合', category: 'mix', description: '混合', params: {}, where: 'mixed', steps: [{ surface: 'page', handoff: { prompt: '等一下' } }, { surface: 'desktop', handoff: { prompt: '再等一下' } }] });
  assert.equal(mixed.steps.length, 2);
  assert.throws(() => pageProc([{ handoff: { prompt: 'x' }, outward: true }]), /handoff 这一步不认识 outward/);
  assert.throws(() => pageProc([{ handoff: { prompt: 'x', timeoutSeconds: 0 } }]), /handoff\.timeoutSeconds：应该是 1 到 3600 的秒数/);
  assert.throws(() => pageProc([{ handoff: { prompt: 'x', verify: {} } }]), /至少要有 text、url、anchor 中的一个/);
  assert.throws(() => parseProcedure({ name: '扫码', category: 'wechat', description: '扫码', params: {}, where: 'desktop', steps: [{ handoff: { prompt: '扫码', verify: { url: 'https://a.cn/' } } }] }), /handoff\.verify：不认识 url/);
  assert.throws(() => pageProc([{ handoff: { prompt: '' } }]), /handoff\.prompt：应该是 1 到 300 字的文字/);
});

test('page handoff: continue runs the read-only verify and then the remaining steps', async () => {
  const procedure = pageProc([{ open: 'https://a.cn/' }, { handoff: { prompt: '请扫码登录', verify: { text: '已登录' } } }, { click: { role: 'button', name: '好' } }]);
  const { driver, calls, waits } = pageDriver();
  const h = hook('continue');
  const result = await runProcedure(procedure, {}, driver, undefined, undefined, { handoff: h.hook });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['open https://a.cn/', 'click']);
  assert.deepEqual(waits, [{ condition: { text: '已登录' }, timeoutMs: 3000 }]);
  assert.equal(h.seen.length, 1);
  assert.equal(h.seen[0]!.prompt, '请扫码登录');
  assert.equal(h.seen[0]!.path, 'web/登记');
  assert.equal(h.seen[0]!.step, 2);
  assert.equal(h.seen[0]!.surface, 'page');
  assert.equal(h.seen[0]!.timeoutMs, 600_000);
  assert.deepEqual(h.seen[0]!.verify, { text: '已登录' });
});

test('page handoff: verify failure, cancel, timeout, halted and missing hook all stop with clear codes', async () => {
  const procedure = pageProc([{ open: 'https://a.cn/' }, { handoff: { prompt: '请扫码登录', timeoutSeconds: 5, verify: { text: '已登录' } } }, { click: { role: 'button', name: '好' } }]);
  const failing = pageDriver(async () => { throw new Error('timeout'); });
  const verifyFail = await runProcedure(procedure, {}, failing.driver, undefined, undefined, { handoff: hook('continue').hook });
  assert.equal(verifyFail.ok, false);
  assert.match((verifyFail as { error: string }).error, /^HANDOFF_VERIFY_FAILED：等了 3 秒，页面上还是没有文字「已登录」，先确认界面再继续$/);
  assert.deepEqual(failing.calls, ['open https://a.cn/'], 'verify 失败后不再执行后续步骤');
  for (const [outcome, code] of [['cancel', 'HANDOFF_CANCELLED：用户取消了手动接管，已停在这一步'], ['timeout', 'HANDOFF_TIMEOUT：等待用户手动操作超时（5 秒）'], ['halted', '检测到急停（desktop-stopped），已立即中止剩余步骤']] as const) {
    const run = await runProcedure(procedure, {}, pageDriver().driver, undefined, undefined, { handoff: hook(outcome).hook });
    assert.equal(run.ok, false);
    assert.equal((run as { error: string }).error, code);
    assert.equal((run as { step: number }).step, 2);
  }
  const noHook = await runProcedure(procedure, {}, pageDriver().driver);
  assert.equal(noHook.ok, false);
  assert.match((noHook as { error: string }).error, /^HANDOFF_UNAVAILABLE：当前宿主没有人工接管通道/);
});

test('desktop handoff: reads the UIA tree after continue, then runs the remaining steps', async () => {
  const procedure = parseProcedure({ name: '扫码', category: 'wechat', description: '扫码', params: {}, where: 'desktop', steps: [{ handoff: { prompt: '扫码', verify: { text: '已登录' } } }, { click: { x: 1, y: 2 } }] });
  const actions: string[] = [];
  const hands: Hands = {
    act: async (input: DesktopInput): Promise<DesktopResult> => {
      actions.push(input.action === 'uia' ? `uia:${input.op}` : input.action);
      if (input.action === 'uia') return { text: '[1] text 已登录 [2] button 继续' };
      return { text: 'ok' };
    },
  };
  const ok = await runProcedure(procedure, {}, hands, undefined, undefined, { handoff: hook('continue').hook });
  assert.equal(ok.ok, true);
  assert.deepEqual(actions, ['uia:list', 'click']);
  const badHands: Hands = { act: async (input: DesktopInput) => ({ text: input.action === 'uia' ? '[1] text 未登录' : 'ok' }) };
  const bad = await runProcedure(procedure, {}, badHands, undefined, undefined, { handoff: hook('continue').hook });
  assert.equal(bad.ok, false);
  assert.equal((bad as { error: string }).error, 'HANDOFF_VERIFY_FAILED：没在窗口的控件文字里看到「已登录」，先确认界面再继续');
});

test('HandoffController: in-memory continue/cancel/timeout and privacy callback', async () => {
  const events: boolean[] = [];
  const controller = new HandoffController({ pollMs: 5, onPrivacy: active => events.push(active) });
  const run = controller.begin({ id: 'h1', prompt: '扫码', path: 'web/登记', step: 2, surface: 'page', timeoutMs: 5000 });
  assert.equal(controller.active(), true);
  assert.equal(controller.state()!.id, 'h1');
  assert.equal(controller.continue('other'), false);
  assert.equal(controller.continue('h1'), true);
  assert.equal(await run, 'continue');
  assert.equal(controller.active(), false);
  assert.deepEqual(events, [true, false]);
  const cancelRun = controller.begin({ id: 'h2', prompt: 'x', timeoutMs: 5000 });
  assert.equal(controller.cancel(), true);
  assert.equal(await cancelRun, 'cancel');
  const timeoutRun = await controller.begin({ id: 'h3', prompt: 'x', timeoutMs: 15 });
  assert.equal(timeoutRun, 'timeout');
  assert.equal(controller.state(), null);
});

test('HandoffController: dataDir files carry the wait across processes and are cleaned up', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'evocu-handoff-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const controller = new HandoffController({ dataDir: dir, pollMs: 5 });
  const run = controller.begin({ id: 'h9', prompt: '请完成支付', path: 'shop/付款', step: 3, surface: 'page', timeoutMs: 5000 });
  const state = JSON.parse(readFileSync(join(dir, 'handoff.json'), 'utf8')) as Record<string, unknown>;
  assert.equal(state.id, 'h9');
  assert.equal(state.prompt, '请完成支付');
  assert.equal(state.step, 3);
  assert.equal(state.status, 'waiting');
  assert.equal(typeof state.deadlineAt, 'string');
  writeFileSync(join(dir, 'handoff-control.json'), JSON.stringify({ id: 'wrong', action: 'continue' }));
  await new Promise(resolve => setTimeout(resolve, 25));
  writeFileSync(join(dir, 'handoff-control.json'), JSON.stringify({ id: 'h9', action: 'continue', at: new Date().toISOString() }));
  assert.equal(await run, 'continue');
  assert.equal(existsSync(join(dir, 'handoff.json')), false);
  assert.equal(existsSync(join(dir, 'handoff-control.json')), false);
});
