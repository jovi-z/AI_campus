import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { CampusRoutes, type CampusTopology } from '../../src/campusRoutes'
import type { PlannerContext, ScheduleStep, StudentKernelSnapshot } from '../../src/shared/simContracts'
import { campusStudents, defaultPersonas } from '../../src/shared/students'
import { MemoryStore } from '../memoryStore'
import { planFallbackSegment } from '../mockPlanner'
import { ensureGoals, expireGoals, finishGoals, matchesGoal, receiveFact, restoreFacts, shareableFacts, syncGoals } from '../motivation'
import { ScheduleTools } from '../scheduleTools'
import { WorldStateStore } from '../worldState'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
const library = 'indoor_library'
const classroom = 'indoor_teaching_building'
const dining = 'indoor_dining_hall'
const plaza = 'outdoor_plaza_01'
const read = 'read_bulletin_board'
const study = 'study_in_library'
const eat = 'eat_at_canteen'

function step(eventId: string, locale: string, tick: number, slots = 1, args = {}): ScheduleStep {
  return { eventId, locale, startTick: tick, endTick: tick + slots, slots, args }
}

function fixture() {
  const world = new WorldStateStore(topology, null)
  const memory = new MemoryStore(null)
  const students = campusStudents(new CampusRoutes(topology)).map((s, i): StudentKernelSnapshot => ({
    ...s, persona: defaultPersonas[i], verb: '休息', hunger: 20, energy: 80, schedule: [], activeStepIndex: 0,
    validationAttempts: 0, lastValidationErrors: [], actionHistory: [],
  }))
  function finish(s: StudentKernelSnapshot, action: ScheduleStep) {
    const experience = world.finishStep(s, action, 1, memory)
    finishGoals(s, 1, action.endTick, action, experience)
  }
  return { students, finish, memory, world }
}

test('a poster travels only in spoken excerpts for at most two hops and reading the right board verifies it', () => {
  const { students: [a, b, c, d], finish } = fixture()
  ensureGoals(b, 1, 45, [])
  finish(a, step('post_campus_bulletin', plaza, 55, 1, { title: '校园采风', content: '周四晚七点，广场集合。' }))
  const original = shareableFacts(a, 1)[0]
  assert.equal(original.status, 'direct')
  assert.equal(shareableFacts(b, 1).length, 0)
  const excerpt = { ...original, content: '周四晚七点' }
  assert.equal(receiveFact(b, 1, 57, excerpt, a.id), true)
  assert.equal(receiveFact(b, 1, 58, original, a.id), false)
  const [heard] = shareableFacts(b, 1)
  assert.equal(heard.status, 'heard')
  assert.equal(heard.content, excerpt.content)
  assert.equal(heard.fromId, a.id)
  assert.equal(heard.sourceId, original.sourceId)
  assert.equal(heard.hops, 1)
  assert.equal(receiveFact(c, 1, 59, heard, b.id), true)
  const second = c.knownFacts![0]
  assert.equal(second.hops, 2)
  assert.equal(second.fromId, b.id)
  assert.equal(second.sourceId, original.sourceId)
  assert.deepEqual(shareableFacts(c, 1), [])
  assert.equal(receiveFact(d, 1, 60, second, c.id), false)
  assert.equal(d.goals, undefined)
  const target = b.goals![1]
  assert.equal(target.kind, 'opportunity')
  assert.equal(target.locale, plaza)
  assert.equal(target.factId, original.id)
  finish(b, step(read, classroom, 61))
  assert.equal(target.status, 'pending')
  finish(b, step(read, plaza, 63))
  finish(b, step(read, plaza, 63))
  assert.equal(target.status, 'completed')
  const [verified] = b.knownFacts!.filter(f => f.id === original.id)
  assert.equal(verified.content, original.content)
  assert.equal(verified.status, 'verified')
  assert.equal(verified.hops, 0)
  assert.equal(b.decisionLog!.filter(d => d.title === '消息已核实').length, 1)
  assert.equal(b.decisionLog!.filter(d => d.title === '目标完成').length, 1)
  assert.ok(b.decisionLog!.find(d => d.title === '目标完成')?.reason.includes(original.title))
})

