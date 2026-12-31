// tests/pluginThinkingEffort.test.ts
// v0.9 宿主适配：plugin/lib/thinking-effort-host.mjs 的事件订阅、选择序列、触发器、滞回、token 跟踪、
// 能力降级、崩溃恢复、follow-host 零侵入与多会话隔离。纯函数引擎直接 import src/core/thinking-effort.ts，
// 不依赖 lib/ 构建产物。
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as core from '../src/core/thinking-effort.ts';
// @ts-expect-error -- plugin/lib/thinking-effort-host.mjs is ESM JavaScript without type declarations
import { installThinkingEffort } from '../plugin/lib/thinking-effort-host.mjs';

const tempDirs: string[] = [];
function temp(prefix = 'evocu-thinking-host-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const ENABLED = { allowedEfforts: ['low', 'high'], fastEffort: 'low', elevatedEffort: 'high' };
const INFO_LOW_HIGH = {
  provider: 'test',
  id: 'm1',
  name: 'M1',
  reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
};
const INFO_LOW_MED_HIGH = {
  provider: 'test',
  id: 'm1',
  name: 'M1',
  reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'high' },
};
const INFO_OFF_HIGH = {
  provider: 'test',
  id: 'm1',
  name: 'M1',
  reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }], defaultEffort: 'high' },
};

function makeLlm(map: Record<string, unknown>) {
  const calls: Array<[string, string]> = [];
  const service = {
    calls,
    map,
    resolveModelInfo: async (provider: string, model: string): Promise<unknown> => {
      calls.push([provider, model]);
      const key = provider + '/' + model;
      if (!(key in map)) throw new Error('没有模型元数据：' + key);
      const value = map[key];
      return typeof value === 'function' ? await (value as () => unknown)() : value;
    },
  };
  return service;
}

function makeCtx(llm: unknown) {
  const handlers: Record<string, Array<(...args: any[]) => any>> = {};
  const onCalls: Array<{ name: string; opts?: any }> = [];
  const ctx = {
    on(name: string, fn: (...args: any[]) => any, opts?: unknown) {
      onCalls.push({ name, opts });
      (handlers[name] ||= []).push(fn);
      return () => {
        const list = handlers[name] || [];
        const index = list.indexOf(fn);
        if (index >= 0) list.splice(index, 1);
      };
    },
    get(name: string) {
      return name === 'llm' ? llm : undefined;
    },
  };
  const emit = (name: string, ...args: any[]) => (handlers[name] || []).map((fn) => fn(...args));
  return { ctx, handlers, onCalls, emit };
}

function makeAgent(sessionId: string, selection: Record<string, unknown>) {
  let current: Record<string, unknown> = { ...selection };
  const selects: Array<Record<string, unknown>> = [];
  const agent = {
    session: { id: sessionId },
    model: {
      current: () => ({ ...current }),
      select: (next: Record<string, unknown>) => {
        selects.push({ ...next });
        current = { ...next };
      },
    },
  };
  return {
    agent,
    selects,
    setCurrent(next: Record<string, unknown>) { current = { ...next }; },
    current: () => ({ ...current }),
  };
}

function okResult(text = 'ok') {
  return { content: [{ type: 'text', text }], isError: false };
}
function errorResult(text = 'STEP_FAILED：这一步失败了') {
  return { content: [{ type: 'text', text }], isError: true };
}
function toolName(short: string) {
  return 'mcp__evolution-computer-use-win__' + short;
}
function readJsonFile(file: string): any {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
}

interface SetupOptions {
  dataDir?: string;
  config?: Record<string, unknown> | null;
  engine?: unknown;
  env?: Record<string, string | undefined>;
  llm?: unknown;
  resolveModelInfo?: (provider: string, model: string) => unknown;
  modelMap?: Record<string, unknown>;
  now?: () => number;
  getDesktopMode?: () => string;
  activeFile?: unknown;
  ctx?: unknown;
}

function setup(options: SetupOptions = {}) {
  const dataDir = options.dataDir ?? temp();
  if (options.config !== null) {
    const config = options.config ?? ENABLED;
    writeFileSync(join(dataDir, 'thinking-effort.json'), JSON.stringify({ thinkingEffort: config }));
  }
  if (options.activeFile !== undefined) {
    writeFileSync(join(dataDir, 'thinking-effort-active.json'), JSON.stringify(options.activeFile));
  }
  let currentNow = options.now ? options.now() : 1_000_000;
  const now = options.now ?? (() => currentNow);
  const llm = options.llm !== undefined ? options.llm : makeLlm(options.modelMap ?? { 'test/m1': INFO_LOW_HIGH });
  const built = options.ctx ? null : makeCtx(llm);
  const ctx = options.ctx ?? built!.ctx;
  const handlers = built ? built.handlers : {};
  const onCalls = built ? built.onCalls : [];
  const emit = built ? built.emit : () => [];
  const host = installThinkingEffort(ctx, {
    dataDir,
    engine: options.engine !== undefined ? options.engine : core,
    env: options.env ?? {},
    now,
    resolveModelInfo: options.resolveModelInfo,
    getDesktopMode: options.getDesktopMode,
  });
  async function runTool(agent: any, short: string, args: unknown = {}, result: unknown = okResult(), nameOverride?: string) {
    const fn = handlers['tools/execute']?.[0];
    assert.ok(fn, 'tools/execute 应已订阅');
    let nextCalls = 0;
    const exec = { name: nameOverride ?? toolName(short), agent, arguments: args };
    const returned = await fn(exec, async () => { nextCalls += 1; return result; });
    return { returned, nextCalls };
  }
  return {
    dataDir,
    host,
    handlers,
    onCalls,
    emit,
    llm: llm as any,
    runTool,
    now,
    setNow: (value: number) => { currentNow = value; },
    advanceNow: (delta: number) => { currentNow += delta; },
  } as {
    dataDir: string;
    host: any;
    handlers: Record<string, Array<(...args: any[]) => any>>;
    onCalls: Array<{ name: string; opts?: any }>;
    emit: (name: string, ...args: any[]) => any[];
    llm: any;
    runTool: (agent: any, short: string, args?: unknown, result?: unknown, nameOverride?: string) => Promise<{ returned: any; nextCalls: number }>;
    now: () => number;
    setNow: (value: number) => void;
    advanceNow: (delta: number) => void;
  };
}

function writeSignal(dataDir: string, signal: Record<string, unknown>) {
  writeFileSync(join(dataDir, 'thinking-signals.json'), JSON.stringify(signal));
}
function writeDesktopMode(dataDir: string, desktopMode: string) {
  writeFileSync(join(dataDir, 'desktop-mode.json'), JSON.stringify({ desktopMode }));
}

// --- 1. select 序列、状态文件与 status() 形状 --------------------------------

