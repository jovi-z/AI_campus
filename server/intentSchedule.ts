import { campusEventRegistry } from '../src/events'
import { maxVisitSlots } from '../src/shared/activities'
import { TICKS_PER_DAY, type ScheduleStep } from '../src/shared/simContracts'
import type { PlanningInput } from './llm/prompts'

type Fields = Record<string, unknown>
const object = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= TICKS_PER_DAY

// A wish to meet someone is fine. Claiming an agreed meeting or actually
// waiting for a person requires the matching appointment in today's draft.
function needsAppointment(step: ScheduleStep, input: PlanningInput) {
  if (step.eventId === 'initiate_chat' || step.eventId === 'join_activity') return false
  const names = Object.values(input.relationships).map(r => r.targetName).filter(Boolean)
  return [step.note, step.args.reason, step.args.meal_note].some(value => {
    if (typeof value !== 'string') return false
    return value.split(/[，。！？；,;!?\n]/).some(part => {
      const text = part.replace(/\s/g, '')
      if (/想约|打算约|试着约|能不能|看看能否|要不要|有机会|如果|没约|不等人|取消|改天|说不定|偶遇/.test(text)) return false
      if (/赴约|有约(?:了|在|定|$)|约好|约定的|饭约|碰头|碰面|会合|汇合/.test(text)) return true
      if (/等(?:等|一等|一下|一会儿?)?(?:人(?:来|到|啊|吧|呢|$)|同学|朋友|室友|他|她|对方|小伙伴|搭子)/.test(text)) return true
      if (/(?:一起|一块儿?|结伴)(?:去|来)?(?:吃|用餐|打饭|跑步|自习|看书|练琴|打球|画画|开黑|喝咖啡)/.test(text)) return true
      return names.some(name => text.includes(name) && /等|见面|碰头|会合|汇合/.test(text))
    })
  })
}

function approachId(step: ScheduleStep, input: PlanningInput) {
  const walking = step.eventId === 'move_to' || step.eventId === 'resume_move'
  if (!walking && step.eventId !== 'idle') return
  const target = walking ? step.args.target_locale : step.locale
  const match = input.schedule.find(anchor => {
    const id = anchor.args.appointment_id
    return typeof id === 'string' && anchor.locale === target && anchor.startTick >= step.endTick &&
      anchor.startTick - step.endTick <= 3 && (!input.appointments || input.appointments.some(a =>
        a.id === id && a.day === input.day && (a.status === 'accepted' || a.status === 'active') &&
        a.startTick === anchor.startTick && a.locale === target && a.participantIds.includes(input.student.id)))
  })
  return match?.args.appointment_id
}

type Prepared = { ok: true; args: unknown } | { ok: false; message: string }

/**
 * Only model output passes through here. The draft still validates the entire
 * concrete schedule transactionally, including old commitments and meal limits.
 * Two clocks keep an old model's submitted sequence separate from actual arrivals.
 */
