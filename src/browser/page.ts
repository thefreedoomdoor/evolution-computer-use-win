import type { Cdp } from './cdp.ts';
import { PAGE_LIB } from './pageLib.ts';
import { diffControls, diffTextLines, formatControlDelta } from '../shared/delta.ts';
import { CLEAR_OBSERVER_DIRTY_SCRIPT, MUTATION_OBSERVER_SCRIPT, PageFastState, READ_OBSERVER_STATE_SCRIPT, type ObserverState } from './fastLoop.ts';
import { isWebAddress, WEB_ONLY, type Anchor, type Condition, type ExtractSpec, type Target } from '../procedures/format.ts';

export interface Control { ref: number; role: string; name: string; view: boolean; value: string }
interface Snapshot { url: string; title: string; controls: Control[]; text: string }
export type Row = Record<string, string>;
export type OverlayMode = 'none' | 'som' | 'grid';
export type GridPreset = '12x8' | '8x6';
export interface ShotOverlayOptions { overlay: OverlayMode; grid?: GridPreset }
/** One element marked on a SoM screenshot; x/y/w/h are screenshot pixels (CSS rect × devicePixelRatio). */
export interface OverlayMark { ref: number; role: string; name: string; x: number; y: number; w: number; h: number }
export interface ShotOverlayResult { png: Buffer; text: string; marks?: OverlayMark[] }
/** A JavaScript dialog (alert/confirm/prompt/beforeunload) that opened; the tool dismisses it so the page keeps working. */
export interface DialogNote { type: string; message: string; accepted: boolean; prompt?: string }

const GRID_PRESETS: Record<GridPreset, { cols: number; rows: number; text: string }> = {
  '12x8': { cols: 12, rows: 8, text: '已叠加 12×8 网格（列 A–L，行 1–8）；用格子编号（如 D4）指出位置。' },
  '8x6': { cols: 8, rows: 6, text: '已叠加 8×6 网格（列 A–H，行 1–6）；用格子编号（如 C3）指出位置。' },
};

/** The compact index that goes with a SoM screenshot: one `[ref] role name` line per mark. */
export function formatSomIndex(marks: OverlayMark[]): string {
  if (!marks.length) return '画面中没有可标注的可点元素；可先 page_read 查看页面。';
  return [
    `画面标注了 ${marks.length} 个可点元素；看编号用 page_click(ref) 点击（ref 即图中的 [编号]）：`,
    ...marks.map(mark => `[${mark.ref}] ${mark.role} ${mark.name}`.trimEnd()),
  ].join('\n');
}

/** Everything one tab can do; the procedure engine's `Driver` is the anchor-only part of it. */
export interface Page {
  open(url: string): Promise<void>;
  read(options?: { page?: number; ref?: number }): Promise<string>;
  /** Compact semantic diff (+ / ~ / -) of interactive controls since the previous read/delta on the same URL. */
  delta?(): Promise<string>;
  brief(): Promise<string>;
  /** Just the current page's `title · url`, read cheaply; the same first line brief() gives, without walking the DOM. */
  location(): Promise<string>;
  click(target: Target): Promise<void>;
  type(target: Target, text: string): Promise<void>;
  press(key: string): Promise<void>;
  scroll(direction: 'up' | 'down', target?: Target): Promise<void>;
  wait(condition: Condition, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  has(condition: Condition): Promise<boolean>;
  extract(spec: ExtractSpec): Promise<Row[]>;
  evaluate(script: string, args: Record<string, unknown>): Promise<unknown>;
  shot(): Promise<Buffer>;
  /** Screenshot plus a temporary SoM or coordinate-grid overlay; it is removed before this resolves, even on failure. */
  shotOverlay?(options: ShotOverlayOptions): Promise<ShotOverlayResult>;
  bringToFront(): Promise<void>;
  /** JavaScript dialogs that opened since the last call; each was already dismissed so the page does not hang. */
  takeDialogs(): DialogNote[];
  /** Semantic anchor of the element the last click/type targeted (from the last snapshot); consumed by the audit hook. */
  takeAnchor?(): Anchor | undefined;
}

const UNINVOKED_FUNCTION_RE = /^(?:async\s+)?(?:function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;
/** True when `script` looks like a standalone arrow/function expression passed instead of a function body. */
export function isUninvokedFunction(script: string): boolean {
  return UNINVOKED_FUNCTION_RE.test(script.trim());
}

const PER_PAGE = 40, TEXT_BUDGET = 1200;
const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 }, Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 }, Delete: { code: 'Delete', keyCode: 46 }, Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 }, ArrowLeft: { code: 'ArrowLeft', keyCode: 37 }, ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 },
};
export const PAGE_KEYS = Object.keys(KEYS);

