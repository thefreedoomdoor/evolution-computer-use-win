import { errorText } from '../shared/faults.ts';
import { describeAnchor, type Row } from '../browser/page.ts';
import type { ProcedureLibrary } from './library.ts';
import type { DesktopInput, DesktopResult } from '../desktop/desktop.ts';
import { hasOutwardStep, isOpenTooSoon, isWebAddress, procedurePath, substitute, WEB_ONLY, type Anchor, type Computer, type Condition, type DesktopActionStep, type DesktopAnchor, type DesktopCondition, type DesktopHandoffSpec, type DesktopProcedure, type DesktopStep, type ExtractSpec, type HandoffSpec, type HandoffVerify, type MixedProcedure, type MixedStep, type OnError, type Procedure, type Step, type Surface, type Target } from './format.ts';
import { handoffId, type HandoffHook } from './handoff.ts';

/** What replaying needs from a page; the browser's `Page` is one. */
export interface Driver {
  open(url: string): Promise<void>;
  click(target: Target): Promise<void>;
  type(target: Target, text: string): Promise<void>;
  press(key: string): Promise<void>;
  wait(condition: Condition, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  has(condition: Condition): Promise<boolean>;
  extract(spec: ExtractSpec): Promise<Row[]>;
  evaluate(script: string, args: Record<string, unknown>): Promise<unknown>;
  brief(): Promise<string>;
  /** Optional semantic delta string (e.g. from `src/shared/delta.ts`) included in failure repair packs. */
  delta?(): Promise<string>;
}
/** One step's compatibility warning when replaying a desktop procedure in a given mode. */
export interface PreflightWarning {
  step: number;
  action: string;
  code: 'MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND';
  message: string;
}

/**
 * Checks a desktop procedure before replay so modifier-key steps are flagged early in background mode
 * instead of failing halfway through after prior actions have already fired.
 */
export function preflightDesktopProcedure(procedure: DesktopProcedure, mode: 'background' | 'foreground' | 'session' = 'background'): PreflightWarning[] {
  if (mode !== 'background') return [];
  const warnings: PreflightWarning[] = [];
  for (const [index, step] of procedure.steps.entries()) {
    if (!('press' in step)) continue;
    const key = String(step.press ?? '');
    if (!key.includes('+')) continue;
    warnings.push({
      step: index + 1,
      action: describeStep(step),
      code: 'MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND',
      message: `第 ${index + 1} 步（${describeStep(step)}）含修饰键，后台模式无法投递；请改用 UIA / paste / setValue，或在 L3 前台授权 / 子会话模式下运行。`,
    });
  }
  return warnings;
}

/** 绑定窗口的状态快照（过期状态拒绝用）：句柄、标题、程序、位置与尺寸。 */
export interface WindowState { hwnd: number; title: string; exe: string; left: number; top: number; width: number; height: number }
/** What replaying a desktop operation needs: the agent's `desktop` hands, each action answered with a fresh picture. */
export interface Hands {
  act(input: DesktopInput): Promise<DesktopResult>;
  about?(): { exe?: string; title?: string } | undefined;
  /** 按语义锚点找当前窗口里的控件中心（图片像素）；找不到返回 undefined。 */
  locate?(anchor: DesktopAnchor): Promise<{ x: number; y: number } | undefined>;
  /** 当前绑定窗口的状态（窗口不存在/没有绑定窗口时返回 undefined）。 */
  winState?(): Promise<WindowState | undefined>;
}
/** 运行时的可选钩子：人工盲接管（handoff）。 */
export interface RunHooks { handoff?: HandoffHook }
/** Multi-surface runtime handed to mixed browser+desktop procedures. */
export interface MixedRuntime { page?: Driver; desktop?: Hands; session?: Hands; screen?: Hands }
export type RunDriver = Driver | Hands | MixedRuntime;
export type Args = Record<string, string | number | boolean>;
export type Failure = { ok: false; step: number; action: string; error: string; outwardDone: boolean; page: string; wanted?: string; delta?: string;
  /** 失败的精确位置：顶层是 step[i]，嵌套是 step[0].ifExists.then[1]、step[2].repeatUntil[iter=4].step[1]。 */
  path?: string;
  /** 失败发生在控制流里面（失败文案和修复包会带上 path）。 */
  nested?: true;
  /** 失败步骤本来要做什么（嵌套步骤的 expected 取自真正失败的那一步）。 */
  expected?: string;
  /** 失败步骤的 onError 策略（只有显式 repair 才写出来）。 */
  onError?: OnError;
};
export interface RepairPack {
  step: number;
  /** 精确嵌套路径，例如 step[2].repeatUntil[iter=4].step[1]。 */
  path: string;
  action: string;
  error: string;
  expected?: string;
  wanted?: string;
  delta?: string;
  onError?: OnError;
  snippet: {
    startStep: number;
    steps: Array<Step | DesktopStep | MixedStep>;
  };
}
export type RunResult = { ok: true; rows: Row[]; values: Record<string, unknown>; notes?: string[] } | Failure;
/** One of the versions the agent replaced, kept as `<name>.v<n>.json`. */
export interface KeptVersion { procedure: Procedure; version: number }
/** Which version a run ended on: the newest unless it failed before anything went out and a kept one worked. */
export interface VersionedRun { result: RunResult; ran: Procedure; fallback?: { version: number; newest: Failure } }

/** How long a `check` waits for the page a step led to, so a check right after sending sees the page it opened. */
const CHECK_MS = 3000;
/** Kept versions tried after the newest fails, so a long repair history cannot make one call run for minutes. */
export const MAX_FALLBACK = 2;

export function checkArgs(procedure: Procedure, input: Record<string, unknown>): Args {
  const out: Args = {};
  for (const key of Object.keys(input)) if (!Object.hasOwn(procedure.params, key)) throw new Error(`不认识的参数 ${key}`);
  for (const [name, param] of Object.entries(procedure.params)) {
    const value = input[name];
    if (value === undefined) { if (param.required) throw new Error(`缺少参数 ${name}`); continue; }
    if (typeof value !== param.type) throw new Error(`参数 ${name} 应该是 ${param.type}`);
    out[name] = value as string | number | boolean;
  }
  return out;
}

type TemplateCtx = Record<string, unknown>;
const makeCtx = (args: Args, vars: Record<string, unknown>): TemplateCtx =>
  Object.keys(vars).length ? { ...args, vars } : { ...args };
const fill = (anchor: Anchor, ctx: TemplateCtx): Anchor => Object.fromEntries(Object.entries(anchor).map(([key, value]) => [key, typeof value === 'string' ? substitute(value, ctx) : value])) as Anchor;
const fillExtract = (spec: ExtractSpec, ctx: TemplateCtx): ExtractSpec => ({
  ...spec, list: fill(spec.list, ctx),
  fields: Object.fromEntries(Object.entries(spec.fields).map(([name, field]) => [name, fill(field, ctx) as ExtractSpec['fields'][string]])),
});
const fillCondition = (condition: Condition, ctx: TemplateCtx): Condition => ({
  ...(condition.text === undefined ? {} : { text: substitute(condition.text, ctx) }),
  ...(condition.url === undefined ? {} : { url: substitute(condition.url, ctx) }),
  ...(condition.anchor === undefined ? {} : { anchor: fill(condition.anchor, ctx) }),
});
const describeCondition = (condition: Condition) => [condition.text && `文字「${condition.text}」`, condition.url && `地址含 ${condition.url}`, condition.anchor && describeAnchor(condition.anchor)].filter(Boolean).join('、');
const isEmpty = (value: unknown): boolean => value === null || value === undefined || value === ''
  || (Array.isArray(value) ? value.every(isEmpty) : typeof value === 'object' ? Object.values(value).every(isEmpty) : false);
const EMPTY_HINT = '（页面可能改了；本来就可能为空的，在这一步加 allowEmpty: true）';
/** An extract that finds nothing, or a field blank in every row, is far likelier a changed page than an empty one. */
function emptyRows(spec: ExtractSpec, rows: Row[]): string | undefined {
  if (!rows.length) return `一条都没有提取到${EMPTY_HINT}`;
  const blank = Object.keys(spec.fields).find(name => rows.every(row => isEmpty(row[name])));
  return blank === undefined ? undefined : `提取到 ${rows.length} 条，但字段 ${blank} 每一条都是空的${EMPTY_HINT}`;
}

const at = (point: { x?: number; y?: number }) => point.x === undefined ? '' : `（${point.x}, ${point.y}）`;
export type AnyStep = Step | DesktopStep | MixedStep;
const isDesktopOnlyAnchor = (anchor: Anchor | DesktopAnchor): anchor is DesktopAnchor => 'automationId' in anchor || 'controlType' in anchor;
const describeAnyAnchor = (anchor: Anchor | DesktopAnchor): string => isDesktopOnlyAnchor(anchor) ? describeDesktopAnchor(anchor) : describeAnchor(anchor);
const describeAnyCondition = (condition: Condition | DesktopCondition): string => [
  condition.text && `文字「${condition.text}」`,
  'url' in condition && condition.url && `地址含 ${condition.url}`,
  condition.anchor && describeAnyAnchor(condition.anchor),
].filter(Boolean).join('、');
const isOutwardStep = (step: object): boolean => 'outward' in step && (step as { outward?: boolean }).outward === true;
export function describeStep(step: AnyStep): string {
  if ('ifExists' in step) return `如果存在 ${describeAnyAnchor(step.ifExists.anchor)} 就执行`;
  if ('repeatUntil' in step) return `最多重复 ${step.repeatUntil.maxIterations} 次${step.repeatUntil.stopWhen ? `直到${describeAnyCondition(step.repeatUntil.stopWhen)}` : ''}`;
  if ('open' in step) return `打开 ${step.open}`;
  if ('click' in step) return 'x' in step.click ? `点${at(step.click)}` : `点 ${describeAnchor(step.click)}`;
  if ('type' in step) return 'into' in step.type ? `在 ${describeAnchor(step.type.into)} 输入` : `输入${at(step.type)}`;
  if ('drag' in step) return `从${at(step.drag)}拖到${at({ x: step.drag.x2, y: step.drag.y2 })}`;
  if ('press' in step) return `按 ${step.press}`;
  if ('scroll' in step) return `往 ${step.scroll.direction} 滚${at(step.scroll)}`;
  if ('wait' in step) return 'seconds' in step.wait && !('text' in step.wait || 'url' in step.wait || 'anchor' in step.wait) ? `等 ${step.wait.seconds} 秒` : `等 ${describeCondition(step.wait as Condition)}`;
  if ('check' in step) return `确认 ${describeCondition(step.check)}`;
  if ('extract' in step) return `提取 ${describeAnchor(step.extract.list)}`;
  if ('uia' in step) return `uia ${step.uia.op}${step.uia.ref ? ` ${step.uia.ref}` : ''}`;
  if ('handoff' in step) return `等用户手动完成：${step.handoff.prompt}`;
  return '页面脚本';
}

/** The name of the control a step was looking for, when it names one by anchor (not by pixel): for a "did you mean". */

const HANDOFF_DEFAULT_SECONDS = 600;

const handoffFailure = (outcome: 'cancel' | 'timeout', timeoutSeconds?: number): string => outcome === 'cancel'
  ? 'HANDOFF_CANCELLED：用户取消了手动接管，已停在这一步'
  : `HANDOFF_TIMEOUT：等待用户手动操作超时（${timeoutSeconds ?? HANDOFF_DEFAULT_SECONDS} 秒）`;

/** 走到 handoff 步：等用户点继续/取消；超时如实报错；继续后做只读校验再放行剩余步骤。 */
async function waitHandoff(
  spec: HandoffSpec | DesktopHandoffSpec,
  info: { path: string; step: number; surface: string },
  verify: (() => Promise<string | undefined>) | undefined,
  hooks: RunHooks | undefined,
  signal: AbortSignal | undefined,
  isHalted: (() => boolean) | undefined,
): Promise<{ ok: true } | { ok: false; halted?: boolean; error: string }> {
  const handoff = hooks?.handoff;
  if (!handoff) return { ok: false, error: 'HANDOFF_UNAVAILABLE：当前宿主没有人工接管通道，不能运行含 handoff 的步骤' };
  const timeoutSeconds = spec.timeoutSeconds ?? HANDOFF_DEFAULT_SECONDS;
  const outcome = await handoff.begin({
    id: handoffId(), prompt: spec.prompt, path: info.path, step: info.step, surface: info.surface,
    timeoutMs: timeoutSeconds * 1000,
    ...(spec.verify === undefined ? {} : { verify: spec.verify as HandoffVerify }),
  }, signal, isHalted);
  if (signal?.aborted) throw signal.reason ?? new Error('aborted');
  if (outcome === 'halted') return { ok: false, halted: true, error: '检测到急停（desktop-stopped），已立即中止剩余步骤' };
  if (outcome === 'cancel' || outcome === 'timeout') return { ok: false, error: handoffFailure(outcome, timeoutSeconds) };
  if (verify) {
    const why = await verify();
    if (why) return { ok: false, error: `HANDOFF_VERIFY_FAILED：${why}` };
  }
  return { ok: true };
}

async function verifyPageHandoff(verify: HandoffVerify | undefined, driver: Driver, ctx: TemplateCtx, signal?: AbortSignal): Promise<string | undefined> {
  if (!verify || (!verify.text && !verify.url && !verify.anchor)) return undefined;
  const condition = fillCondition(verify as Condition, ctx);
  try { await driver.wait(condition, CHECK_MS, signal); return undefined; }
  catch { return `等了 ${CHECK_MS / 1000} 秒，页面上还是没有${describeCondition(condition)}，先确认界面再继续`; }
}

async function verifyDesktopHandoff(verify: { text?: string } | undefined, hands: Hands): Promise<string | undefined> {
  const want = verify?.text;
  if (!want) return undefined;
  const result = await hands.act({ action: 'uia', op: 'list' });
  const text = String(result?.text ?? '');
  if (text.includes(want)) return undefined;
  return `没在窗口的控件文字里看到「${want}」，先确认界面再继续`;
}

const fillDesktopAnchor = (anchor: DesktopAnchor, ctx: TemplateCtx): DesktopAnchor => Object.fromEntries(
  Object.entries(anchor).map(([key, value]) => [key, typeof value === 'string' ? substitute(value, ctx) : value]),
) as DesktopAnchor;

const describeDesktopAnchor = (anchor: DesktopAnchor): string => {
  const parts: string[] = [];
  if (anchor.automationId) parts.push(`automationId=${anchor.automationId}`);
  if (anchor.controlType) parts.push(`controlType=${anchor.controlType}`);
  if (anchor.name) parts.push(`name=${anchor.name}`);
  if (anchor.text) parts.push(`text=${anchor.text}`);
  return parts.join(' ');
};

const STATE_TOLERANCE_PX = 8;
/** 窗口变了什么：返回中文原因；没变返回 undefined。宽高容忍 8px 或 2%。 */
export function stateDelta(base: WindowState, now: WindowState): string | undefined {
  if (!now || !now.hwnd) return '窗口已经不在了';
  if (now.hwnd !== base.hwnd) return `窗口句柄从 ${base.hwnd} 变成了 ${now.hwnd}`;
  if (now.title !== base.title) return `窗口从「${base.title}」变成了「${now.title}」`;
  if (now.exe && base.exe && now.exe.toLowerCase() !== base.exe.toLowerCase()) return `程序从 ${base.exe} 变成了 ${now.exe}`;
  const slackW = Math.max(STATE_TOLERANCE_PX, Math.round(base.width * 0.02));
  const slackH = Math.max(STATE_TOLERANCE_PX, Math.round(base.height * 0.02));
  if (Math.abs(now.width - base.width) > slackW || Math.abs(now.height - base.height) > slackH) return `窗口尺寸从 ${base.width}×${base.height} 变成了 ${now.width}×${now.height}`;
  return undefined;
}

/** 抓/查绑定窗口状态；返回错误文案（含 DESKTOP_STATE_CHANGED）时调用方立即中止剩余步骤。 */
async function guardWindowState(hands: Hands, base: WindowState | undefined, stepIndex: number): Promise<string | undefined> {
  if (!base || !hands.winState) return undefined;
  let now: WindowState | undefined;
  try { now = await hands.winState(); } catch { now = undefined; }
  if (!now) return undefined;
  const changed = stateDelta(base, now);
  return changed ? `DESKTOP_STATE_CHANGED：${changed}；已停在第 ${stepIndex + 1} 步，先确认界面再继续` : undefined;
}

/** 桌面步骤的输入：有语义锚点时先按锚点找点（UIA/OCR），找不到才退回存档坐标并记 anchor-miss。 */
async function desktopActionInput(step: Exclude<DesktopActionStep, { wait: unknown }>, hands: Hands, ctx: TemplateCtx): Promise<{ input: DesktopInput; miss?: string }> {
  const input = desktopInput(step, ctx);
  const clickStep = 'click' in step ? step : undefined;
  const typeStep = 'type' in step ? step : undefined;
  const anchor = clickStep?.click.anchor ?? typeStep?.type.anchor;
  if (!anchor) return { input };
  const filled = fillDesktopAnchor(anchor, ctx);
  let point: { x: number; y: number } | undefined;
  try { point = await hands.locate?.(filled); } catch { point = undefined; }
  if (point) return { input: { ...input, x: point.x, y: point.y } };
  const fallbackX = clickStep ? clickStep.click.x : typeStep?.type.x;
  const fallbackY = clickStep ? clickStep.click.y : typeStep?.type.y;
  const strict = clickStep?.click.strictAnchor === true || typeStep?.type.strictAnchor === true;
  const label = describeDesktopAnchor(filled);
  if (strict) throw new Error(`DESKTOP_ANCHOR_MISS：锚点 ${label} 没找到（strictAnchor），已停在这一步；先确认界面再继续`);
  if (fallbackX === undefined || fallbackY === undefined) throw new Error(`DESKTOP_ANCHOR_MISS：锚点 ${label} 没找到，而且没有存档坐标可退；先确认界面再继续`);
  return { input, miss: `anchor-miss：锚点 ${label} 没找到，用的存档坐标 (${fallbackX}, ${fallbackY})` };
}

export function stepWanted(step: AnyStep): string | undefined {
  let anchor: Anchor | undefined;
  if ('click' in step) anchor = 'x' in step.click ? undefined : step.click;
  else if ('type' in step) anchor = 'into' in step.type ? step.type.into : undefined;
  else if ('extract' in step) anchor = step.extract.list;
  else if ('wait' in step) anchor = ('anchor' in step.wait) ? (step.wait as Condition).anchor : undefined;
  else if ('check' in step) anchor = step.check.anchor;
  return anchor?.name?.trim() || undefined;
}

/** ifExists 等锚点默认等多久（毫秒）；超时还没出现就当不存在走 else。 */
export const IF_EXISTS_TIMEOUT_MS = 1500;
const POLL_INTERVAL_MS = 50;
const HALT_TEXT = '检测到急停（desktop-stopped），已立即中止剩余步骤';

/** 原子步骤抛出的错误，可带语义 delta 与页面兜底说明（混合流程用）。 */
class StepError extends Error {
  readonly delta?: string;
  readonly pageHint?: string;
  constructor(message: string, delta?: string, pageHint?: string) { super(message); this.delta = delta; this.pageHint = pageHint; }
}
/** 内部：某个（可能是嵌套的）步骤失败；rootStep 是顶层 1-based 步骤号。 */
class StepFailure extends Error {
  readonly rootStep: number;
  readonly action: string;
  readonly path: string;
  readonly nested: boolean;
  onError: OnError;
  readonly outward: boolean;
  readonly wanted?: string;
  readonly expected?: string;
  readonly surface?: Surface;
  readonly delta?: string;
  readonly pageHint?: string;
  constructor(
    rootStep: number,
    action: string,
    path: string,
    nested: boolean,
    message: string,
    onError: OnError,
    outward: boolean,
    wanted?: string,
    expected?: string,
    surface?: Surface,
    delta?: string,
    pageHint?: string,
  ) {
    super(message);
    this.rootStep = rootStep;
    this.action = action;
    this.path = path;
    this.nested = nested;
    this.onError = onError;
    this.outward = outward;
    this.wanted = wanted;
    this.expected = expected;
    this.surface = surface;
    this.delta = delta;
    this.pageHint = pageHint;
  }
}
class HaltRun extends Error {
  readonly rootStep: number;
  readonly action: string;
  readonly path: string;
  readonly nested: boolean;
  readonly surface?: Surface;
  constructor(rootStep: number, action: string, path: string, nested: boolean, surface?: Surface) {
    super(HALT_TEXT);
    this.rootStep = rootStep;
    this.action = action;
    this.path = path;
    this.nested = nested;
    this.surface = surface;
  }
}
/** 等待或轮询里检测到急停，交给所在步骤的列表包装成 HaltRun。 */
class HaltSignal extends Error {}

/** 轮询直到 check 为真或超时；signal 中止直接抛出，急停抛 HaltSignal。 */
async function pollCondition(check: () => Promise<boolean>, timeoutMs: number, signal?: AbortSignal, isHalted?: () => boolean): Promise<boolean> {
  const end = Date.now() + Math.max(0, timeoutMs);
  let lastError: unknown;
  for (;;) {
    signal?.throwIfAborted();
    if (isHalted?.()) throw new HaltSignal();
    try {
      if (await check()) return true;
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    const left = end - Date.now();
    if (left <= 0) {
      if (lastError !== undefined) throw lastError;
      return false;
    }
    const waited = await sleep(Math.min(POLL_INTERVAL_MS, left), signal, isHalted);
    if (waited === 'halted') throw new HaltSignal();
  }
}

/** 原子步骤执行时的位置信息。 */
interface StepRunInfo<S> { rootIndex: number; stepPath: string; localIndex: number; list: S[] }
/** 运行容器（网页 / 桌面 / 混合）提供的控制流能力。 */
interface FlowContext<S extends AnyStep> {
  notes: string[];
  signal?: AbortSignal;
  isHalted?: () => boolean;
  surfaceOf?: (step: S) => Surface | undefined;
  makeCtx(): TemplateCtx;
  exists(step: S, anchor: unknown, ctx: TemplateCtx, info: { rootIndex: number }): Promise<boolean>;
  stopHolds(step: S, condition: unknown, ctx: TemplateCtx, info: { rootIndex: number }): Promise<boolean>;
  runAtomic(step: S, ctx: TemplateCtx, info: StepRunInfo<S>): Promise<{ rows?: Row[] }>;
  onRows?: (rows: Row[]) => void;
  markOutward?: () => void;
}

/**
 * 顺序执行一组步骤（顶层的或控制流里的）：onError skip 跳过并记一条 note；stop/repair 变成带嵌套路径的失败。
 * rootIndexOf 把列表下标映射到顶层步骤下标（嵌套列表固定为外层顶层步骤）。
 */
async function executeStepList<S extends AnyStep>(
  steps: S[],
  basePath: string,
  rootIndexOf: (index: number) => number,
  flow: FlowContext<S>,
): Promise<void> {
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const stepPath = `${basePath}[${index}]`;
    const rootIndex = rootIndexOf(index);
    const nested = stepPath !== `step[${rootIndex}]`;
    const surface = flow.surfaceOf?.(step);
    flow.signal?.throwIfAborted();
    try {
      if (flow.isHalted?.()) throw new HaltRun(rootIndex + 1, describeStep(step), stepPath, nested, surface);
      await executeOneStep(step, stepPath, rootIndex, index, steps, flow);
    } catch (error) {
      if (flow.signal?.aborted) throw error;
      if (error instanceof HaltSignal) throw new HaltRun(rootIndex + 1, describeStep(step), stepPath, nested, surface);
      if (error instanceof HaltRun) throw error;
      if (error instanceof StepFailure) {
        if (step.onError === 'skip') {
          if (hasOutwardStep(step)) flow.markOutward?.();
          const where = nested ? `第 ${rootIndex + 1} 步内的 ${error.path}` : `第 ${rootIndex + 1} 步`;
          flow.notes.push(`${where}（${error.action}）出错已跳过（onError: "skip"）：${error.message}`);
          continue;
        }
        if (step.onError === 'repair') error.onError = 'repair';
        throw error;
      }
      const message = errorText(error);
      const onError = step.onError ?? 'stop';
      if (onError === 'skip') {
        if (hasOutwardStep(step)) flow.markOutward?.();
        const where = nested ? `第 ${rootIndex + 1} 步内的 ${stepPath}` : `第 ${rootIndex + 1} 步`;
        flow.notes.push(`${where}（${describeStep(step)}）出错已跳过（onError: "skip"）：${message}`);
        continue;
      }
      throw new StepFailure(
        rootIndex + 1, describeStep(step), stepPath, nested, message, onError, isOutwardStep(step),
        stepWanted(step), stepExpected(step), surface,
        error instanceof StepError ? error.delta : undefined,
        error instanceof StepError ? error.pageHint : undefined,
      );
    }
  }
}

async function executeOneStep<S extends AnyStep>(
  step: S,
  stepPath: string,
  rootIndex: number,
  localIndex: number,
  list: S[],
  flow: FlowContext<S>,
): Promise<void> {
  if ('ifExists' in step) {
    const spec = (step as unknown as { ifExists: { anchor: unknown; timeoutMs?: number; then: S[]; else?: S[] } }).ifExists;
    const ctx = flow.makeCtx();
    const timeoutMs = spec.timeoutMs ?? IF_EXISTS_TIMEOUT_MS;
    const found = await pollCondition(() => flow.exists(step, spec.anchor, ctx, { rootIndex }), timeoutMs, flow.signal, flow.isHalted);
    const branch = found ? spec.then : (spec.else ?? []);
    if (!branch.length) return;
    await executeStepList(branch, `${stepPath}.ifExists.${found ? 'then' : 'else'}`, () => rootIndex, flow);
    return;
  }
  if ('repeatUntil' in step) {
    const spec = (step as unknown as { repeatUntil: { maxIterations: number; stopWhen?: unknown; steps: S[] } }).repeatUntil;
    for (let iter = 1; iter <= spec.maxIterations; iter++) {
      flow.signal?.throwIfAborted();
      if (flow.isHalted?.()) throw new HaltSignal();
      const iterPath = `${stepPath}.repeatUntil[iter=${iter}]`;
      await executeStepList(spec.steps, `${iterPath}.step`, () => rootIndex, flow);
      if (spec.stopWhen !== undefined && await flow.stopHolds(step, spec.stopWhen, flow.makeCtx(), { rootIndex })) break;
    }
    return;
  }
  const ctx = flow.makeCtx();
  const res = await flow.runAtomic(step, ctx, { rootIndex, stepPath, localIndex, list });
  if (res.rows !== undefined) flow.onRows?.(res.rows);
  if (isOutwardStep(step)) flow.markOutward?.();
}

function failureResult(error: StepFailure, page: string, outwardDone: boolean, delta?: string, suffix = ''): Failure {
  const useDelta = error.delta ?? delta;
  return {
    ok: false, step: error.rootStep, action: error.action, error: error.message + suffix,
    outwardDone: outwardDone || error.outward, page: error.pageHint ?? page,
    ...(error.wanted === undefined ? {} : { wanted: error.wanted }),
    ...(useDelta === undefined ? {} : { delta: useDelta }),
    path: error.path,
    ...(error.nested ? { nested: true as const } : {}),
    ...(error.expected === undefined ? {} : { expected: error.expected }),
    ...(error.onError === 'repair' ? { onError: error.onError } : {}),
  };
}

function haltResult(halt: HaltRun, page: string, outwardDone: boolean): Failure {
  return {
    ok: false, step: halt.rootStep, action: halt.action, error: HALT_TEXT, outwardDone, page,
    path: halt.path, ...(halt.nested ? { nested: true as const } : {}),
  };
}

/** 控制流里（递归）有没有 open 步骤。 */
function hasOpenStep(steps: readonly AnyStep[]): boolean {
  return steps.some(step => {
    if ('open' in step) return true;
    if ('ifExists' in step) return hasOpenStep(step.ifExists.then as AnyStep[]) || hasOpenStep((step.ifExists.else ?? []) as AnyStep[]);
    if ('repeatUntil' in step) return hasOpenStep(step.repeatUntil.steps as AnyStep[]);
    return false;
  });
}
function hasOpenOnSurface(steps: readonly MixedStep[], surface: Surface): boolean {
  return steps.some(step => {
    const inThis = step.surface === surface && 'open' in step;
    if (inThis) return true;
    if ('ifExists' in step) return hasOpenOnSurface(step.ifExists.then, surface) || hasOpenOnSurface(step.ifExists.else ?? [], surface);
    if ('repeatUntil' in step) return hasOpenOnSurface(step.repeatUntil.steps, surface);
    return false;
  });
}

/** 桌面停止条件：text 看 UIA list 的控件文字，anchor 看 locate；都写时要求同时成立。 */
async function desktopConditionHolds(condition: DesktopCondition, hands: Hands, ctx: TemplateCtx): Promise<boolean> {
  if (condition.text !== undefined) {
    const want = substitute(condition.text, ctx);
    const result = await hands.act({ action: 'uia', op: 'list' });
    if (!String(result?.text ?? '').includes(want)) return false;
  }
  if (condition.anchor) {
    if (!hands.locate) throw new Error('当前桌面执行器不支持按锚点判断 stopWhen（缺少 locate）');
    const point = await hands.locate(fillDesktopAnchor(condition.anchor, ctx)).catch(() => undefined);
    if (!point) return false;
  }
  return true;
}

const isMixedRuntime = (driver: RunDriver): driver is MixedRuntime =>
  !('open' in driver) && !('act' in driver) && ('page' in driver || 'desktop' in driver || 'session' in driver || 'screen' in driver);

async function executePageStep(
  step: Step,
  ctx: TemplateCtx,
  driver: Driver,
  vars: Record<string, unknown>,
  values: Record<string, unknown>,
  signal?: AbortSignal,
  isHalted?: () => boolean,
): Promise<{ rows?: Row[] }> {
  if ('open' in step) {
    const url = substitute(step.open, ctx);
    if (!isWebAddress(url)) throw new Error(WEB_ONLY);
    await driver.open(url);
    return {};
  }
  if ('click' in step) { await driver.click({ anchor: fill(step.click, ctx) }); return {}; }
  if ('type' in step) { await driver.type({ anchor: fill(step.type.into, ctx) }, substitute(step.type.text, ctx)); return {}; }
  if ('press' in step) { await driver.press(step.press); return {}; }
  if ('wait' in step) {
    const wait = step.wait;
    const hasCondition = 'text' in wait || 'url' in wait || 'anchor' in wait;
    if (!hasCondition) {
      const waited = await sleep((wait.seconds ?? 0) * 1000, signal, isHalted);
      if (waited === 'halted') throw new HaltSignal();
      return {};
    }
    await driver.wait(fillCondition(wait, ctx), (wait.seconds ?? 10) * 1000, signal);
    return {};
  }
  if ('check' in step) {
    const condition = fillCondition(step.check, ctx);
    try { await driver.wait(condition, CHECK_MS, signal); }
    catch (error) { if (signal?.aborted) throw error; throw new Error(`等了 ${CHECK_MS / 1000} 秒，页面上还是没有${describeCondition(condition)}`); }
    return {};
  }
  if ('extract' in step) {
    const rows = await driver.extract(fillExtract(step.extract, ctx));
    const empty = step.allowEmpty ? undefined : emptyRows(step.extract, rows);
    if (empty) throw new Error(empty);
    if (step.saveAs) { vars[step.saveAs] = rows; values[step.saveAs] = rows; }
    return { rows };
  }
  if (!('script' in step)) throw new Error('这一步不是页面脚本');
  const value = await driver.evaluate(step.script, ctx);
  if ((step.as || step.saveAs) && !step.allowEmpty && isEmpty(value)) {
    throw new Error(`页面脚本的结果 ${step.as ?? step.saveAs} 是空的${EMPTY_HINT}`);
  }
  if (step.as) values[step.as] = value;
  if (step.saveAs) { vars[step.saveAs] = value; values[step.saveAs] = value; }
  return {};
}

/**
 * Replays the agent's steps without the model: the first one that fails stops the run and says where, never retried. Coming up
 * empty is failing too, unless the step allows it, so a broken tool is never read as "nothing new".
 */
export async function runProcedure(procedure: Procedure, args: Args, driver: RunDriver, signal?: AbortSignal, isHalted?: () => boolean, hooks?: RunHooks): Promise<RunResult> {
  if (procedure.where === 'mixed') {
    if (!isMixedRuntime(driver)) throw new Error(`${procedurePath(procedure)} 是混合操作（浏览器+桌面），需要传入 MixedRuntime`);
    return runMixed(procedure, args, driver, signal, isHalted, hooks);
  }
  if (procedure.where !== undefined) {
    if (!('act' in driver)) throw new Error(`${procedurePath(procedure)} 是用户电脑上的操作，要在桌面控制里跑`);
    return runDesktop(procedure, args, driver, signal, isHalted, hooks);
  }
  if (!('open' in driver)) throw new Error(`${procedurePath(procedure)} 是网页上的操作，要在专用浏览器里跑`);
  let rows: Row[] = [], outwardDone = false;
  const values: Record<string, unknown> = {};
  const vars: Record<string, unknown> = {};
  const notes: string[] = [];
  const flow: FlowContext<Step> = {
    notes,
    ...(signal === undefined ? {} : { signal }),
    ...(isHalted === undefined ? {} : { isHalted }),
    makeCtx: () => makeCtx(args, vars),
    exists: async (_step, anchor, ctx) => driver.has({ anchor: fill(anchor as Anchor, ctx) }),
    stopHolds: async (_step, condition, ctx) => driver.has(fillCondition(condition as Condition, ctx)),
    runAtomic: async (step, ctx, info) => {
      if ('handoff' in step) {
        const handoff = step.handoff;
        const outcome = await waitHandoff(handoff, { path: procedurePath(procedure), step: info.rootIndex + 1, surface: 'page' }, () => verifyPageHandoff(handoff.verify, driver, ctx, signal), hooks, signal, isHalted);
        if (!outcome.ok) { if (outcome.halted) throw new HaltSignal(); throw new Error(outcome.error); }
        return {};
      }
      return executePageStep(step, ctx, driver, vars, values, signal, isHalted);
    },
    onRows: next => { rows = next; },
    markOutward: () => { outwardDone = true; },
  };
  try {
    await executeStepList(procedure.steps, 'step', index => index, flow);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof HaltRun) {
      const page = await driver.brief().catch(() => '（读不到当前页面）');
      return haltResult(error, page, outwardDone);
    }
    if (error instanceof StepFailure) {
      const page = await driver.brief().catch(() => '（读不到当前页面）');
      const delta = await driver.delta?.().catch(() => undefined);
      return failureResult(error, page, outwardDone, delta);
    }
    throw error;
  }
  return { ok: true, rows, values, ...(notes.length ? { notes } : {}) };
}

