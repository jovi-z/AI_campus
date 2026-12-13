import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { CampusRoutes, routeMinutes, walkingSlots, type CampusTopology } from '../../src/campusRoutes'
import { campusEventRegistry } from '../../src/events'
import { hobbyByDorm, hobbySlots, interestsOf } from '../../src/shared/hobbies'
import { defaultPersonas } from '../../src/shared/students'
import { coursesForDay, TIMETABLE_VERSION } from '../../src/shared/timetable'
import { CampusSimulationEngine } from '../engine'
import { MockPlanner, planFallbackSegment } from '../mockPlanner'
import { ScheduleCursor, validateSparseSchedule } from '../validator'
import { WorldStateStore } from '../worldState'
import { MemoryStore } from '../memoryStore'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
const context = (day: number, i = 0) => {
  const person = defaultPersonas[i]
  return { day, student: { ...person, energy: 84, hunger: 10 }, currTick: 0, currLocale: person.dorm,
    hobbies: person.hobbies, weather: 'clear' as const, topology }
}

test('a week has distinct major courses, shared blocks, no double bookings or weekend classes', () => {
  const planner = new MockPlanner()
  const weekly = new Map(defaultPersonas.map(p => [p.id, 0]))
  for (let day = 1; day <= 7; day++) {
    const courses = coursesForDay(day)
    assert.deepEqual(coursesForDay(day + 7), courses)
    if (day >= 6) assert.deepEqual(courses, [])
    else assert.equal(courses.filter(c => c.targetStudentIds.length === 1).length, 6)
    const occupied = new Set<string>()
    for (const c of courses) {
      assert.ok([6, 8, 9].includes(c.endTick - c.startTick))
      for (const id of c.targetStudentIds) weekly.set(id, weekly.get(id)! + 1)
      for (let tick = c.startTick; tick < c.endTick; tick++) {
        for (const key of [c.room, c.instructor, ...c.targetStudentIds]) {
          assert.ok(!occupied.has(key + '/' + tick), c.courseName + ' conflicts with ' + key)
          occupied.add(key + '/' + tick)
        }
      }
    }
    for (const i of defaultPersonas.keys()) {
      const ctx = context(day, i)
      const plan = planner.planDay(ctx)
      const attended = plan.filter(s => s.eventId === 'attend_class')
      assert.deepEqual(attended.map(s => [s.startTick, s.endTick]),
        coursesForDay(day, [ctx.student]).map(c => [c.startTick, c.endTick]))
      assert.equal(plan.filter(s => s.eventId === 'eat_at_canteen').length, 3)
    }
  }
  assert.deepEqual([...weekly.values()], Array(6).fill(9))
})

test('new plans respect personal class windows and simultaneous classes never mix notes', async t => {
  const ctx = { ...context(1), currLocale: 'indoor_teaching_building', currTick: 78 }
  const cursor = new ScheduleCursor(ctx)
  cursor.append('attend_class', { slots: 8 })
  const schedule = cursor.steps
  assert.ok(validateSparseSchedule({ ...ctx, schedule }).ok)
  assert.equal(validateSparseSchedule({ ...ctx, day: 6, schedule }).ok, false)
  assert.equal(validateSparseSchedule({ ...ctx, student: context(1, 1).student, schedule }).ok, false)
  const memory = new MemoryStore(null)
  const world = new WorldStateStore(topology, null)
  const a = world.finishStep(ctx.student, schedule[0], 1, memory)!
  assert.match(a.summary, /建筑设计基础/)
  assert.doesNotMatch(a.summary, /植物形态学|叶脉|计算机|数据结构/)
  assert.equal((a.details.courses as unknown[]).length, 1)
  const engine = await CampusSimulationEngine.create({ sparse: true, startTick: 0, env: {} })
  t.after(() => engine.dispose())
  assert.equal(engine.meta.timetableVersion, TIMETABLE_VERSION)
  const ownCourses = () => engine.getWorldState().timetable.filter(c => c.targetStudentIds.includes(ctx.student.id))
  await engine.updatePersona(ctx.student.id, { major: '计算机科学' })
  assert.equal(ownCourses().at(-1)?.courseName, '数据结构')
  await engine.updatePersona(ctx.student.id, { major: '自定义专业' })
  assert.equal(ownCourses().at(-1)?.courseName, '建筑设计基础')
})