export const describeAnchor = (anchor: Anchor) => [anchor.role, anchor.name && `「${anchor.name}」`, anchor.text && `文字「${anchor.text}」`, anchor.css && `选择器 ${anchor.css}`, anchor.testId && `testId ${anchor.testId}`, anchor.nth && `第 ${anchor.nth + 1} 个`].filter(Boolean).join(' ');
const describeTarget = (target: Target) => 'ref' in target ? `编号 ${target.ref}` : describeAnchor(target.anchor);
const missing = (target: Target) => new Error('ref' in target
  ? `编号 ${target.ref} 对应的元素已经不在页面上了，先 page_read 再用新编号`
  : `页面上找不到 ${describeAnchor(target.anchor)}`);

/** One numbered line per control, `perPage` of them, then the text the agent can see; what `page_read` returns. */
export function formatRead(snapshot: Snapshot, page = 1, perPage = PER_PAGE, textBudget = TEXT_BUDGET): string {
  const pages = Math.max(1, Math.ceil(snapshot.controls.length / perPage));
  const current = Math.min(pages, Math.max(1, Math.trunc(Number.isFinite(page) ? page : 1)));
  const shown = snapshot.controls.slice((current - 1) * perPage, current * perPage);
  const lines = [`${snapshot.title || '（无标题）'} · ${snapshot.url}`];
  for (const control of shown) lines.push(`[${control.ref}] ${control.role} ${control.name}${control.value ? ` = ${control.value}` : ''}${control.view ? '' : '（屏外）'}`);
  if (!snapshot.controls.length) lines.push('（没有可操作的元素）');
  if (pages > 1) lines.push(`（控件第 ${current}/${pages} 页；${current < pages ? `page=${current + 1} 看后面` : '已是最后一页'}）`);
  if (snapshot.text) lines.push('—— 页面文字 ——', snapshot.text.length > textBudget ? snapshot.text.slice(0, textBudget) + '…' : snapshot.text);
  return lines.join('\n');
}

