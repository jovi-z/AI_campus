import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import type { CampusTopology } from '../../src/campusRoutes'
import type { ScheduleStep } from '../../src/shared/simContracts'
import { defaultPersonas } from '../../src/shared/students'
import { coursesForDay } from '../../src/shared/timetable'
import { prepareScheduleCall } from '../intentSchedule'
import { OpenAiCompatibleClient } from '../llm/client'
import { LlmConfigStore } from '../llm/config'
import { LlmPlanner } from '../llm/planner'
import { buildPlanningPrompt, type PlanningInput } from '../llm/prompts'
import { ScheduleTools } from '../scheduleTools'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
const [persona, partner] = defaultPersonas
const input: PlanningInput = {
  day: 2, currTick: 42, currLocale: persona.dorm, weather: 'clear', persona,
  student: { ...persona, hunger: 45, energy: 71 }, topology, schedule: [], relationships: {},
  memory: { todaySchedule: [], environmentMemories: [], dialogueMemories: [], dreamSummaries: [] },
  world: { timetable: coursesForDay(2, [persona]), bulletinBoards: { plaza_bulletin_board: [], lecture_bulletin: [] },
    dailyMenu: { breakfast: [], lunch: [], dinner: [] }, libraryBooks: [] },
}
const hall = 'indoor_dining_hall', library = 'indoor_library', classroom = 'indoor_teaching_building'
const travel = topology.slots_10min
const plan = 'plan_schedule_segment'
const meal = { eventId: 'eat_at_canteen' }
const study = { eventId: 'study_in_library', durationSlots: 3, args: { mode: 'study' } }
const rest = { eventId: 'idle', durationSlots: 1 }
const anchor: ScheduleStep = { eventId: 'dine_together', locale: hall, startTick: 46, endTick: 48, slots: 2,
  args: { appointment_id: 'meal', partner_id: partner.id } }

function submit(ctx: PlanningInput, steps: unknown[]) {
  const draft = new ScheduleTools(ctx, ctx.schedule)
  const prepared = prepareScheduleCall(ctx, plan, { steps })
  const result = prepared.ok ? draft.execute(plan, prepared.args) : prepared
  return { ...result, schedule: draft.schedule }
}

test('model plans activities only, automatic walks work with both native tools and JSON', async () => {
  for (const native of [true, false]) {
    const config = new LlmConfigStore({ stateDir: null, env: {} })
    config.replace({ providers: [{ id: 'local', model: 'test', name: 'test', baseUrl: 'http://localhost:9999/v1' }],
      defaultProviderId: 'local', studentProviders: {} })
    const client = new OpenAiCompatibleClient(config, { fetchImpl: async (_, init) => {
      const body = JSON.parse(String(init?.body))
      const item = body.tools[0].function.parameters.properties.steps.items
      assert.deepEqual(item.required, ['eventId'])
      assert.ok(item.properties.durationSlots && !item.properties.startTick && !item.properties.endTick)
      assert.doesNotMatch(body.messages[1].content, /move_to|resume_move|全校园地点间步行帧数速查/)
      const args = JSON.stringify({ steps: [meal, study, rest] })
      const message = native ? { tool_calls: [{ id: 'call', function: { name: plan, arguments: args } }] } : { content: args }
      return Response.json({ choices: [{ message }] })
    } })
    const draft = new ScheduleTools(input, [])
    assert.deepEqual(await new LlmPlanner(client).planGap(input, draft.execute), { attempts: 1, errors: [] })
    assert.deepEqual(draft.schedule.map(s => [s.eventId, s.slots, s.locale]), [
      ['move_to', travel[persona.dorm][hall], persona.dorm], [meal.eventId, 2, hall],
      ['move_to', travel[hall][library], hall], [study.eventId, 3, library], ['idle', 1, library],
    ])
    assert.equal(draft.schedule[3].args.slots, 3)
    assert.ok(draft.schedule.every((s, i) => s.startTick === (draft.schedule[i - 1]?.endTick ?? input.currTick)))
  }
})

