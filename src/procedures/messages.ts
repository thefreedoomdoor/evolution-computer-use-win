import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
function forEachLogId(path: string, visit: (id: string) => boolean | void): void {
  let fd: number | undefined;
  let stopped = false;
  const each = (line: string) => {
    if (stopped) return;
    const id = decodeMessageLine(line)?.id;
    if (typeof id === 'string' && visit(id) === false) stopped = true;
  };
  try {
    fd = openSync(path, 'r');
    const buffer = Buffer.alloc(SCAN_CHUNK_BYTES);
    const decoder = new StringDecoder('utf8');
    let carry = '';
    while (!stopped) {
      const count = readSync(fd, buffer, 0, buffer.length, null);
      if (count <= 0) break;
      const lines = (carry + decoder.write(buffer.subarray(0, count))).split('\n');
      carry = lines.pop() ?? '';
      for (const line of lines) { each(line); if (stopped) break; }
    }
    if (!stopped) {
      carry += decoder.end();
      for (const line of carry.split('\n')) { each(line); if (stopped) break; }
    }
  } catch { /* an unreadable log offers no ids */ }
  finally { if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ } }
}

/** The byte sizes of the two log generations an index must cover; -1 means the file is absent. */
type LogSizes = { main: number; rotated: number };

/** One line back to a record: new lines are encrypted (base64); older plaintext lines still parse. */
export function decodeMessageLine(line: string): MessageRecord | undefined {
  if (!line.trim()) return undefined;
  try { return JSON.parse(line) as MessageRecord; } catch { /* an encrypted line */ }
  try { return JSON.parse(decrypt(Buffer.from(line, 'base64'))) as MessageRecord; } catch { return undefined; }
}

/**
 * Records appended to one JSONL file, each id once. A line is the record encrypted at rest (AES-GCM via apps/crypto),
 * so message content is not readable in the file; older plaintext lines still decode. The ids already there (in the
 * file and its one rotated copy) are checked without keeping them all in memory: the newest MAX_IN_MEMORY_IDS live
 * in a bounded LRU cache, and the rest are looked up in a segmented on-disk index (one file per sha256 prefix beside the log).
 * The file is rotated to `<file>.1` once it grows past ROTATE_BYTES, and the index is rebuilt from the surviving logs
 * so entries of the dropped generation are evicted in log order.
 *
 * The index carries a stamp of the two log sizes it covers. While the stamp matches the logs, a bucket hit is a
 * duplicate and a bucket miss is a new id, so the record path reads no log at all (O(1) per id). A stamp that lags
 * the logs — a crash between the append and the index write, or a log written behind the sink's back — makes the
 * next call rebuild the index once from the logs, which recovers every id already in them. If the index cannot be
 * used at all, each batch checks its candidate ids against the logs in one pass instead of one pass per id.
 */
export interface JsonlSink extends MessageSink {
  /** How many ids the in-memory LRU currently holds (never more than its limit). */
  cachedCount(): number;
  /** The ids the in-memory LRU holds, oldest first. */
  cachedIds(): string[];
  /** How many times this sink read the logs end to end (0 additional scans while its disk index is in sync). */
  logScanCount(): number;
}

