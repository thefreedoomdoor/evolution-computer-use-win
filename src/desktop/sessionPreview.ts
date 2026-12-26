/**
 * W3-B：跨会话共享内存帧缓冲（Global\evocu_<id>_frames + Global\evocu_<id>_event）
 * 与预览限帧的 TypeScript 侧接口。无第三方依赖。
 *
 * 真正的 Windows 命名共享内存对象由 scripts/child-session-frame-bridge.ps1（内嵌 C#）创建；
 * 这里的 ArrayBuffer / DataView 读写函数与桥的布局逐字段一致，也用于纯内存测试。
 *
 * 命名空间权限边界（详见 docs/design/session-container-architecture.md §4.2）：
 * - Global\ 命名对象需要 SeCreateGlobalPrivilege。Medium IL 的普通主进程没有该特权，
 *   CreateFileMappingW/CreateEventW 创建 Global\evocu_<id>_frames 会报 Win32 5（ERROR_ACCESS_DENIED）。
 * - 因此桥默认 -Namespace Auto：先尝试 Global\，遇 Win32 5 自动回退到 Local\evocu_<id>_frames +
 *   Local\evocu_<id>_event；Local\ 对象只在当前登录会话内可见，不能跨会话共享。
 * - 需要跨会话（例如主桌面进程读取 Session 2 子会话画面）时，必须由提权侧（管理员/SYSTEM 宿主或
 *   提权 helper）创建 Global\ 对象；未提权主进程不能自行创建 Global\，只能读取提权侧已建好的对象。
 *
 * 共享内存布局（全部 little-endian）
 * ────────────────────────────────────────────────────────────────────
 * [0, 4096)  4 KiB 文件头：
 *   0   u32 magic              0x42465645 (ASCII "EVFB")
 *   4   u32 version            1
 *   8   u32 headerSize         4096
 *   12  u32 slotCount          3
 *   16  u32 latestSequence     最新已发布帧的 sequence（0 = 还没有帧）
 *   20  u32 slotCapacity       stride * height（单个槽位的字节容量）
 *   24  u32 width              容量宽度（像素）
 *   28  u32 height             容量高度（像素）
 *   32  u32 stride             width * 4
 *   36  u32 pixelFormat        1 = BGRA（每像素 4 字节，顺序 B,G,R,A）
 *   40  u32 fps                30 | 60 | 120
 *   44  u32 writerPid
 *   48  u32 flags
 *   52  u32 reserved
 *   56  u64 latestTimestampUs
 *   64  槽位头表：3 x 64 字节（slot i 的头在 64 + i * 64）：
 *        +0  i32 sequence      -1 = 写入保护；>0 = 该槽位当前保存的 sequence
 *        +4  u32 width
 *        +8  u32 height
 *        +12 u32 stride
 *        +16 u32 pixelFormat
 *        +20 u32 byteLength
 *        +24 u64 timestampUs
 *        +32 u32 flags
 * [4096, totalSize) 槽位数据区：slot i 在 4096 + i * slotCapacity，每像素 4 字节 BGRA
 *   totalSize = 4096 + slotCapacity * 3；1920x1080 时 = 24,887,296 字节（约 24.9 MB）
 *
 * 写入算法（3 槽位无锁环形缓冲，seqlock 风格）：
 *   1. sequence = nextSequence++（从 1 开始），slot = (sequence - 1) % 3
 *   2. 先写槽头 sequence = -1（写入保护：读者看到 -1 必然拒读）
 *   3. 写像素数据 + 槽头元数据（width/height/stride/pixelFormat/byteLength/timestampUs）
 *   4. 最后写槽头 sequence = sequence（发布），再写全局 latestSequence = sequence
 * 读取算法：
 *   1. 读全局 latestSequence，定位 (latestSequence - 1) % 3 的槽位
 *   2. 读槽头 sequence（before）：必须 === latestSequence，否则拒绝
 *   3. 读槽头元数据并复制唯一一份像素数据
 *   4. 再读槽头 sequence（after）：必须 === before，且全局 latestSequence 仍 === before，
 *      否则拒绝（FRAME_BUFFER_TORN_READ_MESSAGE，绝不返回半帧）
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { win32 as pathWin32 } from 'node:path';

export type SessionPreviewErrorCode =
  | 'INVALID_ID'
  | 'INVALID_SID'
  | 'INVALID_DIMENSIONS'
  | 'INVALID_FPS'
  | 'INVALID_BACKING'
  | 'INVALID_HEADER'
  | 'INVALID_SLOT'
  | 'TORN_READ'
  | 'CLOSED'
  | 'FRAME_TOO_LARGE'
  | 'INVALID_ARGUMENT';

export class SessionPreviewError extends Error {
  readonly code: SessionPreviewErrorCode;
  constructor(code: SessionPreviewErrorCode, message: string) {
    super(message);
    this.name = 'SessionPreviewError';
    this.code = code;
  }
}

export const FRAME_BUFFER_MAGIC = 0x42465645; // 'EVFB' little-endian
export const FRAME_BUFFER_VERSION = 1;
export const FRAME_BUFFER_HEADER_SIZE = 4096;
export const FRAME_BUFFER_SLOT_COUNT = 3;
export const FRAME_BUFFER_SLOT_HEADER_OFFSET = 64;
export const FRAME_BUFFER_SLOT_HEADER_SIZE = 64;
export const FRAME_BUFFER_PIXEL_FORMAT_BGRA = 1;
export const FRAME_BUFFER_MAX_WIDTH = 7680;
export const FRAME_BUFFER_MAX_HEIGHT = 4320;
export const FRAME_BUFFER_DEFAULT_FPS = 60;
export const FRAME_BUFFER_FPS_OPTIONS = [30, 60, 120] as const;
export const SESSION_PREVIEW_FPS_OPTIONS = [0, 30, 60, 120] as const;

export type FrameBufferFps = (typeof FRAME_BUFFER_FPS_OPTIONS)[number];
export type SessionPreviewFps = (typeof SESSION_PREVIEW_FPS_OPTIONS)[number];

/** 全局文件头字段的字节偏移（与 bridge C# 的 HeaderOffsets 一致）。 */
export const FRAME_BUFFER_HEADER_FIELDS = {
  magic: { offset: 0, size: 4 },
  version: { offset: 4, size: 4 },
  headerSize: { offset: 8, size: 4 },
  slotCount: { offset: 12, size: 4 },
  latestSequence: { offset: 16, size: 4 },
  slotCapacity: { offset: 20, size: 4 },
  width: { offset: 24, size: 4 },
  height: { offset: 28, size: 4 },
  stride: { offset: 32, size: 4 },
  pixelFormat: { offset: 36, size: 4 },
  fps: { offset: 40, size: 4 },
  writerPid: { offset: 44, size: 4 },
  flags: { offset: 48, size: 4 },
  reserved: { offset: 52, size: 4 },
  latestTimestampUs: { offset: 56, size: 8 },
} as const;

