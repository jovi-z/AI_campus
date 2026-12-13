import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { campusEventRegistry, type OpenAIFunctionTool } from '../../src/events'
import { CampusSimulationEngine } from '../engine'
import { handleCampusRequest } from '../index'
import { planFallbackSegment } from '../mockPlanner'
import { ScheduleTools } from '../scheduleTools'
import type { SparsePlannerPort } from '../llm/planner'
import { buildPlanningPrompt, type PlanningInput } from '../llm/prompts'
import { ScheduleCursor, validateSparseSchedule } from '../validator'
import { familiarPair } from './socialFixture'
import { knownPeer } from '../decisions'
import { willingness } from '../socialChoices'

const a = 'student_01'
const b = 'student_02'
const pair = [a, b]
const plaza = 'outdoor_plaza_01'
const library = 'indoor_library'
const classroom = 'indoor_teaching_building'
const dining = 'indoor_dining_hall'
const lake = 'outdoor_mirror_lake'
const meetingTick = 54
const opening = '你中午要去食堂吃饭吗？'
const greeting = '对，准备去看看午饭有什么。'
const closing = '我先去交作业啦，回头见。'
const pitch = '待会一起去食堂尝尝新菜吧。'
const agreement = '好呀，咱们在食堂门口碰面。'
const proposal = { activityEventId: 'dine_together', title: '一起尝尝食堂新菜', locale: dining,
  startTick: 72, durationSlots: 2, pitch }

function stateDirectory(t: TestContext) {
  const dir = mkdtempSync(fileURLToPath(new URL('../../.test-social-', import.meta.url)))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

interface ToolCall { name: string; args: Record<string, unknown> }
interface Script {
  openingLine?: string
  greeting?: string
  rounds?: number
  pass?: boolean
  decline?: boolean
  declineInvitation?: boolean
  invitationResponse?: Record<string, unknown> | 'error'
  turn?: (id: string, turn: number) => ToolCall | undefined
}
interface RequestLog {
  id: string
  url: string
  tools: string[]
  messages: { role: string; content: string }[]
  call?: ToolCall
}

/** Only the two conversation partners receive providers, each with its own endpoint and model. */
function providers(script: Script) {
  const requests: RequestLog[] = []
  const turns = new Map<string, number>()
  const fetchImpl: typeof fetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as { model: string; messages: RequestLog['messages']; tools?: OpenAIFunctionTool[] }
    const id = body.model
    const names = body.tools?.map(tool => tool.function.name) ?? []
    const record: RequestLog = { id, url: String(url), tools: names, messages: body.messages }
    requests.push(record)
    let call: ToolCall
    if (names.includes('start_chat')) {
      call = script.pass ? { name: 'pass_by', args: { reason: '我得先去赶下一节课。' } }
        : { name: 'start_chat', args: { openingLine: script.openingLine ?? opening, maxRounds: script.rounds ?? 8 } }
    } else if (names.includes('accept_chat')) {
      call = script.decline ? { name: 'decline_chat', args: { reply: '我得先去还书，回头再聊！' } }
        : { name: 'accept_chat', args: { reply: script.greeting ?? greeting } }
    } else if (names.includes('reply_chat')) {
      const turn = (turns.get(id) ?? 0) + 1
      turns.set(id, turn)
      const text = id === a ? '第' + turn + '页的笔记还挺有意思。' : '第' + turn + '页我也折了一个角。'
      call = script.turn?.(id, turn) ?? { name: 'reply_chat', args: { text } }
    } else if (names.includes('respond_appointment')) {
      if (script.invitationResponse === 'error') throw new Error('response unavailable')
      call = { name: 'respond_appointment', args: script.invitationResponse ?? { accept: !script.declineInvitation,
        reply: script.declineInvitation ? '今天要交作业，下回再约吧。' : agreement } }
    } else {
      const dream = { dreamSummary: '好像又在和同学讨论课堂笔记。', fuzzyHighlights: ['笔记本里的折角', '聊得很投缘'],
        unresolvedWishes: [], relationshipUpdates: [{ peerId: id === a ? b : a, affinityDelta: 4, memo: '愿意和我分享笔记。' }] }
      return Response.json({ choices: [{ message: { content: JSON.stringify(dream) } }] })
    }
    record.call = call
    return Response.json({ choices: [{ message: { tool_calls: [{ id: 'turn_' + requests.length, type: 'function',
      function: { name: call.name, arguments: JSON.stringify(call.args) } }] } }] })
  }
  return { fetchImpl, requests }
}

interface Fixture {
  venue?: string
  attendClass?: boolean
  walkTo?: string | Record<string, string>
  script?: Script
  offline?: boolean
  unfamiliar?: boolean
  stayUntilMidnight?: boolean
  rng?: () => number
  dir?: string
}

async function stepTo(engine: CampusSimulationEngine, tick: number) {
  assert.ok(tick >= engine.meta.tickInDay && tick < 144)
  while (engine.meta.tickInDay < tick) await engine.stepTick()
}

async function setup(t: TestContext, fixture: Fixture = {}) {
  const venue = fixture.venue ?? plaza
  const inputs: PlanningInput[] = []
  const network = providers(fixture.script ?? {})
  const planner: SparsePlannerPort = {
    async planWakeUp(input, execute) {
      const cursor = new ScheduleCursor(input)
      if (pair.includes(input.student.id)) {
        cursor.moveTo(venue)
        cursor.fillUntil(meetingTick, '提前到一会儿，翻翻笔记。')
        if (fixture.stayUntilMidnight) cursor.fillUntil(144, '留在这里等流星雨。')
        else if (fixture.walkTo) cursor.moveTo(typeof fixture.walkTo === 'string' ? fixture.walkTo : fixture.walkTo[input.student.id])
        else cursor.append(fixture.attendClass && input.student.id === a ? 'attend_class' : 'idle', { slots: 4 })
      } else cursor.append('sleep_in_dorm', { slots: 42 })
      const result = execute('plan_schedule_segment', { steps: cursor.steps })
      return { attempts: 1, errors: result.ok ? [] : [result.message] }
    },
    async planGap(input, execute) {
      inputs.push(input)
      // The kernel's normal local planner handles reserved walks and interrupted trips.
      const anchor = input.schedule.find(step => step.startTick >= input.currTick)
      if (anchor || input.interruptedTrip) return { attempts: 1, errors: [] }
      const cursor = new ScheduleCursor(input)
      cursor.append('idle', { slots: 4 })
      const result = execute('plan_schedule_segment', { steps: cursor.steps })
      return { attempts: 1, errors: result.ok ? [] : [result.message] }
    },
  }
  const options = { planner, rng: fixture.rng ?? (() => 1), env: {}, stateDir: fixture.dir ?? null,
    fetchImpl: network.fetchImpl, startTick: 48 }
  const engine = await CampusSimulationEngine.create(options)
  t.after(() => engine.dispose())
  if (!fixture.unfamiliar) await familiarPair(engine)
  if (!fixture.offline) {
    await engine.updateLlmConfig({ providers: pair.map(id => ({ id, name: id, model: id, baseUrl: 'http://' + id.replace('_', '-') + '.localhost/v1' })),
      studentProviders: { [a]: a, [b]: b } })
  }
  await stepTo(engine, meetingTick)
  return { engine, requests: network.requests, inputs, options }
}

function current(engine: CampusSimulationEngine, id: string) {
  const student = engine.students.find(student => student.id === id)!
  return student.schedule[student.activeStepIndex]
}

const turnToInvite = (id: string, turn: number) =>
  id === a && turn === 1 ? { name: 'propose_appointment', args: proposal } : undefined

test('students can name shared coursework at opening, acceptance and follow-up without retry or re-teaching it', async t => {
  const first = '刚上完《数据分析》，脑袋有点晕。', second = '我也上了《数据分析》。'
  const { engine, requests } = await setup(t, { script: { rounds: 2, openingLine: first, greeting: second,
    turn: id => ({ name: 'reply_chat', args: { text: id === a ? '数据分析那道题你听懂了吗？' : '还得再想想。' } }) } })
  for (const s of engine.students.slice(0, 2)) {
    s.knownFacts = [{ id: 'course:1:example', kind: 'course', title: '数据分析', content: '课堂练习',
      locale: classroom, day: 1, tick: 53, sourceDay: 1, sourceId: 'example', status: 'direct', hops: 0 }]
    engine.memory.recordEnvironment(s.id, { day: 1, tick: 53, eventId: 'class_attendance', locale: classroom,
      summary: '课堂', details: { courseId: 'example', status: 'attended' } })
  }
  await engine.triggerEncounter(a, b)
  assert.equal(requests.length, 4)
  assert.match(requests[0].messages[1].content, /同一堂课/)
  assert.deepEqual(engine.social.activeChatsFor(1)[0].lines.map(l => l.text),
    [first, second, '数据分析那道题你听懂了吗？', '还得再想想。'])
  for (const s of engine.students.slice(0, 2)) {
    assert.equal(s.knownFacts!.length, 1)
    assert.equal(s.knownFacts![0].status, 'direct')
    assert.ok(!s.decisionLog?.some(d => d.fallback))
  }
})

