import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installActivity } from '../plugin/lib/activity.mjs'

function createRuntime() {
  const modes = new Map()
  const modeListeners = new Set()
  const actionListeners = new Set()
  let selected = null
  const rt = {
    disposed: 0,
    unsubs: 0,
    activeRootId() { return selected },
    getMode(rootId) {
      return modes.get(rootId) || { rootId, enabled: false, task: '', epoch: 1 }
    },
    publishMode(rootId, patch) {
      const before = modes.get(rootId) || { rootId, enabled: false, task: '', epoch: 1 }
      const next = Object.assign({}, before, patch)
      if (patch && patch.enabled === true) selected = rootId
      if (next.enabled !== before.enabled || next.task !== before.task) next.epoch = before.epoch + 1
      modes.set(rootId, next)
      for (const fn of Array.from(modeListeners)) { try { fn({ rootId, enabled: next.enabled, task: next.task, epoch: next.epoch }) } catch {} }
      return next
    },
    emitAction(evt) {
      for (const fn of Array.from(actionListeners)) { try { fn(evt) } catch {} }
      return rt
    },
    subscribe(type, fn) {
      const set = type === 'mode' ? modeListeners : (type === 'action' ? actionListeners : null)
      if (!set || typeof fn !== 'function') return () => {}
      set.add(fn)
      return () => { if (set.delete(fn)) rt.unsubs += 1 }
    },
    publishRootThinking(rootId, patch) {
      const mode = modes.get(rootId)
      if (!mode || !mode.enabled) return null
      mode.thinking = Object.assign({}, mode.thinking, patch)
      return mode.thinking
    },
    dispose() { rt.disposed += 1 },
  }
  return rt
}

function createHost(file, runtime) {
  const handlers = new Map()
  const ctx = {
    subagents: { rootOf(agent) { return { id: (agent && (agent.rootId || (agent.session && agent.session.id))) || 'root-1' } } },
    get(name) { return name === 'subagents' ? ctx.subagents : undefined },
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
      return () => {}
    },
  }
  const activity = installActivity(ctx, file, {
    getSettings: () => ({ overlayEnabled: true }),
    getLocale: () => 'zh',
    getMultiMouse: () => runtime,
  })
  const emit = async (event, ...args) => {
    const out = []
    for (const fn of handlers.get(event) || []) out.push(await fn(...args))
    return out
  }
  return { ctx, emit, activity }
}

function readBody(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

function flush(host) {
  host.activity.publish()
}

function rootAgent() { return { rootId: 'root-1', session: { id: 'root-1' } } }
function childAgent() { return { rootId: 'root-1', session: { id: 'child-a' } } }
function desktopExec(agent) {
  return { name: 'mcp__evolution-computer-use__desktop', arguments: '{}', agent: Object.assign({}, agent, { phase: { kind: 'running', turn: 1 } }) }
}
async function desktopCall(host, agent) {
  return host.emit('tools/execute', desktopExec(agent), async () => ({}))
}

function execFor(agent, name, turn = 1) {
  return { name: name, arguments: '{}', agent: Object.assign({}, agent, { phase: { kind: 'running', turn: turn } }) }
}

function deferredCall(host, agent, name, turn = 1) {
  let release
  const gate = new Promise(resolve => { release = resolve })
  const promise = host.emit('tools/execute', execFor(agent, name, turn), () => gate)
  return { promise: promise, release: () => { release({}); return promise } }
}

const tick = () => new Promise(resolve => setImmediate(resolve))

function useClock(t, start = 1_800_000_000_000) {
  const clock = { now: start }
  const original = Date.now
  Date.now = () => clock.now
  t.after(() => { Date.now = original })
  return clock
}

function childAgentWith(id) { return { rootId: 'root-1', session: { id: id } } }

async function rootStream(host, turn, text, attemptId = 'r' + turn) {
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: turn, step: 1, attemptId: attemptId } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: attemptId, chunk: { type: 'reasoning-delta', text: text } } })
  flush(host)
}

