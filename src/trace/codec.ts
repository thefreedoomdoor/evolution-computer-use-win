// src/trace/codec.ts
// 极简可复原轨迹编解码器（docs/design/session-container-architecture.md §6.1）。
//
// 段文件是 NDJSON，每行一个 JSON 数组：
//   ["h",1,"<t0>"]                                   段头（第一条非空行），t0 是本地 ISO 时间（含时区偏移）
//   ["c",cid,{...}]                                  上下文帧：只在上下文变化时写，cid 从 1 起
//   ["z","+09:00"]                                   时区偏移变化帧：只有偏移变化时才出现
//   ["a",dt,cid,op,args,ok,durMs,shot,reason,result] 动作帧
//
// dt 是相对上一条记录的整数毫秒差（第一条相对 t0）。稀疏规则：上下文对象与 args 只写非默认值；
// 动作帧尾部连续默认值省略，中间的空位用 null 占位。decodeTrace 会补齐 AuditRecord 的 23 个字段。

export interface AuditRecord {
  at: string;
  session: string;
  turn: number;
  tool: string;
  action: string;
  app: string;
  exe: string;
  title: string;
  x: number | null;
  y: number | null;
  x2: number | null;
  y2: number | null;
  double: boolean;
  right: boolean;
  key: string;
  modifiers: number[];
  text: string;
  direction: string;
  seconds: number;
  ok: boolean;
  result: string;
  reason: string;
  shot: string;
  /** 执行通道（如 'session' 表示子会话容器）；旧轨迹没有这两个字段。 */
  mode?: string;
  /** 子会话容器的会话号（mode 为 'session' 时有值）。 */
  sessionId?: number | string;
}

export class TraceCodecError extends Error {
  override name = 'TraceCodecError';
  constructor(message: string) { super(message); }
}

export const TRACE_VERSION = 1;

interface Stamp { ms: number; offsetMin: number; }

const LOCAL_STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{3})([+-])(\d{2}):(\d{2})$/;
const OFFSET_STAMP = /^([+-])(\d{2}):(\d{2})$/;

function parseStamp(text: string): Stamp {
  const m = LOCAL_STAMP.exec(text);
  if (!m) throw new TraceCodecError('时间戳不是本地 ISO 格式：' + text);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const milli = Number(m[7]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, milli);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day
    || date.getUTCHours() !== hour || date.getUTCMinutes() !== minute || date.getUTCSeconds() !== second
    || date.getUTCMilliseconds() !== milli) {
    throw new TraceCodecError('时间戳不是有效的本地日期：' + text);
  }
  const offHour = Number(m[9]);
  const offMinute = Number(m[10]);
  if (offHour > 14 || offMinute > 59 || (offHour === 14 && offMinute !== 0)) {
    throw new TraceCodecError('时区偏移无效：' + text);
  }
  const sign = m[8] === '-' ? -1 : 1;
  const offsetMin = sign * (offHour * 60 + offMinute);
  return { ms: date.getTime() - offsetMin * 60_000, offsetMin };
}

function parseOffset(text: string): number {
  const m = OFFSET_STAMP.exec(text);
  if (!m) throw new TraceCodecError('时区偏移无效：' + text);
  const offHour = Number(m[2]);
  const offMinute = Number(m[3]);
  if (offHour > 14 || offMinute > 59 || (offHour === 14 && offMinute !== 0)) {
    throw new TraceCodecError('时区偏移无效：' + text);
  }
  return (m[1] === '-' ? -1 : 1) * (offHour * 60 + offMinute);
}

const two = (value: number) => String(value).padStart(2, '0');

function formatOffset(offsetMin: number): string {
  const abs = Math.abs(offsetMin);
  return (offsetMin < 0 ? '-' : '+') + two(Math.floor(abs / 60)) + ':' + two(abs % 60);
}

