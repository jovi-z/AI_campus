import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { CampusRoutes } from '../../src/campusRoutes'
import { ReplayCampusBridge } from '../../src/replayCampusBridge'
import type { CampusWorldFrame } from '../../src/shared/protocol'
import { compactRecording, inflateRecording } from '../../src/shared/recordingCodec'
import { TIMETABLE_VERSION } from '../../src/shared/timetable'
import type { CampusRecording, StoredCampusRecording } from '../../src/shared/recordingContracts'
import { BASE_MS_PER_TICK, type ServerToClientMsg } from '../../src/shared/simContracts'
import { defaultPersonas } from '../../src/shared/students'
import { CampusSimulationEngine, type EngineOptions } from '../engine'
import { handleCampusRequest, parseCommand } from '../index'
import type { SparsePlannerPort } from '../llm/planner'
import { ScheduleCursor } from '../validator'
import { familiarPair } from './socialFixture'

const plaza = 'outdoor_plaza_01'
const [a, b] = defaultPersonas.map(persona => persona.id)
const poster = '周六的校园写生会'
const key = 'test-credential-only-for-fixture-5831'
const config = { providers: [{ id: 'seminar', name: '研讨课', model: 'campus-small', apiKey: key,
  baseUrl: 'https://model.example.test/v1' }], studentProviders: { [a]: 'seminar' } }

function temporaryDirectories(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'campus-reset-replay-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return { stateDir: join(dir, 'state'), recordingsDir: join(dir, 'recordings') }
}

const planner: SparsePlannerPort = {
  async planWakeUp(input, execute) {
    const cursor = new ScheduleCursor(input)
    if ([a, b].includes(input.student.id)) {
      assert.ok(cursor.moveTo(plaza))
      if (input.student.id === a) assert.ok(cursor.append('post_campus_bulletin', { title: poster, content: '下午三点在广场集合。' }))
      cursor.fillUntil(62)
    } else cursor.append('sleep_in_dorm', { slots: 42 })
    const result = execute('plan_schedule_segment', { steps: cursor.steps })
    assert.ok(result.ok, result.message)
    return { attempts: 1, errors: [] }
  },
  async planGap() { return { attempts: 1, errors: [] } },
}

async function fixture(t: TestContext, options: EngineOptions = {}) {
  // This suite also covers the legacy manual start/stop API for embedded clients.
  const engine = await CampusSimulationEngine.create({ planner, rng: () => 1, env: {}, startTick: 48, automaticRecording: false,
    stateDir: null, recordingsDir: null, ...options })
  t.after(() => engine.dispose())
  return engine
}

async function meet(engine: CampusSimulationEngine) {
  while (engine.meta.tickInDay < 54) await engine.stepTick()
  assert.equal((await engine.triggerEncounter(a, b)).status, 'started')
  assert.ok(engine.getSocialState().appointments.some(entry => entry.status === 'accepted'))
}

function api(engine: CampusSimulationEngine, path: string, method = 'GET', body?: unknown) {
  return handleCampusRequest(engine, new Request('http://localhost' + path, { method,
    headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) }))
}

