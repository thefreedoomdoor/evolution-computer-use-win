import { errorText } from '../shared/faults.ts';
import { describeAnchor, type Row } from '../browser/page.ts';
import type { ProcedureLibrary } from './library.ts';
import type { DesktopInput, DesktopResult } from '../desktop/desktop.ts';
import { isOpenTooSoon, isWebAddress, procedurePath, substitute, WEB_ONLY, type Anchor, type Computer, type Condition, type DesktopProcedure, type DesktopStep, type ExtractSpec, type MixedProcedure, type MixedStep, type Procedure, type Step, type Target } from './format.ts';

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

/** What replaying a desktop operation needs: the agent's `desktop` hands, each action answered with a fresh picture. */
export interface Hands { act(input: DesktopInput): Promise<DesktopResult>; about?(): { exe?: string; title?: string } | undefined }
/** Multi-surface runtime handed to mixed browser+desktop procedures. */
export interface MixedRuntime { page?: Driver; desktop?: Hands; session?: Hands; screen?: Hands }
export type RunDriver = Driver | Hands | MixedRuntime;
export type Args = Record<string, string | number | boolean>;
export type Failure = { ok: false; step: number; action: string; error: string; outwardDone: boolean; page: string; wanted?: string; delta?: string };
export interface RepairPack {
  step: number;
  action: string;
  error: string;
  expected?: string;
  wanted?: string;
  delta?: string;
  snippet: {
    startStep: number;
    steps: Array<Step | DesktopStep | MixedStep>;
  };
}
export type RunResult = { ok: true; rows: Row[]; values: Record<string, unknown> } | Failure;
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
export function describeStep(step: Step | DesktopStep): string {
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
  return '页面脚本';
}