async function rootChunk(host, attemptId, text) {
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: attemptId, chunk: { type: 'reasoning-delta', text: text } } })
  flush(host)
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mm-activity-'))
  const file = join(dir, 'activity.json')
  const runtime = createRuntime()
  const host = createHost(file, runtime)
  t.after(async () => {
    try { await host.emit('dispose') } catch {}
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  return { dir, file, runtime, host }
}

test('opening multi-mouse hides a child owner immediately, then shows only root text', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  await desktopCall(host, childAgent())
  let body = readBody(file)
  assert.equal(body.sessionId, 'child-a', '普通模式下子 Agent 先占浮窗')
  await host.emit('session/event', { id: 'child-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } })
  body = readBody(file)
  assert.equal(body.sessionId, 'child-a', '子 Agent 回合结束后处于 linger')
  assert.ok(body.lingerUntil > 0)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  body = readBody(file)
  assert.equal(body.active, false)
  assert.equal(body.sessionId, null, '开启多鼠标当下就清掉子 Agent owner')
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 1, step: 1, attemptId: 'r1' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r1', chunk: { type: 'reasoning-delta', text: 'ROOT-THINK' } } })
  flush(host)
  body = readBody(file)
  assert.equal(body.sessionId, 'root-1')
  assert.ok(body.progress.reasoning.includes('ROOT-THINK'))
  await host.emit('dispose')
  rmSync(dir, { recursive: true, force: true })
})

test('root without desktop still shows main thought; child real action never becomes the owner', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 1, step: 1, attemptId: 'r1' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r1', chunk: { type: 'reasoning-delta', text: 'ROOT-THINK' } } })
  flush(host)
  await desktopCall(host, childAgent())
  const body = readBody(file)
  assert.equal(body.sessionId, 'root-1')
  assert.ok(body.progress.reasoning.includes('ROOT-THINK'))
  assert.equal(body.progress.action, '', '子 Agent 的动作不能写进 root 主思考')
  await host.emit('dispose')
  rmSync(dir, { recursive: true, force: true })
})

test('root text is not polluted by child streams', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 1, step: 1, attemptId: 'r1' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r1', chunk: { type: 'reasoning-delta', text: 'ROOT-THINK' } } })
  flush(host)
  await host.emit('agent/assistant-stream', { agent: childAgent(), frame: { type: 'start', turn: 1, step: 1, attemptId: 'c1' } })
  await host.emit('agent/assistant-stream', { agent: childAgent(), frame: { type: 'chunk', attemptId: 'c1', chunk: { type: 'reasoning-delta', text: 'CHILD-SECRET' } } })
  flush(host)
  const body = readBody(file)
  assert.ok(body.progress.reasoning.includes('ROOT-THINK'))
  assert.equal(body.progress.reasoning.includes('CHILD-SECRET'), false)
  await host.emit('dispose')
  rmSync(dir, { recursive: true, force: true })
})

test('turning multi-mouse off clears the root-only thought and restores normal owner behavior', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 1, step: 1, attemptId: 'r1' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r1', chunk: { type: 'reasoning-delta', text: 'ROOT-THINK' } } })
  flush(host)
  runtime.publishMode('root-1', { enabled: false })
  let body = readBody(file)
  assert.equal(body.active, false)
  assert.equal(body.sessionId, null, '关闭后多鼠标专用的 root-only 浮窗立即收起')
  await desktopCall(host, childAgent())
  body = readBody(file)
  assert.equal(body.sessionId, 'child-a', 'off 模式恢复原有：真实桌面动作可以重新占浮窗')
  await host.emit('dispose')
  rmSync(dir, { recursive: true, force: true })
})

test('root turn/end keeps the main thought alive in multi mode until the idle window, but not in normal mode', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  const clock = useClock(t)
  // 普通模式：回合结束进入 20 秒 linger，随后 owner 清空。
  await desktopCall(host, childAgent())
  await host.emit('session/event', { id: 'child-a' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } })
  let body = readBody(file)
  assert.equal(body.active, false)
  assert.ok(body.lingerUntil > 0, '普通模式回合结束只 linger')
  // 多鼠标模式：主思考不因回合结束消失（任务还在继续）。
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 2, step: 1, attemptId: 'r2' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r2', chunk: { type: 'reasoning-delta', text: 'ROOT-THINK-2' } } })
  flush(host)
  await host.emit('session/event', { id: 'root-1' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'done' } } })
  body = readBody(file)
  assert.equal(body.active, true, '多鼠标模式回合结束仍保留主思考')
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.progress.status, 'done')
  assert.equal(body.lingerUntil, undefined)
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true, 'the multi root frame stays through the idle window')
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false, 'and hides after 30 seconds without a computer action')
  await host.emit('dispose')
  rmSync(dir, { recursive: true, force: true })
})

