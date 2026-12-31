// src/procedures/signals.ts
// v0.9 思考强度子进程信号（<dataDir>/thinking-signals.json）的纯函数辅助：
// 启用判定（env 优先 + 配置文件按 mtime 缓存）、变更类动作判定、错误码提取、连续无变化计数与快照构造。
// 只做确定性计算，不写盘、不碰进程级状态，便于单测；写文件与指纹采集由 computer.ts 接线。
import { readFileSync, statSync } from 'node:fs';

export const SIGNALS_FILE = 'thinking-signals.json';
export const THINKING_EFFORT_FILE = 'thinking-effort.json';

/** 宿主按这个契约读 <dataDir>/thinking-signals.json；只放最小字段集，不放输入明文或敏感内容。 */
export interface ThinkingSignalSnapshot {
  tool: string;
  at: string;
  ok: boolean;
  errorCode: string | null;
  consecutiveNoChange: number;
  outward: boolean;
  repair: boolean;
  tainted: boolean;
  /** 去重后的污点事件数（taint.list().length，最多 50）；宿主据此区分新污点与陈污点。 */
  taintCount: number;
  handoffResumed: boolean;
  anchorMiss: boolean;
}

/** 工具处理器（tools.ts/run.ts）在本次调用里补充的信号；由 computer.call 合并进快照。 */
export interface SignalOverrides {
  outward?: boolean;
  repair?: boolean;
  handoffResumed?: boolean;
  anchorMiss?: boolean;
}

export const CHANGE_PAGE_TOOLS: readonly string[] = ['page_click', 'page_type', 'page_press', 'page_scroll'];
export const CHANGE_DESKTOP_ACTIONS: readonly string[] = ['click', 'type', 'press', 'scroll', 'drag'];

/** 指纹比较只看这些“可能改变页面/窗口画面”的动作；其余动作一律把连续无变化计数清零。 */
export function isChangeAction(name: string, args: Record<string, unknown> = {}): boolean {
  if (CHANGE_PAGE_TOOLS.includes(name)) return true;
  if (name === 'desktop') {
    const action = typeof args.action === 'string' ? args.action : '';
    return CHANGE_DESKTOP_ACTIONS.includes(action);
  }
  // desktop 的 batch 是多步混合（wait/expect/uia/多步点击），前后指纹差不能代表“某一次动作无变化”，明确排除。
  return false;
}

/** 错误文本开头形如 `XXX：` 的错误码（全角或半角冒号都接受）；没有就是 null。 */
export function extractSignalErrorCode(text: string): string | null {
  const match = /^([A-Z][A-Z0-9_]+)[：:]/.exec(String(text ?? '').trimStart());
  return match ? match[1]! : null;
}

/** 结果文本里出现 anchor-miss / DESKTOP_ANCHOR_MISS 就算锚点没命中（退回了纯像素定位）。 */
export function hasAnchorMiss(text: string): boolean {
  const raw = String(text ?? '');
  return raw.includes('anchor-miss') || raw.includes('DESKTOP_ANCHOR_MISS');
}

/** procedure_run 的失败结果带【修复现场包】→ 本轮算“修复现场”（成功的回放不会带现场包，所以不另判失败）。 */
export function isRepairResult(tool: string, text: string): boolean {
  return tool === 'procedure_run' && String(text ?? '').includes('【修复现场包】');
}

export interface NoChangeInput {
  /** 本轮是否算“成功的变更类动作”；否则清零。 */
  eligible: boolean;
  before?: string | null;
  after?: string | null;
}

/** 连续无变化计数：成功变更动作且动作前后指纹相同才 +1；指纹不同或任一取不到（未知）则清零。 */
export function nextNoChangeCount(previous: number, input: NoChangeInput): number {
  if (!input.eligible) return 0;
  const before = input.before ?? null;
  const after = input.after ?? null;
  if (!before || !after) return 0;
  if (before !== after) return 0;
  const prev = Number.isFinite(previous) && previous > 0 ? Math.floor(previous) : 0;
  return prev + 1;
}

export interface BuildSignalInput {
  tool: string;
  at: string;
  ok: boolean;
  text?: string;
  consecutiveNoChange?: number;
  outward?: boolean;
  repair?: boolean;
  anchorMiss?: boolean;
  tainted?: boolean;
  /** 当前会话污点事件数（taint.list().length）；缺省/非法/负数归 0。 */
  taintCount?: number;
  handoffResumed?: boolean;
}

/** 构造信号快照（字段顺序与契约一致）；errorCode 只在失败时提取，repair/anchorMiss 可来自文本或显式覆盖，taintCount 非法/负数归 0。 */
export function buildSignalSnapshot(input: BuildSignalInput): ThinkingSignalSnapshot {
  const text = input.text ?? '';
  const ok = input.ok === true;
  const count = Number.isFinite(input.consecutiveNoChange) && (input.consecutiveNoChange as number) > 0 ? Math.floor(input.consecutiveNoChange as number) : 0;
  const taintCount = typeof input.taintCount === 'number' && Number.isFinite(input.taintCount) && input.taintCount > 0 ? Math.floor(input.taintCount) : 0;
  return {
    tool: input.tool,
    at: input.at,
    ok,
    errorCode: ok ? null : extractSignalErrorCode(text),
    consecutiveNoChange: count,
    outward: input.outward === true,
    repair: input.repair === true || isRepairResult(input.tool, text),
    tainted: input.tainted === true,
    taintCount,
    handoffResumed: input.handoffResumed === true,
    anchorMiss: input.anchorMiss === true || hasAnchorMiss(text),
  };
}

