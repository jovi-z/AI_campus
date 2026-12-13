import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { experienceView } from '../../src/shared/experience'
import type { KnownFact } from '../../src/shared/simContracts'
import { unsupportedAttendance } from '../activityEvidence'
import { localAnswer } from '../chatContent'
import { selectMemories } from '../decisions'
import { conversationHistory, reversesTask } from '../dialogueRecall'
import { CampusSimulationEngine } from '../engine'
import { classroom, field, library } from '../environment/calendar'
import { receiveFact } from '../motivation'
import { assumesSameLesson, classContext, greetingIssue, meetingConflict, meetingPoint, meetingsWith } from '../socialEvidence'
import { knowledgeIssue, spokenReference } from '../spokenKnowledge'
import { WorldStateStore } from '../worldState'

async function fixture(t: TestContext) {
  const engine = await CampusSimulationEngine.create({ stateDir: null, recordingsDir: null, env: {}, startTick: 0 })
  t.after(() => engine.dispose())
  const [a, b, c] = engine.students
  const memory = engine.memory
  const world = new WorldStateStore(engine.topology, null).snapshot()
  return { a, b, c, memory, world }
}

const visit = { day: 1, tick: 58, locale: field, eventId: 'exercise_or_walk_together',
  summary: '一起完成了“去操场拍新芽”。' }

test('a legacy meeting survives a contradictory conversation, archiving and a change of venue', async t => {
  const { a, b, c, memory } = await fixture(t)
  const event = memory.recordEnvironment(a.id, { ...visit, details: {
    appointmentId: 'old', status: 'completed', participantIds: [a.id, b.id] } })
  const untrue = '唉，早上没去成，那几张还空着呢。'
  const lines = [b.name + '：早上九点二十那几张，拍着了吗？', a.name + '：' + untrue]
  memory.recordDialogue(a.id, { day: 1, tick: 93, locale: library, peerIds: [b.id], summary: untrue, lines })
  memory.archiveNight(a.id, { nightOfDay: 1, summary: '梦到没去成', fuzzyHighlights: [], unresolvedWishes: [], createdAt: 'today' })
  const meeting = meetingsWith(memory, a.id, b.id, 1, 58)
  assert.deepEqual(meetingsWith(memory, a.id, b.id, 1, 57), [])
  assert.deepEqual(meetingsWith(memory, a.id, c.id, 2, 0), [])
  assert.ok(meetingConflict(meeting, 1, untrue, []))
  assert.ok(meetingConflict(meeting, 1, '我们拍到了三张新芽。', []))
  for (const line of ['照片没拍到。', '差点没去成。', '早上没去成讲座。', '昨天没去成。', '我没去成图书馆。']) {
    assert.equal(meetingConflict(meeting, 1, line, []), false, line)
  }
  const recalls = selectMemories(memory, a, 2, library, b.id, 70)
  assert.match(recalls[0], /双方已在操场见面赴约.*原打算.*去操场拍新芽/)
  assert.doesNotMatch(recalls.join(''), /一起完成了|没去成/)
  assert.ok(recalls.length <= 6)
  assert.deepEqual(memory.dialogues(a.id)[0].lines, lines)
  assert.equal(experienceView(event).intention, '去操场拍新芽')
  for (const status of ['missed', 'cancelled', 'accepted']) {
    const different = { ...event, details: { ...event.details, status } }
    assert.doesNotMatch(experienceView(different).result, /双方已|拍新芽/)
    assert.equal(meetingConflict([different], 1, untrue, []), false)
  }
})