test('an accepted opening and a first answer teach only the words actually spoken', async t => {
  const { engine, requests } = await setup(t, { script: { rounds: 1, openingLine: '我刚上了《数据分析》。',
    greeting: '我刚读了《失眠者年鉴》。' } })
  const [one, two] = engine.students
  const source = { day: 1, tick: 53, sourceDay: 1, status: 'direct' as const, hops: 0 }
  one.knownFacts = [{ ...source, id: 'course:1:data', kind: 'course', title: '数据分析',
    content: '没有说出口的课题', locale: classroom, sourceId: 'class' }]
  two.knownFacts = [{ ...source, id: 'book:失眠者年鉴', kind: 'book', title: '失眠者年鉴',
    content: '在图书馆读过《失眠者年鉴》', locale: library, sourceId: 'book' }]
  await engine.triggerEncounter(a, b)
  assert.equal(requests.length, 2)
  assert.ok(requests.every(r => !r.tools.includes('share_information')))
  assert.deepEqual(one.knownFacts.map(f => f.status), ['direct', 'heard'])
  assert.equal(one.knownFacts[1].content, '失眠者年鉴')
  assert.equal(two.knownFacts[1].content, '数据分析')
  assert.equal(two.knownFacts[1].fromId, a)
  assert.equal(two.knownFacts[1].hops, 1)
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /没有说出口的课题/)
  await engine.stepTick()
  assert.deepEqual(engine.getStudentMemory(b).dialogueMemories.at(-1)?.sharedFactIds, ['course:1:data', 'book:失眠者年鉴'])
})

test('declining or guessing a book does not teach it, and a retry can answer without an unavailable tool', async t => {
  const { engine, requests } = await setup(t, { script: { rounds: 2, openingLine: '你在看书吗？', greeting: '嗯。',
    turn: (id, n) => ({ name: 'reply_chat', args: { text: id === b ? '我先走啦。' : n === 1 ? '我读过《没见过的书》。' : '有推荐吗？' } }) } })
  await engine.triggerEncounter(a, b)
  assert.match(requests[3].messages.at(-1)!.content, /一般描述/)
  assert.doesNotMatch(requests[3].messages.at(-1)!.content, /分享工具/)
  assert.equal(engine.social.activeChatsFor(1)[0].lines[2].text, '有推荐吗？')
  assert.ok(!engine.students[1].knownFacts?.some(f => f.title === '没见过的书'))
  const declined = await setup(t, { script: { decline: true, openingLine: '我刚上了《数据分析》。' } })
  declined.engine.students[0].knownFacts = [{ id: 'course:1:a', kind: 'course', title: '数据分析', content: '课题',
    locale: classroom, day: 1, tick: 53, sourceDay: 1, sourceId: 'a', status: 'direct', hops: 0 }]
  await declined.engine.triggerEncounter(a, b)
  assert.ok(!declined.engine.students[1].knownFacts?.some(f => f.title === '数据分析'))
})

test('actual appointments and separate classes correct the model without exposing a peer’s class', async t => {
  const { engine, requests } = await setup(t, { script: { rounds: 2, openingLine: '刚才老师那段板书你记全了吗？', greeting: '你好。',
    turn: (id, n) => ({ name: 'reply_chat', args: { text: id === b ? '回头见。' : n === 1 ? '早上没去成，操场边还好吗？' : '早晨去操场时风有点大。' } }) } })
  for (const s of engine.students.slice(0, 2)) {
    engine.memory.recordEnvironment(s.id, { day: 1, tick: 48, locale: 'outdoor_sports_field', eventId: 'exercise_or_walk_together',
      summary: '一起完成了“去操场拍新芽”。', details: { appointmentId: 'old', status: 'completed', participantIds: pair } })
    engine.memory.recordEnvironment(s.id, { day: 1, tick: 53, locale: classroom, eventId: 'class_attendance',
      summary: '本人的课', details: { status: 'attended', courseId: s.id, courseName: s.id === a ? '甲的课' : '乙的私有课名' } })
  }
  await engine.triggerEncounter(a, b)
  const prompt = requests[0].messages[1].content
  assert.match(prompt, /不同课程/)
  assert.doesNotMatch(prompt, /乙的私有课名|一起完成了/)
  assert.match(prompt, /已在操场见面赴约.*原打算.*拍新芽/)
  const lines = engine.social.activeChatsFor(1)[0].lines
  assert.ok(!lines.some(l => /板书|没去成/.test(l.text)))
  assert.equal(lines[2].text, '早晨去操场时风有点大。')
  assert.ok(requests.some(r => r.messages.at(-1)?.content.includes('双方实际已在操场见面')))
})

test('an invented lecture visit is corrected before playback, and a spoken farewell ends the chat', async t => {
  const { engine, requests } = await setup(t, { script: {
    openingLine: '你看到讲座的公告了吗？', greeting: '你去听了吗？',
    turn: (id, turn) => ({ name: 'reply_chat', args: { text: id === b ? '那我先走了。' :
      turn === 1 ? '我去了，方砚老师带大家从窗户看校园建筑。' : '没去成，忙着改程序。' } }),
  } })
  await engine.triggerEncounter(a, b)
  const [chat] = engine.social.activeChatsFor(1)
  assert.equal(requests.length, 5)
  assert.deepEqual(chat.lines.slice(2).map(line => line.text), ['没去成，忙着改程序。', '那我先走了。'])
  assert.ok(engine.students[0].decisionLog!.some(d => d.title === '模型重试成功' && d.reason.includes('参加')))
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /从窗户看/)
  await engine.stepTick()
  assert.equal(engine.social.activeChatsFor(1).length, 0)
  assert.equal(requests.length, 5)
  assert.doesNotMatch(JSON.stringify(engine.getStudentMemory(b).dialogueMemories), /从窗户看/)
})

test('a rejected proposal has a specific cause and cannot keep interrupting the same conversation', async t => {
  const { engine, requests } = await setup(t, { script: {
    turn: (id, turn) => id === a && turn === 1 ?
      { name: 'propose_appointment', args: { ...proposal, startTick: meetingTick } } : undefined,
  } })
  await engine.triggerEncounter(a, b)
  await engine.stepTick()
  assert.ok(requests.length >= 5)
  assert.equal(requests.filter(r => r.tools.includes('propose_appointment')).length, 1)
  assert.ok(engine.students[0].decisionLog!.some(d => d.title === '未发出邀约' && d.reason.includes('赶到')))
  assert.equal(engine.social.visibleAppointments(1).length, 0)
})

test('one-sided encounter requests stay with the selected student and evaluate each side before model calls', async t => {
  const { engine, requests } = await setup(t, { unfamiliar: true })
  assert.equal((await engine.triggerEncounter('student_03')).status, 'unavailable')
  assert.equal(requests.length, 0)
  await engine.updatePersona(b, { initiative: 0 })
  const first = await engine.triggerEncounter(b)
  assert.equal(first.status, 'passed')
  assert.equal(first.initiatorId, b)
  assert.equal(requests.length, 0)
  assert.equal((await engine.triggerEncounter(a)).status, 'unavailable')
  assert.ok((engine.students[1].decisionLog!.at(-1)?.score ?? 100) < 50)
  await stepTo(engine, meetingTick + 2)
  await engine.updatePersona(b, { initiative: 100 })
  await engine.updatePersona(a, { receptivity: 0 })
  const next = await engine.triggerEncounter(b)
  assert.equal(next.status, 'declined')
  assert.deepEqual(requests.map(r => r.id), [b])
  assert.equal(engine.getStudentMemory(a).dialogueMemories.length, 0)
  const log = engine.students[0].decisionLog!.at(-1)!
  assert.equal(log.title, '婉拒搭话')
  assert.equal(log.source, 'rule')
  assert.equal(log.score, log.factors!.reduce((value, f) => value + f.value, 0))
})

test('missing the automatic contact draw does not reroll every tick in the same room', async t => {
  let chance = 1
  const { engine, requests } = await setup(t, { rng: () => chance })
  chance = 0
  await stepTo(engine, meetingTick + 3)
  assert.equal(requests.length, 0)
  assert.equal(engine.getSocialState().activeChats.length, 0)
})

