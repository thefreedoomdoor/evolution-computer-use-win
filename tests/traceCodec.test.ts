import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import {
  TRACE_VERSION,
  TraceCodecError,
  auditRecordToLine,
  auditRecordsToJsonl,
  concealTraceResult,
  concealTraceText,
  countTraceSteps,
  createTraceEncoder,
  decodeTrace,
  defaultRedactAuditRecord,
  encodeTrace,
} from '../src/trace/codec.ts';
import type { AuditRecord, DecodeTraceOptions } from '../src/trace/codec.ts';
import {
  VisualBlobError,
  gcVisualBlobs,
  listVisualBlobs,
  normalizeVisualExt,
  storeVisualBlob,
} from '../src/trace/cas.ts';
import {
  ARCHIVE_BYTES_LIMIT,
  ARCHIVE_STEPS_LIMIT,
  TraceArchiveError,
  archiveDueSegments,
  archiveTraceSegment,
  localDayKey,
  needsArchive,
  readTraceFile,
  shouldArchiveSegment,
} from '../src/trace/archive.ts';
import * as traceApi from '../src/trace/index.ts';

const BASE_MS = Date.parse('2026-11-24T13:02:11.482+08:00');

function pad(value: number, width: number = 2): string {
  return String(value).padStart(width, '0');
}

function stampAt(ms: number, offsetMin: number = 480): string {
  const d = new Date(ms + offsetMin * 60000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  return String(d.getUTCFullYear()).padStart(4, '0') + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate())
    + 'T' + pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + '.'
    + pad(d.getUTCMilliseconds(), 3) + sign + pad(Math.floor(abs / 60)) + ':' + pad(abs % 60);
}

function baseRecord(over: Partial<AuditRecord> = {}): AuditRecord {
  return {
    at: '2026-11-24T13:02:11.482+08:00',
    session: '', turn: 0, tool: '', action: 'click', app: '', exe: '', title: '',
    x: null, y: null, x2: null, y2: null, double: false, right: false,
    key: '', modifiers: [], text: '', direction: '', seconds: 0,
    ok: true, result: '', reason: '', shot: '',
    ...over,
  };
}

function buildDiverseRecords(): AuditRecord[] {
  const tools = ['desktop', 'desktop', 'desktop', 'desktop', 'desktop', 'desktop', 'page_read', 'page_eval', 'inbox_read', 'desktop'];
  const actions = ['click', 'drag', 'key', 'type', 'scroll', 'wait', 'read', 'eval', 'read', 'clipboard'];
  const records: AuditRecord[] = [];
  let ms = BASE_MS;
  for (let i = 0; i < 100; i += 1) {
    ms += (i % 7) * 13 + 5;
    const cat = i % 10;
    const rec = baseRecord({
      at: stampAt(ms),
      session: 'sess-' + (i % 3),
      turn: Math.floor(i / 20),
      tool: tools[cat],
      action: actions[cat],
      app: i % 2 === 0 ? 'notepad' : 'chrome',
      exe: i % 2 === 0 ? 'notepad.exe' : 'chrome.exe',
      title: '窗口 ' + (i % 5),
      ok: i % 17 !== 0,
    });
    if (cat === 0) {
      rec.x = 100 + i; rec.y = 200 + i;
      rec.double = i % 20 === 0; rec.right = i % 3 === 0;
    } else if (cat === 1) {
      rec.x = 10; rec.y = 20; rec.x2 = 30 + i; rec.y2 = 40 + i; rec.direction = 'down';
    } else if (cat === 2) {
      rec.key = 'Ctrl+S'; rec.modifiers = [17, 83];
    } else if (cat === 3) {
      rec.text = '输入：你好 🙂 line-' + i; rec.direction = 'forward';
    } else if (cat === 4) {
      rec.direction = 'down'; rec.seconds = 0.5;
    } else if (cat === 5) {
      rec.seconds = [0.001, 1.5, 2.25, 0.333][i % 4];
    } else if (cat === 6) {
      rec.result = '页面正文 ' + i + ' 行\n第二行';
    } else if (cat === 7) {
      rec.result = '页面求值结果 ' + i;
    } else if (cat === 8) {
      rec.result = '信箱摘要 ' + i;
    } else {
      rec.result = '剪贴板内容 ' + i;
    }
    if (i % 17 === 0) rec.reason = '未找到目标窗口';
    if (i % 4 === 0) rec.shot = 'shots/blobs/0123456789abcdef.png';
    if (i % 11 === 0) rec.x = -7;
    records.push(rec);
  }
  return records;
}