function formatStamp(ms: number, offsetMin: number): string {
  const d = new Date(ms + offsetMin * 60_000);
  const y = String(d.getUTCFullYear()).padStart(4, '0');
  return y + '-' + two(d.getUTCMonth() + 1) + '-' + two(d.getUTCDate()) + 'T'
    + two(d.getUTCHours()) + ':' + two(d.getUTCMinutes()) + ':' + two(d.getUTCSeconds()) + '.'
    + String(d.getUTCMilliseconds()).padStart(3, '0') + formatOffset(offsetMin);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function decodeFail(lineNo: number, detail: string): never {
  throw new TraceCodecError('轨迹解码失败（第 ' + lineNo + ' 行）：' + detail);
}

// ---------------------------------------------------------------------------
// 默认隐私脱敏前置钩子（与 src/audit.ts 的 concealText / concealResult 同文）
// 幂等：已经写成字数标记的文本保持原样，保证「编码→解码」不被二次改写。
// ---------------------------------------------------------------------------

const CONCEALED_TEXT = /^‹已隐去 \d+ 字›$/u;
const CONCEALED_RESULT = /^‹内容已隐去 \d+ 字，不入审计›$/u;
const CONTENT_TOOLS = new Set(['page_read', 'page_eval', 'inbox_read']);
const RESULT_CHARS = 1000;

export function concealTraceText(text: string): string {
  if (!text) return text;
  if (CONCEALED_TEXT.test(text)) return text;
  return '‹已隐去 ' + [...text].length + ' 字›';
}

export function concealTraceResult(tool: string, action: string, result: string): string {
  if (!result) return result;
  if (CONTENT_TOOLS.has(tool) || (tool === 'desktop' && action === 'clipboard')) {
    if (CONCEALED_RESULT.test(result)) return result;
    return '‹内容已隐去 ' + [...result].length + ' 字，不入审计›';
  }
  return result.length > RESULT_CHARS ? result.slice(0, RESULT_CHARS) + '…' : result;
}

/** 默认的隐私脱敏前置钩子：文本永远变成字数标记，页面/信箱/剪贴板结果变成内容字数标记。 */
export function defaultRedactAuditRecord(record: AuditRecord): AuditRecord {
  return {
    ...record,
    text: concealTraceText(record.text),
    result: concealTraceResult(record.tool, record.action, record.result),
  };
}

export type TraceRedactor = (record: AuditRecord) => AuditRecord;

export interface TraceEncoderOptions {
  /** 段头 t0（本地 ISO 带偏移）。不传就用第一条记录的 at。 */
  t0?: string;
  /** 隐私脱敏前置钩子；undefined 用 defaultRedactAuditRecord，null 表示关闭（纯无损往返用）。 */
  redact?: TraceRedactor | null;
}

export interface TraceEncoder {
  /** 把一条 AuditRecord 编码成 1..4 行 NDJSON（每行以 \n 结尾，可整段追加写）。 */
  encode(record: AuditRecord): string;
  /** 已编码的记录数。 */
  readonly count: number;
  /** 段头 t0；还没开始编码时为 null。 */
  readonly t0: string | null;
  /** 清空状态，下一条记录会重新写段头（可复用为一个新段）。 */
  reset(): void;
}

const CONTEXT_FIELDS = ['session', 'turn', 'tool', 'app', 'exe', 'title'] as const;
type TraceContext = Pick<AuditRecord, typeof CONTEXT_FIELDS[number]> & { mode?: string; sessionId?: number | string };

function emptyContext(): TraceContext {
  return { session: '', turn: 0, tool: '', app: '', exe: '', title: '' };
}

function contextOf(record: AuditRecord): TraceContext {
  const context: TraceContext = {
    session: record.session,
    turn: record.turn,
    tool: record.tool,
    app: record.app,
    exe: record.exe,
    title: record.title,
  };
  if (record.mode !== undefined) context.mode = record.mode;
  if (record.sessionId !== undefined) context.sessionId = record.sessionId;
  return context;
}

function contextKey(context: TraceContext): string {
  return JSON.stringify([context.session, context.turn, context.tool, context.app, context.exe, context.title, context.mode ?? null, context.sessionId ?? null]);
}

function sparseContext(context: TraceContext): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  if (context.session !== '') out.session = context.session;
  if (context.turn !== 0) out.turn = context.turn;
  if (context.tool !== '') out.tool = context.tool;
  if (context.app !== '') out.app = context.app;
  if (context.exe !== '') out.exe = context.exe;
  if (context.title !== '') out.title = context.title;
  if (context.mode !== undefined && context.mode !== '') out.mode = context.mode;
  if (context.sessionId !== undefined) out.sessionId = context.sessionId;
  return out;
}