export function createJsonlSink(file: string, options: { maxInMemoryIds?: number } = {}): JsonlSink {
  const limit = Math.max(1, Math.min(options.maxInMemoryIds ?? MAX_IN_MEMORY_IDS, MAX_IN_MEMORY_IDS));
  const recent = new Map<string, true>();
  const indexDir = `${file}.ids`;
  const indexReadyFile = join(indexDir, '.ready');
  const indexStampFile = join(indexDir, '.stamp');
  let indexReady = false;
  let indexBroken = false;
  let synced: LogSizes | null = null;
  let logScans = 0;

  const keyOf = (id: string) => createHash('sha256').update(id).digest('hex');
  const bucketOf = (key: string) => join(indexDir, `${key.slice(0, 2)}.idx`);
  const sameSizes = (a: LogSizes, b: LogSizes) => a.main === b.main && a.rotated === b.rotated;
  const sizeOf = (path: string) => { try { return statSync(path).size; } catch { return -1; } };
  const logSizes = (): LogSizes => ({ main: sizeOf(file), rotated: sizeOf(`${file}.1`) });

  function readStamp(): LogSizes | null {
    try {
      const raw = JSON.parse(readFileSync(indexStampFile, 'utf8')) as Partial<LogSizes>;
      return typeof raw.main === 'number' && typeof raw.rotated === 'number' ? { main: raw.main, rotated: raw.rotated } : null;
    } catch { return null; }
  }
  function writeStamp(sizes: LogSizes): boolean {
    try { writeFileSync(indexStampFile, JSON.stringify(sizes)); return true; } catch { return false; }
  }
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
      appendFileSync(bucketOf(key), `${key}\n`);
      return true;
    } catch { indexBroken = true; return false; }
  }
  function rebuildIndex(): boolean {
    const staging = `${indexDir}.tmp`;
    logScans += 1;
    try {
      rmSync(staging, { recursive: true, force: true });
      mkdirSync(staging, { recursive: true });
      let built = true;
      const writeKey = (id: string) => {
        const key = keyOf(id);
        try { appendFileSync(join(staging, `${key.slice(0, 2)}.idx`), `${key}\n`); } catch { built = false; }
      };
      // Oldest generation first, so each bucket keeps the entries in log order.
      for (const path of [`${file}.1`, file]) if (existsSync(path)) forEachLogId(path, writeKey);
      if (!built) { rmSync(staging, { recursive: true, force: true }); return false; }
      const sizes = logSizes();
      // The stamp and the ready marker go in last, so a ready index always names the log bytes it covers.
      writeFileSync(join(staging, '.stamp'), JSON.stringify(sizes));
      appendFileSync(join(staging, '.ready'), '');
      rmSync(indexDir, { recursive: true, force: true });
      renameSync(staging, indexDir);
      indexReady = true;
      indexBroken = false;
      synced = sizes;
      return true;
    } catch {
      try { rmSync(staging, { recursive: true, force: true }); } catch { /* best effort */ }
      return false;
    }
  }
  function ensureIndex(): void {
    if (indexBroken) return;
    const sizes = logSizes();
    if (indexReady && synced && sameSizes(synced, sizes)) return;
    // First use, or the logs moved on since the index was written (a crash between the append and the index
    // write, a rotation, or a log written behind the sink's back): trust the index only if its stamp matches.
    indexReady = false;
    synced = null;
    const stamp = existsSync(indexReadyFile) ? readStamp() : null;
    if (stamp && sameSizes(stamp, sizes)) { synced = stamp; indexReady = true; return; }
    if (!rebuildIndex()) indexBroken = true;
  }
  function indexHas(id: string): boolean {
    const key = keyOf(id);
    try { return readFileSync(bucketOf(key), 'utf8').split('\n').includes(key); } catch { return false; }
  }
  function rotateLog(): void {
    try {
      if (!existsSync(file) || statSync(file).size < ROTATE_BYTES) return;
      const backup = `${file}.1`;
      indexReady = false;
      synced = null;
      // Rotate safely: copy/rename current log to a staging backup first so a failed rename never deletes `.1`.
      const nextBackup = `${backup}.${process.pid}.tmp`;
      rmSync(nextBackup, { force: true });
      renameSync(file, nextBackup);
      rmSync(indexReadyFile, { force: true });
      rmSync(backup, { force: true });
      renameSync(nextBackup, backup);
      rebuildIndex();
    } catch { /* rotation is best effort; the next start rebuilds from what is there */ }
  }
  function idsInLogs(wanted: Set<string>): Set<string> {
    const found = new Set<string>();
    if (wanted.size === 0) return found;
    logScans += 1;
    const visit = (id: string) => {
      if (!wanted.has(id) || found.has(id)) return true;
      found.add(id);
      return found.size < wanted.size;
    };
    for (const path of [file, `${file}.1`]) {
      if (found.size === wanted.size) break;
      if (existsSync(path)) forEachLogId(path, visit);
    }
    return found;
  }

  return {
    async record(records) {
      if (records.length === 0) return { written: 0 };
      rotateLog();
      ensureIndex();
      const accepted = new Set<string>();
      const candidates: MessageRecord[] = [];
      for (const record of records) {
        if (accepted.has(record.id)) continue;
        if (cached(record.id)) continue;
        accepted.add(record.id);
        candidates.push(record);
      }
      const fresh: MessageRecord[] = [];
      if (indexReady && !indexBroken) {
        // In sync: a bucket hit is a duplicate and a bucket miss is new, so the logs are not read at all.
        for (const record of candidates) {
          if (indexHas(record.id)) { remember(record.id); continue; }
          fresh.push(record);
        }
      } else {
        // The index cannot be trusted: check every candidate against the logs in one pass for the whole batch.
        const found = idsInLogs(new Set(candidates.map(record => record.id)));
        for (const record of candidates) {
          if (found.has(record.id)) { remember(record.id); continue; }
          fresh.push(record);
        }
      }
      if (fresh.length) {
        mkdirSync(dirname(file), { recursive: true });
        const payload = fresh.map(record => encrypt(JSON.stringify(record)).toString('base64') + '\n').join('');
        const covered = synced ?? logSizes();
        appendFileSync(file, payload);
        // Only after the append landed: a failed append must leave the id unknown so a retry writes it.
        for (const record of fresh) remember(record.id);
        if (indexReady && !indexBroken) {
          let indexed = true;
          for (const record of fresh) if (!addToIndex(keyOf(record.id))) indexed = false;
          // Stamp last, covering exactly the bytes whose entries are already in the index.
          const next: LogSizes = { main: (covered.main < 0 ? 0 : covered.main) + Buffer.byteLength(payload), rotated: covered.rotated };
          if (indexed && writeStamp(next)) synced = next;
          else { indexReady = false; synced = null; }
        }
      }
      return { written: fresh.length };
    },
    cachedCount: () => recent.size,
    cachedIds: () => [...recent.keys()],
    logScanCount: () => logScans,
  };
}