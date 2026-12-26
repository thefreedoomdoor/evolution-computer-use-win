// src/trace/archive.ts
// 轨迹段冷归档（docs/design/session-container-architecture.md §6）
//   - 触发：单段 > 512KB、> 2048 步，或段日期跨天（< 今天）。
//   - 用 node:zlib 压成 <段>.trc.gz；先解压回读逐字节比对，确认完整后才删原段。
//   - 任何一步校验失败都保留原段并抛 TraceArchiveError。
//   - readTraceFile 直接读 .trc 或 .trc.gz，损坏行可经 DecodeTraceOptions.onBadLine 容错（保留历史前缀）。

import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { countTraceSteps, decodeTrace } from './codec.ts';
import type { AuditRecord, DecodeTraceOptions } from './codec.ts';

export const ARCHIVE_BYTES_LIMIT = 512 * 1024;
export const ARCHIVE_STEPS_LIMIT = 2048;

export class TraceArchiveError extends Error {
  override name = 'TraceArchiveError';
  constructor(message: string) { super(message); }
}

export interface ArchiveMetrics {
  bytes: number;
  steps: number;
  /** 段的本地日期 YYYY-MM-DD（从 trace-YYYY-MM-DD.<seq>.trc 文件名取）。 */
  day?: string;
}

/** 当地日历日（本机本地时区）YYYY-MM-DD。 */
export function localDayKey(date: Date): string {
  return String(date.getFullYear()) + '-' + String(date.getMonth() + 1).padStart(2, '0')
    + '-' + String(date.getDate()).padStart(2, '0');
}

export function traceDayFromName(name: string): string | undefined {
  const m = /^trace-(\d{4}-\d{2}-\d{2})\.\d+\.trc$/.exec(basename(name));
  return m ? m[1] : undefined;
}

/** 纯函数判定：字节/步数任一超限，或段日期早于 now 的本地日期（跨天）→ 该归档。 */
export function needsArchive(metrics: ArchiveMetrics, now: Date = new Date()): boolean {
  if (metrics.bytes > ARCHIVE_BYTES_LIMIT) return true;
  if (metrics.steps > ARCHIVE_STEPS_LIMIT) return true;
  if (metrics.day !== undefined && metrics.day < localDayKey(now)) return true;
  return false;
}

const MAX_GUNZIP_BYTES = 128 * 1024 * 1024;

/** 读一个 .trc 段的真实大小与步数，套 needsArchive。文件不存在或不是 .trc 返回 false。 */
export function shouldArchiveSegment(segmentPath: string, now: Date = new Date()): boolean {
  if (!segmentPath.toLowerCase().endsWith('.trc')) return false;
  try {
    const stats = statSync(segmentPath);
    if (!stats.isFile()) return false;
    if (needsArchive({ bytes: stats.size, steps: 0, day: traceDayFromName(segmentPath) }, now)) return true;
    const steps = countTraceSteps(readFileSync(segmentPath, 'utf8'));
    return needsArchive({ bytes: stats.size, steps, day: traceDayFromName(segmentPath) }, now);
  } catch {
    return false;
  }
}

export interface ArchiveTraceOptions {
  /** zlib gzip level（默认 9，最小体积）。 */
  level?: number;
  /** 测试用：比对原段与解压字节的校验器，默认逐字节 Buffer.equals。 */
  verify?: (original: Buffer, unpacked: Buffer) => boolean;
  /** 只归档不删原段（默认 false）。 */
  keepSource?: boolean;
}

export interface ArchiveResult {
  sourcePath: string;
  gzipPath: string;
  sourceBytes: number;
  gzipBytes: number;
  /** 原段字节 / 压缩后字节，越大越省。 */
  ratio: number;
  steps: number;
}

/**
 * 把一段 .trc 压成 .trc.gz：先写临时文件，gunzip 回读逐字节比对，通过后才 rename 成正式归档并删原段。
 */
export function archiveTraceSegment(sourcePath: string, options: ArchiveTraceOptions = {}): ArchiveResult {
  if (!sourcePath.toLowerCase().endsWith('.trc')) throw new TraceArchiveError('只能归档 .trc 段：' + sourcePath);
  let data: Buffer;
  try {
    data = readFileSync(sourcePath);
  } catch {
    throw new TraceArchiveError('读不到轨迹段：' + sourcePath);
  }
  const steps = countTraceSteps(data.toString('utf8'));
  const gzipPath = sourcePath + '.gz';
  const tempPath = gzipPath + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2);
  const verify = options.verify ?? ((original: Buffer, unpacked: Buffer) => original.equals(unpacked));

  try {
    const gz = gzipSync(data, { level: options.level ?? 9 });
    writeFileSync(tempPath, gz);
    const maxOutputLength = Math.max(MAX_GUNZIP_BYTES, data.byteLength);
    const unpacked = gunzipSync(readFileSync(tempPath), { maxOutputLength });
    if (!verify(data, unpacked)) throw new TraceArchiveError('压缩校验失败：解压内容与原段不一致，原段未删');
    renameSync(tempPath, gzipPath);
    const finalUnpacked = gunzipSync(readFileSync(gzipPath), { maxOutputLength });
    if (!verify(data, finalUnpacked)) {
      rmSync(gzipPath, { force: true });
      throw new TraceArchiveError('压缩校验失败：解压内容与原段不一致，原段未删');
    }
    if (!options.keepSource) unlinkSync(sourcePath);
    const gzipBytes = statSync(gzipPath).size;
    return {
      sourcePath,
      gzipPath,
      sourceBytes: data.byteLength,
      gzipBytes,
      ratio: gzipBytes === 0 ? 0 : data.byteLength / gzipBytes,
      steps,
    };
  } catch (error) {
    rmSync(tempPath, { force: true });
    if (error instanceof TraceArchiveError) throw error;
    throw new TraceArchiveError('归档失败：' + (error instanceof Error ? error.message : String(error)));
  }
}

/** 扫一个目录里所有 due 的 trace-*.trc 段并依次归档。 */
export function archiveDueSegments(directory: string, now: Date = new Date()): ArchiveResult[] {
  if (!existsSync(directory)) return [];
  const names = readdirSync(directory).filter(name => name.toLowerCase().endsWith('.trc')).sort();
  const results: ArchiveResult[] = [];
  for (const name of names) {
    const full = join(directory, name);
    if (shouldArchiveSegment(full, now)) results.push(archiveTraceSegment(full));
  }
  return results;
}

/** 读 .trc 或 .trc.gz 文本并 decodeTrace；损坏行容错交给 options.onBadLine。 */
export function readTraceFile(path: string, options: DecodeTraceOptions = {}): AuditRecord[] {
  let data: Buffer;
  try {
    data = readFileSync(path);
  } catch {
    throw new TraceArchiveError('读不到轨迹段：' + path);
  }
  let text: string;
  if (path.toLowerCase().endsWith('.gz')) {
    try {
      text = gunzipSync(data, { maxOutputLength: MAX_GUNZIP_BYTES }).toString('utf8');
    } catch (error) {
      throw new TraceArchiveError('解压失败：' + (error instanceof Error ? error.message : String(error)));
    }
  } else {
    text = data.toString('utf8');
  }
  return decodeTrace(text, options);
}
