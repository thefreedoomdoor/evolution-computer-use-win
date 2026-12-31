// tests/thinkingSignals.test.ts
// v0.9 思考强度子进程信号：纯函数辅助（src/procedures/signals.ts）与 computer.ts / tools.ts / run.ts 接线。
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createComputerUse } from '../src/index.ts';
import { TaintTracker } from '../src/procedures/taint.ts';
import { parsePageBatch, runPageBatch } from '../src/browser/pageBatch.ts';
import type { Page } from '../src/browser/page.ts';
import {
  buildSignalSnapshot, createSignalsGate, envSignalsDecision, extractSignalErrorCode, hasAnchorMiss,
  isChangeAction, isRepairResult, mergeSignalOverrides, nextNoChangeCount, pageBatchOutward,
  parseThinkingEffortConfig, signalsEnabled, SIGNALS_FILE, THINKING_EFFORT_FILE,
} from '../src/procedures/signals.ts';

const ENV_KEYS = ['EVOCU_THINKING_MODE', 'EVOCU_THINKING_ALLOWED'] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
function cleanEnv(t: test.TestContext): void {
  for (const key of ENV_KEYS) delete process.env[key];
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });
}

// ---------- 纯函数：错误码 / anchorMiss / repair / 变更动作判定 ----------

test('extractSignalErrorCode takes the leading XXX： code and nothing else', () => {
  assert.equal(extractSignalErrorCode('HANDOFF_ACTIVE：用户正在手动操作：请扫码。等用户点继续后再调用 page_read'), 'HANDOFF_ACTIVE');
  assert.equal(extractSignalErrorCode('PROCEDURE_DRAFT：web/发 是草稿，等待用户批准'), 'PROCEDURE_DRAFT');
  assert.equal(extractSignalErrorCode('DESKTOP_ANCHOR_MISS：锚点 保存 没找到'), 'DESKTOP_ANCHOR_MISS');
  assert.equal(extractSignalErrorCode('BROWSER_RUNTIME_MISSING: 运行时缺失'), 'BROWSER_RUNTIME_MISSING');
  assert.equal(extractSignalErrorCode('  L3_SECURE_DESKTOP：锁屏安全桌面'), 'L3_SECURE_DESKTOP');
  assert.equal(extractSignalErrorCode('没有保存：json、patch 和 fromTrace 只能三选一'), null);
  assert.equal(extractSignalErrorCode('handoff_active：小写不算'), null);
  assert.equal(extractSignalErrorCode('X：只有一个字母不算'), null);
  assert.equal(extractSignalErrorCode(''), null);
  assert.equal(extractSignalErrorCode('第 2 步 click 失败：DESKTOP_STOPPED 不在开头'), null);
});

test('isChangeAction only matches page mutations and desktop pointer/key actions', () => {
  for (const name of ['page_click', 'page_type', 'page_press', 'page_scroll']) assert.equal(isChangeAction(name, {}), true, name);
  for (const action of ['click', 'type', 'press', 'scroll', 'drag']) assert.equal(isChangeAction('desktop', { action }), true, action);
  for (const action of ['shot', 'open', 'uia', 'wait', 'record', 'review', 'finish', 'close', '']) assert.equal(isChangeAction('desktop', { action }), false, action);
  assert.equal(isChangeAction('desktop', {}), false, '缺 action 不算');
  assert.equal(isChangeAction('batch', { steps: '[]' }), false, 'desktop batch 明确排除');
  assert.equal(isChangeAction('page_read', {}), false);
  assert.equal(isChangeAction('page_open', {}), false);
  assert.equal(isChangeAction('page_eval', {}), false);
  assert.equal(isChangeAction('procedure_run', {}), false);
  assert.equal(isChangeAction('desktop_mode', { mode: 'foreground', confirm: true }), false);
});

