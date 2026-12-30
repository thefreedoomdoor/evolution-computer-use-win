// src/desktop/batch.ts
// A batch is one tool call that runs a sequence of *sure* desktop steps, skipping the per-step picture and taking one
// picture at the end. It is the "one round trip, many actions" lever: the model stays out of the loop between steps.
// It only does input-like actions — never opens/closes windows, records, or takes its own shots — so a batch cannot
// change what task it is in. Every step still goes through the caller's `act`, so turns/queue/halt/audit work per step.
import type { Image } from '../shared/image.ts';
import { errorText } from '../shared/faults.ts';
import type { DesktopInput } from './desktop.ts';
import type { DesktopResult } from './turns.ts';

/** The actions a batch may contain. `wait` is a local pause and `expect` is a local zero-model assertion. */
const ALLOWED = new Set(['click', 'drag', 'move', 'type', 'press', 'scroll', 'uia', 'paste', 'wait', 'expect']);
export const BATCH_MAX = 25;
/** Named in the error so the model knows the boundary. */
const ALLOWED_HINT = 'click/drag/move/type/press/scroll/uia/paste/wait/expect';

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

const pause = (ms: number, signal?: AbortSignal, isHalted?: () => boolean): Promise<'ok' | 'halted'> => {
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
};

export interface BatchOptions {
  /** One step, through the same turns/queue/halt/audit path the single-action tool uses. */
  act(step: DesktopInput): Promise<DesktopResult>;
  signal?: AbortSignal;
  /** Mid-loop emergency stop predicate (e.g. desktop-stopped / double-Esc / banner stop). */
  isHalted?: () => boolean;
  /** Stop at the first failing step (default true). Otherwise keep going and report each failure. */
  stopOnError?: boolean;
  /** Take one picture after the last step (default true). With false the whole batch is text-only. */
  verify?: boolean;
  /** Explicitly allow executing steps marked `outward: true` inside a batch. Default false (hard safety stop). */
  confirm?: boolean;
  /** Optional local assertion evaluator for `{ action: 'expect', ... }` steps. */
  checkExpect?(step: DesktopInput): Promise<{ ok: boolean; detail?: string }>;
  /** Optional popup/new-window check called between steps when `abortOnPopup` is true. */
  checkPopup?(): Promise<string | undefined>;
  /** Abort immediately when an unexpected popup/new window appears between steps. */
  abortOnPopup?: boolean;
  /** 当前绑定窗口的实时几何；有它时每一步前都比对，窗口换了/改了标题或尺寸就中止。 */
  winState?: () => Promise<{ hwnd: number; title: string; exe: string; left: number; top: number; width: number; height: number } | undefined>;
  /** 窗口状态在步骤之间变了就中止剩余步骤（默认 true；没给 winState 时不检查，行为与以前一样）。 */
  abortOnStateChange?: boolean;
  /** Written into every step that did not bring its own reason. */
  reason?: string;
}

export interface BatchOutcome { text: string; image?: Image }

/** Seconds a `wait` step sleeps, clamped so one batch cannot hang the turn. */
const waitSeconds = (step: DesktopInput): number => {
  const seconds = typeof step.seconds === 'number' && Number.isFinite(step.seconds) ? step.seconds : 0;
  return Math.max(0, Math.min(10, seconds));
};

interface GuardState { hwnd: number; title: string; exe: string; left: number; top: number; width: number; height: number }
/** Why the window state changed enough to stop: hwnd/title/exe changed, or width/height moved beyond max(8, 2%). */
function stateChangeReasons(base: GuardState, now: GuardState): string[] {
  const reasons: string[] = [];
  if (now.hwnd === 0 || now.hwnd !== base.hwnd) reasons.push(`窗口句柄从 ${base.hwnd} 变成了 ${now.hwnd}`);
  if (now.title !== base.title) reasons.push(`窗口从「${base.title}」变成了「${now.title}」`);
  if (now.exe !== base.exe) reasons.push(`程序从 ${base.exe} 变成了 ${now.exe}`);
  const dw = Math.abs(now.width - base.width), dh = Math.abs(now.height - base.height);
  if (dw > Math.max(8, base.width * 0.02) || dh > Math.max(8, base.height * 0.02)) reasons.push(`窗口尺寸从 ${base.width}×${base.height} 变为 ${now.width}×${now.height}`);
  return reasons;
}

