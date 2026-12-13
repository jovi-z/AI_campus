import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { KnownFact, StudentKernelSnapshot as Student } from '../../src/shared/simContracts'
import { conversationFacts, localAnswer, localReplyLine } from '../chatContent'
import { CampusSimulationEngine } from '../engine'
import { cafe, classroom, library, plaza } from '../environment/calendar'
import { hobbyExchange } from '../hobbyChat'
import { buildChatTurnPrompt, buildEncounterDecisionPrompt, encounterTools } from '../llm/prompts'
import { disclosures, spokenFact } from '../socialChoices'
import type { ActiveChatSession, ChatLine } from '../socialStore'

async function fixture(t: TestContext, locale = cafe) {
  const engine = await CampusSimulationEngine.create({ team: true, stateDir: null, recordingsDir: null, env: {} })
  t.after(() => engine.dispose())
  const [a, b] = engine.students
  a.locale = b.locale = locale
  const chat: ActiveChatSession = {
    id: 'case', initiatorId: a.id, responderId: b.id, locale, day: 3, startTick: 127,
    maxRounds: 4, maxSlots: 2, roundsCompleted: 1, ended: false, appointmentIds: [], lines: [],
  }
  function say(s: Student, text: string, factId?: string) {
    const line: ChatLine = { speakerId: s.id, speakerName: s.name, text, factId,
      round: Math.floor(chat.lines.length / 2) + 1, tick: chat.startTick + Math.floor(chat.lines.length / 4) }
    chat.lines.push(line)
    chat.roundsCompleted = line.round
  }
  const intro = { count: 0 }
  function reply(s: Student, peer: Student) {
    return localReplyLine(chat, s, peer, chat.startTick + Math.floor(chat.lines.length / 4),
      chat.exchange ?? ['', '', '', '', ''], '再见。', intro, intro)
  }
  return { a, b, chat, say, reply, relationship: engine.relationships.getRelationships(a.id)[b.id] }
}

function fact(kind: KnownFact['kind'], locale: string, title: string): KnownFact {
  return { id: kind + '-id', kind, title, locale, content: title, day: 3, tick: 80,
    sourceId: title, sourceDay: 3, status: 'direct', hops: 0 }
}
const drink = fact('activity', cafe, '桂花生椰拿铁')
const lecture = fact('bulletin', classroom, '公共讲座：一扇窗的四季')
const book = fact('book', library, '校园树木笔记')

test('a late question about running gets a grounded answer before saying goodbye', async t => {
  const { a, b, say, reply } = await fixture(t)
  say(a, '吃完啦？')
  say(b, '嗯，你呢？')
  say(a, '准备去运动。')
  say(b, '你晨跑一般跑多久？')
  assert.match(reply(a, b), /体力/)
  const run = { id: 'ran', day: 2, tick: 50, eventId: 'jog_at_sports_field',
    locale: 'outdoor_sports_field', summary: '晨跑', details: { minutes: 40, status: 'completed' } }
  assert.match(localAnswer(a, '你晨跑一般跑多久？', '', [run]), /40分钟/)
  run.details.status = 'interrupted'
  assert.doesNotMatch(localAnswer(a, '你晨跑一般跑多久？', '', [run]), /40分钟/)
})

test('café sign dialogue stays on the drink, not a classroom announcement or an unrelated book', async t => {
  const { a, b, chat, say, reply } = await fixture(t)
  a.knownFacts = [lecture]
  b.knownFacts = [drink, lecture, book]
  say(a, '这家咖啡是不是偏酸？我喝不太出来')
  say(b, '我喝的是热牛奶……门口那块新立牌你看了吗？')
  assert.deepEqual(conversationFacts(chat, a, b, [lecture, book]), [])
  assert.deepEqual(conversationFacts(chat, a, b, [drink, lecture]), [])
  const response = reply(a, b)
  assert.match(response, /写了什么/)
  say(a, response)
  assert.deepEqual(conversationFacts(chat, b, a, b.knownFacts), [drink])
  say(b, spokenFact(drink).text, drink.id)
  assert.deepEqual(conversationFacts(chat, a, b, [book]), [])
  say(a, '原来是新品。')
  say(b, '对了，你在看什么书呀？')
  assert.deepEqual(conversationFacts(chat, a, b, [lecture, book]), [])
  b.knownFacts = [drink, lecture]
  a.knownFacts = [book]
  assert.deepEqual(conversationFacts(chat, a, b, [lecture, book]), [book])
  say(a, spokenFact(book).text, book.id)
  say(b, '还有什么新公告？')
  assert.deepEqual(conversationFacts(chat, a, b, [lecture]), [])
})