/** 每个槽位头（相对槽位头起点）的字节偏移。 */
export const FRAME_BUFFER_SLOT_HEADER_FIELDS = {
  sequence: { offset: 0, size: 4 },
  width: { offset: 4, size: 4 },
  height: { offset: 8, size: 4 },
  stride: { offset: 12, size: 4 },
  pixelFormat: { offset: 16, size: 4 },
  byteLength: { offset: 20, size: 4 },
  timestampUs: { offset: 24, size: 8 },
  flags: { offset: 32, size: 4 },
  reserved: { offset: 36, size: 28 },
} as const;

/** 1920x1080（BGRA）一个槽位的容量与总量（正向容量断言用）。 */
export const FRAME_BUFFER_1080P_SLOT_BYTES = 1920 * 1080 * 4;
export const FRAME_BUFFER_1080P_TOTAL_BYTES =
  FRAME_BUFFER_HEADER_SIZE + FRAME_BUFFER_1080P_SLOT_BYTES * FRAME_BUFFER_SLOT_COUNT;

export const FRAME_BUFFER_INVALID_ID_MESSAGE =
  '帧缓冲 id 非法：只允许 1-64 个 ASCII 字母、数字、下划线或连字符，且必须以字母或数字开头。';
export const FRAME_BUFFER_INVALID_SID_MESSAGE =
  '帧缓冲用户 SID 非法：必须是 S-1-... 形式的 Windows SID。';
export const FRAME_BUFFER_INVALID_DIMENSIONS_MESSAGE =
  '帧缓冲尺寸非法：宽度必须是 1-7680 的整数，高度必须是 1-4320 的整数。';
export const FRAME_BUFFER_INVALID_FPS_MESSAGE =
  '预览帧率非法：只允许 0、30、60、120。';
export const FRAME_BUFFER_INVALID_HEADER_MESSAGE =
  '共享内存帧缓冲头无效：magic、version、槽位布局或尺寸不一致。';
export const FRAME_BUFFER_TORN_READ_MESSAGE =
  '帧读取失败：sequence 前后不一致，写端正在写入或帧已撕裂。';
export const FRAME_BUFFER_CLOSED_MESSAGE = '共享内存帧缓冲已关闭：请重新创建。';
export const FRAME_BUFFER_INVALID_SLOT_MESSAGE = '帧缓冲槽位号非法：必须是 0-2 的整数。';
export const FRAME_BUFFER_INVALID_BACKING_MESSAGE =
  '帧缓冲内存必须是 ArrayBuffer、SharedArrayBuffer 或 ArrayBufferView。';

export function frameBufferTooSmallMessage(required: number, actual: number): string {
  return `共享内存帧缓冲太小：至少需要 ${required} 字节，实际 ${actual} 字节。`;
}

export function frameBufferTooLargeMessage(width: number, height: number, slotCapacity: number): string {
  return `帧过大：${width}x${height} 放不进 ${slotCapacity} 字节的槽位。`;
}

export const FRAME_BUFFER_SDDL_PREFIX = 'D:(A;;GA;;;SY)(A;;GA;;;BA)';

/** 与 sessionPreview.ts 配套的 PowerShell 帧桥脚本路径（全局命名共享内存的 Windows 侧实现）。 */
export const SESSION_FRAME_BRIDGE_SCRIPT = fileURLToPath(
  new URL('../../scripts/child-session-frame-bridge.ps1', import.meta.url),
);

/** DWMFRAMEINTERVAL 是系统级设置：本模块只提供提示接口，绝不写注册表。 */
export const DWM_FRAME_INTERVAL_NOTICE =
  'DWMFRAMEINTERVAL 是系统级设置：本模块只提供提示，不读取也不修改注册表；30/60/120 fps 限帧在应用层节流。';

// ---------------------------------------------------------------------------
// 名字 / SID / SDDL
// ---------------------------------------------------------------------------

export function isValidFrameBufferId(id: unknown): boolean {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id);
}

/** id 只允许 1-64 个安全字符；不允许任何转义歧义（反斜杠、空格、分号等一律拒绝）。 */
export function validateFrameBufferId(id: unknown): string {
  if (!isValidFrameBufferId(id)) {
    throw new SessionPreviewError('INVALID_ID', FRAME_BUFFER_INVALID_ID_MESSAGE);
  }
  return id as string;
}

export interface FrameBufferNames {
  readonly id: string;
  readonly framesName: string;
  readonly eventName: string;
}

export function buildFrameBufferName(id: string): string {
  return `Global\\evocu_${validateFrameBufferId(id)}_frames`;
}

export function buildFrameBufferEventName(id: string): string {
  return `Global\\evocu_${validateFrameBufferId(id)}_event`;
}

export function buildFrameBufferNames(id: string): FrameBufferNames {
  const valid = validateFrameBufferId(id);
  return Object.freeze({
    id: valid,
    framesName: buildFrameBufferName(valid),
    eventName: buildFrameBufferEventName(valid),
  });
}

export function validateFrameBufferUserSid(userSid: unknown): string {
  if (typeof userSid !== 'string' || userSid.length > 200 || !/^S-1-[0-9]+(?:-[0-9]+)+$/.test(userSid)) {
    throw new SessionPreviewError('INVALID_SID', FRAME_BUFFER_INVALID_SID_MESSAGE);
  }
  return userSid;
}

/** 必须恰好是 D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;{当前用户SID})。 */
export function buildFrameBufferSddl(userSid: string): string {
  return `${FRAME_BUFFER_SDDL_PREFIX}(A;;GA;;;${validateFrameBufferUserSid(userSid)})`;
}

// ---------------------------------------------------------------------------
// 布局 / 尺寸
// ---------------------------------------------------------------------------

export interface FrameBufferLayout {
  readonly headerSize: number;
  readonly slotCount: number;
  readonly slotHeaderOffset: number;
  readonly slotHeaderSize: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly slotCapacity: number;
  readonly dataOffset: number;
  readonly totalSize: number;
}

export function assertFrameBufferDimensions(width: number, height: number): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > FRAME_BUFFER_MAX_WIDTH ||
    height > FRAME_BUFFER_MAX_HEIGHT
  ) {
    throw new SessionPreviewError('INVALID_DIMENSIONS', FRAME_BUFFER_INVALID_DIMENSIONS_MESSAGE);
  }
  if (FRAME_BUFFER_HEADER_SIZE + width * height * 4 * FRAME_BUFFER_SLOT_COUNT > 0xffffffff) {
    throw new SessionPreviewError('INVALID_DIMENSIONS', FRAME_BUFFER_INVALID_DIMENSIONS_MESSAGE);
  }
}

