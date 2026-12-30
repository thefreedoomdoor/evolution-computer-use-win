/**
 * Per-program overrides of the global desktop mode (foreground / session / background).
 * The DSH plugin writes app-policies.json; the server reads it before an
 * operation on a program and switches mode only for that operation. The
 * contract is docs/design/appearance.md.
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { errorText } from './shared/faults.ts';

export type PolicyMode = 'background' | 'session' | 'foreground';
const POLICY_RANK: Record<PolicyMode, number> = { background: 1, session: 2, foreground: 3 };
/** How to read and act a program: accessibility text (uia), pixels (screen), or the agent's own browser (CDP). */
export type Perception = 'uia' | 'screen' | 'browser';
export const PERCEPTIONS: readonly Perception[] = ['uia', 'screen', 'browser'];

export interface AppPolicy {
  /** `exe:<name.exe>`, `app:<name the agent opened>` or `title:<window title>`. */
  match: string;
  label: string;
  mode: PolicyMode;
  /** Optional hard permission ceiling: never escalate above this mode even if global mode or request asks higher. */
  maxMode?: PolicyMode;
  /** Optional per-app perception hint the agent is told to prefer (M4). Absent means "let the agent decide". */
  perception?: Perception;
}

export class PolicyCeilingError extends Error {
  readonly code = 'POLICY_CEILING_EXCEEDED';
  readonly policyMatch: string;
  readonly maxMode: PolicyMode;
  readonly requestedMode: PolicyMode;
  constructor(policy: AppPolicy, requestedMode: PolicyMode) {
    const maxMode = policy.maxMode!;
    super(`POLICY_CEILING_EXCEEDED: 应用策略「${policy.match}」允许的最高权限模式是 ${maxMode}，拒绝升档到 ${requestedMode}；如需放行，请由用户在设置页调整 app-policies.json 的 maxMode。`);
    this.name = 'PolicyCeilingError';
    this.policyMatch = policy.match;
    this.maxMode = maxMode;
    this.requestedMode = requestedMode;
  }
}

export function policyRank(mode: PolicyMode): number {
  return POLICY_RANK[mode];
}

export function checkPolicyCeiling(policy: AppPolicy | undefined, requestedMode: PolicyMode): void {
  if (!policy?.maxMode) return;
  if (POLICY_RANK[requestedMode] > POLICY_RANK[policy.maxMode]) {
    throw new PolicyCeilingError(policy, requestedMode);
  }
}

export interface PolicyTarget { exe?: string; app?: string; title?: string }

export const POLICIES_FILE = join(homedir(), '.evolution-computer-use', 'app-policies.json');

/** Where the policies live: EVOCU_POLICIES_FILE for tests and unusual installs, else the shared data directory. */
export function policiesFile(): string {
  const named = process.env.EVOCU_POLICIES_FILE?.trim();
  return named || POLICIES_FILE;
}

export function parsePolicies(value: unknown): AppPolicy[] {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as { apps?: unknown };
  if (!Array.isArray(raw.apps)) return [];
  const seen = new Set<string>();
  const result: AppPolicy[] = [];
  for (const item of raw.apps) {
    if (typeof item !== 'object' || item === null) continue;
  const entry = item as { match?: unknown; label?: unknown; mode?: unknown; maxMode?: unknown; perception?: unknown };
    if (typeof entry.match !== 'string') continue;
    const match = entry.match.trim();
    const slash = match.indexOf(':');
    const kind = match.slice(0, slash).toLowerCase();
    const value = match.slice(slash + 1).trim();
    if (slash <= 0 || !value || !['exe', 'app', 'title'].includes(kind)) continue;
    if (entry.mode !== 'foreground' && entry.mode !== 'session' && entry.mode !== 'background') continue;
    const key = kind + ':' + value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const maxMode = entry.maxMode === 'foreground' || entry.maxMode === 'session' || entry.maxMode === 'background' ? entry.maxMode : undefined;
    const perception = entry.perception === 'uia' || entry.perception === 'screen' || entry.perception === 'browser' ? entry.perception : undefined;
    result.push({
      match: kind + ':' + value,
      label: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim().slice(0, 120) : value,
      mode: entry.mode,
      ...(maxMode ? { maxMode } : {}),
      ...(perception ? { perception } : {}),
    });
  }
  return result;
}

let cache: { path: string; stamp: number; value: AppPolicy[] } | undefined;
let lastFault: { path: string; text: string } | undefined;

/** Set when the policy file exists but cannot be read/parsed; cleared by the next successful read or when it disappears. */
export function policiesFault(): string | undefined {
  return lastFault?.text;
}

export function readAppPolicies(): AppPolicy[] {
  const file = policiesFile();
  let stamp: number | undefined;
  try { stamp = statSync(file).mtimeMs; } catch { /* absent: no overrides */ }
  if (stamp === undefined) {
    cache = { path: file, stamp: 0, value: [] };
    lastFault = undefined;
    return [];
  }
  if (cache && cache.path === file && cache.stamp === stamp) {
    lastFault = undefined;
    return cache.value;
  }
  try {
    const value = parsePolicies(JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')));
    cache = { path: file, stamp, value };
    lastFault = undefined;
    return value;
  } catch (error) {
    // A corrupt edit must not silently drop per-app rules (maxMode included): keep the last good value. The first
    // read has none, so it stays conservatively empty. The failure is not cached, so the next read retries.
    const good = cache && cache.path === file && cache.stamp !== 0 ? cache.value : undefined;
    lastFault = { path: file, text: `应用策略文件读取失败，${good ? '沿用上一次生效的策略' : '暂按空策略处理'}（${file}）：${errorText(error)}` };
    return good ?? [];
  }
}

/** First matching policy for what the agent is about to touch. */
export function matchAppPolicy(policies: AppPolicy[], target: PolicyTarget): AppPolicy | undefined {
  const exe = target.exe?.trim().toLowerCase();
  const app = target.app?.trim().toLowerCase();
  const title = target.title?.trim().toLowerCase();
  for (const policy of policies) {
    const slash = policy.match.indexOf(':');
    const kind = policy.match.slice(0, slash);
    const wanted = policy.match.slice(slash + 1).toLowerCase();
    if (kind === 'exe' && exe && (exe === wanted || exe + '.exe' === wanted)) return policy;
    if (kind === 'app' && app && app === wanted) return policy;
    if (kind === 'title' && title && title === wanted) return policy;
  }
  return undefined;
}

export function forgetPolicies(): void {
  cache = undefined;
  lastFault = undefined;
}

/** What the policies say to use for one target, reading the file as it stands now; nothing when no policy matches. */
export function policyMode(target: PolicyTarget): PolicyMode | undefined {
  return matchAppPolicy(readAppPolicies(), target)?.mode;
}

/** The perception a policy asks the agent to prefer for one target, when one is set. */
export function policyPerception(target: PolicyTarget): Perception | undefined {
  return matchAppPolicy(readAppPolicies(), target)?.perception;
}