test('genuine history controls the first slot, hides both identities, preserves short replies and blocks forged invitations', async t => {
  const { engine, requests } = await setup(t, { unfamiliar: true, script: {
    openingLine: '陈子谦，上回聊的算法怎么样了？', greeting: '嗯',
    turn: (id, round) => turnToInvite(id, round) ?? { name: 'end_chat', args: { closingLine: '好' } },
  } })
  await engine.updatePersona(a, { initiative: 100 })
  for (const id of pair) engine.relationships.updateRelationship(id, id === a ? b : a, { familiarity: 99 })
  const result = await engine.triggerEncounter(a)
  assert.equal(result.status, 'started')
  const [chat] = engine.getSocialState().activeChats
  assert.equal(chat.maxSlots, 2)
  assert.equal(current(engine, a).slots, 1)
  assert.equal(chat.lines.length, 4)
  assert.equal(chat.lines[1].text, '嗯')
  assert.equal(chat.lines[3].text, '好')
  for (const request of requests) {
    const text = request.messages.map(m => m.content).join('\n')
    assert.doesNotMatch(text, request.id === a ? /陈子谦|计算机科学/ : /林知遥|建筑学/)
    assert.ok(!request.tools.includes('propose_appointment'))
  }
  assert.doesNotMatch(chat.lines.map(l => l.text).join(''), /陈子谦|林知遥|上回|一起/)
  assert.equal(engine.getSocialState().appointments.length, 0)
  await engine.stepTick()
  assert.equal(engine.getSocialState().activeChats.length, 0)
  assert.deepEqual(knownPeer(engine.memory, a, b), { count: 1 })
  assert.ok(engine.students[0].decisionLog?.some(log => log.source === 'fallback' && !!log.fallback))
})

test('the speaker alone recalls their actual meal and a model cannot claim to be starving afterwards', async t => {
  const { engine, requests } = await setup(t, { script: { openingLine: '子谦，你去哪里？', greeting: '我还没吃饭，饿坏了。' } })
  engine.memory.recordEnvironment(b, { day: 1, tick: 53, locale: dining, eventId: 'dine_together',
    summary: '在食堂用餐。', details: { status: 'completed', dish: '青菜汤面' } })
  engine.memory.recordEnvironment(b, { day: 1, tick: 54, locale: dining, eventId: 'dine_together',
    summary: '取消了约饭。', details: { status: 'cancelled', dish: '虚构早餐' } })
  const result = await engine.triggerEncounter(a, b)
  assert.equal(result.status, 'started')
  const lines = engine.getSocialState().activeChats[0].lines
  assert.doesNotMatch(lines[0].text, /子谦/)
  assert.equal(lines[1].text, '我刚吃过了。')
  assert.match(JSON.stringify(requests.find(r => r.id === b)?.messages), /已吃完早餐，吃的是青菜汤面/)
  assert.doesNotMatch(JSON.stringify(requests.find(r => r.id === a)?.messages), /青菜汤面|虚构早餐/)
  assert.doesNotMatch(JSON.stringify(requests.find(r => r.id === b)?.messages), /虚构早餐/)
})

test('an urgent meal takes priority over an encounter and does not consume either model call', async t => {
  const { engine, requests } = await setup(t)
  engine.students[0].hunger = 85
  const result = await engine.triggerEncounter(a, b)
  assert.equal(result.status, 'unavailable')
  assert.match(result.message, /先去吃饭/)
  assert.equal(requests.length, 0)
})

test('only a speaker introducing themselves can teach the listener their name and major', async t => {
  const { engine } = await setup(t, { unfamiliar: true, script: { rounds: 2, greeting: '我叫陈子谦，我学计算机科学。' } })
  await engine.updatePersona(a, { initiative: 100 })
  await engine.triggerEncounter(a)
  await engine.stepTick()
  assert.deepEqual(knownPeer(engine.memory, a, b), { count: 1, name: '陈子谦', major: '计算机科学' })
  assert.deepEqual(knownPeer(engine.memory, b, a), { count: 1 })
})

test('the fact tool transfers only a spoken excerpt, never a forged ID or a private prompt', async t => {
  for (const valid of [true, false]) {
    const { engine, requests } = await setup(t, { unfamiliar: true, script: {
      rounds: 2, openingLine: '公告栏上写的什么呀？', greeting: '嗯？',
      turn: id => id === a ? { name: 'share_information', args: { infoId: valid ? 'bulletin:seen' : 'bulletin:guessed' } }
        : { name: 'reply_chat', args: { text: '谢谢' } },
    } })
    await engine.updatePersona(a, { initiative: 100 })
    const [sender, listener] = engine.students
    sender.knownFacts = [{ id: 'bulletin:seen', kind: 'bulletin', title: '周末读书会招募',
      content: '周六下午三点碰头，每人带一本最近读过的书。', locale: plaza,
      day: 1, tick: 50, sourceDay: 1, status: 'direct', sourceId: 'seen', hops: 0 }]
    await engine.triggerEncounter(a, b)
    const [chat] = engine.getSocialState().activeChats
    assert.ok(requests.some(r => r.id === a && r.tools.includes('share_information')))
    assert.ok(requests.filter(r => r.id === b).every(r => r.messages.every(m => !m.content.includes('每人带一本'))))
    const shared = chat.lines.find(l => l.factId)
    const heard = listener.knownFacts?.find(f => f.id === 'bulletin:seen')
    if (valid) {
      assert.ok(shared && heard)
      assert.equal(heard.status, 'heard')
      assert.equal(heard.fromId, a)
      assert.equal(heard.hops, 1)
      assert.ok(shared.text.includes(heard.title) && shared.text.includes(heard.content))
      assert.ok(!heard.content.includes('每人带一本'))
      assert.ok(listener.goals?.some(g => g.factId === heard.id && g.status === 'pending'))
    } else {
      assert.equal(shared, undefined)
      assert.equal(heard, undefined)
    }
    await engine.stepTick()
    assert.deepEqual(engine.getStudentMemory(b).dialogueMemories[0].sharedFactIds, valid ? ['bulletin:seen'] : [])
  }
})

test('social fatigue counts recent duration and frequency, then clears two hours after the chat', async t => {
  const { engine } = await setup(t)
  const student = engine.students[0], relationship = engine.getRelationships()[a][b]
  const [dialogue] = engine.memory.dialogues(a)
  const fatigue = (slots: number, tick: number, count = 1) => willingness(student, true, 1, meetingTick, plaza,
    relationship, Array(count).fill({ ...dialogue, tick, slots }), Infinity).factors.find(f => f.label === '近两小时的交谈')?.value ?? 0
  assert.equal(fatigue(1, meetingTick - 13), 0)
  assert.ok(fatigue(3, meetingTick - 5) < fatigue(1, meetingTick - 5))
  assert.equal(fatigue(3, meetingTick - 5, 2), -25)
})

test('a late chat handoff resumes the walk and commits a valid segment through midnight', async t => {
  const { engine } = await setup(t, { offline: true })
  const student = engine.students[4]
  const ctx = { student, day: 1, currTick: 138, currLocale: dining, weather: engine.weather, topology: engine.topology,
    interruptedTrip: { fromLocale: dining, targetLocale: classroom, totalSlots: 3, remainingSlots: 2, elapsedRatio: 1 / 3 } }
  const steps = planFallbackSegment(ctx, [])
  assert.equal(steps[0].eventId, 'resume_move')
  assert.equal(steps[0].slots, 2)
  assert.equal(steps.at(-1)?.endTick, 144)
  const result = new ScheduleTools(ctx, []).execute('plan_schedule_segment', { steps })
  assert.ok(result.ok, result.message)
})

test('class and sleep block both manual and automatic encounters; the same classroom opens at the bell', async t => {
  let chance = 1
  const { engine, requests } = await setup(t, { venue: classroom, attendClass: true, rng: () => chance })
  assert.equal(current(engine, a).eventId, 'attend_class')
  assert.equal(current(engine, b).eventId, 'idle')
  assert.equal(current(engine, 'student_03').eventId, 'sleep_in_dorm')
  assert.equal((await engine.triggerEncounter(a, b)).ok, false)
  assert.equal((await engine.triggerEncounter(b, 'student_03')).ok, false)
  chance = 0
  await stepTo(engine, meetingTick + 3)
  assert.equal(requests.length, 0)
  assert.equal(engine.getSocialState().activeChats.length, 0)
  await engine.stepTick()
  assert.equal(engine.getSocialState().activeChats.length, 1)
  assert.equal(engine.getSocialState().activeChats[0].locale, classroom)
})

test('a student can walk past or decline without disturbing either timetable', async t => {
  for (const decision of ['pass', 'decline'] as const) {
    await t.test(decision, async t => {
      const { engine, requests } = await setup(t, { script: { [decision]: true } })
      const before = engine.students.map(s => structuredClone(s.schedule))
      const outcome = await engine.triggerEncounter(a, b)
      assert.equal(outcome.status, decision === 'pass' ? 'passed' : 'declined')
      assert.deepEqual(engine.students.map(s => s.schedule), before)
      assert.equal(engine.getSocialState().activeChats.length, 0)
      if (decision === 'decline') {
        assert.match(engine.students[1].thought!.text, /还书/)
        assert.equal((await engine.triggerEncounter(b, a)).ok, false)
        assert.deepEqual(requests.map(r => r.id), [a, b])
      }
    })
  }
})

