/**
 * v0.9 自适应操作思考强度 · 宿主适配（纯 JS，ESM）。
 *
 * 在宿主插件进程里完成：
 *  - 读 <dataDir>/thinking-effort.json（mtime 缓存）并用纯函数引擎 parseThinkingConfig 解析；
 *  - 懒订阅 DSH 事件（tools/execute、session/event、llm/models-updated、dispose）：
 *    allowedEfforts 为空 / autoSwitch 关闭 / 引擎缺失时不订阅、不读信号文件、不写任何文件、不 select；
 *  - 每次电脑操作工具返回后，读子进程信号与结果判定 8 个触发器，交给 decideEffort 决策，
 *    通过 DSH 官方 agent.model.select({ provider, model, reasoningEffort }) 只改本会话下一步；
 *  - 回合结束、回合开始、非电脑工具、模型声明变化、停用/卸载时还原宿主基线；
 *  - 写 thinking-effort-active.json（崩溃恢复）与 thinking-effort-state.json（审计/浮窗）。
 *
 * 配置读写与 HTTP 路由在 plugin/lib/routes.js（routes POST 后调用 setConfig/refreshConfig），
 * 这里不做任何持久化配置写盘。
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

const TOOL_RE = /^(?:mcp__)?evolution-computer-use(?:-win)?__/;
const SHORT_RE = /^(?:mcp__)?(?:evolution-computer-use(?:-win)?)__/;
const ALL_TRIGGER_IDS = ['l3_foreground', 'procedure_repair', 'last_step_failed', 'stagnant_screen', 'outward_action', 'tainted_session', 'handoff_resume', 'pixel_guess'];
const MECHANICAL_TOOLS = new Set(['page_click', 'page_type', 'page_press', 'page_scroll', 'page_wait', 'page_delta', 'page_read', 'page_batch', 'batch']);
const DESKTOP_MECHANICAL_ACTIONS = new Set(['click', 'type', 'press', 'drag', 'scroll', 'paste']);
const PIXEL_ACTIONS = new Set(['click', 'type', 'drag', 'press']);
const DESKTOP_MODES = new Set(['off', 'background', 'session', 'foreground']);
const THINKING_MODE_VALUES = ['follow-host', 'adaptive', 'fast'];
const EFFORT_ID_RE = /^[a-z][a-z0-9_-]{0,23}$/;
const MAX_ALLOWED_EFFORTS = 16;
const MAX_PTC_OUTER_MARKERS = 32;
const SIGNAL_FRESH_MS = 5000;
const SIGNAL_FUTURE_MS = 1000;
const CONFIG_FILE = 'thinking-effort.json';
const SIGNALS_FILE = 'thinking-signals.json';
const ACTIVE_FILE = 'thinking-effort-active.json';
const STATE_FILE = 'thinking-effort-state.json';
const DESKTOP_MODE_FILE = 'desktop-mode.json';

function defaultConfig() {
  return {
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
}

function cloneConfig(config) {
  const base = config && typeof config === 'object' ? config : defaultConfig();
  const triggers = defaultConfig().triggers;
  const srcTriggers = base.triggers && typeof base.triggers === 'object' ? base.triggers : {};
  for (const id of ALL_TRIGGER_IDS) if (typeof srcTriggers[id] === 'boolean') triggers[id] = srcTriggers[id];
  return {
    allowedEfforts: Array.isArray(base.allowedEfforts) ? [...base.allowedEfforts] : [],
    allowUnsupportedEfforts: base.allowUnsupportedEfforts === true,
    autoSwitch: base.autoSwitch !== false,
    fastEffort: typeof base.fastEffort === 'string' ? base.fastEffort : null,
    elevatedEffort: typeof base.elevatedEffort === 'string' ? base.elevatedEffort : null,
    downshiftAfterSteadySteps: Number.isInteger(base.downshiftAfterSteadySteps) ? base.downshiftAfterSteadySteps : 2,
    upshiftCooldownSteps: Number.isInteger(base.upshiftCooldownSteps) ? base.upshiftCooldownSteps : 3,
    maxOtherLaneDeltaTokens: Number.isInteger(base.maxOtherLaneDeltaTokens) ? base.maxOtherLaneDeltaTokens : 60000,
    triggers,
    allowSubagentOverride: base.allowSubagentOverride !== false,
  };
}

function uniqueAllowedEfforts(value) {
  const out = [];
  if (!Array.isArray(value)) return out;
  for (const item of value) {
    if (typeof item !== 'string' || !EFFORT_ID_RE.test(item) || out.includes(item)) continue;
    out.push(item);
    if (out.length >= MAX_ALLOWED_EFFORTS) break;
  }
  return out;
}

/** 引擎缺失时的宽松归一化：只更新内存里的兜底配置，保证 status()/setConfig() 仍可用。 */
function fallbackConfigFrom(input) {
  const base = defaultConfig();
  if (!input || typeof input !== 'object' || Array.isArray(input)) return base;
  const src = input.thinkingEffort && typeof input.thinkingEffort === 'object' && !Array.isArray(input.thinkingEffort) ? input.thinkingEffort : input;
  const bool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
  const int = (value, min, max, fallback) => (Number.isInteger(value) && value >= min && value <= max ? value : fallback);
  const allowed = src.allowedEfforts === undefined ? base.allowedEfforts : uniqueAllowedEfforts(src.allowedEfforts);
  const triggers = { ...base.triggers };
  if (src.triggers && typeof src.triggers === 'object' && !Array.isArray(src.triggers)) {
    for (const id of ALL_TRIGGER_IDS) if (typeof src.triggers[id] === 'boolean') triggers[id] = src.triggers[id];
  }
  const pickRole = (value, fallbackIndex) => {
    if (typeof value === 'string' && allowed.includes(value)) return value;
    if (value === null) return null;
    if (allowed.length === 0) return null;
    return allowed[fallbackIndex === 0 ? 0 : allowed.length - 1];
  };
  return {
    allowedEfforts: allowed,
    allowUnsupportedEfforts: bool(src.allowUnsupportedEfforts, base.allowUnsupportedEfforts),
    autoSwitch: bool(src.autoSwitch, base.autoSwitch),
    fastEffort: pickRole(src.fastEffort, 0),
    elevatedEffort: pickRole(src.elevatedEffort, 1),
    downshiftAfterSteadySteps: int(src.downshiftAfterSteadySteps, 1, 5, base.downshiftAfterSteadySteps),
    upshiftCooldownSteps: int(src.upshiftCooldownSteps, 1, 6, base.upshiftCooldownSteps),
    maxOtherLaneDeltaTokens: int(src.maxOtherLaneDeltaTokens, 5000, 200000, base.maxOtherLaneDeltaTokens),
    triggers,
    allowSubagentOverride: bool(src.allowSubagentOverride, base.allowSubagentOverride),
  };
}

function hasEnvOverride(env) {
  const source = env && typeof env === 'object' ? env : {};
  const mode = typeof source.EVOCU_THINKING_MODE === 'string' ? source.EVOCU_THINKING_MODE.trim().toLowerCase() : '';
  if (THINKING_MODE_VALUES.includes(mode)) return true;
  const allowed = typeof source.EVOCU_THINKING_ALLOWED === 'string' ? source.EVOCU_THINKING_ALLOWED.trim() : '';
  if (!allowed) return false;
  const ids = allowed.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  return ids.length > 0 && ids.every((id) => EFFORT_ID_RE.test(id));
}

