// src/browser/router.ts
// Unified page router between the default isolated bundled Chromium and authorized `bridge:<id>` tabs.
// Security invariants:
//   - Zero intrusion when bridge is disabled or no bridge tab is active.
//   - `page_open` and `scratch` always execute inside the bundled isolated browser.
//   - Any read from a bridged tab deterministically taints the session with `bridge:<origin>`.
//   - Sensitive-control interceptions (`BRIDGE_SENSITIVE_BLOCKED`) trigger the optional handoff hook
//     and never fake success or retry blindly.
import type { BrowserStatus } from './browser.ts';
import {
  BridgeBrokerError,
  bridgeOriginOf,
  type BridgeAccess,
  type BridgeBroker,
  type BridgeSensitiveEvent,
} from './bridgeBroker.ts';
import type { Page } from './page.ts';
import type { HandoffHook } from '../procedures/handoff.ts';
import { handoffId } from '../procedures/handoff.ts';
import type { TaintTracker } from '../procedures/taint.ts';

export const BRIDGE_TAB_PREFIX = 'bridge:';
export const DEFAULT_BRIDGE_HANDOFF_TIMEOUT_MS = 5 * 60 * 1000;

export function isBridgeTabId(id: string): boolean {
  return typeof id === 'string' && id.startsWith(BRIDGE_TAB_PREFIX) && id.length > BRIDGE_TAB_PREFIX.length;
}

export function parseBridgeTabId(id: string): string | null {
  if (!isBridgeTabId(id)) return null;
  return id.slice(BRIDGE_TAB_PREFIX.length);
}

export function formatBridgeTabId(rawId: string): string {
  return `${BRIDGE_TAB_PREFIX}${rawId}`;
}

export interface RoutedTabEntry {
  id: string;
  title: string;
  url: string;
  current: boolean;
  windowId?: number;
  bridge?: true;
  access?: Exclude<BridgeAccess, 'none'>;
  expiresAt?: string;
}

/** Minimal surface of `createBrowser()` consumed by the router (easy to fake in unit tests). */
export interface RoutedBrowser {
  run<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, retryOnDisconnect?: boolean): Promise<T>;
  scratch<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
  show(): Promise<void>;
  tabs(): Promise<{ id: string; title: string; url: string; current: boolean; windowId?: number }[]>;
  switchTab(id: string): Promise<void>;
  closePage(id?: string): Promise<{ closed: boolean; id: string | null }>;
  status(): BrowserStatus;
  stop(): void;
  dispose(): void;
  cleanup?(): void;
}

export interface BrowserRouterOptions {
  bundled: RoutedBrowser;
  broker?: BridgeBroker;
  /** Lazy broker accessor so hosts can enable/disable the bridge at runtime without restarting. */
  getBroker?: () => BridgeBroker | undefined;
  taint?: TaintTracker;
  handoff?: HandoffHook;
  handoffTimeoutMs?: number;
  onSensitiveBlocked?: (event: BridgeSensitiveEvent) => void;
  /** If true, `dispose()` also calls `broker.stop()`. Defaults to false. */
  manageBroker?: boolean;
}

const INVALIDATING_CODES = new Set([
  'BRIDGE_TAB_NOT_AUTHORIZED',
  'BRIDGE_TAB_LOCKED',
  'BRIDGE_HALTED',
  'BRIDGE_FORBIDDEN_URL',
]);

