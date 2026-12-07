// tests/computerDialog.test.ts
// JavaScript dialogs: an alert/confirm/prompt must not hang the page. The page library dismisses each one and the tools
// tell the agent what it said. A fake CDP emits the event; nothing here touches a real browser.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPage } from '../src/browser/page.ts';
import type { Cdp } from '../src/browser/cdp.ts';

type Listener = (method: string, params: Record<string, unknown>) => void;
function fakeCdp(answer: (method: string, params: Record<string, unknown>) => unknown = () => ({})) {
  const sent: Array<{ method: string; params: Record<string, unknown> }> = [];
  const listeners = new Set<Listener>();
  const cdp: Cdp = {
    async send(method, params = {}) { sent.push({ method, params }); return await answer(method, params) as never; },
    on(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close() {}, closed: false,
  };
  const emit = (method: string, params: Record<string, unknown>) => { for (const listener of listeners) listener(method, params); };
  return { cdp, sent, emit, listeners };
}
const value = (v: unknown) => ({ result: { value: v } });

test('an alert is dismissed with OK and reported', () => {
  const { cdp, sent, emit } = fakeCdp();
  const page = createPage(cdp);
  emit('Page.javascriptDialogOpening', { type: 'alert', message: '已保存' });
  assert.deepEqual(page.takeDialogs(), [{ type: 'alert', message: '已保存', accepted: true }]);
  assert.deepEqual(sent.filter(item => item.method === 'Page.handleJavaScriptDialog').map(item => item.params), [{ accept: true }]);
  assert.deepEqual(page.takeDialogs(), [], 'taking the notes clears them');
});

test('a confirm is dismissed with Cancel so the page does not act on its own', () => {
  const { cdp, sent, emit } = fakeCdp();
  const page = createPage(cdp);
  emit('Page.javascriptDialogOpening', { type: 'confirm', message: '确定删除？' });
  const [note] = page.takeDialogs();
  assert.deepEqual(note, { type: 'confirm', message: '确定删除？', accepted: false });
  assert.deepEqual(sent.find(item => item.method === 'Page.handleJavaScriptDialog')!.params, { accept: false });
});

test('a prompt is dismissed with Cancel, never inventing an answer', () => {
  const { cdp, emit } = fakeCdp();
  const page = createPage(cdp);
  emit('Page.javascriptDialogOpening', { type: 'prompt', message: '你的名字？' });
  const [note] = page.takeDialogs();
  assert.equal(note.accepted, false);
  assert.equal(note.type, 'prompt');
});

test('a beforeunload confirmation is accepted so a navigation the agent asked for can proceed', () => {
  const { cdp, emit } = fakeCdp();
  const page = createPage(cdp);
  emit('Page.javascriptDialogOpening', { type: 'beforeunload', message: '' });
  assert.equal(page.takeDialogs()[0].accepted, true);
});

test('several dialogs in a row are each recorded, in order', () => {
  const { cdp, emit } = fakeCdp();
  const page = createPage(cdp);
  emit('Page.javascriptDialogOpening', { type: 'alert', message: '一' });
  emit('Page.javascriptDialogOpening', { type: 'confirm', message: '二' });
  assert.deepEqual(page.takeDialogs().map(note => note.message), ['一', '二']);
});

test('a dialog that closes before the answer is sent does not throw', async () => {
  const { cdp, emit } = fakeCdp(method => { if (method === 'Page.handleJavaScriptDialog') throw new Error('No dialog is showing'); return {}; });
  const page = createPage(cdp);
  emit('Page.javascriptDialogOpening', { type: 'alert', message: 'x' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.takeDialogs().length, 1, 'the note is still recorded even though the answer raced a close');
});

test('other CDP events are ignored, and a malformed one defaults safely', () => {
  const { cdp, emit } = fakeCdp();
  const page = createPage(cdp);
  emit('Page.loadEventFired', {});
  emit('Page.javascriptDialogOpening', {}); // no type/message: treated as a plain alert
  const [note] = page.takeDialogs();
  assert.equal(note.type, 'alert');
  assert.equal(note.message, '');
  assert.equal(note.accepted, true);
});

test('reading a page takes no dialogs when none opened', async () => {
  const { cdp } = fakeCdp(method => method === 'Runtime.evaluate' ? value({ url: 'u', title: 't', controls: [], text: '' }) : {});
  const page = createPage(cdp);
  await page.read();
  assert.deepEqual(page.takeDialogs(), []);
});
