import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { CampusSimulationEngine } from '../engine'
import type { SparsePlannerPort } from '../llm/planner'
import type { DialogueMemory } from '../memoryStore'
import { socialRules, willingness } from '../socialChoices'
import { ScheduleCursor } from '../validator'

const classroom = 'indoor_teaching_building', canteen = 'indoor_dining_hall', cafe = 'indoor_flower_cafe'
const students = ['student_01', 'student_02', 'student_03', 'student_04']

// Activate the next walk exactly at the bell. Keep the other students asleep
// so the controlled draw exercises only this departure.
async function leaving(t: TestContext, venue: string, end: number, size = 2) {
  const lesson = venue === classroom
  const members = students.slice(0, size)
  let chance = 1
  const planner: SparsePlannerPort = {
    async planWakeUp(input, execute) {
      const cursor = new ScheduleCursor(input)
      if (members.includes(input.student.id)) {
        cursor.moveTo(venue)
        cursor.fillUntil(end - (lesson ? 6 : 2))
        if (lesson) cursor.append('attend_class', { slots: 6 })
        else if (venue === canteen) cursor.append('eat_at_canteen', {})
        else cursor.append('drink_at_cafe', { slots: 2 })
        cursor.moveTo(input.student.dorm)
        cursor.fillUntil(cursor.tick + 2)
      } else cursor.append('sleep_in_dorm', { slots: 36 })
      const result = execute('plan_schedule_segment', { steps: cursor.steps })
      return { attempts: 1, errors: result.ok ? [] : [result.message] }
    },
    async planGap() { return { attempts: 1, errors: [] } },
  }
  const engine = await CampusSimulationEngine.create({ planner, startTick: end - (lesson ? 12 : 8),
    stateDir: null, env: {}, rng: () => chance, automaticRecording: false })
  t.after(() => engine.dispose())
  for (const id of members) await engine.updatePersona(id, { initiative: 90, receptivity: 90 })
  while (engine.meta.tickInDay < end - 1) await engine.stepTick()
  assert.ok(engine.students.slice(0, size).every(s => s.schedule[s.activeStepIndex].locale === venue))
  return { engine, draw: async (value: number) => { chance = value; await engine.stepTick(); chance = 1 } }
}

for (const [venue, end, factor] of [[classroom, 60, '刚下课'], [canteen, 67, '刚吃完饭'], [cafe, 68, '刚结束活动']] as const) {
  test('a real ' + venue + ' exit allows a conversation before the committed walks, then both resume', async t => {
    const { engine, draw } = await leaving(t, venue, end)
    if (venue !== cafe) assert.equal((await engine.triggerEncounter(students[0], students[1])).status, 'unavailable')
    await draw(0)
    const [chat] = engine.social.activeChatsFor(1)
    assert.equal(chat?.locale, venue)
    for (const s of engine.students.slice(0, 2)) {
      const encounter = s.decisionLog!.find(d => d.kind === 'encounter' && d.trigger === 'auto')
      assert.ok(encounter?.factors?.some(f => f.label === factor && f.value > 0))
      assert.equal(s.interruptedTrip?.targetLocale, s.dorm)
      assert.equal(s.interruptedTrip?.elapsedRatio, 0)
      assert.equal(s.interruptedTrip?.remainingSlots, engine.topology.slots_10min[venue][s.dorm])
    }
    for (let i = 0; i < 4 && engine.social.activeChatsFor(1).length; i++) await engine.stepTick()
    assert.ok(engine.students.slice(0, 2).every(s => s.destination === s.dorm))
    // The two routes need not round to the same number of frames.
    const pair = engine.students.slice(0, 2)
    const cost = (s: typeof pair[number]) => engine.topology.slots_10min[venue][s.dorm]
    for (let elapsed = 1; elapsed <= Math.max(...pair.map(cost)); elapsed++) {
      await engine.stepTick()
      for (const s of pair) {
        if (elapsed === cost(s)) assert.equal(s.locale, s.dorm)
        else if (elapsed < cost(s)) assert.equal(s.destination, s.dorm)
      }
    }
  })
}

