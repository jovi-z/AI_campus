import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { type ChatMessage, OpenAiCompatibleClient } from '../llm/client'
import { LlmConfigStore } from '../llm/config'
import { TeamCosts } from '../llm/costs'
import { SCHEDULE_TOOLS } from '../llm/prompts'

const provider = { id: 'demo', name: '测试服务', model: 'chat', baseUrl: 'https://api.example.com/v1', apiKey: 'unit-only-secret-key' }
const messages: ChatMessage[] = [{ role: 'user', content: '不应保存的提示词' }]
const usage = { prompt_tokens: 100_000, completion_tokens: 25_000 }

function setup() {
  const store = new LlmConfigStore({ stateDir: null, team: true, env: {} })
  store.replace({ ...store.getPublic(), providers: [provider], defaultProviderId: provider.id })
  return store
}

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'campus-costs-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('counts each dispatched attempt including JSON fallback, retries and billable malformed replies, without retaining secrets', async t => {
  const dir = tempDir(t)
  const store = setup()
  const config = store.getPublic()
  const costs = new TeamCosts(dir)
  const settings = costs.summary(config).settings
  costs.update({ ...settings, extra: provider.apiKey,
    prices: [{ ...settings.prices[0], inputCny: 2, outputCny: 4, key: provider.apiKey }],
  }, config)
  let sends = 0
  const client = new OpenAiCompatibleClient(store, { costs, fetchImpl: async () => {
    sends++
    if (sends === 1) return new Response(provider.apiKey, { status: 400 })
    if (sends === 2) return Response.json({
      usage: { ...usage, extra: provider.apiKey }, choices: [{ message: { content: '{"text":"未保存的回复"}' } }],
    })
    if (sends === 3) return Response.json({ usage, choices: [{ message: { content: 'broken' } }] })
    throw new Error(provider.apiKey)
  } })
  await client.complete('student_01', { messages, tools: SCHEDULE_TOOLS })
  await assert.rejects(client.complete('student_01', { messages }), { code: 'invalid_response' })
  await assert.rejects(client.complete('student_01', { messages, retry: true }), { code: 'network' })
  assert.equal(sends, 4)
  const summary = costs.summary(config)
  assert.deepEqual(summary.totals, { calls: 4, failed: 3, retries: 2,
    inputTokens: 200_000, outputTokens: 50_000, missingUsage: 2, unpriced: 0, estimatedCny: 0.6 })
  assert.deepEqual(new TeamCosts(dir).summary(config), summary)
  const stored = readFileSync(join(dir, 'team-costs.json'), 'utf8') + JSON.stringify(summary)
  for (const unwanted of [provider.apiKey, provider.baseUrl, '不应保存的提示词', '未保存的回复', 'student_01']) {
    assert.ok(!stored.includes(unwanted))
  }
})

test('keeps incomplete usage, unpriced usage and explicitly free requests distinct and supports count-only alerts', () => {
  const config = setup().getPublic()
  const costs = new TeamCosts(null)
  const settings = costs.summary(config).settings
  costs.update({ ...settings, callBudget: 5 }, config)
  costs.begin(provider, false)(false, usage)
  costs.begin(provider, false)(false)
  costs.begin(provider, false)(false, { prompt_tokens: -1, completion_tokens: '80' })
  assert.deepEqual(costs.summary(config).alerts, [])
  costs.begin(provider, false)(false, { prompt_tokens: 1000, completion_tokens: 1e25 })
  assert.match(costs.summary(config).alerts[0], /请求次数.*80%/)
  const current = costs.summary(config).settings
  costs.update({ ...current, prices: [{ ...current.prices[0], inputCny: 0, outputCny: 0 }] }, config)
  costs.begin(provider, false)(false, { input_tokens: 2, output_tokens: 3 })
  const summary = costs.summary(config)
  assert.match(summary.alerts[0], /请求次数.*上限/)
  assert.deepEqual(summary.totals, { calls: 5, failed: 0, retries: 0,
    inputTokens: 101_002, outputTokens: 25_003, missingUsage: 3, unpriced: 1, estimatedCny: 0 })
})

test('locks prices at dispatch and preserves historical estimates when changing models or removing services', () => {
  const store = setup()
  const config = store.getPublic()
  const costs = new TeamCosts(null)
  const settings = costs.summary(config).settings
  const changed = costs.update({ ...settings, budgetCny: 0.35,
    prices: [{ ...settings.prices[0], inputCny: 2, outputCny: 3.2 }] }, config)
  const finish = costs.begin(provider, false)
  costs.update({ ...changed.settings, prices: [{ ...settings.prices[0], inputCny: 1, outputCny: 0 }] }, config)
  finish(false, usage)
  finish(true, usage)
  assert.equal(costs.summary(config).totals.estimatedCny, 0.28)
  assert.match(costs.summary(config).alerts[0], /预估费用.*80%/)
  costs.begin(provider, false)(false, usage)
  assert.equal(costs.summary(config).totals.estimatedCny, 0.38)
  assert.match(costs.summary(config).alerts[0], /预估费用.*上限/)
  const replaced = store.replace({ ...config, providers: [{ ...provider, model: 'v2' }, { ...provider, id: 'other' }] })
  costs.begin(replaced.providers[0], false)(false, usage)
  costs.begin(replaced.providers[1], false)(false, usage)
  const summary = costs.summary(replaced)
  assert.deepEqual(summary.rows.map(r => [r.providerId, r.model, r.configured, r.calls, r.unpriced, r.estimatedCny]), [
    ['demo', 'v2', true, 1, 1, 0], ['other', 'chat', true, 1, 1, 0], ['demo', 'chat', false, 2, 0, 0.38],
  ])
  assert.ok(summary.settings.prices.every(p => p.inputCny === null && p.outputCny === null))
  const removed = store.replace({ ...replaced, providers: [], defaultProviderId: undefined })
  assert.deepEqual(costs.summary(removed).totals, summary.totals)
})