test('选择序列：基线→快档→升档→冷却→降档→turn/end 还原，并写状态/恢复文件', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });

  const status0 = h.host.status();
  assert.equal(status0.lane, 'unsupported');
  assert.equal(status0.hostSupported, true);
  assert.equal(status0.fallbackReason, 'host_no_agent_model');
  assert.equal(status0.activeModel, null);
  assert.equal(status0.activeModelSupportsEffort, null);
  assert.equal(status0.lastDecision, null);
  assert.equal(status0.configSource, 'file');
  assert.deepEqual(status0.effectiveEfforts, []);
  assert.deepEqual(Object.keys(status0).sort(), [
    'activeModel', 'activeModelSupportsEffort', 'allowUnsupportedEfforts', 'allowedEfforts', 'autoSwitch',
    'configSource', 'effectiveEfforts', 'elevatedEffort', 'fallbackReason', 'fastEffort', 'hostSupported',
    'hysteresis', 'lane', 'lastDecision', 'triggers',
  ]);
  assert.deepEqual(Object.keys(status0.triggers).sort(), [
    'handoff_resume', 'l3_foreground', 'last_step_failed', 'outward_action', 'pixel_guess',
    'procedure_repair', 'stagnant_screen', 'tainted_session',
  ]);

  // 第 1 步：成功机械步进，达到 downshift 门槛 → 切快档 low。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(a.selects[0]?.provider, 'test');
  assert.equal(a.selects[0]?.model, 'm1');
  let status = h.host.status();
  assert.equal(status.lastDecision?.lane, 'fast');
  assert.equal(status.lastDecision?.effort, 'low');
  assert.equal(status.lastDecision?.reason, 'steady_downshift');
  assert.equal(status.lastDecision?.at, new Date(1_000_000).toISOString());
  assert.equal(status.activeModel?.provider, 'test');
  assert.equal(status.activeModel?.model, 'm1');
  assert.deepEqual(status.activeModel?.efforts, [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]);
  assert.equal(status.activeModel?.defaultEffort, 'high');
  assert.equal(status.activeModel?.currentEffort, 'low');
  assert.equal(status.activeModelSupportsEffort, true);
  assert.equal(status.fallbackReason, null);
  assert.deepEqual(status.effectiveEfforts, ['low', 'high']);
  assert.equal(status.fastEffort, 'low');
  assert.equal(status.elevatedEffort, 'high');
  const stateFile = readJsonFile(join(h.dataDir, 'thinking-effort-state.json'));
  assert.deepEqual(stateFile, {
    mode: 'fast', applied: 'low', reason: 'steady_downshift',
    at: new Date(1_000_000).toISOString(), sessionId: 's1',
  });
  const activeFile = readJsonFile(join(h.dataDir, 'thinking-effort-active.json'));
  assert.deepEqual(activeFile, {
    sessions: {
      s1: {
        baseline: { provider: 'test', model: 'm1', reasoningEffort: 'high' },
        applied: 'low',
        at: new Date(1_000_000).toISOString(),
      },
    },
  });

  // 第 2 步：上一步失败 → 强制升档 high。
  await h.runTool(a.agent, 'page_click', {}, errorResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  status = h.host.status();
  assert.equal(status.lastDecision?.lane, 'elevated');
  assert.equal(status.lastDecision?.reason, 'trigger_last_step_failed');
  assert.equal(status.lastDecision?.effort, 'high');

  // 第 3 步：冷却期（remaining 1→0）保持 high，不重复 select。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, 'elevated');
  assert.equal(dbg.elevatedRemaining, 0);

  // 第 4 步：冷却结束 + 稳态 + 闸门通过 → 降回 fast low。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high', 'low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');

  // 回合结束：还原基线 high。
  h.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high', 'low', 'high']);
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, null);
  assert.equal(dbg.elevatedRemaining, 0);
  assert.equal(dbg.steadyStreak, 0);
  assert.equal(dbg.lastApplied, null);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

// --- 2. 8 个触发器（含 3 个补充）与关闭开关 ---------------------------------

const triggerIds = ['l3_foreground', 'procedure_repair', 'last_step_failed', 'stagnant_screen', 'outward_action', 'tainted_session', 'handoff_resume', 'pixel_guess'];

for (const id of triggerIds) {
  test('触发器 ' + id + ' 命中即升档到高档', async () => {
    const h = setup();
    const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
    if (id === 'l3_foreground') {
      writeDesktopMode(h.dataDir, 'foreground');
      await h.runTool(a.agent, 'page_click', {}, okResult());
    } else if (id === 'procedure_repair') {
      await h.runTool(a.agent, 'procedure_save', {}, okResult());
    } else if (id === 'last_step_failed') {
      await h.runTool(a.agent, 'page_click', {}, errorResult('BOOM_ERROR：坏了'));
    } else if (id === 'stagnant_screen') {
      writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, consecutiveNoChange: 2, taintCount: 0 });
      await h.runTool(a.agent, 'page_click', {}, okResult());
    } else if (id === 'outward_action') {
      writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, outward: true, taintCount: 0 });
      await h.runTool(a.agent, 'page_click', {}, okResult());
    } else if (id === 'tainted_session') {
      writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, tainted: true, taintCount: 1 });
      await h.runTool(a.agent, 'page_click', {}, okResult());
    } else if (id === 'handoff_resume') {
      writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, handoffResumed: true, taintCount: 0 });
      await h.runTool(a.agent, 'page_click', {}, okResult());
    } else {
      await h.runTool(a.agent, 'desktop', { action: 'click', x: 10, y: 20 }, okResult());
    }
    assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
    const status = h.host.status();
    assert.equal(status.lastDecision?.lane, 'elevated');
    assert.equal(status.lastDecision?.reason, 'trigger_' + id);
    assert.equal(status.lastDecision?.effort, 'high');
    const active = readJsonFile(join(h.dataDir, 'thinking-effort-active.json'));
    assert.equal(active.sessions.s1.applied, 'high');
    const stateFile = readJsonFile(join(h.dataDir, 'thinking-effort-state.json'));
    assert.equal(stateFile.mode, 'elevated');
    assert.equal(stateFile.applied, 'high');
    assert.equal(stateFile.reason, 'trigger_' + id);
  });
}

test('procedure_repair 也可由结果文本【修复现场包】触发', async () => {
  const h = setup();
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h.runTool(a.agent, 'procedure_run', {}, { content: [{ type: 'text', text: '第 2 步失败\n【修复现场包】...' }], isError: true });
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_procedure_repair');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
});

test('pixel_guess 也可由 anchor-miss 文本或信号 anchorMiss 触发', async () => {
  const h1 = setup();
  const a1 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h1.runTool(a1.agent, 'desktop', { action: 'click', anchor: { automationId: 'ok' } }, okResult('结果：DESKTOP_ANCHOR_MISS 锚点没找到'));
  assert.equal(h1.host.status().lastDecision?.reason, 'trigger_pixel_guess');
  assert.deepEqual(a1.selects.map((s) => s.reasoningEffort), ['high']);

  const h2 = setup();
  const a2 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h2.runTool(a2.agent, 'procedure_run', {}, okResult('第 1 步 anchor-miss，没找到'));
  assert.equal(h2.host.status().lastDecision?.reason, 'trigger_pixel_guess');

  const h3 = setup();
  writeSignal(h3.dataDir, { tool: 'desktop', at: h3.now(), ok: true, anchorMiss: true, taintCount: 0 });
  const a3 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h3.runTool(a3.agent, 'desktop', { action: 'click', anchor: { automationId: 'ok' } }, okResult());
  assert.equal(h3.host.status().lastDecision?.reason, 'trigger_pixel_guess');
});

