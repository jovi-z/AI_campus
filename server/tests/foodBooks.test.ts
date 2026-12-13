import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { CampusRoutes, type CampusTopology } from '../../src/campusRoutes'
import type { ScheduleStep, StudentKernelSnapshot } from '../../src/shared/simContracts'
import { campusStudents, defaultPersonas } from '../../src/shared/students'
import { chooseBook, library } from '../library'
import { MemoryStore } from '../memoryStore'
import { ensureGoals, finishGoals, shareableFacts, syncGoals } from '../motivation'
import { WorldStateStore } from '../worldState'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
const dining = 'indoor_dining_hall'
const study = 'study_in_library'
const eat = 'eat_at_canteen'
function action(eventId: string, startTick: number, args: ScheduleStep['args'], note?: string): ScheduleStep {
  return { eventId, locale: eventId === study ? library : dining, startTick, endTick: startTick + 2, slots: 2, args, note }
}

function fixture(index: number, day: number) {
  const world = new WorldStateStore(topology, null)
  const memory = new MemoryStore(null)
  memory.resetAll(day)
  const student: StudentKernelSnapshot = {
    ...campusStudents(new CampusRoutes(topology))[index], persona: defaultPersonas[index],
    verb: '休息', hunger: 20, energy: 80, schedule: [], activeStepIndex: 0, validationAttempts: 0,
    lastValidationErrors: [], actionHistory: [],
  }
  function finish(step: ScheduleStep) {
    const result = world.finishStep(student, step, day, memory)!
    finishGoals(student, day, step.endTick, step, result)
    return result
  }
  return { world, memory, student, finish }
}

test('a plant lookup stays on subject, even after the matching guide has been read', () => {
  const { world, student, finish } = fixture(2, 2)
  const topic = '春季新芽辨识，给校园植物小册子补资料'
  const lookup = action(study, 116, { mode: 'read', topic }, '对照图鉴记几种春芽，明早好去找')
  assert.equal(world.openBook(student, lookup, 2), undefined)
  assert.equal(lookup.args.book_title, undefined)
  student.locale = library
  const title = world.openBook(student, lookup, 2)!.title
  assert.match(title, /植物.*图鉴/)
  assert.deepEqual(shareableFacts(student, 2), [])
  const outcome = finish(structuredClone(lookup))
  assert.equal(outcome.details.requestedTopic, topic)
  assert.equal(outcome.details.book, title)
  assert.deepEqual(shareableFacts(student, 2).map(f => f.title), [title])
  const repeat = action(study, 120, { mode: 'read', topic })
  assert.equal(world.openBook(student, repeat, 2)?.title, title)
  assert.equal(chooseBook(['失眠者年鉴', '镇上的猫会说话吗'], student, repeat, 2), undefined)
})

test('subjects select real references and missing subjects do not turn into unrelated reading or goal credit', () => {
  const { world, student, finish } = fixture(4, 1)
  const topics: [string, RegExp][] = [
    ['中国现代文学', /现代文学/], ['现代诗', /诗/], ['规划与公共空间', /公共空间/], ['数据结构', /算法/],
    ['建筑采光', /采光/], ['湖泊生态', /水质/],
  ]
  student.locale = library
  for (const [topic, expected] of topics) {
    assert.match(world.openBook(student, action(study, 54, { mode: 'read', topic }), 1)!.title, expected)
  }
  ensureGoals(student, 1, 45, [])
  const topic = '深海地震波反演'
  const lookup = action(study, 70, { mode: 'read', topic, book_title: '海底地震研究手册' })
  student.schedule = [lookup]
  assert.equal(world.openBook(student, lookup, 1), undefined)
  assert.equal(lookup.args.book_title, undefined)
  syncGoals(student, 1, 70)
  assert.equal(student.goals![0].status, 'pending')
  const result = finish(structuredClone(lookup))
  assert.equal(result.details.requestedBook, '海底地震研究手册')
  assert.equal(result.details.requestedTopic, topic)
  assert.equal(result.details.searchMiss, true)
  assert.equal(result.details.book, undefined)
  assert.match(result.summary, /没有找到/)
  assert.equal(student.goals![0].status, 'pending')
  assert.deepEqual(shareableFacts(student, 1), [])
  const leisure = action(study, 74, { mode: 'read', book_title: '没有入馆的小说' })
  const picked = world.openBook(student, leisure, 1)!
  assert.match(picked.title, /慢船/)
  const read = finish(leisure)
  assert.equal(read.details.requestedBook, '没有入馆的小说')
  assert.equal(read.details.book, picked.title)
  assert.equal(read.details.substituted, true)
  assert.equal(student.goals![0].status, 'completed')
})