/** 把工具处理器报告的信号并入当前调用的 overrides（只认 true，避免误把已有 true 覆盖掉）。 */
export function mergeSignalOverrides(target: SignalOverrides, partial: SignalOverrides | undefined): SignalOverrides {
  if (!partial) return target;
  if (partial.outward === true) target.outward = true;
  if (partial.repair === true) target.repair = true;
  if (partial.handoffResumed === true) target.handoffResumed = true;
  if (partial.anchorMiss === true) target.anchorMiss = true;
  return target;
}

/**
 * page_batch 的 outward 判定：只有带 confirm:true 真的执行过标了 outward 的步骤才算。
 * runPageBatch 没有单独的 outwardDone 字段，只能按结果文本里该步的成功行（`第 N 步 <action>：...`）判断；
 * outcome.ok 时保守认为 outward 步骤已尝试（optional 跳过失败时可能多报一次，升档比漏报安全）。
 */
export function pageBatchOutward(
  confirm: boolean,
  steps: readonly { action?: string; outward?: boolean }[],
  outcome: { ok: boolean; text: string },
): boolean {
  if (confirm !== true) return false;
  for (let index = 0; index < steps.length; index += 1) {
    if (steps[index]?.outward !== true) continue;
    if (outcome.ok) return true;
    if (new RegExp(`^第 ${index + 1} 步 \\S+：`, 'mu').test(outcome.text)) return true;
  }
  return false;
}

export interface ThinkingEffortGateConfig {
  allowedEfforts: string[];
  autoSwitch: boolean;
}

interface ParsedThinkingEnv {
  mode: string | null;
  allowed: string[];
}

/** EVOCU_THINKING_MODE 原样（去空白）与 EVOCU_THINKING_ALLOWED 逗号列表。 */
export function parseThinkingEnv(env: Record<string, string | undefined>): ParsedThinkingEnv {
  const rawMode = env.EVOCU_THINKING_MODE;
  const mode = typeof rawMode === 'string' && rawMode.trim() ? rawMode.trim() : null;
  const allowed = typeof env.EVOCU_THINKING_ALLOWED === 'string'
    ? env.EVOCU_THINKING_ALLOWED.split(',').map(item => item.trim()).filter(Boolean)
    : [];
  return { mode, allowed };
}

export type SignalsEnvDecision = 'enabled' | 'disabled' | 'file';

/** EVOCU_THINKING_MODE 最高优先级（follow-host = 强制不写，即使文件里还留着旧池）；其次 EVOCU_THINKING_ALLOWED；都没有才落到配置文件。 */
export function envSignalsDecision(env: Record<string, string | undefined>): SignalsEnvDecision {
  const { mode, allowed } = parseThinkingEnv(env);
  if (mode !== null) return mode.toLowerCase() === 'follow-host' ? 'disabled' : 'enabled';
  return allowed.length > 0 ? 'enabled' : 'file';
}

/** 解析 <dataDir>/thinking-effort.json 的内容；缺少 thinkingEffort 或 allowedEfforts 不是数组都视为无效（未启用）。 */
export function parseThinkingEffortConfig(raw: unknown): ThinkingEffortGateConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const effort = (raw as Record<string, unknown>).thinkingEffort;
  if (!effort || typeof effort !== 'object' || Array.isArray(effort)) return undefined;
  const entry = effort as Record<string, unknown>;
  if (!Array.isArray(entry.allowedEfforts)) return undefined;
  const allowedEfforts = entry.allowedEfforts.filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  return { allowedEfforts, autoSwitch: entry.autoSwitch !== false };
}

/** 启用判定：env 优先；配置文件要求 allowedEfforts 非空数组且 autoSwitch !== false，文件损坏/不存在按未启用。 */
export function signalsEnabled(env: Record<string, string | undefined>, config: ThinkingEffortGateConfig | undefined): boolean {
  const decision = envSignalsDecision(env);
  if (decision === 'enabled') return true;
  if (decision === 'disabled') return false;
  return Boolean(config && config.allowedEfforts.some(item => typeof item === 'string' && item.trim() !== '') && config.autoSwitch !== false);
}

export interface SignalsGate {
  /** 这次工具调用要不要计算指纹/写信号文件（零侵入判定，任何失败一律 false）。 */
  isEnabled(): boolean;
  /** 丢弃 mtime 缓存（测试与配置改写后用）。 */
  reset(): void;
}

export interface SignalsGateOptions {
  /** <dataDir>/thinking-effort.json */
  file: string;
  /** 默认每次读 process.env（测试会改环境变量）。 */
  env?: () => Record<string, string | undefined>;
}

/** 按文件 mtime/ctime/size 缓存配置读取；小文件每调用读一次也可接受，这里优先省 I/O。 */
export function createSignalsGate(options: SignalsGateOptions): SignalsGate {
  const envOf = options.env ?? (() => process.env);
  let cached: { key: string; config: ThinkingEffortGateConfig | undefined } | undefined;
  function readConfig(): ThinkingEffortGateConfig | undefined {
    let stat;
    try { stat = statSync(options.file); } catch { cached = undefined; return undefined; }
    const key = `${stat.mtimeMs}|${stat.ctimeMs}|${stat.size}`;
    if (cached && cached.key === key) return cached.config;
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(options.file, 'utf8')); } catch { raw = undefined; }
    const config = parseThinkingEffortConfig(raw);
    cached = { key, config };
    return config;
  }
  return {
    isEnabled() {
      try {
        const env = envOf();
        const decision = envSignalsDecision(env);
        if (decision === 'enabled') return true;
        if (decision === 'disabled') return false;
        return signalsEnabled(env, readConfig());
      } catch { return false; }
    },
    reset() { cached = undefined; },
  };
}