function assertSameRecord(actual: AuditRecord, expected: AuditRecord): void {
  for (const key of Object.keys(expected) as Array<keyof AuditRecord>) {
    assert.deepEqual(actual[key], expected[key], '字段 ' + String(key) + ' 不一致');
  }
  assert.deepEqual(actual, expected);
}

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'evocu-trace-test-'));
}

function cleanup(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

function codecError(expected: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof TraceCodecError && error.message === expected;
}

function archiveError(expected: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof TraceArchiveError && error.message === expected;
}

// ---------------------------------------------------------------------------
// codec：100 条多样动作双向无损
// ---------------------------------------------------------------------------

test('codec: 100 条多样动作 encode -> decode 逐字段 deepEqual', () => {
  const records = buildDiverseRecords();
  assert.equal(records.length, 100);
  const text = encodeTrace(records, { redact: null });
  const decoded = decodeTrace(text);
  assert.equal(decoded.length, 100);
  for (let i = 0; i < records.length; i += 1) assertSameRecord(decoded[i], records[i]);
  const frames = text.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(frames[0][0], 'h');
  assert.equal(frames[0][1], TRACE_VERSION);
  assert.equal(frames.filter(frame => frame[0] === 'a').length, 100);
  assert.equal(countTraceSteps(text), 100);
});

test('codec: 相同上下文只写一次 c 帧，重复上下文仍逐条复原', () => {
  const context = { session: 'same', turn: 1, tool: 'desktop', app: 'notepad', exe: 'notepad.exe', title: '记事本' };
  const records = [0, 1, 2].map(index => baseRecord({ ...context, at: stampAt(BASE_MS + index * 1000), x: index, y: index }));
  const text = encodeTrace(records, { redact: null });
  const frames = text.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(frames.filter(frame => frame[0] === 'c').length, 1);
  assert.equal(frames[1][0], 'c');
  assert.deepEqual(frames[1][2], { session: 'same', turn: 1, tool: 'desktop', app: 'notepad', exe: 'notepad.exe', title: '记事本' });
  assert.equal(decodeTrace(text).length, 3);
});

test('codec: 全默认动作帧省略尾部（ok=false 时只剩 ["a",0,1,"click"]）', () => {
  const record = baseRecord({ action: 'click', ok: false });
  const text = encodeTrace([record], { redact: null });
  const frames = text.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames[frames.length - 1], ['a', 0, 1, 'click']);
  assertSameRecord(decodeTrace(text)[0], record);
});

test('codec: 典型 click 动作帧足够小（<60 字节）', () => {
  const record = baseRecord({ action: 'click', x: 412, y: 238, tool: 'desktop' });
  const text = encodeTrace([record], { redact: null });
  const lines = text.trimEnd().split('\n');
  const actionLine = lines[lines.length - 1];
  assert.ok(actionLine.length < 60, 'action frame too big: ' + actionLine.length);
  assertSameRecord(decodeTrace(text)[0], record);
});

test('codec: 时区偏移变化写 z 帧，at 原样复原', () => {
  const first = baseRecord({ at: '2026-11-24T13:02:11.482+08:00' });
  const second = baseRecord({ at: stampAt(BASE_MS + 5000, -300) });
  const text = encodeTrace([first, second], { redact: null });
  assert.ok(text.includes('["z","-05:00"]'));
  const decoded = decodeTrace(text);
  assert.equal(decoded[0].at, first.at);
  assert.equal(decoded[1].at, second.at);
});

test('codec: options.t0 作为段头基线，第一条 dt 相对 t0', () => {
  const t0 = '2026-11-24T13:02:11.482+08:00';
  const rec = baseRecord({ at: '2026-11-24T13:02:12.482+08:00' });
  const encoder = createTraceEncoder({ t0, redact: null });
  const text = encoder.encode(rec);
  assert.equal(encoder.t0, t0);
  assert.deepEqual(JSON.parse(text.split('\n')[0]), ['h', 1, t0]);
  assert.equal(encoder.count, 1);
  assert.equal(decodeTrace(text)[0].at, rec.at);
});

