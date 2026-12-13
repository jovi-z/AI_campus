import { meetingPlace } from '../src/shared/experience'
import type { EnvironmentMemory, MemoryStore } from './memoryStore'

export function meetingsWith(memory: MemoryStore, selfId: string, peerId: string, day: number, tick: number) {
  return memory.experiences(selfId).filter(e => {
    const ids = e.details.participantIds
    return (e.day < day || e.day === day && e.tick <= tick) && e.details.appointmentId &&
      Array.isArray(ids) && ids.includes(selfId) && ids.includes(peerId) &&
      ['completed', 'missed', 'cancelled'].includes(String(e.details.status))
  }).sort((a, b) => b.day - a.day || b.tick - a.tick)
}

export function classContext(memory: MemoryStore, selfId: string, peerId: string, day: number, tick: number) {
  // Compare actual attendance internally. Never expose another student's timetable or notes.
  function lessons(id: string) {
    const ids = new Set<string>()
    for (const e of memory.experiences(id, day)) {
      if (e.day !== day || tick < e.tick || tick - e.tick > 3) continue
      if (e.eventId === 'class_attendance' && ['attended', 'partial', 'late'].includes(String(e.details.status))
        && typeof e.details.courseId === 'string') ids.add(e.details.courseId)
      if (e.eventId === 'attend_class' && Array.isArray(e.details.courses)) {
        for (const c of e.details.courses) if (typeof c?.id === 'string' && (c.endTick === undefined ||
          c.endTick <= tick && tick - c.endTick <= 3)) ids.add(c.id)
      }
    }
    return ids
  }
  const mine = lessons(selfId)
  if (!mine.size) return 'unknown'
  const theirs = lessons(peerId)
  if (!theirs.size) return 'unknown'
  return [...mine].some(id => theirs.has(id)) ? 'same' : 'different'
}

export function assumesSameLesson(line: string) {
  return /咱(?:们|俩)|我们/.test(line) && /刚才那节课|这节课|刚上的课|一起上课|同一节课/.test(line)
    || /(?:老师|刚才|黑板|板书|那段|那页|那块).{0,14}你.{0,4}(?:记全|记下|抄|听懂|听清|记完)|你.{0,6}(?:记全|抄完|记下).{0,8}(?:板书|黑板)|那(?:块|页|段)我(?:也)?没(?:记|抄)全/.test(line)
}

const venueWords: Record<string, RegExp> = {
  outdoor_sports_field: /操场|跑道/, outdoor_mirror_lake: /镜湖|湖边/, indoor_dining_hall: /食堂/,
  indoor_library: /图书馆|馆里/, indoor_flower_cafe: /咖啡厅|咖啡店/, outdoor_plaza_01: /广场/,
  indoor_teaching_building: /教学楼/,
}

// “从广场过去” describes the route. “在广场等你” names a meeting point.
export function meetingPoint(line: string) {
  for (const clause of line.split(/[。！？，,!？?]/)) {
    if (/从|路过|经过|别在|不在|没在|上次|昨天/.test(clause) ||
      !/(?:等你|等我|碰面|碰头|会合|汇合|集合|见[吧啦哦啊呀]?$)/.test(clause)) continue
    const place = Object.entries(venueWords).find(([, pattern]) => pattern.test(clause))
    if (place) return place[0]
  }
}

export function meetingConflict(meetings: EnvironmentMemory[], day: number, line: string, context: readonly { text: string }[]) {
  const last = context.at(-1)?.text ?? ''
  const photos = /拍(?:下|到|好|着|完)了|拍了[一二三四五六七八九十两几\d]+张|照片(?:已经|都)?拍好了/.test(line)
  if (photos && !/[?？]|吗|没|还想|打算|听说|要是/.test(line) && meetings.some(e =>
    e.details.status === 'completed' && e.eventId === 'exercise_or_walk_together' &&
    /照片|拍|新芽/.test(String(e.details.plannedTitle ?? e.summary)) &&
    /新芽|照片|拍照|那几张|操场|我们|咱俩/.test(line + last))) return '只能确认见面，暂无拍照成果记录，别猜数量'
  if (!/(?:没|未)(?:能|有)?(?:去成|赶上约|赴约|见到你|到场)|(?:放了你鸽子|爽约了)/.test(line)
      || /如果|要是|差点|以为|是不是|你没|你也没|听说/.test(line)) return false
  const text = line + ' ' + last
  const date = /昨天|昨晚|昨早/.test(line) ? day - 1 : /前天/.test(line) ? day - 2 : day
  const venue = Object.entries(venueWords).find(([, pattern]) => pattern.test(text))?.[0]
  const period = /早上|上午|今早|昨早/.test(line) ? [0, 72] : /下午/.test(line) ? [78, 108]
    : /晚上|昨晚|今晚/.test(line) ? [108, 145] : undefined
  if (!venue && !period && !/赴约|爽约|约好|见到你|放了你鸽子/.test(text)) return false
  if (/讲座|读书会|跑团|歌会|摄影展/.test(text)) return false
  const matching = meetings.filter(e => {
    const start = typeof e.details.startTick === 'number' ? e.details.startTick : e.tick - 1
    return e.day === date && (!venue || e.locale === venue) && (!period || start >= period[0] && start < period[1])
  })
  if (matching.length && matching.every(e => e.details.status === 'completed')) {
    return '双方实际已在' + meetingPlace(matching[0].locale) + '见面，只确认赴约，其他成果未知'
  }
  return false
}

export function greetingIssue(line: string, tick: number) {
  if (/^(?:嗨[，,])?(?:早安|早上好|早[呀啊哦！!。，,~～\s]|早$)/.test(line) && (tick < 24 || tick >= 66)
    || /^中午好/.test(line) && (tick < 66 || tick >= 84)
    || /^下午好/.test(line) && (tick < 78 || tick >= 108)
    || /^晚上好/.test(line) && (tick < 108 && tick >= 24)) return '问候与当前时段不符，请自然接话'
}