test('only the speaker owns a corrected task, including when later questions change the subject', async t => {
  const { a, b, c, memory } = await fixture(t)
  const open = '早，那份现代文学的资料后来找着了吗？'
  for (const [s, peer] of [[a, b], [b, a]]) {
    const record = { day: 1, locale: library, peerIds: [peer.id], summary: open }
    memory.recordDialogue(s.id, { ...record, tick: 48, lines: [
      a.name + '：' + open, b.name + '：那份是你在找吧？我打算去图书馆捋实验资料。',
      a.name + '：对，是我在找，还没找着呢。', b.name + '：资料是期刊还是书？', a.name + '：像本评论集。',
    ] })
    memory.recordDialogue(s.id, { ...record, tick: 60, lines: [
      a.name + '：小册子那几张新芽照片，补上了吗？', b.name + '：那小册子是你的，我还不知道进展啊。',
      a.name + '：是我在弄，还差两张新芽的。'] })
    const selected = selectMemories(memory, s, 1, library, peer.id, 76).join('\n')
    assert.match(selected, s === a ? /已纠正归属.*我本人.*现代文学/ : /已纠正归属.*对方.*现代文学/)
    assert.match(selected, /还没找着/)
  }
  const { reports, openings } = conversationHistory(memory, a.id, b.id, 1, 76)
  assert.equal(reports.length, 2)
  assert.ok(reports.every(r => r.ownerId === a.id && r.corrected))
  assert.ok(openings.includes(open))
  assert.ok(reversesTask('那份现代文学的资料后来找着了吗？', a.id, reports))
  assert.ok(reversesTask('小册子补上了吗？', a.id, reports))
  assert.ok(!reversesTask('小册子补上了吗？', b.id, reports))
  assert.ok(reversesTask('上次说去图书馆，书找着了吗？', a.id, []))
  assert.deepEqual(conversationHistory(memory, a.id, c.id, 1, 76).reports, [])
  assert.doesNotMatch(selectMemories(memory, a, 1, field, c.id, 76).join(''), /小册子|现代文学/)
  assert.equal(greetingIssue(open, 48), undefined)
  assert.ok(greetingIssue(open, 76))
  assert.equal(greetingIssue('早上去过操场了。', 76), undefined)
  assert.equal(meetingPoint('我就在广场这儿等你。'), 'outdoor_plaza_01')
  assert.equal(meetingPoint('从广场过去，食堂门口见。'), 'indoor_dining_hall')
  assert.equal(meetingPoint('五点半我从广场过去。'), undefined)
})

test('compare actual class IDs, ignoring missed, stale and future courses', async t => {
  const { a, b, c, memory } = await fixture(t)
  function attend(id: string, courseId: string, status: string) {
    memory.recordEnvironment(id, { day: 1, tick: 59, locale: classroom, eventId: 'class_attendance',
      summary: '出席情况', details: { courseId, status } })
  }
  const compare = (tick: number) => classContext(memory, a.id, b.id, 1, tick)
  attend(a.id, 'bio', 'late')
  attend(b.id, 'bio', 'skipped')
  assert.equal(compare(59), 'unknown')
  attend(b.id, 'water', 'attended')
  attend(c.id, 'bio', 'partial')
  assert.equal(compare(58), 'unknown')
  assert.equal(compare(59), 'different')
  assert.equal(compare(63), 'unknown')
  assert.equal(classContext(memory, a.id, c.id, 1, 60), 'same')
  assert.ok(assumesSameLesson('刚下课，老师那段叶绿体的板书你记全了吗？'))
  assert.ok(assumesSameLesson('叶绿体那块我没记全，只把富营养化指标抄下来了。'))
  assert.ok(!assumesSameLesson('我刚上完课，你上的是哪门？'))
})

test('hearsay requires attribution, no third hop, no future book and no unspoken details', async t => {
  const { a, b, c, world } = await fixture(t)
  const fact: KnownFact = { id: 'book:失眠者年鉴', kind: 'book', day: 1, tick: 60, locale: library,
    title: '失眠者年鉴', content: '正文未说出口', sourceDay: 1, sourceId: 'visit', hops: 0, status: 'direct' }
  a.knownFacts = [fact]
  const line = '我读过《失眠者年鉴》。'
  assert.ok(knowledgeIssue(a, b, world, 1, 59, line, []))
  assert.equal(knowledgeIssue(a, b, world, 1, 60, line, []), undefined)
  assert.equal(spokenReference(a, b, 1, 60, '你读过《失眠者年鉴》吗？'), undefined)
  assert.equal(spokenReference(a, b, 1, 60, '《失眠者年鉴》。', '你读了哪本书？')?.content, fact.title)
  const mention = spokenReference(a, b, 1, 60, line)!
  assert.equal(mention.content, fact.title)
  assert.ok(receiveFact(b, 1, 60, mention, a.id))
  assert.equal(spokenReference(a, b, 1, 60, line), undefined)
  assert.ok(knowledgeIssue(b, c, world, 1, 60, line, []))
  const relay = '听说有本《失眠者年鉴》。'
  assert.equal(knowledgeIssue(b, c, world, 1, 60, relay, []), undefined)
  assert.ok(receiveFact(c, 1, 61, spokenReference(b, c, 1, 61, relay)!, b.id))
  assert.equal(c.knownFacts!.at(-1)?.hops, 2)
  assert.ok(knowledgeIssue(c, { ...a, knownFacts: [] }, world, 1, 61, relay, []))
  assert.equal(spokenReference(c, { ...a, knownFacts: [] }, 1, 61, relay), undefined)
})