function decodeContext(value: unknown, lineNo: number): TraceContext {
  if (!isPlainObject(value)) decodeFail(lineNo, '上下文必须是对象');
  const out = emptyContext();
  for (const [key, raw] of Object.entries(value)) {
    if (key === 'session' || key === 'tool' || key === 'app' || key === 'exe' || key === 'title') {
      if (typeof raw !== 'string') decodeFail(lineNo, '上下文字段 ' + key + ' 必须是字符串');
      out[key] = raw;
    } else if (key === 'turn') {
      if (!isFiniteNumber(raw)) decodeFail(lineNo, '上下文字段 turn 必须是数字');
      out.turn = raw;
    } else if (key === 'mode') {
      if (typeof raw !== 'string') decodeFail(lineNo, '上下文字段 mode 必须是字符串');
      if (raw !== '') out.mode = raw;
    } else if (key === 'sessionId') {
      if (typeof raw !== 'string' && !isFiniteNumber(raw)) decodeFail(lineNo, '上下文字段 sessionId 必须是字符串或数字');
      out.sessionId = raw;
    } else {
      decodeFail(lineNo, '上下文有未知字段 ' + key);
    }
  }
  return out;
}

function validateAuditRecord(record: AuditRecord): void {
  if (!isPlainObject(record)) throw new TraceCodecError('AuditRecord 必须是对象');
  const r = record as unknown as Record<string, unknown>;
  const strings = ['at', 'session', 'tool', 'action', 'app', 'exe', 'title', 'key', 'text', 'direction', 'result', 'reason', 'shot'];
  for (const field of strings) {
    if (typeof r[field] !== 'string') throw new TraceCodecError('AuditRecord.' + field + ' 必须是字符串');
  }
  if (!isFiniteNumber(r.turn)) throw new TraceCodecError('AuditRecord.turn 必须是数字');
  if (!isFiniteNumber(r.seconds)) throw new TraceCodecError('AuditRecord.seconds 必须是数字');
  for (const field of ['x', 'y', 'x2', 'y2']) {
    if (r[field] !== null && !isFiniteNumber(r[field])) throw new TraceCodecError('AuditRecord.' + field + ' 必须是数字或 null');
  }
  if (typeof r.double !== 'boolean') throw new TraceCodecError('AuditRecord.double 必须是布尔值');
  if (typeof r.right !== 'boolean') throw new TraceCodecError('AuditRecord.right 必须是布尔值');
  if (typeof r.ok !== 'boolean') throw new TraceCodecError('AuditRecord.ok 必须是布尔值');
  if (!Array.isArray(r.modifiers) || !r.modifiers.every(value => isFiniteNumber(value))) {
    throw new TraceCodecError('AuditRecord.modifiers 必须是数字数组');
  }
  if (r.mode !== undefined && typeof r.mode !== 'string') throw new TraceCodecError('AuditRecord.mode 必须是字符串');
  if (r.sessionId !== undefined && typeof r.sessionId !== 'string' && !isFiniteNumber(r.sessionId)) {
    throw new TraceCodecError('AuditRecord.sessionId 必须是字符串或数字');
  }
  parseStamp(record.at);
}

function sparseArgs(record: AuditRecord): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  if (record.x !== null) args.x = record.x;
  if (record.y !== null) args.y = record.y;
  if (record.x2 !== null) args.x2 = record.x2;
  if (record.y2 !== null) args.y2 = record.y2;
  if (record.double) args.double = true;
  if (record.right) args.right = true;
  if (record.key !== '') args.key = record.key;
  if (record.modifiers.length > 0) args.modifiers = record.modifiers;
  if (record.text !== '') args.text = record.text;
  if (record.direction !== '') args.direction = record.direction;
  return args;
}

