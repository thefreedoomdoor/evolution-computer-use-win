import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { DEFAULT_APPEARANCE } from '../src/appearance.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT_PATH = join(ROOT, 'plugin', 'lib', 'client.js');
const CLIENT_SOURCE = readFileSync(CLIENT_PATH, 'utf8');
const API = '/api/dsh-evolution-desktop-mode';
const STATUS_PAYLOAD = {
  ok: true,
  value: { diagnosis: { status: 'ready', summary: '子会话就绪', findings: [], guidance: [] } },
  running: true,
};

const STATUS_IDLE_PAYLOAD = {
  ok: true,
  value: { diagnosis: { status: 'ready', summary: '子会话就绪', findings: [], guidance: [] } },
  running: false,
};

type Json = any;
type Responder = (url: string, init: Json) => Promise<Json>;
type FetchCall = { url: string; init: Json };
type FakeAudioRecord = { src: string; volume: number; paused: boolean; playCount: number; pauseCount: number };
type FakeTimer = { fn: () => void; cleared: boolean };
type FakeStorage = { getItem: (key: string) => string | null; setItem: (key: string, value: string) => void };
type Component = (props: Json) => Json;
type HookSlot =
  | { kind: 'state'; value: Json }
  | { kind: 'ref'; ref: { current: Json } }
  | { kind: 'effect'; deps: Json[] | undefined; cleanup: (() => void) | undefined }
  | { kind: 'memo'; deps: Json[] | undefined; value: Json };

function jsonResponse(payload: Json): Promise<Json> {
  return Promise.resolve({ json: () => Promise.resolve(payload) });
}

function depsChanged(prev: Json[] | undefined, next: Json[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  return next.some((value, index) => !Object.is(value, prev[index]));
}

// 极简 React hooks 运行时：只实现 client.js 用到的 createElement / useState / useRef / useEffect。
function createReactRuntime() {
  class HookScope {
    hooks: HookSlot[] = [];
    index = 0;
    dirty = false;
    pendingEffects: Array<() => void> = [];
    component: Component;
    props: Json;

    constructor(component: Component, props: Json) {
      this.component = component;
      this.props = props;
    }

    render(): Json {
      this.index = 0;
      this.pendingEffects = [];
      return this.component(this.props);
    }

    runPendingEffects(): void {
      const pending = this.pendingEffects.splice(0);
      for (const effect of pending) effect();
    }
  }

  let activeScope: HookScope | null = null;

  function useState(initial: Json): [Json, (next: Json) => void] {
    const scope = activeScope;
    if (!scope) throw new Error('useState 只能在组件渲染期间调用');
    const index = scope.index++;
    let slot = scope.hooks[index];
    if (!slot) {
      slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
      scope.hooks[index] = slot;
    }
    if (slot.kind !== 'state') throw new Error('hook 顺序不一致（useState）');
    const stateSlot = slot;
    const setState = (next: Json) => {
      const value = typeof next === 'function' ? next(stateSlot.value) : next;
      if (!Object.is(value, stateSlot.value)) {
        stateSlot.value = value;
        scope.dirty = true;
      }
    };
    return [stateSlot.value, setState];
  }

  function useRef(initial: Json): { current: Json } {
    const scope = activeScope;
    if (!scope) throw new Error('useRef 只能在组件渲染期间调用');
    const index = scope.index++;
    let slot = scope.hooks[index];
    if (!slot) {
      slot = { kind: 'ref', ref: { current: initial } };
      scope.hooks[index] = slot;
    }
    if (slot.kind !== 'ref') throw new Error('hook 顺序不一致（useRef）');
    return slot.ref;
  }

  function useEffect(effect: () => void | (() => void), deps?: Json[]): void {
    const scope = activeScope;
    if (!scope) throw new Error('useEffect 只能在组件渲染期间调用');
    const index = scope.index++;
    const slot = scope.hooks[index];
    if (slot && slot.kind !== 'effect') throw new Error('hook 顺序不一致（useEffect）');
    if (slot && !depsChanged(slot.deps, deps)) return;
    scope.pendingEffects.push(() => {
      if (slot && typeof slot.cleanup === 'function') slot.cleanup();
      const cleanup = effect();
      scope.hooks[index] = { kind: 'effect', deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
    });
  }

  function useMemo(factory: () => Json, deps?: Json[]): Json {
    const scope = activeScope;
    if (!scope) throw new Error('useMemo 只能在组件渲染期间调用');
    const index = scope.index++;
    const slot = scope.hooks[index];
    if (slot && slot.kind !== 'memo') throw new Error('hook 顺序不一致（useMemo）');
    if (slot && !depsChanged(slot.deps, deps)) return slot.value;
    const value = factory();
    scope.hooks[index] = { kind: 'memo', deps, value };
    return value;
  }

  function useCallback(callback: Json, deps?: Json[]): Json {
    return useMemo(() => callback, deps);
  }

  function createElement(type: Json, props: Json, ...children: Json[]): Json {
    const merged: Json = { ...(props || {}) };
    if (children.length === 1) merged.children = children[0];
    else if (children.length > 1) merged.children = children;
    return { type, props: merged };
  }

  const react = { createElement, useState, useRef, useEffect, useMemo, useCallback };

  function renderOnce(component: Component, props: Json): Json {
    const scope = new HookScope(component, props);
    const previous = activeScope;
    activeScope = scope;
    try {
      return scope.render();
    } finally {
      activeScope = previous;
    }
  }

  function createRoot(component: Component, props: Json = {}) {
    const scope = new HookScope(component, props);
    let tree: Json = null;
    const render = () => {
      const previous = activeScope;
      activeScope = scope;
      try {
        tree = scope.render();
      } finally {
        activeScope = previous;
      }
      scope.runPendingEffects();
      return tree;
    };
    render();
    return {
      get tree() { return tree; },
      rerender() {
        scope.dirty = false;
        render();
      },
      setProps(next: Json) {
        scope.props = { ...scope.props, ...next };
        scope.dirty = true;
      },
      async settle(): Promise<void> {
        for (let i = 0; i < 20; i++) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (scope.dirty) {
            scope.dirty = false;
            render();
          } else if (i > 0) {
            return;
          }
        }
        throw new Error('组件状态没有稳定下来');
      },
      unmount(): void {
        for (const hook of scope.hooks) {
          if (hook && hook.kind === 'effect' && typeof hook.cleanup === 'function') hook.cleanup();
        }
      },
    };
  }

  // 展开 Card / CardTitle / ErrorLine 这类无 hooks 的展示组件，保留宿主元素。
  function expand(node: Json): Json {
    if (node === null || node === undefined || typeof node === 'boolean') return null;
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map((item) => expand(item));
    if (typeof node !== 'object' || !('type' in node)) return node;
    if (typeof node.type === 'function') {
      const out = renderOnce(node.type, node.props || {});
      return expand(out);
    }
    const props = node.props || {};
    const expandedProps = { ...props };
    if (props.children !== undefined) expandedProps.children = expand(props.children);
    return { type: node.type, props: expandedProps };
  }

  return { react, renderOnce, createRoot, expand };
}

function findComponent(node: Json, name: string, seen = new Set<Json>()): Json {
  if (node === null || typeof node !== 'object') return null;
  if (seen.has(node)) return null;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findComponent(item, name, seen);
      if (found) return found;
    }
    return null;
  }
  if (typeof node.type === 'function' && node.type.name === name) return node;
  if (node.props) {
    for (const value of Object.values(node.props)) {
      const found = findComponent(value, name, seen);
      if (found) return found;
    }
  }
  return null;
}

function textOf(node: Json): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map((item) => textOf(item)).join('');
  if (typeof node === 'object' && node.props) return textOf(node.props.children);
  return '';
}

function findAll(node: Json, predicate: (element: Json) => boolean, out: Json[] = []): Json[] {
  if (node === null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, predicate, out);
    return out;
  }
  if (predicate(node)) out.push(node);
  if (node.props && node.props.children !== undefined) findAll(node.props.children, predicate, out);
  return out;
}

