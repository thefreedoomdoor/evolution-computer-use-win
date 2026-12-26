import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDesktopMode, type DesktopMode } from './mode.ts';

/** The file the DSH settings page writes and the CLI polls for the user's chosen desktop mode. */
export const DESKTOP_MODE_FILE = 'desktop-mode.json';

export function desktopModeFilePath(dataDir: string): string {
  return join(dataDir, DESKTOP_MODE_FILE);
}

/** The settings page's saved choice, or undefined when there is none (missing/malformed/unknown value). */
export function readSavedDesktopMode(dataDir: string): DesktopMode | undefined {
  try {
    const raw = JSON.parse(readFileSync(desktopModeFilePath(dataDir), 'utf8').replace(/^\uFEFF/, '')) as { desktopMode?: unknown } | null;
    return raw !== null && typeof raw === 'object' && isDesktopMode(raw.desktopMode) ? raw.desktopMode : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The mode the CLI starts in. The settings page's saved choice wins over the --desktop default
 * (the plugin passes its Config's desktopMode there on every start). With no saved choice, keep the flag.
 */
export function startupDesktopMode(dataDir: string, requested: DesktopMode): DesktopMode {
  return readSavedDesktopMode(dataDir) ?? requested;
}

export type BootDesktopAction =
  | { action: 'halt'; savedMode: DesktopMode }
  | { action: 'fallback-background'; savedMode: 'session' | 'foreground'; target: 'background' }
  | { action: 'apply'; savedMode: DesktopMode; target: DesktopMode }
  | { action: 'off'; savedMode: 'off' };

/**
 * Decides what the CLI should do at startup without ever auto-launching a child session or
 * foreground UAC helper (preventing stray HKCU\Run autostart launches such as Steam).
 */
export function resolveBootDesktopMode(savedMode: DesktopMode, stoppedAtStart: boolean): BootDesktopAction {
  if (stoppedAtStart) return { action: 'halt', savedMode };
  if (savedMode === 'session' || savedMode === 'foreground') {
    return { action: 'fallback-background', savedMode, target: 'background' };
  }
  if (savedMode === 'off') return { action: 'off', savedMode };
  return { action: 'apply', savedMode, target: savedMode };
}
