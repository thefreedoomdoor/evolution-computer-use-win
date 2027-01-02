#!/usr/bin/env node
import { createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { createComputerUse } from './computer.ts';
import { cleanupRuntimeData } from './browser/runtime.ts';
import { formatDoctorReport, runDoctor } from './doctor.ts';
import { auditDir } from './appearance.ts';
import type { DesktopMode } from './desktop/mode.ts';
import { resolveBootDesktopMode, startupDesktopMode } from './desktop/modeFile.ts';
import { STOPPED } from './desktop/turns.ts';
import { INSTRUCTIONS } from './instructions.ts';
import { serveMcp } from './mcp/server.ts';
import { SESSION_PREVIEW_CONTROL_FILE, startSessionControlServer } from './desktop/sessionControl.ts';
import { startThoughtOverlay } from './desktop/overlay.ts';
import { auditRecordToLine, auditRecordsToJsonl, createTraceDecoder } from './trace/codec.ts';
import type { AuditRecord } from './trace/codec.ts';
import { localDayKey } from './trace/archive.ts';
import { distillProcedure } from './trace/distill.ts';
import type { DistillOptions } from './trace/distill.ts';
import { reconstructVisualFrame } from './trace/visualDiff.ts';
import type { VisualFrame } from './trace/visualDiff.ts';
import { recordVisualDiff } from './audit.ts';
import type { Computer } from './procedures/format.ts';
import { errorText, Faults } from './shared/faults.ts';

const HELP = `evolution-computer-use-win：会自己进化的电脑操作插件（MCP 服务器）

用法：
  evolution-computer-use-win [serve] [选项]   以 MCP（stdio）方式运行，给 Agent 用
  evolution-computer-use-win resume [选项]    用户按了「停下」之后，解除停下
  evolution-computer-use-win routines [选项]  跑一遍例行操作（onAlarm），打印结果，给定时任务用
  evolution-computer-use-win status [选项]    列出学会的操作
  evolution-computer-use-win init [选项]      扫描软件位置、自测电脑操作，写一份报告
  evolution-computer-use-win doctor [选项]    导出脱敏一键诊断报告（Node/Chromium/桌面/桥接/例行任务）
  evolution-computer-use-win cleanup [选项]   关闭内置 Chromium 进程并清理隔离 profile/cache（卸载用）
  evolution-computer-use-win trace export [选项]  还原某天的轨迹：audit jsonl（默认）或可读回放 md
  evolution-computer-use-win trace distill [选项]  把某天的紧凑轨迹蒸馏成 procedure 草稿 JSON
  evolution-computer-use-win trace visual [选项]   用 RGBA 帧目录生成、校验并持久化视觉差分时间线

选项：
  --data <目录>         数据目录，默认 ~/.evolution-computer-use
  --procedures <目录>   操作目录，默认 <数据目录>/procedures（几个 Agent 共用学会的操作就指向同一处）
  --profile <目录>      浏览器隔离 profile 目录，默认 <数据目录>/browser（含登录态）
  --desktop <模式>      off（默认）｜background（后台：投递输入，不动鼠标）｜session（子会话：独立桌面，不占主桌面键鼠）｜foreground（前台 L3：真鼠标键盘，启动时确认管理员权限并经提示音+非抢焦点通知授权）
  --date <日期>         trace export / distill 的日期，YYYY-MM-DD（默认有轨迹的日期）
  --format <格式>       trace export 的输出：jsonl（默认，等价于 audit-YYYY-MM-DD.jsonl）或 md（可读回放）
  --where <模式>        trace distill 的草稿 where：desktop（默认）｜screen｜session
  --session <id>        trace distill 只看这个会话的轨迹
  --tool <名字>         trace distill 只看这个工具名的轨迹
  --frames <目录>       trace visual 的 RGBA 帧目录（*.rgba，按文件名排序）
  --width <像素>        trace visual 的帧宽
  --height <像素>       trace visual 的帧高
  --interval <步数>     trace visual 的关键帧间隔（默认 20）
  --step <步>           trace visual 复原第几步并写到 --out
  --out <文件>          trace visual 的原始 RGBA 输出文件（--step 时必填）
  --persist             trace visual 把关键帧/补丁字节存进 audit 的 shots/blobs CAS
  --name <名字>         操作时屏幕顶上提示里的名字，默认 AI
  --inbox-ignore <名单> 信箱不报的程序，逗号分隔（比如已经有自己通道的微信）
  --no-inbox            桌面控制开着时也不看任务栏
  --no-messages         操作读到的消息不记进 <数据目录>/messages.jsonl
  --no-overlay          不启动右上角的思考/步骤浮窗（默认开，随 DSH 插件设置）
  --lazy-tools          工具分两批：先只出 computer_use/desktop_mode，调用 computer_use 后再加载全部（省每轮 token）
  --skip-selftest       init 时只扫描，不跑自测
  --network             init 自测允许访问外网（默认只用本地测试页）
  --json                init 结果以 JSON 打印
  -h, --help            显示这段说明`;

const STOP_FILE = 'desktop-stopped';
type Options = { data: string; dataGiven: boolean; procedures?: string; profile?: string; desktop: string; name?: string; inbox: boolean; ignore: string[]; messages: boolean; overlay: boolean; selftest: boolean; network: boolean; json: boolean; lazy: boolean; date?: string; format?: string; where?: string; session?: string; tool?: string; frames?: string; width?: string; height?: string; interval?: string; step?: string; out?: string; persist?: boolean };

function parse(argv: string[]): { command: string; options: Options } {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true, strict: true,
    options: {
      data: { type: 'string' }, procedures: { type: 'string' }, profile: { type: 'string' }, desktop: { type: 'string' }, name: { type: 'string' },
      date: { type: 'string' }, format: { type: 'string' },
      where: { type: 'string' }, session: { type: 'string' }, tool: { type: 'string' }, frames: { type: 'string' },
      width: { type: 'string' }, height: { type: 'string' }, interval: { type: 'string' }, step: { type: 'string' }, out: { type: 'string' },
      persist: { type: 'boolean' },
      'inbox-ignore': { type: 'string' }, 'no-inbox': { type: 'boolean' }, 'no-messages': { type: 'boolean' },
      'no-overlay': { type: 'boolean' }, 'skip-selftest': { type: 'boolean' },
      network: { type: 'boolean' }, json: { type: 'boolean' }, 'lazy-tools': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) { process.stdout.write(`${HELP}\n`); process.exit(0); }
  const first = positionals[0] ?? 'serve';
  const trace = first === 'trace';
  if (trace) {
    if (positionals.length !== 2 || !['export', 'distill', 'visual'].includes(positionals[1] ?? '')) throw new Error(`不认识的命令：${positionals.join(' ')}`);
  } else if (!['serve', 'resume', 'routines', 'status', 'init', 'doctor', 'cleanup'].includes(first) || positionals.length > 1) {
    throw new Error(`不认识的命令：${positionals.join(' ')}`);
  }
  const command = trace ? `trace ${positionals[1]}` : first;
  const desktop = values.desktop ?? 'off';
  if (!['off', 'background', 'session', 'foreground'].includes(desktop)) throw new Error('--desktop 只能是 off、background、session 或 foreground');
  const format = values.format ?? 'jsonl';
  if (command === 'trace export' && format !== 'jsonl' && format !== 'md') throw new Error('--format 只能是 jsonl 或 md');
  if ((command === 'trace export' || command === 'trace distill') && values.date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(values.date)) throw new Error('--date 要写成 YYYY-MM-DD');
  if (values.where !== undefined && !['desktop', 'screen', 'session'].includes(values.where)) throw new Error('--where 只能是 desktop、screen 或 session');
  return {
    command,
    options: {
      data: resolve(values.data ?? join(homedir(), '.evolution-computer-use')), dataGiven: values.data !== undefined,
      ...(values.procedures ? { procedures: resolve(values.procedures) } : {}), ...(values.profile ? { profile: resolve(values.profile) } : {}),
      desktop, ...(values.name ? { name: values.name } : {}), inbox: !values['no-inbox'], messages: !values['no-messages'],
      overlay: !values['no-overlay'],
      lazy: Boolean(values['lazy-tools']) || /^(1|true|yes)$/i.test(process.env.EVOCU_LAZY_TOOLS ?? ''),
      selftest: !values['skip-selftest'], network: Boolean(values.network), json: Boolean(values.json),
      ...(values.date !== undefined ? { date: values.date } : {}), format,
      ...(values.where !== undefined ? { where: values.where } : {}), ...(values.session !== undefined ? { session: values.session } : {}), ...(values.tool !== undefined ? { tool: values.tool } : {}),
      ...(values.frames !== undefined ? { frames: values.frames } : {}), ...(values.width !== undefined ? { width: values.width } : {}), ...(values.height !== undefined ? { height: values.height } : {}),
      ...(values.interval !== undefined ? { interval: values.interval } : {}), ...(values.step !== undefined ? { step: values.step } : {}), ...(values.out !== undefined ? { out: values.out } : {}),
      persist: Boolean(values.persist),
      ignore: (values['inbox-ignore'] ?? '').split(/[,，]/).map(name => name.trim()).filter(Boolean),
    },
  };
}

interface TraceFile { date: string; seq: number; path: string }

function traceFiles(dir: string): TraceFile[] {
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  const files: TraceFile[] = [];
  for (const name of names) {
    const match = /^trace-(\d{4}-\d{2}-\d{2})\.(\d+)\.trc(?:\.gz)?$/.exec(name);
    if (match) files.push({ date: match[1], seq: Number(match[2]), path: join(dir, name) });
  }
  return files.sort((a, b) => a.date === b.date ? a.seq - b.seq : (a.date < b.date ? -1 : 1));
}

/** trace 命令读的审计目录：显式 --data 时用 <数据目录>/audit；没给时沿用 auditDir()（认 EVOCU_AUDIT_DIR）。 */
function traceDir(options: Options): string {
  return options.dataGiven ? join(options.data, 'audit') : auditDir();
}

/** 逐行读文本文件，不把整个文件读进内存；读盘错误直接从 for await 抛出，不会悄悄读成空。 */
async function* streamLines(path: string): AsyncGenerator<string> {
  const source = createReadStream(path, { encoding: 'utf8' });
  let pending = '';
  try {
    for await (const chunk of source) {
      pending += chunk as string;
      let cut = pending.indexOf('\n');
      while (cut >= 0) {
        yield pending.slice(0, cut).replace(/\r$/, '');
        pending = pending.slice(cut + 1);
        cut = pending.indexOf('\n');
      }
    }
    const last = pending.replace(/\r$/, '');
    if (last) yield last;
  } finally { source.destroy(); }
}

/** 流式解码一个 .trc/.trc.gz：逐行喂给解码器，坏行跳过，不因一条残行丢掉整天；解压/读盘错误明确报出。 */
async function streamTraceFile(path: string, onRecord: (record: AuditRecord) => void): Promise<void> {
  const source = createReadStream(path);
  const gunzip = path.endsWith('.gz') ? createGunzip() : null;
  const input = gunzip ? source.pipe(gunzip) : source;
  const reader = createInterface({ input, crlfDelay: Infinity });
  const decoder = createTraceDecoder({ onBadLine: 'skip' });
  let fail: (error: unknown) => void = () => {};
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  const onError = (error: unknown) => fail(error);
  source.on('error', onError);
  if (gunzip) gunzip.on('error', onError);
  input.on('error', onError);
  reader.on('error', onError);
  const consume = (async () => {
    for await (const line of reader) for (const record of decoder.push(line)) onRecord(record);
  })();
  try { await Promise.race([consume, failed]); }
  catch (error) { throw new Error(`轨迹读不出来：${path}（${errorText(error)}）`); }
  finally { reader.close(); source.destroy(); gunzip?.destroy(); await consume.catch(() => {}); }
}

/** 旧 JSONL 的一行 → 记录；坏行/不是对象就跳过（一条残行不拖累整天）。 */
function parseLegacyRecord(line: string): AuditRecord | null {
  const raw = line.trim();
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value) && typeof (value as { at?: unknown }).at === 'string') return value as AuditRecord;
  } catch { /* 坏行跳过 */ }
  return null;
}

