import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { hobbyActions, hobbyByDorm, hobbyNames, hobbySlots } from '../../src/shared/hobbies'
import { CampusSimulationEngine } from '../engine'
import { disclosedHobbies, knownHobbies, latestSharedHobby } from '../hobbyChat'
import type { SparsePlannerPort } from '../llm/planner'
import { ScheduleCursor } from '../validator'

async function advance(engine: CampusSimulationEngine, day: number, tick: number) {
  while (engine.meta.day < day || engine.meta.day === day && engine.meta.tickInDay < tick) await engine.stepTick()
}

const proposal = { activityEventId: 'hobby_together', locale: 'home_01', title: '一起画画',
  day: 2, startTick: 74, durationSlots: hobbySlots.drawing, pitch: '明天中午来我寝室画画吗？' }
interface Options {
  host?: string
  tick?: number
  first?: boolean
  model?: { proposal?: Record<string, unknown>; refuse?: boolean; unrelated?: boolean }
}

async function friends(t: TestContext, { host = 'student_01', tick = 94, first, model }: Options = {}) {
  const guest = host === 'student_02' ? 'student_01' : 'student_02'
  const pair = [host, guest]
  const planner: SparsePlannerPort = {
    async planWakeUp(input, execute) {
      if (input.day > 1 || !pair.includes(input.student.id)) return { attempts: 1, errors: [] }
      const cursor = new ScheduleCursor(input)
      cursor.moveTo('outdoor_plaza_01')
      cursor.fillUntil(tick + 3, '在广场上歇一会儿。')
      const result = execute('plan_schedule_segment', { steps: cursor.steps })
      return { attempts: 1, errors: result.ok ? [] : [result.message] }
    },
    async planGap() { return { attempts: 1, errors: [] } },
  }
  const requests: { model: string; tools: string[]; prompt: string }[] = []
  const fetchImpl: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body))
    const tools = body.tools?.map((tool: { function: { name: string } }) => tool.function.name) ?? []
    requests.push({ model: body.model, tools, prompt: JSON.stringify(body.messages) })
    const choice = tools.includes('start_chat') ? { name: 'start_chat', arguments: { maxRounds: 2,
      openingLine: model?.unrelated ? '今天太阳挺好的。' : '我喜欢画画，平时会画些速写。' } }
      : tools.includes('accept_chat') ? { name: 'accept_chat', arguments: { reply: '嗯，挺好的。' } }
      : tools.includes('respond_appointment') ? { name: 'respond_appointment', arguments: {
        accept: !model?.refuse, reply: model?.refuse ? '不去了，我没空。' : '好啊，我想试试。' } }
      : body.model === host ? { name: 'propose_appointment', arguments: { ...proposal, ...model?.proposal } }
      : { name: 'end_chat', arguments: { closingLine: '回头见。' } }
    return Response.json({ choices: [{ message: { content: JSON.stringify(choice) } }] })
  }
  const engine = await CampusSimulationEngine.create({ planner, startTick: tick - 6, stateDir: null, env: {}, rng: () => 1, fetchImpl })
  t.after(() => engine.dispose())
  const a = engine.students.find(s => s.id === host)!, b = engine.students.find(s => s.id === guest)!
  const hobby = hobbyByDorm[a.dorm]
  for (const [s, peer] of [[a, b], [b, a]]) {
    await engine.updatePersona(s.id, { initiative: 100, receptivity: 100, hobbies: s === a ? [hobbyNames[hobby]] : ['游戏', '私人收藏'] })
    if (!first) {
      const row = engine.memory.recordDialogue(s.id, { day: 1, tick: 32, locale: 'indoor_teaching_building',
        peerIds: [peer.id], topic: '借笔', summary: '借过笔。', lines: ['能借支笔吗？', '给。'] })
      engine.relationships.updateRelationship(s.id, peer.id, { day: 1, familiarity: 80 }, 'social', row.id)
    }
  }
  if (model) await engine.updateLlmConfig({ providers: pair.map(id =>
    ({ id, name: id, model: id, baseUrl: 'http://localhost/v1' })), studentProviders: { [host]: host, [guest]: guest } })
  await advance(engine, 1, tick)
  assert.equal((await engine.triggerEncounter(host, guest)).status, 'started')
  return { engine, a, b, requests, hobby }
}