for (const [venue, budget] of [[plaza, 4], [library, 2]] as const) {
  test(venue + ' paces at most two full rounds per slot and applies its venue cap', async t => {
    const { engine, requests } = await setup(t, { venue })
    await engine.triggerEncounter(a, b)
    for (let slot = 0; slot < budget; slot++) {
      const [chat] = engine.getSocialState().activeChats
      assert.ok(chat)
      assert.equal(chat.maxSlots, budget)
      assert.equal(chat.maxRounds, budget * 2)
      assert.equal(chat.roundsCompleted, (slot + 1) * 2)
      for (const id of pair) {
        const actor = engine.snapshot().students.find(s => s.id === id)!
        const peer = engine.snapshot().students.find(s => s.id === (id === a ? b : a))!
        assert.equal(actor.verb, '交谈')
        assert.equal(actor.chatPartnerId, peer.id)
        assert.deepEqual(actor.faceToward, peer.position)
      }
      // Reading frames and status never advances a round.
      assert.equal(requests.filter(r => r.tools.includes('reply_chat')).length, 4 * (slot + 1) - 2)
      assert.equal(chat.lines.filter(line => line.tick === meetingTick + slot).length, 4)
      assert.equal(current(engine, a).slots, slot + 1)
      assert.equal(current(engine, b).endTick, meetingTick + slot + 1)
      await engine.stepTick()
    }
    assert.equal(engine.meta.tickInDay, meetingTick + budget)
    assert.equal(engine.getSocialState().activeChats.length, 0)
    assert.equal((await engine.triggerEncounter(b, a)).ok, false)
    const cooldown = engine.getSocialState().cooldowns[[a, b].sort().join('::')]
    assert.equal(cooldown.untilTick, meetingTick + budget + 8)
    assert.ok(engine.students.every(s => !s.faceToward && !s.chatPartnerId))
    const memory = engine.getStudentMemory(a).dialogueMemories.at(-1)!
    assert.equal(memory.lines.length, budget * 4)
    assert.equal(memory.slots, budget)
    assert.deepEqual(memory.lines, engine.getStudentMemory(b).dialogueMemories.at(-1)!.lines)
  })
}

test('the opening and each reply count towards four utterances per tick, rounding up on either speaker', async t => {
  for (let length = 2; length <= 16; length++) {
    await t.test(length + ' spoken lines', async t => {
      const endingSpeaker = length % 2 ? a : b
      const { engine, requests } = await setup(t, { script: {
        rounds: length === 2 ? 1 : 8,
        turn: (id, turn) => id === endingSpeaker && turn === Math.ceil(length / 2) - 1
          ? { name: 'end_chat', args: { closingLine: closing } } : undefined,
      } })
      await engine.triggerEncounter(a, b)
      const duration = Math.ceil(length / 4)
      for (let i = 0; i < duration; i++) {
        const [chat] = engine.getSocialState().activeChats
        assert.equal(chat.lines.filter(l => l.tick === meetingTick + i).length, Math.min(4, length - 4 * i))
        assert.equal(current(engine, a).slots, i + 1)
        assert.equal(chat.lines.length, requests.length)
        await engine.stepTick()
      }
      assert.equal(engine.getSocialState().activeChats.length, 0)
      for (const id of pair) {
        const memory = engine.getStudentMemory(id).dialogueMemories.at(-1)!
        assert.equal(memory.slots, duration)
        assert.equal(memory.lines.length, length)
        if (length > 2) assert.match(memory.lines.at(-1)!, /我先去交作业啦，回头见/)
      }
    })
  }
})

test('a first conversation can ask a follow-up and use new introductions without revealing names in advance', async t => {
  const { engine, requests } = await setup(t, { unfamiliar: true, script: {
    openingLine: '同学，今天这边人好多。', greeting: '是啊，我叫陈子谦。',
    turn: (id, turn) => ({ name: 'reply_chat', args: { text: id === a
      ? turn === 1 ? '陈子谦，你学什么的？' : '平时会做些什么？'
      : turn === 1 ? '我学计算机科学。' : '有时候会打游戏。' } }),
  } })
  await engine.updatePersona(a, { initiative: 100 })
  await engine.updatePersona(b, { receptivity: 100 })
  await engine.triggerEncounter(a, b)
  assert.ok(!JSON.stringify(requests[0].messages).includes('陈子谦'))
  assert.equal(engine.social.activeChatsFor(1)[0].lines[2].text, '陈子谦，你学什么的？')
  await engine.stepTick()
  const [chat] = engine.social.activeChatsFor(1)
  assert.equal(chat.maxSlots, 2)
  assert.equal(chat.lines.length, 8)
  assert.ok(requests.every(r => !r.tools.includes('propose_appointment')))
  await engine.stepTick()
  assert.deepEqual(knownPeer(engine.memory, a, b), { count: 1, name: '陈子谦', major: '计算机科学' })
})

test('an invitation at line four awaits a real reply after restart and cannot be forged at the last line', async t => {
  for (const rounds of [2, 3]) {
    const { engine, options, requests } = await setup(t, { dir: stateDirectory(t), script: { rounds,
      turn: (id, turn) => id === b && turn === 1 ? { name: 'propose_appointment', args: proposal } : undefined,
    } })
    await engine.triggerEncounter(a, b)
    assert.equal(engine.social.visibleAppointments(1).length, 0)
    assert.equal(requests.length, 4)
    assert.equal(requests[3].tools.includes('propose_appointment'), rounds > 2)
    engine.dispose()
    const next = await CampusSimulationEngine.create(options)
    t.after(() => next.dispose())
    await next.stepTick()
    assert.equal(requests.filter(q => q.tools.includes('respond_appointment')).length, rounds > 2 ? 1 : 0)
    assert.equal(next.social.visibleAppointments(1).length, rounds > 2 ? 1 : 0)
    if (rounds > 2) {
      const [chat] = next.social.activeChatsFor(1)
      assert.equal(chat.lines[4].tick, meetingTick + 1)
      assert.equal(chat.lines[4].speakerId, a)
      assert.equal(chat.lines[4].text, agreement)
    }
  }
})

test('two students pause on the road and each resumes exactly the remaining journey', async t => {
  const { engine } = await setup(t, { venue: library, walkTo: dining, script: { rounds: 2 } })
  const totalSlots = engine.topology.slots_10min[library][dining]
  assert.ok(totalSlots > 1)
  await engine.stepTick()
  assert.ok(engine.snapshot().students.slice(0, 2).every(s => s.locale === 'outdoor_road_01'))
  await engine.triggerEncounter(a, b)
  for (const student of engine.students.slice(0, 2)) {
    assert.deepEqual(student.interruptedTrip, { fromLocale: library, targetLocale: dining, totalSlots,
      remainingSlots: totalSlots - 1, elapsedRatio: 1 - (totalSlots - 1) / totalSlots })
  }
  await engine.stepTick()
  for (const id of pair) {
    assert.equal(current(engine, id).eventId, 'resume_move')
    assert.equal(current(engine, id).slots, totalSlots - 1)
    assert.equal(current(engine, id).args.target_locale, dining)
  }
  await stepTo(engine, meetingTick + totalSlots + 1)
  assert.ok(engine.students.slice(0, 2).every(s => s.locale === dining && !s.interruptedTrip))
})

test('bound providers alternate, both remember every spoken line, and affinity waits until the dream', async t => {
  const { engine, requests } = await setup(t, { script: { rounds: 4 } })
  const before = engine.getRelationships()
  await engine.triggerEncounter(a, b)
  await stepTo(engine, meetingTick + 2)
  assert.deepEqual(requests.map(r => r.id), [a, b, a, b, a, b, a, b])
  for (const request of requests) assert.equal(request.url, 'http://' + request.id.replace('_', '-') + '.localhost/v1/chat/completions')
  const spoken = requests.map(r => String(r.call?.args.openingLine ?? r.call?.args.reply ?? r.call?.args.text))
  for (const id of pair) {
    const peer = id === a ? b : a
    const memory = engine.getStudentMemory(id).dialogueMemories.at(-1)!
    assert.deepEqual(memory.peerIds, [peer])
    assert.equal(memory.locale, plaza)
    assert.ok(memory.summary)
    assert.deepEqual(memory.lines.map((line, i) => line.includes(spoken[i])), spoken.map(() => true))
    const relationship = engine.getRelationships()[id][peer]
    assert.equal(relationship.familiarity, before[id][peer].familiarity + 2)
    assert.equal(relationship.affinity, before[id][peer].affinity)
  }
  await engine.runNightlyDreams()
  for (const id of pair) {
    const dream = requests.find(r => r.id === id && !r.tools.length)
    assert.ok(dream?.messages.some(m => m.content.includes(opening) && m.content.includes(greeting)))
    const peer = id === a ? b : a
    const relation = engine.getRelationships()[id][peer]
    assert.equal(relation.affinity, before[id][peer].affinity + 4)
    assert.equal(relation.familiarity, before[id][peer].familiarity + 2)
    assert.equal(relation.memo, '愿意和我分享笔记。')
    assert.equal(engine.memory.archivedDay(id, 1)?.dialogueMemories.filter(d => d.tick >= meetingTick).length, 1)
  }
})