test('world reset replaces the persisted run, keeps model configuration and only resets personas on request', async t => {
  const dirs = temporaryDirectories(t)
  const engine = await fixture(t, dirs)
  await familiarPair(engine)
  await engine.updatePersona(a, { name: '云青', customNotes: '带着速写本' })
  await meet(engine)
  assert.ok(engine.getWorldState().bulletinBoards.plaza_bulletin_board.some(p => p.title === poster))
  engine.social.setCooldown(a, b, 1, 65)
  engine.relationships.updateRelationship(a, b, { affinity: 19 })
  await engine.runNightlyDreams()
  for (const person of engine.students) {
    assert.equal(engine.memory.get(person.id).archivedDays.length, 1)
    const record = { day: 1, tick: 54, locale: plaza, summary: '讨论写生地点' }
    await engine.recordDialogue(person.id, { ...record, peerIds: [person.id === a ? b : a], lines: ['一起画画吧。'] })
    engine.memory.recordEnvironment(person.id, { ...record, eventId: 'idle', details: {} })
  }
  await engine.dispatch({ type: 'set_weather', weather: 'rain' })
  await engine.updateLlmConfig(config)
  const disk = (name: string) => readFileSync(join(dirs.stateDir, name + '.json'), 'utf8')
  const llm = disk('llm-config'), personas = disk('personas')
  assert.equal(JSON.parse(llm).providers[0].apiKey, key)
  await engine.play()
  const result = await engine.resetWorld({ startTick: 42 })
  assert.equal(result.day, 1)
  assert.equal(result.tickInDay, 42)
  assert.equal(result.meta.running, false)
  assert.equal(engine.weather, 'clear')
  assert.equal(disk('llm-config'), llm)
  assert.equal(disk('personas'), personas)
  assert.equal(engine.students[0].name, '云青')
  assert.equal(engine.students[0].providerId, 'seminar')
  const clock = JSON.parse(disk('clock'))
  assert.equal(clock.day, 1)
  assert.equal(clock.tick, 42)
  assert.equal(clock.running, false)
  assert.deepEqual(clock.walks, [])
  assert.deepEqual(JSON.parse(disk('social')), { appointments: [], activeChats: [], cooldowns: {} })
  const world = JSON.parse(disk('world'))
  assert.equal(world.day, 1)
  assert.equal(world.bulletinBoards.plaza_bulletin_board.length, 1)
  assert.equal(world.bulletinBoards.lecture_bulletin.length, 0)
  assert.equal(engine.getWorldState().bulletinBoards.plaza_bulletin_board.length, 3)
  assert.equal(engine.getWorldState().bulletinBoards.lecture_bulletin.length, 1)
  assert.deepEqual(world.attendance, {})
  assert.ok(world.dailyMenu.breakfast.includes('鲜肉包和豆浆'))
  const matrix = JSON.parse(disk('relationships'))
  for (const person of engine.students) {
    assert.equal(person.locale, person.dorm)
    assert.deepEqual(person.route, [])
    const memory = JSON.parse(disk('students/' + person.id))
    assert.equal(memory.day, 1)
    for (const field of ['todaySchedule', 'environmentMemories', 'dialogueMemories', 'dreamSummaries', 'archivedDays']) {
      assert.deepEqual(memory[field], [])
    }
    assert.equal(Object.keys(matrix[person.id]).length, 5)
    for (const peer of engine.students.filter(other => other !== person)) {
      const entry = matrix[person.id][peer.id]
      assert.equal(entry.targetName, peer.name)
      assert.equal(entry.affinity, 0)
      assert.equal(entry.familiarity, 8)
      assert.equal(entry.tag, '同学')
      assert.deepEqual(entry.history, [])
    }
  }
  const restarted = await fixture(t, dirs)
  assert.equal(restarted.waitingForFirstPlay, true)
  assert.equal(restarted.meta.tickInDay, 42)
  assert.deepEqual(restarted.memory.get(a).todaySchedule, [])
  await restarted.dispatch(parseCommand(JSON.stringify({ type: 'reset_day', startTick: 0, resetPersonas: true })))
  assert.deepEqual(restarted.students.map(s => s.persona), defaultPersonas)
  assert.equal(disk('llm-config'), llm)
  await restarted.stepTick()
  assert.equal(restarted.meta.tickInDay, 1)
  assert.ok(restarted.memory.get(a).todaySchedule.length)
})

test('an interrupted provider and queued commands cannot populate or broadcast over the new run', { timeout: 5000 }, async t => {
  let notify!: (signal: AbortSignal) => void
  let release!: (response: Response) => void
  const started = new Promise<AbortSignal>(resolve => { notify = resolve })
  const gate = new Promise<Response>(resolve => { release = resolve })
  const engine = CampusSimulationEngine.start({ sparse: true, startTick: 45, env: {
    LLM_MODEL: 'slow', LLM_BASE_URL: 'http://localhost:1234/v1', LLM_MAX_CONCURRENCY: '1',
  }, fetchImpl: async (_url, init) => { notify(init!.signal!); return gate } })
  t.after(() => engine.dispose())
  const startup = engine.ready().catch(() => {})
  const signal = await started
  const queued = engine.dispatch({ type: 'set_weather', weather: 'snow' }).catch(() => {})
  const snapshots: number[] = []
  t.after(engine.subscribe(message => { if (message.type === 'snapshot') snapshots.push(message.meta.tickInDay) }))
  await engine.resetWorld({ startTick: 0 })
  assert.equal(signal.aborted, true)
  const count = snapshots.length
  release(Response.json({ choices: [{ message: { content: '{"steps":[]}' } }] }))
  await Promise.all([startup, queued])
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(snapshots.length, count)
  assert.equal(engine.meta.tickInDay, 0)
  assert.equal(engine.weather, 'clear')
  assert.equal(engine.meta.running, false)
  assert.ok(engine.students.every(s => !s.schedule.length && !engine.memory.get(s.id).todaySchedule.length))
})