function createClientHarness(options: { audios?: FakeAudioRecord[]; timers?: FakeTimer[]; storage?: FakeStorage; navigator?: Json; playFailures?: number } = {}) {
  const runtime = createReactRuntime();
  const calls: FetchCall[] = [];
  let playFailures = options.playFailures ?? 0;
  let respond: Responder = () => jsonResponse({ ok: false, message: 'unexpected fetch' });
  const loaded: Array<{ factory: (require: (name: string) => Json) => Json }> = [];
  const sandbox: Record<string, Json> = {
    window: {
      __ModuleLoader__: {
        load(config: Json) {
          loaded.push(config);
        },
      },
    },
    fetch: (url: string, init?: Json) => {
      const normalized = init === undefined ? null : init;
      calls.push({ url, init: normalized });
      return respond(url, normalized);
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  if (options.storage) sandbox.localStorage = options.storage;
  if (options.navigator) sandbox.navigator = options.navigator;
  if (options.timers) {
    const timers = options.timers;
    sandbox.setInterval = (fn: () => void) => {
      const timer: FakeTimer = { fn, cleared: false };
      timers.push(timer);
      return timer;
    };
    sandbox.clearInterval = (timer: FakeTimer) => {
      if (timer) timer.cleared = true;
    };
  }
  if (options.audios) {
    const audios = options.audios;
    sandbox.Audio = class {
      src: string;
      volume = 1;
      paused = true;
      playCount = 0;
      pauseCount = 0;
      constructor(src: string) {
        this.src = src;
        audios.push(this);
      }
      play(): Promise<void> {
        this.playCount += 1;
        if (playFailures > 0) {
          playFailures -= 1;
          return Promise.reject(new Error('play blocked'));
        }
        this.paused = false;
        return Promise.resolve();
      }
      pause(): void {
        this.pauseCount += 1;
        this.paused = true;
      }
    };
  }
  runInNewContext(CLIENT_SOURCE, sandbox, { filename: CLIENT_PATH });
  assert.equal(loaded.length, 1, 'client.js 应只向 __ModuleLoader__ 注册一个模块');
  const exports = loaded[0].factory((name: string) => {
    if (name === 'react') return runtime.react;
    throw new Error('意外的 require：' + name);
  });
  const element = findComponent(runtime.renderOnce(exports.DesktopModeControl as Component, {}), 'SessionPanel');
  assert.ok(element, 'DesktopModeControl 的渲染树里应能找到 SessionPanel');
  const SessionPanel = element.type as Component;
  return {
    runtime,
    exports,
    calls,
    setResponder(next: Responder) { respond = next; },
    mount(props: Json = {}): Json { return runtime.createRoot(SessionPanel, props); },
    mountNamed(name: string, props: Json = {}): Json {
      const component = (exports as Json)[name] as Component;
      assert.equal(typeof component, 'function', name + ' 应是导出的组件');
      return runtime.createRoot(component, props);
    },
    view(root: Json): Json { return runtime.expand(root.tree); },
  };
}

// 模拟浏览器 Web Locks：同名锁的 callback 按调用顺序串行执行。
function createFakeLocks(): { request: (name: string, callback: () => Promise<Json>) => Promise<Json>; calls: number } {
  const chains = new Map<string, Promise<unknown>>();
  const locks = {
    calls: 0,
    request(name: string, callback: () => Promise<Json>) {
      locks.calls += 1;
      const previous = chains.get(name) || Promise.resolve();
      const run = previous.then(() => callback());
      chains.set(name, run.then(() => undefined, () => undefined));
      return run;
    },
  };
  return locks;
}

type Harness = ReturnType<typeof createClientHarness>;

function startSoundWatcher(harness: Harness): () => void {
  const cleanups: Array<() => void> = [];
  harness.exports.apply({
    effect(fn: () => (() => void) | void) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
    },
    slots: {
      inject() {},
      register() { return () => {}; },
    },
  });
  assert.equal(cleanups.length, 1, 'apply 应通过 ctx.effect 启动一个提示音监听');
  return () => { for (const cleanup of cleanups) cleanup(); };
}

async function flushImmediate(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

function buttonByText(harness: Harness, root: Json, label: string): Json {
  const matches = findAll(harness.view(root), (el) => el.type === 'button' && textOf(el) === label);
  assert.equal(matches.length, 1, '应恰好有一个按钮「' + label + '」');
  return matches[0];
}

function selectFps(harness: Harness, root: Json, value: number): void {
  const selects = findAll(harness.view(root), (el) => el.type === 'select');
  assert.equal(selects.length, 1, '应恰好有一个预览帧率下拉框');
  selects[0].props.onChange({ target: { value: String(value) } });
}

function clickButton(harness: Harness, root: Json, label: string): void {
  const button = buttonByText(harness, root, label);
  button.props.onClick({ stopPropagation() {}, preventDefault() {} });
}

function textsByRole(harness: Harness, root: Json, role: string): string[] {
  return findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === role).map((el) => textOf(el));
}

function previewCalls(calls: FetchCall[]): FetchCall[] {
  return calls.filter((call) => call.url === API + '/session/preview');
}

function callsTo(harness: Harness, url: string): FetchCall[] {
  return harness.calls.filter((call) => call.url === url);
}

function postsTo(harness: Harness, url: string): FetchCall[] {
  return harness.calls.filter((call) => call.url === url && call.init && call.init.method === 'POST');
}

function bodyOf(call: FetchCall): Json {
  return JSON.parse(String(call.init.body));
}

function buttonsContaining(harness: Harness, root: Json, text: string): Json[] {
  return findAll(harness.view(root), (el) => el.type === 'button' && textOf(el).includes(text));
}

function statusWithExtras(overrides: Json = {}): Json {
  return {
    ok: true,
    checkedAt: '2026-12-30T12:00:00.000Z',
    browser: { ready: true, version: '159.0.8154.112', detail: 'ok' },
    browserInstall: { state: 'idle', kind: '', startedAt: null, finishedAt: null, message: '', output: '' },
    autoInstall: true,
    checks: [],
    canInstallBrowser: true,
    canInstallHeaded: true,
    browserSource: { source: 'bundled', systemFallback: false, bridge: { port: 9222, tabId: '' }, bridgeConsent: null },
    proceduresDrafts: 0,
    handoff: null,
    conflicts: [],
    ...overrides,
  };
}

// --- 思考强度面板（v0.9）测试辅助 -------------------------------------------

const THINKING_TRIGGER_IDS = [
  'l3_foreground',
  'procedure_repair',
  'last_step_failed',
  'stagnant_screen',
  'outward_action',
  'tainted_session',
  'handoff_resume',
  'pixel_guess',
];

function thinkingConfig(overrides: Json = {}): Json {
  return {
    allowedEfforts: [],
    allowUnsupportedEfforts: false,
    autoSwitch: true,
    fastEffort: null,
    elevatedEffort: null,
    downshiftAfterSteadySteps: 2,
    upshiftCooldownSteps: 3,
    maxOtherLaneDeltaTokens: 60000,
    triggers: {
      l3_foreground: true,
      procedure_repair: true,
      last_step_failed: true,
      stagnant_screen: true,
      outward_action: true,
      tainted_session: true,
      handoff_resume: true,
      pixel_guess: true,
    },
    allowSubagentOverride: true,
    ...overrides,
  };
}

function thinkingModel(overrides: Json = {}): Json {
  return {
    provider: 'deepseek',
    model: 'deepseek-chat',
    efforts: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
    defaultEffort: 'high',
    currentEffort: 'high',
    ...overrides,
  };
}

type ThinkingBackendOptions = {
  config?: Json;
  model?: Json | null;
  presets?: Json;
  tiers?: Json;
  lastDecision?: Json | null;
  fallbackReason?: string | null;
  hostSupported?: boolean;
  activeModelSupportsEffort?: boolean | null;
  lane?: string;
};

function createThinkingBackend(options: ThinkingBackendOptions = {}) {
  let config = thinkingConfig(options.config || {});
  let model: Json | null = options.model === undefined ? thinkingModel() : options.model;
  let lastDecision: Json | null = options.lastDecision === undefined ? null : options.lastDecision;
  const hostSupported = options.hostSupported === undefined ? true : options.hostSupported;
  const activeModelSupportsEffort = options.activeModelSupportsEffort === undefined ? true : options.activeModelSupportsEffort;
  const fallbackReason = options.fallbackReason === undefined ? null : options.fallbackReason;
  const posts: Json[] = [];
  let nextPostError: string | null = null;
  const buildStatus = () => ({
    allowedEfforts: config.allowedEfforts,
    effectiveEfforts: config.allowedEfforts,
    allowUnsupportedEfforts: config.allowUnsupportedEfforts,
    autoSwitch: config.autoSwitch,
    fastEffort: config.fastEffort,
    elevatedEffort: config.elevatedEffort,
    hysteresis: {
      downshiftAfterSteadySteps: config.downshiftAfterSteadySteps,
      upshiftCooldownSteps: config.upshiftCooldownSteps,
      maxOtherLaneDeltaTokens: config.maxOtherLaneDeltaTokens,
    },
    triggers: config.triggers,
    lane: options.lane || (config.allowedEfforts.length === 0 ? 'follow-host' : config.allowedEfforts.length === 1 ? 'single' : config.allowedEfforts.length === 2 ? 'dual' : 'multi'),
    hostSupported,
    activeModelSupportsEffort,
    fallbackReason,
    activeModel: model,
    lastDecision,
    configSource: 'file',
  });
  const responder: Responder = (url, init) => {
    if (url === API + '/thinking-effort' && (!init || init.method !== 'POST')) {
      const payload: Json = {
        ok: true,
        value: config,
        status: buildStatus(),
        model,
        effectiveEfforts: config.allowedEfforts,
        roles: { fastEffort: config.fastEffort, elevatedEffort: config.elevatedEffort },
        ladder: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      };
      if (options.presets !== undefined) payload.presets = options.presets;
      if (options.tiers !== undefined) payload.tiers = options.tiers;
      return jsonResponse(payload);
    }
    if (url === API + '/thinking-effort' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      posts.push(body);
      if (nextPostError) {
        const message = nextPostError;
        nextPostError = null;
        return jsonResponse({ ok: false, message });
      }
      config = thinkingConfig(body.thinkingEffort);
      return jsonResponse({ ok: true, value: config, status: buildStatus(), message: '已保存思考强度设置。' });
    }
    if (url === API + '/plugin-status') {
      return jsonResponse({ ok: true, value: statusWithExtras({ thinkingEffort: buildStatus() }) });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  };
  return {
    responder,
    posts,
    get config() { return config; },
    setModel(next: Json | null) { model = next; },
    setLastDecision(next: Json | null) { lastDecision = next; },
    failNextPost(message: string) { nextPostError = message; },
  };
}

function mountThinking(backend: ReturnType<typeof createThinkingBackend>, options: { timers?: FakeTimer[] } = {}) {
  const harness = createClientHarness({ timers: options.timers || [] });
  harness.setResponder(backend.responder);
  const root = harness.mountNamed('ThinkingEffortPanel', {});
  return { harness, root };
}

function clickEl(el: Json): void {
  el.props.onClick({ preventDefault() {}, stopPropagation() {} });
}

function checkboxByLabel(harness: Harness, root: Json, label: string): Json {
  const labels = findAll(harness.view(root), (el) => el.type === 'label' && textOf(el).includes(label));
  assert.equal(labels.length, 1, '应恰好有一个复选框「' + label + '」');
  const inputs = findAll(labels[0], (el) => el.type === 'input' && el.props.type === 'checkbox');
  assert.equal(inputs.length, 1, '复选框「' + label + '」应恰有一个 input');
  return inputs[0];
}

function tierCard(harness: Harness, root: Json, id: string): Json {
  const cards = findAll(harness.view(root), (el) => el.type === 'button' && el.props['data-tier'] === id);
  assert.equal(cards.length, 1, '应恰好有一张档位卡 ' + id);
  return cards[0];
}

function tierIds(harness: Harness, root: Json): string[] {
  return findAll(harness.view(root), (el) => el.type === 'button' && typeof el.props['data-tier'] === 'string').map((el) => String(el.props['data-tier']));
}

function tierBadge(harness: Harness, root: Json, id: string): string {
  const card = tierCard(harness, root, id);
  const badge = findAll(card, (el) => Boolean(el.props) && el.props['data-tier-badge'] === id);
  assert.equal(badge.length, 1, '档位卡 ' + id + ' 应恰有一个角色角标');
  return textOf(badge[0]);
}

function triggerChip(harness: Harness, root: Json, id: string): Json {
  const chips = findAll(harness.view(root), (el) => el.type === 'button' && el.props['data-trigger'] === id);
  assert.equal(chips.length, 1, '应恰好有一个触发器芯片 ' + id);
  return chips[0];
}

function rolePill(harness: Harness, root: Json, role: '快档' | '高档', id: string): Json {
  const pills = findAll(harness.view(root), (el) => el.type === 'button' && el.props['aria-label'] === role + ' ' + id);
  assert.equal(pills.length, 1, '应恰好有一个角色 pill「' + role + ' ' + id + '」');
  return pills[0];
}

function sliderByLabel(harness: Harness, root: Json, label: string): Json {
  const sliders = findAll(harness.view(root), (el) => el.type === 'input' && el.props.type === 'range' && el.props['aria-label'] === label);
  assert.equal(sliders.length, 1, '应恰好有一个滑块「' + label + '」');
  return sliders[0];
}

function collectStyleColors(harness: Harness, root: Json): Array<{ path: string; color: string }> {
  const out: Array<{ path: string; color: string }> = [];
  const nodes = findAll(harness.view(root), () => true);
  nodes.forEach((node, index) => {
    const style = node.props && node.props.style;
    if (!style || typeof style !== 'object') return;
    for (const key of ['color', 'backgroundColor', 'borderColor']) {
      const value = style[key];
      if (typeof value === 'string' && value && value !== 'inherit') {
        out.push({ path: (node.type || 'node') + '#' + index + '.' + key, color: value });
      }
    }
  });
  return out;
}

test('帧率为 0 时点「打开预览」只提示、不发 /session/preview 请求', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/session/status']);

  selectFps(harness, root, 0);
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();

  assert.equal(previewCalls(harness.calls).length, 0);
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/session/status']);
  assert.deepEqual(textsByRole(harness, root, 'status'), ['当前帧率为 0（不预览），请先选择 30/60/120 fps']);
  assert.deepEqual(textsByRole(harness, root, 'alert'), []);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
  assert.equal(findAll(harness.view(root), (el) => el.type === 'button' && textOf(el) === '关闭预览').length, 0);
});

test('预览帧率与共享下拉的选项都显式带主题背景和文字色，不再白底白字', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  const previewOptions = findAll(harness.view(root), (el) => el.type === 'option');
  assert.deepEqual(previewOptions.map((option) => option.props.value), ['0', '30', '60', '120']);
  for (const option of previewOptions) {
    assert.equal(option.props.style.backgroundColor, 'var(--dsw-alias-bg-layer-2, #2c2c2e)');
    assert.equal(option.props.style.color, 'var(--dsw-alias-label-primary, #f9fafb)');
  }

  const SelectField = harness.exports.SelectField as Component;
  assert.equal(typeof SelectField, 'function', 'client.js 应导出共享 SelectField 供测试');
  const sharedTree = harness.runtime.expand(harness.runtime.renderOnce(SelectField, {
    label: '电脑操作模式',
    value: 'background',
    options: [
      { value: 'off', label: '关闭' },
      { value: 'background', label: '后台' },
      { value: 'session', label: '子会话' },
      { value: 'foreground', label: '前台' },
    ],
  }));
  const sharedSelect = findAll(sharedTree, (el) => el.type === 'select');
  assert.equal(sharedSelect.length, 1, '共享 SelectField 应渲染一个下拉框');
  const sharedOptions = findAll(sharedSelect[0], (el) => el.type === 'option');
  assert.deepEqual(sharedOptions.map((option) => option.props.value), ['off', 'background', 'session', 'foreground']);
  for (const option of sharedOptions) {
    assert.equal(option.props.style.backgroundColor, 'var(--dsw-alias-bg-layer-2, #2c2c2e)');
    assert.equal(option.props.style.color, 'var(--dsw-alias-label-primary, #f9fafb)');
  }
});

