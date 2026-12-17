import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  VisualDiffError,
  applyVisualPatch,
  assertFrame,
  buildVisualDiff,
  cropFrame,
  dirtyRect,
  frameSha256,
  isDirtyRect,
  persistVisualDiff,
  reconstructVisualFrame,
  sha256Hex,
  verifyVisualDiff,
  visualFrameEqual,
  visualizeDiffManifest,
  type DirtyRect,
  type VisualDiffTimeline,
  type VisualFrame,
  type VisualKeyframe,
  type VisualPatch,
} from '../src/trace/visualDiff.ts';
import {
  DistillError,
  distillProcedure,
  distillTrace,
  type DistillOptions,
} from '../src/trace/distill.ts';
import { encodeTrace, type AuditRecord } from '../src/trace/codec.ts';
import { ProcedureError, parseProcedure } from '../src/procedures/format.ts';
import { runProcedure } from '../src/procedures/run.ts';
import type { DesktopInput } from '../src/desktop/desktop.ts';

const RGBA = 4;

function makeFrame(width: number, height: number, seed: number): VisualFrame {
  const data = new Uint8Array(width * height * RGBA);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 17 + seed * 31) % 256;
  return { width, height, data };
}

function cloneFrame(frame: VisualFrame): VisualFrame {
  return { width: frame.width, height: frame.height, data: new Uint8Array(frame.data) };
}

function paint(frame: VisualFrame, x: number, y: number, r: number, g: number, b: number, a = 255): void {
  const at = (y * frame.width + x) * RGBA;
  frame.data[at] = r; frame.data[at + 1] = g; frame.data[at + 2] = b; frame.data[at + 3] = a;
}

function messageOf(fn: () => unknown): string {
  try { fn(); } catch (error) {
    assert.ok(error instanceof Error, '应当抛出 Error');
    return error.message;
  }
  return assert.fail('应当抛出错误，但没有抛出');
}

