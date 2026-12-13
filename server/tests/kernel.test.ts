import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import type { CampusTopology, Point } from '../../src/campusRoutes'
import { LocalCampusBridge, type CampusWorldFrame } from '../../src/campusBridge'
import { campusEventRegistry } from '../../src/events'
import { hobbyActions, hobbyByDorm } from '../../src/shared/hobbies'
import { placeName, separateFeet, type Rect } from '../../src/renderer/placement'
import type { MapDocument } from '../../src/shared/mapDocument'
import {
  SLOT_MINUTES, TICKS_PER_DAY, type InterruptedTrip, type PlannerContext, type PlannerPort,
  type ScheduleStep, type StudentKernelSnapshot, type ValidationIssue,
} from '../../src/shared/simContracts'
import { CampusSimulationEngine } from '../engine'
import { MockPlanner } from '../mockPlanner'
import { repairSchedule, ScheduleCursor, validateSchedule } from '../validator'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
const dorm = 'home_01'
const hall = 'indoor_dining_hall'
const ctx: PlannerContext = {
  day: 1, currTick: 138, currLocale: dorm, topology, weather: 'clear',
  student: { id: 'student_01', name: '林知遥', dorm, hunger: 20, energy: 65 },
}

function step(startTick: number, slots: number, locale = dorm, eventId = 'idle', args: ScheduleStep['args'] = { slots }): ScheduleStep {
  return { startTick, endTick: startTick + slots, slots, locale, eventId, args }
}

function assertValid(context: PlannerContext, schedule: ScheduleStep[]) {
  const result = validateSchedule({ ...context, schedule })
  assert.equal(result.ok, true, JSON.stringify(result.issues))
  assert.deepEqual(result.issues, [])
}

test('catalog timings and every move cost use the shared ten-minute clock', () => {
  assert.equal(SLOT_MINUTES * TICKS_PER_DAY, 24 * 60)
  for (const [id, minSlots, maxSlots] of [
    ['sleep_in_dorm', 2, 54], ['study_in_library', 2, 12], ['attend_class', 2, 9], ['drink_at_cafe', 1, 4],
    ['jog_at_sports_field', 2, 6], ['idle', 1, 6], ['initiate_chat', 1, 4],
  ] as const) {
    assert.deepEqual(campusEventRegistry.get(id)?.timing, { kind: 'bounded', minSlots, maxSlots })
  }
  for (const [id, slots] of [['eat_at_canteen', 2], ['post_campus_bulletin', 1], ['propose_social_event', 1]] as const) {
    assert.deepEqual(campusEventRegistry.get(id)?.timing, { kind: 'fixed', slots })
  }
  for (const from of topology.locales) {
    for (const to of topology.locales.filter(to => to.id !== from.id)) {
      const cost = topology.slots_10min[from.id][to.id]
      const start = TICKS_PER_DAY - cost
      assertValid({ ...ctx, currTick: start, currLocale: from.id }, [
        step(start, cost, from.id, 'move_to', { target_locale: to.id }),
      ])
    }
  }
})