test('触发器开关关闭后不升档', async () => {
  const h = setup({ config: { ...ENABLED, triggers: { pixel_guess: false } } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h.runTool(a.agent, 'desktop', { action: 'click', x: 1, y: 2 }, okResult());
  assert.equal(a.selects.length, 0);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_wait');
  assert.equal(h.host.status().lastDecision?.lane, 'follow-host');
});

test('notifyHandoffContinue 钩子触发一次 handoff_resume，随后不再触发', async () => {
  const h = setup();
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  h.host.notifyHandoffContinue();
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_handoff_resume');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.notEqual(h.host.status().lastDecision?.reason, 'trigger_handoff_resume');
  assert.equal(h.host.debugSession('s1').lane, 'elevated');
});

// --- 3. 冷却与滞回 --------------------------------------------------------

test('升档冷却 upsShiftCooldownSteps：默认 3 步内保持高档，冷却中再次触发重置', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 3 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h.runTool(a.agent, 'page_click', {}, errorResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  assert.equal(h.host.debugSession('s1').elevatedRemaining, 3);
  // 冷却第 1 步
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  assert.equal(h.host.debugSession('s1').elevatedRemaining, 2);
  assert.equal(h.host.status().lastDecision?.reason, 'cooldown');
  // 冷却中再次触发：重置为 3
  await h.runTool(a.agent, 'page_click', {}, errorResult());
  assert.equal(h.host.debugSession('s1').elevatedRemaining, 3);
  // 冷却 3 步：2、1、0
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').elevatedRemaining, 2);
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').elevatedRemaining, 1);
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').elevatedRemaining, 0);
  assert.equal(h.host.debugSession('s1').lane, 'elevated');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  // 冷却结束后下一稳态步降档 low
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high', 'low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');
});

test('稳态降档需要达到 downshiftAfterSteadySteps 步机械步进', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 2, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(a.selects.length, 0);
  assert.equal(h.host.debugSession('s1').steadyStreak, 1);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_wait');
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');
});

// --- 4. 缓存闸门与 usage token 记录 ---------------------------------------

test('assistant/message.usage 记录 promptTokens 与当前车道键；闸门按对面车道增量拦截/放行', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1, maxOtherLaneDeltaTokens: 18000 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const session = { id: 's1' };

  // 进入 fast 车道并记录 fast 车道 prompt tokens
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  h.emit('session/event', session, {
    type: 'assistant/message',
    data: { usage: { inputTokens: 1000, cacheReadTokens: 2000, cacheWriteTokens: 500, outputTokens: 10 } },
  });
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.currentPromptTokens, 3500);
  assert.deepEqual(dbg.laneLastPromptTokens, { fast: 3500, elevated: 3500, baseline: 3500 });

  // 触发升档到 elevated（记住：信号会沿用到新信号到来）
  writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, outward: true, taintCount: 0 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  // 写新信号清掉 outward 触发器
  writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, outward: false, consecutiveNoChange: 0, taintCount: 0 });
  // elevated 车道的 usage
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 30000 } } });
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.currentPromptTokens, 30000);
  assert.deepEqual(dbg.laneLastPromptTokens, { fast: 3500, elevated: 30000, baseline: 3500 });
  // 冷却 1 步
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  // 闸门：30000 - 3500 = 26500 > 18000 → cache_gate_blocked，保持 elevated
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'cache_gate_blocked');
  assert.equal(h.host.status().lastDecision?.lane, 'elevated');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  // elevated 车道新 usage：21000 - 3500 = 17500 ≤ 18000 → 放行降档
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 20000, cacheReadTokens: 1000 } } });
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.currentPromptTokens, 21000);
  assert.equal(dbg.laneLastPromptTokens.fast, 3500);
  assert.equal(dbg.laneLastPromptTokens.elevated, 21000);
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high', 'low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');
});

test('promptFloor：首次 usage 铺底 fast/elevated/baseline，首个降档只对观察后的增量计费', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1, maxOtherLaneDeltaTokens: 18000 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const session = { id: 's1' };
  // 首次观测 prompt=18000：作为起始基线，缺失的 fast/elevated 键补成 18000。
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 18000 } } });
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.promptFloor, 18000);
  assert.equal(dbg.currentPromptTokens, 18000);
  assert.deepEqual(dbg.laneLastPromptTokens, { fast: 18000, elevated: 18000, baseline: 18000 });
  // 观察后只增长 500 ≤ 18000：首次降档放行（不再被 18000 静态前缀永久阻挡）。
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 18500 } } });
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.promptFloor, 18000);
  assert.deepEqual(dbg.laneLastPromptTokens, { fast: 18000, elevated: 18000, baseline: 18500 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');
  assert.equal(h.host.status().lastDecision?.lane, 'fast');

  // 观察后增量 20000 > 18000：仍被闸门拦截并保持当前车道。
  const h2 = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1, maxOtherLaneDeltaTokens: 18000 } });
  const a2 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const session2 = { id: 's1' };
  h2.emit('session/event', session2, { type: 'assistant/message', data: { usage: { inputTokens: 18000 } } });
  h2.emit('session/event', session2, { type: 'assistant/message', data: { usage: { inputTokens: 38000 } } });
  const dbg2 = h2.host.debugSession('s1');
  assert.equal(dbg2.promptFloor, 18000);
  assert.deepEqual(dbg2.laneLastPromptTokens, { fast: 18000, elevated: 18000, baseline: 38000 });
  await h2.runTool(a2.agent, 'page_click', {}, okResult());
  assert.equal(a2.selects.length, 0);
  assert.equal(h2.host.status().lastDecision?.reason, 'cache_gate_blocked');
  assert.equal(h2.host.status().lastDecision?.lane, 'follow-host');
});

test('promptFloor：快档用过之后按增量计费，回到更高档会更新 elevated 记录', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1, maxOtherLaneDeltaTokens: 18000 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const session = { id: 's1' };
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 18000 } } });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  // 快档请求：fast 记录 50000。
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 50000 } } });
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.laneLastPromptTokens.fast, 50000);
  // 失败触发升档 high。
  await h.runTool(a.agent, 'page_click', {}, errorResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  // elevated 请求：elevated 记录更新到 52000，只比 fast 多 2000。
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 52000 } } });
  dbg = h.host.debugSession('s1');
  assert.deepEqual(dbg.laneLastPromptTokens, { fast: 50000, elevated: 52000, baseline: 18000 });
  // 冷却 1 步（保持 high，不重复写 select）。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  // 增量 2000 ≤ 18000 → 可回落 fast low。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high', 'low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, 'fast');
  assert.equal(dbg.laneLastPromptTokens.elevated, 52000);
});

