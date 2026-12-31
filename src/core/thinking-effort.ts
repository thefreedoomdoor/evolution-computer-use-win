/**
 * v0.9 自适应操作思考强度 · 核心纯函数（无依赖）。
 *
 * 这里只放确定性逻辑：配置解析/校验、档位池与角色校正、快捷预设、车道提示、
 * 档位映射与滞回状态机。宿主侧（plugin/lib/thinking-effort-host.mjs）与设置面板
 * 共用同一份常量与规则；所有函数都不读文件、不发网络、不修改入参。
 */

export type TriggerId =
  | 'l3_foreground'
  | 'procedure_repair'
  | 'last_step_failed'
  | 'stagnant_screen'
  | 'outward_action'
  | 'tainted_session'
  | 'handoff_resume'
  | 'pixel_guess';

export interface ThinkingTier {
  /** 档位 id（与模型 reasoningEfforts 声明的 id 对应） */
  id: string;
  /** 英文名 */
  label: string;
  /** 中文名 */
  cn: string;
  /** 一句话中文说明 */
  desc: string;
  /** 面板色系常量（亮/暗主题通用） */
  color: string;
}

/** 固定 7 档：off < minimal < low < medium < high < xhigh < max。 */
export const THINKING_TIERS: ThinkingTier[] = [
  { id: 'off', label: 'Off', cn: '关闭', desc: '不启用思考，延迟与成本最低。', color: '#94a3b8' },
  { id: 'minimal', label: 'Minimal', cn: '极简', desc: '只做极少量思考，适合机械步进。', color: '#22d3ee' },
  { id: 'low', label: 'Low', cn: '低', desc: '较低思考量，适合常规页面与桌面操作。', color: '#34d399' },
  { id: 'medium', label: 'Medium', cn: '中', desc: '中等思考量，兼顾速度与判断。', color: '#60a5fa' },
  { id: 'high', label: 'High', cn: '高', desc: '较高思考量，适合排错与复杂判断。', color: '#fbbf24' },
  { id: 'xhigh', label: 'XHigh', cn: '超高', desc: '超高思考量，适合棘手的多步推理。', color: '#fb923c' },
  { id: 'max', label: 'Max', cn: '极限', desc: '最大思考量，适合高难度问题兜底。', color: '#c084fc' },
];

/** 标准 7 档 id，按强度升序。 */
export const THINKING_TIER_IDS: string[] = THINKING_TIERS.map(tier => tier.id);

/** 主触发器（面板第一行；多个同时命中时按此顺序匹配）。 */
export const TRIGGERS: TriggerId[] = ['l3_foreground', 'procedure_repair', 'last_step_failed', 'stagnant_screen', 'outward_action'];

/** 补充触发器（面板单列一行；按此顺序匹配）。 */
export const EXTRA_TRIGGERS: TriggerId[] = ['tainted_session', 'handoff_resume', 'pixel_guess'];

/** 全部 8 个触发器：先主触发器、再补充触发器。 */
export const ALL_TRIGGERS: TriggerId[] = [...TRIGGERS, ...EXTRA_TRIGGERS];

/** 触发器 id → 中文标签（面板与状态共用）。 */
export const TRIGGER_LABELS: Record<TriggerId, string> = {
  l3_foreground: 'L3 前台接管',
  procedure_repair: 'procedure_save 与修复',
  last_step_failed: '上一步失败重试',
  stagnant_screen: '连续 2 步画面无变化',
  outward_action: '外部提交 (outward)',
  tainted_session: '污点会话',
  handoff_resume: '人工接管恢复',
  pixel_guess: '桌面纯像素定位',
};

export interface ThinkingPreset {
  id: string;
  label: string;
  allowedEfforts: string[];
}

