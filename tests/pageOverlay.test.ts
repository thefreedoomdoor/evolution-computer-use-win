// tests/pageOverlay.test.ts
// Browser screenshot overlays (SoM marks + coordinate grid). Two layers are tested without any real browser:
// 1) shotOverlay orchestration through a fake CDP connection (inject -> capture -> remove in finally);
// 2) the real PAGE_LIB overlay functions against a small hand-built DOM (labels, clipping, observer rollback).
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { createPage } from '../src/browser/page.ts';
import type { Cdp } from '../src/browser/cdp.ts';
import { PAGE_LIB } from '../src/browser/pageLib.ts';

interface Sent { method: string; params: Record<string, unknown> }
type Handler = (method: string, params: Record<string, unknown>) => unknown;

function fakeCdp(answer: Handler) {
  const sent: Sent[] = [];
  const listeners = new Set<unknown>();
  const cdp: Cdp = {
    async send(method, params = {}) { sent.push({ method, params }); return await answer(method, params) as never; },
    on(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close() {}, closed: false,
  };
  return { cdp, sent };
}

const PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]).toString('base64');
const value = (v: unknown) => ({ result: { value: v } });
/** Values returned from the vm sandbox have another realm's prototypes; copy them before deepStrictEqual. */
const plain = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
/** The call expression createPage wraps in Runtime.evaluate, e.g. window.__evolutionCU.somOverlay(). */
function evalCall(entry: Sent): string {
  const expression = String(entry.params.expression ?? '');
  const at = expression.lastIndexOf('return (');
  if (at < 0) return '';
  return expression.slice(at + 'return ('.length).replace(/\);\n\}\)\(\)\s*$/, '');
}

test('shot keeps returning the raw screenshot buffer and sends no overlay script', async () => {
  const { cdp, sent } = fakeCdp(method => method === 'Page.captureScreenshot' ? { data: PNG_B64 } : {});
  const png = await createPage(cdp).shot();
  assert.equal(Buffer.isBuffer(png), true);
  assert.equal(png.toString('base64'), PNG_B64);
  assert.deepEqual(sent.map(entry => entry.method), ['Page.captureScreenshot']);
  assert.deepEqual(sent[0].params, { format: 'png' });
});

test('overlay none keeps the plain screenshot path with empty text and no marks', async () => {
  const { cdp, sent } = fakeCdp(method => method === 'Page.captureScreenshot' ? { data: PNG_B64 } : {});
  const page = createPage(cdp);
  const result = await page.shotOverlay!({ overlay: 'none' });
  assert.equal(result.png.toString('base64'), PNG_B64);
  assert.equal(result.text, '');
  assert.equal(result.marks, undefined);
  assert.equal('marks' in result, false);
  assert.deepEqual(sent.map(entry => entry.method), ['Page.captureScreenshot']);
});

test('som injects before capture, maps marks to screenshot pixels with dpr, and removes in finally', async () => {
  const marks = [
    { ref: 3, role: 'button', name: '提交', x: 10.4, y: 20.2, w: 30.1, h: 15.6 },
    { ref: 7, role: 'link', name: '首页', x: 0, y: 0, w: 5, h: 5 },
    { ref: 9, role: 'textbox', name: '', x: 2, y: 3, w: 0.2, h: 0.2 },
  ];
  const { cdp, sent } = fakeCdp((method, params) => {
    if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
    if (method === 'Runtime.evaluate' && String(params.expression).endsWith('return (window.__evolutionCU.somOverlay());\n})()')) return value({ dpr: 2, marks });
    return value(undefined);
  });
  const result = await createPage(cdp).shotOverlay!({ overlay: 'som' });
  assert.equal(sent.length, 3);
  assert.equal(evalCall(sent[0]), 'window.__evolutionCU.somOverlay()');
  assert.equal(sent[1].method, 'Page.captureScreenshot');
  assert.equal(sent[2].method, 'Runtime.evaluate');
  assert.equal(evalCall(sent[2]), 'window.__evolutionCU.clearOverlay()');
  assert.equal(result.png.toString('base64'), PNG_B64);
  assert.deepEqual(result.marks, [
    { ref: 3, role: 'button', name: '提交', x: 21, y: 40, w: 60, h: 31 },
    { ref: 7, role: 'link', name: '首页', x: 0, y: 0, w: 10, h: 10 },
    { ref: 9, role: 'textbox', name: '', x: 4, y: 6, w: 1, h: 1 },
  ]);
  assert.equal(result.text, [
    '画面标注了 3 个可点元素；看编号用 page_click(ref) 点击（ref 即图中的 [编号]）：',
    '[3] button 提交',
    '[7] link 首页',
    '[9] textbox',
  ].join('\n'));
});