test('personal knowledge uses actual registered outcomes, never a requested dish, private notes or a missed class', () => {
  const { students: [a, b], finish, world, memory } = fixture()
  const { libraryBooks, dailyMenu, timetable } = world.snapshot()
  finish(a, step('post_campus_bulletin', plaza, 51, 1, { title: '换书', content: '周五见' }))
  finish(a, step('attend_class', classroom, 54, 6))
  finish(a, step(eat, dining, 70, 2, { meal_note: '没有供应的菜' }))
  finish(a, step(study, library, 80, 3, { slots: 3, topic: '私人笔记', book_title: '不存在的书' }))
  const [poster, course, dish, book] = shareableFacts(a, 1)
  assert.equal(poster.title, '换书')
  assert.equal(course.content, timetable[0].topic)
  assert.ok(dailyMenu.lunch.includes(dish.title))
  assert.ok(libraryBooks.includes(book.title))
  assert.ok(!book.content.includes('私人笔记'))
  assert.deepEqual(shareableFacts(a, 2).map(f => f.kind), ['bulletin', 'course', 'book'])
  assert.equal(receiveFact(b, 2, 45, dish, a.id), false)
  const events = memory.active(a.id).environmentMemories
  const restored = { ...a, knownFacts: [], decisionLog: undefined }
  restoreFacts(restored, [...events, ...events, { ...events[1], id: 'skipped', eventId: 'class_attendance',
    details: { status: 'skipped', topic: '没学过的课' } }])
  assert.deepEqual(restored.knownFacts, a.knownFacts)
  assert.equal(restored.decisionLog, undefined)
  assert.equal(receiveFact(b, 1, 85, book, a.id), true)
  assert.equal(receiveFact(b, 1, 86, course, a.id), true)
  assert.equal(b.goals!.length, 1)
  const other = libraryBooks.find(title => title !== book.title)!
  finish(b, step(study, library, 88, 2, { slots: 2, book_title: other }))
  assert.equal(b.goals![0].status, 'pending')
  finish(b, step(study, library, 91, 2, { slots: 2, book_title: book.title }))
  assert.equal(b.goals![0].status, 'completed')
})

test('goals reflect each profile and a wish can guide a later day without creating a fact', () => {
  const { students } = fixture()
  for (const s of students) {
    ensureGoals(s, 1, 45, [])
    ensureGoals(s, 1, 50, ['想慢跑'])
    assert.equal(s.goals!.length, 1)
    assert.equal(s.decisionLog!.length, 1)
  }
  assert.deepEqual(students.map(s => s.goals![0].eventId), [study, study, study, read, study, 'jog_at_sports_field'])
  assert.deepEqual(students.slice(0, 3).map(s => s.goals![0].args?.topic), ['建筑草图', '算法练习', '植物观察笔记'])
  const student = students[0]
  expireGoals(student, 1, 144)
  expireGoals(student, 1, 144)
  assert.equal(student.goals![0].status, 'expired')
  assert.equal(student.decisionLog!.length, 2)
  ensureGoals(student, 2, 42, ['早起去跑两圈'])
  assert.equal(student.goals!.length, 1)
  assert.equal(student.goals![0].eventId, 'jog_at_sports_field')
  assert.deepEqual(shareableFacts(student, 2), [])
})

test('the next primary goal can follow yesterday’s relevant course or a need to rest', () => {
  const { students: [a, b], finish } = fixture()
  ensureGoals(a, 1, 42, [])
  finish(a, step('attend_class', classroom, 78, 4))
  expireGoals(a, 1, 144)
  ensureGoals(a, 2, 0, [])
  const [goal] = a.goals!
  assert.equal(goal.factId, a.knownFacts![0].id)
  assert.match(goal.title, /建筑设计基础/)
  b.energy = 15
  ensureGoals(b, 2, 0, [])
  assert.equal(b.goals![0].eventId, 'drink_at_cafe')
})

test('reviewing the same course counts under different wording and requires a matching completed event', () => {
  const { students: [, s], world, memory, finish } = fixture()
  finish(s, step('attend_class', classroom, 84, 8))
  memory.archiveDay(s.id, 1)
  ensureGoals(s, 2, 0, [])
  const goal = s.goals![0]
  assert.equal(goal.factId, s.knownFacts![0].id)
  const session = (topic: string) => step(study, library, 51, 2, { slots: 2, topic })
  for (const topic of ['《数据结构》的边界条件', '复习数据结构中队列的边界情况', '用白板推演《数据结构》里没想通的边界条件', '翻阅《数据结构》讲义']) {
    assert.ok(matchesGoal(s, goal, session(topic)))
  }
  const unrelatedBook = session('《数据结构》的资料')
  unrelatedBook.args.book_title = world.snapshot().libraryBooks[0]
  assert.equal(matchesGoal(s, goal, unrelatedBook), false)
  const other = session('离散数学作业')
  assert.equal(matchesGoal(s, goal, other), false)
  const action = session('《数据结构》边界条件，顺手画教室连通图')
  s.schedule = [action]
  syncGoals(s, 2, 51)
  assert.equal(goal.status, 'active')
  const result = world.finishStep(s, action, 2, memory)!
  assert.equal(result.details.book, undefined)
  finishGoals(s, 2, 53, action, { ...result, details: { topic: other.args.topic } })
  assert.equal(goal.status, 'active')
  finishGoals(s, 2, 53, action, result)
  assert.equal(goal.status, 'completed')
  assert.equal(s.knownFacts?.some(f => f.kind === 'book'), false)
})