/**
 * 双写去重键。旧轨迹会把 text/result 脱敏或截断，JSONL 与轨迹只有去掉这两项才可能对齐；
 * 但同一毫秒同动作、文本不同的两条记录（如两次 type）不能只靠这个键抵消，
 * 所以先按整条记录精确匹配（新轨迹 `redact: null` 与 JSONL 原文一致），未命中再退回宽松键。
 */
function overlapKey(record: AuditRecord): string {
  return auditRecordToLine({ ...record, text: '', result: '' });
}
function exactOverlapKey(record: AuditRecord): string {
  return auditRecordToLine(record);
}
const CONCEALED_TEXT = /^‹已隐去 \d+ 字›$/u;
const CONCEALED_RESULT = /^‹内容已隐去 \d+ 字，不入审计›$/u;
/** 旧轨迹会把内容换成字数标记；只有这种记录才允许退回不含 text/result 的宽松键。 */
function isRedactedTrace(record: AuditRecord): boolean {
  return CONCEALED_TEXT.test(record.text) || CONCEALED_RESULT.test(record.result);
}
function decrement(map: Map<string, number>, key: string): boolean {
  const left = map.get(key) ?? 0;
  if (left <= 0) return false;
  if (left === 1) map.delete(key); else map.set(key, left - 1);
  return true;
}