test('reset saves an active run by default before recording the new Day 1, and supports explicit discard', async t => {
  const engine = await fixture(t)
  const first = await engine.startRecording('第一场')
  await engine.stepTick()
  const result = await engine.resetWorld({ startTick: 0, autoRecord: true, recordingTitle: '第二场' })
  assert.equal(result.savedRecordingId, first.id)
  const saved = engine.recordings.get(first.id)
  assert.equal(saved.status, 'saved')
  assert.equal(saved.endTick, 49)
  const active = engine.recordings.get(result.activeRecordingId!)
  assert.equal(active.title, '第二场')
  assert.equal(active.frames.length, 1)
  assert.equal(active.frames[0].tickInDay, 0)
  assert.ok(active.frames[0].students.every(s => s.locale === s.dorm))
  assert.equal(result.meta.recording?.id, active.id)
  await engine.resetWorld({ recordingAction: 'discard' })
  assert.deepEqual(engine.recordings.list().map(r => r.id), [saved.id])
})

test('recorded keyframes preserve walks, utterances, posters, transcripts, relationships and distinct highlights', async t => {
  const dirs = temporaryDirectories(t)
  const fetchImpl: typeof fetch = async (_, init) => {
    const body = JSON.parse(String(init?.body)) as { tools?: { function: { name: string } }[] }
    const tools = body.tools?.map(tool => tool.function.name) ?? []
    const call = (name: string, args: Record<string, unknown>) => Response.json({ choices: [{ message: {
      tool_calls: [{ type: 'function', id: 'fixture-' + name, function: { name, arguments: JSON.stringify(args) } }],
    } }] })
    if (tools.includes('start_chat')) return call('start_chat', { openingLine: '你中午去食堂吃饭吗？', maxRounds: 2 })
    if (tools.includes('propose_appointment')) return call('propose_appointment', {
      activityEventId: 'dine_together', title: '一起吃午饭', locale: 'indoor_dining_hall', startTick: 72,
      durationSlots: 2, pitch: '十二点一起去食堂吃饭吗？',
    })
    if (tools.includes('end_chat')) return call('end_chat', { closingLine: '那我先走啦。' })
    return Response.json({}, { status: 503 })
  }
  const engine = await fixture(t, { ...dirs, fetchImpl })
  await familiarPair(engine)
  await engine.updateLlmConfig(config)
  const summary = await engine.startRecording('广场的一天')
  const read = () => readFileSync(join(dirs.recordingsDir, summary.id + '.json'), 'utf8')
  assert.equal(JSON.parse(read()).frames.length, 1)
  await meet(engine)
  const accepted = engine.social.appointmentsForDay(1)[0]
  assert.equal(accepted.hostId, a)
  assert.equal(accepted.title, '一起吃午饭')
  // A past-due appointment lets the kernel resolve a missed meeting on its normal tick path.
  engine.social.saveAppointment({ ...accepted, id: 'missed-fixture', participantIds: ['student_04', 'student_05'],
    hostId: 'student_04', locale: plaza, startTick: 53 })
  const live = inflateRecording(JSON.parse(read()) as StoredCampusRecording)
  assert.ok(live.frames.length >= 8)
  assert.ok(live.frames[0].walks.some(w => w.studentId === a))
  assert.ok(live.frames.at(-1)!.chatLinesInSlot.length >= 4)
  assert.deepEqual(live.frames.at(-1)!.chatLinesInSlot.map(c => c.text), engine.social.activeChatsFor(1)[0].lines.map(l => l.text))
  assert.ok(!live.frames[0].bulletinBoards.plaza_bulletin_board.some(p => p.title === poster))
  assert.ok(live.frames.at(-1)!.bulletinBoards.plaza_bulletin_board.some(p => p.title === poster))
  while (engine.social.activeChatsFor(1).length) await engine.stepTick()
  const completed = engine.recordings.get(summary.id).frames.at(-1)!
  assert.deepEqual(completed.memories[a], engine.getStudentMemory(a))
  assert.ok(completed.memories[a].dialogueMemories.at(-1)!.lines.length >= 4)
  assert.ok(completed.relationships[a][b].familiarity > live.frames[0].relationships[a][b].familiarity)
  await engine.runNightlyDreams()
  const stopped = await engine.stopRecording()
  const rawStored = JSON.parse(read()) as StoredCampusRecording
  assert.equal(rawStored.schemaVersion, 2)
  const recording = inflateRecording(rawStored)
  assert.equal(stopped.frameCount, recording.frames.length)
  assert.equal(stopped.markerCount, recording.markers.length)
  assert.deepEqual(new Set(recording.markers.map(m => m.kind)), new Set(['poster', 'chat', 'appointment', 'missed', 'dream']))
  assert.equal(stopped.chatCount, 1)
  for (const m of recording.markers) {
    assert.equal(recording.frames[m.frameIndex].tickInDay, m.tickInDay)
    assert.ok(m.participantIds.length)
  }
  assert.equal(stopped.modelsUsed[a], '研讨课 · campus-small')
  assert.equal(stopped.modelsUsed[b], '本地确定性规划')
  assert.equal(recording.frames.at(-1)!.memories[a].dreamSummaries.length, 1)
  for (const forbidden of [key, config.providers[0].baseUrl, 'Authorization', 'apiKey']) assert.ok(!read().includes(forbidden))
  assert.deepEqual(readdirSync(dirs.recordingsDir), [summary.id + '.json'])
  // Compact v2 must be dramatically smaller than verbose v1 while inflating identically.
  const verboseSize = Buffer.byteLength(JSON.stringify(recording))
  const compactSize = Buffer.byteLength(read())
  assert.ok(compactSize * 3 < verboseSize, `expected compact (${compactSize}B) << verbose (${verboseSize}B)`)
  // Compact v2 export round-trips cleanly through /api/recordings/import as well as legacy v1.
  const compactExport = await (await api(engine, '/api/recordings/' + summary.id + '?compact=1')).json()
  assert.equal(compactExport.schemaVersion, 2)
  const reimported = await (await api(engine, '/api/recordings/import', 'POST', compactExport)).json()
  assert.deepEqual(engine.recordings.get(reimported.id).frames, recording.frames)
})