test('som with no marks still cleans up and explains the empty index', async () => {
  const { cdp, sent } = fakeCdp((method, params) => {
    if (method === 'Page.captureScreenshot') return { data: PNG_B64 };
    if (method === 'Runtime.evaluate' && String(params.expression).endsWith('return (window.__evolutionCU.somOverlay());\n})()')) return value({ dpr: 0, marks: [] });
    return value(undefined);
  });
  const result = await createPage(cdp).shotOverlay!({ overlay: 'som' });
  assert.deepEqual(result.marks, []);
  assert.equal(result.text, '画面中没有可标注的可点元素；可先 page_read 查看页面。');
  assert.equal(evalCall(sent[2]), 'window.__evolutionCU.clearOverlay()');
});

test('a failed capture still removes the som overlay and keeps the original error', async () => {
  let cleanupError: Error | undefined;
  const { cdp, sent } = fakeCdp((method, params) => {
    const expression = String(params.expression ?? '');
    if (method === 'Page.captureScreenshot') throw new Error('capture failed');
    if (method === 'Runtime.evaluate' && expression.endsWith('return (window.__evolutionCU.somOverlay());\n})()')) {
      return value({ dpr: 1, marks: [{ ref: 1, role: 'button', name: '好', x: 1, y: 2, w: 3, h: 4 }] });
    }
    if (method === 'Runtime.evaluate' && expression.endsWith('return (window.__evolutionCU.clearOverlay());\n})()') && cleanupError) throw cleanupError;
    return value(undefined);
  });
  await assert.rejects(createPage(cdp).shotOverlay!({ overlay: 'som' }), /^Error: capture failed$/);
  assert.equal(evalCall(sent[sent.length - 1]), 'window.__evolutionCU.clearOverlay()');
  cleanupError = new Error('cleanup failed');
  await assert.rejects(createPage(cdp).shotOverlay!({ overlay: 'som' }), /^Error: capture failed$/);
});

test('grid defaults to 12x8, supports 8x6, and removes its overlay afterwards', async () => {
  const { cdp, sent } = fakeCdp(method => method === 'Page.captureScreenshot' ? { data: PNG_B64 } : value(undefined));
  const page = createPage(cdp);
  const wide = await page.shotOverlay!({ overlay: 'grid' });
  assert.equal(evalCall(sent[0]), 'window.__evolutionCU.gridOverlay(12, 8)');
  assert.equal(wide.text, '已叠加 12×8 网格（列 A–L，行 1–8）；用格子编号（如 D4）指出位置。');
  assert.equal(wide.marks, undefined);
  assert.equal(evalCall(sent[2]), 'window.__evolutionCU.clearOverlay()');
  const small = await page.shotOverlay!({ overlay: 'grid', grid: '8x6' });
  assert.equal(evalCall(sent[3]), 'window.__evolutionCU.gridOverlay(8, 6)');
  assert.equal(small.text, '已叠加 8×6 网格（列 A–H，行 1–6）；用格子编号（如 C3）指出位置。');
  assert.equal(evalCall(sent[5]), 'window.__evolutionCU.clearOverlay()');
});

test('unknown overlay or grid values are rejected before any CDP call', async () => {
  const { cdp, sent } = fakeCdp(() => ({}));
  const page = createPage(cdp);
  await assert.rejects(page.shotOverlay!({ overlay: 'heat' as never }), (error: unknown) => {
    assert.equal((error as Error).message, '不认识的叠加层 heat，可用：none、som、grid');
    return true;
  });
  await assert.rejects(page.shotOverlay!({ overlay: 'grid', grid: '4x4' as never }), (error: unknown) => {
    assert.equal((error as Error).message, '不认识的网格 4x4，可用：12x8、8x6');
    return true;
  });
  assert.deepEqual(sent, []);
});

