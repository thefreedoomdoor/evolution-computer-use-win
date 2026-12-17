// src/trace/visualDiff.ts
// 关键帧 + 脏矩形增量补丁：从基线关键帧逐步无损叠加，复原任意一步画面。
// 像素模型是 RGBA8 原始字节（data.length === width * height * 4），哈希与 src/trace/cas.ts 的 blob sha256 同算法。
// 设计约定：补丁只带脏矩形内的 RGBA 字节（Dirty-Rect Crop）；空补丁 rect=null 表示画面完全没变。

import { createHash } from 'node:crypto';
import { storeVisualBlob, VISUAL_BLOB_ID_LENGTH, type StoredVisualBlob } from './cas.ts';

export class VisualDiffError extends Error {
  override name = 'VisualDiffError';
  constructor(message: string) { super(message); }
}

export const VISUAL_DIFF_VERSION = 1 as const;
export const DEFAULT_KEYFRAME_INTERVAL = 20;
export const RGBA_BYTES_PER_PIXEL = 4;

/** 一帧 RGBA8 像素。data 的长度必须正好是 width * height * 4。 */
export interface VisualFrame { width: number; height: number; data: Uint8Array }

/** 脏矩形：左上角 x,y，宽 w 高 h（像素），坐标从 0 开始，矩形包含边界内所有像素。 */
export interface DirtyRect { x: number; y: number; w: number; h: number }

export interface VisualKeyframe {
  kind: 'keyframe';
  /** 0 起的帧序号（第几步画面）。 */
  step: number;
  width: number;
  height: number;
  /** 整帧 RGBA 原始字节。 */
  data: Uint8Array;
  /** data 的 SHA-256；与 CAS blob 的 sha256 相同。 */
  sha256: string;
  /** 这一帧完整画面的 SHA-256（关键帧与 sha256 同值）。 */
  frameSha256: string;
  /** persistVisualDiff 之后填入的 CAS 相对引用：shots/blobs/<id>.rgba。 */
  shotRef?: string;
}

export interface VisualPatch {
  kind: 'patch';
  /** 0 起的帧序号：这条补丁把上一步画面变成这一步。 */
  step: number;
  /** 最近关键帧的帧序号（复原从这里起步）。 */
  keyframeStep: number;
  /** 链上的上一步（通常 step - 1）。 */
  fromStep: number;
  /** 上一步整帧的 SHA-256：基线不对拒绝。 */
  fromSha256: string;
  /** 脏矩形；null = 与上一步像素完全一样。 */
  rect: DirtyRect | null;
  /** 脏矩形内的 RGBA 原始字节（w*h*4）；rect=null 时长度 0。 */
  data: Uint8Array;
  /** data 的 SHA-256（CAS 哈希）；空补丁为空字节的 SHA-256。 */
  sha256: string;
  /** 叠加后整帧的 SHA-256：损坏补丁靠它抓出，不能静默给错画面。 */
  frameSha256: string;
  /** persistVisualDiff 之后填入的 CAS 相对引用。 */
  shotRef?: string;
}

export type VisualDiffEntry = VisualKeyframe | VisualPatch;

export interface VisualDiffTimeline {
  version: typeof VISUAL_DIFF_VERSION;
  width: number;
  height: number;
  keyframeInterval: number;
  /** 一帧一条：entries[i].step === i。 */
  entries: VisualDiffEntry[];
  /** 每一步完整画面的期望 SHA-256（verifyVisualDiff/reconstructVisualFrame 用）。 */
  frameSha256: string[];
}

export interface VisualDiffOptions {
  /** 每隔多少步存一个完整关键帧（默认 DEFAULT_KEYFRAME_INTERVAL；第 0 帧总是关键帧）。 */
  keyframeInterval?: number;
}