test('hasAnchorMiss and isRepairResult read the result text', () => {
  assert.equal(hasAnchorMiss('（anchor-miss：锚点 保存 没找到，用的存档坐标 (1, 2)）'), true);
  assert.equal(hasAnchorMiss('DESKTOP_ANCHOR_MISS：锚点 保存 没找到（strictAnchor）'), true);
  assert.equal(hasAnchorMiss('做完了。'), false);
  assert.equal(isRepairResult('procedure_run', 'web/检查 没跑通：第 1 步；\n【修复现场包】\n{}'), true);
  assert.equal(isRepairResult('procedure_run', '做完了。'), false);
  assert.equal(isRepairResult('page_read', '【修复现场包】'), false);
  assert.equal(isRepairResult('procedure_save', '【修复现场包】'), false);
});

test('nextNoChangeCount increments only on eligible equal fingerprints and resets on change or unknown', () => {
  assert.equal(nextNoChangeCount(0, { eligible: true, before: 'a', after: 'a' }), 1);
  assert.equal(nextNoChangeCount(1, { eligible: true, before: 'a', after: 'a' }), 2);
  assert.equal(nextNoChangeCount(4, { eligible: true, before: 'a', after: 'b' }), 0, '指纹变了就清零');
  assert.equal(nextNoChangeCount(4, { eligible: true, before: null, after: 'a' }), 0, '取不到动作前指纹视为未知');
  assert.equal(nextNoChangeCount(4, { eligible: true, before: 'a', after: null }), 0, '取不到动作后指纹视为未知');
  assert.equal(nextNoChangeCount(4, { eligible: false, before: 'a', after: 'a' }), 0, '失败/非变更动作清零');
  assert.equal(nextNoChangeCount(3, { eligible: true, before: '', after: '' }), 0, '空指纹视为未知');
  assert.equal(nextNoChangeCount(-2, { eligible: true, before: 'a', after: 'a' }), 1);
  assert.equal(nextNoChangeCount(Number.NaN, { eligible: true, before: 'a', after: 'a' }), 1);
});

// ---------- 纯函数：快照构造与 overrides 合并 ----------

test('buildSignalSnapshot carries the fixed contract fields in order', () => {
  const failed = buildSignalSnapshot({
    tool: 'page_read', at: '2026-12-31T00:00:00.000Z', ok: false,
    text: 'HANDOFF_ACTIVE：用户正在手动操作：请扫码。等用户在 DSH 设置页点「继续」后再调用 page_read',
    consecutiveNoChange: 0, tainted: true, handoffResumed: false,
  });
  assert.deepEqual(failed, {
    tool: 'page_read', at: '2026-12-31T00:00:00.000Z', ok: false, errorCode: 'HANDOFF_ACTIVE',
    consecutiveNoChange: 0, outward: false, repair: false, tainted: true, taintCount: 0, handoffResumed: false, anchorMiss: false,
  });
  assert.deepEqual(Object.keys(failed), ['tool', 'at', 'ok', 'errorCode', 'consecutiveNoChange', 'outward', 'repair', 'tainted', 'taintCount', 'handoffResumed', 'anchorMiss']);
  assert.equal(typeof failed.taintCount, 'number');
  const ok = buildSignalSnapshot({
    tool: 'procedure_run', at: '2026-12-31T00:00:01.000Z', ok: true, text: '做完了。',
    consecutiveNoChange: 2, outward: true, tainted: false, taintCount: 2, handoffResumed: true,
  });
  assert.deepEqual(ok, {
    tool: 'procedure_run', at: '2026-12-31T00:00:01.000Z', ok: true, errorCode: null,
    consecutiveNoChange: 2, outward: true, repair: false, tainted: false, taintCount: 2, handoffResumed: true, anchorMiss: false,
  });
  const repaired = buildSignalSnapshot({
    tool: 'procedure_run', at: '2026-12-31T00:00:02.000Z', ok: true, text: 'web/检查 没跑通；\n【修复现场包】\n{}',
    consecutiveNoChange: -1,
  });
  assert.equal(repaired.repair, true);
  assert.equal(repaired.errorCode, null, '文本不是错误码开头');
  assert.equal(repaired.consecutiveNoChange, 0, '负计数归一为 0');
  const missed = buildSignalSnapshot({ tool: 'procedure_run', at: '2026-12-31T00:00:03.000Z', ok: true, text: '（anchor-miss：锚点 保存 没找到）' });
  assert.equal(missed.anchorMiss, true);
});