test('face-to-face invitations reject the wrong locale, activity, duration, travel boundary, and midnight', async t => {
  const { engine } = await setup(t)
  const earliest = meetingTick + 4 + engine.topology.slots_10min[plaza][dining]
  const invalid = [
    { title: '错地点', locale: plaza }, { title: '未知活动', activityEventId: 'unknown_event' },
    { title: '单人活动', activityEventId: 'eat_at_canteen' }, { title: '错时长', durationSlots: 3 },
    { title: '还在路上', startTick: earliest - 1 }, { title: '少了提前量', startTick: earliest },
    { title: '超过午夜', startTick: 143 },
  ]
  for (const sample of invalid) {
    await t.test(sample.title, async t => {
      const { engine, requests } = await setup(t, { script: { turn: (id, round) =>
        id === a && round === 1 ? { name: 'propose_appointment', args: { ...proposal, ...sample } } : undefined } })
      await engine.triggerEncounter(a, b)
      await stepTo(engine, meetingTick + 4)
      assert.equal(engine.getSocialState().appointments.length, 0)
      assert.equal(requests.filter(r => r.tools.includes('respond_appointment')).length, 0)
      assert.ok(engine.students.every(s => !s.schedule.some(step => step.args.appointment_id)))
    })
  }
})

const tomorrow = { ...proposal, day: 2, pitch: '明天中午一起去食堂吃饭吗？' }

function futureScript(args: Record<string, unknown>, invitationResponse?: Script['invitationResponse']): Script {
  return { rounds: 2, invitationResponse, turn: (id, round) =>
    id === a && round === 1 ? { name: 'propose_appointment', args } : undefined }
}

test('a confirmed next-day plan survives recording and restart, then anchors both schedules only on its day', async t => {
  const { engine, requests, options, inputs } = await setup(t, { dir: stateDirectory(t), script: futureScript(tomorrow) })
  const { id } = await engine.startRecording()
  assert.equal((await engine.triggerEncounter(a, b)).status, 'started')
  const [appt] = engine.getSocialState().appointments
  assert.equal(appt.day, 2)
  assert.deepEqual(appt.acceptedIds, pair)
  assert.ok(requests.some(r => r.tools.includes('respond_appointment')
    && r.messages.some(m => m.content.includes('第 2 天 周二') && m.content.includes('12:00'))))
  assert.equal(engine.meta.appointments?.[0]?.day, 2)
  for (const student of pair) {
    assert.equal(engine.social.activeAppointmentsFor(student, 1).length, 0)
    assert.equal(engine.social.upcomingFor(student, 1)[0].id, appt.id)
    assert.ok(!engine.getStudentMemory(student).todaySchedule.some(step => step.args.appointment_id))
  }
  await engine.stepTick()
  await engine.stopRecording()
  const copy = engine.recordings.importRecording(engine.recordings.getCompact(id))
  assert.equal(engine.recordings.get(copy.id).frames.at(-1)?.appointments?.[0]?.day, 2)
  assert.match(engine.memory.dialogues(a).at(-1)!.summary, /第 2 天 周二 12:00/)
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  assert.equal(restored.social.upcomingFor(b, 1)[0].id, appt.id)
  await stepTo(restored, 143)
  assert.ok(inputs.some(i => i.day === 1 && buildPlanningPrompt(i).includes('未来（第 2 天 周二）')))
  await restored.stepTick()
  assert.equal(restored.meta.day, 2)
  for (const student of pair) {
    const anchors = restored.getStudentMemory(student).todaySchedule.filter(step => step.args.appointment_id === appt.id)
    assert.equal(anchors.length, 1)
    assert.equal(anchors[0].startTick, 72)
  }
  await stepTo(restored, 74)
  assert.equal(restored.getSocialState().appointments[0].status, 'completed')
})

test('cross-day invitations respect the date horizon, wake-up route, both timetables and existing commitments', async t => {
  const invalid = [
    { day: 0 }, { day: 9 }, { day: '2' }, { day: 2.5 }, { day: undefined },
    { startTick: 45 }, { startTick: 54 }, { startTick: 60 }, { startTick: 83 }, { startTick: 134 },
  ]
  for (const change of invalid) {
    const { engine, requests } = await setup(t, { script: futureScript({ ...tomorrow, ...change }) })
    await engine.triggerEncounter(a, b)
    assert.ok(!requests.some(r => r.tools.includes('respond_appointment')), JSON.stringify(change))
    assert.equal(engine.getSocialState().appointments.length, 0)
  }
  const first = await setup(t, { script: futureScript({ ...tomorrow, day: 8, pitch: '下周一中午一起去食堂吗？' }) })
  await first.engine.triggerEncounter(a, b)
  const [booked] = first.engine.getSocialState().appointments
  assert.equal(booked.day, 8)
  const { engine, requests } = await setup(t, { script: futureScript(tomorrow) })
  engine.social.saveAppointment({ ...booked, day: 2, participantIds: [b, 'student_03'], locale: library, startTick: 74 })
  await engine.triggerEncounter(a, b)
  assert.ok(!requests.some(r => r.tools.includes('respond_appointment')))
  assert.equal(engine.getSocialState().appointments.length, 1)
})

test('ordinary dialogue cannot promise an unregistered meeting, even in a farewell', async t => {
  const { engine } = await setup(t, { script: {
    openingLine: '周六三点图书馆见！', greeting: '那就说定了。',
    turn: id => id === a ? { name: 'reply_chat', args: { text: '周六下午三点？我想先找你试聊一轮。' } }
      : { name: 'end_chat', args: { closingLine: '好呀，不见不散。' } },
  } })
  await engine.triggerEncounter(a, b)
  const [chat] = engine.getSocialState().activeChats
  assert.doesNotMatch(chat.lines.map(l => l.text).join(''), /周六|说定了|不见不散/)
  assert.equal(chat.appointmentIds.length, 0)
  await engine.stepTick()
  assert.doesNotMatch(engine.memory.dialogues(a).at(-1)!.summary, /约好/)
})

test('a missing or contradictory answer cannot confirm a plan on behalf of the listener', async t => {
  const invalid = await setup(t, { script: { rounds: 2, turn: () => ({ name: 'invalid', args: {} }) } })
  await invalid.engine.triggerEncounter(a, b)
  assert.equal(invalid.engine.getSocialState().appointments.length, 0)
  assert.ok(!invalid.requests.some(r => r.tools.includes('respond_appointment')))
  for (const answer of ['error', { accept: true, reply: '抱歉，那天没空。' }, { accept: false, reply: '好，到时候见。' }, { reply: '好呀。' }] as const) {
    const { engine, requests } = await setup(t, { script: futureScript(tomorrow, answer) })
    await engine.triggerEncounter(a, b)
    assert.ok(requests.some(r => r.tools.includes('respond_appointment')))
    assert.equal(engine.getSocialState().appointments.length, 0)
    assert.doesNotMatch(engine.getSocialState().activeChats[0].lines.map(l => l.text).join(''), /到时候见|说好啦/)
  }
})

test('a legacy chat can finish without scores or a cached exchange, without inventing consent', async t => {
  const { engine, requests } = await setup(t, { script: { rounds: 4 } })
  await engine.triggerEncounter(a, b)
  const [chat] = engine.social.activeChatsFor(1)
  delete chat.scores
  delete chat.exchange
  engine.social.saveChat(chat)
  requests.length = 0
  await stepTo(engine, meetingTick + 2)
  assert.equal(engine.social.activeChatsFor(1).length, 0)
  assert.ok(requests.some(r => r.tools.includes('reply_chat')))
  assert.ok(!requests.some(r => r.tools.includes('propose_appointment')))
  assert.equal(engine.social.visibleAppointments(1).length, 0)
  assert.ok(engine.memory.dialogues(a).at(-1)?.lines.length)
})

