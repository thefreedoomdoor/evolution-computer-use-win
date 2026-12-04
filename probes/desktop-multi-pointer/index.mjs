/** Read-only multi-pointer overlay for DSH subagents. It never injects input. */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'desktop-multi-pointer'
export const inject = ['agents', 'subagents']

const COLORS = ['#4FC3F7', '#FFB74D', '#81C784', '#F06292', '#BA68C8', '#4DD0E1', '#FFD54F', '#A1887F']

// Process-wide owner marker: a second probe instance must never become a second writer for the
// same state file (two writers would fight over seq/sampleMs and could erase the newer state).
const WRITER_OWNER = Symbol.for('evolution-computer-use.multi-pointer.writerOwner')

// Module-level fallback for the same rule when the probe runs without the runtime singleton
// (or two mounts in one process): only the first mounted instance may write the state file.
let moduleWriter = null

function isAgent(value) {
  return value !== null && typeof value === 'object' && typeof value.id === 'string'
}

function headerOf(agent) {
  const header = agent?.session?.header
  return header && typeof header === 'object' ? header : null
}

/** Root sessions have no subagent origin; direct and nested children do. */
export function shouldTrackAgent(agent, ctx) {
  if (!isAgent(agent)) return false
  const header = headerOf(agent)
  if (header && typeof header.origin === 'string') return header.origin === 'subagent'
  if (header && Object.prototype.hasOwnProperty.call(header, 'origin')) return false
  try {
    const root = ctx?.subagents?.rootOf?.(agent)
    return isAgent(root) && root !== agent
  } catch {
    return false
  }
}

export function pointerLabel(agent, ordinal) {
  const id = isAgent(agent) ? agent.id : ''
  return id ? ('Agent ' + ordinal + ' - ' + id.slice(0, 6)) : ('Agent ' + ordinal)
}

/**
 * Build the environment passed to the overlay helper: preserves
 * DSH_MULTI_POINTER_CAPTURE and DSH_MULTI_POINTER_FRAME_TRACE from baseEnv
 * and lets explicit probe config (`capture` / `frameTrace`) override them.
 */
export function helperEnvironment(config = {}, baseEnv = process.env) {
  const env = baseEnv && typeof baseEnv === 'object' ? { ...baseEnv } : {}
  const cfg = config && typeof config === 'object' ? config : {}
  if (cfg.capture === true || cfg.capture === '1' || cfg.capture === 1) {
    env.DSH_MULTI_POINTER_CAPTURE = '1'
  } else if (cfg.capture === false || cfg.capture === '0' || cfg.capture === 0 || cfg.capture === null) {
    delete env.DSH_MULTI_POINTER_CAPTURE
  }
  if (typeof cfg.frameTrace === 'string') {
    const trimmed = cfg.frameTrace.trim()
    if (trimmed.length > 0) env.DSH_MULTI_POINTER_FRAME_TRACE = trimmed
    else delete env.DSH_MULTI_POINTER_FRAME_TRACE
  } else if (cfg.frameTrace === false || cfg.frameTrace === null) {
    delete env.DSH_MULTI_POINTER_FRAME_TRACE
  }
  return env
}

/**
 * The probe is the ONE creator of the pointer state writer (task-39) plus the original single
 * render helper (scripts/multi-pointer.ps1, which only READS state.json). It starts no cursor
 * subprocess and depends on no sampling API: the existing C# renderer samples GetCursorPos
 * itself when it sees cursorAnchor "spawn" or "release". "spawn" stays on every row of an
 * (id, epoch) until release, because several real writes can be flushed before the native side
 * polls the file; the native resolver samples the cursor once per key and never resets a tween.
 *
 * All pointer coordinates come from REAL trusted ActionEvents published on the runtime bus
 * (gateway -> publishAction). The probe only adapts the runtime's flat event shape into
 * src/tool.ts ActionEvent and feeds the writer; it never invents trajectories, never samples
 * the cursor, and never fabricates a 0,0 origin.
 *
 * The writer implementation is loaded ONLY from the built ../../lib/desktop/pointerState.js.
 * If that artifact is missing, empty or stale, or the multi-mouse runtime is unavailable, the probe
 * fails closed by rejecting the plugin apply: it starts no writer and no renderer helper, and it
 * never falls back to src, in-process compilation or a scripted trajectory. That contract covers
 * startup only: not every error raised after a mount succeeded is reported this way.
 */
