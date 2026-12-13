import { campusEventRegistry, matchesLocale } from '../src/events'
import { coursesForDay } from '../src/shared/timetable'
import { HUNGRY, LOW_ENERGY } from '../src/shared/studentNeeds'
import { hobbyActions, hobbyAvailable, hobbyByDorm, hobbySlots, interestsOf } from '../src/shared/hobbies'
import {
  TICKS_PER_DAY, type PlannerContext, type PlannerPort, type ScheduleStep, type ValidationIssue,
} from '../src/shared/simContracts'
import type { EnvironmentMemory } from './memoryStore'
import { isCurrentDish, mealAt } from './worldState'
import { completedMeal, mealEvent, mealGap, repeatsMeal, sameSitting, urgentMeal } from './meals'
import { ScheduleCursor } from './validator'

const library = 'indoor_library'
const cafe = 'indoor_flower_cafe'
const field = 'outdoor_sports_field'
const canteen = 'indoor_dining_hall'
const classroom = 'indoor_teaching_building'

const routines = [
  { topic: '建筑速写', reading: '园林与建筑', drink: '桂花拿铁', afterLunch: library, afternoon: cafe },
  { topic: '算法练习', reading: '推理故事', drink: '冰美式', afterLunch: library, afternoon: field },
  { topic: '植物标本笔记', reading: '自然观察', drink: '茉莉花茶', afterLunch: cafe, afternoon: library },
  { topic: '街区步行调查', reading: '城市生活', drink: '手冲咖啡', afterLunch: field, afternoon: cafe },
  { topic: '现代诗选读', reading: '现代诗', drink: '燕麦拿铁', afterLunch: library, afternoon: cafe },
  { topic: '水质监测作业', reading: '湖泊生态', drink: '柠檬冰茶', afterLunch: field, afternoon: library },
]

interface Visit {
  locale: string
  eventId: string
  args?: ScheduleStep['args']
  duration?: number
  note: string
  after: string
  restSlots?: number
}

/** Each window ends at a campus clock time. A late replan skips elapsed windows. */
function visit(cursor: ScheduleCursor, until: number, activity: Visit) {
  const travel = cursor.ctx.topology.slots_10min[cursor.locale]?.[activity.locale]
  if (!Number.isInteger(travel)) return
  const available = until - cursor.tick - travel
  const timing = campusEventRegistry.get(activity.eventId)!.timing
  const args = { ...activity.args }
  if (timing.kind === 'bounded') {
    if (available < timing.minSlots) return
    args.slots = Math.min(available, timing.maxSlots, activity.duration ?? timing.maxSlots)
  } else if (timing.kind !== 'fixed' || available < timing.slots) {
    return
  }
  if (cursor.moveTo(activity.locale) && cursor.append(activity.eventId, args, activity.note, until)) {
    cursor.fillUntil(Math.min(until, cursor.tick + (activity.restSlots ?? TICKS_PER_DAY)), activity.after)
  }
}

function personalHobby(ctx: PlannerContext) {
  const hobby = hobbyByDorm[ctx.student.dorm]
  if (!hobby || !interestsOf({ hobbies: ctx.hobbies ?? [] }).includes(hobby)) return
  return { hobby, slots: hobbySlots[hobby] }
}

function practice(cursor: ScheduleCursor, until: number) {
  const { ctx } = cursor
  const home = ctx.student.dorm
  const args = personalHobby(ctx)
  const arrival = cursor.tick + ctx.topology.slots_10min[cursor.locale][home]
  if (!args || arrival + args.slots > until || !hobbyAvailable(args.hobby, arrival, args.slots)) return false
  return cursor.moveTo(home) && cursor.append('practice_hobby', args, '回寝室' + hobbyActions[args.hobby], until)
}

