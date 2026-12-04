import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { helperEnvironment, pointerLabel, shouldTrackAgent } from '../probes/desktop-multi-pointer/index.mjs'
import {
  createPointerStore,
  createPointerStateWriter,
  isTrackableActor,
  writeStateAtomic,
  DEFAULT_PALETTE,
  TERMINAL_PHASES,
  isTerminalPhase,
} from '../src/desktop/pointerState.ts'

function agent(id, header) {
  return { id, session: { header } }
}

test('root without subagent origin is never tracked', () => {
  assert.equal(shouldTrackAgent(agent('root', { origin: null }), {}), false)
})

test('direct and nested subagents are tracked', () => {
  assert.equal(shouldTrackAgent(agent('child', { origin: 'subagent' }), {}), true)
  assert.equal(shouldTrackAgent(agent('grandchild', { origin: 'subagent' }), {}), true)
})

test('fallback uses runtime root and excludes the root itself', () => {
  const child = agent('child', {})
  const root = agent('root', {})
  const ctx = { subagents: { rootOf: (value) => (value === child ? root : value) } }
  assert.equal(shouldTrackAgent(child, ctx), true)
  assert.equal(shouldTrackAgent(root, ctx), false)
})

test('pointer labels are stable and identify the agent', () => {
  assert.equal(pointerLabel(agent('abcdef123456', {}), 2), 'Agent 2 - abcdef')
  assert.equal(pointerLabel({}, 3), 'Agent 3')
})

test('overlay helper renders vector cursors, not text labels', () => {
  const script = readFileSync(fileURLToPath(new URL('../scripts/multi-pointer.ps1', import.meta.url)), 'utf8')
  const overlay = readFileSync(fileURLToPath(new URL('../scripts/windows-takeover.cs', import.meta.url)), 'utf8')
  assert.match(script, /MultiPointerOverlay/)
  assert.match(script, /windows-takeover\.cs/)
  assert.match(overlay, /class MultiPointerFrame/)
  // The live overlay paints vector cursors through DrawVisualsInto into a
  // persistent DIB-backed surface and presents it with UpdateLayeredWindow.
  // It must not fall back to the allocating Bitmap helper for live frames.
  assert.match(overlay, /PointerFrame\.DrawVisualsInto\(g, visuals, screen\)/)
  assert.match(overlay, /EnsureSurface\(\)/)
  assert.match(overlay, /Native\.CreateArgbDib\(/)
  assert.match(overlay, /persistent DIB/)
  assert.match(overlay, /UpdateLayeredWindow/)
  assert.doesNotMatch(overlay, /PointerFrame\.DrawVisuals\(visuals, screen\)/)
  assert.match(overlay, /class PointerVisual/)
  assert.match(overlay, /DrawArrow/)
})

// --- pointer state writer coverage (task-39) ------------------------------------------------

function makeClock(start = 1000) {
  let value = start
  return {
    now: () => value,
    set(next) {
      value = next
    },
    advance(ms) {
      value += ms
    },
  }
}

function makeActor(over = {}) {
  return {
    trust: 'trusted',
    agentId: 'a1',
    rootAgentId: 'root',
    depth: 1,
    lifetime: 1,
    ...over,
  }
}

function pt(x, y) {
  return { x, y }
}

function makeEvent(over = {}) {
  const base = {
    kind: 'desktop-action',
    requestId: 'req-1',
    seq: 1,
    phase: 'executing',
    actor: makeActor(),
    area: 'global',
    action: { kind: 'move' },
    space: 'physical',
    sampleMs: 1000,
    at: 1000,
  }
  const merged = { ...base, ...over }
  merged.actor = { ...base.actor, ...(over.actor || {}) }
  merged.action = { ...base.action, ...(over.action || {}) }
  return merged
}

function storeWith(clock, over = {}) {
  return createPointerStore({ now: clock.now, ...over })
}

function first(store) {
  return store.snapshot()[0]
}

function tempStatePath() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pointer-state-'))
  return { dir, statePath: join(dir, 'nested', 'state.json') }
}

function readState(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function tempFiles(dir) {
  return readdirSync(dir, { recursive: true })
    .map((name) => String(name))
    .filter((name) => name.endsWith('.tmp'))
}

function containsNull(value) {
  if (value === null) return true
  if (Array.isArray(value)) return value.some(containsNull)
  if (value && typeof value === 'object') return Object.values(value).some(containsNull)
  return false
}

test('only a trusted, non-root, stable-lifetime identity is drawable', () => {
  assert.equal(isTrackableActor(makeActor()), true)
  const rejected = [
    makeActor({ trust: 'legacy' }),
    makeActor({ trust: 'unknown' }),
    makeActor({ agentId: 'root', rootAgentId: 'root' }),
    makeActor({ depth: 0 }),
    makeActor({ depth: -1 }),
    makeActor({ lifetime: Number.NaN }),
    makeActor({ lifetime: Number.POSITIVE_INFINITY }),
    makeActor({ lifetime: 0 }),
    makeActor({ lifetime: 1.5 }),
    makeActor({ agentId: '' }),
    makeActor({ rootAgentId: '' }),
    null,
    'trusted',
  ]
  for (const actor of rejected) assert.equal(isTrackableActor(actor), false)

  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.spawn(makeActor({ trust: 'legacy' })), false)
  assert.equal(store.spawn(makeActor({ agentId: 'root', rootAgentId: 'root' })), false)
  assert.equal(store.ingest(makeEvent({ actor: makeActor({ trust: 'legacy' }), to: pt(300, 200) })), false)
  assert.equal(store.ingest(makeEvent({ actor: makeActor({ agentId: 'root', rootAgentId: 'root' }), to: pt(1, 2) })), false)
  assert.equal(store.ingest(makeEvent({ actor: makeActor({ lifetime: Number.NaN }), to: pt(3, 4) })), false)
  assert.equal(store.size(), 0)
})

test('spawn asks the renderer to anchor at the real cursor and never fabricates coordinates', () => {
  const store = storeWith(makeClock())
  assert.equal(store.spawn(makeActor()), true)
  const entry = first(store)
  assert.equal(entry.id, 'a1')
  assert.equal(entry.epoch, 1)
  assert.equal(entry.seq, 1)
  assert.equal(entry.sampleMs, 0)
  assert.equal(entry.motionMs, 0)
  assert.equal(entry.opacity, 1)
  assert.equal(entry.headingRestore, true)
  assert.equal(entry.cursorAnchor, 'spawn')
  assert.equal(entry.color, DEFAULT_PALETTE[0])
  assert.equal(entry.ordinal, 1)
  assert.equal(Object.prototype.hasOwnProperty.call(entry, 'x'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(entry, 'y'), false)
  assert.equal(store.spawn(makeActor()), false)
  assert.equal(store.size(), 1)
})

test('reusing an agent id with a new lifetime is epoch isolated', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.spawn(makeActor({ lifetime: 1 })), true)
  assert.equal(store.spawn(makeActor({ lifetime: 2 })), true)
  assert.equal(store.size(), 1)
  assert.equal(first(store).epoch, 2)
  // A late event from the old lifetime can never resurrect the old pointer.
  assert.equal(store.spawn(makeActor({ lifetime: 1 })), false)
  assert.equal(store.size(), 1)
  assert.equal(store.ingest(makeEvent({ actor: makeActor({ lifetime: 2 }), to: pt(500, 400), sampleMs: 1100 })), true)
  assert.equal(store.ingest(makeEvent({ actor: makeActor({ lifetime: 1 }), to: pt(100, 100), sampleMs: 1200 })), false)
  assert.equal(store.size(), 1)
  assert.equal(first(store).epoch, 2)
  assert.equal(first(store).x, 500)
  assert.equal(first(store).y, 400)
})

test('the first real target keeps the spawn anchor and later frames retarget from it', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  let entry = first(store)
  assert.equal(entry.x, 300)
  assert.equal(entry.y, 200)
  assert.equal(entry.seq, 2)
  assert.equal(entry.cursorAnchor, 'spawn')
  assert.equal(entry.opacity, 1)
  assert.equal(entry.sampleMs, 1000)
  assert.equal(Object.prototype.hasOwnProperty.call(entry, 'headingDeg'), false)

  assert.equal(store.ingest(makeEvent({ seq: 2, phase: 'progress', to: pt(320, 220), sampleMs: 1016 })), true)
  entry = first(store)
  assert.equal(entry.seq, 3)
  assert.equal(entry.sampleMs, 1016)
  assert.equal(entry.motionMs, 16)
  // Sticky: later frames keep asking the renderer to depart from the real cursor, so a poll that
  // lands after several writes still cannot pop the pointer onto its target.
  assert.equal(entry.cursorAnchor, 'spawn')
  assert.ok(Math.abs(entry.headingDeg - 45) < 1e-9)
  assert.equal(entry.path, undefined)
  assert.equal(store.size(), 1)
})

