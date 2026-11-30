/**
 * 思考/步骤浮窗的写侧（从 dsh-computer-use-win 的 mcp/activity.mjs 精简移植，MIT）。
 *
 * evolution-computer-use 是 stdio MCP 服务器，收不到 DSH 的模型流事件，
 * 所以由宿主插件订阅事件，把活动原子写进 ~/.evolution-computer-use/activity.json；
 * evolution 的 src/desktop/overlay.ts 每秒读该文件，转发给浮窗助手画出来。
 *
 * 普通模式下浮窗只在 agent 真的操作电脑时出现：回合开始、纯思考、纯写代码都不认领显示，
 * 只有 tools/execute 命中桌面/网页工具才创建 owner（与上游一致）。
 * 多鼠标任务模式下例外：当前选中且 enabled root 的真实 stream 也能建立/接续唯一主思考 owner，
 * 子 Agent 的 step/text 不进入主思考，只显示在 Companion 行。
 *
 * 精简掉的上游功能：跨会话忙碌锁、AI 摘要、屏幕接管提示。
 * 本文件不用模板字符串：整份内容要能被原样写进磁盘。
 */
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_STEPS = 24, MAX_ACTIONS = 6, OLD_STEP_TEXT = 400, CURRENT_TEXT = 1200, INTENT_TEXT = 300;
export const LINGER_MS = 20000;
// 一次电脑操作中途卡住（等审批、等用户登录）时不能永远霸着浮窗：
// 有在途电脑操作时保框；最后一次电脑操作完成后 30 秒没有新的电脑操作才收起，
// 普通文本和普通工具不续命。
export const IDLE_MS = 30000;

/** evolution 自己的桌面/浏览器工具：这些动作一定值得上浮窗。 */
// inbox_read / desktop_mode 也算：看信箱和切模式都是在操作这台电脑。
const DESKTOP_TOOL = /^(?:(?:mcp__)?(?:evo-cu-local|evolution-computer-use-win|evolution-computer-use)__)?(?:desktop|desktop_mode|page_\w+|computer_use|procedure_\w+|inbox_read)$/;
const PAGE_TOOL = /^(?:.*__)?page_\w+$/;

const LABELS = {
  zh: {
    desktop: { open: '操作用户的电脑', shot: '看屏幕', click: '点击', drag: '拖动', type: '输入文字', press: '按键盘', scroll: '滚动', zoom: '放大看', record: '录屏', review: '看录屏', stop: '停下', default: '操作电脑' },
    page: { open: '打开网页', read: '读网页', click: '点击网页', type: '在网页里输入', press: '按键盘', scroll: '滚动网页', shot: '截网页', eval: '在网页里执行', wait: '等网页', default: '操作网页' },
    computer_use: '看能操作什么', procedure_run: '回放学会的操作', procedure_save: '存下学会的操作', procedure_note: '写操作说明',
    procedure_routines: '跑例行操作', list: '看有哪些操作', inbox_read: '看信箱', desktop_mode: '切换电脑操作模式',
    other: '调用工具',
  },
  en: {
    desktop: { open: 'Using the computer', shot: 'Looking at the screen', click: 'Clicking', drag: 'Dragging', type: 'Typing', press: 'Pressing keys', scroll: 'Scrolling', zoom: 'Zooming in', record: 'Recording', review: 'Reviewing the recording', stop: 'Stopping', default: 'Using the computer' },
    page: { open: 'Opening a page', read: 'Reading the page', click: 'Clicking the page', type: 'Typing on the page', press: 'Pressing keys', scroll: 'Scrolling the page', shot: 'Capturing the page', eval: 'Running page script', wait: 'Waiting for the page', default: 'Using the page' },
    computer_use: 'Checking what can be used', procedure_run: 'Replaying a learned procedure', procedure_save: 'Saving a learned procedure', procedure_note: 'Writing procedure notes',
    procedure_routines: 'Running routines', list: 'Listing procedures', inbox_read: 'Checking the inbox', desktop_mode: 'Switching desktop mode',
    other: 'Calling a tool',
  },
};

const words = (locale) => LABELS[String(locale || '').startsWith('en') ? 'en' : 'zh'];
const clean = (text) => String(text === undefined ? '' : text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
const isHigh = (code) => code >= 0xd800 && code <= 0xdbff;
const isLow = (code) => code >= 0xdc00 && code <= 0xdfff;
// 截断时避开代理对中间：半个 emoji 会让浮窗那边的 JSON 解析失败。
const headText = (text, limit) => {
  const end = Math.min(text.length, limit);
  return text.slice(0, end < text.length && isHigh(text.charCodeAt(end - 1)) && isLow(text.charCodeAt(end)) ? end - 1 : end);
};
const lastText = (text, limit) => {
  const start = Math.max(0, text.length - limit);
  return text.slice(start > 0 && isLow(text.charCodeAt(start)) && isHigh(text.charCodeAt(start - 1)) ? start + 1 : start);
};
const tail = (text, limit) => (text.length > limit ? '…' + lastText(text, limit - 1) : text);

const shortName = (name) => String(name === undefined ? '' : name).replace(/^(?:mcp__)?(?:evo-cu-local|evolution-computer-use-win|evolution-computer-use)__/, '');

/** 工具调用的人话标签：只由工具名和参数形状决定，绝不带上输入的文字、网址、坐标。 */
export function actionLabel(name, args, locale) {
  const dict = words(locale);
  const tool = shortName(name);
  if (tool === 'desktop') return dict.desktop[(args && args.action) || 'default'] || dict.desktop.default;
  if (tool.indexOf('page_') === 0) return dict.page[tool.slice(5)] || dict.page.default;
  if (dict[tool]) return dict[tool];
  return DESKTOP_TOOL.test(name) ? dict.other : '';
}

const ensuredDirs = new Set();
/** 先写临时文件再改名替换：读侧永远只会看到完整 JSON，或上一份完整 JSON。 */
export function atomicJson(file, value) {
  if (!file) return;
  const dir = dirname(file);
  if (!ensuredDirs.has(dir)) { mkdirSync(dir, { recursive: true }); ensuredDirs.add(dir); }
  const temp = file + '.' + process.pid + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(value), 'utf8');
    renameSync(temp, file);
  } catch (error) {
    ensuredDirs.delete(dir);
    try { unlinkSync(temp); } catch { /* 已经没了 */ }
    throw error;
  }
}