test('dry-run reports the offending step and a Chinese correction', async t => {
  const travel = topology.slots_10min[dorm][hall]
  const cases: [string, ScheduleStep[], string, number][] = [
    ['gap', [step(139, 5)], 'time_gap', 0],
    ['overlap', [step(138, 3), step(140, 4)], 'time_overlap', 1],
    ['short day', [step(138, 5)], 'day_boundary', 0],
    ['overlong day', [step(138, 6), step(144, 1)], 'day_boundary', 1],
    ['teleport', [step(138, 6, hall)], 'locale_mismatch', 0],
    ['wrong move cost', [step(138, travel - 1, dorm, 'move_to', { target_locale: hall })], 'slot_mismatch', 0],
    ['wrong room', [step(138, 2, dorm, 'eat_at_canteen', {})], 'invalid_event', 0],
    ['unbounded idle', [step(138, 7)], 'invalid_event', 0],
    ['inconsistent end', [{ ...step(138, 6), endTick: 143 }], 'invalid_ticks', 0],
    ['fractional duration', [step(138, 2.5)], '', 0],
    ['missing destination', [step(138, 1, dorm, 'move_to', {})], '', 0],
    ['unknown destination', [step(138, 2, dorm, 'move_to', { target_locale: 'nowhere' })], '', 0],
    ['unrecorded journey', [step(138, 2, dorm, 'resume_move', { target_locale: hall, remaining_slots: 2 })], 'invalid_trip', 0],
  ]
  for (const [label, schedule, code, index] of cases) {
    await t.test(label, () => {
      const result = validateSchedule({ ...ctx, schedule })
      assert.equal(result.ok, false)
      const issue = result.issues.find(i => (!code || i.code === code) && (code === 'day_boundary' || i.stepIndex === index))
      assert.ok(issue, JSON.stringify(result.issues))
      assert.match(issue.message, /[\u3400-\u9fff]/)
    })
  }
  const interruptedTrip: InterruptedTrip = {
    fromLocale: dorm, targetLocale: hall, totalSlots: travel, remainingSlots: 2, elapsedRatio: 1 - 2 / travel,
  }
  for (const args of [{ target_locale: hall, remaining_slots: 3 }, { target_locale: dorm, remaining_slots: 2 }]) {
    const result = validateSchedule({ ...ctx, interruptedTrip, schedule: [step(138, 2, dorm, 'resume_move', args)] })
    assert.ok(result.issues.some(i => i.code === 'invalid_trip' && i.stepIndex === 0))
  }
  assertValid({ ...ctx, interruptedTrip }, [
    step(138, 2, dorm, 'resume_move', { target_locale: hall, remaining_slots: 2 }), step(140, 4, hall),
  ])
})

test('repair inserts a missing walk, preserves the intended visit, clamps a duration and fills the day', () => {
  const library = 'indoor_library'
  const start = { ...ctx, currTick: 102 }
  const schedule = [step(start.currTick + topology.slots_10min[dorm][library], 40, library, 'study_in_library', { slots: 40, topic: '城市设计' })]
  const repaired = repairSchedule({ ...start, schedule })
  assertValid(start, repaired)
  assert.deepEqual(repaired, repairSchedule({ ...start, schedule }))
  assert.equal(repaired[0].eventId, 'move_to')
  assert.equal(repaired[0].slots, topology.slots_10min[dorm][library])
  const study = repaired.find(s => s.eventId === 'study_in_library')
  assert.equal(study?.slots, 12)
  assert.equal(study?.args.topic, '城市设计')
  assert.equal(repaired.at(-1)?.endTick, TICKS_PER_DAY)
  const bedtime = repairSchedule({ ...ctx, schedule: [] })
  assertValid(ctx, bedtime)
  assert.equal(bedtime[0].eventId, 'sleep_in_dorm')
})

test('all six agents receive exact rejection feedback twice and succeed on their third plan', async () => {
  const mock = new MockPlanner({ invalidAttempts: 2 })
  const feedback = new Map<string, (ValidationIssue[] | undefined)[]>()
  const planner: PlannerPort = {
    planDay(context, errors) {
      const calls = feedback.get(context.student.id) ?? []
      calls.push(errors && structuredClone(errors))
      feedback.set(context.student.id, calls)
      return mock.planDay(context, errors)
    },
    replanRemaining: mock.replanRemaining.bind(mock),
  }
  const engine = await CampusSimulationEngine.create({ startTick: 0, planner })
  assert.equal(engine.meta.barrierStatus, 'ready')
  assert.equal(engine.meta.tickInDay, 0)
  assert.equal(feedback.size, 6)
  for (const student of engine.students) {
    const calls = feedback.get(student.id)!
    assert.equal(calls.length, 3)
    assert.ok(!calls[0]?.length)
    for (const errors of calls.slice(1)) {
      assert.ok(errors?.some(i => i.stepIndex === 0 && i.code === 'time_gap' && /[\u3400-\u9fff]/.test(i.message)))
    }
    assert.equal(student.validationAttempts, 3)
    assertValid({ ...ctx, currTick: 0, currLocale: student.dorm, student }, student.schedule)
  }
})