test('each progress event retargets from real progress instead of replaying a path', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.ingest(makeEvent({ seq: 1, to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(store.ingest(makeEvent({ seq: 2, phase: 'progress', to: pt(310, 205), sampleMs: 1016 })), true)
  assert.equal(store.ingest(makeEvent({ seq: 3, phase: 'progress', to: pt(330, 215), sampleMs: 1032 })), true)
  const entry = first(store)
  assert.equal(entry.seq, 4)
  assert.equal(entry.path, undefined)
  assert.equal(entry.x, 330)
  assert.equal(entry.y, 215)
  assert.equal(entry.sampleMs, 1032)
})

test('stale sequence numbers and older samples are ignored', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.ingest(makeEvent({ requestId: 'req-open', seq: 5, to: pt(300, 200), sampleMs: 2000 })), true)
  assert.equal(store.ingest(makeEvent({ requestId: 'req-open', seq: 3, to: pt(400, 400), sampleMs: 2100 })), false)
  let entry = first(store)
  assert.equal(entry.x, 300)
  assert.equal(entry.y, 200)
  assert.equal(store.ingest(makeEvent({ requestId: 'req-open', seq: 6, to: pt(410, 410), sampleMs: 1500 })), false)
  entry = first(store)
  assert.equal(entry.x, 300)
  assert.equal(entry.y, 200)
  assert.equal(store.ingest(makeEvent({ requestId: 'req-open', seq: 6, to: pt(310, 210), sampleMs: 2001 })), true)
  assert.equal(first(store).x, 310)
})

test('every terminal phase closes its request and rests at the last real target', () => {
  for (const phase of ['succeeded', 'cancelled', 'failed', 'uncertain']) {
    const clock = makeClock()
    const store = storeWith(clock)
    assert.equal(isTerminalPhase(phase), true)
    assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
    assert.equal(store.ingest(makeEvent({ phase, seq: 2, to: pt(400, 300), sampleMs: 1050 })), true)
    let entry = first(store)
    assert.equal(entry.x, 400, phase)
    assert.equal(entry.y, 300, phase)
    assert.equal(entry.opacity, 1, phase)
    assert.equal(entry.path, undefined, phase)
    assert.equal(entry.headingDeg, undefined, phase)
    assert.equal(store.ingest(makeEvent({ phase: 'progress', seq: 3, to: pt(500, 500), sampleMs: 1070 })), false, phase)
    entry = first(store)
    assert.equal(entry.x, 400, phase)
    assert.equal(entry.y, 300, phase)
  }
  assert.equal(TERMINAL_PHASES.size, 4)
  assert.equal(isTerminalPhase('queued'), false)
  assert.equal(isTerminalPhase('executing'), false)
  assert.equal(isTerminalPhase('progress'), false)
})

test('a terminal event without coordinates never leaves a ghost pointer', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.ingest(makeEvent({ phase: 'succeeded' })), false)
  assert.equal(store.size(), 0)
})

test('a terminal event without coordinates still closes an already-positioned pointer', () => {
  const clock = makeClock(1000)
  const store = storeWith(clock)
  assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(store.ingest(makeEvent({ seq: 2, phase: 'cancelled', sampleMs: 1016 })), true)
  assert.equal(first(store).x, 300)
  assert.equal(first(store).opacity, 1)
  // Post-terminal events for that requestId cannot resurrect motion.
  assert.equal(store.ingest(makeEvent({ seq: 3, phase: 'progress', to: pt(500, 500), sampleMs: 1032 })), false)
  assert.equal(first(store).x, 300)
})

test('queued/granted without coordinates neither draw nor retire the same lifetime', () => {
  const clock = makeClock(1000)
  const store = storeWith(clock)
  const actor = makeActor()
  assert.equal(store.ingest(makeEvent({ requestId: 'req-a', phase: 'queued', seq: 1 })), false)
  assert.equal(store.ingest(makeEvent({ requestId: 'req-a', phase: 'granted', seq: 2 })), false)
  assert.equal(store.size(), 0)
  assert.equal(store.has(actor), false)
  // The same request's first real point must still anchor normally (the key was not retired).
  assert.equal(
    store.ingest(makeEvent({ requestId: 'req-a', phase: 'approaching', seq: 3, from: pt(640, 480), sampleMs: 1100 })),
    true
  )
  const entry = first(store)
  assert.equal(entry.id, 'a1')
  assert.equal(entry.cursorAnchor, 'spawn')
  assert.equal(entry.x, 640)
  assert.equal(entry.y, 480)
  assert.equal(entry.seq, 2)
})

