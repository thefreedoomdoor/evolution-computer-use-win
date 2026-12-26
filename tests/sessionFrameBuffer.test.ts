// tests/sessionFrameBuffer.test.ts
// W3-B: shared-memory frame buffer layout, seqlock torn-read checks and 0Hz preview controller.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as sp from '../src/desktop/sessionPreview.ts';

const BRIDGE_SCRIPT_PATH = fileURLToPath(new URL('../scripts/child-session-frame-bridge.ps1', import.meta.url));
const BRIDGE_SOURCE = readFileSync(BRIDGE_SCRIPT_PATH, 'utf8');
const LINE_READER_FIXTURE_PATH = fileURLToPath(new URL('./fixtures/child-session-frame-bridge-line-reader.ps1', import.meta.url));
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows only';
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

function assertPreviewError(
  fn: () => unknown,
  code: sp.SessionPreviewErrorCode,
  message: string,
): sp.SessionPreviewError {
  const error = thrown(fn) as sp.SessionPreviewError;
  assert.equal(error instanceof sp.SessionPreviewError, true);
  assert.equal(error.name, 'SessionPreviewError');
  assert.equal(error.code, code);
  assert.equal(error.message, message);
  return error;
}

function makePixels(width: number, height: number, seed: number): Uint8Array {
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 1) out[i] = (i * 31 + seed * 17) & 0xff;
  return out;
}

function slotSequence(buffer: ArrayBuffer, slot: number): number {
  const view = new DataView(buffer);
  return view.getInt32(sp.FRAME_BUFFER_SLOT_HEADER_OFFSET + slot * sp.FRAME_BUFFER_SLOT_HEADER_SIZE, true);
}

test('sessionPreview: layout contract is a 4 KiB header plus three full-HD BGRA slots (~24.9 MB)', () => {
  assert.equal(sp.FRAME_BUFFER_MAGIC, 0x42465645);
  assert.equal(sp.FRAME_BUFFER_VERSION, 1);
  assert.equal(sp.FRAME_BUFFER_HEADER_SIZE, 4096);
  assert.equal(sp.FRAME_BUFFER_SLOT_COUNT, 3);
  assert.equal(sp.FRAME_BUFFER_SLOT_HEADER_OFFSET, 64);
  assert.equal(sp.FRAME_BUFFER_SLOT_HEADER_SIZE, 64);
  assert.equal(sp.FRAME_BUFFER_PIXEL_FORMAT_BGRA, 1);
  assert.equal(sp.FRAME_BUFFER_MAX_WIDTH, 7680);
  assert.equal(sp.FRAME_BUFFER_MAX_HEIGHT, 4320);
  assert.equal(sp.FRAME_BUFFER_DEFAULT_FPS, 60);
  assert.deepEqual([...sp.FRAME_BUFFER_FPS_OPTIONS], [30, 60, 120]);
  assert.deepEqual([...sp.SESSION_PREVIEW_FPS_OPTIONS], [0, 30, 60, 120]);
  assert.equal(sp.FRAME_BUFFER_1080P_SLOT_BYTES, 8_294_400);
  assert.equal(sp.FRAME_BUFFER_1080P_TOTAL_BYTES, 24_887_296);
  assert.equal(sp.FRAME_BUFFER_1080P_TOTAL_BYTES, 4096 + 3 * 8_294_400);
  assert.ok(sp.FRAME_BUFFER_1080P_TOTAL_BYTES > 24_000_000);
  assert.ok(sp.FRAME_BUFFER_1080P_TOTAL_BYTES < 25_000_000);
  const fullHd = sp.computeFrameBufferLayout(1920, 1080);
  assert.equal(fullHd.width, 1920);
  assert.equal(fullHd.height, 1080);
  assert.equal(fullHd.stride, 7680);
  assert.equal(fullHd.slotCapacity, sp.FRAME_BUFFER_1080P_SLOT_BYTES);
  assert.equal(fullHd.totalSize, sp.FRAME_BUFFER_1080P_TOTAL_BYTES);
  assert.equal(fullHd.dataOffset, 4096);
  assert.equal(fullHd.slotHeaderOffset, 64);
  assert.equal(fullHd.slotHeaderSize, 64);
  assert.ok(Object.isFrozen(fullHd));
  const small = sp.computeFrameBufferLayout(64, 16);
  assert.equal(small.stride, 256);
  assert.equal(small.slotCapacity, 4096);
  assert.equal(small.totalSize, 16384);
  assert.equal(small.totalSize, 4096 + 3 * (64 * 16 * 4));
});