export function computeFrameBufferLayout(width: number, height: number): FrameBufferLayout {
  assertFrameBufferDimensions(width, height);
  const stride = width * 4;
  const slotCapacity = stride * height;
  return Object.freeze({
    headerSize: FRAME_BUFFER_HEADER_SIZE,
    slotCount: FRAME_BUFFER_SLOT_COUNT,
    slotHeaderOffset: FRAME_BUFFER_SLOT_HEADER_OFFSET,
    slotHeaderSize: FRAME_BUFFER_SLOT_HEADER_SIZE,
    width,
    height,
    stride,
    slotCapacity,
    dataOffset: FRAME_BUFFER_HEADER_SIZE,
    totalSize: FRAME_BUFFER_HEADER_SIZE + slotCapacity * FRAME_BUFFER_SLOT_COUNT,
  });
}

export function assertFrameBufferSlot(slot: number): void {
  if (!Number.isInteger(slot) || slot < 0 || slot >= FRAME_BUFFER_SLOT_COUNT) {
    throw new SessionPreviewError('INVALID_SLOT', FRAME_BUFFER_INVALID_SLOT_MESSAGE);
  }
}

export function frameBufferSlotHeaderOffset(slot: number): number {
  assertFrameBufferSlot(slot);
  return FRAME_BUFFER_SLOT_HEADER_OFFSET + slot * FRAME_BUFFER_SLOT_HEADER_SIZE;
}

export function frameBufferSlotDataOffset(layout: FrameBufferLayout, slot: number): number {
  assertFrameBufferSlot(slot);
  return layout.dataOffset + slot * layout.slotCapacity;
}

// ---------------------------------------------------------------------------
// 读写 backing 的公共 helper
// ---------------------------------------------------------------------------

export type FrameBufferBacking = ArrayBuffer | SharedArrayBuffer | ArrayBufferView;

function asDataView(backing: FrameBufferBacking): DataView {
  if (ArrayBuffer.isView(backing)) {
    return new DataView(backing.buffer, backing.byteOffset, backing.byteLength);
  }
  if (backing instanceof ArrayBuffer) return new DataView(backing);
  if (typeof SharedArrayBuffer !== 'undefined' && backing instanceof SharedArrayBuffer) {
    return new DataView(backing);
  }
  throw new SessionPreviewError('INVALID_BACKING', FRAME_BUFFER_INVALID_BACKING_MESSAGE);
}

export interface FrameBufferHeader {
  readonly magic: number;
  readonly version: number;
  readonly headerSize: number;
  readonly slotCount: number;
  readonly latestSequence: number;
  readonly slotCapacity: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly pixelFormat: number;
  readonly fps: number;
  readonly writerPid: number;
  readonly flags: number;
  readonly latestTimestampUs: number;
}

export interface FrameBufferInitializeOptions {
  readonly width: number;
  readonly height: number;
  readonly fps?: FrameBufferFps;
  readonly writerPid?: number;
  readonly flags?: number;
}

export function readFrameBufferHeader(backing: FrameBufferBacking): FrameBufferHeader {
  const view = asDataView(backing);
  if (view.byteLength < FRAME_BUFFER_HEADER_SIZE) {
    throw new SessionPreviewError('INVALID_HEADER', FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  }
  return {
    magic: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.magic.offset, true),
    version: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.version.offset, true),
    headerSize: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.headerSize.offset, true),
    slotCount: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.slotCount.offset, true),
    latestSequence: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.latestSequence.offset, true),
    slotCapacity: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.slotCapacity.offset, true),
    width: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.width.offset, true),
    height: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.height.offset, true),
    stride: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.stride.offset, true),
    pixelFormat: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.pixelFormat.offset, true),
    fps: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.fps.offset, true),
    writerPid: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.writerPid.offset, true),
    flags: view.getUint32(FRAME_BUFFER_HEADER_FIELDS.flags.offset, true),
    latestTimestampUs: Number(view.getBigUint64(FRAME_BUFFER_HEADER_FIELDS.latestTimestampUs.offset, true)),
  };
}

export function validateFrameBufferHeader(backing: FrameBufferBacking): FrameBufferHeader {
  const view = asDataView(backing);
  if (view.byteLength < FRAME_BUFFER_HEADER_SIZE) {
    throw new SessionPreviewError('INVALID_HEADER', FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  }
  const header = readFrameBufferHeader(view);
  const valid =
    header.magic === FRAME_BUFFER_MAGIC &&
    header.version === FRAME_BUFFER_VERSION &&
    header.headerSize === FRAME_BUFFER_HEADER_SIZE &&
    header.slotCount === FRAME_BUFFER_SLOT_COUNT &&
    header.pixelFormat === FRAME_BUFFER_PIXEL_FORMAT_BGRA &&
    Number.isInteger(header.width) && header.width > 0 && header.width <= FRAME_BUFFER_MAX_WIDTH &&
    Number.isInteger(header.height) && header.height > 0 && header.height <= FRAME_BUFFER_MAX_HEIGHT &&
    header.stride === header.width * 4 &&
    header.slotCapacity === header.stride * header.height &&
    view.byteLength >= FRAME_BUFFER_HEADER_SIZE + header.slotCapacity * FRAME_BUFFER_SLOT_COUNT;
  if (!valid) {
    throw new SessionPreviewError('INVALID_HEADER', FRAME_BUFFER_INVALID_HEADER_MESSAGE);
  }
  return header;
}

export function frameBufferLayoutFromHeader(header: FrameBufferHeader): FrameBufferLayout {
  return computeFrameBufferLayout(header.width, header.height);
}

export function initializeFrameBuffer(
  backing: FrameBufferBacking,
  options: FrameBufferInitializeOptions,
): FrameBufferHeader {
  const layout = computeFrameBufferLayout(options.width, options.height);
  const view = asDataView(backing);
  if (view.byteLength < layout.totalSize) {
    throw new SessionPreviewError(
      'INVALID_ARGUMENT',
      frameBufferTooSmallMessage(layout.totalSize, view.byteLength),
    );
  }
  const fps = options.fps === undefined ? FRAME_BUFFER_DEFAULT_FPS : validateFrameBufferFps(options.fps);
  new Uint8Array(view.buffer, view.byteOffset, view.byteLength).fill(0);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.magic.offset, FRAME_BUFFER_MAGIC, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.version.offset, FRAME_BUFFER_VERSION, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.headerSize.offset, FRAME_BUFFER_HEADER_SIZE, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.slotCount.offset, FRAME_BUFFER_SLOT_COUNT, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.latestSequence.offset, 0, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.slotCapacity.offset, layout.slotCapacity, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.width.offset, layout.width, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.height.offset, layout.height, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.stride.offset, layout.stride, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.pixelFormat.offset, FRAME_BUFFER_PIXEL_FORMAT_BGRA, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.fps.offset, fps, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.writerPid.offset, (options.writerPid ?? 0) >>> 0, true);
  view.setUint32(FRAME_BUFFER_HEADER_FIELDS.flags.offset, (options.flags ?? 0) >>> 0, true);
  view.setBigUint64(FRAME_BUFFER_HEADER_FIELDS.latestTimestampUs.offset, 0n, true);
  for (let slot = 0; slot < FRAME_BUFFER_SLOT_COUNT; slot += 1) {
    view.setInt32(frameBufferSlotHeaderOffset(slot), -1, true);
  }
  return readFrameBufferHeader(view);
}