test('permanently invalid and throwing planners both fall back without stalling the clock', async () => {
  const throws = () => { throw new Error('测试规划器异常') }
  for (const planner of [new MockPlanner({ invalidAttempts: Infinity }), { planDay: throws, replanRemaining: throws }]) {
    const engine = await CampusSimulationEngine.create({ planner })
    assert.equal(engine.meta.tickInDay, 45)
    for (const student of engine.students) {
      assert.ok(student.validationAttempts >= 3)
      assert.ok(student.lastValidationErrors.length)
      assertValid({ ...ctx, currTick: 45, currLocale: student.dorm, student }, student.schedule)
    }
    await engine.stepTick()
    assert.equal(engine.meta.tickInDay, 46)
    assert.equal(engine.meta.barrierStatus, 'ready')
  }
})

test('a walk interruption resumes the original route, charges only its remaining slots, and finishes the day', async () => {
  const mock = new MockPlanner()
  let observed: InterruptedTrip | undefined
  const engine = await CampusSimulationEngine.create({
    rng: () => 1, planner: {
      planDay: mock.planDay.bind(mock),
      replanRemaining(context, errors) {
        observed = structuredClone(context.interruptedTrip)
        return mock.replanRemaining(context, errors)
      },
    },
  })
  const student = () => engine.students[0]
  const active = () => student().schedule[student().activeStepIndex]
  while (active().eventId !== 'move_to' || active().slots < 2) {
    assert.equal(engine.meta.day, 1, 'expected a multi-slot walk on day one')
    await engine.stepTick()
  }
  const walk = structuredClone(active())
  await engine.stepTick()
  const stoppedAt = engine.meta.tickInDay
  await engine.interruptAgent(student().id, '途中遇到同学')
  const expected = {
    fromLocale: walk.locale, targetLocale: walk.args.target_locale as string,
    totalSlots: walk.slots, remainingSlots: walk.slots - 1, elapsedRatio: 1 / walk.slots,
  }
  assert.ok(observed)
  assert.ok(Math.abs(observed.elapsedRatio - expected.elapsedRatio) < 1e-10)
  assert.deepEqual({ ...observed, elapsedRatio: expected.elapsedRatio }, expected)
  assert.equal(engine.meta.tickInDay, stoppedAt)
  assert.equal(active().eventId, 'resume_move')
  assert.equal(active().slots, expected.remainingSlots)
  assert.equal(active().args.target_locale, expected.targetLocale)
  assert.ok(student().actionHistory.some(h => h.text.includes('途中遇到同学')))
  assertValid({ ...ctx, currTick: stoppedAt, currLocale: walk.locale, student: student(), interruptedTrip: observed }, student().schedule)
  for (let i = 0; i < expected.remainingSlots; i++) await engine.stepTick()
  assert.equal(student().locale, expected.targetLocale)
  assert.equal(student().interruptedTrip, undefined)
  assert.ok(student().actionHistory.some(h => h.eventId === 'resume_move'))
  while (engine.meta.day === 1) await engine.stepTick()
  assert.equal(engine.meta.tickInDay, 0)
  assert.equal(engine.meta.barrierStatus, 'ready')
})

function checkDay(student: StudentKernelSnapshot, day: number) {
  assertValid({ ...ctx, student, day, currTick: 0, currLocale: student.locale }, student.schedule)
  assert.equal(student.validationAttempts, 1)
  assert.deepEqual(student.lastValidationErrors, [])
  const sleeps = student.schedule.filter(s => s.eventId === 'sleep_in_dorm')
  assert.equal(sleeps[0].startTick, 0)
  assert.equal(sleeps.at(-1)?.endTick, 144)
  assert.ok(sleeps.every(s => s.locale === student.dorm))
  const meals = student.schedule.filter(s => s.eventId === 'eat_at_canteen')
  assert.equal(meals.length, 3)
  for (const [index, [first, last]] of [[36, 60], [64, 86], [99, 122]].entries()) {
    assert.ok(meals[index].startTick >= first && meals[index].startTick <= last,
      `${student.name} on day ${day}, meal ${index + 1} starts at ${meals[index].startTick}`)
  }
  for (const event of ['attend_class', 'study_in_library', 'drink_at_cafe', 'jog_at_sports_field']) {
    assert.ok(student.schedule.some(s => s.eventId === event), `${student.name} lacks ${event}`)
  }
}