function traceDates(dir: string, files: TraceFile[]): string[] {
  const dates = new Set(files.map(file => file.date));
  try {
    for (const name of readdirSync(dir)) { const match = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name); if (match) dates.add(match[1]); }
  } catch { /* 目录不存在时由调用方报错 */ }
  return [...dates].sort();
}

/**
 * 一天的全部记录：旧 JSONL（兼容只有 JSONL 的日子）+ 轨迹段（流式解码，坏行跳过）。
 * 双写之后两边有同一批记录：JSONL 里已经有的逐条抵消，只补 JSONL 没写进去的轨迹行，不重复导出/蒸馏。
 */
async function dayRecords(dir: string, date: string, files: TraceFile[]): Promise<AuditRecord[]> {
  const records: AuditRecord[] = [];
  const writtenExact = new Map<string, number>();
  const writtenLoose = new Map<string, number>();
  const legacyFile = join(dir, `audit-${date}.jsonl`);
  if (existsSync(legacyFile)) {
    for await (const line of streamLines(legacyFile)) {
      const record = parseLegacyRecord(line);
      if (!record) continue;
      records.push(record);
      const exact = exactOverlapKey(record);
      writtenExact.set(exact, (writtenExact.get(exact) ?? 0) + 1);
      const loose = overlapKey(record);
      writtenLoose.set(loose, (writtenLoose.get(loose) ?? 0) + 1);
    }
  }
  for (const file of files.filter(item => item.date === date)) {
    await streamTraceFile(file.path, (record) => {
      const exact = exactOverlapKey(record);
      const loose = overlapKey(record);
      if (decrement(writtenExact, exact)) { decrement(writtenLoose, loose); return; }
      if (isRedactedTrace(record) && decrement(writtenLoose, loose)) return;
      records.push(record);
    });
  }
  return records;
}