// ---------------------------------------------------------------------------
// 帧写入 / 读取（seqlock 前后 sequence 校验）
// ---------------------------------------------------------------------------

export interface FrameBufferFrame {
  readonly sequence: number;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
  readonly pixelFormat: number;
  readonly byteLength: number;
  readonly timestampUs: number;
  readonly data: Uint8Array;
}

export interface FrameBufferWriteOptions {
  readonly width?: number;
  readonly height?: number;
  readonly timestampUs?: number;
}

export interface FrameBufferReadHooks {
  /** 测试接缝：读完槽头 sequence（before）后立即调用，模拟写端并发写入。 */
  readonly afterFirstSequenceRead?: (sequenceBefore: number) => void;
}

export interface FrameBufferWriter {
  readonly layout: FrameBufferLayout;
  readonly nextSequence: number;
  writeFrame(pixels: ArrayBufferView | ArrayBuffer, options?: FrameBufferWriteOptions): number;
  close(): void;
}

export interface FrameBufferReader {
  readonly layout: FrameBufferLayout;
  readLatest(hooks?: FrameBufferReadHooks): FrameBufferFrame | null;
  close(): void;
}

function readSequence(view: DataView, offset: number): number {
  return view.getInt32(offset, true);
}

export function createFrameBufferWriter(backing: FrameBufferBacking): FrameBufferWriter {
  const view = asDataView(backing);
  const header = validateFrameBufferHeader(view);
  const layout = frameBufferLayoutFromHeader(header);
  let nextSequence = header.latestSequence + 1;
  let closed = false;
  return {
    layout,
    get nextSequence(): number {
      return nextSequence;
    },
    writeFrame(pixels: ArrayBufferView | ArrayBuffer, options: FrameBufferWriteOptions = {}): number {
      if (closed) throw new SessionPreviewError('CLOSED', FRAME_BUFFER_CLOSED_MESSAGE);
      const width = options.width ?? layout.width;
      const height = options.height ?? layout.height;
      if (
        !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
        width > layout.width || height > layout.height
      ) {
        throw new SessionPreviewError(
          'FRAME_TOO_LARGE',
          frameBufferTooLargeMessage(width, height, layout.slotCapacity),
        );
      }
      const stride = width * 4;
      const byteLength = stride * height;
      if (byteLength > layout.slotCapacity) {
        throw new SessionPreviewError(
          'FRAME_TOO_LARGE',
          frameBufferTooLargeMessage(width, height, layout.slotCapacity),
        );
      }
      const source = ArrayBuffer.isView(pixels)
        ? new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength)
        : new Uint8Array(pixels);
      if (source.byteLength < byteLength) {
        throw new SessionPreviewError(
          'INVALID_ARGUMENT',
          `帧像素数据不够：需要 ${byteLength} 字节，实际 ${source.byteLength} 字节。`,
        );
      }
      const sequence = nextSequence;
      const slot = (sequence - 1) % FRAME_BUFFER_SLOT_COUNT;
      const slotHeader = frameBufferSlotHeaderOffset(slot);
      const dataOffset = frameBufferSlotDataOffset(layout, slot);
      view.setInt32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.sequence.offset, -1, true);
      view.setUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.width.offset, width, true);
      view.setUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.height.offset, height, true);
      view.setUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.stride.offset, stride, true);
      view.setUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.pixelFormat.offset, FRAME_BUFFER_PIXEL_FORMAT_BGRA, true);
      view.setUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.byteLength.offset, byteLength, true);
      view.setBigUint64(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.timestampUs.offset, BigInt(options.timestampUs ?? 0), true);
      view.setUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.flags.offset, 0, true);
      const target = new Uint8Array(view.buffer, view.byteOffset + dataOffset, byteLength);
      target.set(source.subarray(0, byteLength));
      view.setInt32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.sequence.offset, sequence, true);
      view.setUint32(FRAME_BUFFER_HEADER_FIELDS.latestSequence.offset, sequence, true);
      view.setBigUint64(
        FRAME_BUFFER_HEADER_FIELDS.latestTimestampUs.offset,
        BigInt(options.timestampUs ?? 0),
        true,
      );
      nextSequence = sequence + 1;
      return sequence;
    },
    close(): void {
      closed = true;
    },
  };
}

export function readFrameBufferFrame(
  backing: FrameBufferBacking,
  hooks?: FrameBufferReadHooks,
): FrameBufferFrame | null {
  const view = asDataView(backing);
  const header = validateFrameBufferHeader(view);
  const latest = header.latestSequence;
  if (latest === 0) return null;
  const slot = (latest - 1) % FRAME_BUFFER_SLOT_COUNT;
  const slotHeader = frameBufferSlotHeaderOffset(slot);
  const sequenceBefore = readSequence(view, slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.sequence.offset);
  hooks?.afterFirstSequenceRead?.(sequenceBefore);
  if (sequenceBefore < 1 || sequenceBefore !== latest) {
    throw new SessionPreviewError('TORN_READ', FRAME_BUFFER_TORN_READ_MESSAGE);
  }
  const width = view.getUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.width.offset, true);
  const height = view.getUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.height.offset, true);
  const stride = view.getUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.stride.offset, true);
  const pixelFormat = view.getUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.pixelFormat.offset, true);
  const byteLength = view.getUint32(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.byteLength.offset, true);
  const timestampUs = Number(
    view.getBigUint64(slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.timestampUs.offset, true),
  );
  if (
    width < 1 || height < 1 || width > header.width || height > header.height ||
    stride !== width * 4 || pixelFormat !== FRAME_BUFFER_PIXEL_FORMAT_BGRA ||
    byteLength !== stride * height || byteLength > header.slotCapacity
  ) {
    throw new SessionPreviewError('TORN_READ', FRAME_BUFFER_TORN_READ_MESSAGE);
  }
  const data = new Uint8Array(byteLength);
  data.set(
    new Uint8Array(view.buffer, view.byteOffset + frameBufferSlotDataOffsetForHeader(header, slot), byteLength),
  );
  const sequenceAfter = readSequence(view, slotHeader + FRAME_BUFFER_SLOT_HEADER_FIELDS.sequence.offset);
  const latestAfter = view.getUint32(FRAME_BUFFER_HEADER_FIELDS.latestSequence.offset, true);
  if (sequenceAfter !== sequenceBefore || latestAfter !== sequenceBefore) {
    throw new SessionPreviewError('TORN_READ', FRAME_BUFFER_TORN_READ_MESSAGE);
  }
  return {
    sequence: sequenceBefore,
    width,
    height,
    stride,
    pixelFormat,
    byteLength,
    timestampUs,
    data,
  };
}

function frameBufferSlotDataOffsetForHeader(header: FrameBufferHeader, slot: number): number {
  return FRAME_BUFFER_HEADER_SIZE + slot * header.slotCapacity;
}

