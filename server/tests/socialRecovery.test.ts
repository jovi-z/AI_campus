import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { LlmError, OpenAiCompatibleClient } from '../llm/client'
import { LlmConfigStore } from '../llm/config'
import { APPOINTMENT_RESPONSE_TOOLS, CHAT_ACCEPT_TOOLS, CHAT_TURN_TOOLS } from '../llm/prompts'
import { chooseSocialAction } from '../llm/social'

const fallback = { name: 'reply_chat', args: { text: '本地回应' } }
const providerSecret = 'private-test-credential'
const content = (content: string) => Response.json({ choices: [{ message: { content } }] })
const call = (name: string, args: object) => Response.json({ choices: [{ message: {
  tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }],
} }] })
const valid = () => call('reply_chat', { text: '那座桥吗？' })

function setup(fetchImpl: typeof fetch, timeoutMs?: number) {
  const store = new LlmConfigStore({ stateDir: null, env: {} })
  store.replace({ providers: [{ id: 'mock', name: '测试', model: 'test', baseUrl: 'https://test.invalid/v1',
    apiKey: providerSecret, timeoutMs }], defaultProviderId: 'mock', studentProviders: {} })
  const client = new OpenAiCompatibleClient(store, { fetchImpl })
  return { stats: () => client.getStats()[0],
    turn: (tools = CHAT_TURN_TOOLS, signal = new AbortController().signal) =>
      chooseSocialAction(client, 'a', [{ role: 'user', content: '看那边。' }], tools, fallback, signal) }
}

test('ordinary speech works with tool_choice auto, without silently accepting a proposal', async () => {
  for (const text of ['“我一般跑半小时。”', '"嗯"', '好。', '{"text":"好。"}',
    '{"name":"reply_chat","arguments":{"text":"好。"}}']) {
    const { turn, stats } = setup(async () => content(text))
    const decision = await turn()
    assert.equal(decision.source, 'model')
    assert.equal(decision.name, 'reply_chat')
    assert.equal(decision.args.text, text.startsWith('{') ? '好。' : text.replace(/[“”"]/g, ''))
    assert.equal(stats().httpRequests, 1)
    assert.equal(stats().spokenReplies ?? 0, Number(!text.startsWith('{')))
  }
  for (const tools of [APPOINTMENT_RESPONSE_TOOLS, CHAT_ACCEPT_TOOLS]) {
    const { turn, stats } = setup(async () => content('好呀'))
    assert.equal((await turn(tools)).source, 'fallback')
    assert.equal(stats().httpRequests, 2)
  }
})

test('retry repairs invalid replies exactly once and never quotes them in prompts or metrics', async () => {
  for (const bad of [content('{"text":"坏数据'), content('甲：坏数据\n乙：坏数据'), call('reply_chat', {}),
    content(''), new Response('坏数据'), call('reply_chat', { text: '太长'.repeat(16) })]) {
    let attempts = 0
    const bodies: string[] = []
    const { turn, stats } = setup(async (_, init) => {
      bodies.push(String(init?.body))
      return ++attempts === 1 ? bad : valid()
    })
    const result = await turn()
    assert.equal(result.source, 'model')
    assert.ok(result.recovered)
    assert.equal(stats().retries, 1)
    assert.equal(stats().httpRequests, 2)
    assert.doesNotMatch(JSON.stringify([bodies, stats(), result]), /坏数据|private-test-credential/)
  }
})

test('temporary failures and unresponsive providers are retried, even if fetch ignores its signal', async () => {
  for (const first of ['timeout', 'network', 'server']) {
    let count = 0
    const { turn, stats } = setup(async () => {
      if (++count > 1) return valid()
      if (first === 'timeout') await delay(180)
      if (first === 'network') throw new Error('do not include this message')
      return new Response(null, { status: 503 })
    }, 60)
    const reply = await turn()
    assert.equal(reply.source, 'model')
    assert.equal(stats().timeouts, Number(first === 'timeout'))
    assert.equal(stats().httpRequests, 2)
    assert.equal(stats().succeeded, 1)
    assert.match(reply.recovered!, /超时|网络|503/)
  }
})

test('non-retryable errors, unauthorized tools, and explicit refusals do not spend a second request', async () => {
  for (const response of [new Response(null, { status: 401 }),
    new Response(null, { status: 429, headers: { 'Retry-After': '25' } }),
    call('unauthorized_tool', {}), content('看看' + providerSecret)]) {
    const { turn, stats } = setup(async () => response)
    const reply = await turn()
    assert.equal(reply.source, 'fallback')
    assert.equal(stats().httpRequests, 1)
    assert.doesNotMatch(JSON.stringify([stats(), reply]), /private-test-credential|unauthorized_tool/)
  }
  const { turn } = setup(async () => call('decline_chat', { reply: '' }))
  assert.equal((await turn(CHAT_ACCEPT_TOOLS)).name, 'decline_chat')
  const refusal = setup(async () => call('respond_appointment', { accept: false }))
  assert.equal((await refusal.turn(APPOINTMENT_RESPONSE_TOOLS)).source, 'fallback')
  assert.equal(refusal.stats().httpRequests, 1)
})

test('the tool compatibility downgrade and an explicit retry share a two-request budget', async () => {
  for (const first of [true, false]) {
    let count = 0
    const { turn, stats } = setup(async () => ++count === (first ? 1 : 2)
      ? new Response(null, { status: 400 }) : content(''))
    assert.equal((await turn()).source, 'fallback')
    assert.equal(stats().httpRequests, 2)
    assert.equal(count, 2)
  }
  const { turn, stats } = setup(async () => { throw new LlmError('invalid_response', 'untrusted response body') })
  const reply = await turn()
  assert.equal(stats().httpRequests, 2)
  assert.doesNotMatch(JSON.stringify([stats(), reply]), /untrusted response body/)
})

test('world cancellation during backoff prevents a second request and any fallback', async () => {
  const controller = new AbortController()
  const { turn, stats } = setup(async () => {
    setTimeout(() => controller.abort(), 5)
    return new Response(null, { status: 503 })
  })
  await assert.rejects(turn(undefined, controller.signal), { name: 'AbortError' })
  assert.equal(stats().httpRequests, 1)
})