test('taintCount normalizes illegal input to 0 and follows deduplicated taint events', () => {
  const base = { tool: 'page_read', at: '2026-12-31T00:00:00.000Z', ok: true } as const;
  assert.equal(buildSignalSnapshot({ ...base, taintCount: -1 }).taintCount, 0, '负数归 0');
  assert.equal(buildSignalSnapshot({ ...base, taintCount: Number.NaN }).taintCount, 0, 'NaN 归 0');
  assert.equal(buildSignalSnapshot({ ...base, taintCount: Number.POSITIVE_INFINITY }).taintCount, 0, 'Infinity 归 0');
  assert.equal(buildSignalSnapshot({ ...base, taintCount: '3' as unknown as number }).taintCount, 0, '非 number 归 0');
  assert.equal(buildSignalSnapshot({ ...base, taintCount: 2.9 }).taintCount, 2, '小数向下取整');
  // 初始 0；同 kind+source 重复 mark 不加；不同 origin 加 1；desktop kind 也加 1。
  const taint = new TaintTracker();
  const snap = () => buildSignalSnapshot({ ...base, tainted: taint.dirty(), taintCount: taint.list().length });
  assert.equal(snap().taintCount, 0, '初始没有污点');
  assert.equal(taint.mark('page', 'https://a.test'), true);
  assert.equal(snap().taintCount, 1);
  assert.equal(taint.mark('page', 'https://a.test'), false, '同 kind+source 重复 mark 不算新事件');
  assert.equal(snap().taintCount, 1, '重复 mark 后仍是 1');
  assert.equal(snap().taintCount, 1, '读快照（taint.list()）不改变污点状态');
  taint.mark('page', 'https://b.test');
  assert.equal(snap().taintCount, 2, '新 origin 变 2');
  taint.mark('desktop', 'app wechat.exe「微信」');
  assert.equal(snap().taintCount, 3, 'desktop kind 作为新来源再加 1');
  const fresh = new TaintTracker();
  fresh.mark('page', 'https://a.test');
  fresh.mark('desktop', 'app wechat.exe「微信」');
  const freshSnap = buildSignalSnapshot({ ...base, tainted: fresh.dirty(), taintCount: fresh.list().length });
  assert.equal(freshSnap.taintCount, 2, 'page 与 desktop 两个来源为 2');
  assert.equal(typeof freshSnap.taintCount, 'number');
  // 去重后上限 50：list() 返回副本，长度就是 taintCount。
  for (let i = 0; i < 60; i += 1) fresh.mark('page', `https://s${i}.test`);
  assert.equal(fresh.list().length, 50, '最多保留 50 条事件');
  assert.equal(buildSignalSnapshot({ ...base, tainted: fresh.dirty(), taintCount: fresh.list().length }).taintCount, 50);
});

test('mergeSignalOverrides only raises true flags and keeps earlier ones', () => {
  const target = mergeSignalOverrides({}, { outward: true, repair: false });
  assert.deepEqual(target, { outward: true });
  mergeSignalOverrides(target, { handoffResumed: true, outward: false, anchorMiss: true });
  assert.deepEqual(target, { outward: true, handoffResumed: true, anchorMiss: true });
  assert.deepEqual(mergeSignalOverrides(target, undefined), target);
});

// ---------- 纯函数：page_batch outward 判定 ----------

