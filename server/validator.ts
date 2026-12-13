import type { CampusTopology } from '../src/campusRoutes'
import { coursesForDay } from '../src/shared/timetable'
import { idleClaimsVisit, isSpecialOrder } from './environment/interactions'
import { campusEventRegistry, type EventCheckContext } from '../src/events'
import type { CampusWeather } from '../src/shared/protocol'
import {
  TICKS_PER_DAY, type PlannerContext, type PlannerPort, type ScheduleStep,
  type ScheduleValidationResult, type StudentKernelSnapshot, type ValidationIssue, type WorldMeta,
} from '../src/shared/simContracts'

interface ScheduleParams extends PlannerContext {
  schedule: readonly ScheduleStep[]
  allowGaps?: boolean
  /** Existing commitments may be reached across an open window. The eventual walk is still mandatory. */
  reachableAnchors?: ReadonlySet<ScheduleStep>
  committedSteps?: ReadonlySet<ScheduleStep>
}

function checkContext(ctx: PlannerContext, tick: number, locale: string): EventCheckContext {
  return {
    agentId: ctx.student.id, agentName: ctx.student.name, locale, tick,
    weather: ctx.weather, hunger: ctx.student.hunger, energy: ctx.student.energy,
    nearbyAgentIds: locale === ctx.currLocale ? ctx.nearbyAgentIds ?? [] : [],
    availablePropIds: ctx.topology.locales.find(place => place.id === locale)?.props.map(prop => prop.id) ?? [],
    travelSlots: (from, to) => ctx.topology.slots_10min[from]?.[to],
  }
}

function knownLocale(ctx: PlannerContext, locale: unknown): locale is string {
  return typeof locale === 'string' && ctx.topology.locales.some(place => place.id === locale)
}

function checkCall(ctx: PlannerContext, tick: number, locale: string, eventId: string, args: ScheduleStep['args'], confirmed = false, note?: string) {
  const event = campusEventRegistry.get(eventId)
  const needsPartner = event?.scope.kind === 'locales' && event.scope.maxParticipants !== 1 &&
    campusEventRegistry.listPairActivities().some(activity => activity.id === eventId)
  if (eventId === 'propose_social_event' || (!confirmed && (args.appointment_id !== undefined || needsPartner))) {
    return { ok: false as const, reason: '双人活动需要先在当面交谈中发出邀请，等对方同意后再加入双方日程。' }
  }
  const check = checkContext(ctx, tick, locale)
  if (!confirmed && eventId === 'idle' && idleClaimsVisit(args.reason, note)) {
    return { ok: false as const, reason: 'idle 仅用于等待或休息。参加活动请使用本人已核实的 join_activity 选项，未知时先去现场查看。' }
  }
  if (eventId === 'practice_hobby' && locale !== ctx.student.dorm) {
    return { ok: false as const, reason: '只能在自己的寝室独自练习，去别人寝室需要先获得邀请。' }
  }
  if (isSpecialOrder({ eventId, args }, ctx.day)) {
    return { ok: false as const, reason: '普通点单暂不支持这个品名，请先到店查看实际菜单。' }
  }
  if (eventId === 'join_activity') {
    // Validate the student's knowledge, never the world's private calendar.
    // A previously committed step is checked against actual conditions on arrival.
    const known = ctx.activityOptions?.filter(option => option.action === 'join_activity' && option.locale === locale &&
      option.day <= ctx.day && ctx.day <= option.untilDay && option.startTick <= tick && tick < option.endTick)
    if (confirmed) check.canJoinActivity = () => true
    else if (known?.length) check.canJoinActivity = (id, slots) =>
      known.some(option => option.id === id && tick + slots <= option.endTick)
  }
  const result = campusEventRegistry.validateCall(eventId, check, args)
  const target = args.target_locale
  if (eventId === 'move_to' && typeof target === 'string' && target.length > 0) {
    if (target === locale) return { ok: false as const, reason: `已经在 ${locale}，请删除这一步移动。` }
    const cost = ctx.topology.slots_10min[locale]?.[target]
    if (!knownLocale(ctx, target) || !Number.isInteger(cost) || cost < 1) {
      return { ok: false as const, reason: `十分钟路程表中没有从 ${locale} 到 ${target} 的路线。请将 target_locale 改为 slots_10min[${locale}] 中耗时为正整数的校园地点 ID。` }
    }
    if (result.ok && result.slots !== cost) {
      return { ok: false as const, reason: `从 ${locale} 到 ${target} 的移动耗时必须与十分钟路程表一致，应为 ${cost} 帧。` }
    }
  }
  if (!result.ok) return result
  if (eventId === 'sleep_in_dorm' && locale !== ctx.student.dorm) {
    return { ok: false as const, reason: `请先回自己的宿舍 ${ctx.student.dorm} 再就寝` }
  }
  return result
}