test('288 deterministic ticks across two full days, all six students', async () => {
  const engine = await CampusSimulationEngine.create({ startTick: 0, rng: () => 1 })
  const replay = await CampusSimulationEngine.create({ startTick: 0, rng: () => 1 })
  assert.deepEqual(engine.students.map(s => s.name), ['林知遥', '陈子谦', '沈若宁', '周明远', '许清禾', '陆嘉树'])
  for (let day = 1; day <= 2; day++) {
    assert.equal(engine.meta.day, day)
    assert.equal(engine.meta.tickInDay, 0)
    assert.ok(new Set(engine.students.map(s => JSON.stringify(s.schedule.map(v => [v.eventId, v.startTick])))).size > 1)
    const visited = new Map(engine.students.map(s => [s.id, new Set([s.locale])]))
    for (const s of engine.students) checkDay(s, day)
    for (let tick = 0; tick < TICKS_PER_DAY; tick++) {
      assert.equal(engine.meta.tickInDay, tick)
      assert.equal(engine.meta.barrierStatus, 'ready')
      for (const s of engine.students) {
        const action = s.schedule[s.activeStepIndex]
        assert.ok(action.startTick <= tick && tick < action.endTick)
        assert.equal(s.verb, action.eventId === 'practice_hobby' ? hobbyActions[hobbyByDorm[s.dorm]] :
          action.eventId === 'study_in_library' && !action.args.book_title ? '自习' :
          campusEventRegistry.get(action.eventId)?.visual.verb)
        visited.get(s.id)!.add(s.locale)
      }
      await Promise.all([engine.stepTick(), replay.stepTick()])
      for (const s of engine.students) {
        assert.ok(s.hunger >= 0 && s.hunger <= 100)
        assert.ok(s.energy >= 0 && s.energy <= 100)
      }
    }
    for (const s of engine.students) {
      assert.ok(s.actionHistory.some(entry => entry.day === day && entry.text && entry.eventId === 'eat_at_canteen'))
      assert.ok(visited.get(s.id)!.size >= 5)
    }
    assert.deepEqual(engine.students, replay.students)
  }
  assert.equal(engine.meta.day, 3)
  assert.equal(engine.meta.tickInDay, 0)
  for (const s of engine.students) checkDay(s, 3)
})

test('one pending student holds the midnight barrier and a concurrent step until all plans validate', async () => {
  const mock = new MockPlanner()
  let entered!: () => void
  let release!: () => void
  const waiting = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const engine = await CampusSimulationEngine.create({
    startTick: 143,
    planner: {
      async planDay(context, errors) {
        if (context.day === 2 && context.student.id === 'student_06') {
          entered()
          await gate
        }
        return mock.planDay(context, errors)
      },
      replanRemaining: mock.replanRemaining.bind(mock),
    },
  })
  const midnight = engine.stepTick()
  const next = engine.stepTick()
  try {
    await waiting
    assert.equal(engine.meta.day, 1)
    assert.equal(engine.meta.tickInDay, 143)
    assert.equal(engine.meta.barrierStatus, 'planning')
    for (const student of engine.snapshot().students) {
      assert.equal(student.schedule[student.activeStepIndex]?.startTick, 143)
    }
  } finally {
    release()
    await Promise.all([midnight, next])
  }
  assert.equal(engine.meta.day, 2)
  assert.equal(engine.meta.tickInDay, 1)
  assert.equal(engine.meta.barrierStatus, 'ready')
})

test('needs and bubbles follow the registry, with meal effects applied once at completion', async () => {
  const engine = await CampusSimulationEngine.create({ startTick: 45, rng: () => 1 })
  const student = () => engine.students[0]
  const active = () => student().schedule[student().activeStepIndex]
  let meals = 0
  const bounded = (n: number) => Math.max(0, Math.min(100, n))
  while (!meals && engine.meta.tickInDay < 60) {
    const action = active()
    const event = campusEventRegistry.get(action.eventId)!
    const before = { hunger: student().hunger, energy: student().energy }
    const finished = action.endTick === engine.meta.tickInDay + 1
    if (action.eventId === 'eat_at_canteen') {
      assert.ok(student().thought?.text.includes(String(action.args.meal_note)))
      if (finished) meals++
    }
    await engine.stepTick()
    assert.equal(student().hunger, bounded(bounded(before.hunger + (event.effects?.hungerDeltaPerSlot ?? 0)) +
      (finished ? event.effects?.hungerDeltaOnFinish ?? 0 : 0)))
    assert.equal(student().energy, bounded(bounded(before.energy + (event.effects?.energyDeltaPerSlot ?? 0)) +
      (finished ? event.effects?.energyDeltaOnFinish ?? 0 : 0)))
  }
  assert.equal(meals, 1)
  assert.equal(student().actionHistory.filter(h => h.eventId === 'eat_at_canteen').length, 1)
})

