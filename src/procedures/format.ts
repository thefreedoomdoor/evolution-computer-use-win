import { PAGE_KEYS } from '../browser/page.ts';
import { desktopKey, holdMs, UIA_OPS } from '../desktop/desktop.ts';

/** Finds an element by what a person sees: its role and name, text it shows, `data-testid`, or a CSS selector; `nth` picks among several. */
export interface Anchor { role?: string; name?: string; text?: string; css?: string; testId?: string; nth?: number }
export interface Condition { text?: string; anchor?: Anchor; url?: string }
export interface ExtractSpec { list: Anchor; fields: Record<string, Anchor & { attr?: string }>; limit?: number }
export type Target = { ref: number } | { anchor: Anchor };
/** 人工盲接管：暂停等用户操作，用户点「继续」后做只读校验再恢复。 */
export interface HandoffVerify { text?: string; url?: string; anchor?: Anchor }
export interface HandoffSpec { prompt: string; timeoutSeconds?: number; verify?: HandoffVerify }
export interface DesktopHandoffSpec { prompt: string; timeoutSeconds?: number; verify?: { text?: string } }
export type Step =
  | { open: string }
  | { click: Anchor; outward?: boolean }
  | { type: { into: Anchor; text: string }; outward?: boolean }
  | { press: string; outward?: boolean }
  | { wait: Condition & { seconds?: number } }
  | { check: Condition }
  | { extract: ExtractSpec; allowEmpty?: boolean; saveAs?: string }
  | { script: string; as?: string; saveAs?: string; outward?: boolean; allowEmpty?: boolean }
  | { handoff: HandoffSpec };
export interface Param { type: 'string' | 'number' | 'boolean'; required?: boolean; description?: string }
/** How the rows of the last `extract` become message records; every value is a template over the row and the arguments. */
export interface MessageMap {
  channel: string; accountId: string; conversationType: 'private' | 'group'; conversationId: string; messageId: string;
  speakerId: string; speakerName?: string; conversationName?: string; content: string; occurredAt?: string;
  /** Evaluates to `true` for the agent's own messages. */
  outgoing?: string;
}
/** A pixel on the screenshot `desktop` gives of the current window (long edge about 1280), so it follows the window's size. */
export interface Point { x: number; y: number }
export type Direction = 'up' | 'down' | 'left' | 'right';
/** Steps on the user's computer, the `desktop` actions written down: nothing to read there, only pictures. */
// 每一步都可以加 reason（为什么做这一步）：原样写进审计，用户看得见 agent 的打算。
export type UiaOp = (typeof UIA_OPS)[number];
/** 桌面步骤的语义锚点（优先于存档坐标）：UIA 的 AutomationId / ControlType+Name，或 OCR 文本。 */
export interface DesktopAnchor { automationId?: string; controlType?: string; name?: string; text?: string }
export type DesktopStep =
  | { open: string; reason?: string }
  | { click: Point & { double?: boolean; right?: boolean; hold?: number; anchor?: DesktopAnchor; strictAnchor?: boolean }; outward?: boolean; reason?: string }
  | { drag: Point & { x2: number; y2: number; right?: boolean; hold?: number }; outward?: boolean; reason?: string }
  | { type: { text: string } & Partial<Point> & { anchor?: DesktopAnchor; strictAnchor?: boolean }; outward?: boolean; reason?: string }
  | { press: string; hold?: number; outward?: boolean; reason?: string }
  | { scroll: { direction: Direction } & Partial<Point>; reason?: string }
  | { wait: { seconds: number }; reason?: string }
  | { uia: { op: UiaOp; ref?: string; value?: string; max?: number }; saveAs?: string; outward?: boolean; reason?: string }
  | { handoff: DesktopHandoffSpec; reason?: string };
/** Execution surface for each step inside a mixed browser+desktop procedure. */
export type Surface = 'page' | Computer;
export type MixedStep =
  | ({ surface: 'page' } & Step)
  | ({ surface: Computer } & DesktopStep);
interface Common {
  name: string; category: string; description: string; params: Record<string, Param>;
  /** 草稿：会话污点门禁落下的版本，等用户在设置页「操作审阅」批准后才能回放。 */
  draft?: true;
  /** 为什么是草稿（≤500 字）。只有 draft 时才有。 */
  draftNote?: string;
}
export interface PageProcedure extends Common { where?: undefined; steps: Step[]; onAlarm?: boolean; summary?: string; messages?: MessageMap }
/** `desktop` is replayed in background mode (one window), `screen` in foreground mode (the whole screen, real input), `session` in a child session container (a full session desktop). */
export type Computer = 'desktop' | 'screen' | 'session';
export interface DesktopProcedure extends Common { where: Computer; steps: DesktopStep[]; onAlarm?: undefined; summary?: undefined; messages?: undefined; window?: { exe?: string; title?: string } }
export interface MixedProcedure extends Common { where: 'mixed'; steps: MixedStep[]; onAlarm?: undefined; summary?: string; messages?: undefined; window?: { exe?: string; title?: string } }
export type Procedure = PageProcedure | DesktopProcedure | MixedProcedure;

