// src/audit.ts
// 审计落盘：一天一个 audit-YYYY-MM-DD.jsonl（一行一个 JSON 对象）、审计窗每步读的 audit-live.tsv、
// 以及按策略保留的截图。契约见 docs/design/appearance.md：三个窗口读的同一批文件就在这里。
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { gunzipSync } from 'node:zlib';
import { auditDir, readAppearance, sharedDataDir } from './appearance.ts';
import { errorText } from './shared/faults.ts';
import { ARCHIVE_BYTES_LIMIT, ARCHIVE_STEPS_LIMIT, archiveDueSegments, archiveTraceSegment, localDayKey, readTraceFile } from './trace/archive.ts';
import { gcVisualBlobs, storeVisualBlob } from './trace/cas.ts';
import { auditRecordToLine, createTraceEncoder, decodeTrace, encodeTrace } from './trace/codec.ts';
import type { AuditRecord, TraceEncoder } from './trace/codec.ts';
import { buildVisualDiff, persistVisualDiff, verifyVisualDiff, visualizeDiffManifest } from './trace/visualDiff.ts';
import type { StoredVisualDiffBlob, VisualDiffManifest, VisualDiffTimeline, VisualFrame } from './trace/visualDiff.ts';

/** 视觉差分（trace visual）的共用入口：构建 → 全量校验 → 可选 CAS 持久化 → 纯 JSON 清单。 */
export interface VisualDiffRecord {
  timeline: VisualDiffTimeline;
  manifest: VisualDiffManifest;
  stored: StoredVisualDiffBlob[];
}
export function recordVisualDiff(auditRoot: string, frames: readonly VisualFrame[], options: { keyframeInterval?: number; persist?: boolean } = {}): VisualDiffRecord {
  const timeline = buildVisualDiff(frames, options.keyframeInterval === undefined ? {} : { keyframeInterval: options.keyframeInterval });
  verifyVisualDiff(timeline, frames);
  const stored = options.persist ? persistVisualDiff(timeline, auditRoot) : [];
  return { timeline, manifest: visualizeDiffManifest(timeline), stored };
}

/** 审计里的一条：桌面一动作、或者一次工具调用。字段和 docs/design/appearance.md 里的 JSONL 一致。 */
export interface AuditEntry {
  at: Date; tool: string; action: string; app: string;
  exe?: string; title?: string;
  /** 这一步绑定的目标窗口句柄：审计窗据此显示该窗口的实时缩略（只进 audit-live，不进日文件）。 */
  hwnd?: number;
  x?: number; y?: number; x2?: number; y2?: number;
  double?: boolean; right?: boolean; key?: string; modifiers?: number[];
  text?: string; direction?: string; seconds?: number;
  ok: boolean; result: string;
  /** 这一步为什么做：agent 给的优先，没给就读 activity.json 里最后一段思考。 */
  reason?: string;
  /** 这一步的截图；落不落盘由 appearance.auditLog.screenshots 决定。审计自己会把它存下来。 */
  image?: Buffer;
  /** 执行通道（如 'session' 表示在子会话容器里执行）；不写就是主桌面/后台。 */
  mode?: string;
  /** 子会话容器的会话号（mode 为 'session' 时有值）。 */
  sessionId?: number | string;
  /** 这一步的执行耗时（毫秒），仅在提供时写入审计摘要。 */
  ms?: number;
  /** 机器可读错误码（如 ELEVATED / DESKTOP_BUSY / POLICY_CEILING_EXCEEDED）。 */
  code?: string;
  /** 命中的策略来源（如 app-policies / default-mode）。 */
  policy?: string;
}

export interface AuditOptions {
  /** 覆盖 activity.json 里记的会话和回合（测试、或者宿主自己知道得更准时用）。 */
  session?: string; turn?: number;
  /** activity.json 的位置；默认 `EVOCU_ACTIVITY_FILE` 或 `~/.evolution-computer-use/activity.json`。 */
  activityFile?: string;
  /** 审计目录；默认 appearance 的 auditDir()（`EVOCU_AUDIT_DIR` 或 `~/.evolution-computer-use/audit`）。 */
  dir?: string;
  /** 写不进审计时说的话；审计永远不弄坏一次操作，所以它只记日志。 */
  log?(text: string): void;
}

export interface Audit {
  /** 记一条。写盘、存图、刷审计窗都失败也不会抛。 */
  record(entry: AuditEntry): void;
  /** 不再记了（进程要结束时调用；已经写的都留在盘上）。 */
  close(): void;
  /** 审计目录。 */
  dir(): string;
}

/** 桌面动作和工具调用都往这里记；turns 只看 screenshots() 决定要不要把图交给它。 */
export interface AuditSink { record(entry: AuditEntry): void; screenshots(): boolean }

