import { campusEventRegistry } from '../src/events'
import { TICKS_PER_DAY, type PlannerContext, type ScheduleStep } from '../src/shared/simContracts'
import { normalizeStepDuration, validateSparseSchedule } from './validator'
import type { EnvironmentMemory } from './memoryStore'
import { completedMeal, mealEvent, repeatsMeal, sameSitting, urgentMeal } from './meals'

export interface ScheduleToolResult {
  ok: boolean
  message: string
  covered: boolean
}

export const endLocale = (step: ScheduleStep) =>
  step.eventId === 'move_to' || step.eventId === 'resume_move' ? String(step.args.target_locale) : step.locale

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A student's private planning draft. Each call commits only after the entire future passes Dry-Run. */
export class ScheduleTools {
  readonly schedule: ScheduleStep[]
  private readonly original: Set<ScheduleStep>
  readonly removed: { step: ScheduleStep; reason: string }[] = []

  constructor(readonly ctx: PlannerContext, schedule: readonly ScheduleStep[], readonly active?: ScheduleStep,
      private readonly experiences?: readonly EnvironmentMemory[]) {
    this.schedule = [...schedule]
    this.original = new Set(schedule)
  }

  added(step: ScheduleStep) { return !this.original.has(step) }

  private result(ok: boolean, message: string): ScheduleToolResult {
    return { ok, message, covered: this.schedule.some(step =>
      step.startTick <= this.ctx.currTick && this.ctx.currTick < step.endTick) }
  }

  execute = (name: string, args: unknown): ScheduleToolResult => {
    const { currTick } = this.ctx
    if (!isObject(args)) return this.result(false, '工具参数必须是对象。')
    const next = [...this.schedule]
    const anchors = new Set(next)
    let replaced: ScheduleStep | undefined
    let reason = ''
    if (name === 'plan_schedule_segment') {
      if (!Array.isArray(args.steps) || !args.steps.length) return this.result(false, '请提交至少一个连续步骤。')
      let tick = currTick
      for (const step of args.steps) {
        if (!isObject(step) || step.startTick !== tick || typeof step.endTick !== 'number') {
          return this.result(false, `本段必须从第 ${tick} 帧连续安排，请检查起止帧。`)
        }
        tick = step.endTick
      }
      next.push(...structuredClone(args.steps).map(normalizeStepDuration))
    } else if (name === 'modify_schedule_step' || name === 'cancel_schedule_step') {
      if (!Number.isInteger(args.startTick)) return this.result(false, '请用整数 startTick 指定原步骤。')
      const index = next.findIndex(step => step.startTick === args.startTick)
      if (index < 0) return this.result(false, '找不到该开始帧的步骤。')
      replaced = next[index]
      if (replaced.startTick < currTick || replaced === this.active) return this.result(false, '过去或正在执行的步骤不可修改或取消。')
      if (typeof args.reason !== 'string' || !args.reason.trim()) return this.result(false, '请写明更改日程的原因。')
      reason = args.reason.trim()
      if (name === 'modify_schedule_step' && replaced.args.appointment_id) {
        return this.result(false, '双方已约好的步骤不能单方面改动。需要变更时请先说明原因并取消约定。')
      }
      if (name === 'cancel_schedule_step') next.splice(index, 1)
      else {
        if (!isObject(args.step) || typeof args.step.startTick !== 'number' || args.step.startTick < currTick) {
          return this.result(false, '请提供完整的新步骤，开始帧不能早于当前帧。')
        }
        const replacement = normalizeStepDuration(structuredClone(args.step) as unknown as ScheduleStep)
        next[index] = replacement
        anchors.add(replacement)
      }
    } else return this.result(false, '未知的日程工具。')

    next.sort((a, b) => a.startTick - b.startTick)
    const active = this.active
    const future = next.filter(step => step !== active && (step.endTick > currTick || !this.schedule.includes(step)))
    const start = active ? { ...this.ctx, currTick: active.endTick, currLocale: endLocale(active), interruptedTrip: undefined } : this.ctx
    const check = validateSparseSchedule({ ...start, schedule: future, reachableAnchors: anchors,
      committedSteps: new Set(this.schedule) })
    if (!check.ok) return this.result(false, check.issues.map(i => `第 ${i.stepIndex + 1} 步：${i.message}`).join('\n'))
    // Only newly proposed arguments must match the event's public inputs.
    // Already running or restored steps can contain results recorded on site.
    for (const step of future) {
      if (this.schedule.includes(step)) continue
      const event = campusEventRegistry.get(step.eventId)!
      if (Object.keys(step.args).some(key => key !== 'slots' && !Object.hasOwn(event.parameters ?? {}, key))) {
        return this.result(false, `「${event.name}」只接受行动清单中列出的参数，实际结果由现场决定。`)
      }
    }
    if (this.experiences) {
      const { student, day } = this.ctx
      const meals = future.filter(s => mealEvent(s.eventId))
      const completed = this.experiences.filter(e => completedMeal(e, day, currTick))
      for (const step of meals) {
        if (this.schedule.includes(step) || step.eventId !== 'eat_at_canteen') continue
        if (repeatsMeal(step.startTick, student.hunger, completed) || meals.some(other =>
          other !== step && sameSitting(step.startTick, other.startTick, urgentMeal(student.hunger, currTick)))) {
          return this.result(false, '刚用过餐或已有同一餐的安排，合餐也算用餐。请换个活动。')
        }
      }
    }
    const last = future.at(-1)
    if (last && last.endTick < TICKS_PER_DAY && !this.schedule.includes(last) && endLocale(last) !== this.ctx.student.dorm &&
        last.endTick + this.ctx.topology.slots_10min[endLocale(last)][this.ctx.student.dorm] + 2 > TICKS_PER_DAY) {
      return this.result(false, '这段日程结束后已来不及回宿舍就寝，请给回程和睡眠留出时间。')
    }
    this.schedule.splice(0, this.schedule.length, ...next)
    if (replaced) this.removed.push({ step: replaced, reason })
    return this.result(true, '日程已通过校验。')
  }
}
