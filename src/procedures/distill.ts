// src/procedures/distill.ts
// v0.9.0 确定性自动蒸馏核心（零 LLM 调用，docs/design/v0_9_0_visual_grounding_and_auto_distill.md §3.1）。
// 把一次「走通」的审计轨迹清洗成待人工审阅的流程草稿：剔除纯观测与失败重试、折叠回退、
// 升级语义锚点（网页 role/name/css，桌面 UIA/OCR，无锚点保留像素坐标并记相对坐标/分辨率）、
// 参数化用户输入/URL 查询参数/文件名，并继承污点与外发风险。草稿只落在
// <dataDir>/procedures/_drafts/<id>.json，绝不进入正常操作库，也不参与 computer_use 召回。
//
// 审计记录（AuditRecord）故意隐去了输入文本，也记不下网页元素的锚点；为了确定性蒸馏，
// 调用方可以在记录上附带这些可选字段（只读，不改 codec）：
//   rawText / inputText / args.text   输入原文（AuditRecord.text 是隐去后的占位）
//   anchor / element / target.anchor  语义锚点（网页 Anchor / 桌面 DesktopAnchor）
//   screen / viewport / window        分辨率 { width, height }，用于像素步骤的相对坐标说明
//   outward: true                     该步是不可逆外发边界
//   tainted: true                     该记录已受污点影响
//   steps / args.steps                批处理（batch / page_batch）的内层步骤明细
//   batchAnchors / batchStepOk        page_batch 每个子步骤解析后的语义锚点与是否走通
//   op / ref / value / max            desktop uia 的调用参数
//   mode: 'l3' | 'foreground'         前台执行过的痕迹
//   url                               打开地址原文（action 里的 query 会被审计打码）

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { PAGE_KEYS } from '../browser/page.ts';
import { desktopKey, holdMs, UIA_OPS } from '../desktop/desktop.ts';
import { durableWrite } from '../shared/files.ts';
import type { AuditRecord } from '../trace/codec.ts';
import {
  ENTRY_NAME, GUIDE_NAME, isWebAddress, parseProcedure, UNSORTED,
  type Anchor, type Computer, type Condition, type DesktopAnchor, type DesktopStep, type Direction, type MixedStep, type Param, type Step, type UiaOp,
} from './format.ts';
import { isHashedClassToken } from './lint.ts';

export class AutoDistillError extends Error {
  override name = 'AutoDistillError';
}

/** 自动蒸馏草稿目录：<dataDir>/procedures/_drafts，不属于任何分类。 */
export const AUTO_DRAFT_DIR = '_drafts';
/** 草稿编号（同时是文件名）：防路径穿越，与审阅路由 AUTO_DRAFT_ID 一致。 */
export const AUTO_DRAFT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
/** 触发自动蒸馏所需的最少有效状态变更动作数。 */
export const MIN_AUTO_DISTILL_ACTIONS = 3;
export const MAX_AUTO_STEPS = 40;
export const AUTO_DRAFT_RISK_FLAGS = ['tainted', 'outward', 'pixel-only', 'foreground', 'script'] as const;
export type AutoDraftRiskFlag = (typeof AUTO_DRAFT_RISK_FLAGS)[number];
export type AutoDraftWhere = 'page' | Computer | 'mixed';

export interface AutoDistillOptions {
  /** 会话已脏（taint.dirty()）：草稿强制 tainted。 */
  tainted?: boolean;
  /** 草稿名称/分类（会清洗成合法 ENTRY_NAME）；不写用安全默认值。 */
  name?: string;
  category?: string;
  description?: string;
  /** 只取这个 session 的记录。 */
  session?: string;
  /** 只取这个 tool 的记录。 */
  tool?: string;
  /** 覆盖触发门槛（默认 MIN_AUTO_DISTILL_ACTIONS）。 */
  minActions?: number;
  /** 覆盖 createdAt（ISO 字符串或 Date）与 id（测试/调用方指定）；id 必须合法。 */
  now?: Date | string;
  id?: string;
}

export interface AutoDistillDraft {
  id: string;
  createdAt: string;
  draft: true;
  autoDistilled: true;
  tainted: boolean;
  riskFlags: AutoDraftRiskFlag[];
  examples?: Record<string, string>;
  name: string;
  category: string;
  description: string;
  where: AutoDraftWhere;
  steps: Array<Step | DesktopStep | MixedStep>;
  params: Record<string, Param>;
}