export function createFrameBufferReader(backing: FrameBufferBacking): FrameBufferReader {
  const view = asDataView(backing);
  const header = validateFrameBufferHeader(view);
  const layout = frameBufferLayoutFromHeader(header);
  let closed = false;
  return {
    layout,
    readLatest(hooks?: FrameBufferReadHooks): FrameBufferFrame | null {
      if (closed) throw new SessionPreviewError('CLOSED', FRAME_BUFFER_CLOSED_MESSAGE);
      return readFrameBufferFrame(view, hooks);
    },
    close(): void {
      closed = true;
    },
  };
}

export interface FrameBufferCreateOptions {
  readonly fps?: FrameBufferFps;
  readonly writerPid?: number;
  readonly flags?: number;
}

export interface FrameBufferHandle {
  readonly buffer: ArrayBuffer;
  readonly layout: FrameBufferLayout;
  readonly header: FrameBufferHeader;
  readonly writer: FrameBufferWriter;
  readonly reader: FrameBufferReader;
  readonly closed: boolean;
  close(): void;
}

/** 进程内 ArrayBuffer 版句柄（测试用；不碰任何 Windows 命名对象）。 */
export function createFrameBuffer(
  width: number,
  height: number,
  options: FrameBufferCreateOptions = {},
): FrameBufferHandle {
  const layout = computeFrameBufferLayout(width, height);
  const buffer = new ArrayBuffer(layout.totalSize);
  initializeFrameBuffer(buffer, {
    width,
    height,
    fps: options.fps ?? FRAME_BUFFER_DEFAULT_FPS,
    writerPid: options.writerPid ?? 0,
    flags: options.flags ?? 0,
  });
  let closed = false;
  const writer = createFrameBufferWriter(buffer);
  const reader = createFrameBufferReader(buffer);
  const handle: FrameBufferHandle = {
    buffer,
    layout,
    get header(): FrameBufferHeader {
      return readFrameBufferHeader(buffer);
    },
    writer,
    reader,
    get closed(): boolean {
      return closed;
    },
    close(): void {
      if (closed) return;
      closed = true;
      writer.close();
      reader.close();
    },
  };
  return handle;
}

export function closeFrameBuffer(handle: FrameBufferHandle): void {
  handle.close();
}

// ---------------------------------------------------------------------------
// fps 限帧 / 预览控制器
// ---------------------------------------------------------------------------

export function validateSessionPreviewFps(value: unknown): SessionPreviewFps {
  if (value !== 0 && value !== 30 && value !== 60 && value !== 120) {
    throw new SessionPreviewError('INVALID_FPS', FRAME_BUFFER_INVALID_FPS_MESSAGE);
  }
  return value;
}

export function validateFrameBufferFps(value: unknown): FrameBufferFps {
  if (value !== 30 && value !== 60 && value !== 120) {
    throw new SessionPreviewError('INVALID_FPS', FRAME_BUFFER_INVALID_FPS_MESSAGE);
  }
  return value;
}

export function sessionPreviewFrameIntervalMs(fps: FrameBufferFps): number {
  validateFrameBufferFps(fps);
  return 1000 / fps;
}

export interface FrameRateLimiter {
  readonly fps: SessionPreviewFps;
  readonly intervalMs: number;
  /** 校验并判断此刻能否发帧；不消耗配额。 */
  peek(nowMs: number): boolean;
  /** 在 peek 为 true 后消耗本次配额并推进下一次允许时间。 */
  consume(nowMs: number): void;
  allow(nowMs: number): boolean;
  reset(): void;
}

/** 应用层限帧：第一次允许后，下一次允许的时间 = 当次 now + 1000 / fps。0 表示无预览，永远 false。 */
export function createFrameRateLimiter(fps: SessionPreviewFps): FrameRateLimiter {
  validateSessionPreviewFps(fps);
  const intervalMs = fps === 0 ? Number.POSITIVE_INFINITY : 1000 / fps;
  let nextAllowedAt = Number.NEGATIVE_INFINITY;
  function assertFiniteNow(nowMs: number): void {
    if (!Number.isFinite(nowMs)) {
      throw new SessionPreviewError('INVALID_ARGUMENT', '限帧时间必须是有限数字。');
    }
  }
  const limiter: FrameRateLimiter = {
    fps,
    intervalMs,
    peek(nowMs: number): boolean {
      if (fps === 0) return false;
      assertFiniteNow(nowMs);
      return nowMs >= nextAllowedAt;
    },
    consume(nowMs: number): void {
      if (fps === 0) return;
      assertFiniteNow(nowMs);
      nextAllowedAt = nowMs + intervalMs;
    },
    allow(nowMs: number): boolean {
      if (!limiter.peek(nowMs)) return false;
      limiter.consume(nowMs);
      return true;
    },
    reset(): void {
      nextAllowedAt = Number.NEGATIVE_INFINITY;
    },
  };
  return limiter;
}

export interface SessionPreviewControllerOptions {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly userSid: string;
  readonly fps?: FrameBufferFps;
  readonly backend: SessionPreviewBackend;
}

export interface SessionPreviewMapRequest {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly fps: FrameBufferFps;
  readonly userSid: string;
  readonly framesName: string;
  readonly eventName: string;
  readonly sddl: string;
  readonly totalSize: number;
  readonly layout: FrameBufferLayout;
}

export interface SessionPreviewMapping {
  readonly buffer: ArrayBufferLike;
  readonly byteLength: number;
  readonly ready?: Promise<void>;
  actualFramesName?: string;
  actualEventName?: string;
  actualNamespace?: 'Global' | 'Local';
  /**
   * 可选生命周期通知：后端在底层映射意外失效（如帧桥进程 ready 后中途退出）时同步回调。
   * 后端负责释放自身资源（之后 unmap 会按“不在活动列表中”拒绝）；控制器只收敛自身状态，不会回调 unmap。
   * 返回取消订阅函数。
   */
  onClosed?: (listener: () => void) => () => void;
}

export interface SessionPreviewBackend {
  map(request: SessionPreviewMapRequest): SessionPreviewMapping;
  unmap(mapping: SessionPreviewMapping): void;
  /** 返回 true 表示帧已写入桥或已排队（只保留最新帧）；false 表示当前无法发布。 */
  writePng?(mapping: SessionPreviewMapping, png: Uint8Array, timestampUs?: number): boolean;
  updateFps?(mapping: SessionPreviewMapping, fps: FrameBufferFps): void;
}

export interface SessionPreviewState {
  readonly enabled: boolean;
  readonly fps: SessionPreviewFps;
  readonly allocatedBytes: number;
  readonly generation: number;
  readonly framesName: string | null;
  readonly eventName: string | null;
}

export interface SessionPreviewStats {
  readonly allocations: number;
  readonly unmaps: number;
  readonly allocatedBytes: number;
  readonly generation: number;
  readonly enabled: boolean;
  readonly fps: SessionPreviewFps;
}