// --- 5. 回合事件与用户改档 -------------------------------------------------

test('user/message 与 turn/end 还原基线、清运行状态但保留 laneLastPromptTokens', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const session = { id: 's1' };
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 4000 } } });

  h.emit('session/event', session, { type: 'user/message', data: { turn: 2 } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, null);
  assert.equal(dbg.steadyStreak, 0);
  assert.equal(dbg.elevatedRemaining, 0);
  assert.equal(dbg.laneLastPromptTokens.fast, 4000);
  assert.equal(dbg.currentPromptTokens, 4000);

  // 新回合再次快速降档：闸门用保留的 fast 记录（4000 - 4000 = 0）
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high', 'low']);
  h.emit('session/event', session, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high', 'low', 'high']);
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, null);
  assert.equal(dbg.laneLastPromptTokens.fast, 4000);
});

test('model/selection 用户手动改档：忽略自己的写入，用户改档更新基线并清 token 记录', async () => {
  const h = setup({
    config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 },
    modelMap: { 'test/m1': INFO_LOW_MED_HIGH },
  });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const session = { id: 's1' };
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  h.emit('session/event', session, { type: 'assistant/message', data: { usage: { inputTokens: 4000 } } });
  // 自己写入的 model/selection（与 lastApplied 相同）：不动基线/状态
  h.emit('session/event', session, { type: 'model/selection', data: { provider: 'test', model: 'm1', reasoningEffort: 'low' } });
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.baseline?.reasoningEffort, 'high');
  assert.equal(dbg.lastApplied?.reasoningEffort, 'low');
  assert.equal(dbg.laneLastPromptTokens.fast, 4000);
  // 用户改档到 medium：更新基线、清状态与 token
  h.emit('session/event', session, { type: 'model/selection', data: { provider: 'test', model: 'm1', reasoningEffort: 'medium' } });
  a.setCurrent({ provider: 'test', model: 'm1', reasoningEffort: 'medium' });
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.baseline?.reasoningEffort, 'medium');
  assert.equal(dbg.lastApplied, null);
  assert.equal(dbg.lane, null);
  assert.equal(dbg.steadyStreak, 0);
  assert.deepEqual(dbg.laneLastPromptTokens, {});
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
  // 下一电脑工具按新基线工作
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'low']);
  h.emit('session/event', session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'low', 'medium']);
});

test('tools/execute 前检测到用户/其它插件改档：更新基线并清状态', async () => {
  const h = setup({
    config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 },
    modelMap: { 'test/m1': INFO_LOW_MED_HIGH },
  });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  h.emit('session/event', { id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 4000 } } });
  // 模拟用户在 DSH 里手动改档到 medium
  a.setCurrent({ provider: 'test', model: 'm1', reasoningEffort: 'medium' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  // 基线更新为 medium，token 记录清空后重新计算（此时快档 low）
  const dbg = h.host.debugSession('s1');
  assert.equal(dbg.baseline?.reasoningEffort, 'medium');
  assert.equal(dbg.lastApplied?.reasoningEffort, 'low');
  h.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'low', 'medium']);
});

test('assistant/message 在单车道记入 fast 键（single 车道与快档共用缓存链）', async () => {
  const h = setup({ config: { allowedEfforts: ['low'] } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  const status = h.host.status();
  assert.equal(status.lastDecision?.lane, 'single');
  assert.equal(status.lastDecision?.reason, 'single_lane');
  assert.equal(status.lane, 'single');
  assert.equal(status.fastEffort, 'low');
  assert.equal(status.elevatedEffort, 'low');
  h.emit('session/event', { id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 1234 } } });
  const dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, 'single');
  assert.equal(dbg.currentPromptTokens, 1234);
  assert.deepEqual(dbg.laneLastPromptTokens, { fast: 1234, elevated: 1234, baseline: 1234 });
});

// --- 6. llm/models-updated -------------------------------------------------

