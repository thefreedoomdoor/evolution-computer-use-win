import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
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
const ROTATE_BYTES = 16 * 1024 * 1024;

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
 * file and its one rotated copy) are read on first use, so an earlier run's records are never written twice. The file
 * is rotated to `<file>.1` once it grows past ROTATE_BYTES.
 */
export function createJsonlSink(file: string): MessageSink {
  let known: Set<string> | undefined;
  function ids(): Set<string> {
    if (known) return known;
    known = new Set();
    for (const path of [file, `${file}.1`]) {
      if (!existsSync(path)) continue;
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        const id = decodeMessageLine(line)?.id;
        if (typeof id === 'string') known.add(id);
      }
    }
    return known;
  }
  return {
    async record(records) {
      const seen = ids();
      const fresh = records.filter(record => !seen.has(record.id) && (seen.add(record.id), true));
      if (fresh.length) {
        mkdirSync(dirname(file), { recursive: true });
        rotate(file);
        appendFileSync(file, fresh.map(record => encrypt(JSON.stringify(record)).toString('base64') + '\n').join(''));
      }
      return { written: fresh.length };
    },
  };
}