// ---- PAGE_LIB overlay behaviour against a hand-built DOM ----
type Rect = { left: number; top: number; width: number; height: number };
type Box = Rect & { right: number; bottom: number };
const rect = (left: number, top: number, width: number, height: number): Rect => ({ left, top, width, height });
const boxed = (r: Rect): Box => ({ ...r, right: r.left + r.width, bottom: r.top + r.height });

interface FakeStyle { [key: string]: string }
interface FakeEl {
  tagName: string; _attrs: Record<string, string>; _children: FakeEl[]; _rect: Rect; _matches: boolean;
  style: FakeStyle; parentNode: FakeEl | null; shadowRoot: null; labels: never[]; isConnected: boolean;
  innerText: string; textContent: string; value: string; type: string; isContentEditable: boolean;
  ownerDocument: FakeDoc;
  getAttribute(key: string): string | null;
  setAttribute(key: string, value: string): void;
  getBoundingClientRect(): Box;
  getClientRects(): Box[];
  querySelectorAll(selector: string): FakeEl[];
  querySelector(): null;
  contains(other: FakeEl): boolean;
  getRootNode(): FakeEl;
  scrollIntoView(): void;
  focus(): void;
  select(): void;
  appendChild(child: FakeEl): FakeEl;
  removeChild(child: FakeEl): FakeEl;
  remove(): void;
}
interface FakeDoc extends FakeEl {
  body: FakeEl; documentElement: FakeEl; defaultView: FakeWindow;
  createElement(tag: string): FakeEl;
  elementFromPoint(x: number, y: number): FakeEl | null;
  createTreeWalker(): { nextNode(): null };
  getElementById(id: string): null;
}
interface FakeWindow {
  devicePixelRatio: number; innerWidth: number; innerHeight: number; frameElement?: unknown;
  __evolutionCUBase?: number; __evolutionCU?: Library; __evocuFast?: FastState;
}
interface Library {
  snapshot(ref: number | null, budget: number): { controls: Array<{ ref: number; role: string; name: string; view: boolean; value: string }> };
  somOverlay(): { dpr: number; marks: Array<{ ref: number; role: string; name: string; x: number; y: number; w: number; h: number }> };
  gridOverlay(cols: number, rows: number): { cols: number; rows: number; columns: string[] };
  clearOverlay(): void;
}
interface FastState { dirty: boolean; version: number; mutations: number; lastAt: number; observer?: { takeRecords(): unknown[] }; __evocuOverlayBackup?: unknown }

function makeDom(width = 1000, height = 600, dpr = 2) {
  const descendants = (el: FakeEl): FakeEl[] => el._children.flatMap(child => [child, ...descendants(child)]);
  const matchesSelector = (node: FakeEl, selector: string): boolean => {
    if (selector === '*') return true;
    if (selector === 'iframe,frame') return node.tagName === 'IFRAME' || node.tagName === 'FRAME';
    if (selector.includes('data-evocu-som') || selector.includes('data-evocu-grid')) return 'data-evocu-som' in node._attrs || 'data-evocu-grid' in node._attrs;
    return node._matches;
  };
  let docRef: FakeDoc | undefined;
  const win = { devicePixelRatio: dpr, innerWidth: width, innerHeight: height } as FakeWindow;
  const makeEl = (tag: string, options: { attrs?: Record<string, string>; rect?: Rect; matches?: boolean; text?: string } = {}): FakeEl => {
    const el: FakeEl = {
      tagName: tag.toUpperCase(), _attrs: options.attrs ?? {}, _children: [], _rect: options.rect ?? rect(0, 0, 10, 10), _matches: options.matches === true,
      style: {}, parentNode: null, shadowRoot: null, labels: [], isConnected: true,
      innerText: options.text ?? '', textContent: options.text ?? '', value: '', type: '', isContentEditable: false,
      ownerDocument: docRef as FakeDoc,
      getAttribute(key) { return key in this._attrs ? this._attrs[key] : null; },
      setAttribute(key, value) { this._attrs[key] = String(value); },
      getBoundingClientRect() { return boxed(this._rect); },
      getClientRects() { return [boxed(this._rect)]; },
      querySelectorAll(selector) { return descendants(this).filter(node => matchesSelector(node, selector)); },
      querySelector() { return null; },
      contains(other) { return other === this || descendants(this).includes(other); },
      getRootNode() { return this; },
      scrollIntoView() {}, focus() {}, select() {},
      appendChild(child) { child.parentNode = this; child.ownerDocument = this.ownerDocument; this._children.push(child); return child; },
      removeChild(child) { const at = this._children.indexOf(child); if (at >= 0) this._children.splice(at, 1); child.parentNode = null; return child; },
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    };
    return el;
  };
  const doc = makeEl('#document') as unknown as FakeDoc;
  docRef = doc;
  const body = makeEl('body');
  const html = makeEl('html');
  html.appendChild(body); doc.appendChild(html);
  doc.body = body; doc.documentElement = html; doc.defaultView = win;
  doc.createElement = (tag: string) => { const el = makeEl(tag); el.ownerDocument = doc; return el; };
  doc.elementFromPoint = () => null;
  doc.createTreeWalker = () => ({ nextNode: () => null });
  doc.getElementById = () => null;
  return { doc, body, win, makeEl, descendants };
}