function desktopInput(step: Exclude<DesktopActionStep, { wait: unknown }>, ctx: TemplateCtx): DesktopInput {
  // 为什么做这一步：写进审计给用户看；reason 里的 {{参数}} / {{vars.xxx}} 同样代入。
  const reason = step.reason === undefined ? {} : { reason: substitute(step.reason, ctx) };
  if ('open' in step) return { action: 'open', app: substitute(step.open, ctx), ...reason };
  if ('click' in step) return { action: 'click', ...step.click, ...reason };
  if ('drag' in step) return { action: 'drag', ...step.drag, ...reason };
  if ('type' in step) return { action: 'type', ...step.type, text: substitute(step.type.text, ctx), ...reason };
  if ('press' in step) return { action: 'press', key: step.press, ...(step.hold === undefined ? {} : { hold: step.hold }), ...reason };
  if ('uia' in step) {
    return {
      action: 'uia',
      op: step.uia.op,
      ...(step.uia.ref === undefined ? {} : { ref: substitute(step.uia.ref, ctx) }),
      ...(step.uia.value === undefined ? {} : { value: substitute(step.uia.value, ctx) }),
      ...(step.uia.max === undefined ? {} : { max: step.uia.max }),
      ...reason,
    };
  }
  if ('handoff' in step) throw new Error('handoff 步不发送桌面输入');
  return { action: 'scroll', ...step.scroll, ...reason };
}
/** Before a blind replay continues, make sure we are on the program the operation was saved against. */
function checkWindow(windowSpec: { exe?: string; title?: string } | undefined, hands: Hands): void {
  const want = windowSpec;
  if (!want) return;
  const now = hands.about?.();
  if (!now) return; // the caller does not report the bound window; do not block
  const exeBad = want.exe !== undefined && now.exe !== undefined && want.exe.toLowerCase() !== now.exe.toLowerCase();
  const titleBad = want.exe === undefined && want.title !== undefined && now.title !== undefined && want.title.toLowerCase() !== now.title.toLowerCase();
  if (exeBad || titleBad) {
    throw new Error(`现在前台不是保存这个操作时的程序（保存时 ${want.exe ?? ''}「${want.title ?? ''}」，现在是 ${now.exe ?? ''}「${now.title ?? ''}」）；照旧回放会点到别处，先把那个窗口切回来，或重新跑一遍再保存。`);
  }
}