test('repair resumes an interrupted trip even when the replacement planner fails every time', async () => {
  const mock = new MockPlanner()
  const engine = await CampusSimulationEngine.create({
    rng: () => 1, planner: {
      planDay: mock.planDay.bind(mock),
      replanRemaining: () => [],
    },
  })
  const student = () => engine.students[0]
  assert.equal(student().schedule[0].eventId, 'move_to')
  await engine.stepTick()
  await engine.interruptAgent(student().id, '临时接电话')
  assert.ok(student().interruptedTrip)
  assert.equal(student().schedule[0].eventId, 'resume_move')
  assert.equal(student().schedule[0].slots, student().interruptedTrip?.remainingSlots)
  assertValid({
    ...ctx, currTick: engine.meta.tickInDay, currLocale: student().dorm, student: student(),
    interruptedTrip: student().interruptedTrip,
  }, student().schedule)
})

test('playback interpolates on the walking polyline and a paused fractional interruption preserves position', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const engine = await CampusSimulationEngine.create({ msPerTick: 2000 })
  t.after(() => engine.dispose())
  const first = engine.students[0]
  const original = first.schedule[0]
  assert.equal(original.eventId, 'move_to')
  const target = String(original.args.target_locale)
  const fromNode = engine.routes.locales.get(first.dorm)!.arrival_node
  const toNode = engine.routes.locales.get(target)!.arrival_node
  const legs = engine.routes.plan(fromNode, toNode)!
  const walkingMinutes = legs.reduce((sum, leg) => sum + leg.edge.minutes * Math.abs(leg.end - leg.start), 0)
  await engine.play()
  for (const elapsed of [250, 750, 1250]) {
    now = 1000 + elapsed
    const actual = engine.snapshot().students[0]
    const sample = engine.routes.sample(legs, walkingMinutes * (elapsed / (2000 * original.slots)))!
    assert.equal(actual.locale, sample.locale)
    assert.ok(Math.hypot(actual.position[0] - sample.position[0], actual.position[1] - sample.position[1]) < 1e-6)
    assert.equal(engine.meta.tickInDay, 45)
  }
  await engine.pause()
  const paused = engine.snapshot().students[0].position
  now += 5000
  await engine.interruptAgent(first.id, '停下来问路')
  assert.deepEqual(engine.snapshot().students[0].position, paused)
  assert.equal(original.slots, 2)
  assert.equal(first.interruptedTrip?.remainingSlots, 1)
  assert.equal(first.schedule[first.activeStepIndex].slots, 1)
  assert.equal(first.interruptedTrip?.elapsedRatio, 0.625 / original.slots)
})

test('an interruption rounds remaining physical minutes once, not the rounded slot reservation twice', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const engine = await CampusSimulationEngine.create({ msPerTick: 2000, env: {}, rng: () => 1 })
  t.after(() => engine.dispose())
  const student = engine.students[0]
  assert.equal(student.destination, hall)
  assert.equal(student.schedule[0].slots, 2)
  await engine.play()
  now = 500
  await engine.pause()
  await engine.interruptAgent(student.id, '问路')
  // 15.56605 min × 7/8 leaves 13.62 min, despite 1.75 reserved slots.
  assert.equal(student.interruptedTrip?.elapsedRatio, 0.125)
  assert.equal(student.interruptedTrip?.remainingSlots, 1)
  await engine.stepTick()
  assert.equal(student.locale, hall)
  assert.equal(student.interruptedTrip, undefined)
})