/** 快捷预设（面板按钮与 applyPreset 同源）。 */
export const PRESETS: ThinkingPreset[] = [
  { id: 'dual', label: '推荐双车道 (low + high)', allowedEfforts: ['low', 'high'] },
  { id: 'fast-dual', label: '极速双档 (minimal + high)', allowedEfforts: ['minimal', 'high'] },
  { id: 'triple', label: '三档阶梯 (low/med/high)', allowedEfforts: ['low', 'medium', 'high'] },
  // all 预设的静态部分是标准 7 档；applyPreset 会再并入当前模型声明的额外 id
  { id: 'all', label: '全部点亮', allowedEfforts: [...THINKING_TIER_IDS] },
  { id: 'none', label: '清空 (跟随宿主)', allowedEfforts: [] },
];

export interface ModelEffortEntry {
  id: string;
  name?: string;
  description?: string;
}

/** 当前激活模型声明的 reasoning 档位（resolveModelInfo().reasoning 的投影）。 */
export interface ModelEffortsInfo {
  provider?: string;
  model?: string;
  efforts: ModelEffortEntry[];
  defaultEffort?: string;
}

export interface ThinkingConfig {
  allowedEfforts: string[];
  allowUnsupportedEfforts: boolean;
  autoSwitch: boolean;
  fastEffort: string | null;
  elevatedEffort: string | null;
  downshiftAfterSteadySteps: number;
  upshiftCooldownSteps: number;
  maxOtherLaneDeltaTokens: number;
  triggers: Record<TriggerId, boolean>;
  allowSubagentOverride: boolean;
}

export interface ThinkingState {
  elevatedRemaining: number;
  lane: 'elevated' | 'fast' | 'single' | null;
  steadyStreak: number;
  laneLastPromptTokens: Record<string, number>;
  lastApplied?: string;
  lastReason?: string;
}

export interface ThinkingStepContext {
  effectiveEfforts: string[];
  fastEffort: string | null;
  elevatedEffort: string | null;
  triggers: Record<TriggerId, boolean>;
  triggerHits: TriggerId[];
  steadyMechanical: boolean;
  currentPromptTokens: number;
  modelEfforts: ModelEffortsInfo;
  baselineEffort?: string;
  lastApplied?: string;
}

export interface ThinkingDecision {
  lane: 'follow-host' | 'single' | 'fast' | 'elevated';
  effort: string | null;
  reason: string;
  mappedFrom?: string;
  nextState: ThinkingState;
}

export interface LaneAdvice {
  kind: 'follow-host' | 'single' | 'dual' | 'multi' | 'unsupported';
  count: number;
  lit: string[];
}

export interface EffortMapping {
  mapped: string | null;
  note: string;
}

export type NormalizeResult = { ok: true; value: ThinkingConfig } | { ok: false; message: string };

export interface ThinkingConfigFile {
  thinkingEffort?: Partial<ThinkingConfig>;
}

/** 默认配置（v4）：allowedEfforts=[] 即跟随宿主；8 个触发器默认全开。 */
export const DEFAULT_THINKING_CONFIG: ThinkingConfig = {
  allowedEfforts: [],
  allowUnsupportedEfforts: false,
  autoSwitch: true,
  fastEffort: null,
  elevatedEffort: null,
  downshiftAfterSteadySteps: 2,
  upshiftCooldownSteps: 3,
  maxOtherLaneDeltaTokens: 60000,
  triggers: {
    l3_foreground: true,
    procedure_repair: true,
    last_step_failed: true,
    stagnant_screen: true,
    outward_action: true,
    tainted_session: true,
    handoff_resume: true,
    pixel_guess: true,
  },
  allowSubagentOverride: true,
};

/** allowedEfforts 元素格式与数量上限。 */
const EFFORT_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const MAX_ALLOWED_EFFORTS = 16;
/** 模型声明的额外档位（非标准 id）排在整个标准 7 档之上。 */
const EXTRA_RANK_BASE = THINKING_TIER_IDS.length;

function cloneConfig(config: ThinkingConfig): ThinkingConfig {
  return {
    ...config,
    allowedEfforts: [...(config.allowedEfforts ?? [])],
    triggers: { ...(config.triggers ?? DEFAULT_THINKING_CONFIG.triggers) },
  };
}

function defaultConfig(): ThinkingConfig {
  return cloneConfig(DEFAULT_THINKING_CONFIG);
}

