// bench/evocu-bench/ab/audit.ts
// audit-live.tsv (12 columns) reading, per-run diff and summary for the A/B runner.
// Columns (src/audit.ts flush): at, ok('1'/'0'), action, app, detail, reason, shot, hwnd, mode, effortMode(lane), effortApplied, effortReason.

import { existsSync, readFileSync } from 'node:fs';
import type { AbRunAuditSummary } from './types.ts';

export const AUDIT_COLUMNS = 12;
/** src/audit.ts rewrites audit-live.tsv with at most this many rows (LIVE_ROWS = 40). */
export const AUDIT_LIVE_ROWS = 40;

export interface AuditRow {
  /** HH:mm:ss local clock. */
  at: string;
  ok: boolean;
  action: string;
  app: string;
  detail: string;
  reason: string;
  shot: string;
  hwnd: string;
  mode: string;
  /** Column 10 (effortMode in audit.ts): lane, e.g. fast / elevated / follow-host / single. Empty when the plugin wrote nothing. */
  lane: string;
  /** Column 11 (effortApplied in audit.ts): applied effort id (off / low / high ...). */
  effort: string;
  /** Column 12 (effortReason in audit.ts): decision reason, e.g. steady_fast / trigger_last_step_failed. */
  effortReason: string;
}

/** Parses one audit-live.tsv line; blank lines return null. Missing trailing columns are padded with ''. */
export function parseAuditLiveLine(line: string): AuditRow | null {
  if (!line.trim()) return null;
  const cells = line.split('\t');
  while (cells.length < AUDIT_COLUMNS) cells.push('');
  const [at = '', ok = '', action = '', app = '', detail = '', reason = '', shot = '', hwnd = '', mode = '', effortMode = '', effortApplied = '', effortReason = ''] = cells;
  return {
    at: at.trim(),
    ok: ok.trim() === '1',
    action: action.trim(),
    app: app.trim(),
    detail: detail.trim(),
    reason: reason.trim(),
    shot: shot.trim(),
    hwnd: hwnd.trim(),
    mode: mode.trim(),
    lane: effortMode.trim(),
    effort: effortApplied.trim(),
    effortReason: effortReason.trim(),
  };
}

export function parseAuditRows(lines: string[]): AuditRow[] {
  const rows: AuditRow[] = [];
  for (const line of lines) {
    const row = parseAuditLiveLine(line);
    if (row) rows.push(row);
  }
  return rows;
}

/** Reads audit-live.tsv as raw lines; a missing file is an empty list (never throws). */
export function readAuditLines(file: string): string[] {
  try {
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim().length > 0);
  } catch {
    return [];
  }
}

/**
 * The new lines of `after` relative to `before`. audit-live.tsv is rewritten with its last 40 rows at every step,
 * so `after` equals (before + new).slice(-40): the longest suffix of `before` that is a prefix of `after` is the
 * carried-over part and the rest is new.
 */
export function diffAuditLines(before: string[], after: string[]): string[] {
  const b = before.filter((line) => line.trim().length > 0);
  const a = after.filter((line) => line.trim().length > 0);
  if (a.length === 0) return [];
  if (b.length === 0) return a;
  const max = Math.min(b.length, a.length);
  for (let cand = max; cand > 0; cand -= 1) {
    let match = true;
    for (let i = 0; i < cand; i += 1) {
      if (b[b.length - cand + i] !== a[i]) { match = false; break; }
    }
    if (match) return a.slice(cand);
  }
  return a;
}

/** Summarizes the audit rows added by one run. avg retries per run = rows with ok === false. */
export function summarizeAudit(newLines: string[]): AbRunAuditSummary {
  const rows = parseAuditRows(newLines);
  const laneCounts: Record<string, number> = {};
  const effortCounts: Record<string, number> = {};
  const reasonCounts: Record<string, number> = {};
  let ok = 0;
  for (const row of rows) {
    if (row.ok) ok += 1;
    const lane = row.lane || '(空)';
    laneCounts[lane] = (laneCounts[lane] ?? 0) + 1;
    const effort = row.effort || '(空)';
    effortCounts[effort] = (effortCounts[effort] ?? 0) + 1;
    const reason = row.effortReason || '(空)';
    reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;
  }
  const retries = rows.length - ok;
  const laneText = Object.entries(laneCounts).map(([k, v]) => `${k}=${v}`).join('、') || '无';
  const detail = rows.length === 0
    ? 'audit-live.tsv 没有新增行（文件缺失或本 run 未产生审计动作；不判失败）'
    : `新增 ${rows.length} 行（ok=${ok}，ok=0 计重试 ${retries} 行）；lane：${laneText}`;
  const capped = rows.length >= AUDIT_LIVE_ROWS ? '；达到 audit-live.tsv 的 40 行上限，计数为下界' : '';
  return { rows: rows.length, ok, retries, laneCounts, effortCounts, reasonCounts, detail: detail + capped };
}
