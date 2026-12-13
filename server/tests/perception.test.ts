import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CONCERT_STAGE } from '../../src/shared/activities'
import { ReplayCampusBridge } from '../../src/replayCampusBridge'
import type { ScheduleStep } from '../../src/shared/simContracts'
import { selectMemories } from '../decisions'
import { CampusSimulationEngine } from '../engine'
import { activitiesAt, advanceEnvironment, cafe, dailyStock, field, freshEnvironment, library, plaza, posters } from '../environment/calendar'
import { interact } from '../environment/interactions'
import { prunePerceptions, readActivity, senseEnvironment } from '../environment/perception'
import type { SparsePlannerPort } from '../llm/planner'
import { buildPlanningPrompt } from '../llm/prompts'
import { MemoryStore } from '../memoryStore'
import { receiveFact, shareableFacts } from '../motivation'
import { spokenFact } from '../socialChoices'
import { ScheduleCursor } from '../validator'

const engineOptions = { env: {}, sparse: true, rng: () => 1, startTick: 0, recordingsDir: null }
async function fixture(t: TestContext) {
  const e = await CampusSimulationEngine.create(engineOptions)
  t.after(() => e.dispose())
  for (const s of e.students) {
    s.schedule = []
    s.activeStepIndex = 0
    s.persona!.observation = 100
    s.energy = 90
  }
  return e
}