function markdownTrace(date: string, records: AuditRecord[]): string {
  const lines = [`# 审计回放 ${date}`, '', `共 ${records.length} 步。`, ''];
  records.forEach((record, index) => {
    lines.push(`## ${index + 1}. ${record.at} · ${record.action}${record.app ? ` · ${record.app}` : ''}`);
    lines.push(`- 工具：${record.tool}${record.turn ? ` · 第 ${record.turn} 回合` : ''}${record.session ? ` · 会话 ${record.session}` : ''}`);
    const channel = record.mode === 'session' ? `子会话容器${record.sessionId !== undefined ? ` #${record.sessionId}` : ''}` : (record.mode ?? '');
    if (channel) lines.push(`- 通道：${channel}`);
    lines.push(`- 结果：${record.ok ? '成功' : '失败'}：${record.result || '（无）'}`);
    if (record.reason) lines.push(`- 原因：${record.reason}`);
    if (record.shot) lines.push(`- 截图：${record.shot}`);
    const args: string[] = [];
    if (record.x !== null) args.push(`坐标 (${record.x}, ${record.y ?? 0})`);
    if (record.x2 !== null) args.push(`到 (${record.x2}, ${record.y2 ?? 0})`);
    if (record.key) args.push(`按键 ${record.key}`);
    if (record.text) args.push(`文字「${record.text}」`);
    if (record.direction) args.push(`方向 ${record.direction}`);
    if (record.seconds) args.push(`${record.seconds} 秒`);
    if (args.length) lines.push(`- 参数：${args.join('；')}`);
    lines.push('');
  });
  return `${lines.join('\n')}\n`;
}

