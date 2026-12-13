import type { EnvironmentMemory, MemoryStore } from './memoryStore'
import { calendar } from './environment/calendar'

export function attended(event: EnvironmentMemory) {
  return event.eventId === 'join_activity' && !event.details.appointmentId && event.details.attended === true &&
    (event.details.status === undefined || event.details.status === 'completed')
}

// Match only campus event subjects. A reference to the venue alone is not
// evidence that the student is talking about a particular event.
function subject(text: string) {
  if (/讲座|听讲|方砚|一扇窗的四季/.test(text)) return 'lecture'
  if (/读书会/.test(text)) return 'reading-club'
  if (/跑团/.test(text)) return 'running-club'
  if (/歌会|草坪听歌|操场听歌|操场听了歌/.test(text)) return 'concert'
  if (/摄影展|照片展|校园影展|看展/.test(text)) return 'exhibition'
  if (/限定饮品|桂花生椰|咖啡厅新品/.test(text)) return 'drink'
}

/** A spoken claim needs evidence from this student's log, including for a
 * short answer such as "我去了" following a question about a lecture.
 * Nothing from the private event calendar is exposed to the model. */
export function unsupportedAttendance(memory: MemoryStore, speakerId: string, text: string,
    context: readonly { text: string }[], day: number, tick: number) {
  const reply = /^(?:嗯|对|是啊|是的|那天|昨天|刚才|上周)*我?(?:也|都|刚|已经|上周|昨天|之前|那天)*(?:去了|去过|去听了|去看了|听了|参加了|参加过|尝了|喝了)[啊呀呢啦]*$/
  const topics = new Set<string>()
  let last = context.slice(-4).reverse().map(l => subject(l.text)).find(Boolean)
    ?? (/[？?]/.test(text) ? undefined : subject(text))
  for (const clause of text.split(/[，,。！!]/)) {
    const part = clause.trim()
    const direct = subject(part)
    if (direct) last = direct
    if (!last || /[？?]|吗$|没|未|听说|据说|别人说|听人说|通知|告示|海报|公告|要是|如果|假如/.test(part)) continue
    if (/^(?:他|她|你|同学|有人|大家)/.test(part)) continue
    const specific = /(?:刚|我|上次|昨晚|昨天|那天|今天).{0,8}(?:跟(?:着)?跑团.{0,4}跑|在读书会.{0,6}(?:分享|读|听)|听了.{0,8}(?:讲座|方砚))/.test(part)
    if (reply.test(part) || /老师带(?:着)?我们/.test(part) || specific || direct &&
        /(?:^|我|刚|上次|昨天|那天|现场|周[一二三四五六日])(?:也|都|刚|已经|之前|那天|在|去|路过)*(?:去过|去了|参加过|参加了|听完|听过|听了|看过|看了|看完|逛过|逛了|逛完|喝过|喝了|喝完|尝过|尝了)|刚从.{1,10}(?:回来|出来)|刚在操场听歌/.test(part)) topics.add(last)
  }
  if (!topics.size) return false
  // Use the actual edition when a day is specified. An old visit should not
  // establish attendance at today's event, a cancellation, or another event.
  const date = /今天|刚才|刚刚|刚在|刚从|刚听|刚看|刚逛|刚参加|刚喝/.test(text) ? day : /昨天|昨晚/.test(text) ? day - 1 : undefined
  const week = /这周|本周/.test(text) ? Math.floor((day - 1) / 7) : /上周/.test(text) ? Math.floor((day - 1) / 7) - 1 : undefined
  for (const event of memory.experiences(speakerId)) {
    if (!attended(event) || event.day > day || event.day === day && event.tick > tick ||
        date !== undefined && event.day !== date || week !== undefined && Math.floor((event.day - 1) / 7) !== week) continue
    const activity = calendar(event.day).find(a => a.id === event.details.activityId)
    const topic = activity?.kind ?? subject(event.summary)
    if (topic) topics.delete(topic)
  }
  return topics.size > 0
}
