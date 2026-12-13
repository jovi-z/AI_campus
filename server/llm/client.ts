import { isIPv4 } from 'node:net'
import type { OpenAIFunctionTool } from '../../src/events/types'
import type { LlmConfigStore, LlmProviderConfig } from './config'
import type { TeamCosts } from './costs'
import { jsonToolInstructions } from './prompts'

interface WireToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: WireToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface CompletionRequest {
  messages: ChatMessage[]
  tools?: OpenAIFunctionTool[]
  signal?: AbortSignal
  /** Local accounting only. Never sent to the provider. */
  purpose?: 'plan' | 'social' | 'dream'
  retry?: boolean
  onJsonFallback?: () => void
}

type Outcome = 'succeeded' | 'timeouts' | 'failed' | 'cancelled'
interface CallStats extends Record<Outcome, number> {
  studentId: string
  purpose: NonNullable<CompletionRequest['purpose']> | 'other'
  calls: number
  totalMs: number
  maxMs: number
  httpRequests: number
  retries: number
  issues?: Record<string, number>
  spokenReplies?: number
}

/** Custom transports and planner implementations may ignore cancellation. */
export async function withAbort<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([work(), cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

export interface Completion {
  spoken?: string
  calls: { id: string; name: string; args: unknown }[]
  json: unknown
  assistant: Extract<ChatMessage, { role: 'assistant' }>
}

type ErrorCode = 'unconfigured' | 'missing_key' | 'http' | 'timeout' | 'network' | 'invalid_response'

export class LlmError extends Error {
  constructor(readonly code: ErrorCode, message: string, readonly status?: number, readonly retryAfterMs?: number) {
    super(message)
    this.name = 'LlmError'
  }
}

const responseIssues = new Set(['回复不是有效的 JSON。', '输出被长度限制截断', '工具调用缺少函数名或 JSON 参数。',
  '工具参数 JSON 无效', '模型回复为空', '普通回复不是单句短台词', '服务返回的响应体不是 JSON'])

// Never expose provider errors, request bodies or untrusted text to the handbook.
export function publicIssue(error: LlmError) {
  if (error.code === 'http') return 'HTTP ' + (Number.isInteger(error.status) ? error.status : 0)
  if (error.code === 'network') return '网络连接失败'
  if (error.message === '模型服务返回了无效的响应内容。') return '响应内容未通过安全检查'
  return responseIssues.has(error.message) ? error.message : '模型回复格式异常'
}

class Semaphore {
  private active = 0
  private readonly waiting: (() => void)[] = []

  constructor(private readonly limit: () => number) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    await new Promise<void>(resolve => {
      this.waiting.push(resolve)
      this.admit()
    })
    try { return await work() }
    finally { this.active--; this.admit() }
  }

  private admit() {
    while (this.waiting.length && this.active < this.limit()) {
      this.active++
      this.waiting.shift()!()
    }
  }
}

function parseJson(text: string): unknown {
  const fenced = text.trim().match(/^```(?:json)?\s*([\s\S]+?)\s*```$/i)
  try { return JSON.parse(fenced?.[1] ?? text) }
  catch { throw new LlmError('invalid_response', '回复不是有效的 JSON。') }
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
}

function readCompletion(value: unknown, canSpeak: boolean): Completion {
  const choices = object(value)?.choices
  const choice = Array.isArray(choices) ? object(choices[0]) : undefined
  if (choice?.finish_reason === 'length') throw new LlmError('invalid_response', '输出被长度限制截断')
  const message = object(choice?.message)
  const content = typeof message?.content === 'string' ? message.content : null
  const wire: WireToolCall[] = []
  const calls: Completion['calls'] = []
  if (Array.isArray(message?.tool_calls)) {
    for (const value of message.tool_calls) {
      const call = object(value)
      const fn = object(call?.function)
      if (typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') {
        throw new LlmError('invalid_response', '工具调用缺少函数名或 JSON 参数。')
      }
      const id = typeof call?.id === 'string' ? call.id : `call_${calls.length + 1}`
      let args: unknown
      try { args = parseJson(fn.arguments) }
      catch { throw new LlmError('invalid_response', '工具参数 JSON 无效') }
      calls.push({ id, name: fn.name, args })
      wire.push({ id, type: 'function', function: { name: fn.name, arguments: fn.arguments } })
    }
  }
  if (calls.length) return { calls, json: null, assistant: { role: 'assistant', content, tool_calls: wire } }
  if (!content?.trim()) throw new LlmError('invalid_response', '模型回复为空')
  let json: unknown
  try { json = parseJson(content) }
  catch (error) {
    if (!canSpeak || /^(?:\{|\[)/.test(content.trimStart())) throw error
    json = content
  }
  if (canSpeak && typeof json === 'string') {
    // With tool_choice=auto a real spoken reply can arrive as plain content.
    // Only a single utterance can take this path, subject to all speech checks.
    const spoken = json.trim().replace(/^“(.+)”$/u, '$1')
    if (!spoken || [...spoken].length > 30 || /[\p{Cc}\p{Cf}{}\[\]<>：:"\\\x60]|https?:|tool_call|reply_chat|end_chat|propose_appointment|share_information/iu.test(spoken)
        || /^(?:错误|请求失败|服务器异常|服务不可用|系统繁忙|无法连接|网络异常|余额不足|访问被拒绝|抱歉，我无法)/.test(spoken)
        || !/\p{Script=Han}/u.test(spoken)) {
      throw new LlmError('invalid_response', '普通回复不是单句短台词')
    }
    return { calls, json: null, spoken, assistant: { role: 'assistant', content } }
  }
  return { calls, json, assistant: { role: 'assistant', content } }
}

/** A provider that doesn't implement the tool roles receives the same conversation as text. */
function messagesForJson(request: CompletionRequest): ChatMessage[] {
  const messages = request.messages.map((message): ChatMessage => {
    if (message.role === 'assistant' && message.tool_calls) {
      return { role: 'assistant', content: JSON.stringify(message.tool_calls.map(call => call.function)) }
    }
    if (message.role === 'tool') return { role: 'user', content: message.content }
    return message
  })
  return [...messages, { role: 'user', content: jsonToolInstructions(request.tools!) }]
}

function keylessLocal(url: string) {
  const host = new URL(url).hostname.toLowerCase()
  if (host === 'localhost' || host.endsWith('.localhost') || host === '[::1]') return true
  if (!isIPv4(host)) return false
  const [a, b] = host.split('.').map(Number)
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

export class OpenAiCompatibleClient {
  private readonly semaphore: Semaphore
  private readonly fetchImpl: typeof fetch
  private readonly costs?: TeamCosts
  private readonly stats = new Map<string, CallStats>()

  constructor(readonly config: LlmConfigStore, { fetchImpl = fetch, costs }: { fetchImpl?: typeof fetch; costs?: TeamCosts } = {}) {
    this.fetchImpl = fetchImpl
    this.costs = costs
    this.semaphore = new Semaphore(() => config.maxConcurrency)
  }

  /** Completed calls since startup, excluding queue time. Success means a parseable response. */
  getStats() {
    return Array.from(this.stats.values(), ({ totalMs, ...row }) => ({ ...structuredClone(row), avgMs: Math.round(totalMs / row.calls) }))
  }

  complete(studentId: string, request: CompletionRequest, callerSignal = request.signal): Promise<Completion> {
    return this.semaphore.run(async () => {
      callerSignal?.throwIfAborted()
      const provider = this.config.resolve(studentId)
      if (!provider) throw new LlmError('unconfigured', '尚未启用该同学的模型服务。')
      if (!provider.apiKey && !keylessLocal(provider.baseUrl)) throw new LlmError('missing_key', '模型服务缺少 API 密钥。')
      const purpose = request.purpose ?? 'other'
      const timeout = AbortSignal.timeout(provider.timeoutMs ?? (purpose === 'plan' ? 40_000 : purpose === 'social' ? 30_000 : 20_000))
      const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout
      const start = performance.now()
      let outcome: Outcome = 'failed'
      let problem: string | undefined, spoken = false
      let httpRequests = 0
      let finish: ReturnType<TeamCosts['begin']> | undefined
      let usage: unknown
      const onSend = () => {
        // A JSON fallback after a rejected tool request is a second HTTP attempt.
        finish?.(true, usage)
        usage = undefined
        const { id, name, model } = provider
        finish = this.costs?.begin({ id, name, model }, !!request.retry || httpRequests > 0)
        httpRequests++
      }
      try {
        const reply = await withAbort(signal, () => this.request(provider, request, signal, onSend, value => { usage = value }))
        spoken = !!reply.spoken
        outcome = 'succeeded'
        return reply
      } catch (error) {
        if (callerSignal?.aborted) outcome = 'cancelled'
        else if (timeout.aborted) outcome = 'timeouts'
        callerSignal?.throwIfAborted()
        if (timeout.aborted) throw new LlmError('timeout', '模型服务响应超时。')
        if (error instanceof LlmError) {
          problem = publicIssue(error)
          throw error
        }
        problem = '网络连接失败'
        throw new LlmError('network', '暂时无法连接模型服务。')
      } finally {
        const elapsed = Math.round(performance.now() - start)
        finish?.(outcome !== 'succeeded', usage)
        const key = studentId + ':' + purpose
        const row: CallStats = this.stats.get(key) ?? { studentId, purpose, calls: 0, succeeded: 0, timeouts: 0,
          failed: 0, cancelled: 0, totalMs: 0, maxMs: 0, httpRequests: 0, retries: 0 }
        row.calls++
        row[outcome]++
        row.totalMs += elapsed
        row.maxMs = Math.max(row.maxMs, elapsed)
        row.httpRequests += httpRequests
        if (request.retry) row.retries++
        if (purpose === 'social' && outcome === 'failed' && problem) {
          const issues = row.issues ??= {}
          issues[problem] = (issues[problem] ?? 0) + 1
        }
        if (spoken) row.spokenReplies = (row.spokenReplies ?? 0) + 1
        this.stats.set(key, row)
      }
    })
  }

  private async request(provider: LlmProviderConfig, request: CompletionRequest, signal: AbortSignal,
    onSend: () => void, onUsage: (usage: unknown) => void) {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`
    const send = (messages: ChatMessage[], tools?: OpenAIFunctionTool[]) => {
      const body = JSON.stringify({
        model: provider.model, messages, temperature: provider.temperature, max_tokens: provider.maxTokens,
        ...(tools?.length ? { tools, tool_choice: 'auto' } : {}),
      })
      onSend()
      return this.fetchImpl(provider.baseUrl.replace(/\/$/, '') + '/chat/completions',
        { method: 'POST', headers, signal, redirect: 'error', body })
    }
    let response = await send(request.messages, request.tools)
    signal.throwIfAborted()
    if (!response.ok && request.tools?.length && [400, 422, 501].includes(response.status) &&
        !(request.purpose === 'social' && request.retry)) {
      await response.body?.cancel()
      signal.throwIfAborted()
      request.onJsonFallback?.()
      response = await send(messagesForJson(request))
    }
    if (!response.ok) {
      await response.body?.cancel()
      const header = response.headers.get('retry-after')
      const wait = !header ? undefined : /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
      throw new LlmError('http', `模型服务返回 HTTP ${response.status}。`, response.status, wait)
    }
    const raw = await response.text()
    let body: unknown
    try { body = parseJson(raw) }
    catch { throw new LlmError('invalid_response', '服务返回的响应体不是 JSON') }
    // Tokens can be billable even if the assistant's answer cannot be parsed.
    onUsage(object(body)?.usage)
    const reply = readCompletion(body, request.purpose === 'social' &&
      !!request.tools?.some(t => t.function.name === 'reply_chat'))
    // Check decoded tool arguments and JSON as well as assistant text: a proxy can echo credentials.
    if (provider.apiKey) {
      const encoded = JSON.stringify(provider.apiKey)
      const literal = provider.apiKey.length > 4 ? encoded.slice(1, -1) : encoded
      const output = JSON.stringify(reply)
      if (output.includes(literal) || output.includes('Bearer ' + provider.apiKey)) {
        throw new LlmError('invalid_response', '模型服务返回了无效的响应内容。')
      }
    }
    return reply
  }
}
