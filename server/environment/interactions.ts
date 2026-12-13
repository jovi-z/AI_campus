import { maxVisitSlots, type CampusActivity } from '../../src/shared/activities'
import type { ScheduleStep, StudentKernelSnapshot as Student } from '../../src/shared/simContracts'
import type { MemoryStore } from '../memoryStore'
import { activitiesAt, calendar, description, expired, postedAt, type EnvironmentState } from './calendar'
import { inspectable, readActivity, recordVisit } from './perception'

/** Use the same clock, venue and personal proof for the visible action,
 * in-progress effects and the final attendance record. */
export function visitAt(state: EnvironmentState, s: Student, step: ScheduleStep, day: number, tick: number) {
  if (step.eventId !== 'join_activity' || s.locale !== step.locale || step.args.appointment_id) return
  const a = activitiesAt(state, day, tick).find(item => item.id === step.args.activity_id && item.locale === s.locale)
  if (!a) return
  if (a.phase === 'cancelled') return { activity: a, failed: description(a) }
  const option = s.activityOptions?.some(o => o.action === 'join_activity' && o.id === a.id && o.locale === a.locale &&
    o.day <= day && day <= o.untilDay && o.startTick <= step.startTick && step.endTick <= o.endTick)
  const informed = s.knownFacts?.some(f => f.id === a.id && f.kind === 'activity' && f.activity &&
    f.status !== 'heard' && (f.day < day || f.day === day && f.tick <= step.startTick))
  if (!option || !informed || !Number.isInteger(step.slots) || step.slots < 1 ||
      step.slots > maxVisitSlots(a.id) || step.endTick - step.startTick !== step.slots) return
  const failed = state.visited.includes(s.id + '/' + a.id) ? '今天已经参加过了。' :
    a.phase !== 'live' || step.startTick < a.startTick || step.endTick > a.endTick ? '到的时候不在开放时间。' :
    a.remaining === 0 ? '店员说今天的限定饮品已经卖完了。' : undefined
  return { activity: a, failed }
}

/** Actual stock and weather are checked at execution, never queried by dry-run
 * planning. Completion, not submitting a tool call, consumes a serving. */
export function interact(state: EnvironmentState, s: Student, step: ScheduleStep, day: number, tick: number, memory: MemoryStore) {
  const { locale, eventId } = step
  if (s.locale !== locale || tick !== step.endTick) return
  const record = (summary: string, details: Record<string, unknown>) =>
    memory.recordEnvironment(s.id, { day, tick, locale, eventId, summary, details },
      [memory.dayId(s.id, day), s.id, eventId, tick].join('/'))
  if (eventId === 'join_activity') {
    const visit = visitAt(state, s, step, day, tick - 1)
    if (!visit) return record('到了现场，没有找到能参加的活动。', { attended: false })
    const { activity: a, failed } = visit
    if (a.phase === 'cancelled') readActivity(s, a, day, tick)
    if (!failed) {
      state.visited.push(s.id + '/' + a.id)
      if (a.kind === 'drink') state.sold++
    }
    const text = failed ?? experience(a, step.slots)
    recordVisit(s, a, day, tick, text, !failed)
    return record(text, { activityId: a.id, attended: !failed, ...(!failed && { slots: step.slots }),
      ...(a.kind === 'drink' && !failed && { drink: a.title }) })
  }
  if (eventId === 'inspect_activity') {
    const found = activitiesAt(state, day, tick).filter(a => inspectable(a, locale) && !expired(a, day, tick))
    s.activityOptions = s.activityOptions?.filter(o => o.action !== 'inspect_activity' || o.locale !== locale)
    for (const a of found) readActivity(s, a, day, tick, locale)
    return record(found.map(a => a.title + ' · ' + description(a)).join(' ') || '仔细看了一圈，没发现新的活动告示。',
      { notices: found.map(a => a.id) })
  }
}

function experience(a: CampusActivity, slots: number) {
  const duration = slots * 10 + '分钟'
  if (a.kind === 'lecture') return '在教学楼听了' + duration + '方砚老师的讲座《一扇窗的四季》，主题是从窗户看校园建筑。'
  if (a.kind === 'reading-club') return '在图书馆窗边参加了' + duration + '读书会，听大家分享最近读过的书。'
  if (a.kind === 'running-club') return '在操场参加了' + duration + '跑团活动，跟着队伍慢跑。'
  if (a.kind === 'drink') return '尝了' + a.title + '，闻得到桂花香，入口有椰奶的甜味。'
  if (a.kind === 'exhibition') return '逛了《' + a.title + '》，在一张镜湖倒影的照片前停了下来。'
  return '在操场听了' + duration + '的歌，草坪上有人跟着打拍子。'
}

export function discoverAtFinish(state: EnvironmentState, s: Student, step: ScheduleStep, day: number, tick: number) {
  const board = step.eventId === 'read_bulletin_board'
  const menu = step.eventId === 'drink_at_cafe'
  if ((!board && !menu) || s.locale !== step.locale || tick !== step.endTick) return
  for (const a of activitiesAt(state, day, tick)) {
    const visible = board ? postedAt(a, step.locale) : a.kind === 'drink' && a.locale === step.locale
    if (visible && !expired(a, day, tick)) readActivity(s, a, day, tick, step.locale)
  }
}

/** Only validate the submitted intent. Never reveal whether a named event
 * really exists, and allow waiting for it or preparing notes. */
export function idleClaimsVisit(reason: unknown, note?: string) {
  return [reason, note].some(text => typeof text === 'string' && text.split(/[，,。；;]/).some(part => {
    if (/等候|等待|等.*(?:开始|开场|集合)|准备|筹备|整理|回顾|打听|了解|海报|公告|通知|预告|(?:没|不|未)(?:有|能)?(?:去|听|参加)/.test(part)) return false
    return /(?:听|参加|出席|参与|看|逛|加入|跟着|跟随).{0,14}(?:讲座|方砚|一扇窗的四季|读书会|跑团|歌会|摄影展)|(?:讲座|读书会|跑团|歌会|摄影展)(?:现场|活动|签到|听讲|共读|慢跑)|^(?:听讲|(?:公共)?讲座|读书会|跑团|歌会|摄影展)$/.test(part.trim())
  }))
}

/** The ordinary cafe event allows free text. It must not bypass limited stock. */
export function isSpecialOrder(step: Pick<ScheduleStep, 'eventId' | 'args'>, day: number) {
  if (step.eventId !== 'drink_at_cafe' || typeof step.args.drink !== 'string') return false
  const request = step.args.drink.replace(/[\s·、，]/gu, '')
  return calendar(day).some(a => a.kind === 'drink' && request.includes(a.title))
}