/** 读取模型声明的档位 id（去重、保持声明顺序；对象/空 id 容错跳过）。 */
function declaredEffortIds(modelEfforts: ModelEffortsInfo | null | undefined): string[] {
  const raw = (modelEfforts as { efforts?: unknown } | null | undefined)?.efforts;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    let id = '';
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') id = (item as { id: string }).id;
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** 档位强度序：标准 7 档为 0..6；模型声明的额外 id 依次排在其上；未声明的非标准 id 排在最后。 */
function rankOf(id: string, declared: string[]): number {
  const standard = THINKING_TIER_IDS.indexOf(id);
  if (standard >= 0) return standard;
  const extra = declared.indexOf(id);
  if (extra >= 0) return EXTRA_RANK_BASE + extra;
  return EXTRA_RANK_BASE + declared.length;
}

function uniqueIds(ids: string[]): string[] {
  const out: string[] = [];
  for (const id of ids) if (!out.includes(id)) out.push(id);
  return out;
}

function sortByRank(ids: string[], declared: string[]): string[] {
  return ids
    .map((id, index) => ({ id, index, rank: rankOf(id, declared) }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map(entry => entry.id);
}

type FieldResult<T> = { ok: true; value: T } | { ok: false; message: string };

function validateAllowedEfforts(value: unknown): FieldResult<string[]> {
  if (!Array.isArray(value)) return { ok: false, message: 'allowedEfforts 必须是字符串数组' };
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return { ok: false, message: 'allowedEfforts 必须是字符串数组' };
    if (!EFFORT_ID_RE.test(item)) return { ok: false, message: `allowedEfforts 含非法档位 id：${item}` };
    if (!out.includes(item)) out.push(item);
  }
  if (out.length > MAX_ALLOWED_EFFORTS) return { ok: false, message: `allowedEfforts 最多 ${MAX_ALLOWED_EFFORTS} 个档位` };
  return { ok: true, value: out };
}

function validateRole(value: unknown, allowed: string[], label: '快档' | '高档'): FieldResult<string | null> {
  const message = `${label}必须是空或 allowedEfforts 中的档位`;
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, message };
  if (!allowed.includes(value)) return { ok: false, message };
  return { ok: true, value };
}

function validateIntRange(value: unknown, min: number, max: number, name: string): FieldResult<number> {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    return { ok: false, message: `${name} 必须是 ${min}–${max} 的整数` };
  }
  return { ok: true, value };
}

function validateBool(value: unknown, name: string): FieldResult<boolean> {
  if (typeof value !== 'boolean') return { ok: false, message: `${name} 必须是布尔值` };
  return { ok: true, value };
}

function validateTriggers(value: unknown): FieldResult<Record<TriggerId, boolean>> {
  if (value === undefined) return { ok: true, value: { ...DEFAULT_THINKING_CONFIG.triggers } };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, message: 'triggers 必须是对象' };
  }
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!(ALL_TRIGGERS as string[]).includes(key)) return { ok: false, message: `未知触发器：${key}` };
  }
  const out = { ...DEFAULT_THINKING_CONFIG.triggers };
  for (const id of ALL_TRIGGERS) {
    if (!Object.prototype.hasOwnProperty.call(input, id)) continue;
    const item = input[id];
    if (typeof item !== 'boolean') return { ok: false, message: `触发器 ${id} 必须是布尔值` };
    out[id] = item;
  }
  return { ok: true, value: out };
}

/**
 * 严格校验并归一化配置（设置面板 POST 用）：缺失字段取默认值，任何非法字段整单拒绝。
 * 通过后按 allowedEfforts 的档位升序做角色校正（fast→最低有效档，elevated→最高有效档）。
 */
