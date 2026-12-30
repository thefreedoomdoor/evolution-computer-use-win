// src/procedures/handoff.ts
// 人工盲接管（handoff）：跑到这一步时暂停，等用户在 DSH 设置页点「继续」或「取消」。
// 设置页在插件进程、procedure_run 在 MCP 进程，靠数据目录里的 handoff.json / handoff-control.json 跨进程通信。
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { durableWrite } from '../shared/files.ts';
import type { Anchor } from './format.ts';

export const HANDOFF_FILE = 'handoff.json';
export const HANDOFF_CONTROL_FILE = 'handoff-control.json';

export interface HandoffVerify { text?: string; url?: string; anchor?: Anchor }

export interface HandoffInput {
  id: string;
  prompt: string;
  path?: string;
  step?: number;
  surface?: string;
  timeoutMs: number;
  verify?: HandoffVerify;
}

export type HandoffOutcome = 'continue' | 'cancel' | 'timeout' | 'halted';

export interface HandoffState {
  id: string;
  prompt: string;
  path?: string;
  step?: number;
  surface?: string;
  startedAt: string;
  deadlineAt: string;
  status: 'waiting';
}

/** 运行循环只需要这个最小接口；computer 注入 HandoffController。 */
export interface HandoffHook {
  begin(input: HandoffInput, signal?: AbortSignal, isHalted?: () => boolean): Promise<HandoffOutcome>;
}

export interface HandoffOptions {
  /** 数据目录；不给就只在内存里等（测试用）。 */
  dataDir?: string;
  pollMs?: number;
  /** 进入/离开隐私状态时回调（computer 用它隐藏浮窗、停截屏）。 */
  onPrivacy?: (active: boolean) => void;
  now?: () => number;
}

const wait = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  timer.unref?.();
  const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
  signal?.addEventListener('abort', onAbort, { once: true });
});

export class HandoffController implements HandoffHook {
  private readonly dataDir: string | undefined;
  private readonly pollMs: number;
  private readonly onPrivacy: ((active: boolean) => void) | undefined;
  private readonly now: () => number;
  private current: HandoffState | null = null;
  private readonly actions: Array<{ id: string; action: 'continue' | 'cancel' }> = [];

  constructor(options: HandoffOptions = {}) {
    this.dataDir = options.dataDir;
    this.pollMs = options.pollMs ?? 250;
    this.onPrivacy = options.onPrivacy;
    this.now = options.now ?? (() => Date.now());
  }

  active(): boolean { return this.current !== null; }
  state(): HandoffState | null { return this.current ? { ...this.current } : null; }

  /** 用户点了继续（或测试里直接调）；id 不匹配时返回 false。 */
  continue(id?: string): boolean { return this.push(id, 'continue'); }
  cancel(id?: string): boolean { return this.push(id, 'cancel'); }

  private push(id: string | undefined, action: 'continue' | 'cancel'): boolean {
    if (!this.current || (id !== undefined && id !== this.current.id)) return false;
    this.actions.push({ id: this.current.id, action });
    return true;
  }

  async begin(input: HandoffInput, signal?: AbortSignal, isHalted?: () => boolean): Promise<HandoffOutcome> {
    const started = this.now();
    const state: HandoffState = {
      id: input.id, prompt: input.prompt,
      ...(input.path === undefined ? {} : { path: input.path }),
      ...(input.step === undefined ? {} : { step: input.step }),
      ...(input.surface === undefined ? {} : { surface: input.surface }),
      startedAt: new Date(started).toISOString(), deadlineAt: new Date(started + input.timeoutMs).toISOString(),
      status: 'waiting',
    };
    this.current = state;
    this.actions.length = 0;
    if (this.dataDir) { mkdirSync(this.dataDir, { recursive: true }); durableWrite(join(this.dataDir, HANDOFF_FILE), JSON.stringify(state, null, 2) + '\n'); }
    this.onPrivacy?.(true);
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new Error('aborted');
        if (isHalted?.()) return 'halted';
        const queued = this.actions.findIndex(item => item.id === state.id);
        if (queued >= 0) { const [action] = this.actions.splice(queued, 1); return action!.action; }
        if (this.dataDir) {
          try {
            const control = JSON.parse(readFileSync(join(this.dataDir, HANDOFF_CONTROL_FILE), 'utf8')) as { id?: unknown; action?: unknown };
            if (control && control.id === state.id && (control.action === 'continue' || control.action === 'cancel')) return control.action;
          } catch { /* no control file yet */ }
        }
        if (this.now() >= started + input.timeoutMs) return 'timeout';
        await wait(this.pollMs, signal);
      }
    } finally {
      this.current = null;
      this.actions.length = 0;
      this.onPrivacy?.(false);
      if (this.dataDir) {
        try { rmSync(join(this.dataDir, HANDOFF_FILE), { force: true }); } catch { /* best effort */ }
        try { rmSync(join(this.dataDir, HANDOFF_CONTROL_FILE), { force: true }); } catch { /* best effort */ }
      }
    }
  }
}

export const handoffId = (): string => `h-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