test('pageBatchOutward counts only confirmed, actually executed outward steps', async () => {
  const steps = parsePageBatch(JSON.stringify([{ action: 'click', ref: 1, outward: true }]));
  const page = { click: async () => {} } as unknown as Page;
  const boundary = await runPageBatch(page, steps, { confirm: false, returnDelta: false });
  assert.equal(boundary.haltedAtOutward, 1);
  assert.equal(pageBatchOutward(false, steps, boundary), false, '未确认的边界强停不算向外');
  const done = await runPageBatch(page, steps, { confirm: true, returnDelta: false });
  assert.equal(done.ok, true);
  assert.equal(pageBatchOutward(true, steps, done), true);
  assert.equal(pageBatchOutward(true, parsePageBatch(JSON.stringify([{ action: 'click', ref: 1 }])), done), false, '没有 outward 步骤');
  // 失败结果：只有真的成功执行过（结果里有该步的成功行）才算。
  const two = parsePageBatch(JSON.stringify([{ action: 'click', ref: 1, outward: true }, { action: 'click', ref: 2 }]));
  let calls = 0;
  const failing = { click: async () => { calls += 1; if (calls === 2) throw new Error('编号 2 对应的元素已经不在页面上了'); } } as unknown as Page;
  const failedAfterOutward = await runPageBatch(failing, two, { confirm: true, returnDelta: false });
  assert.equal(failedAfterOutward.ok, false);
  assert.equal(pageBatchOutward(true, two, failedAfterOutward), true, 'outward 步骤成功过就算');
  const beforeOutward = parsePageBatch(JSON.stringify([{ action: 'click', ref: 1 }, { action: 'click', ref: 2, outward: true }]));
  calls = 0;
  const failedBefore = await runPageBatch(failing, beforeOutward, { confirm: true, returnDelta: false });
  assert.equal(failedBefore.ok, false);
  assert.equal(pageBatchOutward(true, beforeOutward, failedBefore), false, '没走到 outward 步骤不算');
});

// ---------- 纯函数：启用条件（env 优先、配置解析、mtime 缓存） ----------

test('parseThinkingEffortConfig accepts only a usable thinkingEffort object', () => {
  assert.deepEqual(parseThinkingEffortConfig({ thinkingEffort: { allowedEfforts: ['low', 'high'], autoSwitch: true } }), { allowedEfforts: ['low', 'high'], autoSwitch: true });
  assert.deepEqual(parseThinkingEffortConfig({ thinkingEffort: { allowedEfforts: ['low'] } }), { allowedEfforts: ['low'], autoSwitch: true }, 'autoSwitch 缺省为真');
  assert.deepEqual(parseThinkingEffortConfig({ thinkingEffort: { allowedEfforts: ['low'], autoSwitch: false } }), { allowedEfforts: ['low'], autoSwitch: false });
  assert.deepEqual(parseThinkingEffortConfig({ thinkingEffort: { allowedEfforts: ['low', '', '  ', 7, null, 'high'] } }), { allowedEfforts: ['low', 'high'], autoSwitch: true }, '非字符串与空白过滤掉');
  assert.deepEqual(parseThinkingEffortConfig({ thinkingEffort: { allowedEfforts: [] } }), { allowedEfforts: [], autoSwitch: true });
  assert.equal(parseThinkingEffortConfig(undefined), undefined);
  assert.equal(parseThinkingEffortConfig(null), undefined);
  assert.equal(parseThinkingEffortConfig([]), undefined);
  assert.equal(parseThinkingEffortConfig({}), undefined, '缺 thinkingEffort');
  assert.equal(parseThinkingEffortConfig({ thinkingEffort: {} }), undefined, '缺 allowedEfforts');
  assert.equal(parseThinkingEffortConfig({ thinkingEffort: { allowedEfforts: 'low' } }), undefined, 'allowedEfforts 不是数组');
  assert.equal(parseThinkingEffortConfig({ thinkingEffort: [] }), undefined);
});

