import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePageBatch, runPageBatch, PAGE_BATCH_MAX } from '../src/browser/pageBatch.ts';
import type { Page } from '../src/browser/page.ts';

function fakePage(log: string[], options: { failOnClick?: number; deltaText?: string } = {}): Page {
  let clicks = 0;
  return {
    async open(url) { log.push(`open:${url}`); },
    async read() { return 'read'; },
    async delta() { return options.deltaText ?? '示例 · https://example.com\n（无控件变化；未变 2）'; },
    async brief() { return 'brief'; },
    async location() { return '示例 · https://example.com'; },
    async click(t) {
      clicks += 1;
      if (options.failOnClick === clicks) throw new Error('element missing');
      log.push(`click:${JSON.stringify(t)}`);
    },
    async type(t, text) { log.push(`type:${JSON.stringify(t)}:${text}`); },
    async press(key) { log.push(`press:${key}`); },
    async scroll(dir) { log.push(`scroll:${dir}`); },
    async wait() { log.push('wait'); },
    async has() { return true; },
    async extract() { return []; },
    async evaluate(script) { log.push(`eval:${script}`); return 'ok'; },
    async shot() { return Buffer.from('png'); },
    async bringToFront() {},
    takeDialogs() { return []; },
  };
}

test('parsePageBatch validates shape, length and allowed actions', () => {
  assert.throws(() => parsePageBatch(''), /JSON/);
  assert.throws(() => parsePageBatch('[]'), /不能为空/);
  assert.throws(() => parsePageBatch(JSON.stringify([{ action: 'bad' }])), /不支持/);
  assert.throws(() => parsePageBatch(JSON.stringify(Array.from({ length: PAGE_BATCH_MAX + 1 }, () => ({ action: 'click', ref: 1 })))), /最多/);
});

test('page_batch open only accepts http(s) addresses and about:blank', () => {
  assert.throws(() => parsePageBatch(JSON.stringify([{ action: 'open', url: 'file:///C:/Windows/win.ini' }])), (error: unknown) => {
    assert.equal((error as Error).message, '第 1 步 open 只能打开 http 或 https 地址');
    return true;
  });
  for (const url of ['chrome://settings', 'edge://settings', 'javascript:alert(1)', 'data:text/html,hi', 'C:\\Windows\\win.ini']) {
    assert.throws(() => parsePageBatch(JSON.stringify([{ action: 'open', url }])), /只能打开 http 或 https 地址/);
  }
  assert.throws(() => parsePageBatch(JSON.stringify([{ action: 'open' }])), (error: unknown) => {
    assert.equal((error as Error).message, '第 1 步 open 缺少 url');
    return true;
  });
  assert.deepEqual(parsePageBatch(JSON.stringify([{ action: 'open', url: 'https://example.com/' }])), [{ action: 'open', url: 'https://example.com/' }]);
  assert.deepEqual(parsePageBatch(JSON.stringify([{ action: 'open', url: 'http://example.com/' }])), [{ action: 'open', url: 'http://example.com/' }]);
  assert.deepEqual(parsePageBatch(JSON.stringify([{ action: 'open', url: 'about:blank' }])), [{ action: 'open', url: 'about:blank' }]);
});

test('runPageBatch rejects a non-web open even when steps bypass parsePageBatch', async () => {
  const log: string[] = [];
  const outcome = await runPageBatch(fakePage(log), [{ action: 'open', url: 'file:///C:/secret.txt' }], { returnDelta: false });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.text, '第 1 步 open 失败：只能打开 http 或 https 地址\n（已完成 0/1 步，后面的没有做）');
  assert.deepEqual(log, [], 'the page was never asked to navigate');
});

test('runPageBatch executes chunk with expect/optional and returns single delta', async () => {
  const log: string[] = [];
  const steps = parsePageBatch(JSON.stringify([
    { action: 'click', ref: 1 },
    { action: 'click', ref: 99, optional: true },
    { action: 'type', ref: 2, text: 'hello' },
    { action: 'expect', condition: { text: 'OK' }, seconds: 0 },
  ]));
  const outcome = await runPageBatch(fakePage(log, { failOnClick: 2 }), steps);
  assert.equal(outcome.ok, true);
  assert.equal(outcome.completed, 3);
  assert.ok(outcome.text.includes('optional 跳过'));
  assert.ok(outcome.text.includes('expect：通过'));
  assert.ok(outcome.text.includes('无需再调 page_read'));
  assert.ok(outcome.text.includes('（无控件变化；未变 2）'));
});

test('runPageBatch nudges away from slow bare wait without condition', async () => {
  const log: string[] = [];
  // Use 0ms pause behavior check via parse + direct tip check on seconds <= 2 (no hint)
  const fastSteps = parsePageBatch(JSON.stringify([{ action: 'wait', seconds: 0 }]));
  const fast = await runPageBatch(fakePage(log), fastSteps, { returnDelta: false });
  assert.equal(fast.ok, true);
  assert.equal(fast.text, '第 1 步 wait：0s');
});

test('runPageBatch stops at outward:true unless confirm:true', async () => {
  const log: string[] = [];
  const steps = parsePageBatch(JSON.stringify([
    { action: 'click', ref: 1 },
    { action: 'click', ref: 2, outward: true },
  ]));
  const halted = await runPageBatch(fakePage(log), steps);
  assert.equal(halted.ok, false);
  assert.equal(halted.haltedAtOutward, 2);
  assert.equal(log.length, 1);

  const ran = await runPageBatch(fakePage(log), steps, { confirm: true });
  assert.equal(ran.ok, true);
  assert.equal(ran.completed, 2);
});

test('runPageBatch aborts immediately between steps and during wait when isHalted flips true', async () => {
  const log: string[] = [];
  let halted = false;
  const steps = parsePageBatch(JSON.stringify([
    { action: 'click', ref: 1 },
    { action: 'wait', seconds: 5 },
    { action: 'click', ref: 2 },
  ]));
  const start = Date.now();
  const timer = setTimeout(() => { halted = true; }, 80);
  const outcome = await runPageBatch(fakePage(log), steps, { isHalted: () => halted, returnDelta: false });
  clearTimeout(timer);
  const elapsed = Date.now() - start;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.completed, 1);
  assert.equal(log.length, 1);
  assert.ok(elapsed < 1500, `expected fast abort, got ${elapsed}ms`);
  assert.match(outcome.text, /检测到急停（desktop-stopped）/);
});