export interface SessionPreviewController {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly state: SessionPreviewState;
  getState(): SessionPreviewState;
  enable(fps?: FrameBufferFps): SessionPreviewState;
  disable(): void;
  setFps(fps: SessionPreviewFps): SessionPreviewState;
  shouldWrite(nowMs: number): boolean;
  publishPng?(png: Uint8Array, nowMs?: number): boolean;
  whenReady?(): Promise<void>;
  getStats(): SessionPreviewStats;
  close(): void;
}

export function createSessionPreviewController(
  options: SessionPreviewControllerOptions,
): SessionPreviewController {
  const id = validateFrameBufferId(options.id);
  const layout = computeFrameBufferLayout(options.width, options.height);
  const userSid = validateFrameBufferUserSid(options.userSid);
  const sddl = buildFrameBufferSddl(userSid);
  const names = buildFrameBufferNames(id);
  let preferredFps: FrameBufferFps = validateFrameBufferFps(options.fps ?? FRAME_BUFFER_DEFAULT_FPS);
  let mapping: SessionPreviewMapping | null = null;
  let generation = 0;
  let allocations = 0;
  let unmaps = 0;
  let closed = false;
  let limiter = createFrameRateLimiter(preferredFps);
  let unsubscribeClosed: (() => void) | null = null;

  function clearClosedSubscription(): void {
    const unsubscribe = unsubscribeClosed;
    unsubscribeClosed = null;
    if (unsubscribe !== null) {
      try { unsubscribe(); } catch { /* backend listener teardown must not break controller */ }
    }
  }

  const getState = (): SessionPreviewState => ({
    enabled: mapping !== null,
    fps: mapping === null ? 0 : preferredFps,
    allocatedBytes: mapping === null ? 0 : mapping.byteLength,
    generation,
    framesName: mapping === null ? null : (mapping.actualFramesName ?? names.framesName),
    eventName: mapping === null ? null : (mapping.actualEventName ?? names.eventName),
  });

  function enable(fps?: FrameBufferFps): SessionPreviewState {
    if (closed) throw new SessionPreviewError('CLOSED', FRAME_BUFFER_CLOSED_MESSAGE);
    if (fps !== undefined) {
      preferredFps = validateFrameBufferFps(fps);
      limiter = createFrameRateLimiter(preferredFps);
    }
    if (mapping !== null) {
      if (fps !== undefined) options.backend.updateFps?.(mapping, preferredFps);
      return getState();
    }
    const request: SessionPreviewMapRequest = {
      id,
      width: layout.width,
      height: layout.height,
      fps: preferredFps,
      userSid,
      framesName: names.framesName,
      eventName: names.eventName,
      sddl,
      totalSize: layout.totalSize,
      layout,
    };
    const created = options.backend.map(request);
    mapping = created;
    generation += 1;
    allocations += 1;
    limiter = createFrameRateLimiter(preferredFps);
    if (typeof created.onClosed === 'function') {
      let active = true;
      let unsubscribe: (() => void) | null = null;
      const stop = (): void => {
        active = false;
        const fn = unsubscribe;
        unsubscribe = null;
        if (fn !== null) {
          try { fn(); } catch { /* ignore */ }
        }
      };
      unsubscribe = created.onClosed(() => {
        if (!active) return;
        stop();
        if (mapping === created) {
          mapping = null;
          limiter = createFrameRateLimiter(preferredFps);
          unmaps += 1;
        }
      });
      if (active && mapping === created) {
        unsubscribeClosed = stop;
      } else {
        stop();
      }
    }
    return getState();
  }

  function disable(): void {
    if (mapping === null) {
      clearClosedSubscription();
      return;
    }
    const old = mapping;
    mapping = null;
    clearClosedSubscription();
    unmaps += 1;
    options.backend.unmap(old);
  }

  const controller: SessionPreviewController = {
    id,
    width: layout.width,
    height: layout.height,
    get state(): SessionPreviewState {
      return getState();
    },
    getState,
    enable,
    disable,
    setFps(fps: SessionPreviewFps): SessionPreviewState {
      if (closed) throw new SessionPreviewError('CLOSED', FRAME_BUFFER_CLOSED_MESSAGE);
      validateSessionPreviewFps(fps);
      if (fps === 0) {
        disable();
        return getState();
      }
      preferredFps = fps;
      limiter = createFrameRateLimiter(fps);
      if (mapping !== null) options.backend.updateFps?.(mapping, fps);
      return getState();
    },
    shouldWrite(nowMs: number): boolean {
      if (mapping === null) return false;
      return limiter.allow(nowMs);
    },
    publishPng(png: Uint8Array, nowMs = Date.now()): boolean {
      if (mapping === null) return false;
      // 先校验帧与时间戳，再决定是否消耗限帧配额；失败的发布不能吃掉配额。
      assertPngBytes(png);
      if (!limiter.peek(nowMs)) return false;
      const timestampUs = Math.max(0, Math.round(nowMs * 1000));
      assertPngTimestamp(timestampUs);
      const writePng = options.backend.writePng;
      if (writePng === undefined) return false;
      const written = writePng.call(options.backend, mapping, png, timestampUs);
      if (written !== true) return false;
      limiter.consume(nowMs);
      return true;
    },
    whenReady(): Promise<void> {
      return mapping?.ready ?? Promise.resolve();
    },
    getStats(): SessionPreviewStats {
      return {
        allocations,
        unmaps,
        allocatedBytes: mapping === null ? 0 : mapping.byteLength,
        generation,
        enabled: mapping !== null,
        fps: mapping === null ? 0 : preferredFps,
      };
    },
    close(): void {
      disable();
      closed = true;
    },
  };
  return controller;
}

/** 纯内存的 SessionPreviewBackend 桩/默认实现：供测试与无 PowerShell 的场景使用。 */
export function createInMemorySessionPreviewBackend(): SessionPreviewBackend {
  const active = new Set<SessionPreviewMapping>();
  return {
    map(request: SessionPreviewMapRequest): SessionPreviewMapping {
      const buffer = new ArrayBuffer(request.totalSize);
      initializeFrameBuffer(buffer, {
        width: request.width,
        height: request.height,
        fps: request.fps,
      });
      const mapping: SessionPreviewMapping = { buffer, byteLength: request.totalSize };
      active.add(mapping);
      return mapping;
    },
    unmap(mapping: SessionPreviewMapping): void {
      if (!active.delete(mapping)) {
        throw new SessionPreviewError('INVALID_ARGUMENT', '这个预览映射不在活动列表中，不能重复释放。');
      }
      new Uint8Array(mapping.buffer).fill(0);
    },
  };
}

export interface FrameBufferBridgeBackendOptions {
  readonly spawnProcess?: (args: string[]) => ChildProcess;
  readonly killDelayMs?: number;
  /**
   * 帧桥命名空间，默认 'Auto'：
   * - 'Global'：直接创建 Global\evocu_<id>_frames；Medium IL 无 SeCreateGlobalPrivilege 时报 Win32 5。
   * - 'Local'：只创建 Local\evocu_<id>_frames，仅当前会话可见。
   * - 'Auto'：先试 Global\，遇 Win32 5 回退 Local\；跨会话共享仍需提权侧创建 Global\。
   */
  readonly namespace?: 'Global' | 'Local' | 'Auto';
}