test('repairs old model travel estimates in either direction without changing the original call or accepting invalid clocks', () => {
  for (const estimate of [1, 4]) {
    const arrival = 42 + estimate
    const steps = [{ eventId: 'move_to', locale: persona.dorm, startTick: 42, endTick: arrival, slots: estimate,
      args: { target_locale: hall, slots: estimate } }, { ...meal, locale: hall, startTick: arrival, endTick: arrival + 2, args: {} }]
    const before = structuredClone(steps)
    const result = submit(input, steps)
    assert.ok(result.ok, result.message)
    assert.equal(result.schedule[0].slots, travel[persona.dorm][hall])
    assert.equal(result.schedule[1].startTick, 42 + travel[persona.dorm][hall])
    assert.equal(result.schedule[1].endTick, result.schedule[1].startTick + 2)
    assert.deepEqual(steps, before)
    assert.equal(submit(input, [steps[0], { ...steps[1], startTick: arrival + 1 }]).ok, false)
  }
})

test('resume and user destination take priority, then adjacent activities use the actual location', () => {
  const ctx = { ...input, interruptedTrip: { fromLocale: persona.dorm, targetLocale: hall, remainingSlots: 1,
    totalSlots: 2, elapsedRatio: 0.5 }, requestedDestination: library }
  const result = submit(ctx, [study, rest])
  assert.ok(result.ok, result.message)
  assert.deepEqual(result.schedule.map(s => s.eventId), ['resume_move', 'move_to', study.eventId, 'idle'])
  assert.equal(result.schedule[0].slots, 1)
  assert.equal(result.schedule[1].slots, travel[hall][library])
  assert.equal(result.schedule[1].args.target_locale, library)
  const legacy = submit({ ...ctx, requestedDestination: undefined }, [
    { eventId: 'resume_move', args: { target_locale: hall, remaining_slots: 7 } }, meal])
  assert.ok(legacy.ok, legacy.message)
  assert.deepEqual(legacy.schedule.map(s => [s.eventId, s.slots]), [['resume_move', 1], [meal.eventId, 2]])
  assert.equal(submit(input, [{ eventId: 'resume_move', args: { target_locale: hall } }]).ok, false)
})

test('courses retain their bell times, while existing commitments and the day boundary stay protected', () => {
  const [course] = input.world.timetable
  const attend = { eventId: 'attend_class' }
  const result = submit({ ...input, currTick: course.startTick - 5 }, [{ ...study, durationSlots: 6 }, attend])
  assert.ok(result.ok, result.message)
  const lesson = result.schedule.at(-1)!
  assert.deepEqual([lesson.locale, lesson.startTick, lesson.endTick], [classroom, course.startTick, course.endTick])
  const early = submit({ ...input, currTick: course.startTick - 3 }, [attend])
  assert.ok(early.ok, early.message)
  assert.equal(early.schedule[1].eventId, 'idle')
  assert.equal(early.schedule[2].startTick, course.startTick)
  const late = submit({ ...input, currTick: course.startTick + 1 }, [attend])
  assert.ok(late.ok, late.message)
  assert.equal(late.schedule.at(-1)?.endTick, course.endTick)
  const conflict = submit({ ...input, schedule: [anchor] }, [study])
  assert.equal(conflict.ok, false)
  assert.deepEqual(conflict.schedule, [anchor])
  assert.equal(submit({ ...input, currTick: 142 }, [meal]).ok, false)
  assert.equal(submit({ ...input, currTick: 140 }, [meal]).ok, false)
  assert.equal(submit(input, [{ ...meal, locale: library }]).ok, false)
})