test('ordinary self-study does not activate a reading goal, offline reading chooses a real book at the desk', () => {
  const { students, world, finish, memory } = fixture(), s = students[4]
  ensureGoals(s, 1, 45, [])
  const goal = s.goals![0]
  s.locale = library
  s.schedule = [step(study, library, 60, 2, { topic: '整理周末读书会提纲' })]
  syncGoals(s, 1, 60)
  finish(s, s.schedule[0])
  assert.equal(goal.status, 'pending')
  assert.equal(s.decisionLog?.some(l => l.title === '开始行动'), false)
  assert.deepEqual(shareableFacts(s, 1), [])
  const action = planFallbackSegment({ student: s, currLocale: library, currTick: 90, topology,
    weather: 'clear', day: 1, goals: s.goals }, [])[0]
  assert.equal(action.args.mode, 'read')
  assert.equal(action.args.book_title, undefined)
  s.schedule = [action]
  const picked = world.openBook(s, action, 1)!
  assert.ok(world.snapshot().libraryBooks.includes(picked.title))
  syncGoals(s, 1, action.startTick)
  assert.equal(goal.status, 'active')
  assert.deepEqual(shareableFacts(s, 1), [])
  finish(s, action)
  assert.equal(goal.status, 'completed')
  assert.equal(shareableFacts(s, 1)[0].title, picked.title)
  assert.equal(memory.active(s.id).environmentMemories.at(-1)?.details.book, picked.title)
})

test('an ordinary library break can lead to a book without a goal, later study does not invent another book', () => {
  const { students: [s], world, finish, memory } = fixture()
  s.locale = library
  const ctx: PlannerContext = { student: s, currLocale: library, currTick: 60, topology, weather: 'clear', day: 1 }
  const [read] = planFallbackSegment(ctx, [])
  assert.equal(read.eventId, study)
  assert.equal(read.args.mode, 'read')
  assert.equal(read.args.book_title, undefined)
  const picked = world.openBook(s, read, 1)!
  finish(s, read)
  const [review] = planFallbackSegment({ ...ctx, currTick: 100 }, [], [], memory.experiences(s.id, 1))
  assert.equal(review.eventId, study)
  assert.equal(review.args.mode, 'study')
  assert.equal(world.openBook(s, review, 1), undefined)
  finish(s, review)
  assert.deepEqual(shareableFacts(s, 1).map(f => f.title), [picked.title])
  const another = step(study, library, 110, 2, { mode: 'read', topic: read.args.topic })
  assert.notEqual(world.openBook(s, another, 1)?.title, picked.title)
})

test('a wish about a lecture or an outdoor route does not turn into a different assignment or dorm workout', () => {
  const { students } = fixture(), botanist = students[2], runner = students[5]
  ensureGoals(botanist, 2, 0, ['想给小册子补上几张新芽照片', '周四晚想听一场校园建筑讲座'])
  assert.match(botanist.goals![0].title, /植物/)
  ensureGoals(runner, 2, 0, ['想沿湖把采样点和晨跑路线实地串一遍'])
  assert.match(runner.goals![0].title, /采样路线/)
  assert.equal(matchesGoal(runner, runner.goals![0], step(study, library, 61, 5, { topic: '采样点与晨跑路线对照' })), true)
  assert.equal(matchesGoal(runner, runner.goals![0], step(study, library, 61, 5, { topic: '晨跑路线' })), false)
  ensureGoals(runner, 3, 0, ['想早起去操场晨跑'])
  assert.equal(runner.goals![0].eventId, 'jog_at_sports_field')
  assert.equal(runner.knownFacts, undefined)
})