test('a two-slot walk started between ticks can resume its final slot before midnight', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  const engine = await CampusSimulationEngine.create({ startTick: 142, msPerTick: 2000 })
  t.after(() => engine.dispose())
  await engine.play()
  now += 800
  await engine.pause()
  const destination = hall
  assert.equal(topology.slots_10min[dorm][destination], 2)
  await engine.dispatch({ type: 'move', agentId: 'student_01', destination })
  await engine.stepTick()
  await engine.interruptAgent('student_01', '接电话')
  assert.equal(engine.students[0].interruptedTrip?.remainingSlots, 1)
  assert.equal(engine.students[0].interruptedTrip?.elapsedRatio, 0.5)
  assert.equal(engine.students[0].schedule[0].eventId, 'resume_move')
  await engine.stepTick()
  assert.equal(engine.meta.day, 2)
  assert.equal(engine.meta.tickInDay, 0)
  assert.equal(engine.students[0].locale, destination)
})

const seatedRooms = [
  { locale: hall, prefix: 'dining_table', definition: 'core:dining_table@2', name: '校园食堂餐桌', event: 'eat_at_canteen' },
  { locale: 'indoor_library', prefix: 'reading_table', definition: 'core:reading_desk@1', name: '图书馆阅览桌', event: 'study_in_library' },
  { locale: 'indoor_teaching_building', prefix: 'lecture_desk', definition: 'core:reading_desk@1', name: '课桌与座椅', event: 'attend_class' },
] as const

function assertSeparated(points: Point[], minimum: number) {
  for (const [index, [x, y]] of points.entries()) {
    for (const [otherX, otherY] of points.slice(index + 1)) {
      assert.ok(Math.hypot(otherX - x, otherY - y) >= minimum,
        `(${x}, ${y}) and (${otherX}, ${otherY}) must be at least ${minimum} map units apart`)
    }
  }
}

test('every topology prop has its unfolded map position and each seating grid has exactly six desks or tables', () => {
  const map: MapDocument = JSON.parse(readFileSync(new URL('../../public/campus_map.json', import.meta.url), 'utf8'))
  const marks = new Map(map.layout.props.map(mark => [mark.id, mark]))
  const spaces = new Map(map.layout.spaces.map(space => [space.id, space]))
  const props = topology.locales.flatMap(locale => locale.props)
  assert.equal(map.content_hash, topology.map_hash)
  assert.deepEqual(new Set(props.map(p => p.id)), new Set(marks.keys()))
  for (const prop of props) {
    const mark = marks.get(prop.id)!
    const u = spaces.get(mark.space)?.unfold
    assert.deepEqual(prop.position, u ? [u.offset_x + u.scale * mark.x, u.offset_y + u.scale * mark.y] : [mark.x, mark.y], prop.id)
    assert.ok(prop.position.every(Number.isFinite))
  }
  for (const { locale, prefix, definition, name } of seatedRooms) {
    const room = topology.locales.find(l => l.id === locale)!
    const seats = room.props.filter(p => p.id.startsWith(prefix) || p.definition === definition)
    assert.deepEqual(seats.map(p => p.id).sort(), Array.from({ length: 6 }, (_, i) => prefix + '_' + (i + 1)))
    for (const seat of seats) {
      assert.equal(seat.definition, definition)
      assert.equal(seat.name, name + ' ' + seat.id.slice(-1))
    }
    const points = seats.map(p => p.position!)
    const rows = new Set(points.map(([, y]) => y))
    assert.equal(rows.size, 2)
    for (const row of rows) assert.equal(points.filter(([, y]) => y === row).length, 3)
    assertSeparated(points, 90)
  }
})

function assertRoomFull(students: CampusWorldFrame['students'], locale: string, prefix: string) {
  const seats = topology.locales.find(l => l.id === locale)!.props.filter(prop => prop.id.startsWith(prefix))
  assert.equal(students.length, 6)
  assert.deepEqual(new Set(students.map(s => s.seatPropId)), new Set(seats.map(p => p.id)))
  for (const student of students) {
    assert.equal(student.locale, locale)
    assert.deepEqual(student.position, seats.find(p => p.id === student.seatPropId)!.position)
  }
  assertSeparated(students.map(s => s.position), 90)
}

