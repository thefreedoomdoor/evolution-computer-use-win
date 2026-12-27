import assert from 'node:assert/strict';
import test from 'node:test';
import { MUTATION_OBSERVER_SCRIPT, PageFastState, READ_OBSERVER_STATE_SCRIPT } from '../src/browser/fastLoop.ts';

test('PageFastState hits memory cache only when URL and version match and dirty is false', () => {
  const cache = new PageFastState<{ count: number }>();
  assert.equal(cache.isFresh({ dirty: false, version: 1, mutations: 0, url: 'https://example.com' }), false);

  cache.store('https://example.com', 3, { count: 4 }, 'delta-text');
  assert.equal(cache.delta, 'delta-text');
  assert.equal(cache.isFresh({ dirty: false, version: 3, mutations: 2, url: 'https://example.com' }), true);
  assert.equal(cache.isFresh({ dirty: true, version: 3, mutations: 2, url: 'https://example.com' }), false);
  assert.equal(cache.isFresh({ dirty: false, version: 4, mutations: 3, url: 'https://example.com' }), false);
  assert.equal(cache.isFresh({ dirty: false, version: 3, mutations: 2, url: 'https://other.test' }), false);

  cache.invalidate();
  assert.equal(cache.cached, undefined);
  assert.equal(cache.delta, undefined);
});

test('PageFastState coalesces concurrent prefetches and swallows failures cleanly', async () => {
  const cache = new PageFastState<number>();
  let runs = 0;
  const work = async () => {
    runs += 1;
    await new Promise(resolve => setTimeout(resolve, 15));
    return 42;
  };
  const p1 = cache.schedulePrefetch(work);
  const p2 = cache.schedulePrefetch(work);
  assert.equal(p1, p2);
  assert.equal(await p1, 42);
  assert.equal(runs, 1);

  const failed = cache.schedulePrefetch(async () => { throw new Error('boom'); });
  assert.equal(await failed, undefined);
});

test('observer scripts are syntactically valid JS', () => {
  assert.doesNotThrow(() => new Function(MUTATION_OBSERVER_SCRIPT));
  assert.doesNotThrow(() => new Function(READ_OBSERVER_STATE_SCRIPT));
});