test('a follow-up can elicit a second distinct book without repeating the first or revealing unrelated facts', async t => {
  const { a, b, chat, say, reply } = await fixture(t, library)
  const second = { ...book, id: 'another-book', title: '小镇日记' }
  a.knownFacts = [book, second, lecture]
  say(a, '有本书挺有意思的。')
  say(b, '哪本？')
  say(a, spokenFact(book).text, book.id)
  b.knownFacts = [{ ...book, status: 'heard', hops: 1, tick: chat.startTick }]
  say(b, reply(b, a))
  assert.match(chat.lines[3].text, /还读过什么书/)
  assert.deepEqual(conversationFacts(chat, a, b, a.knownFacts), [second])
  chat.lines[3].text = '我也喜欢看书。'
  assert.deepEqual(conversationFacts(chat, a, b, a.knownFacts), [])
})

test('first conversations can follow up and introduce themselves, while a passing encounter can end early', async t => {
  const { a, b, chat, say, reply } = await fixture(t)
  chat.exchange = ['咖啡', '同学，你也在等咖啡吗？', '对，刚到。', '那我排你后面吧。', '好。']
  say(a, chat.exchange[1])
  say(b, chat.exchange[2])
  for (let i = 0; i < 3; i++) {
    say(a, reply(a, b))
    say(b, reply(b, a))
  }
  assert.match(chat.lines[2].text, /喝甜一点|热的还是冰的/)
  assert.doesNotMatch(chat.lines[3].text, /知道|怎么了/)
  assert.deepEqual(disclosures(chat.lines, [a, b]).map(d => d.name), [a.name, b.name])
  assert.equal(reply(a, b), '再见。')
  chat.locale = 'outdoor_road_01'
  chat.lines.splice(4)
  say(b, '我先走啦。')
  assert.equal(reply(a, b), '再见。')
})

test('only declarations about the speaker establish a name or major, and book questions never elicit names', async t => {
  const { a, b, chat, say, reply } = await fixture(t, classroom)
  say(a, '你叫' + b.name + '吗？')
  say(b, '别人以为我叫' + b.name + '。')
  assert.deepEqual(disclosures(chat.lines, [a, b]), [])
  say(a, '对了，我叫' + a.name + '，怎么称呼你？')
  say(b, reply(b, a))
  say(a, '我学的是' + a.major + '，你呢？')
  say(b, reply(b, a))
  assert.deepEqual(disclosures(chat.lines, [a, b]), [a, b].map(s => ({ studentId: s.id, name: s.name, major: s.major })))
  assert.equal(localAnswer(a, '这本书叫什么？', '我想一下。'), '我想一下。')
  assert.equal(localAnswer(a, '你学什么专业？', '嗯？'), '我读' + a.major + '。')
  assert.match(localAnswer(a, '你平时喜欢做什么？', '嗯？'), /画画/)
})

test('a departure at zero progress leaves room to talk, unlike the middle of a journey', async t => {
  const { a, b, chat, say, reply } = await fixture(t)
  chat.exchange = ['咖啡', '同学，你也在等咖啡吗？', '对，刚到。', '那我排你后面吧。', '好。']
  say(a, chat.exchange[1])
  say(b, chat.exchange[2])
  a.destination = plaza
  a.interruptedTrip = { fromLocale: cafe, targetLocale: plaza, totalSlots: 2, remainingSlots: 2, elapsedRatio: 0 }
  assert.match(reply(a, b), /甜|热的/)
  const previous = { id: 'memory', day: 2, tick: 48, locale: cafe, peerIds: [b.id], summary: '借过笔', lines: [] }
  assert.ok(hobbyExchange(a, b, 1, 94, previous, undefined, true))
  a.interruptedTrip.elapsedRatio = 0.25
  assert.equal(reply(a, b), chat.exchange[3])
  assert.equal(hobbyExchange(a, b, 1, 94, previous), undefined)
})

