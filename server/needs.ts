import { campusEventRegistry } from '../src/events'
import type { PlannerContext, ScheduleStep } from '../src/shared/simContracts'
import { LOW_ENERGY } from '../src/shared/studentNeeds'
import type { CampusCourse } from '../src/shared/timetable'
import { mealEvent, sameSitting, urgentMeal } from './meals'
import type { EnvironmentMemory } from './memoryStore'
import { planMealSegment } from './mockPlanner'
import { endLocale, ScheduleTools } from './scheduleTools'
import { ScheduleCursor } from './validator'

function locked(step: ScheduleStep) {
  return step.args.appointment_id || step.approachForAppointmentId || step.eventId === 'attend_class' ||
    step.eventId === 'sleep_in_dorm' || step.eventId === 'resume_move'
}

/** A short rest is often enough. For exhaustion prefer a nap if both walks
 * fit before the next meal, commitment or class (even one not yet planned). */
function rest(ctx: PlannerContext, future: ScheduleStep[], courses: CampusCourse[]): ScheduleStep[] {
  const { currTick, currLocale, student, topology } = ctx
  const next = future.find(s => locked(s) || mealEvent(s.eventId))
  const course = courses.find(c => c.endTick > currTick && c.targetStudentIds.includes(student.id))
  const travel = topology.slots_10min
  const until = (from: string) => Math.min(135, next ? next.startTick - travel[from][next.locale] : 135,
    course ? course.startTick - travel[from][course.locale] : 135)
  const cursor = new ScheduleCursor(ctx)
  const walk = travel[currLocale][student.dorm]
  const napSlots = Math.min(4, until(student.dorm) - currTick - walk)
  if (napSlots >= 2 && (currLocale === student.dorm || (student.energy <= 10 && student.energy > walk))) {
    if (!cursor.moveTo(student.dorm)) return []
    cursor.append('sleep_in_dorm', { slots: napSlots }, '太累了，先在寝室补个觉。')
  } else {
    const slots = Math.min(until(currLocale) - currTick, 4)
    if (slots < 1) return []
    const reason = '太累了，先坐下休息一会儿。'
    cursor.append('idle', { slots, reason }, reason)
  }
  return cursor.steps
}

/** Dry-run the whole replacement before interrupting anything. Displace
 * only conflicting optional activities; keep reachable future commitments. */
export function needsBreak(ctx: PlannerContext, schedule: ScheduleStep[], courses: CampusCourse[],
    experiences: EnvironmentMemory[]) {
  const { currTick: now, student, topology } = ctx
  const hungry = urgentMeal(student.hunger, now)
  if ((!hungry && student.energy > LOW_ENERGY) || now < 42 || now >= 135 || ctx.interruptedTrip || ctx.requestedDestination) return
  const future = schedule.filter(s => s.endTick > now)
  const current = future[0]?.startTick <= now ? future[0] : undefined
  if (current) {
    if (locked(current) || mealEvent(current.eventId) || !campusEventRegistry.get(current.eventId)?.interruptible) return
    if (current.eventId === 'move_to') {
      // Once a walk has started, finish it first. Also respect a meal
      // journey that is just about to start at this boundary.
      if (current.startTick < now || current.args.target_locale === 'indoor_dining_hall' ||
          (!hungry && current.args.target_locale === student.dorm)) return
    }
    if (!hungry && (current.eventId === 'idle' || current.eventId === 'drink_at_cafe')) return
  }
  const anchors = future.filter(locked)
  if (courses.some(c => c.targetStudentIds.includes(student.id) && c.startTick <= now && c.endTick > now)) return
  let steps = planMealSegment(ctx, hungry ? anchors : future, courses, experiences)
  if (!steps.length && student.energy <= LOW_ENERGY && current?.eventId !== 'idle' &&
      current?.eventId !== 'drink_at_cafe') steps = rest(ctx, future, courses)
  const last = steps.at(-1)
  if (!last) return
  const eating = mealEvent(last.eventId)
  const reason = eating ? (hungry ? '已经很饿，提前去食堂吃饭。' : '精力不足，趁饭点先吃饭。')
    : '精力不足，先暂停活动休息。'
  let available = last.endTick, locale = endLocale(last)
  const removed: ScheduleStep[] = []
  for (const [i, s] of future.entries()) {
    // Advancing a scheduled solo lunch must also remove its now redundant
    // inbound walk. A shared meal remains a commitment, even when far away.
    const meal = s.eventId === 'move_to' && endLocale(s) === last.locale && s.endTick === future[i + 1]?.startTick
      ? future[i + 1] : s
    const duplicate = eating && meal.eventId === 'eat_at_canteen' && sameSitting(meal.startTick, last.startTick)
    if (duplicate || s.startTick < available + topology.slots_10min[locale][s.locale]) {
      if (locked(s) || (!eating && mealEvent(s.eventId))) return
      removed.push(s)
    } else {
      available = s.endTick
      locale = endLocale(s)
    }
  }
  const draft = new ScheduleTools(ctx, schedule.filter(s => !removed.includes(s)), undefined, experiences)
  if (!draft.execute('plan_schedule_segment', { steps }).ok) return
  for (const step of removed) draft.removed.push({ step, reason })
  return draft
}