let cachedUserSidPromise: Promise<string> | null = null;

/** 返回系统自带 whoami.exe 的绝对路径，不依赖 PATH（避免 Git Bash 的 GNU whoami 不认 /user 参数）。 */
export function resolveSystemWhoamiPath(env: Readonly<Record<string, string | undefined>> = process.env): string {
  let root = '';
  for (const candidate of [env.SystemRoot, env.windir]) {
    const trimmed = (candidate ?? '').trim();
    if (trimmed !== '') {
      root = trimmed;
      break;
    }
  }
  return pathWin32.join(root === '' ? 'C:\\Windows' : root, 'System32', 'whoami.exe');
}

/** 解析当前 Windows 登录用户的 SID（进程内缓存一次）。非 Windows 或查询失败时抛错，绝不伪造 SID。 */
export function resolveCurrentUserSid(
  execWhoami?: () => Promise<string>,
): Promise<string> {
  if (execWhoami === undefined && cachedUserSidPromise !== null) return cachedUserSidPromise;
  const run = execWhoami ?? (() => new Promise<string>((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new SessionPreviewError('INVALID_SID', '非 Windows 环境无法解析当前用户 SID。'));
      return;
    }
    execFile(resolveSystemWhoamiPath(), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }, (error, stdout, stderr) => {
      if (error) {
        reject(new SessionPreviewError('INVALID_SID', '无法解析当前用户 SID：' + (stderr?.trim() || error.message)));
        return;
      }
      resolve(stdout);
    });
  }));
  const pending = run().then((output) => {
    const match = /\b(S-1-[0-9]+(?:-[0-9]+)+)\b/.exec(output);
    if (!match) throw new SessionPreviewError('INVALID_SID', FRAME_BUFFER_INVALID_SID_MESSAGE);
    return validateFrameBufferUserSid(match[1]);
  });
  if (execWhoami === undefined) {
    cachedUserSidPromise = pending.catch((error) => {
      cachedUserSidPromise = null;
      throw error;
    });
    return cachedUserSidPromise;
  }
  return pending;
}

/**
 * 真实 Windows 共享内存帧桥后端：map() 时才拉起 child-session-frame-bridge.ps1，unmap() 立即发 quit 并归还内存。
 * 桥进程 ready 后意外退出时，后端会清理挂起帧/定时器并从活动表移除映射，再通过 mapping.onClosed
 * 通知控制器收敛状态（enabled 不再虚报 true）；未 ready 就退出则 ready Promise 以“帧桥进程过早退出”拒绝。
 */
function assertPngBytes(png: Uint8Array): void {
  if (!(png instanceof Uint8Array)) {
    throw new SessionPreviewError('INVALID_ARGUMENT', 'PNG 帧必须是 Uint8Array。');
  }
}

function assertPngTimestamp(timestampUs: number): void {
  if (!Number.isSafeInteger(timestampUs) || timestampUs < 0) {
    throw new SessionPreviewError('INVALID_ARGUMENT', '帧时间戳必须是非负安全整数（微秒）。');
  }
}

/** 把 PNG 字节（只取 Uint8Array 有效区间，忽略底层 ArrayBuffer 多余字节）编码为 base64。 */
export function encodePngBase64(png: Uint8Array): string {
  assertPngBytes(png);
  return Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString('base64');
}

/** 序列化发给帧桥进程的 PNG 帧命令（pngBase64 + timestampUs 微秒）；flushPending 与 writePng 共用。 */
export function serializePngCommand(png: Uint8Array, timestampUs = 0): string {
  assertPngBytes(png);
  assertPngTimestamp(timestampUs);
  return JSON.stringify({ pngBase64: encodePngBase64(png), timestampUs });
}