export function createPage(cdp: Cdp): Page {
  // A new document restarts the page's numbering; carrying the highest number seen keeps an old number from ever naming another element.
  let highest = 0;
  /** The last full snapshot taken on the current page, used to compute compact semantic deltas. */
  let lastSnapshot: Snapshot | undefined;
  /** Anchor of the element the last click/type targeted; the tool layer hands it to the audit/auto-distill hook. */
  let lastAnchor: Anchor | undefined;
  /** Event-driven fast-loop cache keyed by document URL + MutationObserver version. */
  const fastState = new PageFastState<Snapshot>();
  /** The last brief() and the URL it was taken at: a step that did not navigate reuses it instead of re-walking the DOM. */
  let briefCache: { url: string; text: string } | undefined;
  // A JS dialog blocks the page until it is answered; left alone it hangs every later Runtime.evaluate until the CDP
  // timeout. Answer it as a person dismissing a stray popup (Cancel for confirm/prompt, OK for alert), and keep it so the
  // tool can tell the agent what it said — accepting a confirm could trigger the action the dialog was asking about.
  const dialogs: DialogNote[] = [];
  cdp.on((method, params) => {
    if (method !== 'Page.javascriptDialogOpening') return;
    const type = typeof params.type === 'string' ? params.type : 'alert';
    const message = typeof params.message === 'string' ? params.message : '';
    const accept = type === 'alert' || type === 'beforeunload';
    dialogs.push({ type, message, accepted: accept });
    void cdp.send('Page.handleJavaScriptDialog', { accept }).catch(() => { /* the dialog already closed */ });
  });
  async function call<T>(expression: string): Promise<T> {
    const result = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
      expression: `(() => {window.__evolutionCUBase = ${highest};${PAGE_LIB};\nreturn (${expression});\n})()`, returnByValue: true, awaitPromise: true,
    });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value as T;
  }
  async function locationText(): Promise<string> {
    const here = await call<{ title: string; url: string }>('({ title: document.title, url: location.href })');
    return `${here.title || '（无标题）'} · ${here.url}`;
  }
  async function snapshot(ref?: number): Promise<Snapshot> {
    if (ref !== undefined && !Number.isSafeInteger(ref)) throw new Error(`编号 ${String(ref)} 不是有效的元素编号`);
    const data = await call<Snapshot | { missing: true }>(`window.__evolutionCU.snapshot(${JSON.stringify(ref ?? null)}, ${TEXT_BUDGET})`);
    if ('missing' in data) throw missing({ ref: ref! });
    highest = data.controls.reduce((top, control) => Number.isSafeInteger(control.ref) && control.ref > top ? control.ref : top, highest);
    return data;
  }
  /** Anchor of a click/type target: the anchor itself, or role+name from the snapshot that numbered its ref. */
  async function anchorFor(target: Target): Promise<Anchor | undefined> {
    if ('anchor' in target) return { ...target.anchor };
    let control = lastSnapshot?.controls.find(control => control.ref === target.ref);
    if (!control) {
      try { const fresh = await snapshot(); lastSnapshot = fresh; control = fresh.controls.find(control => control.ref === target.ref); } catch { return undefined; }
    }
    if (!control) return undefined;
    const anchor: Anchor = {};
    if (control.role) anchor.role = control.role;
    if (control.name) anchor.name = control.name;
    return anchor.role || anchor.name ? anchor : undefined;
  }
  async function pointOf(target: Target): Promise<{ x: number; y: number }> {
    const point = await call<{ x: number; y: number } | { covered: true; by: string } | null>(`window.__evolutionCU.point(${JSON.stringify(target)})`);
    if (!point) throw missing(target);
    if ('covered' in point) throw new Error(`${describeTarget(target)} 被别的东西挡住了（${point.by}），先关掉它或滚动一下`);
    return point;
  }
  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) => cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, pointerType: 'mouse', ...extra });
  async function has(condition: Condition): Promise<boolean> { return await call<boolean>(`window.__evolutionCU.has(${JSON.stringify(condition)})`); }
  return {
    async open(url) {
      if (!isWebAddress(url)) throw new Error(WEB_ONLY);
      briefCache = undefined;
      lastSnapshot = undefined;
      fastState.invalidate();
      await cdp.send('Page.enable');
      let release = () => {};
      const loaded = new Promise<void>(resolve => {
        const timer = setTimeout(() => { release(); resolve(); }, 15_000);
        const off = cdp.on(method => { if (method === 'Page.loadEventFired') { release(); resolve(); } });
        release = () => { clearTimeout(timer); off(); };
      });
      try {
        const navigated = await cdp.send<{ errorText?: string }>('Page.navigate', { url });
        if (navigated.errorText) throw new Error(`打不开 ${url}：${navigated.errorText}`);
        await loaded;
      } finally { release(); }
    },
    async read({ page = 1, ref } = {}) {
      const snap = await snapshot(ref);
      if (ref === undefined) lastSnapshot = snap;
      return formatRead(snap, page);
    },
    async delta() {
      // Fast-loop path: if a MutationObserver is installed and reports clean state at the same URL,
      // skip re-walking the DOM and return in O(1) directly from memory.
      let obs: ObserverState | null = null;
      try {
        const res = await cdp.send<{ result?: { value?: ObserverState | null } }>('Runtime.evaluate', {
          expression: READ_OBSERVER_STATE_SCRIPT, returnByValue: true,
        });
        obs = res.result?.value ?? null;
      } catch { /* fall back to direct snapshot */ }
      if (obs && fastState.isFresh(obs) && fastState.cached) {
        const header = `${fastState.cached.value.title || '（无标题）'} · ${fastState.cached.value.url}`;
        return `${header}\n（无控件变化；未变 ${fastState.cached.value.controls.length}）`;
      }

      const prev = lastSnapshot;
      const next = await snapshot();
      lastSnapshot = next;
      let storedVersion = obs?.version ?? 0;
      try {
        const installed = await cdp.send<{ result?: { value?: { version?: number } } }>('Runtime.evaluate', {
          expression: MUTATION_OBSERVER_SCRIPT, returnByValue: true,
        });
        await cdp.send('Runtime.evaluate', { expression: CLEAR_OBSERVER_DIRTY_SCRIPT, returnByValue: true });
        if (typeof installed.result?.value?.version === 'number') {
          storedVersion = installed.result.value.version;
        }
      } catch { /* observer is best-effort optimization */ }
      fastState.store(next.url, storedVersion, next);
      const header = `${next.title || '（无标题）'} · ${next.url}`;
      if (!prev || prev.url !== next.url) {
        return formatRead(next, 1, 20, 400);
      }
      const diff = diffControls(prev.controls, next.controls);
      const textDiff = diffTextLines(prev.text, next.text);
      return formatControlDelta(header, diff, {
        titleChanged: { from: prev.title || '（无标题）', to: next.title || '（无标题）' },
        textDiff,
      });
    },
    async brief() {
      // Within one URL the controls and text only change when the page itself does something; a click that navigates
      // changes the URL, so the cache is keyed by URL and a no-op step reuses the last brief instead of re-walking the DOM.
      const here = await locationText();
      if (briefCache && briefCache.url === here) return briefCache.text;
      const text = formatRead(await snapshot(), 1, 15, 300);
      briefCache = { url: here, text };
      return text;
    },
    async location() { return await locationText(); },
    async click(target) {
      briefCache = undefined;
      lastAnchor = await anchorFor(target);
      const { x, y } = await pointOf(target);
      await mouse('mouseMoved', x, y, { button: 'none', clickCount: 0 });
      await mouse('mousePressed', x, y, { buttons: 1 });
      await mouse('mouseReleased', x, y);
    },
    async type(target, text) {
      briefCache = undefined;
      lastAnchor = await anchorFor(target);
      const focused = await call<'ok' | 'missing' | 'unfocusable' | 'select'>(`window.__evolutionCU.focus(${JSON.stringify(target)})`);
      if (focused === 'missing') throw missing(target);
      if (focused === 'select') throw new Error(`${describeTarget(target)} 是下拉框，不能直接输入文字；用 page_eval 设置值并触发 change（或先 page_click 再选择）`);
      if (focused === 'unfocusable') throw new Error(`${describeTarget(target)} 这个元素不能输入`);
      await cdp.send('Input.insertText', { text });
    },
    async press(key) {
      briefCache = undefined;
      const spec = Object.hasOwn(KEYS, key) ? KEYS[key] : undefined;
      if (!spec) throw new Error(`不认识按键 ${key}，可用：${PAGE_KEYS.join('、')}`);
      const base = { key, code: spec.code, windowsVirtualKeyCode: spec.keyCode, nativeVirtualKeyCode: spec.keyCode };
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(spec.text ? { text: spec.text } : {}) });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    },
    async scroll(direction, target) {
      briefCache = undefined;
      const { x, y } = target ? await pointOf(target) : await call<{ x: number; y: number }>('({ x: innerWidth / 2, y: innerHeight / 2 })');
      await mouse('mouseWheel', x, y, { button: 'none', clickCount: 0, deltaX: 0, deltaY: direction === 'down' ? 600 : -600 });
    },
    async wait(condition, timeoutMs, signal) {
      const deadline = Date.now() + timeoutMs;
      let lastError = '';
      for (;;) {
        signal?.throwIfAborted();
        try { if (await has(condition)) return; } catch (error) { lastError = error instanceof Error ? error.message : String(error); /* the page may be between documents */ }
        if (Date.now() >= deadline) throw new Error(`等了 ${Math.round(timeoutMs / 1000)} 秒没等到${lastError ? `（最后一次出错：${lastError}）` : ''}`);
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    },
    has,
    async extract(spec) { return await call<Row[]>(`window.__evolutionCU.extract(${JSON.stringify(spec)})`); },
    async evaluate(script, args) {
      briefCache = undefined;
      const result = await cdp.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>('Runtime.evaluate', {
        expression: `(() => { let t; return Promise.race([(async (args) => {\n${script}\n})(${JSON.stringify(args)}), new Promise((_, reject) => { t = setTimeout(() => reject(new Error('页面脚本超过十秒没有结束')), 10000); })]).finally(() => clearTimeout(t)); })()`, returnByValue: true, awaitPromise: true, timeout: 10_000,
      });
      if (result.exceptionDetails) throw new Error(`页面脚本出错：${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`);
      if (result.result.value === undefined && isUninvokedFunction(script)) {
        throw new Error('page_eval 按 async 函数体执行，不要传未调用的 () => ... 或 function()；请直接写语句并用 return 返回值（例如：return document.body.innerText）。');
      }
      return result.result.value ?? null;
    },
    async shot() { return Buffer.from((await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })).data, 'base64'); },
    async shotOverlay(options) {
      const overlay = options?.overlay;
      if (overlay !== 'none' && overlay !== 'som' && overlay !== 'grid') {
        throw new Error(`不认识的叠加层 ${String(overlay)}，可用：none、som、grid`);
      }
      const capture = async () => Buffer.from((await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })).data, 'base64');
      if (overlay === 'none') return { png: await capture(), text: '' };

      const presetName = options.grid ?? '12x8';
      const preset = overlay === 'grid' && Object.hasOwn(GRID_PRESETS, presetName) ? GRID_PRESETS[presetName] : undefined;
      if (overlay === 'grid' && !preset) throw new Error(`不认识的网格 ${String(presetName)}，可用：12x8、8x6`);

      let marks: OverlayMark[] | undefined;
      let text: string;
      try {
        if (overlay === 'som') {
          const drawn = await call<{ dpr?: number; marks?: Array<{ ref: number; role: string; name: string; x: number; y: number; w: number; h: number }> }>('window.__evolutionCU.somOverlay()');
          const dpr = Number(drawn?.dpr) > 0 ? Number(drawn.dpr) : 1;
          marks = (Array.isArray(drawn?.marks) ? drawn.marks : []).map(mark => ({
            ref: Number(mark.ref), role: String(mark.role ?? ''), name: String(mark.name ?? ''),
            x: Math.round(Number(mark.x) * dpr), y: Math.round(Number(mark.y) * dpr),
            w: Math.max(1, Math.round(Number(mark.w) * dpr)), h: Math.max(1, Math.round(Number(mark.h) * dpr)),
          }));
          text = formatSomIndex(marks);
        } else {
          await call(`window.__evolutionCU.gridOverlay(${preset!.cols}, ${preset!.rows})`);
          text = preset!.text;
        }
        const png = await capture();
        return marks ? { png, text, marks } : { png, text };
      } finally {
        try { await call('window.__evolutionCU.clearOverlay()'); } catch { /* the page navigated or closed during capture */ }
      }
    },
    async bringToFront() { await cdp.send('Page.bringToFront'); },
    takeDialogs() { return dialogs.splice(0, dialogs.length); },
    takeAnchor() { const anchor = lastAnchor; lastAnchor = undefined; return anchor; },
  };
}
