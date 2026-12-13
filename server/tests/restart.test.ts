import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CampusSimulationEngine } from '../engine'

function isolatedState(t: TestContext) {
  const path = mkdtempSync(fileURLToPath(new URL('../../.test-clock-', import.meta.url)))
  t.after(() => rmSync(path, { force: true, recursive: true }))
  return path
}

test('restart resumes a walk, persona, and dialogue at the saved clock boundary', async t => {
  const options = { rng: () => 1, sparse: true, stateDir: isolatedState(t), startTick: 45, env: {} }
  const engine = await CampusSimulationEngine.create(options)
  t.after(() => engine.dispose())
  const student = engine.students[0]
  const peer = engine.students[1]
  await engine.updatePersona(student.id, { customNotes: '去食堂看看新菜。' })
  await engine.recordDialogue(student.id, { day: 1, tick: 45, locale: student.locale, peerIds: [peer.id],
    summary: '约了周末吃饭', lines: ['周末一起去二号窗口吧。'] })
  const target = student.destination
  assert.ok(target)
  await engine.stepTick()
  assert.equal(student.destination, target)
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  assert.equal(restored.meta.tickInDay, 46)
  assert.deepEqual(restored.snapshot().students, engine.snapshot().students)
  assert.deepEqual(restored.getStudentMemory(student.id), engine.getStudentMemory(student.id))
  assert.ok(!('archivedDays' in restored.getStudentMemory(student.id)))
  while (restored.students[0].destination === target) await restored.stepTick()
  assert.equal(restored.students[0].locale, target)
})

test('an older rounded-up walk and its recording resume intact, while a new walk uses the nearest slot', async t => {
  const topology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
  const legacy = structuredClone(topology)
  for (const from of topology.locales) for (const to of topology.locales) {
    legacy.slots_10min[from.id][to.id] = Math.ceil(topology.minutes[from.id][to.id] / 10)
  }
  const options = { rng: () => 1, sparse: true, stateDir: isolatedState(t), startTick: 45, env: {} }
  const before = await CampusSimulationEngine.create({ ...options, topology: legacy })
  const target = 'indoor_dining_hall'
  const student = before.students[1]
  assert.equal(legacy.slots_10min[student.dorm][target], 2)
  assert.equal(topology.slots_10min[student.dorm][target], 1)
  await before.stepTick()
  assert.equal(student.destination, target)
  const recording = before.recordings.active!
  const prior = before.recordings.get(recording.id)
  const position = before.snapshot().students[1].position
  before.dispose()

  const after = await CampusSimulationEngine.create(options)
  t.after(() => after.dispose())
  assert.equal(after.recordings.active?.id, recording.id)
  assert.deepEqual(after.snapshot().students[1].position, position)
  assert.equal(after.students[1].destination, target)
  await after.stepTick()
  assert.equal(after.students[1].locale, target)
  const continued = after.recordings.get(recording.id)
  assert.equal(continued.frameCount, prior.frameCount + 1)
  assert.deepEqual(continued.frames.slice(0, prior.frameCount), prior.frames)
  assert.equal(after.recordings.importRecording(prior).mapHashMismatch, undefined)

  const fresh = await CampusSimulationEngine.create({ ...options, stateDir: null })
  t.after(() => fresh.dispose())
  await fresh.stepTick()
  assert.equal(fresh.students[1].locale, target)
})

test('reopening a partially consolidated midnight finishes each dream once without planning for sleepers', async t => {
  const directory = isolatedState(t)
  const restart = isolatedState(t)
  const env = { LLM_BASE_URL: 'http://localhost:11434/v1', LLM_MODEL: 'mock', LLM_MAX_CONCURRENCY: '1' }
  let calls = 0
  let notifyStopped!: () => void
  let resume!: () => void
  const stopped = new Promise<void>(resolve => { notifyStopped = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  const dreamReply = () => Response.json({ choices: [{ message: { content: JSON.stringify({
    dreamSummary: '我好像又闻到了晚饭的香味。', fuzzyHighlights: ['晚饭挺香', '回寝很安静'],
    unresolvedWishes: [], relationshipUpdates: [],
  }) } }] })
  const engine = await CampusSimulationEngine.create({ sparse: true, stateDir: directory, startTick: 143, env,
    fetchImpl: async (_url, init) => {
      assert.equal(JSON.parse(String(init?.body)).tools, undefined)
      if (++calls === 2) { notifyStopped(); await gate }
      return dreamReply()
    } })
  t.after(() => engine.dispose())
  const midnight = engine.stepTick()
  try {
    await stopped
    assert.equal(engine.memory.get('student_01').day, 2)
    assert.equal(engine.memory.get('student_02').day, 1)
    assert.equal(JSON.parse(readFileSync(join(directory, 'clock.json'), 'utf8')).pending, 'midnight')
    cpSync(directory, restart, { recursive: true })
  } finally {
    resume()
    await midnight
  }
  let remaining = 0
  const restored = await CampusSimulationEngine.create({ sparse: true, stateDir: restart, env,
    fetchImpl: async () => { remaining++; return dreamReply() } })
  t.after(() => restored.dispose())
  assert.equal(remaining, 5)
  assert.equal(restored.meta.day, 2)
  assert.equal(restored.meta.tickInDay, 0)
  for (const student of restored.students) {
    const memory = restored.memory.get(student.id)
    assert.equal(memory.dreamSummaries.length, 1)
    assert.equal(memory.archivedDays.length, 1)
    assert.equal(memory.todaySchedule[0].eventId, 'sleep_in_dorm')
  }
})

test('editing a sleeping student’s alarm changes the next wake-up decision immediately', async t => {
  const engine = await CampusSimulationEngine.create({ sparse: true, startTick: 40, stateDir: null, env: {} })
  t.after(() => engine.dispose())
  const student = engine.students[0]
  await engine.updatePersona(student.id, { wakeTick: 41 })
  assert.equal(student.schedule[student.activeStepIndex].endTick, 41)
  await engine.stepTick()
  assert.equal(student.schedule[student.activeStepIndex].startTick, 41)
  assert.equal(student.persona?.wakeTick, 41)
  assert.equal(engine.meta.barrierStatus, 'ready')
})