for (const [host, tick] of [['student_01', 94], ['student_02', 96], ['student_05', 96], ['student_04', 94]] as const) {
  test('local hobby conversation, consent, both journeys and completion at ' + host, async t => {
    const { engine, a, b, hobby } = await friends(t, { host, tick })
    // The first four lines discuss the hobby. The next tick contains the proposal and reply.
    assert.equal(engine.getSocialState().activeChats[0].lines.length, 4)
    assert.equal(engine.getSocialState().appointments.length, 0)
    await engine.stepTick()
    const [promise] = engine.getSocialState().appointments
    assert.equal(promise?.activityEventId, 'hobby_together')
    assert.equal(promise.locale, a.dorm)
    assert.equal(promise.day, 1)
    assert.equal(promise.durationSlots, hobbySlots[hobby])
    for (const s of [a, b]) {
      const step = s.schedule.find(e => e.args.appointment_id === promise.id)!
      assert.equal(step?.args.hobby, hobby)
      assert.equal(step.slots, promise.durationSlots)
    }
    await advance(engine, 1, promise.startTick)
    assert.deepEqual(knownHobbies(engine.memory.dialogues(b.id), a.id), [hobbyNames[hobby]])
    assert.equal(engine.social.appointment(promise.id)?.status, 'active')
    assert.equal(latestSharedHobby(engine.memory.experiences(a.id), b.id), undefined)
    assert.ok([a, b].every(s => s.locale === a.dorm && s.verb === hobbyActions[hobby]))
    await advance(engine, 1, promise.startTick + promise.durationSlots)
    assert.equal(engine.social.appointment(promise.id)?.status, 'completed')
    assert.deepEqual(latestSharedHobby(engine.memory.experiences(a.id), b.id), { hobby, day: 1 })
    assert.equal(latestSharedHobby(engine.memory.experiences(a.id), 'student_06'), undefined)
    for (const s of [a, b]) assert.ok(engine.memory.experiences(s.id).some(e =>
      e.details.appointmentId === promise.id && e.details.hobby === hobby && e.details.status === 'completed'))
    await advance(engine, 1, 138)
    assert.notEqual(b.locale, a.dorm)
  })
}

test('late local invitation finds a gap tomorrow and does not mistake a question or denial for a disclosure', async t => {
  const { engine, a } = await friends(t, { tick: 124 })
  await engine.stepTick()
  assert.deepEqual(disclosedHobbies(a, ['你喜欢画画吗？', '我不喜欢画画。', '我喜欢看他画画。', '我喜欢游戏。']), [])
  const [promise] = engine.getSocialState().appointments
  assert.equal(promise?.day, 2)
  assert.ok(promise.startTick < 126)
  await advance(engine, 2, promise.startTick + promise.durationSlots)
  assert.equal(engine.social.appointment(promise.id)?.status, 'completed')
})

test('model sees only disclosed interests and can invite into a gap in tomorrow’s actual timetable', async t => {
  const { engine, a, requests } = await friends(t, { model: {} })
  const hostMessages = requests.filter(r => r.model === a.id).map(r => r.prompt).join(' ')
  assert.doesNotMatch(hostMessages, /私人收藏|home_02/)
  assert.match(hostMessages, /hobby_together.*home_01/)
  const [promise] = engine.getSocialState().appointments
  assert.equal(promise?.day, 2)
  assert.equal(promise.startTick, proposal.startTick)
  assert.equal(promise.title, '一起画画')
})

test('a model can agree to a quiet evening drawing session before the 22:00 cutoff', async t => {
  const { engine } = await friends(t, { model: { proposal: { startTick: 126, pitch: '明晚九点一起画画吗？' } } })
  const [promise] = engine.getSocialState().appointments
  assert.equal(promise?.startTick, 126)
})

test('models cannot bypass topic, first meeting, consent, owner, duration, class or time limits', async t => {
  for (const sample of [{ first: true, model: {} }, { model: { unrelated: true } }, { model: { refuse: true } },
    ...[{ locale: 'home_02' }, { locale: 'home_03' }, { durationSlots: 2 }, { startTick: 62 },
      { startTick: 129 }, { hobby: 'gaming' }].map(proposal => ({ model: { proposal } }))]) {
    const { engine, requests } = await friends(t, sample)
    const consent = requests.filter(r => r.tools.includes('respond_appointment'))
    assert.equal(consent.length, 'refuse' in sample.model ? 1 : 0, JSON.stringify(sample))
    assert.equal(engine.getSocialState().appointments.length, 0)
  }
})
