// tests/messagesSink.test.ts
// 消息记录落盘加密（AES-GCM），旧明文行仍可读；同一 id 只记一次。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createJsonlSink, decodeMessageLine, type MessageRecord } from '../src/procedures/messages.ts';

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