type SurfaceKind = 'page' | 'desktop';
type ActionOp = 'open' | 'click' | 'type' | 'press' | 'scroll' | 'drag' | 'uia' | 'script' | 'wait' | 'other';

interface RawAction {
  /** 原始 records 下标与批处理内序号。 */
  order: number;
  sub: number;
  /** 归一化的动作名（page_click / desktop:click_text / batch / page_batch 等）。 */
  tool: string;
  surface: SurfaceKind;
  op: ActionOp;
  ok: boolean;
  record: AuditRecord;
  /** 记录字段 + 批处理内层步骤字段的统一视图。 */
  fields: Record<string, unknown>;
}

const PAGE_STATE_OPS: Record<string, ActionOp> = {
  page_open: 'open', page_click: 'click', page_type: 'type', page_press: 'press', page_scroll: 'scroll', page_eval: 'script',
};
const DESKTOP_STATE_OPS: Record<string, ActionOp> = {
  open: 'open', click: 'click', click_text: 'click', drag: 'drag', type: 'type', paste: 'type', press: 'press', scroll: 'scroll',
};
const PAGE_KEY_SET = new Set<string>(PAGE_KEYS);
const UIA_READ_OPS = new Set<string>(['list', 'getText', 'wait']);
const DIRECTIONS: readonly string[] = ['up', 'down', 'left', 'right'];
const CONCEALED = /‹(?:已隐去|内容已隐去)[^›]*›/;

const str = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const num = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const plainObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const isConcealed = (value: string): boolean => CONCEALED.test(value);
const clip = (value: string, max: number): string => { const chars = [...value]; return chars.length > max ? chars.slice(0, max).join('') : value; };
const firstToken = (text: string): string => text.trim().split(/\s+/)[0] ?? '';
const stripTemplates = (value: string): string => value.replace(/\{\{[^{}]*\}\}/g, '').trim();

function actionRemainder(record: AuditRecord): string {
  const action = typeof record.action === 'string' ? record.action : '';
  const tool = typeof record.tool === 'string' ? record.tool : '';
  return action.startsWith(tool) ? action.slice(tool.length).trim() : action.trim();
}

function batchInnerSteps(loose: Record<string, unknown>): Record<string, unknown>[] | undefined {
  let raw: unknown = loose.steps;
  if (raw === undefined) raw = plainObject(loose.args)?.steps;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { return undefined; }
  }
  if (!Array.isArray(raw)) return undefined;
  const steps = raw.map(item => plainObject(item)).filter((item): item is Record<string, unknown> => item !== undefined && typeof item.action === 'string');
  return steps.length ? steps : undefined;
}