export function normalizeThinkingConfig(input: unknown): NormalizeResult {
  const candidate = input === undefined ? {} : input;
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
    return { ok: false, message: '配置必须是对象' };
  }
  const source = candidate as Record<string, unknown>;
  const defaults = defaultConfig();

  let allowed = defaults.allowedEfforts;
  if (source.allowedEfforts !== undefined) {
    const res = validateAllowedEfforts(source.allowedEfforts);
    if (!res.ok) return res;
    allowed = res.value;
  }

  let fastEffort: string | null = defaults.fastEffort;
  if (source.fastEffort !== undefined && source.fastEffort !== null) {
    const res = validateRole(source.fastEffort, allowed, '快档');
    if (!res.ok) return res;
    fastEffort = res.value;
  }
  let elevatedEffort: string | null = defaults.elevatedEffort;
  if (source.elevatedEffort !== undefined && source.elevatedEffort !== null) {
    const res = validateRole(source.elevatedEffort, allowed, '高档');
    if (!res.ok) return res;
    elevatedEffort = res.value;
  }

  let downshiftAfterSteadySteps = defaults.downshiftAfterSteadySteps;
  if (source.downshiftAfterSteadySteps !== undefined) {
    const res = validateIntRange(source.downshiftAfterSteadySteps, 1, 5, 'downshiftAfterSteadySteps');
    if (!res.ok) return res;
    downshiftAfterSteadySteps = res.value;
  }
  let upshiftCooldownSteps = defaults.upshiftCooldownSteps;
  if (source.upshiftCooldownSteps !== undefined) {
    const res = validateIntRange(source.upshiftCooldownSteps, 1, 6, 'upshiftCooldownSteps');
    if (!res.ok) return res;
    upshiftCooldownSteps = res.value;
  }
  let maxOtherLaneDeltaTokens = defaults.maxOtherLaneDeltaTokens;
  if (source.maxOtherLaneDeltaTokens !== undefined) {
    const res = validateIntRange(source.maxOtherLaneDeltaTokens, 5000, 200000, 'maxOtherLaneDeltaTokens');
    if (!res.ok) return res;
    maxOtherLaneDeltaTokens = res.value;
  }

  const triggersRes = validateTriggers(source.triggers);
  if (!triggersRes.ok) return triggersRes;

  let autoSwitch = defaults.autoSwitch;
  if (source.autoSwitch !== undefined) {
    const res = validateBool(source.autoSwitch, 'autoSwitch');
    if (!res.ok) return res;
    autoSwitch = res.value;
  }
  let allowUnsupportedEfforts = defaults.allowUnsupportedEfforts;
  if (source.allowUnsupportedEfforts !== undefined) {
    const res = validateBool(source.allowUnsupportedEfforts, 'allowUnsupportedEfforts');
    if (!res.ok) return res;
    allowUnsupportedEfforts = res.value;
  }
  let allowSubagentOverride = defaults.allowSubagentOverride;
  if (source.allowSubagentOverride !== undefined) {
    const res = validateBool(source.allowSubagentOverride, 'allowSubagentOverride');
    if (!res.ok) return res;
    allowSubagentOverride = res.value;
  }

  const config: ThinkingConfig = {
    allowedEfforts: allowed,
    allowUnsupportedEfforts,
    autoSwitch,
    fastEffort,
    elevatedEffort,
    downshiftAfterSteadySteps,
    upshiftCooldownSteps,
    maxOtherLaneDeltaTokens,
    triggers: triggersRes.value,
    allowSubagentOverride,
  };
  const roles = reconcileRoles(config, sortByRank(config.allowedEfforts, []));
  return { ok: true, value: { ...config, fastEffort: roles.fastEffort, elevatedEffort: roles.elevatedEffort } };
}

/**
 * 宽松解析 thinking-effort.json 与环境变量：非法字段逐项回退默认值（不抛错）。
 * 环境变量只改 allowedEfforts：EVOCU_THINKING_MODE 先应用，EVOCU_THINKING_ALLOWED 后覆盖；
 * 其它字段保持文件/默认值不变。最后按档位升序做角色校正。
 */