export function createFrameBufferBridgeBackend(
  options: FrameBufferBridgeBackendOptions = {},
): SessionPreviewBackend {
  interface BridgeEntry {
    child: ChildProcess;
    ready: boolean;
    closed: boolean;
    latestPng: { data: Uint8Array; timestampUs: number } | null;
    pendingFps: FrameBufferFps | null;
    killTimer: ReturnType<typeof setTimeout> | null;
    closedListeners: Set<() => void>;
    closedNotified: boolean;
    backpressured: boolean;
    drainAttached: boolean;
  }
  const active = new Map<SessionPreviewMapping, BridgeEntry>();
  const spawnBridge = options.spawnProcess ?? ((args: string[]) => spawn('powershell.exe', args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }));
  const killDelayMs = options.killDelayMs ?? 1500;

  type WriteLineOutcome = 'written' | 'busy' | 'closed';

  function flushPending(entry: BridgeEntry): void {
    if (entry.closed || !entry.ready || entry.backpressured) return;
    if (entry.pendingFps !== null) {
      const fps = entry.pendingFps;
      const outcome = writeLine(entry, JSON.stringify({ fps }));
      if (outcome !== 'written') return;
      if (entry.pendingFps === fps) entry.pendingFps = null;
    }
    while (entry.latestPng !== null && !entry.backpressured) {
      const frame = entry.latestPng;
      if (writeLine(entry, serializePngCommand(frame.data, frame.timestampUs)) !== 'written') return;
      if (entry.latestPng === frame) entry.latestPng = null;
    }
  }

  /** 写一行给桥进程：遵守背压（返回 false 时等 drain 再 flushPending），桥关闭或流不可写时返回 'closed'。 */
  function writeLine(entry: BridgeEntry, line: string): WriteLineOutcome {
    if (entry.closed || !entry.ready) return 'closed';
    const stdin = entry.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return 'closed';
    if (entry.backpressured) return 'busy';
    try {
      const ok = stdin.write(line + '\n');
      if (!ok) {
        entry.backpressured = true;
        if (!entry.drainAttached) {
          entry.drainAttached = true;
          stdin.once('drain', () => {
            entry.drainAttached = false;
            entry.backpressured = false;
            flushPending(entry);
          });
        }
      }
      return 'written';
    } catch {
      return 'closed';
    }
  }

  function notifyClosed(entry: BridgeEntry): void {
    if (entry.closedNotified) return;
    entry.closedNotified = true;
    const listeners = [...entry.closedListeners];
    entry.closedListeners.clear();
    for (const listener of listeners) {
      try { listener(); } catch { /* listener errors must not break bridge teardown */ }
    }
  }


  return {
    map(request: SessionPreviewMapRequest): SessionPreviewMapping {
      const args = buildFrameBufferBridgeArgs({
        action: 'host',
        id: request.id,
        width: request.width,
        height: request.height,
        fps: request.fps,
        userSid: request.userSid,
        namespace: options.namespace ?? 'Auto',
      });
      const child = spawnBridge(args);
      child.stdin?.on('error', () => { /* pipe may already be closed during teardown */ });
      let resolveReady!: () => void;
      let rejectReady!: (error: Error) => void;
      let settledReady = false;
      const readyPromise = new Promise<void>((resolve, reject) => {
        resolveReady = () => { if (!settledReady) { settledReady = true; resolve(); } };
        rejectReady = (error) => { if (!settledReady) { settledReady = true; reject(error); } };
      });
      readyPromise.catch(() => { /* callers may inspect ready optionally */ });

      const entry: BridgeEntry = {
        child,
        ready: false,
        closed: false,
        latestPng: null,
        pendingFps: null,
        killTimer: null,
        closedListeners: new Set<() => void>(),
        closedNotified: false,
        backpressured: false,
        drainAttached: false,
      };
      const mapping: SessionPreviewMapping = {
        buffer: new ArrayBuffer(0),
        byteLength: request.totalSize,
        ready: readyPromise,
        onClosed(listener: () => void): () => void {
          if (entry.closed || entry.closedNotified) {
            queueMicrotask(() => {
              try { listener(); } catch { /* ignore */ }
            });
            return () => { /* already closed */ };
          }
          entry.closedListeners.add(listener);
          return () => { entry.closedListeners.delete(listener); };
        },
      };
      active.set(mapping, entry);

      let stdoutBuf = '';
      let stderrBuf = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        while (true) {
          const nl = stdoutBuf.indexOf('\n');
          if (nl < 0) break;
          const raw = stdoutBuf.slice(0, nl).trim();
          stdoutBuf = stdoutBuf.slice(nl + 1);
          if (!raw) continue;
          try {
            const msg = JSON.parse(raw) as { ok?: boolean; state?: string; framesName?: string; eventName?: string; namespace?: string };
            if (msg.ok === true && msg.state === 'ready' && !entry.closed) {
              if (typeof msg.framesName === 'string') mapping.actualFramesName = msg.framesName;
              if (typeof msg.eventName === 'string') mapping.actualEventName = msg.eventName;
              if (msg.namespace === 'Global' || msg.namespace === 'Local') mapping.actualNamespace = msg.namespace;
              entry.ready = true;
              resolveReady();
              flushPending(entry);
            }
          } catch { /* ignore non-json noise */ }
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderrBuf.length < 8192) stderrBuf += chunk;
      });
      const finalizeBridge = (code: number | null, error?: Error): void => {
        if (entry.killTimer !== null) { clearTimeout(entry.killTimer); entry.killTimer = null; }
        const alreadyClosed = entry.closed;
        entry.closed = true;
        entry.latestPng = null;
        entry.pendingFps = null;
        entry.backpressured = false;
        entry.drainAttached = false;
        if (!settledReady) {
          if (error !== undefined) {
            rejectReady(error);
          } else {
            const detail = stderrBuf.trim();
            rejectReady(new Error('帧桥进程过早退出（退出码 ' + String(code) + '）' + (detail ? '：' + detail : '。')));
          }
        }
        if (!alreadyClosed) {
          active.delete(mapping);
          notifyClosed(entry);
        }
      };
      child.on('error', (error) => {
        finalizeBridge(null, error);
      });
      child.on('exit', (code) => {
        finalizeBridge(code);
      });
      return mapping;
    },
    writePng(mapping: SessionPreviewMapping, png: Uint8Array, timestampUs = 0): boolean {
      const entry = active.get(mapping);
      if (!entry || entry.closed) return false;
      assertPngBytes(png);
      assertPngTimestamp(timestampUs);
      // 未就绪或桥写缓冲已满时只保留最新帧，旧帧直接丢弃（帧合并）。
      if (!entry.ready || entry.backpressured) {
        entry.latestPng = { data: png, timestampUs };
        return true;
      }
      const outcome = writeLine(entry, serializePngCommand(png, timestampUs));
      if (outcome === 'written') return true;
      if (outcome === 'busy') {
        entry.latestPng = { data: png, timestampUs };
        return true;
      }
      return false;
    },
    updateFps(mapping: SessionPreviewMapping, fps: FrameBufferFps): void {
      const entry = active.get(mapping);
      if (!entry || entry.closed) return;
      if (!entry.ready || entry.backpressured) {
        entry.pendingFps = fps;
        return;
      }
      if (writeLine(entry, JSON.stringify({ fps })) !== 'written') entry.pendingFps = fps;
    },
    unmap(mapping: SessionPreviewMapping): void {
      const entry = active.get(mapping);
      if (!entry) {
        throw new SessionPreviewError('INVALID_ARGUMENT', '这个预览映射不在活动列表中，不能重复释放。');
      }
      active.delete(mapping);
      entry.closed = true;
      entry.latestPng = null;
      entry.pendingFps = null;
      entry.backpressured = false;
      entry.drainAttached = false;
      entry.closedListeners.clear();
      try {
        if (entry.child.stdin && !entry.child.stdin.destroyed) {
          entry.child.stdin.end('quit\n');
        }
      } catch { /* ignore */ }
      if (entry.child.exitCode === null && !entry.child.killed) {
        entry.killTimer = setTimeout(() => {
          entry.killTimer = null;
          try { entry.child.kill(); } catch { /* already dead */ }
        }, killDelayMs);
        entry.killTimer.unref?.();
      }
    },
  };
}

export function describeDwmFrameIntervalHint(fps: FrameBufferFps): string {
  validateFrameBufferFps(fps);
  return `DWMFRAMEINTERVAL 是系统级设置，本模块不写注册表；预览限帧在应用层按 ${fps} fps（约 ${sessionPreviewFrameIntervalMs(fps).toFixed(2)} ms/帧）执行。`;
}

/**
 * 给 TS 侧调用 PowerShell 帧桥的参数（与 child-session-frame-bridge.ps1 的 param 块配套）。
 * namespace 为 'Auto'（默认）时桥先试 Global\，Medium IL 遇 Win32 5 自动回退 Local\；
 * 跨会话共享必须由提权侧创建 Global\ 对象。
 */
export function buildFrameBufferBridgeArgs(options: {
  readonly action: 'describe' | 'plan' | 'host';
  readonly id?: string;
  readonly width?: number;
  readonly height?: number;
  readonly fps?: FrameBufferFps;
  readonly userSid?: string;
  readonly namespace?: 'Global' | 'Local' | 'Auto';
}): string[] {
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SESSION_FRAME_BRIDGE_SCRIPT];
  args.push('-Action', options.action);
  if (options.id !== undefined) args.push('-Id', validateFrameBufferId(options.id));
  if (options.width !== undefined) args.push('-Width', String(options.width));
  if (options.height !== undefined) args.push('-Height', String(options.height));
  if (options.fps !== undefined) args.push('-Fps', String(validateFrameBufferFps(options.fps)));
  if (options.userSid !== undefined) args.push('-UserSid', validateFrameBufferUserSid(options.userSid));
  if (options.namespace !== undefined) args.push('-Namespace', options.namespace);
  return args;
}