test('the recording and reset HTTP routes validate imports, preserve colliding exports, and report conflicts', async t => {
  const engine = await fixture(t)
  const root = '/api/recordings'
  const started = await (await api(engine, root + '/start', 'POST', { title: '原始录像' })).json()
  assert.equal(started.frameCount, 1)
  const path = root + '/' + started.id
  assert.equal((await api(engine, path, 'DELETE')).status, 409)
  const list = await (await api(engine, root)).json()
  assert.equal(list.activeRecordingId, started.id)
  assert.equal(list.recordings.length, 1)
  const stopped = await (await api(engine, root + '/stop', 'POST')).json()
  assert.equal(stopped.status, 'saved')
  assert.equal((await (await api(engine, path, 'PATCH', { title: '写生' })).json()).title, '写生')
  const exported = await (await api(engine, path)).json()
  const payload = structuredClone(exported)
  payload.mapHash = 'old-map'
  payload.apiKey = key
  payload.frames[0].students[0].Authorization = 'Bearer ' + key
  payload.frames[0].students[0].schedule[0].args.credentials = { token: key }
  const imported = await (await api(engine, root + '/import', 'POST', payload)).json()
  assert.equal(imported.mapHashMismatch, true)
  assert.notEqual(imported.id, started.id)
  const second = await (await api(engine, root + '/' + imported.id)).json()
  assert.deepEqual(second.frames, exported.frames)
  assert.ok(!JSON.stringify(second).includes(key))
  assert.deepEqual(await (await api(engine, path)).json(), exported)
  for (const invalid of [{}, { ...payload, schemaVersion: 3 }, { ...payload, frames: [] },
    { ...payload, frames: [{ ...payload.frames[0], students: [{}] }] }]) {
    assert.equal((await api(engine, root + '/import', 'POST', invalid)).status, 400)
  }
  const malformed = await handleCampusRequest(engine, new Request('http://localhost' + root + '/import', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid',
  }))
  assert.equal(malformed.status, 400)
  const large = structuredClone(exported)
  large.frames[0].students[0].persona.customNotes = '随笔'.repeat(50000)
  assert.ok(Buffer.byteLength(JSON.stringify(large)) > 256 * 1024)
  assert.equal((await api(engine, root + '/import', 'POST', large)).status, 200)
  assert.equal((await api(engine, path, 'DELETE')).status, 200)
  assert.equal((await api(engine, path)).status, 404)
  assert.match((await api(engine, root, 'OPTIONS')).headers.get('access-control-allow-methods')!, /DELETE/)
  for (const body of [null, { startTick: 144 }, { startTick: null }, { startTick: 0.5 }, { resetPersonas: 'false' },
    { recordingAction: 'overwrite' }, { autoRecord: 1 }, { recordingTitle: [] }]) {
    assert.equal((await api(engine, '/api/world/reset', 'POST', body)).status, 400)
  }
  const reset = await (await api(engine, '/api/world/reset', 'POST', { startTick: 143, autoRecord: true })).json()
  assert.equal(reset.ok, true)
  assert.equal(reset.tickInDay, 143)
  assert.equal(reset.meta.recording.id, reset.activeRecordingId)
  assert.equal(reset.meta.running, false)
})

