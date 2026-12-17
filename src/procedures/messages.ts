import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { decrypt, encrypt } from '../apps/crypto.ts';
import type { Row } from '../browser/page.ts';
import { substitute, type MessageMap } from './format.ts';
import type { Args } from './run.ts';

/** One message a procedure read, as the `messages` map of that procedure declares it. */
export interface MessageRecord {
  /** Keyed by the platform's own message, so reading the same message again finds the same record. */
  id: string;
  procedure: string; channel: string; accountId: string; conversationType: 'private' | 'group'; conversationId: string;
  messageId: string; speakerId: string; speakerName?: string; conversationName?: string; content: string;
  occurredAt: string; outgoing: boolean;
}
/** Where what procedures read is filed; `written` counts only records it did not have yet. */
export interface MessageSink { record(records: MessageRecord[]): Promise<{ written: number }> }

const MAX_FIELD = 256, MAX_CONTENT = 2000;
const CONTROL = /[\u0000-\u001f\u007f]/;
const usable = (value: string) => value !== '' && value.length <= MAX_FIELD && !CONTROL.test(value);

export const messageId = (channel: string, conversationId: string, platformMessageId: string) =>
  createHash('sha256').update(JSON.stringify([channel, conversationId, platformMessageId])).digest('hex');

/** The rows of a run as records; a row missing an identity field, or holding one that is not a plain line, is skipped. */
export function messageRecords(procedure: string, map: MessageMap, rows: readonly Row[], args: Args, now: Date = new Date()): { records: MessageRecord[]; skipped: number } {
  const records: MessageRecord[] = [];
  let skipped = 0;
  for (const row of rows) {
    const values = { ...args, ...row };
    const field = (template: string | undefined) => template === undefined ? '' : substitute(template, values).trim();
    const accountId = field(map.accountId), conversationId = field(map.conversationId), platformId = field(map.messageId), content = field(map.content);
    const outgoing = field(map.outgoing) === 'true';
    const speakerId = outgoing ? accountId : field(map.speakerId);
    const speakerName = field(map.speakerName), conversationName = field(map.conversationName);
    if (![accountId, conversationId, platformId, speakerId].every(usable) || !content || [speakerName, conversationName].some(name => name && !usable(name))) { skipped++; continue; }
    const when = Date.parse(field(map.occurredAt));
    records.push({
      id: messageId(map.channel, conversationId, platformId), procedure, channel: map.channel, accountId, conversationType: map.conversationType,
      conversationId, messageId: platformId, speakerId, ...(speakerName ? { speakerName } : {}), ...(conversationName ? { conversationName } : {}),
      content: [...content].slice(0, MAX_CONTENT).join(''), occurredAt: new Date(Number.isFinite(when) ? when : now.getTime()).toISOString(), outgoing,
    });
  }
  return { records, skipped };
}

/** Above this size the log is rotated to `<file>.1` before the next append, so it cannot grow unbounded. */
export const ROTATE_BYTES = 16 * 1024 * 1024;

/** The most ids the in-memory LRU may hold; older ones are looked up in the segmented on-disk index. */
export const MAX_IN_MEMORY_IDS = 10_000;

const SCAN_CHUNK_BYTES = 1024 * 1024;

/** Walk the record ids of one JSONL log in fixed-size chunks, so a big file never lands in memory at once. */
function forEachLogId(path: string, visit: (id: string) => void): void {
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count <= 0) break;
      const lines = (carry + decoder.write(buffer.subarray(0, count))).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) {
        const id = decodeMessageLine(line)?.id;
        if (typeof id === 'string') visit(id);
      }
    }
    carry += decoder.end();
    for (const line of carry.split('\n')) {
      const id = decodeMessageLine(line)?.id;
      if (typeof id === 'string') visit(id);
    }
  } catch { /* an unreadable log offers no ids */ }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

function logHasId(path: string, id: string): boolean {
  let found = false;
  forEachLogId(path, candidate => { if (candidate === id) found = true; });
  return found;
}

/** One line back to a record: new lines are encrypted (base64); older plaintext lines still parse. */
export function decodeMessageLine(line: string): MessageRecord | undefined {
  if (!line.trim()) return undefined;
  try { return JSON.parse(line) as MessageRecord; } catch { /* an encrypted line */ }
  try { return JSON.parse(decrypt(Buffer.from(line, 'base64'))) as MessageRecord; } catch { return undefined; }
}

