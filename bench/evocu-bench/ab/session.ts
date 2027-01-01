// bench/evocu-bench/ab/session.ts
// DSH session log reading: session.v4.jsonl.zstd is a concatenation of zstd frames; decode frame by frame
// (zstd magic 0x28B52FFD, split on magic, zlib.zstdDecompressSync), then parse the JSONL records for
// request/header config.reasoningEffort and model/selection entries.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { AuditRow } from './audit.ts';
import { asRecord, asString, type JsonRecord } from './events.ts';
import type { AbStep, ModelSelectionInfo } from './types.ts';

export const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
export const SESSION_FILE_NAME = 'session.v4.jsonl.zstd';

export interface ZstdDecodeResult { frames: string[]; errors: string[] }

function magicPositions(buf: Buffer): number[] {
  const out: number[] = [];
  let pos = 0;
  while (pos + 4 <= buf.length) {
    const idx = buf.indexOf(ZSTD_MAGIC, pos);
    if (idx < 0) break;
    out.push(idx);
    pos = idx + ZSTD_MAGIC.length;
  }
  return out;
}

/**
 * Splits a buffer into zstd frames at every 0x28B52FFD magic and decompresses each frame with
 * zlib.zstdDecompressSync. A magic sequence inside compressed payload (false split) makes that slice fail to
 * decompress, so the slice is merged with the following one and retried; undecodable tails are reported in
 * errors instead of throwing.
 */
export function decodeZstdFrames(buf: Buffer): ZstdDecodeResult {
  const frames: string[] = [];
  const errors: string[] = [];
  if (buf.length === 0) return { frames, errors };
  const positions = magicPositions(buf);
  if (positions.length === 0) {
    errors.push('未找到 zstd 帧魔数 0x28B52FFD');
    return { frames, errors };
  }
  if (positions[0] !== 0) errors.push(`文件开头有 ${positions[0]} 字节不是 zstd 帧`);
  let i = 0;
  while (i < positions.length) {
    let j = i + 1;
    let decoded: Buffer | null = null;
    while (j <= positions.length) {
      const end = j < positions.length ? positions[j]! : buf.length;
      try {
        decoded = zstdDecompressSync(buf.subarray(positions[i]!, end));
        break;
      } catch {
        j += 1;
      }
    }
    if (decoded === null) {
      errors.push(`第 ${i + 1} 个魔数起的帧无法解压（偏移 ${positions[i]}）`);
      break;
    }
    frames.push(decoded.toString('utf8'));
    i = j;
  }
  return { frames, errors };
}

export interface SessionParseResult { records: JsonRecord[]; malformed: number }

/** Parses decompressed JSONL records; blank lines are ignored, bad lines counted. */
export function parseSessionJsonl(text: string): SessionParseResult {
  const records: JsonRecord[] = [];
  let malformed = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      const record = asRecord(parsed);
      if (record) records.push(record);
      else malformed += 1;
    } catch {
      malformed += 1;
    }
  }
  return { records, malformed };
}

export interface SessionAnalysis {
  recordCount: number;
  malformed: number;
  /** One entry per request/header record: config.reasoningEffort, or 'default' when the field is absent. */
  requestEfforts: string[];
  requestModels: Array<{ provider: string | null; model: string | null; reasoningEffort: string }>;
  /** model/selection records in order (an empty or missing reasoningEffort is null = back to model default). */
  selections: ModelSelectionInfo[];
}

export function analyzeSessionText(text: string): SessionAnalysis {
  const { records, malformed } = parseSessionJsonl(text);
  const requestEfforts: string[] = [];
  const requestModels: SessionAnalysis['requestModels'] = [];
  const selections: ModelSelectionInfo[] = [];
  for (const record of records) {
    const type = asString(record.type);
    if (type === 'request/header') {
      const header = asRecord(asRecord(record.data)?.header);
      const config = asRecord(header?.config);
      const effort = asString(config?.reasoningEffort);
      const normalized = effort && effort.trim() ? effort.trim() : 'default';
      requestEfforts.push(normalized);
      requestModels.push({
        provider: asString(config?.provider),
        model: asString(config?.model),
        reasoningEffort: normalized,
      });
      continue;
    }
    if (type === 'model/selection') {
      const data = asRecord(record.data) ?? {};
      const effort = asString(data.reasoningEffort);
      selections.push({
        provider: asString(data.provider) ?? '',
        model: asString(data.model) ?? '',
        reasoningEffort: effort && effort.trim() ? effort.trim() : null,
      });
    }
  }
  return { recordCount: records.length, malformed, requestEfforts, requestModels, selections };
}

/** Recursively finds a sessionId directory under sessionsDir holding session.v4.jsonl.zstd. */
export function findSessionFile(sessionsDir: string, sessionId: string): string | null {
  if (!sessionId) return null;
  if (!existsSync(sessionsDir)) return null;
  const stack: string[] = [sessionsDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === sessionId) {
          const candidate = join(full, SESSION_FILE_NAME);
          if (existsSync(candidate)) return candidate;
        }
        stack.push(full);
      }
    }
  }
  return null;
}

export interface SessionReadResult { analysis: SessionAnalysis | null; file: string | null; detail: string }

/** Missing sessions directory / session id / session file never fails the run; the reason goes into detail. */
export function readSessionAnalysis(sessionsDir: string, sessionId: string | null): SessionReadResult {
  if (!sessionId) return { analysis: null, file: null, detail: '未从 --json 输出取得 sessionId，无法定位会话日志' };
  if (!existsSync(sessionsDir)) return { analysis: null, file: null, detail: `会话根目录不存在：${sessionsDir}（不判失败）` };
  const file = findSessionFile(sessionsDir, sessionId);
  if (!file) return { analysis: null, file: null, detail: `未找到会话日志 ${sessionId}/${SESSION_FILE_NAME}（sessionsDir=${sessionsDir}，不判失败）` };
  let buf: Buffer;
  try {
    buf = readFileSync(file);
  } catch (error) {
    return { analysis: null, file, detail: `会话日志读不出来：${error instanceof Error ? error.message : String(error)}` };
  }
  const decoded = decodeZstdFrames(buf);
  if (decoded.frames.length === 0) {
    return { analysis: null, file, detail: `会话日志解帧失败：${decoded.errors.join('；') || '无帧'}（不判失败）` };
  }
  const analysis = analyzeSessionText(decoded.frames.join('\n'));
  const parts = [
    `帧 ${decoded.frames.length}${decoded.errors.length ? `（${decoded.errors.length} 个错误）` : ''}`,
    `记录 ${analysis.recordCount}（坏行 ${analysis.malformed}）`,
    `request/header ${analysis.requestEfforts.length}`,
    `model/selection ${analysis.selections.length}`,
  ];
  return { analysis, file, detail: parts.join('；') };
}

/**
 * steps[i] = { index, effort, lane, reason }: effort comes from the session request/header effort sequence,
 * lane/reason come from the audit rows added by this run (index-aligned; either side may run short).
 */
export function buildSteps(efforts: string[], auditRows: AuditRow[]): AbStep[] {
  const count = Math.max(efforts.length, auditRows.length);
  const steps: AbStep[] = [];
  for (let i = 0; i < count; i += 1) {
    const row = auditRows[i];
    steps.push({
      index: i,
      effort: efforts[i] ?? (row && row.effort ? row.effort : null),
      lane: row && row.lane ? row.lane : null,
      reason: row && row.effortReason ? row.effortReason : null,
    });
  }
  return steps;
}