export function createBrowserRouter(options: BrowserRouterOptions) {
  const { bundled, taint, handoff, onSensitiveBlocked } = options;
  const resolveBroker = () => options.getBroker ? options.getBroker() : options.broker;
  const handoffTimeoutMs = options.handoffTimeoutMs ?? DEFAULT_BRIDGE_HANDOFF_TIMEOUT_MS;
  let activeBridgeTabId: string | null = null;

  function taintSource(tabId: string): string {
    const snap = resolveBroker()?.listAuthorizedTabs().find(tab => tab.id === tabId);
    const origin = snap?.origin || (snap?.url ? bridgeOriginOf(snap.url) : '');
    return origin ? `bridge:${origin}` : `bridge:${tabId}`;
  }

  function markBridgeRead(tabId: string, action: string): void {
    taint?.mark('page', taintSource(tabId), action);
  }

  async function handleSensitiveBlock(tabId: string, err: unknown, signal?: AbortSignal): Promise<never> {
    if (err instanceof BridgeBrokerError && err.code === 'BRIDGE_SENSITIVE_BLOCKED' && err.sensitive) {
      const event = err.sensitive;
      onSensitiveBlocked?.(event);
      if (handoff) {
        const outcome = await handoff.begin({
          id: handoffId(),
          prompt: event.prompt,
          surface: `bridge:${event.origin || event.tabId}`,
          timeoutMs: handoffTimeoutMs,
        }, signal);
        // Automatically lift the extension privacy curtain once the user resolves the handoff.
        if (outcome === 'continue' || outcome === 'cancel') {
          resolveBroker()?.clearPrivacy(tabId);
        }
        const suffix = outcome === 'continue'
          ? '（用户已人工接管完成，请先重新读取页面确认状态）'
          : outcome === 'cancel'
            ? '（用户已取消人工接管）'
            : outcome === 'timeout'
              ? '（人工接管等待超时）'
              : '（人工接管已急停）';
        throw new BridgeBrokerError('BRIDGE_SENSITIVE_BLOCKED', `${event.prompt}${suffix}`, event);
      }
    }
    throw err;
  }

  function wrapBridgePage(tabId: string, raw: Page, signal?: AbortSignal): Page {
    const guard = async <T>(fn: () => Promise<T>, isRead = false, readAction = '', sensitiveGuard = false): Promise<T> => {
      try {
        const value = await fn();
        if (isRead) markBridgeRead(tabId, readAction);
        return value;
      } catch (err) {
        if (err instanceof BridgeBrokerError && INVALIDATING_CODES.has(err.code)) {
          if (activeBridgeTabId === tabId) activeBridgeTabId = null;
        }
        if (sensitiveGuard) return await handleSensitiveBlock(tabId, err, signal);
        throw err;
      }
    };
    return {
      open: () => guard(() => raw.open('about:blank')),
      read: opts => guard(() => raw.read(opts), true, 'read'),
      delta: () => guard(() => raw.delta ? raw.delta() : raw.read(), true, 'delta'),
      brief: () => guard(() => raw.brief(), true, 'brief'),
      location: () => guard(() => raw.location(), true, 'location'),
      click: target => guard(() => raw.click(target), false, '', true),
      type: (target, text) => guard(() => raw.type(target, text), false, '', true),
      press: key => guard(() => raw.press(key)),
      scroll: (direction, target) => guard(() => raw.scroll(direction, target)),
      wait: (condition, timeoutMs, waitSignal) => guard(() => raw.wait(condition, timeoutMs, waitSignal)),
      has: condition => guard(() => raw.has(condition), true, 'has'),
      extract: spec => guard(() => raw.extract(spec), true, 'extract'),
      evaluate: (script, args) => guard(() => raw.evaluate(script, args)),
      shot: () => guard(() => raw.shot(), true, 'shot'),
      ...(raw.shotOverlay ? { shotOverlay: (opts) => guard(() => raw.shotOverlay!(opts), true, 'shotOverlay') } : {}),
      bringToFront: () => guard(() => raw.bringToFront()),
      takeDialogs: () => raw.takeDialogs(),
    };
  }

  return {
    /** Active bridge tab ID (`bridge:<rawId>`) when routed to the user's browser, otherwise `null`. */
    activeBridgeTab(): string | null {
      return activeBridgeTabId ? formatBridgeTabId(activeBridgeTabId) : null;
    },

    /** `page_open` always targets the bundled isolated browser, never the user's daily browser. */
    async open(url: string): Promise<void> {
      activeBridgeTabId = null;
      await bundled.run(page => page.open(url));
    },

    async run<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, retryOnDisconnect?: boolean): Promise<T> {
      const broker = resolveBroker();
      if (!activeBridgeTabId || !broker) {
        return await bundled.run(work, retryOnDisconnect);
      }
      const tabId = activeBridgeTabId;
      const controller = new AbortController();
      try {
        broker.assertActionAllowed(tabId, 'location');
      } catch (err) {
        if (err instanceof BridgeBrokerError && INVALIDATING_CODES.has(err.code)) {
          if (activeBridgeTabId === tabId) activeBridgeTabId = null;
        }
        throw err;
      }
      const page = wrapBridgePage(tabId, broker.createPage(tabId), controller.signal);
      return await work(page, controller.signal);
    },

    /** Scratch tabs always run inside the bundled isolated browser. */
    scratch<T>(work: (page: Page, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
      return bundled.scratch(work, signal);
    },

    async show(): Promise<void> {
      if (activeBridgeTabId) {
        throw new BridgeBrokerError('BRIDGE_READ_ONLY', '日常浏览器桥接不主动抢占或切换浏览器窗口焦点');
      }
      await bundled.show();
    },

    async tabs(): Promise<RoutedTabEntry[]> {
      const broker = resolveBroker();
      const bridgeTabs = broker ? broker.listAuthorizedTabs() : [];
      if (!bridgeTabs.length) {
        return await bundled.tabs();
      }
      let bundledTabs: RoutedTabEntry[] = [];
      try {
        bundledTabs = await bundled.tabs();
      } catch {
        // Keep authorized bridge tabs visible even if the isolated browser has not started yet.
        bundledTabs = [];
      }
      const mergedBundled = activeBridgeTabId
        ? bundledTabs.map(tab => ({ ...tab, current: false }))
        : bundledTabs;
      const mergedBridge: RoutedTabEntry[] = bridgeTabs.map(tab => ({
        id: formatBridgeTabId(tab.id),
        title: tab.title || '（无标题）',
        url: tab.url,
        current: activeBridgeTabId === tab.id,
        bridge: true,
        access: tab.access,
        expiresAt: tab.expiresAt,
      }));
      return [...mergedBundled, ...mergedBridge];
    },

    async switchTab(id: string): Promise<void> {
      const rawId = parseBridgeTabId(id);
      if (rawId !== null) {
        const broker = resolveBroker();
        if (!broker) {
          throw new BridgeBrokerError('BRIDGE_NOT_READY', '日常浏览器桥接未启用');
        }
        broker.assertActionAllowed(rawId, 'location');
        activeBridgeTabId = rawId;
        return;
      }
      await bundled.switchTab(id);
      activeBridgeTabId = null;
    },

    async closePage(id?: string): Promise<{ closed: boolean; id: string | null }> {
      if (id !== undefined && isBridgeTabId(id)) {
        throw new BridgeBrokerError('BRIDGE_READ_ONLY', '日常浏览器桥接不会关闭你的标签页；如需断开，请在扩展弹窗点击「立即收回」');
      }
      if (id === undefined && activeBridgeTabId) {
        throw new BridgeBrokerError('BRIDGE_READ_ONLY', '日常浏览器桥接不会关闭你的标签页；如需断开，请在扩展弹窗点击「立即收回」');
      }
      return await bundled.closePage(id);
    },

    status(): BrowserStatus {
      return bundled.status();
    },

    stop(): void {
      activeBridgeTabId = null;
      bundled.stop();
    },

    cleanup(): void {
      activeBridgeTabId = null;
      bundled.cleanup?.();
    },

    dispose(): void {
      activeBridgeTabId = null;
      bundled.dispose();
      const broker = resolveBroker();
      if (options.manageBroker && broker) {
        void broker.stop();
      }
    },
  };
}
