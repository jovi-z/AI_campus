import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { CampusSimulationEngine } from '../engine'
import { WorldSaves } from '../worldSaves'

async function fixture(t: TestContext, startTick = 45) {
  const dir = mkdtempSync(join(tmpdir(), 'jinghu-saves-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  WorldSaves.recover(dir)
  const options = { stateDir: dir, recordingsDir: join(dir, 'recordings'), sparse: true, team: true, rng: () => 1,
    startTick, msPerTick: 60_000, env: {} }
  const engine = await CampusSimulationEngine.create(options)
  t.after(() => engine.dispose())
  const store = new WorldSaves(dir, engine.topology.map_hash)
  const path = (...parts: string[]) => join(dir, 'saves', ...parts)
  const clock = join(dir, 'clock.json')
  return { store, options, dir, path, engine, clock }
}

const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))

test('world saves restore pristine and active branches without rolling back configuration, bills, audit or recordings', async t => {
  const { dir, clock, engine, options, store, path } = await fixture(t)
  const extras = ['llm-config.json', 'team-costs.json', 'team-log.json', 'recordings/other.json']
  for (const file of extras) writeFileSync(join(dir, file), '{"initial":"excluded-test-value"}')
  const original = json(clock)
  assert.ok(original.waitingForFirstPlay)
  assert.ok(original.temporaryRecordingId)
  writeFileSync(clock, JSON.stringify({ ...original, running: true, autoPause: { day: 2, tick: 12 }, pausedAtTarget: true,
    pendingRecording: { id: 'old' }, expectedFrameCount: 888 }))
  const pristine = store.save('  开学  ', 'member02', 'manual')
  assert.equal(pristine.name, '开学')
  assert.deepEqual(store.verify(pristine.id), pristine)
  assert.deepEqual(store.list(), [pristine])
  const saved = json(path(pristine.id, 'clock.json'))
  assert.equal(saved.running, false)
  assert.equal(json(clock).running, true)
  for (const key of ['autoPause', 'pausedAtTarget', 'temporaryRecordingId', 'pendingRecording', 'expectedFrameCount']) {
    assert.ok(!(key in saved))
  }
  for (const file of readdirSync(path(pristine.id))) {
    assert.ok(!readFileSync(path(pristine.id, file), 'utf8').includes('excluded-test-value'))
  }

  writeFileSync(clock, JSON.stringify(original))
  await engine.stepTick()
  await engine.updatePersona('student_01', { customNotes: '在湖边画树。' })
  const active = store.save('第一节课前', 'owner', 'reset')
  assert.equal(active.tickInDay, 46)
  assert.ok(existsSync(path(active.id, 'student_01.json')))
  assert.ok(existsSync(path(active.id, 'personas.json')))
  const memory = engine.getStudentMemory('student_01')
  const students = engine.snapshot().students
  engine.dispose()
  for (const file of extras) writeFileSync(join(dir, file), '{"later":true}')

  store.restore(pristine.id)
  assert.equal(existsSync(join(dir, 'students/student_01.json')), false)
  assert.equal(existsSync(join(dir, 'personas.json')), false)
  assert.deepEqual(json(clock), saved)
  store.restore(active.id)
  for (const file of extras) assert.deepEqual(json(join(dir, file)), { later: true })
  for (const file of extras) rmSync(join(dir, file))
  const restored = await CampusSimulationEngine.create(options)
  t.after(() => restored.dispose())
  assert.equal(restored.meta.running, false)
  assert.equal(restored.meta.tickInDay, 46)
  assert.deepEqual(restored.getStudentMemory('student_01'), memory)
  assert.deepEqual(restored.snapshot().students, students)
  assert.ok(json(clock).temporaryRecordingId)
  assert.notEqual(json(clock).temporaryRecordingId, original.temporaryRecordingId)
})

