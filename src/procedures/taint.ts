// src/procedures/taint.ts
// 会话污点跟踪：agent 在本次会话里读过不受信任的网页/桌面内容后，保存 risky 操作（桌面/outward/script）先落成草稿，
// 由用户审阅 diff 后再回放。确定性规则，不跑模型。
import type { Procedure } from './format.ts';

export type TaintKind = 'page' | 'desktop' | 'clipboard';

export interface TaintEvent { at: string; kind: TaintKind; source: string; detail?: string }

/** 可信来源名单：逗号分隔的 host / host:port / *.example.com；`*` 表示全部可信；默认空（全部标脏）。 */
export function parseTrustedOrigins(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw.split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
}

/** `origin` 形如 `https://example.com`（或只有 host）；命中名单即视为可信。 */
export function isTrustedOrigin(origin: string, trusted: readonly string[]): boolean {
  if (!origin) return false;
  const lower = origin.toLowerCase();
  let host = '';
  let hostPort = '';
  try { const u = new URL(lower); host = u.hostname; hostPort = u.host; } catch { host = lower; hostPort = lower; }
  for (const item of trusted) {
    if (item === '*') return true;
    const pattern = item.toLowerCase();
    if (pattern === lower || pattern === hostPort || pattern === host) return true;
    if (pattern.startsWith('*.') && (host === pattern.slice(2) || host.endsWith('.' + pattern.slice(2)))) return true;
  }
  return false;
}

/** origin of a page URL; about:blank and unparsable URLs answer ''. */
export function originOf(url: string): string {
  const trimmed = String(url ?? '').trim();
  if (!trimmed || /^about:/i.test(trimmed)) return '';
  try { return new URL(trimmed).origin; } catch { return ''; }
}

export interface TaintOptions { trustedOrigins?: string[]; enabled?: boolean; now?: () => Date }

export class TaintTracker {
  private readonly events: TaintEvent[] = [];
  private readonly trusted: string[];
  private readonly now: () => Date;
  readonly enabled: boolean;
  constructor(options: TaintOptions = {}) {
    this.trusted = options.trustedOrigins ?? [];
    this.enabled = options.enabled !== false;
    this.now = options.now ?? (() => new Date());
  }
  /** 记录一次读取；网页来源在可信名单里就不标。返回是否被标脏。 */
  mark(kind: TaintKind, source: string, detail?: string): boolean {
    if (!this.enabled) return false;
    const clean = String(source ?? '').trim();
    if (!clean) return false;
    if (kind === 'page' && isTrustedOrigin(clean, this.trusted)) return false;
    const exists = this.events.some(event => event.kind === kind && event.source === clean);
    if (exists) return false;
    this.events.push({ at: this.now().toISOString(), kind, source: clean, ...(detail ? { detail } : {}) });
    if (this.events.length > 50) this.events.splice(0, this.events.length - 50);
    return true;
  }
  list(): TaintEvent[] { return [...this.events]; }
  dirty(): boolean { return this.events.length > 0; }
  clear(): void { this.events.length = 0; }
  /** 一句话说清读过什么：网页 https://a.com；桌面 app wechat.exe「微信」。 */
  summary(max = 200): string {
    const parts = this.events.map(event => event.kind === 'page' ? `网页 ${event.source}` : event.kind === 'desktop' ? `桌面 ${event.source}` : `剪贴板 ${event.source}`);
    const text = [...new Set(parts)].join('；');
    const chars = [...text];
    return chars.length > max ? chars.slice(0, max).join('') + '…' : text;
  }
}

/** 哪些操作要先审：桌面/子会话流程、任一步 outward、任一步 script。 */
export function isRiskyProcedure(procedure: Procedure): { risky: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (procedure.where !== undefined) reasons.push(procedure.where === 'mixed' ? '混合流程含桌面步骤' : `桌面流程（where=${procedure.where}）`);
  for (const [index, step] of (procedure.steps ?? []).entries()) {
    if ('outward' in step && step.outward === true) reasons.push(`第 ${index + 1} 步含 outward`);
    if ('script' in step) reasons.push(`第 ${index + 1} 步是 script`);
  }
  return { risky: reasons.length > 0, reasons };
}

export function taintTrackerFromEnv(env: NodeJS.ProcessEnv = process.env): TaintTracker {
  return new TaintTracker({
    trustedOrigins: parseTrustedOrigins(env.EVOCU_TRUSTED_ORIGINS),
    enabled: env.EVOCU_PROCEDURE_TAINT !== '0',
  });
}