function dayDir(t: TestContext, day: number) {
  const dir = mkdtempSync(join(tmpdir(), 'campus-events-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  new MemoryStore(dir).resetAll(day)
  return dir
}

test('校园动态从公告到开放、散场按周循环，预告没有提前出现在公告栏', () => {
  const state = freshEnvironment(1)
  const at = (day: number, tick: number) => activitiesAt(state, day, tick)
  const phase = (day: number, tick: number, locale: string) => at(day, tick).find(a => a.locale === locale)?.phase
  const mondayNotices = ['running-club', 'lecture', 'reading-club']
  assert.deepEqual(at(1, 83).map(a => a.kind), mondayNotices)
  assert.equal(phase(1, 84, library), 'announced')
  assert.equal(phase(2, 54, library), 'live')
  assert.equal(phase(2, 120, library), 'closed')
  assert.equal(phase(3, 59, cafe), undefined)
  assert.equal(phase(3, 60, cafe), 'announced')
  assert.equal(phase(3, 84, cafe), 'live')
  assert.equal(phase(3, 108, cafe), 'closed')
  assert.equal(phase(4, 47, field), undefined)
  assert.equal(phase(4, 48, field), 'announced')
  assert.equal(posters(at(4, 48), plaza).length, 3)
  assert.ok(!JSON.stringify(posters(at(4, 48), plaza)).includes('拿铁'))
  assert.equal(phase(5, 84, field), 'setup')
  assert.equal(phase(6, 113, field), 'setup')
  assert.equal(phase(6, 114, field), 'live')
  assert.equal(phase(6, 126, field), 'closed')
  assert.equal(phase(7, 40, field), undefined)
  assert.deepEqual(at(8, 83).map(a => a.kind), mondayNotices)
  assert.notEqual(at(8, 84)[0].id, at(1, 84)[0].id)
})

test('隔墙听不见，路上经过只能听到歌声；同一线索每天只做一次判断，四小时后退出短期上下文', async t => {
  const [s, tired] = (await fixture(t)).students
  const state = freshEnvironment(6)
  const active = activitiesAt(state, 6, 114)
  const road = { locale: 'outdoor_road_01', position: [CONCERT_STAGE[0] + 680, CONCERT_STAGE[1]] as [number, number] }
  senseEnvironment(s, state, 6, 114, active, [{ ...road, locale: library }], false)
  assert.equal(s.perceptions?.length, 0)
  for (const tick of [114, 115, 116]) senseEnvironment(s, state, 6, tick, active, [road], false)
  assert.deepEqual(s.perceptions?.map(p => p.sense), ['sound'])
  assert.equal(s.knownFacts?.length, 0)
  assert.equal(s.activityOptions?.[0].action, 'inspect_activity')
  assert.doesNotMatch(JSON.stringify(s.activityOptions), /stage-|歌会|19:00/)
  tired.persona!.observation = 0
  tired.energy = 15
  senseEnvironment(tired, state, 6, 114, active, [road], true)
  tired.persona!.observation = 100
  senseEnvironment(tired, state, 6, 115, active, [road], false)
  assert.equal(tired.perceptions?.length, 0)
  assert.equal(state.checks.length, 2)
  prunePerceptions(s, 6, 138)
  assert.deepEqual(s.perceptions, [])
  assert.deepEqual(s.activityOptions, [])
})

test('转述活动只带口头说过的地点和名称，现场核实后才能获得时间和可参加选项', async t => {
  const e = await fixture(t)
  const [a, b, c, d] = e.students
  const state = freshEnvironment(4)
  const stage = activitiesAt(state, 4, 50).find(a => a.locale === field)!
  readActivity(a, stage, 4, 50)
  const said = spokenFact(shareableFacts(a, 4, 50).find(f => f.id === stage.id)!)
  assert.match(said.text, /操场有周末草坪歌会/)
  assert.ok(receiveFact(b, 4, 51, said.fact, a.id))
  const heard = b.knownFacts!.find(f => f.id === stage.id)!
  assert.equal(heard.status, 'heard')
  assert.equal(heard.activity, undefined)
  assert.doesNotMatch(heard.content, /周六|19:00/)
  assert.equal(b.activityOptions?.[0].action, 'inspect_activity')
  assert.ok(receiveFact(c, 4, 52, spokenFact(heard).fact, b.id))
  assert.ok(!receiveFact(d, 4, 53, c.knownFacts![0], c.id))
  assert.ok(!shareableFacts(b, 6, 126).some(f => f.id === stage.id))
  readActivity(b, stage, 4, 55)
  assert.equal(b.knownFacts!.length, 1)
  assert.equal(b.knownFacts![0].status, 'verified')
  assert.equal(b.activityOptions?.[0].action, 'join_activity')
  assert.match(b.knownFacts![0].content, /19:00/)
  assert.doesNotMatch(selectMemories(e.memory, b, 6, field, undefined, 126).join(''), /周末草坪歌会/)
})

function visit(locale: string, id: string, startTick: number): ScheduleStep {
  return { eventId: 'join_activity', locale, args: { activity_id: id, slots: 1 }, startTick, endTick: startTick + 1, slots: 1 }
}

test('限量新品只能在核实后实际消费；最后一杯、售罄与隔日补货', async t => {
  const e = await fixture(t)
  const [a, b] = e.students
  const state = freshEnvironment(3)
  e.memory.resetAll(3)
  state.sold = dailyStock - 1
  const beverage = activitiesAt(state, 3, 84).find(a => a.locale === cafe)!
  const step = visit(cafe, beverage.id, 84)
  assert.equal(interact(state, a, step, 3, 85, e.memory), undefined)
  a.locale = b.locale = cafe
  assert.equal(interact(state, a, step, 3, 85, e.memory)?.details.attended, false)
  for (const s of [a, b]) readActivity(s, beverage, 3, 85)
  assert.equal(state.sold, dailyStock - 1)
  assert.equal(interact(state, a, visit(cafe, beverage.id, 85), 3, 86, e.memory)?.details.drink, beverage.title)
  const later = interact(state, b, visit(cafe, beverage.id, 86), 3, 87, e.memory)!
  assert.equal(later.details.attended, false)
  assert.match(later.summary, /卖完/)
  assert.equal(state.sold, dailyStock)
  assert.equal(state.visited.length, 1)
  const laterVisitor = e.students[2]
  const sold = activitiesAt(state, 3, 87).find(a => a.locale === cafe)!
  readActivity(laterVisitor, sold, 3, 87)
  assert.ok(laterVisitor.perceptions?.some(p => p.text.includes('售罄')))
  assert.equal(laterVisitor.activityOptions?.[0].day, 4)
  advanceEnvironment(state, 4, 0, 'clear')
  assert.equal(activitiesAt(state, 4, 84).find(a => a.locale === cafe)?.remaining, dailyStock)
  assert.equal(state.visited.length, 0)
})

test('歌会取消只在现场或阅读公告后得知，晴天不复场、次周恢复', async t => {
  const e = await fixture(t)
  const [a, b] = e.students
  const state = freshEnvironment(6)
  const stage = activitiesAt(state, 6, 110).find(a => a.locale === field)!
  e.memory.resetAll(6)
  a.locale = field
  for (const s of [a, b]) readActivity(s, stage, 6, 110)
  advanceEnvironment(state, 6, 110, 'rain')
  assert.equal(state.cancelled, false)
  advanceEnvironment(state, 6, 111, 'snow')
  advanceEnvironment(state, 6, 114, 'clear')
  assert.equal(activitiesAt(state, 6, 114).find(a => a.locale === field)?.phase, 'cancelled')
  assert.equal(interact(state, a, visit(field, stage.id, 114), 6, 115, e.memory)?.details.attended, false)
  assert.match(a.knownFacts![0].content, /取消/)
  assert.equal(a.activityOptions?.length, 0)
  assert.equal(shareableFacts(a, 6, 115).length, 0)
  assert.doesNotMatch(b.knownFacts![0].content, /取消/)
  advanceEnvironment(state, 13, 114, 'clear')
  assert.equal(activitiesAt(state, 13, 114).find(a => a.locale === field)?.phase, 'live')
})

// Keep the arrival tied to the performance, even if the route duration changes.
function arriveAtField(cursor: ScheduleCursor, arrivalTick: number) {
  const cost = cursor.ctx.topology.slots_10min[cursor.locale][field]
  cursor.fillUntil(arrivalTick - cost)
  cursor.moveTo(field)
}

test('模型在下次规划时才获得本人的线索，核实后可参加；重启、回放、重置一致', async t => {
  const stateDir = dayDir(t, 6)
  const prompts: { tick: number; text: string; id: string }[] = []
  const plan: SparsePlannerPort['planGap'] = async (input, execute) => {
    prompts.push({ tick: input.currTick, text: buildPlanningPrompt(input), id: input.student.id })
    const c = new ScheduleCursor(input)
    if (input.student.id !== 'student_01') c.fillUntil(130)
    else if (input.currLocale !== field) arriveAtField(c, 114)
    else if (input.currTick === 114) c.append('inspect_activity', {})
    else if (input.currTick === 115) c.append('join_activity', { slots: 2, activity_id: input.activityOptions?.[0]?.id })
    else c.fillUntil(130)
    const result = execute('plan_schedule_segment', { steps: c.steps })
    return { attempts: 1, errors: result.ok ? [] : [result.message] }
  }
  const options = { ...engineOptions, stateDir, planner: { planWakeUp: plan, planGap: plan }, startTick: 110 }
  const e = await CampusSimulationEngine.create(options)
  t.after(() => e.dispose())
  const { id } = await e.startRecording()
  const first = e.students[0].id
  const plans = () => prompts.filter(p => p.id === first)
  assert.equal(e.snapshot().activities?.find(a => a.locale === field)?.phase, 'setup')
  assert.ok(e.getWorldState().bulletinBoards.plaza_bulletin_board.some(p => p.title.includes('歌会')))
  assert.ok(prompts.every(p => !/周末草坪歌会|stage-1|桂花生椰拿铁|join_activity/.test(p.text)))
  for (let i = 0; i < 3; i++) await e.stepTick()
  assert.equal(e.students[0].destination, field)
  assert.equal(plans().length, 1)
  await e.stepTick()
  const arrival = plans().at(-1)!
  assert.equal(arrival.tick, 114)
  assert.match(arrival.text, /刚才留意到的事/)
  assert.doesNotMatch(arrival.text, /周末草坪歌会|stage-1|join_activity/)
  assert.ok(e.students[0].perceptions?.some(p => p.processed))
  await e.stepTick()
  const verified = plans().at(-1)!
  assert.match(verified.text, /周末草坪歌会/)
  assert.match(verified.text, /join_activity.*stage-1/)
  assert.ok(!e.students[1].knownFacts?.length)
  const frame = e.snapshot()
  await e.stopRecording()
  const { id: copy } = e.recordings.importRecording(e.recordings.getCompact(id))
  const recording = e.recordings.get(copy)
  const frames = recording.frames
  const replay = new ReplayCampusBridge(recording, e.topology)
  assert.deepEqual(replay.getActivityMoments().map(x => [x.tick, x.activity.phase]), [[110, 'setup'], [114, 'live']])
  replay.dispose()
  const legacy = new ReplayCampusBridge({ ...recording, frames: frames.map(({ activities, ...rest }) => rest) }, e.topology)
  assert.deepEqual(legacy.getActivityMoments(), [])
  legacy.dispose()
  assert.equal(frames[0].activities?.at(-1)?.phase, 'setup')
  assert.equal(frames.at(-1)?.activities?.at(-1)?.phase, 'live')
  assert.deepEqual(frames.at(-1)?.students[0].perceptions, frame.students[0].perceptions)
  assert.ok(!frames[0].students[0].knownFacts?.length)
  e.dispose()
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  assert.deepEqual(restored.students[0].activityOptions, frame.students[0].activityOptions)
  assert.deepEqual(restored.students[0].perceptions, frame.students[0].perceptions)
  await restored.stepTick()
  await restored.stepTick()
  assert.equal(restored.memory.experiences(first).filter(x => x.details.attended === true).length, 1)
  assert.ok(!restored.students[0].activityOptions?.length)
  await restored.dispatch({ type: 'set_weather', weather: 'rain' })
  assert.equal(restored.snapshot().activities?.at(-1)?.phase, 'cancelled')
  await restored.resetWorld({ startTick: 0 })
  assert.deepEqual(restored.snapshot().activities?.map(a => a.kind), ['running-club', 'lecture', 'reading-club'])
  for (const s of restored.students) {
    assert.deepEqual(s.perceptions, [])
    assert.deepEqual(s.activityOptions, [])
    assert.deepEqual(s.knownFacts, [])
  }
})

test('演出途中降雨时在场学生立即获知，取消状态在重启、切回晴天后保留', async t => {
  const stateDir = dayDir(t, 6)
  const plan: SparsePlannerPort['planGap'] = async (input, execute) => {
    const cursor = new ScheduleCursor(input)
    if (input.student.id !== 'student_01') cursor.fillUntil(130)
    else if (input.currLocale !== field) arriveAtField(cursor, 113)
    else if (input.currTick === 113) cursor.append('inspect_activity', {})
    else if (input.currTick === 114) cursor.append('join_activity', { activity_id: input.activityOptions?.[0]?.id, slots: 3 })
    else cursor.fillUntil(130)
    const result = execute('plan_schedule_segment', { steps: cursor.steps })
    return { attempts: 1, errors: result.ok ? [] : [result.message] }
  }
  const options = { ...engineOptions, stateDir, planner: { planWakeUp: plan, planGap: plan }, startTick: 109 }
  const e = await CampusSimulationEngine.create(options)
  t.after(() => e.dispose())
  while (e.meta.tickInDay < 115) await e.stepTick()
  const listener = e.students[0]
  assert.equal(listener.schedule[listener.activeStepIndex].eventId, 'join_activity')
  await e.dispatch({ type: 'set_weather', weather: 'rain' })
  assert.match(listener.verb, /取消/)
  assert.ok(listener.knownFacts?.some(f => f.kind === 'activity' && f.content.includes('取消')))
  assert.ok(!e.students[1].knownFacts?.some(f => f.kind === 'activity'))
  e.dispose()
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  await restored.dispatch({ type: 'set_weather', weather: 'clear' })
  assert.equal(restored.snapshot().activities?.at(-1)?.phase, 'cancelled')
  await restored.stepTick()
  await restored.stepTick()
  const experience = restored.memory.experiences(listener.id).find(m => m.eventId === 'join_activity')
  assert.equal(experience?.details.attended, false)
  assert.match(experience!.summary, /取消/)
})