export class ProcedureError extends Error { override name = 'ProcedureError'; }
const fail = (path: string, why: string): never => { throw new ProcedureError(`${path}：${why}`); };

/** A category or operation name is also a folder or file name, so it holds no path characters. */
export const ENTRY_NAME = /^[\p{L}\p{N}_-]{1,40}$/u;
/** The agent's own notes for a category live in `<category>/目录.md`, so no operation may take that name. */
export const GUIDE_NAME = '目录';
/** Where files the development build left flat in `procedures/` belong. */
export const UNSORTED = '未分类';
const FIELD_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,30}$/;
const TEMPLATE = /\{\{(vars\.[a-zA-Z_][a-zA-Z0-9_]*|[a-zA-Z_][a-zA-Z0-9_]*)\}\}/g;
const ACTIONS = ['open', 'click', 'type', 'press', 'wait', 'check', 'extract', 'script', 'handoff'] as const;
const EXTRAS: Record<(typeof ACTIONS)[number], string[]> = { open: [], click: ['outward'], type: ['outward'], press: ['outward'], wait: [], check: [], extract: ['allowEmpty', 'saveAs'], script: ['as', 'saveAs', 'outward', 'allowEmpty'], handoff: [] };
const SURFACES: readonly Surface[] = ['page', 'desktop', 'screen', 'session'];
const RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const ANCHOR_KEYS = ['role', 'name', 'text', 'css', 'testId', 'nth'];
const MAX_STEPS = 40, MAX_SCRIPT = 4000, MAX_TEXT = 500;

const stringifyValue = (value: unknown): string =>
  value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);

export const substitute = (text: string, values: Record<string, unknown>) => text.replace(TEMPLATE, (_all, key: string) => {
  if (Object.hasOwn(values, key)) return stringifyValue(values[key]);
  if (key.startsWith('vars.') && Object.hasOwn(values, 'vars')) {
    const vars = values.vars;
    const varName = key.slice(5);
    if (vars && typeof vars === 'object' && !Array.isArray(vars) && Object.hasOwn(vars, varName)) {
      return stringifyValue((vars as Record<string, unknown>)[varName]);
    }
  }
  return '';
});
/** The agent's browser reads the web, not the computer: no file:, chrome:, edge:, javascript: or data: pages. */
export const WEB_ONLY = '只能打开 http 或 https 地址';
export const isWebAddress = (url: string) => /^https?:\/\//i.test(url.trim()) || url.trim() === 'about:blank';
const names = (text: string) => [...text.matchAll(TEMPLATE)].map(match => match[1]!);

const record = (value: unknown, path: string): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : fail(path, '应该是一个对象');
/** A typo like `nmae` must not quietly turn an anchor into "any link". */
function only(input: Record<string, unknown>, keys: readonly string[], path: string): void {
  for (const key of Object.keys(input)) if (input[key] !== undefined && !keys.includes(key)) fail(path, `不认识 ${key}`);
}
function identifier(value: string, path: string, what: string): string {
  if (!FIELD_NAME.test(value) || RESERVED.has(value)) fail(path, `${what} ${value} 只能用字母、数字和下划线，且不能是 ${[...RESERVED].join('、')}`);
  return value;
}
function text(value: unknown, path: string, max = MAX_TEXT, known?: ReadonlySet<string>): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max) return fail(path, `应该是 1 到 ${max} 字的文字`);
  if (known) for (const name of names(value)) {
    if (!known.has(name)) {
      fail(path, name.startsWith('vars.')
        ? `{{${name}}} 不是已声明的变量（前面的步骤没有 saveAs: "${name.slice(5)}"）`
        : `{{${name}}} 不是已声明的参数或字段`);
    }
  }
  return value;
}
const optionalText = (value: unknown, path: string, known?: ReadonlySet<string>) => value === undefined ? undefined : text(value, path, MAX_TEXT, known);
const flag = (value: unknown, path: string) => value === undefined ? undefined : typeof value === 'boolean' ? value : fail(path, '应该是 true 或 false');
const DESKTOP_ANCHOR_KEYS = ['automationId', 'controlType', 'name', 'text'] as const;
/** 桌面语义锚点：至少写一个，回放时优先按它找控件，找不到才用 x/y。 */
function desktopAnchorSpec(value: unknown, path: string, known: ReadonlySet<string>): DesktopAnchor {
  const input = record(value, path);
  only(input, DESKTOP_ANCHOR_KEYS, path);
  const out: DesktopAnchor = {};
  for (const key of DESKTOP_ANCHOR_KEYS) { const field = optionalText(input[key], `${path}.${key}`, known); if (field !== undefined) out[key] = field; }
  if (!out.automationId && !out.controlType && !out.name && !out.text) fail(path, '桌面上至少要有 automationId、controlType、name、text（OCR）中的一个');
  return out;
}
/** 人工盲接管：prompt 1-300 字，timeoutSeconds 1-3600（默认 600）；桌面只支持 text 校验，网页支持 text/url/anchor。 */
function handoffSpec(value: unknown, path: string, known: ReadonlySet<string>, desktop: boolean): HandoffSpec | DesktopHandoffSpec {
  const input = record(value, `${path}.handoff`);
  only(input, ['prompt', 'timeoutSeconds', 'verify'], `${path}.handoff`);
  const prompt = text(input.prompt, `${path}.handoff.prompt`, 300, known);
  let timeoutSeconds: number | undefined;
  if (input.timeoutSeconds !== undefined) {
    if (typeof input.timeoutSeconds !== 'number' || !Number.isFinite(input.timeoutSeconds) || input.timeoutSeconds < 1 || input.timeoutSeconds > 3600) fail(`${path}.handoff.timeoutSeconds`, '应该是 1 到 3600 的秒数');
    timeoutSeconds = input.timeoutSeconds as number;
  }
  let verify: HandoffVerify | { text?: string } | undefined;
  if (input.verify !== undefined) {
    const v = record(input.verify, `${path}.handoff.verify`);
    if (desktop) {
      only(v, ['text'], `${path}.handoff.verify`);
      const verifyText = optionalText(v.text, `${path}.handoff.verify.text`, known);
      if (!verifyText) fail(`${path}.handoff.verify`, '桌面上的 handoff 校验只支持 text');
      verify = { text: verifyText };
    } else {
      verify = condition(v, `${path}.handoff.verify`, known);
    }
  }
  return { prompt, ...(timeoutSeconds === undefined ? {} : { timeoutSeconds }), ...(verify === undefined ? {} : { verify }) };
}

