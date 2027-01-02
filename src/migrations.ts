// src/migrations.ts
// Non-destructive backward-compatible schema migrations for v0.7 / v0.8 / v0.9 / v0.10 data files
// into the frozen v1.0.0 contract (`schemaVersion: 1`).
import { parseRoutinesConfig, type RoutinesConfig } from './routines/store.ts';
import { DEFAULT_BROWSER_BRIDGE_PREF, type BrowserBridgePref } from './browser/bridgeHost.ts';

export const SCHEMA_VERSION = 1;

export interface MigrationResult<T> {
  value: T;
  migrated: boolean;
  fromVersion: number;
  toVersion: 1;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function detectedVersion(obj: Record<string, unknown>): number {
  if (typeof obj['schemaVersion'] === 'number' && Number.isSafeInteger(obj['schemaVersion']) && obj['schemaVersion'] >= 1) {
    return obj['schemaVersion'];
  }
  if (typeof obj['version'] === 'number' && Number.isSafeInteger(obj['version']) && obj['version'] >= 1) {
    return obj['version'];
  }
  return 0;
}

/**
 * Losslessly normalizes a v0.7–v0.10 Procedure JSON into schemaVersion 1.
 * All existing and unknown fields are preserved intact; no destructive rewrite occurs.
 */
export function migrateProcedure(raw: unknown): MigrationResult<Record<string, unknown>> {
  if (!isRecord(raw)) throw new Error('Procedure 必须是 JSON 对象，无法迁移');
  const fromVersion = detectedVersion(raw);
  const needsStamp = raw['schemaVersion'] !== SCHEMA_VERSION;
  const value: Record<string, unknown> = { ...raw, schemaVersion: SCHEMA_VERSION };
  return {
    value,
    migrated: needsStamp || fromVersion < SCHEMA_VERSION,
    fromVersion,
    toVersion: SCHEMA_VERSION,
  };
}

/** Losslessly migrates `appearance.json` from older versions while preserving user colors/fonts/custom fields. */
export function migrateAppearance(raw: unknown): MigrationResult<Record<string, unknown>> {
  const src = isRecord(raw) ? raw : {};
  const fromVersion = detectedVersion(src);
  const needsStamp = src['schemaVersion'] !== SCHEMA_VERSION || src['version'] !== 1;
  const value: Record<string, unknown> = {
    ...src,
    version: 1,
    schemaVersion: SCHEMA_VERSION,
  };
  return {
    value,
    migrated: needsStamp || fromVersion < SCHEMA_VERSION,
    fromVersion,
    toVersion: SCHEMA_VERSION,
  };
}

/** Losslessly migrates `browser-bridge.json` (adding v0.10 `halted` default and `schemaVersion: 1`). */
export function migrateBrowserBridge(raw: unknown): MigrationResult<BrowserBridgePref & { schemaVersion: 1; version: 1 }> {
  const src = isRecord(raw) ? raw : {};
  const fromVersion = detectedVersion(src);
  const ttlRaw = typeof src['ttlMinutes'] === 'number' && Number.isFinite(src['ttlMinutes'])
    ? Math.round(Math.min(240, Math.max(1, src['ttlMinutes'])))
    : DEFAULT_BROWSER_BRIDGE_PREF.ttlMinutes;
  const value: BrowserBridgePref & { schemaVersion: 1; version: 1 } = {
    schemaVersion: SCHEMA_VERSION,
    version: 1,
    enabled: src['enabled'] === true,
    allowEval: src['allowEval'] === true,
    ttlMinutes: ttlRaw,
    pairingToken: typeof src['pairingToken'] === 'string' ? src['pairingToken'].trim().slice(0, 128) : '',
    halted: src['halted'] === true,
  };
  const migrated = src['schemaVersion'] !== SCHEMA_VERSION || typeof src['halted'] !== 'boolean' || fromVersion < SCHEMA_VERSION;
  return { value, migrated, fromVersion, toVersion: SCHEMA_VERSION };
}

/** Losslessly migrates `routines.json` into schemaVersion 1 (never enables foreground/L3). */
export function migrateRoutinesConfig(raw: unknown): MigrationResult<RoutinesConfig> {
  const src = isRecord(raw) ? raw : {};
  const fromVersion = detectedVersion(src);
  const value = parseRoutinesConfig(src);
  const migrated = src['schemaVersion'] !== SCHEMA_VERSION || fromVersion < SCHEMA_VERSION;
  return { value, migrated, fromVersion, toVersion: SCHEMA_VERSION };
}
