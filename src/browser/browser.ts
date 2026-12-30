import { dirname } from 'node:path';
import { errorText, type Faults } from '../shared/faults.ts';
import { createQueue } from '../shared/queue.ts';
import { closeTarget, connectCdp, newTarget, pageTargets, windowIdsForTargets, type Cdp, type Target } from './cdp.ts';
import { findBrowser, launchBrowser, runningPort, type SystemLaunchArgs } from './edge.ts';
import { createPage, type Page } from './page.ts';
import { clearBrowserRuntimeModeFile, effectiveHeadedMode, headedRuntimeStatus, readBrowserRuntimeModeFile, writeBrowserRuntimeModeFile } from './headed.ts';
import {
  BridgeError, BRIDGE_NO_TAB_DETAIL, BRIDGE_READ_ONLY_ACTION_DETAIL, BRIDGE_READ_ONLY_PAGE_DETAIL, bridgeNotReadyDetail, bridgeTabSocket, createReadOnlyPage, listBridgeTabs,
  type BridgeErrorCode, type BridgeTab,
} from './bridge.ts';
import { DEFAULT_BROWSER_SOURCE_PREF, parseBrowserSourcePref, readBrowserSourcePref, type BrowserSourcePref } from './bridgePref.ts';
import {
  BrowserRuntimeError, DEFAULT_TASK_TIMEOUT_MS, MAX_TABS, cleanupOrphanRuntime, cleanupRuntimeData, configureBrowserPolicy, launchBundledBrowser, readBrowserPolicy, runtimeStatus, verifyBundledRuntime,
  type BrowserRuntimeCode, type BrowserRuntimePolicy, type BundledRuntimeInfo, type RuntimeStatus,
} from './runtime.ts';

export { parseBrowserSourcePref, readBrowserSourcePref, type BrowserSource, type BrowserSourcePref } from './bridgePref.ts';
export { BridgeError, bridgeTabSocket, listBridgeTabs, type BridgeErrorCode, type BridgeTab } from './bridge.ts';

export interface BrowserStatus {
  state: 'missing' | 'stopped' | 'running';
  binary: string | null;
  /** Where the browser came from: bundled runtime (normal), explicit system fallback, or the read-only system bridge. */
  source?: 'bundled' | 'system' | 'bridge' | null;
  version?: string | null;
  /** True when the managed browser is configured/running with a visible GUI window. */
  headed?: boolean;
  code?: BrowserRuntimeCode | BridgeErrorCode;
  detail?: string;
  hint?: string;
}
export type Browser = ReturnType<typeof createBrowser>;

export interface BrowserDeps {
  profileDir: string; faults: Faults; timeoutMs?: number;
  /** Data directory holding optional headed Chromium and `browser-ui.json`; defaults to `dirname(profileDir)`. */
  dataDir?: string;
  /** Test/embedding hooks: when supplied, the historical provider path is used. Production uses the bundled runtime. */
  find?: () => string | undefined; running?: (profileDir: string) => Promise<number>; launch?: (binary: string, profileDir: string, options?: SystemLaunchArgs) => Promise<number>;
  targets?: (port: number) => Promise<Target[]>; open?: (port: number) => Promise<Target>; close?: (port: number, id: string) => Promise<void>; connect?: (url: string) => Promise<Cdp>;
  /** Which OS window each page target is in, via Browser.getWindowForTarget; best-effort, may return an empty map. */
  windowIds?: (port: number, ids: string[]) => Promise<Map<string, number>>;
  /** System Edge/Chrome is only an explicit fallback; it is never a prerequisite for page_*. */
  allowSystemFallback?: boolean;
  /** Test hook: override the browser source preference normally read from `<dataDir>/browser-ui.json`. */
  uiPref?: () => BrowserSourcePref;
  /** Test hook: fetch used against the loopback debugging port in bridge mode (defaults to global fetch). */
  bridgeFetch?: typeof fetch;
  /** Test hook for runtime resolution. */
  runtime?: { status?: () => RuntimeStatus; verify?: () => Promise<BundledRuntimeInfo>; launch?: (binary: string, profileDir: string, options?: { headless?: boolean }) => Promise<number>; configure?: (port: number) => Promise<void> };
}

