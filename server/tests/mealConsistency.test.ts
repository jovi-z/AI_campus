import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { CampusTopology } from '../../src/campusRoutes'
import type { PlannerContext, ScheduleStep } from '../../src/shared/simContracts'
import { defaultPersonas } from '../../src/shared/students'
import { dream_consolidate } from '../dream'
import { CampusSimulationEngine } from '../engine'
import { isSpecialOrder } from '../environment/interactions'
import { MemoryStore, type EnvironmentMemory } from '../memoryStore'
import { planFallbackSegment, planMealSegment } from '../mockPlanner'
import { RelationshipStore } from '../relationships'
import { endLocale, ScheduleTools } from '../scheduleTools'
import { WorldStateStore } from '../worldState'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
const [persona, peer] = defaultPersonas
const dining = 'indoor_dining_hall'
const library = 'indoor_library'
const eat = 'eat_at_canteen'
const pair = 'dine_together'
const promise = { appointment_id: 'dinner', partner_id: peer.id }
const ctx: PlannerContext = { day: 1, currLocale: dining, currTick: 111,
  student: { ...persona, energy: 80, hunger: 20 }, topology, weather: 'clear' }

function step(eventId: string, startTick: number, args = {}, locale = dining): ScheduleStep {
  return { eventId, locale, startTick, endTick: startTick + 2, slots: 2, args }
}

test('meal checks distinguish completed servings from cancelled, missed and interrupted attempts', () => {
  const dinner = step(pair, 109, promise)
  assert.deepEqual(planMealSegment(ctx, [dinner]), [])
  const result: EnvironmentMemory = { id: 'dinner', eventId: pair, day: 1, tick: 111, locale: dining,
    summary: '一起在食堂用餐。', details: { status: 'completed' } }
  assert.deepEqual(planMealSegment(ctx, [], [], [result]), [], 'older shared meals have no dish field')
  for (const status of ['cancelled', 'missed', 'planned', 'active']) {
    const attempt = { ...dinner, status }
    assert.equal(planMealSegment(ctx, [attempt]).at(-1)?.eventId, eat)
    assert.equal(planMealSegment(ctx, [dinner], [], [{ ...result, details: { status } }]).at(-1)?.eventId, eat)
  }
  assert.equal(planMealSegment(ctx, [{ ...step(eat, 109), endTick: 110, slots: 1 }]).at(-1)?.eventId, eat)
  assert.equal(planMealSegment(ctx, [], [], [{ ...result, day: 0 }]).at(-1)?.eventId, eat)
  assert.deepEqual(planMealSegment({ ...ctx, currTick: 66 }, [step(eat, 62)]), [], 'early lunch still counts')
})

test('a planning tool cannot insert an extra meal after dining together or beside an accepted dinner', () => {
  const experience: EnvironmentMemory = { id: 'dinner', day: 1, tick: 111, locale: dining, eventId: pair,
    summary: '和同学吃了晚餐。', details: { status: 'completed', meal: 'dinner' } }
  const submit = (draft: ScheduleTools) => draft.execute('plan_schedule_segment', { steps: [step(eat, 111)] })
  const justAte = new ScheduleTools(ctx, [], undefined, [experience])
  assert.match(submit(justAte).message, /合餐也算用餐/)
  assert.equal(justAte.schedule.length, 0)
  const later = new ScheduleTools(ctx, [step(pair, 116, promise)], undefined, [])
  assert.equal(submit(later).ok, false)
  assert.ok(submit(new ScheduleTools(ctx, [], undefined, [{ ...experience, details: { status: 'cancelled' } }])).ok)
})

test('an urgent meal fits a gap outside normal hours only if both walks, class and reservations fit', () => {
  const hungry = { ...ctx, currTick: 88, currLocale: library, student: { ...ctx.student, hunger: 96 } }
  const dinner = step(pair, 108, promise)
  const segment = planMealSegment(hungry, [dinner])
  assert.deepEqual(segment.map(s => s.eventId), ['move_to', eat])
  assert.ok(new ScheduleTools(hungry, [dinner]).execute('plan_schedule_segment', { steps: segment }).ok)
  assert.deepEqual(planMealSegment({ ...hungry, requestedDestination: dining }, []), [])
  assert.deepEqual(planMealSegment(hungry, [step(pair, 95, promise)]), [])
  const earliest = segment.at(-1)!.endTick + topology.slots_10min[dining].indoor_teaching_building
  const course = { startTick: earliest, endTick: earliest + 6, targetStudentIds: [persona.id], courseName: '课堂' }
  assert.deepEqual(planMealSegment(hungry, [], [course]), segment)
  assert.deepEqual(planMealSegment(hungry, [], [{ ...course, startTick: earliest - 1 }]), [])
  assert.deepEqual(planMealSegment({ ...hungry, currTick: 135 }, []), [])
})