export interface StoredVisualDiffBlob {
  step: number;
  kind: VisualDiffEntry['kind'];
  shotRef: string;
  id: string;
  sha256: string;
  bytes: number;
  created: boolean;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function frameSha256(frame: VisualFrame): string {
  assertFrame(frame);
  return sha256Hex(frame.data);
}

export function visualFrameEqual(a: VisualFrame, b: VisualFrame): boolean {
  return a.width === b.width && a.height === b.height && a.data.length === b.data.length && bytesEqual(a.data, b.data);
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

/** 校验帧的尺寸与 RGBA 字节数；不合乎就抛 VisualDiffError，绝不返回猜测画面。 */
export function assertFrame(frame: VisualFrame, path = 'frame'): void {
  if (frame === null || typeof frame !== 'object') throw new VisualDiffError(`${path}：视觉帧必须是对象`);
  const { width, height, data } = frame;
  if (!Number.isInteger(width) || width <= 0) throw new VisualDiffError(`${path}.width：必须是正整数`);
  if (!Number.isInteger(height) || height <= 0) throw new VisualDiffError(`${path}.height：必须是正整数`);
  if (!(data instanceof Uint8Array)) throw new VisualDiffError(`${path}.data：必须是 Uint8Array`);
  const expected = width * height * RGBA_BYTES_PER_PIXEL;
  if (data.length !== expected) throw new VisualDiffError(`${path}.data：长度应是 ${expected}（width*height*4），实际 ${data.length}`);
}

function validateRect(rect: DirtyRect, width: number, height: number, path: string): void {
  if (rect === null || typeof rect !== 'object') throw new VisualDiffError(`${path}：脏矩形必须是对象`);
  for (const key of ['x', 'y', 'w', 'h'] as const) {
    if (!Number.isInteger(rect[key])) throw new VisualDiffError(`${path}.${key}：必须是整数`);
  }
  if (rect.w <= 0 || rect.h <= 0) throw new VisualDiffError(`${path}：脏矩形的宽高必须大于 0`);
  if (rect.x < 0 || rect.y < 0) throw new VisualDiffError(`${path}：脏矩形不能超出画面左上角`);
  if (rect.x + rect.w > width || rect.y + rect.h > height) throw new VisualDiffError(`${path}：脏矩形超出 ${width}x${height} 的画面`);
}

export function isDirtyRect(rect: DirtyRect, width: number, height: number): boolean {
  try { validateRect(rect, width, height, 'rect'); return true; } catch { return false; }
}

/** 两张同尺寸帧之间像素变化的外接脏矩形；完全相同返回 null。 */
export function dirtyRect(previous: VisualFrame, current: VisualFrame): DirtyRect | null {
  assertFrame(previous, 'previous'); assertFrame(current, 'current');
  if (previous.width !== current.width || previous.height !== current.height) throw new VisualDiffError('两张帧尺寸不同，不能做差分');
  const { width, height } = previous;
  let minX = width, minY = height, maxX = -1, maxY = -1;
  const a = previous.data, b = current.data;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * RGBA_BYTES_PER_PIXEL;
      if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  return maxX < 0 ? null : { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** 从帧里裁出脏矩形的 RGBA 字节（逐行紧密排列）。 */
export function cropFrame(frame: VisualFrame, rect: DirtyRect): Uint8Array {
  assertFrame(frame); validateRect(rect, frame.width, frame.height, 'rect');
  const { width } = frame;
  const out = new Uint8Array(rect.w * rect.h * RGBA_BYTES_PER_PIXEL);
  for (let row = 0; row < rect.h; row += 1) {
    const from = ((rect.y + row) * width + rect.x) * RGBA_BYTES_PER_PIXEL;
    out.set(frame.data.subarray(from, from + rect.w * RGBA_BYTES_PER_PIXEL), row * rect.w * RGBA_BYTES_PER_PIXEL);
  }
  return out;
}

/** 把一条补丁叠加到基线帧上；先验哈希、脏矩形和叠加后画面 sha256，任何一处不对都拒绝。 */
export function applyVisualPatch(base: VisualFrame, patch: VisualPatch): VisualFrame {
  assertFrame(base, 'base');
  if (patch.kind !== 'patch') throw new VisualDiffError('不是脏矩形补丁');
  const baseHash = sha256Hex(base.data);
  if (baseHash !== patch.fromSha256) throw new VisualDiffError(`第 ${patch.step} 步补丁的基线 sha256 对不上：期望 ${patch.fromSha256}，实际 ${baseHash}`);
  if (!(patch.data instanceof Uint8Array)) throw new VisualDiffError(`第 ${patch.step} 步补丁的 data 必须是 Uint8Array`);
  if (patch.sha256 !== sha256Hex(patch.data)) throw new VisualDiffError(`第 ${patch.step} 步补丁内容的 sha256 对不上（补丁已损坏）`);
  if (patch.rect === null) {
    if (patch.data.length !== 0) throw new VisualDiffError(`第 ${patch.step} 步空补丁不应带像素`);
  } else {
    validateRect(patch.rect, base.width, base.height, `第 ${patch.step} 步补丁的脏矩形`);
    const expected = patch.rect.w * patch.rect.h * RGBA_BYTES_PER_PIXEL;
    if (patch.data.length !== expected) throw new VisualDiffError(`第 ${patch.step} 步补丁的像素长度对不上：应是 ${expected}，实际 ${patch.data.length}`);
  }
  const out = new Uint8Array(base.data);
  if (patch.rect !== null) {
    for (let row = 0; row < patch.rect.h; row += 1) {
      const to = ((patch.rect.y + row) * base.width + patch.rect.x) * RGBA_BYTES_PER_PIXEL;
      out.set(patch.data.subarray(row * patch.rect.w * RGBA_BYTES_PER_PIXEL, (row + 1) * patch.rect.w * RGBA_BYTES_PER_PIXEL), to);
    }
  }
  const got = sha256Hex(out);
  if (got !== patch.frameSha256) throw new VisualDiffError(`第 ${patch.step} 步补丁叠加后的画面 sha256 对不上：期望 ${patch.frameSha256}，实际 ${got}`);
  return { width: base.width, height: base.height, data: out };
}

/** 把一段帧序列编成关键帧 + 脏矩形补丁时间线（第 0 帧总是关键帧；之后每 keyframeInterval 步一个）。 */
export function buildVisualDiff(frames: readonly VisualFrame[], options: VisualDiffOptions = {}): VisualDiffTimeline {
  if (!Array.isArray(frames) || frames.length === 0) throw new VisualDiffError('视觉帧序列为空：至少要有一帧');
  const interval = options.keyframeInterval ?? DEFAULT_KEYFRAME_INTERVAL;
  if (!Number.isInteger(interval) || interval <= 0) throw new VisualDiffError('keyframeInterval 必须是大于 0 的整数');
  const first = frames[0]!; assertFrame(first, 'frames[0]');
  const { width, height } = first;
  for (let i = 0; i < frames.length; i += 1) {
    assertFrame(frames[i]!, `frames[${i}]`);
    if (frames[i]!.width !== width || frames[i]!.height !== height) throw new VisualDiffError(`frames[${i}]：尺寸和第一帧不同（${frames[i]!.width}x${frames[i]!.height}，应 ${width}x${height}）`);
  }
  const entries: VisualDiffEntry[] = [];
  const frameSha256List: string[] = [];
  let keyframeStep = 0;
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i]!;
    const fullHash = sha256Hex(frame.data);
    frameSha256List.push(fullHash);
    if (i === 0 || i % interval === 0) {
      keyframeStep = i;
      entries.push({ kind: 'keyframe', step: i, width, height, data: new Uint8Array(frame.data), sha256: fullHash, frameSha256: fullHash });
      continue;
    }
    const prev = frames[i - 1]!;
    const rect = dirtyRect(prev, frame);
    const data = rect === null ? new Uint8Array(0) : cropFrame(frame, rect);
    entries.push({
      kind: 'patch', step: i, keyframeStep, fromStep: i - 1, fromSha256: sha256Hex(prev.data),
      rect, data, sha256: sha256Hex(data), frameSha256: fullHash,
    });
  }
  return { version: VISUAL_DIFF_VERSION, width, height, keyframeInterval: interval, entries, frameSha256: frameSha256List };
}

/** 从最近关键帧开始逐步叠加补丁，复原第 step 步完整画面；最后再和声明的 frameSha256 对一次。 */
export function reconstructVisualFrame(timeline: VisualDiffTimeline, step: number): VisualFrame {
  if (!Number.isInteger(step) || step < 0 || step >= timeline.entries.length) throw new VisualDiffError(`没有第 ${step} 步画面（共 ${timeline.entries.length} 步）`);
  let start = step;
  while (start >= 0 && timeline.entries[start]!.kind !== 'keyframe') start -= 1;
  if (start < 0) throw new VisualDiffError(`第 ${step} 步之前没有关键帧，无法复原`);
  const key = timeline.entries[start] as VisualKeyframe;
  assertFrame(key, `entries[${start}]`);
  if (key.step !== start) throw new VisualDiffError(`entries[${start}] 的 step 不是 ${start}`);
  if (sha256Hex(key.data) !== key.sha256) throw new VisualDiffError(`第 ${start} 步关键帧的 sha256 对不上（关键帧已损坏）`);
  let frame: VisualFrame = { width: key.width, height: key.height, data: new Uint8Array(key.data) };
  for (let i = start + 1; i <= step; i += 1) {
    const entry = timeline.entries[i]!;
    if (entry.kind !== 'patch') throw new VisualDiffError(`第 ${i} 步应是补丁，却遇到了关键帧`);
    if (entry.step !== i) throw new VisualDiffError(`entries[${i}] 的 step 不是 ${i}`);
    if (entry.fromStep !== i - 1) throw new VisualDiffError(`第 ${i} 步补丁的 fromStep 不是 ${i - 1}`);
    frame = applyVisualPatch(frame, entry);
  }
  const expected = timeline.frameSha256[step];
  if (expected === undefined) throw new VisualDiffError(`时间线缺少第 ${step} 步的 frameSha256`);
  if (sha256Hex(frame.data) !== expected) throw new VisualDiffError(`第 ${step} 步复原画面的 sha256 与时间线声明不符`);
  return frame;
}

/** 逐帧复原并和原始帧做逐字节比对，确认整个时间线无损。 */
export function verifyVisualDiff(timeline: VisualDiffTimeline, frames: readonly VisualFrame[]): true {
  if (timeline.entries.length !== frames.length) throw new VisualDiffError(`时间线有 ${timeline.entries.length} 步，原始帧有 ${frames.length} 步，数量不一致`);
  for (let i = 0; i < frames.length; i += 1) {
    assertFrame(frames[i]!, `frames[${i}]`);
    if (sha256Hex(frames[i]!.data) !== timeline.frameSha256[i]) throw new VisualDiffError(`第 ${i} 步原始帧的 sha256 与时间线声明不符`);
    const rebuilt = reconstructVisualFrame(timeline, i);
    if (!visualFrameEqual(rebuilt, frames[i]!)) throw new VisualDiffError(`第 ${i} 步复原的画面和原始帧像素不完全相等`);
  }
  return true;
}

/** 把关键帧和补丁的原始字节存进 src/trace/cas.ts 的 shots/blobs CAS，并把 shotRef 写回条目。 */
export function persistVisualDiff(timeline: VisualDiffTimeline, auditRoot: string): StoredVisualDiffBlob[] {
  if (typeof auditRoot !== 'string' || auditRoot === '') throw new VisualDiffError('auditRoot 不能为空');
  const stored: StoredVisualDiffBlob[] = [];
  for (const entry of timeline.entries) {
    if (entry.kind === 'patch' && entry.rect === null) continue;
    const blob: StoredVisualBlob = storeVisualBlob(auditRoot, entry.data, 'rgba');
    if (blob.sha256 !== entry.sha256) throw new VisualDiffError(`第 ${entry.step} 步存入 CAS 的 sha256 和条目不符`);
    entry.shotRef = blob.shotRef;
    stored.push({ step: entry.step, kind: entry.kind, shotRef: blob.shotRef, id: blob.id, sha256: blob.sha256, bytes: blob.bytes, created: blob.created });
  }
  return stored;
}

/** 纯 JSON 清单（不含像素）：每步的 kind/sha256/frameSha256/shotRef 与尺寸，供审计或索引引用。 */
export interface VisualDiffManifest {
  version: typeof VISUAL_DIFF_VERSION; width: number; height: number; keyframeInterval: number;
  entries: Array<{ step: number; kind: VisualDiffEntry['kind']; sha256: string; frameSha256: string; shotRef?: string; rect?: DirtyRect | null }>;
}
export function visualizeDiffManifest(timeline: VisualDiffTimeline): VisualDiffManifest {
  return {
    version: timeline.version, width: timeline.width, height: timeline.height, keyframeInterval: timeline.keyframeInterval,
    entries: timeline.entries.map(entry => ({
      step: entry.step, kind: entry.kind, sha256: entry.sha256, frameSha256: entry.frameSha256,
      ...(entry.shotRef === undefined ? {} : { shotRef: entry.shotRef }),
      ...(entry.kind === 'patch' ? { rect: entry.rect } : {}),
    })),
  };
}

/** VISUAL_BLOB_ID_LENGTH 也是 CAS 文件名主名长度；导出好让调用方对得上 shots/blobs 的 id。 */
export const VISUAL_BLOB_ID_HEX_LENGTH = VISUAL_BLOB_ID_LENGTH;