/** 审计窗一次最多显示这么多行，最新的在最后。 */
const LIVE_ROWS = 40;
/** 原因最多留这么多字（契约如此）。 */
const REASON_CHARS = 500;
/** 结果也只留这么长：page_read 之类一次能给上万字，审计不该跟着涨。 */
const RESULT_CHARS = 1000;
/** activity.json 一秒最多读一次：一屏动作常常连着来。 */
const ACTIVITY_MS = 1000;
/** 保留策略最多一分钟跑一次，启动时先跑一次。 */
const CLEAN_MS = 60_000;
const DAY_MS = 86_400_000;
const LIVE_FILE = 'audit-live.tsv';
const SHOT_DIR = 'shots';
/** 宿主插件写的最近一次思考强度决策：<dataDir>/thinking-effort-state.json（审计目录是 <dataDir>/audit，所以取上一级）。 */
const EFFORT_STATE_FILE = 'thinking-effort-state.json';
/** audit-live.tsv 每行的列数：前 9 列给审计窗，后 3 列是思考强度（mode / applied / reason）。 */
const LIVE_COLUMNS = 12;

const DAY_NAME = /^audit-(\d{4})-(\d{2})-(\d{2})\.jsonl$/;
const SHOT_NAME = /^(\d{4})(\d{2})(\d{2})-\d{6}-\d{3}-\d+\.png$/;
const TRACE_NAME = /^trace-(\d{4}-\d{2}-\d{2})\.(\d+)\.trc(?:\.gz)?$/;

/** activity.json 的读取视图：写侧是宿主插件，字段都可能缺失。 */
type Activity = { sessionId?: string; turn?: number | string; progress?: { reasoning?: string } };

/** audit-live.tsv 的一行。 */
interface LiveRow {
  at: string; ok: boolean; action: string; app: string; detail: string; reason: string; shot: string; hwnd: string; mode: string;
  effortMode: string; effortApplied: string; effortReason: string;
}

/** 思考强度状态文件里审计要的三列；缺失、损坏或不是对象都当没有（三列空字符串）。 */
const NO_EFFORT = { mode: '', applied: '', reason: '' };

const two = (value: number) => String(value).padStart(2, '0');
const three = (value: number) => String(value).padStart(3, '0');

/**
 * What was typed (desktop type / uia setValue) can be a password or a private message. `recent()` already keeps
 * "what she did" without "what she typed"; the on-disk log must match: keep a length marker, never the characters.
 */
function concealText(text: string | undefined): string {
  if (!text) return '';
  return `‹已隐去 ${[...text].length} 字›`;
}

/** Tools whose result carries page/control/message content, success or failure: the log keeps a marker instead of the text. */
const CONTENT_TOOLS = new Set(['page_read', 'page_delta', 'page_batch', 'page_eval', 'inbox_read', 'procedure_run']);

/** A read of a page, the inbox, the clipboard, UIA text, or procedure values carries content; the audit keeps the fact, not it. */
function concealResult(tool: string, action: string, result: string, ok: boolean): string {
  if (!result) return result;
  const isSensitiveAction = tool === 'desktop' && (action === 'clipboard' || (action === 'uia' && ok));
  const isSensitiveTool = CONTENT_TOOLS.has(tool);
  if (isSensitiveTool || isSensitiveAction) {
    return `‹内容已隐去 ${[...result].length} 字，不入审计›`;
  }
  return result.length > RESULT_CHARS ? `${result.slice(0, RESULT_CHARS)}…` : result;
}

/** 本地打卡：HH:mm:ss。 */
function clock(at: Date): string {
  return `${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}`;
}

/** 文件名里的时间戳：YYYYMMDD-HHmmss-SSS。 */
function stamp(at: Date): string {
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}-${three(at.getMilliseconds())}`;
}

/** 契约要的是本地时间带偏移（+08:00），Date.toISOString 却是 UTC。 */
function localIso(at: Date): string {
  const offset = -at.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  const size = Math.abs(offset);
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}:${two(at.getSeconds())}.${three(at.getMilliseconds())}${sign}${two(Math.floor(size / 60))}:${two(size % 60)}`;
}

/** 一天一个文件，按本地时区分。 */
function dayFile(at: Date): string {
  return `audit-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.jsonl`;
}

const dayStart = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/** 截图文件名里的日期；不是截图、或者名字不认识的，用它的 mtime。 */
function shotWhen(file: string, name: string): number {
  const match = SHOT_NAME.exec(name);
  if (match) return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime();
  try { return statSync(file).mtimeMs; } catch { return Date.now(); }
}