test('a bound model yields one open gap to an urgent meal, then resumes planning', async t => {
  let requests = 0
  const engine: CampusSimulationEngine = await CampusSimulationEngine.create({
    sparse: true, stateDir: null, recordingsDir: null, env: {}, rng: () => 1, startTick: 87,
    fetchImpl: async () => {
      requests++
      const idle = step('idle', engine.meta.tickInDay, { slots: 2 })
      return Response.json({ choices: [{ message: { content: JSON.stringify({ steps: [idle] }) } }] })
    },
  })
  t.after(() => engine.dispose())
  const [student] = engine.students
  await engine.updateLlmConfig({ providers: [{ id: 'local', name: 'local', model: 'test', baseUrl: 'http://campus.localhost/v1' }],
    studentProviders: { [student.id]: 'local' } })
  const gap = student.schedule.at(-1)!.endTick
  // Cross the threshold at the gap itself. Crossing earlier can now
  // interrupt an optional activity before this planning boundary.
  while (engine.meta.tickInDay < gap - 1) await engine.stepTick()
  student.hunger = 95
  await engine.stepTick()
  const meal = student.schedule.at(-1)!
  assert.equal(meal.eventId, eat)
  assert.equal(requests, 0)
  while (engine.meta.tickInDay < meal.endTick) await engine.stepTick()
  assert.equal(requests, 1)
  assert.ok(student.hunger <= 25)
  assert.equal(student.schedule[student.activeStepIndex].eventId, 'idle')
})

test('an evening appointment keeps the morning, lunch and afternoon classes available', () => {
  const dinner = step(pair, 108, promise)
  const courses = new WorldStateStore(topology, null).snapshot().timetable
  const executed: ScheduleStep[] = []
  const input = { ...ctx, currTick: 42, currLocale: persona.dorm }
  while (input.currTick < dinner.startTick) {
    const schedule = [...executed, dinner]
    const steps = planFallbackSegment(input, schedule, courses)
    const result = new ScheduleTools(input, schedule).execute('plan_schedule_segment', { steps })
    assert.ok(result.ok, result.message)
    const last = steps.at(-1)!
    assert.ok(last.endTick > input.currTick && last.endTick <= dinner.startTick)
    input.currTick = last.endTick
    input.currLocale = endLocale(last)
    executed.push(...steps)
  }
  assert.equal(input.currLocale, dining)
  assert.equal(executed.filter(s => s.eventId === eat).length, 2)
  assert.deepEqual(executed.filter(s => s.eventId === 'attend_class').map(s => s.startTick), [54, 78])
  assert.ok(executed.filter(s => s.approachForAppointmentId).every(s => s.startTick >= 96))
})

test('natural requests select available items and personal study does not turn into a library loan', () => {
  const world = new WorldStateStore(topology, null)
  const memory = new MemoryStore(null)
  memory.resetAll(2)
  const finish = (s: ScheduleStep) => world.finishStep(persona, s, 2, memory)!
  const dish = finish(step(eat, 105, { meal_note: '来份荠菜水饺，热乎一下。' }))
  assert.equal(dish.details.dish, '荠菜水饺')
  assert.equal(dish.details.substituted, undefined)
  assert.equal(finish({ ...step(eat, 112), note: '晚饭想吃玉米浓汤。' }).details.dish, '玉米浓汤')
  const other = finish(step(eat, 69, { meal_note: '龙虾饭' }))
  assert.ok(world.snapshot().dailyMenu.lunch.includes(String(other.details.dish)))
  assert.match(other.summary, /改选/)
  assert.doesNotMatch(other.summary, /龙虾饭/)
  const study = (tick: number, args: object) => finish(step('study_in_library', tick, { ...args, slots: 2 }, library))
  assert.equal(study(75, { book_title: '想翻翻《失眠者年鉴》并写读书笔记' }).details.book, '失眠者年鉴')
  assert.equal(study(78, { book_title: '自带建筑资料', topic: '采光' }).details.book, undefined)
  assert.equal(study(81, { topic: '算法练习' }).details.book, undefined)
  const replacement = study(84, { book_title: '尚未入馆的书' })
  assert.match(replacement.summary, /没找到.*改翻/)
  assert.ok(world.snapshot().libraryBooks.includes(String(replacement.details.book)))
  assert.ok(isSpecialOrder(step('drink_at_cafe', 90, { drink: '尝尝桂花·生椰 拿铁' }), 3))
})

test('dreams draw from actual results, preserving the original plan only in the archive', async () => {
  const memory = new MemoryStore(null)
  const world = new WorldStateStore(topology, null)
  const meal = { ...step(eat, 70, { meal_note: '龙虾饭' }), note: '试试龙虾饭' }
  const sleep = { ...step('sleep_in_dorm', 85, { slots: 2 }, persona.dorm), note: '午休' }
  memory.syncSchedule(persona.id, 1, [meal, sleep], 1)
  memory.cancelStep(persona.id, 1, sleep, '临时改了计划')
  const actual = world.finishStep(persona, meal, 1, memory)!
  let prompt = ''
  const dream = await dream_consolidate({ persona, day: 1, memory, relationships: new RelationshipStore(defaultPersonas, null),
    client: { async complete(_, { messages }) {
      prompt = messages.map(m => m.content).join('\n')
      return { calls: [], assistant: { role: 'assistant', content: null }, json: {
        dreamSummary: '我吃了一碗龙虾饭。', fuzzyHighlights: ['龙虾饭', '午休'], unresolvedWishes: [], relationshipUpdates: [],
      } }
    } } })
  assert.ok(prompt.includes(actual.summary))
  assert.doesNotMatch(prompt, /龙虾饭|午休/)
  assert.ok(dream.summary.includes(String(actual.details.dish)))
  assert.doesNotMatch(dream.summary, /龙虾饭|午休/)
  assert.equal(memory.archivedDay(persona.id, 1)?.todaySchedule[0].note, meal.note)

  const quiet = new MemoryStore(null)
  quiet.cancelStep(persona.id, 1, sleep, '没有午睡')
  const offline = await dream_consolidate({ persona, day: 1, memory: quiet, relationships: new RelationshipStore(defaultPersonas, null) })
  assert.doesNotMatch(offline.summary, /睡了一觉/)
})
