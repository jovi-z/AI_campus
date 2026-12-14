import assert from 'node:assert/strict'
import test from 'node:test'
import { CampusSimulationEngine } from '../engine'
import { handleCampusRequest } from '../index'
import { TeamBudget, teamCommand, teamSite, teamSocket, WS_SUBPROTOCOL, WsTicketStore } from '../teamAccess'
import { campusEndpoint } from '../../src/wsCampusBridge'

const origin = 'https://campus.example.com:8001'
const site = { origin, socket: '/run/jinghu/kernel.sock' }
const start = () => CampusSimulationEngine.create({ stateDir: null, sparse: true, env: {}, team: true })

function request(engine: CampusSimulationEngine, path: string, method = 'GET', body?: unknown,
    user = 'member01', from: string | null = origin) {
  return handleCampusRequest(engine, new Request(origin + path, {
    method, headers: { 'content-type': 'application/json', 'x-campus-user': user, ...(from && { origin: from }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), site)
}

test('public endpoints require HTTPS, dedicated socket and an authenticated same-origin session', async t => {
  assert.equal(teamSite({}), undefined)
  assert.throws(() => teamSite({ CAMPUS_PUBLIC_ORIGIN: origin }))
  assert.throws(() => teamSite({ CAMPUS_SOCKET: site.socket }))
  assert.throws(() => teamSite({ CAMPUS_SOCKET: site.socket, CAMPUS_PUBLIC_ORIGIN: 'http://campus.example.com' }))
  assert.deepEqual(teamSite({ CAMPUS_SOCKET: site.socket, CAMPUS_PUBLIC_ORIGIN: origin }), site)
  assert.deepEqual(campusEndpoint(new URL(origin + '/?ws=wss://other.example.com/')), {
    url: 'wss://campus.example.com:8001/ws', shared: true,
  })
  assert.equal(campusEndpoint(new URL('http://127.0.0.1:5176/?ws=ws://localhost:9999')).url, 'ws://localhost:9999')
  const engine = await start()
  t.after(() => engine.dispose())
  assert.equal(engine.waitingForFirstPlay, true)
  assert.equal(engine.meta.running, false)
  assert.equal((await request(engine, '/api/session', 'GET', undefined, '')).status, 403)
  assert.equal((await request(engine, '/api/session', 'GET', undefined, 'owner', null)).status, 200)
  for (const path of ['/api/llm/config','/health','/api/recordings','/api/students']) {
    assert.equal((await request(engine, path, 'GET', undefined, 'member02', 'https://other.example.com')).status, 403)
  }
  assert.equal((await request(engine, '/api/world/reset', 'POST', {}, 'member02', null)).status, 403)
  assert.equal((await request(engine, '/api/world/reset', 'POST', {})).status, 409)
  assert.equal((await request(engine, '/api/dev/dream', 'POST')).status, 403)
  assert.equal((await request(engine, '/api/recordings/stop', 'POST')).status, 403)
  const current = engine.recordings.active!
  const recording = await request(engine, '/api/recordings/' + current.id)
  assert.equal((await recording.json()).schemaVersion, 2)
  assert.equal(engine.getLlmStats().length, 0)
})

test('WebSocket upgrade requires the proxy identity and correct origin, commands share the account budget', () => {
  assert.equal(teamSocket(site, '/ws', origin, 'member02')?.role, 'owner')
  assert.equal(teamSocket(site, '/ws', undefined, 'member02'), undefined)
  assert.equal(teamSocket(site, '/ws', 'https://campus.example.com', 'owner'), undefined)
  assert.equal(teamSocket(site, '/ws', origin, undefined), undefined)
  assert.equal(teamSocket(site, '/ws?token=fake', origin, 'owner'), undefined)
  assert.equal(teamCommand({ type: 'reset_day' }), false)
  assert.equal(teamCommand({ type: 'step_once' }), true)
  const budget = new TeamBudget()
  for (let i = 0; i < 25; i++) assert.ok(budget.allow('member01', 0))
  assert.equal(budget.allow('member01', 9999), false)
  assert.ok(budget.allow('owner', 9999))
  assert.equal(budget.allow('member01', 10_000), true)
})

test('short-lived single-use WebSocket tickets authenticate Safari upgrades without Basic Auth on /ws', async t => {
  const engine = await start()
  t.after(() => engine.dispose())
  const tickets = new WsTicketStore()
  const call = (method: string, user = 'member02', from: string | null = origin) =>
    handleCampusRequest(engine, new Request(origin + '/api/ws-ticket', {
      method, headers: { 'x-campus-user': user, ...(from && { origin: from }) },
    }), site, undefined, tickets)

  assert.equal((await call('GET')).status, 403)
  assert.equal((await call('POST', '')).status, 403)
  assert.equal((await call('POST', 'member02', null)).status, 403)
  assert.equal((await call('POST', 'member02', 'https://other.example.com')).status, 403)

  const issued = await call('POST', 'member02', origin)
  assert.equal(issued.status, 200)
  const { ticket } = await issued.json() as { ticket: string }
  assert.match(ticket, /^[a-f0-9]{48}$/)
  assert.equal(engine.team?.log().entries.length ?? 0, 0)

  const proto = `${WS_SUBPROTOCOL}, ${ticket}`
  // Wrong origin or path must fail without burning the ticket.
  assert.equal(teamSocket(site, '/ws', 'https://other.example.com', '', proto, tickets), undefined)
  assert.equal(teamSocket(site, '/ws?x=1', origin, '', proto, tickets), undefined)
  assert.equal(teamSocket(site, '/ws', origin, '', `other, ${ticket}`, tickets), undefined)
  // Valid handshake succeeds once and cannot be replayed.
  assert.deepEqual(teamSocket(site, '/ws', origin, '', proto, tickets), { user: 'member02', role: 'owner' })
  assert.equal(teamSocket(site, '/ws', origin, '', proto, tickets), undefined)

  // Expired ticket is rejected.
  const expired = tickets.issue('owner', 1_000)
  assert.equal(tickets.consume(`${WS_SUBPROTOCOL}, ${expired}`, 31_000), undefined)
})

test('equal team administrators may set keys, but never read, forward or accidentally overwrite them', async t => {
  const engine = await start()
  t.after(() => engine.dispose())
  const path = '/api/llm/config'
  const initial = await (await request(engine, path)).json()
  const secret = 'unique-fake-secret-6504'
  const provider = { id: 'example', name: '课堂', model: 'm', baseUrl: 'https://api.example.com/v1', apiKey: secret }
  const first = await request(engine, path, 'PUT', { ...initial, providers: [provider], defaultProviderId: provider.id })
  assert.equal(first.status, 200)
  const config = await first.json()
  assert.ok(config.providers[0].hasApiKey)
  assert.equal(config.providers[0].apiKeyPreview, '已配置')
  assert.equal(config.providers[0].apiKey, undefined)
  assert.notEqual(initial.revision, config.revision)
  assert.equal((await request(engine, path, 'PUT', initial, 'owner')).status, 400)
  const visible = config.providers[0]
  for (const patch of [{ baseUrl: 'https://new.example.com' }, { apiKeyEnv: 'SOME_ENV' },
      { baseUrl: 'http://127.0.0.1', apiKey: secret }, { model: secret }]) {
    const denied = await request(engine, path, 'PUT', { ...config, providers: [{ ...visible, ...patch }] })
    assert.equal(denied.status, 400)
    assert.ok(!(await denied.text()).includes(secret))
  }
  const next = await request(engine, path, 'PUT', { ...config, providers: [{ ...visible, model: 'm2' }] }, 'owner')
  assert.equal(next.status, 200)
  assert.equal(engine.config.resolve(engine.students[0].id)?.apiKey, secret)
  for (const url of [path, '/api/students', '/api/llm/stats', '/api/session', '/api/recordings/' + engine.recordings.active!.id]) {
    const res = await request(engine, url)
    assert.equal(res.status, 200)
    assert.ok(!(await res.text()).includes(secret))
  }
  const remove = '/api/llm/providers/example'
  assert.equal((await request(engine, remove, 'DELETE', { revision: config.revision })).status, 400)
  assert.equal((await request(engine, remove, 'DELETE', { revision: (await next.json()).revision }, 'member05')).status, 200)
  assert.equal(engine.config.secretValues().length, 0)
})
