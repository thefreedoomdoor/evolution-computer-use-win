// src/browser/tabPool.ts
// Concurrent tab pool for the bundled isolated Chromium browser.
// Each TabContext owns its targetId, CDP session, Page instance (with isolated element registry
// and MutationObserver delta cache), and its own per-tab serialization queue.
// Different tabs run completely in parallel; operations inside one tab stay strictly serialized.
import { createPage, type Page } from './page.ts';
import type { Cdp, Target } from './cdp.ts';

export const DEFAULT_MAX_CONCURRENT_TABS = 4;
export const MIN_CONCURRENT_TABS = 1;
export const MAX_CONCURRENT_TABS = 8;
export const DEFAULT_IDLE_TAB_TIMEOUT_MS = 10 * 60 * 1000;
export const MAIN_OWNER_TAG = 'agent:main';

export interface TabPoolTarget {
  id: string;
  webSocketDebuggerUrl: string;
}

export interface TabPoolOptions {
  /** Max simultaneously open managed tabs (clamped to 1..8, default 4). */
  maxConcurrentTabs?: number;
  /** Idle timeout for non-main persistent tabs (default 10 minutes). */
  idleTimeoutMs?: number;
  /** Create a new browser target and return its id + WS URL. */
  openTarget: () => Promise<TabPoolTarget>;
  /** Close a browser target (best-effort). */
  closeTarget: (targetId: string) => Promise<void>;
  /** Open a dedicated CDP socket for the target. */
  connect: (wsUrl: string) => Promise<Cdp>;
  /** Override page factory (defaults to createPage). */
  createPageForCdp?: (cdp: Cdp) => Page;
  /** Injectable clock for deterministic idle-reap tests. */
  now?: () => number;
}

export interface TabAcquireOptions {
  ownerTag: string;
  /** Ephemeral tabs (e.g. `routine:*`) close immediately when released. */
  ephemeral?: boolean;
  /** Optional abort signal while waiting in the pool queue. */
  signal?: AbortSignal;
}

export interface TabContext {
  readonly tabId: string;
  readonly targetId: string;
  readonly ownerTag: string;
  readonly ephemeral: boolean;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly closed: boolean;
  readonly page: Page;
  /** Run work strictly serialized inside this tab while other tabs proceed concurrently. */
  run<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
  /** Release the tab: ephemeral tabs are destroyed immediately; persistent tabs stay idle until reaped. */
  release(): Promise<void>;
}

export interface TabPoolStats {
  maxConcurrentTabs: number;
  active: number;
  idle: number;
  queued: number;
  totalOpened: number;
  totalClosed: number;
  tabs: Array<{
    tabId: string;
    targetId: string;
    ownerTag: string;
    ephemeral: boolean;
    busy: boolean;
    idleMs: number;
  }>;
}

interface InternalTab {
  tabId: string;
  targetId: string;
  ownerTag: string;
  ephemeral: boolean;
  createdAt: number;
  lastUsedAt: number;
  cdp: Cdp;
  page: Page;
  busy: boolean;
  closed: boolean;
  queue: Promise<unknown>;
}

export function clampMaxConcurrentTabs(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_CONCURRENT_TABS;
  return Math.max(MIN_CONCURRENT_TABS, Math.min(MAX_CONCURRENT_TABS, Math.round(value)));
}