/** The name of the control a step was looking for, when it names one by anchor (not by pixel): for a "did you mean". */
export function stepWanted(step: Step | DesktopStep): string | undefined {
  let anchor: Anchor | undefined;
  if ('click' in step) anchor = 'x' in step.click ? undefined : step.click;
  else if ('type' in step) anchor = 'into' in step.type ? step.type.into : undefined;
  else if ('extract' in step) anchor = step.extract.list;
  else if ('wait' in step) anchor = ('anchor' in step.wait) ? (step.wait as Condition).anchor : undefined;
  else if ('check' in step) anchor = step.check.anchor;
  return anchor?.name?.trim() || undefined;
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
  if ('wait' in step) { await driver.wait(fillCondition(step.wait, ctx), (step.wait.seconds ?? 10) * 1000, signal); return {}; }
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
export async function runProcedure(procedure: Procedure, args: Args, driver: RunDriver, signal?: AbortSignal, isHalted?: () => boolean): Promise<RunResult> {
  if (procedure.where === 'mixed') {
    if (!isMixedRuntime(driver)) throw new Error(`${procedurePath(procedure)} 是混合操作（浏览器+桌面），需要传入 MixedRuntime`);
    return runMixed(procedure, args, driver, signal, isHalted);
  }
  if (procedure.where !== undefined) {
    if (!('act' in driver)) throw new Error(`${procedurePath(procedure)} 是用户电脑上的操作，要在桌面控制里跑`);
    return runDesktop(procedure, args, driver, signal, isHalted);
  }
  if (!('open' in driver)) throw new Error(`${procedurePath(procedure)} 是网页上的操作，要在专用浏览器里跑`);
  let rows: Row[] = [], outwardDone = false;
  const values: Record<string, unknown> = {};
  const vars: Record<string, unknown> = {};
  for (const [index, step] of procedure.steps.entries()) {
    signal?.throwIfAborted();
    if (isHalted?.()) {
      const page = await driver.brief().catch(() => '（读不到当前页面）');
      return { ok: false, step: index + 1, action: describeStep(step), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page };
    }
    const outward = 'outward' in step && step.outward === true;
    try {
      const res = await executePageStep(step, makeCtx(args, vars), driver, vars, values, signal);
      if (res.rows !== undefined) rows = res.rows;
      if (outward) outwardDone = true;
    } catch (error) {
      if (signal?.aborted) throw error;
      const page = await driver.brief().catch(() => '（读不到当前页面）');
      const delta = await driver.delta?.().catch(() => undefined);
      // A failed outward step may still have gone out: it counts as done.
      return { ok: false, step: index + 1, action: describeStep(step), error: errorText(error), outwardDone: outwardDone || outward, page, ...(stepWanted(step) ? { wanted: stepWanted(step) } : {}), ...(delta ? { delta } : {}) };
    }
  }
  return { ok: true, rows, values };
}

function desktopInput(step: Exclude<DesktopStep, { wait: unknown }>, ctx: TemplateCtx): DesktopInput {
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
async function runDesktop(procedure: DesktopProcedure, args: Args, hands: Hands, signal?: AbortSignal, isHalted?: () => boolean): Promise<RunResult> {
  let outwardDone = false;
  let windowChecked = false;
  const values: Record<string, unknown> = {};
  const vars: Record<string, unknown> = {};
  // On the whole screen (the foreground desktop or a session container's own desktop) the agent's positions are pixels of a picture of it:
  // one is taken first, so they are measured on this screen. `desktop` instead works inside one bound window.
  if (procedure.where === 'screen' || procedure.where === 'session') {
    if (isHalted?.()) return { ok: false, step: 1, action: describeStep(procedure.steps[0] ?? { wait: { seconds: 0 } }), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page: '（最后一张截图附在结果里）' };
    await hands.act({ action: 'shot' });
  }
  const hasOpen = procedure.steps.some(step => 'open' in step);
  for (const [index, step] of procedure.steps.entries()) {
    signal?.throwIfAborted();
    if (isHalted?.()) {
      return { ok: false, step: index + 1, action: describeStep(step), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page: '（最后一张截图附在结果里）' };
    }
    const outward = 'outward' in step && step.outward === true;
    try {
      if ('wait' in step) {
        const waited = await sleep(step.wait.seconds * 1000, signal, isHalted);
        if (waited === 'halted') {
          return { ok: false, step: index + 1, action: describeStep(step), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page: '（最后一张截图附在结果里）' };
        }
      }
      else {
        if (!hasOpen && !windowChecked) { checkWindow(procedure.window, hands); windowChecked = true; }
        const result = await hands.act(desktopInput(step, makeCtx(args, vars)));
        if ('uia' in step && step.saveAs) { vars[step.saveAs] = result.text; values[step.saveAs] = result.text; }
        if ('open' in step) { checkWindow(procedure.window, hands); windowChecked = true; }
      }
      if (outward) outwardDone = true;
    } catch (error) {
      if (signal?.aborted) throw error;
      const early = isOpenTooSoon(procedure.steps, index) ? '（回放时步与步之间不停，可能是窗口还没出来；在这一步前面加 wait）' : '';
      return { ok: false, step: index + 1, action: describeStep(step), error: errorText(error) + early, outwardDone: outwardDone || outward, page: '（最后一张截图附在结果里）' };
    }
  }
  return { ok: true, rows: [], values };
}

async function runMixed(procedure: MixedProcedure, args: Args, runtime: MixedRuntime, signal?: AbortSignal, isHalted?: () => boolean): Promise<RunResult> {
  let rows: Row[] = [], outwardDone = false;
  const values: Record<string, unknown> = {};
  const vars: Record<string, unknown> = {};
  const shotTaken = new Set<Computer>();
  const windowChecked = new Set<Computer>();
  for (const [index, step] of procedure.steps.entries()) {
    signal?.throwIfAborted();
    if (isHalted?.()) {
      const page = step.surface === 'page' && runtime.page
        ? await runtime.page.brief().catch(() => '（读不到当前页面）')
        : '（最后一张截图附在结果里）';
      return { ok: false, step: index + 1, action: describeStep(step), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page };
    }
    const outward = 'outward' in step && step.outward === true;
    const ctx = makeCtx(args, vars);
    if (step.surface === 'page') {
      const pageDriver = runtime.page;
      if (!pageDriver) {
        return { ok: false, step: index + 1, action: describeStep(step), error: `${procedurePath(procedure)} 第 ${index + 1} 步需要 page 执行器，但当前未连接专用浏览器`, outwardDone, page: '（没有可用页面）' };
      }
      try {
        const res = await executePageStep(step, ctx, pageDriver, vars, values, signal);
        if (res.rows !== undefined) rows = res.rows;
        if (outward) outwardDone = true;
      } catch (error) {
        if (signal?.aborted) throw error;
        const page = await pageDriver.brief().catch(() => '（读不到当前页面）');
        const delta = await pageDriver.delta?.().catch(() => undefined);
        return { ok: false, step: index + 1, action: describeStep(step), error: errorText(error), outwardDone: outwardDone || outward, page, ...(stepWanted(step) ? { wanted: stepWanted(step) } : {}), ...(delta ? { delta } : {}) };
      }
    } else {
      const hands = runtime[step.surface];
      if (!hands) {
        return { ok: false, step: index + 1, action: describeStep(step), error: `${procedurePath(procedure)} 第 ${index + 1} 步需要 ${step.surface} 执行器，但当前未打开/未就绪`, outwardDone, page: '（没有可用画面）' };
      }
      try {
        if ((step.surface === 'screen' || step.surface === 'session') && !shotTaken.has(step.surface)) {
          await hands.act({ action: 'shot' });
          shotTaken.add(step.surface);
        }
        if ('wait' in step) {
          const waited = await sleep(step.wait.seconds * 1000, signal, isHalted);
          if (waited === 'halted') {
            return { ok: false, step: index + 1, action: describeStep(step), error: '检测到急停（desktop-stopped），已立即中止剩余步骤', outwardDone, page: '（最后一张截图附在结果里）' };
          }
        } else {
          const hasOpenOnSurface = procedure.steps.some(s => s.surface === step.surface && 'open' in s);
          if (!hasOpenOnSurface && !windowChecked.has(step.surface)) { checkWindow(procedure.window, hands); windowChecked.add(step.surface); }
          const result = await hands.act(desktopInput(step, ctx));
          if ('uia' in step && step.saveAs) { vars[step.saveAs] = result.text; values[step.saveAs] = result.text; }
          if ('open' in step) { checkWindow(procedure.window, hands); windowChecked.add(step.surface); }
        }
        if (outward) outwardDone = true;
      } catch (error) {
        if (signal?.aborted) throw error;
        return { ok: false, step: index + 1, action: describeStep(step), error: errorText(error), outwardDone: outwardDone || outward, page: '（最后一张截图附在结果里）' };
      }
    }
  }
  return { ok: true, rows, values };
}

/**
 * Runs the agent's newest version; when it fails before anything went out, the agent's kept versions newest first, since a site may
 * serve its old and new page side by side and a repair for one must not lose the other. The newest's failure is the
 * one reported when none works. A kept version whose parameters no longer fit the call is skipped.
 */
export async function runVersions(newest: Procedure, kept: KeptVersion[], input: Record<string, unknown>, driver: RunDriver, signal?: AbortSignal, isHalted?: () => boolean): Promise<VersionedRun> {
  const result = await runProcedure(newest, checkArgs(newest, input), driver, signal, isHalted);
  if (result.ok || result.outwardDone || isHalted?.()) return { result, ran: newest };
  for (const { procedure, version } of kept.slice(0, MAX_FALLBACK)) {
    if (isHalted?.()) return { result, ran: newest };
    let args: Args;
    try { args = checkArgs(procedure, input); } catch { continue; }
    const older = await runProcedure(procedure, args, driver, signal, isHalted);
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
  return `${path} 没跑通：第 ${result.step} 步（${result.action}）${result.error}。`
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
export function stepExpected(step: Step | DesktopStep | MixedStep): string | undefined {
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
  const expected = failedStep ? stepExpected(failedStep) : undefined;
  return {
    step: result.step,
    action: result.action,
    error: result.error,
    ...(expected !== undefined ? { expected } : {}),
    ...(result.wanted ? { wanted: result.wanted } : {}),
    ...(result.delta ? { delta: cut(result.delta, 800) } : {}),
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
  return cut(text, 2000);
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