function installLib(dom: ReturnType<typeof makeDom>): Library {
  const sandbox: Record<string, unknown> = {
    window: dom.win, document: dom.doc, location: { href: 'https://example.test/' },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    innerWidth: dom.win.innerWidth, innerHeight: dom.win.innerHeight, devicePixelRatio: dom.win.devicePixelRatio,
  };
  vm.runInNewContext(PAGE_LIB, sandbox);
  const lib = dom.win.__evolutionCU;
  assert.ok(lib, 'PAGE_LIB installs window.__evolutionCU');
  return lib;
}

function pageDom() {
  const dom = makeDom();
  const { body } = dom;
  const button = dom.makeEl('button', { attrs: { 'aria-label': '提交' }, rect: rect(10, 20, 100, 40), matches: true, text: '提交' });
  const link = dom.makeEl('a', { attrs: { 'aria-label': '首页' }, rect: rect(900, 580, 200, 40), matches: true, text: '首页' });
  const offscreen = dom.makeEl('button', { attrs: { 'aria-label': '远处' }, rect: rect(10, 700, 100, 40), matches: true, text: '远处' });
  for (const el of [button, link, offscreen]) { el.ownerDocument = dom.doc; body.appendChild(el); }
  return dom;
}

test('PAGE_LIB somOverlay injects top-layer boxes with [ref] labels and clips to the viewport', () => {
  const dom = pageDom();
  const lib = installLib(dom);
  let takeRecords = 0;
  dom.win.__evocuFast = { dirty: false, version: 7, mutations: 3, lastAt: 99, observer: { takeRecords() { takeRecords += 1; return []; } } };
  const snap = plain(lib.snapshot(null, 300));
  const drawn = plain(lib.somOverlay());
  assert.equal(drawn.dpr, 2);
  const visibleRefs = snap.controls.filter(control => control.view).map(control => control.ref);
  assert.deepEqual(drawn.marks.map(mark => mark.ref), visibleRefs, 'marks reuse the page_read ref numbers');
  assert.deepEqual(drawn.marks, [
    { ref: 1, role: 'button', name: '提交', x: 10, y: 20, w: 100, h: 40 },
    { ref: 2, role: 'link', name: '首页', x: 900, y: 580, w: 100, h: 20 },
  ]);
  const hosts = dom.body._children.filter(child => 'data-evocu-som' in child._attrs);
  assert.equal(hosts.length, 1);
  const host = hosts[0];
  assert.equal(host.style.position, 'fixed');
  assert.equal(host.style.pointerEvents, 'none');
  assert.equal(host.style.zIndex, '2147483647');
  assert.equal(host._attrs['aria-hidden'], 'true');
  assert.equal(host._children.length, 2);
  const [first, second] = host._children;
  assert.equal(first._attrs['data-evocu-som-box'], '1');
  assert.equal(first.style.left, '10px');
  assert.equal(first.style.top, '20px');
  assert.equal(first.style.width, '100px');
  assert.equal(first.style.height, '40px');
  assert.equal(first.style.pointerEvents, 'none');
  assert.match(first.style.border, /^2px solid #e11d48$/);
  assert.equal(first._children.length, 1);
  assert.equal(first._children[0]._attrs['data-evocu-som-label'], '1');
  assert.equal(first._children[0].textContent, '[1]');
  assert.equal(first._children[0].style.pointerEvents, 'none');
  assert.equal(second.style.left, '900px');
  assert.equal(second.style.width, '100px', 'right edge clipped to the 1000px viewport');
  assert.equal(second.style.height, '20px', 'bottom edge clipped to the 600px viewport');
  assert.equal(second._children[0].textContent, '[2]');
  // The MutationObserver saw the injection: clearing must roll its state back to the pre-overlay backup.
  const fast = dom.win.__evocuFast!;
  assert.ok(fast.__evocuOverlayBackup);
  fast.dirty = true; fast.version = 8; fast.mutations = 4; fast.lastAt = 1234;
  lib.somOverlay();
  assert.equal(dom.body._children.filter(child => 'data-evocu-som' in child._attrs).length, 1, 'a second call replaces the first overlay instead of stacking');
  lib.clearOverlay();
  assert.equal(dom.body._children.filter(child => 'data-evocu-som' in child._attrs).length, 0);
  assert.equal(fast.dirty, false);
  assert.equal(fast.version, 7);
  assert.equal(fast.mutations, 3);
  assert.equal(fast.lastAt, 99);
  assert.equal(fast.__evocuOverlayBackup, undefined);
  assert.equal(takeRecords, 2);
});

test('PAGE_LIB gridOverlay labels A-L/1-8 and A-H/1-6, replaces stale overlays and clears cleanly', () => {
  const dom = pageDom();
  const lib = installLib(dom);
  lib.somOverlay();
  const wide = plain(lib.gridOverlay(12, 8));
  assert.deepEqual(wide, { cols: 12, rows: 8, columns: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L'] });
  assert.equal(dom.body._children.filter(child => 'data-evocu-som' in child._attrs).length, 0, 'grid replaces a stale som overlay');
  const hosts = dom.body._children.filter(child => 'data-evocu-grid' in child._attrs);
  assert.equal(hosts.length, 1);
  const wideLabels = dom.descendants(hosts[0]).filter(child => 'data-evocu-grid-label' in child._attrs).map(child => child.textContent);
  assert.deepEqual(wideLabels, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', '1', '2', '3', '4', '5', '6', '7', '8']);
  assert.equal(dom.descendants(hosts[0]).filter(child => 'data-evocu-grid-line' in child._attrs).length, 11 + 7);
  const label = dom.descendants(hosts[0]).find(child => child._attrs['data-evocu-grid-label'] === 'A')!;
  assert.equal(label.style.left, (0.5 * 100 / 12) + '%');
  assert.equal(label.style.pointerEvents, 'none');
  const small = plain(lib.gridOverlay(8, 6));
  assert.deepEqual(small.columns, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']);
  const smallHost = dom.body._children.filter(child => 'data-evocu-grid' in child._attrs);
  assert.equal(smallHost.length, 1, 'only the latest grid host remains');
  assert.deepEqual(dom.descendants(smallHost[0]).filter(child => 'data-evocu-grid-label' in child._attrs).map(child => child.textContent),
    ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', '1', '2', '3', '4', '5', '6']);
  assert.equal(dom.descendants(smallHost[0]).filter(child => 'data-evocu-grid-line' in child._attrs).length, 7 + 5);
  lib.clearOverlay();
  assert.equal(dom.body._children.filter(child => 'data-evocu-grid' in child._attrs || 'data-evocu-som' in child._attrs).length, 0);
});

test('PAGE_LIB clearOverlay is a no-op without a fast-loop observer', () => {
  const dom = pageDom();
  const lib = installLib(dom);
  lib.gridOverlay(12, 8);
  lib.clearOverlay();
  assert.equal(dom.body._children.filter(child => 'data-evocu-grid' in child._attrs).length, 0);
  assert.equal(dom.win.__evocuFast, undefined);
});