function cloneSelection(selection) {
  if (!selection || typeof selection !== 'object') return null;
  if (typeof selection.provider !== 'string' || typeof selection.model !== 'string' || !selection.provider || !selection.model) return null;
  const out = { provider: selection.provider, model: selection.model };
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) out.reasoningEffort = selection.reasoningEffort;
  return out;
}

function sameSelection(left, right) {
  if (!left || !right) return false;
  return String(left.provider || '') === String(right.provider || '')
    && String(left.model || '') === String(right.model || '')
    && (left.reasoningEffort || '') === (right.reasoningEffort || '');
}

/** 选择的“有效档位”：显式 reasoningEffort 优先，否则回退模型默认档（adapter 默认），都没有 = null。 */
function effectiveEffortOf(selection, defaultEffort) {
  if (!selection || typeof selection !== 'object') return null;
  if (typeof selection.reasoningEffort === 'string' && selection.reasoningEffort) return selection.reasoningEffort;
  return typeof defaultEffort === 'string' && defaultEffort ? defaultEffort : null;
}

/** 语义相同：provider/model 相同且有效档位相同（忽略“显式写默认档”与“缺省回退默认档”的写法差异）。 */
function semanticallySameSelection(left, right, defaultEffort) {
  if (!left || !right) return false;
  if (String(left.provider || '') !== String(right.provider || '')) return false;
  if (String(left.model || '') !== String(right.model || '')) return false;
  return effectiveEffortOf(left, defaultEffort) === effectiveEffortOf(right, defaultEffort);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function ensureDir(dir) {
  try { mkdirSync(dir, { recursive: true }); } catch { /* 写入时还会再试一次，失败由调用方吞掉 */ }
}

function readJsonFile(file) {
  try {
    const text = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    if (!text.trim()) return undefined;
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function atomicWriteJson(file, value) {
  const tmp = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  try {
    ensureDir(dirname(file));
    writeFileSync(tmp, JSON.stringify(value), 'utf8');
    renameSync(tmp, file);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch { /* 临时文件可能没建出来 */ }
    return false;
  }
}

function parseArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    try {
      const parsed = JSON.parse(rawArgs);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* 参数不是合法 JSON 就当空对象 */ }
  }
  return {};
}

function isOursTool(name) {
  return typeof name === 'string' && TOOL_RE.test(name);
}

/**
 * PTC（run_code）内层工具调用：DSH 给内层工具传 exec.parent = { token, host }，
 * 且 exec.callId = '<outerCallId>:ptc:<n>'；顶层调用没有 parent，callId 也没有 ':ptc:' 后缀。
 */
function isInnerPtcCall(exec) {
  if (!exec || typeof exec !== 'object') return false;
  if (exec.parent !== undefined) return true;
  return /:ptc:\d+$/.test(String(exec.callId || ''));
}

/** 内层 PTC 调用对应的外层调用 id（'<outer>:ptc:<n>' → '<outer>'）。 */
function outerCallIdOf(exec) {
  const callId = exec && exec.callId !== undefined && exec.callId !== null ? String(exec.callId) : '';
  return callId.split(':ptc:')[0];
}

function shortToolName(name) {
  const text = typeof name === 'string' ? name : '';
  return SHORT_RE.test(text) ? text.replace(SHORT_RE, '') : text;
}

function resultTextOf(result) {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;
  if (typeof result !== 'object') return '';
  const content = result.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (block && typeof block === 'object' && typeof block.text === 'string') parts.push(block.text);
    }
    return parts.join('\n');
  }
  if (typeof result.text === 'string') return result.text;
  return '';
}

function isErrorResult(result, text) {
  if (result && typeof result === 'object' && result.isError === true) return true;
  const content = (typeof text === 'string' ? text : resultTextOf(result)).trim();
  if (content && /^[A-Z][A-Z0-9_]{2,}：/.test(content)) return true;
  return false;
}

function hasAnchorArg(args) {
  if (!args || typeof args !== 'object') return false;
  const anchor = args.anchor;
  if (anchor === undefined || anchor === null || anchor === '') return false;
  if (typeof anchor === 'string') return anchor.trim().length > 0;
  if (typeof anchor === 'object') return Object.keys(anchor).length > 0;
  return true;
}

function originFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  const raw = typeof args.url === 'string' ? args.url.trim() : '';
  if (!raw) return '';
  try { return new URL(raw).origin; } catch { return ''; }
}

function normalizeResolvedModelInfo(raw, provider, model) {
  if (!raw || typeof raw !== 'object') return { failed: true, provider, model, efforts: [] };
  const reasoning = raw.reasoning && typeof raw.reasoning === 'object' ? raw.reasoning : undefined;
  const rawEfforts = Array.isArray(reasoning && reasoning.efforts) ? reasoning.efforts : (Array.isArray(raw.efforts) ? raw.efforts : []);
  const efforts = [];
  for (const item of rawEfforts) {
    if (typeof item === 'string') {
      if (item) efforts.push({ id: item });
      continue;
    }
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) continue;
    const entry = { id: item.id };
    if (typeof item.name === 'string' && item.name) entry.name = item.name;
    if (typeof item.description === 'string') entry.description = item.description;
    efforts.push(entry);
  }
  const rawDefault = reasoning && reasoning.defaultEffort !== undefined ? reasoning.defaultEffort : raw.defaultEffort;
  const out = { failed: false, provider, model, efforts };
  if (typeof rawDefault === 'string' && rawDefault) out.defaultEffort = rawDefault;
  return out;
}

function modelCacheKey(provider, model) {
  return String(provider || '') + '\u0000' + String(model || '');
}

function createEngineState() {
  return { elevatedRemaining: 0, lane: null, steadyStreak: 0, laneLastPromptTokens: {} };
}

function engineStateOf(session) {
  const st = session && session.state && typeof session.state === 'object' ? session.state : {};
  const tokens = st.laneLastPromptTokens && typeof st.laneLastPromptTokens === 'object' && !Array.isArray(st.laneLastPromptTokens)
    ? { ...st.laneLastPromptTokens }
    : {};
  return {
    elevatedRemaining: finiteNumber(st.elevatedRemaining) ? st.elevatedRemaining : 0,
    lane: st.lane === 'elevated' || st.lane === 'fast' || st.lane === 'single' ? st.lane : null,
    steadyStreak: finiteNumber(st.steadyStreak) ? st.steadyStreak : 0,
    laneLastPromptTokens: tokens,
    ...(typeof st.lastApplied === 'string' ? { lastApplied: st.lastApplied } : {}),
    ...(typeof st.lastReason === 'string' ? { lastReason: st.lastReason } : {}),
  };
}

/**
 * 安装思考强度宿主适配。
 * @param {any} ctx 宿主插件上下文（DSH cordis ctx；测试用假 ctx）
 * @param {{
 *   dataDir?: string,
 *   env?: Record<string, string | undefined>,
 *   engine?: any,
 *   now?: () => number,
 *   resolveModelInfo?: (provider: string, model: string) => any,
 *   getDesktopMode?: () => string,
 *   onEngineLoaded?: (engine: any) => void,
 * }} options 测试注入项（都可省略）
 */