test('a live-registered activity appears in prompts, lands in two schedules, persists and completes in adjacent seats', async t => {
  const custom = 'pair_sketch_lunch'
  campusEventRegistry.register({ id: custom, name: '一起速写午餐', category: 'social', status: 'ready',
    scope: { kind: 'locales', locales: [dining], minParticipants: 2, maxParticipants: 2, props: ['dining_table'] },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 4 }, interruptible: true,
    description: '一起给食堂午餐画速写。', visual: { verb: '写作', propAnchor: 'dining_table', visualNotes: '在相邻桌上写写画画。' } })
  const dir = stateDirectory(t)
  const invite = { ...proposal, activityEventId: custom, durationSlots: 3 }
  const { engine, requests, inputs, options } = await setup(t, { dir, script: { rounds: 4, turn: (id, round) => {
    // B invites A; trying a second invitation at the same time must preserve the first.
    if ((id === b && round === 1) || (id === a && round === 3)) return { name: 'propose_appointment', args: invite }
  } } })
  const start = await handleCampusRequest(engine, new Request('http://localhost/api/social/encounter', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initiatorId: a, responderId: b }),
  }))
  assert.equal(start.status, 200)
  assert.equal((await start.json()).ok, true)
  const api = await handleCampusRequest(engine, new Request('http://localhost/api/social'))
  assert.equal(api.status, 200)
  const summary = await api.json()
  assert.ok(summary.pairActivities.some((event: { id: string }) => event.id === custom))
  assert.equal(summary.activeChats.length, 1)
  assert.ok(requests.some(r => r.tools.includes('propose_appointment') && r.messages.some(m => m.content.includes(custom))))
  assert.equal(summary.activeChats[0].lines.length, 4)
  assert.equal(summary.activeChats[0].lines[3].text, pitch)
  assert.equal(summary.appointments.length, 0)
  assert.ok(!requests.some(r => r.tools.includes('respond_appointment')))
  await engine.stepTick()
  assert.deepEqual(requests.filter(r => r.tools.includes('respond_appointment')).map(r => r.id), [a])
  assert.equal(engine.getSocialState().activeChats[0].lines[4].tick, meetingTick + 1)
  const [appt] = engine.getSocialState().appointments
  assert.equal(appt.activityEventId, custom)
  assert.equal(appt.title, invite.title)
  assert.equal(appt.hostId, b)
  assert.equal(appt.maxParticipants, 2)
  assert.equal(appt.graceSlots, 1)
  assert.equal(appt.status, 'accepted')
  assert.deepEqual([...appt.participantIds].sort(), pair)
  for (const id of pair) {
    const step = engine.getStudentMemory(id).todaySchedule.find(s => s.args.appointment_id === appt.id)
    assert.deepEqual(step?.args, { appointment_id: appt.id, partner_id: id === a ? b : a, slots: 3 })
    assert.equal(step.note, invite.title)
    assert.equal(step.startTick, invite.startTick)
    assert.equal(step.status, 'planned')
  }
  const persisted = JSON.parse(readFileSync(join(dir, 'social.json'), 'utf8'))
  assert.equal(persisted.appointments[0].id, appt.id)
  await stepTo(engine, meetingTick + 2)
  assert.equal(engine.getSocialState().appointments.length, 1)
  assert.equal(requests.filter(r => r.tools.includes('respond_appointment')).length, 1)
  for (const id of pair) {
    const memory = engine.getStudentMemory(id).dialogueMemories.at(-1)!
    assert.ok(memory.lines.some(line => line.includes(pitch)))
    assert.ok(memory.lines.some(line => line.includes(agreement)))
  }
  // Restore through the normal server initialization path with the accepted anchor still ahead.
  const resumed = await CampusSimulationEngine.create(options)
  t.after(() => resumed.dispose())
  const before = resumed.getRelationships()
  await stepTo(resumed, invite.startTick)
  assert.equal(resumed.getSocialState().appointments[0].status, 'active')
  assert.ok(inputs.some(input => {
    const prompt = buildPlanningPrompt(input)
    return prompt.includes('已约好的双人约定') && prompt.includes(invite.title)
  }))
  assert.ok(resumed.students.slice(0, 2).every(s => s.appointmentId === appt.id && current(resumed, s.id).eventId === custom))
  const seats = resumed.routes.locales.get(dining)!.props.filter(prop => prop.id.includes('dining_table'))
  const chosen = resumed.students.slice(0, 2).map(s => seats.find(seat => seat.id === s.seatPropId)!.position!)
  const distance = (p: number[], q: number[]) => Math.hypot(p[0] - q[0], p[1] - q[1])
  const minimum = Math.min(...seats.flatMap((left, i) => seats.slice(i + 1).map(right => distance(left.position!, right.position!))))
  assert.ok(Math.abs(distance(chosen[0], chosen[1]) - minimum) < 1e-6)
  await stepTo(resumed, invite.startTick + invite.durationSlots)
  assert.equal(resumed.getSocialState().appointments[0].status, 'completed')
  for (const id of pair) {
    const peer = id === a ? b : a
    assert.equal(resumed.getRelationships()[id][peer].familiarity, before[id][peer].familiarity + 3)
    const done = resumed.getStudentMemory(id).environmentMemories.find(m => m.details.appointmentId === appt.id)
    assert.equal(done?.details.status, 'completed')
    assert.equal(done?.details.plannedTitle, invite.title)
    assert.match(done!.summary, /见面赴约/)
    assert.ok(!done!.summary.includes(invite.title))
  }
})

test('a noon promise leaves room for morning class and records one real serving for each diner', async t => {
  const { engine } = await setup(t, { script: { rounds: 2, turn: turnToInvite } })
  await engine.triggerEncounter(a, b)
  await engine.stepTick()
  const [appointment] = engine.getSocialState().appointments
  for (const id of pair) {
    assert.equal(current(engine, id).approachForAppointmentId, undefined)
    assert.equal(engine.students.find(s => s.id === id)!.destination, classroom)
  }
  await stepTo(engine, appointment.startTick + appointment.durationSlots)
  assert.equal(engine.getSocialState().appointments[0].status, 'completed')
  for (const id of pair) {
    const events = engine.getStudentMemory(id).environmentMemories
    assert.ok(events.some(e => e.eventId === 'attend_class'))
    const servings = events.filter(e => e.eventId === 'eat_at_canteen' || e.eventId === 'dine_together')
    assert.equal(servings.length, 1)
    const { appointmentId, dish, meal, status } = servings[0].details
    assert.equal(appointmentId, appointment.id)
    assert.equal(status, 'completed')
    assert.equal(meal, 'lunch')
    assert.ok(engine.getWorldState().dailyMenu.lunch.includes(String(dish)))
    const s = engine.students.find(s => s.id === id)!
    assert.ok(s.knownFacts?.some(f => f.kind === 'dish' && f.status === 'direct' && f.title === dish))
    assert.equal(planFallbackSegment({ student: s, currTick: engine.meta.tickInDay, currLocale: dining,
      topology: engine.topology, day: 1, weather: 'clear' }, [], [], events).some(p => p.eventId === 'eat_at_canteen'), false)
  }
})

// The library-to-canteen walk spans a whole tick boundary, and leaves only
// a short wait, so students start the approach right after chatting.
const turnToInviteSoon = (id: string, turn: number) => id === a && turn === 1
  ? { name: 'propose_appointment', args: { ...proposal, startTick: 63 } } : undefined
const approachFixture = { venue: library, script: { rounds: 2, turn: turnToInviteSoon } }

test('cancelling an accepted future step removes the lock and records the reason on both sides', async t => {
  const { engine } = await setup(t, approachFixture)
  await engine.triggerEncounter(a, b)
  await engine.stepTick()
  const [appt] = engine.getSocialState().appointments
  assert.ok(appt)
  for (const id of pair) {
    assert.equal(current(engine, id).eventId, 'move_to')
    assert.equal(current(engine, id).approachForAppointmentId, appt.id)
    assert.equal(engine.students.find(s => s.id === id)!.destination, dining)
  }
  const reason = '老师临时约我讨论草图。'
  const result = await engine.applyScheduleTool(b, 'cancel_schedule_step', { startTick: appt.startTick, reason })
  assert.equal(result.ok, true, result.message)
  assert.equal(engine.getSocialState().appointments[0].status, 'cancelled')
  assert.equal(engine.getSocialState().appointments[0].cancelReason, reason)
  for (const student of engine.students.slice(0, 2)) {
    assert.ok(!student.schedule.some(step => step.args.appointment_id === appt.id))
    assert.ok(!student.schedule.some(step => step.approachForAppointmentId === appt.id))
    assert.equal(student.locale, approachFixture.venue)
    assert.equal(student.destination, undefined)
    assert.equal(current(engine, student.id).eventId, 'idle')
    const memory = engine.getStudentMemory(student.id)
    assert.ok(!memory.todaySchedule.some(step => step.status === 'planned' && step.args.appointment_id === appt.id))
    assert.ok(memory.environmentMemories.some(m => m.summary.includes(reason)))
  }
  await stepTo(engine, appt.startTick + appt.durationSlots)
  assert.equal(engine.getSocialState().appointments[0].status, 'cancelled')
})