test('signalsEnabled: EVOCU_THINKING_MODE wins, then ALLOWED, then the config file', () => {
  const on = { allowedEfforts: ['low', 'high'], autoSwitch: true };
  const off = { allowedEfforts: ['low', 'high'], autoSwitch: false };
  const empty = { allowedEfforts: [], autoSwitch: true };
  assert.equal(envSignalsDecision({}), 'file');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_MODE: '  ' }), 'file', '空白模式按没设');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_MODE: 'adaptive' }), 'enabled');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_MODE: 'fast' }), 'enabled');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_MODE: 'follow-host' }), 'disabled');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_MODE: 'Follow-Host' }), 'disabled', '大小写不敏感');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_MODE: 'follow-host', EVOCU_THINKING_ALLOWED: 'low,high' }), 'disabled', 'follow-host 压过 ALLOWED');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_ALLOWED: 'low, high' }), 'enabled');
  assert.equal(envSignalsDecision({ EVOCU_THINKING_ALLOWED: ',,  ,' }), 'file', '只有空白与逗号按没设');
  assert.equal(signalsEnabled({ EVOCU_THINKING_MODE: 'adaptive' }, undefined), true, 'env 开，无需配置文件');
  assert.equal(signalsEnabled({ EVOCU_THINKING_MODE: 'follow-host' }, on), false, 'env follow-host 强制零侵入，即使文件有旧池');
  assert.equal(signalsEnabled({ EVOCU_THINKING_ALLOWED: 'low,high' }, off), true, 'ALLOWED 开（不看 autoSwitch）');
  assert.equal(signalsEnabled({}, on), true);
  assert.equal(signalsEnabled({}, off), false, 'autoSwitch=false 不写');
  assert.equal(signalsEnabled({}, empty), false, '空池不写');
  assert.equal(signalsEnabled({}, undefined), false, '没有/损坏的配置不写');
  assert.equal(signalsEnabled({}, { allowedEfforts: ['  '], autoSwitch: true }), false);
});