test('corrupt or incompatible saves cannot replace the live branch or hide other saves', async t => {
  const { dir, clock, store, path } = await fixture(t)
  const good = store.save('正常', 'owner')
  const bad = store.save('损坏', 'owner')
  const original = readFileSync(clock)
  assert.throws(() => new WorldSaves(dir, 'different-map').restore(good.id), /地图/)
  const catalog = path(bad.id, 'manifest.json')
  const header = json(catalog)
  const incompatible = { ...header.manifest, schemaVersion: 2 }
  writeFileSync(catalog, JSON.stringify({ manifest: incompatible,
    checksum: createHash('sha256').update(JSON.stringify(incompatible)).digest('hex') }))
  assert.throws(() => store.restore(bad.id), /不兼容/)
  writeFileSync(catalog, '{')
  assert.deepEqual(store.list(), [good])
  assert.throws(() => store.restore(bad.id), /校验/)
  writeFileSync(catalog, JSON.stringify(header))
  const data = path(bad.id, 'world.json')
  truncateSync(data, 64 * 1024 * 1024 + 1)
  assert.throws(() => store.restore(bad.id), /64 MiB/)
  writeFileSync(data, '{}')
  assert.throws(() => store.restore(bad.id), /校验/)
  rmSync(data)
  assert.throws(() => store.restore(bad.id), /校验/)
  symlinkSync(join(dir, 'world.json'), data)
  assert.throws(() => store.restore(bad.id), /校验/)
  for (const invalid of ['../', good.id + '/../' + bad.id, '', 'students']) {
    assert.throws(() => store.restore(invalid), /编号/)
    assert.throws(() => store.remove(invalid), /编号/)
  }
  store.remove(bad.id)
  assert.ok(existsSync(join(dir, 'world.json')))
  assert.deepEqual(readFileSync(clock), original)
  assert.deepEqual(store.list(), [good])
  assert.throws(() => store.verify(bad.id), /找不到/)
  writeFileSync(clock, JSON.stringify({ ...json(clock), pending: 'midnight' }))
  assert.throws(() => store.save('未完成', 'owner'), /本轮/)
  writeFileSync(clock, original)
  symlinkSync(clock, join(dir, 'personas.json'))
  assert.throws(() => store.save('链接', 'owner'), /校验/)
  assert.throws(() => store.restore(good.id), /校验/)
})

test('an interrupted multi-file install rolls back before the engine loads its state', async t => {
  const { dir, clock, engine, store, path } = await fixture(t)
  const save = store.save('恢复前', 'owner')
  const expected = json(path(save.id, 'clock.json'))
  const world = readFileSync(join(dir, 'world.json'))
  await engine.stepTick()
  engine.dispose()
  const journal = path('.restore-in-progress')
  renameSync(path(save.id), journal)
  rmSync(join(dir, 'world.json'))
  assert.equal(json(clock).tick, 46)
  WorldSaves.recover(dir)
  WorldSaves.recover(dir)
  assert.deepEqual(json(clock), expected)
  assert.deepEqual(readFileSync(join(dir, 'world.json')), world)
  assert.equal(existsSync(join(dir, 'students/student_01.json')), false)
  assert.equal(existsSync(journal), false)
})

test('manual and automatic quotas are independent, protecting the selected rollback target', async t => {
  const { store } = await fixture(t)
  for (let i = 0; i < 30; i++) store.save('手动 ' + i, 'owner')
  assert.throws(() => store.save('超额', 'owner'), /30/)
  const target = store.save('自动 0', 'member01', 'reset')
  const expired = store.save('自动 1', 'member02', 'restore')
  for (let i = 2; i <= 10; i++) store.save('自动 ' + i, 'owner', 'restore', target.id)
  const current = store.list()
  assert.equal(current.length, 40)
  assert.equal(current[0].name, '自动 10')
  assert.equal(current.filter(save => save.kind === 'manual').length, 30)
  assert.equal(current.some(save => save.id === expired.id), false)
  assert.deepEqual(store.verify(target.id), target)
  store.restore(target.id)
  assert.throws(() => store.save(' ', 'owner', 'reset'), /名称/)
  assert.throws(() => store.save('字'.repeat(49), 'owner', 'reset'), /名称/)
})