test('the reset_day wire command switches every subscribed viewer to the same paused frame and recording', async t => {
  const engine = await fixture(t)
  const previous = await engine.startRecording()
  const viewers: ServerToClientMsg[][] = [[], []]
  for (const messages of viewers) t.after(engine.subscribe(message => messages.push(message)))
  await engine.dispatch(parseCommand(JSON.stringify({ type: 'reset_day', startTick: 0, resetPersonas: true,
    autoRecord: true, recordingAction: 'discard', recordingTitle: '午夜' })))
  for (const messages of viewers) {
    const message = messages.at(-1)!
    assert.equal(message.type, 'snapshot')
    assert.equal(message.frame.snap, true)
    assert.equal(message.meta.running, false)
    assert.equal(message.meta.tickInDay, 0)
    assert.equal(message.meta.recording?.title, '午夜')
    assert.equal(message.meta.recording?.frameCount, 1)
    assert.ok(message.frame.students.every(s => s.locale === s.dorm))
  }
  assert.deepEqual(viewers[0].at(-1), viewers[1].at(-1))
  assert.throws(() => engine.recordings.get(previous.id))
})

test('a restarted recording library recovers an unfinished recording through its latest frame', async t => {
  const dirs = temporaryDirectories(t)
  const engine = await fixture(t, dirs)
  const { id } = await engine.startRecording('恢复测试')
  await engine.stepTick()
  const file = join(dirs.recordingsDir, id + '.json')
  const interrupted = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(interrupted.status, 'recording')
  engine.dispose()
  const restored = await fixture(t, dirs)
  assert.equal(restored.recordings.active, undefined)
  const recovered = restored.recordings.get(id)
  assert.equal(recovered.status, 'saved')
  assert.deepEqual(recovered.frames, inflateRecording(interrupted).frames)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).status, 'saved')
})

function manualAnimationClock() {
  let time = 0, handle = 0
  const pending = new Map<number, FrameRequestCallback>()
  return { now: () => time,
    request(callback: FrameRequestCallback) { pending.set(++handle, callback); return handle },
    cancel(id: number) { pending.delete(id) },
    advance(ms: number) {
      time += ms
      const callbacks = [...pending.values()]
      pending.clear()
      for (const callback of callbacks) callback(time)
    },
  }
}

