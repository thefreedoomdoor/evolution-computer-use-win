// src/browser/bridge.ts
// Read-only single-tab bridge to a browser the user started themselves with a debugging port.
// Never launches, closes or modifies that browser: it only talks to http://127.0.0.1:<port> and its page websocket.
import type { Page } from './page.ts';

export type BridgeErrorCode = 'BRIDGE_NOT_READY' | 'BRIDGE_TAB_MISSING' | 'BRIDGE_READ_ONLY';

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  /** The explanation without the `CODE：` prefix, reused as status detail/hint. */
  readonly detail: string;
  constructor(code: BridgeErrorCode, detail: string) {
    super(`${code}：${detail}`);
    this.name = 'BridgeError';
    this.code = code;
    this.detail = detail;
  }
}

export interface BridgeTab { id: string; title: string; url: string }

export const bridgeNotReadyDetail = (port: number): string =>
  `连不上本机浏览器调试端口（127.0.0.1:${port}）；请先用调试端口启动浏览器（例如 chrome.exe --remote-debugging-port=${port}），插件不会启动或修改你的浏览器`;
export const bridgeTabMissingDetail = (tabId: string): string =>
  `选中的标签页已经不在（${tabId}），请在设置页重新选择标签页`;
export const BRIDGE_NO_TAB_DETAIL = '还没有选择要只读的标签页，请先在 DSH 设置页「浏览器来源」里点「检测端口 / 刷新标签页」并选中一个标签页';
export const BRIDGE_READ_ONLY_ACTION_DETAIL = '桥接模式只读：不点击、不输入、不切标签页';
export const BRIDGE_READ_ONLY_SCRIPT_DETAIL = '桥接模式只读：不执行页面脚本';
export const BRIDGE_READ_ONLY_PAGE_DETAIL = '桥接模式只读：不打开或切换页面';

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

interface RawBridgeTarget extends Record<string, unknown> {
  id?: unknown; type?: unknown; title?: unknown; url?: unknown; webSocketDebuggerUrl?: unknown;
}

async function fetchBridgeTargets(port: number, fetchImpl: typeof fetch = fetch): Promise<RawBridgeTarget[]> {
  let response: Response;
  try {
    response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) });
  } catch {
    throw new BridgeError('BRIDGE_NOT_READY', bridgeNotReadyDetail(port));
  }
  if (!response.ok) throw new BridgeError('BRIDGE_NOT_READY', bridgeNotReadyDetail(port));
  let list: unknown;
  try { list = await response.json(); } catch { throw new BridgeError('BRIDGE_NOT_READY', bridgeNotReadyDetail(port)); }
  return Array.isArray(list) ? list.filter(isRecord) as RawBridgeTarget[] : [];
}

/** Page targets currently open in the user's browser on the loopback debugging port. */
export async function listBridgeTabs(port: number, fetchImpl: typeof fetch = fetch): Promise<BridgeTab[]> {
  const targets = await fetchBridgeTargets(port, fetchImpl);
  return targets
    .filter(target => target.type === 'page' && typeof target.id === 'string')
    .map(target => ({
      id: target.id as string,
      title: typeof target.title === 'string' ? target.title : '',
      url: typeof target.url === 'string' ? target.url : '',
    }));
}

/** The page websocket URL of the one tab the user selected; errors carry the bridge contract codes. */
export async function bridgeTabSocket(port: number, tabId: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const targets = await fetchBridgeTargets(port, fetchImpl);
  const target = targets.find(entry => entry.type === 'page' && entry.id === tabId);
  if (!target || typeof target.webSocketDebuggerUrl !== 'string' || !target.webSocketDebuggerUrl) {
    throw new BridgeError('BRIDGE_TAB_MISSING', bridgeTabMissingDetail(tabId));
  }
  return target.webSocketDebuggerUrl;
}

/**
 * The Page-layer read-only gate: every call path (tools, procedures, page_batch) receives this wrapper, so
 * reads pass through and every mutating action is refused before it can touch the user's browser.
 */
export function createReadOnlyPage(page: Page): Page {
  const deny = (detail: string) => async (): Promise<never> => { throw new BridgeError('BRIDGE_READ_ONLY', detail); };
  return {
    open: deny(BRIDGE_READ_ONLY_PAGE_DETAIL),
    read: options => page.read(options),
    delta: () => (page.delta ? page.delta() : Promise.resolve('')),
    brief: () => page.brief(),
    location: () => page.location(),
    click: deny(BRIDGE_READ_ONLY_ACTION_DETAIL),
    type: deny(BRIDGE_READ_ONLY_ACTION_DETAIL),
    press: deny(BRIDGE_READ_ONLY_ACTION_DETAIL),
    scroll: deny(BRIDGE_READ_ONLY_ACTION_DETAIL),
    wait: (condition, timeoutMs, signal) => page.wait(condition, timeoutMs, signal),
    has: condition => page.has(condition),
    extract: spec => page.extract(spec),
    evaluate: deny(BRIDGE_READ_ONLY_SCRIPT_DETAIL),
    shot: () => page.shot(),
    bringToFront: deny(BRIDGE_READ_ONLY_ACTION_DETAIL),
    takeDialogs: () => page.takeDialogs(),
  };
}