test('switching task epoch drops the previous main thought text', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '任务一' })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 1, step: 1, attemptId: 'r1' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r1', chunk: { type: 'reasoning-delta', text: 'OLD-TASK-THINK' } } })
  flush(host)
  runtime.publishMode('root-1', { task: '任务二' })
  let body = readBody(file)
  assert.equal(body.active, false, '换任务时旧主思考立即清掉')
  assert.equal(body.progress, undefined)
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 3, step: 1, attemptId: 'r3' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r3', chunk: { type: 'reasoning-delta', text: 'NEW-TASK-THINK' } } })
  flush(host)
  body = readBody(file)
  assert.ok(body.progress.reasoning.includes('NEW-TASK-THINK'))
  assert.equal(body.progress.reasoning.includes('OLD-TASK-THINK'), false)
  await host.emit('dispose')
  rmSync(dir, { recursive: true, force: true })
})

test('disposing activity unsubscribes its mode and action listeners and never disposes the shared runtime', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  await host.emit('dispose')
  assert.equal(runtime.disposed, 0, 'the settings plugin never disposes the shared runtime')
  assert.equal(runtime.unsubs, 2, 'both the mode and the action listener are released')
  const snapshot = readFileSync(file, 'utf8')
  runtime.emitAction({ rootId: 'root-1', agentId: 'child-a', depth: 1, requestId: 'req-after-dispose', phase: 'executing', kind: 'move', seq: 1, lifetime: 1 })
  assert.equal(readFileSync(file, 'utf8'), snapshot, 'a disposed plugin no longer reacts to runtime actions')
  rmSync(dir, { recursive: true, force: true })
})

test('a child runtime action wakes the root frame without borrowing child text', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await host.emit('agent/assistant-stream', { agent: childAgent(), frame: { type: 'start', turn: 4, step: 1, attemptId: 'c4' } })
  await host.emit('agent/assistant-stream', { agent: childAgent(), frame: { type: 'chunk', attemptId: 'c4', chunk: { type: 'reasoning-delta', text: 'CHILD-SECRET' } } })
  flush(host)
  assert.equal(readBody(file).active, false, 'a child stream alone never opens the root frame in multi-mouse mode')
  runtime.emitAction({ rootId: 'root-1', agentId: 'child-a', depth: 1, requestId: 'req-1', phase: 'executing', kind: 'move', seq: 1, lifetime: 1 })
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, true, 'a trusted child runtime action opens the root frame itself')
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.indicator, true, 'the in-flight child desktop action shows the activity indicator')
  assert.equal(body.turn, null, 'no child turn may be borrowed for the root frame')
  assert.ok(body.progress, 'the root frame keeps an empty progress object for later root text')
  assert.ok(!body.progress.action, 'a child action never writes the root action label')
  assert.ok(!body.progress.reasoning, 'a child action never writes root reasoning')
  assert.equal(JSON.stringify(body).includes('CHILD-SECRET'), false, 'child text never leaks into the activity body')
  rmSync(dir, { recursive: true, force: true })
})