async function exportTrace(options: Options): Promise<void> {
  const dir = traceDir(options);
  const files = traceFiles(dir);
  const dates = traceDates(dir, files);
  const list = options.date ? [options.date] : dates;
  if (!list.length) throw new Error(`没有可导出的轨迹：${dir}（今天是 ${localDayKey(new Date())}）`);
  let emitted = 0;
  for (const date of list) {
    const records = await dayRecords(dir, date, files);
    if (!records.length) continue;
    emitted += records.length;
    process.stdout.write(options.format === 'md' ? markdownTrace(date, records) : auditRecordsToJsonl(records));
  }
  if (!emitted) throw new Error(`没找到 ${options.date ?? '任何日期'} 的审计记录：${dir}`);
}

async function traceDistill(options: Options): Promise<void> {
  const dir = traceDir(options);
  const files = traceFiles(dir);
  const dates = traceDates(dir, files);
  const list = options.date ? [options.date] : dates;
  if (!list.length) throw new Error(`没有可蒸馏的轨迹：${dir}`);
  const records: AuditRecord[] = [];
  for (const date of list) records.push(...await dayRecords(dir, date, files));
  if (!records.length) throw new Error(`没找到 ${options.date ?? '任何日期'} 的轨迹：${dir}`);
  const distill: DistillOptions = {
    where: (options.where ?? 'desktop') as Computer,
    ...(options.name !== undefined ? { name: options.name } : {}),
    ...(options.session !== undefined ? { session: options.session } : {}),
    ...(options.tool !== undefined ? { tool: options.tool } : {}),
  };
  process.stdout.write(`${JSON.stringify(distillProcedure(records, distill), null, 2)}\n`);
}

function positiveInteger(value: string, label: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`${label} 必须是正整数`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`${label} 必须是正整数`);
  return number;
}

async function traceVisual(options: Options): Promise<void> {
  const framesDir = options.frames;
  if (!framesDir) throw new Error('trace visual 需要 --frames <目录>');
  if (options.width === undefined || options.height === undefined) throw new Error('trace visual 需要 --width 和 --height');
  const width = positiveInteger(options.width, '--width');
  const height = positiveInteger(options.height, '--height');
  const interval = options.interval === undefined ? undefined : positiveInteger(options.interval, '--interval');
  let names: string[] = [];
  try { names = readdirSync(framesDir).filter(name => name.endsWith('.rgba')).sort(); } catch { throw new Error(`读不了帧目录：${framesDir}`); }
  if (!names.length) throw new Error(`帧目录里没有 .rgba 文件：${framesDir}`);
  const frames: VisualFrame[] = names.map(name => {
    const data = readFileSync(join(framesDir, name));
    if (data.length !== width * height * 4) throw new Error(`帧 ${name} 的字节数不对：应是 ${width * height * 4}，实际 ${data.length}`);
    return { width, height, data: new Uint8Array(data) };
  });
  const record = recordVisualDiff(traceDir(options), frames, { ...(interval === undefined ? {} : { keyframeInterval: interval }), persist: Boolean(options.persist) });
  if (options.step !== undefined) {
    if (!options.out) throw new Error('trace visual --step 需要 --out <文件>');
    if (!/^\d+$/.test(options.step)) throw new Error('--step 必须是非负整数');
    const step = Number(options.step);
    if (!Number.isSafeInteger(step)) throw new Error('--step 必须是非负整数');
    writeFileSync(options.out, reconstructVisualFrame(record.timeline, step).data);
  }
  process.stdout.write(`${JSON.stringify(record.manifest, null, 2)}\n`);
}

