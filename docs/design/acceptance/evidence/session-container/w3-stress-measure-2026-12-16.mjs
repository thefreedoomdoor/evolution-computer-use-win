// W3-Integrator stress measurements for the session-container wave (2026-12-16).
// Uses only temp directories; never touches the real ~/.evolution-computer-use.
import { mkdtempSync, rmSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gzipSync, gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const codec = await import(pathToFileURL(join(process.cwd(), 'lib/trace/codec.js')).href);
const auditMod = await import(pathToFileURL(join(process.cwd(), 'lib/audit.js')).href);
const archive = await import(pathToFileURL(join(process.cwd(), 'lib/trace/archive.js')).href);

function pad(n, w) { return String(n).padStart(w, '0'); }
function localStamp(ms) {
  const d = new Date(ms + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}T${pad(d.getUTCHours(), 2)}:${pad(d.getUTCMinutes(), 2)}:${pad(d.getUTCSeconds(), 2)}.${pad(d.getUTCMilliseconds(), 3)}+08:00`;
}

function repeatRecords(n) {
  const actions = ['click', 'type', 'press', 'scroll', 'shot'];
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = actions[i % actions.length];
    const r = { at: localStamp(1765869600000 + i * 1000), session: 'session-demo-0001', turn: 1 + Math.floor(i / 50), tool: 'desktop', action: a, app: 'notepad.exe', exe: 'C:\\Windows\\System32\\notepad.exe', title: '无标题 - 记事本', x: null, y: null, x2: null, y2: null, double: false, right: false, key: '', modifiers: [], text: '', direction: '', seconds: 0, ok: true, result: '已点击。', reason: '在记事本里点击菜单。', shot: '' };
    if (a === 'click') { r.x = 100 + (i % 500); r.y = 200 + (i % 300); }
    if (a === 'type') { r.text = 'hello world ' + i; r.result = '已输入 ' + r.text.length + ' 字。'; }
    if (a === 'press') { r.key = 'Enter'; r.result = '已按键。'; }
    if (a === 'scroll') { r.direction = 'down'; r.seconds = 0.3; r.result = '已滚动。'; }
    if (a === 'shot') { r.result = '已截图。'; }
    out.push(r);
  }
  return out;
}

function traceCompression() {
  const n = 2000;
  const recs = repeatRecords(n);
  const t0 = performance.now();
  const trc = codec.encodeTrace(recs, { redact: null });
  const encodeMs = performance.now() - t0;
  const t1 = performance.now();
  const dec = codec.decodeTrace(trc);
  const decodeMs = performance.now() - t1;
  const jsonl = codec.auditRecordsToJsonl(recs);
  const gz = gzipSync(Buffer.from(trc, 'utf8'), { level: 9 });
  const gunzipOk = gunzipSync(gz).toString('utf8') === trc;
  const fullEqual = JSON.stringify(dec) === JSON.stringify(recs);
  // Also exercise the real archive path on a temp segment file.
  const dir = mkdtempSync(join(tmpdir(), 'evocu-w3-archive-'));
  try {
    const seg = join(dir, 'trace-2026-12-16.0.trc');
    writeFileSync(seg, trc, 'utf8');
    const res = archive.archiveTraceSegment(seg);
    return { n, jsonlBytes: Buffer.byteLength(jsonl), trcBytes: Buffer.byteLength(trc), gzipBytes: gz.length, ratioJsonlToTrc: +(Buffer.byteLength(jsonl) / Buffer.byteLength(trc)).toFixed(2), ratioJsonlToGzip: +(Buffer.byteLength(jsonl) / gz.length).toFixed(2), encodeMs: +encodeMs.toFixed(1), decodeMs: +decodeMs.toFixed(1), decodeRoundtripEqual: fullEqual, gunzipEqualsTrc: gunzipOk, archive: { sourceBytes: res.sourceBytes, gzipBytes: res.gzipBytes, ratio: +res.ratio.toFixed(2), steps: res.steps } };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function variedRecords(n) {
  const words = ['文件', '编辑', '查看', '帮助', '保存', '另存为', '打印', '退出', '新建', '打开', '工具栏', '状态栏', '记事本', '窗口', '点击', '输入', '滚动', '菜单', '按钮', '文本'];
  let seed = 42;
  const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const out = [];
  for (let i = 0; i < n; i++) {
    const a = ['click', 'type', 'press', 'scroll', 'shot'][i % 5];
    const w = words[Math.floor(rnd() * words.length)] + words[Math.floor(rnd() * words.length)] + Math.floor(rnd() * 1000);
    out.push({ at: localStamp(1765869600000 + i * 1000), session: 'session-demo-0001', turn: 1 + Math.floor(i / 50), tool: 'desktop', action: a, app: 'notepad.exe', exe: 'C:\\Windows\\System32\\notepad.exe', title: '无标题 - 记事本', x: a === 'click' ? 100 + Math.floor(rnd() * 500) : null, y: a === 'click' ? 200 + Math.floor(rnd() * 300) : null, x2: null, y2: null, double: false, right: false, key: a === 'press' ? 'Enter' : '', modifiers: [], text: a === 'type' ? '输入 ' + w : '', direction: a === 'scroll' ? 'down' : '', seconds: a === 'scroll' ? 0.3 : 0, ok: true, result: a + ' ' + w + ' 完成。', reason: '第 ' + i + ' 步：在记事本里 ' + w, shot: '' });
  }
  return out;
}

function traceCompressionVaried() {
  const n = 2000; const recs = variedRecords(n);
  const trc = codec.encodeTrace(recs, { redact: null }); const dec = codec.decodeTrace(trc);
  const jsonl = codec.auditRecordsToJsonl(recs); const gz = gzipSync(Buffer.from(trc, 'utf8'), { level: 9 });
  return { n, jsonlBytes: Buffer.byteLength(jsonl), trcBytes: Buffer.byteLength(trc), gzipBytes: gz.length, ratioJsonlToTrc: +(Buffer.byteLength(jsonl) / Buffer.byteLength(trc)).toFixed(2), ratioJsonlToGzip: +(Buffer.byteLength(jsonl) / gz.length).toFixed(2), decodeRoundtripEqual: JSON.stringify(dec) === JSON.stringify(recs) };
}

function longRunMemory() {
  const n = 12000;
  const dir = mkdtempSync(join(tmpdir(), 'evocu-w3-mem-'));
  const activityFile = join(dir, 'activity.json');
  try {
    const audit = auditMod.createAudit({ dir, activityFile, session: 'stress', turn: 1 });
    const heaps = [];
    const rss = [];
    for (let i = 0; i < n; i++) {
      audit.record({ at: new Date(1765869600000 + i * 1000), tool: 'desktop', action: 'click', app: 'notepad.exe', x: 100, y: 200, ok: true, result: '已点击。', reason: 'stress step ' + i });
      if (global.gc) global.gc();
      if (i % 2000 === 0) { const m = process.memoryUsage(); heaps.push(Math.round(m.heapUsed / 1024)); rss.push(Math.round(m.rss / 1024)); }
    }
    global.gc && global.gc();
    const m = process.memoryUsage(); heaps.push(Math.round(m.heapUsed / 1024)); rss.push(Math.round(m.rss / 1024));
    audit.close();
    const files = readdirSync(dir);
    const traceFiles = files.filter((f) => f.startsWith('trace-')).sort();
    const traceBytes = traceFiles.reduce((s, f) => s + statSync(join(dir, f)).size, 0);
    return { n, heapUsedKiB: heaps, rssKiB: rss, startHeapKiB: heaps[0], endHeapKiB: heaps[heaps.length - 1], maxHeapKiB: Math.max(...heaps), deltaHeapKiB: heaps[heaps.length - 1] - heaps[0], traceFiles, traceBytes, directoryFiles: files.length };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const out = { at: new Date().toISOString(), node: process.version, platform: process.platform, traceCompression: traceCompression(), traceCompressionVaried: traceCompressionVaried(), longRunMemory: longRunMemory() };
process.stdout.write(JSON.stringify(out, null, 2) + '\n');