test('repeated phases hold the root frame once and the done phase hands it back to the idle rule', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  const action = (phase, seq, requestId = 'req-1') => runtime.emitAction({ rootId: 'root-1', agentId: 'child-a', depth: 1, requestId: requestId, phase: phase, kind: 'move', seq: seq, lifetime: 1 })
  action('executing', 1)
  flush(host)
  assert.equal(readBody(file).active, true)
  action('approaching', 2)
  action('progress', 3)
  flush(host)
  assert.equal(readBody(file).active, true, 'repeated phases for one request never double count the hold')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true, 'a request that never reported done outlives the idle window')
  action('succeeded', 4)
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, true, 'done ends the operation but the frame still follows the idle rule')
  assert.equal(body.indicator, true)
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true, 'one millisecond before the idle window the frame is still up')
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false, 'exactly one idle window after the last operation the frame hides')
  action('succeeded', 5)
  flush(host)
  assert.equal(readBody(file).active, false, 'a repeated done phase neither reactivates the frame nor throws')
  action('executing', 1, 'req-2')
  flush(host)
  body = readBody(file)
  assert.equal(body.active, true, 'a new child request can wake the frame again once the map is cleared')
  assert.equal(body.sessionId, 'root-1')
  rmSync(dir, { recursive: true, force: true })
})

test('actions that are not a trusted child request never wake the root frame', async (t) => {
  const { dir, file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  const ignored = [
    { rootId: 'root-1', agentId: 'child-a', depth: 0, requestId: 'req-1', phase: 'executing', kind: 'move', seq: 1, lifetime: 1 },
    { rootId: 'root-1', agentId: 'root-1', depth: 1, requestId: 'req-2', phase: 'executing', kind: 'click', seq: 1, lifetime: 1 },
    { rootId: 'root-2', agentId: 'child-a', depth: 1, requestId: 'req-3', phase: 'executing', kind: 'move', seq: 1, lifetime: 1 },
    { rootId: 'root-1', agentId: 'child-a', depth: 1, requestId: '', phase: 'executing', kind: 'move', seq: 1, lifetime: 1 },
    {},
  ]
  for (const evt of ignored) {
    runtime.emitAction(evt)
    flush(host)
    assert.equal(readBody(file).active, false, 'only a trusted direct-child request on the selected root counts')
    assert.equal(readBody(file).sessionId, null)
  }
  runtime.publishMode('root-1', { enabled: false })
  runtime.emitAction({ rootId: 'root-1', agentId: 'child-a', depth: 1, requestId: 'req-9', phase: 'executing', kind: 'move', seq: 1, lifetime: 1 })
  flush(host)
  assert.equal(readBody(file).active, false, 'a disabled multi-mouse root ignores child actions')
  assert.equal(readBody(file).sessionId, null)
  rmSync(dir, { recursive: true, force: true })
})

test('overlapping child desktop and page work keeps the root frame visible across the idle window', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  const desktop = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop')
  const page = deferredCall(host, childAgentWith('child-b'), 'mcp__evolution-computer-use__page_read')
  await tick()
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, true, 'a trusted child desktop action must open the root frame itself')
  assert.equal(body.sessionId, 'root-1')
  assert.ok(body.turn === null || body.turn === undefined, 'no child turn may be borrowed for the root frame')
  assert.ok(body.progress, 'the root frame has an empty progress object for later root text')
  assert.ok(!body.progress.action, 'a child action never writes the root action label')
  assert.equal(body.indicator, true, 'the running child desktop action shows the activity indicator')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true, 'two in-flight actions outlive the idle window')
  await rootStream(host, 1, 'ROOT-THINK')
  body = readBody(file)
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.turn, 1)
  assert.ok(body.progress.reasoning.includes('ROOT-THINK'))
  await desktop.release()
  body = readBody(file)
  assert.equal(body.active, true, 'one remaining page action keeps the frame alive')
  assert.equal(body.indicator, true, 'the desktop indicator stays until the frame hides; the page-only remainder never turns it off by itself')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true)
  await page.release()
  body = readBody(file)
  assert.equal(body.active, true, 'the last completion still has the normal idle window')
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false, 'after the last action and 30 seconds the frame hides')
})

test('a child page action alone never turns on the desktop indicator', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await rootStream(host, 1, 'ROOT-THINK')
  const page = deferredCall(host, childAgentWith('child-b'), 'mcp__evolution-computer-use__page_read')
  await tick()
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, true)
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.turn, 1)
  assert.equal(body.indicator, false)
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true, 'the page action holds the frame past the idle window')
  await page.release()
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
})

