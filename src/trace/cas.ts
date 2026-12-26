// src/trace/cas.ts
// 视觉 blob 的内容寻址存储（CAS，docs/design/session-container-architecture.md §6）
//   路径：<auditRoot>/shots/blobs/<sha256 前 16 位十六进制>.<ext>
// 同一份字节第二次存：0 字节追加（created=false，不碰已有文件）。
// gcVisualBlobs 按“仍被存活轨迹引用”的集合回收：kept 的保留，没被引用的删除并统计释放字节。

import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const VISUAL_BLOB_DIR = 'shots/blobs';
export const VISUAL_BLOB_ID_LENGTH = 16;

const BLOB_NAME = /^[0-9a-f]{16}\.[A-Za-z0-9]{1,10}$/;

export class VisualBlobError extends Error {
  override name = 'VisualBlobError';
  constructor(message: string) { super(message); }
}

export interface StoredVisualBlob {
  /** 内容 SHA-256 的前 16 位十六进制，也就是文件名的主名。 */
  id: string;
  /** 完整 SHA-256 十六进制。 */
  sha256: string;
  /** 规范化后的扩展名（不带点）。 */
  ext: string;
  /** 相对审计根目录的引用：shots/blobs/<id>.<ext>。 */
  shotRef: string;
  /** 绝对路径。 */
  path: string;
  /** true = 这次新建了文件；false = 同样的字节已经在库里（0 字节追加）。 */
  created: boolean;
  /** 文件字节数。 */
  bytes: number;
}

export function normalizeVisualExt(ext: string): string {
  const cleaned = ext.startsWith('.') ? ext.slice(1) : ext;
  if (!/^[A-Za-z0-9]{1,10}$/.test(cleaned)) throw new VisualBlobError('视觉 blob 扩展名不合法：' + ext);
  return cleaned.toLowerCase();
}

function blobNameOf(ref: string): string {
  const normalized = ref.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(slash + 1) : normalized;
}

/**
 * 存一份视觉 blob。字节相同 → 命中同一内容地址 → created=false、不做任何写入。
 * 返回的 shotRef 可直接写进 AuditRecord.shot。
 */
export function storeVisualBlob(auditRoot: string, image: Uint8Array, ext: string = 'png'): StoredVisualBlob {
  if (!(image instanceof Uint8Array)) throw new VisualBlobError('storeVisualBlob 需要 Uint8Array 图像字节');
  const cleanExt = normalizeVisualExt(ext);
  const sha256 = createHash('sha256').update(image).digest('hex');
  const id = sha256.slice(0, VISUAL_BLOB_ID_LENGTH);
  const fileName = id + '.' + cleanExt;
  const directory = join(auditRoot, 'shots', 'blobs');
  const path = join(directory, fileName);
  mkdirSync(directory, { recursive: true });

  let created = false;
  if (!existsSync(path)) {
    const temp = `${path}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      writeFileSync(temp, image);
      try {
        linkSync(temp, path);
        created = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    }
  }
  const size = statSync(path).size;
  if (size !== image.byteLength) {
    throw new VisualBlobError('视觉 blob 已存在但大小不一致：' + fileName + '（' + size + ' ≠ ' + image.byteLength + '）');
  }
  return {
    id,
    sha256,
    ext: cleanExt,
    shotRef: VISUAL_BLOB_DIR + '/' + fileName,
    path,
    created,
    bytes: image.byteLength,
  };
}

export type VisualBlobReferences = Iterable<string> | ReadonlyMap<string, number> | Readonly<Record<string, number>>;

export interface GcVisualBlobsOptions {
  /** 只算不动：仍返回 would-be removed / bytesFreed。 */
  dryRun?: boolean;
}

export interface GcVisualBlobsResult {
  /** 仍被引用、保留的 shotRef（shots/blobs/<name>）。 */
  kept: string[];
  /** 没被引用、已删除（dryRun 时会删）的 shotRef。 */
  removed: string[];
  /** 删除的文件字节数合计。 */
  bytesFreed: number;
}

/**
 * 引用计数回收：调用方给出“仍存活的轨迹段里出现过的 shot 引用”。
 * 支持数组/Set、Map<shotRef, 引用数>（数 > 0 才算）、{shotRef: 引用数} 普通对象。
 * 目录里不符合 blob 命名的文件不动。
 */
export function gcVisualBlobs(
  auditRoot: string,
  referenced: VisualBlobReferences,
  options: GcVisualBlobsOptions = {},
): GcVisualBlobsResult {
  const counts = new Map<string, number>();
  const add = (ref: string, count: number): void => {
    if (count <= 0 || typeof ref !== 'string') return;
    const name = blobNameOf(ref);
    if (name === '') return;
    counts.set(name, (counts.get(name) ?? 0) + count);
  };

  if (referenced instanceof Map) {
    for (const [ref, count] of referenced) add(ref, count);
  } else if (typeof referenced === 'string') {
    add(referenced, 1);
  } else if (typeof referenced === 'object' && referenced !== null && !(Symbol.iterator in referenced)) {
    for (const [ref, count] of Object.entries(referenced as Readonly<Record<string, number>>)) add(ref, count);
  } else {
    for (const ref of referenced as Iterable<string>) add(ref, 1);
  }

  const directory = join(auditRoot, 'shots', 'blobs');
  if (!existsSync(directory)) return { kept: [], removed: [], bytesFreed: 0 };
  const names = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && BLOB_NAME.test(entry.name))
    .map(entry => entry.name)
    .sort();

  const kept: string[] = [];
  const removed: string[] = [];
  let bytesFreed = 0;
  for (const name of names) {
    const shotRef = VISUAL_BLOB_DIR + '/' + name;
    if ((counts.get(name) ?? 0) > 0) {
      kept.push(shotRef);
      continue;
    }
    const path = join(directory, name);
    try { bytesFreed += statSync(path).size; } catch { /* 已经被别人删了 */ }
    if (!options.dryRun) rmSync(path, { force: true });
    removed.push(shotRef);
  }
  return { kept, removed, bytesFreed };
}

/** 列出当前库里的 blob shotRef（按文件名排序）。 */
export function listVisualBlobs(auditRoot: string): string[] {
  const directory = join(auditRoot, 'shots', 'blobs');
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && BLOB_NAME.test(entry.name))
    .map(entry => VISUAL_BLOB_DIR + '/' + entry.name)
    .sort();
}
