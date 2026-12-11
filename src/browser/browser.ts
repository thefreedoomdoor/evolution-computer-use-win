import { errorText, type Faults } from '../shared/faults.ts';
import { createQueue } from '../shared/queue.ts';
import { closeTarget, connectCdp, newTarget, pageTargets, windowIdsForTargets, type Cdp, type Target } from './cdp.ts';
import { findBrowser, launchBrowser, runningPort } from './edge.ts';
import { createPage, type Page } from './page.ts';

export interface BrowserStatus { state: 'missing' | 'stopped' | 'running'; binary: string | null }
export type Browser = ReturnType<typeof createBrowser>;

/**
 * The agent's one browser: adopted when it already runs on its profile, started otherwise, reconnected after it was closed.
 * Every operation — the page tools, saved procedures, the routines — goes through one queue, so two of
 * them never act on the same page at once. A timeout or a stop aborts the running work and drops its connection, so
 * it cannot keep acting while the next operation takes over. Stopping drops the connection only: the window and its pages stay.
 */
export function createBrowser(deps: {
  profileDir: string; faults: Faults; timeoutMs?: number;
  find?: () => string | undefined; running?: (profileDir: string) => Promise<number>; launch?: (binary: string, profileDir: string) => Promise<number>;
  targets?: (port: number) => Promise<Target[]>; open?: (port: number) => Promise<Target>; close?: (port: number, id: string) => Promise<void>; connect?: (url: string) => Promise<Cdp>;
  /** Which OS window each page target is in, via Browser.getWindowForTarget; best-effort, may return an empty map. */
  windowIds?: (port: number, ids: string[]) => Promise<Map<string, number>>;
}) {
  const find = deps.find ?? (() => findBrowser()), running = deps.running ?? runningPort, launch = deps.launch ?? launchBrowser;
  const targets = deps.targets ?? pageTargets, open = deps.open ?? (port => newTarget(port)), close = deps.close ?? closeTarget, connect = deps.connect ?? (url => connectCdp(url));
  const windowIds = deps.windowIds ?? ((port, ids) => windowIdsForTargets(port, ids, deps.connect ?? (url => connectCdp(url))));
  const queue = createQueue('浏览器', { limit: 8, timeoutMs: deps.timeoutMs ?? 120_000, timeoutMessage: '浏览器操作超时（两分钟）；如果这一步会向外发出，可能已经发出，先看页面再决定' });
  let main: { cdp: Cdp; page: Page; id: string } | undefined;
  /** Bumped on every stop and cancellation, so a connection that finishes late knows it is no longer wanted. */
  let generation = 0;

  async function port(): Promise<number> {
    const adopted = await running(deps.profileDir);
    if (adopted) return adopted;
    const binary = find();
    if (!binary) throw new Error('这台电脑上找不到 Edge 或 Chrome');
    return await launch(binary, deps.profileDir);
  }
  /** Failures to reach the browser itself are faults; a page that refuses a click is not. */
  async function reach<T>(work: () => Promise<T>): Promise<T> {
    try { const value = await work(); deps.faults.clear('computer'); return value; }
    catch (error) { deps.faults.set('computer', `专用浏览器没能打开：${errorText(error)}`); throw error; }
  }
  function dropMain(): void { main?.cdp.close(); main = undefined; }
  /** Runs `job` in the queue with a signal that aborts when the queue cancels it (timeout or stop). */
  function inQueue<T>(job: (signal: AbortSignal) => Promise<T>, onCancel: () => void): Promise<T> {
    return queue.run(cancelled => {
      const controller = new AbortController();
      cancelled.catch(() => { generation++; controller.abort(); onCancel(); });
      return Promise.race([job(controller.signal), cancelled]);
    });
  }
  /** Connect to one page target — prefer the same target id as before (a reconnect should stay on the same tab). */
  async function connectMain(preferredId?: string): Promise<Page> {
    const mine = generation;
    const cdp = await reach(async () => {
      const at = await port();
      const list = await targets(at);
      const target = (preferredId ? list.find(entry => entry.id === preferredId) : undefined)
        ?? list.find(entry => entry.url && entry.url !== 'about:blank') ?? list[0] ?? await open(at);
      const connection = await connect(target.webSocketDebuggerUrl);
      return { connection, id: target.id };
    });
    if (mine !== generation || queue.stopped) { cdp.connection.close(); throw new Error('浏览器操作已取消'); }
    main = { cdp: cdp.connection, page: createPage(cdp.connection), id: cdp.id };
    return main.page;
  }
  async function mainPage(): Promise<Page> {
    if (main && !main.cdp.closed) return main.page;
    return connectMain();
  }
  /** The socket/target dropped out from under a call (not a page that refused something). */
  const disconnected = (error: unknown) => /浏览器连接已断开/.test(errorText(error));
  /**
   * One operation on the main tab. With `retryOnDisconnect`, a dropped connection is re-established (same tab when it
   * still exists) and the operation tried once more — only for read/idempotent work, never for a click/type/press that
   * may already have landed. A browser that is truly gone is told apart from a dropped socket: it is not relaunched
   * behind the agent's back, it is reported so the agent opens the page again.
   */
  function run<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, retryOnDisconnect = false): Promise<T> {
    return inQueue(async signal => {
      const first = await mainPage();
      try { return await work(first, signal); }
      catch (error) {
        if (!retryOnDisconnect || signal.aborted || !disconnected(error)) throw error;
        const usedId = main?.id;
        const alive = await running(deps.profileDir).catch(() => 0);
        if (!alive) throw new Error('浏览器已经关掉了，这一步没有做成（之前的调试连接也断了）：先用 page_open 重新打开，再看当前页面。');
        dropMain();
        const again = await connectMain(usedId);
        return await work(again, signal);
      }
    }, dropMain);
  }
  return {
    run,
    /** Work in a tab of its own, closed afterwards, so the page the agent is on stays as it was. */
    scratch<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
      let cdp: Cdp | undefined;
      return inQueue(async signal => {
        // The caller may have given up while this waited in the queue; then it must not open a tab nobody reads.
        caller?.throwIfAborted();
        const at = await reach(port);
        caller?.throwIfAborted();
        const target = await reach(() => open(at));
        try {
          signal.throwIfAborted();
          cdp = await reach(() => connect(target.webSocketDebuggerUrl));
          signal.throwIfAborted();
          return await work(createPage(cdp), signal);
        } finally { cdp?.close(); await close(at, target.id); }
      }, () => cdp?.close());
    },
    /** Brings its window forward, for the user to scan a login code or watch. */
    show(): Promise<void> { return run(page => page.bringToFront()); },
    /** The browser's open tabs (a window.open/popup included), current one marked, with the OS window each is in. */
    tabs(): Promise<{ id: string; title: string; url: string; current: boolean; windowId?: number }[]> {
      return inQueue(async () => {
        const at = await reach(port);
        const list = await reach(() => targets(at));
        const currentId = main && !main.cdp.closed ? main.id : undefined;
        // Best-effort window grouping: a target with no readable windowId is shown ungrouped rather than dropped.
        let windows = new Map<string, number>();
        try { windows = await windowIds(at, list.map(entry => entry.id)); } catch { /* ungrouped */ }
        return list.map(entry => ({ id: entry.id, title: entry.title || '（无标题）', url: entry.url, current: entry.id === currentId, ...(windows.has(entry.id) ? { windowId: windows.get(entry.id)! } : {}) }));
      }, dropMain);
    },
    /** Makes one of `tabs()` the tab the page tools act on; a new or popup tab is adopted here. */
    switchTab(id: string): Promise<void> {
      return inQueue(async () => {
        const at = await reach(port);
        const list = await reach(() => targets(at));
        const target = list.find(entry => entry.id === id);
        if (!target) throw new Error(`没有编号为 ${id} 的标签页了，先 page_tabs 看当前的标签页`);
        if (main && main.id === id && !main.cdp.closed) return;
        dropMain();
        const cdp = await reach(() => connect(target.webSocketDebuggerUrl));
        main = { cdp, page: createPage(cdp), id };
        await cdp.send('Page.bringToFront');
      }, dropMain);
    },
    status(): BrowserStatus {
      const binary = find() ?? null;
      return { state: !binary ? 'missing' : main && !main.cdp.closed ? 'running' : 'stopped', binary };
    },
    stop(): void { generation++; queue.stop(); dropMain(); },
  };
}