test('an agreed visit can be approached, but imagined meetings and waits are rejected without blocking chance encounters', () => {
  const wait = { ...rest, locale: hall, args: { reason: '先在食堂门口等等人' } }
  for (const step of [wait, { ...meal, note: '一块吃饭，顺便聊聊热力图' },
    { eventId: 'move_to', args: { target_locale: hall }, note: '往食堂走，五点半跟人碰头' },
    { ...rest, note: '准备去赴约' }, { ...rest, approachForAppointmentId: 'fake' }]) {
    const result = submit(input, [step])
    assert.equal(result.ok, false)
    assert.equal(result.schedule.length, 0)
  }
  for (const reason of ['看看能不能碰到熟人', '想约同学一起吃饭', '等餐', '等上课', '等雨停']) {
    const result = submit(input, [{ ...rest, args: { reason } }])
    assert.ok(result.ok, result.message)
  }
  const agreed = submit({ ...input, schedule: [anchor] }, [wait])
  assert.ok(agreed.ok, agreed.message)
  assert.deepEqual(agreed.schedule.slice(0, 2).map(s => s.approachForAppointmentId), ['meal', 'meal'])
  assert.equal(submit({ ...input, schedule: [anchor], appointments: [] }, [wait]).ok, false)
  assert.equal(submit({ ...input, schedule: [anchor] }, [{ ...wait, locale: library }]).ok, false)
})

test('a known activity uses its own venue and hours, unknown or future activities are never inferred', () => {
  const future = { action: 'join_activity' as const, day: 7, untilDay: 7, startTick: 44, endTick: 50,
    id: 'lecture-future', title: '其他活动', locale: classroom, interest: 1 }
  const today = { ...future, day: 2, untilDay: 2, id: 'lecture-today', title: '当天的讲座' }
  const ctx = { ...input, activityOptions: [...Array(7).fill(future), today] }
  const prompt = buildPlanningPrompt(ctx)
  assert.match(prompt, /当天的讲座.*1～6 帧/)
  const join = { eventId: 'join_activity', args: { activity_id: today.id } }
  const result = submit(ctx, [join])
  assert.ok(result.ok, result.message)
  const visit = result.schedule.at(-1)!
  assert.deepEqual([visit.locale, visit.startTick, visit.endTick], [classroom, today.startTick, today.endTick])
  const late = submit({ ...ctx, currTick: 45 }, [{ ...join, durationSlots: 6 }])
  assert.ok(late.ok, late.message)
  assert.equal(late.schedule.at(-1)?.endTick, today.endTick)
  assert.equal(submit(input, [join]).ok, false)
  assert.equal(submit(ctx, [{ ...join, args: { activity_id: future.id } }]).ok, false)
})

test('intent edits retain the original start and cannot modify an accepted appointment', () => {
  const original = { eventId: 'idle', startTick: 43, endTick: 45, slots: 2, locale: persona.dorm, args: { slots: 2 } }
  const ctx = { ...input, schedule: [original, anchor] }
  const draft = new ScheduleTools(ctx, ctx.schedule)
  const edit = (startTick: number) => {
    const name = 'modify_schedule_step'
    const call = prepareScheduleCall(ctx, name, { startTick, step: rest, reason: '早点出门' })
    return call.ok ? draft.execute(name, call.args) : call
  }
  const result = edit(43)
  assert.ok(result.ok, result.message)
  assert.deepEqual([draft.schedule[0].startTick, draft.schedule[0].endTick], [43, 44])
  assert.equal(edit(anchor.startTick).ok, false)
  assert.deepEqual(draft.schedule[1], anchor)
})

test('execution results cannot be submitted as event arguments, restored observations remain intact', () => {
  const ctx = { ...input, currLocale: hall }
  for (const key of ['served_dish', 'requested_dish', 'requested_book', 'search_miss', 'substituted']) {
    const step = { ...meal, args: { [key]: '未执行的结果' } }
    assert.equal(submit(ctx, [step]).ok, false)
    const observed = { ...step, startTick: 42, endTick: 44, slots: 2, locale: hall }
    const blank = new ScheduleTools(ctx, [])
    assert.equal(blank.execute(plan, { steps: [observed] }).ok, false)
    const restored = new ScheduleTools({ ...ctx, currTick: 44 }, [observed])
    const next = { eventId: 'idle', startTick: 44, endTick: 45, locale: hall, args: {} }
    assert.ok(restored.execute(plan, { steps: [next] }).ok)
    assert.deepEqual(restored.schedule[0], observed)
  }
})