test('codec: 非法时间戳、非法字段在编码期被 TraceCodecError 拒绝', () => {
  assert.throws(() => createTraceEncoder({ t0: 'bad' }), codecError('时间戳不是本地 ISO 格式：bad'));
  assert.throws(() => createTraceEncoder({ redact: null }).encode(baseRecord({ at: 'bad' })), codecError('时间戳不是本地 ISO 格式：bad'));
  assert.throws(() => createTraceEncoder({ redact: null }).encode(baseRecord({ x: '1' as unknown as number })), codecError('AuditRecord.x 必须是数字或 null'));
  assert.throws(() => createTraceEncoder({ redact: null }).encode(baseRecord({ modifiers: 'nope' as unknown as number[] })), codecError('AuditRecord.modifiers 必须是数字数组'));
});

test('codec: 缺段头与坏 JSON 默认抛 TraceCodecError 并带行号', () => {
  assert.throws(() => decodeTrace('["a",0,1,"click"]\n'), codecError('轨迹解码失败（第 1 行）：缺少段头'));
  assert.throws(() => decodeTrace('["h",1,"2026-11-24T13:02:11.482+08:00"]\nnot json\n'), codecError('轨迹解码失败（第 2 行）：不是有效 JSON'));
});

test('codec: 坏 dt / 未定义 cid 等帧级错误被精确拒绝', () => {
  const text = encodeTrace([baseRecord()], { redact: null });
  const lines = text.trimEnd().split('\n');
  const frame = JSON.parse(lines[lines.length - 1]);
  frame[1] = 1.5;
  const bad = lines.slice(0, -1).concat([JSON.stringify(frame)]).join('\n') + '\n';
  assert.throws(() => decodeTrace(bad), codecError('轨迹解码失败（第 3 行）：dt 必须是整数'));
  assert.throws(() => decodeTrace('["h",1,"2026-11-24T13:02:11.482+08:00"]\n["a",0,99,"click"]\n'), codecError('轨迹解码失败（第 2 行）：引用了未定义的上下文 99'));
});

test('codec: onBadLine=stop/skip 可容错保留坏行之前的历史记录', () => {
  const records = [0, 1, 2].map(index => baseRecord({ session: 's', at: stampAt(BASE_MS + index * 1000), x: index, y: index }));
  const lines = encodeTrace(records, { redact: null }).trimEnd().split('\n');
  const damaged = lines.slice(0, 3).concat(['{"broken"']).concat(lines.slice(3)).join('\n') + '\n';
  assert.equal(decodeTrace(damaged, { onBadLine: 'stop' as DecodeTraceOptions['onBadLine'] }).length, 1);
  assert.deepEqual(decodeTrace(damaged, { onBadLine: 'stop' })[0], records[0]);
  const skipped = decodeTrace(damaged, { onBadLine: 'skip' });
  assert.equal(skipped.length, 3);
  assert.deepEqual(skipped[0], records[0]);
  assert.deepEqual(skipped[2], records[2]);
});

test('codec: 崩溃留下的最后半行在 onBadLine=stop 时不丢已完成的记录', () => {
  const records = [0, 1, 2].map(index => baseRecord({ at: stampAt(BASE_MS + index * 1000), x: index }));
  const text = encodeTrace(records, { redact: null }) + '{"truncated":';
  assert.equal(decodeTrace(text, { onBadLine: 'stop' }).length, 3);
});

test('codec: 默认隐私脱敏：text 变字数标记、page_read 结果变内容标记且幂等', () => {
  const secret = 'hunter2 机密 token';
  const rec = baseRecord({ at: stampAt(BASE_MS), text: secret, tool: 'desktop', action: 'type' });
  const text = encodeTrace([rec]);
  assert.ok(!text.includes('hunter2'));
  assert.equal(decodeTrace(text)[0].text, '‹已隐去 16 字›');
  const page = baseRecord({ at: stampAt(BASE_MS + 1), tool: 'page_read', action: 'read', result: '秘密' });
  assert.equal(decodeTrace(encodeTrace([page]))[0].result, '‹内容已隐去 2 字，不入审计›');
  const clip = baseRecord({ at: stampAt(BASE_MS + 2), tool: 'desktop', action: 'clipboard', result: 'abc' });
  assert.equal(decodeTrace(encodeTrace([clip]))[0].result, '‹内容已隐去 3 字，不入审计›');
  const already = baseRecord({ at: stampAt(BASE_MS + 3), text: '‹已隐去 16 字›' });
  assert.equal(defaultRedactAuditRecord(defaultRedactAuditRecord(already)).text, already.text);
  assert.equal(concealTraceText('abc'), '‹已隐去 3 字›');
  assert.equal(concealTraceResult('desktop', 'clipboard', 'abc'), '‹内容已隐去 3 字，不入审计›');
});