test('shared saves restore a waiting campus and a running walk, preserving pause on reconnect and restart', async t => {
  const { engine, store, options } = await fixture(t)
  const user = 'member01'
  const original = await engine.saveTeamWorld('等待开始', user)
  assert.ok(engine.waitingForFirstPlay)
  const firstId = engine.recordings.active!.id
  await engine.stepTick()
  await engine.updatePersona('student_01', { customNotes: '去湖边画画。' })
  await engine.dispatch({ type: 'set_weather', weather: 'rain' })
  await engine.setAutoPause({ kind: 'clock', minutes: 5 })
  await engine.play()
  const active = await engine.saveTeamWorld('在路上', user)
  const target = engine.students[0].destination
  assert.ok(target)
  assert.ok(engine.meta.running)
  const revision = engine.team!.revision
  await assert.rejects(engine.restoreTeamWorld(original.id, user, firstId, revision), /暂停/)
  await engine.pause()
  await assert.rejects(engine.restoreTeamWorld(original.id, user, firstId, revision + 1), /变动/)
  await assert.rejects(engine.resetSharedWorld({ expectedRecordingId: 'stale' }, user), /变化/)
  assert.equal(store.list().length, 2)
  await engine.resetSharedWorld({ expectedRecordingId: firstId, resetPersonas: true }, user)
  assert.equal(store.list()[0].kind, 'reset')
  assert.equal(store.list()[0].tickInDay, active.tickInDay)
  const secondId = engine.recordings.active!.id
  assert.notEqual(firstId, secondId)
  await assert.rejects(engine.restoreTeamWorld(original.id, user, firstId, revision), /变动/)
  await engine.stepTick()
  await engine.restoreTeamWorld(original.id, user, secondId, revision)
  assert.equal(store.list()[0].kind, 'restore')
  assert.equal(engine.meta.tickInDay, 45)
  assert.ok(engine.waitingForFirstPlay)
  assert.ok(engine.students.every(s => s.schedule.length === 0))
  await engine.playOnFirstConnection()
  assert.equal(engine.meta.running, false)
  const thirdId = engine.recordings.active!.id
  assert.notEqual(secondId, thirdId)
  assert.ok(engine.recordings.list().some(r => r.id === secondId && r.status === 'saved'))
  await engine.stepTick()
  assert.equal(engine.meta.tickInDay, 46)
  assert.equal(engine.waitingForFirstPlay, false)

  await engine.restoreTeamWorld(active.id, user, thirdId, revision)
  assert.equal(engine.weather, 'rain')
  assert.equal(engine.getStudents()[0].customNotes, '去湖边画画。')
  assert.equal(engine.students[0].destination, target)
  assert.equal(engine.meta.autoPause, undefined)
  assert.equal(engine.meta.tickInDay, 46)
  await engine.playOnFirstConnection()
  assert.equal(engine.meta.running, false)
  const current = engine.recordings.active!
  assert.equal(current.startTick, 46)
  assert.equal(current.frameCount, 1)
  assert.notEqual(current.id, thirdId)
  const restoredFrame = engine.recordings.get(current.id).frames[0]
  assert.ok(restoredFrame.slotFraction! > 0)
  // Recordings use JSON and omit optional fields such as providerId when undefined.
  assert.deepEqual(restoredFrame.students, JSON.parse(JSON.stringify(engine.snapshot().students)))
  engine.dispose()

  const restart = await CampusSimulationEngine.create(options)
  t.after(() => restart.dispose())
  await restart.playOnFirstConnection()
  assert.equal(restart.meta.running, false)
  assert.equal(restart.meta.tickInDay, 46)
  assert.equal(restart.students[0].destination, target)
  assert.equal(restart.recordings.active!.id, current.id)
  assert.deepEqual(JSON.parse(JSON.stringify(restart.snapshot().students)), restoredFrame.students)
  assert.deepEqual(restart.team!.saves.verify(original.id), original)
  await restart.stepTick()
  assert.equal(restart.meta.tickInDay, 47)
  assert.equal(restart.recordings.active!.frameCount, 2)
  for (let i = 0; i < 8 && restart.students[0].destination === target; i++) await restart.stepTick()
  assert.equal(restart.students[0].locale, target)
})

test('restoring the next morning retains one dream per student and can advance another tick', async t => {
  const { engine } = await fixture(t, 143)
  await engine.stepTick()
  const morning = await engine.saveTeamWorld('次晨', 'owner')
  assert.equal(morning.day, 2)
  assert.equal(morning.tickInDay, 0)
  await engine.stepTick()
  await engine.restoreTeamWorld(morning.id, 'owner', engine.recordings.active!.id, engine.team!.revision)
  await engine.stepTick()
  assert.equal(engine.meta.day, 2)
  assert.equal(engine.meta.tickInDay, 1)
  for (const student of engine.students) {
    const memory = engine.memory.get(student.id)
    assert.equal(memory.day, 2)
    assert.equal(memory.archivedDays.length, 1)
    assert.equal(memory.dreamSummaries.length, 1)
  }
})