/** `bare` is for an extract field that names only an attribute: it reads the list item itself. */
function anchor(value: unknown, path: string, known: ReadonlySet<string>, extra: readonly string[] = [], bare = false): Anchor {
  const input = record(value, path);
  only(input, [...ANCHOR_KEYS, ...extra], path);
  const out: Anchor = {};
  for (const key of ['role', 'name', 'text', 'css', 'testId'] as const) { const field = optionalText(input[key], `${path}.${key}`, known); if (field !== undefined) out[key] = field; }
  if (!bare && !out.role && !out.name && !out.text && !out.css && !out.testId) fail(path, '至少要有 role、name、text、css、testId 中的一个');
  if (input.nth !== undefined) { if (!Number.isSafeInteger(input.nth) || (input.nth as number) < 0 || (input.nth as number) > 50) fail(`${path}.nth`, '应该是 0 到 50 的整数'); out.nth = input.nth as number; }
  return out;
}
function condition(value: unknown, path: string, known: ReadonlySet<string>, extra: readonly string[] = []): Condition {
  const input = record(value, path);
  only(input, ['text', 'url', 'anchor', ...extra], path);
  const out: Condition = {};
  const textValue = optionalText(input.text, `${path}.text`, known), urlValue = optionalText(input.url, `${path}.url`, known);
  if (textValue !== undefined) out.text = textValue;
  if (urlValue !== undefined) out.url = urlValue;
  if (input.anchor !== undefined) out.anchor = anchor(input.anchor, `${path}.anchor`, known);
  if (!out.text && !out.url && !out.anchor) fail(path, '至少要有 text、url、anchor 中的一个');
  return out;
}
function extract(value: unknown, path: string, known: ReadonlySet<string>): ExtractSpec {
  const input = record(value, path);
  only(input, ['list', 'fields', 'limit'], path);
  const fields = record(input.fields, `${path}.fields`);
  const entries = Object.entries(fields);
  if (!entries.length || entries.length > 12) fail(`${path}.fields`, '要有 1 到 12 个字段');
  const out: ExtractSpec = { list: anchor(input.list, `${path}.list`, known), fields: {} };
  for (const [name, field] of entries) {
    identifier(name, `${path}.fields`, '字段名');
    const attr = optionalText(record(field, `${path}.fields.${name}`).attr, `${path}.fields.${name}.attr`);
    out.fields[name] = { ...anchor(field, `${path}.fields.${name}`, known, ['attr'], attr !== undefined), ...(attr === undefined ? {} : { attr }) };
  }
  if (input.limit !== undefined) { if (!Number.isSafeInteger(input.limit) || (input.limit as number) < 1 || (input.limit as number) > 20) fail(`${path}.limit`, '应该是 1 到 20 的整数'); out.limit = input.limit as number; }
  return out;
}
function parseSaveAs(value: unknown, path: string, savedVars: Set<string>, known: Set<string>): string | undefined {
  if (value === undefined) return undefined;
  const varName = identifier(String(value), `${path}.saveAs`, '变量名');
  if (savedVars.has(varName)) fail(`${path}.saveAs`, `${varName} 已经被前面的步骤保存过了`);
  savedVars.add(varName);
  known.add(`vars.${varName}`);
  return varName;
}
/** `taken` holds the names a `script` result may not reuse; `savedVars` tracks `saveAs` variables in `vars.*`. */
function step(value: unknown, path: string, known: Set<string>, taken: Set<string>, savedVars: Set<string>): Step {
  const input = record(value, path);
  const actions = ACTIONS.filter(action => action in input);
  if (actions.length !== 1) return fail(path, `每一步只能有一个动作（${ACTIONS.join('、')}）`);
  const action = actions[0]!;
  for (const key of Object.keys(input)) if (key !== action && !EXTRAS[action].includes(key)) fail(path, `${action} 这一步不认识 ${key}`);
  const outward = flag(input.outward, `${path}.outward`), allowEmpty = flag(input.allowEmpty, `${path}.allowEmpty`);
  const extra = outward === undefined ? {} : { outward }, empty = allowEmpty === undefined ? {} : { allowEmpty };
  switch (action) {
    case 'open': {
      const address = text(input.open, `${path}.open`, 2000, known);
      // An address that starts with a parameter can only be checked once it is filled in, when the step runs.
      if (!address.trimStart().startsWith('{{') && !isWebAddress(address)) fail(`${path}.open`, WEB_ONLY);
      return { open: address };
    }
    case 'click': return { click: anchor(input.click, `${path}.click`, known), ...extra };
    case 'type': { const body = record(input.type, `${path}.type`); only(body, ['into', 'text'], `${path}.type`); return { type: { into: anchor(body.into, `${path}.type.into`, known), text: text(body.text, `${path}.type.text`, 2000, known) }, ...extra }; }
    case 'press': {
      const key = text(input.press, `${path}.press`, 40);
      if (!PAGE_KEYS.includes(key)) fail(`${path}.press`, `不认识按键 ${key}，可用：${PAGE_KEYS.join('、')}`);
      return { press: key, ...extra };
    }
    case 'wait': {
      const seconds = record(input.wait, `${path}.wait`).seconds;
      if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0 || seconds > 60)) fail(`${path}.wait.seconds`, '应该是大于 0、不超过 60 的秒数');
      return { wait: { ...condition(input.wait, `${path}.wait`, known, ['seconds']), ...(seconds === undefined ? {} : { seconds: seconds as number }) } };
    }
    case 'check': return { check: condition(input.check, `${path}.check`, known) };
    case 'extract': {
      const spec = extract(input.extract, `${path}.extract`, known);
      const saveAs = parseSaveAs(input.saveAs, path, savedVars, known);
      return { extract: spec, ...empty, ...(saveAs === undefined ? {} : { saveAs }) };
    }
    case 'script': {
      const as = input.as === undefined ? undefined : identifier(String(input.as), `${path}.as`, '结果名');
      if (as !== undefined) { if (taken.has(as)) fail(`${path}.as`, `${as} 已经被参数、count 或前面的步骤用了`); taken.add(as); }
      const saveAs = parseSaveAs(input.saveAs, path, savedVars, known);
      // Only a kept value is checked for emptiness, so the flag means nothing without `as` or `saveAs`.
      if (allowEmpty !== undefined && as === undefined && saveAs === undefined) fail(`${path}.allowEmpty`, '只用在带 as 或 saveAs 的脚本上');
      return { script: text(input.script, `${path}.script`, MAX_SCRIPT), ...(as === undefined ? {} : { as }), ...(saveAs === undefined ? {} : { saveAs }), ...extra, ...empty };
    }
    case 'handoff': return { handoff: handoffSpec(input.handoff, path, known, false) as HandoffSpec };
  }
}
const DESKTOP_ACTIONS = ['open', 'click', 'drag', 'type', 'press', 'scroll', 'wait', 'uia', 'handoff'] as const;
const DIRECTIONS: Direction[] = ['up', 'down', 'left', 'right'];
function coordinate(value: unknown, path: string): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 4000 ? value : fail(path, '应该是截图上的像素（0 到 4000 的数）');
}
/** Seconds held, checked as the agent's `desktop` checks them; absent for a plain press. */
function held(value: unknown, path: string): { hold?: number } {
  if (value === undefined) return {};
  try { holdMs(value as number); } catch (error) { fail(path, error instanceof Error ? error.message : String(error)); }
  return { hold: value as number };
}
/** Both x and y or neither: half a point would land somewhere the agent never chose. */
function optionalPoint(input: Record<string, unknown>, path: string): Partial<Point> {
  if (input.x === undefined && input.y === undefined) return {};
  return { x: coordinate(input.x, `${path}.x`), y: coordinate(input.y, `${path}.y`) };
}
function desktopStep(value: unknown, path: string, known: Set<string>, savedVars: Set<string>): DesktopStep {
  const input = record(value, path);
  const actions = DESKTOP_ACTIONS.filter(action => action in input);
  if (actions.length !== 1) return fail(path, `每一步只能有一个动作（${DESKTOP_ACTIONS.join('、')}）`);
  const action = actions[0]!;
  const canGoOut = action === 'click' || action === 'drag' || action === 'type' || action === 'press' || action === 'uia';
  for (const key of Object.keys(input)) if (key !== action && key !== 'reason' && !(canGoOut && key === 'outward') && !(action === 'press' && key === 'hold') && !(action === 'uia' && key === 'saveAs')) fail(path, `${action} 这一步不认识 ${key}`);
  const outward = flag(input.outward, `${path}.outward`), extra = outward === undefined ? {} : { outward };
  // 为什么做这一步：审计会原样记下来，用户看得见 agent 的打算。
  const named = input.reason === undefined ? {} : { reason: text(input.reason, `${path}.reason`, 300, known) };
  switch (action) {
    case 'open': return { open: text(input.open, `${path}.open`, 200, known), ...named };
    case 'click': {
      const body = record(input.click, `${path}.click`);
      only(body, ['x', 'y', 'double', 'right', 'hold', 'anchor', 'strictAnchor'], `${path}.click`);
      const double = flag(body.double, `${path}.click.double`), right = flag(body.right, `${path}.click.right`);
      const anchor = body.anchor === undefined ? undefined : desktopAnchorSpec(body.anchor, `${path}.click.anchor`, known);
      const strictAnchor = flag(body.strictAnchor, `${path}.click.strictAnchor`);
      if (strictAnchor !== undefined && anchor === undefined) fail(`${path}.click.strictAnchor`, 'strictAnchor 只在带 anchor 时才有意义');
      return { click: { x: coordinate(body.x, `${path}.click.x`), y: coordinate(body.y, `${path}.click.y`), ...(double ? { double } : {}), ...(right ? { right } : {}), ...held(body.hold, `${path}.click.hold`), ...(anchor === undefined ? {} : { anchor }), ...(strictAnchor === true ? { strictAnchor: true } : {}) }, ...extra, ...named };
    }
    case 'drag': {
      const body = record(input.drag, `${path}.drag`);
      only(body, ['x', 'y', 'x2', 'y2', 'right', 'hold'], `${path}.drag`);
      const right = flag(body.right, `${path}.drag.right`);
      return { drag: { x: coordinate(body.x, `${path}.drag.x`), y: coordinate(body.y, `${path}.drag.y`), x2: coordinate(body.x2, `${path}.drag.x2`), y2: coordinate(body.y2, `${path}.drag.y2`), ...(right ? { right } : {}), ...held(body.hold, `${path}.drag.hold`) }, ...extra, ...named };
    }
    case 'type': {
      const body = record(input.type, `${path}.type`);
      only(body, ['text', 'x', 'y', 'anchor', 'strictAnchor'], `${path}.type`);
      const anchor = body.anchor === undefined ? undefined : desktopAnchorSpec(body.anchor, `${path}.type.anchor`, known);
      const strictAnchor = flag(body.strictAnchor, `${path}.type.strictAnchor`);
      if (strictAnchor !== undefined && anchor === undefined) fail(`${path}.type.strictAnchor`, 'strictAnchor 只在带 anchor 时才有意义');
      return { type: { text: text(body.text, `${path}.type.text`, 2000, known), ...optionalPoint(body, `${path}.type`), ...(anchor === undefined ? {} : { anchor }), ...(strictAnchor === true ? { strictAnchor: true } : {}) }, ...extra, ...named };
    }
    case 'press': {
      const key = text(input.press, `${path}.press`, 40);
      try { desktopKey(key); } catch (error) { fail(`${path}.press`, error instanceof Error ? error.message : String(error)); }
      return { press: key, ...held(input.hold, `${path}.hold`), ...extra, ...named };
    }
    case 'scroll': {
      const body = record(input.scroll, `${path}.scroll`);
      only(body, ['direction', 'x', 'y'], `${path}.scroll`);
      if (!DIRECTIONS.includes(body.direction as Direction)) fail(`${path}.scroll.direction`, `应该是 ${DIRECTIONS.join('、')}`);
      return { scroll: { direction: body.direction as Direction, ...optionalPoint(body, `${path}.scroll`) }, ...named };
    }
    case 'wait': {
      const body = record(input.wait, `${path}.wait`);
      only(body, ['seconds'], `${path}.wait`);
      if (typeof body.seconds !== 'number' || !Number.isFinite(body.seconds) || body.seconds <= 0 || body.seconds > 60) fail(`${path}.wait.seconds`, '桌面上只能等几秒：大于 0、不超过 60');
      return { wait: { seconds: body.seconds as number }, ...named };
    }
    case 'uia': {
      const body = record(input.uia, `${path}.uia`);
      only(body, ['op', 'ref', 'value', 'max'], `${path}.uia`);
      const op = text(body.op, `${path}.uia.op`, 30) as UiaOp;
      if (!UIA_OPS.includes(op)) fail(`${path}.uia.op`, `不认识 op ${op}，可用：${UIA_OPS.join('、')}`);
      const ref = optionalText(body.ref, `${path}.uia.ref`, known);
      let val: string | undefined;
      if (body.value !== undefined) {
        if (typeof body.value !== 'string' || body.value.length > 2000) fail(`${path}.uia.value`, '应该是 0 到 2000 字的文字');
        for (const name of names(body.value as string)) {
          if (!known.has(name)) {
            fail(`${path}.uia.value`, name.startsWith('vars.')
              ? `{{${name}}} 不是已声明的变量（前面的步骤没有 saveAs: "${name.slice(5)}"）`
              : `{{${name}}} 不是已声明的参数或字段`);
          }
        }
        val = body.value as string;
      }
      let max: number | undefined;
      if (body.max !== undefined) {
        if (!Number.isSafeInteger(body.max) || (body.max as number) < 1 || (body.max as number) > 500) fail(`${path}.uia.max`, '应该是 1 到 500 的整数');
        max = body.max as number;
      }
      const saveAs = parseSaveAs(input.saveAs, path, savedVars, known);
      return {
        uia: { op, ...(ref === undefined ? {} : { ref }), ...(val === undefined ? {} : { value: val }), ...(max === undefined ? {} : { max }) },
        ...(saveAs === undefined ? {} : { saveAs }),
        ...extra,
        ...named,
      };
    }
    case 'handoff': return { handoff: handoffSpec(input.handoff, path, known, true) as DesktopHandoffSpec, ...named };
  }
}
function params(value: unknown): Record<string, Param> {
  const input = record(value ?? {}, 'params');
  const out: Record<string, Param> = {};
  for (const [name, raw] of Object.entries(input)) {
    identifier(name, 'params', '参数名');
    const param = record(raw, `params.${name}`);
    only(param, ['type', 'required', 'description'], `params.${name}`);
    if (!['string', 'number', 'boolean'].includes(param.type as string)) fail(`params.${name}.type`, '应该是 string、number 或 boolean');
    const required = flag(param.required, `params.${name}.required`), description = optionalText(param.description, `params.${name}.description`);
    out[name] = { type: param.type as Param['type'], ...(required === undefined ? {} : { required }), ...(description === undefined ? {} : { description }) };
  }
  return out;
}
function messages(value: unknown, known: ReadonlySet<string>): MessageMap {
  const input = record(value, 'messages');
  only(input, ['channel', 'accountId', 'conversationType', 'conversationId', 'messageId', 'speakerId', 'speakerName', 'conversationName', 'content', 'occurredAt', 'outgoing'], 'messages');
  const channel = text(input.channel, 'messages.channel', 40);
  if (!/^[a-z][a-z0-9-]*$/.test(channel)) fail('messages.channel', '只能用小写字母、数字和连字符，例如 bilibili');
  if (input.conversationType !== 'private' && input.conversationType !== 'group') fail('messages.conversationType', '应该是 private 或 group');
  const out: MessageMap = {
    channel, conversationType: input.conversationType as MessageMap['conversationType'],
    accountId: text(input.accountId, 'messages.accountId', MAX_TEXT, known), conversationId: text(input.conversationId, 'messages.conversationId', MAX_TEXT, known),
    messageId: text(input.messageId, 'messages.messageId', MAX_TEXT, known), speakerId: text(input.speakerId, 'messages.speakerId', MAX_TEXT, known),
    content: text(input.content, 'messages.content', MAX_TEXT, known),
  };
  for (const key of ['speakerName', 'conversationName', 'occurredAt', 'outgoing'] as const) { const field = optionalText(input[key], `messages.${key}`, known); if (field !== undefined) out[key] = field; }
  return out;
}