/**
 * Run the parsed steps in order. Every step but the last is `quiet` (no settle wait, no picture); the last takes one
 * picture unless `verify` is false. Stops immediately on `outward: true` (unless `confirm: true`), failed `expect`,
 * unexpected popup (`abortOnPopup`), or `AbortSignal`. Steps marked `optional: true` log and continue on failure.
 */
export async function runBatch(steps: DesktopInput[], options: BatchOptions): Promise<BatchOutcome> {
  const stopOnError = options.stopOnError !== false;
  const verify = options.verify !== false;
  const confirm = options.confirm === true;
  const guardState = options.abortOnStateChange !== false && typeof options.winState === 'function';
  let baseline: GuardState | undefined;
  const lastRunnable = steps.reduce((last, step, index) => (step.action === 'wait' || step.action === 'expect' ? last : index), -1);
  const total = steps.filter(step => step.action !== 'wait').length;
  const lines: string[] = [];
  let image: Image | undefined;
  let completed = 0;
  for (let i = 0; i < steps.length; i += 1) {
    options.signal?.throwIfAborted();
    if (options.isHalted?.()) {
      throw new Error([...lines, `第 ${i + 1} 步前检测到急停（desktop-stopped），已立即中止剩余步骤（已完成 ${completed}/${total} 步）。`].join('\n'));
    }
    const step = steps[i]! as DesktopInput & { optional?: boolean; outward?: boolean };
    if (guardState) {
      let now: GuardState | undefined;
      try { now = await options.winState!(); } catch { now = undefined; }
      if (now) {
        if (!baseline) baseline = now;
        else {
          const reasons = stateChangeReasons(baseline, now);
          if (reasons.length) {
            throw new Error([...lines, `第 ${i + 1} 步 ${step.action} 失败：DESKTOP_STATE_CHANGED：${reasons.join('；')}；已停在第 ${i + 1} 步，先确认界面再继续`, `（已完成 ${completed}/${total} 步，后面的没有做）`].join('\n'));
          }
        }
      }
    }
    if (options.abortOnPopup && i > 0 && options.checkPopup) {
      const popup = await options.checkPopup();
      if (popup) {
        throw new Error([...lines, `第 ${i + 1} 步前检测到非预期弹窗：${popup}`, `（已完成 ${completed}/${total} 步，后面的没有做）`].join('\n'));
      }
    }
    if (step.outward && !confirm) {
      throw new Error([...lines, `第 ${i + 1} 步 ${step.action} 标为 outward:true（不可逆操作），批处理已停在边界前；请确认后带 confirm:true 继续。`, `（已完成 ${completed}/${total} 步，后面的没有做）`].join('\n'));
    }
    if (step.action === 'wait') {
      const seconds = waitSeconds(step);
      const waited = await pause(seconds * 1000, options.signal, options.isHalted);
      if (waited === 'halted') {
        throw new Error([...lines, `第 ${i + 1} 步等待中检测到急停（desktop-stopped），已立即中止剩余步骤（已完成 ${completed}/${total} 步）。`].join('\n'));
      }
      lines.push(`第 ${i + 1} 步：等待 ${seconds} 秒`);
      continue;
    }
    if (step.action === 'expect') {
      try {
        if (!options.checkExpect) throw new Error('当前执行器不支持本地 expect 断言');
        const check = await options.checkExpect(step);
        if (!check.ok) throw new Error(check.detail || '断言未满足');
        completed += 1;
        lines.push(`第 ${i + 1} 步 expect：通过${check.detail ? `（${check.detail}）` : ''}`);
      } catch (error) {
        const line = `第 ${i + 1} 步 expect 失败：${errorText(error)}`;
        if (step.optional) {
          lines.push(`第 ${i + 1} 步 expect（optional 跳过）：${errorText(error)}`);
          continue;
        }
        if (stopOnError) {
          throw new Error([...lines, line, `（已完成 ${completed}/${total} 步，后面的没有做）`].join('\n'));
        }
        lines.push(line);
      }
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
      if (step.optional) {
        lines.push(`第 ${i + 1} 步 ${step.action}（optional 跳过）：${errorText(error)}`);
        continue;
      }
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