test('llm/models-updated 清 resolveModelInfo 缓存；新声明无元数据时还原基线', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const calls = h.llm.calls;
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(calls.length, 1);
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  // 第二次使用缓存
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(calls.length, 1);
  // models-updated：清缓存并重新解析一次；仍有档位则保持覆盖
  await h.handlers['llm/models-updated']![0]!('test');
  assert.equal(calls.length, 2);
  assert.equal(h.host.debugSession('s1').lastApplied?.reasoningEffort, 'low');
  assert.equal(h.host.status().activeModel?.efforts.length, 2);
  // 声明失效：不再支持 reasoning → 还原宿主基线
  h.llm.map['test/m1'] = { provider: 'test', id: 'm1', name: 'M1' };
  await h.handlers['llm/models-updated']![0]!('test');
  assert.equal(calls.length, 3);
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  const status = h.host.status();
  assert.deepEqual(status.activeModel, { provider: 'test', model: 'm1', efforts: [], currentEffort: 'high' });
  assert.equal(status.activeModelSupportsEffort, false);
  assert.equal(status.fallbackReason, 'model_no_reasoning_metadata');
  assert.equal(status.lane, 'unsupported');
  assert.deepEqual(status.effectiveEfforts, []);
  assert.equal(h.host.debugSession('s1').lane, null);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

// --- 7. 崩溃恢复 -----------------------------------------------------------

test('崩溃恢复：当前选择等于残留 applied 时还原记录基线并清记录', async () => {
  const h = setup({
    config: { ...ENABLED, downshiftAfterSteadySteps: 2 },
    activeFile: {
      sessions: {
        s1: {
          baseline: { provider: 'test', model: 'm1', reasoningEffort: 'high' },
          applied: 'low',
          at: '2026-01-01T00:00:00.000Z',
        },
      },
    },
  });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  const dbg = h.host.debugSession('s1');
  assert.equal(dbg.baseline?.reasoningEffort, 'high');
  assert.equal(dbg.lastApplied, null);
  assert.equal(dbg.lane, null);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

test('崩溃恢复：用户已改档时只清记录、不覆盖用户选择', async () => {
  const h = setup({
    config: { ...ENABLED, downshiftAfterSteadySteps: 2 },
    modelMap: { 'test/m1': INFO_LOW_MED_HIGH },
    activeFile: {
      sessions: {
        s1: {
          baseline: { provider: 'test', model: 'm1', reasoningEffort: 'high' },
          applied: 'low',
          at: '2026-01-01T00:00:00.000Z',
        },
      },
    },
  });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'medium' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(a.selects.length, 0);
  const dbg = h.host.debugSession('s1');
  assert.equal(dbg.baseline?.reasoningEffort, 'medium');
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

// --- 8. 能力缺失与降级 -----------------------------------------------------

test('引擎缺失：hostSupported=false、fallbackReason=plugin_lib_missing、activeModel=null，setConfig 仍可用', async () => {
  const h = setup({ engine: null });
  const status = h.host.status();
  assert.equal(status.hostSupported, false);
  assert.equal(status.fallbackReason, 'plugin_lib_missing');
  assert.equal(status.activeModel, null);
  assert.equal(status.activeModelSupportsEffort, null);
  assert.equal(status.lane, 'follow-host');
  assert.equal(status.lastDecision, null);
  assert.equal(h.onCalls.length, 0);
  assert.deepEqual(Object.keys(h.handlers), []);
  const next = h.host.setConfig({ ...ENABLED });
  assert.deepEqual(next.allowedEfforts, ['low', 'high']);
  assert.equal(next.fastEffort, 'low');
  assert.equal(next.elevatedEffort, 'high');
  assert.deepEqual(h.host.config().allowedEfforts, ['low', 'high']);
  const after = h.host.status();
  assert.equal(after.fallbackReason, 'plugin_lib_missing');
  assert.deepEqual(after.allowedEfforts, ['low', 'high']);
  assert.equal(after.lane, 'unsupported');
  assert.equal(h.onCalls.length, 0);
  assert.deepEqual(h.host.refreshConfig().allowedEfforts, ['low', 'high']);
  h.host.dispose();
});

test('宿主无 ctx.on：不订阅、hostSupported=false、fallbackReason=host_no_agent_model', async () => {
  const h = setup({ ctx: { get: () => h_llm } });
  const status = h.host.status();
  assert.equal(status.hostSupported, false);
  assert.equal(status.fallbackReason, 'host_no_agent_model');
  assert.equal(status.activeModel, null);
  assert.deepEqual(Object.keys(h.handlers), []);
  assert.equal(h.onCalls.length, 0);
});
const h_llm = makeLlm({ 'test/m1': INFO_LOW_HIGH });

test('缺少 llm 服务：host_no_llm_service；工具调用不阻断、不 select', async () => {
  const h = setup({ llm: null, config: { ...ENABLED, downshiftAfterSteadySteps: 1 } });
  let status = h.host.status();
  assert.equal(status.hostSupported, false);
  assert.equal(status.fallbackReason, 'host_no_llm_service');
  assert.equal(status.activeModel, null);
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const run = await h.runTool(a.agent, 'page_click', {}, okResult('仍然返回结果'));
  assert.equal(run.nextCalls, 1);
  assert.equal((run.returned as any).content[0].text, '仍然返回结果');
  assert.equal(a.selects.length, 0);
  status = h.host.status();
  assert.equal(status.lastDecision?.lane, 'follow-host');
  assert.equal(status.lastDecision?.reason, 'model_no_reasoning_metadata');
});

test('resolveModelInfo 抛错：不阻断 next()、不 select、fallbackReason=model_no_reasoning_metadata', async () => {
  const llm = {
    resolveModelInfo: async () => { throw new Error('boom'); },
    calls: [] as Array<[string, string]>,
  };
  const h = setup({ llm, config: { ...ENABLED, downshiftAfterSteadySteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const run = await h.runTool(a.agent, 'page_click', {}, okResult('ok'));
  assert.equal(run.nextCalls, 1);
  assert.equal(a.selects.length, 0);
  const status = h.host.status();
  assert.equal(status.hostSupported, true);
  assert.equal(status.activeModel, null);
  assert.equal(status.activeModelSupportsEffort, null);
  assert.equal(status.fallbackReason, 'model_no_reasoning_metadata');
  assert.equal(status.lastDecision?.reason, 'model_no_reasoning_metadata');
});

test('模型无 reasoning 元数据：activeModel.efforts=[]、activeModelSupportsEffort=false、不 select', async () => {
  const h = setup({ modelMap: { 'test/m1': { provider: 'test', id: 'm1', name: 'M1' } } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(a.selects.length, 0);
  const status = h.host.status();
  assert.deepEqual(status.activeModel, { provider: 'test', model: 'm1', efforts: [], currentEffort: 'high' });
  assert.equal(status.activeModelSupportsEffort, false);
  assert.equal(status.fallbackReason, 'model_no_reasoning_metadata');
  assert.equal(status.lastDecision?.lane, 'follow-host');
});

test('没有有效档位：no_effective_efforts；allowUnsupportedEfforts=true 时映射并标 mappedFrom', async () => {
  const h1 = setup({ config: { allowedEfforts: ['minimal', 'ultra'] } });
  const a1 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h1.runTool(a1.agent, 'page_click', {}, okResult());
  assert.equal(a1.selects.length, 0);
  const s1 = h1.host.status();
  assert.equal(s1.fallbackReason, 'no_effective_efforts');
  assert.equal(s1.lane, 'unsupported');
  assert.deepEqual(s1.effectiveEfforts, []);
  assert.equal(s1.lastDecision?.reason, 'no_effective_efforts');

  const h2 = setup({ config: { allowedEfforts: ['minimal'], allowUnsupportedEfforts: true } });
  const a2 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h2.runTool(a2.agent, 'page_click', {}, okResult());
  assert.deepEqual(a2.selects.map((s) => s.reasoningEffort), ['low']);
  const s2 = h2.host.status();
  assert.equal(s2.lastDecision?.lane, 'single');
  assert.equal(s2.lastDecision?.mappedFrom, 'minimal');
  assert.equal(s2.lastDecision?.effort, 'low');
  const file = readJsonFile(join(h2.dataDir, 'thinking-effort-state.json'));
  assert.equal(file.mappedFrom, 'minimal');
  assert.equal(file.applied, 'low');
});

// --- 9. follow-host 零侵入与动态订阅 ---------------------------------------

test('allowedEfforts=[]：零订阅、零写盘、零 select；setConfig 开启后动态订阅、关闭后还原', async () => {
  const h = setup({ config: null });
  const status = h.host.status();
  assert.equal(status.fallbackReason, 'follow_host');
  assert.equal(status.lane, 'follow-host');
  assert.equal(status.hostSupported, true);
  assert.equal(status.activeModel, null);
  assert.equal(status.lastDecision, null);
  assert.equal(status.configSource, 'file');
  assert.equal(h.onCalls.length, 0);
  assert.deepEqual(Object.keys(h.handlers), []);
  assert.deepEqual(readdirSync(h.dataDir), []);

  // 动态开启订阅
  h.host.setConfig({ ...ENABLED, downshiftAfterSteadySteps: 1 });
  assert.ok(h.onCalls.some((call) => call.name === 'tools/execute' && call.opts?.global === true));
  assert.ok(h.onCalls.some((call) => call.name === 'session/event' && call.opts?.global === true));
  assert.ok(h.onCalls.some((call) => call.name === 'llm/models-updated'));
  assert.ok(h.onCalls.some((call) => call.name === 'dispose'));
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  // 关闭：解除订阅并还原基线
  h.host.setConfig({ ...ENABLED, allowedEfforts: [], downshiftAfterSteadySteps: 1 });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  assert.equal(h.handlers['tools/execute']?.length ?? 0, 0);
  assert.equal(h.handlers['session/event']?.length ?? 0, 0);
  assert.equal(h.handlers['llm/models-updated']?.length ?? 0, 0);
});

test('autoSwitch=false：不订阅、fallbackReason=auto_switch_off', async () => {
  const h = setup({ config: { ...ENABLED, autoSwitch: false } });
  const status = h.host.status();
  assert.equal(status.autoSwitch, false);
  assert.equal(status.fallbackReason, 'auto_switch_off');
  assert.equal(status.hostSupported, true);
  assert.equal(h.onCalls.length, 0);
  assert.deepEqual(Object.keys(h.handlers), []);
});

// --- 10. 环境变量 ----------------------------------------------------------

test('EVOCU_THINKING_MODE=adaptive 覆盖文件并标 configSource=env', async () => {
  const h = setup({ config: { allowedEfforts: [] }, env: { EVOCU_THINKING_MODE: 'adaptive' } });
  assert.deepEqual(h.host.config().allowedEfforts, ['low', 'high']);
  assert.equal(h.host.config().fastEffort, 'low');
  assert.equal(h.host.config().elevatedEffort, 'high');
  const status = h.host.status();
  assert.equal(status.configSource, 'env');
  assert.equal(status.fallbackReason, 'host_no_agent_model');
  assert.ok(h.onCalls.some((call) => call.name === 'tools/execute'));
});

test('EVOCU_THINKING_MODE=follow-host 覆盖文件为跟随宿主且零订阅', async () => {
  const h = setup({ config: ENABLED, env: { EVOCU_THINKING_MODE: 'follow-host' } });
  assert.deepEqual(h.host.config().allowedEfforts, []);
  const status = h.host.status();
  assert.equal(status.configSource, 'env');
  assert.equal(status.fallbackReason, 'follow_host');
  assert.equal(status.lane, 'follow-host');
  assert.equal(h.onCalls.length, 0);
});

test('EVOCU_THINKING_ALLOWED 自定义档位池；非法 env 不标 env', async () => {
  const h1 = setup({ config: { allowedEfforts: [] }, env: { EVOCU_THINKING_ALLOWED: 'low,high' } });
  assert.deepEqual(h1.host.config().allowedEfforts, ['low', 'high']);
  assert.equal(h1.host.status().configSource, 'env');

  const h2 = setup({ config: ENABLED, env: { EVOCU_THINKING_MODE: 'bogus' } });
  assert.deepEqual(h2.host.config().allowedEfforts, ['low', 'high']);
  assert.equal(h2.host.status().configSource, 'file');
});

// --- 11. 多会话隔离 --------------------------------------------------------

test('多会话隔离：各自基线、车道、token 与还原互不影响', async () => {
  const h = setup({
    config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 },
    modelMap: { 'test/m1': INFO_LOW_MED_HIGH },
  });
  const a = makeAgent('sA', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const b = makeAgent('sB', { provider: 'test', model: 'm1', reasoningEffort: 'medium' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(b.selects.length, 0);
  await h.runTool(b.agent, 'page_click', {}, okResult());
  assert.deepEqual(b.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.debugSession('sA').lane, 'fast');
  assert.equal(h.host.debugSession('sB').lane, 'fast');
  // 会话各自的 usage token
  h.emit('session/event', { id: 'sA' }, { type: 'assistant/message', data: { usage: { inputTokens: 1000 } } });
  h.emit('session/event', { id: 'sB' }, { type: 'assistant/message', data: { usage: { inputTokens: 5000 } } });
  assert.equal(h.host.debugSession('sA').currentPromptTokens, 1000);
  assert.equal(h.host.debugSession('sB').currentPromptTokens, 5000);
  // 只还原 sA
  h.emit('session/event', { id: 'sA' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  assert.deepEqual(b.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.debugSession('sA').lane, null);
  assert.equal(h.host.debugSession('sB').lane, 'fast');
  const active = readJsonFile(join(h.dataDir, 'thinking-effort-active.json'));
  assert.equal(active.sessions.sB.applied, 'low');
  assert.equal(active.sessions.sA, undefined);
  h.emit('session/event', { id: 'sB' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(b.selects.map((s) => s.reasoningEffort), ['low', 'medium']);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

// --- 12. 信号过期 / 信号归属 ------------------------------------------------

test('信号过期或 tool 不匹配时沿用该会话上次信号并标 signalsStale', async () => {
  let t = 1_000_000;
  const h = setup({ now: () => t });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  writeSignal(h.dataDir, { tool: 'page_click', at: t, ok: true, outward: true, taintCount: 0 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_outward_action');
  assert.equal(h.host.debugSession('s1').signalsStale, false);

  // 6 秒后信号已过期：沿用上次 outward 信号并标 signalsStale
  t += 6000;
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_outward_action');
  assert.equal(h.host.debugSession('s1').signalsStale, true);

  // 新信号清掉 outward
  writeSignal(h.dataDir, { tool: 'page_click', at: t, ok: true, outward: false, consecutiveNoChange: 0, taintCount: 0 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').signalsStale, false);
  assert.notEqual(h.host.status().lastDecision?.reason, 'trigger_outward_action');

  // tool 不匹配：视为本次没有新信号，沿用上次并标 stale
  writeSignal(h.dataDir, { tool: 'page_type', at: t, ok: true, outward: true, taintCount: 0 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').signalsStale, true);
  assert.notEqual(h.host.status().lastDecision?.reason, 'trigger_outward_action');
});

// --- 13. 非电脑工具还原与机械步判定 ----------------------------------------

test('非电脑工具：还原基线、清 lane/streak/elevatedRemaining、保留 laneLastPromptTokens', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  h.emit('session/event', { id: 's1' }, { type: 'assistant/message', data: { usage: { inputTokens: 3500 } } });
  const fn = h.handlers['tools/execute']![0]!;
  let nextCalls = 0;
  const returned = await fn(
    { name: 'bash', agent: a.agent, arguments: { command: 'dir' } },
    async () => { nextCalls += 1; return okResult('bash 输出'); },
  );
  assert.equal(nextCalls, 1);
  assert.equal((returned as any).content[0].text, 'bash 输出');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  const dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, null);
  assert.equal(dbg.steadyStreak, 0);
  assert.equal(dbg.elevatedRemaining, 0);
  assert.equal(dbg.laneLastPromptTokens.fast, 3500);
  assert.equal(dbg.lastDecision?.reason, 'steady_downshift');
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

test('isOurs 工具名匹配三种前缀；非本插件工具不触发决策', async () => {
  for (const name of ['mcp__evolution-computer-use-win__page_click', 'mcp__evolution-computer-use__page_click', 'evolution-computer-use__page_click']) {
    const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
    const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
    await h.runTool(a.agent, 'page_click', {}, okResult(), name);
    assert.equal(h.host.status().lastDecision?.lane, 'fast', name + ' 应被当作我们的工具');
    assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low'], name);
  }
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult(), 'mcp__evolution-computer-use-other__page_click');
  assert.equal(h.host.status().lastDecision, null);
  assert.equal(a.selects.length, 0);
});

test('机械步判定：page_open 同 origin 已访问过才计数；带锚点 desktop 动作计数；page_eval 不计数', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  // 首次访问陌生 origin：不计数 → steady_wait
  await h.runTool(a.agent, 'page_open', { url: 'https://example.com/a' }, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'steady_wait');
  assert.equal(a.selects.length, 0);
  assert.deepEqual(h.host.debugSession('s1').seenOrigins, ['https://example.com']);
  // 同 origin 再次打开：机械步 → 降档 low
  await h.runTool(a.agent, 'page_open', { url: 'https://example.com/b' }, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');

  // 带锚点的 desktop click：非 pixel_guess、带 anchor → 机械步
  const h2 = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a2 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h2.runTool(a2.agent, 'desktop', { action: 'click', anchor: { automationId: 'ok' } }, okResult());
  assert.deepEqual(a2.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h2.host.status().lastDecision?.reason, 'steady_downshift');

  // page_eval / desktop shot 不是机械步
  const h3 = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a3 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h3.runTool(a3.agent, 'page_eval', { script: 'return 1' }, okResult());
  assert.equal(h3.host.status().lastDecision?.reason, 'steady_wait');
  await h3.runTool(a3.agent, 'desktop', { action: 'shot' }, okResult());
  assert.equal(h3.host.status().lastDecision?.reason, 'steady_wait');
  assert.equal(a3.selects.length, 0);
});

+// --- 14. PTC 内层调用与外层完成判定 ---------------------------------------

test('PTC：内层我方工具登记外层调用；外层 run_code 完成保留覆盖，不含我方工具的外层仍还原', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const fn = h.handlers['tools/execute']![0]!;
  let nextCalls = 0;
  const outerCallId = 'call_ptc_outer_1';
  const returned = await fn(
    { name: 'run_code', callId: outerCallId, agent: a.agent, arguments: {} },
    async () => {
      nextCalls += 1;
      const inner = await fn(
        {
          name: toolName('page_click'),
          callId: outerCallId + ':ptc:1',
          parent: { token: 'ptc-token', host: 'ptc-host' },
          agent: a.agent,
          arguments: {},
        },
        async () => { nextCalls += 1; return okResult(); },
      );
      assert.equal((inner as any).content[0].text, 'ok');
      return okResult('run_code 输出');
    },
  );
  assert.equal(nextCalls, 2);
  assert.equal((returned as any).content[0].text, 'run_code 输出');
  // 内层我方工具照常决策并应用 select；外层 run_code 完成时保留覆盖、不按非电脑工具还原。
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, 'fast');
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');

  // 外层 run_code 只跑了内层非我方工具（bash）：不保留覆盖，按非电脑工具还原基线。
  let outer2Next = 0;
  const returned2 = await fn(
    { name: 'run_code', callId: 'call_ptc_outer_2', agent: a.agent, arguments: {} },
    async () => {
      outer2Next += 1;
      await fn(
        { name: 'bash', callId: 'call_ptc_outer_2:ptc:1', parent: { token: 'ptc-token' }, agent: a.agent, arguments: {} },
        async () => okResult('bash 输出'),
      );
      return okResult('没调用电脑工具');
    },
  );
  assert.equal(outer2Next, 1);
  assert.equal((returned2 as any).content[0].text, '没调用电脑工具');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, null);
  assert.equal(dbg.steadyStreak, 0);
  assert.equal(dbg.elevatedRemaining, 0);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

test('PTC：内层非我方工具（bash/read）不还原覆盖、不动状态', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  const fn = h.handlers['tools/execute']![0]!;
  let nextCalls = 0;
  const returned = await fn(
    {
      name: 'bash',
      callId: 'call_ptc_outer_3:ptc:1',
      parent: { token: 'ptc-token', host: 'ptc-host' },
      agent: a.agent,
      arguments: { command: 'dir' },
    },
    async () => { nextCalls += 1; return okResult('bash 输出'); },
  );
  assert.equal(nextCalls, 1);
  assert.equal((returned as any).content[0].text, 'bash 输出');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  let dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, 'fast');
  assert.equal(dbg.steadyStreak, 0);
  assert.equal(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')).sessions.s1.applied, 'low');
  // 仅凭 callId 的 ':ptc:' 后缀（无 parent）同样识别为内层调用，不还原。
  let nextCalls2 = 0;
  await fn(
    { name: 'read', callId: 'call_ptc_outer_4:ptc:2', agent: a.agent, arguments: { file_path: 'x' } },
    async () => { nextCalls2 += 1; return okResult('read 输出'); },
  );
  assert.equal(nextCalls2, 1);
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  dbg = h.host.debugSession('s1');
  assert.equal(dbg.lane, 'fast');
  assert.equal(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')).sessions.s1.applied, 'low');
});

test('PTC：顶层调用 callId 命中已登记标记时保留决策并删除标记，随后同 callId 不再豁免', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const fn = h.handlers['tools/execute']![0]!;
  await fn(
    { name: toolName('page_click'), callId: 'call_ptc_outer_5:ptc:1', parent: { token: 'ptc-token' }, agent: a.agent, arguments: {} },
    async () => okResult(),
  );
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.debugSession('s1').lane, 'fast');
  const returned = await fn(
    { name: 'run_code', callId: 'call_ptc_outer_5', agent: a.agent, arguments: {} },
    async () => okResult('outer ok'),
  );
  assert.equal((returned as any).content[0].text, 'outer ok');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.equal(h.host.debugSession('s1').lane, 'fast');
  // 标记已删除：再次以同一 callId 顶层调用非电脑工具就按普通非电脑工具还原。
  await fn(
    { name: 'run_code', callId: 'call_ptc_outer_5', agent: a.agent, arguments: {} },
    async () => okResult('again'),
  );
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  assert.equal(h.host.debugSession('s1').lane, null);
});

// --- 15. select 语义去重（显式默认档与缺省默认档视为同一档） ---------------

test('select 去重：基线无显式 effort（defaultEffort=high）时 elevated high 不写 select，fast off 与还原基线才写', async () => {
  const h = setup({
    config: { allowedEfforts: ['off', 'high'], fastEffort: 'off', elevatedEffort: 'high', downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 },
    modelMap: { 'test/m1': INFO_OFF_HIGH },
  });
  const a = makeAgent('s1', { provider: 'test', model: 'm1' });
  // 第 1 步：失败触发升档 high；当前缺省 effort 的默认档就是 high → 不写 select、无恢复记录残留。
  await h.runTool(a.agent, 'page_click', {}, errorResult());
  assert.equal(a.selects.length, 0);
  let status = h.host.status();
  assert.equal(status.lastDecision?.lane, 'elevated');
  assert.equal(status.lastDecision?.reason, 'trigger_last_step_failed');
  assert.equal(status.lastDecision?.effort, 'high');
  assert.equal(h.host.debugSession('s1').lastApplied, null);
  assert.equal(existsSync(join(h.dataDir, 'thinking-effort-active.json')), false);
  // 第 2 步：冷却 1 步仍 high，不重复写 select。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(a.selects.length, 0);
  assert.equal(h.host.status().lastDecision?.reason, 'cooldown');
  // 第 3 步：冷却结束 + 稳态 → 降档 fast off（与 high 不同）必须写 select。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects, [{ provider: 'test', model: 'm1', reasoningEffort: 'off' }]);
  status = h.host.status();
  assert.equal(status.lastDecision?.lane, 'fast');
  assert.equal(status.lastDecision?.reason, 'steady_downshift');
  assert.equal(status.lastDecision?.effort, 'off');
  assert.equal(h.host.debugSession('s1').lastApplied?.reasoningEffort, 'off');
  assert.equal(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')).sessions.s1.applied, 'off');
  // 第 4 步：turn/end 还原基线：按基线原形（无 reasoningEffort 字段）写回。
  h.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.equal(a.selects.length, 2);
  assert.deepEqual(a.selects[1], { provider: 'test', model: 'm1' });
  assert.equal(a.selects[1]?.reasoningEffort, undefined);
  assert.equal(h.host.debugSession('s1').lastApplied, null);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});

test('select 去重：基线显式 high 时 elevated high 不写 select；off→high→基线按需写入', async () => {
  const config = { allowedEfforts: ['off', 'high'], fastEffort: 'off', elevatedEffort: 'high', downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 };
  // 当前已是基线 high：触发升档 high 不写 select。
  const h0 = setup({ config, modelMap: { 'test/m1': INFO_OFF_HIGH } });
  const a0 = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h0.runTool(a0.agent, 'page_click', {}, errorResult());
  assert.equal(a0.selects.length, 0);
  assert.equal(h0.host.status().lastDecision?.lane, 'elevated');
  assert.equal(h0.host.status().lastDecision?.reason, 'trigger_last_step_failed');

  const h = setup({ config, modelMap: { 'test/m1': INFO_OFF_HIGH } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  // 第 1 步：稳态降档到 off → 写 select(off)。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects, [{ provider: 'test', model: 'm1', reasoningEffort: 'off' }]);
  // 第 2 步：失败触发升档 high（与基线同形）→ 写 select(high)。
  await h.runTool(a.agent, 'page_click', {}, errorResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['off', 'high']);
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_last_step_failed');
  // 第 3 步：turn/end 还原基线 high：当前已是显式 high（与基线同形）→ 不重复写。
  h.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['off', 'high']);
  assert.equal(h.host.debugSession('s1').lane, null);
});

// --- 16. tainted_session 去粘性（taintCount 增量） -------------------------

test('tainted_session 按 taintCount 去粘性：同 count 不重复触发，新污点再次触发，冷却后可降档 fast', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, tainted: true, taintCount: 1 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.equal(h.host.status().lastDecision?.lane, 'elevated');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  assert.equal(h.host.debugSession('s1').lastTaintCount, 1);
  // 同一 taintCount、仍新鲜的信号：不再触发（进入冷却）。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'cooldown');
  assert.equal(h.host.status().lastDecision?.lane, 'elevated');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  // 冷却结束 + 稳态 → 降档 fast low（污点不再每步升档）。
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'steady_downshift');
  assert.equal(h.host.status().lastDecision?.lane, 'fast');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high', 'low']);
  // 新污点事件（taintCount 2）再次触发升档。
  writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, tainted: true, taintCount: 2 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.equal(h.host.status().lastDecision?.lane, 'elevated');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high', 'low', 'high']);
  assert.equal(h.host.debugSession('s1').lastTaintCount, 2);
});

test('旧版信号无 taintCount：tainted:true 仍每步触发（兼容粘性）', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 2 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  writeSignal(h.dataDir, { tool: 'page_click', at: h.now(), ok: true, tainted: true });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.equal(h.host.debugSession('s1').lane, 'elevated');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['high']);
  assert.equal(h.host.debugSession('s1').lastTaintCount, 0);
});

test('信号不新鲜（过期或 tool 不匹配）时不触发 tainted_session，也不消耗新 taintCount', async () => {
  let t = 1_000_000;
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 }, now: () => t });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'low' });
  writeSignal(h.dataDir, { tool: 'page_click', at: t, ok: true, tainted: true, taintCount: 1 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.equal(h.host.debugSession('s1').lastTaintCount, 1);
  // 过期：沿用旧信号但标 stale → 不重复触发 tainted_session（走冷却）。
  t += 6000;
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').signalsStale, true);
  assert.equal(h.host.status().lastDecision?.reason, 'cooldown');
  assert.notEqual(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  // tool 不匹配：带新 taintCount 的信号不被采用，不触发也不消耗计数。
  writeSignal(h.dataDir, { tool: 'page_type', at: t, ok: true, tainted: true, taintCount: 2 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.debugSession('s1').signalsStale, true);
  assert.notEqual(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.equal(h.host.debugSession('s1').lastTaintCount, 1);
  // 同样 taintCount=2 的匹配新信号到来 → 触发。
  writeSignal(h.dataDir, { tool: 'page_click', at: t, ok: true, tainted: true, taintCount: 2 });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.equal(h.host.status().lastDecision?.reason, 'trigger_tainted_session');
  assert.equal(h.host.debugSession('s1').lastTaintCount, 2);
});


// --- 17. dispose ----------------------------------------------------------

test('dispose：还原所有活动会话基线、清恢复文件并移除监听', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  h.emit('dispose');
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
  assert.equal(h.handlers['tools/execute']?.length ?? 0, 0);
  // 幂等
  h.host.dispose();
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low', 'high']);
});

// --- 18. DSH 事件派发期间 append 被拒绝时的延迟重试 --------------------------

test('session/event 回调内 select 抛错（DSH append 重入校验）时，turn/end 还原延后重试成功', async () => {
  const h = setup({ config: { ...ENABLED, downshiftAfterSteadySteps: 1, upshiftCooldownSteps: 1 } });
  const a = makeAgent('s1', { provider: 'test', model: 'm1', reasoningEffort: 'high' });
  const baseSelect = a.agent.model.select;
  let inDispatch = false;
  a.agent.model.select = (next: Record<string, unknown>) => {
    if (inDispatch) throw new Error('session.append rejected during event dispatch');
    baseSelect(next);
  };
  await h.runTool(a.agent, 'page_click', {}, okResult());
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort), ['low']);
  assert.ok(readJsonFile(join(h.dataDir, 'thinking-effort-active.json'))?.sessions?.s1, '覆盖存在时应记录 active');
  inDispatch = true;
  h.emit('session/event', { id: 's1' }, { type: 'turn/end', data: { turn: 1 } });
  inDispatch = false;
  // 同步还原失败不抛错；事件派发结束后的重试应写入基线并清 active。
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(a.selects.map((s) => s.reasoningEffort ?? 'default'), ['low', 'high']);
  assert.equal(a.current().reasoningEffort, 'high');
  assert.deepEqual(readJsonFile(join(h.dataDir, 'thinking-effort-active.json')), { sessions: {} });
});