test('codec: 普通长 result 截到 1000 字加省略号，emoji 字数按 code point', () => {
  const long = 'x'.repeat(1001);
  const rec = baseRecord({ at: stampAt(BASE_MS), result: long });
  const out = decodeTrace(encodeTrace([rec]))[0];
  assert.equal(out.result, 'x'.repeat(1000) + '…');
  const emoji = baseRecord({ at: stampAt(BASE_MS + 1), text: '🙂🙂' });
  assert.equal(decodeTrace(encodeTrace([emoji]))[0].text, '‹已隐去 2 字›');
});

test('codec: 自定义 redact 前置钩子在编码前被调用并可改写字段', () => {
  let seen: AuditRecord | undefined;
  const hook = (record: AuditRecord): AuditRecord => {
    seen = record;
    return { ...record, text: '<已脱敏>', result: '<r>' };
  };
  const rec = baseRecord({ at: stampAt(BASE_MS), text: 'secret' });
  const text = encodeTrace([rec], { redact: hook });
  assert.equal(seen?.text, 'secret');
  assert.ok(!text.includes('secret'));
  assert.equal(decodeTrace(text)[0].text, '<已脱敏>');
  assert.equal(decodeTrace(text)[0].result, '<r>');
});

test('codec: seconds 的整数毫秒路径与小数原值兜底都无损', () => {
  const values = [0, 0.001, 1.5, 2.25, 0.333];
  const records = values.map((seconds, index) => baseRecord({ at: stampAt(BASE_MS + index * 1000), seconds }));
  const decoded = decodeTrace(encodeTrace(records, { redact: null }));
  for (let i = 0; i < values.length; i += 1) assert.equal(decoded[i].seconds, values[i]);
});

test('codec: auditRecordToLine 按 audit.ts 的 23 字段顺序输出', () => {
  const record = buildDiverseRecords()[0];
  const parsed = JSON.parse(auditRecordToLine(record));
  assert.deepEqual(Object.keys(parsed), [
    'at', 'session', 'turn', 'tool', 'action', 'app', 'exe', 'title', 'x', 'y', 'x2', 'y2',
    'double', 'right', 'key', 'modifiers', 'text', 'direction', 'seconds', 'ok', 'result', 'reason', 'shot',
  ]);
  assert.equal(Object.keys(parsed).length, 23);
  assert.deepEqual(parsed, record);
  const jsonl = auditRecordsToJsonl([record, record]);
  assert.equal(jsonl.endsWith('\n'), true);
  assert.equal(jsonl.trimEnd().split('\n').length, 2);
  assert.equal(auditRecordsToJsonl([]), '');
});

test('codec: 子会话通道 mode/sessionId 进上下文帧并原样复原，旧 23 字段记录不带这两个键', () => {
  const records = [
    baseRecord({ at: stampAt(BASE_MS), action: 'click', mode: 'session', sessionId: 2 }),
    baseRecord({ at: stampAt(BASE_MS + 1000), action: 'press', key: 'enter', mode: 'session', sessionId: 2 }),
    baseRecord({ at: stampAt(BASE_MS + 2000), action: 'open' }),
  ];
  const encoded = encodeTrace(records, { redact: null });
  const decoded = decodeTrace(encoded);
  assert.deepEqual(decoded, records);
  assert.equal(decoded[0].mode, 'session');
  assert.equal(decoded[0].sessionId, 2);
  assert.equal('mode' in decoded[2], false, 'a plain record has no mode key');
  assert.equal('sessionId' in decoded[2], false, 'a plain record has no sessionId key');
  const line = JSON.parse(auditRecordToLine(records[0])) as Record<string, unknown>;
  assert.equal(line.mode, 'session');
  assert.equal(line.sessionId, 2);
  assert.equal(Object.keys(line).length, 25, 'the two extra keys come after the 23');
  const plain = JSON.parse(auditRecordToLine(records[2])) as Record<string, unknown>;
  assert.equal(Object.keys(plain).length, 23, 'plain records keep the old shape');
  const str = auditRecordToLine({ ...records[0], sessionId: 'abc' });
  assert.equal((JSON.parse(str) as Record<string, unknown>).sessionId, 'abc', 'a string session id survives');
  assert.throws(() => encodeTrace([{ ...records[0], mode: 5 as unknown as string }], { redact: null }), /mode/);
});

