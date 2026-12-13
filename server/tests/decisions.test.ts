import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compactRecording, inflateRecording } from '../../src/shared/recordingCodec'
import { KERNEL_VERSION, type StudentKernelSnapshot } from '../../src/shared/simContracts'
import { handleCampusRequest } from '../index'
import { defaultPersonas } from '../../src/shared/students'
import { knownPeer, logDecision, personalView, selectMemories } from '../decisions'
import { CampusSimulationEngine } from '../engine'
import { PersonaStore } from '../personas'

const [a, b, c] = defaultPersonas
const local = { sparse: true, startTick: 0, stateDir: null, recordingsDir: null, env: {}, rng: () => 1 }
const library = 'indoor_library'

test('social preferences have individual defaults, including after a reset with saved edits', () => {
  const store = new PersonaStore(null)
  assert.deepEqual(store.all().map(s => [s.initiative, s.receptivity]),
    [[30, 60], [25, 55], [55, 80], [85, 85], [35, 65], [70, 80]])
  store.update(a.id, { initiative: 0, receptivity: 100 })
  for (const value of [-1, 101, 0.1, '40', null]) assert.throws(() => store.update(a.id, { initiative: value }))
  assert.equal(store.get(a.id).initiative, 0)
  assert.equal(store.get(a.id).receptivity, 100)
  store.reset()
  assert.deepEqual(store.get(a.id), a)
})

test('recall prioritizes this partner, place and goals, and separates an introduction from the narrator label', async t => {
  const engine = await CampusSimulationEngine.create(local)
  t.after(() => engine.dispose())
  const s = engine.students[0], memory = engine.memory
  const shared = { day: 1, locale: library, tick: 10, peerIds: [b.id],
    summary: '在窗边和' + b.name + '聊座位', lines: [b.name + '：嗯。'] }
  memory.recordDialogue(a.id, shared)
  memory.recordDialogue(a.id, { ...shared, peerIds: [c.id], summary: '第三人的私聊' })
  for (let i = 0; i < 10; i++) memory.recordEnvironment(a.id,
    { day: 1, tick: 20 + i, locale: library, eventId: 'idle', summary: '窗边看笔记' + (i % 5), details: {} })
  memory.archiveNight(a.id, { nightOfDay: 1, summary: '好像看见了一朵云', fuzzyHighlights: [],
    createdAt: '2026-01-01', unresolvedWishes: [] }, true)
  s.knownFacts = [{ kind: 'dish', title: '昨日菜品', content: '', id: 'dish:1', status: 'direct',
    locale: library, day: 1, sourceDay: 1, tick: 0, sourceId: 'meal', hops: 0 }]
  const chat = selectMemories(memory, s, 2, library, b.id)
  assert.match(chat[0], /窗边和那位同学聊座位/)
  assert.ok(chat.some(x => x.includes(s.goals![0].title)))
  assert.equal(chat.length, 6)
  assert.equal(new Set(chat).size, chat.length)
  assert.doesNotMatch(chat.join(''), /陈子谦|第三人|昨日菜品|云/)
  const plan = selectMemories(memory, s, 2, library)
  assert.equal(plan.length, 6)
  assert.match(plan.at(-1)!, /梦境印象.*不能当成事实.*云/)
  assert.deepEqual(knownPeer(memory, a.id, b.id), { count: 1 })
  memory.recordDialogue(a.id, { ...shared, day: 2, lines: ['我叫' + b.name],
    introductions: [{ studentId: b.id, name: b.name }] })
  const peer = personalView(memory, a.id).relationships(engine.relationships.getRelationships(a.id))[b.id]
  assert.equal(peer.targetName, b.name)
  assert.ok(!peer.memo.includes(b.major))
  assert.equal(knownPeer(memory, a.id, b.id).count, 2)
})

test('failed model planning records a safe fallback and cannot see unlearned campus facts', async t => {
  const key = 'fixture-secret-831004'
  const requests: string[] = []
  const engine = await CampusSimulationEngine.create({ ...local, startTick: 48,
    env: { LLM_API_KEY: key, LLM_BASE_URL: 'https://localhost.test/v1', LLM_MODEL: 'mock' },
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)).messages.at(-1).content)
      return Response.json({ error: { message: 'private-provider-error ' + key } }, { status: 503 })
    } })
  t.after(() => engine.dispose())
  assert.ok(requests.length)
  const response = await handleCampusRequest(engine, new Request('http://localhost/api/llm/stats'))
  assert.equal(response.status, 200)
  const rows = await response.json()
  assert.deepEqual(rows, engine.getLlmStats())
  assert.equal(rows.length, engine.students.length)
  assert.equal(rows[0].purpose, 'plan')
  assert.ok(rows[0].failed > 0)
  assert.doesNotMatch(JSON.stringify(rows), /localhost|fixture-secret|messages|private-provider|token|key/i)
  const world = engine.getWorldState()
  for (const text of [b.name, b.major, world.timetable[0].topic, world.libraryBooks[0],
    world.dailyMenu.breakfast[0], world.bulletinBoards.plaza_bulletin_board[0].title]) {
    assert.ok(text && !requests[0].includes(text), text)
  }
  const s = engine.students[0]
  assert.ok(s.decisionLog?.some(e => e.kind === 'plan' && e.source === 'fallback' && e.fallback))
  logDecision(s, { day: 1, tick: 48, source: 'manual', kind: 'plan', title: '检查', reason: key,
    memories: ['Bearer arbitrary-token'], result: 'api_key=credential1234' })
  const log = JSON.stringify(s.decisionLog)
  assert.doesNotMatch(log, /private-provider-error|fixture-secret|arbitrary-token|credential1234|你的身份与性格/)
  assert.match(log, /已隐藏/)
})