test('ordinary root text and ordinary tools never refresh the idle window nor revive a dormant frame', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await rootStream(host, 1, 'ROOT-OLD')
  clock.now += 29_000
  await rootChunk(host, 'r1', '-MORE')
  await host.emit('tools/execute', execFor(rootAgent(), 'read', 1), async () => ({}))
  flush(host)
  assert.equal(readBody(file).active, true, 'still inside the idle window')
  clock.now += 2_000
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, false, 'ordinary text and non-computer tools do not extend the idle window')
  assert.equal(body.sessionId, null)
  await rootChunk(host, 'r1', '-AFTER')
  await host.emit('tools/execute', execFor(rootAgent(), 'read', 1), async () => ({}))
  flush(host)
  body = readBody(file)
  assert.equal(body.active, false, 'an ordinary root stream cannot revive a dormant frame')
  assert.equal(body.sessionId, null)
  const wake = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop')
  await tick()
  flush(host)
  body = readBody(file)
  assert.equal(body.active, true, 'a new trusted child desktop action wakes the root frame')
  assert.equal(body.sessionId, 'root-1')
  assert.ok((body.progress.reasoning || '').includes('ROOT-OLD'), 'the dormant root text survives the wake')
  await wake.release()
})

test('a root turn end never closes the frame while a child action is still in flight', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await rootStream(host, 1, 'ROOT-THINK')
  const child = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop')
  await tick()
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true)
  await host.emit('session/event', { id: 'root-1' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'done' } } })
  let body = readBody(file)
  assert.equal(body.active, true, 'turn/end only marks the progress, it does not hide an in-flight frame')
  assert.equal(body.progress.status, 'done')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true, 'the in-flight child action still holds the frame')
  await child.release()
  body = readBody(file)
  assert.equal(body.active, true)
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false, 'after the last action the done frame hides on the idle window')
})

test('turning multi mode off drops the root frame and an older child completion cannot revive it', async (t) => {
  const { file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await rootStream(host, 1, 'ROOT-THINK')
  const child = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop')
  await tick()
  runtime.publishMode('root-1', { enabled: false })
  let body = readBody(file)
  assert.equal(body.active, false, 'off hides the multi root frame immediately')
  assert.equal(body.sessionId, null)
  await child.release()
  flush(host)
  body = readBody(file)
  assert.equal(body.active, false, 'the old child finally must not revive the closed root frame')
  assert.equal(body.sessionId, null)
})

test('changing the multi task epoch drops the root frame and an older child completion cannot revive it', async (t) => {
  const { file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '任务一' })
  await rootStream(host, 1, 'OLD-THINK')
  const child = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop')
  await tick()
  runtime.publishMode('root-1', { task: '任务二' })
  let body = readBody(file)
  assert.equal(body.active, false, 'a task epoch change hides the previous root frame immediately')
  assert.equal(body.sessionId, null)
  await child.release()
  flush(host)
  body = readBody(file)
  assert.equal(body.active, false, 'the old child finally belongs to the old epoch')
  assert.equal(body.sessionId, null)
  await rootStream(host, 2, 'NEW-THINK', 'r2')
  body = readBody(file)
  assert.equal(body.sessionId, 'root-1')
  assert.ok(body.progress.reasoning.includes('NEW-THINK'))
  assert.equal(body.progress.reasoning.includes('OLD-THINK'), false, 'old epoch text does not leak into the new frame')
})

test('a root turn change keeps the in-flight child count and its idle window', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await rootStream(host, 1, 'TURN-ONE')
  const child = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__page_read')
  await tick()
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'start', turn: 2, step: 1, attemptId: 'r2' } })
  await host.emit('agent/assistant-stream', { agent: rootAgent(), frame: { type: 'chunk', attemptId: 'r2', chunk: { type: 'reasoning-delta', text: 'TURN-TWO' } } })
  clock.now += 30_001
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, true, 'the child action still holds the frame across a root turn change')
  assert.equal(body.sessionId, 'root-1')
  await child.release()
  body = readBody(file)
  assert.equal(body.active, true)
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false, 'the idle window starts at the last real computer action, not at turn text')
})