const sleep = (ms: number, signal?: AbortSignal, isHalted?: () => boolean) => new Promise<'ok' | 'halted'>((resolve, reject) => {
  if (ms <= 0) { resolve(isHalted?.() ? 'halted' : 'ok'); return; }
  const end = Date.now() + ms;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (fn: () => void) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    fn();
  };
  const onAbort = () => finish(() => reject(signal?.reason ?? new Error('aborted')));
  if (signal?.aborted) { onAbort(); return; }
  signal?.addEventListener('abort', onAbort, { once: true });
  const tick = () => {
    if (isHalted?.()) { finish(() => resolve('halted')); return; }
    const left = end - Date.now();
    if (left <= 0) { finish(() => resolve('ok')); return; }
    timer = setTimeout(tick, Math.min(100, left));
    timer.unref?.();
  };
  tick();
});

/**
 * The agent's desktop steps through the agent's own hands. Each step answers with a picture, which the caller keeps through `driver`,
 * so the agent sees where it ended; positions are pixels of the picture, so they follow the window's size, not its place.
 */
async function runDesktop(procedure: DesktopProcedure, args: Args, hands: Hands, signal?: AbortSignal, isHalted?: () => boolean, hooks?: RunHooks): Promise<RunResult> {
  let outwardDone = false;
  let windowChecked = false;
  const values: Record<string, unknown> = {};
  const vars: Record<string, unknown> = {};
  const notes: string[] = [];
  /** 过期状态拒绝：只对 desktop 单窗口回放启用；open 之后重建基线。 */
  let guardBase: WindowState | undefined;
  let guardReady = false;
  // On the whole screen (the foreground desktop or a session container's own desktop) the agent's positions are pixels of a picture of it:
  // one is taken first, so they are measured on this screen. `desktop` instead works inside one bound window.
  if (procedure.where === 'screen' || procedure.where === 'session') {
    if (isHalted?.()) return { ok: false, step: 1, action: describeStep(procedure.steps[0] ?? { wait: { seconds: 0 } }), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page: '（最后一张截图附在结果里）' };
    await hands.act({ action: 'shot' });
  }
  const hasOpen = hasOpenStep(procedure.steps as AnyStep[]);
  const flow: FlowContext<DesktopStep> = {
    notes,
    ...(signal === undefined ? {} : { signal }),
    ...(isHalted === undefined ? {} : { isHalted }),
    makeCtx: () => makeCtx(args, vars),
    exists: async (_step, anchor, ctx) => {
      if (!hands.locate) throw new Error('当前桌面执行器不支持按锚点判断 ifExists（缺少 locate）');
      const point = await hands.locate(fillDesktopAnchor(anchor as DesktopAnchor, ctx)).catch(() => undefined);
      return point !== undefined;
    },
    stopHolds: async (_step, condition, ctx) => desktopConditionHolds(condition as DesktopCondition, hands, ctx),
    runAtomic: async (step, ctx, info) => {
      if ('handoff' in step) {
        const outcome = await waitHandoff(step.handoff, { path: procedurePath(procedure), step: info.rootIndex + 1, surface: procedure.where }, () => verifyDesktopHandoff(step.handoff.verify, hands), hooks, signal, isHalted);
        if (!outcome.ok) { if (outcome.halted) throw new HaltSignal(); throw new StepError(outcome.error); }
        return {};
      }
      try {
        if ('wait' in step) {
          const waited = await sleep(step.wait.seconds * 1000, signal, isHalted);
          if (waited === 'halted') throw new HaltSignal();
          return {};
        }
        const action = step as unknown as Exclude<DesktopActionStep, { wait: unknown }>;
        if (!hasOpen && !windowChecked) { checkWindow(procedure.window, hands); windowChecked = true; }
        if (procedure.where === 'desktop' && hands.winState) {
          if (!guardReady) { guardBase = await hands.winState().catch(() => undefined); guardReady = true; }
          else {
            const changed = await guardWindowState(hands, guardBase, info.rootIndex);
            if (changed) throw new StepError(changed);
          }
        }
        const resolved = await desktopActionInput(action, hands, ctx);
        if (resolved.miss) notes.push(resolved.miss);
        const result = await hands.act(resolved.input);
        if ('uia' in action && action.saveAs) { vars[action.saveAs] = result.text; values[action.saveAs] = result.text; }
        if ('open' in action) { checkWindow(procedure.window, hands); windowChecked = true; guardBase = undefined; guardReady = false; }
        return {};
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof HaltSignal || error instanceof StepError) throw error;
        const early = isOpenTooSoon(info.list as unknown as readonly object[], info.localIndex) ? '（回放时步与步之间不停，可能是窗口还没出来；在这一步前面加 wait）' : '';
        throw new StepError(errorText(error) + early);
      }
    },
    markOutward: () => { outwardDone = true; },
  };
  try {
    await executeStepList(procedure.steps, 'step', index => index, flow);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof HaltRun) return haltResult(error, '（最后一张截图附在结果里）', outwardDone);
    if (error instanceof StepFailure) return failureResult(error, '（最后一张截图附在结果里）', outwardDone);
    throw error;
  }
  return { ok: true, rows: [], values, ...(notes.length ? { notes } : {}) };
}