/**
 * The agent's one browser: the bundled, version-pinned Chromium headless shell runs on its own isolated profile;
 * an explicitly allowed system Edge/Chrome is only a fallback. Every operation goes through one queue, so two of them
 * never act on the same page at once. A timeout or stop aborts the running work and drops its connection. Stopping
 * drops the connection only; the managed browser process stays for adoption until dispose()/uninstall cleanup.
 */
export function createBrowser(deps: BrowserDeps) {
  const injected = Boolean(deps.find || deps.launch);
  const dataDir = deps.dataDir ?? dirname(deps.profileDir);
  const find = deps.find ?? (() => findBrowser());
  const running = deps.running ?? runningPort;
  const targets = deps.targets ?? pageTargets, open = deps.open ?? (port => newTarget(port)), close = deps.close ?? closeTarget, connect = deps.connect ?? (url => connectCdp(url));
  const windowIds = deps.windowIds ?? ((port, ids) => windowIdsForTargets(port, ids, deps.connect ?? (url => connectCdp(url))));
  // The policy is read lazily: a malformed proxy variable must fail the call that uses the browser, not host startup.
  const queue = createQueue('浏览器', { limit: 8, timeoutMs: deps.timeoutMs ?? DEFAULT_TASK_TIMEOUT_MS, timeoutMessage: '浏览器操作超时（两分钟）；如果这一步会向外发出，可能已经发出，先看页面再决定' });
  let main: { cdp: Cdp; page: Page; id: string; bridge?: boolean; title?: string } | undefined;
  let generation = 0;
  let runtimeInfo: BundledRuntimeInfo | undefined;
  let source: 'bundled' | 'system' | 'bridge' | null = injected ? 'system' : null;
  let lastRuntimeStatus: RuntimeStatus | undefined;
  let activeHeaded: boolean | undefined;
  /** Title of the selected bridge tab, when known (used for status detail). */
  let bridgeTitle: string | undefined;
  /** Last bridge failure, so a synchronous status() can report BRIDGE_NOT_READY / BRIDGE_TAB_MISSING. */
  let bridgeLastError: BridgeError | undefined;

  function readUiPref(): BrowserSourcePref {
    try { return deps.uiPref ? deps.uiPref() : readBrowserSourcePref(dataDir); }
    catch { return DEFAULT_BROWSER_SOURCE_PREF; }
  }
  const bridgeFetch = (): typeof fetch => deps.bridgeFetch ?? fetch;

  function desiredHeadedBinary(): { headed: boolean; binary?: string; version?: string | null } {
    if (injected) return { headed: false };
    if (!effectiveHeadedMode(dataDir)) return { headed: false };
    const headed = headedRuntimeStatus(dataDir);
    if (headed.installed && headed.binary) return { headed: true, binary: headed.binary, version: headed.version };
    return { headed: false };
  }
  function statusNow(): RuntimeStatus {
    if (deps.runtime?.status) return deps.runtime.status();
    return runtimeStatus();
  }
  function fallbackAllowed(): boolean {
    if (deps.allowSystemFallback ?? process.env['EVOCU_BROWSER_ALLOW_SYSTEM'] === '1') return true;
    // The settings page can explicitly allow borrowing the system Edge/Chrome (its own isolated profile).
    return readUiPref().systemFallback === true;
  }
  /** System browsers obey the same policy as the bundled runtime: headless/proxy/cert flags and no downloads. */
  function systemLauncher(policy: BrowserRuntimePolicy): (binary: string, profileDir: string) => Promise<number> {
    const configure = deps.runtime?.configure ?? configureBrowserPolicy;
    if (deps.launch) {
      return async (binary, profileDir) => {
        const port = await deps.launch!(binary, profileDir, { headless: policy.headless, proxy: policy.proxy, ignoreCertificateErrors: policy.ignoreCertificateErrors });
        try { await configure(port); }
        catch (error) {
          throw error instanceof BrowserRuntimeError ? error : new BrowserRuntimeError('BROWSER_POLICY_FAILED', `系统浏览器策略设置失败：${error instanceof Error ? error.message : String(error)}`);
        }
        return port;
      };
    }
    return (binary, profileDir) => launchBrowser(binary, profileDir, { policy, configure });
  }
  async function provider(): Promise<{ binary: string; headed: boolean; launch: (binary: string, profileDir: string) => Promise<number> }> {
    const policy = readBrowserPolicy();
    if (injected) {
      const binary = find();
      if (!binary) throw new Error('这台电脑上找不到 Edge 或 Chrome');
      source = 'system';
      return { binary, headed: false, launch: systemLauncher(policy) };
    }
    const launchWithMode = (headed: boolean) => deps.runtime?.launch
      ? (binary: string, profileDir: string) => deps.runtime!.launch!(binary, profileDir, { headless: !headed })
      : (binary: string, profileDir: string) => launchBundledBrowser(binary, profileDir, { headless: !headed, policy, configure: deps.runtime?.configure ?? configureBrowserPolicy });
    const want = desiredHeadedBinary();
    if (want.headed && want.binary) {
      source = 'bundled';
      runtimeInfo = undefined;
      return { binary: want.binary, headed: true, launch: launchWithMode(true) };
    }
    if (runtimeInfo) {
      const current = statusNow();
      lastRuntimeStatus = current;
      if (current.state === 'ready' && current.binary === runtimeInfo.binary) {
        return { binary: runtimeInfo.binary, headed: false, launch: launchWithMode(false) };
      }
      runtimeInfo = undefined;
    }
    const status = statusNow();
    lastRuntimeStatus = status;
    if (status.state === 'ready') {
      runtimeInfo = deps.runtime?.verify ? await deps.runtime.verify() : await verifyBundledRuntime();
      source = 'bundled';
      return { binary: runtimeInfo.binary, headed: false, launch: launchWithMode(false) };
    }
    if (fallbackAllowed()) {
      const binary = find();
      if (binary) { source = 'system'; return { binary, headed: false, launch: systemLauncher(policy) }; }
    }
    const code = status.code ?? 'BROWSER_RUNTIME_MISSING';
    throw new BrowserRuntimeError(code, `${status.detail ?? '内置 Chromium 运行时不可用'}${status.hint ? `；修复：${status.hint}` : ''}`);
  }
  async function port(forceFresh = false): Promise<number> {
    readBrowserPolicy();
    const want = desiredHeadedBinary();
    const adopted = forceFresh ? 0 : await running(deps.profileDir);
    if (adopted) {
      const recorded = activeHeaded ?? readBrowserRuntimeModeFile(deps.profileDir);
      // Hot-switch between headless shell and headed Chromium when the user toggles the settings switch.
      if (!injected && recorded !== undefined && recorded !== want.headed) {
        dropMain();
        cleanupOrphanRuntime(deps.profileDir);
        clearBrowserRuntimeModeFile(deps.profileDir);
        activeHeaded = undefined;
      } else {
        if (!injected && source === null) {
          const s = statusNow();
          if (s.state === 'ready') source = 'bundled';
        }
        activeHeaded = recorded ?? want.headed;
        return adopted;
      }
    }
    const { binary, headed, launch } = await provider();
    const launched = await launch(binary, deps.profileDir);
    activeHeaded = headed;
    if (!injected) writeBrowserRuntimeModeFile(deps.profileDir, headed);
    return launched;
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
  async function checkTabLimit(at: number): Promise<void> {
    if (injected) return;
    const list = await targets(at);
    if (list.length >= MAX_TABS) throw new Error(`[BROWSER_TAB_LIMIT] 标签页已达上限 ${MAX_TABS} 个，先用 page_close 关闭不用的标签页。`);
  }
  /** Connect to one page target — prefer the same target id as before (a reconnect should stay on the same tab). */
  async function connectMain(preferredId?: string, forceFresh = false): Promise<Page> {
    const mine = generation;
    const cdp = await reach(async () => {
      const at = await port(forceFresh);
      const list = await targets(at);
      let target = (preferredId ? list.find(entry => entry.id === preferredId) : undefined)
        ?? list.find(entry => entry.url && entry.url !== 'about:blank') ?? list[0];
      if (!target) { await checkTabLimit(at); target = await open(at); }
      const connection = await connect(target.webSocketDebuggerUrl);
      return { connection, id: target.id };
    });
    if (mine !== generation || queue.stopped) { cdp.connection.close(); throw new Error('浏览器操作已取消'); }
    main = { cdp: cdp.connection, page: createPage(cdp.connection), id: cdp.id };
    return main.page;
  }
  async function mainPage(): Promise<Page> {
    const prefNow = readUiPref();
    if (prefNow.source === 'system-bridge') {
      if (main && !main.cdp.closed && main.bridge) return main.page;
      if (main && !main.cdp.closed) dropMain();
      return connectBridgeMain(prefNow);
    }
    readBrowserPolicy();
    if (main && !main.cdp.closed) {
      if (main.bridge) { dropMain(); return connectMain(); }
      if (!injected && activeHeaded !== undefined && desiredHeadedBinary().headed !== activeHeaded) {
        dropMain();
        cleanupOrphanRuntime(deps.profileDir);
        clearBrowserRuntimeModeFile(deps.profileDir);
        activeHeaded = undefined;
        return connectMain(undefined, true);
      } else {
        return main.page;
      }
    }
    return connectMain();
  }
  /**
   * Bridge mode: the user's own browser was started with a debugging port; attach read-only to the one tab they
   * picked in the settings page. Never launches, closes or rewrites that browser.
   */
  async function connectBridgeMain(prefNow: BrowserSourcePref): Promise<Page> {
    const mine = generation;
    const port = prefNow.bridge.port;
    const tabId = prefNow.bridge.tabId.trim();
    const fetchImpl = bridgeFetch();
    let cdp: Cdp;
    try {
      cdp = await reach(async () => {
        if (!tabId) throw new BridgeError('BRIDGE_NOT_READY', BRIDGE_NO_TAB_DETAIL);
        const wsUrl = await bridgeTabSocket(port, tabId, fetchImpl);
        try {
          const tabs = await listBridgeTabs(port, fetchImpl);
          bridgeTitle = tabs.find(tab => tab.id === tabId)?.title || undefined;
        } catch { /* the tab title is cosmetic; the websocket url is what matters */ }
        try { return await connect(wsUrl); }
        catch { throw new BridgeError('BRIDGE_NOT_READY', bridgeNotReadyDetail(port)); }
      });
    } catch (error) {
      if (error instanceof BridgeError) bridgeLastError = error;
      throw error;
    }
    if (mine !== generation || queue.stopped) { cdp.close(); throw new Error('浏览器操作已取消'); }
    bridgeLastError = undefined;
    source = 'bridge';
    main = { cdp, page: createReadOnlyPage(createPage(cdp)), id: tabId, bridge: true, ...(bridgeTitle ? { title: bridgeTitle } : {}) };
    return main.page;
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
        if (readUiPref().source === 'system-bridge') {
          dropMain();
          const again = await mainPage();
          return await work(again, signal);
        }
        const usedId = main?.id;
        const alive = await running(deps.profileDir).catch(() => 0);
        if (!alive) throw new Error('浏览器已经关掉了，这一步没有做成（之前的调试连接也断了）：先用 page_open 重新打开，再看当前页面。');
        dropMain();
        const again = await connectMain(usedId);
        return await work(again, signal);
      }
    }, dropMain);
  }
  async function closePage(id?: string): Promise<{ closed: boolean; id: string | null }> {
    if (readUiPref().source === 'system-bridge') throw new BridgeError('BRIDGE_READ_ONLY', BRIDGE_READ_ONLY_ACTION_DETAIL);
    readBrowserPolicy();
    if (queue.stopped) return { closed: false, id: id ?? null };
    return inQueue(async () => {
      const alive = await running(deps.profileDir).catch(() => 0);
      if (!alive) return { closed: false, id: id ?? null };
      const list = await targets(alive);
      const wanted = id ?? (main && !main.cdp.closed ? main.id : list.length === 1 ? list[0]!.id : undefined);
      if (!wanted) return { closed: false, id: null };
      const target = list.find(entry => entry.id === wanted);
      if (!target) {
        if (main?.id === wanted) dropMain();
        return { closed: false, id: wanted };
      }
      if (main?.id === wanted) dropMain();
      await close(alive, wanted);
      return { closed: true, id: wanted };
    }, dropMain);
  }
  /** Synchronous bridge status: the connection state plus the last bridge failure (port down / tab gone). */
  function bridgeStatus(prefNow: BrowserSourcePref): BrowserStatus {
    const port = prefNow.bridge.port;
    const tabId = prefNow.bridge.tabId.trim();
    if (main && !main.cdp.closed && main.bridge) {
      return { state: 'running', binary: null, source: 'bridge', version: null, detail: `只读桥接：${main.title || main.id}（127.0.0.1:${port}）` };
    }
    if (bridgeLastError) {
      return {
        state: 'missing', binary: null, source: 'bridge', version: null,
        code: bridgeLastError.code,
        detail: bridgeLastError.detail,
        hint: bridgeLastError.code === 'BRIDGE_TAB_MISSING' ? '请先在 DSH 设置页「浏览器来源」里点「刷新标签页」并重新选中一个标签页' : bridgeLastError.detail,
      };
    }
    if (!tabId) {
      return { state: 'missing', binary: null, source: 'bridge', version: null, code: 'BRIDGE_NOT_READY', detail: BRIDGE_NO_TAB_DETAIL, hint: BRIDGE_NO_TAB_DETAIL };
    }
    return { state: 'stopped', binary: null, source: 'bridge', version: null, detail: `只读桥接：${bridgeTitle || tabId}（127.0.0.1:${port}）` };
  }
  return {
    run,
    /** Work in a tab of its own, closed afterwards, so the page the agent is on stays as it was. */
    scratch<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, caller?: AbortSignal): Promise<T> {
      if (readUiPref().source === 'system-bridge') return Promise.reject(new BridgeError('BRIDGE_READ_ONLY', BRIDGE_READ_ONLY_PAGE_DETAIL));
      let cdp: Cdp | undefined;
      return inQueue(async signal => {
        // The caller may have given up while this waited in the queue; then it must not open a tab nobody reads.
        caller?.throwIfAborted();
        const at = await reach(port);
        await reach(() => checkTabLimit(at));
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
    /** Brings its window forward, for the user to scan a login code or watch. The bundled headless shell has no window; use page_shot for QR codes. */
    show(): Promise<void> {
      if (readUiPref().source === 'system-bridge') return Promise.reject(new BridgeError('BRIDGE_READ_ONLY', BRIDGE_READ_ONLY_ACTION_DETAIL));
      return run(page => page.bringToFront());
    },
    /** The browser's open tabs (a window.open/popup included), current one marked, with the OS window each is in. */
    tabs(): Promise<{ id: string; title: string; url: string; current: boolean; windowId?: number }[]> {
      return inQueue(async () => {
        const prefNow = readUiPref();
        if (prefNow.source === 'system-bridge') {
          const port = prefNow.bridge.port;
          let list: BridgeTab[];
          try {
            list = await reach(() => listBridgeTabs(port, bridgeFetch()));
            bridgeLastError = undefined;
          } catch (error) {
            if (error instanceof BridgeError) bridgeLastError = error;
            throw error;
          }
          const currentId = main && !main.cdp.closed && main.bridge ? main.id : undefined;
          return list.map(entry => ({ id: entry.id, title: entry.title || '（无标题）', url: entry.url, current: entry.id === currentId }));
        }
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
      if (readUiPref().source === 'system-bridge') return Promise.reject(new BridgeError('BRIDGE_READ_ONLY', BRIDGE_READ_ONLY_ACTION_DETAIL));
      return inQueue(async () => {
        const at = await reach(port);
        const list = await reach(() => targets(at));
        const target = list.find(entry => entry.id === id);
        if (!target) throw new Error(`没有编号为 ${id} 的标签页了，先 page_tabs 看当前的标签页`);
        if (main && main.id === id && !main.cdp.closed) return;
        dropMain();
        const mine = generation;
        const cdp = await reach(() => connect(target.webSocketDebuggerUrl));
        if (mine !== generation) { cdp.close(); return; }
        main = { cdp, page: createPage(cdp), id };
        await cdp.send('Page.bringToFront');
      }, dropMain);
    },
    /** Idempotent: closing a tab that is already gone, or a browser that is not running, is not an error. */
    closePage,
    /** Kill the managed bundled browser process tree (for plugin dispose/uninstall; not for a normal stop). */
    dispose(): void {
      generation++; queue.stop(); dropMain();
      activeHeaded = undefined;
      if (!injected) { cleanupOrphanRuntime(deps.profileDir); clearBrowserRuntimeModeFile(deps.profileDir); }
    },
    /** Remove the isolated profile/cache on uninstall or explicit cleanup. */
    cleanup(): void {
      generation++; queue.stop(); dropMain();
      activeHeaded = undefined;
      cleanupRuntimeData(deps.profileDir);
      runtimeInfo = undefined;
      source = null;
    },
    status(): BrowserStatus {
      const prefNow = readUiPref();
      if (prefNow.source === 'system-bridge') return bridgeStatus(prefNow);
      try { readBrowserPolicy(); }
      catch (error) {
        return {
          state: 'missing', binary: null, source: 'bundled',
          code: error instanceof BrowserRuntimeError ? error.code : 'BROWSER_POLICY_INVALID',
          detail: errorText(error).replace(/^\[[A-Z_]+\]\s*/, ''),
          hint: '检查浏览器代理环境变量（EVOCU_BROWSER_PROXY / HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）：只接受 http://、https://、socks4:// 或 socks5:// 地址。',
        };
      }
      if (injected) {
        const binary = find() ?? null;
        return { state: !binary ? 'missing' : main && !main.cdp.closed && !main.bridge ? 'running' : 'stopped', binary, source: 'system', version: null };
      }
      const runningNow = Boolean(main && !main.cdp.closed && !main.bridge);
      if (runtimeInfo || source === 'bundled') {
        const want = desiredHeadedBinary();
        return { state: runningNow ? 'running' : 'stopped', binary: want.headed && want.binary ? want.binary : (runtimeInfo?.binary ?? null), source: 'bundled', version: runtimeInfo?.version ?? want.version ?? null, headed: activeHeaded ?? want.headed };
      }
      if (source === 'system') {
        const binary = find() ?? null;
        return { state: binary ? (runningNow ? 'running' : 'stopped') : 'missing', binary, source: 'system', version: null };
      }
      const status = statusNow();
      lastRuntimeStatus = status;
      if (status.state === 'ready') return { state: runningNow ? 'running' : 'stopped', binary: status.binary, source: 'bundled', version: status.version, headed: desiredHeadedBinary().headed };
      if (fallbackAllowed()) {
        const binary = find() ?? null;
        if (binary) return { state: runningNow ? 'running' : 'stopped', binary, source: 'system', version: null };
      }
      return {
        state: 'missing', binary: status.binary, source: 'bundled', version: status.version,
        ...(status.code ? { code: status.code } : {}), ...(status.detail ? { detail: status.detail } : {}), ...(status.hint ? { hint: status.hint } : {}),
      };
    },
    /** Drops the connection only; in bridge mode the user's browser is left untouched and can be re-attached later. */
    stop(): void {
      generation++;
      if (readUiPref().source !== 'system-bridge') queue.stop();
      dropMain();
    },
  };
}