export function prepareScheduleCall(input: PlanningInput, name: string, args: unknown): Prepared {
  if (!object(args) || (name !== 'plan_schedule_segment' && name !== 'modify_schedule_step')) return { ok: true, args }
  const editing = name === 'modify_schedule_step'
  const orig = editing ? input.schedule.find(s => s.startTick === args.startTick) : undefined
  if (editing && !orig) return { ok: false, message: '请用原日程中的 startTick 指定要修改的步骤。' }
  const items = editing ? [args.step] : args.steps
  if (!Array.isArray(items) || !items.length || items.length > TICKS_PER_DAY) {
    return { ok: false, message: '请提交一段有效的活动列表。' }
  }

  const steps: ScheduleStep[] = []
  let tick = orig?.startTick ?? input.currTick
  let legacyTick = tick
  let locale = orig?.locale ?? input.currLocale
  const append = (eventId: string, slots: number, params: Fields, note?: string) => {
    steps.push({ eventId, locale, startTick: tick, endTick: tick + slots, slots, args: params,
      ...(note ? { note } : {}) })
    tick += slots
  }
  const moveTo = (dest: string, note?: string) => {
    if (locale === dest) return true
    const cost = input.topology.slots_10min[locale]?.[dest]
    if (!positive(cost)) return false
    append('move_to', cost, { target_locale: dest }, note)
    locale = dest
    return true
  }

  const trip = !editing && input.interruptedTrip
  if (trip) {
    append('resume_move', trip.remainingSlots,
      { target_locale: trip.targetLocale, remaining_slots: trip.remainingSlots }, '继续原来的路程')
    if (trip.approachForAppointmentId) steps[0].approachForAppointmentId = trip.approachForAppointmentId
    locale = trip.targetLocale
  }
  if (!editing && input.requestedDestination && !moveTo(input.requestedDestination)) {
    return { ok: false, message: '无法到达指定地点。' }
  }
  const classes = input.world.timetable.filter(c => c.targetStudentIds.includes(input.student.id))
    .sort((a, b) => a.startTick - b.startTick)
  // A correction must not inadvertently consume the walk before class.
  // Explicit absences stay possible, as in the local timetable policy.
  const travel = input.topology.slots_10min
  const absence = items.some(item => object(item) && typeof item.note === 'string' &&
    /缺席|请假|迟到|翘课|不去上课|跳过这节课/.test(item.note) && !/别|避免|怕|不想|以免/.test(item.note))
  const courses = editing || absence ? [] : classes.filter(c => tick + travel[locale][c.locale] <= c.startTick)
  const anchor = editing ? undefined : input.schedule.find(s => s.startTick >= input.currTick)
  for (const [index, item] of items.entries()) {
    const fail = (message: string): Prepared => ({ ok: false, message: `第${index + 1}项：${message}` })
    if (!object(item) || typeof item.eventId !== 'string' ||
        (item.args !== undefined && !object(item.args)) || (item.note !== undefined && typeof item.note !== 'string') ||
        (item.locale !== undefined && typeof item.locale !== 'string')) return fail('请提供有效的活动、地点与参数。')
    const { eventId, note } = item
    const event = campusEventRegistry.get(eventId)
    if (!event) return fail('请从可安排行动中选择 eventId。')
    const params = { ...item.args }
    if (params.appointment_id !== undefined || item.approachForAppointmentId !== undefined) {
      return fail('双人约定与赴约步骤只能由系统登记。')
    }
    let legacyDuration: number | undefined
    if (item.startTick !== undefined || item.endTick !== undefined) {
      if (typeof item.startTick !== 'number' || typeof item.endTick !== 'number' ||
          !Number.isInteger(item.startTick) || !positive(item.endTick - item.startTick) ||
          (!editing && item.startTick !== legacyTick)) return fail(`起止帧无效，应从第 ${legacyTick} 帧连续安排。请省略起止帧，由系统排程。`)
      if (editing) tick = item.startTick
      legacyDuration = item.endTick - item.startTick
      legacyTick = item.endTick
    }

    if (eventId === 'resume_move') {
      if (!trip || index !== 0 || params.target_locale !== trip.targetLocale) return fail('续走由系统根据实际中断路程安排。')
      continue
    }
    if (eventId === 'move_to') {
      if (typeof params.target_locale !== 'string' || !moveTo(params.target_locale, note)) return fail('请核对目的地。')
      continue
    }
    const option = eventId === 'join_activity' ? input.activityOptions?.find(a =>
      a.action === 'join_activity' && a.id === params.activity_id && a.day <= input.day && input.day <= a.untilDay) : undefined
    const places = event.scope.kind === 'locales' ? event.scope.locales : []
    const unique = places.length === 1 ? places[0] : undefined
    const dest = item.locale ?? option?.locale ?? (unique === 'home_*' ? input.student.dorm : unique) ?? locale
    if (editing) locale = dest
    else if (!moveTo(dest)) return fail('无法前往这个地点，请核对活动的地点 ID。')

    let slots = item.durationSlots ?? legacyDuration ?? item.slots ?? params.slots
    let close = TICKS_PER_DAY
    if (event.timing.kind === 'fixed') slots = event.timing.slots
    if (eventId === 'attend_class' || eventId === 'join_activity') {
      const course = classes.find(c => c.endTick > (legacyDuration ? Number(item.startTick) : tick))
      const window = eventId === 'attend_class' ? course : option
      if (!window) return fail('没有对应的课程或今天可参加的活动，请核对安排。')
      if (tick < window.startTick) {
        const wait = window.startTick - tick
        if (editing || wait > 3) return fail('离开始还早，先安排其他活动，最多提前三帧到场等候。')
        append('idle', wait, { slots: wait, reason: eventId === 'attend_class' ? '等上课' : '等活动开始' })
      }
      if (tick >= window.endTick) return fail('抵达时已经结束，请缩短前面的活动。')
      if (eventId === 'attend_class') slots = window.endTick - tick
      else if (option) {
        close = option.endTick
        const maximum = maxVisitSlots(option.id)
        if (slots === undefined) slots = Math.min(maximum, close - tick)
        if (positive(slots) && slots > maximum) return fail(`这个活动最多停留 ${maximum} 帧。`)
      }
    }
    if (!positive(slots)) return fail('请用 durationSlots 填写活动持续的整数帧数。')
    if (eventId !== 'attend_class' && [item.durationSlots, legacyDuration, item.slots, params.slots]
      .some(v => v !== undefined && v !== slots)) return fail('活动时长冲突，固定时长不用填写，可变时长只填 durationSlots。')
    const course = courses.find(c => c.endTick > tick)
    const available = Math.min(
      close,
      anchor ? anchor.startTick - travel[locale][anchor.locale] : TICKS_PER_DAY,
      course && eventId !== 'attend_class' ? course.startTick - travel[locale][course.locale] : TICKS_PER_DAY,
    ) - tick
    if (slots > available && (event.timing.kind !== 'bounded' || eventId === 'attend_class' ||
        available < event.timing.minSlots || slots > event.timing.maxSlots || tick + slots > TICKS_PER_DAY)) {
      return fail('算上步行后与课程、已排日程或当日边界冲突，请减少活动。')
    }
    const duration = Math.min(slots, available)
    if (event.timing.kind === 'bounded') params.slots = duration
    append(eventId, duration, params, note)
    if (legacyDuration === undefined) legacyTick = tick
  }

  if (!steps.length || (editing && steps.length !== 1)) return { ok: false, message: '请提供实际要做的活动。' }
  if (tick > TICKS_PER_DAY || (tick === TICKS_PER_DAY && locale !== input.student.dorm)) {
    return { ok: false, message: '加上路程后超出当日边界，请减少活动或缩短时长。' }
  }
  for (const [index, step] of steps.entries()) {
    if (!needsAppointment(step, input)) continue
    const id = approachId(step, input)
    if (typeof id !== 'string') {
      return { ok: false, message: '今天该时间地点没有可对应的双人约定。请移除等人、赴约或合餐安排，可以自己活动，或当面尝试搭话。' }
    }
    step.approachForAppointmentId = id
    const prior = steps[index - 1]
    if (prior?.eventId === 'move_to' && prior.args.target_locale === step.locale) prior.approachForAppointmentId = id
  }
  return { ok: true, args: editing ? { ...args, step: steps[0] } : { steps } }
}
