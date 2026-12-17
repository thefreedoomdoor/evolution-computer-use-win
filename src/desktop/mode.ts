/**
 * How the agent uses the user's computer: not at all, one window with posted input, a separate Windows session where
 * input is real but the user's desktop is untouched, or the whole screen with the real mouse and keyboard. The same
 * four words are the CLI flag, the MCP tool's argument and what the status reports, so every place that talks about
 * the mode says the same thing.
 */
export type DesktopMode = 'off' | 'background' | 'session' | 'foreground';

export const DESKTOP_MODES = ['off', 'background', 'session', 'foreground'] as const;

export function isDesktopMode(value: unknown): value is DesktopMode {
  return value === 'off' || value === 'background' || value === 'session' || value === 'foreground';
}