test('cancelling after departure preserves the real journey and a separately planned meal, and releases waiting', async t => {
  const { engine } = await setup(t, approachFixture)
  await engine.triggerEncounter(a, b)
  await stepTo(engine, meetingTick + 2)
  const [appointment] = engine.getSocialState().appointments
  const walk = current(engine, a)
  assert.equal(walk.approachForAppointmentId, appointment.id)
  assert.ok(walk.startTick < engine.meta.tickInDay && engine.meta.tickInDay < walk.endTick)
  // One student now has a reason of their own to eat lunch after arriving.
  const meal = { startTick: walk.endTick, endTick: walk.endTick + 2, slots: 2, locale: dining,
    eventId: 'eat_at_canteen', args: {}, note: '我得先吃点东西。' }
  assert.equal((await engine.applyScheduleTool(a, 'modify_schedule_step',
    { startTick: walk.endTick, step: meal, reason: '到食堂先吃午饭。' })).ok, true)
  const positions = engine.snapshot().students.slice(0, 2).map(s => s.position)
  assert.equal((await engine.applyScheduleTool(b, 'cancel_schedule_step',
    { startTick: appointment.startTick, reason: '今天先不约了。' })).ok, true)
  assert.deepEqual(engine.snapshot().students.slice(0, 2).map(s => s.position), positions)
  for (const id of pair) {
    assert.equal(current(engine, id).eventId, 'move_to')
    assert.equal(current(engine, id).approachForAppointmentId, undefined)
    assert.ok(!engine.students.find(s => s.id === id)!.schedule.some(step => step.approachForAppointmentId === appointment.id))
  }
  await stepTo(engine, meal.startTick)
  const order = current(engine, a)
  const served_dish = order.args.served_dish
  assert.ok(engine.getWorldState().dailyMenu.breakfast.includes(String(served_dish)))
  assert.deepEqual(order, { ...meal, args: { served_dish } })
  assert.equal(current(engine, b).eventId, 'idle')
})

test('cancellation releases students already waiting nearby or resuming an approach from their door', async t => {
  for (const phase of ['waiting', 'resuming'] as const) {
    await t.test(phase, async t => {
      const { engine } = await setup(t, approachFixture)
      await engine.triggerEncounter(a, b)
      await engine.stepTick()
      const [appointment] = engine.getSocialState().appointments
      if (phase === 'waiting') {
        await stepTo(engine, current(engine, a).endTick)
        assert.equal(current(engine, a).eventId, 'idle')
        assert.equal(current(engine, a).approachForAppointmentId, appointment.id)
      } else {
        await engine.interruptAgent(a)
        assert.equal(current(engine, a).eventId, 'resume_move')
        assert.equal(engine.students[0].interruptedTrip?.elapsedRatio, 0)
      }
      const blocked = await engine.triggerEncounter(a)
      assert.equal(blocked.status, 'unavailable')
      assert.match(blocked.message, /赴约/)
      assert.equal((await engine.applyScheduleTool(b, 'cancel_schedule_step',
        { startTick: appointment.startTick, reason: '临时得改个安排。' })).ok, true)
      for (const student of engine.students.slice(0, 2)) {
        assert.equal(student.interruptedTrip, undefined)
        assert.equal(student.destination, undefined)
        assert.equal(current(engine, student.id).startTick, engine.meta.tickInDay)
        assert.equal(current(engine, student.id).approachForAppointmentId, undefined)
        assert.equal(student.locale, phase === 'waiting' ? dining : approachFixture.venue)
      }
    })
  }
})

test('cancelling from either concurrent planning draft cannot restore the partner’s obsolete approach', async t => {
  for (const cancelling of pair) {
    await t.test(cancelling, async t => {
      const { engine, options } = await setup(t, { script: { rounds: 2, turn: turnToInvite } })
      await engine.triggerEncounter(a, b)
      const [appointment] = engine.getSocialState().appointments
      const original = options.planner.planGap
      options.planner.planGap = async (input, execute) => {
        if (input.student.id === cancelling && input.currTick === meetingTick + 1) {
          assert.equal(execute('cancel_schedule_step', { startTick: appointment.startTick, reason: '下午要回去交作业。' }).ok, true)
        }
        return original(input, execute)
      }
      await engine.stepTick()
      assert.equal(engine.getSocialState().appointments[0].status, 'cancelled')
      for (const id of pair) {
        const s = engine.students.find(p => p.id === id)!
        assert.ok(!s.schedule.some(step => step.approachForAppointmentId === appointment.id || step.args.appointment_id === appointment.id))
        const action = current(engine, id)
        assert.ok(action.startTick <= engine.meta.tickInDay && engine.meta.tickInDay < action.endTick)
        assert.notEqual(s.destination, dining)
      }
      await engine.stepTick()
    })
  }
})

test('the attendee waits through the inclusive grace window; a no-show costs directional affinity once', async t => {
  const { engine, inputs } = await setup(t, { script: { rounds: 2, turn: turnToInvite } })
  await engine.triggerEncounter(a, b)
  const [appt] = engine.getSocialState().appointments
  await stepTo(engine, appt.startTick - 1)
  const [attendee, late] = engine.students
  assert.equal(attendee.locale, dining)
  // Fault injection: the second student is delayed at the plaza. Leave the accepted
  // appointment and its anchors untouched, so the actual scheduler settles the no-show.
  const node = engine.routes.nodes.get(engine.routes.locales.get(plaza)!.arrival_node)!
  late.locale = plaza
  late.position = [node.x, node.y]
  const before = engine.getRelationships()
  await stepTo(engine, appt.startTick)
  assert.equal(engine.getSocialState().appointments[0].status, 'accepted')
  assert.match(attendee.status + attendee.thought?.text, /等/)
  await engine.stepTick()
  assert.equal(engine.meta.tickInDay, appt.startTick + appt.graceSlots)
  assert.equal(engine.getSocialState().appointments[0].status, 'accepted')
  await engine.stepTick()
  const settled = engine.getSocialState().appointments[0]
  assert.equal(settled.status, 'missed')
  assert.deepEqual(settled.missedByIds, [b])
  assert.deepEqual(settled.attendeeIds, [a])
  assert.equal(engine.getRelationships()[a][b].affinity, before[a][b].affinity - 10)
  assert.equal(engine.getRelationships()[b][a].affinity, before[b][a].affinity)
  assert.ok(engine.getStudentMemory(a).environmentMemories.some(m => m.summary.includes(late.name) && /没来|放鸽子/.test(m.summary)))
  assert.ok(engine.getStudentMemory(b).environmentMemories.some(m => m.summary.includes(attendee.name) && m.summary.includes('错过')))
  assert.ok(!attendee.appointmentId)
  assert.ok(inputs.some(input => input.student.id === a && input.currTick === engine.meta.tickInDay))
  await engine.stepTick()
  assert.equal(engine.getRelationships()[a][b].affinity, before[a][b].affinity - 10)
})

test('late arrival starts the shared activity once per attendee and preserves its agreed end', async t => {
  const custom = 'pair_late_lunch'
  const starts: { id: string; tick: number }[] = []
  campusEventRegistry.register({ ...campusEventRegistry.get('dine_together')!, id: custom,
    handlers: { onStart: ctx => { starts.push({ id: ctx.agentId, tick: ctx.tick }) } } })
  const { engine } = await setup(t, { script: { rounds: 2, turn: (id, turn) =>
    id === a && turn === 1 ? { name: 'propose_appointment', args: { ...proposal, activityEventId: custom } } : undefined } })
  await engine.triggerEncounter(a, b)
  const [appt] = engine.getSocialState().appointments
  await stepTo(engine, appt.startTick - 1)
  const [attendee, late] = engine.students
  late.locale = plaza
  await engine.stepTick()
  assert.equal(engine.getSocialState().appointments[0].status, 'accepted')
  assert.equal(starts.length, 0)
  late.locale = dining
  await engine.stepTick()
  assert.equal(engine.meta.tickInDay, appt.startTick + 1)
  assert.equal(engine.getSocialState().appointments[0].status, 'active')
  assert.equal(attendee.appointmentId, appt.id)
  assert.equal(late.appointmentId, appt.id)
  const expected = pair.map(id => ({ id, tick: appt.startTick + 1 }))
  assert.deepEqual([...starts].sort((x, y) => x.id.localeCompare(y.id)), expected)
  await engine.stepTick()
  assert.equal(engine.getSocialState().appointments[0].status, 'completed')
  assert.equal(starts.length, 2)
})

test('a conversation at 23:50 spends its last slot before day one is archived', async t => {
  const { engine } = await setup(t, { stayUntilMidnight: true })
  await stepTo(engine, 143)
  assert.equal((await engine.triggerEncounter(a, b)).ok, true)
  const [chat] = engine.getSocialState().activeChats
  assert.equal(chat.maxSlots, 1)
  assert.equal(chat.maxRounds, 2)
  await engine.stepTick()
  assert.equal(engine.meta.day, 2)
  assert.equal(engine.meta.tickInDay, 0)
  assert.equal(engine.getSocialState().activeChats.length, 0)
  for (const id of pair) {
    const dialogue = engine.memory.archivedDay(id, 1)!.dialogueMemories.at(-1)!
    assert.ok(dialogue.lines.some(line => line.includes(opening)))
    assert.equal(engine.getStudentMemory(id).dialogueMemories.length, 0)
  }
})