test('open choices and preferences are not missing dishes, and only finished meals produce knowledge', () => {
  const { world, student, finish } = fixture(3, 5)
  const dinner = action(eat, 105, { meal_note: '到窗口看看有什么再点' })
  assert.equal(world.orderMeal(student, dinner, 5), undefined)
  assert.equal(dinner.args.served_dish, undefined)
  student.locale = dining
  const ordered = world.orderMeal(student, dinner, 5)!
  assert.ok(world.snapshot().dailyMenu.dinner.includes(ordered.dish))
  assert.equal(ordered.requestedDish, undefined)
  assert.deepEqual(shareableFacts(student, 5), [])
  const event = finish(structuredClone(dinner))
  assert.equal(event.details.dish, ordered.dish)
  assert.equal(event.details.substituted, undefined)
  assert.doesNotMatch(event.summary, /没找到|改选/)
  assert.deepEqual(shareableFacts(student, 5).map(f => f.title), [ordered.dish])
  for (const [meal_note, dish] of [['想吃热的', '菌菇米线'], ['随便吃点垫一下，别太撑', '椒盐南瓜'], ['想吃清淡一点', '椒盐南瓜']]) {
    const request = action(eat, 70, { meal_note })
    const choice = world.orderMeal(student, request, 5)!
    assert.equal(choice.dish, dish)
    assert.equal(choice.substituted, undefined)
    assert.equal(choice.requestedDish, undefined)
  }
})

test('a shared meal preserves the invitation and actual serving separately and never verifies an unavailable item', () => {
  const { world, student, memory, finish } = fixture(0, 4)
  student.locale = dining
  const dinner = action('dine_together', 105, { partner_id: 'student_04', appointment_id: 'shared' }, '一起去吃靠里那家汤面')
  student.goals = [{ id: 'dinner', kind: 'opportunity', eventId: eat, locale: dining, title: '试试青菜汤面',
    day: 4, status: 'pending', args: { meal_note: '青菜汤面' }, reason: '听同学提起', factId: 'dish:4:dinner:青菜汤面' }]
  student.schedule = [dinner]
  const ordered = world.orderMeal(student, dinner, 4)!
  assert.equal(ordered.requestedDish, '汤面')
  assert.equal(ordered.substituted, true)
  assert.ok(world.snapshot().dailyMenu.dinner.includes(ordered.dish))
  assert.match(world.mealBubble(dinner), /没有汤面/)
  syncGoals(student, 4, 105)
  assert.equal(student.goals[0].status, 'pending')
  const result = finish(dinner)
  assert.equal(result.details.plannedTitle, dinner.note)
  assert.equal(result.details.dish, ordered.dish)
  assert.equal(result.details.requestedDish, '汤面')
  assert.equal(result.details.substituted, true)
  assert.match(result.summary, /一起用餐.*改选/)
  assert.equal(student.goals[0].status, 'pending')
  assert.deepEqual(shareableFacts(student, 4).map(f => f.title), [ordered.dish])
  finish(dinner)
  assert.equal(memory.active(student.id).environmentMemories.length, 1)
})