export const procedurePath = (procedure: Pick<Procedure, 'category' | 'name'>) => `${procedure.category}/${procedure.name}`;

/** A desktop step right after input that opens the window it needs: by hand there was time between them, in a replay none. */
export const isOpenTooSoon = (steps: DesktopStep[], index: number) => index > 0 && 'open' in steps[index]! && !('wait' in steps[index - 1]!) && !('open' in steps[index - 1]!);
/**
 * What a saved desktop operation is likely to trip on, said when the agent saves it rather than refused: the agent may know
 * better, and the agent learns it either way. A page operation has its own waits and checks.
 */
export function desktopAdvice(procedure: Procedure): string[] {
  if (procedure.where === undefined) return [];
  const desktopSteps = procedure.where === 'mixed'
    ? procedure.steps.filter((s): s is Extract<MixedStep, { surface: Computer }> => s.surface !== 'page')
    : procedure.steps;
  if (!desktopSteps.length) return [];
  const advice = desktopSteps.flatMap((step, index) => isOpenTooSoon(desktopSteps, index) && 'open' in step
    ? [`第 ${index + 1} 步 open「${step.open}」紧跟在上一步后面，回放时中间不停；手动做时这个窗口是过一会儿才出来的，要的话在中间加 {"wait":{"seconds":1}}。`] : []);
  if (!desktopSteps.some(step => 'outward' in step && step.outward)) advice.push('没有一步标 outward：会把东西发出去的那一步（发送、发表）要标 "outward": true，没跑通时才知道可能已经发出去了。');
  return advice;
}
export function entryName(value: unknown, path: string): string {
  if (typeof value !== 'string' || !ENTRY_NAME.test(value) || value === GUIDE_NAME) return fail(path, `只能用文字、数字、下划线和连字符，1 到 40 个字，不能是「${GUIDE_NAME}」`);
  return value;
}