test('an unpositioned pending action never leaks into another pointer snapshot', (t) => {
  const { dir, statePath } = tempStatePath()
  try {
    const clock = makeClock(1000)
    const writer = createPointerStateWriter({ statePath, now: clock.now })
    const a = makeActor()
    const b = makeActor({ agentId: 'b1' })
    assert.equal(writer.ingest(makeEvent({ requestId: 'req-a', phase: 'queued', seq: 1, actor: a })), false)
    assert.equal(writer.store.size(), 0)
    assert.equal(existsSync(statePath), false)
    // A different pointer gets positioned: its first full snapshot must contain only itself.
    assert.equal(writer.ingest(makeEvent({ requestId: 'req-b', seq: 1, actor: b, to: pt(500, 400) })), true)
    const afterB = readState(statePath).pointers
    assert.deepEqual(afterB.map((row) => row.id), ['b1'])
    assert.equal(afterB[0].cursorAnchor, 'spawn')
    // A's first real target still writes a spawn anchor + target in ONE snapshot.
    clock.set(1100)
    assert.equal(
      writer.ingest(makeEvent({ requestId: 'req-a', phase: 'approaching', seq: 2, actor: a, to: pt(640, 480), sampleMs: 1100 })),
      true
    )
    const rows = readState(statePath).pointers
    assert.deepEqual(rows.map((row) => row.id).sort(), ['a1', 'b1'])
    const rowA = rows.find((row) => row.id === 'a1')
    assert.equal(rowA.cursorAnchor, 'spawn')
    assert.equal(rowA.x, 640)
    assert.equal(rowA.y, 480)
    assert.equal(rowA.motionMs, 200)
    assert.equal(containsNull(rows), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('several real writes before the native poll still leave the spawn anchor in the final document', (t) => {
  const { dir, statePath } = tempStatePath()
  try {
    const clock = makeClock(1000)
    const writer = createPointerStateWriter({ statePath, now: clock.now })
    const actor = makeActor()
    // The native renderer polls the file at ~16ms, so it can miss every intermediate snapshot and
    // only ever read the last one. Approaching + two progress rows land back to back here.
    assert.equal(writer.ingest(makeEvent({ phase: 'approaching', seq: 1, from: pt(640, 480), sampleMs: 1000 })), true)
    assert.equal(writer.ingest(makeEvent({ phase: 'executing', seq: 2, to: pt(700, 500), sampleMs: 1004 })), true)
    assert.equal(writer.ingest(makeEvent({ phase: 'progress', seq: 3, to: pt(760, 540), sampleMs: 1012 })), true)
    const rows = readState(statePath).pointers
    assert.equal(rows.length, 1)
    const row = rows[0]
    // The anchor must survive: the renderer still samples the real cursor and departs from it.
    assert.equal(row.cursorAnchor, 'spawn')
    assert.equal(row.x, 760)
    assert.equal(row.y, 540)
    assert.equal(row.seq, 4)
    assert.equal(row.sampleMs, 1012)
    // A progress row's motion is the real sample delta, clamped to [16, defaultMotionMs].
    assert.equal(row.motionMs, 16)
    // A later write is still an ordinary retarget and still keeps the anchor.
    assert.equal(writer.ingest(makeEvent({ phase: 'progress', seq: 4, to: pt(800, 560), sampleMs: 1028 })), true)
    const later = readState(statePath).pointers[0]
    assert.equal(later.cursorAnchor, 'spawn')
    assert.equal(later.x, 800)
    assert.equal(later.seq, 5)
    assert.deepEqual(tempFiles(dir), [])
    // Release overrides the anchor and is the only row that asks for a fresh sample.
    clock.set(1200)
    assert.equal(writer.release(actor), true)
    const fading = readState(statePath).pointers[0]
    assert.equal(fading.cursorAnchor, 'release')
    // Q9: the way home stays fully opaque; nothing fades on the way back.
    assert.equal(fading.opacity, 1)
    assert.equal(fading.x, 800)
    assert.equal(fading.y, 560)
    // The reverse tween keeps the row alive for motionMs + margin (1200 + 16 + 120 = 1336).
    assert.equal(writer.sweep(1335), false)
    assert.equal(writer.sweep(1336), true)
    assert.deepEqual(readState(statePath), { revision: 0, pointers: [] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('release asks the renderer to merge back to the real cursor and then disappears', () => {
  const clock = makeClock(1000)
  const store = storeWith(clock, { releaseMs: 200 })
  assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(store.release(makeActor()), true)
  const entry = first(store)
  assert.equal(entry.x, 300)
  assert.equal(entry.y, 200)
  // Q9: opaque until the merge lands on the real cursor.
  assert.equal(entry.opacity, 1)
  assert.equal(entry.cursorAnchor, 'release')
  assert.equal(entry.motionMs, 200)
  assert.equal(entry.seq, 3)
  assert.equal(store.sweep(1319), false)
  assert.equal(store.size(), 1)
  assert.equal(store.sweep(1320), true)
  assert.equal(store.size(), 0)
})

test('a pointer that never received a real coordinate is removed on release', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  assert.equal(store.spawn(makeActor()), true)
  assert.equal(store.release(makeActor()), true)
  assert.equal(store.size(), 0)
})

test('a released epoch never comes back after its row is swept', () => {
  const clock = makeClock(1000)
  const store = storeWith(clock, { releaseMs: 200 })
  assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(store.release(makeActor()), true)
  assert.equal(store.sweep(1320), true)
  assert.equal(store.size(), 0)
  // Same (id, epoch) must not resurrect: the renderer already removed that pointer.
  assert.equal(store.spawn(makeActor()), false)
  assert.equal(store.ingest(makeEvent({ seq: 9, to: pt(700, 700), sampleMs: 1300 })), false)
  assert.equal(store.size(), 0)
  // A new Agent lifetime is a new epoch and starts a fresh pointer.
  assert.equal(store.ingest(makeEvent({ actor: makeActor({ lifetime: 2 }), to: pt(700, 700), sampleMs: 1300 })), true)
  assert.equal(store.size(), 1)
  assert.equal(first(store).epoch, 2)
})

test('duplicate or unknown releases are ignored', () => {
  const clock = makeClock(1000)
  const store = storeWith(clock)
  assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(store.release(makeActor()), true)
  assert.equal(store.release(makeActor()), false)
  assert.equal(store.release(makeActor({ agentId: 'other' })), false)
  assert.equal(store.release(makeActor({ trust: 'legacy' })), false)
})

test('heading follows the real direction of travel', () => {
  const right = storeWith(makeClock())
  assert.equal(right.ingest(makeEvent({ to: pt(100, 100), sampleMs: 1000 })), true)
  assert.equal(right.ingest(makeEvent({ seq: 2, phase: 'progress', to: pt(200, 100), sampleMs: 1016 })), true)
  assert.ok(Math.abs(first(right).headingDeg - 0) < 1e-9)

  const down = storeWith(makeClock())
  assert.equal(down.ingest(makeEvent({ to: pt(100, 100), sampleMs: 1000 })), true)
  assert.equal(down.ingest(makeEvent({ seq: 2, phase: 'progress', to: pt(100, 200), sampleMs: 1016 })), true)
  assert.ok(Math.abs(first(down).headingDeg - 90) < 1e-9)
})

test('events from an older mode epoch are dropped before they can spawn', () => {
  const clock = makeClock()
  let current = 5
  const store = storeWith(clock, { modeEpoch: () => current })
  assert.equal(store.ingest(makeEvent({ epoch: 3, to: pt(300, 200) })), false)
  assert.equal(store.size(), 0)
  assert.equal(store.ingest(makeEvent({ epoch: 5, to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(first(store).x, 300)
  current = 6
  assert.equal(store.ingest(makeEvent({ epoch: 5, seq: 2, to: pt(400, 400), sampleMs: 1010 })), false)
  assert.equal(first(store).x, 300)
})

test('payload rows carry the documented native schema and no null values', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  const allowed = new Set([
    'id',
    'epoch',
    'label',
    'color',
    'x',
    'y',
    'seq',
    'sampleMs',
    'motionMs',
    'opacity',
    'ordinal',
    'headingRestore',
    'cursorAnchor',
    'headingDeg',
    'path',
    'phase',
  ])

  assert.equal(store.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  let doc = JSON.parse(store.payload())
  assert.equal(typeof doc.revision, 'number', 'the document always carries its hard-clear revision')
  assert.equal(Array.isArray(doc.pointers), true)
  assert.equal(doc.pointers.length, 1)
  let row = doc.pointers[0]
  for (const key of [
    'id',
    'epoch',
    'label',
    'color',
    'x',
    'y',
    'seq',
    'sampleMs',
    'motionMs',
    'opacity',
    'ordinal',
    'headingRestore',
    'cursorAnchor',
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(row, key), true, key)
  }
  assert.equal(row.x, 300)
  assert.equal(row.y, 200)
  assert.equal(row.cursorAnchor, 'spawn')
  assert.equal(typeof row.epoch, 'number')
  assert.equal(containsNull(row), false)

  assert.equal(store.ingest(makeEvent({ seq: 2, phase: 'progress', to: pt(340, 260), sampleMs: 1016 })), true)
  doc = JSON.parse(store.payload())
  assert.equal(doc.pointers.length, 1)
  row = doc.pointers[0]
  // A plain retarget: heading is present, no path (path would be followed from its first point).
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'headingDeg'), true)
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'path'), false)
  assert.equal(row.cursorAnchor, 'spawn')
  assert.equal(containsNull(row), false)
  for (const key of Object.keys(row)) assert.equal(allowed.has(key), true, key)
})

test('writer writes one atomic snapshot per action and leaves no temp files', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now })
  assert.equal(existsSync(statePath), false)
  writer.flush()
  assert.deepEqual(readState(statePath), { revision: 0, pointers: [] })

  assert.equal(writer.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  let doc = readState(statePath)
  assert.equal(doc.pointers.length, 1)
  assert.equal(doc.pointers[0].x, 300)
  assert.equal(doc.pointers[0].y, 200)
  assert.equal(doc.pointers[0].cursorAnchor, 'spawn')
  assert.deepEqual(tempFiles(dir), [])

  assert.equal(writer.ingest(makeEvent({ seq: 2, phase: 'progress', to: pt(320, 220), sampleMs: 1016 })), true)
  doc = readState(statePath)
  assert.equal(doc.pointers.length, 1)
  assert.equal(doc.pointers[0].x, 320)
  assert.equal(doc.pointers[0].seq, 3)
  assert.equal(doc.pointers[0].cursorAnchor, 'spawn')
  assert.deepEqual(tempFiles(dir), [])
})

test('the first row of a new pointer carries anchor and target in one snapshot', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now })
  const actor = makeActor()
  assert.equal(writer.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  const row = readState(statePath).pointers[0]
  assert.equal(row.cursorAnchor, 'spawn')
  assert.equal(row.x, 300)
  assert.equal(row.y, 200)
  // One write, and the anchor is still on the in-memory row afterwards (nothing consumes it).
  assert.equal(writer.store.get(actor).cursorAnchor, 'spawn')
})

test('writer.spawn writes an anchor-only row and the next target is ordinary', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now })
  const actor = makeActor()
  assert.equal(writer.spawn(actor, { label: 'Tester', color: '#123456' }), true)
  let row = readState(statePath).pointers[0]
  assert.equal(row.cursorAnchor, 'spawn')
  assert.equal(row.label, 'Tester')
  assert.equal(row.color, '#123456')
  assert.equal(Object.prototype.hasOwnProperty.call(row, 'x'), false)
  assert.equal(writer.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  row = readState(statePath).pointers[0]
  assert.equal(row.x, 300)
  assert.equal(row.seq, 2)
  assert.equal(row.cursorAnchor, 'spawn')
})

test('writer.release merges back to the cursor, then the sweep removes the row', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now, releaseMs: 200 })
  const actor = makeActor()
  assert.equal(writer.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(writer.release(actor), true)
  let row = readState(statePath).pointers[0]
  assert.equal(row.opacity, 1)
  assert.equal(row.cursorAnchor, 'release')
  assert.equal(row.x, 300)
  assert.equal(row.y, 200)
  clock.set(1200)
  assert.equal(writer.sweep(), false)
  clock.set(1320)
  assert.equal(writer.sweep(), true)
  assert.deepEqual(readState(statePath), { revision: 0, pointers: [] })
  assert.equal(writer.sweep(), false)
})

test('writer.clear removes every pointer and is idempotent', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now })
  assert.equal(writer.ingest(makeEvent({ to: pt(300, 200), sampleMs: 1000 })), true)
  assert.equal(
    writer.ingest(makeEvent({
      requestId: 'req-2',
      actor: makeActor({ agentId: 'a2' }),
      to: pt(500, 400),
      sampleMs: 1000,
    })),
    true,
  )
  assert.equal(readState(statePath).pointers.length, 2)
  assert.equal(writer.clear(), true)
  assert.deepEqual(readState(statePath), { revision: 1, pointers: [] })
  assert.equal(writer.clear(), false)
  assert.deepEqual(readState(statePath), { revision: 2, pointers: [] }, 'an empty clear still bumps the revision and writes it')
})

test('writer does not spawn or write for a terminal event without coordinates', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now })
  assert.equal(writer.ingest(makeEvent({ phase: 'succeeded' })), false)
  assert.equal(writer.store.size(), 0)
  assert.equal(existsSync(statePath), false)
})