test('old walk minutes preserve route progress in v1/v2, and only new frames advertise a weekly timetable', async t => {
  const engine = await fixture(t)
  const recording = await engine.startRecording()
  await engine.stepTick()
  await engine.stopRecording()
  const data = engine.recordings.get(recording.id)
  const latest = inflateRecording(compactRecording(data))
  assert.equal(latest.frames[0].timetableVersion, TIMETABLE_VERSION)
  const walk = data.frames[0].walks[0]
  const routes = new CampusRoutes(engine.topology)
  const path = routes.plan(routes.locales.get(walk.from)!.arrival_node, routes.locales.get(walk.target)!.arrival_node)!
  const legacy = structuredClone(data)
  for (const frame of legacy.frames) {
    delete frame.timetableVersion
    for (const trip of frame.walks) {
      trip.minutes *= 2
      trip.totalSlots *= 2
      trip.endTick += trip.totalSlots / 2
    }
  }
  for (const old of [legacy, inflateRecording(compactRecording(legacy))]) {
    const clock = manualAnimationClock()
    const replay = new ReplayCampusBridge(old, engine.topology, clock)
    t.after(() => replay.dispose())
    let view!: CampusWorldFrame
    replay.subscribe(frame => { view = frame })
    replay.subscribeMeta(meta => assert.equal(meta.timetableVersion, undefined))
    replay.play()
    clock.advance(BASE_MS_PER_TICK / 2)
    const expected = routes.sample(path, walk.minutes * 0.5 / (2 * walk.totalSlots))!
    const [x, y] = view.students.find(s => s.id === walk.studentId)!.position
    assert.ok(Math.hypot(x - expected.position[0], y - expected.position[1]) < 1e-8)
  }
})

test('replay walks along the live geometry, cycles speakers at every speed and seeks the scene and handbook together', async t => {
  const engine = await fixture(t)
  await familiarPair(engine)
  const recording = await engine.startRecording()
  await meet(engine)
  await engine.stepTick()
  await engine.runNightlyDreams()
  await engine.stopRecording()
  const data = engine.recordings.get(recording.id)
  const live = structuredClone(engine.students)
  const clock = manualAnimationClock()
  const replay = new ReplayCampusBridge(data, engine.topology, clock)
  t.after(() => replay.dispose())
  let frame!: CampusWorldFrame
  let handbookTick = -1
  replay.subscribe(next => { frame = next })
  replay.subscribeMeta(meta => { handbookTick = meta.tickInDay })
  const walk = data.frames[0].walks[0]
  const routes = new CampusRoutes(engine.topology)
  const path = routes.plan(routes.locales.get(walk.from)!.arrival_node, routes.locales.get(walk.target)!.arrival_node)!
  replay.play()
  for (const percent of [0.25, 0.5, 0.75]) {
    clock.advance(BASE_MS_PER_TICK / 4)
    const expected = routes.sample(path, walk.minutes * percent / walk.totalSlots)!
    const [x, y] = frame.students.find(s => s.id === walk.studentId)!.position
    assert.ok(Math.hypot(x - expected.position[0], y - expected.position[1]) < 1e-8)
  }
  replay.pause()
  const social = data.frames.find(f => f.chatLinesInSlot.length >= 4)!
  for (const speed of [1, 2, 5, 10] as const) {
    replay.seek(social.index)
    replay.setSpeed(speed)
    replay.play()
    const slice = BASE_MS_PER_TICK / speed / social.chatLinesInSlot.length
    clock.advance(slice / 2)
    for (const [index, cue] of social.chatLinesInSlot.entries()) {
      if (index) clock.advance(slice)
      assert.equal(frame.students.find(s => s.id === cue.speakerId)?.thought?.text, cue.text)
      const listenerId = cue.speakerId === a ? b : a
      assert.equal(frame.students.find(s => s.id === listenerId)?.thought, undefined)
    }
    replay.pause()
  }
  for (const target of [data.frames.at(-1)!, data.frames[0], social]) {
    replay.seek(target.index)
    assert.equal(replay.getState().frameIndex, target.index)
    assert.equal(handbookTick, target.tickInDay)
    assert.equal(frame.snap, true)
    assert.deepEqual(frame.students, target.students)
    assert.deepEqual(replay.getStudentMemory(a), target.memories[a])
    assert.deepEqual(replay.getRelationships(), target.relationships)
    assert.deepEqual(replay.getBulletinBoards(), target.bulletinBoards)
  }
  replay.step(-1)
  assert.equal(replay.getState().frameIndex, social.index - 1)
  replay.step(1)
  assert.equal(replay.getState().frameIndex, social.index)
  replay.dispatch({ type: 'move', student: a, destination: 'indoor_library' })
  assert.deepEqual(engine.students, live)
})