const DIRECTIONS: Record<string, string> = { up: '↑', down: '↓', left: '←', right: '→' };
const MODIFIERS: Record<string, string> = { ctrl: 'Ctrl', control: 'Ctrl', shift: 'Shift', alt: 'Alt', win: 'Win', meta: 'Win' };
/** 工具名到审计窗里的中文说法。 */
const TOOL_WORDS: Array<[string, string]> = [
  ['computer_use', '找操作'], ['page_open', '打开网址'], ['page_read', '读页面'], ['page_close', '关闭页面'], ['page_click', '点击页面'],
  ['page_type', '在页面输入'], ['page_press', '页面按键'], ['page_scroll', '滚动页面'], ['page_wait', '等待页面'],
  ['page_shot', '页面截图'], ['page_eval', '跑页面脚本'], ['procedure_run', '运行操作'], ['procedure_save', '保存操作'],
  ['procedure_note', '写目录说明'], ['procedure_routines', '跑例行操作'], ['inbox_read', '看信箱'], ['desktop_mode', '切换桌面模式'],
];

/** 按键写成 Ctrl+S 这样。 */
function pressed(key: string): string {
  const parts = key.split('+').map(part => part.trim()).filter(Boolean);
  const last = parts.pop() ?? '';
  const head = parts.map(part => MODIFIERS[part.toLowerCase()] ?? part).join('+');
  const tail = last.length === 1 ? last.toUpperCase() : last;
  return [head, tail].filter(Boolean).join('+');
}

const point = (x?: number, y?: number) => typeof x === 'number' && typeof y === 'number' ? ` (${x},${y})` : '';

/** 审计窗里的一行话说这一步是什么：点击 (412,238)、按键 Ctrl+S、输入 3 个字、滚动 ↓。 */
export function detailOf(entry: AuditEntry): string {
  switch (entry.action) {
    case 'click': return `${entry.double ? '双击' : entry.right ? '右键' : '点击'}${point(entry.x, entry.y)}`;
    case 'drag': return `拖动${point(entry.x, entry.y)}→(${entry.x2},${entry.y2})`;
    case 'type': {
      const count = [...(entry.text ?? '')].length;
      return count ? `输入 ${count} 个字` : '输入';
    }
    case 'press': return entry.key ? `按键 ${pressed(entry.key)}` : '按键';
    case 'scroll': return `滚动 ${DIRECTIONS[entry.direction ?? ''] ?? entry.direction ?? ''}`.trim();
    case 'move': return `移动鼠标${point(entry.x, entry.y)}`;
    case 'close': return entry.app ? `关闭 ${entry.app}` : '关闭';
    case 'open': return entry.app ? `打开 ${entry.app}` : '打开';
    case 'shot': return '截图';
    case 'zoom': return `放大${point(entry.x, entry.y)}→(${entry.x2},${entry.y2})`;
    case 'record': return typeof entry.seconds === 'number' && entry.seconds > 0 ? `录像 ${entry.seconds} 秒` : '录像';
    case 'review': return '看录好的';
    case 'stop': return '停止录像';
    default: break;
  }
  // 工具调用：action 是「工具名 参数」，这里翻成中文再说一遍。
  const [head, ...rest] = entry.action.split(' ');
  const word = TOOL_WORDS.find(([name]) => name === head)?.[1];
  const line = word ? [word, rest.join(' ')].filter(Boolean).join(' ') : entry.action;
  // 网址之类可以很长；审计窗一行放不下，截一下。
  return line.length > 160 ? `${line.slice(0, 160)}…` : line;
}

/**
 * 审计：把 agent 在用户电脑上做的每一步写成文件，给另外两个窗口看。
 * 任何一步失败都只记日志——审计不能弄坏一次操作。
 */
const testingAuditRoots = new Set<string>();
let testingAuditCleanupInstalled = false;
/** node --test 里没人指定目录时 createAudit 会把审计落到 tmpdir；进程退出时把它删掉，别把硬盘越攒越满。 */
function trackTestingAuditRoot(root: string): void {
  testingAuditRoots.add(root);
  if (testingAuditCleanupInstalled) return;
  testingAuditCleanupInstalled = true;
  process.on('exit', () => {
    for (const dir of testingAuditRoots) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
  });
}