test('sessionPreview: header and slot field tables pin the documented byte offsets', () => {
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.magic, { offset: 0, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.version, { offset: 4, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.headerSize, { offset: 8, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.slotCount, { offset: 12, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.latestSequence, { offset: 16, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.slotCapacity, { offset: 20, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.width, { offset: 24, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.height, { offset: 28, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.stride, { offset: 32, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.pixelFormat, { offset: 36, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.fps, { offset: 40, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.writerPid, { offset: 44, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.flags, { offset: 48, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.reserved, { offset: 52, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_HEADER_FIELDS.latestTimestampUs, { offset: 56, size: 8 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.sequence, { offset: 0, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.width, { offset: 4, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.height, { offset: 8, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.stride, { offset: 12, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.pixelFormat, { offset: 16, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.byteLength, { offset: 20, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.timestampUs, { offset: 24, size: 8 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.flags, { offset: 32, size: 4 });
  assert.deepEqual(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS.reserved, { offset: 36, size: 28 });
  for (const field of Object.values(sp.FRAME_BUFFER_HEADER_FIELDS)) {
    assert.ok(field.offset >= 0 && field.size > 0 && field.offset + field.size <= 64);
  }
  for (const field of Object.values(sp.FRAME_BUFFER_SLOT_HEADER_FIELDS)) {
    assert.ok(field.offset >= 0 && field.size > 0 && field.offset + field.size <= 64);
  }
  assert.equal(sp.frameBufferSlotHeaderOffset(0), 64);
  assert.equal(sp.frameBufferSlotHeaderOffset(1), 128);
  assert.equal(sp.frameBufferSlotHeaderOffset(2), 192);
  assert.equal(sp.frameBufferSlotDataOffset(sp.computeFrameBufferLayout(64, 16), 0), 4096);
  assert.equal(sp.frameBufferSlotDataOffset(sp.computeFrameBufferLayout(64, 16), 2), 4096 + 2 * 4096);
});

test('sessionPreview: frame buffer names and SDDL are exact for a valid id', () => {
  assert.equal(sp.buildFrameBufferName('abc'), 'Global\\evocu_abc_frames');
  assert.equal(sp.buildFrameBufferEventName('abc'), 'Global\\evocu_abc_event');
  const names = sp.buildFrameBufferNames('Session_01');
  assert.deepEqual(names, {
    id: 'Session_01',
    framesName: 'Global\\evocu_Session_01_frames',
    eventName: 'Global\\evocu_Session_01_event',
  });
  assert.equal(Object.isFrozen(names), true);
  assert.equal(sp.FRAME_BUFFER_SDDL_PREFIX, 'D:(A;;GA;;;SY)(A;;GA;;;BA)');
  assert.equal(
    sp.buildFrameBufferSddl('S-1-5-21-1234-1001'),
    'D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;S-1-5-21-1234-1001)',
  );
  assert.equal(sp.validateFrameBufferUserSid('S-1-5-21-1234-1001'), 'S-1-5-21-1234-1001');
});

test('sessionPreview: invalid frame buffer ids, SIDs and SDDL inputs are rejected with exact messages', () => {
  assert.equal(
    sp.FRAME_BUFFER_INVALID_ID_MESSAGE,
    '帧缓冲 id 非法：只允许 1-64 个 ASCII 字母、数字、下划线或连字符，且必须以字母或数字开头。',
  );
  assert.equal(sp.FRAME_BUFFER_INVALID_SID_MESSAGE, '帧缓冲用户 SID 非法：必须是 S-1-... 形式的 Windows SID。');
  const invalidIds: unknown[] = ['', ' ', 'a b', 'a.b', 'a/b', 'a\\b', '-abc', '_abc', 'a'.repeat(65), 'abc\n', null, 12, undefined];
  for (const bad of invalidIds) {
    assert.equal(sp.isValidFrameBufferId(bad), false);
    assertPreviewError(() => sp.validateFrameBufferId(bad), 'INVALID_ID', sp.FRAME_BUFFER_INVALID_ID_MESSAGE);
    assertPreviewError(() => sp.buildFrameBufferName(bad as string), 'INVALID_ID', sp.FRAME_BUFFER_INVALID_ID_MESSAGE);
    assertPreviewError(() => sp.buildFrameBufferEventName(bad as string), 'INVALID_ID', sp.FRAME_BUFFER_INVALID_ID_MESSAGE);
  }
  for (const good of ['a', 'A1', 'abc_DEF-09', 'a'.repeat(64)]) {
    assert.equal(sp.isValidFrameBufferId(good), true);
    assert.equal(sp.validateFrameBufferId(good), good);
  }
  const invalidSids: unknown[] = ['', 'S-1-', 'S-2-5-21', 'S-1-5-21-1)(A;;GA;;;BA', 'S-1-5-21-1 ', 123, null];
  for (const bad of invalidSids) {
    assertPreviewError(() => sp.validateFrameBufferUserSid(bad), 'INVALID_SID', sp.FRAME_BUFFER_INVALID_SID_MESSAGE);
    assertPreviewError(() => sp.buildFrameBufferSddl(bad as string), 'INVALID_SID', sp.FRAME_BUFFER_INVALID_SID_MESSAGE);
  }
});

test('sessionPreview: dimension bounds accept the max and reject out-of-range, fractional and NaN', () => {
  assert.equal(sp.FRAME_BUFFER_INVALID_DIMENSIONS_MESSAGE, '帧缓冲尺寸非法：宽度必须是 1-7680 的整数，高度必须是 1-4320 的整数。');
  assert.doesNotThrow(() => sp.computeFrameBufferLayout(7680, 4320));
  assert.doesNotThrow(() => sp.computeFrameBufferLayout(1, 1));
  assert.equal(sp.computeFrameBufferLayout(1, 1).totalSize, 4096 + 4 * 3);
  const bad: Array<[number, number]> = [
    [0, 1], [1, 0], [-1, 10], [10, -1], [7681, 1], [1, 4321], [1.5, 1], [1, 1.5],
    [Number.NaN, 1], [1, Number.NaN], [Number.POSITIVE_INFINITY, 1],
  ];
  for (const [width, height] of bad) {
    assertPreviewError(() => sp.computeFrameBufferLayout(width, height), 'INVALID_DIMENSIONS', sp.FRAME_BUFFER_INVALID_DIMENSIONS_MESSAGE);
    assertPreviewError(() => sp.assertFrameBufferDimensions(width, height), 'INVALID_DIMENSIONS', sp.FRAME_BUFFER_INVALID_DIMENSIONS_MESSAGE);
  }
});

test('sessionPreview: slot helpers validate the slot index with the exact message boundary', () => {
  assert.equal(sp.FRAME_BUFFER_INVALID_SLOT_MESSAGE, '帧缓冲槽位号非法：必须是 0-2 的整数。');
  for (const bad of [-1, 3, 1.5, Number.NaN]) {
    assertPreviewError(() => sp.frameBufferSlotHeaderOffset(bad), 'INVALID_SLOT', sp.FRAME_BUFFER_INVALID_SLOT_MESSAGE);
    assertPreviewError(() => sp.frameBufferSlotDataOffset(sp.computeFrameBufferLayout(64, 16), bad), 'INVALID_SLOT', sp.FRAME_BUFFER_INVALID_SLOT_MESSAGE);
  }
  assert.doesNotThrow(() => sp.frameBufferSlotHeaderOffset(2));
});

test('sessionPreview: initializeFrameBuffer writes the full header and -1 slot sequence guards', () => {
  const buffer = new ArrayBuffer(sp.computeFrameBufferLayout(64, 16).totalSize);
  const header = sp.initializeFrameBuffer(buffer, { width: 64, height: 16, fps: 30, writerPid: 1234, flags: 5 });
  assert.deepEqual(header, {
    magic: 0x42465645,
    version: 1,
    headerSize: 4096,
    slotCount: 3,
    latestSequence: 0,
    slotCapacity: 4096,
    width: 64,
    height: 16,
    stride: 256,
    pixelFormat: 1,
    fps: 30,
    writerPid: 1234,
    flags: 5,
    latestTimestampUs: 0,
  });
  assert.deepEqual(sp.readFrameBufferHeader(buffer), header);
  assert.deepEqual(sp.validateFrameBufferHeader(buffer), header);
  assert.equal(slotSequence(buffer, 0), -1);
  assert.equal(slotSequence(buffer, 1), -1);
  assert.equal(slotSequence(buffer, 2), -1);
  assert.equal(sp.frameBufferLayoutFromHeader(header).totalSize, 16384);
});

test('sessionPreview: validateFrameBufferHeader rejects empty, short and corrupted headers', () => {
  assert.equal(sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE, '共享内存帧缓冲头无效：magic、version、槽位布局或尺寸不一致。');
  assertPreviewError(() => sp.validateFrameBufferHeader(new ArrayBuffer(0)), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  assertPreviewError(() => sp.validateFrameBufferHeader(new ArrayBuffer(100)), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  assertPreviewError(() => sp.readFrameBufferHeader(new ArrayBuffer(100)), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  const source = sp.createFrameBuffer(64, 16);
  const noMagic = source.buffer.slice(0);
  new DataView(noMagic).setUint32(0, 0, true);
  assertPreviewError(() => sp.validateFrameBufferHeader(noMagic), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  const badVersion = source.buffer.slice(0);
  new DataView(badVersion).setUint32(4, 2, true);
  assertPreviewError(() => sp.validateFrameBufferHeader(badVersion), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  const badStride = source.buffer.slice(0);
  new DataView(badStride).setUint32(32, 4, true);
  assertPreviewError(() => sp.validateFrameBufferHeader(badStride), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  const truncated = source.buffer.slice(0, 16380);
  assertPreviewError(() => sp.validateFrameBufferHeader(truncated), 'INVALID_HEADER', sp.FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  assertPreviewError(() => sp.validateFrameBufferHeader(null as unknown as ArrayBuffer), 'INVALID_BACKING', sp.FRAME_BUFFER_INVALID_BACKING_MESSAGE);
  assert.equal(sp.FRAME_BUFFER_INVALID_BACKING_MESSAGE, '帧缓冲内存必须是 ArrayBuffer、SharedArrayBuffer 或 ArrayBufferView。');
});

test('sessionPreview: initializeFrameBuffer rejects a too-small backing and invalid fps exactly', () => {
  assert.equal(sp.frameBufferTooSmallMessage(16384, 16383), '共享内存帧缓冲太小：至少需要 16384 字节，实际 16383 字节。');
  assertPreviewError(
    () => sp.initializeFrameBuffer(new ArrayBuffer(16383), { width: 64, height: 16 }),
    'INVALID_ARGUMENT',
    '共享内存帧缓冲太小：至少需要 16384 字节，实际 16383 字节。',
  );
  assertPreviewError(
    () => sp.initializeFrameBuffer(new ArrayBuffer(16384), { width: 64, height: 16, fps: 45 as sp.FrameBufferFps }),
    'INVALID_FPS',
    '预览帧率非法：只允许 0、30、60、120。',
  );
});

test('sessionPreview: writer->reader round trip preserves BGRA bytes and metadata', () => {
  const handle = sp.createFrameBuffer(64, 16, { fps: 60 });
  assert.equal(handle.writer.nextSequence, 1);
  assert.equal(handle.reader.readLatest(), null);
  const first = makePixels(64, 16, 1);
  assert.equal(handle.writer.writeFrame(first, { timestampUs: 1234567 }), 1);
  const frame = handle.reader.readLatest();
  assert.ok(frame !== null);
  assert.equal(frame.sequence, 1);
  assert.equal(frame.width, 64);
  assert.equal(frame.height, 16);
  assert.equal(frame.stride, 256);
  assert.equal(frame.pixelFormat, 1);
  assert.equal(frame.byteLength, 4096);
  assert.equal(frame.timestampUs, 1234567);
  assert.deepEqual(frame.data, first);
  assert.notEqual(frame.data.buffer, handle.buffer);
  frame.data[0] = 255;
  assert.equal(handle.reader.readLatest()!.data[0], first[0]);
  const second = makePixels(64, 16, 2);
  assert.equal(handle.writer.writeFrame(second), 2);
  assert.equal(handle.writer.nextSequence, 3);
  assert.equal(handle.reader.readLatest()!.sequence, 2);
  assert.equal(handle.header.latestSequence, 2);
  assert.deepEqual(handle.reader.readLatest()!.data, second);
  handle.close();
});

test('sessionPreview: the ring rotates over three slots while sequence numbers stay monotonic', () => {
  const handle = sp.createFrameBuffer(16, 4);
  for (let sequence = 1; sequence <= 4; sequence += 1) {
    assert.equal(handle.writer.writeFrame(makePixels(16, 4, sequence)), sequence);
    assert.equal(slotSequence(handle.buffer, (sequence - 1) % 3), sequence);
  }
  assert.equal(slotSequence(handle.buffer, 0), 4);
  assert.equal(slotSequence(handle.buffer, 1), 2);
  assert.equal(slotSequence(handle.buffer, 2), 3);
  assert.equal(handle.reader.readLatest()!.sequence, 4);
  handle.close();
});

test('sessionPreview: writeFrame accepts smaller frame dimensions in the same slot', () => {
  const handle = sp.createFrameBuffer(64, 16);
  const small = makePixels(32, 8, 9);
  assert.equal(handle.writer.writeFrame(small, { width: 32, height: 8, timestampUs: 99 }), 1);
  const frame = handle.reader.readLatest()!;
  assert.equal(frame.width, 32);
  assert.equal(frame.height, 8);
  assert.equal(frame.stride, 128);
  assert.equal(frame.byteLength, 1024);
  assert.equal(frame.timestampUs, 99);
  assert.deepEqual(frame.data, small);
  const padded = new Uint8Array(1024 + 10);
  padded.set(small, 5);
  assert.equal(handle.writer.writeFrame(padded.subarray(5, 5 + 1024), { width: 32, height: 8 }), 2);
  assert.deepEqual(handle.reader.readLatest()!.data, small);
  handle.close();
});

test('sessionPreview: writeFrame rejects oversized dimensions, short pixels and closed state', () => {
  const handle = sp.createFrameBuffer(16, 4);
  assert.equal(sp.frameBufferTooLargeMessage(17, 4, 256), '帧过大：17x4 放不进 256 字节的槽位。');
  assertPreviewError(
    () => handle.writer.writeFrame(new Uint8Array(16 * 4 * 4), { width: 17, height: 4 }),
    'FRAME_TOO_LARGE',
    '帧过大：17x4 放不进 256 字节的槽位。',
  );
  assertPreviewError(
    () => handle.writer.writeFrame(new Uint8Array(10)),
    'INVALID_ARGUMENT',
    '帧像素数据不够：需要 256 字节，实际 10 字节。',
  );
  handle.close();
  assert.equal(handle.closed, true);
  assertPreviewError(
    () => handle.writer.writeFrame(new Uint8Array(256)),
    'CLOSED',
    '共享内存帧缓冲已关闭：请重新创建。',
  );
  assertPreviewError(() => handle.reader.readLatest(), 'CLOSED', '共享内存帧缓冲已关闭：请重新创建。');
});

test('sessionPreview: torn read - a -1 guard left by an in-flight writer is rejected', () => {
  const handle = sp.createFrameBuffer(32, 8);
  handle.writer.writeFrame(makePixels(32, 8, 1));
  new DataView(handle.buffer).setInt32(64, -1, true);
  assertPreviewError(() => handle.reader.readLatest(), 'TORN_READ', sp.FRAME_BUFFER_TORN_READ_MESSAGE);
  assert.equal(sp.FRAME_BUFFER_TORN_READ_MESSAGE, '帧读取失败：sequence 前后不一致，写端正在写入或帧已撕裂。');
  handle.close();
});

test('sessionPreview: torn read - a sequence change after the first read is rejected', () => {
  const handle = sp.createFrameBuffer(32, 8);
  handle.writer.writeFrame(makePixels(32, 8, 1));
  let calls = 0;
  assertPreviewError(
    () => handle.reader.readLatest({
      afterFirstSequenceRead(sequenceBefore) {
        calls += 1;
        assert.equal(sequenceBefore, 1);
        new DataView(handle.buffer).setInt32(64, sequenceBefore + 1, true);
      },
    }),
    'TORN_READ',
    sp.FRAME_BUFFER_TORN_READ_MESSAGE,
  );
  assert.equal(calls, 1);
  handle.close();
});

test('sessionPreview: torn read - a concurrent write that advances latestSequence is rejected', () => {
  const handle = sp.createFrameBuffer(32, 8);
  handle.writer.writeFrame(makePixels(32, 8, 1));
  assertPreviewError(
    () => handle.reader.readLatest({
      afterFirstSequenceRead() {
        handle.writer.writeFrame(makePixels(32, 8, 2));
      },
    }),
    'TORN_READ',
    sp.FRAME_BUFFER_TORN_READ_MESSAGE,
  );
  handle.close();
});

test('sessionPreview: torn read - a wrap-around overwrite during a read is rejected', () => {
  const handle = sp.createFrameBuffer(32, 8);
  handle.writer.writeFrame(makePixels(32, 8, 1));
  assertPreviewError(
    () => handle.reader.readLatest({
      afterFirstSequenceRead() {
        handle.writer.writeFrame(makePixels(32, 8, 2));
        handle.writer.writeFrame(makePixels(32, 8, 3));
        handle.writer.writeFrame(makePixels(32, 8, 4));
      },
    }),
    'TORN_READ',
    sp.FRAME_BUFFER_TORN_READ_MESSAGE,
  );
  handle.close();
});

test('sessionPreview: torn read - mutated slot metadata is rejected', () => {
  const handle = sp.createFrameBuffer(32, 8);
  handle.writer.writeFrame(makePixels(32, 8, 1));
  new DataView(handle.buffer).setUint32(64 + 4, 16, true);
  assertPreviewError(() => handle.reader.readLatest(), 'TORN_READ', sp.FRAME_BUFFER_TORN_READ_MESSAGE);
  handle.close();
});

test('sessionPreview: close is idempotent and both ends refuse work after close', () => {
  const handle = sp.createFrameBuffer(16, 4);
  handle.close();
  handle.close();
  sp.closeFrameBuffer(handle);
  assert.equal(handle.closed, true);
  assertPreviewError(() => handle.writer.writeFrame(new Uint8Array(256)), 'CLOSED', sp.FRAME_BUFFER_CLOSED_MESSAGE);
  assertPreviewError(() => handle.reader.readLatest(), 'CLOSED', sp.FRAME_BUFFER_CLOSED_MESSAGE);
});

test('sessionPreview: fps validation accepts 0/30/60/120 only and frame intervals are exact', () => {
  assert.equal(sp.validateSessionPreviewFps(0), 0);
  assert.equal(sp.validateSessionPreviewFps(30), 30);
  assert.equal(sp.validateSessionPreviewFps(60), 60);
  assert.equal(sp.validateSessionPreviewFps(120), 120);
  assert.equal(sp.validateFrameBufferFps(30), 30);
  assert.equal(sp.sessionPreviewFrameIntervalMs(30), 1000 / 30);
  assert.equal(sp.sessionPreviewFrameIntervalMs(60), 1000 / 60);
  assert.equal(sp.sessionPreviewFrameIntervalMs(120), 1000 / 120);
  for (const bad of [1, 24, 45, 240, 60.5, '60', null, undefined, Number.NaN]) {
    assertPreviewError(() => sp.validateSessionPreviewFps(bad), 'INVALID_FPS', sp.FRAME_BUFFER_INVALID_FPS_MESSAGE);
    assertPreviewError(() => sp.validateFrameBufferFps(bad), 'INVALID_FPS', sp.FRAME_BUFFER_INVALID_FPS_MESSAGE);
  }
  assertPreviewError(() => sp.sessionPreviewFrameIntervalMs(0 as sp.FrameBufferFps), 'INVALID_FPS', sp.FRAME_BUFFER_INVALID_FPS_MESSAGE);
});

test('sessionPreview: frame rate limiter gates 30/60/120 and treats 0Hz as always-skip', () => {
  const limiter = sp.createFrameRateLimiter(30);
  assert.equal(limiter.fps, 30);
  assert.equal(limiter.intervalMs, 1000 / 30);
  assert.equal(limiter.allow(0), true);
  assert.equal(limiter.allow(1), false);
  const boundary = 1000 / 30;
  assert.equal(limiter.allow(boundary - 0.001), false);
  assert.equal(limiter.allow(boundary), true);
  assert.equal(limiter.allow(boundary + boundary - 0.001), false);
  limiter.reset();
  assert.equal(limiter.allow(0), true);
  const zero = sp.createFrameRateLimiter(0);
  assert.equal(zero.intervalMs, Number.POSITIVE_INFINITY);
  assert.equal(zero.allow(0), false);
  assert.equal(zero.allow(1_000_000), false);
  const sixty = sp.createFrameRateLimiter(60);
  assert.equal(sixty.allow(0), true);
  assert.equal(sixty.allow(16), false);
  assert.equal(sixty.allow(1000 / 60), true);
  const hundredTwenty = sp.createFrameRateLimiter(120);
  assert.equal(hundredTwenty.allow(0), true);
  assert.equal(hundredTwenty.allow(1000 / 120 - 0.001), false);
  assert.equal(hundredTwenty.allow(1000 / 120), true);
});

test('sessionPreview: controller is 0Hz zero-allocation before enable and fully releases on disable', () => {
  const backend = sp.createInMemorySessionPreviewBackend();
  const controller = sp.createSessionPreviewController({
    id: 'preview_1', width: 64, height: 16, userSid: 'S-1-5-21-1234-1001', backend,
  });
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 0, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 0, unmaps: 0, allocatedBytes: 0, generation: 0, enabled: false, fps: 0,
  });
  assert.equal(controller.shouldWrite(0), false);
  const enabled = controller.enable();
  assert.deepEqual(enabled, {
    enabled: true,
    fps: 60,
    allocatedBytes: 16384,
    generation: 1,
    framesName: 'Global\\evocu_preview_1_frames',
    eventName: 'Global\\evocu_preview_1_event',
  });
  assert.equal(controller.shouldWrite(0), true);
  assert.equal(controller.shouldWrite(1), false);
  controller.disable();
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  controller.disable();
  assert.equal(controller.getStats().unmaps, 1);
  assert.equal(controller.shouldWrite(0), false);
  controller.close();
});

test('sessionPreview: controller accounts the 1920x1080 budget without allocating 25 MB', () => {
  const seen: sp.SessionPreviewMapRequest[] = [];
  const fakeBackend: sp.SessionPreviewBackend = {
    map(request) {
      seen.push(request);
      return { buffer: new ArrayBuffer(0), byteLength: request.totalSize };
    },
    unmap() {},
  };
  const controller = sp.createSessionPreviewController({
    id: 'preview_1080', width: 1920, height: 1080, userSid: 'S-1-5-21-1', fps: 120, backend: fakeBackend,
  });
  const state = controller.enable();
  assert.equal(state.allocatedBytes, 24_887_296);
  assert.equal(state.fps, 120);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].totalSize, 24_887_296);
  assert.equal(seen[0].layout.slotCapacity, 8_294_400);
  assert.equal(seen[0].sddl, 'D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;S-1-5-21-1)');
  assert.equal(seen[0].framesName, 'Global\\evocu_preview_1080_frames');
  controller.disable();
  assert.equal(controller.getState().allocatedBytes, 0);
  assert.equal(controller.getStats().unmaps, 1);
});

test('sessionPreview: controller rebuilds after disable, follows setFps and rejects after close', () => {
  const backend = sp.createInMemorySessionPreviewBackend();
  const controller = sp.createSessionPreviewController({
    id: 'preview_2', width: 64, height: 16, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable(30);
  assert.equal(controller.getState().fps, 30);
  controller.setFps(120);
  assert.equal(controller.getState().fps, 120);
  controller.setFps(0);
  assert.equal(controller.getState().enabled, false);
  assert.equal(controller.getState().fps, 0);
  const rebuilt = controller.enable(60);
  assert.equal(rebuilt.enabled, true);
  assert.equal(rebuilt.generation, 2);
  assert.equal(controller.getStats().allocations, 2);
  assert.equal(controller.getStats().unmaps, 1);
  controller.close();
  assertPreviewError(() => controller.enable(60), 'CLOSED', sp.FRAME_BUFFER_CLOSED_MESSAGE);
  assertPreviewError(() => controller.setFps(30), 'CLOSED', sp.FRAME_BUFFER_CLOSED_MESSAGE);
});

test('sessionPreview: in-memory backend maps a valid buffer and rejects a second unmap', () => {
  const backend = sp.createInMemorySessionPreviewBackend();
  const layout = sp.computeFrameBufferLayout(16, 8);
  const request: sp.SessionPreviewMapRequest = {
    id: 'probe', width: 16, height: 8, fps: 60, userSid: 'S-1-5-21-1',
    framesName: 'Global\\evocu_probe_frames', eventName: 'Global\\evocu_probe_event',
    sddl: sp.buildFrameBufferSddl('S-1-5-21-1'), totalSize: layout.totalSize, layout,
  };
  const mapping = backend.map(request);
  assert.equal(mapping.byteLength, layout.totalSize);
  assert.equal(sp.validateFrameBufferHeader(mapping.buffer).width, 16);
  backend.unmap(mapping);
  assertPreviewError(() => backend.unmap(mapping), 'INVALID_ARGUMENT', '这个预览映射不在活动列表中，不能重复释放。');
});

test('sessionPreview: DWMFRAMEINTERVAL is a hint only and bridge args match the PowerShell parameter block', () => {
  assert.ok(sp.DWM_FRAME_INTERVAL_NOTICE.includes('DWMFRAMEINTERVAL'));
  assert.ok(sp.DWM_FRAME_INTERVAL_NOTICE.includes('不读取也不修改注册表'));
  assert.equal(sp.DWM_FRAME_INTERVAL_NOTICE, 'DWMFRAMEINTERVAL 是系统级设置：本模块只提供提示，不读取也不修改注册表；30/60/120 fps 限帧在应用层节流。');
  assert.equal(sp.describeDwmFrameIntervalHint(30), 'DWMFRAMEINTERVAL 是系统级设置，本模块不写注册表；预览限帧在应用层按 30 fps（约 33.33 ms/帧）执行。');
  assert.equal(sp.describeDwmFrameIntervalHint(120), 'DWMFRAMEINTERVAL 是系统级设置，本模块不写注册表；预览限帧在应用层按 120 fps（约 8.33 ms/帧）执行。');
  assert.equal(sp.SESSION_FRAME_BRIDGE_SCRIPT.endsWith('child-session-frame-bridge.ps1'), true);
  assert.deepEqual(sp.buildFrameBufferBridgeArgs({ action: 'describe' }), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', sp.SESSION_FRAME_BRIDGE_SCRIPT, '-Action', 'describe',
  ]);
  assert.deepEqual(sp.buildFrameBufferBridgeArgs({
    action: 'plan', id: 'demo', width: 64, height: 32, fps: 30, userSid: 'S-1-5-21-123',
  }), [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', sp.SESSION_FRAME_BRIDGE_SCRIPT,
    '-Action', 'plan', '-Id', 'demo', '-Width', '64', '-Height', '32', '-Fps', '30', '-UserSid', 'S-1-5-21-123',
  ]);
  assertPreviewError(() => sp.buildFrameBufferBridgeArgs({ action: 'plan', id: 'bad id' }), 'INVALID_ID', sp.FRAME_BUFFER_INVALID_ID_MESSAGE);
  assertPreviewError(() => sp.buildFrameBufferBridgeArgs({ action: 'plan', fps: 45 as sp.FrameBufferFps }), 'INVALID_FPS', sp.FRAME_BUFFER_INVALID_FPS_MESSAGE);
});

test('sessionPreview: encodePngBase64 encodes exact bytes, slices views and rejects non-byte input', () => {
  assert.equal(sp.encodePngBase64(new Uint8Array([0, 1, 2, 253, 254, 255])), 'AAEC/f7/');
  assert.equal(sp.encodePngBase64(Buffer.from([0, 1, 2, 253, 254, 255])), 'AAEC/f7/');
  assert.equal(sp.encodePngBase64(new Uint8Array(0)), '');
  const backing = new Uint8Array([9, 0, 1, 2, 253, 254, 255, 8]);
  assert.equal(sp.encodePngBase64(backing.subarray(1, 7)), 'AAEC/f7/');
  const wrong = [null, undefined, [0, 1, 2], 'AAEC', new ArrayBuffer(4)] as unknown[];
  for (const value of wrong) {
    assertPreviewError(
      () => sp.encodePngBase64(value as Uint8Array),
      'INVALID_ARGUMENT',
      'PNG 帧必须是 Uint8Array。',
    );
  }
});

test('sessionPreview: serializePngCommand emits one canonical JSON line and validates timestampUs', () => {
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  assert.equal(sp.serializePngCommand(bytes, 123456), '{"pngBase64":"AAEC/f7/","timestampUs":123456}');
  assert.equal(sp.serializePngCommand(bytes), '{"pngBase64":"AAEC/f7/","timestampUs":0}');
  assert.equal(sp.serializePngCommand(new Uint8Array(0), 0), '{"pngBase64":"","timestampUs":0}');
  assert.equal(sp.serializePngCommand(bytes, -0), '{"pngBase64":"AAEC/f7/","timestampUs":0}');
  assert.equal(sp.serializePngCommand(bytes, Number.MAX_SAFE_INTEGER), '{"pngBase64":"AAEC/f7/","timestampUs":9007199254740991}');
  const badTimestamps = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '5'] as unknown[];
  for (const value of badTimestamps) {
    assertPreviewError(
      () => sp.serializePngCommand(bytes, value as number),
      'INVALID_ARGUMENT',
      '帧时间戳必须是非负安全整数（微秒）。',
    );
  }
  assertPreviewError(
    () => sp.serializePngCommand(null as unknown as Uint8Array, 0),
    'INVALID_ARGUMENT',
    'PNG 帧必须是 Uint8Array。',
  );
});

interface EmitterPreviewBackend {
  backend: sp.SessionPreviewBackend;
  mapRequests: sp.SessionPreviewMapRequest[];
  unmaps: sp.SessionPreviewMapping[];
  closeCurrent: () => void;
  fireLast: () => void;
  unsubscribeCount: () => number;
}

function createEmitterPreviewBackend(): EmitterPreviewBackend {
  let current: (() => void) | null = null;
  let last: (() => void) | null = null;
  let unsubscribed = 0;
  const mapRequests: sp.SessionPreviewMapRequest[] = [];
  const unmaps: sp.SessionPreviewMapping[] = [];
  const backend: sp.SessionPreviewBackend = {
    map(request) {
      mapRequests.push(request);
      return {
        buffer: new ArrayBuffer(0),
        byteLength: request.totalSize,
        actualFramesName: 'Local\\evocu_' + request.id + '_frames',
        actualEventName: 'Local\\evocu_' + request.id + '_event',
        actualNamespace: 'Local',
        onClosed(listener) {
          current = listener;
          last = listener;
          return () => {
            unsubscribed += 1;
            if (current === listener) current = null;
          };
        },
      };
    },
    unmap(mapping) {
      unmaps.push(mapping);
    },
  };
  return {
    backend,
    mapRequests,
    unmaps,
    closeCurrent: () => {
      const listener = current;
      listener?.();
      listener?.();
    },
    fireLast: () => { last?.(); },
    unsubscribeCount: () => unsubscribed,
  };
}

test('sessionPreview: controller converges when the backend closes its mapping and can re-enable cleanly', async () => {
  const fake = createEmitterPreviewBackend();
  const controller = sp.createSessionPreviewController({
    id: 'preview_closed', width: 64, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend: fake.backend,
  });
  assert.deepEqual(controller.enable(30), {
    enabled: true, fps: 30, allocatedBytes: 16384, generation: 1,
    framesName: 'Local\\evocu_preview_closed_frames', eventName: 'Local\\evocu_preview_closed_event',
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 0, allocatedBytes: 16384, generation: 1, enabled: true, fps: 30,
  });
  fake.closeCurrent();
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  assert.equal(fake.unmaps.length, 0);
  assert.equal(fake.unsubscribeCount(), 1);
  assert.equal(controller.shouldWrite(0), false);
  assert.equal(controller.publishPng?.(new Uint8Array([1, 2, 3]), 1000), false);
  await controller.whenReady?.();
  controller.disable();
  assert.equal(fake.unmaps.length, 0);
  assert.equal(controller.getStats().unmaps, 1);
  assert.deepEqual(controller.enable(60), {
    enabled: true, fps: 60, allocatedBytes: 16384, generation: 2,
    framesName: 'Local\\evocu_preview_closed_frames', eventName: 'Local\\evocu_preview_closed_event',
  });
  assert.equal(fake.mapRequests.length, 2);
  assert.equal(fake.mapRequests[1].fps, 60);
  assert.deepEqual(controller.getStats(), {
    allocations: 2, unmaps: 1, allocatedBytes: 16384, generation: 2, enabled: true, fps: 60,
  });
  controller.disable();
  assert.equal(fake.unmaps.length, 1);
  assert.equal(controller.getStats().unmaps, 2);
  fake.fireLast();
  assert.equal(controller.getStats().unmaps, 2);
  controller.close();
});

test('sessionPreview: explicit disable unsubscribes and ignores a late backend close notification', () => {
  const fake = createEmitterPreviewBackend();
  const controller = sp.createSessionPreviewController({
    id: 'preview_explicit', width: 64, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend: fake.backend,
  });
  controller.enable();
  controller.disable();
  assert.equal(fake.unmaps.length, 1);
  assert.equal(fake.unsubscribeCount(), 1);
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  fake.fireLast();
  fake.fireLast();
  assert.equal(fake.unmaps.length, 1);
  assert.equal(controller.getStats().unmaps, 1);
  controller.close();
});

test('sessionPreview: a throwing unsubscribe still lets disable release the mapping', () => {
  const unmaps: sp.SessionPreviewMapping[] = [];
  const backend: sp.SessionPreviewBackend = {
    map(request) {
      return {
        buffer: new ArrayBuffer(0),
        byteLength: request.totalSize,
        onClosed() {
          return () => { throw new Error('unsubscribe failed'); };
        },
      };
    },
    unmap(mapping) { unmaps.push(mapping); },
  };
  const controller = sp.createSessionPreviewController({
    id: 'preview_throw', width: 64, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable();
  controller.disable();
  assert.equal(unmaps.length, 1);
  assert.deepEqual(controller.getState(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  controller.close();
});

test('sessionPreview: synchronous onClosed during enable leaves the controller converged', () => {
  const unmaps: sp.SessionPreviewMapping[] = [];
  const backend: sp.SessionPreviewBackend = {
    map(request) {
      return {
        buffer: new ArrayBuffer(0),
        byteLength: request.totalSize,
        onClosed(listener) {
          listener();
          return () => {};
        },
      };
    },
    unmap(mapping) { unmaps.push(mapping); },
  };
  const controller = sp.createSessionPreviewController({
    id: 'preview_sync', width: 64, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  assert.deepEqual(controller.enable(), {
    enabled: false, fps: 0, allocatedBytes: 0, generation: 1, framesName: null, eventName: null,
  });
  assert.deepEqual(controller.getStats(), {
    allocations: 1, unmaps: 1, allocatedBytes: 0, generation: 1, enabled: false, fps: 0,
  });
  assert.equal(unmaps.length, 0);
  controller.disable();
  assert.equal(unmaps.length, 0);
  assert.equal(controller.getStats().unmaps, 1);
  controller.close();
});

test('sessionPreview: frame bridge script is pure ASCII and documents the namespace privilege boundary', () => {
  const nonAscii: number[] = [];
  for (let i = 0; i < BRIDGE_SOURCE.length; i += 1) {
    if (BRIDGE_SOURCE.charCodeAt(i) > 0x7f) nonAscii.push(i);
  }
  assert.equal(nonAscii.length, 0);
  assert.equal(BRIDGE_SOURCE.includes('SeCreateGlobalPrivilege'), true);
  assert.equal(BRIDGE_SOURCE.includes('Win32 error 5'), true);
  assert.equal(BRIDGE_SOURCE.includes('Local\\evocu_<id>_frames'), true);
});

test('sessionPreview: frame bridge script parses with zero PowerShell AST errors', { skip: WINDOWS_ONLY }, () => {
  const pathArg = BRIDGE_SCRIPT_PATH.replace(/'/g, "''");
  const command = "$tokens = $null; $errors = $null; [System.Management.Automation.Language.Parser]::ParseFile('"
    + pathArg + "', [ref]$tokens, [ref]$errors) | Out-Null; Write-Output ('AST_ERRORS=' + $errors.Count)";
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-Command', command], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), 'AST_ERRORS=0');
  assert.equal(result.stderr.trim(), '');
});

test('sessionPreview: frame bridge script rejects pre-existing named objects and caps PNG bytes', () => {
  assert.equal(BRIDGE_SOURCE.includes('private const int ErrorAlreadyExists = 183;'), true);
  assert.equal(BRIDGE_SOURCE.includes('int mappingError = Marshal.GetLastWin32Error();'), true);
  assert.equal(BRIDGE_SOURCE.includes('if (mappingError == ErrorAlreadyExists)'), true);
  assert.equal(BRIDGE_SOURCE.includes('if (eventError == ErrorAlreadyExists)'), true);
  assert.equal(BRIDGE_SOURCE.includes('FRAME_BUFFER_NAME_CONFLICT: shared frame buffer already exists.'), true);
  assert.equal(BRIDGE_SOURCE.includes('FRAME_BUFFER_NAME_CONFLICT: shared frame buffer event already exists.'), true);
  assert.equal(BRIDGE_SOURCE.includes('public const int MaxPngBytes = 16 * 1024 * 1024;'), true);
  assert.equal(BRIDGE_SOURCE.includes('if (pngBytes.Length > MaxPngBytes)'), true);
  assert.equal(BRIDGE_SOURCE.includes('$pngText.Length -gt $maxPngChars'), true);
  assert.equal(BRIDGE_SOURCE.includes('FRAME_BUFFER_PNG_TOO_LARGE'), true);
});
test('sessionPreview: frame rate limiter separates peek from consume', () => {
  const limiter = sp.createFrameRateLimiter(30);
  assert.equal(limiter.peek(0), true);
  assert.equal(limiter.peek(0), true);
  limiter.consume(0);
  assert.equal(limiter.peek(0), false);
  assert.equal(limiter.peek(1000 / 30), true);
  assert.equal(limiter.allow(1000 / 30), true);
  assert.equal(limiter.peek(1000 / 30 + 1), false);
  const zero = sp.createFrameRateLimiter(0);
  assert.equal(zero.peek(0), false);
  zero.consume(0);
  assert.equal(zero.peek(1_000_000), false);
  assertPreviewError(() => limiter.peek(Number.NaN), 'INVALID_ARGUMENT', '限帧时间必须是有限数字。');
  assertPreviewError(() => limiter.consume(Number.POSITIVE_INFINITY), 'INVALID_ARGUMENT', '限帧时间必须是有限数字。');
});

test('sessionPreview: publishPng validates before consuming quota and only reports success after the backend accepts', () => {
  let allowPublish = true;
  const written: { png: Uint8Array; timestampUs?: number }[] = [];
  const backend: sp.SessionPreviewBackend = {
    map(request) { return { buffer: new ArrayBuffer(0), byteLength: request.totalSize }; },
    unmap() {},
    writePng(_mapping, png, timestampUs) {
      if (!allowPublish) return false;
      written.push({ png, timestampUs });
      return true;
    },
  };
  const controller = sp.createSessionPreviewController({
    id: 'preview_publish', width: 64, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable(30);
  assert.equal(controller.publishPng?.(new Uint8Array([1]), 1000), true);
  assert.deepEqual(written, [{ png: new Uint8Array([1]), timestampUs: 1_000_000 }]);
  assert.equal(controller.publishPng?.(new Uint8Array([2]), 1001), false);
  assert.equal(written.length, 1);
  assertPreviewError(() => controller.publishPng?.(null as unknown as Uint8Array, 2000), 'INVALID_ARGUMENT', 'PNG 帧必须是 Uint8Array。');
  assertPreviewError(() => controller.publishPng?.(new Uint8Array([3]), Number.NaN), 'INVALID_ARGUMENT', '限帧时间必须是有限数字。');
  assertPreviewError(() => controller.publishPng?.(new Uint8Array([3]), Number.MAX_VALUE), 'INVALID_ARGUMENT', '帧时间戳必须是非负安全整数（微秒）。');
  assert.equal(written.length, 1);
  allowPublish = false;
  assert.equal(controller.publishPng?.(new Uint8Array([4]), 2000), false);
  allowPublish = true;
  assert.equal(controller.publishPng?.(new Uint8Array([5]), 2000), true);
  assert.deepEqual(written, [
    { png: new Uint8Array([1]), timestampUs: 1_000_000 },
    { png: new Uint8Array([5]), timestampUs: 2_000_000 },
  ]);
  controller.disable();
});

test('sessionPreview: publishPng returns false without consuming quota when the backend has no writePng', () => {
  const seen: { png: Uint8Array; timestampUs?: number }[] = [];
  const backend: sp.SessionPreviewBackend = {
    map(request) { return { buffer: new ArrayBuffer(0), byteLength: request.totalSize }; },
    unmap() {},
  };
  const controller = sp.createSessionPreviewController({
    id: 'preview_no_writer', width: 64, height: 16, fps: 30, userSid: 'S-1-5-21-1', backend,
  });
  controller.enable(30);
  assert.equal(controller.publishPng?.(new Uint8Array([1]), 1000), false);
  backend.writePng = (_mapping, png, timestampUs) => {
    seen.push({ png, timestampUs });
    return true;
  };
  assert.equal(controller.publishPng?.(new Uint8Array([1]), 1000), true);
  assert.deepEqual(seen, [{ png: new Uint8Array([1]), timestampUs: 1_000_000 }]);
  controller.disable();
});

test('sessionPreview: frame bridge bounds stdin lines before buffering or JSON parsing', () => {
  assert.equal(BRIDGE_SOURCE.includes('public const int MaxLineOverheadBytes = 4096;'), true);
  assert.equal(BRIDGE_SOURCE.includes('long rawChars = (((long)width * height * 4 + 2) / 3) * 4;'), true);
  assert.equal(BRIDGE_SOURCE.includes('long pngChars = (((long)MaxPngBytes + 2) / 3) * 4;'), true);
  assert.equal(BRIDGE_SOURCE.includes('return checked((int)(payload + MaxLineOverheadBytes));'), true);
  assert.equal(BRIDGE_SOURCE.includes('public sealed class EvocuBoundedLineReader'), true);
  assert.equal(BRIDGE_SOURCE.includes('if (length + take > maxBytes) { tooLarge = true; return null; }'), true);
  assert.equal(BRIDGE_SOURCE.includes("$script:LineTooLargeMessage = 'FRAME_BUFFER_LINE_TOO_LARGE: stdin line exceeds {0} bytes.'"), true);
  assert.equal(BRIDGE_SOURCE.includes('$maxLineBytes = [EvocuFrameBridge]::MaxLineBytes($w, $h)'), true);
  assert.equal(BRIDGE_SOURCE.includes('$lineReader = [EvocuBoundedLineReader]::new([Console]::OpenStandardInput())'), true);
  assert.equal(BRIDGE_SOURCE.includes('$line = $lineReader.ReadLine($maxLineBytes, [ref]$lineTooLarge)'), true);
  assert.equal(BRIDGE_SOURCE.includes('$script:LineTooLargeMessage -f $maxLineBytes'), true);
  assert.equal(BRIDGE_SOURCE.includes('[Console]::In.ReadLine()'), false);
  const rejectedAt = BRIDGE_SOURCE.indexOf('if ($lineTooLarge) {');
  const parsedAt = BRIDGE_SOURCE.indexOf('$cmd = $line | ConvertFrom-Json');
  assert.equal(rejectedAt > 0, true);
  assert.equal(parsedAt > rejectedAt, true);
});

test('sessionPreview: frame bridge bounded line reader accepts capped lines and stops at the first oversized line', { skip: WINDOWS_ONLY }, () => {
  const result = spawnSync('powershell.exe', [...POWERSHELL_ARGS, '-File', LINE_READER_FIXTURE_PATH], {
    encoding: 'utf8',
    timeout: 60000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr.trim(), '');
  const lines = result.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 1);
  const pngCapChars = Math.ceil((16 * 1024 * 1024) / 3) * 4;
  const rawCap8kChars = Math.ceil((7680 * 4320 * 4) / 3) * 4;
  assert.deepEqual(JSON.parse(lines[0]), {
    maxLine1080: pngCapChars + 4096,
    maxLine8k: rawCap8kChars + 4096,
    overhead: 4096,
    line1: 'first',
    line1TooLarge: false,
    line2: 'second',
    line3: 'third',
    line4IsNull: true,
    line4TooLarge: false,
    emptyIsNull: true,
    blankIsEmpty: true,
    blankTooLarge: false,
    exactLength: 32,
    exactTooLarge: false,
    overIsNull: true,
    overTooLarge: true,
    overBytesConsumed: 65536,
    overTotalBytes: 200001,
    longLength: 100000,
    longTooLarge: false,
    utf8Match: true,
    invalidUtf8Throws: true,
  });
});