test('keyframes plus dirty-rect patches rebuild every step losslessly, and their bytes go to the CAS', async t => {
  const f0 = makeFrame(5, 4, 1);
  const f1 = cloneFrame(f0); paint(f1, 1, 1, 10, 20, 30); paint(f1, 3, 2, 40, 50, 60);
  const f2 = makeFrame(5, 4, 2);
  const f3 = cloneFrame(f2);
  const f4 = makeFrame(5, 4, 3);
  const f5 = cloneFrame(f4); paint(f5, 0, 0, 200, 1, 2); paint(f5, 4, 3, 3, 4, 200);
  const f6 = makeFrame(5, 4, 4);
  const frames = [f0, f1, f2, f3, f4, f5, f6];
  const timeline = buildVisualDiff(frames, { keyframeInterval: 2 });
  assert.equal(timeline.version, 1);
  assert.equal(timeline.width, 5); assert.equal(timeline.height, 4); assert.equal(timeline.keyframeInterval, 2);
  assert.deepEqual(timeline.entries.map(entry => entry.kind), ['keyframe', 'patch', 'keyframe', 'patch', 'keyframe', 'patch', 'keyframe']);
  assert.equal(timeline.entries.length, 7);
  assert.equal(dirtyRect(f0, f0), null, '完全没变的画面没有脏矩形');
  assert.deepEqual(dirtyRect(f0, f1), { x: 1, y: 1, w: 3, h: 2 });
  const p1 = timeline.entries[1] as VisualPatch;
  assert.equal(p1.step, 1); assert.equal(p1.keyframeStep, 0); assert.equal(p1.fromStep, 0);
  assert.deepEqual(p1.rect, { x: 1, y: 1, w: 3, h: 2 });
  assert.equal(p1.data.length, 3 * 2 * RGBA);
  assert.deepEqual(p1.data, cropFrame(f1, p1.rect!), '补丁只带脏矩形里的 RGBA 字节');
  assert.equal(p1.sha256, sha256Hex(p1.data));
  assert.equal(p1.fromSha256, sha256Hex(f0.data));
  assert.equal(p1.frameSha256, sha256Hex(f1.data));
  const p3 = timeline.entries[3] as VisualPatch;
  assert.equal(p3.rect, null, '像素完全一样时补丁为空');
  assert.equal(p3.data.length, 0); assert.equal(p3.sha256, sha256Hex(new Uint8Array(0)));
  const p5 = timeline.entries[5] as VisualPatch;
  assert.deepEqual(p5.rect, { x: 0, y: 0, w: 5, h: 4 }, '四角都变时脏矩形是整帧');
  assert.equal(p5.data.length, 5 * 4 * RGBA);
  for (let step = 0; step < frames.length; step += 1) {
    const rebuilt = reconstructVisualFrame(timeline, step);
    assert.equal(visualFrameEqual(rebuilt, frames[step]!), true, `第 ${step} 步像素完全相等`);
    assert.deepEqual(rebuilt.data, frames[step]!.data);
    assert.equal(frameSha256(rebuilt), frameSha256(frames[step]!));
    assert.equal(frameSha256(rebuilt), timeline.frameSha256[step]);
  }
  assert.equal(verifyVisualDiff(timeline, frames), true);

  const dir = mkdtempSync(join(tmpdir(), 'trace-visualdiff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stored = persistVisualDiff(timeline, dir);
  assert.deepEqual(stored.map(blob => blob.step), [0, 1, 2, 4, 5, 6], '空补丁不写 blob');
  for (const blob of stored) {
    const entry = timeline.entries[blob.step]!;
    assert.equal(blob.id, blob.sha256.slice(0, 16));
    assert.equal(blob.shotRef, `shots/blobs/${blob.id}.rgba`);
    assert.equal(blob.sha256, entry.sha256);
    assert.equal(entry.shotRef, blob.shotRef);
    assert.equal(blob.created, true);
    const path = join(dir, blob.shotRef);
    assert.equal(existsSync(path), true, `${blob.shotRef} 已写入临时审计目录`);
    assert.equal(sha256Hex(readFileSync(path)), blob.sha256, 'CAS 文件字节的 sha256 与条目一致');
  }
  assert.equal((timeline.entries[3] as VisualPatch).shotRef, undefined);
  const again = persistVisualDiff(timeline, dir);
  assert.deepEqual(again.map(blob => blob.created), [false, false, false, false, false, false], '同样的字节第二次存命中同一 CAS');
  assert.deepEqual(again.map(blob => blob.shotRef), stored.map(blob => blob.shotRef));
  const manifest = visualizeDiffManifest(timeline);
  assert.equal(manifest.entries.length, 7);
  assert.equal(manifest.entries[1]?.shotRef?.startsWith('shots/blobs/'), true);
  assert.equal(JSON.stringify(manifest).includes('"data"'), false, '清单只有哈希与引用，不带像素');
  assert.deepEqual(manifest.entries[3]?.rect, null);
});

test('visualDiff validates frames, rects, steps and timeline declarations with exact errors', () => {
  assert.equal(messageOf(() => assertFrame({ width: 0, height: 1, data: new Uint8Array(0) })), 'frame.width：必须是正整数');
  assert.equal(messageOf(() => assertFrame({ width: 2, height: 2, data: new Uint8Array(15) })), 'frame.data：长度应是 16（width*height*4），实际 15');
  assert.equal(isDirtyRect({ x: -1, y: 0, w: 1, h: 1 }, 2, 2), false);
  assert.equal(isDirtyRect({ x: 1, y: 1, w: 2, h: 1 }, 2, 2), false);
  assert.equal(isDirtyRect({ x: 0, y: 0, w: 2, h: 2 }, 2, 2), true);
  const base = makeFrame(3, 2, 1);
  assert.equal(messageOf(() => dirtyRect(base, makeFrame(3, 3, 2))), '两张帧尺寸不同，不能做差分');
  assert.equal(messageOf(() => cropFrame(base, { x: 2, y: 0, w: 2, h: 1 })), 'rect：脏矩形超出 3x2 的画面');
  assert.equal(messageOf(() => buildVisualDiff([])), '视觉帧序列为空：至少要有一帧');
  assert.equal(messageOf(() => buildVisualDiff([base], { keyframeInterval: 0 })), 'keyframeInterval 必须是大于 0 的整数');
  assert.equal(messageOf(() => buildVisualDiff([base, makeFrame(3, 3, 2)])), 'frames[1]：尺寸和第一帧不同（3x3，应 3x2）');
  const next = cloneFrame(base); paint(next, 1, 0, 9, 8, 7, 6); paint(next, 2, 0, 5, 4, 3, 2);
  const timeline = buildVisualDiff([base, next], { keyframeInterval: 10 });
  assert.equal(messageOf(() => reconstructVisualFrame(timeline, 2)), '没有第 2 步画面（共 2 步）');
  assert.equal(messageOf(() => reconstructVisualFrame(timeline, -1)), '没有第 -1 步画面（共 2 步）');
  assert.equal(messageOf(() => verifyVisualDiff(timeline, [base])), '时间线有 2 步，原始帧有 1 步，数量不一致');
  assert.equal(messageOf(() => verifyVisualDiff(timeline, [base, makeFrame(3, 2, 8)])), '第 1 步原始帧的 sha256 与时间线声明不符');
  assert.equal(messageOf(() => persistVisualDiff(timeline, '')), 'auditRoot 不能为空');
  const wrongDeclared = { ...timeline, frameSha256: [...timeline.frameSha256] };
  wrongDeclared.frameSha256[1] = '0'.repeat(64);
  assert.equal(messageOf(() => reconstructVisualFrame(wrongDeclared, 1)), '第 1 步复原画面的 sha256 与时间线声明不符');
  assert.throws(() => assertFrame({ width: 2, height: 2, data: new Uint8Array(15) }), VisualDiffError);
});

test('a damaged keyframe or dirty-rect patch is refused instead of returning a wrong picture', () => {
  const base = makeFrame(3, 2, 1);
  const next = cloneFrame(base); paint(next, 1, 0, 9, 8, 7, 6); paint(next, 2, 0, 5, 4, 3, 2);
  const timeline = buildVisualDiff([base, next], { keyframeInterval: 10 });
  const patch = timeline.entries[1] as VisualPatch;
  assert.deepEqual(patch.rect, { x: 1, y: 0, w: 2, h: 1 });
  assert.equal(patch.data.length, 8);
  assert.equal(visualFrameEqual(applyVisualPatch(base, patch), next), true);

  const other = makeFrame(3, 2, 99);
  assert.equal(messageOf(() => applyVisualPatch(other, patch)), `第 1 步补丁的基线 sha256 对不上：期望 ${patch.fromSha256}，实际 ${sha256Hex(other.data)}`);
  const tampered = new Uint8Array(patch.data); tampered[0] ^= 0xff;
  assert.equal(messageOf(() => applyVisualPatch(base, { ...patch, data: tampered })), '第 1 步补丁内容的 sha256 对不上（补丁已损坏）');
  const shortData = new Uint8Array(4);
  assert.equal(messageOf(() => applyVisualPatch(base, { ...patch, data: shortData, sha256: sha256Hex(shortData) })), '第 1 步补丁的像素长度对不上：应是 8，实际 4');
  const badRect: DirtyRect = { x: 2, y: 0, w: 2, h: 1 };
  const zeros8 = new Uint8Array(8);
  assert.equal(messageOf(() => applyVisualPatch(base, { ...patch, rect: badRect, data: zeros8, sha256: sha256Hex(zeros8) })), '第 1 步补丁的脏矩形：脏矩形超出 3x2 的画面');
  const wrongFrame = '0'.repeat(64);
  assert.equal(messageOf(() => applyVisualPatch(base, { ...patch, frameSha256: wrongFrame })), `第 1 步补丁叠加后的画面 sha256 对不上：期望 ${wrongFrame}，实际 ${sha256Hex(next.data)}`);
  const emptyTimeline = buildVisualDiff([base, cloneFrame(base)], { keyframeInterval: 10 });
  const emptyPatch = emptyTimeline.entries[1] as VisualPatch;
  const four = new Uint8Array(4);
  assert.equal(messageOf(() => applyVisualPatch(base, { ...emptyPatch, data: four, sha256: sha256Hex(four) })), '第 1 步空补丁不应带像素');

  const corruptPatchTimeline = structuredClone(timeline);
  (corruptPatchTimeline.entries[1] as VisualPatch).data[0] ^= 0xff;
  assert.equal(messageOf(() => reconstructVisualFrame(corruptPatchTimeline, 1)), '第 1 步补丁内容的 sha256 对不上（补丁已损坏）');
  const corruptKeyTimeline = structuredClone(timeline);
  (corruptKeyTimeline.entries[0] as VisualKeyframe).data[0] ^= 0xff;
  assert.equal(messageOf(() => reconstructVisualFrame(corruptKeyTimeline, 1)), '第 0 步关键帧的 sha256 对不上（关键帧已损坏）');
  const noKey: VisualDiffTimeline = structuredClone(timeline);
  (noKey.entries[0] as unknown as { kind: string }).kind = 'patch';
  assert.equal(messageOf(() => reconstructVisualFrame(noKey, 1)), '第 1 步之前没有关键帧，无法复原');
  assert.throws(() => reconstructVisualFrame(corruptPatchTimeline, 1), VisualDiffError);
});

const BASE_AT = '2026-12-16T20:00:00.000+08:00';
const BASE_RECORD: AuditRecord = {
  at: BASE_AT, session: 'sess-1', turn: 1, tool: 'desktop', action: 'click', app: '', exe: 'Weixin.exe', title: '微信',
  x: null, y: null, x2: null, y2: null, double: false, right: false, key: '', modifiers: [], text: '', direction: '',
  seconds: 0, ok: true, result: 'ok', reason: '', shot: '',
};
const rec = (over: Partial<AuditRecord>): AuditRecord => ({ ...BASE_RECORD, ...over });
const goodRecords: AuditRecord[] = [
  rec({ action: 'open', app: '微信' }),
  rec({ action: 'click', x: 39, y: 470 }),
  rec({ action: 'click', x: 100, y: 200, double: true, right: true }),
  rec({ action: 'drag', x: 10, y: 20, x2: 30, y2: 40, right: true }),
  rec({ action: 'type', x: 300, y: 150, text: '你好' }),
  rec({ action: 'press', key: 'ctrl+a' }),
  rec({ action: 'scroll', x: 400, y: 500, direction: 'down' }),
  rec({ action: 'scroll', direction: 'up' }),
  rec({ action: 'wait', seconds: 0.01 }),
];
const GOOD_OPTIONS: DistillOptions = {
  name: '发朋友圈-草稿', category: 'wechat', description: '从轨迹蒸馏的草稿', params: {}, where: 'session',
  window: { exe: 'Weixin.exe', title: '微信' },
};

test('a successful desktop trace distills into a valid session procedure that replays', async () => {
  const proc = distillProcedure(goodRecords, GOOD_OPTIONS);
  assert.equal(proc.name, '发朋友圈-草稿');
  assert.equal(proc.category, 'wechat');
  assert.equal(proc.description, '从轨迹蒸馏的草稿');
  assert.equal(proc.where, 'session');
  assert.deepEqual(proc.params, {});
  assert.deepEqual(proc.window, { exe: 'Weixin.exe', title: '微信' });
  assert.deepEqual(proc.steps, [
    { open: '微信' },
    { click: { x: 39, y: 470 }, outward: true },
    { click: { x: 100, y: 200, double: true, right: true }, outward: true },
    { drag: { x: 10, y: 20, x2: 30, y2: 40, right: true }, outward: true },
    { type: { text: '你好', x: 300, y: 150 }, outward: true },
    { press: 'ctrl+a', outward: true },
    { scroll: { direction: 'down', x: 400, y: 500 } },
    { scroll: { direction: 'up' } },
    { wait: { seconds: 0.01 } },
  ]);
  assert.deepEqual(parseProcedure(proc), proc, '蒸馏结果能原样通过现有 procedure 格式校验');
  assert.deepEqual(parseProcedure(JSON.parse(JSON.stringify(proc))), proc, '蒸馏结果是可以保存的 JSON');
  const done: DesktopInput[] = [];
  const result = await runProcedure(proc, {}, { act: async input => { done.push(input); return { text: 'ok' }; } });
  assert.deepEqual(result, { ok: true, rows: [], values: {} });
  assert.deepEqual(done, [
    { action: 'shot' },
    { action: 'open', app: '微信' },
    { action: 'click', x: 39, y: 470 },
    { action: 'click', x: 100, y: 200, double: true, right: true },
    { action: 'drag', x: 10, y: 20, x2: 30, y2: 40, right: true },
    { action: 'type', text: '你好', x: 300, y: 150 },
    { action: 'press', key: 'ctrl+a' },
    { action: 'scroll', direction: 'down', x: 400, y: 500 },
    { action: 'scroll', direction: 'up' },
  ]);
  const trace = encodeTrace(goodRecords, { redact: null });
  assert.deepEqual(distillTrace(trace, GOOD_OPTIONS), proc, '从紧凑轨迹文本蒸馏得到同一个草稿');
  const defaults = distillProcedure([rec({ action: 'press', key: 'a' })]);
  assert.equal(defaults.name, 'traced-operation');
  assert.equal(defaults.category, '未分类');
  assert.equal(defaults.where, 'desktop');
  assert.equal(defaults.description, '从 1 步走通的轨迹蒸馏的桌面操作草稿。');
});

test('distillation filters by session and tool, and rejects incomplete or unsupported traces with exact messages', () => {
  const mixed = [
    rec({ session: 's1', action: 'open', app: '微信' }),
    rec({ session: 's2', action: 'click', x: 1, y: 2, ok: false }),
    rec({ session: 's1', tool: 'page_click', action: 'click', x: 1, y: 2 }),
  ];
  const filtered = distillProcedure(mixed, { session: 's1', tool: 'desktop' });
  assert.deepEqual(filtered.steps, [{ open: '微信' }]);
  assert.equal(messageOf(() => distillProcedure(mixed, { session: 'nope' })), '轨迹里没有可蒸馏的桌面动作');
  assert.equal(messageOf(() => distillProcedure(mixed, { session: 's1' })), '轨迹里有非桌面工具的动作：第 2 条「page_click」');
  assert.equal(messageOf(() => distillProcedure([])), '轨迹里没有可蒸馏的桌面动作');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'click', x: 1, y: 2, ok: false })])), '轨迹里有失败的动作：第 1 条 click（只能从全部走通的轨迹蒸馏）');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'uia' })])), '轨迹里有不能写成 procedure 的动作：第 1 条 uia（只支持 open、click、drag、type、press、scroll、wait）');
  assert.equal(messageOf(() => distillProcedure([rec({ action: '' })])), '轨迹第 1 条没有记录动作名');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'open', app: '   ' })])), '轨迹第 1 条 open 没有记录打开的程序');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'click' })])), '轨迹第 1 条 click 缺少坐标');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'click', x: 1, y: null })])), '轨迹第 1 条 click 的坐标不完整');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'drag', x: 1, y: 2 })])), '轨迹第 1 条 drag 缺少终点坐标');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'drag' })])), '轨迹第 1 条 drag 缺少坐标');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'type', text: '' })])), '轨迹第 1 条 type 没有记录输入内容');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'type', text: '‹已隐去 2 字›' })])), '轨迹第 1 条 type 的输入内容已隐去，无法还原成 procedure');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'type', text: 'hi', x: 1, y: null })])), '轨迹第 1 条 type 的坐标不完整');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'press', key: '' })])), '轨迹第 1 条 press 没有记录按键');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'scroll', direction: 'sideways' })])), '轨迹第 1 条 scroll 没有记录滚动方向');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'scroll', direction: 'down', x: 1, y: null })])), '轨迹第 1 条 scroll 的坐标不完整');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'wait', seconds: 0 })])), '轨迹第 1 条 wait 的秒数不合法');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'wait', seconds: 61 })])), '轨迹第 1 条 wait 的秒数不合法');
  assert.equal(messageOf(() => distillProcedure([rec({ action: 'click', x: 4001, y: 2 })])), 'steps[0].click.x：应该是截图上的像素（0 到 4000 的数）');
  const tooMany = Array.from({ length: 41 }, () => rec({ action: 'press', key: 'a' }));
  assert.equal(messageOf(() => distillProcedure(tooMany)), 'steps：要有 1 到 40 步');
  assert.throws(() => distillProcedure([]), DistillError);
  assert.throws(() => distillProcedure(tooMany), ProcedureError);
  const redactedTrace = encodeTrace(goodRecords);
  assert.equal(messageOf(() => distillTrace(redactedTrace)), '轨迹第 5 条 type 的输入内容已隐去，无法还原成 procedure');
});