function encodeActionFrame(record: AuditRecord, dt: number, cid: number): string {
  const args = sparseArgs(record);
  let durMs: number | null = null;
  if (record.seconds !== 0) {
    const ms = record.seconds * 1000;
    if (Number.isInteger(ms) && ms / 1000 === record.seconds) durMs = ms;
    else args.seconds = record.seconds; // 不能用整数毫秒无损表示时，原值放进 args.seconds
  }
  const frame: Array<unknown> = ['a', dt, cid, record.action];
  frame.push(Object.keys(args).length > 0 ? args : null);
  frame.push(record.ok ? true : null);
  frame.push(durMs);
  frame.push(record.shot !== '' ? record.shot : null);
  frame.push(record.reason !== '' ? record.reason : null);
  frame.push(record.result !== '' ? record.result : null);
  while (frame.length > 1 && frame[frame.length - 1] === null) frame.pop();
  return JSON.stringify(frame) + '\n';
}

export function createTraceEncoder(options: TraceEncoderOptions = {}): TraceEncoder {
  const fixedAnchor = options.t0 === undefined ? null : parseStamp(options.t0);
  let started = false;
  let anchorText: string | null = null;
  let lastMs = 0;
  let offsetMin = 0;
  let count = 0;
  let nextCid = 1;
  const cidByContext = new Map<string, number>();

  return {
    get count() { return count; },
    get t0() { return anchorText; },
    reset() {
      started = false;
      anchorText = null;
      lastMs = 0;
      offsetMin = 0;
      count = 0;
      nextCid = 1;
      cidByContext.clear();
    },
    encode(input: AuditRecord): string {
      let record: AuditRecord;
      if (options.redact === null) record = input;
      else if (options.redact === undefined) record = defaultRedactAuditRecord(input);
      else record = options.redact(input);
      if (!isPlainObject(record)) throw new TraceCodecError('隐私脱敏钩子必须返回 AuditRecord');
      validateAuditRecord(record);

      const stamp = parseStamp(record.at);
      let out = '';
      if (!started) {
        const anchor = fixedAnchor ?? stamp;
        anchorText = options.t0 ?? record.at;
        lastMs = anchor.ms;
        offsetMin = anchor.offsetMin;
        started = true;
        out += JSON.stringify(['h', TRACE_VERSION, anchorText]) + '\n';
      }
      if (stamp.offsetMin !== offsetMin) {
        offsetMin = stamp.offsetMin;
        out += JSON.stringify(['z', formatOffset(offsetMin)]) + '\n';
      }
      const dt = stamp.ms - lastMs;
      if (!Number.isInteger(dt)) throw new TraceCodecError('时间差不是整数毫秒：' + record.at);
      lastMs = stamp.ms;

      const context = contextOf(record);
      const key = contextKey(context);
      let cid = cidByContext.get(key);
      if (cid === undefined) {
        cid = nextCid++;
        cidByContext.set(key, cid);
        out += JSON.stringify(['c', cid, sparseContext(context)]) + '\n';
      }
      out += encodeActionFrame(record, dt, cid);
      count += 1;
      return out;
    },
  };
}

/** 把一组 AuditRecord 直接编码成完整轨迹文本（等价于新建 encoder 逐条 encode）。 */
export function encodeTrace(records: readonly AuditRecord[], options: TraceEncoderOptions = {}): string {
  const encoder = createTraceEncoder(options);
  let out = '';
  for (const record of records) out += encoder.encode(record);
  return out;
}

export interface DecodeTraceOptions {
  /** 遇到坏行怎么办：throw（默认，明确报错）/ stop（保留坏行之前的历史记录）/ skip（跳过坏行继续）。 */
  onBadLine?: 'throw' | 'stop' | 'skip';
}

interface DecodeState {
  lastMs: number;
  offsetMin: number;
  contexts: Map<number, TraceContext>;
}