export function createAudit(options: AuditOptions = {}): Audit {
  // 测试进程（node --test）不该往用户真实的审计目录里写：没人指定目录时退到临时目录。
  const testing = !options.dir?.trim() && !process.env.EVOCU_AUDIT_DIR?.trim() && !!process.env.NODE_TEST_CONTEXT;
  const root = options.dir?.trim() || (testing ? join(tmpdir(), `evocu-audit-test-${process.pid}`) : auditDir());
  if (testing) trackTestingAuditRoot(root);
  const log = options.log ?? (() => {});
  const activityFile = options.activityFile?.trim() || process.env.EVOCU_ACTIVITY_FILE?.trim() || join(sharedDataDir(), 'activity.json');
  const livePath = join(root, LIVE_FILE);
  const effortStateFile = join(dirname(root), EFFORT_STATE_FILE);
  let live: LiveRow[] = [];
  let lastClean = 0;
  let closed = false;
  let activity: { at: number; value: Activity | undefined } = { at: 0, value: undefined };
  type TraceState = { day: string; seq: number; encoder: TraceEncoder; bytes: number; records: AuditRecord[] };
  let traceState: TraceState | null = null;

  /** 审计目录得在；建不出来就说一句，这一次不写。 */
  function ensure(): boolean {
    try { mkdirSync(root, { recursive: true }); return true; }
    catch (error) { log(`审计目录建不出来：${errorText(error)}`); return false; }
  }

  /** activity.json：一秒最多读一次，缺文件、正在写、不是 JSON 都不算错。 */
  function remember(): Activity | undefined {
    const now = Date.now();
    if (now - activity.at < ACTIVITY_MS) return activity.value;
    let value: Activity | undefined;
    try {
      const raw = readFileSync(activityFile, 'utf8').replace(/^\uFEFF/, '');
      if (raw.trim()) value = JSON.parse(raw) as Activity;
    } catch { /* 还没有，或者正写到一半 */ }
    activity = { at: now, value };
    return value;
  }

  /** 最近一次思考强度决策：每次记一步读一次（宿主每次决策都会原子改写它）；读不到就三列空，不报错。 */
  function effortState(): { mode: string; applied: string; reason: string } {
    try {
      const raw = readFileSync(effortStateFile, 'utf8').replace(/^\uFEFF/, '');
      if (!raw.trim()) return NO_EFFORT;
      const parsed = JSON.parse(raw) as { mode?: unknown; applied?: unknown; reason?: unknown } | null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return NO_EFFORT;
      return {
        mode: typeof parsed.mode === 'string' ? parsed.mode : '',
        applied: typeof parsed.applied === 'string' ? parsed.applied : '',
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
      };
    } catch { return NO_EFFORT; }
  }

  /** agent 没说原因时，用 activity.json 里最后一段思考。 */
  function reasoning(): string | undefined {
    const text = remember()?.progress?.reasoning;
    if (typeof text !== 'string') return undefined;
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat ? flat.slice(0, REASON_CHARS) : undefined;
  }

  /** 会话、回合：先看调用方，再看 activity.json。 */
  function identity(): { session: string; turn: number } {
    const found = remember();
    const session = options.session?.trim() || (typeof found?.sessionId === 'string' ? found.sessionId : '');
    let turn = options.turn ?? 0;
    if (options.turn === undefined) {
      if (typeof found?.turn === 'number' && Number.isFinite(found.turn)) turn = found.turn;
      else if (typeof found?.turn === 'string' && found.turn.trim() && Number.isFinite(Number(found.turn))) turn = Number(found.turn);
    }
    return { session, turn };
  }

  /** 截图按内容寻址落到 shots/blobs/<sha256-16>.png（同一张图只存一份）；存不下就空着，这一步照记。 */
  function keep(_at: Date, image: Buffer): string {
    try {
      return storeVisualBlob(root, image).shotRef;
    } catch (error) { log(`截图没存下来：${errorText(error)}`); return ''; }
  }

  /** 扫描审计目录里的轨迹段（.trc / .trc.gz），按日期、段序号排。 */
  function traceSegments(): Array<{ name: string; file: string; day: string; seq: number; size: number }> {
    const out: Array<{ name: string; file: string; day: string; seq: number; size: number }> = [];
    for (const name of list(root)) {
      const match = TRACE_NAME.exec(name);
      if (!match) continue;
      const file = join(root, name);
      let size = 0;
      try { size = statSync(file).size; } catch { /* 刚被删掉 */ }
      out.push({ name, file, day: match[1], seq: Number(match[2]), size });
    }
    return out.sort((left, right) => left.day === right.day ? left.seq - right.seq : (left.day < right.day ? -1 : 1));
  }

  /** 从一段轨迹/日文件的原文里抓出所有 shots/… 引用（坏行也能抓，宁可不删）。 */
  function shotRefsInText(text: string): Set<string> {
    const refs = new Set<string>();
    for (const match of text.matchAll(/shots\/[A-Za-z0-9._\/-]+/g)) refs.add(match[0]);
    try {
      for (const record of decodeTrace(text, { onBadLine: 'skip' })) if (record.shot) refs.add(record.shot);
    } catch { /* 正则已兜底 */ }
    return refs;
  }

  /** 读一个文件里的截图引用；读不出来/解压失败返回 null（调用方据此放弃这次回收）。 */
  function shotRefsInFile(file: string): Set<string> | null {
    try {
      const data = readFileSync(file);
      const text = (file.endsWith('.gz') ? gunzipSync(data) : data).toString('utf8');
      return shotRefsInText(text);
    } catch (error) { log(`审计引用读不出来：${errorText(error)}`); return null; }
  }

  /** 所有轨迹段和日 JSONL 里引用到的截图（相对审计目录）。有文件读不出来返回 null。 */
  function referencedShots(): Set<string> | null {
    const refs = new Set<string>();
    const files = traceSegments().map(segment => segment.file);
    for (const name of list(root)) if (DAY_NAME.test(name)) files.push(join(root, name));
    for (const file of files) {
      const found = shotRefsInFile(file);
      if (found === null) return null;
      for (const ref of found) refs.add(ref);
    }
    return refs;
  }

  /** 文件路径 → 审计记录里 shot 的写法：相对审计目录、正斜杠。 */
  function shotRefOf(file: string): string {
    return relative(root, file).replace(/\\/g, '/');
  }

  function nextTraceSeq(day: string): number {
    let max = 0;
    for (const name of list(root)) {
      const match = TRACE_NAME.exec(name);
      if (match && match[1] === day) max = Math.max(max, Number(match[2]));
    }
    return max + 1;
  }

  /**
   * 独占创建当天的新段（O_EXCL）。多进程同一天各自拿号：扫目录的 max+1 只是起点，
   * 撞上已存在的段号就往后挪，保证两个进程不会写进同一个文件。
   */
  function claimTraceSegment(day: string): number {
    let seq = nextTraceSeq(day);
    for (let tries = 0; tries < 10000; tries += 1, seq += 1) {
      try {
        closeSync(openSync(join(root, `trace-${day}.${seq}.trc`), 'wx'));
        return seq;
      } catch (error) {
        if ((error as { code?: string }).code !== 'EEXIST') throw error;
      }
    }
    throw new Error('没有可用的轨迹段号：' + day);
  }

  /** 追加失败后按已落盘的记录重建 encoder，别让没写成功的那条推进上下文/时间基准。 */
  function resetTraceEncoder(state: TraceState): void {
    const file = join(root, `trace-${state.day}.${state.seq}.trc`);
    if (state.bytes === 0) {
      // 一条都还没写进去：这个段是 claimTraceSegment 刚建的空文件，删掉它，下次写重新拿号。
      try { rmSync(file, { force: true }); } catch (error) { log(`空轨迹段没删掉：${errorText(error)}`); }
      if (traceState === state) traceState = null;
    } else {
      // 截掉 appendFileSync 失败留下的半行/残字节，下一次有效帧不能拼在残行后面。
      let regular: boolean | null = null;
      try { regular = statSync(file).isFile(); }
      catch (error) {
        log(`轨迹段读不到：${errorText(error)}`);
        // 段文件已经不在了：别再往一条没有段头的半截文件里追加，下次写新段。
        if (traceState === state) traceState = null;
      }
      if (regular === true) {
        try { truncateSync(file, state.bytes); }
        catch (error) {
          log(`轨迹残行没截掉：${errorText(error)}`);
          // 残行截不掉就放弃这一段：下次写新段，残段原样留着（裁剪不会删读不出来的段）。
          if (traceState === state) traceState = null;
        }
      }
    }
    state.encoder = createTraceEncoder({ redact: null });
    for (const record of state.records) state.encoder.encode(record);
  }

  /** 把一条记录写进当天最新热段；一段到了 512KB / 2048 步就冷归档成 .trc.gz。 */
  function writeTrace(record: AuditRecord, at: Date): void {
    const day = localDayKey(at);
    if (!traceState || traceState.day !== day) {
      if (traceState) closeTraceSegment();
      const seq = claimTraceSegment(day);
      try {
        traceState = { day, seq, encoder: createTraceEncoder({ redact: null }), bytes: 0, records: [] };
      } catch (error) {
        // 新段还没写进任何东西：删掉刚建的空文件，别留空段。
        try { rmSync(join(root, `trace-${day}.${seq}.trc`), { force: true }); } catch { /* 删不掉也不影响抛出原错误 */ }
        throw error;
      }
    }
    let text: string;
    try {
      text = traceState.encoder.encode(record);
      appendFileSync(join(root, `trace-${day}.${traceState.seq}.trc`), text, 'utf8');
    } catch (error) {
      resetTraceEncoder(traceState);
      throw error;
    }
    traceState.bytes += Buffer.byteLength(text, 'utf8');
    traceState.records.push(record);
    if (traceState.bytes > ARCHIVE_BYTES_LIMIT || traceState.encoder.count >= ARCHIVE_STEPS_LIMIT) closeTraceSegment();
  }

  /** 当前热段封口：压成 .trc.gz，校验读出后删原段。失败只记日志（原段还在）。 */
  function closeTraceSegment(): void {
    if (!traceState) return;
    const state = traceState;
    traceState = null;
    try { archiveTraceSegment(join(root, `trace-${state.day}.${state.seq}.trc`)); }
    catch (error) { log(`轨迹段没归档：${errorText(error)}`); }
  }

  /** 字段里不能有 tab 和换行，审计窗按 tab 分列。 */
  const cell = (value: unknown) => String(value ?? '').replace(/[\t\r\n]+/g, ' ').trim();

  /** 先写 .tmp 再 rename：审计窗永远读不到半行。 */
  function flush(): void {
    const tmp = `${livePath}.${process.pid}.tmp`;
    const body = live.map(row => [row.at, row.ok ? '1' : '0', row.action, row.app, row.detail, row.reason, row.shot, row.hwnd, row.mode, row.effortMode, row.effortApplied, row.effortReason].map(cell).join('\t')).join('\n');
    try {
      writeFileSync(tmp, body ? `${body}\n` : '', 'utf8');
      renameSync(tmp, livePath);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* 临时文件删不掉也就算了 */ }
      log(`审计窗那一屏没写上：${errorText(error)}`);
    }
  }

  /** 启动时把上一次留下的行接上，窗口不至于空着。 */
  function loadLive(): void {
    try {
      live = readFileSync(livePath, 'utf8').split(/\r?\n/).filter(line => line.trim()).map(line => {
        const cells = line.split('\t');
        // 旧版本只写 7 列或 9 列：读进来补齐到 12 列，后面的新列空着。
        while (cells.length < LIVE_COLUMNS) cells.push('');
        const [at = '', ok = '', action = '', app = '', detail = '', reason = '', shot = '', hwnd = '', mode = '', effortMode = '', effortApplied = '', effortReason = ''] = cells;
        return { at, ok: ok.trim() === '1', action, app, detail, reason, shot, hwnd, mode, effortMode, effortApplied, effortReason };
      }).slice(-LIVE_ROWS);
    } catch { live = []; }
  }

  function list(dir: string): string[] {
    try { return readdirSync(dir); } catch { return []; }
  }

  function drop(file: string): void {
    try { rmSync(file, { force: true }); }
    catch (error) { log(`删不掉旧审计文件：${errorText(error)}`); }
  }

  /** retentionDays：过期的日文件和对应的截图都删掉（按文件名的日期，名字不认识就看 mtime）。 */
  function pruneDays(days: number): void {
    if (!(days > 0)) return;
    const cutoff = dayStart(new Date()) - (days - 1) * DAY_MS;
    for (const name of list(root)) {
      const legacy = DAY_NAME.exec(name);
      const trace = TRACE_NAME.exec(name);
      let at = 0;
      if (legacy) at = new Date(Number(legacy[1]), Number(legacy[2]) - 1, Number(legacy[3])).getTime();
      else if (trace) { const [year, month, date] = trace[1].split('-').map(Number); at = new Date(year, month - 1, date).getTime(); }
      else continue;
      if (at < cutoff) drop(join(root, name));
    }
    const dir = join(root, SHOT_DIR);
    for (const name of list(dir)) {
      const file = join(dir, name);
      try { if (!statSync(file).isFile()) continue; } catch { continue; }
      if (shotWhen(file, name) < cutoff) drop(file);
    }
  }

  /** 所有截图（旧的 shots/ 顶层 + 新的 shots/blobs/<sha>.png）。 */
  function shotFiles(): Array<{ file: string; size: number; at: number }> {
    const out: Array<{ file: string; size: number; at: number }> = [];
    const dir = join(root, SHOT_DIR);
    for (const name of list(dir)) {
      const file = join(dir, name);
      try { const stat = statSync(file); if (stat.isFile()) out.push({ file, size: stat.size, at: shotWhen(file, name) }); } catch { /* 刚被删掉 */ }
    }
    const blobs = join(dir, 'blobs');
    for (const name of list(blobs)) {
      const file = join(blobs, name);
      try { const stat = statSync(file); if (stat.isFile()) out.push({ file, size: stat.size, at: shotWhen(file, name) }); } catch { /* 刚被删掉 */ }
    }
    return out;
  }

  /** maxScreenshotsMB：超了就从最旧的截图删，但还被轨迹/日文件引用的不删。 */
  function pruneShots(megabytes: number): void {
    if (!(megabytes > 0)) return;
    const files = shotFiles().sort((left, right) => left.at - right.at);
    let total = files.reduce((sum, file) => sum + file.size, 0);
    const limit = megabytes * 1024 * 1024;
    if (total <= limit) return;
    const refs = referencedShots();
    if (refs === null) return; // 有轨迹读不出来：不知道谁还被引用，这次不删截图
    while (total > limit && files.length) {
      const oldest = files.shift()!;
      if (refs.has(shotRefOf(oldest.file))) continue;
      drop(oldest.file);
      total -= oldest.size;
    }
  }

  /** 逐块读文本文件只留最近 kept 条非空行（不把整个文件读进内存）；真砍了才 .tmp 换回。 */
  function trimJsonlTail(file: string, kept: number): void {
    const fd = openSync(file, 'r');
    const decoder = new StringDecoder('utf8');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const ring: string[] = [];
    let carry = '';
    let total = 0;
    const push = (line: string) => {
      const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (!clean.trim()) return;
      ring.push(clean);
      total += 1;
      if (ring.length > kept) ring.shift();
    };
    try {
      for (;;) {
        const read = readSync(fd, buffer, 0, buffer.length, null);
        if (read <= 0) break;
        carry += decoder.write(buffer.subarray(0, read));
        let cut = carry.indexOf('\n');
        while (cut >= 0) {
          push(carry.slice(0, cut));
          carry = carry.slice(cut + 1);
          cut = carry.indexOf('\n');
        }
      }
      carry += decoder.end();
      if (carry) push(carry);
    } finally { closeSync(fd); }
    if (total <= kept) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${ring.join('\n')}\n`, 'utf8');
      renameSync(tmp, file);
    } catch (error) {
      try { rmSync(tmp, { force: true }); } catch { /* 同上 */ }
      log(`旧审计行没删掉：${errorText(error)}`);
    }
  }

  /** maxEntries：一天的行数超了就把最旧的丢掉，留最近的那些。旧 JSONL 走流式读；轨迹段按步数整段/尾段裁。 */
  function pruneEntries(kept: number): void {
    if (!(kept > 0)) return;
    for (const name of list(root)) {
      if (!DAY_NAME.test(name)) continue;
      try { trimJsonlTail(join(root, name), kept); } catch (error) { log(`旧审计行没删掉：${errorText(error)}`); }
    }
    const active = traceState ? `trace-${traceState.day}.${traceState.seq}.trc` : null;
    const segments = traceSegments();
    const days = [...new Set(segments.map(segment => segment.day))].sort();
    for (const day of days) {
      const inDay = segments.filter(segment => segment.day === day);
      // 只有整段严格解码成功的段才算得出步数、才可删可裁；读不出来、有坏行或另一进程正在写的半行段记 null，
      // 永远不删不裁。当前热段算进步数（要保留的额度），但本身不参与删除/裁剪。
      const counts: Array<number | null> = inDay.map(segment => { try { return readTraceFile(segment.file).length; } catch { return null; } });
      const activeIndex = inDay.findIndex(segment => segment.name === active);
      const total = counts.reduce<number>((sum, count) => sum + (count ?? 0), 0);
      let excess = total - kept;
      if (excess <= 0) continue;
      for (let index = 0; index < inDay.length && excess > 0; index += 1) {
        if (index === activeIndex) continue;
        const steps = counts[index];
        if (steps === null) continue;
        if (steps <= excess) {
          drop(inDay[index].file);
          excess -= steps;
          continue;
        }
        try {
          const records = readTraceFile(inDay[index].file);
          const keepTail = records.slice(excess);
          const target = inDay[index].file.endsWith('.gz') ? inDay[index].file.slice(0, -3) : inDay[index].file;
          const temporary = `${target}.${process.pid}.tmp`;
          try {
            writeFileSync(temporary, encodeTrace(keepTail, { redact: null }), 'utf8');
            renameSync(temporary, target);
          } catch (error) {
            try { rmSync(temporary, { force: true }); } catch { /* keep original error */ }
            throw error;
          }
          if (target !== inDay[index].file) drop(inDay[index].file);
        } catch (error) { log(`旧审计行没删掉：${errorText(error)}`); }
        excess = 0;
      }
    }
  }

  /**
   * maxLogMB：日文件（audit-YYYY-MM-DD.jsonl）的总大小超了就删最旧的几天，直到回到上限内。retentionDays 管“多旧”，
   * 这一条管“总共多大”：日志写得多的日子，光靠天数也可能堆出很多。今天这个文件不动（正在写）。
   */
  function pruneTotal(megabytes: number): void {
    if (!(megabytes > 0)) return;
    const today = localDayKey(new Date());
    const byDay = new Map<string, { files: string[]; size: number }>();
    for (const name of list(root)) {
      const legacy = DAY_NAME.exec(name);
      const trace = TRACE_NAME.exec(name);
      const day = legacy ? `${legacy[1]}-${legacy[2]}-${legacy[3]}` : trace ? trace[1] : '';
      if (!day || day === today) continue;
      const file = join(root, name);
      let size = 0;
      try { size = statSync(file).size; } catch { /* 刚被删掉 */ }
      const group = byDay.get(day) ?? { files: [], size: 0 };
      group.files.push(file);
      group.size += size;
      byDay.set(day, group);
    }
    const days = [...byDay.entries()].sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0);
    let total = days.reduce((sum, [, group]) => sum + group.size, 0);
    const limit = megabytes * 1024 * 1024;
    for (const [, group] of days) {
      if (total <= limit) break;
      for (const file of group.files) drop(file);
      total -= group.size;
    }
  }

  /** 只留仍被存活轨迹段引用的 CAS 截图（shots/blobs/<sha>.png）。 */
  function sweepBlobs(): void {
    try {
      if (!existsSync(join(root, 'shots', 'blobs'))) return; // 没有 CAS 截图可回收，别去扫一堆日志
      const refs = referencedShots();
      if (refs === null) return; // 有段读不出来：不知道它引用了哪些 blob，这次不回收
      gcVisualBlobs(root, [...refs]);
    } catch (error) { log(`旧截图没清掉：${errorText(error)}`); }
  }

  /** 保留策略：启动一次，之后最多每分钟一次。 */
  function clean(): void {
    try {
      if (!ensure()) return;
      const settings = readAppearance().auditLog;
      pruneDays(settings.retentionDays);
      pruneShots(settings.maxScreenshotsMB);
      try { archiveDueSegments(root); } catch (error) { log(`轨迹段没归档：${errorText(error)}`); }
      if (traceState && !existsSync(join(root, `trace-${traceState.day}.${traceState.seq}.trc`))) traceState = null;
      pruneEntries(settings.maxEntries);
      pruneTotal(settings.maxLogMB);
      sweepBlobs();
    } catch (error) { log(`审计清理没做完：${errorText(error)}`); }
  }

  ensure();
  loadLive();
  lastClean = Date.now();
  clean();

  return {
    dir: () => root,
    record(entry: AuditEntry): void {
      if (closed) return;
      try {
        const settings = readAppearance().auditLog;
        if (!settings.enabled || !ensure()) return;
        const at = entry.at instanceof Date ? entry.at : new Date();
        const given = entry.reason?.trim();
        const reason = given ? given.replace(/\s+/g, ' ').trim().slice(0, REASON_CHARS) : reasoning();
        const shot = entry.image && settings.screenshots ? keep(at, entry.image) : '';
        const tags = [
          entry.code?.trim(),
          entry.policy?.trim() ? `policy:${entry.policy.trim()}` : '',
          typeof entry.ms === 'number' && Number.isFinite(entry.ms) && entry.ms >= 0 ? `${Math.round(entry.ms)}ms` : '',
        ].filter(Boolean);
        const tagText = tags.length ? `[${tags.join(' · ')}]` : '';
        const concealed = concealResult(entry.tool, entry.action, entry.result, entry.ok === true);
        // procedure_run keeps its error-code / duration tags even when the payload is concealed: the step outcome
        // stays debuggable without persisting page text.
        const result = concealed.startsWith('‹内容已隐去')
          ? (entry.tool === 'procedure_run' && tagText ? `${tagText} ${concealed}` : concealed)
          : (tagText ? `${tagText}${concealed ? ` ${concealed}` : ''}` : concealed);
        const { session, turn } = identity();
        const record: AuditRecord = {
          at: localIso(at), session, turn, tool: entry.tool, action: entry.action, app: entry.app,
          exe: entry.exe ?? '', title: entry.title ?? '',
          x: entry.x ?? null, y: entry.y ?? null, x2: entry.x2 ?? null, y2: entry.y2 ?? null,
          double: entry.double === true, right: entry.right === true,
          key: entry.key ?? '', modifiers: entry.modifiers ?? [], text: concealText(entry.text),
          direction: entry.direction ?? '', seconds: entry.seconds ?? 0,
          ok: entry.ok === true, result, reason: reason ?? '', shot,
        };
        if (typeof entry.mode === 'string' && entry.mode !== '') record.mode = entry.mode;
        if (entry.sessionId !== undefined) record.sessionId = entry.sessionId;
        try { appendFileSync(join(root, dayFile(at)), auditRecordToLine(record) + '\n', 'utf8'); }
        catch (error) { log(`审计没写进去：${errorText(error)}`); }
        try { writeTrace(record, at); }
        catch (error) { log(`审计没写进去：${errorText(error)}`); }
        const baseDetail = detailOf(entry);
        const detail = tags.length ? `${baseDetail} · ${tags.join(' · ')}` : baseDetail;
        const effort = effortState();
        live.push({ at: clock(at), ok: entry.ok === true, action: entry.action, app: entry.app, detail, reason: reason ?? '', shot, hwnd: typeof entry.hwnd === 'number' && entry.hwnd > 0 ? String(entry.hwnd) : '', mode: typeof entry.mode === 'string' ? entry.mode : '', effortMode: effort.mode, effortApplied: effort.applied, effortReason: effort.reason });
        if (live.length > LIVE_ROWS) live = live.slice(-LIVE_ROWS);
        flush();
        if (Date.now() - lastClean >= CLEAN_MS) { lastClean = Date.now(); clean(); }
      } catch (error) { log(`审计出错了：${errorText(error)}`); }
    },
    close(): void { closed = true; },
  };
}