function collectActions(records: readonly AuditRecord[], options: AutoDistillOptions): RawAction[] {
  const out: RawAction[] = [];
  records.forEach((record, index) => {
    if (!record || typeof record !== 'object') return;
    if (options.session !== undefined && record.session !== options.session) return;
    if (options.tool !== undefined && record.tool !== options.tool) return;
    const tool = str(record.tool);
    const loose = record as unknown as Record<string, unknown>;
    if (tool === 'page_batch' || tool === 'batch') {
      const surface: SurfaceKind = tool === 'page_batch' ? 'page' : 'desktop';
      const inner = batchInnerSteps(loose);
      if (inner) {
        const anchors = Array.isArray(loose.batchAnchors) ? loose.batchAnchors : [];
        const oks = Array.isArray(loose.batchStepOk) ? loose.batchStepOk : undefined;
        inner.forEach((step, sub) => {
          const action = str(step.action);
          if (!action) return;
          const resolved = plainObject(anchors[sub]);
          const fields = resolved ? { ...step, anchor: resolved } : { ...step };
          const ok = oks ? oks[sub] === true : record.ok === true;
          if (surface === 'page') {
            if (action === 'wait' || action === 'expect') {
              const seconds = num(step.seconds);
              const condition = plainObject(step.condition);
              // 批处理里的 wait 没有 condition 只是盲等（纯秒数），不能当成“等某段文字出现”。
              const waitFields: Record<string, unknown> = { ...(condition ? { condition } : {}), ...(seconds === undefined ? {} : { seconds }) };
              out.push({ order: index, sub, tool: 'page_' + action, surface, op: 'wait', ok, record, fields: waitFields });
              return;
            }
            const mapped = PAGE_STATE_OPS['page_' + action];
            if (!mapped) return; // wait/expect 不算可回放步骤
            out.push({ order: index, sub, tool: 'page_' + action, surface, op: mapped, ok, record, fields });
            return;
          }
          const mapped = DESKTOP_STATE_OPS[action];
          if (!mapped) return;
          out.push({ order: index, sub, tool: 'desktop:' + action, surface, op: mapped, ok, record, fields });
        });
        return;
      }
      // 批处理没有内层明细：算 1 个状态变更动作，但不产出可回放步骤。
      if (record.ok === true) out.push({ order: index, sub: 0, tool, surface, op: 'other', ok: true, record, fields: loose });
      return;
    }
    if (tool === 'desktop') {
      const name = str(record.action);
      const mapped = DESKTOP_STATE_OPS[name];
      if (mapped) {
        out.push({ order: index, sub: 0, tool: 'desktop:' + name, surface: 'desktop', op: mapped, ok: record.ok === true, record, fields: loose });
        return;
      }
      if (name === 'uia') {
        const args = plainObject(loose.args);
        const op = str(loose.op) || str(args?.op);
        if (op && (UIA_OPS as readonly string[]).includes(op) && !UIA_READ_OPS.has(op)) {
          out.push({ order: index, sub: 0, tool: 'desktop:uia', surface: 'desktop', op: 'uia', ok: record.ok === true, record, fields: loose });
        }
      }
      return;
    }
    if (tool === 'page_wait') {
      out.push({ order: index, sub: 0, tool, surface: 'page', op: 'wait', ok: record.ok === true, record, fields: loose });
      return;
    }
    const mapped = PAGE_STATE_OPS[tool];
    if (mapped) out.push({ order: index, sub: 0, tool, surface: 'page', op: mapped, ok: record.ok === true, record, fields: loose });
  });
  return out;
}

// ---------- 锚点升级 ----------

function anchorSource(fields: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of ['anchor', 'element', 'target']) {
    const obj = plainObject(fields[key]);
    if (!obj) continue;
    return plainObject(obj.anchor) ?? obj;
  }
  const args = plainObject(fields.args);
  return plainObject(args?.anchor) ?? plainObject(args?.element);
}