function decodeActionFrame(frame: unknown[], lineNo: number, state: DecodeState): AuditRecord {
  if (frame.length < 4 || frame.length > 10) decodeFail(lineNo, '动作帧长度不对');
  const dt = frame[1];
  if (typeof dt !== 'number' || !Number.isInteger(dt)) decodeFail(lineNo, 'dt 必须是整数');
  const cid = frame[2];
  if (typeof cid !== 'number' || !Number.isInteger(cid)) decodeFail(lineNo, 'cid 必须是整数');
  const context = state.contexts.get(cid);
  if (!context) decodeFail(lineNo, '引用了未定义的上下文 ' + String(cid));
  const action = frame[3];
  if (typeof action !== 'string') decodeFail(lineNo, 'action 必须是字符串');

  let args: Record<string, unknown> = {};
  const rawArgs = frame.length > 4 ? frame[4] : null;
  if (rawArgs !== null && rawArgs !== undefined) {
    if (!isPlainObject(rawArgs)) decodeFail(lineNo, 'args 必须是对象');
    args = rawArgs;
  }
  const known = new Set(['x', 'y', 'x2', 'y2', 'double', 'right', 'key', 'modifiers', 'text', 'direction', 'seconds']);
  for (const key of Object.keys(args)) {
    if (!known.has(key)) decodeFail(lineNo, '不认识的参数 ' + key);
  }
  const numberOrNull = (key: string): number | null => {
    const value = args[key];
    if (value === undefined || value === null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value)) decodeFail(lineNo, '参数 ' + key + ' 必须是数字');
    return value;
  };
  const x = numberOrNull('x');
  const y = numberOrNull('y');
  const x2 = numberOrNull('x2');
  const y2 = numberOrNull('y2');
  const bool = (key: string): boolean => {
    const value = args[key];
    if (value === undefined) return false;
    if (typeof value !== 'boolean') decodeFail(lineNo, '参数 ' + key + ' 必须是布尔值');
    return value;
  };
  const str = (key: string): string => {
    const value = args[key];
    if (value === undefined) return '';
    if (typeof value !== 'string') decodeFail(lineNo, '参数 ' + key + ' 必须是字符串');
    return value;
  };
  let modifiers: number[] = [];
  if (args.modifiers !== undefined) {
    if (!Array.isArray(args.modifiers) || !args.modifiers.every(v => typeof v === 'number' && Number.isFinite(v))) {
      decodeFail(lineNo, '参数 modifiers 必须是数字数组');
    }
    modifiers = args.modifiers as number[];
  }
  let argsSeconds: number | undefined;
  if (args.seconds !== undefined) {
    if (typeof args.seconds !== 'number' || !Number.isFinite(args.seconds)) decodeFail(lineNo, '参数 seconds 必须是数字');
    argsSeconds = args.seconds;
  }
  let durMs = 0;
  if (frame.length > 6 && frame[6] !== null && frame[6] !== undefined) {
    if (typeof frame[6] !== 'number' || !Number.isFinite(frame[6])) decodeFail(lineNo, 'durMs 必须是数字');
    durMs = frame[6];
  }
  const seconds = argsSeconds !== undefined ? argsSeconds : durMs / 1000;
  let ok = false;
  if (frame.length > 5 && frame[5] !== null && frame[5] !== undefined) {
    if (typeof frame[5] !== 'boolean') decodeFail(lineNo, 'ok 必须是布尔值');
    ok = frame[5];
  }
  const optString = (index: number): string => {
    if (frame.length <= index || frame[index] === null || frame[index] === undefined) return '';
    if (typeof frame[index] !== 'string') decodeFail(lineNo, '动作帧字段 ' + index + ' 必须是字符串');
    return frame[index] as string;
  };
  const newMs = state.lastMs + dt;
  state.lastMs = newMs;
  const record: AuditRecord = {
    at: formatStamp(newMs, state.offsetMin),
    session: context.session,
    turn: context.turn,
    tool: context.tool,
    action,
    app: context.app,
    exe: context.exe,
    title: context.title,
    x, y, x2, y2,
    double: bool('double'),
    right: bool('right'),
    key: str('key'),
    modifiers,
    text: str('text'),
    direction: str('direction'),
    seconds,
    ok,
    result: optString(9),
    reason: optString(8),
    shot: optString(7),
  };
  if (context.mode !== undefined) record.mode = context.mode;
  if (context.sessionId !== undefined) record.sessionId = context.sessionId;
  return record;
}

function parseHeaderFrame(frame: unknown[], lineNo: number): Stamp {
  if (frame.length !== 3 || frame[1] !== TRACE_VERSION || typeof frame[2] !== 'string') decodeFail(lineNo, '段头格式不对');
  return parseStamp(frame[2]);
}

export interface TraceDecoder {
  /** 喂一行（不带换行，可带 \r）；返回这一行解出的记录（0 或 1 条）。坏行按 onBadLine 处理。 */
  push(line: string): AuditRecord[];
}