test('live viewing receives successive spoken lines during a stationary chat slot', async t => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  const { engine } = await setup(t, { script: { rounds: 4 } })
  let animate: (() => void) | undefined
  t.mock.method(globalThis, 'setInterval', (callback: () => void) => {
    animate = callback
    return setTimeout(() => {}, 2000).unref()
  })
  const seen = new Set<string>()
  t.after(engine.subscribe(message => {
    if (message.type !== 'frame' && message.type !== 'snapshot') return
    for (const student of message.frame.students) {
      if (student.chatPartnerId && student.thought) seen.add(student.id + ':' + student.thought.text)
    }
  }))
  await engine.triggerEncounter(a, b)
  const [{ lines }] = engine.getSocialState().activeChats
  await engine.play()
  assert.ok(animate)
  const start = now
  for (let frame = 0; frame < 40; frame++) {
    now = start + frame * 50
    animate()
  }
  await engine.pause()
  assert.equal(engine.meta.tickInDay, meetingTick)
  for (const line of lines.filter(line => line.round > 0)) {
    assert.ok(seen.has(line.speakerId + ':' + line.text), 'a live viewer missed ' + line.text)
  }
})

test('unconfigured students can complete a real conversation locally', async t => {
  const { engine, requests } = await setup(t, { offline: true })
  await engine.triggerEncounter(a, b)
  assert.equal(engine.getSocialState().activeChats.length, 1)
  for (let i = 0; i < 4 && engine.getSocialState().activeChats.length; i++) await engine.stepTick()
  assert.equal(requests.length, 0)
  assert.equal(engine.getSocialState().activeChats.length, 0)
  assert.ok(engine.getStudentMemory(a).dialogueMemories.at(-1)!.lines.length >= 3)
  assert.deepEqual(engine.getStudentMemory(a).dialogueMemories.at(-1)!.lines, engine.getStudentMemory(b).dialogueMemories.at(-1)!.lines)
})

test('walkers on distant outdoor roads cannot trigger a remote chat', async t => {
  const { engine, requests } = await setup(t, { venue: 'indoor_flower_cafe', walkTo: { [a]: 'home_01', [b]: 'home_02' } })
  await engine.stepTick()
  const [left, right] = engine.snapshot().students
  assert.equal(left.locale, 'outdoor_road_01')
  assert.equal(right.locale, left.locale)
  assert.ok(Math.hypot(left.position[0] - right.position[0], left.position[1] - right.position[1]) > 160)
  assert.equal((await engine.triggerEncounter(a, b)).ok, false)
  assert.equal(requests.length, 0)
  assert.equal(engine.getSocialState().activeChats.length, 0)
})

test('turning down an invitation records the spoken exchange without creating a future commitment', async t => {
  const { engine } = await setup(t, { script: { rounds: 2, turn: turnToInvite, declineInvitation: true } })
  await engine.triggerEncounter(a, b)
  await engine.stepTick()
  assert.equal(engine.getSocialState().appointments.length, 0)
  for (const id of pair) {
    const memory = engine.getStudentMemory(id)
    assert.ok(!memory.todaySchedule.some(s => s.args.appointment_id))
    assert.ok(memory.dialogueMemories.at(-1)!.lines.some(line => line.includes(pitch)))
    assert.ok(memory.dialogueMemories.at(-1)!.lines.some(line => line.includes('今天要交作业，下回再约吧。')))
  }
})

test('a recovered chat continues its next two rounds without replaying lines or daytime relationship gains', async t => {
  const { engine, options, requests } = await setup(t, { dir: stateDirectory(t), script: { rounds: 6 } })
  await engine.triggerEncounter(a, b)
  const before = engine.getSocialState().activeChats[0]
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  assert.deepEqual(restored.getSocialState().activeChats[0], before)
  assert.equal(requests.length, 4)
  await restored.stepTick()
  const next = restored.getSocialState().activeChats[0]
  assert.deepEqual(next.lines.slice(0, before.lines.length), before.lines)
  assert.deepEqual(next.lines.slice(before.lines.length).map(line => line.round), [3, 3, 4, 4])
  await stepTo(restored, meetingTick + 3)
  assert.equal(restored.getSocialState().activeChats.length, 0)
  assert.equal(restored.getStudentMemory(a).dialogueMemories.filter(d => d.tick >= meetingTick).length, 1)
  assert.equal(restored.getRelationships()[a][b].familiarity, engine.getRelationships()[a][b].familiarity + 2)
})

test('ordinary schedule planning cannot forge an appointment or directly run a custom two-person event', async t => {
  const custom = 'pair_plaza_drawing'
  campusEventRegistry.register({ id: custom, name: '广场互画速写', category: 'social', status: 'ready',
    scope: { kind: 'locales', locales: [plaza] }, timing: { kind: 'fixed', slots: 2 }, interruptible: true,
    description: '面对面互相画速写。', visual: { verb: '写作', visualNotes: '两人相互观察写生。' } })
  const { engine } = await setup(t)
  const student = engine.students[0]
  const ctx = { currTick: meetingTick, day: 1, currLocale: plaza, student, topology: engine.topology, weather: engine.weather }
  for (const args of [{}, { appointment_id: 'invented', partner_id: b }]) {
    const result = validateSparseSchedule({ ...ctx, schedule: [{ startTick: meetingTick, endTick: meetingTick + 2,
      slots: 2, locale: plaza, eventId: custom, args }] })
    assert.equal(result.ok, false)
    assert.match(result.issues[0].message, /当面|约定|邀请/)
  }
  assert.equal(engine.getSocialState().appointments.length, 0)
})

test('a single-slot custom activity honors its full grace window at the scheduled end', async t => {
  const custom = 'pair_quick_lunch'
  campusEventRegistry.register({ id: custom, name: '课间一起吃点心', category: 'social', status: 'ready',
    scope: { kind: 'locales', locales: [dining], minParticipants: 2, maxParticipants: 2 }, timing: { kind: 'fixed', slots: 1 },
    interruptible: true, description: '课间一起去食堂吃点心。', visual: { verb: '吃饭', visualNotes: '同学们分享点心。' } })
  const brief = { ...proposal, activityEventId: custom, durationSlots: 1 }
  for (const arrives of [true, false]) {
    await t.test(arrives ? 'partner arrives on the last grace tick' : 'partner misses the full grace window', async t => {
      const { engine } = await setup(t, { script: { rounds: 2, turn: (id, turn) =>
        id === a && turn === 1 ? { name: 'propose_appointment', args: brief } : undefined } })
      await engine.triggerEncounter(a, b)
      await stepTo(engine, brief.startTick - 1)
      const late = engine.students[1]
      late.locale = plaza
      await engine.stepTick()
      assert.equal(engine.getSocialState().appointments[0].status, 'accepted')
      if (arrives) late.locale = dining
      await engine.stepTick()
      const [appointment] = engine.getSocialState().appointments
      assert.equal(appointment.status, arrives ? 'completed' : 'accepted')
      if (arrives) assert.deepEqual([...appointment.attendeeIds].sort(), pair)
      else {
        const attendee = engine.snapshot().students[0]
        assert.equal(attendee.appointmentId, appointment.id)
        assert.equal(current(engine, attendee.id).args.appointment_id, appointment.id)
        assert.equal(attendee.destination, undefined)
        assert.ok(attendee.status.includes(late.name) && attendee.status.includes('等'))
        await engine.stepTick()
        assert.equal(engine.getSocialState().appointments[0].status, 'missed')
        assert.deepEqual(engine.getSocialState().appointments[0].missedByIds, [b])
      }
    })
  }
})

test('restoring a changed activity duration releases both participants from their old reservation', async t => {
  for (const phase of ['accepted', 'active'] as const) {
    await t.test(phase, async t => {
      const custom = 'pair_revised_lunch_' + phase
      const event = { ...campusEventRegistry.get('dine_together')!, id: custom, timing: { kind: 'fixed' as const, slots: 2 } }
      campusEventRegistry.register(event)
      const { engine, options } = await setup(t, { dir: stateDirectory(t), script: { rounds: 2, turn: (id, turn) =>
        id === a && turn === 1 ? { name: 'propose_appointment', args: { ...proposal, activityEventId: custom } } : undefined } })
      await engine.triggerEncounter(a, b)
      await stepTo(engine, phase === 'accepted' ? proposal.startTick - 1 : proposal.startTick)
      const [original] = engine.getSocialState().appointments
      assert.equal(original.status, phase)
      engine.dispose()

      // Simulate the next server build loading an edited custom catalog from disk.
      event.timing.slots = 3
      const restored = await CampusSimulationEngine.create(options)
      t.after(() => restored.dispose())
      const [cancelled] = restored.getSocialState().appointments
      assert.equal(cancelled.status, 'cancelled')
      assert.ok(cancelled.cancelReason)
      for (const student of restored.students.slice(0, 2)) {
        assert.equal(student.appointmentId, undefined)
        assert.ok(!student.schedule.some(s => s.args.appointment_id === original.id))
        const memory = restored.getStudentMemory(student.id)
        assert.ok(memory.environmentMemories.some(m => m.summary.includes(cancelled.cancelReason!)))
        assert.ok(!memory.todaySchedule.some(s => ['planned', 'active'].includes(s.status) && s.args.appointment_id === original.id))
      }
      await stepTo(restored, proposal.startTick + 3)
      assert.equal(restored.meta.barrierStatus, 'ready')
      assert.equal(restored.getSocialState().appointments[0].status, 'cancelled')
    })
  }
})