test('a walk home and the following journey to class leave no spare exit slot', async t => {
  // First student's class starts at 78. The two legs take 2 + 1 slots.
  const { engine, draw } = await leaving(t, canteen, 75)
  await draw(0)
  assert.equal(engine.social.activeChatsFor(1).length, 0)
  assert.ok(engine.students.slice(0, 2).every(s => s.destination === s.dorm))
  assert.equal((await engine.triggerEncounter(students[0], students[1])).status, 'unavailable')
})

test('completed conversations help both sides, especially the listener, with bounded gains and room for rejection', async t => {
  const { engine } = await leaving(t, classroom, 60)
  const [s, peer] = engine.students
  const relation = engine.relationships.getRelationships(s.id)[peer.id]
  s.persona!.initiative = s.persona!.receptivity = 50
  s.energy = 80
  s.hunger = 20
  const score = (n: number, initiate = false, familiarity = 8, affinity = 0, slack = Infinity) => {
    const chats: DialogueMemory[] = Array.from({ length: n }, (_, i) => ({ id: 'chat-' + i, day: 1,
      tick: 1 + i, slots: 1, locale: classroom, peerIds: [peer.id], summary: '见面聊过', lines: ['你好', '嗯'] }))
    return willingness(s, initiate, 2, 60, 'outdoor_road_01', { ...relation, familiarity, affinity }, chats, slack).score
  }
  assert.ok(score(0) < socialRules.talk && score(1) >= socialRules.talk)
  assert.ok(score(1) > score(1, true))
  assert.ok(score(1) < score(2) && score(2) < score(3))
  assert.ok(score(3, false, 30) > score(3))
  assert.equal(score(4), score(40))
  assert.ok(score(3, false, 14, -30) < socialRules.talk)
  assert.ok(score(3, false, 14, 0, 1) < socialRules.talk)
})

test('two chats today soften the next automatic draw without making a willing friend refuse a direct greeting', async t => {
  const { engine, draw } = await leaving(t, classroom, 60)
  const [a, b] = engine.students
  for (const [s, peer] of [[a, b], [b, a]]) {
    for (const tick of [12, 30]) engine.memory.recordDialogue(s.id, { peerIds: [peer.id], day: 1, tick, slots: 1,
      locale: classroom, summary: '问了问近况。', lines: ['还顺利吗？', '挺好的。'] })
  }
  await draw(0.5)
  assert.equal(engine.social.activeChatsFor(1).length, 0)
  assert.equal((await engine.triggerEncounter(a.id, b.id)).status, 'started')
})

test('mutual history raises the draw chance and crowded exits give each person only one decision', async t => {
  const fresh = await leaving(t, classroom, 60)
  await fresh.draw(0.61)
  assert.equal(fresh.engine.social.activeChatsFor(1).length, 0)
  for (const size of [2, 4]) {
    const { engine, draw } = await leaving(t, classroom, 60, size)
    const a = engine.students[0], b = engine.students[size - 1]
    for (const [s, peer] of [[a, b], [b, a]]) {
      engine.memory.recordDialogue(s.id, { peerIds: [peer.id], day: 1, tick: 25, slots: 1, locale: classroom,
        summary: '一起讨论过作业。', lines: ['这题怎么做的？', '先看看第二页。'] })
    }
    await draw(size === 2 ? 0.61 : 0)
    const chats = engine.social.activeChatsFor(1)
    assert.ok(chats.some(c => [c.initiatorId, c.responderId].sort().join() === [a.id, b.id].join()))
    assert.equal(new Set(chats.flatMap(c => [c.initiatorId, c.responderId])).size, 2 * chats.length)
    for (const student of engine.students) {
      assert.ok((student.decisionLog?.filter(d => d.kind === 'encounter' && d.trigger === 'auto').length ?? 0) <= 1)
    }
  }
})