test('a child stream never writes or wakes the root frame, but a child desktop action does', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  await rootStream(host, 1, 'ROOT-OLD')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, false, 'the root frame went dormant without computer actions')
  await host.emit('agent/assistant-stream', { agent: childAgentWith('child-a'), frame: { type: 'start', turn: 1, step: 1, attemptId: 'c1' } })
  await host.emit('agent/assistant-stream', { agent: childAgentWith('child-a'), frame: { type: 'chunk', attemptId: 'c1', chunk: { type: 'reasoning-delta', text: 'CHILD-SECRET' } } })
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, false, 'child text cannot revive the dormant root frame')
  assert.equal(body.sessionId, null)
  const wake = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop')
  await tick()
  flush(host)
  body = readBody(file)
  assert.equal(body.active, true, 'a real child desktop action wakes the frame')
  assert.equal(body.sessionId, 'root-1')
  const reasoning = body.progress.reasoning || ''
  assert.ok(reasoning.includes('ROOT-OLD'))
  assert.equal(reasoning.includes('CHILD-SECRET'), false, 'child reasoning never enters the main thought')
  await wake.release()
})


function rootAgentTurn(turn) {
  return { rootId: 'root-1', session: { id: 'root-1' }, phase: { kind: 'running', turn: turn } }
}

test('a stale child completion after a task epoch change must not decrement the new owner in-flight count', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  // 普通模式：root 与直接子 Agent 各一笔动作，都挂在同一个普通 owner 上。
  const rootCall = deferredCall(host, rootAgentTurn(1), 'mcp__evolution-computer-use__desktop', 1)
  await tick()
  flush(host)
  assert.equal(readBody(file).active, true)
  const childA = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop', 1)
  await tick()
  flush(host)
  assert.equal(readBody(file).active, true, 'two normal-mode actions keep the frame up')
  // 开启多鼠标任务，再切换一次任务（epoch++）：旧 owner 必须当场丢弃。
  runtime.publishMode('root-1', { enabled: true, task: '任务一' })
  runtime.publishMode('root-1', { enabled: true, task: '任务二' })
  const childB = deferredCall(host, childAgentWith('child-b'), 'mcp__evolution-computer-use__desktop', 1)
  await tick()
  flush(host)
  let body = readBody(file)
  assert.equal(body.active, true)
  assert.equal(body.sessionId, 'root-1')
  // 旧两笔此时才结束：它们的 finally 只能收旧 owner 的计数，绝不能扣新 owner 的 ops。
  await childA.release()
  await rootCall.release()
  flush(host)
  clock.now += 30_001
  flush(host)
  body = readBody(file)
  assert.equal(body.active, true, 'the new owner still has an action in flight, so the idle window cannot expire it')
  assert.equal(body.sessionId, 'root-1')
  await childB.release()
  body = readBody(file)
  assert.equal(body.active, true)
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true, 'the idle window starts at the last real action of the new owner')
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
})

test('a new ordinary turn does not restart the idle window after the last computer action', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  // root 自己的第 1 回合动电脑：owner.turn=1，lastOpAt 从这一刻算。
  const rootCall = deferredCall(host, rootAgentTurn(1), 'mcp__evolution-computer-use__desktop', 1)
  await tick()
  flush(host)
  assert.equal(readBody(file).active, true)
  await rootCall.release()
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 20_000
  flush(host)
  assert.equal(readBody(file).active, true, '20 seconds without actions is still inside the idle window')
  // 第 2 回合只流普通文本：不得把 30 秒空闲窗口从此刻重新开始。
  await rootStream(host, 2, 'TURN-TWO')
  clock.now += 11_000
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, false, 'a new ordinary turn must not restart the 30 second idle window')
  assert.equal(body.sessionId, null)
})

