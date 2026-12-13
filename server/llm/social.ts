import { setTimeout as delay } from 'node:timers/promises'
import type { OpenAIFunctionTool } from '../../src/events/types'
import { LlmError, publicIssue, type ChatMessage, type Completion, type OpenAiCompatibleClient } from './client'

export interface SocialDecision {
  name: string
  args: Record<string, unknown>
  source?: 'model' | 'rule' | 'fallback'
  fallback?: string
  recovered?: string
}

type Problem = { reason: string; retry: boolean; wait?: number }
const badFormat = (reason: string): Problem => ({ reason, retry: true })
const object = (x: unknown): x is Record<string, unknown> => !!x && !Array.isArray(x) && typeof x === 'object'

function problem(error: unknown): Problem {
  if (!(error instanceof LlmError)) return { reason: '模型调用异常', retry: false }
  if (error.code === 'http') {
    const status = error.status ?? 0
    const wait = Math.max(0, error.retryAfterMs || (status === 429 ? 800 : 200))
    return { reason: 'HTTP ' + status, wait, retry: wait <= 3000 && [408, 429, 500, 502, 503, 504].includes(status) }
  }
  if (error.code === 'timeout') return { reason: '模型响应超时', retry: true, wait: 150 }
  if (error.code === 'network') return { reason: '网络连接失败', retry: true, wait: 200 }
  if (error.code === 'invalid_response') {
    if (error.message === '模型服务返回了无效的响应内容。') return { reason: '响应内容未通过安全检查', retry: false }
    return badFormat(publicIssue(error))
  }
  return { reason: '模型配置不可用', retry: false }
}

/** A reply can be text. Never infer an invitation, acceptance or fact
 * transfer from it. These actions must pass their own explicit tool checks. */
function parse(answer: Completion, tools: OpenAIFunctionTool[]): SocialDecision | Problem {
  if (answer.calls.length > 1) return badFormat('返回了多个工具调用')
  const json = object(answer.json) ? answer.json : undefined
  const call = answer.calls[0]
  const text = answer.spoken ?? (json && Object.keys(json).length === 1 ? json.text : undefined)
  const name = call?.name ?? json?.name ?? json?.tool ?? (typeof text === 'string' ? 'reply_chat' : undefined)
  if (typeof name !== 'string') return badFormat('没有可识别的工具调用')
  const tool = tools.find(t => t.function.name === name)
  if (!tool) return { reason: '当前回合不允许该工具', retry: false }
  let args = call?.args ?? json?.arguments ?? json?.args ?? (typeof text === 'string' ? { text } : undefined)
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return badFormat('工具参数 JSON 无效') }
  }
  if (!object(args)) return badFormat('缺少工具参数')
  if (name === 'reply_chat' && args.text === undefined && typeof args.reply === 'string') args.text = args.reply
  const { required, properties } = tool.function.parameters
  for (const key of required) {
    const spec = properties[key]
    const value = args[key]
    if (!object(spec)) continue
    if (spec.type === 'string' && (typeof value !== 'string' || !value.trim()) ||
        spec.type === 'integer' && !Number.isInteger(value) ||
        spec.type === 'boolean' && typeof value !== 'boolean') return badFormat('工具缺少有效的 ' + key + ' 参数')
    if (typeof value === 'string' && typeof spec.maxLength === 'number' && [...value.trim()].length > spec.maxLength) {
      return badFormat('台词超过字数限制')
    }
  }
  return { name, args, source: 'model' }
}

/** Retry only a stateless choice. The engine applies the selected action once,
 * after validation. A native-tools → JSON downgrade uses the same retry budget. */
export async function chooseSocialAction(client: OpenAiCompatibleClient, studentId: string,
    messages: ChatMessage[], tools: OpenAIFunctionTool[], fallback: SocialDecision, signal: AbortSignal,
    check?: (decision: SocialDecision) => string | undefined): Promise<SocialDecision> {
  const failures: string[] = []
  let switched = false
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    let issue: Problem
    try {
      const result = await client.complete(studentId, { purpose: 'social', tools, messages, retry: attempt > 0,
        onJsonFallback: () => { switched = true } }, signal)
      signal.throwIfAborted()
      const native = result.calls.length === 1 ? result.calls[0] : undefined
      const json = object(result.json) ? result.json : undefined
      const intent = native?.name ?? json?.name ?? json?.tool
      const parsed = parse(result, tools)
      if ('reason' in parsed) issue = parsed
      else {
        const reason = check?.(parsed)
        if (!reason) {
          if (failures.length) parsed.recovered = failures[0]
          return parsed
        }
        issue = badFormat(reason)
      }
      // A broken closing line is still a decision to leave. Never turn it
      // into a new question, a disclosure, or consent to keep talking.
      const args = 'args' in parsed ? parsed.args : native?.args ?? json?.arguments ?? json?.args
      const refusal = intent === 'respond_appointment' && object(args) && args.accept === false
      if (typeof intent === 'string' && (intent === 'end_chat' || intent === 'decline_chat' || intent === 'pass_by' || refusal) &&
          tools.some(t => t.function.name === intent)) {
        return { name: intent, args: {}, source: 'fallback', fallback: issue.reason + (refusal ? '，保留婉拒意愿' : '，保留离开意愿') }
      }
    } catch (error) {
      signal.throwIfAborted()
      issue = problem(error)
    }
    failures.push(issue.reason)
    if (attempt || switched || !issue.retry) break
    if (issue.wait) await delay(issue.wait, undefined, { signal })
    else messages = [...messages, { role: 'user', content: '上一条未执行。' + issue.reason +
      '。请只选一个可用工具，按参数要求重新回答，台词仅一句。' }]
  }
  return { ...fallback, source: 'fallback', fallback: failures.join('，重试后仍有问题，') + '，采用本地规则' }
}