test('createSignalsGate caches by file mtime and re-reads on change, missing or corrupt file', t => {
  cleanEnv(t);
  const dir = mkdtempSync(join(tmpdir(), 'evocu-signals-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, THINKING_EFFORT_FILE);
  const gate = createSignalsGate({ file });
  assert.equal(gate.isEnabled(), false, '文件不存在按未启用');
  writeFileSync(file, JSON.stringify({ thinkingEffort: { allowedEfforts: ['low', 'high'], autoSwitch: true } }));
  assert.equal(gate.isEnabled(), true);
  writeFileSync(file, JSON.stringify({ thinkingEffort: { allowedEfforts: ['low'], autoSwitch: false } }));
  assert.equal(gate.isEnabled(), false, '文件改了要重新读（cache 失效）');
  writeFileSync(file, '{broken json');
  assert.equal(gate.isEnabled(), false, '损坏的文件按未启用');
  writeFileSync(file, JSON.stringify({ thinkingEffort: { allowedEfforts: ['low', 'high'] } }));
  assert.equal(gate.isEnabled(), true);
  process.env.EVOCU_THINKING_MODE = 'follow-host';
  assert.equal(gate.isEnabled(), false, 'env follow-host 覆盖文件');
  process.env.EVOCU_THINKING_MODE = 'adaptive';
  assert.equal(gate.isEnabled(), true);
  delete process.env.EVOCU_THINKING_MODE;
  rmSync(file);
  assert.equal(gate.isEnabled(), false, '文件删掉回到未启用');
  writeFileSync(file, JSON.stringify({ thinkingEffort: { allowedEfforts: ['low'] } }));
  gate.reset();
  assert.equal(gate.isEnabled(), true);
});

// ---------- 接线：createComputerUse + 假浏览器/假页面 ----------

interface FakePageState { text: string; title: string; url: string; clickError?: string; nextText?: string }
function setup(t: test.TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), 'evocu-signals-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const state: FakePageState = { text: '第一屏', title: '页', url: 'https://a.cn/' };
  const calls: string[] = [];
  let evaluateCalls = 0;
  const fakePage = {
    open: async (url: string) => { calls.push(`open ${url}`); },
    read: async () => `${state.title} · ${state.url}`,
    brief: async () => `${state.title} · ${state.url}`,
    location: async () => `${state.title} · ${state.url}`,
    click: async () => {
      calls.push('click');
      if (state.clickError) throw new Error(state.clickError);
      if (state.nextText !== undefined) { state.text = state.nextText; delete state.nextText; }
    },
    type: async () => {}, press: async () => {}, scroll: async () => {},
    wait: async () => {}, has: async () => true,
    extract: async () => [], evaluate: async () => { evaluateCalls += 1; return state.text; },
    shot: async () => Buffer.from('png'), takeDialogs: () => [],
  } as unknown as Page;
  const browser = {
    run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => work(fakePage, new AbortController().signal),
    status: () => ({ state: 'running' as const, binary: 'chrome.exe' }),
    scratch: async () => '', show: async () => {}, stop: () => {},
  };
  const logs: string[] = [];
  const computer = createComputerUse({ dataDir, browser: browser as never, taint: new TaintTracker(), log: text => logs.push(text) });
  t.after(() => computer.stop());
  return { dataDir, computer, state, calls, logs, evaluateCalls: () => evaluateCalls };
}
const effortOn = (dataDir: string) => writeFileSync(join(dataDir, THINKING_EFFORT_FILE), JSON.stringify({ thinkingEffort: { allowedEfforts: ['low', 'high'], autoSwitch: true } }));
const signalFile = (dataDir: string) => join(dataDir, SIGNALS_FILE);
const readSignal = (dataDir: string) => JSON.parse(readFileSync(signalFile(dataDir), 'utf8')) as Record<string, unknown>;
const tmpLeftovers = (dataDir: string) => readdirSync(dataDir).filter(name => name.endsWith('.tmp'));

test('follow-host (disabled) writes nothing and computes no fingerprint', async t => {
  cleanEnv(t);
  const { dataDir, computer, evaluateCalls } = setup(t);
  await computer.call('page_click', { ref: 1 });
  assert.equal(existsSync(signalFile(dataDir)), false, '未启用不写信号文件');
  assert.equal(evaluateCalls(), 0, '未启用不做任何额外指纹读取');
  // 空池 / autoSwitch=false / follow-host 环境变量都保持零侵入（即使文件里还有别的配置）。
  writeFileSync(join(dataDir, THINKING_EFFORT_FILE), JSON.stringify({ thinkingEffort: { allowedEfforts: [], autoSwitch: true } }));
  await computer.call('page_click', { ref: 1 });
  writeFileSync(join(dataDir, THINKING_EFFORT_FILE), JSON.stringify({ thinkingEffort: { allowedEfforts: ['low', 'high'], autoSwitch: false } }));
  await computer.call('page_click', { ref: 1 });
  effortOn(dataDir);
  process.env.EVOCU_THINKING_MODE = 'follow-host';
  await computer.call('page_click', { ref: 1 });
  assert.equal(existsSync(signalFile(dataDir)), false);
  assert.equal(evaluateCalls(), 0);
});

test('enabled calls atomically write the snapshot and count consecutive no-change steps', async t => {
  cleanEnv(t);
  const { dataDir, computer, state, evaluateCalls } = setup(t);
  effortOn(dataDir);
  await computer.call('page_click', { ref: 1 });
  const first = readSignal(dataDir);
  assert.deepEqual(Object.keys(first), ['tool', 'at', 'ok', 'errorCode', 'consecutiveNoChange', 'outward', 'repair', 'tainted', 'taintCount', 'handoffResumed', 'anchorMiss']);
  assert.equal(first.tool, 'page_click');
  assert.equal(first.ok, true);
  assert.equal(first.errorCode, null);
  assert.equal(first.consecutiveNoChange, 1, '第一次点击前后指纹相同 → 1');
  assert.equal(first.outward, false);
  assert.equal(first.repair, false);
  assert.equal(first.tainted, false);
  assert.equal(first.taintCount, 0, '初始没有污点事件');
  assert.equal(typeof first.taintCount, 'number');
  assert.equal(first.handoffResumed, false);
  assert.equal(first.anchorMiss, false);
  assert.match(String(first.at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.deepEqual(tmpLeftovers(dataDir), [], '原子写不留 tmp');
  await computer.call('page_click', { ref: 1 });
  assert.equal(readSignal(dataDir).consecutiveNoChange, 2, '连续第二次无变化 → 2');
  state.nextText = '第二屏';
  await computer.call('page_click', { ref: 1 });
  assert.equal(readSignal(dataDir).consecutiveNoChange, 0, '动作前后指纹不同 → 清零');
  await computer.call('page_read', {});
  const read = readSignal(dataDir);
  assert.equal(read.tool, 'page_read');
  assert.equal(read.consecutiveNoChange, 0, '非变更动作 → 清零');
  assert.equal(read.tainted, true, 'page_read 标脏后快照带上 tainted');
  assert.equal(read.taintCount, 1, 'page_read 标脏一个 origin → taintCount=1');
  await computer.call('page_click', { ref: 1 });
  const again = readSignal(dataDir);
  assert.equal(again.consecutiveNoChange, 1, '清零后重新从 1 数');
  assert.equal(again.tainted, true, '污点保持');
  assert.equal(again.taintCount, 1, '污点事件数保持');
  assert.equal(evaluateCalls(), 8, '4 次 page_click × 动作前后各 1 次指纹；page_read 不读指纹');
  assert.deepEqual(tmpLeftovers(dataDir), []);
});

test('snapshot taintCount tracks deduplicated taint marks across calls', async t => {
  cleanEnv(t);
  const { dataDir, computer } = setup(t);
  effortOn(dataDir);
  await computer.call('page_click', { ref: 1 });
  assert.equal(readSignal(dataDir).taintCount, 0, '初始 0');
  computer.taint.mark('page', 'https://a.test');
  await computer.call('page_click', { ref: 1 });
  const one = readSignal(dataDir);
  assert.equal(one.tainted, true);
  assert.equal(one.taintCount, 1);
  assert.equal(typeof one.taintCount, 'number');
  computer.taint.mark('page', 'https://a.test');
  await computer.call('page_click', { ref: 1 });
  assert.equal(readSignal(dataDir).taintCount, 1, '同 kind+source 重复 mark 仍为 1');
  computer.taint.mark('page', 'https://b.test');
  await computer.call('page_click', { ref: 1 });
  assert.equal(readSignal(dataDir).taintCount, 2, '新 origin 变 2');
  computer.taint.mark('desktop', 'app wechat.exe「微信」');
  await computer.call('page_click', { ref: 1 });
  assert.equal(readSignal(dataDir).taintCount, 3, '新 desktop 来源再加 1');
  computer.taint.clear();
  await computer.call('page_click', { ref: 1 });
  const cleared = readSignal(dataDir);
  assert.equal(cleared.tainted, false);
  assert.equal(cleared.taintCount, 0, '清空污点后归 0');
});

test('a failed signal write is swallowed and never breaks the tool call', async t => {
  cleanEnv(t);
  const { dataDir, computer, logs } = setup(t);
  effortOn(dataDir);
  // 把目标占成目录，让原子写的 rename 失败。
  mkdirSync(signalFile(dataDir));
  const out = await computer.call('page_read', {});
  assert.equal(out.text, '页 · https://a.cn/', '工具调用照常返回');
  assert.equal(existsSync(signalFile(dataDir)), true);
  assert.equal(logs.filter(line => line.startsWith('没能写思考强度信号：')).length, 1, '写失败只记日志');
  assert.deepEqual(tmpLeftovers(dataDir), [], '写失败的临时文件被清掉');
});

test('outward, repair, errorCode and handoffResumed are wired through tools.ts and run.ts', async t => {
  cleanEnv(t);
  const { dataDir, computer, state, calls } = setup(t);
  effortOn(dataDir);
  // 1) 未确认的 page_batch outward 边界强停：不算向外，失败照写。
  const steps = JSON.stringify([{ action: 'click', ref: 1, outward: true }]);
  await assert.rejects(computer.call('page_batch', { steps }), /已停在不可逆边界（outward:true）/);
  const boundary = readSignal(dataDir);
  assert.equal(boundary.tool, 'page_batch');
  assert.equal(boundary.ok, false);
  assert.equal(boundary.outward, false, '边界强停不算向外');
  assert.equal(boundary.errorCode, null);
  assert.equal(boundary.consecutiveNoChange, 0);
  assert.equal(calls.includes('click'), false);
  // 2) confirm:true 真执行了 outward 步骤：outward=true。
  const done = await computer.call('page_batch', { steps, confirm: true });
  assert.match(done.text, /第 1 步 click：ok/);
  const outward = readSignal(dataDir);
  assert.equal(outward.ok, true);
  assert.equal(outward.outward, true);
  assert.equal(outward.consecutiveNoChange, 0, 'page_batch 不是变更类动作');
  // 3) procedure_run 失败带【修复现场包】→ repair=true（即使 computer.call 没抛错）。
  await computer.call('procedure_save', { json: JSON.stringify({ name: '检查', category: 'web', description: '检查', params: {}, steps: [{ open: 'https://a.cn/' }, { click: { role: 'button', name: '好' } }] }) });
  state.clickError = '页面上找不到 button「好」';
  const failed = await computer.call('procedure_run', { path: 'web/检查' });
  assert.match(failed.text, /【修复现场包】/);
  const repair = readSignal(dataDir);
  assert.equal(repair.tool, 'procedure_run');
  assert.equal(repair.ok, true);
  assert.equal(repair.repair, true);
  assert.equal(repair.outward, false);
  state.clickError = undefined;
  await computer.call('procedure_run', { path: 'web/检查' });
  assert.equal(readSignal(dataDir).repair, false, '修好后不再带现场包');
  // 4) 带 outward 步骤的 procedure 成功回放 → 步级 outward=true（落盘前要求 taint 干净）。
  const sendJson = JSON.stringify({ name: '发送', category: 'web', description: '发送', params: {}, steps: [{ open: 'https://a.cn/' }, { click: { role: 'button', name: '发送' }, outward: true }] });
  const drafted = await computer.call('procedure_save', { json: sendJson });
  assert.match(drafted.text, /草稿/, '脏会话保存 outward 操作先落草稿');
  await assert.rejects(computer.call('procedure_run', { path: 'web/发送' }), /PROCEDURE_DRAFT：web\/发送 是草稿/);
  const draft = readSignal(dataDir);
  assert.equal(draft.ok, false);
  assert.equal(draft.errorCode, 'PROCEDURE_DRAFT');
  assert.equal(draft.consecutiveNoChange, 0);
  computer.taint.clear();
  await computer.call('procedure_save', { json: sendJson });
  const sent = await computer.call('procedure_run', { path: 'web/发送', confirm: true });
  assert.equal(sent.text, '完成。');
  const sentSignal = readSignal(dataDir);
  assert.equal(sentSignal.tool, 'procedure_run');
  assert.equal(sentSignal.ok, true);
  assert.equal(sentSignal.outward, true, 'run.ts 的 outward 步通过 onSignal 上报');
  assert.equal(sentSignal.repair, false);
});

test('handoffContinue marks only the next call handoffResumed', async t => {
  cleanEnv(t);
  const { dataDir, computer } = setup(t);
  effortOn(dataDir);
  await computer.call('procedure_save', { json: JSON.stringify({ name: '登记', category: 'web', description: '登记', params: {}, steps: [{ open: 'https://a.cn/' }, { handoff: { prompt: '请扫码登录' } }, { click: { role: 'button', name: '好' } }] }) });
  const running = computer.call('procedure_run', { path: 'web/登记' });
  for (let i = 0; i < 100 && !computer.handoffState(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(computer.handoffState());
  // 被 handoff 拦下的调用：失败也写快照，错误码取开头 HANDOFF_ACTIVE。
  await assert.rejects(computer.call('page_read', {}), /^Error: HANDOFF_ACTIVE：/);
  const blocked = readSignal(dataDir);
  assert.equal(blocked.tool, 'page_read');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 'HANDOFF_ACTIVE');
  assert.equal(blocked.handoffResumed, false);
  assert.equal(computer.handoffContinue(), true);
  await running;
  const resumed = readSignal(dataDir);
  assert.equal(resumed.tool, 'procedure_run');
  assert.equal(resumed.ok, true);
  assert.equal(resumed.handoffResumed, true, '用户点继续后的这一次调用标 handoffResumed');
  await computer.call('computer_use', {});
  assert.equal(readSignal(dataDir).handoffResumed, false, '一次性标志，下一次调用不再带');
});