async function runMixed(procedure: MixedProcedure, args: Args, runtime: MixedRuntime, signal?: AbortSignal, isHalted?: () => boolean, hooks?: RunHooks): Promise<RunResult> {
  let rows: Row[] = [], outwardDone = false;
  const values: Record<string, unknown> = {};
  const vars: Record<string, unknown> = {};
  const notes: string[] = [];
  const shotTaken = new Set<Computer>();
  const windowChecked = new Set<Computer>();
  /** 过期状态拒绝：只对 desktop 表面启用；open 之后重建基线。 */
  let desktopGuardBase: WindowState | undefined;
  let desktopGuardReady = false;
  const missingExecutor = (surface: Surface, rootIndex: number): StepError => surface === 'page'
    ? new StepError(`${procedurePath(procedure)} 第 ${rootIndex + 1} 步需要 page 执行器，但当前未连接专用浏览器`, undefined, '（没有可用页面）')
    : new StepError(`${procedurePath(procedure)} 第 ${rootIndex + 1} 步需要 ${surface} 执行器，但当前未打开/未就绪`, undefined, '（没有可用画面）');
  const flow: FlowContext<MixedStep> = {
    notes,
    ...(signal === undefined ? {} : { signal }),
    ...(isHalted === undefined ? {} : { isHalted }),
    surfaceOf: step => step.surface,
    makeCtx: () => makeCtx(args, vars),
    exists: async (step, anchor, ctx, info) => {
      if (step.surface === 'page') {
        const pageDriver = runtime.page;
        if (!pageDriver) throw missingExecutor('page', info.rootIndex);
        return pageDriver.has({ anchor: fill(anchor as Anchor, ctx) });
      }
      const hands = runtime[step.surface];
      if (!hands) throw missingExecutor(step.surface, info.rootIndex);
      if (!hands.locate) throw new Error('当前桌面执行器不支持按锚点判断 ifExists（缺少 locate）');
      const point = await hands.locate(fillDesktopAnchor(anchor as DesktopAnchor, ctx)).catch(() => undefined);
      return point !== undefined;
    },
    stopHolds: async (step, condition, ctx, info) => {
      if (step.surface === 'page') {
        const pageDriver = runtime.page;
        if (!pageDriver) throw missingExecutor('page', info.rootIndex);
        return pageDriver.has(fillCondition(condition as Condition, ctx));
      }
      const hands = runtime[step.surface];
      if (!hands) throw missingExecutor(step.surface, info.rootIndex);
      return desktopConditionHolds(condition as DesktopCondition, hands, ctx);
    },
    runAtomic: async (step, ctx, info) => {
      if (step.surface === 'page') {
        const pageDriver = runtime.page;
        if (!pageDriver) throw missingExecutor('page', info.rootIndex);
        if ('handoff' in step) {
          const handoff = (step as unknown as { handoff: HandoffSpec }).handoff;
          const outcome = await waitHandoff(handoff, { path: procedurePath(procedure), step: info.rootIndex + 1, surface: 'page' }, () => verifyPageHandoff(handoff.verify, pageDriver, ctx, signal), hooks, signal, isHalted);
          if (!outcome.ok) { if (outcome.halted) throw new HaltSignal(); throw new StepError(outcome.error); }
          return {};
        }
        try {
          return await executePageStep(step as unknown as Step, ctx, pageDriver, vars, values, signal, isHalted);
        } catch (error) {
          if (signal?.aborted) throw error;
          if (error instanceof HaltSignal || error instanceof StepError) throw error;
          const delta = await pageDriver.delta?.().catch(() => undefined);
          throw new StepError(errorText(error), delta);
        }
      }
      const surface = step.surface;
      const hands = runtime[surface];
      if (!hands) throw missingExecutor(surface, info.rootIndex);
      if ('handoff' in step) {
        const handoff = (step as unknown as { handoff: DesktopHandoffSpec }).handoff;
        const outcome = await waitHandoff(handoff, { path: procedurePath(procedure), step: info.rootIndex + 1, surface }, () => verifyDesktopHandoff(handoff.verify, hands), hooks, signal, isHalted);
        if (!outcome.ok) { if (outcome.halted) throw new HaltSignal(); throw new StepError(outcome.error); }
        return {};
      }
      try {
        if ((surface === 'screen' || surface === 'session') && !shotTaken.has(surface)) {
          await hands.act({ action: 'shot' });
          shotTaken.add(surface);
        }
        if ('wait' in step) {
          const seconds = (step as unknown as { wait: { seconds: number } }).wait.seconds;
          const waited = await sleep(seconds * 1000, signal, isHalted);
          if (waited === 'halted') throw new HaltSignal();
          return {};
        }
        const action = step as unknown as Exclude<DesktopActionStep, { wait: unknown }>;
        const surfaceHasOpen = hasOpenOnSurface(procedure.steps, surface);
        if (!surfaceHasOpen && !windowChecked.has(surface)) { checkWindow(procedure.window, hands); windowChecked.add(surface); }
        if (surface === 'desktop' && hands.winState) {
          if (!desktopGuardReady) { desktopGuardBase = await hands.winState().catch(() => undefined); desktopGuardReady = true; }
          else {
            const changed = await guardWindowState(hands, desktopGuardBase, info.rootIndex);
            if (changed) throw new StepError(changed);
          }
        }
        const resolved = await desktopActionInput(action, hands, ctx);
        if (resolved.miss) notes.push(resolved.miss);
        const result = await hands.act(resolved.input);
        if ('uia' in action && action.saveAs) { vars[action.saveAs] = result.text; values[action.saveAs] = result.text; }
        if ('open' in action) { checkWindow(procedure.window, hands); windowChecked.add(surface); if (surface === 'desktop') { desktopGuardBase = undefined; desktopGuardReady = false; } }
        return {};
      } catch (error) {
        if (signal?.aborted) throw error;
        if (error instanceof HaltSignal || error instanceof StepError) throw error;
        throw new StepError(errorText(error));
      }
    },
    onRows: next => { rows = next; },
    markOutward: () => { outwardDone = true; },
  };
  try {
    await executeStepList(procedure.steps, 'step', index => index, flow);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof HaltRun) {
      const page = error.surface === 'page' && runtime.page ? await runtime.page.brief().catch(() => '（读不到当前页面）') : '（最后一张截图附在结果里）';
      return haltResult(error, page, outwardDone);
    }
    if (error instanceof StepFailure) {
      if (error.surface === 'page' && runtime.page) {
        const page = await runtime.page.brief().catch(() => '（读不到当前页面）');
        const delta = error.delta ?? await runtime.page.delta?.().catch(() => undefined);
        return failureResult(error, page, outwardDone, delta);
      }
      return failureResult(error, error.pageHint ?? '（最后一张截图附在结果里）', outwardDone);
    }
    throw error;
  }
  return { ok: true, rows, values, ...(notes.length ? { notes } : {}) };
}

