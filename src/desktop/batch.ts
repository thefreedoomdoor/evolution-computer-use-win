// src/desktop/batch.ts
// A batch is one tool call that runs a sequence of *sure* desktop steps, skipping the per-step picture and taking one
// picture at the end. It is the "one round trip, many actions" lever: the model stays out of the loop between steps.
// It only does input-like actions — never opens/closes windows, records, or takes its own shots — so a batch cannot
// change what task it is in. Every step still goes through the caller's `act`, so turns/queue/halt/audit work per step.
import type { Image } from '../shared/image.ts';
import { errorText } from '../shared/faults.ts';
import type { DesktopInput } from './desktop.ts';
import type { DesktopResult } from './turns.ts';

/** The actions a batch may contain. `wait` is a local pause, not a desktop action. */
const ALLOWED = new Set(['click', 'drag', 'move', 'type', 'press', 'scroll', 'uia', 'paste', 'wait']);
export const BATCH_MAX = 25;
/** Named in the error so the model knows the boundary. */
const ALLOWED_HINT = 'click/drag/move/type/press/scroll/uia/paste/wait';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Parse `steps` (a JSON string of action objects) and check it is something a batch may run: an array of 1..25 action
 * objects, only input-like actions, and at least one real action (not just waits). Throws a sentence the model can act
 * on. The few messages here are the contract the tests pin.
 */
export function parseBatch(raw: unknown): DesktopInput[] {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('steps 必须是一个 JSON 数组字符串，例如 [{"action":"click","x":10,"y":20},{"action":"type","text":"hi"}]');
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error('steps 必须是一个 JSON 数组字符串，例如 [{"action":"click","x":10,"y":20},{"action":"type","text":"hi"}]'); }
  if (!Array.isArray(value)) throw new Error('steps 必须是一个 JSON 数组字符串，例如 [{"action":"click","x":10,"y":20},{"action":"type","text":"hi"}]');
  const steps = value as unknown[];
  if (steps.length === 0) throw new Error('steps 不能是空的：至少放一步');
  if (steps.length > BATCH_MAX) throw new Error(`一批最多 ${BATCH_MAX} 步，这次给了 ${steps.length} 步`);
  let runnable = 0;
  const out: DesktopInput[] = [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!isObject(step)) throw new Error(`第 ${i + 1} 步不是一个对象`);
    const action = typeof step.action === 'string' ? step.action.trim() : '';
    if (!action) throw new Error(`第 ${i + 1} 步缺少 action`);
    if (!ALLOWED.has(action)) throw new Error(`第 ${i + 1} 步的 action=${action} 不能在 batch 里用：batch 只做确定的一串输入动作（${ALLOWED_HINT}）`);
    if (action !== 'wait') runnable += 1;
    out.push({ ...step, action } as unknown as DesktopInput);
  }
  if (runnable === 0) throw new Error('这一批全是 wait，没有要做的动作');
  return out;
}

const pause = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export interface BatchOptions {
  /** One step, through the same turns/queue/halt/audit path the single-action tool uses. */
  act(step: DesktopInput): Promise<DesktopResult>;
  signal?: AbortSignal;
  /** Stop at the first failing step (default true). Otherwise keep going and report each failure. */
  stopOnError?: boolean;
  /** Take one picture after the last step (default true). With false the whole batch is text-only. */
  verify?: boolean;
  /** Written into every step that did not bring its own reason. */
  reason?: string;
}

export interface BatchOutcome { text: string; image?: Image }

/** Seconds a `wait` step sleeps, clamped so one batch cannot hang the turn. */
const waitSeconds = (step: DesktopInput): number => {
  const seconds = typeof step.seconds === 'number' && Number.isFinite(step.seconds) ? step.seconds : 0;
  return Math.max(0, Math.min(10, seconds));
};

/**
 * Run the parsed steps in order. Every step but the last is `quiet` (no settle wait, no picture); the last takes one
 * picture unless `verify` is false. A failing step is reported, never faked: with `stopOnError` the whole batch fails
 * with the steps already done, so the model sees exactly how far it got.
 */
export async function runBatch(steps: DesktopInput[], options: BatchOptions): Promise<BatchOutcome> {
  const stopOnError = options.stopOnError !== false;
  const verify = options.verify !== false;
  const lastRunnable = steps.reduce((last, step, index) => (step.action === 'wait' ? last : index), -1);
  const total = steps.filter(step => step.action !== 'wait').length;
  const lines: string[] = [];
  let image: Image | undefined;
  let completed = 0;
  for (let i = 0; i < steps.length; i += 1) {
    options.signal?.throwIfAborted();
    const step = steps[i]!;
    if (step.action === 'wait') {
      const seconds = waitSeconds(step);
      await pause(seconds * 1000);
      lines.push(`第 ${i + 1} 步：等待 ${seconds} 秒`);
      continue;
    }
    const quiet = !(verify && i === lastRunnable);
    const sent: DesktopInput = { ...step, quiet };
    if (!sent.reason && options.reason) sent.reason = options.reason;
    try {
      const result = await options.act(sent);
      completed += 1;
      lines.push(`第 ${i + 1} 步 ${step.action}：${result.text}`);
      if (result.image) image = result.image;
    } catch (error) {
      const line = `第 ${i + 1} 步 ${step.action} 失败：${errorText(error)}`;
      if (stopOnError) {
        throw new Error([...lines, line, `（已完成 ${completed}/${total} 步，后面的没有做）`].join('\n'));
      }
      lines.push(line);
    }
  }
  const tail = image ? '\n最后一步的截图附在结果里。' : '';
  return image ? { text: lines.join('\n') + tail, image } : { text: lines.join('\n') + tail };
}
