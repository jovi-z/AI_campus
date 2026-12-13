import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CampusRoutes, type CampusTopology } from '../../src/campusRoutes'
import type { ScheduleStep, StudentKernelSnapshot as Student } from '../../src/shared/simContracts'
import { campusStudents, defaultPersonas } from '../../src/shared/students'
import { attended, unsupportedAttendance } from '../activityEvidence'
import { localReplyLine } from '../chatContent'
import { activitiesAt, classroom, field, freshEnvironment, library, plaza, posters } from '../environment/calendar'
import { discoverAtFinish, interact } from '../environment/interactions'
import { migrateSeedNotices, readActivity } from '../environment/perception'
import { exitConversation } from '../exitConversation'
import { MemoryStore } from '../memoryStore'
import { receiveFact, shareableFacts } from '../motivation'
import { factExchange, spokenFact } from '../socialChoices'
import { ScheduleCursor } from '../validator'
import { WorldStateStore } from '../worldState'

const topology: CampusTopology = JSON.parse(readFileSync(new URL('../../public/campus_topology.json', import.meta.url), 'utf8'))
function fixture(day: number) {
  const state = freshEnvironment(day)
  const memory = new MemoryStore(null)
  memory.resetAll(day)
  const students = campusStudents(new CampusRoutes(topology)).map((s, i): Student => ({
    ...s, persona: defaultPersonas[i], verb: '休息', hunger: 20, energy: 80, schedule: [], activeStepIndex: 0,
    validationAttempts: 0, lastValidationErrors: [], actionHistory: [], knownFacts: [], activityOptions: [],
  }))
  return { state, memory, students }
}

for (const [kind, day, tick, slots, locale, board, topic, subject] of [
  ['running-club', 3, 108, 3, field, plaza, '跑团慢跑', '跑团'],
  ['lecture', 4, 114, 6, classroom, classroom, '建筑讲座', '讲座'],
  ['reading-club', 6, 90, 6, library, plaza, '窗边读书会', '读书会'],
] as const) {
  test(subject + '须亲读或现场核实，并在开放时段完成参加才能作为出席证据', () => {
    const { state, memory, students: [a, b] } = fixture(day)
    const activities = activitiesAt(state, day, tick - 2)
    const item = activities.find(e => e.kind === kind)!
    assert.equal(item.phase, 'announced')
    assert.equal(activitiesAt(state, day, tick).find(e => e.id === item.id)?.phase, 'live')
    assert.equal(activitiesAt(state, day, tick + slots).find(e => e.id === item.id)?.phase, 'closed')
    assert.notEqual(activitiesAt(state, day + 7, tick).find(e => e.kind === kind)?.id, item.id)
    const hasPoster = (location: string) => posters(activities, location).some(p => p.id === 'notice-' + item.id)
    assert.ok(hasPoster(board))
    assert.ok(!hasPoster(board === plaza ? classroom : plaza))
    const cursor = (s: Student, at: number = tick) => new ScheduleCursor({ topology, student: s, currLocale: locale,
      currTick: at, day, weather: 'clear', activityOptions: s.activityOptions })
    const args = { activity_id: item.id, slots }
    assert.ok(!cursor(a).append('join_activity', args))
    a.locale = board
    const read: ScheduleStep = { eventId: 'read_bulletin_board', locale: board, startTick: tick - 3,
      endTick: tick - 2, slots: 1, args: {} }
    discoverAtFinish(state, a, read, day, tick - 2)
    const fact = shareableFacts(a, day, tick).find(f => f.id === item.id)!
    assert.equal(fact.status, 'direct')
    assert.ok(!cursor(a, tick - 1).append('join_activity', args))
    assert.ok(!cursor(a, tick + 1).append('join_activity', args))
    assert.ok(cursor(a).append('join_activity', args))
    assert.ok(!cursor(a).append('idle', { slots: 1, reason: '参加' + subject }))
    assert.ok(!cursor(a).append('idle', { slots: 1 }, '参加' + subject))
    assert.ok(cursor(a).append('idle', { slots: 1, reason: '等' + subject + '开始' }))
    a.locale = b.locale = locale
    assert.match(factExchange(a, undefined, day, tick, locale, [fact])!.exchange[0], new RegExp(subject))
    assert.ok(receiveFact(b, day, tick - 1, spokenFact(fact).fact, a.id))
    assert.equal(b.knownFacts![0].activity, undefined)
    assert.ok(!cursor(b).append('join_activity', args))
    const inspect = cursor(b, tick - 1)
    assert.ok(inspect.append('inspect_activity', {}))
    interact(state, b, inspect.steps[0], day, tick, memory)
    assert.equal(b.knownFacts!.find(f => f.id === item.id)?.status, 'verified')
    const planned = cursor(b)
    assert.ok(planned.append('join_activity', args))
    const step = planned.steps[0]
    const claim = (s: Student) => unsupportedAttendance(memory, s.id, '我参加了' + subject + '。', [], day, tick + slots)
    assert.equal(interact(state, b, step, day, tick + slots - 1, memory), undefined)
    assert.ok(claim(b))
    const result = interact(state, b, step, day, tick + slots, memory)!
    assert.ok(attended(result))
    assert.match(result.summary, new RegExp(subject))
    assert.match(result.summary, new RegExp(slots * 10 + '分钟'))
    assert.equal(claim(b), false)
    assert.equal(claim(a), true)
    assert.ok(!cursor(b).append('join_activity', args))
    assert.ok(!shareableFacts(b, day, tick + slots).some(f => f.id === item.id))
    const { exchange } = exitConversation(b, a, locale, day, tick + slots, 'activity', true, [], [], memory)
    assert.equal(exchange[0], topic)
    assert.doesNotMatch(exchange[2], /我也刚|照片/)
    const response = localReplyLine({ id: 'exit', initiatorId: b.id, responderId: a.id, locale, day,
      startTick: tick + slots, maxRounds: 3, maxSlots: 2, roundsCompleted: 1, ended: false, appointmentIds: [],
      lines: [b, a].map((s, i) => ({ speakerId: s.id, speakerName: s.name, text: exchange[i + 1], round: 1, tick: tick + slots })) },
    b, a, tick + slots, exchange, '再见。', { count: 0 }, { count: 0 })
    assert.equal(response, exchange[3])
  })
}

