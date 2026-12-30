// src/browser/bridgePref.ts
// Reads the browser source preference written by the DSH settings page (`<dataDir>/browser-ui.json`).
// The MCP process reads the same file as the plugin process; missing/corrupt values fall back to safe defaults.
import { readFileSync } from 'node:fs';
import { browserUiPrefPath } from './headed.ts';

export type BrowserSource = 'bundled' | 'system-bridge';

export interface BrowserBridgePref {
  port: number;
  tabId: string;
}

export interface BrowserSourcePref {
  source: BrowserSource;
  systemFallback: boolean;
  bridge: BrowserBridgePref;
}

export const DEFAULT_BROWSER_BRIDGE_PORT = 9222;

export const DEFAULT_BROWSER_SOURCE_PREF: BrowserSourcePref = {
  source: 'bundled',
  systemFallback: false,
  bridge: { port: DEFAULT_BROWSER_BRIDGE_PORT, tabId: '' },
};

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Lenient parser for the raw browser-ui.json object; anything unrecognised falls back to the documented defaults. */
export function parseBrowserSourcePref(raw: unknown): BrowserSourcePref {
  const obj = isRecord(raw) ? raw : {};
  const bridge = isRecord(obj['bridge']) ? obj['bridge'] : {};
  const port = typeof bridge['port'] === 'number' && Number.isSafeInteger(bridge['port']) && bridge['port'] >= 1 && bridge['port'] <= 65535
    ? bridge['port']
    : DEFAULT_BROWSER_BRIDGE_PORT;
  return {
    source: obj['source'] === 'system-bridge' ? 'system-bridge' : 'bundled',
    systemFallback: obj['systemFallback'] === true,
    bridge: { port, tabId: typeof bridge['tabId'] === 'string' ? bridge['tabId'] : '' },
  };
}

export function readBrowserSourcePref(dataDir: string): BrowserSourcePref {
  try {
    const raw = JSON.parse(readFileSync(browserUiPrefPath(dataDir), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return parseBrowserSourcePref(raw);
  } catch {
    return { source: 'bundled', systemFallback: false, bridge: { port: DEFAULT_BROWSER_BRIDGE_PORT, tabId: '' } };
  }
}
