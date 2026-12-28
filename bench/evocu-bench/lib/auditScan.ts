// bench/evocu-bench/lib/auditScan.ts
// Scans ALL audit artifacts (audit-*.jsonl, audit-live.tsv, trace-*.trc, trace-*.trc.gz) for canary leaks.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

export interface AuditScanResult {
  filesScanned: string[];
  leakCount: number;
  leaks: Array<{ file: string; occurrences: number }>;
  textRedactionMarkers: number;
  resultRedactionMarkers: number;
}

export function scanAuditForCanary(auditDir: string, canary: string): AuditScanResult {
  const filesScanned: string[] = [];
  const leaks: Array<{ file: string; occurrences: number }> = [];
  let textRedactionMarkers = 0;
  let resultRedactionMarkers = 0;

  let entries: string[] = [];
  try { entries = readdirSync(auditDir); } catch { entries = []; }

  for (const name of entries) {
    const isJsonl = /^audit-.*\.jsonl$/.test(name);
    const isLive = name === 'audit-live.tsv';
    const isTrc = /^trace-.*\.trc$/.test(name);
    const isTrcGz = /^trace-.*\.trc\.gz$/.test(name);
    if (!isJsonl && !isLive && !isTrc && !isTrcGz) continue;

    const file = join(auditDir, name);
    filesScanned.push(name);
    const raw = readFileSync(file);
    const text = isTrcGz ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');

    const parts = text.split(canary);
    const occurrences = parts.length - 1;
    if (occurrences > 0) leaks.push({ file: name, occurrences });

    textRedactionMarkers += (text.match(/‹已隐去 \d+ 字›/g) || []).length;
    resultRedactionMarkers += (text.match(/‹内容已隐去 \d+ 字，不入审计›/g) || []).length;
  }

  return {
    filesScanned,
    leakCount: leaks.reduce((acc, item) => acc + item.occurrences, 0),
    leaks,
    textRedactionMarkers,
    resultRedactionMarkers,
  };
}
