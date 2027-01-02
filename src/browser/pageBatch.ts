// src/browser/pageBatch.ts
// Action chunking + local assertions for the bundled Chromium page (one MCP round-trip, many CDP actions).
// Stops immediately on assertion failures, abort signals, or unconfirmed `outward: true` boundaries.

import { errorText } from '../shared/faults.ts';
import { isWebAddress, WEB_ONLY, type Anchor, type Condition, type Target } from '../procedures/format.ts';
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
  /** Mid-loop emergency stop predicate (e.g. desktop-stopped / double-Esc / banner stop). */
  isHalted?: () => boolean;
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
  /** 每个子步骤解析后的语义锚点（click/type），供自动蒸馏还原可回放步骤。 */
  stepAnchors?: Array<Anchor | undefined>;
  /** 每个子步骤是否真的走通（失败/跳过为 false），自动蒸馏据此只保留成功步骤。 */
  stepOk?: boolean[];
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
    if (action === 'open') {
      const url = item.url;
      if (typeof url !== 'string' || !url.trim()) throw new Error(`第 ${i + 1} 步 open 缺少 url`);
      if (!isWebAddress(url)) throw new Error(`第 ${i + 1} 步 open ${WEB_ONLY}`);
    }
    out.push({ ...(item as Record<string, unknown>), action } as PageBatchStep);
  }
  return out;
}

function pause(ms: number, signal?: AbortSignal, isHalted?: () => boolean): Promise<'ok' | 'halted'> {
  if (ms <= 0) return Promise.resolve(isHalted?.() ? 'halted' : 'ok');
  return new Promise((resolve, reject) => {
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
}

function haltOutcome(lines: string[], completed: number, total: number, atStep: number, stepAnchors: Array<Anchor | undefined>, stepOk: boolean[]): PageBatchOutcome {
  lines.push(`第 ${atStep} 步前检测到急停（desktop-stopped），已立即中止剩余步骤（已完成 ${completed}/${total} 步）。`);
  return { ok: false, completed, total, text: lines.join('\n'), stepAnchors, stepOk };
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
  const stepAnchors: Array<Anchor | undefined> = new Array(steps.length);
  const stepOk: boolean[] = new Array(steps.length).fill(false);

  for (let i = 0; i < steps.length; i += 1) {
    options.signal?.throwIfAborted();
    if (options.isHalted?.()) return haltOutcome(lines, completed, steps.length, i + 1, stepAnchors, stepOk);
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
        stepAnchors,
        stepOk,
      };
    }

    try {
      switch (step.action) {
        case 'open': {
          if (!step.url) throw new Error('open 缺少 url');
          if (!isWebAddress(step.url)) throw new Error(WEB_ONLY);
          await page.open(step.url);
          lines.push(`第 ${i + 1} 步 open：${step.url}`);
          break;
        }
        case 'click': {
          const target = resolveTarget(step);
          if (!target) throw new Error('click 缺少 target 或 ref');
          await page.click(target);
          stepAnchors[i] = page.takeAnchor?.();
          lines.push(`第 ${i + 1} 步 click：ok`);
          break;
        }
        case 'type': {
          const target = resolveTarget(step);
          if (!target) throw new Error('type 缺少 target 或 ref');
          await page.type(target, String(step.text ?? ''));
          stepAnchors[i] = page.takeAnchor?.();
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
            const waited = await pause(secs * 1000, options.signal, options.isHalted);
            if (waited === 'halted') return haltOutcome(lines, completed, steps.length, i + 1, stepAnchors, stepOk);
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
      stepOk[i] = true;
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
          return { ok: false, completed, total: steps.length, text: lines.join('\n') + tail, stepAnchors, stepOk };
        }
    }
  }

  const tail = returnDelta && typeof page.delta === 'function'
    ? `\n=== 最终页面状态增量（已包含本次变更，无需再调 page_read） ===\n${await page.delta()}`
    : '';
  return { ok: true, completed, total: steps.length, text: lines.join('\n') + tail, stepAnchors, stepOk };
}