test('a dish can guide the right meal, never another serving period or a second lunch', () => {
  const { students: [a, b, c, d], finish } = fixture()
  finish(a, step(eat, dining, 66, 2))
  const dish = shareableFacts(a, 1, 68)[0]
  assert.equal(receiveFact(b, 1, 69, dish, a.id), true)
  const ctx: PlannerContext = { student: b, topology, day: 1, currTick: 70, currLocale: dining,
    goals: b.goals, weather: 'clear' }
  const lunch = planFallbackSegment(ctx, [])[0]
  assert.equal(lunch.args.meal_note, dish.title)
  assert.equal(planFallbackSegment({ ...ctx, currTick: 103 }, [])[0].args.meal_note, undefined)
  finish(b, lunch)
  assert.equal(b.goals![0].status, 'completed')
  assert.equal(b.knownFacts![0].status, 'verified')
  assert.deepEqual(shareableFacts(a, 1, 103), [])
  assert.equal(receiveFact(c, 1, 71, dish, a.id), true)
  syncGoals(c, 1, 99)
  assert.equal(c.goals![0].status, 'expired')
  finish(d, step(eat, dining, 70, 2, { meal_note: '椒盐南瓜' }))
  assert.equal(receiveFact(d, 1, 73, dish, a.id), true)
  assert.equal(d.goals, undefined)
})

test('a goal steers a valid free window and survives interruptions, without replacing a meal, class or reserved walk', () => {
  const { students: [s], finish, world } = fixture()
  ensureGoals(s, 1, 45, [])
  const goal = s.goals![0]
  const ctx: PlannerContext = { student: s, topology, day: 1, currTick: 61, currLocale: plaza,
    goals: s.goals, weather: 'clear' }
  const courses = world.snapshot().timetable
  const plan = planFallbackSegment(ctx, [], courses)
  assert.ok(new ScheduleTools(ctx, []).execute('plan_schedule_segment', { steps: plan }).ok)
  assert.ok(plan.at(-1)!.endTick <= 66, 'stop at the lunch decision instead of idling through it')
  const action = plan.find(p => p.eventId === study)!
  assert.equal(action.args.topic, goal.args!.topic)
  s.schedule = plan
  syncGoals(s, 1, ctx.currTick)
  assert.equal(goal.status, 'pending')
  s.activeStepIndex = plan.indexOf(action)
  syncGoals(s, 1, action.startTick)
  assert.equal(goal.status, 'active')
  s.schedule[s.activeStepIndex] = step('idle', library, action.startTick + 1)
  syncGoals(s, 1, action.startTick + 1)
  assert.equal(goal.status, 'pending')
  assert.equal(planFallbackSegment({ ...ctx, currTick: 68 }, [], courses).at(-1)?.eventId, eat)
  assert.equal(planFallbackSegment({ ...ctx, currTick: 52 }, [], courses).at(-1)?.eventId, 'attend_class')
  assert.ok(planFallbackSegment({ ...ctx, student: { ...s, hunger: 90 } }, [], courses)
    .some(p => p.eventId === eat))
  assert.ok(planFallbackSegment({ ...ctx, student: { ...s, energy: 15 } }, [], courses)
    .some(p => p.eventId === 'sleep_in_dorm'))
  const commitment = step('dine_together', dining, 67, 2, { appointment_id: 'meeting' })
  const walk = planFallbackSegment(ctx, [commitment], courses)
  assert.ok(walk.every(p => p.approachForAppointmentId === 'meeting'))
  assert.ok(walk.every(p => p.endTick <= commitment.startTick))
  finish(s, step(study, library, 75, 3, { topic: '别的作业', slots: 3 }))
  assert.equal(goal.status, 'pending')
  finish(s, step(study, library, 84, 3, action.args))
  assert.equal(goal.status, 'completed')
  expireGoals(s, 1, 144)
  assert.equal(goal.status, 'completed')
})

test('a goal at the edge of a free window leaves time to reach the next course from its destination', () => {
  const { students, world } = fixture()
  const s = students[3]
  ensureGoals(s, 1, 42, [])
  const courses = world.snapshot().timetable
  const ctx: PlannerContext = { student: s, topology, day: 1, currTick: 78, currLocale: dining,
    goals: s.goals, weather: 'clear' }
  const steps = planFallbackSegment(ctx, [step(eat, dining, 76, 2)], courses)
  assert.ok(steps.some(p => p.eventId === read))
  const last = steps.at(-1)!
  const course = courses.find(c => c.targetStudentIds.includes(s.id) && c.startTick >= ctx.currTick)!
  assert.ok(last.endTick + topology.slots_10min[last.locale][classroom] <= course.startTick)
  const follow = planFallbackSegment({ ...ctx, currTick: last.endTick, currLocale: last.locale }, steps, courses)
  assert.equal(follow.at(-1)?.eventId, 'attend_class')
  assert.equal(follow.at(-1)?.startTick, course.startTick)
})