/**
 * The agent's tool file, checked through: a mistake is refused with where it is, so nothing half-valid is ever saved or run.
 * `category` is the folder the file sits in, used when the file does not say.
 */
/** The window a desktop operation was saved against: exe and/or title, checked before a blind replay. */
function parseWindow(value: unknown): { exe?: string; title?: string } {
  const obj = record(value, 'window');
  only(obj, ['exe', 'title'], 'window');
  const exe = obj.exe === undefined ? undefined : text(obj.exe, 'window.exe', 120);
  const title = obj.title === undefined ? undefined : text(obj.title, 'window.title', 200);
  if (exe === undefined && title === undefined) fail('window', '要写 exe 或 title（至少一个）');
  return { ...(exe === undefined ? {} : { exe }), ...(title === undefined ? {} : { title }) };
}

export function parseProcedure(value: unknown, category = UNSORTED): Procedure {
  const input = record(value, '工具');
  only(input, ['name', 'category', 'description', 'params', 'where', 'steps', 'onAlarm', 'summary', 'messages', 'window', 'draft', 'draftNote'], '工具');
  const name = entryName(input.name, 'name');
  const own = input.category === undefined ? category : entryName(input.category, 'category');
  const declared = params(input.params);
  const draft = flag(input.draft, 'draft');
  if (draft === false) fail('draft', '只能写 true（草稿）或不写');
  const draftNote = optionalText(input.draftNote, 'draftNote', undefined);
  if (draftNote !== undefined && draft !== true) fail('draftNote', '只有草稿（draft: true）才能写 draftNote');
  const draftFields = { ...(draft === true ? { draft: true as const } : {}), ...(draftNote === undefined ? {} : { draftNote }) };
  const known = new Set(Object.keys(declared));
  const savedVars = new Set<string>();
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > MAX_STEPS) fail('steps', `要有 1 到 ${MAX_STEPS} 步`);
  if (input.where !== undefined && input.where !== 'desktop' && input.where !== 'screen' && input.where !== 'session' && input.where !== 'mixed') fail('where', '只能是 desktop（后台模式走通的）、screen（前台模式走通的）、session（会话容器里走通的）或 mixed（浏览器+桌面混合）；网页上的不写');
  if (input.window !== undefined && input.where !== 'desktop' && input.where !== 'screen' && input.where !== 'session' && input.where !== 'mixed') fail('window', '只有桌面操作能写 window（保存时用于回放前校验是不是同一个程序）');
  if (input.where === 'mixed') {
    for (const key of ['onAlarm', 'messages']) if (input[key] !== undefined) fail(key, '混合操作不能用');
    const taken = new Set([...known, 'count']);
    const mixedSteps = (input.steps as unknown[]).map((item, index): MixedStep => {
      const obj = record(item, `steps[${index}]`);
      const surface = obj.surface;
      if (typeof surface !== 'string' || !SURFACES.includes(surface as Surface)) fail(`steps[${index}].surface`, `mixed 流程的每一步都必须声明 surface（${SURFACES.join('、')}）`);
      const rest = { ...obj };
      delete rest.surface;
      if (surface === 'page') return { surface: 'page', ...step(rest, `steps[${index}]`, known, taken, savedVars) };
      return { surface: surface as Computer, ...desktopStep(rest, `steps[${index}]`, known, savedVars) };
    });
    const win = input.window === undefined ? undefined : parseWindow(input.window);
    const values = new Set([...known, 'count', ...mixedSteps.flatMap(item => 'script' in item && item.as ? [item.as] : []), ...[...savedVars].map(v => `vars.${v}`)]);
    const summary = optionalText(input.summary, 'summary', values);
    return {
      name, category: own, description: text(input.description, 'description'), params: declared, where: 'mixed', steps: mixedSteps,
      ...(summary === undefined ? {} : { summary }),
      ...(win === undefined ? {} : { window: win }),
      ...draftFields,
    };
  }
  if (input.where === 'desktop' || input.where === 'screen' || input.where === 'session') {
    // Nothing on the desktop can be read back, and nothing there may run unseen as a routine.
    for (const key of ['onAlarm', 'summary', 'messages']) if (input[key] !== undefined) fail(key, '桌面上的操作不能用');
    const steps = (input.steps as unknown[]).map((item, index) => desktopStep(item, `steps[${index}]`, known, savedVars));
    const win = input.window === undefined ? undefined : parseWindow(input.window);
    return { name, category: own, description: text(input.description, 'description'), params: declared, where: input.where, steps, ...(win === undefined ? {} : { window: win }), ...draftFields };
  }
  const taken = new Set([...known, 'count']);
  const steps = (input.steps as unknown[]).map((item, index) => step(item, `steps[${index}]`, known, taken, savedVars));
  const onAlarm = flag(input.onAlarm, 'onAlarm');
  if (onAlarm && Object.values(declared).some(param => param.required)) fail('onAlarm', '例行自动跑的操作不能有必填参数');
  if (onAlarm && steps.some(item => 'outward' in item && item.outward)) fail('onAlarm', '例行自动跑的操作不能有向外发出的步骤');
  const fields = new Set([...known, ...steps.flatMap(item => 'extract' in item ? Object.keys(item.extract.fields) : [])]);
  const values = new Set([...known, 'count', ...steps.flatMap(item => 'script' in item && item.as ? [item.as] : []), ...[...savedVars].map(v => `vars.${v}`)]);
  if (input.messages !== undefined && !steps.some(item => 'extract' in item)) fail('messages', '只有带 extract 的工具才能声明消息');
  const summary = optionalText(input.summary, 'summary', values);
  return {
    name, category: own, description: text(input.description, 'description'), params: declared, steps,
    ...(onAlarm === undefined ? {} : { onAlarm }), ...(summary === undefined ? {} : { summary }),
    ...(input.messages === undefined ? {} : { messages: messages(input.messages, fields) }),
    ...draftFields,
  };
}