export function apply(ctx, config = {}) {
  if (config.enabled === false) return
  let closed = false
  const cleanups = []
  const teardown = () => {
    if (closed) return
    closed = true
    const pending = cleanups.splice(0).reverse()
    for (const fn of pending) {
      try {
        fn()
      } catch {
        /* ignore */
      }
    }
  }
  // Registered before the first await: the fiber can unload while the built modules are still being
  // imported, and this teardown is what tells the startup below to stop instead of mounting.
  ctx.effect(() => teardown)
  // Returned rather than awaited inside an effect: Cordis awaits what apply returns, so a startup
  // failure reaches the host as a failed fiber and is logged, instead of being swallowed by the
  // effect body. A failure that happens after an unload is not reported again.
  return startup(ctx, config, cleanups, () => closed).catch((err) => {
    const wasClosed = closed
    teardown()
    if (wasClosed) return
    throw err
  })
}

async function startup(ctx, config, cleanups, isClosed) {
  let runtimeMod
  let writerMod
  try {
    ;[runtimeMod, writerMod] = await Promise.all([
      import('../../plugin/lib/multi-mouse-runtime.mjs'),
      import('../../lib/desktop/pointerState.js'),
    ])
  } catch (err) {
    // Keep the original failure as the cause: the built artifacts are the only accepted source.
    throw new Error('desktop-multi-pointer: built modules are required (run npm run build): ' + errorText(err), {
      cause: err,
    })
  }
  if (isClosed()) return
  const createPointerStateWriter = writerMod && writerMod.createPointerStateWriter
  if (typeof createPointerStateWriter !== 'function') {
    throw new Error(
      'built lib/desktop/pointerState.js has no createPointerStateWriter export (stale or empty build) - run npm run build',
    )
  }
  const runtime =
    runtimeMod && typeof runtimeMod.getMultiMouseRuntime === 'function' ? runtimeMod.getMultiMouseRuntime() : null
  // Without the runtime bus the probe can never receive an action event; starting a writer and
  // renderer helper anyway would leave an empty overlay process behind. That is a startup failure
  // the host has to see, not a warning that leaves the fiber looking active.
  if (!runtime || typeof runtime.subscribe !== 'function') {
    throw new Error('desktop-multi-pointer: multi-mouse runtime singleton is unavailable; pointer overlay not started')
  }
  if (isClosed()) return
  mount(ctx, config, runtime, createPointerStateWriter, cleanups)
}

function finitePoint(p) {
  if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return null
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null
  return { x: p.x, y: p.y }
}

/** Base motion at speed 1.0 (Q8 measured 1200 ms). Speed divides it: motion = round(1200 / speed). */
export const POINTER_BASE_MOTION_MS = 1200
/** Default pointer speed (Q8: 1200 ms ÷ 1.1 ≈ 1091 ms). */
export const DEFAULT_POINTER_SPEED = 1.1

/** Clamp a user speed to 0.5–2.0; missing/non-finite falls back to 1.1. Accepts either the
 * appearance object (`{ pointer: { speed } }`) or a bare number. */
export function pointerSpeedFromAppearance(value) {
  const raw =
    typeof value === 'number'
      ? value
      : value && typeof value === 'object' && value.pointer && typeof value.pointer === 'object'
        ? value.pointer.speed
        : undefined
  return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(2, Math.max(0.5, raw)) : DEFAULT_POINTER_SPEED
}