test('the default timetable seats all six students at once for class, library study and lunch', async () => {
  const engine = await CampusSimulationEngine.create({ startTick: 0, rng: () => 1 })
  const observed = new Set<string>()
  while (engine.meta.tickInDay < 86) {
    const { students } = engine.snapshot()
    for (const { event, locale, prefix } of seatedRooms) {
      if (students.every(s => s.schedule[s.activeStepIndex].eventId === event)) {
        assertRoomFull(students, locale, prefix)
        observed.add(event)
      }
    }
    for (const student of students.filter(s => s.destination)) assert.equal(student.seatPropId, undefined)
    await engine.stepTick()
  }
  assert.equal(observed.size, seatedRooms.length)
})

test('walking playback frames keep the seated classmates anchored between snapshots', async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  const engine = await CampusSimulationEngine.create({ rng: () => 1, startTick: 45, msPerTick: 2000 })
  t.after(() => engine.dispose())
  let seated = engine.students.filter(s => s.seatPropId)
  while (!seated.length || !engine.students.some(s => s.destination)) {
    assert.ok(engine.meta.tickInDay < 70, 'expected seated students and walkers in the morning')
    await engine.stepTick()
    seated = engine.students.filter(s => s.seatPropId)
  }
  const anchors = seated.map(s => [s.id, s.seatPropId, s.position])
  let frame: CampusWorldFrame | undefined
  engine.subscribe(msg => { if (msg.type === 'frame') frame = msg.frame })
  await engine.play()
  now += 50
  t.mock.timers.tick(50)
  assert.ok(frame)
  assert.deepEqual(frame.students.filter(s => s.seatPropId).map(s => [s.id, s.seatPropId, s.position]), anchors)
  assert.ok(frame.students.filter(s => s.destination).every(s => !s.seatPropId))
})

test('a simultaneous departure frees the last seat for an arrival, with stable assignments across replans and midnight', async () => {
  // Five seats force the arriving first student to use the departing last student's seat on the same tick.
  const limited = structuredClone(topology)
  const room = limited.locales.find(l => l.id === hall)!
  room.props = room.props.filter(p => p.id !== 'dining_table_6')
  const swap = 135
  const plan = (context: PlannerContext) => {
    const cursor = new ScheduleCursor(context)
    if (context.day === 1) {
      if (context.student.id === 'student_01') cursor.fillUntil(swap - limited.slots_10min[context.currLocale][hall])
      cursor.moveTo(hall)
      cursor.append('eat_at_canteen', {})
      if (context.student.id === 'student_06') {
        cursor.fillUntil(swap)
        cursor.moveTo(context.student.dorm)
      }
    }
    cursor.fillUntil(TICKS_PER_DAY)
    return cursor.steps
  }
  const engine = await CampusSimulationEngine.create({ rng: () => 1, startTick: 120, topology: limited, planner: {
    planDay: plan,
    replanRemaining(context) {
      const cursor = new ScheduleCursor(context)
      cursor.append('eat_at_canteen', {})
      cursor.fillUntil(TICKS_PER_DAY)
      return cursor.steps
    },
  } })
  while (engine.meta.tickInDay < swap - 1) await engine.stepTick()
  const before = engine.snapshot().students.map(s => s.seatPropId)
  assert.equal(before[0], undefined)
  assert.equal(new Set(before.slice(1)).size, 5)
  assert.ok(before.slice(1).every(Boolean))
  await engine.stepTick()
  const after = engine.snapshot().students
  assert.equal(after[5].destination, after[5].dorm)
  assert.equal(after[5].seatPropId, undefined)
  assert.equal(after[0].seatPropId, before[5])
  assert.deepEqual(after.slice(1, 5).map(s => s.seatPropId), before.slice(1, 5))
  const occupied = after.slice(0, 5).map(s => [s.seatPropId, s.position])
  await engine.interruptAgent(after[2].id)
  while (engine.meta.day === 1) {
    assert.deepEqual(engine.students.slice(0, 5).map(s => [s.seatPropId, s.position]), occupied)
    await engine.stepTick()
  }
  assert.deepEqual(engine.students.slice(0, 5).map(s => [s.seatPropId, s.position]), occupied)
  assert.match(engine.students[5].seatPropId ?? '', /bed/)
})