/**
 * Runs the agent's newest version; when it fails before anything went out, the agent's kept versions newest first, since a site may
 * serve its old and new page side by side and a repair for one must not lose the other. The newest's failure is the
 * one reported when none works. A kept version whose parameters no longer fit the call is skipped.
 */
export async function runVersions(newest: Procedure, kept: KeptVersion[], input: Record<string, unknown>, driver: RunDriver, signal?: AbortSignal, isHalted?: () => boolean, hooks?: RunHooks): Promise<VersionedRun> {
  const result = await runProcedure(newest, checkArgs(newest, input), driver, signal, isHalted, hooks);
  if (result.ok || result.outwardDone || isHalted?.()) return { result, ran: newest };
  for (const { procedure, version } of kept.slice(0, MAX_FALLBACK)) {
    if (isHalted?.()) return { result, ran: newest };
    let args: Args;
    try { args = checkArgs(procedure, input); } catch { continue; }
    const older = await runProcedure(procedure, args, driver, signal, isHalted, hooks);
    if (older.ok) return { result: older, ran: procedure, fallback: { version, newest: result } };
    if (older.outwardDone || isHalted?.()) return { result: older, ran: procedure }; // something may have gone out: report outwardDone accurately
  }
  return { result, ran: newest };
}

/** Told after a result that came from a kept version, so the agent knows its newest one is broken. */
export const fallbackText = ({ version, newest }: NonNullable<VersionedRun['fallback']>) =>
  `最新版第 ${newest.step} 步（${newest.action}）没跑通：${cut(newest.error, 80)}；这次退回第 ${version} 版跑通了。`;