export function parseThinkingConfig(raw: unknown, env: Record<string, string | undefined> = {}): ThinkingConfig {
  const config = defaultConfig();
  const rawEffort = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as { thinkingEffort?: unknown }).thinkingEffort
    : undefined;
  const source: Record<string, unknown> = rawEffort && typeof rawEffort === 'object' && !Array.isArray(rawEffort)
    ? (rawEffort as Record<string, unknown>)
    : {};

  if (source.allowedEfforts !== undefined) {
    const res = validateAllowedEfforts(source.allowedEfforts);
    if (res.ok) config.allowedEfforts = res.value;
  }
  if (source.fastEffort === null) config.fastEffort = null;
  else if (typeof source.fastEffort === 'string' && config.allowedEfforts.includes(source.fastEffort)) config.fastEffort = source.fastEffort;
  if (source.elevatedEffort === null) config.elevatedEffort = null;
  else if (typeof source.elevatedEffort === 'string' && config.allowedEfforts.includes(source.elevatedEffort)) config.elevatedEffort = source.elevatedEffort;

  if (source.downshiftAfterSteadySteps !== undefined) {
    const res = validateIntRange(source.downshiftAfterSteadySteps, 1, 5, 'downshiftAfterSteadySteps');
    if (res.ok) config.downshiftAfterSteadySteps = res.value;
  }
  if (source.upshiftCooldownSteps !== undefined) {
    const res = validateIntRange(source.upshiftCooldownSteps, 1, 6, 'upshiftCooldownSteps');
    if (res.ok) config.upshiftCooldownSteps = res.value;
  }
  if (source.maxOtherLaneDeltaTokens !== undefined) {
    const res = validateIntRange(source.maxOtherLaneDeltaTokens, 5000, 200000, 'maxOtherLaneDeltaTokens');
    if (res.ok) config.maxOtherLaneDeltaTokens = res.value;
  }

  if (source.triggers !== undefined && typeof source.triggers === 'object' && source.triggers !== null && !Array.isArray(source.triggers)) {
    const input = source.triggers as Record<string, unknown>;
    for (const id of ALL_TRIGGERS) {
      const item = input[id];
      if (typeof item === 'boolean') config.triggers[id] = item;
    }
  }

  if (typeof source.autoSwitch === 'boolean') config.autoSwitch = source.autoSwitch;
  if (typeof source.allowUnsupportedEfforts === 'boolean') config.allowUnsupportedEfforts = source.allowUnsupportedEfforts;
  if (typeof source.allowSubagentOverride === 'boolean') config.allowSubagentOverride = source.allowSubagentOverride;

  // 环境变量覆盖（在文件配置之后、只改 allowedEfforts）
  const envObj = env ?? {};
  const mode = typeof envObj.EVOCU_THINKING_MODE === 'string' ? envObj.EVOCU_THINKING_MODE.trim().toLowerCase() : '';
  if (mode === 'follow-host') config.allowedEfforts = [];
  else if (mode === 'adaptive') config.allowedEfforts = ['low', 'high'];
  else if (mode === 'fast') config.allowedEfforts = ['minimal', 'high'];

  const allowedEnv = typeof envObj.EVOCU_THINKING_ALLOWED === 'string' ? envObj.EVOCU_THINKING_ALLOWED : '';
  if (allowedEnv.trim()) {
    const parsed: string[] = [];
    for (const token of allowedEnv.split(',')) {
      const id = token.trim().toLowerCase();
      if (!id || !EFFORT_ID_RE.test(id) || parsed.includes(id)) continue;
      parsed.push(id);
      if (parsed.length >= MAX_ALLOWED_EFFORTS) break;
    }
    if (parsed.length > 0) config.allowedEfforts = parsed;
  }

  const roles = reconcileRoles(config, sortByRank(config.allowedEfforts, []));
  config.fastEffort = roles.fastEffort;
  config.elevatedEffort = roles.elevatedEffort;
  return config;
}

/**
 * 有效点亮池：allowedEfforts 按档位强度升序去重；
 * - 模型未声明任何档位 → 恒为 []（该模型 no-op）；
 * - allowUnsupportedEfforts=false → 只保留模型已声明的 id；
 * - allowUnsupportedEfforts=true → 全部保留（运行期按 mapEffort 映射）。
 */
