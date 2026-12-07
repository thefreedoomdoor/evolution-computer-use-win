// tests/computerIframe.test.ts
// Same-origin iframe support, checked by running the real injected page library (PAGE_LIB) against a small fake DOM:
// a button that lives inside an iframe must be listed, and a point on it must come back in top-viewport coordinates.
// Nothing here touches a browser; the DOM is a hand-built sandbox.
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { PAGE_LIB } from '../src/browser/pageLib.ts';

type Rect = { left: number; top: number; width: number; height: number };
interface FakeEl {
  tagName: string; _attrs: Record<string, string>; _rect: Rect; _children: FakeEl[]; _matches: boolean;
  contentDocument?: FakeDoc; ownerDocument?: FakeDoc; shadowRoot: null; labels: never[]; isConnected: boolean;
  innerText: string; textContent: string; value: string; type: string; isContentEditable: boolean;
  getAttribute(key: string): string | null; getBoundingClientRect(): Rect & { right: number; bottom: number };
  getClientRects(): Array<Rect & { right: number; bottom: number }>; querySelectorAll(selector: string): FakeEl[];
  querySelector(): null; contains(other: FakeEl): boolean; getRootNode(): FakeEl; scrollIntoView(): void; focus(): void; select(): void;
}
interface FakeDoc extends FakeEl { body: FakeEl; defaultView: unknown; elementFromPoint(x: number, y: number): FakeEl | null; createTreeWalker(): { nextNode(): null } }

const rect = (left: number, top: number, width: number, height: number): Rect => ({ left, top, width, height });
const boxed = (r: Rect) => ({ ...r, right: r.left + r.width, bottom: r.top + r.height });

function descendants(el: FakeEl): FakeEl[] { return el._children.flatMap(child => [child, ...descendants(child)]); }

function element(tag: string, options: { attrs?: Record<string, string>; rect?: Rect; matches?: boolean; text?: string; value?: string } = {}): FakeEl {
  const el: FakeEl = {
    tagName: tag.toUpperCase(), _attrs: options.attrs ?? {}, _rect: options.rect ?? rect(0, 0, 10, 10), _children: [], _matches: options.matches === true,
    shadowRoot: null, labels: [], isConnected: true, innerText: options.text ?? '', textContent: options.text ?? '', value: options.value ?? '', type: '', isContentEditable: false,
    getAttribute(key) { return this._attrs[key] ?? null; },
    getBoundingClientRect() { return boxed(this._rect); },
    getClientRects() { return [boxed(this._rect)]; },
    querySelectorAll(selector) {
      const all = descendants(this);
      if (selector === '*') return all;
      if (selector === 'iframe,frame') return all.filter(node => node.tagName === 'IFRAME' || node.tagName === 'FRAME');
      return all.filter(node => node._matches); // the SELECTOR query: only elements marked as interactive
    },
    querySelector() { return null; },
    contains(other) { return other === this || descendants(this).includes(other); },
    getRootNode() { return this; },
    scrollIntoView() {}, focus() {}, select() {},
  };
  return el;
}

function document(children: FakeEl[], body: FakeEl, hit: (x: number, y: number) => FakeEl | null): FakeDoc {
  const doc = element('#document') as unknown as FakeDoc;
  doc._children = children; doc.body = body; doc.defaultView = undefined;
  doc.elementFromPoint = hit; doc.createTreeWalker = () => ({ nextNode: () => null });
  for (const child of children) child.ownerDocument = doc;
  return doc;
}

/** Runs PAGE_LIB in a sandbox whose window is the iframe's top window. */
function page(top: FakeDoc) {
  const window: Record<string, unknown> = { innerHeight: 800, innerWidth: 1000, frameElement: null };
  top.defaultView = window;
  const sandbox: Record<string, unknown> = {
    window, document: top, NodeFilter: { SHOW_TEXT: 4 }, innerHeight: 800, innerWidth: 1000, location: { href: 'https://example.test/' },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }), getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
  };
  window.window = window;
  vm.runInNewContext(PAGE_LIB, sandbox);
  return (window as { __evolutionCU: { snapshot(ref: number | null, budget: number): { controls: Array<{ ref: number; role: string; name: string }>; text: string }; point(t: unknown): { x: number; y: number } | null } }).__evolutionCU;
}

/** A top document holding one iframe at (100,50); inside the iframe, one button at (10,20) in the frame's own coordinates. */
function iframePage() {
  const button = element('button', { attrs: { 'aria-label': 'Frame Button' }, rect: rect(10, 20, 40, 20), matches: true });
  const iframeDoc = document([button], element('body'), () => button);
  const iframe = element('iframe', { rect: rect(100, 50, 400, 300) });
  iframe.contentDocument = iframeDoc;
  // A real frame's window reports the hosting iframe as its frameElement; the offset walk relies on that.
  (iframeDoc as { defaultView: unknown }).defaultView = { frameElement: iframe, innerHeight: 800, innerWidth: 1000 };
  const body = element('body');
  const top = document([body, iframe], body, (x, y) => (x >= 100 && x <= 500 && y >= 50 && y <= 350 ? iframe : body));
  return { top, iframeDoc, iframe };
}

test('a control inside a same-origin iframe is listed like any other', () => {
  const { top } = iframePage();
  const lib = page(top);
  const snapshot = lib.snapshot(null, 300);
  assert.equal(snapshot.controls.length, 1);
  assert.deepEqual({ role: snapshot.controls[0].role, name: snapshot.controls[0].name }, { role: 'button', name: 'Frame Button' });
});

test('a point on an iframe control comes back in top-viewport coordinates', () => {
  const { top } = iframePage();
  const lib = page(top);
  const ref = lib.snapshot(null, 300).controls[0].ref;
  const point = lib.point({ ref });
  assert.ok(point, 'the control was reachable');
  assert.equal(point!.x, 130);
  assert.equal(point!.y, 80, 'frame offset (100,50) added to the local centre (30,30)');
});

test('an iframe that cannot be read is skipped, not thrown on', () => {
  const button = element('button', { attrs: { 'aria-label': 'Hidden' }, rect: rect(10, 20, 40, 20), matches: true });
  const iframe = element('iframe', { rect: rect(0, 0, 100, 100) });
  Object.defineProperty(iframe, 'contentDocument', { get() { throw new Error('SecurityError: cross-origin'); } });
  const body = element('body');
  const top = document([body, iframe], body, () => body);
  const lib = page(top);
  const snapshot = lib.snapshot(null, 300);
  assert.equal(snapshot.controls.length, 0, 'a cross-origin frame contributes nothing and does not crash the read');
});

test('a frame element that is not same-origin stops the hit walk at the frame', () => {
  const button = element('button', { attrs: { 'aria-label': 'x' }, rect: rect(10, 10, 20, 20), matches: true });
  const iframe = element('iframe', { rect: rect(0, 0, 100, 100) });
  const iframeDoc = document([button], element('body'), () => button);
  iframe.contentDocument = iframeDoc;
  const body = element('body');
  const top = document([body, iframe], body, () => iframe);
  const lib = page(top);
  const ref = lib.snapshot(null, 300).controls[0].ref;
  // The point is the iframe itself (elementFromPoint returns it), and reaches() must still accept the frame's child.
  assert.ok(lib.point({ ref }));
});
