// tests/computerReconnect.test.ts
// A dropped CDP socket (not a page refusing something): re-establish and retry once for read/idempotent work, never for
// a click/type/press that may already have landed; a browser that is truly gone is reported, not relaunched.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Faults } from '../src/shared/faults.ts';
import { createBrowser } from '../src/browser/browser.ts';
import type { Cdp, Target } from '../src/browser/cdp.ts';

const tab = (id: string, url = 'https://x/'): Target => ({ id, type: 'page', url, title: `标题-${id}`, webSocketDebuggerUrl: `ws://x/${id}` });
const DISCONNECT = '浏览器连接已断开';

/** A connection that answers Runtime.evaluate with a value, records the methods it saw. */
function goodCdp(value: unknown): Cdp & { methods: string[] } {
  const methods: string[] = [];
  return {
    methods,
    send: async (method: string) => { methods.push(method); return (method === 'Runtime.evaluate' ? { result: { value } } : {}) as never; },
    on: () => () => {}, close() {}, closed: false,
  };
}
/** A connection whose very next Runtime.evaluate fails like a dropped socket. */
function droppedCdp(): Cdp {
  return {
    send: async (method: string) => { if (method === 'Runtime.evaluate') throw new Error(DISCONNECT); return {} as never; },
    on: () => () => {}, close() {}, closed: false,
  };
}

// --- 正向：断线后重连并对只读操作重试一次 ---

test('a dropped connection is re-established and a read is retried once on the same tab', async () => {
  const urls: string[] = [];
  let connects = 0;
  const good = goodCdp(2);
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a', 'https://a/')],
    connect: async url => { connects += 1; urls.push(url); return connects === 1 ? droppedCdp() : good; },
  });
  const value = await browser.run(page => page.evaluate('1+1', {}), true);
  assert.equal(value, 2);
  assert.equal(connects, 2, 'reconnected once');
  assert.deepEqual(urls, ['ws://x/a', 'ws://x/a'], 'the same tab was re-adopted');
});

// --- 边界：连接没断就不重连 ---

test('a healthy connection is not reconnected', async () => {
  const good = goodCdp(2);
  let connects = 0;
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a')], connect: async () => { connects += 1; return good; },
  });
  assert.equal(await browser.run(page => page.evaluate('1+1', {}), true), 2);
  assert.equal(connects, 1);
});

// --- 拒绝路径：有副作用的动作不重试，如实报错 ---

test('an effectful step is not retried when the connection dropped, and fails as it is', async () => {
  let connects = 0;
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe', running: async () => 9222,
    targets: async () => [tab('a')], connect: async () => { connects += 1; return droppedCdp(); },
  });
  await assert.rejects(browser.run(page => page.click({ ref: 1 }), false), (error: Error) => error.message === DISCONNECT);
  assert.equal(connects, 1, 'a side-effecting click is never replayed');
});

test('a browser that is truly gone is reported, not relaunched behind the agent’s back', async () => {
  let runningCalls = 0;
  let connects = 0;
  const browser = createBrowser({
    profileDir: 'P', faults: new Faults(), find: () => 'edge.exe',
    running: async () => { runningCalls += 1; return runningCalls === 1 ? 9222 : 0; }, // alive at first, gone on reconnect
    targets: async () => [tab('a')], connect: async () => { connects += 1; return droppedCdp(); },
  });
  await assert.rejects(
    browser.run(page => page.evaluate('1', {}), true),
    (error: Error) => error.message === '浏览器已经关掉了，这一步没有做成（之前的调试连接也断了）：先用 page_open 重新打开，再看当前页面。',
  );
  assert.equal(connects, 1, 'no reconnect to a browser that is gone');
});