function timetable(ctx: PlannerContext): ScheduleStep[] {
  const cursor = new ScheduleCursor(ctx)
  cursor.resumeTrip()
  if (ctx.requestedDestination && ctx.topology.locales.some(place => place.id === ctx.requestedDestination)) {
    if (cursor.moveTo(ctx.requestedDestination)) {
      cursor.append('idle', { slots: 1, reason: '先在这里看看。' }, '临时停留')
    }
  }

  const index = routines.findIndex((_, i) => ctx.student.dorm === 'home_' + String(i + 1).padStart(2, '0'))
  const ordinal = Math.max(0, index)
  const routine = routines[ordinal]
  const offset = ordinal % 2
  const wake = 42 + ordinal % 3
  const home = ctx.student.dorm
  const classes = coursesForDay(ctx.day, [ctx.student])
  const before = (until: number, locale: string) => {
    const next = classes.find(c => c.endTick > cursor.tick)
    return next ? Math.min(until, next.startTick - ctx.topology.slots_10min[locale][classroom]) : until
  }
  const attendThrough = (limit: number) => {
    for (const course of classes) {
      if (course.startTick >= limit || course.endTick <= cursor.tick) continue
      if (course.endTick - cursor.tick - ctx.topology.slots_10min[cursor.locale][classroom] < 2) continue
      cursor.moveTo(classroom)
      cursor.fillUntil(course.startTick, '翻翻讲义，准备上课。')
      cursor.append('attend_class', { slots: course.endTick - cursor.tick }, course.courseName)
    }
  }
  const atHome = (until: number, eventId: string, note: string) => visit(cursor, until, {
    locale: home, eventId, note, args: eventId === 'idle' ? { reason: note } : {}, after: note,
  })
  const meal = (until: number, note: string, food: string) => visit(cursor, before(until, canteen), {
    locale: canteen, eventId: 'eat_at_canteen', args: { meal_note: food }, note, after: '吃好啦，收拾一下餐盘。',
  })
  const activity = (limit: number, locale: string, note: string) => {
    const until = before(limit, locale)
    if (locale === library) {
      const args = (ctx.day + ordinal) % 2 ? { mode: 'study', topic: routine.topic } : { mode: 'read', topic: routine.reading }
      visit(cursor, until, { locale, eventId: 'study_in_library', args, note, after: '把刚刚读到的要点记下来。' })
    } else if (locale === cafe) {
      visit(cursor, until, { locale, eventId: 'drink_at_cafe', args: { drink: routine.drink },
        duration: 2 + ordinal % 3, note, after: '看看窗边的花，顺手整理一下笔记。' })
    } else {
      visit(cursor, until, { locale, eventId: 'jog_at_sports_field', duration: 3 + ordinal % 3,
        note, after: '跑完了，在场边拉伸、喝口水。' })
    }
  }

  atHome(wake, 'sleep_in_dorm', '夜间休息')
  const breakfastEnd = before(50 + offset, canteen)
  atHome(Math.min(wake + 2, breakfastEnd - 2 - ctx.topology.slots_10min[home][canteen]), 'idle', '起床洗漱，带好今天要用的书。')
  meal(breakfastEnd, '早餐', ordinal % 2 ? '青菜汤面' : '豆浆和包子')
  activity(59, library, '早间自习')
  attendThrough(72)
  activity(70, library, '整理学习笔记')
  meal(76 + offset, '午餐', ordinal % 2 ? '番茄鸡蛋盖饭' : '菌菇米线')
  activity(89, routine.afterLunch, '午后安排')
  attendThrough(102)
  const places = [...new Set([routine.afternoon, field, cafe, library])]
  const missing = () => places.find(locale => !cursor.steps.some(s => s.locale === locale &&
    ['study_in_library', 'jog_at_sports_field', 'drink_at_cafe'].includes(s.eventId)))
  for (const end of [99, 106]) activity(end + offset, missing() ?? routine.afternoon, '下午活动')
  meal(113 + offset, '晚餐', ordinal % 2 ? '时蔬炒饭' : '小馄饨')
  if (missing()) activity(119, missing()!, '晚饭后的自由时间')
  if (!practice(cursor, 129)) activity(127 + offset, ordinal % 2 ? cafe : library, '晚间放松')
  atHome(133 + offset, 'idle', '洗漱、整理书包，准备休息。')
  atHome(TICKS_PER_DAY, 'sleep_in_dorm', '回寝就寝')
  cursor.fillUntil(TICKS_PER_DAY)
  return cursor.steps
}