test('a friend can follow up on a disclosed interest without a second interview after an invitation', async t => {
  const { a, b, chat, say, reply } = await fixture(t)
  const exchange: NonNullable<ActiveChatSession['exchange']> = ['问候', '嗨。', '你好。', '又碰面了。', '是啊。']
  for (const [i, text] of exchange.slice(1).entries()) say(i % 2 ? b : a, text)
  const known = { count: 2, name: a.name, major: a.major }
  const question = localReplyLine(chat, a, b, 128, exchange, '再见。', known,
    { count: 2, name: b.name, major: b.major }, ['游戏'])
  assert.match(question, /游戏/)
  say(a, question)
  assert.match(reply(b, a), /自己试试/)
  chat.attemptedInvitation = true
  assert.equal(reply(a, b), '再见。')
})

test('a specific drawing question gets an answer even after the other speaker names their own hobby', async t => {
  const { a, b, chat, say, reply } = await fixture(t)
  chat.exchange = ['爱好 · 绘画', '我喜欢画画，可是树影好难画啊。', '我也喜欢画画，你试过留点白吗？',
    '我想试试只画一大片浅灰，留几个光斑。', '感觉会有风吹过的样子。']
  say(a, chat.exchange[1])
  say(b, chat.exchange[2])
  assert.equal(reply(a, b), chat.exchange[3])
})

test('a fact disclosed in the fourth utterance is still new when answered next frame', async t => {
  const { a, b, chat, say, reply } = await fixture(t)
  say(a, '这边有新品？')
  say(b, '嗯，我看到门口的立牌了。')
  say(a, '写了什么呀？')
  say(b, spokenFact(drink).text, drink.id)
  a.knownFacts = [{ ...drink, tick: chat.startTick, status: 'heard', hops: 1 }]
  assert.match(reply(a, b), /回头看看时间|还没注意/)
  a.knownFacts[0].tick--
  assert.equal(reply(a, b), '哦，我也听说过。')
})

test('a clarification can keep a relevant lead, but a direct personal question or a refusal overrides it', async t => {
  const { a, b, chat, say } = await fixture(t, plaza)
  const notice = fact('bulletin', plaza, '周末读书会招募')
  say(a, '公告栏上写的什么呀？')
  say(b, '嗯？')
  assert.deepEqual(conversationFacts(chat, a, b, [notice, lecture, drink]), [notice])
  chat.leadFactId = notice.id
  for (const text of ['你叫什么？', '说说看，你是哪个系的？', '不了，我要先走了。', '你旁边的位子有人吗？']) {
    chat.lines[1].text = text
    assert.deepEqual(conversationFacts(chat, a, b, [notice]), [])
  }
})

test('the tool advertises the real round cap and a follow-up can use only disclosed context', async t => {
  const { a, b, chat, say, relationship } = await fixture(t)
  const input = { selfId: a.id, count: 0, peerName: '这位同学', relationship, day: 3, tick: 127,
    activity: '喝咖啡', departure: '刚喝完热牛奶。', readiness: '可以聊几句', placeName: '咖啡厅', memories: [] }
  const opening = buildEncounterDecisionPrompt(input, 3)
  assert.match(opening, /开场和回应就是第 1 轮/)
  assert.match(opening, /最多 3 轮/)
  assert.match(opening, /刚喝完热牛奶/)
  const limit = encounterTools(3)[0].function.parameters.properties.maxRounds
  assert.equal((limit as { maximum: number }).maximum, 3)
  say(a, '这家咖啡是不是偏酸？')
  say(b, '你说哪一种？')
  const prompt = buildChatTurnPrompt({ ...input, lines: chat.lines, round: 2, maxRounds: 3,
    facts: [], invitations: [], appointments: [], earliestStarts: {} })
  assert.match(prompt, /上一句有个问题/)
  for (const hidden of [b.name, b.major, 'share_information', 'propose_appointment']) assert.ok(!prompt.includes(hidden))
})