export function installThinkingEffort(ctx, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const ctxObj = ctx && typeof ctx === 'object' ? ctx : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const envDataDir = opts.env ? env.EVOCU_DATA_DIR : process.env.EVOCU_DATA_DIR;
  const dataDir = typeof opts.dataDir === 'string' && opts.dataDir ? opts.dataDir : (envDataDir || join(homedir(), '.evolution-computer-use'));
  const files = {
    config: join(dataDir, CONFIG_FILE),
    signals: join(dataDir, SIGNALS_FILE),
    active: join(dataDir, ACTIVE_FILE),
    state: join(dataDir, STATE_FILE),
    debug: join(dataDir, 'thinking-effort-debug.log'),
    desktopMode: join(dataDir, DESKTOP_MODE_FILE),
  };

  let engine = null;
  let engineSettled = false;
  let disposed = false;
  let subscribed = false;
  let listeners = [];
  let currentConfig = defaultConfig();
  let configRawLoaded = false;
  let configRawMtime = null;
  let configRawCache;
  let configLoaded = false;
  const modelCache = new Map();
  const sessions = new Map();
  const activeSessions = new Map();
  let lastActiveSessionId = null;
  let hostLastDecision = null;
  let handoffPending = false;
  let lastWarnAt = 0;
  let readyResolve;
  const ready = new Promise((resolve) => { readyResolve = resolve; });

  function logWarn(message, error) {
    const at = Date.now();
    if (at - lastWarnAt < 5000) return;
    lastWarnAt = at;
    try { console.error('[evolution-desktop-mode] ' + message, error === undefined ? '' : error); } catch { /* ignore */ }
  }

  /** 调试日志：仅当 EVOCU_THINKING_DEBUG=1 时写 <dataDir>/thinking-effort-debug.log（JSONL，默认零开销）。 */
  function debugLog(payload) {
    try {
      if (env.EVOCU_THINKING_DEBUG !== '1') return;
      appendFileSync(files.debug, JSON.stringify({ at: isoNow(), ...payload }) + '\n');
    } catch { /* ignore */ }
  }

  function isoNow() {
    try { return new Date(now()).toISOString(); } catch { return new Date().toISOString(); }
  }

  function hasEngine() {
    return !!(engine && typeof engine === 'object' && typeof engine.decideEffort === 'function');
  }

  function modelResolver() {
    if (opts && typeof opts.resolveModelInfo === 'function') return opts.resolveModelInfo;
    const service = typeof ctxObj.get === 'function' ? ctxObj.get('llm') : undefined;
    if (service && typeof service.resolveModelInfo === 'function') return (provider, model) => service.resolveModelInfo(provider, model);
    return null;
  }

  function configSourceNow() {
    return hasEnvOverride(env) ? 'env' : 'file';
  }

  // --- 配置读取（mtime 缓存；缺失/损坏回退默认） ----------------------------

  function readConfigRaw(force) {
    let exists = false;
    let mtime = null;
    try {
      const st = statSync(files.config);
      exists = true;
      mtime = st.mtimeMs;
    } catch { exists = false; }
    if (!force && configRawLoaded && ((exists && configRawMtime === mtime) || (!exists && configRawMtime === null))) return configRawCache;
    let value;
    if (exists) {
      try {
        const text = readFileSync(files.config, 'utf8').replace(/^\uFEFF/, '');
        const parsed = text.trim() ? JSON.parse(text) : undefined;
        value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
      } catch { value = undefined; }
    }
    configRawLoaded = true;
    configRawMtime = exists ? mtime : null;
    configRawCache = value;
    return value;
  }

  function loadConfig(force) {
    if (!hasEngine()) {
      configLoaded = true;
      return currentConfig;
    }
    const raw = readConfigRaw(force);
    const source = raw && typeof raw === 'object' ? raw : {};
    let parsed = null;
    try {
      if (typeof engine.parseThinkingConfig === 'function') parsed = engine.parseThinkingConfig(source, env);
      else if (typeof engine.normalizeThinkingConfig === 'function') {
        const inner = source.thinkingEffort && typeof source.thinkingEffort === 'object' ? source.thinkingEffort : source;
        const checked = engine.normalizeThinkingConfig(inner);
        if (checked && checked.ok === true) parsed = checked.value;
      }
    } catch (error) { logWarn('解析思考强度配置失败：', error); }
    if (parsed && typeof parsed === 'object') currentConfig = cloneConfig(parsed);
    else if (!configLoaded) currentConfig = fallbackConfigFrom(source);
    configLoaded = true;
    return currentConfig;
  }

  function readModelInfo(provider, model, force) {
    const key = modelCacheKey(provider, model);
    if (!force && modelCache.has(key)) return Promise.resolve(modelCache.get(key));
    const resolve = modelResolver();
    if (!resolve) {
      const entry = { failed: true, noService: true, provider, model, efforts: [] };
      modelCache.set(key, entry);
      return Promise.resolve(entry);
    }
    return Promise.resolve()
      .then(() => resolve(provider, model))
      .then((raw) => normalizeResolvedModelInfo(raw, provider, model))
      .catch(() => ({ failed: true, provider, model, efforts: [] }))
      .then((entry) => {
        modelCache.set(key, entry);
        return entry;
      });
  }

  // --- 活跃会话与恢复文件 ---------------------------------------------------

  function loadActiveFile() {
    const raw = readJsonFile(files.active);
    if (!raw || typeof raw !== 'object' || !raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions)) return;
    for (const [sessionId, entry] of Object.entries(raw.sessions)) {
      if (!entry || typeof entry !== 'object') continue;
      const baseline = cloneSelection(entry.baseline);
      if (!baseline) continue;
      activeSessions.set(String(sessionId), {
        baseline,
        applied: typeof entry.applied === 'string' && entry.applied ? entry.applied : null,
        at: typeof entry.at === 'string' ? entry.at : isoNow(),
      });
    }
  }

  function persistActiveFile() {
    const payload = { sessions: {} };
    for (const [sessionId, entry] of activeSessions) {
      payload.sessions[sessionId] = {
        baseline: cloneSelection(entry.baseline),
        applied: entry.applied === null ? null : entry.applied,
        at: entry.at || isoNow(),
      };
    }
    return atomicWriteJson(files.active, payload);
  }

  function recordActive(session) {
    if (!session || !session.lastApplied || !session.baseline) return;
    if (sameSelection(session.lastApplied, session.baseline)) { removeActive(session.id); return; }
    const effort = typeof session.lastApplied.reasoningEffort === 'string' ? session.lastApplied.reasoningEffort : null;
    if (!effort) { removeActive(session.id); return; }
    activeSessions.set(session.id, {
      baseline: cloneSelection(session.baseline),
      applied: effort,
      at: isoNow(),
    });
    persistActiveFile();
  }

  function removeActive(sessionId) {
    if (activeSessions.delete(sessionId)) persistActiveFile();
  }

  function writeStateFile(payload) {
    const body = {
      mode: payload.mode,
      applied: payload.applied === undefined ? null : payload.applied,
      reason: payload.reason,
    };
    if (payload.mappedFrom !== undefined) body.mappedFrom = payload.mappedFrom;
    body.at = payload.at;
    body.sessionId = payload.sessionId;
    atomicWriteJson(files.state, body);
  }

  function getSession(sessionId) {
    let session = sessions.get(sessionId);
    if (!session) {
      session = {
        id: sessionId,
        agent: null,
        baseline: null,
        lastApplied: null,
        currentSelection: null,
        selecting: null,
        ptcOursOuter: new Set(),
        state: createEngineState(),
        currentPromptTokens: 0,
        promptFloor: null,
        lastSignal: null,
        lastTaintCount: 0,
        signalsStale: false,
        seenOrigins: new Set(),
        lastDecision: null,
        initialized: false,
        lastUsedAt: 0,
      };
      sessions.set(sessionId, session);
    }
    return session;
  }

  function resetTransient(session) {
    const st = session.state && typeof session.state === 'object' ? session.state : createEngineState();
    session.state = {
      ...st,
      lane: null,
      elevatedRemaining: 0,
      steadyStreak: 0,
      lastApplied: undefined,
    };
  }

  function clearForUserChange(session) {
    const st = session.state && typeof session.state === 'object' ? session.state : createEngineState();
    session.state = {
      ...st,
      lane: null,
      elevatedRemaining: 0,
      steadyStreak: 0,
      lastApplied: undefined,
      laneLastPromptTokens: {},
    };
    session.lastApplied = null;
    // 用户/其它插件改模型或档位后前缀已变：清空 prompt floor，等下一次 usage 重新铺底。
    session.promptFloor = null;
    removeActive(session.id);
  }

  function safeCurrent(agent) {
    try {
      const model = agent && agent.model;
      if (!model || typeof model.current !== 'function') return null;
      return cloneSelection(model.current());
    } catch { return null; }
  }

  /** 会话基线路由在 resolveModelInfo 缓存里的默认档（无缓存/失败 = undefined）。 */
  function defaultEffortForSession(session) {
    const baseline = session && session.baseline;
    if (!baseline) return undefined;
    const entry = modelCache.get(modelCacheKey(baseline.provider, baseline.model));
    if (entry && !entry.failed && typeof entry.defaultEffort === 'string' && entry.defaultEffort) return entry.defaultEffort;
    return undefined;
  }

  /**
   * 把会话选择切到 target（语义去重）：
   * - current 与 target 的 provider/model 相同且有效档位一致 → 不写 select，返回 'noop'（不改跟踪）；
   * - 否则真的写入，只在写入时更新 lastApplied/currentSelection/selecting，返回 'written'；
   * - select 不可用或抛错返回 'failed'（异常吞掉并回滚跟踪）。
   */
  function applySelectionToSession(session, target, options) {
    const agent = session && session.agent;
    if (!agent || !agent.model || typeof agent.model.select !== 'function') return 'failed';
    const normalizedTarget = cloneSelection(target);
    if (!normalizedTarget) return 'failed';
    const opts = options && typeof options === 'object' ? options : {};
    const current = safeCurrent(agent);
    const defaultEffort = opts.defaultEffort !== undefined ? opts.defaultEffort : defaultEffortForSession(session);
    const isBaseline = typeof opts.isBaseline === 'boolean'
      ? opts.isBaseline
      : !!(session.baseline && sameSelection(normalizedTarget, session.baseline));
    if (current && semanticallySameSelection(current, normalizedTarget, defaultEffort)) {
      // 未写入：保持 current/expected 与 lastApplied 原样（零残留、避免抖动日志）。
      debugLog({ ev: 'select_noop', sessionId: session.id, current, target: normalizedTarget, defaultEffort, isBaseline });
      return 'noop';
    }
    const previous = { lastApplied: session.lastApplied, currentSelection: session.currentSelection };
    session.currentSelection = cloneSelection(normalizedTarget);
    session.lastApplied = isBaseline ? null : cloneSelection(normalizedTarget);
    session.selecting = cloneSelection(normalizedTarget);
    try {
      agent.model.select(cloneSelection(normalizedTarget));
      debugLog({ ev: 'select_written', sessionId: session.id, previous: current, target: normalizedTarget, defaultEffort, isBaseline });
      return 'written';
    } catch (error) {
      logWarn('切换思考强度失败：', error);
      debugLog({ ev: 'select_failed', sessionId: session.id, error: error instanceof Error ? error.message : String(error), target: normalizedTarget });
      session.lastApplied = previous.lastApplied;
      session.currentSelection = previous.currentSelection;
      return 'failed';
    } finally {
      session.selecting = null;
    }
  }

  /**
   * 延迟重试还原：session/event 回调内同步 append model/selection 会被 DSH 的 session.append 重入校验拒绝（select 抛错导致还原失败）。
   * 因此同步还原失败时，延后到事件派发结束后（下一个宏任务）再试一次；同一会话合并为一次，dispose 后不再执行。
   */
  function retryRestore(session, reason) {
    if (!session || session.pendingRestore) return;
    session.pendingRestore = true;
    const timer = setTimeout(() => {
      session.pendingRestore = false;
      if (disposed) return;
      try {
        const live = sessions.get(session.id) || session;
        if (!live.baseline) { resetTransient(live); return; }
        const outcome = applySelectionToSession(live, live.baseline, { isBaseline: true });
        debugLog({ ev: 'restore_retry', sessionId: live.id, reason, outcome });
        if (outcome === 'noop') live.lastApplied = null;
        if (outcome !== 'failed') { resetTransient(live); removeActive(live.id); }
      } catch (error) { logWarn('延迟还原思考强度失败：', error); }
    }, 0);
    if (timer && typeof timer.unref === 'function') timer.unref();
    session.pendingRestoreTimer = timer;
  }

  /** 还原宿主基线：select(baseline)（若当前不是基线）+ 清 lane/streak/elevatedRemaining，保留 token 记录。 */
  function restoreSessionToBaseline(session, reason) {
    if (!session) return;
    const baseline = session.baseline;
    if (!baseline) {
      resetTransient(session);
      return;
    }
    let restored = true;
    const agent = session.agent;
    debugLog({ ev: 'restore', sessionId: session.id, reason, baseline, hasAgent: !!agent, hasModelSelect: !!(agent && agent.model && typeof agent.model.select === 'function'), current: agent ? safeCurrent(agent) : null });
    if (agent && agent.model && typeof agent.model.select === 'function') {
      // 还原宿主基线：有效档位已等于基线时不再写 select（基线无显式 effort 时保持无字段原形）。
      const outcome = applySelectionToSession(session, baseline, { isBaseline: true });
      debugLog({ ev: 'restore_outcome', sessionId: session.id, reason, outcome });
      if (outcome === 'failed') {
        restored = false;
        // 事件派发期间重入 append 会被 DSH 拒绝：延后重试一次。
        retryRestore(session, reason);
      } else if (outcome === 'noop') {
        session.lastApplied = null;
      }
    } else {
      session.lastApplied = null;
    }
    resetTransient(session);
    if (restored) removeActive(session.id);
    debugLog({ ev: 'restore_done', sessionId: session.id, reason, restored });
  }

  function restoreAllActive(reason) {
    for (const session of sessions.values()) {
      try {
        if (!session.baseline) { resetTransient(session); continue; }
        restoreSessionToBaseline(session, reason);
      } catch (error) { logWarn('还原会话思考强度失败：', error); }
    }
  }

  function crashRecover(session, agent, current) {
    const entry = activeSessions.get(session.id);
    if (!entry) return null;
    activeSessions.delete(session.id);
    persistActiveFile();
    const baseline = cloneSelection(entry.baseline);
    const appliedEffort = typeof entry.applied === 'string' && entry.applied ? entry.applied : null;
    if (!baseline || !appliedEffort) return null;
    if (sameSelection({ provider: baseline.provider, model: baseline.model, reasoningEffort: appliedEffort }, baseline)) return null;
    const appliedSelection = { provider: baseline.provider, model: baseline.model, reasoningEffort: appliedEffort };
    if (!sameSelection(current, appliedSelection)) return null;
    session.baseline = baseline;
    session.lastApplied = null;
    session.currentSelection = cloneSelection(baseline);
    session.selecting = baseline;
    try { agent.model.select(cloneSelection(baseline)); }
    catch (error) { logWarn('崩溃恢复还原基线失败：', error); }
    finally { session.selecting = null; }
    return baseline;
  }

  // --- 信号与触发器 ---------------------------------------------------------

  function readSignalsFor(shortName, session) {
    const raw = readJsonFile(files.signals);
    const at = now();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const toolMatches = typeof raw.tool === 'string' && raw.tool === shortName;
      const rawAt = finiteNumber(raw.at) ? raw.at : (typeof raw.at === 'string' ? Date.parse(raw.at) : NaN);
      const age = Number.isFinite(rawAt) ? at - rawAt : Infinity;
      if (toolMatches && age >= -SIGNAL_FUTURE_MS && age <= SIGNAL_FRESH_MS) {
        session.lastSignal = { ...raw };
        session.signalsStale = false;
        return { signal: raw, stale: false };
      }
    }
    if (session.lastSignal) {
      session.signalsStale = true;
      return { signal: session.lastSignal, stale: true };
    }
    session.signalsStale = true;
    return { signal: null, stale: true };
  }

  function desktopModeNow() {
    try {
      if (typeof opts.getDesktopMode === 'function') {
        const value = opts.getDesktopMode();
        if (typeof value === 'string' && DESKTOP_MODES.has(value)) return value;
        if (typeof value === 'string') return 'background';
      }
    } catch { /* 读不到就当 background */ }
    const raw = readJsonFile(files.desktopMode);
    const mode = raw && typeof raw === 'object' ? raw.desktopMode : undefined;
    return typeof mode === 'string' && DESKTOP_MODES.has(mode) ? mode : 'background';
  }

  function steadyMechanicalOf(session, shortName, args, signal, pixelGuess, success) {
    if (!success) return false;
    if (MECHANICAL_TOOLS.has(shortName)) return true;
    if (shortName === 'page_open') {
      const origin = originFromArgs(args);
      if (!origin) return false;
      const seen = session.seenOrigins.has(origin);
      session.seenOrigins.add(origin);
      return seen;
    }
    if (shortName === 'desktop') {
      if (pixelGuess) return false;
      if (signal && signal.anchorMiss === true) return false;
      const action = String(args && args.action ? args.action : '');
      if (!DESKTOP_MECHANICAL_ACTIONS.has(action)) return false;
      return hasAnchorArg(args);
    }
    return false;
  }

  // --- 事件处理 -------------------------------------------------------------

  /** 登记“某个 PTC 外层调用里有我方工具”，外层 run_code 完成时据此保留本次决策而不按非电脑工具还原。 */
  function markPtcOursOuter(exec) {
    const sessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : undefined;
    if (!sessionId) return;
    const outerId = outerCallIdOf(exec);
    if (!outerId) return;
    const session = getSession(sessionId);
    const markers = session.ptcOursOuter instanceof Set ? session.ptcOursOuter : (session.ptcOursOuter = new Set());
    if (markers.has(outerId)) return;
    markers.add(outerId);
    // 限制大小：超过上限丢弃最旧的标记（正常外层完成会删除，这里只兜底异常残留）。
    while (markers.size > MAX_PTC_OUTER_MARKERS) {
      const oldest = markers.values().next().value;
      if (oldest === undefined) break;
      markers.delete(oldest);
    }
  }

  async function onToolsExecute(exec, next) {
    const name = exec && typeof exec.name === 'string' ? exec.name : '';
    if (!isOursTool(name)) {
      // PTC 内层非我方工具（bash/read 等）：直接放行，不还原、不动状态（不能撤销内层刚设置的覆盖）。
      if (isInnerPtcCall(exec)) return next();
      try {
        return await next();
      } finally {
        // 顶层非我方工具：等 next() 跑完再判断——外层 run_code 内可能包含我方工具，需等内层登记标记。
        try {
          const sessionId = exec && exec.agent && exec.agent.session ? exec.agent.session.id : undefined;
          const session = sessionId ? sessions.get(sessionId) : undefined;
          if (session) {
            const callId = exec && exec.callId !== undefined && exec.callId !== null ? String(exec.callId) : '';
            const markers = session.ptcOursOuter;
            if (callId && markers && typeof markers.has === 'function' && markers.has(callId)) {
              // 外层 run_code 含我方工具：保留决策，只删标记。
              markers.delete(callId);
            } else {
              restoreSessionToBaseline(session, 'non_computer_tool');
            }
          }
        } catch (error) { logWarn('非电脑工具还原基线失败：', error); }
      }
    }
    const result = await next();
    try {
      debugLog({ ev: 'tools', name, inner: isInnerPtcCall(exec), callId: exec && exec.callId });
      if (isInnerPtcCall(exec)) markPtcOursOuter(exec);
      await decideAfterTool(exec, name, result);
    } catch (error) {
      logWarn('思考强度决策失败：', error);
    }
    return result;
  }

  async function decideAfterTool(exec, name, result) {
    const agent = exec && exec.agent;
    const sessionId = agent && agent.session ? agent.session.id : undefined;
    if (!agent || !sessionId) return;
    const model = agent.model;
    if (!model || typeof model.current !== 'function' || typeof model.select !== 'function') return;
    const currentRaw = safeCurrent(agent);
    if (!currentRaw) return;

    const session = getSession(sessionId);
    session.agent = agent;
    session.lastUsedAt = now();
    lastActiveSessionId = sessionId;
    let current = currentRaw;

    if (!session.initialized) {
      session.initialized = true;
      let recovered = null;
      if (activeSessions.has(sessionId)) recovered = crashRecover(session, agent, current);
      if (recovered) {
        session.baseline = recovered;
        session.currentSelection = cloneSelection(recovered);
        session.lastApplied = null;
        current = safeCurrent(agent) || cloneSelection(recovered);
      } else {
        session.baseline = cloneSelection(current);
        session.currentSelection = cloneSelection(current);
        session.lastApplied = null;
      }
    } else {
      // 用户手动改档检测：与“上次写入值 / 基线”按有效档位比较（显式默认档与缺省默认档视为同一档）。
      const userChangeDefaultEffort = defaultEffortForSession(session);
      const sameAsOverride = session.lastApplied && semanticallySameSelection(current, session.lastApplied, userChangeDefaultEffort);
      const sameAsBaseline = session.baseline && semanticallySameSelection(current, session.baseline, userChangeDefaultEffort);
      if (!sameAsOverride && !sameAsBaseline) {
        // 用户 / 其它插件改了模型或档位：更新基线并清状态与 token 记录。
        session.baseline = cloneSelection(current);
        session.currentSelection = cloneSelection(current);
        clearForUserChange(session);
      } else {
        session.currentSelection = cloneSelection(current);
        if (sameAsBaseline && session.lastApplied) session.lastApplied = null;
      }
    }

    if (!hasEngine()) return;
    const baseline = session.baseline;
    if (!baseline) return;

    const entry = await readModelInfo(baseline.provider, baseline.model, false);
    const modelEfforts = {
      provider: baseline.provider,
      model: baseline.model,
      efforts: entry && !entry.failed && Array.isArray(entry.efforts) ? entry.efforts : [],
      ...(entry && !entry.failed && entry.defaultEffort ? { defaultEffort: entry.defaultEffort } : {}),
    };

    let effective = [];
    let roles = { fastEffort: currentConfig.fastEffort ?? null, elevatedEffort: currentConfig.elevatedEffort ?? null };
    try { effective = engine.effectiveEfforts(currentConfig, modelEfforts) || []; } catch (error) { logWarn('计算有效档位池失败：', error); return; }
    try { roles = engine.reconcileRoles(currentConfig, effective) || roles; } catch (error) { logWarn('校正档位角色失败：', error); return; }

    const args = parseArgs(exec.arguments);
    const shortName = shortToolName(name);
    const text = resultTextOf(result);
    const failed = isErrorResult(result, text);
    const { signal, stale } = readSignalsFor(shortName, session);
    const mode = desktopModeNow();
    const handoffByHook = handoffPending;
    if (handoffPending) handoffPending = false;

    const anchorMissText = /anchor-miss|DESKTOP_ANCHOR_MISS/i.test(text);
    const action = String(args && args.action ? args.action : '');
    const pixelByArgs = shortName === 'desktop' && PIXEL_ACTIONS.has(action) && !hasAnchorArg(args);
    const pixelGuess = pixelByArgs || anchorMissText || (signal && signal.anchorMiss === true);
    const handoffTrigger = handoffByHook || (signal && signal.handoffResumed === true);
    const outwardText = /outward\s*[:：=]\s*true/i.test(text) || text.includes('【外部提交】');
    // 污点去粘性：优先按子进程 taintCount 增量判定（只对新污点事件升档）；旧信号无 taintCount 时回退 tainted 布尔（兼容粘性）。
    // 信号过期/不匹配（stale）时一律不重复触发 tainted_session。
    let taintedHit = false;
    if (signal && !stale) {
      if (typeof signal.taintCount === 'number') {
        const lastTaintCount = finiteNumber(session.lastTaintCount) ? session.lastTaintCount : 0;
        taintedHit = signal.taintCount > lastTaintCount;
      } else {
        taintedHit = signal.tainted === true;
      }
    }
    const hitMap = {
      l3_foreground: mode === 'foreground',
      procedure_repair: shortName === 'procedure_save' || text.includes('【修复现场包】') || !!(signal && signal.repair === true),
      last_step_failed: failed,
      stagnant_screen: !!(signal && finiteNumber(signal.consecutiveNoChange) && signal.consecutiveNoChange >= 2),
      outward_action: !!(signal && signal.outward === true) || outwardText,
      tainted_session: taintedHit,
      handoff_resume: handoffTrigger,
      pixel_guess: pixelGuess,
    };
    const triggerHits = ALL_TRIGGER_IDS.filter((id) => hitMap[id]);
    const steadyMechanical = steadyMechanicalOf(session, shortName, args, signal, pixelGuess, !failed);

    const stepCtx = {
      effectiveEfforts: effective,
      fastEffort: roles.fastEffort !== undefined ? roles.fastEffort : null,
      elevatedEffort: roles.elevatedEffort !== undefined ? roles.elevatedEffort : null,
      triggers: currentConfig.triggers,
      triggerHits,
      steadyMechanical,
      currentPromptTokens: finiteNumber(session.currentPromptTokens) ? session.currentPromptTokens : 0,
      modelEfforts,
      baselineEffort: baseline.reasoningEffort,
      lastApplied: session.state && typeof session.state.lastApplied === 'string' ? session.state.lastApplied : undefined,
    };

    let decision;
    try {
      decision = engine.decideEffort(stepCtx, engineStateOf(session), currentConfig);
    } catch (error) {
      logWarn('思考强度状态机异常：', error);
      return;
    }
    if (!decision || typeof decision !== 'object' || typeof decision.lane !== 'string') return;

    const at = isoNow();
    const lastDecision = {
      lane: decision.lane,
      effort: decision.effort === undefined ? null : decision.effort,
      reason: decision.reason,
      at,
    };
    if (decision.mappedFrom !== undefined) lastDecision.mappedFrom = decision.mappedFrom;

    const isFollowHost = decision.lane === 'follow-host' || decision.effort === null || decision.effort === undefined;
    const target = isFollowHost ? baseline : { provider: baseline.provider, model: baseline.model, reasoningEffort: decision.effort };
    // 语义去重：有效档位已一致时不写 select；跟随宿主时按基线原形（无显式 effort 时不带字段）还原。
    const outcome = applySelectionToSession(session, target, { defaultEffort: modelEfforts.defaultEffort });
    if (outcome !== 'failed') {
      if (!sameSelection(target, baseline)) recordActive(session);
      else removeActive(session.id);
    }

    const nextState = decision.nextState && typeof decision.nextState === 'object' ? decision.nextState : {};
    session.state = {
      ...nextState,
      lastApplied: decision.effort === undefined ? undefined : decision.effort,
      lastDecision,
      currentPromptTokens: finiteNumber(session.currentPromptTokens) ? session.currentPromptTokens : 0,
      signalsStale: stale,
    };
    session.lastDecision = lastDecision;
    hostLastDecision = lastDecision;
    writeStateFile({
      mode: decision.lane,
      applied: decision.effort === undefined ? null : decision.effort,
      reason: decision.reason,
      mappedFrom: decision.mappedFrom,
      at,
      sessionId: session.id,
    });
    // 本轮用该新鲜信号做完决策后，记录已消费的污点事件数（只增不减，避免旧信号重复升档）。
    if (signal && !stale && typeof signal.taintCount === 'number' && finiteNumber(signal.taintCount)) {
      const lastTaintCount = finiteNumber(session.lastTaintCount) ? session.lastTaintCount : 0;
      session.lastTaintCount = Math.max(lastTaintCount, signal.taintCount);
    }
  }

  async function onModelsUpdated() {
    try {
      modelCache.clear();
      const targets = [];
      const seen = new Set();
      for (const session of sessions.values()) {
        if (!session.baseline) continue;
        const key = modelCacheKey(session.baseline.provider, session.baseline.model);
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push({ provider: session.baseline.provider, model: session.baseline.model });
      }
      for (const target of targets) {
        try { await readModelInfo(target.provider, target.model, true); } catch { /* 单个路由解析失败不影响其它 */ }
      }
      for (const session of sessions.values()) {
        if (!session.baseline) continue;
        const entry = modelCache.get(modelCacheKey(session.baseline.provider, session.baseline.model));
        const hasEfforts = !!(entry && !entry.failed && Array.isArray(entry.efforts) && entry.efforts.length > 0);
        if (hasEfforts) continue;
        const agent = session.agent;
        const current = agent ? safeCurrent(agent) : null;
        if (agent && current && !sameSelection(current, session.baseline)) {
          restoreSessionToBaseline(session, 'models_updated');
        }
      }
    } catch (error) { logWarn('处理模型列表更新失败：', error); }
  }

  function onSessionEvent(session, event) {
    try {
      if (!session || typeof session.id !== 'string' || !event || typeof event !== 'object') return;
      const sessionId = session.id;
      const type = event.type;
      debugLog({ ev: 'session', sessionId, type });
      if (type === 'turn/end') {
        handoffPending = false;
        const state = sessions.get(sessionId);
        debugLog({ ev: 'turn_end', sessionId, hasState: !!state, hasBaseline: !!(state && state.baseline), hasAgent: !!(state && state.agent), current: state && state.agent ? safeCurrent(state.agent) : null });
        if (!state) return;
        if (state.baseline) restoreSessionToBaseline(state, 'turn_end');
        else resetTransient(state);
        return;
      }
      if (type === 'user/message') {
        const state = sessions.get(sessionId);
        if (!state) return;
        if (state.baseline) restoreSessionToBaseline(state, 'user_message');
        else resetTransient(state);
        return;
      }
      if (type === 'model/selection') {
        const state = sessions.get(sessionId);
        if (!state) return;
        const data = event.data && typeof event.data === 'object' ? event.data : {};
        const next = cloneSelection(data);
        if (!next) return;
        if (state.selecting && sameSelection(state.selecting, next)) {
          state.currentSelection = cloneSelection(next);
          return;
        }
        if (state.lastApplied && sameSelection(state.lastApplied, next)) {
          state.currentSelection = cloneSelection(next);
          return;
        }
        if (state.currentSelection && sameSelection(state.currentSelection, next)) return;
        if (state.baseline && sameSelection(state.baseline, next)) {
          // 用户手动选回宿主基线：清覆盖与运行状态。
          state.baseline = cloneSelection(next);
          state.currentSelection = cloneSelection(next);
          clearForUserChange(state);
          return;
        }
        // 用户 / 其它插件手动改档：更新基线并清状态与 token 记录。
        state.baseline = cloneSelection(next);
        state.currentSelection = cloneSelection(next);
        clearForUserChange(state);
        return;
      }
      if (type === 'assistant/message') {
        const data = event.data && typeof event.data === 'object' ? event.data : {};
        const usage = data.usage && typeof data.usage === 'object' ? data.usage : null;
        if (!usage) return;
        const hasAny = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens'].some((key) => finiteNumber(usage[key]));
        if (!hasAny) return;
        const promptTokens = (finiteNumber(usage.inputTokens) ? usage.inputTokens : 0)
          + (finiteNumber(usage.cacheReadTokens) ? usage.cacheReadTokens : 0)
          + (finiteNumber(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0);
        const state = getSession(sessionId);
        const st = state.state && typeof state.state === 'object' ? state.state : createEngineState();
        const currentLane = st.lane === 'fast' || st.lane === 'single' ? 'fast' : (st.lane === 'elevated' ? 'elevated' : 'baseline');
        const tokens = { ...(st.laneLastPromptTokens && typeof st.laneLastPromptTokens === 'object' ? st.laneLastPromptTokens : {}) };
        // 会话首次观测到有限正数 promptTokens：当作起始基线（prompt floor），给缺失的
        // fast/elevated/baseline 键铺底（已有值不覆盖）；之后仍把当前车道写为本次 promptTokens。
        // 这样从未用过快档时 otherLaneDelta = 当前 prompt 总量 - promptFloor = 插件观察后的增量，
        // 静态前缀（系统提示 + 工具定义）视作跨车道已同步，首个降档不再被总量永久阻挡；
        // 决策引擎 decideEffort 只读 laneLastPromptTokens['fast']，无需改动。
        if (state.promptFloor === null && finiteNumber(promptTokens) && promptTokens > 0) {
          state.promptFloor = promptTokens;
          for (const key of ['fast', 'elevated', 'baseline']) {
            if (!(key in tokens)) tokens[key] = promptTokens;
          }
        }
        tokens[currentLane] = promptTokens;
        state.currentPromptTokens = promptTokens;
        state.state = { ...st, laneLastPromptTokens: tokens, currentPromptTokens: promptTokens };
        return;
      }
    } catch (error) { logWarn('处理会话事件失败：', error); }
  }

  // --- 订阅生命周期 ---------------------------------------------------------

  function addListener(name, handler, eventOptions) {
    try {
      const disposer = eventOptions ? ctxObj.on(name, handler, eventOptions) : ctxObj.on(name, handler);
      if (typeof disposer === 'function') listeners.push(disposer);
      else if (disposer && typeof disposer.dispose === 'function') listeners.push(() => disposer.dispose());
      else listeners.push(() => { try { if (typeof ctxObj.off === 'function') ctxObj.off(name, handler); } catch { /* ignore */ } });
    } catch (error) {
      logWarn('订阅 ' + name + ' 失败：', error);
    }
  }

  function removeListeners() {
    const list = listeners;
    listeners = [];
    for (const disposer of list) {
      try { if (typeof disposer === 'function') disposer(); } catch { /* 忽略卸载失败 */ }
    }
  }

  function subscribe() {
    if (subscribed || disposed) return;
    if (typeof ctxObj.on !== 'function') return;
    subscribed = true;
    addListener('tools/execute', onToolsExecute, { global: true });
    addListener('session/event', onSessionEvent, { global: true });
    addListener('llm/models-updated', onModelsUpdated);
    addListener('dispose', handleDispose);
  }

  function unsubscribe() {
    if (!subscribed) return;
    subscribed = false;
    removeListeners();
    try { restoreAllActive('config_disabled'); } catch (error) { logWarn('停用思考强度还原失败：', error); }
  }

  function refreshSubscription() {
    if (disposed) return;
    const want = hasEngine()
      && typeof ctxObj.on === 'function'
      && Array.isArray(currentConfig.allowedEfforts)
      && currentConfig.allowedEfforts.length > 0
      && currentConfig.autoSwitch !== false;
    if (want && !subscribed) subscribe();
    else if (!want && subscribed) unsubscribe();
  }

  function handleDispose() {
    dispose();
  }

  function dispose() {
    if (disposed) return;
    for (const session of sessions.values()) {
      try { if (session.pendingRestoreTimer) clearTimeout(session.pendingRestoreTimer); } catch { /* ignore */ }
      session.pendingRestore = false;
    }
    try { restoreAllActive('dispose'); } catch (error) { logWarn('卸载还原失败：', error); }
    try {
      if (activeSessions.size > 0) {
        activeSessions.clear();
        persistActiveFile();
      }
    } catch { /* ignore */ }
    try { removeListeners(); } catch { /* ignore */ }
    subscribed = false;
    disposed = true;
  }

  function afterEngineChange() {
    if (disposed) return;
    loadConfig(true);
    try { if (typeof opts.onEngineLoaded === 'function') opts.onEngineLoaded(engine || null); } catch { /* ignore */ }
    refreshSubscription();
  }

  // --- 对外方法 -------------------------------------------------------------

  function config() {
    return cloneConfig(currentConfig);
  }

  function setConfig(next) {
    try {
      let input = next;
      if (input && typeof input === 'object' && input.thinkingEffort && typeof input.thinkingEffort === 'object' && !Array.isArray(input.thinkingEffort)) input = input.thinkingEffort;
      if (hasEngine()) {
        let updated = null;
        try {
          if (typeof engine.normalizeThinkingConfig === 'function') {
            const checked = engine.normalizeThinkingConfig(input);
            if (checked && checked.ok === true) updated = checked.value;
          }
        } catch (error) { logWarn('校验思考强度配置失败：', error); }
        if (!updated && typeof engine.parseThinkingConfig === 'function') {
          try {
            const parsed = engine.parseThinkingConfig({ thinkingEffort: input && typeof input === 'object' ? input : {} }, env);
            if (parsed && typeof parsed === 'object') updated = parsed;
          } catch (error) { logWarn('解析思考强度配置失败：', error); }
        }
        if (updated) currentConfig = cloneConfig(updated);
      } else {
        currentConfig = fallbackConfigFrom(input);
      }
      configLoaded = true;
      refreshSubscription();
    } catch (error) { logWarn('更新思考强度配置失败：', error); }
    return config();
  }

  function refreshConfig() {
    try {
      if (hasEngine()) loadConfig(true);
      refreshSubscription();
    } catch (error) { logWarn('刷新思考强度配置失败：', error); }
    return config();
  }

  function notifyHandoffContinue() {
    handoffPending = true;
    return true;
  }

  function activeRouteInfo() {
    let session = lastActiveSessionId ? sessions.get(lastActiveSessionId) : null;
    if (!session || !session.baseline) {
      let latest = null;
      for (const candidate of sessions.values()) {
        if (!candidate.baseline) continue;
        if (!latest || (candidate.lastUsedAt || 0) >= (latest.lastUsedAt || 0)) latest = candidate;
      }
      session = latest;
    }
    if (!session || !session.baseline) return null;
    const route = { provider: session.baseline.provider, model: session.baseline.model };
    const entry = modelCache.get(modelCacheKey(route.provider, route.model)) || null;
    const current = session.currentSelection && typeof session.currentSelection.reasoningEffort === 'string' && session.currentSelection.reasoningEffort
      ? session.currentSelection.reasoningEffort
      : undefined;
    return { provider: route.provider, model: route.model, entry, currentEffort: current };
  }

  function status() {
    const cfg = cloneConfig(currentConfig);
    const engineOk = hasEngine();
    const canSubscribe = typeof ctxObj.on === 'function';
    const resolver = modelResolver();
    const llmAvailable = typeof resolver === 'function';
    const route = activeRouteInfo();
    let modelEntry = route ? route.entry : null;
    const modelEfforts = route && modelEntry && !modelEntry.failed
      ? { provider: route.provider, model: route.model, efforts: modelEntry.efforts, ...(modelEntry.defaultEffort ? { defaultEffort: modelEntry.defaultEffort } : {}) }
      : { provider: route ? route.provider : '', model: route ? route.model : '', efforts: [] };
    let effective = [];
    let roles = { fastEffort: cfg.fastEffort, elevatedEffort: cfg.elevatedEffort };
    let lane = cfg.allowedEfforts.length > 0 ? 'unsupported' : 'follow-host';
    if (engineOk) {
      try { effective = engine.effectiveEfforts(cfg, modelEfforts) || []; } catch (error) { effective = []; }
      try { roles = engine.reconcileRoles(cfg, effective) || roles; } catch { /* 保留配置值 */ }
      try {
        const advice = engine.laneAdvice(cfg, effective, modelEfforts);
        if (advice && typeof advice.kind === 'string') lane = advice.kind;
      } catch { /* 保留兜底 */ }
    }
    let activeModel = null;
    if (route && modelEntry && !modelEntry.failed) {
      activeModel = { provider: route.provider, model: route.model, efforts: modelEntry.efforts.map((item) => ({ ...item })) };
      if (modelEntry.defaultEffort !== undefined) activeModel.defaultEffort = modelEntry.defaultEffort;
      if (route.currentEffort !== undefined) activeModel.currentEffort = route.currentEffort;
    }
    const activeModelSupportsEffort = activeModel ? activeModel.efforts.length > 0 : null;
    const hostSupported = Boolean(engineOk && canSubscribe && llmAvailable);
    let fallbackReason = null;
    if (!engineOk) fallbackReason = 'plugin_lib_missing';
    else if (!cfg.allowedEfforts || cfg.allowedEfforts.length === 0) fallbackReason = 'follow_host';
    else if (cfg.autoSwitch === false) fallbackReason = 'auto_switch_off';
    else if (!canSubscribe) fallbackReason = 'host_no_agent_model';
    else if (!llmAvailable) fallbackReason = 'host_no_llm_service';
    else if (!route) fallbackReason = 'host_no_agent_model';
    else if (!modelEntry) fallbackReason = 'model_no_reasoning_metadata';
    else if (modelEntry.failed) fallbackReason = modelEntry.noService ? 'host_no_llm_service' : 'model_no_reasoning_metadata';
    else if (modelEntry.efforts.length === 0) fallbackReason = 'model_no_reasoning_metadata';
    else if (effective.length === 0) fallbackReason = 'no_effective_efforts';
    return {
      allowedEfforts: [...cfg.allowedEfforts],
      effectiveEfforts: [...effective],
      allowUnsupportedEfforts: cfg.allowUnsupportedEfforts === true,
      autoSwitch: cfg.autoSwitch !== false,
      fastEffort: roles.fastEffort === undefined ? null : roles.fastEffort,
      elevatedEffort: roles.elevatedEffort === undefined ? null : roles.elevatedEffort,
      hysteresis: {
        downshiftAfterSteadySteps: cfg.downshiftAfterSteadySteps,
        upshiftCooldownSteps: cfg.upshiftCooldownSteps,
        maxOtherLaneDeltaTokens: cfg.maxOtherLaneDeltaTokens,
      },
      triggers: { ...cfg.triggers },
      lane,
      hostSupported,
      activeModelSupportsEffort,
      fallbackReason,
      activeModel,
      lastDecision: hostLastDecision ? { ...hostLastDecision } : null,
      configSource: configSourceNow(),
    };
  }

  /** 调试/测试用：返回某会话当前运行状态快照（不属于 /plugin-status 契约）。 */
  function debugSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) return null;
    const st = session.state && typeof session.state === 'object' ? session.state : {};
    return {
      baseline: session.baseline ? cloneSelection(session.baseline) : null,
      lastApplied: session.lastApplied ? cloneSelection(session.lastApplied) : null,
      lane: st.lane === 'elevated' || st.lane === 'fast' || st.lane === 'single' ? st.lane : null,
      elevatedRemaining: finiteNumber(st.elevatedRemaining) ? st.elevatedRemaining : 0,
      steadyStreak: finiteNumber(st.steadyStreak) ? st.steadyStreak : 0,
      laneLastPromptTokens: { ...(st.laneLastPromptTokens && typeof st.laneLastPromptTokens === 'object' ? st.laneLastPromptTokens : {}) },
      currentPromptTokens: finiteNumber(session.currentPromptTokens) ? session.currentPromptTokens : 0,
      promptFloor: finiteNumber(session.promptFloor) ? session.promptFloor : null,
      lastTaintCount: finiteNumber(session.lastTaintCount) ? session.lastTaintCount : 0,
      signalsStale: st.signalsStale === true,
      lastDecision: session.lastDecision ? { ...session.lastDecision } : null,
      seenOrigins: session.seenOrigins ? Array.from(session.seenOrigins) : [],
    };
  }

  // --- 初始化 ---------------------------------------------------------------

  loadActiveFile();

  if (Object.prototype.hasOwnProperty.call(opts, 'engine')) {
    engine = opts.engine || null;
    engineSettled = true;
    if (engine) loadConfig(true);
    try { if (typeof opts.onEngineLoaded === 'function') opts.onEngineLoaded(engine || null); } catch { /* ignore */ }
    refreshSubscription();
    readyResolve(engine);
  } else {
    let target = '';
    try { target = new URL('../../lib/core/thinking-effort.js', import.meta.url).href; } catch { target = ''; }
    if (!target) {
      engine = null;
      engineSettled = true;
      try { if (typeof opts.onEngineLoaded === 'function') opts.onEngineLoaded(null); } catch { /* ignore */ }
      readyResolve(null);
    } else {
      import(target)
        .then((mod) => {
          if (disposed) { readyResolve(null); return; }
          engine = mod || null;
          engineSettled = true;
          afterEngineChange();
          readyResolve(engine);
        })
        .catch(() => {
          if (disposed) { readyResolve(null); return; }
          engine = null;
          engineSettled = true;
          afterEngineChange();
          readyResolve(null);
        });
    }
  }

  return {
    status,
    config,
    setConfig,
    refreshConfig,
    dispose,
    notifyHandoffContinue,
    debugSession,
    ready,
    engine: () => engine,
  };
}