test('the first child action cannot borrow the child early text when the root lifecycle cannot be resolved', async (t) => {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  // 先把子 Agent 同回合的文本存在早期表里（此时还没有多鼠标 owner）。
  await host.emit('agent/assistant-stream', { agent: childAgentWith('child-a'), frame: { type: 'start', turn: 7, step: 1, attemptId: 'c7' } })
  await host.emit('agent/assistant-stream', { agent: childAgentWith('child-a'), frame: { type: 'chunk', attemptId: 'c7', chunk: { type: 'reasoning-delta', text: 'CHILD-SECRET' } } })
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  // 第一次 rootOf 给出真实 root，第二次模拟宿主生命周期已失效：只能建立空根框，不能引用子 Agent 的早期文本。
  let calls = 0
  host.ctx.subagents.rootOf = () => {
    calls += 1
    if (calls === 1) return { id: 'root-1', session: { id: 'root-1' }, phase: { kind: 'running', turn: 7 } }
    throw new Error('the agent lifecycle is gone')
  }
  const child = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop', 1)
  await tick()
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, true)
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.turn, null)
  assert.equal(calls, 2)
  assert.ok(!body.progress.action, 'a child action never writes the root action label')
  assert.ok(!JSON.stringify(body.progress).includes('CHILD-SECRET'), 'the child early text never becomes the root frame text')
  await child.release()
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
})

async function seedChildSevenAndSelectRoot(t) {
  const { file, runtime, host } = setup(t)
  const clock = useClock(t)
  await host.emit('agent/assistant-stream', { agent: childAgentWith('child-a'), frame: { type: 'start', turn: 7, step: 1, attemptId: 'w7' } })
  await host.emit('agent/assistant-stream', { agent: childAgentWith('child-a'), frame: { type: 'chunk', attemptId: 'w7', chunk: { type: 'reasoning-delta', text: 'CHILD-SECRET' } } })
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  return { file, host, clock }
}

async function assertEmptyRootFrame(file, host, clock, calls) {
  const child = deferredCall(host, childAgentWith('child-a'), 'mcp__evolution-computer-use__desktop', 1)
  await tick()
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, true)
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.turn, null, 'an unverified candidate phase must never become the root turn')
  assert.equal(calls(), 2)
  assert.ok(!body.progress.action, 'a child action never writes the root action label')
  assert.ok(!JSON.stringify(body.progress).includes('CHILD-SECRET'), 'the child early text never becomes the root frame text')
  await child.release()
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
}

test('a candidate root id that does not match the selected root is discarded even when its session does', async (t) => {
  const { file, host, clock } = await seedChildSevenAndSelectRoot(t)
  // 第一次 rootOf 给出真实 root；第二次给出 child-a 的 id，但 session 与 phase 都像 root。
  let calls = 0
  host.ctx.subagents.rootOf = () => {
    calls += 1
    if (calls === 1) return { id: 'root-1', session: { id: 'root-1' }, phase: { kind: 'running', turn: 7 } }
    return { id: 'child-a', session: { id: 'root-1' }, phase: { kind: 'running', turn: 7 } }
  }
  await assertEmptyRootFrame(file, host, clock, () => calls)
})

test('a candidate root id that matches but carries the child session is discarded before its phase is read', async (t) => {
  const { file, host, clock } = await seedChildSevenAndSelectRoot(t)
  // 第一次 rootOf 给出真实 root；第二次 id 恰好是 root-1，但 session 是子 Agent：
  // id 与 session 必须同时匹配才能取 phase，否则空根框的 turn 只能是 null。
  let calls = 0
  host.ctx.subagents.rootOf = () => {
    calls += 1
    if (calls === 1) return { id: 'root-1', session: { id: 'root-1' }, phase: { kind: 'running', turn: 7 } }
    return { id: 'root-1', session: { id: 'child-a' }, phase: { kind: 'running', turn: 7 } }
  }
  await assertEmptyRootFrame(file, host, clock, () => calls)
})

test('a bare desktop tool name drives the main frame and its action label', async (t) => {
  const { file, host } = setup(t)
  const clock = useClock(t)
  const call = deferredCall(host, rootAgent(), 'desktop', 1)
  await tick()
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, true, 'a bare desktop name is a real computer action')
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.turn, 1)
  assert.equal(body.indicator, true, 'a desktop action counts as keyboard/mouse activity')
  assert.equal(body.progress.tool, 'desktop', 'the frame names the bare tool as-is')
  assert.equal(body.progress.action, '操作电脑', 'the bare desktop tool gets its human action label')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true, 'an in-flight desktop action holds the frame past the idle window')
  await call.release()
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
})