interface MockPlannerOptions {
  /** For tests only. Infinity exercises the barrier's deterministic repair. */
  invalidAttempts?: number
  onAttempt?: (ctx: PlannerContext, previousErrors?: ValidationIssue[]) => void
}

export class MockPlanner implements PlannerPort {
  private readonly attempts = new WeakMap<PlannerContext, number>()

  constructor(private readonly options: MockPlannerOptions = {}) {}

  planDay(ctx: PlannerContext, previousErrors?: ValidationIssue[]): ScheduleStep[] {
    return this.propose(ctx, previousErrors)
  }

  replanRemaining(ctx: PlannerContext, previousErrors?: ValidationIssue[]): ScheduleStep[] {
    return this.propose(ctx, previousErrors)
  }

  private propose(ctx: PlannerContext, previousErrors?: ValidationIssue[]): ScheduleStep[] {
    this.options.onAttempt?.(ctx, previousErrors)
    const schedule = timetable(ctx)
    if (this.options.invalidAttempts) {
      const attempt = previousErrors ? (this.attempts.get(ctx) ?? 0) + 1 : 1
      this.attempts.set(ctx, attempt)
      if (attempt <= this.options.invalidAttempts && schedule.length) schedule[0].startTick++
    }
    return schedule
  }
}

/** Work from the student's own leads. Inspecting a notice ends the segment so
 * the next decision can use what they actually read, including a closed venue. */
function activityWindows(ctx: PlannerContext, freeUntil: (locale: string) => number) {
  if (!ctx.activityOptions?.length || ctx.requestedDestination || ctx.student.energy <= LOW_ENERGY ||
      ctx.student.hunger >= HUNGRY || ctx.currTick < 42) return []
  return ctx.activityOptions.flatMap(option => {
    if (ctx.day < option.day || ctx.day > option.untilDay) return []
    const event = campusEventRegistry.get(option.action)
    if (!event || !matchesLocale(event.scope, option.locale) || (option.action === 'join_activity' && !option.id)) return []
    const travel = ctx.topology.slots_10min[ctx.currLocale]?.[option.locale]
    if (!Number.isInteger(travel) || travel < 0) return []
    // Seeing a poster doesn't mean everyone will cross campus to attend.
    if (option.action === 'join_activity' && option.interest < (travel ? 64 : 59)) return []
    const arrival = ctx.currTick + travel
    const start = Math.max(arrival, option.startTick)
    const until = Math.min(option.endTick, freeUntil(option.locale))
    if (start >= until) return []
    return [{ option, start, until, wait: start - arrival }]
  }).sort((a, b) => b.option.interest - a.option.interest || a.until - b.until)
}

function attend(cursor: ScheduleCursor, window: ReturnType<typeof activityWindows>[number]) {
  const { option, start, until } = window
  cursor.moveTo(option.locale)
  cursor.fillUntil(start, '稍等一会儿就开始了。')
  if (option.action === 'inspect_activity') {
    cursor.append(option.action, {}, '去现场看看具体写了什么。')
  } else {
    const duration = option.locale === cafe ? 2 : option.interest >= 80 ? 4 : 3
    const slots = Math.min(duration, until - start)
    cursor.append(option.action, { activity_id: option.id, slots }, option.title)
  }
}

type Courses = readonly { targetStudentIds: string[]; startTick: number; endTick: number; courseName: string }[]
const meals = [[42, 54], [66, 81], [102, 117]]

function reachableCourse(ctx: PlannerContext, courses: Courses, leaveBy = TICKS_PER_DAY) {
  const arrival = ctx.currTick + ctx.topology.slots_10min[ctx.currLocale][classroom]
  return courses.find(course => course.startTick < 135 && course.targetStudentIds.includes(ctx.student.id) &&
    Math.min(course.endTick, leaveBy) - Math.max(course.startTick, arrival) >= 2)
}

