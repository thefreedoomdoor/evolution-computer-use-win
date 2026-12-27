// src/shared/perceptual.ts
// Lightweight perceptual block-average hash and dirty-region bounding box for RGBA frames.
// Used to skip near-identical frames (cursor blink, subtle scrollbar/animation jitter) and crop only changed regions.

import { assertFrame, RGBA_BYTES_PER_PIXEL, type DirtyRect, type VisualFrame } from '../trace/visualDiff.ts';

/**
 * Computes a deterministic average-hash (aHash) hex string by downsampling the frame onto a `grid x grid`
 * luminance grid and comparing each cell against the mean luminance. Default 8x8 -> 64-bit (16 hex chars).
 */
export function computeBlockHash(frame: VisualFrame, grid = 8): string {
  assertFrame(frame);
  if (!Number.isInteger(grid) || grid < 2 || grid > 16) {
    throw new Error('grid 必须是 2..16 之间的整数');
  }
  const { width, height, data } = frame;
  const cells = new Float64Array(grid * grid);
  let totalLum = 0;

  for (let gy = 0; gy < grid; gy += 1) {
    const y0 = Math.floor((gy * height) / grid);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / grid));
    for (let gx = 0; gx < grid; gx += 1) {
      const x0 = Math.floor((gx * width) / grid);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / grid));
      let sum = 0;
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1; x += 1) {
          const i = (row + x) * RGBA_BYTES_PER_PIXEL;
          // Standard Rec.601 luminance approximation
          sum += 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
          count += 1;
        }
      }
      const avg = count > 0 ? sum / count : 0;
      cells[gy * grid + gx] = avg;
      totalLum += avg;
    }
  }

  const mean = totalLum / cells.length;
  const totalBits = cells.length;
  const hexLen = Math.ceil(totalBits / 4);
  let hex = '';
  for (let b = 0; b < hexLen; b += 1) {
    let nibble = 0;
    for (let k = 0; k < 4; k += 1) {
      const idx = b * 4 + k;
      if (idx < totalBits && cells[idx]! >= mean) {
        nibble |= 1 << (3 - k);
      }
    }
    hex += nibble.toString(16);
  }
  return hex;
}

/** Counts differing bits between two equal-length hex hash strings. */
export function hammingDistanceHex(a: string, b: string): number {
  if (a.length !== b.length) throw new Error('哈希长度不一致，无法比较');
  let dist = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = Number.parseInt(a[i]!, 16);
    const vb = Number.parseInt(b[i]!, 16);
    if (Number.isNaN(va) || Number.isNaN(vb)) throw new Error('哈希包含非法十六进制字符');
    let diff = va ^ vb;
    while (diff !== 0) {
      dist += diff & 1;
      diff >>>= 1;
    }
  }
  return dist;
}

/** Returns true when two perceptual hashes differ by at most `maxBits` bits. */
export function perceptuallySimilar(a: string, b: string, maxBits = 2): boolean {
  if (!Number.isInteger(maxBits) || maxBits < 0) return false;
  if (a.length !== b.length) return false;
  return hammingDistanceHex(a, b) <= maxBits;
}

/**
 * Finds the minimal bounding box where per-pixel RGB channel delta exceeds `channelThreshold`.
 * Returns `null` when frames are perceptually identical under the threshold.
 * If dimensions differ, returns the full bounding box of `next`.
 */
export function dirtyBoundingBox(prev: VisualFrame, next: VisualFrame, channelThreshold = 8): DirtyRect | null {
  assertFrame(prev, 'prev');
  assertFrame(next, 'next');
  if (prev.width !== next.width || prev.height !== next.height) {
    return { x: 0, y: 0, w: next.width, h: next.height };
  }
  const { width, height } = next;
  const a = prev.data;
  const b = next.data;
  const thresh = Math.max(0, channelThreshold);
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const i = (row + x) * RGBA_BYTES_PER_PIXEL;
      if (
        Math.abs(a[i]! - b[i]!) > thresh ||
        Math.abs(a[i + 1]! - b[i + 1]!) > thresh ||
        Math.abs(a[i + 2]! - b[i + 2]!) > thresh ||
        Math.abs(a[i + 3]! - b[i + 3]!) > thresh
      ) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) return null;
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** Expands a dirty rectangle by `pad` pixels clamped to the frame bounds. */
export function expandDirtyRect(rect: DirtyRect, width: number, height: number, pad = 16): DirtyRect {
  const x = Math.max(0, rect.x - pad);
  const y = Math.max(0, rect.y - pad);
  const x2 = Math.min(width, rect.x + rect.w + pad);
  const y2 = Math.min(height, rect.y + rect.h + pad);
  return { x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y) };
}
