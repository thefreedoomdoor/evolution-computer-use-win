// src/browser/pageBatch.ts
// Action chunking + local assertions for the bundled Chromium page (one MCP round-trip, many CDP actions).
// Stops immediately on assertion failures, abort signals, or unconfirmed `outward: true` boundaries.

import { errorText } from '../shared/faults.ts';
import type { Condition, Target } from '../procedures/format.ts';
import type { Page } from './page.ts';

export const PAGE_BATCH_MAX = 25;
const ALLOWED_ACTIONS = new Set(['open', 'click', 'type', 'press', 'scroll', 'wait', 'expect', 'eval']);

export interface PageBatchStep {
  action: 'open' | 'click' | 'type' | 'press' | 'scroll' | 'wait' | 'expect' | 'eval';
  url?: string;
  target?: Target;
  ref?: number;
  text?: string;
  key?: string;
  direction?: 'up' | 'down';
  seconds?: number;
  condition?: Condition;
  script?: string;
  args?: Record<string, unknown>;
  optional?: boolean;
  outward?: boolean;
}

export interface PageBatchOptions {
  signal?: AbortSignal;
  stopOnError?: boolean;
  confirm?: boolean;
  /** Default true: append a compact semantic delta at the end instead of a full screenshot. */
  returnDelta?: boolean;
}

export interface PageBatchOutcome {
  ok: boolean;
  completed: number;
  total: number;
  haltedAtOutward?: number;
  text: string;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function resolveTarget(step: PageBatchStep): Target | undefined {
  if (step.target) return step.target;
  if (typeof step.ref === 'number' && Number.isSafeInteger(step.ref)) return { ref: step.ref };
  return undefined;
}

export function parsePageBatch(raw: unknown): PageBatchStep[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('steps 必须是 JSON 数组字符串，例如 [{"action":"click","ref":1},{"action":"type","ref":2,"text":"hi"}]');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('steps 必须是合法的 JSON 数组字符串');
  }
  if (!Array.isArray(parsed)) throw new Error('steps 必须是 JSON 数组字符串');
  if (parsed.length === 0) throw new Error('steps 不能为空：至少放一步');
  if (parsed.length > PAGE_BATCH_MAX) throw new Error(`page_batch 一批最多 ${PAGE_BATCH_MAX} 步，这次给了 ${parsed.length} 步`);

  const out: PageBatchStep[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const item = parsed[i];
    if (!isObject(item)) throw new Error(`第 ${i + 1} 步不是对象`);
    const action = typeof item.action === 'string' ? item.action.trim() : '';
    if (!ALLOWED_ACTIONS.has(action)) {
      throw new Error(`第 ${i + 1} 步不支持 action=${action || '(空)'}，可用：open/click/type/press/scroll/wait/expect/eval`);
    }
    out.push({ ...(item as Record<string, unknown>), action } as PageBatchStep);
  }
  return out;
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export async function runPageBatch(
  page: Page,
  steps: PageBatchStep[],
  options: PageBatchOptions = {},
): Promise<PageBatchOutcome> {
  const stopOnError = options.stopOnError !== false;
  const confirm = options.confirm === true;
  const returnDelta = options.returnDelta !== false;
  const lines: string[] = [];
  let completed = 0;

  for (let i = 0; i < steps.length; i += 1) {
    options.signal?.throwIfAborted();
    const step = steps[i]!;
    if (step.outward && !confirm) {
      lines.push(`第 ${i + 1} 步 ${step.action}：已停在不可逆边界（outward:true），请确认后带 confirm:true 继续。`);
      const tail = returnDelta && typeof page.delta === 'function' ? `\n${await page.delta()}` : '';
      return {
        ok: false,
        completed,
        total: steps.length,
        haltedAtOutward: i + 1,
        text: lines.join('\n') + tail,
      };
    }

    try {
      switch (step.action) {
        case 'open': {
          if (!step.url) throw new Error('open 缺少 url');
          await page.open(step.url);
          lines.push(`第 ${i + 1} 步 open：${step.url}`);
          break;
        }
        case 'click': {
          const target = resolveTarget(step);
          if (!target) throw new Error('click 缺少 target 或 ref');
          await page.click(target);
          lines.push(`第 ${i + 1} 步 click：ok`);
          break;
        }
        case 'type': {
          const target = resolveTarget(step);
          if (!target) throw new Error('type 缺少 target 或 ref');
          await page.type(target, String(step.text ?? ''));
          lines.push(`第 ${i + 1} 步 type：已输入 ${String(step.text ?? '').length} 字`);
          break;
        }
        case 'press': {
          if (!step.key) throw new Error('press 缺少 key');
          await page.press(step.key);
          lines.push(`第 ${i + 1} 步 press：${step.key}`);
          break;
        }
        case 'scroll': {
          const dir = step.direction === 'up' ? 'up' : 'down';
          await page.scroll(dir, resolveTarget(step));
          lines.push(`第 ${i + 1} 步 scroll：${dir}`);
          break;
        }
        case 'wait': {
          if (step.condition) {
            const timeout = Math.max(200, Math.min(30_000, Math.round((step.seconds ?? 5) * 1000)));
            await page.wait(step.condition, timeout, options.signal);
            lines.push(`第 ${i + 1} 步 wait：条件已满足`);
          } else {
            const secs = Math.max(0, Math.min(10, Number.isFinite(step.seconds) ? Number(step.seconds) : 0));
            await pause(secs * 1000);
            const tip = secs > 2 ? '（提示：建议改用 expect 或带 condition 的 wait，命中即返回）' : '';
            lines.push(`第 ${i + 1} 步 wait：${secs}s${tip}`);
          }
          break;
        }
        case 'expect': {
          if (!step.condition) throw new Error('expect 缺少 condition');
          const timeout = Math.max(0, Math.min(10_000, Math.round((step.seconds ?? 2) * 1000)));
          if (timeout > 0) await page.wait(step.condition, timeout, options.signal);
          else if (!(await page.has(step.condition))) throw new Error('断言未满足');
          lines.push(`第 ${i + 1} 步 expect：通过`);
          break;
        }
        case 'eval': {
          if (!step.script) throw new Error('eval 缺少 script');
          const val = await page.evaluate(step.script, step.args ?? {});
          lines.push(`第 ${i + 1} 步 eval：${val === null || val === undefined ? 'null' : 'ok'}`);
          break;
        }
      }
      completed += 1;
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (step.optional) {
        lines.push(`第 ${i + 1} 步 ${step.action}（optional 跳过）：${errorText(error)}`);
        continue;
      }
      lines.push(`第 ${i + 1} 步 ${step.action} 失败：${errorText(error)}`);
      if (stopOnError) {
        lines.push(`（已完成 ${completed}/${steps.length} 步，后面的没有做）`);
        const tail = returnDelta && typeof page.delta === 'function' ? `\n${await page.delta()}` : '';
        return { ok: false, completed, total: steps.length, text: lines.join('\n') + tail };
      }
    }
  }

  const tail = returnDelta && typeof page.delta === 'function'
    ? `\n=== 最终页面状态增量（已包含本次变更，无需再调 page_read） ===\n${await page.delta()}`
    : '';
  return { ok: true, completed, total: steps.length, text: lines.join('\n') + tail };
}