export function effectiveEfforts(config: ThinkingConfig, modelEfforts: ModelEffortsInfo): string[] {
  const declared = declaredEffortIds(modelEfforts);
  if (declared.length === 0) return [];
  const allowed = uniqueIds(config.allowedEfforts ?? []);
  const kept = config.allowUnsupportedEfforts ? allowed : allowed.filter(id => declared.includes(id));
  return sortByRank(kept, declared);
}

/**
 * 角色校正：fastEffort 在 effective 中则保留，否则取首；elevatedEffort 同理由尾补位；
 * effective 为空 → 两者 null；仅 1 档时快=高（面板角标「锁定」）。
 */
export function reconcileRoles(config: ThinkingConfig, effective: string[]): { fastEffort: string | null; elevatedEffort: string | null } {
  const list = Array.isArray(effective) ? effective : [];
  if (list.length === 0) return { fastEffort: null, elevatedEffort: null };
  const fastEffort = config.fastEffort !== null && config.fastEffort !== undefined && list.includes(config.fastEffort)
    ? config.fastEffort
    : list[0];
  const elevatedEffort = config.elevatedEffort !== null && config.elevatedEffort !== undefined && list.includes(config.elevatedEffort)
    ? config.elevatedEffort
    : list[list.length - 1];
  return { fastEffort, elevatedEffort };
}

/**
 * 车道提示（面板提示条与 /plugin-status.thinkingEffort.lane 同源）：
 * allowedEfforts 为空 → follow-host；模型无声明或有效池为空 → unsupported；
 * 否则按有效点亮的档位数给出 single / dual / multi。
 */
export function laneAdvice(config: ThinkingConfig, effective: string[], modelEfforts: ModelEffortsInfo): LaneAdvice {
  const lit = Array.isArray(effective) ? [...effective] : [];
  if (!Array.isArray(config.allowedEfforts) || config.allowedEfforts.length === 0) return { kind: 'follow-host', count: 0, lit: [] };
  const declared = declaredEffortIds(modelEfforts);
  if (declared.length === 0 || lit.length === 0) return { kind: 'unsupported', count: lit.length, lit };
  const count = lit.length;
  const kind = count === 1 ? 'single' : count === 2 ? 'dual' : 'multi';
  return { kind, count, lit };
}

/**
 * 档位映射：把请求的档位映射到模型实际声明的档位（绝不返回未声明的 id）。
 * - 无 reasoning 元数据 → null + model_no_reasoning_metadata；
 * - 未指定目标 → null + no_target；
 * - 已声明 → 原样返回（note 统一为 `A → A`）；
 * - requested=off 且模型无 off → 取最低非 off 档；
 * - requested≠off → 从声明中排除 off，取 rank≤requested 的最高档，否则取最低非 off 档；
 * - 声明中除 off 外没有可用档位 → null + no_usable_effort。
 */
export function mapEffort(requested: string | null | undefined, modelEfforts: ModelEffortsInfo): EffortMapping {
  const declared = declaredEffortIds(modelEfforts);
  if (declared.length === 0) return { mapped: null, note: 'model_no_reasoning_metadata' };
  if (requested === null || requested === undefined) return { mapped: null, note: 'no_target' };
  if (declared.includes(requested)) return { mapped: requested, note: `${requested} → ${requested}` };
  const nonOff = sortByRank(declared.filter(id => id !== 'off'), declared);
  if (requested === 'off') {
    if (nonOff.length === 0) return { mapped: null, note: 'no_usable_effort' };
    const mapped = nonOff[0];
    return { mapped, note: `off → ${mapped}（本模型不支持关闭思考，取最低可用 ${mapped}）` };
  }
  if (nonOff.length === 0) return { mapped: null, note: 'no_usable_effort' };
  const requestedRank = rankOf(requested, declared);
  const eligible = nonOff.filter(id => rankOf(id, declared) <= requestedRank);
  if (eligible.length > 0) {
    const mapped = eligible[eligible.length - 1];
    return { mapped, note: `${requested} → ${mapped}（本模型无 ${requested}，取不高于它的最高可用档）` };
  }
  const mapped = nonOff[0];
  return { mapped, note: `${requested} → ${mapped}（本模型无 ${requested}，取最低可用 ${mapped}）` };
}