test('codec: decodeTrace 空文本返回空数组；reset 后重新发段头并清零 count', () => {
  assert.deepEqual(decodeTrace(''), []);
  const encoder = createTraceEncoder({ redact: null });
  encoder.encode(baseRecord({ at: stampAt(BASE_MS) }));
  assert.equal(encoder.count, 1);
  encoder.reset();
  assert.equal(encoder.count, 0);
  assert.equal(encoder.t0, null);
  const again = encoder.encode(baseRecord({ at: stampAt(BASE_MS + 2000) }));
  assert.deepEqual(JSON.parse(again.split('\n')[0]), ['h', 1, stampAt(BASE_MS + 2000)]);
});

// ---------------------------------------------------------------------------
// CAS：shots/blobs/<sha256-16>.<ext>
// ---------------------------------------------------------------------------

test('cas: storeVisualBlob 用 sha256 前 16 位内容地址，路径 shots/blobs/<id>.png', () => {
  const dir = tempDir();
  try {
    const bytes = Buffer.from('hello visual blob');
    const blob = storeVisualBlob(dir, bytes, 'png');
    assert.equal(blob.created, true);
    assert.equal(blob.id.length, 16);
    assert.equal(blob.id, createHash('sha256').update(bytes).digest('hex').slice(0, 16));
    assert.equal(blob.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(blob.shotRef, 'shots/blobs/' + blob.id + '.png');
    assert.match(blob.shotRef, /^shots\/blobs\/[0-9a-f]{16}\.png$/);
    assert.deepEqual(readFileSync(blob.path), bytes);
    assert.equal(statSync(blob.path).size, bytes.byteLength);
    assert.equal(blob.bytes, bytes.byteLength);
  } finally { cleanup(dir); }
});

test('cas: 重复截图 0 字节追加（created=false，目录/大小/mtime 不变）', () => {
  const dir = tempDir();
  try {
    const bytes = Buffer.from('same screenshot bytes');
    const first = storeVisualBlob(dir, bytes, 'png');
    const beforeNames = readdirSync(join(dir, 'shots', 'blobs')).sort();
    const beforeSize = statSync(first.path).size;
    const beforeMtime = statSync(first.path).mtimeMs;
    const second = storeVisualBlob(dir, Buffer.from(bytes), 'png');
    assert.equal(second.created, false);
    assert.equal(second.path, first.path);
    assert.equal(second.shotRef, first.shotRef);
    assert.equal(second.bytes, beforeSize);
    assert.deepEqual(readdirSync(join(dir, 'shots', 'blobs')).sort(), beforeNames);
    assert.equal(statSync(first.path).size, beforeSize);
    assert.equal(statSync(first.path).mtimeMs, beforeMtime);
    assert.equal(listVisualBlobs(dir).length, 1);
  } finally { cleanup(dir); }
});

test('cas: 不同内容不同 id；.JPG 扩展名规范化为 jpg；非法扩展名被拒绝', () => {
  const dir = tempDir();
  try {
    const a = storeVisualBlob(dir, Buffer.from('aaa'), '.JPG');
    const b = storeVisualBlob(dir, Buffer.from('bbb'), 'png');
    assert.notEqual(a.id, b.id);
    assert.equal(a.shotRef.endsWith('.jpg'), true);
    assert.equal(normalizeVisualExt('.PNG'), 'png');
    assert.throws(() => storeVisualBlob(dir, Buffer.from('x'), '../evil'), (error: unknown) =>
      error instanceof VisualBlobError && error.message === '视觉 blob 扩展名不合法：../evil');
  } finally { cleanup(dir); }
});

test('cas: gcVisualBlobs 按引用计数保留引用、删除无引用并统计 bytesFreed', () => {
  const dir = tempDir();
  try {
    const a = storeVisualBlob(dir, Buffer.from('aaaa'));
    const b = storeVisualBlob(dir, Buffer.from('bbbbbb'));
    const c = storeVisualBlob(dir, Buffer.from('cccccccc'));
    const result = gcVisualBlobs(dir, new Map([[a.shotRef, 2], [b.shotRef, 1]]));
    assert.deepEqual([...result.kept].sort(), [a.shotRef, b.shotRef].sort());
    assert.deepEqual(result.removed, [c.shotRef]);
    assert.equal(result.bytesFreed, c.bytes);
    assert.equal(existsSync(a.path), true);
    assert.equal(existsSync(b.path), true);
    assert.equal(existsSync(c.path), false);
    const second = gcVisualBlobs(dir, [a.shotRef]);
    assert.deepEqual(second.removed, [b.shotRef]);
    assert.equal(second.bytesFreed, b.bytes);
    assert.deepEqual(listVisualBlobs(dir), [a.shotRef]);
  } finally { cleanup(dir); }
});

test('cas: gc 支持普通对象引用、dryRun 只算不删、目录不存在返回空', () => {
  const dir = tempDir();
  try {
    const a = storeVisualBlob(dir, Buffer.from('aaaa'));
    const refs: Record<string, number> = {};
    refs[a.shotRef] = 1;
    assert.deepEqual(gcVisualBlobs(dir, refs).kept, [a.shotRef]);
    const dry = gcVisualBlobs(dir, [], { dryRun: true });
    assert.deepEqual(dry.removed, [a.shotRef]);
    assert.equal(dry.bytesFreed, a.bytes);
    assert.equal(existsSync(a.path), true);
    assert.deepEqual(gcVisualBlobs(join(dir, 'missing-dir'), []), { kept: [], removed: [], bytesFreed: 0 });
  } finally { cleanup(dir); }
});

// ---------------------------------------------------------------------------
// archive：.trc.gz 阈值、压缩校验、损坏行容错
// ---------------------------------------------------------------------------

test('archive: needsArchive 的三个阈值边界（恰好等于不触发，超过才触发）', () => {
  const now = new Date(2026, 10, 24, 12, 0, 0);
  assert.equal(needsArchive({ bytes: ARCHIVE_BYTES_LIMIT, steps: 0 }, now), false);
  assert.equal(needsArchive({ bytes: ARCHIVE_BYTES_LIMIT + 1, steps: 0 }, now), true);
  assert.equal(needsArchive({ bytes: 0, steps: ARCHIVE_STEPS_LIMIT }, now), false);
  assert.equal(needsArchive({ bytes: 0, steps: ARCHIVE_STEPS_LIMIT + 1 }, now), true);
  assert.equal(needsArchive({ bytes: 0, steps: 0, day: '2026-11-23' }, now), true);
  assert.equal(needsArchive({ bytes: 0, steps: 0, day: '2026-11-24' }, now), false);
  assert.equal(localDayKey(now), '2026-11-24');
});

test('archive: shouldArchiveSegment 看文件名日期与真实大小', () => {
  const dir = tempDir();
  try {
    const old = join(dir, 'trace-2026-11-23.1.trc');
    writeFileSync(old, '["h",1,"2026-11-23T01:00:00.000+08:00"]\n');
    assert.equal(shouldArchiveSegment(old, new Date(2026, 10, 24, 12)), true);
    const today = join(dir, 'trace-2026-11-24.1.trc');
    writeFileSync(today, '["h",1,"2026-11-24T01:00:00.000+08:00"]\n');
    assert.equal(shouldArchiveSegment(today, new Date(2026, 10, 24, 12)), false);
    const big = join(dir, 'trace-2026-11-24.2.trc');
    writeFileSync(big, Buffer.alloc(ARCHIVE_BYTES_LIMIT + 1, 0x20));
    assert.equal(shouldArchiveSegment(big, new Date(2026, 10, 24, 12)), true);
  } finally { cleanup(dir); }
});

function archiveFixture(count: number): AuditRecord[] {
  const records: AuditRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    records.push(baseRecord({
      at: stampAt(BASE_MS + i * 25),
      tool: 'desktop', action: 'click', app: 'notepad', exe: 'notepad.exe', title: '记事本窗口',
      x: 100 + i, y: 200 + i, ok: true, text: '重复的输入文本 ' + (i % 4), result: '重复结果 ' + (i % 5),
    }));
  }
  return records;
}