const newProgress = (startedAt) => ({
  status: 'waiting', step: 0, action: '', reasoning: '', reply: '', intent: '', steps: [],
  startedAt: startedAt || Date.now(), endedAt: 0,
});

// 每个模型步骤一条：这一步做了哪些动作、DSH 显示了什么文本。
function stepEntry(progress, step) {
  let entry = progress.steps.length ? progress.steps[progress.steps.length - 1] : undefined;
  if (entry && entry.step === step) return entry;
  for (const old of progress.steps) { old.reasoning = tail(old.reasoning, OLD_STEP_TEXT); old.reply = tail(old.reply, OLD_STEP_TEXT); }
  entry = { step: step, actions: [], reasoning: '', reply: '' };
  progress.steps.push(entry);
  if (progress.steps.length > MAX_STEPS) progress.steps.splice(0, progress.steps.length - MAX_STEPS);
  return entry;
}

function addAction(progress, label) {
  const entry = stepEntry(progress, progress.step || 1);
  const action = { label: label, state: 'running' };
  entry.actions.push(action);
  if (entry.actions.length > MAX_ACTIONS) entry.actions.splice(0, entry.actions.length - MAX_ACTIONS);
  progress.action = label;
  return action;
}

/**
 * 订阅 DSH 事件，把活动写进 activity.json。
 * @param {any} ctx 宿主插件上下文
 * @param {string} file activity.json 路径
 * @param {{ getSettings?(): object, getLocale?(): string, getMultiMouse?(): object|null }} options 设置项、界面语言与多鼠标 runtime
 */