function removeNewFields(student: StudentKernelSnapshot) {
  delete student.activityOptions
  delete student.perceptions
  delete student.goals
  delete student.decisionLog
  delete student.knownFacts
  if (student.persona) {
    delete student.persona.observation
    delete student.persona.initiative
    delete student.persona.receptivity
  }
}

test('replay stores personal decisions as sparse changes, accepts legacy V1/V2 and rejects invalid new fields', async t => {
  const engine = await CampusSimulationEngine.create({ ...local, startTick: 45 })
  t.after(() => engine.dispose())
  const { id } = await engine.startRecording()
  for (let i = 0; i < 20; i++) await engine.stepTick()
  await engine.stopRecording()
  const compact = engine.recordings.getCompact(id)
  const health = await (await handleCampusRequest(engine, new Request('http://localhost/health'))).json()
  assert.equal(health.kernelVersion, KERNEL_VERSION)
  assert.equal(compact.kernelVersion, KERNEL_VERSION)
  assert.equal(engine.recordings.importRecording(compact).kernelVersion, KERNEL_VERSION)
  assert.ok(compact.frames.some(f => f.students.some(s => s.decisionLog && '$set' in s.decisionLog)))
  const recording = inflateRecording(compact)
  const first = recording.frames[0].students[0], last = recording.frames.at(-1)!.students[0]
  assert.ok(last.knownFacts!.length > first.knownFacts!.length)
  assert.ok(last.decisionLog!.length > first.decisionLog!.length)
  assert.deepEqual(inflateRecording(compactRecording(recording)), recording)
  const invalid = structuredClone(recording)
  invalid.frames.at(-1)!.students[0].knownFacts![0].hops = 3
  assert.throws(() => engine.recordings.importRecording(invalid))
  for (const frame of recording.frames) {
    delete frame.activities
    frame.students.forEach(removeNewFields)
  }
  delete recording.kernelVersion
  for (const legacy of [recording, compactRecording(recording)]) {
    const reimported = engine.recordings.get(engine.recordings.importRecording(legacy).id)
    assert.equal(reimported.kernelVersion, undefined)
    assert.deepEqual(reimported.frames, recording.frames)
  }
})

test('legacy clock restores witnessed facts and chat stage, resets daily logs and preserves edited tendencies', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'campus-migrate-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const options = { ...local, stateDir, startTick: 45 }
  const engine = await CampusSimulationEngine.create(options)
  await engine.updatePersona(a.id, { initiative: 0 })
  await engine.recordDialogue(a.id, { day: 1, locale: library, tick: 45, peerIds: [b.id],
    summary: '聊到座位', lines: [b.name + '：你坐吧。'] })
  for (let i = 0; i < 20; i++) await engine.stepTick()
  const original = engine.students[0].knownFacts
  const optionsBeforeRestart = engine.students[0].activityOptions?.map(o => o.id)
  assert.ok(original?.length)
  engine.dispose()
  const file = join(stateDir, 'clock.json')
  const clock = JSON.parse(readFileSync(file, 'utf8'))
  delete clock.environment
  clock.students.forEach(removeNewFields)
  writeFileSync(file, JSON.stringify(clock))
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  const s = restored.students[0]
  assert.deepEqual(s.knownFacts, original)
  assert.equal(s.persona?.initiative, 0)
  assert.equal(s.persona?.observation, a.observation)
  assert.deepEqual(s.perceptions, [])
  assert.deepEqual(s.activityOptions?.map(o => o.id), optionsBeforeRestart)
  assert.deepEqual(knownPeer(restored.memory, a.id, b.id), { count: 1 })
  assert.equal(s.goals?.length, 1)
  await restored.startRecording()
  while (restored.meta.day === 1) await restored.stepTick()
  const recording = restored.recordings.get((await restored.stopRecording()).id)
  assert.ok(recording.frames.some(f => f.day === 1 && f.students[0].decisionLog?.length))
  assert.equal(s.goals?.[0].day, 2)
  assert.ok(s.decisionLog?.length && s.decisionLog.every(d => d.day === 2))
  await restored.resetWorld()
  const fresh = restored.students[0]
  assert.equal(fresh.persona?.initiative, 0)
  assert.deepEqual([fresh.knownFacts, fresh.goals, fresh.decisionLog], [[], [], []])
  assert.equal(knownPeer(restored.memory, a.id, b.id).count, 0)
})
