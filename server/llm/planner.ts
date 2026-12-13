import { prepareScheduleCall } from '../intentSchedule'
import { LlmError, OpenAiCompatibleClient, type ChatMessage, type Completion } from './client'
import {
  buildPlanningPrompt, buildStudentSystemPrompt, invalidReplyReminder, missingToolFeedback,
  openWindowReminder, SCHEDULE_TOOLS, type DecisionMoment, type PlanningInput,
} from './prompts'

export type ExecuteScheduleTool = (name: string, args: unknown) => { ok: boolean; message: string; covered?: boolean }
export interface PlanningResult { attempts: number; errors: string[] }

export interface SparsePlannerPort {
  planWakeUp(input: PlanningInput, execute: ExecuteScheduleTool, signal?: AbortSignal): Promise<PlanningResult>
  planGap(input: PlanningInput, execute: ExecuteScheduleTool, signal?: AbortSignal): Promise<PlanningResult>
}

function jsonCall(value: unknown): Completion['calls'][number] | undefined {
  if (Array.isArray(value)) return { id: 'json', name: 'plan_schedule_segment', args: { steps: value } }
  if (!value || typeof value !== 'object') return
  const data = value as Record<string, unknown>
  const name = data.name ?? data.tool
  if (typeof name === 'string') return { id: 'json', name, args: data.arguments ?? data.args }
  if (Array.isArray(data.steps)) return { id: 'json', name: 'plan_schedule_segment', args: data }
}

/** Each accepted tool changes the engine's private draft; the barrier commits it after this turn. */
export class LlmPlanner implements SparsePlannerPort {
  constructor(readonly client: OpenAiCompatibleClient) {}

  planWakeUp(input: PlanningInput, execute: ExecuteScheduleTool, signal?: AbortSignal) {
    return this.decide(input, execute, 'wake', signal)
  }

  planGap(input: PlanningInput, execute: ExecuteScheduleTool, signal?: AbortSignal) {
    return this.decide(input, execute, 'gap', signal)
  }

  private async decide(input: PlanningInput, execute: ExecuteScheduleTool, moment: DecisionMoment, signal?: AbortSignal): Promise<PlanningResult> {
    const messages: ChatMessage[] = [
      { role: 'system', content: buildStudentSystemPrompt(input.persona) },
      { role: 'user', content: buildPlanningPrompt(input, moment) },
    ]
    const errors: string[] = []
    for (let attempts = 1; attempts <= 3; attempts++) {
      let reply: Completion
      try {
        reply = await this.client.complete(input.student.id, {
          messages, tools: SCHEDULE_TOOLS, purpose: 'plan', retry: attempts > 1,
        }, signal)
        signal?.throwIfAborted()
      } catch (error) {
        signal?.throwIfAborted()
        const message = error instanceof LlmError ? error.message : '模型暂时不可用。'
        errors.push(message)
        // Transport failures already have a deterministic local path. Only malformed output needs a correction.
        if (!(error instanceof LlmError) || error.code !== 'invalid_response') return { attempts, errors }
        messages.push({ role: 'user', content: invalidReplyReminder(message) })
        continue
      }
      messages.push(reply.assistant)
      const fallback = reply.calls.length ? undefined : jsonCall(reply.json)
      const calls = fallback ? [fallback] : reply.calls
      let covered = false
      let rejected = false
      for (const call of calls) {
        const prepared = prepareScheduleCall(input, call.name, call.args)
        const result: ReturnType<ExecuteScheduleTool> = prepared.ok ? execute(call.name, prepared.args) : prepared
        if (!result.ok) { errors.push(result.message); rejected = true }
        if (result.covered !== undefined) covered = result.covered
        else if (result.ok && call.name === 'plan_schedule_segment') covered = true
        messages.push(fallback ? { role: 'user', content: result.message } :
          { role: 'tool', tool_call_id: call.id, content: result.message })
      }
      if (covered && !rejected) return { attempts, errors }
      if (!calls.length) errors.push(missingToolFeedback)
      if (!rejected) messages.push({ role: 'user', content: openWindowReminder(input, calls.length ? undefined : missingToolFeedback) })
    }
    return { attempts: 3, errors }
  }
}
