// src/trace/distill.ts
// 轨迹蒸馏：把紧凑轨迹里的 ctx → op → args → outcome 序列，整理成现有 procedure 格式的桌面草稿。
// 只从「全部走通」且能无损写成 DesktopStep 的轨迹蒸馏；不完整/不支持的动作明确拒绝，绝不猜参数。

import { decodeTrace, type AuditRecord } from './codec.ts';
import {
  parseProcedure,
  UNSORTED,
  type Computer,
  type DesktopProcedure,
  type DesktopStep,
  type Param,
} from '../procedures/format.ts';

export class DistillError extends Error {
  override name = 'DistillError';
  constructor(message: string) { super(message); }
}

export const DEFAULT_DISTILL_NAME = 'traced-operation';
const DISTILLABLE_ACTIONS = ['open', 'click', 'drag', 'type', 'press', 'scroll', 'wait'] as const;
const DIRECTIONS = ['up', 'down', 'left', 'right'] as const;
type Direction = (typeof DIRECTIONS)[number];

/** 蒸馏时可覆盖的草稿元数据；不写则用安全默认值（where 默认 desktop）。 */
export interface DistillOptions {
  name?: string;
  category?: string;
  description?: string;
  params?: Record<string, Param>;
  where?: Computer;
  window?: { exe?: string; title?: string };
  /** 只取这个 session 的轨迹记录。 */
  session?: string;
  /** 只取这个 tool 的轨迹记录（最终仍必须是桌面动作，否则拒绝）。 */
  tool?: string;
}

const isFiniteNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

/** x、y 必须同时有或同时没有；半个点会落到没选过的位置，不蒸馏也不猜。 */
function pointOf(record: AuditRecord, index: number, action: string, required: boolean): { x?: number; y?: number } {
  const hasX = record.x !== null && record.x !== undefined;
  const hasY = record.y !== null && record.y !== undefined;
  if (!hasX && !hasY) {
    if (required) throw new DistillError(`轨迹第 ${index} 条 ${action} 缺少坐标`);
    return {};
  }
  if (!hasX || !hasY || !isFiniteNumber(record.x) || !isFiniteNumber(record.y)) {
    throw new DistillError(`轨迹第 ${index} 条 ${action} 的坐标不完整`);
  }
  return { x: record.x, y: record.y };
}

function stepOf(record: AuditRecord, index: number): DesktopStep {
  if (record.ok !== true) {
    throw new DistillError(`轨迹里有失败的动作：第 ${index} 条 ${record.action || '（无动作名）'}（只能从全部走通的轨迹蒸馏）`);
  }
  const action = record.action;
  if (!action) throw new DistillError(`轨迹第 ${index} 条没有记录动作名`);
  if (!(DISTILLABLE_ACTIONS as readonly string[]).includes(action)) {
    throw new DistillError(`轨迹里有不能写成 procedure 的动作：第 ${index} 条 ${action}（只支持 ${DISTILLABLE_ACTIONS.join('、')}）`);
  }
  switch (action) {
    case 'open': {
      if (typeof record.app !== 'string' || !record.app.trim()) {
        throw new DistillError(`轨迹第 ${index} 条 open 没有记录打开的程序`);
      }
      return { open: record.app };
    }
    case 'click': {
      const point = pointOf(record, index, 'click', true);
      return {
        click: {
          x: point.x as number,
          y: point.y as number,
          ...(record.double === true ? { double: true } : {}),
          ...(record.right === true ? { right: true } : {}),
        },
        outward: true,
      };
    }
    case 'drag': {
      const point = pointOf(record, index, 'drag', true);
      if (!isFiniteNumber(record.x2) || !isFiniteNumber(record.y2)) {
        throw new DistillError(`轨迹第 ${index} 条 drag 缺少终点坐标`);
      }
      return {
        drag: {
          x: point.x as number,
          y: point.y as number,
          x2: record.x2,
          y2: record.y2,
          ...(record.right === true ? { right: true } : {}),
        },
        outward: true,
      };
    }
    case 'type': {
      if (typeof record.text !== 'string' || record.text.length === 0) {
        throw new DistillError(`轨迹第 ${index} 条 type 没有记录输入内容`);
      }
      if (/^‹已隐去 \d+ 字›$/u.test(record.text)) {
        throw new DistillError(`轨迹第 ${index} 条 type 的输入内容已隐去，无法还原成 procedure`);
      }
      const point = pointOf(record, index, 'type', false);
      return { type: { text: record.text, ...point }, outward: true };
    }
    case 'press': {
      if (typeof record.key !== 'string' || record.key.length === 0) {
        throw new DistillError(`轨迹第 ${index} 条 press 没有记录按键`);
      }
      return { press: record.key, outward: true };
    }
    case 'scroll': {
      if (!(DIRECTIONS as readonly string[]).includes(record.direction)) {
        throw new DistillError(`轨迹第 ${index} 条 scroll 没有记录滚动方向`);
      }
      const point = pointOf(record, index, 'scroll', false);
      return { scroll: { direction: record.direction as Direction, ...point } };
    }
    case 'wait': {
      if (!isFiniteNumber(record.seconds) || record.seconds <= 0 || record.seconds > 60) {
        throw new DistillError(`轨迹第 ${index} 条 wait 的秒数不合法`);
      }
      return { wait: { seconds: record.seconds } };
    }
    default:
      // 上面的白名单已经拦住；这里只为穷尽 switch 并保留清楚的拒绝出口。
      throw new DistillError(`轨迹里有不能写成 procedure 的动作：第 ${index} 条 ${action}`);
  }
}

/** 从已解码的轨迹记录蒸馏出可编辑、可通过 procedure_run 回放的桌面 procedure 草稿。 */
export function distillProcedure(records: readonly AuditRecord[], options: DistillOptions = {}): DesktopProcedure {
  let selected = options.session === undefined ? [...records] : records.filter(record => record.session === options.session);
  if (options.tool !== undefined) selected = selected.filter(record => record.tool === options.tool);
  if (selected.length === 0) throw new DistillError('轨迹里没有可蒸馏的桌面动作');
  const steps: DesktopStep[] = [];
  for (let i = 0; i < selected.length; i += 1) {
    const record = selected[i]!;
    const index = i + 1;
    if (record.tool !== '' && record.tool !== 'desktop') {
      throw new DistillError(`轨迹里有非桌面工具的动作：第 ${index} 条「${record.tool}」`);
    }
    steps.push(stepOf(record, index));
  }
  const draft: Record<string, unknown> = {
    name: options.name ?? DEFAULT_DISTILL_NAME,
    category: options.category ?? UNSORTED,
    description: options.description ?? `从 ${steps.length} 步走通的轨迹蒸馏的桌面操作草稿。`,
    params: { ...(options.params ?? {}) },
    where: options.where ?? 'desktop',
    steps,
  };
  if (options.window !== undefined) draft.window = options.window;
  const parsed = parseProcedure(draft);
  if (parsed.where === undefined || parsed.where === 'mixed') throw new DistillError('轨迹蒸馏结果不是桌面 procedure');
  return parsed;
}

/** 与 distillProcedure 相同，但输入是紧凑轨迹文本（自动 decodeTrace）。 */
export function distillTrace(traceText: string, options: DistillOptions = {}): DesktopProcedure {
  return distillProcedure(decodeTrace(traceText), options);
}