test('a fresh serving and lesson support answers even when the other student already knows them', async t => {
  const { a, b, memory, world } = await fixture(t)
  const locale = 'indoor_dining_hall'
  const meal = memory.recordEnvironment(a.id, { day: 1, tick: 106, locale, eventId: 'dine_together',
    summary: '合餐', details: { status: 'completed', dish: '小馄饨', substituted: true, plannedTitle: '一起尝汤面',
      appointmentId: 'meal', participantIds: [a.id, b.id] } })
  const fact: KnownFact = { id: 'dish:1:dinner:小馄饨', kind: 'dish', day: 1, tick: 106, locale,
    title: '小馄饨', content: '晚餐有小馄饨', sourceDay: 1, sourceId: 'meal', hops: 0, status: 'direct' }
  a.knownFacts = [fact, { ...fact, id: 'course:1:lesson', locale: classroom, kind: 'course', title: '数据分析' }]
  b.knownFacts = [...a.knownFacts]
  assert.equal(localAnswer(a, '你是不是也刚吃完？', '', [meal], 1, 106), '我吃的是小馄饨。')
  assert.equal(localAnswer(a, '你吃的哪个窗口？', '', [meal], 1, 106), '窗口没留意，我吃的是小馄饨。')
  assert.equal(localAnswer(a, '刚上的是哪门？', '', [meal], 1, 106), '我刚上的是《数据分析》。')
  assert.ok(knowledgeIssue(a, b, world, 1, 106, '我刚吃了汤面。', []))
  assert.ok(knowledgeIssue(a, b, world, 1, 106, '靠里那家汤面我试过还行。', []))
  assert.equal(knowledgeIssue(a, b, world, 1, 106, '我吃的是小馄饨。', []), undefined)
  assert.ok(knowledgeIssue(a, b, world, 2, 106, '推荐去吃小馄饨。', []))
  assert.equal(knowledgeIssue(a, b, world, 2, 106, '昨天我吃了小馄饨。', []), undefined)
  assert.match(selectMemories(memory, a, 1, field, b.id, 106)[0], /一起用餐.*我换菜后吃了小馄饨.*原打算.*汤面/)
})

test('after closing the speaker can recall a verified visit without advertising a past event', async t => {
  const { a, b, memory, world } = await fixture(t)
  memory.resetAll(4)
  a.knownFacts = [{ id: 'lecture-1', kind: 'activity', day: 4, tick: 105, locale: classroom,
    title: '公共讲座：一扇窗的四季', content: '讲座通知', sourceDay: 4, sourceId: 'lecture-1', hops: 0, status: 'direct',
    activity: { day: 4, untilDay: 4, startTick: 114, endTick: 120 } }]
  const text = '我刚听完《一扇窗的四季》。'
  assert.ok(unsupportedAttendance(memory, a.id, text, [], 4, 120))
  memory.recordEnvironment(a.id, { day: 4, tick: 120, locale: classroom, eventId: 'join_activity',
    summary: '听了讲座', details: { attended: true, activityId: 'lecture-1' } })
  assert.equal(unsupportedAttendance(memory, a.id, text, [], 4, 120), false)
  assert.equal(knowledgeIssue(a, b, world, 4, 120, text, []), undefined)
  assert.ok(knowledgeIssue(a, b, world, 4, 120, '快去听《一扇窗的四季》吧。', []))
  assert.equal(spokenReference(a, b, 4, 120, text), undefined)
})