export function createTabPool(options: TabPoolOptions) {
  const maxConcurrentTabs = clampMaxConcurrentTabs(options.maxConcurrentTabs);
  const idleTimeoutMs = Math.max(100, options.idleTimeoutMs ?? DEFAULT_IDLE_TAB_TIMEOUT_MS);
  const createPageForCdp = options.createPageForCdp ?? createPage;
  const now = options.now ?? (() => Date.now());

  const tabs = new Map<string, InternalTab>();
  const waiters: Array<{
    ownerTag: string;
    ephemeral: boolean;
    resolve(tab: TabContext): void;
    reject(err: Error): void;
    cleanup: () => void;
  }> = [];

  let seq = 0;
  let totalOpened = 0;
  let totalClosed = 0;
  let disposing = false;
  let pendingOpens = 0;

  async function destroyInternal(entry: InternalTab): Promise<void> {
    if (entry.closed) return;
    entry.closed = true;
    tabs.delete(entry.tabId);
    totalClosed += 1;
    try { entry.cdp.close(); } catch { /* already closed */ }
    try { await options.closeTarget(entry.targetId); } catch { /* best effort cleanup */ }
  }

  async function openNewTab(ownerTag: string, ephemeral: boolean): Promise<InternalTab> {
    pendingOpens += 1;
    let target: Target | TabPoolTarget | undefined;
    let cdp: Cdp | undefined;
    try {
      target = await options.openTarget();
      if (disposing) throw new Error('TabPool 已关闭');
      cdp = await options.connect(target.webSocketDebuggerUrl);
      if (disposing) throw new Error('TabPool 已关闭');
      const timestamp = now();
      const entry: InternalTab = {
        tabId: `tab-${++seq}`,
        targetId: target.id,
        ownerTag,
        ephemeral,
        createdAt: timestamp,
        lastUsedAt: timestamp,
        cdp,
        page: createPageForCdp(cdp),
        busy: true,
        closed: false,
        queue: Promise.resolve(),
      };
      tabs.set(entry.tabId, entry);
      totalOpened += 1;
      return entry;
    } catch (err) {
      try { cdp?.close(); } catch { /* ignore */ }
      if (target?.id) {
        try { await options.closeTarget(target.id); } catch { /* best effort */ }
      }
      throw err;
    } finally {
      pendingOpens -= 1;
    }
  }

  function wrapContext(entry: InternalTab): TabContext {
    let released = false;
    return {
      get tabId() { return entry.tabId; },
      get targetId() { return entry.targetId; },
      get ownerTag() { return entry.ownerTag; },
      get ephemeral() { return entry.ephemeral; },
      get createdAt() { return entry.createdAt; },
      get lastUsedAt() { return entry.lastUsedAt; },
      get closed() { return entry.closed; },
      get page() { return entry.page; },
      run<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
        if (entry.closed) return Promise.reject(new Error(`标签页 ${entry.tabId} 已关闭`));
        const execute = async (): Promise<T> => {
          if (entry.closed) throw new Error(`标签页 ${entry.tabId} 已关闭`);
          signal?.throwIfAborted();
          entry.lastUsedAt = now();
          const controller = new AbortController();
          const onAbort = () => controller.abort(signal?.reason);
          if (signal) signal.addEventListener('abort', onAbort, { once: true });
          try {
            return await work(entry.page, controller.signal);
          } finally {
            if (signal) signal.removeEventListener('abort', onAbort);
            entry.lastUsedAt = now();
          }
        };
        const next = entry.queue.then(execute, execute);
        entry.queue = next.catch(() => {});
        return next;
      },
      async release(): Promise<void> {
        if (released) return;
        released = true;
        entry.busy = false;
        entry.lastUsedAt = now();
        if (entry.ephemeral || entry.cdp.closed || disposing) {
          await destroyInternal(entry);
        }
        pump();
      },
    };
  }

  function findReusableIdle(ownerTag: string): InternalTab | undefined {
    for (const entry of tabs.values()) {
      if (!entry.closed && !entry.busy && !entry.ephemeral && !entry.cdp.closed && entry.ownerTag === ownerTag) {
        return entry;
      }
    }
    return undefined;
  }

  function canOpenAnother(): boolean {
    return tabs.size + pendingOpens < maxConcurrentTabs;
  }

  async function fulfill(ownerTag: string, ephemeral: boolean): Promise<TabContext> {
    if (!ephemeral) {
      const idle = findReusableIdle(ownerTag);
      if (idle) {
        idle.busy = true;
        idle.lastUsedAt = now();
        return wrapContext(idle);
      }
    }
    const created = await openNewTab(ownerTag, ephemeral);
    return wrapContext(created);
  }

  function pump(): void {
    while (!disposing && waiters.length > 0) {
      const next = waiters[0]!;
      const reusable = !next.ephemeral ? findReusableIdle(next.ownerTag) : undefined;
      if (!reusable && !canOpenAnother()) {
        // Reclaim one idle non-main tab if available to make room immediately.
        const victim = [...tabs.values()].find(t => !t.closed && !t.busy && t.ownerTag !== MAIN_OWNER_TAG);
        if (!victim) break;
        void destroyInternal(victim).then(() => pump());
        break;
      }
      waiters.shift();
      next.cleanup();
      void fulfill(next.ownerTag, next.ephemeral).then(
        ctx => next.resolve(ctx),
        err => {
          next.reject(err instanceof Error ? err : new Error(String(err)));
          pump();
        },
      );
    }
  }

  async function acquire(acquireOptions: TabAcquireOptions): Promise<TabContext> {
    if (disposing) throw new Error('TabPool 已关闭');
    const ownerTag = String(acquireOptions.ownerTag || '').trim() || MAIN_OWNER_TAG;
    const ephemeral = Boolean(acquireOptions.ephemeral);
    const signal = acquireOptions.signal;
    signal?.throwIfAborted();

    if (!ephemeral) {
      const reusable = findReusableIdle(ownerTag);
      if (reusable) {
        reusable.busy = true;
        reusable.lastUsedAt = now();
        return wrapContext(reusable);
      }
    }

    if (canOpenAnother()) {
      return await fulfill(ownerTag, ephemeral);
    }

    // Attempt to evict an idle non-main tab before queuing.
    const victim = [...tabs.values()].find(t => !t.closed && !t.busy && t.ownerTag !== MAIN_OWNER_TAG);
    if (victim) {
      await destroyInternal(victim);
      if (canOpenAnother()) return await fulfill(ownerTag, ephemeral);
    }

    return await new Promise<TabContext>((resolve, reject) => {
      const onAbort = () => {
        const idx = waiters.indexOf(entry);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(signal?.reason instanceof Error ? signal.reason : new Error('等待并发标签页已取消'));
      };
      const entry = {
        ownerTag,
        ephemeral,
        resolve,
        reject,
        cleanup: () => { if (signal) signal.removeEventListener('abort', onAbort); },
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      waiters.push(entry);
    });
  }

  async function withTab<T>(
    acquireOptions: TabAcquireOptions,
    work: (page: Page, signal: AbortSignal, ctx: TabContext) => Promise<T>,
  ): Promise<T> {
    const ctx = await acquire(acquireOptions);
    try {
      return await ctx.run((page, signal) => work(page, signal, ctx), acquireOptions.signal);
    } finally {
      await ctx.release();
    }
  }

  async function reapIdle(): Promise<number> {
    const current = now();
    let reaped = 0;
    for (const entry of [...tabs.values()]) {
      if (entry.closed || entry.busy || entry.ownerTag === MAIN_OWNER_TAG) continue;
      if (current - entry.lastUsedAt >= idleTimeoutMs) {
        await destroyInternal(entry);
        reaped += 1;
      }
    }
    if (reaped > 0) pump();
    return reaped;
  }

  function stats(): TabPoolStats {
    const current = now();
    const list = [...tabs.values()].map(entry => ({
      tabId: entry.tabId,
      targetId: entry.targetId,
      ownerTag: entry.ownerTag,
      ephemeral: entry.ephemeral,
      busy: entry.busy,
      idleMs: entry.busy ? 0 : Math.max(0, current - entry.lastUsedAt),
    }));
    const active = list.filter(t => t.busy).length;
    return {
      maxConcurrentTabs,
      active,
      idle: list.length - active,
      queued: waiters.length,
      totalOpened,
      totalClosed,
      tabs: list,
    };
  }

  async function closeAll(): Promise<void> {
    disposing = true;
    while (waiters.length > 0) {
      const waiter = waiters.shift()!;
      waiter.cleanup();
      waiter.reject(new Error('TabPool 已关闭'));
    }
    await Promise.all([...tabs.values()].map(entry => destroyInternal(entry)));
  }

  return {
    acquire,
    withTab,
    reapIdle,
    stats,
    closeAll,
    get maxConcurrentTabs() { return maxConcurrentTabs; },
    get idleTimeoutMs() { return idleTimeoutMs; },
  };
}

export type TabPool = ReturnType<typeof createTabPool>;