test('an event with no request id cannot leave an unflushed anchor row', (t) => {
  const clock = makeClock(1000)
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const writer = createPointerStateWriter({ statePath, now: clock.now })
  assert.equal(writer.ingest(makeEvent({ requestId: '', to: pt(300, 200) })), false)
  assert.equal(writer.store.size(), 0)
  assert.equal(existsSync(statePath), false)
  // The same lifetime still draws once a valid event arrives.
  assert.equal(writer.ingest(makeEvent({ requestId: 'req-2', to: pt(300, 200) })), true)
  assert.equal(first(writer.store).id, 'a1')
})

test('writeStateAtomic replaces the target with exact bytes and no temp residue', (t) => {
  const { dir, statePath } = tempStatePath()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeStateAtomic(statePath, '{"pointers":[]}')
  assert.equal(readFileSync(statePath, 'utf8'), '{"pointers":[]}')
  writeStateAtomic(statePath, '{"pointers":[{"id":"a"}]}')
  assert.equal(readFileSync(statePath, 'utf8'), '{"pointers":[{"id":"a"}]}')
  assert.deepEqual(tempFiles(dir), [])
})

test('output seq strictly increases and sampleMs never decreases over one action', () => {
  const clock = makeClock()
  const store = storeWith(clock)
  const events = [
    makeEvent({ seq: 1, to: pt(100, 100), sampleMs: 1000 }),
    makeEvent({ seq: 2, phase: 'progress', to: pt(110, 105), sampleMs: 1016 }),
    makeEvent({ seq: 3, phase: 'progress', to: pt(130, 110), sampleMs: 1032 }),
    makeEvent({ seq: 4, phase: 'succeeded', to: pt(140, 115), sampleMs: 1040 }),
  ]
  const seqs = []
  const samples = []
  for (const event of events) {
    assert.equal(store.ingest(event), true)
    seqs.push(first(store).seq)
    samples.push(first(store).sampleMs)
  }
  for (let index = 1; index < seqs.length; index += 1) {
    assert.ok(seqs[index] > seqs[index - 1], 'seq ' + index)
    assert.ok(samples[index] >= samples[index - 1], 'sample ' + index)
  }
  assert.equal(first(store).x, 140)
  assert.equal(first(store).y, 115)
  assert.equal(first(store).path, undefined)
})


// ---------------------------------------------------------------------------
// apply() lifecycle harness
//
// These tests execute the real production probe body. A temporary mirror keeps
// its relative module layout, but the two static dependency imports the probe
// owns are redirected to fixtures: spawn (no real helper may start) and tmpdir
// (the fallback directory stays inside this test's temporary root). homedir keeps
// its real implementation, so no home directory is ever fabricated. Every other
// line of the probe is the production text, read from disk unchanged.
// ---------------------------------------------------------------------------

const LIFECYCLE_PROBE = fileURLToPath(new URL('../probes/desktop-multi-pointer/index.mjs', import.meta.url))
const LIFECYCLE_CHILD_IMPORT = "import { spawn } from 'node:child_process'"
const LIFECYCLE_OS_IMPORT = "import { homedir, tmpdir } from 'node:os'"
const LIFECYCLE_WRITER_SYMBOL = Symbol.for('evolution-computer-use.multi-pointer.writerOwner')

const LIFECYCLE_RUNTIME_SOURCE = String.raw`let runtime = null
export function setRuntime(value) { runtime = value }
export function getMultiMouseRuntime() { return runtime }
`

const LIFECYCLE_WRITER_SOURCE = String.raw`let factory = null
export function setWriterFactory(value) { factory = value }
export function createPointerStateWriter(options) {
  if (typeof factory !== 'function') throw new Error('the lifecycle harness has no writer factory')
  return factory(options)
}
`

const LIFECYCLE_CHILD_SOURCE = String.raw`let active = null
export function setSpawn(value) { active = value }
export function spawn(...args) {
  if (typeof active !== 'function') throw new Error('the lifecycle harness has no fake spawn')
  return active(...args)
}
`

const LIFECYCLE_OS_SOURCE = String.raw`let root = null
export function setTmpdir(value) { root = value }
export function tmpdir() {
  if (typeof root !== 'string') throw new Error('the lifecycle harness has no fake tmpdir')
  return root
}
`

function lifecycleDelayedRuntimeSource(key) {
  return 'await globalThis[' + JSON.stringify(key) + '].promise\n' +
    'let runtime = null\n' +
    'export function setRuntime(value) { runtime = value }\n' +
    'export function getMultiMouseRuntime() { return runtime }\n'
}

function lifecycleProbeSource() {
  const production = readFileSync(LIFECYCLE_PROBE, 'utf8')
  assert.equal(
    production.split(LIFECYCLE_CHILD_IMPORT).length - 1,
    1,
    'the production probe must import child_process.spawn exactly once; the harness must never fall back to a real spawn',
  )
  assert.equal(
    production.split(LIFECYCLE_OS_IMPORT).length - 1,
    1,
    'the production probe must import os.homedir and os.tmpdir on one line exactly once; the harness must keep its fallback directory local and must never fall back to a real dependency',
  )
  return production
    .replace(LIFECYCLE_CHILD_IMPORT, "import { spawn } from '../../fixtures/fake-child-process.mjs'")
    .replace(
      LIFECYCLE_OS_IMPORT,
      "import { homedir } from 'node:os'\nimport { tmpdir } from '../../fixtures/fake-os.mjs'",
    )
}

const LIFECYCLE_CONTEXT_RESERVED = ['prototype', 'then']

function isLifecycleSpecialProperty(prop) {
  return typeof prop === 'symbol' ||
    LIFECYCLE_CONTEXT_RESERVED.includes(prop) ||
    parseInt(prop, 10).toString() === prop ||
    prop.startsWith('_')
}

function lifecycleContext() {
  const warnings = []
  const errors = []
  const effects = []
  const illegal = []
  const logger = {
    warn(message) {
      warnings.push(String(message))
    },
    error(message) {
      errors.push(String(message))
    },
    info() {},
    debug() {},
  }
  const members = {
    effect(fn) {
      const cleanup = fn()
      assert.equal(typeof cleanup, 'function', 'the production effect must register a teardown function')
      effects.push(cleanup)
      return cleanup
    },
    on() {
      return () => {}
    },
    logger,
  }
  const target = Object.create(null)
  const ctx = new Proxy(target, {
    get(value, prop, receiver) {
      if (isLifecycleSpecialProperty(prop)) return Reflect.get(value, prop, receiver)
      if (Object.hasOwn(members, prop)) return Reflect.get(members, prop, receiver)
      illegal.push({ operation: 'get', property: String(prop) })
      throw new Error('cannot get property "' + String(prop) + '" without inject')
    },
    set(value, prop, replacement, receiver) {
      if (isLifecycleSpecialProperty(prop)) return Reflect.set(value, prop, replacement, receiver)
      illegal.push({ operation: 'set', property: String(prop) })
      throw new Error('cannot set property "' + String(prop) + '" without provide')
    },
  })
  return {
    ctx,
    warnings,
    errors,
    effects,
    illegal,
    teardown() {
      for (const cleanup of effects.splice(0).reverse()) cleanup()
    },
  }
}

function assertLifecycleContextClean(pack, label = 'the lifecycle context') {
  assert.deepEqual(
    pack.illegal,
    [],
    label + ': the production probe may only use effect, on and logger; unknown access is recorded even when safeCall swallows the error',
  )
}

function lifecycleConfig(root, overrides = {}) {
  return {
    enabled: true,
    statePath: join(root, 'state', 'state.json'),
    logPath: join(root, 'state', 'helper.log'),
    scriptPath: join(root, 'helper.ps1'),
    ...overrides,
  }
}

function lifecycleChild(h, { throwOnHook = false } = {}) {
  const child = {
    on(type, fn) {
      if (throwOnHook) throw new Error('child hook exploded')
      if (type === 'exit') child.exit = fn
      return child
    },
    kill() {
      h.kills += 1
      return true
    },
    unref() {},
  }
  h.spawned.push(child)
  return child
}

