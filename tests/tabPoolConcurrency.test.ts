import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_MAX_CONCURRENT_TABS,
  MAIN_OWNER_TAG,
  clampMaxConcurrentTabs,
  createTabPool,
} from '../src/browser/tabPool.ts';
import type { Cdp } from '../src/browser/cdp.ts';
import type { Page } from '../src/browser/page.ts';

function makeFakeBackend() {
  let seq = 0;
  const openTargets = new Set<string>();
  const closedTargets: string[] = [];
  const stateByTarget = new Map<string, { marker: string; inFlight: number; maxInFlight: number }>();

  const cdpTargets = new WeakMap<Cdp, string>();
  const makeCdp = (targetId: string): Cdp => {
    let closed = false;
    const cdp: Cdp = {
      async send<T>(_method: string, params?: Record<string, unknown>): Promise<T> {
        if (params && typeof params['marker'] === 'string') {
          const st = stateByTarget.get(targetId)!;
          st.marker = params['marker'];
        }
        return {} as T;
      },
      on() { return () => {}; },
      close() { closed = true; },
      get closed() { return closed; },
    };
    cdpTargets.set(cdp, targetId);
    return cdp;
  };

  const makePage = (cdp: Cdp, targetId: string): Page => ({
    open: async url => { await cdp.send('Page.navigate', { marker: url }); },
    read: async () => stateByTarget.get(targetId)?.marker ?? '',
    brief: async () => stateByTarget.get(targetId)?.marker ?? '',
    location: async () => stateByTarget.get(targetId)?.marker ?? '',
    click: async () => {},
    type: async () => {},
    press: async () => {},
    scroll: async () => {},
    wait: async () => {},
    has: async () => true,
    extract: async () => [],
    evaluate: async script => {
      const st = stateByTarget.get(targetId)!;
      st.inFlight += 1;
      st.maxInFlight = Math.max(st.maxInFlight, st.inFlight);
      await new Promise(r => setTimeout(r, 8));
      st.inFlight -= 1;
      return `${targetId}:${st.marker}:${script}`;
    },
    shot: async () => Buffer.from(targetId),
    bringToFront: async () => {},
    takeDialogs: () => [],
  });

  return {
    openTargets,
    closedTargets,
    stateByTarget,
    options: {
      openTarget: async () => {
        const id = `t-${++seq}`;
        openTargets.add(id);
        stateByTarget.set(id, { marker: '', inFlight: 0, maxInFlight: 0 });
        return { id, webSocketDebuggerUrl: `ws://127.0.0.1:9999/${id}` };
      },
      closeTarget: async (id: string) => {
        openTargets.delete(id);
        closedTargets.push(id);
      },
      connect: async (wsUrl: string) => makeCdp(wsUrl.split('/').pop()!),
      createPageForCdp: (cdp: Cdp) => {
        const id = cdpTargets.get(cdp)!;
        return makePage(cdp, id);
      },
    },
  };
}

test('clampMaxConcurrentTabs enforces 1..8 bounds and defaults to 4', () => {
  assert.equal(clampMaxConcurrentTabs(undefined), DEFAULT_MAX_CONCURRENT_TABS);
  assert.equal(clampMaxConcurrentTabs(0), 1);
  assert.equal(clampMaxConcurrentTabs(99), 8);
  assert.equal(clampMaxConcurrentTabs(3.6), 4);
});

test('TabPool runs 4 concurrent tasks across 10 rounds with zero cross-talk, deadlocks, or leaks', async () => {
  const backend = makeFakeBackend();
  const pool = createTabPool({ ...backend.options, maxConcurrentTabs: 4 });
  try {
    for (let round = 0; round < 10; round++) {
      const results = await Promise.all(
        [0, 1, 2, 3].map(worker =>
          pool.withTab({ ownerTag: `routine:w${worker}`, ephemeral: true }, async (page, _signal, ctx) => {
            const url = `https://lab.example/r${round}-w${worker}`;
            await page.open(url);
            const read = await page.read();
            const evaluated = await page.evaluate(`eval-${round}-${worker}`, {});
            assert.equal(read, url);
            assert.equal(evaluated, `${ctx.targetId}:${url}:eval-${round}-${worker}`);
            return { worker, targetId: ctx.targetId, read };
          }),
        ),
      );
      const uniqueTargets = new Set(results.map(r => r.targetId));
      assert.equal(uniqueTargets.size, 4, `round ${round} must use 4 isolated targets`);
      assert.equal(backend.openTargets.size, 0, `round ${round} ephemeral tabs must all close`);
    }
    const stats = pool.stats();
    assert.equal(stats.totalOpened, 40);
    assert.equal(stats.totalClosed, 40);
    assert.equal(stats.active, 0);
    assert.equal(stats.idle, 0);
    assert.equal(stats.queued, 0);
  } finally {
    await pool.closeAll();
  }
});

test('TabPool queues beyond cap, cancels aborted waiters, serializes inside one tab, and reaps idle non-main tabs', async () => {
  let nowMs = 1_000;
  const backend = makeFakeBackend();
  const pool = createTabPool({ ...backend.options, maxConcurrentTabs: 2, idleTimeoutMs: 60_000, now: () => nowMs });
  try {
    const main = await pool.acquire({ ownerTag: MAIN_OWNER_TAG, ephemeral: false });
    const worker = await pool.acquire({ ownerTag: 'routine:keep', ephemeral: false });

    // Inside one tab, concurrent calls run strictly serialized (maxInFlight === 1)
    await Promise.all([
      main.run(page => page.evaluate('a', {})),
      main.run(page => page.evaluate('b', {})),
      main.run(page => page.evaluate('c', {})),
    ]);
    assert.equal(backend.stateByTarget.get(main.targetId)!.maxInFlight, 1);

    // Waiting beyond maxConcurrentTabs honors AbortSignal
    const ac = new AbortController();
    const waitAbort = pool.acquire({ ownerTag: 'routine:aborted', ephemeral: true, signal: ac.signal });
    assert.equal(pool.stats().queued, 1);
    ac.abort(new Error('canceled by caller'));
    await assert.rejects(() => waitAbort, /canceled by caller/);
    assert.equal(pool.stats().queued, 0);

    // Queued waiter wakes when worker tab is released
    const queuedTask = pool.acquire({ ownerTag: 'routine:next', ephemeral: true });
    await worker.release();
    const nextCtx = await queuedTask;
    assert.ok(nextCtx.tabId);
    await nextCtx.release();

    // Re-acquire persistent worker tab, release, advance past idle timeout -> worker reaped, main stays
    const persistent = await pool.acquire({ ownerTag: 'routine:idle', ephemeral: false });
    await main.release();
    await persistent.release();
    nowMs += 60_000;
    const reaped = await pool.reapIdle();
    assert.equal(reaped, 1);
    assert.equal(pool.stats().tabs.length, 1);
    assert.equal(pool.stats().tabs[0]!.ownerTag, MAIN_OWNER_TAG);
  } finally {
    await pool.closeAll();
  }
});