test('café overflow and outdoor idling give every student a separate place to stand', async () => {
  const cafe = 'indoor_flower_cafe'
  const plaza = 'outdoor_plaza_01'
  const plan = (context: PlannerContext) => {
    const cursor = new ScheduleCursor(context)
    cursor.moveTo(cafe)
    cursor.fillUntil(60)
    cursor.append('drink_at_cafe', { slots: 2 })
    cursor.moveTo(plaza)
    cursor.fillUntil(TICKS_PER_DAY)
    return cursor.steps
  }
  const engine = await CampusSimulationEngine.create({ rng: () => 1, startTick: 50, planner: { planDay: plan, replanRemaining: plan } })
  while (engine.meta.tickInDay < 60) await engine.stepTick()
  const cafeSeats = topology.locales.find(l => l.id === cafe)!.props.filter(p => p.id.endsWith('__seat'))
  const seated = engine.students.filter(s => s.seatPropId)
  assert.deepEqual(seated.map(s => s.seatPropId).sort(), cafeSeats.map(p => p.id).sort())
  assertSeparated(engine.students.map(s => s.position), 26)
  while (engine.meta.tickInDay < 70) await engine.stepTick()
  assert.ok(engine.students.every(s => s.locale === plaza && !s.seatPropId))
  assertSeparated(engine.students.map(s => s.position), 26)
})

test('offline arrivals allocate all six seats and release them as soon as the next walk starts', t => {
  let now = 0
  let nextFrame: FrameRequestCallback
  t.mock.method(performance, 'now', () => now)
  globalThis.requestAnimationFrame = callback => { nextFrame = callback; return 1 }
  globalThis.cancelAnimationFrame = () => {}
  const bridge = new LocalCampusBridge(topology)
  t.after(() => {
    bridge.dispose()
    Reflect.deleteProperty(globalThis, 'requestAnimationFrame')
    Reflect.deleteProperty(globalThis, 'cancelAnimationFrame')
  })
  let frame!: CampusWorldFrame
  bridge.subscribe(next => { frame = next })
  for (const { locale, prefix } of seatedRooms) {
    for (const { id } of frame.students) bridge.dispatch({ type: 'move', student: id, destination: locale })
    assert.ok(frame.students.every(s => s.destination === locale && !s.seatPropId))
    now += 60000
    nextFrame!(now)
    assertRoomFull(frame.students, locale, prefix)
  }
})

test('six coincident villagers can separate next to a room corner at different camera angles', () => {
  const keepInside = (x: number, y: number): Point => [
    Math.max(24, Math.min(320, x)), Math.max(24, Math.min(260, y)),
  ]
  for (const yaw of [0, Math.PI / 3, Math.PI, Math.PI * 1.75]) {
    const taken: Point[] = [[24, 24]]
    // The first point is an occupied chair. Nearby walkers must make room for it.
    for (let i = 1; i < 6; i++) {
      const point = separateFeet(24, 24, yaw, taken, keepInside)
      assert.deepEqual(point, separateFeet(24, 24, yaw, taken, keepInside))
      assert.deepEqual(point, keepInside(...point))
      taken.push(point)
    }
    assert.deepEqual(taken[0], [24, 24])
    assertSeparated(taken, 26)
  }
})

test('six nameplates stay in view and clear of every body and previously placed label', () => {
  const view = { x: 0, y: 0, width: 400, height: 240 }
  const bodies = Array.from({ length: 6 }, (_, i) => ({
    x: 110 + (i % 3) * 18, y: 8 + Math.floor(i / 3) * 60, width: 40, height: 70,
  }))
  const blocked: Rect[] = [...bodies]
  for (const { x, y } of bodies) {
    const name = placeName({ x: x - 12, y: y - 19, width: 64, height: 18 }, blocked, view)
    assert.ok(name.x >= 0 && name.y >= 0 && name.x + name.width <= view.width && name.y + name.height <= view.height)
    for (const box of blocked) {
      assert.ok(name.x + name.width <= box.x || box.x + box.width <= name.x ||
        name.y + name.height <= box.y || box.y + box.height <= name.y)
    }
    blocked.push(name)
  }
})
