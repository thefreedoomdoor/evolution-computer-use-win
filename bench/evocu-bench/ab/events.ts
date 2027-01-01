// bench/evocu-bench/ab/events.ts
// NDJSON parsing for `dsh --json` stdout (session / status step_end usage / final events).

import type { AbUsage } from './types.ts';

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : null;
}

export function asString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export interface NdjsonParseResult { events: JsonRecord[]; malformed: number }

/** Parses newline-delimited JSON; blank lines are ignored, non-JSON / non-object lines are counted as malformed. */
export function parseNdjson(text: string): NdjsonParseResult {
  const events: JsonRecord[] = [];
  let malformed = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (!line.startsWith('{')) { malformed += 1; continue; }
    try {
      const parsed: unknown = JSON.parse(line);
      const record = asRecord(parsed);
      if (record) events.push(record);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { events, malformed };
}

export function emptyUsage(): AbUsage {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, reasoningTokens: null };
}

export interface StepEndSummary { turn: number | null; step: number | null; usage: JsonRecord | null }

export interface EventSummary {
  sessionId: string | null;
  finalSeen: boolean;
  stepEndCount: number;
  steps: StepEndSummary[];
  usage: AbUsage;
}

function pick(ev: JsonRecord, key: string): unknown {
  if (ev[key] !== undefined) return ev[key];
  const data = asRecord(ev.data);
  return data ? data[key] : undefined;
}

/**
 * Summarizes `dsh --json` events:
 *  - {"type":"session","sessionId"}
 *  - {"type":"status","phase":"step_end","turn","step","usage":{inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,totalTokens[,reasoningTokens]}}
 *  - {"type":"final"}
 * Usage fields are summed over every step_end event; reasoningTokens is null when no event carried it.
 */
export function summarizeEvents(events: JsonRecord[]): EventSummary {
  let sessionId: string | null = null;
  let finalSeen = false;
  const steps: StepEndSummary[] = [];
  const usage = emptyUsage();
  let sawReasoning = false;
  let reasoningSum = 0;
  for (const ev of events) {
    const type = asString(pick(ev, 'type'));
    if (type === 'session') {
      const id = asString(pick(ev, 'sessionId'));
      if (id && !sessionId) sessionId = id;
      continue;
    }
    if (type === 'final') { finalSeen = true; continue; }
    if (type === 'status' && asString(pick(ev, 'phase')) === 'step_end') {
      const rawUsage = asRecord(pick(ev, 'usage'));
      steps.push({ turn: asNumber(pick(ev, 'turn')), step: asNumber(pick(ev, 'step')), usage: rawUsage });
      if (rawUsage) {
        usage.inputTokens += asNumber(rawUsage.inputTokens) ?? 0;
        usage.outputTokens += asNumber(rawUsage.outputTokens) ?? 0;
        usage.cacheReadTokens += asNumber(rawUsage.cacheReadTokens) ?? 0;
        usage.cacheWriteTokens += asNumber(rawUsage.cacheWriteTokens) ?? 0;
        usage.totalTokens += asNumber(rawUsage.totalTokens) ?? 0;
        const reasoning = asNumber(rawUsage.reasoningTokens);
        if (reasoning !== null) { sawReasoning = true; reasoningSum += reasoning; }
      }
    }
  }
  usage.reasoningTokens = sawReasoning ? reasoningSum : null;
  return { sessionId, finalSeen, stepEndCount: steps.length, steps, usage };
}