/** Said at the moment it breaks, when the task is still in front of the agent: doing it by hand is how the new version gets made. */
export const REPAIR_NOW = '现在就修：先用 page_* 或 desktop 把这件事做完，再把走通的步骤用原来的名字 procedure_save 成新版（不另起一个新的），存完跑一次确认。';

export function failureText(path: string, result: Failure): string {
  const where = result.nested && result.path ? `，位置 ${result.path}` : '';
  return `${path} 没跑通：第 ${result.step} 步（${result.action}${where}）${result.error}。`
    + (result.outwardDone ? `这一步或之前有向外的动作，可能已经发出，先看页面确认，不要直接重跑；确认之后再把它修好存成新版。` : `还没有任何向外的动作。${REPAIR_NOW}`)
    + `\n当前页面：\n${result.page}`;
}

/** Two strings' shared adjacent-character pairs, as a 0..1 Dice ratio; used to find the closest control a broken anchor meant. */
function diceRatio(a: string, b: string): number {
  if (!a || !b) return 0;
  const pairs = (word: string) => { const chars = [...word]; return new Set(chars.slice(1).map((ch, i) => chars[i]! + ch)); };
  const x = pairs(a), y = pairs(b);
  const shared = [...x].filter(pair => y.has(pair)).length;
  return (2 * shared) / (x.size + y.size || 1);
}