const log = (text: string) => { process.stderr.write(`[evolution-computer-use-win] ${text}\n`); };
const version = () => (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

function open(options: Options, hooks: { onToolsChanged?(): void; onHalt?(): void; isStopped?(): boolean } = {}) {
  mkdirSync(options.data, { recursive: true });
  return createComputerUse({
    dataDir: options.data, auditDir: traceDir(options), ...(options.procedures ? { proceduresDir: options.procedures } : {}), ...(options.profile ? { profileDir: options.profile } : {}),
    ...(options.name ? { name: options.name } : {}), ...(options.messages ? {} : { messages: false as const }),
    inbox: options.inbox ? { ignore: options.ignore } : false,
    faults: new Faults((key, text) => log(text === undefined ? `已恢复：${key}` : `故障（${key}）：${text}`)),
    log,
    ...hooks,
  });
}

/**
 * The MCP server. The user's stop is a file in the data folder, so it outlasts a restart of the agent that was
 * stopped; `resume` deletes it, and the next call finds it gone and lets the agent use the computer again.
 */
async function serve(options: Options): Promise<void> {
  const stopFile = join(options.data, STOP_FILE);
  const resumeHint = `（解除：用户在终端运行 npx -y evolution-computer-use-win resume${options.data === resolve(join(homedir(), '.evolution-computer-use')) ? '' : ` --data "${options.data}"`}）`;
  let server: ReturnType<typeof serveMcp> | undefined;
  const computer = open(options, {
    onToolsChanged: () => server?.toolsChanged(),
    onHalt: () => { try { writeFileSync(stopFile, new Date().toISOString()); } catch (error) { log(`没能记下停下：${errorText(error)}`); } },
    isStopped: () => existsSync(stopFile),
  });
  server = serveMcp({
    tools: computer.tools,
    async call(name, args, signal) {
      if (computer.halted() && !existsSync(stopFile)) computer.release();
      try { return await computer.call(name, args, signal); }
      catch (error) { throw new Error(errorText(error).includes(STOPPED) ? `${errorText(error)}${resumeHint}` : errorText(error), { cause: error }); }
    },
  }, { input: process.stdin, output: process.stdout, log },
    { name: 'evolution-computer-use-win', version: version(), instructions: options.lazy ? `${INSTRUCTIONS}\n\n（工具分两批：先用 computer_use 说明要操作的程序或网站，加载全部工具——page_*、procedure_*、desktop；加载后会通知你重新列举。）` : INSTRUCTIONS },
    options.lazy ? { lazy: { bootstrap: ['computer_use', 'desktop_mode'], expandOn: ['computer_use', 'desktop_mode'] } } : undefined);

  // 设置页保存的选择优先于 --desktop 的默认值：插件每次启动都会把 Config 的 desktopMode 当 --desktop 传进来，
  // 若照用它就会把用户上次在设置页选好的模式文件覆写成默认的 background。
  const savedMode = startupDesktopMode(options.data, options.desktop as DesktopMode);
  const bootPlan = resolveBootDesktopMode(savedMode, existsSync(stopFile));
  if (bootPlan.action === 'halt') {
    // 处于停机状态时绝不在启动阶段自动拉起子会话或前台 UAC 助手（避免无故创建子会话触发 Steam 等启动项）。
    computer.halt();
    if (bootPlan.savedMode !== 'off') log(`检测到停机标记（${STOP_FILE}），启动时跳过自动进入 ${bootPlan.savedMode} 模式。`);
  } else if (bootPlan.action === 'fallback-background') {
    // 启动 DSH 绝不自动拉起 session 子会话或 foreground UAC 助手：
    // 安全回落到 background（remember: false，不改用户的 desktop-mode.json），需要时再按需切入。
    log(`检测到保存的桌面模式为 ${bootPlan.savedMode}；为避免启动时拉起子会话或触发前台授权，本次启动先以 background 模式就绪（未修改配置文件），需要时请按需切入 ${bootPlan.savedMode}。`);
    void computer.setDesktopMode(bootPlan.target, { remember: false }).then(why => {
      if (why) { log(why); return; }
      if (existsSync(stopFile)) computer.halt();
    }).catch(error => { log(`启动应用 background 模式失败：${errorText(error)}`); });
  } else if (bootPlan.action === 'apply') {
    // 启动自动应用不写回模式文件：应用失败时实际模式会退回 background，写回就等于抹掉用户保存的选择。
    void computer.setDesktopMode(bootPlan.target, { remember: false }).then(why => {
      if (why) { log(why); return; }
      if (existsSync(stopFile)) computer.halt();
    }).catch(error => { log(`启动应用桌面模式失败：${errorText(error)}`); });
  }
  // 设置页预览控制桥常驻在 CLI 进程里：没有活动子会话时点「打开预览」，由它按需拉起临时预览会话。
  let previewControl: Awaited<ReturnType<typeof startSessionControlServer>> | undefined;
  try {
    previewControl = await startSessionControlServer({
      dataDir: options.data,
      fileName: SESSION_PREVIEW_CONTROL_FILE,
      control: {
        preview: (visible, fps) => computer.previewSession(visible, fps),
        stop: () => computer.stopSessionFromUi(),
        setDesktopMode: async target => {
          const why = await computer.setDesktopMode(target);
          const actual = computer.desktopMode() as DesktopMode;
          if (why) return { ok: false, desktopMode: actual, message: why };
          return { ok: true, desktopMode: actual };
        },
        getDesktopMode: () => computer.desktopMode() as DesktopMode,
      },
    });
  } catch (error) { log(`子会话预览控制桥没起来：${errorText(error)}`); }
  // 每次 DSH 启动都做一次增量扫描；第一次（还没有 init 报告）顺带完整扫描和自测。
  // EVOLUTION_CU_NO_AUTO_INIT=1 可以关掉，排查问题时有用。
  if (process.env.EVOLUTION_CU_NO_AUTO_INIT !== '1') {
    void computer.autoInit().then(report => {
      if (!report) return;
      log(`启动检查：${report.scan.apps} 个程序${report.selftest ? `，自测${report.selftest.ok ? '通过' : '有失败项'}` : ''}`);
    }).catch(error => log(`启动检查失败：${errorText(error)}`));
  }
  // 右上角思考/步骤浮窗：DSH 插件把活动写进 activity.json，这里转发给 PowerShell 助手画出来。
  // --no-overlay 是硬关（不启动助手进程）；软开关在 activity.json 的 overlayEnabled，由 overlay 自己判断。
  const overlay = options.overlay
    ? startThoughtOverlay({
      activityFile: join(options.data, 'activity.json'),
      log,
      onVisibility: visible => computer.setOverlayActive(visible),
    })
    : undefined;

  let ending = false;
  const end = () => {
    if (ending) return;
    ending = true;
    overlay?.stop(); computer.stop();
    const finish = () => process.exit(0);
    if (!previewControl) { finish(); return; }
    const fallback = setTimeout(finish, 500);
    fallback.unref?.();
    void previewControl.close().then(finish, finish);
  };
  process.once('SIGINT', end); process.once('SIGTERM', end);
  await server.closed;
  end();
}

async function main(): Promise<void> {
  const { command, options } = parse(process.argv.slice(2));
  if (command === 'serve') return serve(options);
  if (command === 'trace export') return exportTrace(options);
  if (command === 'trace distill') return traceDistill(options);
  if (command === 'trace visual') return traceVisual(options);
  if (command === 'cleanup') {
    const profile = options.profile ?? join(options.data, 'browser');
    cleanupRuntimeData(profile, join(options.data, 'browser-cache'));
    process.stdout.write(`已清理内置浏览器运行时数据：${profile}\n`);
    return;
  }
  if (command === 'doctor') {
    const report = runDoctor({ dataDir: options.data });
    if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else process.stdout.write(formatDoctorReport(report));
    process.exit(report.ok ? 0 : 1);
  }
  if (command === 'init') {
    const computer = open(options);
    let code = 0;
    try {
      const report = await computer.init({ full: true, selftest: options.selftest, allowNetwork: options.network });
      if (options.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      else process.stdout.write(readFileSync(report.reportMarkdown ?? report.reportJson!, 'utf8'));
      if (!report.ok) code = 1;
    } finally { computer.stop(); }
    // 桌面控制会起一个助手进程，stop 之后事件循环里还留着句柄；init 是一次性命令，直接退出。
    process.exit(code);
  }
  if (command === 'resume') {
    const file = join(options.data, STOP_FILE);
    if (!existsSync(file)) { process.stdout.write('现在没有停下，不用解除。\n'); return; }
    rmSync(file, { force: true });
    process.stdout.write('已解除停下：Agent 下一次操作时就能再用电脑了。\n');
    return;
  }
  const computer = open(options);
  try {
    if (command === 'routines') { process.stdout.write(`${(await computer.routines()) ?? '没有例行操作（onAlarm）。'}\n`); return; }
    const { dir, categories, faults } = computer.status();
    const lines = [`操作目录：${dir}`, ...categories.map(category => `${category.name}${category.guide ? '' : '（没有说明）'}：${category.operations.map(op => `${op.name}${op.onAlarm ? '（例行）' : ''}`).join('、') || '（没有操作）'}`)];
    if (!categories.length) lines.push('还没有学会的操作。');
    if (faults.length) lines.push('有问题的：', ...faults.map(line => `- ${line}`));
    process.stdout.write(`${lines.join('\n')}\n`);
  } finally { computer.stop(); }
}

main().catch(error => { log(errorText(error)); process.exit(1); });
