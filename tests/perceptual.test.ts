import assert from 'node:assert/strict';
import test from 'node:test';
import { computeBlockHash, dirtyBoundingBox, expandDirtyRect, hammingDistanceHex, perceptuallySimilar } from '../src/shared/perceptual.ts';
import type { VisualFrame } from '../src/trace/visualDiff.ts';

function solidFrame(width: number, height: number, r: number, g: number, b: number): VisualFrame {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return { width, height, data };
}

test('computeBlockHash and perceptual similarity ignore tiny noise and detect real layout shifts', () => {
  const a = solidFrame(16, 16, 100, 100, 100);
  const b = solidFrame(16, 16, 101, 101, 101);
  // Half white, half black
  const c = solidFrame(16, 16, 0, 0, 0);
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      const i = (y * 16 + x) * 4;
      c.data[i] = 255; c.data[i + 1] = 255; c.data[i + 2] = 255;
    }
  }
  const ha = computeBlockHash(a);
  const hb = computeBlockHash(b);
  const hc = computeBlockHash(c);
  assert.equal(ha.length, 16);
  assert.equal(hammingDistanceHex(ha, hb), 0);
  assert.equal(perceptuallySimilar(ha, hb), true);
  assert.ok(hammingDistanceHex(ha, hc) >= 16);
  assert.equal(perceptuallySimilar(ha, hc), false);
});

test('dirtyBoundingBox finds minimal changed rectangle and expands safely inside bounds', () => {
  const a = solidFrame(20, 20, 10, 10, 10);
  const b = solidFrame(20, 20, 10, 10, 10);
  assert.equal(dirtyBoundingBox(a, b, 4), null);

  // Subtle jitter <= threshold is ignored
  b.data[(5 * 20 + 6) * 4] = 12;
  assert.equal(dirtyBoundingBox(a, b, 4), null);

  // Real change at (6,5)..(8,7)
  for (let y = 5; y <= 7; y += 1) {
    for (let x = 6; x <= 8; x += 1) {
      const i = (y * 20 + x) * 4;
      b.data[i] = 240;
    }
  }
  const box = dirtyBoundingBox(a, b, 8);
  assert.deepEqual(box, { x: 6, y: 5, w: 3, h: 3 });
  assert.deepEqual(expandDirtyRect(box!, 20, 20, 10), { x: 0, y: 0, w: 19, h: 18 });
});