test('solo practice requires the right room, equipment and hours, and cannot create a pair reservation', () => {
  for (const [index, p] of defaultPersonas.entries()) {
    const ctx = { ...context(1, index), currTick: 108 }
    const hobby = hobbyByDorm[p.dorm]
    const args = { hobby, slots: hobbySlots[hobby] }
    assert.ok(interestsOf(p).includes(hobby))
    const draft = new ScheduleCursor(ctx)
    assert.equal(draft.append('practice_hobby', { ...args, hobby: hobby === 'drawing' ? 'gaming' : 'drawing' }), false)
    assert.equal(draft.append('hobby_together', { ...args, appointment_id: 'made-up', partner_id: 'other' }), false)
    assert.ok(draft.append('practice_hobby', args))
    assert.equal(new ScheduleCursor({ ...ctx, student: context(1, (index + 1) % 6).student })
      .append('practice_hobby', args), false)
    const end = hobby === 'piano' || hobby === 'sport' ? 126 : 132
    assert.ok(new ScheduleCursor({ ...ctx, currTick: end - args.slots }).append('practice_hobby', args))
    assert.equal(new ScheduleCursor({ ...ctx, currTick: end - args.slots + 1 }).append('practice_hobby', args), false)
    const afterMeal = [{ eventId: 'eat_at_canteen', startTick: 104, endTick: 106, slots: 2,
      locale: 'indoor_dining_hall', args: {} }]
    const gap = { ...ctx, currTick: 112 }
    assert.ok(planFallbackSegment(gap, afterMeal).some(s => s.eventId === 'practice_hobby'))
    assert.ok(!planFallbackSegment({ ...gap, hobbies: [] }, afterMeal).some(s => s.eventId === 'practice_hobby'))
  }
})

test('walking rounds to the nearest slot with half ties up and a minimum for any positive distance', () => {
  for (const length of [5, 10]) {
    assert.deepEqual([0, 0.01, 0.49, 1, 1.4999, 1.5, 2.1, 2.5].map(t => walkingSlots(t * length, length)),
      [0, 1, 1, 1, 1, 2, 2, 3])
  }
})

test('route interpolation and both slot matrices agree for every door-to-door path', () => {
  const routes = new CampusRoutes(topology)
  const histogram = [0, 0, 0]
  for (const [i, a] of topology.locales.entries()) for (const b of topology.locales.slice(i)) {
    const path = routes.plan(a.arrival_node, b.arrival_node)!
    const minutes = routeMinutes(path)
    assert.ok(Math.abs(minutes - topology.minutes[a.id][b.id]) < 1e-8)
    assert.equal(topology.minutes[a.id][b.id], topology.minutes[b.id][a.id])
    for (const [slots, length] of [[topology.slots_5min, 5], [topology.slots_10min, 10]] as const) {
      assert.equal(slots[a.id][b.id], slots[b.id][a.id])
      assert.equal(slots[a.id][b.id], a.id === b.id ? 0 : Math.max(1, Math.round(minutes / length)))
    }
    if (a.id !== b.id) histogram[topology.slots_10min[a.id][b.id]]++
  }
  assert.deepEqual(histogram, [0, 91, 14])
  for (const event of campusEventRegistry.listAll()) {
    const timing = event.timing
    if (timing.kind === 'bounded') {
      assert.ok(Number.isInteger(timing.minSlots) && timing.minSlots > 0)
      assert.ok(Number.isInteger(timing.maxSlots) && timing.minSlots <= timing.maxSlots)
    } else if (timing.kind === 'fixed') assert.ok(Number.isInteger(timing.slots) && timing.slots > 0)
    else assert.ok(['move_to', 'resume_move'].includes(event.id))
  }
})

test('offline free-window planning completes real classes, meals and hobbies over seven days', async t => {
  const engine = await CampusSimulationEngine.create({ sparse: true, startTick: 0, automaticRecording: false,
    rng: () => 1, env: {} })
  t.after(() => engine.dispose())
  const practiced = new Set<string>()
  for (let day = 1; day <= 7; day++) {
    for (let tick = 0; tick < 143; tick++) await engine.stepTick()
    for (const s of engine.students) {
      const rows = engine.memory.experiences(s.id, day).filter(e => e.day === day)
      const attendance = rows.filter(e => e.eventId === 'class_attendance')
      assert.deepEqual(attendance.map(e => e.details.courseId), coursesForDay(day, [s]).map(c => c.id))
      assert.ok(attendance.every(e => e.details.status === 'attended'))
      assert.equal(rows.filter(e => e.eventId === 'eat_at_canteen').length, 3)
      for (const e of rows.filter(e => e.eventId === 'practice_hobby')) {
        assert.equal(e.locale, s.dorm)
        assert.equal(e.details.hobby, hobbyByDorm[s.dorm])
        assert.equal(e.details.slots, hobbySlots[hobbyByDorm[s.dorm]])
        practiced.add(s.id)
      }
    }
    await engine.stepTick()
  }
  assert.equal(practiced.size, 6)
})