async function makeLifecycleHarness(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-multi-pointer-harness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }))
  mkdirSync(join(root, 'probes', 'desktop-multi-pointer'), { recursive: true })
  mkdirSync(join(root, 'plugin', 'lib'), { recursive: true })
  mkdirSync(join(root, 'lib', 'desktop'), { recursive: true })
  mkdirSync(join(root, 'fixtures'), { recursive: true })
  writeFileSync(join(root, 'probes', 'desktop-multi-pointer', 'index.mjs'), lifecycleProbeSource())
  writeFileSync(join(root, 'plugin', 'lib', 'multi-mouse-runtime.mjs'), options.runtimeSource ?? LIFECYCLE_RUNTIME_SOURCE)
  writeFileSync(join(root, 'lib', 'desktop', 'pointerState.js'), options.writerSource ?? LIFECYCLE_WRITER_SOURCE)
  writeFileSync(join(root, 'fixtures', 'fake-child-process.mjs'), LIFECYCLE_CHILD_SOURCE)
  writeFileSync(join(root, 'fixtures', 'fake-os.mjs'), LIFECYCLE_OS_SOURCE)
  const tmpRoot = join(root, 'tmp')
  mkdirSync(tmpRoot, { recursive: true })
  // The probe re-reads appearance.json before every action. Keep that read inside the harness
  // root so no real ~/.evolution-computer-use/appearance.json is ever consulted or created.
  const previousAppearanceFile = process.env.EVOCU_APPEARANCE_FILE
  process.env.EVOCU_APPEARANCE_FILE = join(root, 'appearance.json')
  t.after(() => {
    if (previousAppearanceFile === undefined) delete process.env.EVOCU_APPEARANCE_FILE
    else process.env.EVOCU_APPEARANCE_FILE = previousAppearanceFile
  })

  const h = {
    root,
    tmpRoot,
    probePath: join(root, 'probes', 'desktop-multi-pointer', 'index.mjs'),
    runtimePath: join(root, 'plugin', 'lib', 'multi-mouse-runtime.mjs'),
    writerPath: join(root, 'lib', 'desktop', 'pointerState.js'),
    writers: [],
    spawned: [],
    spawnCalls: [],
    kills: 0,
    warnings: [],
    subscriptions: [],
    attachedWriters: [],
    storeSize: 0,
  }
  h.probe = await import(pathToFileURL(h.probePath).href)
  h.childModule = await import(pathToFileURL(join(root, 'fixtures', 'fake-child-process.mjs')).href)
  h.tmpModule = await import(pathToFileURL(join(root, 'fixtures', 'fake-os.mjs')).href)
  h.tmpModule.setTmpdir(tmpRoot)
  h.childModule.setSpawn((command, args, options) => {
    h.spawnCalls.push({ command, args, options })
    return lifecycleChild(h)
  })
  if (!options.noRuntimeModule) h.runtimeModule = await import(pathToFileURL(h.runtimePath).href)
  if (!options.noWriterModule) h.writerModule = await import(pathToFileURL(h.writerPath).href)
  h.setSpawn = (fn) => h.childModule.setSpawn(fn)
  h.setRuntime = (value) => h.runtimeModule.setRuntime(value)
  h.setWriterFactory = (fn) => h.writerModule.setWriterFactory(fn)
  h.makeRuntime = (overrides = {}) => ({
    pointerStatePath() {
      return overrides.pointerStatePath
    },
    activeRootId() {
      return 'root-1'
    },
    getMode() {
      return { rootId: 'root-1', enabled: true, task: '', epoch: 1 }
    },
    subscribe(type, handler) {
      h.subscriptions.push({ type, handler })
      return () => {}
    },
    attachPointerWriter(writer) {
      h.attachedWriters.push(writer)
      return () => {}
    },
    ...overrides,
  })
  h.installWriterFactory = () => {
    h.setWriterFactory((options) => {
      const record = { clear: 0, flush: 0, dispose: 0, options, ingested: [] }
      const writer = {
        statePath: options.statePath,
        record,
        store: { size: () => h.storeSize },
        spawn() {},
        ingest(event) {
          record.ingested.push(event)
          return false
        },
        release() {
          record.dispose += 1
        },
        dispose() {
          record.dispose += 1
        },
        sweep() {
          return false
        },
        clear() {
          record.clear += 1
          return true
        },
        flush() {
          record.flush += 1
          return true
        },
        snapshot() {
          return { pointers: [] }
        },
        payload() {
          return { pointers: [] }
        },
      }
      h.writers.push(writer)
      return writer
    })
  }
  return h
}

function assertLifecycleOwnerCleared(_h, runtime) {
  if (runtime) assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], undefined)
}

test('the restricted Cordis context rejects unknown properties and records them even when swallowed', () => {
  const pack = lifecycleContext()
  pack.ctx.logger.warn('a real warning')
  pack.ctx.logger.error('a real error')
  assert.equal(typeof pack.ctx.on('agent/created', () => {}), 'function')
  assert.deepEqual(pack.warnings, ['a real warning'])
  assert.deepEqual(pack.errors, ['a real error'])
  assertLifecycleContextClean(pack)

  let getError
  try {
    void pack.ctx.pointerWriter
  } catch (error) {
    getError = error
  }
  assert.ok(getError instanceof Error)
  assert.equal(getError.message, 'cannot get property "pointerWriter" without inject')
  assert.deepEqual(pack.illegal, [{ operation: 'get', property: 'pointerWriter' }])

  let setError
  try {
    pack.ctx.pointerWriter = () => {}
  } catch (error) {
    setError = error
  }
  assert.ok(setError instanceof Error)
  assert.equal(setError.message, 'cannot set property "pointerWriter" without provide')
  assert.deepEqual(pack.illegal, [
    { operation: 'get', property: 'pointerWriter' },
    { operation: 'set', property: 'pointerWriter' },
  ])

  let warnError
  try {
    void pack.ctx.warn
  } catch (error) {
    warnError = error
  }
  assert.ok(warnError instanceof Error)
  assert.equal(warnError.message, 'cannot get property "warn" without inject')

  const safeCall = (fn) => {
    try {
      fn()
    } catch {}
  }
  safeCall(() => pack.ctx.desktopMode)
  assert.deepEqual(pack.illegal, [
    { operation: 'get', property: 'pointerWriter' },
    { operation: 'set', property: 'pointerWriter' },
    { operation: 'get', property: 'warn' },
    { operation: 'get', property: 'desktopMode' },
  ], 'a swallowed unknown access is still recorded')

  pack.illegal.length = 0
  assert.equal(pack.ctx.then, undefined)
  assert.equal(pack.ctx.prototype, undefined)
  assert.equal(pack.ctx._private, undefined)
  assert.equal(pack.ctx[0], undefined)
  assertLifecycleContextClean(pack)
})

test('the probe does nothing when the overlay is disabled', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  h.setRuntime(h.makeRuntime())
  const pack = lifecycleContext()
  const result = h.probe.apply(pack.ctx, { ...lifecycleConfig(h.root), enabled: false })
  assert.equal(result, undefined)
  assert.equal(pack.effects.length, 0)
  assert.equal(h.spawned.length, 0)
  assert.equal(h.writers.length, 0)
  assertLifecycleContextClean(pack)
})

test('a built-module import failure rejects apply, starts nothing and leaves no owner', async (t) => {
  const h = await makeLifecycleHarness(t, {
    runtimeSource: 'throw new Error("fixture runtime import exploded")\n',
    noRuntimeModule: true,
  })
  h.installWriterFactory()
  const pack = lifecycleContext()
  h.setSpawn(() => {
    throw new Error('a failed import must never reach spawn')
  })
  await assert.rejects(
    h.probe.apply(pack.ctx, lifecycleConfig(h.root)),
    (error) =>
      error instanceof Error &&
      error.message.includes('desktop-multi-pointer: built modules are required') &&
      error.cause instanceof Error &&
      error.cause.message.includes('fixture runtime import exploded'),
  )
  assert.equal(h.spawned.length, 0)
  assert.equal(h.writers.length, 0)
  assertLifecycleOwnerCleared(h, null)
  assertLifecycleContextClean(pack)
})

test('a stale built writer export rejects apply without mounting or spawning', async (t) => {
  const h = await makeLifecycleHarness(t, {
    writerSource: 'export const notTheWriter = true\n',
    noWriterModule: true,
  })
  h.setRuntime(h.makeRuntime())
  const pack = lifecycleContext()
  h.setSpawn(() => {
    throw new Error('a stale writer must never reach spawn')
  })
  await assert.rejects(
    h.probe.apply(pack.ctx, lifecycleConfig(h.root)),
    (error) => error instanceof Error && error.message.includes('has no createPointerStateWriter export'),
  )
  assert.equal(h.spawned.length, 0)
  assert.equal(h.writers.length, 0)
  assertLifecycleOwnerCleared(h, null)
  assertLifecycleContextClean(pack)
})

test('a writer factory that throws rejects apply without taking ownership or spawning', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.setWriterFactory(() => {
    throw new Error('writer factory exploded')
  })
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const pack = lifecycleContext()
  h.setSpawn(() => {
    throw new Error('a failed writer factory must never reach spawn')
  })
  await assert.rejects(
    h.probe.apply(pack.ctx, lifecycleConfig(h.root)),
    (error) => error instanceof Error && error.message === 'writer factory exploded',
  )
  assert.equal(h.spawned.length, 0)
  assert.equal(h.writers.length, 0)
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(pack)
})

test('an unavailable runtime singleton rejects apply without spawning a helper', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  h.setRuntime(null)
  const pack = lifecycleContext()
  h.setSpawn(() => {
    throw new Error('an unavailable runtime must never reach spawn')
  })
  await assert.rejects(
    h.probe.apply(pack.ctx, lifecycleConfig(h.root)),
    (error) =>
      error instanceof Error &&
      error.message.includes('multi-mouse runtime singleton is unavailable'),
  )
  assert.equal(h.spawned.length, 0)
  assert.equal(h.writers.length, 0)
  assertLifecycleOwnerCleared(h, null)
  assertLifecycleContextClean(pack)
})