/**
 * A broken step usually named a control that moved or was renamed. Given the page brief the failure already captured
 * (`[ref] role name` lines), find the visible control whose name is closest to the anchor the step was looking for, so
 * the agent has a concrete "did you mean…" instead of only "not found".
 */
export function nearestControl(page: string, wanted: string): { ref: string; role: string; name: string } | undefined {
  const want = wanted.trim();
  if (!want) return undefined;
  const rows = page.split('\n').map(line => /^\[(\d+)\]\s+(\S+)\s+(.*)$/u.exec(line)).filter((m): m is RegExpExecArray => m !== null)
    .map(m => ({ ref: m[1]!, role: m[2]!, name: m[3]!.replace(/（屏外）$/u, '').replace(/\s*=\s*.*$/u, '').trim() }));
  let best: { ref: string; role: string; name: string } | undefined, bestScore = 0;
  for (const row of rows) {
    const score = diceRatio(want, row.name);
    if (score > bestScore) { bestScore = score; best = row; }
  }
  return bestScore >= 0.5 ? best : undefined;
}

/** Summarizes what a failed step expected (anchor, condition, ref, URL or key) for structured repair packs. */
export function stepExpected(step: AnyStep): string | undefined {
  if ('ifExists' in step) return JSON.stringify(step.ifExists.anchor);
  if ('repeatUntil' in step) return step.repeatUntil.stopWhen === undefined ? undefined : JSON.stringify(step.repeatUntil.stopWhen);
  if ('open' in step) return step.open;
  if ('click' in step) return JSON.stringify(step.click);
  if ('type' in step) return JSON.stringify('into' in step.type ? step.type.into : { x: step.type.x, y: step.type.y });
  if ('drag' in step) return JSON.stringify(step.drag);
  if ('press' in step) return step.press;
  if ('wait' in step) return JSON.stringify(step.wait);
  if ('check' in step) return JSON.stringify(step.check);
  if ('extract' in step) return JSON.stringify(step.extract.list);
  if ('uia' in step) return JSON.stringify(step.uia);
  return undefined;
}