test('world reset drops delayed dream, encounter and chat-turn responses', { timeout: 5000 }, async t => {
  for (const phase of ['dream', 'encounter', 'chat turn'] as const) {
    await t.test(phase, async t => {
      let notify!: (signal: AbortSignal) => void
      let release!: (response: Response) => void
      const started = new Promise<AbortSignal>(resolve => { notify = resolve })
      const transport = new Promise<Response>(resolve => { release = resolve })
      const dirs = temporaryDirectories(t)
      // A local pair can now finish at four lines. Start an explicitly longer
      // exchange so the reset always interrupts a real second-frame model call.
      const opening = [
        { name: 'start_chat', args: { openingLine: '你今天来广场散步吗？', maxRounds: 4 } },
        { name: 'accept_chat', args: { reply: '是啊，你呢？' } },
        { name: 'reply_chat', args: { text: '我也是，这里树荫多。' } },
        { name: 'reply_chat', args: { text: '你平时都什么时候过来？' } },
      ]
      const engine = await fixture(t, { ...dirs, fetchImpl: async (_url, init) => {
        if (phase === 'chat turn' && opening.length) {
          return Response.json({ choices: [{ message: { content: JSON.stringify(opening.shift()) } }] })
        }
        notify(init!.signal!)
        return transport // Deliberately ignores the fetch signal.
      } })
      if (phase !== 'dream') {
        await familiarPair(engine)
        while (engine.meta.tickInDay < 54) await engine.stepTick()
      }
      if (phase === 'chat turn') {
        await engine.updateLlmConfig({ ...config, studentProviders: { [a]: 'seminar', [b]: 'seminar' } })
        assert.equal((await engine.triggerEncounter(a, b)).status, 'started')
        assert.equal(engine.social.activeChatsFor(1)[0].lines.length, 4)
        assert.equal(opening.length, 0)
      } else await engine.updateLlmConfig(config)
      await engine.startRecording()
      const command = phase === 'dream' ? engine.runNightlyDreams()
        : phase === 'encounter' ? engine.triggerEncounter(a, b) : engine.stepTick()
      const settled = Promise.allSettled([command])
      const signal = await started
      const reset = await engine.resetWorld({ startTick: 42, autoRecord: true })
      const studentFiles = () => engine.students.map(s => readFileSync(join(dirs.stateDir, 'students', s.id + '.json'), 'utf8'))
      const clean = studentFiles()
      const snapshots: number[] = []
      const unsubscribe = engine.subscribe(message => { if (message.type === 'snapshot') snapshots.push(message.meta.tickInDay) })
      t.after(unsubscribe)
      assert.equal(signal.aborted, true)
      release(Response.json({ choices: [{ message: { content: JSON.stringify({
        dreamSummary: '旧世界的回声', fuzzyHighlights: ['某晚', '某地'], unresolvedWishes: [], relationshipUpdates: [],
        name: 'reply_chat', args: { text: '旧世界的那一句话。' },
      }) } }] }))
      await settled
      await new Promise<void>(resolve => setImmediate(resolve))
      assert.deepEqual(studentFiles(), clean)
      assert.deepEqual(snapshots, [42])
      assert.deepEqual(engine.social.snapshot(), { appointments: [], activeChats: [], cooldowns: {} })
      assert.deepEqual(engine.getRelationships()[a][b].history, [])
      assert.ok(engine.students.every(s => !s.schedule.length && !s.thought))
      const recording = engine.recordings.get(reset.activeRecordingId!)
      assert.equal(recording.frameCount, 1)
      assert.equal(recording.markerCount, 0)
    })
  }
})