test('archive: archiveTraceSegment 生成 .trc.gz，解压与原段逐字节相同，然后才删原段', () => {
  const dir = tempDir();
  try {
    const records = archiveFixture(200);
    const text = encodeTrace(records, { redact: null });
    const source = join(dir, 'trace-2026-11-24.1.trc');
    writeFileSync(source, text);
    const result = archiveTraceSegment(source);
    assert.equal(result.sourcePath, source);
    assert.equal(result.gzipPath, source + '.gz');
    assert.equal(result.sourceBytes, Buffer.byteLength(text));
    assert.equal(result.steps, 200);
    assert.equal(existsSync(source), false);
    assert.equal(existsSync(result.gzipPath), true);
    assert.equal(gunzipSync(readFileSync(result.gzipPath)).toString('utf8'), text);
    assert.equal(result.gzipBytes, statSync(result.gzipPath).size);
    assert.equal(result.ratio, result.sourceBytes / result.gzipBytes);
    assert.ok(result.ratio > 1.5, 'expected gzip ratio > 1.5 but got ' + result.ratio);
    const back = readTraceFile(result.gzipPath);
    assert.equal(back.length, 200);
    assert.deepEqual(back[0], records[0]);
    assert.deepEqual(back[199], records[199]);
  } finally { cleanup(dir); }
});

