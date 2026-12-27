// src/browser/fastLoop.ts
// Lightweight event-driven fast-loop cache for bundled Chromium pages.
// Installs an idempotent MutationObserver inside the page so unchanged DOM reads hit memory in 0ms
// and post-action observations can prefetch coalesced semantic deltas without polling or screenshots.

/**
 * Injected once per document via CDP Runtime.evaluate. Completely read-only and idempotent:
 * records mutation count, dirty bit, current URL and last mutation timestamp on window.__evocuFast.
 */
export const MUTATION_OBSERVER_SCRIPT = `(() => {
  const state = window.__evocuFast;
  if (state && state.installed && state.url === location.href) return state;
  if (state && state.observer) {
    try { state.observer.disconnect(); } catch {}
  }
  const next = {
    installed: true,
    dirty: true,
    version: 1,
    mutations: 0,
    url: location.href,
    lastAt: Date.now(),
    observer: null,
  };
  const root = document.documentElement || document.body;
  if (root && typeof MutationObserver === 'function') {
    const obs = new MutationObserver(() => {
      next.dirty = true;
      next.version += 1;
      next.mutations += 1;
      next.lastAt = Date.now();
    });
    obs.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    next.observer = obs;
  }
  window.__evocuFast = next;
  return { installed: next.installed, dirty: next.dirty, version: next.version, url: next.url };
})()`;

export const READ_OBSERVER_STATE_SCRIPT = `(() => {
  const s = window.__evocuFast;
  if (!s) return null;
  return { dirty: Boolean(s.dirty), version: Number(s.version || 0), mutations: Number(s.mutations || 0), url: String(location.href) };
})()`;

export const CLEAR_OBSERVER_DIRTY_SCRIPT = `(() => {
  const s = window.__evocuFast;
  if (s) s.dirty = false;
  return true;
})()`;

export interface ObserverState {
  dirty: boolean;
  version: number;
  mutations: number;
  url: string;
}

export interface FastCacheEntry<T> {
  url: string;
  version: number;
  value: T;
  capturedAt: number;
}

/**
 * In-memory fast-loop cache keyed by document URL + observer mutation version.
 * Supports coalesced asynchronous prefetching so the next LLM decision hits warm state immediately.
 */
export class PageFastState<T = unknown> {
  private entry: FastCacheEntry<T> | undefined;
  private inflight: Promise<T> | undefined;
  private lastDeltaText: string | undefined;

  get cached(): FastCacheEntry<T> | undefined {
    return this.entry;
  }

  get delta(): string | undefined {
    return this.lastDeltaText;
  }

  isFresh(state: ObserverState | null | undefined): boolean {
    if (!this.entry || !state) return false;
    if (state.dirty) return false;
    return this.entry.url === state.url && this.entry.version === state.version;
  }

  store(url: string, version: number, value: T, deltaText?: string): void {
    this.entry = { url, version, value, capturedAt: Date.now() };
    if (deltaText !== undefined) this.lastDeltaText = deltaText;
  }

  invalidate(): void {
    this.entry = undefined;
    this.lastDeltaText = undefined;
  }

  /**
   * Coalesces concurrent prefetch requests so at most one background DOM capture runs at a time.
   * Never throws into the caller's turn — failed prefetches simply leave the cache cold.
   */
  schedulePrefetch(work: () => Promise<T>): Promise<T> | undefined {
    if (this.inflight) return this.inflight;
    const task = work()
      .catch(() => undefined as unknown as T)
      .finally(() => {
        if (this.inflight === task) this.inflight = undefined;
      });
    this.inflight = task;
    return task;
  }
}
