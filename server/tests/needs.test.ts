import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { CampusTopology } from '../../src/campusRoutes'
import type { PlannerContext } from '../../src/shared/simContracts'
import { HUNGRY, LOW_ENERGY, needReminder } from '../../src/shared/studentNeeds'
import { defaultPersonas } from '../../src/shared/students'
import { currentContext } from '../decisions'
import { CampusSimulationEngine } from '../engine'
import type { SparsePlannerPort } from '../llm/planner'
import { needsBreak } from '../needs'
import { ScheduleCursor } from '../validator'

const dining = 'indoor_dining_hall'
const library = 'indoor_library'
const classroom = 'indoor_teaching_building'
const [reader] = defaultPersonas

async function fixture(t: TestContext, startTick = 87, stateDir: string | null = null) {
  const planner: SparsePlannerPort = {
    async planWakeUp(ctx, execute) {
      const cursor = new ScheduleCursor(ctx)
      if (ctx.student.id === reader.id) {
        if (startTick === 48) {
          cursor.moveTo(classroom)
          cursor.fillUntil(54)
          cursor.append('attend_class', { slots: 6 })
        }
        cursor.moveTo(library)
        cursor.append('study_in_library', { slots: 9, mode: 'read' })
      } else cursor.append('sleep_in_dorm', { slots: 36 })
      const result = execute('plan_schedule_segment', { steps: cursor.steps })
      return { attempts: 1, errors: result.ok ? [] : [result.message] }
    },
    async planGap() { return { attempts: 1, errors: [] } },
  }
  const engine = await CampusSimulationEngine.create({ planner, env: {}, startTick, stateDir,
    automaticRecording: false, recordingsDir: null, rng: () => 1 })
  t.after(() => engine.dispose())
  return engine
}

async function stepTo(engine: CampusSimulationEngine, tick: number) {
  while (engine.meta.tickInDay < tick) await engine.stepTick()
}

test('hunger interrupts a long reading block, without completing the book or duplicating the meal after restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-needs-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const engine = await fixture(t, 87, dir)
  const [s] = engine.students
  const reading = s.schedule.find(m => m.eventId === 'study_in_library')!
  await stepTo(engine, reading.startTick)
  s.hunger = HUNGRY - 1
  await engine.stepTick()
  assert.equal(s.destination, dining)
  assert.match(s.thought!.text, /你已经很饿了/)
  assert.ok(engine.memory.active(s.id).todaySchedule.some(m =>
    m.eventId === reading.eventId && m.status === 'cancelled' && m.reason?.includes('很饿')))
  assert.ok(!engine.memory.experiences(s.id, 1).some(m => m.eventId === reading.eventId))
  assert.match(currentContext(engine.memory, s, 1, engine.meta.tickInDay).text, /系统提醒，你已经很饿了/)
  const meal = s.schedule.find(m => m.eventId === 'eat_at_canteen')!
  const restored = await fixture(t, 87, dir)
  const [next] = restored.students
  assert.equal(next.destination, dining)
  await stepTo(restored, meal.startTick)
  assert.match(needReminder(next, next.schedule[next.activeStepIndex].eventId), /正在用餐/)
  await stepTo(restored, meal.endTick + 1)
  assert.equal(needReminder(next), '')
  assert.equal(next.decisionLog?.filter(m => m.title === '饥饿提醒').length, 1)
  assert.equal(restored.memory.experiences(s.id, 1).filter(m => m.eventId === 'eat_at_canteen').length, 1)
})

test('a warning during class waits for dismissal, then changes the pre-booked trip exactly once', async t => {
  const engine = await fixture(t, 48)
  const [s] = engine.students
  await stepTo(engine, 54)
  s.hunger = HUNGRY - 1
  await stepTo(engine, 59)
  assert.equal(s.schedule[s.activeStepIndex].eventId, 'attend_class')
  assert.equal(s.decisionLog?.filter(m => m.title === '饥饿提醒').length, 1)
  await engine.stepTick()
  assert.equal(s.destination, dining)
  assert.ok(engine.memory.active(s.id).todaySchedule.some(m => m.eventId === 'attend_class' && m.status === 'completed'))
  assert.equal(s.decisionLog?.filter(m => m.title === '调整计划').length, 1)
})

test('a tired student can pause an activity and recover in place', async t => {
  const engine = await fixture(t)
  const [s] = engine.students
  await stepTo(engine, s.schedule.find(m => m.eventId === 'study_in_library')!.startTick)
  s.energy = LOW_ENERGY + 1
  await engine.stepTick()
  const pause = s.schedule[s.activeStepIndex]
  assert.equal(pause.eventId, 'idle')
  assert.equal(pause.locale, library)
  assert.match(s.thought!.text, /你已经很累了/)
  await stepTo(engine, pause.endTick)
  assert.ok(s.energy > LOW_ENERGY)
  assert.equal(s.decisionLog?.filter(m => m.title === '精力提醒').length, 1)
})

test('an exhausted student with time to get home takes a nap without restarting the walk', async t => {
  const engine = await fixture(t)
  const [s] = engine.students
  await stepTo(engine, s.schedule.find(m => m.eventId === 'study_in_library')!.startTick)
  s.energy = 11
  await engine.stepTick()
  const nap = s.schedule.find(m => m.eventId === 'sleep_in_dorm')!
  assert.equal(s.destination, s.dorm)
  await stepTo(engine, nap.startTick)
  assert.equal(s.schedule[s.activeStepIndex].eventId, 'sleep_in_dorm')
  await stepTo(engine, nap.endTick)
  assert.ok(s.energy > LOW_ENERGY)
  assert.equal(s.decisionLog?.filter(m => m.title === '精力提醒').length, 1)
})

test('bringing lunch forward retires its redundant walk, and never displaces a shared meal, a journey or a manual order', () => {
  const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
  const ctx: PlannerContext = { currLocale: library, currTick: 65, day: 1, weather: 'clear',
    student: { ...reader, energy: 60, hunger: HUNGRY }, topology }
  const cursor = new ScheduleCursor(ctx)
  cursor.append('study_in_library', { slots: 10 })
  cursor.moveTo(dining)
  cursor.append('eat_at_canteen', {})
  const draft = needsBreak(ctx, cursor.steps, [], [])!
  assert.deepEqual(draft.schedule.map(s => s.eventId), ['move_to', 'eat_at_canteen'])
  assert.equal(draft.schedule[0].startTick, ctx.currTick)
  assert.equal(needsBreak({ ...ctx, requestedDestination: classroom }, cursor.steps, [], []), undefined)
  assert.equal(needsBreak({ ...ctx, interruptedTrip: { fromLocale: library, targetLocale: classroom,
    remainingSlots: 1, totalSlots: 2, elapsedRatio: 0.5 } }, [], [], []), undefined)
  const shared = { ...draft.schedule[1], eventId: 'dine_together', args: { appointment_id: 'confirmed' } }
  assert.equal(needsBreak(ctx, [cursor.steps[0], shared], [], []), undefined)
  assert.equal(needsBreak(ctx, [{ ...cursor.steps[0], approachForAppointmentId: 'confirmed' }], [], []), undefined)
})