test('a mount failure rolls back ownership and a later mount can still succeed', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  h.setSpawn(() => lifecycleChild(h, { throwOnHook: true }))
  const first = lifecycleContext()
  await assert.rejects(
    h.probe.apply(first.ctx, lifecycleConfig(h.root)),
    (error) => error instanceof Error && error.message.includes('child hook exploded'),
  )
  assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], undefined)
  assertLifecycleContextClean(first)
  assert.equal(h.kills, 1)
  assert.equal(h.writers.length, 1)
  assert.equal(h.writers[0].record.clear, 1)

  h.setSpawn(() => lifecycleChild(h))
  const second = lifecycleContext()
  await h.probe.apply(second.ctx, lifecycleConfig(h.root))
  assert.equal(h.writers.length, 2)
  assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], h.writers[1])
  second.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(second)
  assert.equal(h.writers[1].record.clear, 1)
  assert.equal(h.kills, 2)
})

test('a successful mount owns the writer until teardown, which is idempotent', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const pack = lifecycleContext()
  const result = h.probe.apply(pack.ctx, lifecycleConfig(h.root))
  assert.equal(typeof result.then, 'function')
  await result
  const writer = h.writers[0]
  assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], writer)
  assertLifecycleContextClean(pack)
  assert.equal(h.spawned.length, 1)
  assert.ok(writer.record.flush >= 1)
  pack.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(pack)
  assert.equal(writer.record.clear, 1)
  assert.equal(h.kills, 1)
  pack.teardown()
  assert.equal(writer.record.clear, 1)
  assert.equal(h.kills, 1)
})

test('a duplicate apply does not replace the first writer or spawn a second helper', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const first = lifecycleContext()
  await h.probe.apply(first.ctx, lifecycleConfig(h.root))
  const firstWriter = h.writers[0]
  const duplicate = lifecycleContext()
  await h.probe.apply(duplicate.ctx, lifecycleConfig(h.root))
  assert.equal(h.writers.length, 1)
  assert.equal(h.spawned.length, 1)
  assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], firstWriter)
  assert.deepEqual(duplicate.warnings, ['desktop-multi-pointer: this runtime already has a pointer writer; not starting a second one'])
  assertLifecycleContextClean(first)
  assertLifecycleContextClean(duplicate)

  first.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  const later = lifecycleContext()
  await h.probe.apply(later.ctx, lifecycleConfig(h.root))
  assert.equal(h.writers.length, 2)
  const laterWriter = h.writers[1]
  first.teardown()
  assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], laterWriter)
  assertLifecycleContextClean(later)
  assert.equal(laterWriter.record.clear, 0)
  later.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(later)
  assert.equal(laterWriter.record.clear, 1)
})

test('a second apply against a fresh runtime still refuses the module-wide writer', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const firstRuntime = h.makeRuntime()
  h.setRuntime(firstRuntime)
  const first = lifecycleContext()
  await h.probe.apply(first.ctx, lifecycleConfig(h.root))
  const firstWriter = h.writers[0]
  const emptyRuntime = h.makeRuntime()
  h.setRuntime(emptyRuntime)
  const duplicate = lifecycleContext()
  await h.probe.apply(duplicate.ctx, lifecycleConfig(h.root))
  assert.equal(h.writers.length, 1)
  assert.equal(h.spawned.length, 1)
  assert.equal(emptyRuntime[LIFECYCLE_WRITER_SYMBOL], undefined)
  assert.equal(firstRuntime[LIFECYCLE_WRITER_SYMBOL], firstWriter)
  assert.deepEqual(duplicate.warnings, ['desktop-multi-pointer: a pointer writer is already mounted in this process; not starting a second one'])
  assertLifecycleContextClean(first)
  assertLifecycleContextClean(duplicate)

  first.teardown()
  assertLifecycleOwnerCleared(h, firstRuntime)
  assertLifecycleContextClean(first)
  assertLifecycleContextClean(duplicate)
  assert.equal(firstWriter.record.clear, 1)
  assert.equal(h.kills, 1)
})

test('an unload while the built modules are still importing never mounts or spawns', async (t) => {
  const key = '__dshMultiPointerLifecycleDeferredResolve'
  const deferred = {}
  deferred.promise = new Promise((resolve, reject) => {
    deferred.resolve = resolve
    deferred.reject = reject
  })
  deferred.promise.catch(() => {})
  globalThis[key] = deferred
  let pack
  let pending
  try {
    const h = await makeLifecycleHarness(t, {
      runtimeSource: lifecycleDelayedRuntimeSource(key),
      noRuntimeModule: true,
    })
    h.installWriterFactory()
    pack = lifecycleContext()
    pending = h.probe.apply(pack.ctx, lifecycleConfig(h.root))
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(pack.effects.length, 1)
    pack.teardown()
    deferred.resolve()
    assert.equal(await pending, undefined)
    assert.equal(h.spawned.length, 0)
    assert.equal(h.writers.length, 0)
    assertLifecycleOwnerCleared(h, null)
    assertLifecycleContextClean(pack)
  } finally {
    try {
      if (pack) pack.teardown()
    } catch {}
    deferred.resolve()
    if (pending) {
      try {
        await pending
      } catch {}
    }
    delete globalThis[key]
  }
})

test('a late import rejection after unload resolves apply and never mounts', async (t) => {
  const key = '__dshMultiPointerLifecycleDeferredReject'
  const deferred = {}
  deferred.promise = new Promise((resolve, reject) => {
    deferred.resolve = resolve
    deferred.reject = reject
  })
  deferred.promise.catch(() => {})
  globalThis[key] = deferred
  let pack
  let pending
  try {
    const h = await makeLifecycleHarness(t, {
      runtimeSource: lifecycleDelayedRuntimeSource(key),
      noRuntimeModule: true,
    })
    h.installWriterFactory()
    pack = lifecycleContext()
    pending = h.probe.apply(pack.ctx, lifecycleConfig(h.root))
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(pack.effects.length, 1)
    pack.teardown()
    deferred.reject(new Error('late fixture import failed'))
    assert.equal(await pending, undefined)
    assert.equal(h.spawned.length, 0)
    assert.equal(h.writers.length, 0)
    assertLifecycleOwnerCleared(h, null)
    assertLifecycleContextClean(pack)
  } finally {
    try {
      if (pack) pack.teardown()
    } catch {}
    deferred.resolve()
    if (pending) {
      try {
        await pending
      } catch {}
    }
    delete globalThis[key]
  }
})

test('a configured stateDir survives success and mount failure, whether pre-existing or created', async (t) => {
  const run = async (preExisting, throwOnHook) => {
    const h = await makeLifecycleHarness(t)
    h.installWriterFactory()
    h.setRuntime(h.makeRuntime())
    const stateDir = join(h.root, 'configured-state-' + (preExisting ? 'existing' : 'fresh') + '-' + (throwOnHook ? 'fail' : 'ok'))
    if (preExisting) {
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(join(stateDir, 'sentinel.txt'), 'keep me')
    }
    if (throwOnHook) h.setSpawn(() => lifecycleChild(h, { throwOnHook: true }))
    const pack = lifecycleContext()
    const config = lifecycleConfig(h.root, { statePath: undefined, stateDir })
    if (throwOnHook) {
      await assert.rejects(
        h.probe.apply(pack.ctx, config),
        (error) => error instanceof Error && error.message.includes('child hook exploded'),
      )
    } else {
      await h.probe.apply(pack.ctx, config)
    }
    assert.equal(existsSync(stateDir), true, 'the configured directory is present after apply')
    if (preExisting) {
      assert.equal(existsSync(join(stateDir, 'sentinel.txt')), true, 'a pre-existing sentinel survives apply')
    } else {
      writeFileSync(join(stateDir, 'sentinel.txt'), 'created by this instance')
    }
    pack.teardown()
    assert.equal(existsSync(stateDir), true, 'a configured directory is never removed by its owner')
    assert.equal(existsSync(join(stateDir, 'sentinel.txt')), true, 'the configured directory keeps its contents')
    assertLifecycleContextClean(pack)
    return { h, stateDir }
  }
  for (const preExisting of [true, false]) {
    for (const throwOnHook of [false, true]) {
      const result = await run(preExisting, throwOnHook)
      assert.equal(existsSync(result.stateDir), true)
      assert.equal(existsSync(join(result.stateDir, 'sentinel.txt')), true)
    }
  }
})

test('a default fallback directory that existed before apply is preserved', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  h.setRuntime(h.makeRuntime())
  const fallback = join(h.tmpRoot, 'dsh-multi-pointer-' + process.pid)
  mkdirSync(fallback, { recursive: true })
  writeFileSync(join(fallback, 'sentinel.txt'), 'keep the pre-existing fallback')
  const pack = lifecycleContext()
  const config = { enabled: true, logPath: join(h.root, 'helper.log'), scriptPath: join(h.root, 'helper.ps1') }
  await h.probe.apply(pack.ctx, config)
  assert.equal(h.writers.length, 1)
  assert.equal(existsSync(join(fallback, 'sentinel.txt')), true)
  pack.teardown()
  assert.equal(h.writers[0].record.clear, 1)
  assert.equal(existsSync(fallback), true, 'a fallback directory that pre-existed is never removed')
  assert.equal(existsSync(join(fallback, 'sentinel.txt')), true)
  assertLifecycleContextClean(pack)
})