test('Shanghai month changes at local midnight, including for requests in flight across years and restarts', t => {
  const dir = tempDir(t)
  const config = setup().getPublic()
  const start = Date.parse('2026-12-31T15:59:59Z')
  let now = start
  const costs = new TeamCosts(dir, () => now)
  const settings = costs.summary(config).settings
  costs.update({ ...settings, callBudget: 1 }, config)
  const finish = costs.begin(provider, false)
  const inflight = new TeamCosts(dir, () => now).summary(config)
  assert.equal(inflight.month, '2026-12')
  assert.equal(inflight.totals.missingUsage, 1)
  assert.equal(inflight.alerts.length, 1)
  now += 1000
  finish(false, usage)
  const next = costs.summary(config)
  assert.equal(next.month, '2027-01')
  assert.equal(next.totals.calls, 0)
  assert.equal(next.settings.callBudget, 1)
  assert.deepEqual(next.alerts, [])
  costs.begin(provider, false)(true)
  const previous = new TeamCosts(dir, () => start).summary(config)
  assert.equal(previous.totals.missingUsage, 0)
  assert.equal(previous.totals.unpriced, 1)
  assert.equal(new TeamCosts(dir, () => now).summary(config).totals.failed, 1)
})

test('validates budget numbers, model identities and concurrent changes without partial updates', () => {
  const store = setup()
  const config = store.getPublic()
  const costs = new TeamCosts(null)
  const before = costs.summary(config)
  const settings = before.settings
  const rate = { ...settings.prices[0], inputCny: 1, outputCny: 1 }
  for (const invalid of [
    { callBudget: -1 }, { callBudget: 1.5 }, { budgetCny: '1' }, { budgetCny: Number.NaN }, { budgetCny: 0 },
    { warnPercent: 0 }, { warnPercent: 101 }, { warnPercent: 12.5 }, { prices: [null] }, { prices: [rate, rate] },
    { prices: [{ ...rate, model: 'stale' }] }, { prices: [{ ...rate, providerId: 'missing' }] },
    ...[null, '1', -1, Number.POSITIVE_INFINITY, 0.0000001, 1000001].map(inputCny => ({ prices: [{ ...rate, inputCny }] })),
  ]) assert.throws(() => costs.update({ ...settings, ...invalid }, config))
  assert.deepEqual(costs.summary(config), before)
  const saved = costs.update(settings, config)
  assert.throws(() => costs.update(settings, config), /更新/)
  const updated = store.replace({ ...config, maxConcurrency: 2 })
  assert.throws(() => costs.update(saved.settings, updated), /更新/)
})

test('ignores queued cancellations but accounts for already sent requests when the transport ignores cancellation', async () => {
  const store = setup()
  const config = store.replace({ ...store.getPublic(), maxConcurrency: 1 })
  const costs = new TeamCosts(null)
  const abort = new AbortController()
  const client = new OpenAiCompatibleClient(store, { costs, fetchImpl: async () => {
    abort.abort()
    return new Promise<Response>(() => {})
  } })
  const request = { messages, signal: abort.signal }
  const results = await Promise.allSettled([client.complete('student_01', request), client.complete('student_02', request)])
  assert.ok(results.every(r => r.status === 'rejected'))
  const { totals } = costs.summary(config)
  assert.equal(totals.calls, 1)
  assert.equal(totals.failed, 1)
  assert.equal(totals.missingUsage, 1)
})

test('failed ledger writes warn users without retrying a successful provider call or applying unsaved prices', async t => {
  const dir = join(tempDir(t), 'ledger')
  const store = setup()
  const config = store.getPublic()
  const costs = new TeamCosts(dir)
  writeFileSync(dir, 'blocked')
  const client = new OpenAiCompatibleClient(store, { costs, fetchImpl: async () =>
    Response.json({ usage, choices: [{ message: { content: '{}' } }] }) })
  await client.complete('student_01', { messages })
  const summary = costs.summary(config)
  assert.equal(summary.totals.calls, 1)
  assert.equal(summary.totals.failed, 0)
  assert.match(summary.alerts[0], /暂未保存/)
  assert.throws(() => costs.update({ ...summary.settings, callBudget: 3 }, config))
  assert.equal(costs.summary(config).settings.callBudget, null)
  rmSync(dir)
  await client.complete('student_01', { messages })
  const restored = new TeamCosts(dir).summary(config)
  assert.deepEqual(restored.alerts, [])
  assert.equal(restored.totals.calls, 2)
})