/**
 * 应用快捷预设：只改 allowedEfforts 并校正角色，不动滞回参数/触发器/开关。
 * all 预设 = 标准 7 档 + 当前模型声明的额外 id（去重且保持升序）；
 * 未知 presetId 返回等价拷贝（不校正角色）。
 */
export function applyPreset(presetId: string, config: ThinkingConfig, modelEfforts: ModelEffortsInfo): ThinkingConfig {
  const preset = PRESETS.find(item => item.id === presetId);
  if (!preset) return cloneConfig(config);
  let allowed: string[];
  if (preset.id === 'all') {
    const declared = declaredEffortIds(modelEfforts);
    const extras = sortByRank(declared.filter(id => !THINKING_TIER_IDS.includes(id)), declared);
    allowed = uniqueIds([...THINKING_TIER_IDS, ...extras]);
  } else {
    allowed = [...preset.allowedEfforts];
  }
  const next: ThinkingConfig = { ...cloneConfig(config), allowedEfforts: allowed };
  const roles = reconcileRoles(next, sortByRank(allowed, []));
  return { ...next, fastEffort: roles.fastEffort, elevatedEffort: roles.elevatedEffort };
}

/**
 * 滞回状态机决策（纯函数）：返回下一步应使用的车道/档位与新状态。
 * 顺序：硬门禁 → 单车道 → 强制触发器 → 冷却 → 已在快档保持 → 稳态等待 → 闸门 → 降档。
 * nextState 始终包含完整字段（lane / elevatedRemaining / steadyStreak /
 * laneLastPromptTokens 原值副本 / lastApplied / lastReason）。
 */