test('an interrupted multi-file reset recovers its clean world and exactly one new recording', async t => {
  const { mkdirSync, renameSync, writeFileSync } = await import('node:fs')
  const dirs = temporaryDirectories(t)
  const engine = await fixture(t, dirs)
  await engine.updateLlmConfig(config)
  await engine.updatePersona(a, { name: '云青' })
  const before = await engine.startRecording('上一场')
  const path = join(dirs.stateDir, 'students', b + '.json')
  const clockPath = join(dirs.stateDir, 'clock.json')
  const configBytes = readFileSync(join(dirs.stateDir, 'llm-config.json'), 'utf8')
  // Force an actual rename failure after the first student's reset has reached disk.
  renameSync(path, path + '.backup')
  mkdirSync(path)
  await assert.rejects(engine.resetWorld({ startTick: 0, autoRecord: true, recordingTitle: '午夜 ' + key }))
  const intent = JSON.parse(readFileSync(clockPath, 'utf8'))
  assert.equal(intent.resetTick, 0)
  assert.ok(!JSON.stringify(intent).includes(key))
  assert.equal(engine.recordings.get(before.id).status, 'saved')
  rmSync(path, { recursive: true })
  renameSync(path + '.backup', path)
  engine.dispose()

  const recovered = await fixture(t, dirs)
  assert.equal(recovered.waitingForFirstPlay, true)
  assert.equal(recovered.meta.tickInDay, 0)
  assert.equal(recovered.students[0].name, '云青')
  assert.ok(recovered.students.every(s => !recovered.memory.get(s.id).todaySchedule.length))
  assert.equal(recovered.recordings.active?.id, intent.recording.id)
  assert.equal(recovered.recordings.active?.frameCount, 1)
  assert.equal(readFileSync(join(dirs.stateDir, 'llm-config.json'), 'utf8'), configBytes)

  // Recreate the last crash window: Frame 0 exists and the clean clock still
  // carries the instruction to create it. Startup must retain its original file.
  const clock = JSON.parse(readFileSync(clockPath, 'utf8'))
  writeFileSync(clockPath, JSON.stringify({ ...clock, pendingRecording: intent.recording }))
  recovered.dispose()
  const reopened = await fixture(t, dirs)
  assert.equal(reopened.recordings.list().length, 2)
  assert.equal(reopened.recordings.active, undefined)
  assert.equal(reopened.recordings.get(intent.recording.id).status, 'saved')
  assert.equal(reopened.recordings.get(intent.recording.id).frames[0].memories[a].dayId, reopened.memory.get(a).dayId)
})

test('capture and import redact credentials from titles, model labels and extensible memory fields', async t => {
  const dirs = temporaryDirectories(t)
  const engine = await fixture(t, dirs)
  const credential = 'p3Zda7xY-9821free'
  const historical = 'old-unregistered-value'
  await engine.updateLlmConfig({ ...config, providers: [{ ...config.providers[0], apiKey: credential,
    name: '研讨课 ' + credential }] })
  engine.memory.recordEnvironment(a, { day: 1, tick: 48, locale: plaza, eventId: 'test',
    summary: '写生见闻', details: { ['field-' + credential + '-metadata']: '公共信息', note: 'Bearer ' + credential } })
  const started = await engine.startRecording('试录 ' + credential)
  await engine.stopRecording()
  const source = engine.recordings.get(started.id)
  const disk = (id: string) => readFileSync(join(dirs.recordingsDir, id + '.json'), 'utf8')
  assert.ok(!disk(started.id).includes(credential))
  assert.equal(source.modelsUsed[a], '研讨课 〔已隐藏〕 · campus-small')
  assert.equal(source.frames[0].memories[a].environmentMemories.at(-1)?.details['field-〔已隐藏〕-metadata'], '公共信息')

  source.modelsUsed[a] = JSON.stringify({ apiKey: historical, baseUrl: 'https://unregistered.example.test/v1' })
  source.modelsUsed[b] = 'Authorization: Bearer ' + historical
  source.title = '写生' + credential
  const step = source.frames[0].students[0].schedule[0]
  step.args['metadata-' + credential] = { api_key: historical, nested: [{ Authentication: historical }] }
  const imported = engine.recordings.importRecording(source)
  assert.notEqual(imported.id, started.id)
  assert.equal(imported.modelsUsed[a], '模型标签已隐藏')
  assert.equal(imported.modelsUsed[b], '模型标签已隐藏')
  assert.ok(!disk(imported.id).includes(credential))
  assert.ok(!disk(imported.id).includes(historical))
  assert.ok(!disk(imported.id).includes('unregistered.example.test'))
})

test('short provider keys preserve actual replay geometry, event names and display labels', async t => {
  const engine = await fixture(t)
  await engine.updateLlmConfig({ ...config, providers: [{ ...config.providers[0], apiKey: 'a', name: 'Data Studio' }] })
  const started = await engine.startRecording('Campus data')
  await engine.stepTick()
  await engine.stopRecording()
  const data = engine.recordings.get(started.id)
  assert.equal(data.title, 'Campus data')
  assert.equal(data.modelsUsed[a], 'Data Studio · campus-small')
  assert.equal(data.frames[0].weather, 'clear')
  assert.equal(data.frames[0].walks[0].target, plaza)
  const imported = engine.recordings.importRecording(data)
  assert.deepEqual(engine.recordings.get(imported.id).frames, data.frames)
})
