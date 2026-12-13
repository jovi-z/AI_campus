import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { TeamSummary } from '../../src/shared/team'
import { CampusSimulationEngine } from '../engine'
import { handleCampusRequest } from '../index'
import { commandAction, TeamConflict } from '../teamWorkspace'

const site = { origin: 'https://campus.example.com', socket: '/tmp/example.sock' }

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'campus-group-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const start = () => CampusSimulationEngine.create({ stateDir: dir, team: true, sparse: true, env: {}, msPerTick: 60000 })
  const engine = await start()
  t.after(() => engine.dispose())
  const team = engine.team!
  function request(path = '/api/team', method = 'GET', value?: unknown, user = 'member01') {
    return handleCampusRequest(engine, new Request(site.origin + path, {
      method, headers: { origin: site.origin, 'x-campus-user': user, 'content-type': 'application/json' },
      body: value === undefined ? undefined : JSON.stringify(value),
    }), site)
  }
  const summary = async (): Promise<TeamSummary> => (await request()).json()
  return { dir, engine, team, start, request, summary }
}

test('group presence deduplicates tabs, logs account actions without request text, and pages by id', async t => {
  const { engine, team, request, summary } = await setup(t)
  assert.equal((await request('/api/team', 'GET', undefined, 'guest')).status, 403)
  assert.equal((await handleCampusRequest(engine, new Request(site.origin + '/api/team'))).status, 404)
  const leaveA = team.connect('owner'), leaveB = team.connect('owner'), leaveC = team.connect('member01')
  assert.deepEqual((await summary()).members.map(m => m.connections), [2, 1])
  leaveA()
  leaveA()
  assert.equal((await summary()).members[0].connections, 1)
  const action = commandAction({ type: 'interrupt_agent', agentId: 'unknown', reason: 'private-input' })
  await assert.rejects(team.operation('owner', action, engine.meta, async () => { throw new Error('private-error') }))
  for (let i = 0; i < 60; i++) team.record('member01', commandAction({ type: 'pause' }), true, engine.meta)
  const view = await summary()
  assert.equal(view.recent.length, 15)
  assert.equal(view.members[0].last?.ok, false)
  assert.equal(view.members[1].last?.action, '暂停世界')
  const page = await (await request('/api/team/log')).json()
  assert.ok(page.more)
  assert.equal(page.entries.length, 50)
  const older = await (await request('/api/team/log?before=' + page.entries.at(-1).id)).json()
  assert.equal(older.entries.length, 11)
  assert.equal(older.entries[0].id, 11)
  assert.ok(!older.more)
  assert.doesNotMatch(JSON.stringify(older), /private-/)
  assert.equal((await request('/api/team/log?before=-1')).status, 400)
  leaveB()
  leaveC()
  assert.deepEqual((await summary()).members, [])
})

test('account and budget settings, usage and audit survive a world restore and a server restart', async t => {
  const { engine, dir, team, start, request, summary } = await setup(t)
  const path = '/api/team/saves'
  assert.equal((await request(path, 'POST', { name: '新学期', user: 'owner' })).status, 200)
  const { saves: [save], clock: original } = await summary()
  assert.equal(save.user, 'member01')
  const secret = 'example-only-key-718245'
  const provider = { id: 'demo', name: '测试服务', baseUrl: 'https://api.example.com/v1', model: 'mock', apiKey: secret }
  assert.equal((await request('/api/llm/config', 'PUT', {
    ...engine.getLlmConfig(), providers: [provider], defaultProviderId: 'demo',
  }, 'owner')).status, 200)
  assert.equal((await request(path, 'POST', { name: secret })).status, 400)
  const settings = (await summary()).costs.settings
  const input = { ...settings, callBudget: 1, prices: [{ ...settings.prices[0], inputCny: 1, outputCny: 2 }] }
  assert.equal((await request('/api/team/budget', 'PUT', input)).status, 200)
  assert.equal((await request('/api/team/budget', 'PUT', input)).status, 400)
  team.costs.begin(provider, false)(false, { prompt_tokens: 100, completion_tokens: 200 })
  const restore = (clock: TeamSummary['clock']) => request(path + '/' + save.id + '/restore', 'POST',
    { expectedRecordingId: clock.recordingId, revision: clock.revision }, 'owner')
  assert.equal((await restore(original)).status, 409)
  assert.equal((await restore((await summary()).clock)).status, 200)
  const result = await summary()
  assert.equal(result.recent[0].user, 'owner')
  assert.equal(result.recent[0].action, '恢复世界存档')
  assert.notEqual(original.recordingId, result.clock.recordingId)
  assert.equal(result.saves[0].kind, 'restore')
  assert.equal(result.costs.totals.estimatedCny, 0.0005)
  assert.equal(result.costs.alerts.length, 1)
  assert.equal(engine.getLlmStats().length, 0)
  assert.equal((await request(path + '/' + save.id, 'DELETE')).status, 200)
  assert.equal((await request('/api/world/reset', 'POST', { expectedRecordingId: result.clock.recordingId })).status, 200)
  const updated = await summary()
  assert.equal(updated.saves[0].kind, 'reset')
  assert.ok(updated.saves.every(s => s.id !== save.id))
  assert.ok(!JSON.stringify(updated).includes(secret))
  for (const file of ['team-log.json', 'team-costs.json']) assert.ok(!readFileSync(join(dir, file), 'utf8').includes(secret))
  engine.dispose()
  const next = await start()
  t.after(() => next.dispose())
  const after = next.team!.summary('member01', next)
  assert.deepEqual(after.recent, updated.recent)
  assert.deepEqual(after.saves, updated.saves)
  assert.deepEqual(after.costs.totals, updated.costs.totals)
  assert.equal(next.config.resolve(next.students[0].id)?.apiKey, secret)
})

test('world replacement excludes concurrent resets, model calls and late writes', async t => {
  const { engine, team, request, summary } = await setup(t)
  const id = (await summary()).clock.recordingId
  let release!: () => void
  const delay = () => new Promise<void>(resolve => { release = resolve })
  const ongoing = team.operation('owner', '前进一帧', engine.meta, delay)
  assert.equal((await request('/api/world/reset', 'POST', { expectedRecordingId: id })).status, 409)
  release()
  await ongoing
  const resetting = team.operation('owner', '重置世界', engine.meta, delay, true)
  assert.equal((await summary()).clock.ready, false)
  assert.equal((await request('/api/team/saves', 'POST', { name: '迟到' })).status, 409)
  await assert.rejects(team.operation('member01', '开始运行', engine.meta, () => engine.play()), TeamConflict)
  release()
  await resetting
  assert.equal(engine.recordings.active?.id, id)
  assert.equal((await summary()).saves.length, 0)
})