export function installActivity(ctx, file, options) {
  const settings0 = options || {};
  const getSettings = settings0.getSettings || (() => ({}));
  const getLocale = settings0.getLocale || (() => 'zh');
  // 多鼠标任务模式（plugin/lib/multi-mouse-runtime.mjs 的进程单例）。拿不到就照旧单窗逻辑。
  const getMultiMouse = settings0.getMultiMouse || (() => null);
  const multiMouse = () => { try { return getMultiMouse() || null; } catch { return null; } };
  const agentsOf = () => {
    try {
      const direct = ctx && ctx.agents;
      if (direct && typeof direct.get === 'function') return direct;
      const viaGet = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : null;
      return viaGet && typeof viaGet.get === 'function' ? viaGet : null;
    } catch { return null; }
  };
  // 宿主登记表里的根；拿不到就是拿不到，绝不退回子会话。
  const hostRootOf = (agent) => {
    try {
      const subs = (ctx && ctx.subagents)
        || (ctx && typeof ctx.get === 'function' ? ctx.get('subagents') : null);
      const root = subs && typeof subs.rootOf === 'function' ? subs.rootOf(agent) : null;
      if (root && root.id) return root;
    } catch { /* 没有 subagents 服务 */ }
    return null;
  };
  // rootOf 不可用或失败时，只沿真实子会话的 header.parentSession 往上找；父会话不存在就保持未知。
  const parentRootOf = (agent) => {
    try {
      const agents = agentsOf();
      if (!agents) return null;
      let current = agent;
      for (let depth = 0; depth < 8; depth += 1) {
        const session = current && current.session;
        const header = session && session.header;
        if (!header || header.origin !== 'subagent') return null;
        const parentId = typeof header.parentSession === 'string' ? header.parentSession : '';
        if (!parentId) return null;
        const parent = agents.get(parentId);
        if (!parent || !parent.id) return null;
        const parentHeader = parent.session && parent.session.header;
        if (!parentHeader || parentHeader.origin !== 'subagent') return parent;
        current = parent;
      }
    } catch { /* 父会话解析失败就保持未知 */ }
    return null;
  };
  const rootIdOf = (agent, session) => {
    const root = hostRootOf(agent) || parentRootOf(agent);
    if (root && root.id) return String(root.id);
    const header = agent && agent.session && agent.session.header;
    if (header && header.origin === 'subagent') return null;
    return session && session.id ? String(session.id) : null;
  };
  // 当前“本任务”的根：必须同时是 runtime 显式选中的 root 且处于 enabled。
  // 只有这种 root 才能作为多鼠标模式下的唯一主思考数据源；其它 root/子 Agent 一律不碰 activity。
  const activeMulti = () => {
    const runtime = multiMouse();
    if (!runtime || typeof runtime.activeRootId !== 'function' || typeof runtime.getMode !== 'function') return null;
    let rootId = null;
    try { rootId = runtime.activeRootId(); } catch { rootId = null; }
    if (!rootId) return null;
    let mode = null;
    try { mode = runtime.getMode(rootId); } catch { mode = null; }
    if (!mode || mode.enabled !== true) return null;
    return { runtime: runtime, rootId: String(rootId), mode: mode };
  };

  // 根对象的可信来源：优先宿主 subagents.rootOf，其次真实 parentSession 链，最后仅根会话可退回自身。
  const rootAgentOf = (agent, session) => {
    const root = hostRootOf(agent) || parentRootOf(agent);
    if (root && root.id) return root;
    const header = agent && agent.session && agent.session.header;
    if (header && header.origin === 'subagent') return null;
    return session && session.id ? { id: String(session.id), session: session } : null;
  };
  const rootTurnOf = (root) => {
    const phase = root && root.phase;
    if (phase && phase.kind === 'running' && Number.isSafeInteger(phase.turn)) return phase.turn;
    return undefined;
  };

  // 只有真实 desktop/page 动作会清除这些标记；普通流和普通工具不能复活已收起的根框。
  const dismissed = new Set();
  const dismissKey = (rootId, turn, epoch) => String(rootId) + '|' + (turn === undefined || turn === null ? '' : String(turn)) + '|' + (Number.isInteger(epoch) ? epoch : 0);
  const dismiss = (who) => {
    if (who && who.id) dismissed.add(dismissKey(who.id, who.turn, who.epoch));
  };

  let owner;      // { id, session, turn, pending, otherPending, lastActive, lastDesktop, desktop, multi, ops, lastOpAt, dormant, epoch, rootMain, progress }
  let lingering;  // { owner, until } —— 回合结束后继续显示一会儿
  let closed = false;
  let lastWarn = 0;
  let needsPublish = true;

  // 回合里第一次电脑操作之前流出的文本（多半是模型正在决定要不要用电脑）。
  // 只留在内存，每个会话一条；这一回合真的用了电脑才灌进浮窗，否则永远不显示。
  const early = new Map();
  // 只释放本插件自己向 runtime 订阅的监听；共享 runtime 的进程级所有权不属于 settings 插件。
  const runtimeUnsubs = [];
  // runtime action 的每个子请求 -> 它唤起的 root holder；只用于配对 begin/end，不保存 child 身份。
  const childOps = new Map();
  const RUNTIME_DONE_PHASES = new Set(['succeeded', 'cancelled', 'failed', 'uncertain', 'done', 'end', 'cancel', 'settle-done']);
  let multiEpoch = 0; // 已接入过的主思考任务 epoch；任务切换时不能复用旧文本
  let lastThinkingSignature = ''; // Companion.thinking 最近一次同步的内容指纹（避免每秒重复写盘）

  // 一次操作中途卡住（等审批、等用户登录）时不能永远霸着浮窗。
  // ops>0 时保框；只按「上一次真的操作电脑（桌面/网页工具）」计时：之后即使还在写代码、
  // 跑命令或普通文本，连续 IDLE_MS 没有电脑操作也把浮窗收起来。
  const expireIdle = () => {
    if (!owner || (owner.ops || 0) > 0) return;
    const since = owner.lastOpAt || owner.lastActive || Date.now();
    if (Date.now() - since < IDLE_MS) return;
    owner.dormant = true;
    dismiss(owner);
  };

  const publish = () => {
    try {
      needsPublish = true;
      expireIdle();
      const live = !!(owner && !owner.dormant);
      if (lingering && (live || Date.now() >= lingering.until)) lingering = undefined;
      const settings = getSettings() || {};
      const shown = live ? owner : (lingering && lingering.owner);
      const body = {
        active: live,
        sessionId: live ? owner.id : (lingering && lingering.owner ? lingering.owner.id : null),
        turn: live ? owner.turn : (lingering && lingering.owner ? lingering.owner.turn : null),
        locale: getLocale(),
        overlayEnabled: settings.overlayEnabled !== false,
        position: settings.position || 'top-right',
        width: settings.width || 360,
        height: settings.height || 240,
        opacity: settings.opacity === undefined ? 60 : settings.opacity,
        locked: settings.locked !== false,
        // 接管提示用：这一回合是否真的动过鼠标键盘（纯网页操控为 false）。
        indicator: !!(live && owner.desktop),
        // 读侧心跳：写侧一秒一刷，超过这个时刻还没更新说明宿主插件已退出。
        expiresAt: live ? Date.now() + 5000 : 0,
        updatedAt: Date.now(),
      };
      // 关掉浮窗时不写文本：文本留在内存里，中途打开还能看到整个回合。
      if (shown && settings.overlayEnabled !== false) body.progress = shown.progress;
      if (!live && lingering) body.lingerUntil = lingering.until;
      // 多鼠标模式的主思考同时写进 runtime 的 Companion.thinking（子 Agent 文本永远不进来）。
      if (shown && shown.multi) syncRootThinking(shown);
      atomicJson(file, body);
      needsPublish = false;
    } catch (error) {
      needsPublish = true;
      // 显示用的写入绝不能把已完成的工具调用变成失败结果。
      if (!closed && Date.now() - lastWarn > 10000) {
        lastWarn = Date.now();
        console.error('[evolution-desktop-mode] 写浮窗活动失败：', error);
      }
    }
  };
  publish();

  /** 桌面工具第一次进来时才建浮窗，并把这一回合早到的文本接上。 */
  const startOwner = (session, turn) => {
    const seed = early.get(session.id);
    early.delete(session.id);
    const progress = newProgress(seed && seed.turn === turn ? seed.startedAt : Date.now());
    if (seed && seed.turn === turn && seed.step) {
      progress.step = seed.step;
      const entry = stepEntry(progress, seed.step);
      entry.reasoning = progress.reasoning = seed.reasoning;
      entry.reply = progress.reply = seed.reply;
      if (seed.reasoning) { progress.intent = headText(seed.reasoning, INTENT_TEXT); progress.intentStep = seed.step; }
    }
    return progress;
  };

  const makeRootOwner = (rootId, session, turn, multi, epoch) => {
    // 根框只采用与 rootId 同一个 session；子 Agent 的 session/seed 不能冒充主思考。
    const held = session && session.id && String(session.id) === String(rootId) ? session : { id: rootId };
    const made = {
      id: rootId,
      session: held,
      turn: turn === undefined ? null : turn,
      pending: 0,
      otherPending: 0,
      lastActive: Date.now(),
      lastDesktop: 0,
      desktop: false,
      multi: multi === true,
      ops: 0,
      lastOpAt: Date.now(),
      dormant: false,
      epoch: Number.isInteger(epoch) ? epoch : 0,
      rootMain: true,
      progress: startOwner(held, turn),
    };
    if (made.progress.reply) made.progress.status = 'replying';
    else if (made.progress.reasoning) made.progress.status = 'thinking';
    else made.progress.status = 'waiting';
    return made;
  };

  /**
   * 多鼠标模式下，为当前选中且 enabled 的 root 建立/接续唯一的主思考 owner。
   * 不要求 root 亲自调用桌面工具：真实 stream 的 step/reasoning 就能让它出现。
   * 子 Agent session 永远不会在这里建 owner（调用方已按 active.rootId 过滤）。
   * root 的 ops 是非电脑动作无法续命的保框计数；真实 desktop/page 才会唤醒它。
   */
  function ensureMultiOwner(session, turn) {
    const active = activeMulti();
    if (!active || !session || String(session.id) !== active.rootId) return null;
    if (turn === undefined || turn === null) return null;
    const rootId = active.rootId;
    const epoch = Number.isInteger(active.mode.epoch) ? active.mode.epoch : 0;
    if (owner && owner.id !== rootId) { dismiss(owner); owner = undefined; }
    if (lingering && lingering.owner.id !== rootId) lingering = undefined;
    if (owner && owner.id === rootId) {
      owner.multi = true;
      owner.rootMain = true;
      owner.epoch = epoch;
      if (owner.dormant) return owner; // 已经收起的根框只等真实电脑动作唤醒
      if (owner.turn === undefined || owner.turn === null) {
        owner.turn = turn;
        owner.epoch = epoch;
        return owner;
      }
      if (owner.turn === turn) return owner;
      if ((owner.ops || 0) > 0) {
        owner.turn = turn;
        owner.epoch = epoch;
        return owner;
      }
    }
    if (!owner) {
      if (dismissed.has(dismissKey(rootId, turn, epoch))) return null;
      if (lingering && lingering.owner.id === rootId && lingering.owner.turn === turn && !lingering.owner.dormant) {
        owner = lingering.owner;
        owner.multi = true;
        owner.rootMain = true;
        owner.epoch = epoch;
        lingering = undefined;
        return owner;
      }
      owner = makeRootOwner(rootId, session, turn, true, epoch);
      lingering = undefined;
      needsPublish = true;
      return owner;
    }
    // 同一 root 的新 turn 没有在途操作时才换文本；有在途 ops 时改 turn 而保留计数。
    if ((owner.ops || 0) > 0) {
      owner.turn = turn;
      owner.epoch = epoch;
      owner.multi = true;
      return owner;
    }
    // 纯 turn/stream 换文本不能延长最后电脑操作的空闲窗口：沿用旧 owner 的空闲起点。
    const previousIdle = owner.lastOpAt || owner.lastActive || Date.now();
    dismiss(owner);
    owner = makeRootOwner(rootId, session, turn, true, epoch);
    owner.lastOpAt = previousIdle;
    lingering = undefined;
    needsPublish = true;
    return owner;
  }

  /** 真实 desktop/page 动作建立或唤醒空的/已收起的 root 框；绝不使用 child.turn 当 root.turn。 */
  function ensureRootHolder(rootId, rootSession, rootTurn) {
    const active = activeMulti();
    if (!active || String(rootId) !== active.rootId) return null;
    const epoch = Number.isInteger(active.mode.epoch) ? active.mode.epoch : 0;
    if (owner && owner.id !== active.rootId) { dismiss(owner); owner = undefined; }
    if (lingering && lingering.owner.id !== active.rootId) lingering = undefined;
    if (owner && owner.id === active.rootId) {
      owner.multi = true;
      owner.rootMain = true;
      owner.epoch = epoch;
      owner.dormant = false;
      if (rootTurn !== undefined && rootTurn !== null) {
        if (owner.turn === undefined || owner.turn === null || owner.turn !== rootTurn) owner.turn = rootTurn;
      }
      dismissed.delete(dismissKey(owner.id, owner.turn, owner.epoch));
      needsPublish = true;
      return owner;
    }
    if (lingering && lingering.owner.id === active.rootId) {
      owner = lingering.owner;
      owner.multi = true;
      owner.rootMain = true;
      owner.epoch = epoch;
      owner.dormant = false;
      if (rootTurn !== undefined && rootTurn !== null) owner.turn = rootTurn;
      lingering = undefined;
      dismissed.delete(dismissKey(owner.id, owner.turn, owner.epoch));
      needsPublish = true;
      return owner;
    }
    // 只接受与本次可信 root 同 id 的 session；不匹配时用空根 session，绝不借用 child 文本。
    const held = rootSession && rootSession.id && String(rootSession.id) === active.rootId
      ? rootSession
      : { id: active.rootId };
    owner = makeRootOwner(active.rootId, held, rootTurn, true, epoch);
    if (rootTurn === undefined || rootTurn === null) owner.turn = null;
    owner.dormant = false;
    dismissed.delete(dismissKey(owner.id, owner.turn, owner.epoch));
    lingering = undefined;
    needsPublish = true;
    return owner;
  }

  /** 在途 root desktop/page 的计数字段；子 Agent 只调用它，不发布 root 文本。 */
  function beginRootOp(target, isPage) {
    if (!target) return;
    target.ops = (target.ops || 0) + 1;
    target.lastOpAt = Date.now();
    target.dormant = false;
    if (!isPage) target.desktop = true;
    dismissed.delete(dismissKey(target.id, target.turn, target.epoch));
    needsPublish = true;
  }
  function endRootOp(target) {
    if (!target) return;
    target.ops = Math.max(0, (target.ops || 1) - 1);
    target.lastOpAt = Date.now();
    if (target === owner) needsPublish = true;
  }

  /** 把当前 root 主思考同步进 runtime 的 Companion.thinking（reasoning 不再为空）。 */
  function syncRootThinking(shown) {
    if (!shown || !shown.multi) return;
    const active = activeMulti();
    if (!active || shown.id !== active.rootId) return;
    const progress = shown.progress || {};
    // 一秒一刷的定时器也会走这里；内容没变就不重复写 Companion 文件、不重复通知订阅者。
    const signature = JSON.stringify([
      active.rootId, progress.status || '', progress.step, progress.action || '',
      progress.reasoning || '', progress.reply || '',
    ]);
    if (signature === lastThinkingSignature) return;
    lastThinkingSignature = signature;
    try {
      if (typeof active.runtime.publishRootThinking === 'function') {
        active.runtime.publishRootThinking(active.rootId, {
          reasoning: progress.reasoning || '',
          reply: progress.reply || '',
          status: progress.status || 'thinking',
          action: progress.action || '',
          step: progress.step,
          intent: progress.intent || '',
        });
      }
    } catch { /* Companion 文本同步失败不影响工具/浮窗 */ }
  }

  /**
   * runtime 的真实子动作广播：只在当前 selected+enabled root 下，用根 holder 的在途计数
   * 唤醒主思考框；只记 child request 对应的 holder，不写 child 文本、不把 child 当 root。
   * 所有分支都不抛异常，不依赖 runtime 的监听器隔离。
   */
  function onRuntimeAction(evt) {
    try {
      if (!evt || typeof evt !== 'object') return;
      if (!evt.rootId || !evt.agentId || !evt.requestId) return;
      if (!Number.isInteger(evt.depth) || evt.depth <= 0) return;
      if (String(evt.agentId) === String(evt.rootId)) return;
      const active = activeMulti();
      if (!active || String(evt.rootId) !== active.rootId) return;
      const key = String(evt.rootId) + '|' + String(evt.requestId);
      if (RUNTIME_DONE_PHASES.has(evt.phase)) {
        const holder = childOps.get(key);
        if (!holder) return;
        childOps.delete(key);
        endRootOp(holder);
        publish();
        return;
      }
      if (childOps.has(key)) return;
      const holder = ensureRootHolder(evt.rootId, undefined, undefined);
      if (!holder) return;
      beginRootOp(holder, false);
      childOps.set(key, holder);
      publish();
    } catch { /* action 展示失败不影响真实输入链 */ }
  }

  /**
   * runtime 模式切换（开启/关闭/切任务）的当下立即处理，不等下一次工具或 linger 到期。
   * 开启时：清掉子 Agent 的 owner/lingering，只保留当前 root 的主思考；
   * 关闭/换 root/换任务：立即清掉多鼠标 root 框，旧 finally 只能收旧 owner 的计数。
   */
  function onRuntimeMode() {
    try {
      const active = activeMulti();
      if (!active) {
        multiEpoch = 0;
        lastThinkingSignature = '';
        if (owner && owner.multi) { dismiss(owner); owner = undefined; }
        if (lingering && lingering.owner && lingering.owner.multi) { dismiss(lingering.owner); lingering = undefined; }
        dismissed.clear();
        publish();
        return;
      }
      const rootId = active.rootId;
      const epoch = Number.isInteger(active.mode.epoch) ? active.mode.epoch : 0;
      // 同一 root 的任务切换（epoch++）要丢掉上一任务的主思考文本，不能把旧内容当新任务。
      if (multiEpoch && epoch && epoch !== multiEpoch) {
        if (owner) dismiss(owner);
        if (lingering && lingering.owner) dismiss(lingering.owner);
        owner = undefined;
        lingering = undefined;
        early.delete(rootId);
        lastThinkingSignature = '';
        dismissed.clear();
      }
      multiEpoch = epoch;
      // 切换 root 或从子 Agent 显示切过来时，child/旧 root 的 owner 与 linger 必须当场丢弃。
      if (owner && owner.id !== rootId) { dismiss(owner); owner = undefined; }
      if (lingering && lingering.owner.id !== rootId) { dismiss(lingering.owner); lingering = undefined; }
      if (owner && owner.id === rootId) owner.multi = true;
      if (!owner && lingering && lingering.owner.id === rootId && !lingering.owner.dormant) {
        owner = lingering.owner;
        owner.multi = true;
        lingering = undefined;
      }
      const seed = early.get(rootId);
      const turn = owner && owner.id === rootId ? owner.turn : (seed && seed.turn);
      if (turn !== undefined && turn !== null) ensureMultiOwner({ id: rootId }, turn);
      publish();
    } catch { /* 模式切换只影响展示，绝不向外抛错 */ }
  }

  /**
   * 一步开始。浮窗已经出现（这一回合真的操作过电脑）就推进到下一步；
   * 还没出现就只在内存里留一份种子，等这一回合真的用到电脑时再接上。
   */
  function stepStarted(sessionId, turn, step) {
    if (!sessionId || turn === undefined || turn === null) return;
    if (owner && owner.id === sessionId && owner.turn === turn) {
      const progress = owner.progress;
      if (step === undefined || (step === progress.step && progress.steps.length && progress.steps[progress.steps.length - 1].step === step)) return;
      progress.step = step;
      stepEntry(progress, step);
      progress.reasoning = '';
      progress.reply = '';
      if (progress.status !== 'acting') progress.status = 'thinking';
      needsPublish = true;
      return;
    }
    const seed = early.get(sessionId);
    if (seed && seed.turn === turn && seed.step === step) return;
    early.set(sessionId, {
      turn: turn,
      step: step === undefined ? 0 : step,
      reasoning: '',
      reply: '',
      startedAt: seed && seed.turn === turn ? seed.startedAt : Date.now(),
    });
    while (early.size > 8) early.delete(early.keys().next().value);
  }

  /** 被放弃的那次尝试要重来：丢掉上一次留下的文本（浮窗没出现时丢种子）。 */
  function clearStepText(sessionId, turn, step) {
    if (owner && owner.id === sessionId && owner.turn === turn) {
      for (const item of owner.progress.steps) {
        if (item.step === step) { item.reasoning = ''; item.reply = ''; }
      }
      if (owner.progress.step === step) { owner.progress.reasoning = ''; owner.progress.reply = ''; }
      needsPublish = true;
    } else {
      const seed = early.get(sessionId);
      if (seed && seed.turn === turn && seed.step === step) { seed.reasoning = ''; seed.reply = ''; }
    }
  }

  const acceptText = (sessionId, turn, step, chunk) => {
    if (!chunk || typeof chunk.text !== 'string' || !chunk.text) return;
    if (turn === undefined || turn === null) return;
    // 浮窗还没出现：文本只进内存种子，绝不因此写文件、绝不显示。
    if (!owner || owner.id !== sessionId || owner.turn !== turn) {
      const seed = early.get(sessionId);
      if (!seed || seed.turn !== turn || (step !== undefined && seed.step !== step)) return;
      if (chunk.type === 'reasoning-delta') seed.reasoning = lastText(clean(seed.reasoning + chunk.text), CURRENT_TEXT);
      else if (chunk.type === 'text-delta') seed.reply = lastText(clean(seed.reply + chunk.text), CURRENT_TEXT);
      return;
    }
    const progress = owner.progress;
    owner.lastActive = Date.now();
    const at = stepEntry(progress, Number.isSafeInteger(step) ? step : progress.step || 1);
    progress.step = at.step;
    if (chunk.type === 'reasoning-delta') {
      progress.reasoning = clean(progress.reasoning + chunk.text);
      at.reasoning = clean(at.reasoning + chunk.text);
      // 第一步的思考另外存一份开头当「意图」：浮窗在长思考里也能看出这次要干什么。
      if (progress.steps.length === 1) progress.intent = headText(at.reasoning, INTENT_TEXT);
      if (progress.status === 'waiting' || progress.status === 'acting') progress.status = 'thinking';
    } else if (chunk.type === 'text-delta') {
      progress.reply = clean(progress.reply + chunk.text);
      at.reply = clean(at.reply + chunk.text);
      progress.status = 'replying';
    } else return;
    if (progress.reasoning.length > CURRENT_TEXT) progress.reasoning = tail(progress.reasoning, CURRENT_TEXT);
    if (progress.reply.length > CURRENT_TEXT) progress.reply = tail(progress.reply, CURRENT_TEXT);
    needsPublish = true;
  };

  ctx.on('session/event', (session, event) => {
    const data = (event && event.data) || {};
    const turn = data.turn;
    // 多鼠标模式：只有当前选定且 enabled 的 root 会话能进入 activity；子 Agent 的 turn/step/chunk 全部忽略。
    const active = activeMulti();
    if (active && String(session.id) !== active.rootId) {
      if (event && event.type === 'turn/end') early.delete(session.id);
      return;
    }
    if (event && event.type === 'turn/end') {
      early.delete(session.id);
      if (owner && owner.id === session.id && owner.turn === turn) {
        const kind = (data.reason && data.reason.kind) || '';
        const progress = owner.progress;
        progress.status = kind === 'aborted' ? 'stopped' : kind === 'error' ? 'failed' : 'done';
        progress.endedAt = Date.now();
        progress.action = '';
        // 根主框（multi 或普通模式的 root 自己）不在 turn/end 立刻消失：
        // 在途 ops 继续保框，最后完成后再按 lastOpAt 的 30 秒规则收起。
        // 非 root 的旧 child owner 保留原有 20 秒 linger 行为。
        if (!(owner.rootMain || owner.multi)) {
          lingering = LINGER_MS > 0 ? { owner: owner, until: Date.now() + LINGER_MS } : undefined;
          owner = undefined;
        }
      }
      publish();
      return;
    }
    const step = Number.isSafeInteger(data.step) ? data.step : undefined;
    // 回合开始不再认领浮窗：只有真的调用桌面/网页工具才出现（见 tools/execute）。
    // 但多鼠标模式例外：root 没有亲自 desktop 时，真实 step/stream 也要能让主思考出现。
    if (event && event.type === 'step/start') {
      if (active) ensureMultiOwner(session, turn);
      stepStarted(session.id, turn, step);
    }
    // 兼容旧宿主：思考文本曾经是按 assistant/chunk 事件流出来的。
    const chunk = event && event.type === 'assistant/chunk' ? data.chunk : undefined;
    if (chunk) {
      if (active) ensureMultiOwner(session, turn);
      acceptText(session.id, turn, step, chunk);
    }
  }, { global: true });

  // DSH 把模型输出按帧流出来：start 帧给出这一回合哪一步，chunk 帧带文本，
  // 被放弃的那次尝试会从头重来，所以旧的文本要清掉。
  const attempts = new Map();
  const retried = new Set();
  ctx.on('agent/assistant-stream', (payload) => {
    const frame = payload && payload.frame;
    const sessionId = payload && payload.agent && payload.agent.session && payload.agent.session.id;
    if (!sessionId || !frame) return;
    // 多鼠标模式只接受当前 selected+enabled root 自己的流；子 Agent 文本不得污染主思考。
    const active = activeMulti();
    const rootId = rootIdOf(payload && payload.agent, payload && payload.agent && payload.agent.session);
    const multiRoot = !!(active && String(sessionId) === active.rootId && String(rootId) === active.rootId);
    if (active && !multiRoot) return;
    if (frame.type === 'start') {
      if (!Number.isSafeInteger(frame.turn)) return;
      const step = Number.isSafeInteger(frame.step) ? frame.step : undefined;
      const key = JSON.stringify([sessionId, frame.turn, step]);
      attempts.set(frame.attemptId, { sessionId: sessionId, turn: frame.turn, step: step, key: key });
      while (attempts.size > 32) attempts.delete(attempts.keys().next().value);
      // 重来的那一步：丢掉上一次尝试留下的文本。
      if (retried.delete(key)) clearStepText(sessionId, frame.turn, step);
      if (multiRoot) ensureMultiOwner(payload.agent.session, frame.turn);
      stepStarted(sessionId, frame.turn, step);
      return;
    }
    const attempt = attempts.get(frame.attemptId);
    if (!attempt) return;
    if (frame.type === 'end') {
      attempts.delete(frame.attemptId);
      if (frame.outcome && frame.outcome.kind === 'abandoned') {
        retried.add(attempt.key);
        while (retried.size > 32) retried.delete(retried.values().next().value);
      }
      return;
    }
    if (frame.type === 'chunk') {
      if (multiRoot) ensureMultiOwner(payload.agent.session, attempt.turn);
      acceptText(sessionId, attempt.turn, attempt.step, frame.chunk);
    }
  }, { global: true });

  ctx.on('tools/execute', async (exec, next) => {
    const name = (exec && exec.name) || '';
    const isDesktop = DESKTOP_TOOL.test(name);
    // DSH 的 tools/execute 里，会话在 exec.agent.session，回合号在 exec.agent.phase.turn。
    const session = exec && exec.agent && exec.agent.session;
    const phase = exec && exec.agent && exec.agent.phase;
    const turn = phase && phase.kind === 'running' ? phase.turn : undefined;
    let args = {};
    try { args = typeof exec.arguments === 'string' ? JSON.parse(exec.arguments) : (exec.arguments || {}); } catch { args = {}; }
    const label = actionLabel(name, args, getLocale()) || name.replace(/^mcp__[^_]+__/, '') || name;

    // 普通工具：只有浮窗已经因为电脑操作而显示时，才顺手加一行「在做什么」；
    // 别的会话、别的回合、浮窗没出现的，一律不认领、不写文件。
    if (!isDesktop) {
      if (!owner || owner.id !== session?.id || owner.turn !== turn || !label) return next();
      const current = owner;
      const action = addAction(current.progress, label);
      current.otherPending = (current.otherPending || 0) + 1;
      current.progress.status = 'acting';
      needsPublish = true;
      try {
        const result = await next();
        action.state = result && result.isError ? 'error' : 'done';
        return result;
      } catch (error) {
        action.state = 'error';
        throw error;
      } finally {
        current.otherPending = Math.max(0, (current.otherPending || 1) - 1);
        // 普通工具不续命：浮窗只跟着电脑操作走（见 expireIdle）。
        if (owner === current && current.pending === 0 && current.otherPending === 0 && current.progress.action === label) {
          current.progress.status = 'waiting';
          current.progress.action = '';
        }
        publish();
      }
    }

    // 桌面/网页工具：浮窗只在这里出现。
    if (!session || turn === undefined || turn === null) return next();
    // 多鼠标任务模式：先登记活跃 root（供设置页选“本任务”），
    // 再只保留该 root 的主思考——子 Agent 的思考不占浮窗，它的最近动作改由 Companion 行显示。
    const runtime = multiMouse();
    const rootId = rootIdOf(exec.agent, session);
    if (runtime && rootId) { try { runtime.observeRoot({ rootId: rootId }); } catch { /* 展示桥失败不影响工具 */ } }
    const active = activeMulti();
    const isPage = PAGE_TOOL.test(name);
    if (active) {
      if (String(rootId) !== active.rootId) return next();
      if (String(session.id) !== active.rootId) {
        // 子 Agent 的真实 desktop/page 只保 root 框：不写 root 文本/action；root 对象与 session 都必须
        // 匹配 selected root，否则用空根 session，绝不借用 child.turn/phase/seed。
        const candidate = rootAgentOf(exec.agent, session);
        const root = candidate
          && String(candidate.id) === active.rootId
          && candidate.session
          && String(candidate.session.id) === active.rootId
          ? candidate
          : null;
        let rootTurn = rootTurnOf(root);
        if (rootTurn === undefined) {
          const seed = early.get(active.rootId);
          if (seed && seed.turn !== undefined && seed.turn !== null) rootTurn = seed.turn;
        }
        if (rootTurn === undefined && owner && owner.id === active.rootId) rootTurn = owner.turn;
        const rootSession = root && root.session && String(root.session.id) === active.rootId ? root.session : undefined;
        const held = ensureRootHolder(active.rootId, rootSession, rootTurn);
        if (!held) return next();
        beginRootOp(held, isPage);
        publish();
        try { return await next(); } finally { endRootOp(held); publish(); }
      }
      // root 自己：建立/恢复主思考 owner，随后走下面的 root 直接动作分支。
      if (!ensureRootHolder(active.rootId, session, turn)) return next();
    } else if (runtime && rootId) {
      // 兼容只有一个 root 开启但尚未被 activeRootId 识别的旧边界：仍按该 root 的 enabled 跳过子 Agent。
      let mode = null;
      try { mode = runtime.getMode(rootId); } catch { mode = null; }
      if (mode && mode.enabled && String(session.id) !== rootId) return next();
    }
    // 普通模式：已有 root owner 时，子 Agent 的真实 desktop/page 只保框，不写 root 文本。
    // 没有 active multi、也没有已知 root owner 时保留原 child owner 行为。
    if (owner && owner.id !== session.id) {
      if (!rootId || owner.id !== rootId) return next();
      // 捕获当笔 root frame；await 期间模式/epoch 切换后，旧 finally 不能减新 owner 的 ops。
      const held = owner;
      beginRootOp(held, isPage);
      publish();
      try { return await next(); } finally { endRootOp(held); publish(); }
    }
    expireIdle();
    if (!owner || owner.turn !== turn) {
      const epoch = active && Number.isInteger(active.mode.epoch) ? active.mode.epoch : 0;
      owner = {
        id: session.id, session: session, turn: turn,
        pending: 0, otherPending: 0, lastActive: Date.now(), lastDesktop: Date.now(), desktop: false,
        multi: !!active, ops: 0, lastOpAt: Date.now(), dormant: false, epoch: epoch,
        rootMain: String(session.id) === String(rootId),
        progress: startOwner(session, turn),
      };
      lingering = undefined;
    }
    const current = owner;
    if (active) current.multi = true;
    // 只有真的动用户鼠标键盘才算（纯网页操控在后台浏览器里，不算）；
    // 但 page_* 和 desktop 都计入 ops，用于保框。
    beginRootOp(current, isPage);
    const action = addAction(current.progress, label || shortName(name));
    current.pending++;
    current.progress.status = 'acting';
    current.progress.tool = shortName(name);
    publish();
    try {
      const result = await next();
      action.state = result && result.isError ? 'error' : 'done';
      current.progress.lastAction = { tool: shortName(name), status: action.state, at: Date.now() };
      return result;
    } catch (error) {
      action.state = 'error';
      current.progress.lastAction = { tool: shortName(name), status: 'error', at: Date.now() };
      throw error;
    } finally {
      current.pending--;
      current.lastActive = Date.now();
      current.lastDesktop = Date.now();
      endRootOp(current);
      if (owner === current && current.pending === 0 && !current.otherPending) {
        current.progress.status = 'waiting';
        current.progress.tool = '';
        current.progress.action = '';
      }
      if (owner === current) publish();
    }
  }, { global: true });

  // 订阅 runtime 的模式切换：开启/关闭/切任务的当下重选或清掉显示，不等下一次工具或 TTL。
  // 卸载时只调用各自的 unsubscribe，绝不 dispose 共享 runtime（gateway/probe 仍在用同一个实例）。
  try {
    const runtime = multiMouse();
    if (runtime && typeof runtime.subscribe === 'function') {
      const off = runtime.subscribe('mode', onRuntimeMode);
      if (typeof off === 'function') runtimeUnsubs.push(off);
      const offAction = runtime.subscribe('action', onRuntimeAction);
      if (typeof offAction === 'function') runtimeUnsubs.push(offAction);
    }
  } catch (error) {
    console.error('[evolution-desktop-mode] 订阅多鼠标模式失败：', error);
  }
  // 插件晚于模式开启安装时也立即接上当前 root 的主思考，而不是等下一次工具。
  try { onRuntimeMode(); } catch { /* 初始化同步失败不阻塞插件 */ }

  // 一秒一刷：文本是攒在内存里的，靠这个节拍写出去；linger 到点也靠这一次收掉。
  const timer = setInterval(() => {
    if ((owner || needsPublish || (lingering && Date.now() >= lingering.until)) && !closed) {
      try { publish(); } catch (error) { console.error('[evolution-desktop-mode] 浮窗定时写入失败：', error); }
    }
  }, 1000);

  ctx.on('dispose', () => {
    for (const off of runtimeUnsubs.splice(0)) {
      try { off(); } catch { /* 监听器已经没了也没关系 */ }
    }
    closed = true;
    clearInterval(timer);
    owner = undefined;
    lingering = undefined;
    early.clear();
    childOps.clear();
    try { publish(); } catch { /* 卸载时的写入失败不用管 */ }
  });
  return { publish, refresh: publish };
}
