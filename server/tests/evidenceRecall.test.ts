import assert from 'node:assert/strict'
import { test } from 'node:test'
import { factSource } from '../../src/shared/factSource'
import { defaultPersonas } from '../../src/shared/students'
import { unsupportedAttendance } from '../activityEvidence'
import { currentContext, knownPeer, selectMemories } from '../decisions'
import { dialogueGist } from '../dialogueRecall'
import { dream_consolidate } from '../dream'
import { CampusSimulationEngine } from '../engine'
import { MemoryStore } from '../memoryStore'
import { disclosures } from '../socialChoices'

const [a, b, c] = defaultPersonas
const local = { sparse: true, startTick: 0, stateDir: null, recordingsDir: null, env: {}, automaticRecording: false }
const locale = 'indoor_library'
const entry = { day: 1, tick: 56, locale }

test('a later invitation does not erase the answer to the first question', () => {
  const lines = ['热力图的书找到没？', '还没找到，跑了两趟都没见着。', '四点要跑步吗？', '好，操场见。']
    .map((text, i) => ({ text, speakerId: i % 2 ? b.id : a.id }))
  assert.match(dialogueGist(lines, a.id)!, /热力图.*对方陈述.*还没找到.*四点.*操场见/)
})

test('an archived opening question keeps its speaker and the actual reply, in both perspectives', async t => {
  const engine = await CampusSimulationEngine.create(local)
  t.after(() => engine.dispose())
  const memory = engine.memory
  const [one, two] = engine.students
  const topic = '周末读书会轮到我主持，这本你读过吗？'
  const lines = [a.name + '：' + topic, b.name + '：还没读过，最近忙着做算法题。', a.name + '：好的。']
  for (const [s, p] of [[one, two], [two, one]]) {
    memory.recordDialogue(s.id, { ...entry, peerIds: [p.id], summary: topic, topic, lines })
    memory.recordDialogue(s.id, { ...entry, tick: 60, peerIds: [p.id], summary: '周四讲座你去听了吗？',
      lines: [a.name + '：周四讲座你去听了吗？', b.name + '：没去成，改程序改忘了。'] })
    memory.recordDialogue(s.id, { ...entry, peerIds: [c.id], summary: '另一段私聊', lines: [] })
    await dream_consolidate({ persona: s.persona!, day: 1, memory, relationships: engine.relationships })
  }
  const first = selectMemories(memory, one, 2, locale, two.id).join('\n')
  const second = selectMemories(memory, two, 2, locale, one.id).join('\n')
  assert.match(first, /我提问.*轮到我主持.*对方陈述.*还没读过/)
  assert.match(second, /对方提问.*轮到对方主持.*我陈述.*还没读过/)
  assert.match(first, /对方陈述.*没去成/)
  assert.match(second, /我陈述.*没去成/)
  assert.doesNotMatch(second, /轮到我主持/)
  assert.doesNotMatch(first + second, /林知遥|陈子谦|另一段私聊/)
  assert.deepEqual(memory.dialogues(two.id)[0].lines, lines)
})

test('short answers disclose names and majors only when the speaker actually answers a direct question', async t => {
  const engine = await CampusSimulationEngine.create(local)
  t.after(() => engine.dispose())
  const memory = engine.memory
  const q = '我叫林知遥，你呢？', answer = '陈子谦，计算机科学的。'
  const line = (speaker: typeof a, text: string) => ({ speakerId: speaker.id, speakerName: speaker.name, text, round: 0, tick: 56 })
  assert.deepEqual(disclosures([line(a, q), line(b, answer)], [engine.students[1]]),
    [{ studentId: b.id, name: b.name, major: b.major }])
  assert.deepEqual(disclosures([line(b, '我叫' + answer)], [engine.students[1]]),
    [{ studentId: b.id, name: b.name, major: b.major }])
  const old = { ...entry, summary: '聊过几句', peerIds: [b.id] }
  for (const lines of [
    [a.name + '：你叫陈子谦吗？', b.name + '：嗯。'],
    [a.name + '：' + q, b.name + '：陈子谦？'],
    [a.name + '：' + q, c.name + '：' + answer],
  ]) memory.recordDialogue(a.id, { ...old, lines })
  assert.deepEqual(knownPeer(memory, a.id, b.id), { count: 3 })
  memory.recordDialogue(a.id, { ...old, lines: [a.name + '：' + q, b.name + '：陈子谦。你那些资料借我看看？'] })
  assert.deepEqual(knownPeer(memory, a.id, b.id), { count: 4, name: b.name })
  memory.recordDialogue(a.id, { ...old, lines: [a.name + '：你读什么专业？', b.name + '：计算机科学的。'] })
  assert.deepEqual(knownPeer(memory, a.id, b.id), { count: 5, name: b.name, major: b.major })
})