/** 过滤动态哈希 class（css-in-js / CSS Modules / hex 哈希），只留稳定语义选择器。 */
function sanitizeCss(raw: string): string | undefined {
  const parts = raw.split(/\s+/).map(part => part.trim()).filter(Boolean);
  const out: string[] = [];
  for (const part of parts) {
    const cleaned = part.replace(/\.([A-Za-z_][A-Za-z0-9_-]*)/g, (all, token: string) => (isHashedClassToken(token) ? '' : all));
    if (!cleaned) continue;
    if (/^[>+~]$/.test(cleaned)) { if (out.length && !/^[>+~]$/.test(out[out.length - 1]!)) out.push(cleaned); continue; }
    out.push(cleaned);
  }
  const text = out.join(' ').replace(/\s*([>+~])\s*/g, ' $1 ').replace(/\s+/g, ' ').trim();
  if (!text || /^[.#>+~\s]*$/.test(text)) return undefined;
  return clip(text, 300);
}

function pageAnchorOf(fields: Record<string, unknown>): Anchor | undefined {
  const src = anchorSource(fields);
  if (!src) return undefined;
  const out: Anchor = {};
  for (const key of ['role', 'name', 'text', 'testId'] as const) {
    const value = stripTemplates(str(src[key]));
    if (value) out[key] = clip(value, 500);
  }
  const css = str(src.css);
  if (css) { const clean = sanitizeCss(css); if (clean) out.css = clean; }
  const nth = num(src.nth);
  if (nth !== undefined && Number.isSafeInteger(nth) && nth >= 0 && nth <= 50) out.nth = nth;
  return out.role || out.name || out.text || out.css || out.testId ? out : undefined;
}

const desktopAnchorKey = (anchor: DesktopAnchor): string => JSON.stringify([anchor.automationId ?? '', anchor.controlType ?? '', anchor.name ?? '', anchor.text ?? '']);
const pageAnchorKey = (anchor: Anchor): string => JSON.stringify([anchor.role ?? '', anchor.name ?? '', anchor.text ?? '', anchor.css ?? '', anchor.testId ?? '', anchor.nth ?? null]);

function desktopAnchorOf(action: RawAction): DesktopAnchor | undefined {
  const src = anchorSource(action.fields);
  const out: DesktopAnchor = {};
  if (src) {
    for (const key of ['automationId', 'controlType', 'name', 'text'] as const) {
      const value = stripTemplates(str(src[key]));
      if (value) out[key] = clip(value, 500);
    }
  }
  if (!out.automationId && !out.controlType && !out.name && !out.text) {
    // OCR 点击（click_text）自带文字锚点；被隐去的查询词不能当锚点。
    const text = str(action.fields.text);
    if (action.tool === 'desktop:click_text' && text && !isConcealed(text)) out.text = clip(text, 500);
  }
  return out.automationId || out.controlType || out.name || out.text ? out : undefined;
}

function resolutionOf(fields: Record<string, unknown>): { width: number; height: number } | undefined {
  for (const key of ['viewport', 'screen', 'window', 'display', 'resolution']) {
    const raw = fields[key];
    const obj = plainObject(raw);
    if (obj) {
      const width = num(obj.width) ?? num(obj.w);
      const height = num(obj.height) ?? num(obj.h);
      if (width && height && width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
    }
    if (Array.isArray(raw) && raw.length >= 2) {
      const width = num(raw[0]), height = num(raw[1]);
      if (width && height && width > 0 && height > 0) return { width: Math.round(width), height: Math.round(height) };
    }
  }
  return undefined;
}

/** 无锚点的像素步骤：把相对坐标与分辨率写进 reason，作为回放定位的元信息。 */
function pixelReason(fields: Record<string, unknown>, x: number, y: number): string {
  const resolution = resolutionOf(fields);
  if (resolution) {
    return `像素定位（无 UIA/OCR 锚点）：相对坐标 (${(x / resolution.width).toFixed(3)}, ${(y / resolution.height).toFixed(3)})，分辨率 ${resolution.width}x${resolution.height}`;
  }
  return `像素定位（无 UIA/OCR 锚点）：坐标 (${Math.round(x)}, ${Math.round(y)})`;
}

function pageRefOf(action: RawAction): number | undefined {
  const direct = num(action.fields.ref);
  if (direct !== undefined) return direct;
  const match = /^(\d+)\b/.exec(actionRemainder(action.record));
  return match ? Number(match[1]) : undefined;
}

function typeTargetKey(action: RawAction): string | undefined {
  if (action.surface === 'page') {
    const anchor = pageAnchorOf(action.fields);
    if (anchor) return 'page:' + pageAnchorKey(anchor);
    const ref = pageRefOf(action);
    return ref === undefined ? undefined : `page:ref:${ref}`;
  }
  const anchor = desktopAnchorOf(action);
  if (anchor) return 'desktop:' + desktopAnchorKey(anchor);
  const x = num(action.fields.x), y = num(action.fields.y);
  return x !== undefined && y !== undefined ? `desktop:${x},${y}` : undefined;
}
// ---------- 清洗与步骤构造 ----------

const MAX_POINT = 4000;
const FOREGROUND_MODES = new Set(['l3', 'foreground', 'screen']);

function coordinateOf(value: unknown): number | undefined {
  const n = num(value);
  if (n === undefined || n < 0 || n > MAX_POINT) return undefined;
  return n;
}

function pointOf(action: RawAction): { x: number; y: number } | undefined {
  const x = coordinateOf(action.fields.x) ?? coordinateOf(action.record.x);
  const y = coordinateOf(action.fields.y) ?? coordinateOf(action.record.y);
  return x === undefined || y === undefined ? undefined : { x, y };
}

function inputTextOf(action: RawAction): string | undefined {
  for (const key of ['text', 'inputText', 'rawText']) {
    const value = str(action.fields[key]);
    if (value && !isConcealed(value)) return value;
  }
  const value = str(action.record.text);
  if (value && !isConcealed(value)) return value;
  return undefined;
}

function openTargetOf(action: RawAction): string {
  if (action.surface === 'page') return str(action.fields.url) || firstToken(actionRemainder(action.record));
  const explicit = str(action.fields.open) || str(action.fields.app) || str(action.fields.path);
  if (explicit) return explicit;
  const fallback = firstToken(actionRemainder(action.record));
  return fallback && fallback.toLowerCase() !== 'open' ? fallback : '';
}

function outwardOf(action: RawAction): boolean {
  const loose = action.record as unknown as Record<string, unknown>;
  return action.fields.outward === true || loose.outward === true;
}

function foregroundOf(action: RawAction): boolean {
  const loose = action.record as unknown as Record<string, unknown>;
  return FOREGROUND_MODES.has(str(action.fields.mode) || str(loose.mode));
}

function taintedRecord(action: RawAction): boolean {
  const loose = action.record as unknown as Record<string, unknown>;
  return action.fields.tainted === true || loose.tainted === true;
}

const signatureOf = (action: RawAction): string => `${action.surface}:${action.op}:${targetKeyOf(action)}`;

function targetKeyOf(action: RawAction): string {
  if (action.surface === 'page') {
    const anchor = pageAnchorOf(action.fields);
    if (anchor) return 'page:' + pageAnchorKey(anchor);
    const ref = pageRefOf(action);
    return ref === undefined ? 'page:?' : `page:ref:${ref}`;
  }
  const anchor = desktopAnchorOf(action);
  if (anchor) return 'desktop:' + desktopAnchorKey(anchor);
  const point = pointOf(action);
  return point ? `desktop:${point.x},${point.y}` : 'desktop:?';
}

/** 剔除失败重试与纯观测，折叠重复点击与被后续 type 完全覆盖的旧输入。 */
function cleanActions(actions: readonly RawAction[]): RawAction[] {
  const kept: RawAction[] = [];
  for (const action of actions) {
    if (action.ok !== true) continue;
    if (action.op === 'other') continue;
    const previous = kept[kept.length - 1];
    if (previous && action.op === 'type' && previous.op === 'type') {
      const before = typeTargetKey(previous), now = typeTargetKey(action);
      if (before !== undefined && before === now) { kept[kept.length - 1] = action; continue; }
    }
    if (previous && signatureOf(previous) === signatureOf(action) && (action.op === 'click' || action.op === 'press' || action.op === 'scroll')) continue;
    kept.push(action);
  }
  return kept;
}

interface BuildResult {
  steps: Array<Step | DesktopStep>;
  /** 与 steps 同步的 surface 列表，供 mixed 流程补 surface 字段。 */
  kinds: SurfaceKind[];
  params: Record<string, Param>;
  examples: Record<string, string>;
  surfaces: Set<SurfaceKind>;
  flags: Set<AutoDraftRiskFlag>;
}

/** 把 wait / expect / page_wait 的等待条件归一成 Procedure 的 Condition（只认 text / url / anchor）。 */
function waitConditionOf(fields: Record<string, unknown>): Condition | undefined {
  const src = plainObject(fields.condition) ?? fields;
  const out: Record<string, unknown> = {};
  const text = str(src.text);
  if (text) out.text = clip(text, 500);
  const url = str(src.url);
  if (url && isWebAddress(url)) out.url = url;
  const rawAnchor = plainObject(src.anchor);
  if (rawAnchor) {
    const anchor = pageAnchorOf({ anchor: rawAnchor });
    if (anchor) out.anchor = anchor;
  }
  return out.text || out.url || out.anchor ? out as Condition : undefined;
}

function buildPageStep(action: RawAction, params: Record<string, Param>, examples: Record<string, string>, querySeen: { used: boolean }): Step | undefined {
  const outward = outwardOf(action) ? { outward: true } : {};
  switch (action.op) {
    case 'open': {
      const url = openTargetOf(action);
      if (!url || !isWebAddress(url)) return undefined;
      const cut = url.indexOf('?');
      const query = cut >= 0 ? url.slice(cut + 1) : '';
      if (query && !querySeen.used) {
        querySeen.used = true;
        params.query = { type: 'string', required: true, description: '打开地址的查询串（不含 ?）' };
        examples.query = query;
        return { open: `${url.slice(0, cut + 1)}{{query}}` };
      }
      return { open: url };
    }
    case 'click': {
      const anchor = pageAnchorOf(action.fields);
      return anchor ? { click: anchor, ...outward } : undefined;
    }
    case 'type': {
      const anchor = pageAnchorOf(action.fields);
      const value = inputTextOf(action);
      if (!anchor || !value) return undefined;
      if (anchor.role === 'select') return undefined;
      const name = nextArgName(params, examples, value);
      return { type: { into: anchor, text: `{{${name}}}` }, ...outward };
    }
    case 'press': {
      const key = str(action.fields.key) || str(action.record.key) || firstToken(actionRemainder(action.record));
      if (!key || !PAGE_KEY_SET.has(key)) return undefined;
      return { press: key, ...outward };
    }
    case 'script': {
      const code = str(action.fields.script) || str((action.record as unknown as Record<string, unknown>).script);
      if (!code || isConcealed(code)) return undefined;
      return { script: clip(code, 4000), ...outward };
    }
    case 'wait': {
      const cond = waitConditionOf(action.fields);
      const rawSeconds = num(action.fields.seconds);
      const seconds = rawSeconds !== undefined && Number.isFinite(rawSeconds) && rawSeconds > 0 ? Math.min(60, rawSeconds) : undefined;
      if (!cond && seconds === undefined) return undefined;
      return { wait: { ...(cond ?? {}), ...(seconds === undefined ? {} : { seconds }) } };
    }
    default: return undefined;
  }
}

function nextArgName(params: Record<string, Param>, examples: Record<string, string>, value: string): string {
  for (const [key, seen] of Object.entries(examples)) if (seen === value && key.startsWith('arg_')) return key;
  let n = 1;
  while (params[`arg_${n}`]) n += 1;
  const name = `arg_${n}`;
  params[name] = { type: 'string', required: true, description: `第 ${n} 处输入的内容` };
  examples[name] = value;
  return name;
}

function buildDesktopStep(action: RawAction, flags: Set<AutoDraftRiskFlag>): DesktopStep | undefined {
  const outward = outwardOf(action) ? { outward: true } : {};
  const anchor = desktopAnchorOf(action);
  const point = pointOf(action);
  switch (action.op) {
    case 'open': {
      const app = openTargetOf(action);
      return app ? { open: app } : undefined;
    }
    case 'click': {
      const name = action.tool === 'desktop:click_text' ? str(action.fields.text) : '';
      if (!point && !anchor) return undefined;
      if (!anchor) flags.add('pixel-only');
      const reason = anchor ? undefined : pixelReason(action.fields, point!.x, point!.y);
      return {
        click: { x: point?.x ?? 0, y: point?.y ?? 0, ...(action.fields.double === true ? { double: true } : {}), ...(action.fields.right === true || action.record.right === true ? { right: true } : {}), ...(anchor ? { anchor } : {}) },
        ...outward,
        ...(reason ? { reason } : {}),
      };
    }
    case 'type': {
      const value = inputTextOf(action);
      if (!value) return undefined;
      if (!anchor) flags.add('pixel-only');
      return {
        type: { text: value, ...(point ? { x: point.x, y: point.y } : {}), ...(anchor ? { anchor } : {}) },
        ...outward,
      };
    }
    case 'press': {
      const key = str(action.fields.key) || str(action.record.key);
      if (!key) return undefined;
      return { press: key, ...outward };
    }
    case 'scroll': {
      const direction = str(action.fields.direction) || str(action.record.direction);
      if (!DIRECTIONS.includes(direction)) return undefined;
      return { scroll: { direction: direction as Direction, ...(point ? { x: point.x, y: point.y } : {}) } };
    }
    case 'drag': {
      const x2 = coordinateOf(action.fields.x2) ?? coordinateOf(action.record.x2);
      const y2 = coordinateOf(action.fields.y2) ?? coordinateOf(action.record.y2);
      if (!point || x2 === undefined || y2 === undefined) return undefined;
      return { drag: { x: point.x, y: point.y, x2, y2 }, ...outward };
    }
    case 'uia': {
      const args = plainObject(action.fields.args);
      const op = str(action.fields.op) || str(args?.op);
      if (!op || !(UIA_OPS as readonly string[]).includes(op) || UIA_READ_OPS.has(op)) return undefined;
      const ref = str(action.fields.ref) || str(args?.ref);
      const value = str(action.fields.value) || str(args?.value);
      const max = num(action.fields.max) ?? num(args?.max);
      return {
        uia: { op: op as UiaOp, ...(ref ? { ref } : {}), ...(value ? { value } : {}), ...(max === undefined ? {} : { max }) },
        ...outward,
      };
    }
    default: return undefined;
  }
}

function buildSteps(kept: readonly RawAction[]): BuildResult {
  const steps: Array<Step | DesktopStep> = [];
  const kinds: SurfaceKind[] = [];
  const params: Record<string, Param> = {};
  const examples: Record<string, string> = {};
  const surfaces = new Set<SurfaceKind>();
  const flags = new Set<AutoDraftRiskFlag>();
  const querySeen = { used: false };
  for (const action of kept) {
    if (taintedRecord(action)) flags.add('tainted');
    if (outwardOf(action)) flags.add('outward');
    if (foregroundOf(action)) flags.add('foreground');
    const step = action.surface === 'page'
      ? buildPageStep(action, params, examples, querySeen)
      : buildDesktopStep(action, flags);
    if (!step) continue;
    surfaces.add(action.surface);
    steps.push(step);
    kinds.push(action.surface);
  }
  return { steps, kinds, params, examples, surfaces, flags };
}

// ---------- 名称与编号 ----------

const pad2 = (value: number): string => String(value).padStart(2, '0');
function stampOf(at: Date): string {
  return `${at.getFullYear()}${pad2(at.getMonth() + 1)}${pad2(at.getDate())}-${pad2(at.getHours())}${pad2(at.getMinutes())}${pad2(at.getSeconds())}`;
}

export function draftIdFor(seed: string, at: Date | string = new Date()): string {
  const date = at instanceof Date ? at : new Date(at);
  const when = Number.isFinite(date.getTime()) ? stampOf(date) : stampOf(new Date());
  let hash = 0;
  for (const ch of seed) hash = (hash * 31 + ch.codePointAt(0)!) % 0xffffffff;
  return `auto-${when}-${(hash >>> 0).toString(16).padStart(6, '0').slice(0, 6)}`;
}

function cleanName(value: string, fallback: string): string {
  const trimmed = value.trim();
  if (ENTRY_NAME.test(trimmed) && trimmed !== GUIDE_NAME) return trimmed;
  return fallback;
}

// ---------- 入口 ----------

export function shouldAutoDistill(records: readonly AuditRecord[], options: AutoDistillOptions = {}): boolean {
  const actions = collectActions(records, options);
  if (!actions.length) return false;
  const stateActions = actions.filter(action => action.op !== 'script' && action.op !== 'wait');
  if (!stateActions.length) return false;
  if (stateActions[stateActions.length - 1]!.ok !== true) return false;
  const effective = stateActions.filter(action => action.ok === true);
  return effective.length >= Math.max(1, options.minActions ?? MIN_AUTO_DISTILL_ACTIONS);
}

export function distillAutoDraft(records: readonly AuditRecord[], options: AutoDistillOptions = {}): AutoDistillDraft {
  if (!shouldAutoDistill(records, options)) {
    throw new AutoDistillError(`这条轨迹还不够蒸馏成流程：要有至少 ${options.minActions ?? MIN_AUTO_DISTILL_ACTIONS} 个走通的状态变更动作，并且最后一步是成功的。`);
  }
  const all = collectActions(records, options);
  const kept = cleanActions(all);
  const built = buildSteps(kept);
  if (!built.steps.length) throw new AutoDistillError('轨迹里没有能还原成回放步骤的动作（只有观测/脚本或缺少语义锚点）。');
  if (all.some(action => action.ok === true && action.op === 'script')) built.flags.add('script');
  if (options.tainted === true || all.some(taintedRecord)) built.flags.add('tainted');
  if (built.steps.length > MAX_AUTO_STEPS) built.steps.length = MAX_AUTO_STEPS;
  const where: AutoDraftWhere = built.surfaces.size > 1 ? 'mixed' : built.surfaces.has('desktop') ? (built.flags.has('foreground') ? 'screen' : 'desktop') : 'page';
  const steps = where === 'mixed'
    ? built.steps.map((step, index) => ({ surface: built.kinds[index] === 'desktop' ? (built.flags.has('foreground') ? 'screen' : 'desktop') : 'page', ...step } as unknown as MixedStep))
    : built.steps;
  const at = options.now instanceof Date ? options.now : options.now ? new Date(options.now) : new Date();
  const createdAt = Number.isFinite(at.getTime()) ? at.toISOString() : new Date().toISOString();
  const name = cleanName(options.name ?? '自动蒸馏流程', '自动蒸馏流程');
  const category = cleanName(options.category ?? '自动蒸馏', '自动蒸馏');
  const id = options.id !== undefined ? validateDraftId(options.id) : draftIdFor(JSON.stringify(steps), at);
  const flags = AUTO_DRAFT_RISK_FLAGS.filter(flag => built.flags.has(flag));
  const description = (options.description ?? `自动蒸馏自一次走通的操作（${kept.length} 个动作）：请审阅后再批准入库。`).slice(0, 500);
  const draft: AutoDistillDraft = {
    id, createdAt, draft: true, autoDistilled: true,
    tainted: built.flags.has('tainted'),
    riskFlags: flags,
    ...(Object.keys(built.examples).length ? { examples: built.examples } : {}),
    name, category, description, where,
    steps: steps as Array<Step | DesktopStep | MixedStep>,
    params: built.params,
  };
  const procedure = {
    name, category, description, params: built.params,
    ...(where === 'page' ? {} : { where }),
    steps: draft.steps,
  };
  try { parseProcedure(procedure, category); }
  catch (error) { throw new AutoDistillError(`蒸馏出来的草稿没通过校验：${error instanceof Error ? error.message : String(error)}`); }
  return draft;
}

// ---------- _drafts 落盘 ----------

export function validateDraftId(id: string): string {
  if (typeof id !== 'string' || !AUTO_DRAFT_ID.test(id) || id.includes('..') || id.includes('/') || id.includes('\\')) {
    throw new AutoDistillError('草稿编号只能用字母、数字、点、下划线和连字符，不能带路径。');
  }
  return id;
}

export function autoDraftsDir(dataDir: string): string {
  return join(dataDir, 'procedures', AUTO_DRAFT_DIR);
}

export function writeAutoDraft(dataDir: string, draft: AutoDistillDraft): string {
  return writeAutoDraftTo(join(dataDir, 'procedures'), draft);
}

/** 写入指定 procedures 目录下的 _drafts（computer / 审阅路由用它尊重 proceduresDir 覆盖）。 */
export function writeAutoDraftTo(proceduresDir: string, draft: AutoDistillDraft): string {
  const id = validateDraftId(draft.id);
  const dir = join(proceduresDir, AUTO_DRAFT_DIR);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.json`);
  durableWrite(file, JSON.stringify(draft, null, 2) + '\n');
  return file;
}

export function listAutoDrafts(dataDir: string): AutoDistillDraft[] {
  const dir = autoDraftsDir(dataDir);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return []; }
  const out: AutoDistillDraft[] = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('.') || /\.v\d+\.json$/.test(name)) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as AutoDistillDraft;
      if (parsed && parsed.draft === true && parsed.autoDistilled === true) out.push(parsed);
    } catch { /* 坏文件跳过 */ }
  }
  return out.sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? 1 : -1));
}

export function readAutoDraft(dataDir: string, id: string): AutoDistillDraft | undefined {
  let safe: string;
  try { safe = validateDraftId(id); } catch { return undefined; }
  const file = join(autoDraftsDir(dataDir), `${safe}.json`);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as AutoDistillDraft;
    return parsed && parsed.draft === true ? parsed : undefined;
  } catch { return undefined; }
}

export function removeAutoDraft(dataDir: string, id: string): boolean {
  let safe: string;
  try { safe = validateDraftId(id); } catch { return false; }
  const file = join(autoDraftsDir(dataDir), `${safe}.json`);
  if (!existsSync(file)) return false;
  try { rmSync(file, { force: true }); return true; } catch { return false; }
}

export function autoDraftFilePath(dataDir: string, id: string): string {
  return join(autoDraftsDir(dataDir), `${validateDraftId(id)}.json`);
}

export function describeDraft(draft: AutoDistillDraft): string {
  const flags = draft.riskFlags.length ? `风险：${draft.riskFlags.join('、')}` : '无风险标记';
  const params = Object.keys(draft.params);
  return `${draft.category}/${draft.name}（${draft.steps.length} 步，${draft.where}，${flags}${params.length ? `，参数 ${params.join('、')}` : ''}）`;
}

export { dirname as autoDraftDirname };
