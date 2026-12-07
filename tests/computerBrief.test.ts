// tests/computerBrief.test.ts
// brief() is the one-line "where am I" the tools tack onto each action. It must not re-walk the whole DOM when the URL
// did not change, and location() must read only the title/url. A fake CDP counts the DOM walks; no real browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPage } from '../src/browser/page.ts';
import type { Cdp } from '../src/browser/cdp.ts';

function fakeCdp(state: { url: string; title: string; snapshot: { url: string; title: string; controls: unknown[]; text: string } }) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Set<unknown>();
  const cdp: Cdp = {
    async send(method, params = {}) {
      sent.push({ method, params });
      if (method !== 'Runtime.evaluate') return {} as never;
      const expression = String(params.expression ?? '');
      // location() asks for { title, url }; snapshot asks the page library for controls.
      if (expression.includes('document.title, url: location.href')) return { result: { value: { title: state.title, url: state.url } } } as never;
      if (expression.includes('__evolutionCU.snapshot')) return { result: { value: state.snapshot } } as never;
      return { result: { value: null } } as never;
    },
    on(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close() {}, closed: false,
  };
  const walks = () => sent.filter(item => String(item.params.expression ?? '').includes('__evolutionCU.snapshot')).length;
  const locations = () => sent.filter(item => String(item.params.expression ?? '').includes('document.title, url: location.href')).length;
  return { cdp, sent, walks, locations };
}

const pageState = (url: string, title = '标题') => ({ url, title, snapshot: { url, title, controls: [{ ref: 1, role: 'button', name: '按钮', view: true, value: '' }], text: '文字' } });

test('brief walks the DOM once, and again only after the URL changes', async () => {
  const state = pageState('https://a/');
  const { cdp, walks } = fakeCdp(state);
  const page = createPage(cdp);
  const first = await page.brief();
  assert.match(first, /^标题 · https:\/\/a\//);
  assert.equal(walks(), 1);
  await page.brief();
  assert.equal(walks(), 1, 'the same URL reuses the cached brief instead of re-walking');
  state.url = 'https://b/'; state.snapshot = { ...state.snapshot, url: 'https://b/' };
  await page.brief();
  assert.equal(walks(), 2, 'a new URL walks the DOM again');
});

test('location reads only the title and url, never the DOM', async () => {
  const { cdp, walks, locations } = fakeCdp(pageState('https://a/', '页面'));
  const page = createPage(cdp);
  assert.equal(await page.location(), '页面 · https://a/');
  assert.equal(walks(), 0, 'location takes no snapshot');
  assert.equal(locations(), 1);
});

test('location names a page with no title rather than printing an empty string', async () => {
  const { cdp } = fakeCdp(pageState('https://a/', ''));
  assert.equal(await createPage(cdp).location(), '（无标题） · https://a/');
});

test('a failed walk is not cached, so the next brief retries', async () => {
  let fail = true;
  const sent: string[] = [];
  const cdp: Cdp = {
    async send(method, params = {}) {
      if (method !== 'Runtime.evaluate') return {} as never;
      const expression = String(params.expression ?? ''); sent.push(expression);
      if (expression.includes('document.title, url: location.href')) return { result: { value: { title: 't', url: 'https://a/' } } } as never;
      if (fail) { fail = false; return { exceptionDetails: { text: 'boom' } } as never; }
      return { result: { value: { url: 'https://a/', title: 't', controls: [], text: '' } } } as never;
    },
    on() { return () => {}; }, close() {}, closed: false,
  };
  const page = createPage(cdp);
  await assert.rejects(page.brief(), /boom/);
  assert.match(await page.brief(), /^t · https:\/\/a\//, 'the retry succeeds and is the one that gets cached');
});