function isArgs(value: unknown): value is ScheduleStep['args'] {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Both planner entry points store complete steps. Only fill omissions, never correct a conflicting value. */
export function normalizeStepDuration(step: ScheduleStep): ScheduleStep {
  if (!step || !isArgs(step.args) || !Number.isInteger(step.startTick) || !Number.isInteger(step.endTick)) return step
  const slots = step.slots === undefined ? step.endTick - step.startTick : step.slots
  if (step.args.slots === undefined && campusEventRegistry.get(step.eventId)?.timing.kind === 'bounded') {
    return { ...step, slots, args: { ...step.args, slots } }
  }
  return step.slots === undefined ? { ...step, slots } : step
}

export function validateSchedule(ctx: ScheduleParams): ScheduleValidationResult {
  const issues: ValidationIssue[] = []
  const issue = (stepIndex: number, code: string, message: string) => issues.push({ stepIndex, code, message })
  let tick = ctx.currTick
  let locale = ctx.currLocale
  let trip = ctx.interruptedTrip
  if (!Array.isArray(ctx.schedule)) {
    issue(-1, 'invalid_schedule', '请提交按执行顺序排列的日程数组。')
    return { ok: false, issues }
  }
  if (!Number.isInteger(tick) || tick < 0 || tick > TICKS_PER_DAY) {
    issue(-1, 'invalid_ticks', `起点帧 ${tick} 无效，必须是 0 到 ${TICKS_PER_DAY} 的整数。`)
  }
  if (!knownLocale(ctx, locale)) issue(-1, 'unknown_locale', `日程起点 ${locale} 不在校园拓扑中。`)

  for (const [i, submitted] of ctx.schedule.entries()) {
    const step = normalizeStepDuration(submitted)
    if (!step || !isArgs(step.args) || typeof step.eventId !== 'string' || typeof step.locale !== 'string' ||
        typeof step.startTick !== 'number' || typeof step.endTick !== 'number' || typeof step.slots !== 'number' ||
        (step.note !== undefined && typeof step.note !== 'string')) {
      issue(i, 'invalid_schedule', '每步须提供字符串 eventId 和 locale、整数 startTick 和 endTick、args 参数对象。可省略 slots。如填写 note，请使用文本。')
      continue
    }
    if (!Number.isInteger(step.startTick) || !Number.isInteger(step.endTick) ||
        !Number.isInteger(step.slots) || step.slots < 1 || step.endTick !== step.startTick + step.slots) {
      issue(i, 'invalid_ticks', '起止帧必须是递增的整数。请省略 slots，或确保其与 endTick - startTick 一致。')
    }
    const gap = step.startTick - tick
    if (gap < 0 || (gap > 0 && !ctx.allowGaps)) {
      issue(i, step.startTick > tick ? 'time_gap' : 'time_overlap',
        `上一步在第 ${tick} 帧结束，本步必须从第 ${tick} 帧开始，收到第 ${step.startTick} 帧。`)
    }
    if (step.startTick < 0 || step.endTick > TICKS_PER_DAY) {
      issue(i, 'day_boundary', `本步超出当日边界，起止帧必须落在 0 到 ${TICKS_PER_DAY} 之间。`)
    }
    if (!knownLocale(ctx, step.locale)) issue(i, 'unknown_locale', `校园拓扑中没有地点 ${step.locale}。`)
    if (step.locale !== locale && ctx.allowGaps && ctx.reachableAnchors?.has(submitted) && !trip) {
      const cost = ctx.topology.slots_10min[locale]?.[step.locale]
      if (!Number.isInteger(cost) || gap < cost) {
        issue(i, 'unreachable_anchor', `从 ${locale} 走到已安排的 ${step.locale} 需要 ${cost ?? '未知'} 帧，第 ${step.startTick} 帧前只剩 ${gap} 帧。请留足步行时间。`)
      }
      locale = step.locale
    } else if (step.locale !== locale) {
      issue(i, 'locale_mismatch', `当前在 ${locale}，本步填了 ${step.locale}。请先从 ${locale} 执行 move_to 前往目标地点。`)
    }

    // Only the visible half of a sleep crossing midnight may occupy a single slot.
    const overnightFragment = ctx.allowGaps && step.eventId === 'sleep_in_dorm' && step.args.slots === 1 &&
      (step.startTick === 0 || step.endTick === TICKS_PER_DAY)
    // An already reserved chat is checked again against actual occupants when its start time arrives.
    const committed = ctx.committedSteps?.has(submitted)
    if (!committed && step.eventId === 'attend_class' && !coursesForDay(ctx.day, [ctx.student]).some(course =>
      course.startTick <= step.startTick && step.endTick <= course.endTick)) {
      issue(i, 'invalid_event', '请按本人课表安排上课，迟到时只排剩余时长。课外时间可安排自习或休息。')
    }
    const futureChat = committed && step.startTick > ctx.currTick && step.eventId === 'initiate_chat'
    const anchoredPair = typeof step.args.appointment_id === 'string' && committed
    const existingVisit = step.eventId === 'join_activity' && committed
    const callContext = anchoredPair || futureChat ? { ...ctx, currLocale: locale,
      nearbyAgentIds: [String(anchoredPair ? step.args.partner_id : step.args.target_id)] } : ctx
    const result = checkCall(callContext, step.startTick, locale, step.eventId,
      overnightFragment ? { ...step.args, slots: 2 } : step.args, anchoredPair || existingVisit || (committed && step.eventId === 'idle'), step.note)
    if (!result.ok) issue(i, 'invalid_event', result.reason)
    else if (step.args.slots !== undefined && step.args.slots !== step.slots) {
      issue(i, 'slot_mismatch', `args.slots 与起止帧不符。请删除 args.slots，时长将按起止帧自动计算为 ${step.slots} 帧。`)
    } else if (step.slots !== (overnightFragment ? 1 : result.slots) &&
        // An older save can have a longer walk reserved. Keep its existing
        // arrival time. Newly proposed steps still use exact costs.
        !(committed && step.eventId === 'move_to' && step.slots > result.slots)) {
      issue(i, 'slot_mismatch', `${step.eventId} 从 ${locale} 开始应耗时 ${result.slots} 帧，收到 ${step.slots}。请调整结束帧和后续起止帧。`)
    }

    if (step.eventId === 'resume_move') {
      if (!trip || trip.fromLocale !== locale || trip.targetLocale !== step.args.target_locale ||
          trip.remainingSlots !== step.args.remaining_slots || !knownLocale(ctx, trip.targetLocale)) {
        const expected = trip ? `应从 ${trip.fromLocale} 继续到 ${trip.targetLocale}，remaining_slots 必须为 ${trip.remainingSlots}` : '当前没有中断的行程'
        issue(i, 'invalid_trip', `无法恢复步行：${expected}。`)
      } else if (result.ok) {
        locale = trip.targetLocale
        trip = undefined
      }
    } else if (trip) {
      issue(i, 'invalid_trip', `仍在前往 ${trip.targetLocale} 的途中，请先执行 resume_move，remaining_slots 填 ${trip.remainingSlots}。`)
    } else if (step.eventId === 'move_to' && result.ok) {
      locale = String(step.args.target_locale)
    }
    if (Number.isInteger(step.endTick)) tick = step.endTick
  }
  if (!ctx.allowGaps && tick !== TICKS_PER_DAY) {
    issue(ctx.schedule.length, 'day_boundary', `当前日程在第 ${tick} 帧结束，请连续安排到第 ${TICKS_PER_DAY} 帧（24:00）。`)
  }
  return { ok: issues.length === 0, issues }
}

export function validateSparseSchedule(ctx: ScheduleParams): ScheduleValidationResult {
  return validateSchedule({ ...ctx, allowGaps: true })
}

/** Shared by the timetable and repairer so both materialize real registry calls. */
export class ScheduleCursor {
  readonly steps: ScheduleStep[] = []
  tick: number
  locale: string

  constructor(readonly ctx: PlannerContext) {
    this.tick = ctx.currTick
    this.locale = ctx.currLocale
  }

  append(eventId: string, args: ScheduleStep['args'], note?: string, until = TICKS_PER_DAY): boolean {
    const call = checkCall(this.ctx, this.tick, this.locale, eventId, args, false, note)
    if (!call.ok || this.tick + call.slots > until) return false
    this.steps.push({ startTick: this.tick, endTick: this.tick + call.slots, slots: call.slots,
      locale: this.locale, eventId, args, ...(note ? { note } : {}) })
    this.tick += call.slots
    if (eventId === 'move_to' || eventId === 'resume_move') this.locale = String(args.target_locale)
    return true
  }

  resumeTrip() {
    const trip = this.ctx.interruptedTrip
    if (trip) this.append('resume_move', { target_locale: trip.targetLocale, remaining_slots: trip.remainingSlots }, '继续原来的路程')
  }

  moveTo(locale: string) {
    return this.locale === locale || this.append('move_to', { target_locale: locale })
  }

  fillUntil(end: number, reason?: string) {
    while (this.tick < end) {
      const night = this.tick < 42 || this.tick >= 132
      const limit = this.tick < 42 ? Math.min(end, 42) : this.tick < 132 ? Math.min(end, 132) : end
      const eventId = !reason && night && this.locale === this.ctx.student.dorm && limit - this.tick >= 2 ? 'sleep_in_dorm' : 'idle'
      const timing = campusEventRegistry.get(eventId)!.timing
      if (timing.kind !== 'bounded') throw new Error(`填补日程需要可变时长事件 ${eventId}`)
      const slots = Math.min(limit - this.tick, timing.maxSlots)
      const args = reason ? { slots, reason } : { slots }
      if (!this.append(eventId, args)) throw new Error(`无法在第 ${this.tick} 帧填补 ${eventId}`)
    }
  }
}

/** Preserve feasible activities, inserting travel and correcting lengths before filling the tail. */
export function repairSchedule(ctx: ScheduleParams): ScheduleStep[] {
  const cursor = new ScheduleCursor(ctx)
  cursor.resumeTrip()
  for (const step of Array.isArray(ctx.schedule) ? ctx.schedule : []) {
    if (cursor.tick >= TICKS_PER_DAY) break
    if (!step || step.eventId === 'resume_move') continue
    const def = campusEventRegistry.get(step.eventId)
    if (!def) continue
    const args = isArgs(step.args) ? { ...step.args } : {}
    let target = knownLocale(ctx, step.locale) ? step.locale : cursor.locale
    if (step.eventId === 'move_to') target = cursor.locale
    else if (step.eventId === 'sleep_in_dorm') target = ctx.student.dorm
    else if (def.scope.kind === 'locales' && def.scope.locales.length === 1 && knownLocale(ctx, def.scope.locales[0])) {
      target = def.scope.locales[0]
    }
    const travel = target === cursor.locale ? 0 : ctx.topology.slots_10min[cursor.locale]?.[target]
    if (!Number.isInteger(travel) || travel < 0) continue
    const earliest = cursor.tick + travel
    if (def.timing.kind === 'bounded') {
      const { minSlots, maxSlots } = def.timing
      if (TICKS_PER_DAY - earliest < minSlots) continue
      const desired = Number.isFinite(step.slots) ? Math.round(step.slots) : minSlots
      args.slots = Math.min(maxSlots, TICKS_PER_DAY - earliest, Math.max(minSlots, desired))
    }
    // Late arrival shortens the class. Never move the bell or invent a lesson.
    const planned = Number.isInteger(step.startTick) ? Math.max(earliest, step.startTick) : earliest
    if (def.id === 'attend_class') {
      const course = coursesForDay(ctx.day, [ctx.student]).find(c => c.startTick <= planned && planned < c.endTick)
      if (!course) continue
      args.slots = Math.min(Number(args.slots), course.endTick - planned)
    }
    const call = checkCall(ctx, planned, target, def.id, args)
    if (!call.ok || planned + call.slots > TICKS_PER_DAY) continue
    if (Number.isInteger(step.startTick) && step.startTick > earliest && step.startTick + call.slots <= TICKS_PER_DAY) {
      cursor.fillUntil(step.startTick - travel)
    }
    if (cursor.moveTo(target)) cursor.append(def.id, args, typeof step.note === 'string' ? step.note : undefined)
  }
  cursor.fillUntil(TICKS_PER_DAY)
  return cursor.steps
}

export interface BarrierWorld {
  signal?: AbortSignal
  meta: WorldMeta
  students: StudentKernelSnapshot[]
  topology: CampusTopology
  weather: CampusWeather
  replan?: boolean
  requestedDestination?: string
}

export async function runValidationBarrier(world: BarrierWorld, agentIds: readonly string[], planner: PlannerPort, maxRetries = 3): Promise<void> {
  world.meta.barrierStatus = 'planning'
  world.meta.barrierSummary = '正在校验日程'
  const agents = [...new Set(agentIds)].map(id => {
    const student = world.students.find(person => person.id === id)
    if (!student) throw new Error(`未找到学生 ${id}`)
    return student
  })
  const limit = Math.max(1, Number.isFinite(maxRetries) ? Math.trunc(maxRetries) : 3)
  const plans = await Promise.all(agents.map(async student => {
    const { id, name, dorm, hunger, energy } = student
    const currLocale = student.interruptedTrip?.fromLocale ?? student.locale
    const ctx: PlannerContext = {
      student: { id, name, dorm, hunger, energy, major: student.major }, day: world.meta.day, currTick: world.meta.tickInDay,
      currLocale, weather: world.weather, topology: world.topology,
      interruptedTrip: student.interruptedTrip && { ...student.interruptedTrip },
      nearbyAgentIds: world.students.filter(other => other.id !== id && other.locale === currLocale && !other.destination).map(other => other.id),
      requestedDestination: world.requestedDestination,
      activityOptions: student.activityOptions && structuredClone(student.activityOptions),
      hobbies: student.persona?.hobbies,
    }
    let errors: ValidationIssue[] | undefined
    let schedule: ScheduleStep[] = []
    for (let attempt = 1; attempt <= limit; attempt++) {
      try {
        schedule = world.replan || ctx.interruptedTrip
          ? await planner.replanRemaining(ctx, errors)
          : await planner.planDay(ctx, errors)
        world.signal?.throwIfAborted()
        if (Array.isArray(schedule)) schedule = schedule.map(normalizeStepDuration)
        const result = validateSchedule({ ...ctx, schedule })
        if (result.ok) return { student, schedule, errors, attempts: attempt, repaired: false }
        errors = result.issues
      } catch (err) {
        world.signal?.throwIfAborted()
        const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '规划器未提供错误说明'
        errors = [{ stepIndex: -1, code: 'planner_failed', message: `规划失败，请重新提交完整日程。原因：${detail}` }]
      }
    }
    schedule = repairSchedule({ ...ctx, schedule })
    const final = validateSchedule({ ...ctx, schedule })
    if (!final.ok) throw new Error(`修复日程未通过校验：${final.issues.map(issue => issue.message).join('；')}`)
    return { student, schedule, errors, attempts: limit, repaired: true }
  }))

  // Commit only once every participant has passed, including repaired schedules.
  world.signal?.throwIfAborted()
  for (const { student, schedule, errors, attempts } of plans) {
    student.schedule = schedule
    student.activeStepIndex = 0
    student.validationAttempts = attempts
    student.lastValidationErrors = errors ?? []
  }
  const repaired = plans.filter(plan => plan.repaired).length
  world.meta.barrierSummary = repaired ? `${plans.length} 人日程就绪，其中 ${repaired} 人已修复` : `${plans.length} 人日程校验通过`
  world.meta.barrierStatus = 'ready'
}