test('帧率为 30 时点「打开预览」正常发请求并同步按钮与提示', async () => {
  const harness = createClientHarness();
  const bodies: Json[] = [];
  harness.setResponder((url, init) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    if (url === API + '/session/preview') {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return jsonResponse({ ok: true, value: { visible: body.visible } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();

  selectFps(harness, root, 30);
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();

  const opened = previewCalls(harness.calls);
  assert.equal(opened.length, 1);
  assert.equal(opened[0].url, API + '/session/preview');
  assert.equal(opened[0].init.method, 'POST');
  assert.equal(opened[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(bodies, [{ visible: true, fps: 30 }]);
  assert.deepEqual(textsByRole(harness, root, 'status'), ['已打开子会话预览（30 fps）。']);
  assert.deepEqual(textsByRole(harness, root, 'alert'), []);
  assert.equal(buttonByText(harness, root, '关闭预览').type, 'button');

  clickButton(harness, root, '关闭预览');
  await root.settle();
  assert.deepEqual(bodies, [{ visible: true, fps: 30 }, { visible: false, fps: 30 }]);
  assert.deepEqual(textsByRole(harness, root, 'status'), ['已关闭子会话预览。']);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
});

test('预览收到 not-running 时复位为「打开预览」并保留错误提示', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    if (url === API + '/session/preview') return jsonResponse({ ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();

  assert.equal(previewCalls(harness.calls).length, 1);
  assert.deepEqual(textsByRole(harness, root, 'alert'), ['当前没有正在运行的子会话。']);
  assert.deepEqual(textsByRole(harness, root, 'status'), []);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
  assert.equal(findAll(harness.view(root), (el) => el.type === 'button' && textOf(el) === '关闭预览').length, 0);
});

test('预览已打开后点「关闭预览」收到 not-running 也不卡在「关闭预览」', async () => {
  const harness = createClientHarness();
  let previewCount = 0;
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    if (url === API + '/session/preview') {
      previewCount += 1;
      if (previewCount === 1) return jsonResponse({ ok: true, value: { visible: true } });
      return jsonResponse({ ok: false, status: 'not-running', message: '当前没有正在运行的子会话。' });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  selectFps(harness, root, 30);
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();
  assert.equal(buttonByText(harness, root, '关闭预览').type, 'button');

  clickButton(harness, root, '关闭预览');
  await root.settle();
  assert.deepEqual(textsByRole(harness, root, 'alert'), ['当前没有正在运行的子会话。']);
  assert.deepEqual(textsByRole(harness, root, 'status'), []);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
});

test('not-running 缺少 message 时回退到通用错误文案', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    if (url === API + '/session/preview') return jsonResponse({ ok: false, status: 'not-running' });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();

  assert.deepEqual(textsByRole(harness, root, 'alert'), ['切换子会话预览失败']);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
});

test('预览请求网络失败时保留错误提示且按钮不变成「关闭预览」', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    if (url === API + '/session/preview') return Promise.reject(new Error('offline'));
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();

  assert.deepEqual(textsByRole(harness, root, 'alert'), ['切换子会话预览失败：本机接口没有响应']);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
});

test('没有运行中的子会话时点「打开预览」先弹确认框，点「否」只关闭消息框、不发请求', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_IDLE_PAYLOAD);
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();

  const dialogs = findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog');
  assert.equal(dialogs.length, 1, '应弹出无运行中子会话的确认框');
  assert.equal(textOf(dialogs[0].props.children[0]), '当前没有运行中的子会话，是否要打开新预览会话？');
  assert.equal(previewCalls(harness.calls).length, 0, '未确认前不能发 /session/preview 请求');
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/session/status']);

  clickButton(harness, root, '否');
  await root.settle();
  assert.equal(findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog').length, 0);
  assert.equal(previewCalls(harness.calls).length, 0);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
});

test('没有运行中的子会话时确认「是」才请求预览，之后关闭预览会通知服务端关闭预览会话', async () => {
  const harness = createClientHarness();
  const bodies: Json[] = [];
  harness.setResponder((url, init) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_IDLE_PAYLOAD);
    if (url === API + '/session/preview') {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return jsonResponse({ ok: true, value: { visible: body.visible, running: body.visible } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();
  clickButton(harness, root, '是');
  await root.settle();

  assert.deepEqual(bodies, [{ visible: true, fps: 60 }]);
  assert.equal(findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog').length, 0);
  assert.equal(buttonByText(harness, root, '关闭预览').type, 'button');
  assert.deepEqual(textsByRole(harness, root, 'status'), ['已打开子会话预览（60 fps）。']);

  clickButton(harness, root, '关闭预览');
  await root.settle();
  assert.deepEqual(bodies, [{ visible: true, fps: 60 }, { visible: false, fps: 60 }]);
  assert.equal(buttonByText(harness, root, '打开预览').type, 'button');
  assert.deepEqual(textsByRole(harness, root, 'status'), ['已关闭子会话预览。']);
});

test('从后台切到子会话模式时重新查询状态，预览不再误弹确认框', async () => {
  const harness = createClientHarness();
  let statusCount = 0;
  const bodies: Json[] = [];
  harness.setResponder((url, init) => {
    if (url === API + '/session/status') {
      statusCount += 1;
      return jsonResponse(statusCount === 1 ? STATUS_IDLE_PAYLOAD : STATUS_PAYLOAD);
    }
    if (url === API + '/session/preview') {
      const body = JSON.parse(init.body);
      bodies.push(body);
      return jsonResponse({ ok: true, value: { visible: body.visible } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount({ mode: 'background' });
  await root.settle();
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/session/status']);

  root.setProps({ mode: 'session' });
  await root.settle();
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/session/status', API + '/session/status']);

  clickButton(harness, root, '打开预览');
  await root.settle();
  assert.equal(findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog').length, 0);
  assert.deepEqual(bodies, [{ visible: true, fps: 60 }]);
  assert.equal(buttonByText(harness, root, '关闭预览').type, 'button');
});

test('切到子会话模式后仍没有运行中的子会话时，打开预览仍先弹确认框', async () => {
  const harness = createClientHarness();
  let statusCount = 0;
  harness.setResponder((url) => {
    if (url === API + '/session/status') {
      statusCount += 1;
      return jsonResponse(STATUS_IDLE_PAYLOAD);
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount({ mode: 'background' });
  await root.settle();
  root.setProps({ mode: 'session' });
  await root.settle();
  assert.equal(statusCount, 2);

  clickButton(harness, root, '打开预览');
  await root.settle();
  const dialogs = findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog');
  assert.equal(dialogs.length, 1);
  assert.equal(previewCalls(harness.calls).length, 0);
});

test('首次环境检查还在进行时「打开预览」禁用、不弹确认框，检查到运行中后可直接打开预览', async () => {
  const harness = createClientHarness();
  let releaseStatus: (payload: Json) => void = () => {};
  const gate = new Promise<Json>((resolve) => { releaseStatus = resolve; });
  harness.setResponder((url) => {
    if (url === API + '/session/status') return gate.then((payload) => ({ json: () => Promise.resolve(payload) }));
    if (url === API + '/session/preview') return jsonResponse({ ok: true, value: { visible: true, running: true } });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();

  const pending = buttonByText(harness, root, '打开预览');
  assert.equal(pending.props.disabled, true);
  pending.props.onClick({ stopPropagation() {}, preventDefault() {} });
  await root.settle();
  assert.equal(findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog').length, 0);
  assert.equal(previewCalls(harness.calls).length, 0);
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/session/status']);

  releaseStatus(STATUS_PAYLOAD);
  await root.settle();
  assert.equal(buttonByText(harness, root, '打开预览').props.disabled, false);
  clickButton(harness, root, '打开预览');
  await root.settle();
  assert.equal(previewCalls(harness.calls).length, 1);
  assert.deepEqual(JSON.parse(previewCalls(harness.calls)[0].init.body), { visible: true, fps: 60 });
  assert.equal(buttonByText(harness, root, '关闭预览').type, 'button');
});

test('确认框弹出后才查清有运行中的子会话：自动收起确认框并直接打开预览', async () => {
  const harness = createClientHarness();
  let statusCount = 0;
  harness.setResponder((url) => {
    if (url === API + '/session/status') {
      statusCount += 1;
      return jsonResponse(statusCount === 1 ? STATUS_IDLE_PAYLOAD : STATUS_PAYLOAD);
    }
    if (url === API + '/session/preview') return jsonResponse({ ok: true, value: { visible: true, running: true } });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();
  clickButton(harness, root, '打开预览');
  await root.settle();
  assert.equal(findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog').length, 1);
  assert.equal(previewCalls(harness.calls).length, 0);

  clickButton(harness, root, '检查环境');
  await root.settle();
  assert.equal(statusCount, 2);
  assert.equal(findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alertdialog').length, 0);
  assert.equal(previewCalls(harness.calls).length, 1);
  assert.equal(buttonByText(harness, root, '关闭预览').type, 'button');
});

test('预览请求进行中禁用按钮并显示「正在打开…」，重复点击不会重复发请求', async () => {
  const harness = createClientHarness();
  let releasePreview: (payload: Json) => void = () => {};
  const gate = new Promise<Json>((resolve) => { releasePreview = resolve; });
  harness.setResponder((url) => {
    if (url === API + '/session/status') return jsonResponse(STATUS_PAYLOAD);
    if (url === API + '/session/preview') return gate.then((payload) => jsonResponse(payload));
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mount();
  await root.settle();

  clickButton(harness, root, '打开预览');
  await root.settle();
  const busyBtn = buttonByText(harness, root, '正在打开…');
  assert.equal(busyBtn.props.disabled, true);
  assert.deepEqual(textsByRole(harness, root, 'status'), ['正在打开子会话预览…']);
  busyBtn.props.onClick({ stopPropagation() {}, preventDefault() {} });
  await root.settle();
  assert.equal(previewCalls(harness.calls).length, 1);

  releasePreview({ ok: true, value: { visible: true, running: true } });
  await root.settle();
  assert.equal(buttonByText(harness, root, '关闭预览').props.disabled, false);
  assert.deepEqual(textsByRole(harness, root, 'status'), ['已打开子会话预览（60 fps）。']);
});

test('提示音监听：首次拉取只建立基线，不重放已有 cue，之后只播新 cue', async () => {
  const audios: FakeAudioRecord[] = [];
  const timers: FakeTimer[] = [];
  const harness = createClientHarness({ audios, timers });
  let cue: Json = { id: 7 };
  harness.setResponder((url) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true, volume: 0.5 }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const stop = startSoundWatcher(harness);
  await flushImmediate();
  assert.equal(timers.length, 1);
  assert.deepEqual(harness.calls.map((call) => call.url), [API + '/foreground-sound']);
  assert.equal(audios.length, 0, '首次拉取只取基线，不能重放当前宿主进程里的旧 cue');

  // 首次基线记下 cue.id；同一 cue 再被返回（或页面保留旧 lastId）不能重播。
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls[1].url, API + '/foreground-sound?since=7');
  assert.equal(audios.length, 0);

  cue = { id: 8 };
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls[2].url, API + '/foreground-sound?since=7');
  assert.equal(audios.length, 1);
  assert.ok(audios[0].src.startsWith(API + '/foreground-sound/audio?t='), audios[0].src);
  assert.equal(audios[0].volume, 0.5);
  assert.equal(audios[0].playCount, 1);

  // 同一个新 cue 被再次返回时不重复播放。
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls[3].url, API + '/foreground-sound?since=8');
  assert.equal(audios.length, 1);

  stop();
  assert.equal(timers[0].cleared, true);
  assert.equal(audios[0].paused, true);
  const callsBefore = harness.calls.length;
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls.length, callsBefore, '停止后定时器回调不应再拉取');
});

test('提示音监听：首次没有 cue 时基线为 0，之后出现的新 cue 正常播放', async () => {
  const audios: FakeAudioRecord[] = [];
  const timers: FakeTimer[] = [];
  const harness = createClientHarness({ audios, timers });
  let cue: Json = null;
  harness.setResponder((url) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const stop = startSoundWatcher(harness);
  await flushImmediate();
  assert.equal(audios.length, 0);

  cue = { id: 1 };
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls[1].url, API + '/foreground-sound?since=0');
  assert.equal(audios.length, 1);
  assert.equal(audios[0].volume, 0.8);
  assert.equal(audios[0].playCount, 1);
  stop();
});

test('提示音监听：多标签页共享 localStorage 时同一个 cue 只播放一次，同 id 的新 cue 不被旧 ack 吞掉', async () => {
  const audios: FakeAudioRecord[] = [];
  const timersA: FakeTimer[] = [];
  const timersB: FakeTimer[] = [];
  const timersC: FakeTimer[] = [];
  const stored = new Map<string, string>();
  const storage: FakeStorage = {
    getItem(key) { return stored.has(key) ? stored.get(key)! : null; },
    setItem(key, value) { stored.set(key, value); },
  };
  let cue: Json = { id: 1, at: '2026-12-20T00:00:01.000Z' };
  const responder = (url: string) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  };
  const tabA = createClientHarness({ audios, timers: timersA, storage });
  const tabB = createClientHarness({ audios, timers: timersB, storage });
  const tabC = createClientHarness({ audios, timers: timersC, storage });
  tabA.setResponder(responder);
  tabB.setResponder(responder);
  tabC.setResponder(responder);
  const stopA = startSoundWatcher(tabA);
  const stopB = startSoundWatcher(tabB);
  const stopC = startSoundWatcher(tabC);
  await flushImmediate();
  assert.equal(audios.length, 0, '基线不播旧 cue');

  cue = { id: 2, at: '2026-12-20T00:00:02.000Z' };
  timersA[0].fn();
  await flushImmediate();
  assert.equal(audios.length, 1, '第一个看到 cue 的标签页播放');

  timersB[0].fn();
  await flushImmediate();
  assert.equal(audios.length, 1, '另一个标签页看到同一个 cue 不应重复播放');
  assert.equal(audios[0].playCount, 1);

  // 服务端序号文件丢失、id 从 1 重新开始时，新 cue 的 at 不同，不能被上一个同 id cue 的 ack 吞掉。
  cue = { id: 2, at: '2026-12-20T00:00:03.000Z' };
  timersC[0].fn();
  await flushImmediate();
  assert.equal(audios.length, 2, '同 id 但 at 不同的新 cue 应正常播放');
  stopA();
  stopB();
  stopC();
});

test('提示音监听：play 失败不消耗 ack，下一次轮询重试并最终播放，成功后写入 done', async () => {
  const audios: FakeAudioRecord[] = [];
  const timers: FakeTimer[] = [];
  const stored = new Map<string, string>();
  const storage: FakeStorage = {
    getItem(key) { return stored.has(key) ? stored.get(key)! : null; },
    setItem(key, value) { stored.set(key, value); },
  };
  const harness = createClientHarness({ audios, timers, storage, playFailures: 1 });
  let cue: Json = null;
  harness.setResponder((url) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const stop = startSoundWatcher(harness);
  await flushImmediate(8);
  cue = { id: 5, at: '2026-12-21T00:00:05.000Z' };
  timers[0].fn();
  await flushImmediate(8);
  assert.equal(audios.length, 1);
  assert.equal(audios[0].playCount, 1);
  const afterFailure = JSON.parse(stored.get('evolution-computer-use:foreground-sound-ack') || '{}');
  assert.notEqual(afterFailure.state, 'done', '播放失败不能写 done ack');
  assert.notEqual(afterFailure.cue, '5|2026-12-21T00:00:05.000Z');

  // 服务端因为 since 没推进，仍会返回同一个 cue；下一次轮询重试。
  timers[0].fn();
  await flushImmediate(8);
  assert.equal(harness.calls[2].url, API + '/foreground-sound?since=0', '失败后不推进 since');
  assert.equal(audios.length, 2);
  assert.equal(audios[1].playCount, 1);
  const afterSuccess = JSON.parse(stored.get('evolution-computer-use:foreground-sound-ack') || '{}');
  assert.equal(afterSuccess.state, 'done');
  assert.equal(afterSuccess.cue, '5|2026-12-21T00:00:05.000Z');

  // 成功后同一个 cue 再次返回不重播，since 推进到 5。
  timers[0].fn();
  await flushImmediate(8);
  assert.equal(harness.calls[3].url, API + '/foreground-sound?since=5');
  assert.equal(audios.length, 2);
  stop();
});

test('提示音监听：已打开页面 lastId 较大时仍接受服务端回退序号的新 cue', async () => {
  const audios: FakeAudioRecord[] = [];
  const timers: FakeTimer[] = [];
  const harness = createClientHarness({ audios, timers });
  let cue: Json = { id: 10, at: '2026-12-21T00:00:01.000Z' };
  harness.setResponder((url) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const stop = startSoundWatcher(harness);
  await flushImmediate(8);
  assert.equal(audios.length, 0, '首次只建立 lastId=10 的基线');

  // 服务端序号文件丢失后重新发号：新 cue 的 id=2 小于页面保留的 lastId=10。
  cue = { id: 2, at: '2026-12-21T00:00:02.000Z' };
  timers[0].fn();
  await flushImmediate(8);
  assert.equal(harness.calls[1].url, API + '/foreground-sound?since=10');
  assert.equal(audios.length, 1, 'id 小于 lastId 的回退 cue 也必须播放');
  assert.equal(audios[0].playCount, 1);

  // 同一个回退 cue 再次返回不重播；基线对齐到 2。
  timers[0].fn();
  await flushImmediate(8);
  assert.equal(harness.calls[2].url, API + '/foreground-sound?since=2');
  assert.equal(audios.length, 1);

  cue = { id: 3, at: '2026-12-21T00:00:03.000Z' };
  timers[0].fn();
  await flushImmediate(8);
  assert.equal(audios.length, 2);
  stop();
});

test('提示音监听：多标签页用 navigator.locks 串行化 ack，同时看到同一个 cue 只播放一次', async () => {
  const audiosA: FakeAudioRecord[] = [];
  const audiosB: FakeAudioRecord[] = [];
  const timersA: FakeTimer[] = [];
  const timersB: FakeTimer[] = [];
  const stored = new Map<string, string>();
  const storage: FakeStorage = {
    getItem(key) { return stored.has(key) ? stored.get(key)! : null; },
    setItem(key, value) { stored.set(key, value); },
  };
  const locks = createFakeLocks();
  const navigator = { locks };
  const tabA = createClientHarness({ audios: audiosA, timers: timersA, storage, navigator });
  const tabB = createClientHarness({ audios: audiosB, timers: timersB, storage, navigator });
  let cue: Json = { id: 1, at: '2026-12-21T00:00:01.000Z' };
  const responder = (url: string) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  };
  tabA.setResponder(responder);
  tabB.setResponder(responder);
  const stopA = startSoundWatcher(tabA);
  const stopB = startSoundWatcher(tabB);
  await flushImmediate(8);

  cue = { id: 2, at: '2026-12-21T00:00:02.000Z' };
  timersA[0].fn();
  timersB[0].fn();
  await flushImmediate(12);
  assert.equal(audiosA.length + audiosB.length, 1, 'Web Locks 下两个标签同时只播一次');
  assert.ok(locks.calls >= 2, '应通过 navigator.locks 串行化 get+set');
  const ack = JSON.parse(stored.get('evolution-computer-use:foreground-sound-ack') || '{}');
  assert.equal(ack.state, 'done');
  assert.equal(ack.cue, '2|2026-12-21T00:00:02.000Z');
  stopA();
  stopB();
});

test('提示音监听：一个标签页 play 失败释放占位，另一个标签页下一次轮询能补播', async () => {
  const audiosA: FakeAudioRecord[] = [];
  const audiosB: FakeAudioRecord[] = [];
  const timersA: FakeTimer[] = [];
  const timersB: FakeTimer[] = [];
  const stored = new Map<string, string>();
  const storage: FakeStorage = {
    getItem(key) { return stored.has(key) ? stored.get(key)! : null; },
    setItem(key, value) { stored.set(key, value); },
  };
  const locks = createFakeLocks();
  const navigator = { locks };
  const tabA = createClientHarness({ audios: audiosA, timers: timersA, storage, navigator, playFailures: 1 });
  const tabB = createClientHarness({ audios: audiosB, timers: timersB, storage, navigator });
  let cue: Json = { id: 1, at: '2026-12-21T00:00:01.000Z' };
  const responder = (url: string) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled: true }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  };
  tabA.setResponder(responder);
  tabB.setResponder(responder);
  const stopA = startSoundWatcher(tabA);
  const stopB = startSoundWatcher(tabB);
  await flushImmediate(8);

  cue = { id: 2, at: '2026-12-21T00:00:02.000Z' };
  timersA[0].fn();
  await flushImmediate(10);
  assert.equal(audiosA.length, 1);
  assert.equal(audiosA[0].playCount, 1);

  timersB[0].fn();
  await flushImmediate(10);
  assert.equal(audiosB.length, 1, 'A 播放失败后 B 应能补播同一个 cue');
  assert.equal(audiosB[0].playCount, 1);
  const ack = JSON.parse(stored.get('evolution-computer-use:foreground-sound-ack') || '{}');
  assert.equal(ack.state, 'done');

  // A 下一次轮询看到 done，只对齐基线，不再播放。
  timersA[0].fn();
  await flushImmediate(10);
  assert.equal(audiosA.length, 1);
  timersA[0].fn();
  await flushImmediate(8);
  assert.equal(tabA.calls[tabA.calls.length - 1].url, API + '/foreground-sound?since=2');
  assert.equal(audiosA.length, 1);
  stopA();
  stopB();
});

test('提示音监听：静音时只推进基线不播放，重新开启后只播更新的 cue', async () => {
  const audios: FakeAudioRecord[] = [];
  const timers: FakeTimer[] = [];
  const harness = createClientHarness({ audios, timers });
  let enabled = true;
  let volume = 0.25;
  let cue: Json = { id: 3 };
  harness.setResponder((url) => {
    if (url.startsWith(API + '/foreground-sound')) {
      return jsonResponse({ ok: true, value: { settings: { enabled, volume }, cue } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const stop = startSoundWatcher(harness);
  await flushImmediate();
  assert.equal(audios.length, 0);

  enabled = false;
  cue = { id: 4 };
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls[1].url, API + '/foreground-sound?since=3');
  assert.equal(audios.length, 0, 'enabled=false 时不能播放');

  enabled = true;
  cue = { id: 5 };
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls[2].url, API + '/foreground-sound?since=4');
  assert.equal(audios.length, 1);
  assert.equal(audios[0].volume, 0.25);
  stop();
});

test('电脑操作模式：/read 的 runtimeMode 与保存值不同时提示「已保存，下次启动生效」', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/read') return jsonResponse({ ok: true, value: { desktopMode: 'background', runtimeMode: 'foreground' } });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.DesktopModeControl, { view: 'full' });
  await root.settle();
  const statuses = textsByRole(harness, root, 'status');
  assert.ok(statuses.includes('已保存，下次启动生效'), 'status=' + JSON.stringify(statuses));
  const hints = findAll(harness.view(root), (el) => el.type === 'div' && textOf(el).startsWith('关闭＝'));
  assert.equal(hints.length, 1);
  const hintText = textOf(hints[0]);
  assert.ok(hintText.includes('没有可用的运行中服务器或切换超时时会先保存，下次启动生效'), hintText);
  assert.ok(!hintText.includes('无需重启'), hintText);
});

test('电脑操作模式：/set 返回 transport=saved-only 时提示已保存与超时原因，同模式可再次点击重试', async () => {
  const harness = createClientHarness();
  const setBodies: Json[] = [];
  harness.setResponder((url, init) => {
    if (url === API + '/read') return jsonResponse({ ok: true, value: { desktopMode: 'background', runtimeMode: 'background' } });
    if (url === API + '/set') {
      setBodies.push(JSON.parse(init.body));
      return jsonResponse({ ok: true, value: { desktopMode: 'session', transport: 'saved-only', message: '切换桌面模式超时，请求已中止，真实结果未知；请稍后在设置页查看实际模式。' } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.DesktopModeControl, { view: 'full' });
  await root.settle();
  assert.ok(!textsByRole(harness, root, 'status').some((text) => text.includes('已保存')), 'runtimeMode 一致时不应提示待生效');

  clickButton(harness, root, '子会话');
  await root.settle();
  assert.deepEqual(setBodies, [{ desktopMode: 'session' }]);
  const statuses = textsByRole(harness, root, 'status');
  assert.ok(statuses.includes('已保存，下次启动生效：切换桌面模式超时，请求已中止，真实结果未知；请稍后在设置页查看实际模式。'), 'status=' + JSON.stringify(statuses));
  assert.equal(buttonByText(harness, root, '子会话').props['aria-checked'], 'true');

  // 保存的选择还没生效：再点同一个模式应重新尝试切换，而不是被当成无变化忽略。
  clickButton(harness, root, '子会话');
  await root.settle();
  assert.equal(setBodies.length, 2);
  assert.deepEqual(setBodies[1], { desktopMode: 'session' });
});

test('电脑操作模式：transport=control 切换成功后清除待生效提示并选中新模式', async () => {
  const harness = createClientHarness();
  const setCalls: FetchCall[] = [];
  harness.setResponder((url, init) => {
    if (url === API + '/read') return jsonResponse({ ok: true, value: { desktopMode: 'background', runtimeMode: 'background' } });
    if (url === API + '/set') {
      setCalls.push({ url, init });
      return jsonResponse({ ok: true, value: { desktopMode: 'foreground', transport: 'control' } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.DesktopModeControl, { view: 'full' });
  await root.settle();
  clickButton(harness, root, '前台');
  await root.settle();
  assert.equal(setCalls.length, 1);
  assert.deepEqual(JSON.parse(setCalls[0].init.body), { desktopMode: 'foreground' });
  assert.equal(buttonByText(harness, root, '前台').props['aria-checked'], 'true');
  assert.ok(!textsByRole(harness, root, 'status').some((text) => text.includes('已保存')), '立即生效后不应再显示待生效提示');
});

test('设置页选中态文字取页面底色，浅色主题下不会黑底黑字', () => {
  const match = /const onBrandText = '([^']+)';/.exec(CLIENT_SOURCE);
  assert.ok(match, 'client.js 应有 onBrandText 常量');
  assert.equal(match[1], 'var(--dsw-alias-bg-base, #ffffff)');
  assert.ok(!CLIENT_SOURCE.includes('var(--dsw-alias-brand-foreground'), '选中态文字不能再用浅色主题下同为深色的 brand-foreground');
  const uses = CLIENT_SOURCE.split('\n').filter((line) => line.includes('onBrandText') && !line.includes('const onBrandText'));
  assert.equal(uses.length, 7, '应有 7 处选中态/主按钮使用 onBrandText');
  for (const line of uses) assert.ok(/color\s*:/.test(line), 'onBrandText 只能用于文字颜色：' + line.trim());
});

test('电脑操作模式：runtimeMode 与保存值不一致时显示回落提示条并可一键同步', async () => {
  const harness = createClientHarness();
  const setCalls: FetchCall[] = [];
  harness.setResponder((url, init) => {
    if (url === API + '/read') return jsonResponse({ ok: true, value: { desktopMode: 'session', runtimeMode: 'background' } });
    if (url === API + '/set') {
      setCalls.push({ url, init });
      return jsonResponse({ ok: true, value: { desktopMode: 'background', transport: 'control' } });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.DesktopModeControl, { view: 'full' });
  await root.settle();
  const allText = textOf(harness.view(root));
  assert.ok(allText.includes('当前运行时：后台（已保存：子会话）'), '应显示运行时与已保存模式差异');
  clickButton(harness, root, '改为 后台');
  await root.settle();
  assert.equal(setCalls.length, 1);
  assert.deepEqual(JSON.parse(setCalls[0].init.body), { desktopMode: 'background' });
});

test('状态检测面板：展示最近自测摘要并可触发快速自检', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') {
      return jsonResponse({
        ok: true,
        value: {
          ok: true,
          checkedAt: '2026-12-26T12:00:00.000Z',
          checks: [{ id: 'node', label: 'Node.js 运行时', status: 'ok', detail: 'v24.21.0' }],
          browser: { ready: true, version: '159.0.8154.112' },
          lastSelftest: { source: 'init-report.json', ok: true, finishedAt: '2026-12-26T11:50:00.000Z', passed: 6, failed: 0, skipped: 1, warnings: 0, failedNames: [] },
          canInstallBrowser: true,
        },
      });
    }
    if (url === API + '/quick-selftest') {
      return jsonResponse({
        ok: true,
        message: '快速自检通过（3 通过 / 0 跳过）。',
        summary: { source: 'quick-selftest', ok: true, finishedAt: '2026-12-26T12:01:00.000Z', passed: 3, failed: 0, skipped: 0, warnings: 0, failedNames: [] },
      });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('6 通过 / 0 失败 / 1 跳过'));
  clickButton(harness, root, '运行快速自检');
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('快速自检通过（3 通过 / 0 跳过）。'));
  assert.ok(textOf(harness.view(root)).includes('3 通过 / 0 失败 / 0 跳过'));
});

test('PluginStatusPanel handles headed Chromium install, toggle, and remove controls', async () => {
  let installed = false;
  let headedEnabled = false;
  const calls: Array<{ url: string; body: unknown }> = [];
  const makeStatus = () => ({
    ok: true,
    checkedAt: '2026-12-27T17:00:00.000Z',
    verifyHashes: false,
    browser: { ready: true, version: '159.0.8154.112', detail: 'ok' },
    headedBrowser: {
      installed,
      version: installed ? '159.0.8154.112' : null,
      binary: installed ? 'C:/data/chromium-headed/chrome.exe' : null,
      sizeMB: installed ? 340 : null,
      detail: installed ? '已安装 159.0.8154.112（chrome.exe 340 MB）' : '未安装',
    },
    headedEnabled,
    checks: [],
    canInstallBrowser: true,
    canInstallHeaded: true,
  });
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    const body = init && init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, body });
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/browser/headed/install') {
      if (body && body.remove) { installed = false; headedEnabled = false; }
      else installed = true;
      return jsonResponse({ ok: true, message: installed ? '图形界面浏览器已安装，可开启「显示浏览器窗口」。' : '已移除图形界面浏览器并切回无头模式。', status: makeStatus() });
    }
    if (url === API + '/browser/headed/mode') {
      headedEnabled = Boolean(body && body.headed);
      return jsonResponse({ ok: true, message: headedEnabled ? '已开启有头模式' : '已切回无头模式', status: makeStatus() });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  const initialText = textOf(harness.view(root));
  assert.ok(initialText.includes('专用浏览器图形界面（可视化观看）'));
  assert.ok(initialText.includes('安装图形界面浏览器'));
  assert.ok(initialText.includes('显示浏览器窗口（有头模式）'));
  assert.equal(initialText.includes('移除图形界面'), false);

  clickButton(harness, root, '安装图形界面浏览器');
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('图形界面浏览器已安装'));
  assert.ok(textOf(harness.view(root)).includes('移除图形界面'));

  clickButton(harness, root, '显示浏览器窗口（有头模式）');
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('切回无头模式'));
  assert.deepEqual(calls.find(c => c.url === API + '/browser/headed/mode')?.body, { headed: true });
});

test('PluginStatusPanel 卸载内置浏览器需要二次确认并发送 remove', async () => {
  let ready = true;
  const removeBodies: Json[] = [];
  const makeStatus = () => ({
    ok: true,
    browser: { ready, version: '159.0.8154.112', detail: ready ? 'ok' : '未安装' },
    browserInstall: { state: 'idle', kind: '', startedAt: null, finishedAt: null, message: '', output: '' },
    autoInstall: true,
    checks: [],
    canInstallBrowser: true,
    canInstallHeaded: true,
  });
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/browser/install' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      if (body.remove) {
        removeBodies.push(body);
        ready = false;
        return jsonResponse({ ok: true, message: '卸载内置浏览器完成。', output: '', status: makeStatus() });
      }
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  clickButton(harness, root, '卸载内置浏览器');
  await root.settle();
  assert.equal(removeBodies.length, 0, '第一次点击只进入确认态，不发请求');
  assert.equal(buttonByText(harness, root, '确认卸载内置浏览器？').props.disabled, false);
  assert.ok(textOf(harness.view(root)).includes('会删除已下载的内置浏览器，重新安装需再次下载。'));
  clickButton(harness, root, '确认卸载内置浏览器？');
  await root.settle();
  assert.equal(removeBodies.length, 1);
  assert.deepEqual(removeBodies[0], { remove: true });
  assert.ok(textOf(harness.view(root)).includes('卸载内置浏览器完成。'));
  assert.equal(findAll(harness.view(root), (el) => el.type === 'button' && textOf(el).includes('卸载内置浏览器')).length, 0);
  assert.equal(harness.calls.filter((call) => call.url === API + '/plugin-status').length, 2, '卸载成功后会刷新一次状态');
});

test('PluginStatusPanel 自动下载内置浏览器开关发送 enabled 并更新文案', async () => {
  const bodies: Json[] = [];
  let autoInstall = true;
  const makeStatus = () => ({
    ok: true,
    browser: { ready: true, version: '159.0.8154.112', detail: 'ok' },
    browserInstall: { state: 'idle', kind: '', startedAt: null, finishedAt: null, message: '', output: '' },
    autoInstall,
    checks: [],
    canInstallBrowser: true,
  });
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/browser/auto-install' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      bodies.push(body);
      autoInstall = Boolean(body.enabled);
      return jsonResponse({ ok: true, autoInstall });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  const checkbox = () => {
    const labels = findAll(harness.view(root), (el) => el.type === 'label' && textOf(el).includes('安装插件后自动下载内置浏览器'));
    assert.equal(labels.length, 1);
    return findAll(labels[0], (el) => el.type === 'input' && el.props.type === 'checkbox')[0];
  };
  assert.equal(checkbox().props.checked, true);
  checkbox().props.onChange({ target: { checked: false } });
  await root.settle();
  assert.deepEqual(bodies[0], { enabled: false });
  assert.ok(textOf(harness.view(root)).includes('已关闭自动下载内置浏览器。'));
  assert.equal(checkbox().props.checked, false);
  checkbox().props.onChange({ target: { checked: true } });
  await root.settle();
  assert.deepEqual(bodies[1], { enabled: true });
  assert.ok(textOf(harness.view(root)).includes('已开启自动下载内置浏览器。'));
  assert.equal(checkbox().props.checked, true);
});

test('PluginStatusPanel 内置浏览器下载中显示进度、禁用按钮并轮询到完成', async () => {
  let done = false;
  const timers: FakeTimer[] = [];
  const makeStatus = () => ({
    ok: true,
    browser: { ready: true, version: '159.0.8154.112', detail: 'ok' },
    browserInstall: done
      ? { state: 'done', kind: 'auto', startedAt: 1, finishedAt: 2, message: '已自动下载并安装内置浏览器。', output: '' }
      : { state: 'running', kind: 'auto', startedAt: 1, finishedAt: null, message: '', output: 'line 1\nDownloading chromium 42%\n' },
    autoInstall: true,
    checks: [],
    canInstallBrowser: true,
  });
  const harness = createClientHarness({ timers });
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  const runningText = textOf(harness.view(root));
  assert.ok(runningText.includes('正在自动下载内置浏览器…'));
  assert.ok(runningText.includes('Downloading chromium 42%'));
  assert.equal(buttonByText(harness, root, '检查/修复专用浏览器').props.disabled, true);
  assert.equal(buttonByText(harness, root, '卸载内置浏览器').props.disabled, true);
  assert.equal(timers.length, 1, 'running 时每 2 秒轮询状态');
  done = true;
  timers[0].fn();
  await root.settle();
  const doneText = textOf(harness.view(root));
  assert.ok(doneText.includes('已自动下载并安装内置浏览器。'));
  assert.equal(timers[0].cleared, true, '不再 running 后清理轮询定时器');
  assert.equal(buttonByText(harness, root, '检查/修复专用浏览器').props.disabled, false);
  assert.equal(harness.calls.filter((call) => call.url === API + '/plugin-status').length, 2);
});

test('PluginStatusPanel 内置浏览器下载失败时展示消息与输出', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') {
      return jsonResponse({
        ok: true,
        value: {
          ok: true,
          browser: { ready: false, detail: '未安装' },
          browserInstall: {
            state: 'failed',
            kind: 'auto',
            startedAt: 1,
            finishedAt: 2,
            message: '自动下载内置浏览器失败。',
            output: 'downloading...\nError: network timeout',
          },
          autoInstall: true,
          checks: [],
          canInstallBrowser: true,
        },
      });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  const text = textOf(harness.view(root));
  assert.deepEqual(textsByRole(harness, root, 'alert'), ['自动下载内置浏览器失败。']);
  assert.ok(text.includes('Error: network timeout'));
});

test('PluginStatusPanel 非自动下载的进行中提示并在卸载时清理轮询', async () => {
  const timers: FakeTimer[] = [];
  const harness = createClientHarness({ timers });
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') {
      return jsonResponse({
        ok: true,
        value: {
          ok: true,
          browser: { ready: true, detail: 'ok' },
          browserInstall: { state: 'running', kind: 'manual', startedAt: 1, finishedAt: null, message: '', output: 'checking hashes...' },
          autoInstall: true,
          checks: [],
          canInstallBrowser: true,
        },
      });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.runtime.createRoot(harness.exports.PluginStatusPanel, {});
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('正在处理内置浏览器…'));
  assert.equal(timers.length, 1);
  root.unmount();
  assert.equal(timers[0].cleared, true, '组件卸载时清理轮询定时器');
});

test('外观设置卸载时立即把 400ms 防抖中的改动发给服务端', async () => {
  const harness = createClientHarness();
  const base = structuredClone(DEFAULT_APPEARANCE);
  harness.setResponder((url, init) => {
    if (url === API + '/appearance' && init && init.method === 'POST') return jsonResponse({ ok: true, value: JSON.parse(String(init.body)) });
    if (url === API + '/appearance') return jsonResponse({ ok: true, value: base });
    if (url === API + '/fonts') return jsonResponse({ ok: true, value: { installed: [], uploaded: [] } });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('AppearanceSettings', {});
  await root.settle();
  const editor = findComponent(root.tree, 'BannerEditor');
  assert.ok(editor, '设置页应渲染 BannerEditor');
  editor.props.onPatch({ height: 44 });
  const posts = () => harness.calls.filter((call) => call.url === API + '/appearance' && call.init && call.init.method === 'POST');
  assert.equal(posts().length, 0, '防抖期间还不应发 POST');
  root.unmount();
  await flushImmediate();
  assert.equal(posts().length, 1, '卸载时应立即补发未保存的改动');
  assert.equal(JSON.parse(String(posts()[0].init.body)).banner.height, 44);
});

test('外观保存成功后采用服务端返回的夹取值，后续编辑以它为基础', async () => {
  const harness = createClientHarness();
  const base = structuredClone(DEFAULT_APPEARANCE);
  harness.setResponder((url, init) => {
    if (url === API + '/appearance' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      body.banner.height = 28;
      return jsonResponse({ ok: true, value: body });
    }
    if (url === API + '/appearance') return jsonResponse({ ok: true, value: base });
    if (url === API + '/fonts') return jsonResponse({ ok: true, value: { installed: [], uploaded: [] } });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('AppearanceSettings', {});
  await root.settle();
  let editor = findComponent(root.tree, 'BannerEditor');
  assert.ok(editor);
  editor.props.onPatch({ height: -5 });
  await new Promise<void>((resolve) => setTimeout(resolve, 450));
  await flushImmediate(8);
  await root.settle();
  editor = findComponent(root.tree, 'BannerEditor');
  assert.ok(editor);
  assert.equal(editor.props.banner.height, 28, 'UI 应显示服务端夹取后的 28');
  editor.props.onPatch({ text: '新文案' });
  root.unmount();
  await flushImmediate();
  const posts = harness.calls.filter((call) => call.url === API + '/appearance' && call.init && call.init.method === 'POST');
  const last = JSON.parse(String(posts[posts.length - 1].init.body));
  assert.equal(last.banner.height, 28, '后续保存基于夹取后的 draft');
  assert.equal(last.banner.text, '新文案');
});

test('外观旧保存响应晚到时不覆盖更新的编辑', async () => {
  const harness = createClientHarness();
  const base = structuredClone(DEFAULT_APPEARANCE);
  let releaseFirst: ((payload: Json) => void) | null = null;
  let postCount = 0;
  harness.setResponder((url, init) => {
    if (url === API + '/appearance' && init && init.method === 'POST') {
      postCount += 1;
      const body = JSON.parse(String(init.body));
      if (postCount === 1) {
        return new Promise((resolve) => {
          releaseFirst = (value: Json) => resolve({ json: () => Promise.resolve({ ok: true, value }) });
        });
      }
      return jsonResponse({ ok: true, value: body });
    }
    if (url === API + '/appearance') return jsonResponse({ ok: true, value: base });
    if (url === API + '/fonts') return jsonResponse({ ok: true, value: { installed: [], uploaded: [] } });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('AppearanceSettings', {});
  await root.settle();
  let editor = findComponent(root.tree, 'BannerEditor');
  assert.ok(editor);
  editor.props.onPatch({ height: 44 });
  await new Promise<void>((resolve) => setTimeout(resolve, 450));
  assert.equal(typeof releaseFirst, 'function', '第一个保存请求已发出');
  editor.props.onPatch({ height: 50 });
  await root.settle();
  const stale = structuredClone(base);
  stale.banner.height = 28;
  releaseFirst!(stale);
  await flushImmediate(8);
  await root.settle();
  editor = findComponent(root.tree, 'BannerEditor');
  assert.ok(editor);
  assert.equal(editor.props.banner.height, 50, '较新的编辑不能被旧响应覆盖');
  root.unmount();
  await flushImmediate();
  const posts = harness.calls.filter((call) => call.url === API + '/appearance' && call.init && call.init.method === 'POST');
  assert.equal(JSON.parse(String(posts[posts.length - 1].init.body)).banner.height, 50);
});

test('按应用面板改模式或感知时保留已有 maxMode', async () => {
  const harness = createClientHarness();
  const saved: Json[] = [];
  harness.setResponder((url, init) => {
    if (url.startsWith(API + '/apps')) {
      return jsonResponse({
        ok: true,
        value: {
          windows: [{ hwnd: 1, exe: 'Weixin.exe', title: '微信', minimized: false, width: 800, height: 600 }],
          policies: { version: 1, apps: [{ match: 'exe:Weixin.exe', label: '微信', mode: 'background', maxMode: 'background', perception: 'uia' }] },
        },
      });
    }
    if (url === API + '/policies' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      saved.push(body);
      return jsonResponse({ ok: true, value: body });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PerAppPanel', {});
  await root.settle();
  const card = findAll(root.tree, (el) => el.type === 'button' && el.props && el.props.title === '微信');
  assert.equal(card.length, 1, '窗口卡片应存在');
  card[0].props.onClick();
  await root.settle();
  const modeButton = findAll(root.tree, (el) => el.type === 'button' && textOf(el) === '只能前台');
  assert.equal(modeButton.length, 1, '模式按钮应存在');
  modeButton[0].props.onClick();
  await flushImmediate(8);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].apps[0].mode, 'foreground');
  assert.equal(saved[0].apps[0].maxMode, 'background', '改模式时保留 maxMode');
  assert.equal(saved[0].apps[0].perception, 'uia');
  await root.settle();
  const perceptionButton = findAll(root.tree, (el) => el.type === 'button' && textOf(el) === '截图');
  assert.equal(perceptionButton.length, 1, '感知按钮应存在');
  perceptionButton[0].props.onClick();
  await flushImmediate(8);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].apps[0].mode, 'foreground');
  assert.equal(saved[1].apps[0].maxMode, 'background', '改感知时保留 maxMode');
  assert.equal(saved[1].apps[0].perception, 'screen');
});

test('操作审阅：没有待审阅草稿时显示空态', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/procedures/drafts') return jsonResponse({ ok: true, drafts: [] });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('ProcedureReviewPanel', {});
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('没有待审阅的草稿'));
  assert.equal(postsTo(harness, API + '/procedures/drafts').length, 0);
});

test('设置页标签行新增「操作审阅」标签页并紧挨状态检测', async () => {
  const harness = createClientHarness();
  const base = structuredClone(DEFAULT_APPEARANCE);
  harness.setResponder((url) => {
    if (url === API + '/appearance') return jsonResponse({ ok: true, value: base });
    if (url === API + '/fonts') return jsonResponse({ ok: true, value: { installed: [], uploaded: [] } });
    if (url === API + '/procedures/drafts') return jsonResponse({ ok: true, drafts: [] });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('AppearanceSettings', { initialTab: 'review' });
  await root.settle();
  const tabs = findAll(harness.view(root), (el) => el.type === 'button' && el.props.role === 'tab');
  const labels = tabs.map((el) => textOf(el));
  assert.ok(labels.includes('操作审阅'), '标签行应有「操作审阅」');
  const reviewTab = tabs.find((el) => textOf(el) === '操作审阅');
  assert.ok(reviewTab);
  assert.equal(reviewTab.props['aria-selected'], 'true');
  assert.equal(labels[labels.indexOf('操作审阅') + 1], '状态检测');
});

test('操作审阅：显示草稿 path/where/draftNote/diff，点「批准」发送 path/revision 并刷新列表', async () => {
  const draft = {
    path: 'demo/open',
    category: 'demo',
    name: 'open',
    description: '打开演示页',
    where: 'page',
    draftNote: '自动修复第 2 步',
    steps: 3,
    revision: '123:45',
    diff: ['~ 第 2 步 {"a":1} → {"a":2}', '+ 第 3 步 {"type":"click"}'],
  };
  let drafts: Json[] = [draft];
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/procedures/drafts') return jsonResponse({ ok: true, drafts });
    if (url === API + '/procedures/approve' && init && init.method === 'POST') {
      drafts = [];
      return jsonResponse({ ok: true, path: 'demo/open', message: '已批准 demo/open，现在可以用 procedure_run 跑了。', drafts });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('ProcedureReviewPanel', {});
  await root.settle();
  const text = textOf(harness.view(root));
  assert.ok(text.includes('demo/open'));
  assert.ok(text.includes('page · 打开演示页'));
  assert.ok(text.includes('自动修复第 2 步'));
  assert.ok(text.includes('~ 第 2 步 {"a":1} → {"a":2}'));
  assert.ok(text.includes('+ 第 3 步 {"type":"click"}'));
  clickButton(harness, root, '批准');
  await root.settle();
  const posts = postsTo(harness, API + '/procedures/approve');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), { path: 'demo/open', revision: '123:45' });
  const after = textOf(harness.view(root));
  assert.ok(after.includes('已批准 demo/open，现在可以用 procedure_run 跑了。'));
  assert.ok(after.includes('没有待审阅的草稿'));
  assert.ok(callsTo(harness, API + '/procedures/drafts').length >= 2, '批准后刷新草稿列表');
});

test('操作审阅：点「拒绝」发送 reject 的 path/revision 并显示返回消息', async () => {
  const draft = {
    path: 'demo/open',
    category: 'demo',
    name: 'open',
    description: '打开演示页',
    where: 'page',
    draftNote: '自动修复第 2 步',
    steps: 3,
    revision: '123:45',
    diff: ['~ 第 2 步 {"a":1} → {"a":2}'],
  };
  let drafts: Json[] = [draft];
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/procedures/drafts') return jsonResponse({ ok: true, drafts });
    if (url === API + '/procedures/reject' && init && init.method === 'POST') {
      drafts = [];
      return jsonResponse({ ok: true, path: 'demo/open', restored: 1, message: '已拒绝 demo/open，已恢复第 1 版。', drafts });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('ProcedureReviewPanel', {});
  await root.settle();
  clickButton(harness, root, '拒绝');
  await root.settle();
  const posts = postsTo(harness, API + '/procedures/reject');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), { path: 'demo/open', revision: '123:45' });
  assert.ok(textOf(harness.view(root)).includes('已拒绝 demo/open，已恢复第 1 版。'));
  assert.ok(callsTo(harness, API + '/procedures/drafts').length >= 2, '拒绝后刷新草稿列表');
});

test('操作审阅：批准冲突 409 时显示错误 message 且保留草稿', async () => {
  const draft = {
    path: 'demo/open',
    category: 'demo',
    name: 'open',
    description: '打开演示页',
    where: 'page',
    draftNote: '自动修复第 2 步',
    steps: 3,
    revision: '123:45',
    diff: ['~ 第 2 步 {"a":1} → {"a":2}'],
  };
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/procedures/drafts') return jsonResponse({ ok: true, drafts: [draft] });
    if (url === API + '/procedures/approve') return jsonResponse({ ok: false, message: '这个操作刚被改过，请刷新后再看。' });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('ProcedureReviewPanel', {});
  await root.settle();
  clickButton(harness, root, '批准');
  await root.settle();
  assert.deepEqual(textsByRole(harness, root, 'alert'), ['这个操作刚被改过，请刷新后再看。']);
  assert.ok(textOf(harness.view(root)).includes('demo/open'), '失败时保留草稿列表');
  assert.equal(callsTo(harness, API + '/procedures/drafts').length, 1, '失败不刷新草稿列表');
});

test('Handoff 横幅：显示标题/prompt/剩余秒数，点「继续」发送 id 并刷新状态', async () => {
  const timers: FakeTimer[] = [];
  let handoff: Json = { id: 'h-1', prompt: '请在弹出的窗口里完成登录后点继续', path: 'demo/login', step: 2, remainingSeconds: 45, deadlineAt: '2026-12-30T12:00:45.000Z', status: 'waiting' };
  const harness = createClientHarness({ timers });
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: statusWithExtras({ handoff }) });
    if (url === API + '/handoff/continue' && init && init.method === 'POST') {
      handoff = null;
      return jsonResponse({ ok: true, action: 'continue', message: '已继续；接下来会做只读校验。' });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  let text = textOf(harness.view(root));
  assert.ok(text.includes('等待你手动操作'));
  assert.ok(text.includes('请在弹出的窗口里完成登录后点继续'));
  assert.ok(text.includes('剩余 45 秒'));
  assert.equal(buttonByText(harness, root, '继续').type, 'button');
  assert.equal(buttonByText(harness, root, '取消').type, 'button');
  assert.equal(timers.length, 1, '有 handoff 时每 2 秒轮询 /plugin-status');
  clickButton(harness, root, '继续');
  await root.settle();
  const posts = postsTo(harness, API + '/handoff/continue');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), { id: 'h-1' });
  text = textOf(harness.view(root));
  assert.ok(text.includes('已继续；接下来会做只读校验。'));
  assert.equal(text.includes('等待你手动操作'), false);
  assert.equal(timers[0].cleared, true, 'handoff 结束后清理轮询定时器');
  assert.equal(callsTo(harness, API + '/plugin-status').length, 2, '完成后刷新 /plugin-status');
});

test('Handoff 横幅：点「取消」发送 cancel 的 id 并显示返回消息', async () => {
  const timers: FakeTimer[] = [];
  let handoff: Json = { id: 'h-2', prompt: '请手动打开设置页确认', path: 'demo/login', step: 1, remainingSeconds: 30, deadlineAt: '2026-12-30T12:00:30.000Z', status: 'waiting' };
  const harness = createClientHarness({ timers });
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: statusWithExtras({ handoff }) });
    if (url === API + '/handoff/cancel' && init && init.method === 'POST') {
      handoff = null;
      return jsonResponse({ ok: true, action: 'cancel', message: '已取消这次手动接管。' });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  clickButton(harness, root, '取消');
  await root.settle();
  const posts = postsTo(harness, API + '/handoff/cancel');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), { id: 'h-2' });
  const text = textOf(harness.view(root));
  assert.ok(text.includes('已取消这次手动接管。'));
  assert.equal(text.includes('等待你手动操作'), false);
  assert.equal(timers[0].cleared, true);
  assert.equal(callsTo(harness, API + '/plugin-status').length, 2);
});

test('Handoff 横幅：没有 handoff 时不渲染也不额外轮询', async () => {
  const timers: FakeTimer[] = [];
  const harness = createClientHarness({ timers });
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: statusWithExtras() });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  assert.equal(textOf(harness.view(root)).includes('等待你手动操作'), false);
  assert.equal(timers.length, 0, '没有 handoff 时不创建额外轮询');
});

test('浏览器来源：点系统默认浏览器先弹风险确认，取消不发请求，确认后带 confirmRisk 发送', async () => {
  let source = 'bundled';
  const makeStatus = () => statusWithExtras({
    browserSource: {
      source,
      systemFallback: false,
      bridge: { port: 9222, tabId: '' },
      bridgeConsent: source === 'system-bridge' ? { at: '2026-12-30T12:00:00.000Z', version: '0.8.0' } : null,
    },
  });
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/browser/source' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      source = body.source;
      return jsonResponse({
        ok: true,
        source,
        message: source === 'system-bridge'
          ? '已切换到系统默认浏览器（只读桥接）：只读、单标签，请在下方选择标签页。'
          : '已切回专用浏览器。',
        status: makeStatus(),
      });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  assert.equal(buttonByText(harness, root, '专用浏览器（内置 Chromium）').props['aria-checked'], 'true');
  assert.equal(buttonByText(harness, root, '系统默认浏览器（只读桥接）').props['aria-checked'], 'false');

  clickButton(harness, root, '系统默认浏览器（只读桥接）');
  await root.settle();
  assert.equal(postsTo(harness, API + '/browser/source').length, 0, '弹窗期间不发请求');
  const modal = findAll(harness.view(root), (el) => el.props && el.props.role === 'dialog');
  assert.equal(modal.length, 1, '应显示风险确认弹窗');
  const modalText = textOf(modal[0]);
  assert.ok(modalText.includes('允许读取你的日常浏览器？'));
  assert.ok(modalText.includes('会读取你当前浏览器里已打开页面的文字与地址，可能包含个人信息与登录态内容'));
  assert.ok(modalText.includes('只读：不点击、不输入、不执行脚本、不切换标签页，只绑定你选中的一个标签页'));
  assert.ok(modalText.includes('需要你自己用调试端口启动浏览器，插件不会启动或修改你的浏览器 profile'));
  assert.ok(modalText.includes('每次读取都记入审计，可随时在设置页切回专用浏览器'));
  assert.equal(
    findAll(modal[0], (el) => el.type === 'button').map((el) => textOf(el)).join('|'),
    '取消|我已知悉并继续'
  );

  clickButton(harness, root, '取消');
  await root.settle();
  assert.equal(findAll(harness.view(root), (el) => el.props && el.props.role === 'dialog').length, 0, '取消只关闭弹窗');
  assert.equal(postsTo(harness, API + '/browser/source').length, 0);

  clickButton(harness, root, '系统默认浏览器（只读桥接）');
  await root.settle();
  clickButton(harness, root, '我已知悉并继续');
  await root.settle();
  const posts = postsTo(harness, API + '/browser/source');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), { source: 'system-bridge', confirmRisk: true });
  assert.ok(textOf(harness.view(root)).includes('已切换到系统默认浏览器（只读桥接）：只读、单标签，请在下方选择标签页。'));
  assert.equal(buttonByText(harness, root, '系统默认浏览器（只读桥接）').props['aria-checked'], 'true');
  assert.equal(buttonByText(harness, root, '专用浏览器（内置 Chromium）').props['aria-checked'], 'false');

  clickButton(harness, root, '专用浏览器（内置 Chromium）');
  await root.settle();
  const allPosts = postsTo(harness, API + '/browser/source');
  assert.equal(allPosts.length, 2);
  assert.deepEqual(bodyOf(allPosts[1]), { source: 'bundled' });
  assert.ok(textOf(harness.view(root)).includes('已切回专用浏览器。'));
  assert.equal(buttonByText(harness, root, '专用浏览器（内置 Chromium）').props['aria-checked'], 'true');
  assert.equal(findAll(harness.view(root), (el) => el.props && el.props.role === 'dialog').length, 0);
});

test('浏览器来源：临时借用本机 Edge/Chrome 复选框发送 enabled 并显示返回消息', async () => {
  let systemFallback = false;
  const makeStatus = () => statusWithExtras({
    browserSource: { source: 'bundled', systemFallback, bridge: { port: 9222, tabId: '' }, bridgeConsent: null },
  });
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/browser/system-fallback' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      systemFallback = Boolean(body.enabled);
      return jsonResponse({
        ok: true,
        systemFallback,
        message: systemFallback ? '已开启「临时借用本机 Edge/Chrome（独立 profile）」。' : '已关闭「临时借用本机 Edge/Chrome」。',
        status: makeStatus(),
      });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  assert.ok(textOf(harness.view(root)).includes('仅在内置浏览器未安装时临时使用本机 Edge/Chrome（独立 profile，不读取你日常浏览器的数据）'));
  const fallbackCheckbox = () => {
    const labels = findAll(harness.view(root), (el) => el.type === 'label' && textOf(el).includes('临时借用本机 Edge/Chrome（独立 profile）'));
    assert.equal(labels.length, 1);
    return findAll(labels[0], (el) => el.type === 'input' && el.props.type === 'checkbox')[0];
  };
  assert.equal(fallbackCheckbox().props.checked, false);
  fallbackCheckbox().props.onChange({ target: { checked: true } });
  await root.settle();
  let posts = postsTo(harness, API + '/browser/system-fallback');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), { enabled: true });
  assert.ok(textOf(harness.view(root)).includes('已开启「临时借用本机 Edge/Chrome（独立 profile）」。'));
  assert.equal(fallbackCheckbox().props.checked, true);
  fallbackCheckbox().props.onChange({ target: { checked: false } });
  await root.settle();
  posts = postsTo(harness, API + '/browser/system-fallback');
  assert.equal(posts.length, 2);
  assert.deepEqual(bodyOf(posts[1]), { enabled: false });
  assert.ok(textOf(harness.view(root)).includes('已关闭「临时借用本机 Edge/Chrome」。'));
  assert.equal(fallbackCheckbox().props.checked, false);
});

test('浏览器来源：system-bridge 下检测端口、列出标签页、点选标签与断开', async () => {
  const makeStatus = () => statusWithExtras({
    browserSource: {
      source: 'system-bridge',
      systemFallback: false,
      bridge: { port: 9223, tabId: '' },
      bridgeConsent: { at: '2026-12-30T12:00:00.000Z', version: '0.8.0' },
    },
  });
  const requestLog: Array<{ url: string; body: Json }> = [];
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/browser/bridge/tabs' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      requestLog.push({ url, body });
      return jsonResponse({
        ok: true,
        port: body.port,
        tabs: [
          { id: 'tab-1', title: '示例标签页 A', url: 'https://example.com/a' },
          { id: 'tab-2', title: '示例标签页 B', url: 'https://example.com/b' },
        ],
        selected: '',
      });
    }
    if (url === API + '/browser/bridge/select' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      requestLog.push({ url, body });
      return jsonResponse({ ok: true, tabId: body.tabId, message: '已绑定标签页（只读）：' + body.tabId });
    }
    if (url === API + '/browser/bridge/disconnect' && init && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      requestLog.push({ url, body });
      return jsonResponse({ ok: true, tabId: '', message: '已断开只读桥接（保留端口设置）。' });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  const portInput = findAll(harness.view(root), (el) => el.type === 'input' && el.props.type === 'number')[0];
  assert.ok(portInput, 'system-bridge 下应显示端口输入框');
  assert.equal(portInput.props.value, '9223', '默认端口取 status.browserSource.bridge.port');
  assert.equal(buttonByText(harness, root, '检测端口 / 刷新标签页').type, 'button');
  assert.equal(buttonByText(harness, root, '断开').type, 'button');

  clickButton(harness, root, '检测端口 / 刷新标签页');
  await root.settle();
  assert.deepEqual(requestLog[0], { url: API + '/browser/bridge/tabs', body: { port: 9223 } });
  let text = textOf(harness.view(root));
  assert.ok(text.includes('示例标签页 A'));
  assert.ok(text.includes('https://example.com/a'));
  assert.ok(text.includes('示例标签页 B'));
  assert.ok(text.includes('https://example.com/b'));
  const tabB = () => buttonsContaining(harness, root, '示例标签页 B')[0];
  assert.equal(tabB().props['aria-pressed'], 'false');
  tabB().props.onClick({ stopPropagation() {}, preventDefault() {} });
  await root.settle();
  const selectCall = requestLog.find((entry) => entry.url === API + '/browser/bridge/select');
  assert.ok(selectCall);
  assert.deepEqual(selectCall.body, { tabId: 'tab-2' });
  assert.ok(textOf(harness.view(root)).includes('已绑定标签页（只读）：tab-2'));
  assert.equal(tabB().props['aria-pressed'], 'true', '已选标签页高亮');
  assert.equal(buttonsContaining(harness, root, '示例标签页 A')[0].props['aria-pressed'], 'false');

  clickButton(harness, root, '断开');
  await root.settle();
  const disconnectCall = requestLog.find((entry) => entry.url === API + '/browser/bridge/disconnect');
  assert.ok(disconnectCall);
  assert.deepEqual(disconnectCall.body, {});
  assert.ok(textOf(harness.view(root)).includes('已断开只读桥接（保留端口设置）。'));
  assert.equal(tabB().props['aria-pressed'], 'false', '断开后取消高亮');

  const portInput2 = findAll(harness.view(root), (el) => el.type === 'input' && el.props.type === 'number')[0];
  portInput2.props.onChange({ target: { value: '9333' } });
  await root.settle();
  clickButton(harness, root, '检测端口 / 刷新标签页');
  await root.settle();
  const tabsCalls = requestLog.filter((entry) => entry.url === API + '/browser/bridge/tabs');
  assert.equal(tabsCalls.length, 2);
  assert.deepEqual(tabsCalls[1].body, { port: 9333 });
});

test('浏览器来源：调试端口连不上时显示错误 message', async () => {
  const errorMessage = '连不上本机浏览器的调试端口（127.0.0.1:9222）。请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=9222）；插件不会启动或修改你的浏览器。';
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') {
      return jsonResponse({
        ok: true,
        value: statusWithExtras({
          browserSource: {
            source: 'system-bridge',
            systemFallback: false,
            bridge: { port: 9222, tabId: '' },
            bridgeConsent: { at: '2026-12-30T12:00:00.000Z', version: '0.8.0' },
          },
        }),
      });
    }
    if (url === API + '/browser/bridge/tabs') return jsonResponse({ ok: false, code: 'BRIDGE_NOT_READY', message: errorMessage });
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  clickButton(harness, root, '检测端口 / 刷新标签页');
  await root.settle();
  assert.deepEqual(textsByRole(harness, root, 'alert'), [errorMessage]);
});

test('冲突检测：检测到其他电脑操控插件时列出名称并可停用本插件', async () => {
  let conflicts: Json[] = [
    { name: 'another-computer-use', source: 'cordis.patch.yml' },
    { name: 'gui-agent-plugin', source: 'dependencies' },
  ];
  const makeStatus = () => statusWithExtras({ conflicts });
  const harness = createClientHarness();
  harness.setResponder((url, init) => {
    if (url === API + '/plugin-status') return jsonResponse({ ok: true, value: makeStatus() });
    if (url === API + '/conflicts/disable-self' && init && init.method === 'POST') {
      conflicts = [];
      return jsonResponse({
        ok: true,
        message: '已停用本插件（桌面模式写为 off）。请在 DSH 插件页停用其他电脑操控插件，然后重启 DSH。',
        status: makeStatus(),
      });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  let text = textOf(harness.view(root));
  assert.ok(text.includes('检测到其他电脑操控插件'));
  assert.ok(text.includes('another-computer-use'));
  assert.ok(text.includes('cordis.patch.yml'));
  assert.ok(text.includes('gui-agent-plugin'));
  assert.ok(text.includes('同一会话装多套电脑操控工具会让模型分不清该用哪一套'));
  assert.ok(text.includes('其他插件请在 DSH 插件页停用后重启 DSH。'));
  clickButton(harness, root, '停用本插件');
  await root.settle();
  const posts = postsTo(harness, API + '/conflicts/disable-self');
  assert.equal(posts.length, 1);
  assert.deepEqual(bodyOf(posts[0]), {});
  text = textOf(harness.view(root));
  assert.ok(text.includes('已停用本插件（桌面模式写为 off）。请在 DSH 插件页停用其他电脑操控插件，然后重启 DSH。'));
  assert.ok(text.includes('没有检测到其他电脑操控插件。'));
  assert.equal(findAll(harness.view(root), (el) => el.type === 'button' && textOf(el) === '停用本插件').length, 0);
});

test('冲突检测：没有冲突或缺少 conflicts 字段时显示没有检测到其他电脑操控插件', async () => {
  const harness = createClientHarness();
  harness.setResponder((url) => {
    if (url === API + '/plugin-status') {
      const value = statusWithExtras();
      delete value.conflicts;
      return jsonResponse({ ok: true, value });
    }
    return jsonResponse({ ok: false, message: 'unexpected ' + url });
  });
  const root = harness.mountNamed('PluginStatusPanel', {});
  await root.settle();
  const text = textOf(harness.view(root));
  assert.ok(text.includes('没有检测到其他电脑操控插件。'));
  assert.equal(findAll(harness.view(root), (el) => el.type === 'button' && textOf(el) === '停用本插件').length, 0);
});

// --- 思考强度面板（v0.9）用例 -----------------------------------------------

test('思考强度：独立标签页「思考强度」紧跟在状态检测之后，不在状态检测卡片内', async () => {
  const backend = createThinkingBackend({});
  const harness = createClientHarness({ timers: [] });
  const base = structuredClone(DEFAULT_APPEARANCE);
  harness.setResponder((url, init) => {
    if (url === API + '/appearance') return jsonResponse({ ok: true, value: base });
    if (url === API + '/fonts') return jsonResponse({ ok: true, value: { installed: [], uploaded: [] } });
    return backend.responder(url, init);
  });
  const root = harness.mountNamed('AppearanceSettings', { initialTab: 'status' });
  await root.settle();
  const tabs = findAll(harness.view(root), (el) => el.type === 'button' && el.props.role === 'tab');
  const labels = tabs.map((el) => textOf(el));
  assert.equal(labels.slice(-3).join(','), '操作审阅,状态检测,思考强度');
  const thinkingTab = tabs.find((el) => textOf(el) === '思考强度');
  assert.ok(thinkingTab);
  assert.equal(thinkingTab.props['aria-selected'], 'false');
  let viewText = textOf(harness.view(root));
  assert.equal(viewText.includes('大模型可用思考档位池'), false, '状态检测标签页内不应出现思考强度面板');
  clickEl(thinkingTab);
  await root.settle();
  const thinkingTabAfter = findAll(harness.view(root), (el) => el.type === 'button' && el.props.role === 'tab' && textOf(el) === '思考强度')[0];
  assert.equal(thinkingTabAfter.props['aria-selected'], 'true');
  viewText = textOf(harness.view(root));
  assert.ok(viewText.includes('思考强度控制 · 自定义档位'));
  assert.equal(viewText.includes('插件状态检测'), false, '切到思考强度后不应再渲染状态检测卡片');
  assert.equal(viewText.includes('大模型可用思考档位池'), false, '标签页内嵌组件在预览 DOM 中只做首帧渲染（不跑 effect），配置内容由独立挂载的用例覆盖');
});

test('思考强度：7+ 档位卡片按模型声明追加额外档位，并显示快档/高档/可选/未声明/关闭角标', async () => {
  const model = thinkingModel({
    efforts: [
      { id: 'off', name: 'Off' },
      { id: 'minimal', name: 'Minimal' },
      { id: 'low', name: 'Low' },
      { id: 'medium', name: 'Medium' },
      { id: 'high', name: 'High' },
      { id: 'max', name: 'Max' },
      { id: 'ultra', name: 'Ultra' },
    ],
  });
  const backend = createThinkingBackend({
    model,
    config: { allowedEfforts: ['low', 'medium', 'high'], fastEffort: 'low', elevatedEffort: 'high' },
  });
  const { harness, root } = mountThinking(backend);
  await root.settle();
  assert.deepEqual(tierIds(harness, root), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(tierBadge(harness, root, 'low'), '快档');
  assert.equal(tierBadge(harness, root, 'high'), '高档');
  assert.equal(tierBadge(harness, root, 'medium'), '可选');
  assert.equal(tierBadge(harness, root, 'off'), '关闭');
  assert.equal(tierBadge(harness, root, 'ultra'), '关闭');
  assert.equal(tierBadge(harness, root, 'xhigh'), '未声明');
  assert.equal(tierCard(harness, root, 'ultra').props.disabled, false);
  assert.equal(tierCard(harness, root, 'low').props['aria-pressed'], 'true');
  assert.equal(tierCard(harness, root, 'off').props['aria-pressed'], 'false');
  assert.ok(textOf(harness.view(root)).includes('已点亮 3 档'));
  assert.ok(textOf(tierCard(harness, root, 'ultra')).includes('Ultra'));
});

test('思考强度：未声明档位默认置灰禁用标「未声明」，勾选「允许强行点亮未声明档位」后可点亮', async () => {
  const backend = createThinkingBackend({
    config: { allowedEfforts: ['low', 'high'], fastEffort: 'low', elevatedEffort: 'high' },
  });
  const { harness, root } = mountThinking(backend);
  await root.settle();
  assert.equal(tierBadge(harness, root, 'minimal'), '未声明');
  assert.equal(tierCard(harness, root, 'minimal').props.disabled, true);
  clickEl(tierCard(harness, root, 'minimal'));
  await root.settle();
  assert.equal(backend.posts.length, 0, '未声明且禁用时点击不应保存');
  const allowBox = checkboxByLabel(harness, root, '允许强行点亮未声明档位');
  assert.equal(allowBox.props.checked, false);
  allowBox.props.onChange({ target: { checked: true } });
  await root.settle();
  assert.equal(backend.posts.length, 1);
  assert.equal(backend.posts[0].thinkingEffort.allowUnsupportedEfforts, true);
  assert.equal(tierCard(harness, root, 'minimal').props.disabled, false);
  assert.equal(tierBadge(harness, root, 'minimal'), '关闭');
  clickEl(tierCard(harness, root, 'minimal'));
  await root.settle();
  assert.equal(backend.posts.length, 2);
  assert.deepEqual(backend.posts[1].thinkingEffort.allowedEfforts, ['low', 'high', 'minimal']);
  assert.equal(tierBadge(harness, root, 'minimal'), '可选');
  assert.equal(tierCard(harness, root, 'minimal').props['aria-pressed'], 'true');
});

test('思考强度：车道与缓存提示条按有效点亮数显示 4 种文案', async () => {
  const model = thinkingModel({ efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] });
  const cases: Array<[string[], string]> = [
    [[], '跟随宿主（follow-host，零侵入，不与 dsh-reasoning-level 等插件冲突）'],
    [['low'], '单车道锁定（无跨档冷启动损耗）'],
    [['low', 'high'], '双车道推荐配置（兼顾操作速度与 Prompt Cache 命中率）'],
    [['low', 'medium', 'high'], '多车道提醒（每多启用 1 档会新增一条缓存链与冷启动税）'],
  ];
  for (const [allowed, expected] of cases) {
    const config: Json = { allowedEfforts: allowed };
    if (allowed.length >= 2) {
      config.fastEffort = allowed[0];
      config.elevatedEffort = allowed[allowed.length - 1];
    } else if (allowed.length === 1) {
      config.fastEffort = allowed[0];
      config.elevatedEffort = allowed[0];
    }
    const backend = createThinkingBackend({ model, config });
    const { harness, root } = mountThinking(backend);
    await root.settle();
    const statusTexts = textsByRole(harness, root, 'status');
    assert.ok(statusTexts.includes(expected), '文案应为：' + expected + '，实际：' + JSON.stringify(statusTexts));
  }
});

test('思考强度：5 个快捷预设设置 allowedEfforts 并校正角色，不改滑块与触发器', async () => {
  const model = thinkingModel({
    efforts: [{ id: 'off' }, { id: 'minimal' }, { id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }, { id: 'max' }, { id: 'ultra' }],
  });
  const backend = createThinkingBackend({
    model,
    config: {
      allowedEfforts: ['medium'],
      fastEffort: 'medium',
      elevatedEffort: 'medium',
      downshiftAfterSteadySteps: 4,
      triggers: { ...thinkingConfig().triggers, pixel_guess: false },
    },
  });
  const { harness, root } = mountThinking(backend);
  await root.settle();
  clickButton(harness, root, '推荐双车道 (low + high)');
  await root.settle();
  assert.equal(backend.posts.length, 1);
  let body = backend.posts[0].thinkingEffort;
  assert.deepEqual(body.allowedEfforts, ['low', 'high']);
  assert.equal(body.fastEffort, 'low');
  assert.equal(body.elevatedEffort, 'high');
  assert.equal(body.downshiftAfterSteadySteps, 4, '预设不改滑块');
  assert.equal(body.triggers.pixel_guess, false, '预设不改触发器');
  assert.equal(tierBadge(harness, root, 'low'), '快档');
  assert.equal(tierBadge(harness, root, 'high'), '高档');

  clickButton(harness, root, '极速双档 (minimal + high)');
  await root.settle();
  body = backend.posts[1].thinkingEffort;
  assert.deepEqual(body.allowedEfforts, ['minimal', 'high']);
  assert.equal(body.fastEffort, 'minimal');
  assert.equal(body.elevatedEffort, 'high');

  clickButton(harness, root, '三档阶梯 (low/med/high)');
  await root.settle();
  body = backend.posts[2].thinkingEffort;
  assert.deepEqual(body.allowedEfforts, ['low', 'medium', 'high']);
  assert.equal(body.fastEffort, 'low');
  assert.equal(body.elevatedEffort, 'high');

  clickButton(harness, root, '全部点亮');
  await root.settle();
  body = backend.posts[3].thinkingEffort;
  assert.deepEqual(body.allowedEfforts, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal(body.fastEffort, 'low');
  assert.equal(body.elevatedEffort, 'high');

  clickButton(harness, root, '清空 (跟随宿主)');
  await root.settle();
  body = backend.posts[4].thinkingEffort;
  assert.deepEqual(body.allowedEfforts, []);
  assert.equal(body.fastEffort, null);
  assert.equal(body.elevatedEffort, null);
  const text = textOf(harness.view(root));
  assert.ok(text.includes('已点亮 0 档'));
  assert.ok(text.includes('请先在上方点亮至少 1 个档位'));
});

test('思考强度：角色 pill 可指定快档/高档，移除档位后自动校正并在单档锁定', async () => {
  const model = thinkingModel({ efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] });
  const backend = createThinkingBackend({
    model,
    config: { allowedEfforts: ['low', 'medium', 'high'], fastEffort: 'low', elevatedEffort: 'high' },
  });
  const { harness, root } = mountThinking(backend);
  await root.settle();
  assert.equal(rolePill(harness, root, '快档', 'low').props['aria-pressed'], 'true');
  assert.equal(rolePill(harness, root, '高档', 'high').props['aria-pressed'], 'true');
  assert.equal(rolePill(harness, root, '高档', 'low').props['aria-pressed'], 'false');
  clickEl(rolePill(harness, root, '高档', 'medium'));
  await root.settle();
  assert.equal(backend.posts.length, 1);
  assert.equal(backend.posts[0].thinkingEffort.fastEffort, 'low');
  assert.equal(backend.posts[0].thinkingEffort.elevatedEffort, 'medium');
  assert.equal(tierBadge(harness, root, 'medium'), '高档');
  assert.equal(tierBadge(harness, root, 'high'), '可选');

  clickEl(tierCard(harness, root, 'high'));
  await root.settle();
  clickEl(tierCard(harness, root, 'medium'));
  await root.settle();
  assert.equal(backend.posts.length, 3);
  const single = backend.posts[2].thinkingEffort;
  assert.deepEqual(single.allowedEfforts, ['low']);
  assert.equal(single.fastEffort, 'low');
  assert.equal(single.elevatedEffort, 'low');
  assert.equal(tierBadge(harness, root, 'low'), '锁定');
  assert.equal(rolePill(harness, root, '快档', 'low').props['aria-pressed'], 'true');
  assert.equal(rolePill(harness, root, '高档', 'low').props['aria-pressed'], 'true');

  clickEl(tierCard(harness, root, 'medium'));
  await root.settle();
  clickEl(rolePill(harness, root, '快档', 'medium'));
  await root.settle();
  const split = backend.posts[backend.posts.length - 1].thinkingEffort;
  assert.equal(split.fastEffort, 'medium');
  assert.equal(split.elevatedEffort, 'low');
  assert.equal(tierBadge(harness, root, 'medium'), '快档');
  assert.equal(tierBadge(harness, root, 'low'), '高档');

  const autoSwitchBox = checkboxByLabel(harness, root, '启用自动升降档');
  assert.equal(autoSwitchBox.props.checked, true);
  autoSwitchBox.props.onChange({ target: { checked: false } });
  await root.settle();
  const autoSwitchSaved = backend.posts[backend.posts.length - 1].thinkingEffort;
  assert.equal(autoSwitchSaved.autoSwitch, false);
});

test('思考强度：3 个滞回滑块范围/步进/值显示与 oninput 预览、onchange 保存', async () => {
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend);
  await root.settle();
  const downshift = sliderByLabel(harness, root, '连续机械步数达到 N 步才降档');
  assert.equal(downshift.props.min, 1);
  assert.equal(downshift.props.max, 5);
  assert.equal(downshift.props.step, 1);
  assert.equal(downshift.props.value, 2);
  const cooldown = sliderByLabel(harness, root, '升档后冷却期');
  assert.equal(cooldown.props.min, 1);
  assert.equal(cooldown.props.max, 6);
  assert.equal(cooldown.props.step, 1);
  assert.equal(cooldown.props.value, 3);
  const gate = sliderByLabel(harness, root, '对面车道未同步增量闸门');
  assert.equal(gate.props.min, 5000);
  assert.equal(gate.props.max, 200000);
  assert.equal(gate.props.step, 1000);
  assert.equal(gate.props.value, 60000);
  let text = textOf(harness.view(root));
  assert.ok(text.includes('2 步'));
  assert.ok(text.includes('3 步'));
  assert.ok(text.includes('60000 tokens'));
  assert.ok(text.includes('对面车道落后超限则暂不切'));
  assert.ok(text.includes('5000–200000'));
  assert.ok(text.includes('默认 60000'));

  sliderByLabel(harness, root, '连续机械步数达到 N 步才降档').props.onInput({ target: { value: '4' } });
  await flushImmediate();
  await root.settle();
  assert.equal(backend.posts.length, 0, 'oninput 只更新本地预览，不保存');
  assert.equal(sliderByLabel(harness, root, '连续机械步数达到 N 步才降档').props.value, 4);
  assert.ok(textOf(harness.view(root)).includes('4 步'));

  sliderByLabel(harness, root, '连续机械步数达到 N 步才降档').props.onChange({ target: { value: '4' } });
  await root.settle();
  assert.equal(backend.posts.length, 1);
  assert.equal(backend.posts[0].thinkingEffort.downshiftAfterSteadySteps, 4);
  assert.equal(sliderByLabel(harness, root, '连续机械步数达到 N 步才降档').props.value, 4);

  sliderByLabel(harness, root, '升档后冷却期').props.onChange({ target: { value: '5' } });
  await root.settle();
  assert.equal(backend.posts.length, 2);
  assert.equal(backend.posts[1].thinkingEffort.upshiftCooldownSteps, 5);
  assert.ok(textOf(harness.view(root)).includes('5 步'));

  sliderByLabel(harness, root, '对面车道未同步增量闸门').props.onInput({ target: { value: '24000' } });
  await flushImmediate();
  await root.settle();
  assert.equal(backend.posts.length, 2);
  assert.ok(textOf(harness.view(root)).includes('24000 tokens'));
  sliderByLabel(harness, root, '对面车道未同步增量闸门').props.onChange({ target: { value: '24000' } });
  await root.settle();
  assert.equal(backend.posts.length, 3);
  assert.equal(backend.posts[2].thinkingEffort.maxOtherLaneDeltaTokens, 24000);
  assert.ok(textOf(harness.view(root)).includes('24000 tokens'));
});

test('思考强度：8 个触发器芯片分主行（5）与单列补充行（3），点击可切换并保存', async () => {
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend);
  await root.settle();
  const allChips = findAll(harness.view(root), (el) => el.type === 'button' && typeof el.props['data-trigger'] === 'string');
  assert.equal(allChips.length, 8);
  assert.deepEqual(allChips.map((el) => el.props['data-trigger']), THINKING_TRIGGER_IDS);

  const view = harness.view(root);
  const mainRow = findAll(view, (el) => el.type === 'div' && Array.isArray(el.props.children) && textOf(el.props.children[0]) === '强制立即升档触发器（命中后 0ms 切高档）：');
  assert.equal(mainRow.length, 1, '应有一个主触发器行');
  const mainChips = findAll(mainRow[0], (el) => el.type === 'button' && typeof el.props['data-trigger'] === 'string');
  assert.equal(mainChips.length, 5, '主触发器行应有 5 个芯片');
  const extraRow = findAll(view, (el) => el.type === 'div' && Array.isArray(el.props.children) && textOf(el.props.children[0]) === '补充触发器（v0.8 对接）');
  assert.equal(extraRow.length, 1, '应有单列的补充触发器行');
  const extraChips = findAll(extraRow[0], (el) => el.type === 'button' && typeof el.props['data-trigger'] === 'string');
  assert.deepEqual(extraChips.map((el) => el.props['data-trigger']), ['tainted_session', 'handoff_resume', 'pixel_guess']);
  assert.equal(extraChips.length, 3, '补充触发器行应有 3 个芯片');

  assert.equal(textOf(triggerChip(harness, root, 'l3_foreground')), '✓ L3 前台接管');
  assert.equal(textOf(triggerChip(harness, root, 'procedure_repair')), '✓ procedure_save / 修复');
  assert.equal(textOf(triggerChip(harness, root, 'last_step_failed')), '✓ 上一步失败重试');
  assert.equal(textOf(triggerChip(harness, root, 'stagnant_screen')), '✓ 连续 2 步画面无变化');
  assert.equal(textOf(triggerChip(harness, root, 'outward_action')), '✓ 外部提交 (outward)');
  assert.equal(textOf(triggerChip(harness, root, 'tainted_session')), '✓ 污点会话');
  assert.equal(textOf(triggerChip(harness, root, 'handoff_resume')), '✓ 人工接管恢复');
  assert.equal(textOf(triggerChip(harness, root, 'pixel_guess')), '✓ 桌面纯像素定位');

  clickEl(triggerChip(harness, root, 'l3_foreground'));
  await root.settle();
  assert.equal(backend.posts.length, 1);
  const triggers1 = backend.posts[0].thinkingEffort.triggers;
  assert.deepEqual(Object.keys(triggers1).sort(), THINKING_TRIGGER_IDS.slice().sort());
  assert.equal(triggers1.l3_foreground, false);
  for (const id of THINKING_TRIGGER_IDS.filter((item) => item !== 'l3_foreground')) assert.equal(triggers1[id], true);
  assert.equal(textOf(triggerChip(harness, root, 'l3_foreground')), '+ L3 前台接管');
  assert.equal(triggerChip(harness, root, 'l3_foreground').props['aria-pressed'], 'false');

  clickEl(triggerChip(harness, root, 'tainted_session'));
  await root.settle();
  const triggers2 = backend.posts[1].thinkingEffort.triggers;
  assert.equal(triggers2.l3_foreground, false);
  assert.equal(triggers2.tainted_session, false);
  assert.equal(triggers2.pixel_guess, true);
  assert.equal(textOf(triggerChip(harness, root, 'tainted_session')), '+ 污点会话');
});

test('思考强度：每次操作立即 POST /thinking-effort，请求体含完整配置字段', async () => {
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend);
  await root.settle();
  clickEl(tierCard(harness, root, 'low'));
  await root.settle();
  const posts = postsTo(harness, API + '/thinking-effort');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].init.headers['content-type'], 'application/json');
  const body = bodyOf(posts[0]);
  assert.deepEqual(Object.keys(body), ['thinkingEffort']);
  const sent = body.thinkingEffort;
  assert.deepEqual(Object.keys(sent).sort(), [
    'allowSubagentOverride',
    'allowUnsupportedEfforts',
    'allowedEfforts',
    'autoSwitch',
    'downshiftAfterSteadySteps',
    'elevatedEffort',
    'fastEffort',
    'maxOtherLaneDeltaTokens',
    'triggers',
    'upshiftCooldownSteps',
  ].sort());
  assert.deepEqual(sent.allowedEfforts, ['low']);
  assert.equal(sent.fastEffort, 'low');
  assert.equal(sent.elevatedEffort, 'low');
  assert.equal(sent.allowUnsupportedEfforts, false);
  assert.equal(sent.autoSwitch, true);
  assert.equal(sent.downshiftAfterSteadySteps, 2);
  assert.equal(sent.upshiftCooldownSteps, 3);
  assert.equal(sent.maxOtherLaneDeltaTokens, 60000);
  assert.equal(sent.allowSubagentOverride, true);
  assert.deepEqual(Object.keys(sent.triggers).sort(), THINKING_TRIGGER_IDS.slice().sort());
  for (const id of THINKING_TRIGGER_IDS) assert.equal(sent.triggers[id], true);
  assert.ok(textOf(harness.view(root)).includes('已保存思考强度设置。'));
  assert.equal(tierBadge(harness, root, 'low'), '锁定');
});

test('思考强度：/plugin-status 的宿主支持、回退原因与最近决策显示在状态行', async () => {
  const backend = createThinkingBackend({
    model: null,
    hostSupported: false,
    activeModelSupportsEffort: null,
    fallbackReason: 'host_no_agent_model',
    lane: 'unsupported',
    config: { allowedEfforts: ['low'], fastEffort: 'low', elevatedEffort: 'low' },
    lastDecision: { lane: 'elevated', effort: 'high', reason: 'l3_foreground', at: '2026-12-31T12:00:00.000Z', mappedFrom: 'xhigh' },
  });
  const first = mountThinking(backend);
  await first.root.settle();
  const text = textOf(first.harness.view(first.root));
  assert.ok(text.includes('当前对话模型：未知（尚无活动会话）'));
  assert.ok(text.includes('当前模型未声明思考强度档位，本功能不生效（跟随宿主）'));
  assert.ok(text.includes('宿主支持：否'));
  assert.ok(text.includes('回退原因：host_no_agent_model'));
  assert.ok(text.includes('最近一次决策：lane=elevated / effort=high / reason=l3_foreground / at=2026-12-31T12:00:00.000Z / mappedFrom=xhigh'));
  assert.ok(text.includes('宿主/模型不支持自动升降档，已降级为跟随宿主：host_no_agent_model'));

  const backend2 = createThinkingBackend({});
  const second = mountThinking(backend2);
  await second.root.settle();
  const text2 = textOf(second.harness.view(second.root));
  assert.ok(text2.includes('当前对话模型：deepseek/deepseek-chat'));
  assert.ok(text2.includes('声明档位：low、high'));
  assert.ok(text2.includes('当前基线档位：high'));
  assert.ok(text2.includes('宿主支持：是'));
  assert.ok(text2.includes('回退原因：无'));
  assert.ok(text2.includes('最近一次决策：暂无'));
  assert.equal(text2.includes('当前模型未声明思考强度档位，本功能不生效（跟随宿主）'), false);
});

test('思考强度：面板不含「实时调度试演」与「JSON 预览」，也没有模拟模型下拉或主题切换按钮', async () => {
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend);
  await root.settle();
  const view = harness.view(root);
  const text = textOf(view);
  assert.equal(text.includes('实时调度试演'), false);
  assert.equal(text.includes('JSON 预览'), false);
  assert.equal(findAll(view, (el) => el.type === 'select').length, 0, '不提供模拟当前模型下拉');
  assert.equal(findAll(view, (el) => el.type === 'button' && /主题/.test(textOf(el))).length, 0, '不提供主题切换按钮');
  assert.equal(CLIENT_SOURCE.includes('实时调度试演'), false);
  assert.equal(CLIENT_SOURCE.includes('JSON 预览'), false);
});

test('思考强度：内联样式只用 DSH 主题变量着色，不写死深色背景/文字色', async () => {
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend);
  await root.settle();
  const styledNodes = findAll(harness.view(root), (el) => Boolean(el.props) && typeof el.props.style === 'object' && el.props.style !== null);
  assert.ok(styledNodes.length > 0);
  const colors = collectStyleColors(harness, root);
  const textColors = colors.filter((entry) => entry.path.endsWith('.color'));
  assert.ok(textColors.length > 0, '应有显式文字色样式');
  for (const entry of textColors) {
    assert.ok(entry.color === 'inherit' || entry.color.includes('var(--dsw-alias-'), '文字样式 ' + entry.path + ' 写死了颜色：' + entry.color);
  }
  const serialized = JSON.stringify(styledNodes.map((node) => node.props.style));
  for (const variable of [
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-bg-layer-2',
    '--dsw-alias-border-l1',
    '--dsw-alias-border-l2',
    '--dsw-alias-label-primary',
    '--dsw-alias-brand-primary',
  ]) {
    assert.ok(serialized.includes(variable), '应使用主题变量 ' + variable);
  }
  assert.equal(serialized.includes('#0b0e14'), false);
  assert.equal(serialized.includes('#131722'), false);
  assert.equal(serialized.includes('rgba(0, 0, 0'), false);
});

test('思考强度：保存失败时显示中文 message、回滚本地配置且不阻塞其它卡片', async () => {
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend);
  await root.settle();
  const message = 'downshiftAfterSteadySteps 必须是 1–5 的整数';
  backend.failNextPost(message);
  clickEl(triggerChip(harness, root, 'l3_foreground'));
  await root.settle();
  assert.deepEqual(textsByRole(harness, root, 'alert'), [message]);
  const alertNode = findAll(harness.view(root), (el) => Boolean(el.props) && el.props.role === 'alert')[0];
  assert.ok(String(alertNode.props.style.color).includes('var(--dsw-alias-state-error-primary'));
  const text = textOf(harness.view(root));
  assert.ok(text.includes('大模型可用思考档位池'));
  assert.ok(text.includes('调度角色与缓存滞回规则'));
  assert.equal(textOf(triggerChip(harness, root, 'l3_foreground')), '✓ L3 前台接管', '失败后回滚到上次成功配置');
  clickEl(triggerChip(harness, root, 'l3_foreground'));
  await root.settle();
  assert.deepEqual(textsByRole(harness, root, 'alert'), []);
  assert.equal(textOf(triggerChip(harness, root, 'l3_foreground')), '+ L3 前台接管');
});

test('思考强度：面板打开时读取 GET /thinking-effort 与 /plugin-status，轮询刷新状态并在卸载时清理定时器', async () => {
  const timers: FakeTimer[] = [];
  const backend = createThinkingBackend({});
  const { harness, root } = mountThinking(backend, { timers });
  await root.settle();
  assert.equal(timers.length, 1, '面板应创建一个轮询定时器');
  assert.ok(callsTo(harness, API + '/thinking-effort').length >= 1);
  assert.ok(callsTo(harness, API + '/plugin-status').length >= 1);
  assert.ok(textOf(harness.view(root)).includes('最近一次决策：暂无'));
  const before = harness.calls.length;
  backend.setLastDecision({ lane: 'fast', effort: 'low', reason: 'steady_downshift', at: '2026-12-31T12:05:00.000Z' });
  timers[0].fn();
  await flushImmediate();
  await root.settle();
  assert.ok(harness.calls.length > before);
  assert.ok(callsTo(harness, API + '/thinking-effort').length >= 2);
  assert.ok(callsTo(harness, API + '/plugin-status').length >= 2);
  assert.ok(textOf(harness.view(root)).includes('最近一次决策：lane=fast / effort=low / reason=steady_downshift / at=2026-12-31T12:05:00.000Z'));
  root.unmount();
  assert.equal(timers[0].cleared, true, '卸载时应清理轮询定时器');
  const afterUnmount = harness.calls.length;
  timers[0].fn();
  await flushImmediate();
  assert.equal(harness.calls.length, afterUnmount, '卸载后定时器回调不应再请求');
});

test('思考强度：优先使用 GET /thinking-effort 返回的 presets/tiers，缺失时用本地兜底', async () => {
  const serverTiers = [
    { id: 'low', label: 'LOW!', cn: '低档', desc: '服务端自定义' },
    { id: 'high', label: 'HIGH!', cn: '高档', desc: '服务端自定义' },
  ];
  const serverPresets = [{ id: 'dual', label: '服务端双车道', allowedEfforts: ['medium', 'high'] }];
  const backend = createThinkingBackend({
    model: thinkingModel({ efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] }),
    tiers: serverTiers,
    presets: serverPresets,
  });
  const { harness, root } = mountThinking(backend);
  await root.settle();
  let text = textOf(harness.view(root));
  assert.ok(text.includes('LOW!'));
  assert.ok(text.includes('低档'));
  assert.ok(text.includes('服务端自定义'));
  assert.equal(findAll(harness.view(root), (el) => el.type === 'button' && textOf(el) === '服务端双车道').length, 1);
  clickButton(harness, root, '服务端双车道');
  await root.settle();
  assert.deepEqual(backend.posts[0].thinkingEffort.allowedEfforts, ['medium', 'high']);

  const fallbackBackend = createThinkingBackend({
    model: thinkingModel({ efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] }),
  });
  const second = mountThinking(fallbackBackend);
  await second.root.settle();
  const view2 = second.harness.view(second.root);
  const presetLabels = findAll(view2, (el) => el.type === 'button' && typeof el.props['data-preset'] === 'string').map((el) => textOf(el));
  assert.deepEqual(presetLabels, [
    '推荐双车道 (low + high)',
    '极速双档 (minimal + high)',
    '三档阶梯 (low/med/high)',
    '全部点亮',
    '清空 (跟随宿主)',
  ]);
  assert.deepEqual(tierIds(second.harness, second.root), ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('思考强度：强行点亮未声明档位时角色卡显示映射预览（mappedFrom）', async () => {
  const backend = createThinkingBackend({
    model: thinkingModel({ efforts: [{ id: 'low' }, { id: 'high' }] }),
    config: { allowedEfforts: ['minimal', 'high'], allowUnsupportedEfforts: true, fastEffort: 'minimal', elevatedEffort: 'high' },
  });
  const { harness, root } = mountThinking(backend);
  await root.settle();
  assert.equal(tierBadge(harness, root, 'minimal'), '快档');
  assert.equal(tierBadge(harness, root, 'high'), '高档');
  assert.ok(textOf(tierCard(harness, root, 'minimal')).includes('映射为 low'));
  assert.ok(textOf(harness.view(root)).includes('已点亮 2 档'));
});