test('a bare page_click tool name counts as a page action with the page label', async (t) => {
  const { file, host } = setup(t)
  const clock = useClock(t)
  const call = deferredCall(host, rootAgent(), 'page_click', 1)
  await tick()
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, true, 'a bare page_click is a real computer action')
  assert.equal(body.sessionId, 'root-1')
  assert.equal(body.turn, 1)
  assert.equal(body.indicator, false, 'a page action runs in the background browser and is not keyboard/mouse activity')
  assert.equal(body.progress.tool, 'page_click', 'the frame names the bare page tool as-is')
  assert.equal(body.progress.action, '点击网页', 'a bare page_* keeps the page dictionary label')
  clock.now += 30_001
  flush(host)
  assert.equal(readBody(file).active, true, 'an in-flight page action holds the frame past the idle window')
  await call.release()
  clock.now += 29_999
  flush(host)
  assert.equal(readBody(file).active, true)
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
})

// 直接子 Agent：会话头声明 origin/parentSession，活动层只能靠这条链解析根（rootOf 不可用时）。
function childAgentWithHeader(id, parentSession) {
  return { session: { id: id, header: { origin: 'subagent', parentSession: parentSession } } }
}

// rootOf 缺失或抛错时，模拟宿主只能通过 agents.get(parentSession) 找回根对象。
function hostWithoutResidency(host, rootOf) {
  host.ctx.subagents = rootOf === undefined ? {} : { rootOf: rootOf }
  host.ctx.get = (name) => {
    if (name === 'subagents') return host.ctx.subagents
    // 真实宿主 Agent 一定有 id；parentRootOf 以 parent.id 认定父会话是根。
    if (name === 'agents') return { get: (id) => (String(id) === 'root-1' ? { ...rootAgent(), id: 'root-1' } : undefined) }
    return undefined
  }
}

async function assertChildDesktopResolvesRoot(t, rootOf) {
  const { file, runtime, host } = setup(t)
  runtime.publishMode('root-1', { enabled: true, task: '主任务' })
  hostWithoutResidency(host, rootOf)
  const child = childAgentWithHeader('child-a', 'root-1')
  // 子 Agent 自己的回合文本：既不能变成主框正文，也不能提供回合号。
  await host.emit('agent/assistant-stream', { agent: child, frame: { type: 'start', turn: 4, step: 1, attemptId: 'c4' } })
  await host.emit('agent/assistant-stream', { agent: child, frame: { type: 'chunk', attemptId: 'c4', chunk: { type: 'reasoning-delta', text: 'CHILD-SECRET' } } })
  const call = deferredCall(host, child, 'desktop', 4)
  await tick()
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, true, 'a direct child desktop action wakes the single root main frame')
  assert.equal(body.sessionId, 'root-1', 'the frame belongs to the root session, never the child session')
  assert.equal(body.indicator, true, 'a desktop action counts as keyboard/mouse activity')
  assert.equal(body.turn, null, 'the child turn (4) is never adopted as the root turn')
  assert.equal(body.turn === 4, false)
  assert.ok(!JSON.stringify(body.progress).includes('CHILD-SECRET'), 'child reasoning never enters the root frame')
  assert.ok(!body.progress.action, 'a child action never writes the root action label')
  await call.release()
}

test('bare lookalike tool names never activate the frame', async (t) => {
  const { file, host } = setup(t)
  const clock = useClock(t)
  await host.emit('tools/execute', execFor(rootAgent(), 'desktop_extra', 1), async () => ({}))
  await host.emit('tools/execute', execFor(rootAgent(), 'read_file', 1), async () => ({}))
  flush(host)
  const body = readBody(file)
  assert.equal(body.active, false, 'desktop_extra and read_file are not computer actions')
  assert.equal(body.sessionId, null)
  assert.ok(!body.progress, 'no main frame text is written for lookalike tools')
  clock.now += 1
  flush(host)
  assert.equal(readBody(file).active, false)
})

test('a direct child desktop action resolves the root session when rootOf is missing', async (t) => {
  await assertChildDesktopResolvesRoot(t, undefined)
})

test('a direct child desktop action resolves the root session when rootOf throws', async (t) => {
  await assertChildDesktopResolvesRoot(t, () => { throw new Error('agent has no active runtime owner') })
})