test('archive: 解压校验失败时保留原段并抛 TraceArchiveError（不留下 .gz/.tmp）', () => {
  const dir = tempDir();
  try {
    const source = join(dir, 'trace-2026-11-24.2.trc');
    writeFileSync(source, encodeTrace(archiveFixture(20), { redact: null }));
    const before = readFileSync(source);
    assert.throws(() => archiveTraceSegment(source, { verify: () => false }),
      archiveError('压缩校验失败：解压内容与原段不一致，原段未删'));
    assert.equal(existsSync(source), true);
    assert.deepEqual(readFileSync(source), before);
    assert.equal(existsSync(source + '.gz'), false);
    assert.deepEqual(readdirSync(dir).filter(name => name.includes('.tmp-')), []);
  } finally { cleanup(dir); }
});

test('archive: 非 .trc 段与读取不存在的段被拒绝', () => {
  assert.throws(() => archiveTraceSegment('something.txt'), archiveError('只能归档 .trc 段：something.txt'));
  assert.throws(() => readTraceFile('no-such-dir/nope.trc'), archiveError('读不到轨迹段：no-such-dir/nope.trc'));
});

test('archive: readTraceFile 能读损坏的 .trc.gz 并报 解压失败；损坏行可用 onBadLine=stop 复原历史前缀', () => {
  const dir = tempDir();
  try {
    const badGz = join(dir, 'bad.trc.gz');
    writeFileSync(badGz, Buffer.from('not a gzip stream'));
    assert.throws(() => readTraceFile(badGz), (error: unknown) =>
      error instanceof TraceArchiveError && String((error as Error).message).startsWith('解压失败：'));

    const records = archiveFixture(3);
    const lines = encodeTrace(records, { redact: null }).trimEnd().split('\n');
    const damaged = lines.slice(0, 3).concat(['THIS IS DAMAGED']).concat(lines.slice(3)).join('\n') + '\n';
    const gz = join(dir, 'trace-2026-11-24.3.trc.gz');
    writeFileSync(gz, gzipSync(Buffer.from(damaged)));
    const recovered = readTraceFile(gz, { onBadLine: 'stop' });
    assert.equal(recovered.length, 1);
    assert.deepEqual(recovered[0], records[0]);
    assert.equal(readTraceFile(gz, { onBadLine: 'skip' }).length, 3);
  } finally { cleanup(dir); }
});

test('archive: archiveDueSegments 只归档 due 的段', () => {
  const dir = tempDir();
  try {
    const old = join(dir, 'trace-2026-11-23.1.trc');
    const today = join(dir, 'trace-2026-11-24.1.trc');
    writeFileSync(old, encodeTrace(archiveFixture(2), { redact: null }));
    writeFileSync(today, encodeTrace(archiveFixture(2), { redact: null }));
    const done = archiveDueSegments(dir, new Date(2026, 10, 24, 12));
    assert.equal(done.length, 1);
    assert.equal(done[0].sourcePath, old);
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(old + '.gz'), true);
    assert.equal(existsSync(today), true);
  } finally { cleanup(dir); }
});

test('index: 桶导出 codec / cas / archive 的 API', () => {
  assert.equal(typeof traceApi.createTraceEncoder, 'function');
  assert.equal(typeof traceApi.decodeTrace, 'function');
  assert.equal(typeof traceApi.storeVisualBlob, 'function');
  assert.equal(typeof traceApi.gcVisualBlobs, 'function');
  assert.equal(typeof traceApi.archiveTraceSegment, 'function');
  assert.equal(traceApi.TRACE_VERSION, 1);
  assert.equal(traceApi.ARCHIVE_BYTES_LIMIT, 512 * 1024);
});