export interface StepPatchOp {
  /** 1-based step index to replace/delete, or insert before when op === 'insert'. */
  step: number;
  /** Defaults to 'replace'. */
  op?: 'replace' | 'insert' | 'delete';
  /** Required for 'replace' and 'insert'; forbidden for 'delete'. */
  value?: unknown;
}
export interface ProcedurePatch {
  steps: StepPatchOp[];
  description?: string;
  summary?: string;
  window?: { exe?: string; title?: string };
}

/**
 * Applies targeted step-level edits to an existing procedure and re-validates the full result via `parseProcedure`.
 * Ops are applied from highest step index to lowest so earlier indices stay stable.
 */
export function applyProcedurePatch(base: Procedure, patchValue: unknown): Procedure {
  const input = record(patchValue, 'patch');
  only(input, ['steps', 'description', 'summary', 'window'], 'patch');
  if (!Array.isArray(input.steps) || !input.steps.length) fail('patch.steps', '应该是非空数组');
  const rawSteps = input.steps as unknown[];

  const steps = structuredClone(base.steps) as unknown[];
  const ops: Array<{ step: number; op: 'replace' | 'insert' | 'delete'; value?: unknown; order: number }> = [];
  const touched = new Set<string>();

  for (let i = 0; i < rawSteps.length; i++) {
    const raw = record(rawSteps[i], `patch.steps[${i}]`);
    only(raw, ['step', 'op', 'value'], `patch.steps[${i}]`);
    const rawOp = raw.op === undefined ? 'replace' : raw.op;
    if (rawOp !== 'replace' && rawOp !== 'insert' && rawOp !== 'delete') {
      return fail(`patch.steps[${i}].op`, '只能是 replace、insert 或 delete');
    }
    const op = rawOp as 'replace' | 'insert' | 'delete';
    const maxStep = op === 'insert' ? steps.length + 1 : steps.length;
    if (!Number.isSafeInteger(raw.step) || (raw.step as number) < 1 || (raw.step as number) > maxStep) {
      fail(`patch.steps[${i}].step`, `应该是 1 到 ${maxStep} 的整数`);
    }
    if ((op === 'replace' || op === 'insert') && raw.value === undefined) {
      fail(`patch.steps[${i}].value`, `${op} 操作必须提供 value`);
    }
    if (op === 'delete' && raw.value !== undefined) {
      fail(`patch.steps[${i}].value`, 'delete 操作不能传 value');
    }
    const stepNo = raw.step as number;
    if (op !== 'insert') {
      const key = `mod:${stepNo}`;
      if (touched.has(key)) fail(`patch.steps[${i}].step`, `不能对第 ${stepNo} 步重复执行 replace/delete`);
      touched.add(key);
    }
    ops.push({ step: stepNo, op, value: raw.value, order: i });
  }

  // Apply highest step first so inserts/deletes do not shift lower indices.
  // For identical step index, apply replace/delete before insert (so insert lands right before the replaced step).
  const rank = (op: 'replace' | 'insert' | 'delete') => op === 'insert' ? 1 : 0;
  ops.sort((a, b) => b.step - a.step || rank(a.op) - rank(b.op) || b.order - a.order);

  for (const item of ops) {
    const idx = item.step - 1;
    if (item.op === 'replace') steps[idx] = item.value;
    else if (item.op === 'delete') steps.splice(idx, 1);
    else steps.splice(idx, 0, item.value);
  }

  const candidate: Record<string, unknown> = { ...structuredClone(base), steps };
  if (input.description !== undefined) candidate.description = input.description;
  if (input.summary !== undefined) candidate.summary = input.summary;
  if (input.window !== undefined) candidate.window = input.window;
  return parseProcedure(candidate, base.category);
}