test('图书馆共用场地时，读书会和摄影展的意向与经历按编号独立', () => {
  const { state, memory, students: [s] } = fixture(2)
  s.locale = library
  const items = activitiesAt(state, 2, 68).filter(a => a.locale === library)
  for (const a of items) readActivity(s, a, 2, 68)
  assert.equal(s.activityOptions!.length, 2)
  const step = { eventId: 'join_activity', args: { slots: 1, activity_id: 'show-1' },
    startTick: 68, endTick: 69, slots: 1, locale: library }
  assert.ok(attended(interact(state, s, step, 2, 69, memory)!))
  assert.deepEqual(s.activityOptions!.map(o => o.id), ['reading-club-1'])
  assert.ok(unsupportedAttendance(memory, s.id, '我参加了读书会。', [], 2, 69))
})

test('旧版公告与新活动不会重复，也不会凭旧公告自动获得本周场次', t => {
  const dir = mkdtempSync(join(tmpdir(), 'campus-posters-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { state, students: [s] } = fixture(1)
  const item = activitiesAt(state, 1, 50).find(e => e.kind === 'lecture')!
  const [poster] = posters([item], classroom)
  const old = { ...poster, id: 'lecture_bulletin/initial/0', content: '周四晚上七点' }
  const custom = { ...old, id: 'user-written', title: '同学自发的海报' }
  const saved = new WorldStateStore(topology, dir).snapshot()
  saved.bulletinBoards.lecture_bulletin = [old, poster, custom]
  writeFileSync(join(dir, 'world.json'), JSON.stringify({ day: 1, ...saved }))
  const restored = new WorldStateStore(topology, dir).snapshot()
  assert.deepEqual(restored.bulletinBoards.lecture_bulletin, [custom])
  const legacy = { id: 'bulletin:' + old.id, sourceId: old.id, status: 'direct', kind: 'bulletin',
    title: old.title, content: old.content, sourceDay: 1, day: 1, tick: 46, locale: classroom, hops: 0 } as const
  s.knownFacts = [{ ...legacy }]
  migrateSeedNotices(s)
  assert.deepEqual(shareableFacts(s, 1, 47), [])
  assert.equal(s.activityOptions?.length, 0)
  readActivity(s, item, 1, 50)
  s.knownFacts.push({ ...legacy })
  migrateSeedNotices(s)
  assert.equal(s.knownFacts.length, 1)
  assert.equal(s.activityOptions?.[0]?.id, item.id)
  assert.ok(!shareableFacts(s, 8, 47).length)
})