/** Motion length for a speed: clamp first, then round(1200 / speed), at least 1 ms. */
export function motionMsForSpeed(speed) {
  const s =
    typeof speed === 'number' && Number.isFinite(speed) ? Math.min(2, Math.max(0.5, speed)) : DEFAULT_POINTER_SPEED
  return Math.max(1, Math.round(POINTER_BASE_MOTION_MS / s))
}

/** appearance.json the plugin writes: EVOCU_APPEARANCE_FILE, else EVOCU_DATA_DIR or ~/.evolution-computer-use. */
function appearanceFilePath() {
  return (
    process.env.EVOCU_APPEARANCE_FILE ||
    join(process.env.EVOCU_DATA_DIR || join(homedir(), '.evolution-computer-use'), 'appearance.json')
  )
}

/** Read the live speed on every call (no process-level cache, so a settings change takes effect).
 * A missing or broken file falls back to the default speed instead of failing the action. */
export function readPointerSpeed() {
  try {
    return pointerSpeedFromAppearance(JSON.parse(readFileSync(appearanceFilePath(), 'utf8')))
  } catch {
    return DEFAULT_POINTER_SPEED
  }
}

/** Adapt the runtime bus's flat 'action' payload into a src/tool.ts ActionEvent. */
function toActionEvent(evt, motionMs = motionMsForSpeed(DEFAULT_POINTER_SPEED)) {
  if (!evt || typeof evt !== 'object') return null
  if (typeof evt.agentId !== 'string' || evt.agentId.length === 0) return null
  if (typeof evt.rootId !== 'string' || evt.rootId.length === 0) return null
  const event = {
    kind: 'desktop-action',
    requestId: evt.requestId,
    seq: evt.seq,
    phase: evt.phase,
    actor: {
      trust: evt.trust === 'trusted' ? 'trusted' : 'legacy',
      agentId: evt.agentId,
      rootAgentId: evt.rootId,
      depth: Number.isInteger(evt.depth) ? evt.depth : 1,
      lifetime: evt.lifetime,
    },
    area: 'global',
    action: { kind: typeof evt.kind === 'string' ? evt.kind : 'other', double: evt.double === true },
    space: evt.space === 'window' ? 'window' : 'physical',
    sampleMs: typeof evt.sampleMs === 'number' && Number.isFinite(evt.sampleMs) ? evt.sampleMs : Date.now(),
    at: typeof evt.at === 'number' && Number.isFinite(evt.at) ? evt.at : Date.now(),
  }
  if (evt.label) event.action.label = evt.label
  if (evt.button) event.action.button = evt.button
  const from = finitePoint(evt.from)
  if (from) event.from = from
  const to = finitePoint(evt.to)
  if (to) event.to = to
  if (Array.isArray(evt.path)) {
    const path = evt.path.map(finitePoint).filter(Boolean)
    if (path.length >= 2) event.path = path
  }
  event.motionMs =
    Number.isFinite(motionMs) && motionMs > 0 ? motionMs : motionMsForSpeed(DEFAULT_POINTER_SPEED)
  if (typeof evt.durationMs === 'number' && Number.isFinite(evt.durationMs)) event.durationMs = evt.durationMs
  if (typeof evt.epoch === 'number') event.epoch = evt.epoch
  if (typeof evt.leaseId === 'string' && evt.leaseId.length > 0) event.leaseId = evt.leaseId
  if (typeof evt.ok === 'boolean') event.ok = evt.ok
  if (typeof evt.reason === 'string') event.reason = evt.reason
  return event
}