test('the default fallback directory is created and removed by its owner', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  h.setRuntime(h.makeRuntime())
  const pack = lifecycleContext()
  const config = { enabled: true, logPath: join(h.root, 'helper.log'), scriptPath: join(h.root, 'helper.ps1') }
  await h.probe.apply(pack.ctx, config)
  const fallback = join(h.tmpRoot, 'dsh-multi-pointer-' + process.pid)
  assert.equal(existsSync(fallback), true)
  writeFileSync(join(fallback, 'sentinel.txt'), 'owned by the fallback')
  assert.equal(existsSync(join(fallback, 'sentinel.txt')), true)
  pack.teardown()
  assert.equal(existsSync(fallback), false)
  assertLifecycleContextClean(pack)
})

test('an older teardown does not clear or delete the resources of a newer owner', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const pack = lifecycleContext()
  const config = { enabled: true, logPath: join(h.root, 'helper.log'), scriptPath: join(h.root, 'helper.ps1') }
  await h.probe.apply(pack.ctx, config)
  const oldWriter = h.writers[0]
  const fallback = join(h.tmpRoot, 'dsh-multi-pointer-' + process.pid)
  assert.equal(existsSync(fallback), true)
  writeFileSync(join(fallback, 'sentinel.txt'), 'belongs to the newer owner')

  const newerWriter = {
    clear() {
      throw new Error('the newer writer must not be cleared by the older instance')
    },
    store: { size: () => 0 },
    flush() {},
    ingest() {},
    release() {},
    dispose() {},
    sweep() {},
    snapshot() {
      return { pointers: [] }
    },
    payload() {
      return { pointers: [] }
    },
  }
  runtime[LIFECYCLE_WRITER_SYMBOL] = newerWriter
  pack.teardown()

  assert.equal(runtime[LIFECYCLE_WRITER_SYMBOL], newerWriter)
  assert.equal(oldWriter.record.clear, 0)
  assert.equal(existsSync(fallback), true)
  assert.equal(existsSync(join(fallback, 'sentinel.txt')), true)
  assertLifecycleContextClean(pack)
  delete runtime[LIFECYCLE_WRITER_SYMBOL]
  rmSync(fallback, { recursive: true, force: true })
})

test('the probe asks the writer for the default 1.1× (1091 ms) tween, merge and settle budget', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const pack = lifecycleContext()
  await h.probe.apply(pack.ctx, lifecycleConfig(h.root))
  const writer = h.writers[0]
  const options = writer.record.options
  // Q8: 1200 ms is the speed-1.0 base; the shipped default 1.1 divides it to 1091 ms.
  assert.equal(options.defaultMotionMs, 1091, 'the writer tweens every real dispatch over 1091 ms')
  assert.equal(options.releaseMs, 1091, 'the normal merge travels for 1091 ms')
  assert.equal(options.releaseSettleMs, 2640, 'the released row outlives the bounded segments the renderer still plays')
  assert.equal(options.statePath, lifecycleConfig(h.root).statePath)
  const action = h.subscriptions.find((entry) => entry.type === 'action')
  assert.ok(action, 'the probe subscribes to the action bus')
  action.handler({
    agentId: 'agent-a',
    rootId: 'root-1',
    depth: 1,
    lifetime: 5,
    trust: 'trusted',
    requestId: 'req-1',
    seq: 1,
    phase: 'executing',
    kind: 'click',
    space: 'physical',
    epoch: 1,
    to: { x: 120, y: 80 },
    sampleMs: 1000,
    at: 1000,
    motionMs: 50,
  })
  assert.equal(writer.record.ingested.length, 1, 'one real action reaches the writer')
  const event = writer.record.ingested[0]
  assert.equal(event.motionMs, 1091, 'a shorter producer motion never shrinks the demonstration')
  assert.equal(event.kind, 'desktop-action')
  assert.equal(event.actor.agentId, 'agent-a')
  assert.equal(event.epoch, 1)
  assert.deepEqual(event.to, { x: 120, y: 80 })
  pack.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(pack)
})

test('a released row keeps its settle budget before the renderer row can be swept', () => {
  const clock = makeClock(1000)
  // Production values: the demonstrated tween and the release merge travel at the 1.1× default
  // (1091 ms), and the row waits 2*1200+240 more for the renderer's own segments before the sweep.
  const store = storeWith(clock, { releaseMs: 1091, releaseSettleMs: 2640 })
  // The writer stamps the demonstrated 1.1x motion (1091 ms); the release merge inherits it.
  assert.equal(store.ingest(makeEvent({ motionMs: 1091, to: pt(300, 200), sampleMs: 1000 })), true)
  clock.set(1200)
  assert.equal(store.release(makeActor()), true)
  const entry = first(store)
  assert.equal(entry.sampleMs, 1200, 'the release stamps the current clock, not the older sample')
  assert.equal(entry.cursorAnchor, 'release')
  // Q9: the row stays fully opaque all the way back to the real cursor.
  assert.equal(entry.opacity, 1)
  assert.equal(entry.motionMs, 1091)
  // releaseAt is internal (sampleMs + 1091 merge + 120 margin + 2640 settle = 5051 from the
  // 1200 clock), so the boundary below is the observable form of that 3851 ms budget.
  assert.equal(store.sweep(5050), false)
  assert.equal(store.size(), 1, 'the settled row waits for the renderer to finish its own segments')
  assert.equal(store.sweep(5051), true)
  assert.equal(store.size(), 0)
})

test('the pointer speed setting drives every new action at 1200 / speed', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const pack = lifecycleContext()
  await h.probe.apply(pack.ctx, lifecycleConfig(h.root))
  const writer = h.writers[0]
  const appearance = process.env.EVOCU_APPEARANCE_FILE
  assert.equal(typeof appearance, 'string', 'the harness pins the appearance file inside its temp root')
  const action = h.subscriptions.find((entry) => entry.type === 'action')
  assert.ok(action, 'the probe subscribes to the action bus')
  // Each action re-reads appearance.json: the setting takes effect on the next dispatch, with no
  // restart and no process-level cache.
  let request = 0
  const push = () => {
    request += 1
    action.handler({
      agentId: 'agent-a',
      rootId: 'root-1',
      depth: 1,
      lifetime: 5,
      trust: 'trusted',
      requestId: 'speed-' + request,
      seq: 1,
      phase: 'executing',
      kind: 'click',
      space: 'physical',
      epoch: 1,
      to: { x: 120, y: 80 },
      sampleMs: 1000 + request,
      at: 1000 + request,
      // A producer-supplied motion must never shrink the demonstration.
      motionMs: 50,
    })
    return writer.record.ingested[writer.record.ingested.length - 1].motionMs
  }
  const speed = (value) => writeFileSync(appearance, JSON.stringify({ pointer: { speed: value } }))
  speed(1)
  assert.equal(push(), 1200, 'speed 1.0 is the measured 1200 ms base')
  speed(2)
  assert.equal(push(), 600, 'speed 2.0 halves the tween, re-read from the file')
  speed(0.5)
  assert.equal(push(), 2400, 'speed 0.5 doubles the tween')
  speed(0.25)
  assert.equal(push(), 2400, 'a speed below the range is clamped to 0.5')
  speed(9)
  assert.equal(push(), 600, 'a speed above the range is clamped to 2.0')
  writeFileSync(appearance, '{ not json')
  assert.equal(push(), 1091, 'a broken appearance file falls back to the 1.1 default')
  rmSync(appearance, { force: true })
  assert.equal(push(), 1091, 'a missing appearance file falls back to the 1.1 default')
  speed('fast')
  assert.equal(push(), 1091, 'a non-numeric speed falls back to the 1.1 default')
  assert.equal(writer.record.ingested.length, 8, 'every action reached the writer')
  // The mount-time budget stays the shipped default; only each action's motion follows the slider.
  assert.equal(writer.record.options.defaultMotionMs, 1091)
  assert.equal(writer.record.options.releaseMs, 1091)
  pack.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(pack)
})

test('an explicit motionMs overrides the pointer speed setting and never reads the file', async (t) => {
  const h = await makeLifecycleHarness(t)
  h.installWriterFactory()
  const runtime = h.makeRuntime()
  h.setRuntime(runtime)
  const pack = lifecycleContext()
  await h.probe.apply(pack.ctx, { ...lifecycleConfig(h.root), motionMs: 700 })
  const writer = h.writers[0]
  const options = writer.record.options
  assert.equal(options.defaultMotionMs, 700, 'the explicit motion is the demonstration length')
  assert.equal(options.releaseMs, 1091, 'the merge keeps the shipped default budget')
  const action = h.subscriptions.find((entry) => entry.type === 'action')
  assert.ok(action, 'the probe subscribes to the action bus')
  const appearance = process.env.EVOCU_APPEARANCE_FILE
  writeFileSync(appearance, JSON.stringify({ pointer: { speed: 2 } }))
  action.handler({
    agentId: 'agent-a',
    rootId: 'root-1',
    depth: 1,
    lifetime: 5,
    trust: 'trusted',
    requestId: 'explicit-1',
    seq: 1,
    phase: 'executing',
    kind: 'click',
    space: 'physical',
    epoch: 1,
    to: { x: 120, y: 80 },
    sampleMs: 1001,
    at: 1001,
  })
  assert.equal(writer.record.ingested.length, 1)
  assert.equal(writer.record.ingested[0].motionMs, 700, 'the configured motion wins over the slider')
  pack.teardown()
  assertLifecycleOwnerCleared(h, runtime)
  assertLifecycleContextClean(pack)
})