/** Builds a compact failure repair pack (failed step index, expectation, semantic delta, ±1 step snippet). */
export function buildRepairPack(procedure: Procedure, result: Failure): RepairPack {
  const startIndex = Math.max(0, result.step - 2);
  const endIndex = Math.min(procedure.steps.length, result.step + 1);
  const failedStep = procedure.steps[result.step - 1];
  const expected = result.expected ?? (failedStep ? stepExpected(failedStep) : undefined);
  return {
    step: result.step,
    path: result.path ?? ('step[' + (result.step - 1) + ']'),
    action: result.action,
    error: result.error,
    ...(expected !== undefined ? { expected } : {}),
    ...(result.wanted ? { wanted: result.wanted } : {}),
    ...(result.delta ? { delta: cut(result.delta, 800) } : {}),
    ...(result.onError ? { onError: result.onError } : {}),
    snippet: {
      startStep: startIndex + 1,
      steps: procedure.steps.slice(startIndex, endIndex),
    },
  };
}

/** Renders the repair pack as compact, parseable text appended after a non-outward replay failure. */
export function repairPackText(path: string, pack: RepairPack): string {
  return `\n【修复现场包】\n${JSON.stringify(pack)}\n修好后可直接调 procedure_save(path="${path}", patch="{\\"steps\\":[{\\"step\\":${pack.step},\\"op\\":\\"replace\\",\\"value\\":{...}}]}") 局部替换，自动保留旧版本。`;
}

/** A failure plus, when the page still shows something close to what the step wanted, a "did you mean" hint. */
export function failureWithHint(path: string, result: Failure, wanted?: string): string {
  const base = failureText(path, result);
  if (!wanted || result.outwardDone) return base;
  const near = nearestControl(result.page, wanted);
  if (!near) return base;
  return `${base}\n最接近的控件：[${near.ref}] ${near.role} ${near.name}（这一步找的是「${wanted}」）。`;
}

/** Cuts by characters, not UTF-16 units, so an emoji is never split. */
export const cut = (text: string, max: number) => { const chars = [...text]; return chars.length > max ? chars.slice(0, max).join('') + '…（截断）' : text; };

/** What the agent's tool hands back: the rows of its last extract and the values its scripts kept, cut to 2000 characters. */
export function resultText(result: Extract<RunResult, { ok: true }>): string {
  const out = { ...(result.rows.length ? { rows: result.rows } : {}), ...(Object.keys(result.values).length ? { values: result.values } : {}) };
  const text = Object.keys(out).length ? JSON.stringify(out) : '完成。';
  return cut(text + (result.notes?.length ? `\n（${result.notes.join('；')}）` : ''), 2000);
}

/** One line of the routine: the procedure's own summary, or its result; a failure is said as a failure, never as nothing. */
export function summaryLine(procedure: Procedure, result: RunResult): string {
  if (!result.ok) return `${procedurePath(procedure)} 没跑通（第 ${result.step} 步：${cut(result.error, 60)}）`;
  const values = { ...Object.fromEntries(Object.entries(result.values).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])), vars: result.values, count: String(result.rows.length) };
  const body = procedure.summary ? substitute(procedure.summary, values) : resultText(result);
  return `${procedurePath(procedure)}：${cut(body, 200)}`;
}

/** The one place a run, or the error that cut it off, becomes the note the catalog and the console show. */
export function noteRun(library: Pick<ProcedureLibrary, 'note'>, path: string, outcome: VersionedRun | { thrown: unknown }): void {
  if ('thrown' in outcome) return library.note(path, false, cut(errorText(outcome.thrown), 200));
  const { result, fallback } = outcome;
  if (result.ok) library.note(path, true, fallback && cut(fallbackText(fallback), 200));
  else library.note(path, false, cut(`第 ${result.step} 步：${result.error}`, 200));
}
