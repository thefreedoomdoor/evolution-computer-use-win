import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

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

function createClientHarness() {
  const runtime = createReactRuntime();
  const calls: FetchCall[] = [];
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
    view(root: Json): Json { return runtime.expand(root.tree); },
  };
}

type Harness = ReturnType<typeof createClientHarness>;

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