// Static source assertion: the settings page renders the slider and saves it through the same
// appearance patch route the host reads (appearance.pointer.speed, 1.1 default, 0.5–2.0).
test('the multi-mouse settings page wires the pointer speed to appearance.pointer.speed', () => {
  const source = readFileSync(new URL('../plugin/lib/client.js', import.meta.url), 'utf8')
  assert.match(
    source,
    /const POINTER_SPEED = \{ min: 0\.5, max: 2\.0, step: 0\.1, fallback: 1\.1, baseMs: 1200 \};/,
    'the slider bounds, step and default are declared once',
  )
  assert.match(source, /label: '指针速度'/, 'the control is labelled 指针速度')
  assert.match(
    source,
    /min: POINTER_SPEED\.min,\s*\n\s*max: POINTER_SPEED\.max,\s*\n\s*step: POINTER_SPEED\.step,/,
    'the slider uses those bounds',
  )
  assert.match(
    source,
    /h\(PointerSpeedField, \{\s*\n\s*speed: options\.speed,\s*\n\s*disabled: options\.disabled === true,\s*\n\s*onChange: options\.onSpeed,/,
    'the field is part of the multi-mouse page',
  )
  assert.match(
    source,
    /speed: pointerSpeedOf\(appearance\),\s*\n\s*disabled: !appearance,\s*\n\s*onSpeed: \(speed\) => patchSection\('pointer', \{ speed: speed \}\),/,
    'the page saves the speed through the appearance patch used by the host',
  )
})

test('a swept high lifetime leaves a watermark that rejects first-seen lower lifetimes', () => {
  const clock = makeClock(1000)
  const store = storeWith(clock, { releaseMs: 200, releaseSettleMs: 2640 })
  const high = makeActor({ agentId: 'wm', lifetime: 3 })
  assert.equal(
    store.ingest(makeEvent({ actor: high, requestId: 'wm-3', seq: 2, sampleMs: 1000, at: 1000, to: pt(120, 80) })),
    true,
    'the high lifetime anchors on a real trusted point',
  )
  assert.equal(store.size(), 1)
  assert.equal(first(store).x, 120)
  assert.equal(first(store).epoch, 3)
  assert.equal(store.release(high), true)

  // Sweep the row away completely: the lower lifetimes below must be rejected by the
  // lifetime watermark of this agent id, never because a high-lifetime row is still there.
  clock.set(5000)
  assert.equal(store.sweep(), true, 'the released high row is swept after its merge window')
  assert.deepEqual(store.snapshot(), [])
  assert.equal(store.size(), 0)
  assert.equal(store.spawn(high), false, 'the same key stays retired even with no row present')

  for (const lifetime of [1, 2]) {
    const older = makeActor({ agentId: 'wm', lifetime })
    assert.deepEqual(store.snapshot(), [], 'the rejections below run against an empty store')
    assert.equal(
      store.ingest(makeEvent({ actor: older, requestId: 'wm-' + lifetime, seq: 1, sampleMs: 6000, at: 6000, to: pt(60, 60) })),
      false,
      'a first real point from lifetime ' + lifetime + ' must not respawn after the high lifetime retired',
    )
    assert.equal(store.spawn(older), false, 'spawning lifetime ' + lifetime + ' must be refused too')
    assert.deepEqual(store.snapshot(), [], 'lifetime ' + lifetime + ' leaves no row behind')
  }

  const newer = makeActor({ agentId: 'wm', lifetime: 4 })
  assert.equal(store.spawn(newer), true, 'a genuinely newer lifetime still appears')
  assert.equal(store.size(), 1)
  assert.equal(store.get(newer).epoch, 4)
  assert.equal(
    store.ingest(makeEvent({ actor: newer, requestId: 'wm-4', seq: 1, sampleMs: 6000, at: 6000, to: pt(140, 20) })),
    true,
  )
  assert.equal(first(store).x, 140)
})

test('helperEnvironment preserves capture/trace env vars and applies config overrides', () => {
  const base = {
    PATH: 'C:\\Windows\\System32',
    DSH_MULTI_POINTER_CAPTURE: '1',
    DSH_MULTI_POINTER_FRAME_TRACE: 'D:\\trace\\run.jsonl',
  }
  const passthrough = helperEnvironment({}, base)
  assert.equal(passthrough.PATH, base.PATH)
  assert.equal(passthrough.DSH_MULTI_POINTER_CAPTURE, '1')
  assert.equal(passthrough.DSH_MULTI_POINTER_FRAME_TRACE, 'D:\\trace\\run.jsonl')

  const overridden = helperEnvironment({ capture: false, frameTrace: '  D:\\trace\\override.jsonl  ' }, base)
  assert.equal('DSH_MULTI_POINTER_CAPTURE' in overridden, false)
  assert.equal(overridden.DSH_MULTI_POINTER_FRAME_TRACE, 'D:\\trace\\override.jsonl')

  const cleared = helperEnvironment({ capture: 1, frameTrace: false }, { PATH: 'X' })
  assert.equal(cleared.DSH_MULTI_POINTER_CAPTURE, '1')
  assert.equal('DSH_MULTI_POINTER_FRAME_TRACE' in cleared, false)
})

test('startHelper passes capture/frameTrace from process.env and config to the helper spawn', async (t) => {
  const prevCapture = process.env.DSH_MULTI_POINTER_CAPTURE
  const prevTrace = process.env.DSH_MULTI_POINTER_FRAME_TRACE
  t.after(() => {
    if (prevCapture === undefined) delete process.env.DSH_MULTI_POINTER_CAPTURE
    else process.env.DSH_MULTI_POINTER_CAPTURE = prevCapture
    if (prevTrace === undefined) delete process.env.DSH_MULTI_POINTER_FRAME_TRACE
    else process.env.DSH_MULTI_POINTER_FRAME_TRACE = prevTrace
  })

  // 1) Env passthrough when config omits capture/frameTrace.
  process.env.DSH_MULTI_POINTER_CAPTURE = '1'
  process.env.DSH_MULTI_POINTER_FRAME_TRACE = 'D:\\tmp\\q3-env-trace.jsonl'
  const h1 = await makeLifecycleHarness(t)
  h1.installWriterFactory()
  h1.setRuntime(h1.makeRuntime())
  const p1 = lifecycleContext()
  await h1.probe.apply(p1.ctx, lifecycleConfig(h1.root))
  assert.equal(h1.spawnCalls.length, 1)
  assert.equal(h1.spawnCalls[0].options?.env?.DSH_MULTI_POINTER_CAPTURE, '1')
  assert.equal(h1.spawnCalls[0].options?.env?.DSH_MULTI_POINTER_FRAME_TRACE, 'D:\\tmp\\q3-env-trace.jsonl')
  p1.teardown()
  assertLifecycleContextClean(p1)

  // 2) Config injection when env vars are unset (and explicit false disables env).
  delete process.env.DSH_MULTI_POINTER_CAPTURE
  delete process.env.DSH_MULTI_POINTER_FRAME_TRACE
  const h2 = await makeLifecycleHarness(t)
  h2.installWriterFactory()
  h2.setRuntime(h2.makeRuntime())
  const p2 = lifecycleContext()
  await h2.probe.apply(p2.ctx, lifecycleConfig(h2.root, { capture: true, frameTrace: 'D:\\tmp\\q3-cfg-trace.jsonl' }))
  assert.equal(h2.spawnCalls.length, 1)
  assert.equal(h2.spawnCalls[0].options?.env?.DSH_MULTI_POINTER_CAPTURE, '1')
  assert.equal(h2.spawnCalls[0].options?.env?.DSH_MULTI_POINTER_FRAME_TRACE, 'D:\\tmp\\q3-cfg-trace.jsonl')
  p2.teardown()
  assertLifecycleContextClean(p2)

  // 3) Neither env nor config leaves WDA_EXCLUDEFROMCAPTURE default intact.
  const h3 = await makeLifecycleHarness(t)
  h3.installWriterFactory()
  h3.setRuntime(h3.makeRuntime())
  const p3 = lifecycleContext()
  await h3.probe.apply(p3.ctx, lifecycleConfig(h3.root))
  assert.equal(h3.spawnCalls.length, 1)
  assert.equal('DSH_MULTI_POINTER_CAPTURE' in (h3.spawnCalls[0].options?.env ?? {}), false)
  assert.equal('DSH_MULTI_POINTER_FRAME_TRACE' in (h3.spawnCalls[0].options?.env ?? {}), false)
  p3.teardown()
  assertLifecycleContextClean(p3)
})