function mount(ctx, config, runtime, createPointerStateWriter, cleanups) {
  // Single-writer mount guard. The probe owns the state file, so a second mount must not attach a
  // competing writer (which would overwrite the live state of the instance that got there first).
  // The runtime symbol and the module-level writer are the only ownership records this probe keeps;
  // the Cordis context is not used to store a writer.
  if (runtime && runtime[WRITER_OWNER]) {
    logWarn(ctx, 'desktop-multi-pointer: this runtime already has a pointer writer; not starting a second one')
    return
  }
  if (moduleWriter) {
    logWarn(ctx, 'desktop-multi-pointer: a pointer writer is already mounted in this process; not starting a second one')
    return
  }

  const runtimeStatePath =
    runtime && typeof runtime.pointerStatePath === 'function' ? safeCall(() => runtime.pointerStatePath()) : null
  const ownStateDir = !config.statePath && typeof runtimeStatePath !== 'string'
  // The fallback directory under tmpdir() is the only one this probe may delete. A stateDir the
  // caller configured belongs to the user, even when this instance had to create it.
  const removableStateDir = ownStateDir && !config.stateDir
  const stateDir = config.stateDir || (ownStateDir ? join(tmpdir(), 'dsh-multi-pointer-' + process.pid) : '')
  const statePath = config.statePath || (typeof runtimeStatePath === 'string' ? runtimeStatePath : join(stateDir, 'state.json'))
  const logPath = config.logPath || join(stateDir || tmpdir(), 'helper.log')
  const scriptPath = config.scriptPath || fileURLToPath(new URL('../../scripts/multi-pointer.ps1', import.meta.url))
  const powershell = join(
    process.env.SystemRoot || 'C:/Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  // An explicit probe config pins one visible length for every action. Otherwise each action
  // reads the live pointer.speed from appearance.json and derives motion = round(1200 / speed).
  const explicitMotionMs =
    typeof config.motionMs === 'number' && config.motionMs > 0
      ? config.motionMs
      : typeof config.defaultMotionMs === 'number' && config.defaultMotionMs > 0
        ? config.defaultMotionMs
        : null
  const defaultSpeedMotionMs = motionMsForSpeed(DEFAULT_POINTER_SPEED)
  const visualMotionMs = explicitMotionMs !== null ? explicitMotionMs : defaultSpeedMotionMs
  const releaseMs = typeof config.releaseMs === 'number' ? config.releaseMs : defaultSpeedMotionMs
  const actionMotionMs = () => (explicitMotionMs !== null ? explicitMotionMs : motionMsForSpeed(readPointerSpeed()))
  // Released rows outlive their own merge by two base motions, so the renderer can finish the
  // in-flight segment and then merge towards a freshly sampled cursor without the row vanishing.
  const releaseSettleMs = 2 * POINTER_BASE_MOTION_MS + 240

  // Only the explicitly selected, enabled root may produce pointers. A stale event from a root
  // that is not selected (or whose mode was switched off) is expired before it can draw.
  const selectedModeEpoch = () => {
    if (!runtime || typeof runtime.activeRootId !== 'function') return undefined
    const rootId = safeCall(() => runtime.activeRootId())
    if (typeof rootId !== 'string' || rootId.length === 0) return undefined
    const mode = safeCall(() => runtime.getMode(rootId))
    return mode && typeof mode.epoch === 'number' ? mode.epoch : undefined
  }

  const writer = createPointerStateWriter({
    statePath,
    palette: COLORS,
    releaseMs,
    defaultMotionMs: visualMotionMs,
    releaseSettleMs,
    modeEpoch: typeof config.modeEpoch === 'function' ? config.modeEpoch : selectedModeEpoch,
    defaultLabel: (_actor, ordinal) => 'Agent ' + ordinal,
  })
  let active = true
  let nextOrdinal = 0
  let helper = null
  let helperAttempts = 0
  let restartTimer = null
  let sweepTimer = null
  let interval = null
  let unsubscribe = []
  let detachWriter = null
  let attachedWriter = false
  let createdStateDir = false
  const agentById = new Map()
  const ordinalByKey = new Map()
  const actorByKey = new Map()
  let lastMode = null

  // Registered before this instance writes any ownership pointer. A failure from here on (a spawn
  // whose exit hook throws, for example) rolls back through this same cleanup instead of leaving
  // moduleWriter or runtime[WRITER_OWNER] pinned to a writer nobody owns.
  const disposeMount = () => {
    active = false
    stopHelper()
    if (sweepTimer) {
      clearTimeout(sweepTimer)
      sweepTimer = null
    }
    if (interval) {
      clearInterval(interval)
      interval = null
    }
    for (const off of unsubscribe.splice(0)) {
      try {
        off()
      } catch {
        /* ignore */
      }
    }
    // Only clear the shared state file while this instance still owns it; a later mounted
    // instance must never lose its rows to an older instance's teardown.
    const ownsState = moduleWriter === writer && (!runtime || runtime[WRITER_OWNER] === writer)
    if (ownsState) safeCall(() => writer.clear())
    if (moduleWriter === writer) moduleWriter = null
    if (typeof detachWriter === 'function') {
      try {
        detachWriter()
      } catch {
        /* ignore */
      }
    }
    try {
      if (runtime && runtime[WRITER_OWNER] === writer) delete runtime[WRITER_OWNER]
    } catch {
      /* ignore */
    }
    // Only the fallback directory this instance itself made is removed, and only while the writer
    // still belongs to this instance: a configured stateDir is the user's, a pre-existing directory
    // is not ours, and a directory a newer instance now owns is not ours either.
    if (ownsState && removableStateDir && createdStateDir && stateDir) {
      safeCall(() => rmSync(stateDir, { recursive: true, force: true }))
    }
  }
  cleanups.push(disposeMount)

  moduleWriter = writer
  try {
    if (runtime) runtime[WRITER_OWNER] = writer
  } catch {
    /* ignore */
  }

  if (ownStateDir) {
    // mkdirSync with recursive answers with the path it created, and undefined when the directory
    // was already there (including a race where another actor created it first). Only that answer
    // marks the directory as this instance's own.
    const made = safeCall(() => mkdirSync(stateDir, { recursive: true }))
    createdStateDir = typeof made === 'string'
  }
  safeCall(() => writer.flush())

  function stopHelper() {
    if (restartTimer) {
      clearTimeout(restartTimer)
      restartTimer = null
    }
    if (helper) {
      const child = helper
      helper = null
      try {
        child.kill()
      } catch {
        /* ignore */
      }
    }
  }

  function startHelper() {
    if (!active || helper || helperAttempts >= 4) return
    helperAttempts += 1
    try {
      helper = spawn(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          scriptPath,
          '-StatePath',
          statePath,
          '-LogPath',
          logPath,
        ],
        { env: helperEnvironment(config), windowsHide: true, stdio: 'ignore' },
      )
    } catch {
      helper = null
      return
    }
    if (helper && typeof helper.on === 'function') {
      helper.on('exit', () => {
        helper = null
        if (!active) return
        if (writer.store.size() > 0) {
          restartTimer = setTimeout(() => {
            restartTimer = null
            startHelper()
          }, 1000)
          if (restartTimer && typeof restartTimer.unref === 'function') restartTimer.unref()
        }
      })
    }
  }

  function scheduleSweep() {
    if (sweepTimer) return
    const delay = Math.max(160, Math.floor(releaseMs + releaseSettleMs) + 120)
    sweepTimer = setTimeout(() => {
      sweepTimer = null
      if (!active) return
      safeCall(() => writer.sweep())
    }, delay + 40)
    if (sweepTimer && typeof sweepTimer.unref === 'function') sweepTimer.unref()
  }

  function actorForEvent(event) {
    return {
      trust: 'trusted',
      agentId: event.actor.agentId,
      rootAgentId: event.actor.rootAgentId,
      depth: event.actor.depth,
      lifetime: event.actor.lifetime,
    }
  }

  function labelFor(actor) {
    const key = actor.agentId + '\u001f' + actor.lifetime
    let ordinal = ordinalByKey.get(key)
    if (typeof ordinal !== 'number') {
      ordinal = ++nextOrdinal
      ordinalByKey.set(key, ordinal)
    }
    const agent = agentById.get(actor.agentId)
    return { ordinal, label: agent ? pointerLabel(agent, ordinal) : 'Agent ' + ordinal }
  }

  function activeRootId() {
    if (!runtime || typeof runtime.activeRootId !== 'function') return null
    return safeCall(() => runtime.activeRootId())
  }

  function handleAction(flat) {
    if (!active || !flat) return
    const event = toActionEvent(flat, actionMotionMs())
    if (!event) return
    // Only the selected root may draw: a background root must not appear merely because its own
    // mode row says enabled. Without a selected root this fails closed.
    if (runtime && typeof runtime.activeRootId === 'function') {
      const selected = activeRootId()
      if (typeof selected !== 'string' || selected !== flat.rootId) return
    }
    // Expire events from a disabled or replaced mode epoch before they can resurrect a pointer.
    if (runtime && typeof runtime.getMode === 'function') {
      const mode = safeCall(() => runtime.getMode(flat.rootId))
      if (!mode || mode.enabled !== true) return
      if (typeof mode.epoch === 'number') {
        // Fail closed: an unpinned/unknown epoch cannot be proven current.
        if (typeof event.epoch !== 'number' || event.epoch < mode.epoch) return
      }
    }
    const actor = actorForEvent(event)
    // No in-memory pre-spawn here. Events without a real point (queued / granted / type / key /
    // wait) must leave no row at all, otherwise the next full-payload flush of some other
    // pointer would carry an unpositioned row to the renderer and park a ghost at the cursor.
    // writer.ingest spawns lazily, only when the event carries a real target, and writes ONE
    // atomic snapshot carrying cursorAnchor "spawn" + that target. The anchor then stays on the
    // row (no clearAnchor anywhere), so even if several real writes land before the native poll,
    // the document it reads still departs from the real cursor instead of popping onto a target.
    writer.ingest(event, () => {
      const { ordinal, label } = labelFor(actor)
      return { label, color: COLORS[(ordinal - 1) % COLORS.length] }
    })
  }

  function handleReset() {
    if (!active) return
    ordinalByKey.clear()
    actorByKey.clear()
    safeCall(() => writer.clear())
  }

  function isTrustedSubagent(actor) {
    if (!actor || typeof actor !== 'object') return false
    if (actor.trust !== 'trusted') return false
    const agentId = actor.agentId
    const rootAgentId = actor.rootAgentId
    return (
      typeof agentId === 'string' &&
      agentId.length > 0 &&
      typeof rootAgentId === 'string' &&
      rootAgentId.length > 0 &&
      agentId !== rootAgentId &&
      typeof actor.depth === 'number' &&
      actor.depth > 0 &&
      Number.isInteger(actor.lifetime) &&
      actor.lifetime > 0
    )
  }

  // The runtime replays live actors on late subscribe and dedupes per (agentId, lifetime).
  // This is the SAME lifetime the gateway published; the probe never derives lifetime/depth
  // from a bare agent/created event.
  function handleActorLive(payload) {
    if (!active || !payload) return
    const actor = payload.actor && typeof payload.actor === 'object' ? payload.actor : payload
    if (!isTrustedSubagent(actor)) return
    actorByKey.set(actor.agentId + '\u001f' + actor.lifetime, {
      trust: 'trusted',
      agentId: actor.agentId,
      rootAgentId: actor.rootAgentId,
      depth: actor.depth,
      lifetime: actor.lifetime,
    })
  }

  function handleMode(payload) {
    if (!active || !payload) return
    const rootId = typeof payload.rootId === 'string' ? payload.rootId : null
    const selected = activeRootId()
    if (rootId && typeof selected === 'string' && selected !== rootId) return
    const next = {
      rootId,
      enabled: payload.enabled === true,
      task: typeof payload.task === 'string' ? payload.task : null,
    }
    const changed =
      !lastMode || lastMode.rootId !== next.rootId || lastMode.task !== next.task || lastMode.enabled !== next.enabled
    lastMode = next
    // Mode switch (enable/disable, task change or root switch) invalidates every pointer and
    // every request id from the previous epoch.
    if (changed || !next.enabled) handleReset()
  }

  function handleActorDisposed(payload) {
    if (!active || !payload) return
    const key = typeof payload.agentId === 'string' ? payload.agentId + '\u001f' + payload.lifetime : null
    if (key) {
      ordinalByKey.delete(key)
      actorByKey.delete(key)
    }
    // The runtime forwards this to pointerWriter.dispose(actor) when attached. Without that hook
    // we release here, still keyed by (agentId, lifetime) so a new lifetime is never touched.
    if (!attachedWriter) {
      const actor = {
        trust: 'trusted',
        agentId: payload.agentId,
        rootAgentId: payload.rootId != null ? payload.rootId : payload.rootAgentId,
        depth: payload.depth,
        lifetime: payload.lifetime,
      }
      if (isTrustedSubagent(actor)) safeCall(() => writer.dispose(actor))
    }
    // The released row must stay in the file for releaseMs so the renderer can finish its tail
    // animation; the sweep removes it afterwards (the interval is the backstop).
    scheduleSweep()
  }

  function subscribe(type, handler) {
    if (!runtime || typeof runtime.subscribe !== 'function') return
    try {
      const off = runtime.subscribe(type, handler)
      if (typeof off === 'function') unsubscribe.push(off)
    } catch {
      /* ignore */
    }
  }

  subscribe('actor-live', handleActorLive)
  subscribe('action', handleAction)
  subscribe('reset', handleReset)
  subscribe('mode', handleMode)
  subscribe('actor-disposed', handleActorDisposed)

  if (runtime && typeof runtime.attachPointerWriter === 'function') {
    detachWriter = safeCall(() => runtime.attachPointerWriter(writer))
    attachedWriter = typeof detachWriter === 'function'
  }

  function onCreated(payload) {
    const agent = payload && payload.agent ? payload.agent : payload
    if (!isAgent(agent) || agentById.has(agent.id)) return
    if (!shouldTrackAgent(agent, ctx)) return
    agentById.set(agent.id, agent)
    startHelper()
  }

  function onDisposed(payload) {
    const agent = payload && payload.agent ? payload.agent : payload
    if (isAgent(agent)) agentById.delete(agent.id)
    // Actual pointer removal is epoch-keyed and driven by runtime.publishActorDisposed(actor)
    // -> pointerWriter.dispose(actor); a bare lifecycle id has no lifetime, so we never guess one
    // here (the fallback above runs only before the runtime's writer hook is attached).
    scheduleSweep()
  }

  const bindCreated = bind(ctx, 'agent/created', onCreated)
  const bindDisposed = bind(ctx, 'agent/disposed', onDisposed)
  if (bindCreated) cleanups.push(bindCreated)
  if (bindDisposed) cleanups.push(bindDisposed)

  interval = setInterval(() => {
    if (!active) return
    safeCall(() => writer.sweep())
  }, Math.max(200, Math.floor(releaseMs + releaseSettleMs) + 120))
  if (interval && typeof interval.unref === 'function') interval.unref()

  startHelper()
}

function bind(ctx, type, handler) {
  if (!ctx || typeof ctx.on !== 'function') return null
  try {
    const off = ctx.on(type, handler)
    return typeof off === 'function' ? off : null
  } catch {
    return null
  }
}

function logWarn(ctx, message) {
  safeCall(() => {
    const logger = ctx && ctx.logger
    if (logger && typeof logger.warn === 'function') logger.warn(message)
  })
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function safeCall(fn) {
  try {
    return fn()
  } catch {
    return null
  }
}
