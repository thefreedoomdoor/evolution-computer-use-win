// tests/messagesSink.test.ts
// 消息记录落盘加密（AES-GCM），旧明文行仍可读；同一 id 只记一次。
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createJsonlSink, decodeMessageLine, MAX_IN_MEMORY_IDS, ROTATE_BYTES, type MessageRecord } from '../src/procedures/messages.ts';

const made: string[] = [];
function dir(): string { const d = mkdtempSync(join(tmpdir(), 'evocu-msg-')); made.push(d); return d; }
test.after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const record = (id: string, content: string): MessageRecord => ({
  id, procedure: 'web/读', channel: 'web', accountId: 'me', conversationType: 'private', conversationId: 'c',
  messageId: id, speakerId: 'u', content, occurredAt: '2026-12-13T00:00:00.000Z', outgoing: false,
});

test('message records are encrypted at rest and decode back', async () => {
  const file = join(dir(), 'messages.jsonl');
  const sink = createJsonlSink(file);
  assert.deepEqual(await sink.record([record('m1', '机密内容')]), { written: 1 });
  const raw = readFileSync(file, 'utf8');
  assert.doesNotMatch(raw, /机密内容/, '内容不明文落盘');
  const decoded = raw.trim().split('\n').map(decodeMessageLine);
  assert.equal(decoded.length, 1);
  assert.equal(decoded[0]?.content, '机密内容');
  assert.equal(decoded[0]?.id, 'm1');
});

test('the same id is filed once, and an older plaintext line still counts', async () => {
  const file = join(dir(), 'messages.jsonl');
  // 旧版本留下的一行明文记录：读 id 时仍认得，不会重复写；新写的是密文。
  writeFileSync(file, `${JSON.stringify(record('old', '旧消息'))}\n`, 'utf8');
  const sink = createJsonlSink(file);
  assert.deepEqual(await sink.record([record('old', '旧消息'), record('new', '新消息')]), { written: 1 });
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.equal(decodeMessageLine(lines[0]!)?.content, '旧消息', '旧明文仍可读');
  assert.equal(decodeMessageLine(lines[1]!)?.content, '新消息', '新行解密可读');
  assert.doesNotMatch(lines[1]!, /新消息/, '新行不是明文');
});

test('the LRU keeps at most its limit, and evicted ids are refused from the disk index', async () => {
  const file = join(dir(), 'messages.jsonl');
  const sink = createJsonlSink(file, { maxInMemoryIds: 3 });
  assert.equal(sink.cachedCount(), 0);
  assert.deepEqual(await sink.record([record('a', 'A'), record('b', 'B'), record('c', 'C')]), { written: 3 });
  assert.equal(sink.cachedCount(), 3);
  assert.deepEqual(sink.cachedIds(), ['a', 'b', 'c']);

  // 命中 a 让它变新；再加入 d 时最旧的 b 被挤出内存。
  assert.deepEqual(await sink.record([record('a', 'A')]), { written: 0 });
  assert.deepEqual(sink.cachedIds(), ['b', 'c', 'a']);
  assert.deepEqual(await sink.record([record('d', 'D')]), { written: 1 });
  assert.deepEqual(sink.cachedIds(), ['c', 'a', 'd']);
  assert.equal(sink.cachedCount(), 3);
  assert.equal(sink.cachedIds().includes('b'), false);

  // b 已不在内存里，但分段磁盘索引仍认得它，所以不会再写一遍。
  assert.deepEqual(await sink.record([record('b', 'B again')]), { written: 0 });
  assert.deepEqual(sink.cachedIds(), ['a', 'd', 'b']);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 4);
  assert.ok(readdirSync(join(file + '.ids')).filter(name => name.endsWith('.idx')).length > 1, '磁盘索引是分段的');

  // 跨多批次：每批一个新 id，内存条数始终不超过上限。
  for (let i = 0; i < 50; i += 1) {
    assert.deepEqual(await sink.record([record(`bulk-${i}`, 'x')]), { written: 1 });
    assert.equal(sink.cachedCount(), 3);
    assert.equal(sink.cachedIds().length, 3);
  }
  const before = readFileSync(file, 'utf8').trim().split('\n').length;
  assert.equal(before, 54);

  // 跨重启：新 sink 的内存是空的，但它们还在磁盘索引里，不重复写。
  const restarted = createJsonlSink(file, { maxInMemoryIds: 3 });
  assert.equal(restarted.cachedCount(), 0);
  assert.deepEqual(await restarted.record([record('a', 'A'), record('b', 'B'), record('bulk-0', 'x'), record('d', 'D')]), { written: 0 });
  assert.equal(restarted.cachedCount(), 3);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, before);
});

test('MAX_IN_MEMORY_IDS is 10_000 and the default sink stops caching at that limit', async () => {
  assert.equal(MAX_IN_MEMORY_IDS, 10_000);
  const file = join(dir(), 'messages.jsonl');
  const sink = createJsonlSink(file);
  const records = Array.from({ length: MAX_IN_MEMORY_IDS + 1 }, (_, i) => record(`n${i}`, 'x'));
  assert.deepEqual(await sink.record(records), { written: MAX_IN_MEMORY_IDS + 1 });
  assert.equal(sink.cachedCount(), MAX_IN_MEMORY_IDS);
  assert.equal(sink.cachedIds().length, MAX_IN_MEMORY_IDS);
  assert.equal(sink.cachedIds().includes('n0'), false);
  assert.equal(sink.cachedIds().includes(`n${MAX_IN_MEMORY_IDS}`), true);
  assert.deepEqual(await sink.record([record('n0', 'x')]), { written: 0 });
});

test('a duplicate inside one batch is written once, and an empty batch creates nothing', async () => {
  const file = join(dir(), 'messages.jsonl');
  const sink = createJsonlSink(file, { maxInMemoryIds: 2 });
  assert.deepEqual(await sink.record([]), { written: 0 });
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(`${file}.ids`), false);
  assert.deepEqual(await sink.record([record('same', '一'), record('same', '二'), record('same', '三')]), { written: 1 });
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(decodeMessageLine(lines[0]!)?.content, '一');
  assert.equal(sink.cachedCount(), 1);
});

test('a broken index directory falls back to scanning the log instead of breaking the sink', async () => {
  const file = join(dir(), 'messages.jsonl');
  writeFileSync(`${file}.ids`, 'not a directory', 'utf8');
  const sink = createJsonlSink(file, { maxInMemoryIds: 2 });
  assert.deepEqual(await sink.record([record('one', '1')]), { written: 1 });
  assert.deepEqual(await sink.record([record('one', '1')]), { written: 0 });
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1);
});

test('rotation to .1 keeps old lines readable and the 16MB threshold intact', async () => {
  assert.equal(ROTATE_BYTES, 16 * 1024 * 1024);
  const file = join(dir(), 'messages.jsonl');
  writeFileSync(file, 'x'.repeat(ROTATE_BYTES), 'utf8');
  const sink = createJsonlSink(file, { maxInMemoryIds: 1 });
  assert.deepEqual(await sink.record([record('after', '新')]), { written: 1 });
  assert.equal(statSync(`${file}.1`).size, ROTATE_BYTES);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(decodeMessageLine(lines[0]!)?.id, 'after');
  const again = createJsonlSink(file, { maxInMemoryIds: 1 });
  assert.deepEqual(await again.record([record('after', '新')]), { written: 0 });
});