test('a poster is knowledge of a notice, not attendance, including follow-up answers and cancelled visits', async t => {
  const engine = await CampusSimulationEngine.create(local)
  t.after(() => engine.dispose())
  const memory = engine.memory
  const [s] = engine.students
  s.knownFacts = [{ ...entry, id: 'lecture', kind: 'bulletin', title: '公共讲座：一扇窗的四季', content: '周四晚七点',
    hops: 0, sourceDay: 1, sourceId: 'lecture_bulletin', status: 'direct' }]
  const question = [{ text: '周四讲座你去听了吗？' }, { text: '嗯？' }, { text: '那天晚上七点的。' }]
  const claim = (line: string) => unsupportedAttendance(memory, s.id, line, question, 1, 67)
  memory.recordEnvironment(s.id, { ...entry, summary: '讲座海报', eventId: 'read_bulletin_board', details: {} })
  memory.recordEnvironment(s.id, { ...entry, summary: '讲座取消', eventId: 'join_activity', details: { attended: false } })
  const view = selectMemories(memory, s, 1, locale, b.id, 67).join('\n')
  assert.match(view, /亲自读到公告.*公共讲座/)
  assert.doesNotMatch(view, /亲历|实际参加/)
  assert.doesNotMatch(currentContext(memory, s, 1, 67).text, /实际经历.*讲座/)
  assert.equal(factSource({ kind: 'activity', status: 'verified' }), '已核实告示')
  assert.equal(factSource({ kind: 'activity', status: 'heard' }), '听说')
  for (const line of ['我去了。', '我去听了讲座。', '我参加了读书会。', '方砚老师带我们从窗户看校园建筑。']) {
    assert.ok(claim(line), line)
  }
  assert.ok(unsupportedAttendance(memory, s.id, '我去了，方砚老师带大家从窗户看校园建筑。', [], 1, 67))
  for (const line of ['没去成，改程序改忘了。', '我看了讲座海报。', '讲座你去了吗？', '听说周四有讲座。', '去了图书馆。']) {
    assert.equal(claim(line), false, line)
  }
  memory.recordDialogue(s.id, { ...entry, peerIds: [b.id], summary: '我参加了讲座。', lines: [
    b.name + '：嗨，你好。', s.name + '：嗯，怎么了？', b.name + '：周四讲座你去听了吗？', s.name + '：我去了。'] })
  const past = selectMemories(memory, s, 1, locale, b.id, 67).join('\n')
  assert.match(past, /对方提问.*周四讲座.*我陈述.*未确认参加/)
  assert.doesNotMatch(past, /我去了|我参加了讲座/)
  const dream = await dream_consolidate({ persona: a, day: 1, memory, relationships: engine.relationships,
    client: { async complete() {
      return { calls: [], assistant: { role: 'assistant', content: null },
        json: { dreamSummary: '我参加了讲座。', fuzzyHighlights: ['窗边', '风景'], relationshipUpdates: [], unresolvedWishes: [] } }
    } } })
  assert.doesNotMatch(dream.summary, /我参加了讲座/)
})

test('only the right student’s completed visit before speaking supports the claim', () => {
  const memory = new MemoryStore(null)
  memory.resetAll(6)
  memory.recordEnvironment(a.id, { day: 6, tick: 118, locale: 'outdoor_sports_field', eventId: 'join_activity',
    summary: '在操场听了20分钟的歌。', details: { attended: true, activityId: 'stage-1' } })
  const claim = (id: string, text: string, tick = 118) => unsupportedAttendance(memory, id, text, [], 6, tick)
  assert.ok(claim(b.id, '我参加了歌会。'))
  assert.ok(claim(a.id, '我参加了歌会。', 117))
  assert.ok(claim(a.id, '昨天我参加了歌会。'))
  assert.ok(unsupportedAttendance(memory, a.id, '这周我参加了歌会。', [], 13, 118))
  assert.equal(unsupportedAttendance(memory, a.id, '上周我参加了歌会。', [], 13, 118), false)
  assert.ok(claim(a.id, '我参加了讲座。'))
  assert.equal(claim(a.id, '我参加了歌会。'), false)
})