/** Best-effort rotation: a rename that fails must never break the write. */
function rotate(file: string): void {
  try {
    if (!existsSync(file) || statSync(file).size < ROTATE_BYTES) return;
    const backup = `${file}.1`;
    try { rmSync(backup, { force: true }); } catch { /* locked: leave it */ }
    renameSync(file, backup);
  } catch { /* rotation is optional */ }
}

/**
 * Records appended to one JSONL file, each id once. A line is the record encrypted at rest (AES-GCM via apps/crypto),
 * so message content is not readable in the file; older plaintext lines still decode. The ids already there (in the
 * file and its one rotated copy) are checked without keeping them all in memory: the newest MAX_IN_MEMORY_IDS live
 * in a bounded LRU cache, and the rest are looked up in a segmented on-disk index (one file per sha256 prefix beside the log).
 * The file is rotated to `<file>.1` once it grows past ROTATE_BYTES.
 */
export interface JsonlSink extends MessageSink {
  /** How many ids the in-memory LRU currently holds (never more than its limit). */
  cachedCount(): number;
  /** The ids the in-memory LRU holds, oldest first. */
  cachedIds(): string[];
}

export function createJsonlSink(file: string, options: { maxInMemoryIds?: number } = {}): JsonlSink {
  const limit = Math.max(1, Math.min(options.maxInMemoryIds ?? MAX_IN_MEMORY_IDS, MAX_IN_MEMORY_IDS));
  const recent = new Map<string, true>();
  const indexDir = `${file}.ids`;
  const indexReadyFile = join(indexDir, '.ready');
  let indexReady = false;
  let indexBroken = false;

  const keyOf = (id: string) => createHash('sha256').update(id).digest('hex');
  const bucketOf = (key: string) => join(indexDir, `${key.slice(0, 2)}.idx`);

  function cached(id: string): boolean {
    if (!recent.has(id)) return false;
    recent.delete(id);
    recent.set(id, true);
    return true;
  }
  function remember(id: string): void {
    recent.delete(id);
    recent.set(id, true);
    if (recent.size > limit) {
      const oldest = recent.keys().next().value;
      if (oldest !== undefined) recent.delete(oldest);
    }
  }
  function addToIndex(key: string): boolean {
    try {
      mkdirSync(indexDir, { recursive: true });
      appendFileSync(bucketOf(key), `${key}\n`);
      return true;
    } catch { indexBroken = true; return false; }
  }
  function ensureIndex(): void {
    if (indexReady || indexBroken) return;
    try {
      if (!existsSync(indexReadyFile)) {
        let built = true;
        for (const path of [file, `${file}.1`]) if (existsSync(path)) forEachLogId(path, id => { built = addToIndex(keyOf(id)) && built; });
        if (!built) return;
        mkdirSync(indexDir, { recursive: true });
        appendFileSync(indexReadyFile, '');
      }
      indexReady = true;
    } catch { indexBroken = true; }
  }
  function indexHas(id: string): boolean {
    const key = keyOf(id);
    try { return readFileSync(bucketOf(key), 'utf8').split('\n').includes(key); } catch { return false; }
  }
  function diskHas(id: string): boolean {
    if (indexReady && !indexBroken) return indexHas(id);
    return logHasId(file, id) || logHasId(`${file}.1`, id);
  }

  return {
    async record(records) {
      if (records.length === 0) return { written: 0 };
      ensureIndex();
      const fresh: MessageRecord[] = [];
      const accepted = new Set<string>();
      for (const record of records) {
        if (accepted.has(record.id)) continue;
        if (cached(record.id)) continue;
        if (diskHas(record.id)) { remember(record.id); continue; }
        accepted.add(record.id);
        fresh.push(record);
        remember(record.id);
      }
      if (fresh.length) {
        mkdirSync(dirname(file), { recursive: true });
        rotate(file);
        appendFileSync(file, fresh.map(record => encrypt(JSON.stringify(record)).toString('base64') + '\n').join(''));
        for (const record of fresh) addToIndex(keyOf(record.id));
      }
      return { written: fresh.length };
    },
    cachedCount: () => recent.size,
    cachedIds: () => [...recent.keys()],
  };
}