/** 逐行解码器：与 decodeTrace 共用同一套状态机，供流式读取大文件时用（不把整个文件读进内存）。 */
export function createTraceDecoder(options: DecodeTraceOptions = {}): TraceDecoder {
  const mode = options.onBadLine ?? 'throw';
  let lineNo = 0;
  let first = true;
  let started = false;
  let lastMs = 0;
  let offsetMin = 0;
  const contexts = new Map<number, TraceContext>();
  let stopped = false;
  return {
    push(line: string): AuditRecord[] {
      lineNo += 1;
      if (stopped) return [];
      if (first) { first = false; line = line.replace(/^\uFEFF/, ''); }
      const raw = line.trim();
      if (raw === '') return [];
      try {
        let frame: unknown;
        try { frame = JSON.parse(raw); } catch { decodeFail(lineNo, '不是有效 JSON'); }
        if (!Array.isArray(frame)) decodeFail(lineNo, '不是 JSON 数组帧');
        const kind = frame[0];
        if (kind === 'h') {
          if (started) decodeFail(lineNo, '段头重复');
          const stamp = parseHeaderFrame(frame, lineNo);
          started = true;
          lastMs = stamp.ms;
          offsetMin = stamp.offsetMin;
          return [];
        }
        if (!started) decodeFail(lineNo, '缺少段头');
        if (kind === 'c') {
          if (frame.length !== 3) decodeFail(lineNo, '上下文帧长度不对');
          const cid = frame[1];
          if (typeof cid !== 'number' || !Number.isInteger(cid) || cid < 1) decodeFail(lineNo, 'cid 必须是正整数');
          if (contexts.has(cid)) decodeFail(lineNo, '上下文 cid 重复 ' + String(cid));
          contexts.set(cid, decodeContext(frame[2], lineNo));
          return [];
        }
        if (kind === 'z') {
          if (frame.length !== 2 || typeof frame[1] !== 'string') decodeFail(lineNo, '时区帧格式不对');
          offsetMin = parseOffset(frame[1]);
          return [];
        }
        if (kind === 'a') {
          const state: DecodeState = { lastMs, offsetMin, contexts };
          const record = decodeActionFrame(frame, lineNo, state);
          lastMs = state.lastMs;
          return [record];
        }
        decodeFail(lineNo, '未知帧类型 ' + JSON.stringify(kind));
      } catch (error) {
        if (mode === 'throw') throw error;
        if (mode === 'stop') stopped = true;
      }
      return [];
    },
  };
}

export function decodeTrace(text: string, options: DecodeTraceOptions = {}): AuditRecord[] {
  const decoder = createTraceDecoder(options);
  const records: AuditRecord[] = [];
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) records.push(...decoder.push(line));
  return records;
}

/** 统计段文本里的动作帧（步）数；坏行不计。 */
export function countTraceSteps(text: string): number {
  let count = 0;
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    try {
      const frame = JSON.parse(raw);
      if (Array.isArray(frame) && frame[0] === 'a') count += 1;
    } catch { /* 坏行不算步数 */ }
  }
  return count;
}

/** 按 audit-YYYY-MM-DD.jsonl 的字段顺序，把一条记录序列化回 JSONL 的一行（无换行）。 */
export function auditRecordToLine(record: AuditRecord): string {
  const line: Record<string, unknown> = {
    at: record.at, session: record.session, turn: record.turn, tool: record.tool, action: record.action,
    app: record.app, exe: record.exe, title: record.title,
    x: record.x, y: record.y, x2: record.x2, y2: record.y2,
    double: record.double, right: record.right, key: record.key, modifiers: record.modifiers,
    text: record.text, direction: record.direction, seconds: record.seconds,
    ok: record.ok, result: record.result, reason: record.reason, shot: record.shot,
  };
  if (record.mode !== undefined) line.mode = record.mode;
  if (record.sessionId !== undefined) line.sessionId = record.sessionId;
  return JSON.stringify(line);
}

/** 把记录数组还原成完整 audit-YYYY-MM-DD.jsonl 文本（每条一行，末尾带换行）。 */
export function auditRecordsToJsonl(records: readonly AuditRecord[]): string {
  return records.map(auditRecordToLine).join('\n') + (records.length > 0 ? '\n' : '');
}