/** A gap may precede a promise. Leave enough time for both walks, and never
 * treat a reservation as a meal that the student has already eaten. */
export function planMealSegment(ctx: PlannerContext, schedule: readonly ScheduleStep[], courses: Courses = [],
    experiences?: readonly EnvironmentMemory[]): ScheduleStep[] {
  const { currTick: now, day, topology: { slots_10min: travel } } = ctx
  if (now < 42 || now >= 135 || ctx.requestedDestination || ctx.interruptedTrip) return []
  const urgent = urgentMeal(ctx.student.hunger, now)
  // An invitation can consume the whole lunch break. Look for an actual
  // breakfast and check for completed meals before offering a late lunch.
  const delayedLunch = now >= 81 && now < 90 && experiences?.some(e =>
    completedMeal(e, day, now) && mealAt(e.tick - 2) === 'breakfast')
  if (!urgent && !delayedLunch && !meals.some(([start, stop]) => start <= now && now < stop)) return []
  const arrival = now + travel[ctx.currLocale][canteen]
  const period = mealAt(arrival)
  const ateRecently = (end: number, meal: unknown) => end <= now &&
    (arrival - end < mealGap || (!urgent && meal === period))
  // Action results survive replanning, manual reflection and restart. Callers
  // without a memory store can still use the executed prefix of the schedule.
  const eaten = experiences
    ? repeatsMeal(arrival, ctx.student.hunger, experiences.filter(e => completedMeal(e, day, now)))
    : schedule.some(s => mealEvent(s.eventId) && (!('status' in s) || s.status === 'completed') &&
      s.endTick - s.startTick >= 2 && ateRecently(s.endTick, mealAt(s.startTick)))
  if (eaten) return []
  const future = schedule.filter(s => s.startTick >= now && !('status' in s && s.status === 'cancelled'))
  if (future.some(s => mealEvent(s.eventId) && sameSitting(s.startTick, arrival, urgent))) return []
  const anchor = future[0]
  const course = reachableCourse(ctx, courses)
  const until = Math.min(135, anchor ? anchor.startTick - travel[canteen][anchor.locale] : 135,
    course ? course.startTick - travel[canteen][classroom] : 135)
  const cursor = new ScheduleCursor(ctx)
  if (!cursor.moveTo(canteen)) return []
  const dish = ctx.goals?.find(g => g.day === day && g.status === 'pending' && g.eventId === 'eat_at_canteen' &&
    isCurrentDish(g.factId, day, cursor.tick))
  if (!cursor.append('eat_at_canteen', { ...dish?.args },
      dish?.title ?? (urgent ? '已经很饿了，先到食堂补餐' : delayedLunch ? '午休时没顾上，先去吃午饭。' : '去窗口看看今天吃什么'), until)) return []
  return cursor.steps
}