export function decideEffort(ctx: ThinkingStepContext, state: ThinkingState, config: ThinkingConfig): ThinkingDecision {
  const prevState: ThinkingState = state ?? { elevatedRemaining: 0, lane: null, steadyStreak: 0, laneLastPromptTokens: {} };
  const laneTokens: Record<string, number> = { ...(prevState.laneLastPromptTokens ?? {}) };
  const prevStreak = typeof prevState.steadyStreak === 'number' ? prevState.steadyStreak : 0;
  const prevRemaining = typeof prevState.elevatedRemaining === 'number' ? prevState.elevatedRemaining : 0;

  const finalize = (
    lane: ThinkingDecision['lane'],
    effort: string | null,
    reason: string,
    mappedFrom: string | undefined,
    next: { lane: ThinkingState['lane']; elevatedRemaining: number; steadyStreak: number },
  ): ThinkingDecision => {
    const decision: ThinkingDecision = {
      lane,
      effort,
      reason,
      nextState: {
        lane: next.lane,
        elevatedRemaining: next.elevatedRemaining,
        steadyStreak: next.steadyStreak,
        laneLastPromptTokens: { ...laneTokens },
        lastApplied: effort ?? undefined,
        lastReason: reason,
      },
    };
    if (mappedFrom !== undefined) decision.mappedFrom = mappedFrom;
    return decision;
  };

  const mapRole = (requested: string | null, modelEfforts: ModelEffortsInfo): { effort: string | null; mappedFrom: string | undefined } => {
    const { mapped } = mapEffort(requested, modelEfforts);
    const mappedFrom = requested !== null && requested !== undefined && mapped !== requested ? requested : undefined;
    return { effort: mapped, mappedFrom };
  };

  /** 硬门禁：跟随宿主并复位运行状态（保留 laneLastPromptTokens）。 */
  const followHost = (reason: string): ThinkingDecision =>
    finalize('follow-host', null, reason, undefined, { lane: null, elevatedRemaining: 0, steadyStreak: 0 });

  // A. 硬门禁：allowedEfforts 为空 → autoSwitch 关闭 → 模型无元数据 → 有效池为空
  if (!Array.isArray(config.allowedEfforts) || config.allowedEfforts.length === 0) return followHost('follow_host');
  if (config.autoSwitch === false) return followHost('auto_switch_off');
  const declared = declaredEffortIds(ctx.modelEfforts);
  if (declared.length === 0) return followHost('model_no_reasoning_metadata');
  const pool = Array.isArray(ctx.effectiveEfforts) ? ctx.effectiveEfforts : [];
  if (pool.length === 0) return followHost('no_effective_efforts');

  // 单车道：只有一个有效档位（或快=高）→ 固定该档，触发器命中也不换档
  if (pool.length === 1 || ctx.fastEffort === ctx.elevatedEffort) {
    const fast = mapRole(ctx.fastEffort, ctx.modelEfforts);
    return finalize('single', fast.effort, 'single_lane', fast.mappedFrom, { lane: 'single', elevatedRemaining: 0, steadyStreak: 0 });
  }

  // B. 强制升档：按 主触发器 → 补充触发器 顺序找第一个命中的；绕过冷却与闸门
  const enabledTriggers = ctx.triggers ?? config.triggers;
  const hits = Array.isArray(ctx.triggerHits) ? ctx.triggerHits : [];
  for (const id of ALL_TRIGGERS) {
    if (enabledTriggers && enabledTriggers[id] === true && hits.includes(id)) {
      const elevated = mapRole(ctx.elevatedEffort, ctx.modelEfforts);
      return finalize('elevated', elevated.effort, `trigger_${id}`, elevated.mappedFrom, {
        lane: 'elevated',
        elevatedRemaining: config.upshiftCooldownSteps,
        steadyStreak: 0,
      });
    }
  }

  // E. 非触发器步骤：更新稳态机械步进计数（触发命中时已清零）
  const streak = ctx.steadyMechanical ? prevStreak + 1 : 0;

  // C. 冷却：保持高档，剩余步数减一
  if (prevRemaining > 0) {
    const elevated = mapRole(ctx.elevatedEffort, ctx.modelEfforts);
    return finalize('elevated', elevated.effort, 'cooldown', elevated.mappedFrom, {
      lane: 'elevated',
      elevatedRemaining: prevRemaining - 1,
      steadyStreak: streak,
    });
  }

  // 已在快档：保持，不再进入降档判断
  if (prevState.lane === 'fast') {
    const fast = mapRole(ctx.fastEffort, ctx.modelEfforts);
    return finalize('fast', fast.effort, 'steady_fast', fast.mappedFrom, { lane: 'fast', elevatedRemaining: 0, steadyStreak: streak });
  }

  // D. 稳态降档：保持当前车道（高档或基线）时统一保留 streak
  const keepCurrent = (reason: string): ThinkingDecision => {
    if (prevState.lane === 'elevated') {
      const elevated = mapRole(ctx.elevatedEffort, ctx.modelEfforts);
      return finalize('elevated', elevated.effort, reason, elevated.mappedFrom, { lane: 'elevated', elevatedRemaining: 0, steadyStreak: streak });
    }
    return finalize('follow-host', null, reason, undefined, { lane: null, elevatedRemaining: 0, steadyStreak: streak });
  };

  if (streak < config.downshiftAfterSteadySteps) return keepCurrent('steady_wait');

  // 对面车道（快档）未同步增量闸门：never used → last[fast] 视为 0
  const nowTokens = typeof ctx.currentPromptTokens === 'number' && ctx.currentPromptTokens > 0 ? ctx.currentPromptTokens : 0;
  const rawLastFast = laneTokens['fast'];
  const lastFastTokens = typeof rawLastFast === 'number' && Number.isFinite(rawLastFast) ? rawLastFast : 0;
  const otherLaneDelta = nowTokens - lastFastTokens;
  if (otherLaneDelta > config.maxOtherLaneDeltaTokens) return keepCurrent('cache_gate_blocked');

  const fast = mapRole(ctx.fastEffort, ctx.modelEfforts);
  return finalize('fast', fast.effort, 'steady_downshift', fast.mappedFrom, { lane: 'fast', elevatedRemaining: 0, steadyStreak: 0 });
}