/** Deterministic offline decision for one open window. A future commitment always gets its walk. */
export function planFallbackSegment(ctx: PlannerContext, schedule: readonly ScheduleStep[], courses: Courses = [],
    experiences?: readonly EnvironmentMemory[]): ScheduleStep[] {
  const food = planMealSegment(ctx, schedule, courses, experiences)
  if (food.length) return food
  const cursor = new ScheduleCursor(ctx)
  cursor.resumeTrip()
  if (ctx.requestedDestination) cursor.moveTo(ctx.requestedDestination)
  const anchor = schedule.find(step => step.startTick >= ctx.currTick && !('status' in step && step.status === 'cancelled'))
  // A late resumed trip can leave only one bedtime slot. Plan the rest of that night
  // in the same segment so validation sees the actual return journey and midnight.
  if (cursor.steps.length && (anchor || cursor.tick < 135)) return cursor.steps
  const departBy = (locale: string) => anchor
    ? anchor.startTick - ctx.topology.slots_10min[locale][anchor.locale] : TICKS_PER_DAY
  // Don't turn an evening commitment into a morning walk followed by hours
  // of waiting. Only the final walk and short wait belong to the appointment.
  if (anchor && (cursor.tick >= 135 || departBy(cursor.locale) - cursor.tick <= 6)) {
    cursor.moveTo(anchor.locale)
    cursor.fillUntil(Math.min(anchor.startTick, cursor.tick + 9), '提前到附近，顺便整理一下笔记。')
    const appointmentId = anchor.args.appointment_id ?? anchor.approachForAppointmentId
    if (typeof appointmentId === 'string') {
      for (const step of cursor.steps) step.approachForAppointmentId = appointmentId
    }
    return cursor.steps
  }

  if (cursor.tick >= 135) {
    cursor.moveTo(ctx.student.dorm)
    if (cursor.tick === TICKS_PER_DAY - 1 && cursor.locale === ctx.student.dorm) {
      cursor.steps.push({ startTick: cursor.tick, endTick: TICKS_PER_DAY, slots: 1,
        locale: cursor.locale, eventId: 'sleep_in_dorm', args: { slots: 1 }, note: '睡到明早' })
    } else cursor.fillUntil(TICKS_PER_DAY)
    return cursor.steps
  }
  const end = Math.min(ctx.currTick + 12, 135)
  const nextCourse = reachableCourse(ctx, courses, departBy(classroom))
  const arrival = cursor.tick + ctx.topology.slots_10min[cursor.locale][classroom]
  const upcoming = nextCourse && nextCourse.startTick <= arrival + 2 ? nextCourse : undefined
  // Don't pad a free activity with idle time into the next meal, or leave too
  // little time to walk to a class just outside this planning window.
  const nextMeal = meals.find(([start]) => start > ctx.currTick)?.[0] ?? 135
  const freeUntil = (locale: string) => Math.min(nextMeal, departBy(locale),
    nextCourse ? nextCourse.startTick - ctx.topology.slots_10min[locale][classroom] : 135)
  const pending = ctx.goals?.filter(g => g.day === ctx.day && g.status === 'pending') ?? []
  const windows = activityWindows(ctx, freeUntil)
  const ready = windows.find(w => w.wait <= 2)
  // Shorten optional plans before an upcoming start instead of waiting at the venue for hours.
  const later = windows.find(w => w.wait > 2 && w.option.interest >= 70)
  const leaveBy = (locale: string) => Math.min(end, freeUntil(locale),
    later ? later.start - ctx.topology.slots_10min[locale][later.option.locale] : end)
  if (ready && (upcoming || ready.option.endTick <= end || !pending.length)) {
    attend(cursor, ready)
  } else if (upcoming) {
    cursor.moveTo(classroom)
    cursor.fillUntil(upcoming.startTick, '提前翻翻讲义。')
    const available = Math.min(upcoming.endTick, departBy(classroom)) - cursor.tick
    cursor.append('attend_class', { slots: Math.min(9, available) }, upcoming.courseName)
  } else if (ctx.student.energy <= LOW_ENERGY) {
    visit(cursor, leaveBy(ctx.student.dorm), { locale: ctx.student.dorm, eventId: 'sleep_in_dorm', duration: 4,
      note: '有点累，先补个觉。', after: '慢慢醒醒神。', restSlots: 1 })
  } else {
    // A new interest waits for a real free window. Don't displace a walk, meal,
    // class, sleep or reserved appointment, or assume the goal is already done.
    for (const goal of pending) {
      if (goal.eventId === 'eat_at_canteen') continue
      if (goal.eventId === 'practice_hobby') {
        if (practice(cursor, leaveBy(ctx.student.dorm))) return cursor.steps
        continue
      }
      visit(cursor, leaveBy(goal.locale), { locale: goal.locale, eventId: goal.eventId, args: goal.args,
        duration: 4, note: goal.title, after: '歇一会儿，想想接下来的安排。' })
      if (cursor.steps.length) return cursor.steps
    }
    if (ready) {
      attend(cursor, ready)
      return cursor.steps
    }
    const practiced = experiences?.some(e => e.day === ctx.day && (e.eventId === 'practice_hobby' ||
      e.eventId === 'hobby_together' && e.details.status === 'completed' && e.details.hobby === hobbyByDorm[ctx.student.dorm])) ??
      schedule.some(s => s.eventId === 'practice_hobby' && s.endTick <= ctx.currTick)
    const weekend = (ctx.day - 1) % 7 >= 5
    const ordinal = Number(ctx.student.id.slice(-2)) || 0
    const freeTime = (weekend ? 60 : 104) + (ordinal + ctx.day) % 3 * 3
    if (cursor.tick >= freeTime && !practiced && ctx.student.energy > 25 && ctx.student.hunger < 70 &&
        practice(cursor, leaveBy(ctx.student.dorm))) return cursor.steps
    if (cursor.tick >= 114 && cursor.locale === ctx.student.dorm) {
      cursor.fillUntil(leaveBy(cursor.locale), '在寝室整理东西，放松一会儿。')
      return cursor.steps
    }
    // Avoid shuttling across campus for a second notice or another run.
    // Longer study blocks leave room for a real break and fewer walks.
    const index = ordinal + Math.floor(ctx.currTick / 10) + ctx.day
    const done = (eventId: string) => schedule.some(s => s.eventId === eventId && s.endTick <= cursor.tick)
    const options: [string, string, number][] = [
      [library, 'study_in_library', 8 + index % 3],
      [cafe, 'drink_at_cafe', 3 + index % 2],
      [field, 'jog_at_sports_field', 3 + ordinal % 3],
      ['outdoor_plaza_01', 'read_bulletin_board', 1],
    ]
    const travel = ctx.topology.slots_10min[cursor.locale]
    const nearby = options.slice(index % options.length).concat(options.slice(0, index % options.length))
    // In a short gap, compare time spent at the destination with the detour.
    // Preserve the student's preferred order when there's a longer break.
    if (leaveBy(cursor.locale) - cursor.tick < 8) nearby.sort(([a], [b]) => travel[a] - travel[b])
    for (const [locale, eventId, duration] of nearby) {
      if (locale !== library && done(eventId)) continue
      if (locale === field && (ctx.student.energy < 40 || cursor.tick >= 123 ||
          (hobbyByDorm[ctx.student.dorm] !== 'sport' && (ctx.day + ordinal) % 3 !== 0))) continue
      if (locale === cafe && cursor.tick >= 120) continue
      if (locale === 'outdoor_plaza_01' && travel[locale] > 1) continue
      if (cursor.tick >= 126 && travel[locale] > 0) continue
      const available = leaveBy(locale) - cursor.tick - travel[locale]
      if (travel[locale] && available < travel[locale] + Math.min(3, duration)) continue
      // Decide how to use an existing library break without changing the
      // destination or learning a title before the student reaches the shelf.
      let args: ScheduleStep['args'] | undefined
      if (locale === library) {
        const routine = routines[ordinal - 1]
        const alreadyRead = experiences?.some(e => e.day === ctx.day && e.eventId === eventId && e.details.book)
        const freeReading = available >= 3 && !alreadyRead &&
          ((ctx.day + ordinal) % 2 === 0 || ctx.hobbies?.some(h => /阅读|读书|诗|文学/.test(h)))
        args = freeReading ? { mode: 'read', topic: routine?.reading ?? '课外阅读' }
          : { mode: 'study', topic: routine?.topic ?? '课堂笔记' }
      }
      visit(cursor, leaveBy(locale), { locale, eventId, duration, args,
        note: args?.mode === 'read' ? '课余选书阅读' : locale === library ? '整理课堂笔记' : '课余安排',
        after: '收拾一下，想想接下来去哪。', restSlots: later ? undefined : 2 })
      if (cursor.steps.length) break
    }
  }
  if (!cursor.steps.length) cursor.fillUntil(leaveBy(cursor.locale))
  return cursor.steps
}
