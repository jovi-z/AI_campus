import type { KnownFact, StudentKernelSnapshot as Student } from '../src/shared/simContracts'
import { calendar, venues } from './environment/calendar'
import { dishRequest, mealGap, menuCycle } from './meals'
import { shareableFacts } from './motivation'
import type { PublicWorldState } from './worldState'

const menu = menuCycle.flatMap(day => Object.values(day).flat())
const hearsay = /听说|据说|听人说|听同学说|听别人说|有人说|同学说|你说|你提|好像听/
const firstHand = /(?:^|我|刚|刚才|早上|中午|下午|昨天|今天)(?:我|也|都|才|刚|刚刚|已经)*(?:吃了|吃的|吃过|吃完|点了|点的|读了|读过|读的|上了|上过|上完|上的是|听了|听完|翻了|翻过|去过|看过|看了)/
const pastMeal = /上次|那天|之前|以前|昨天|前天|早饭|早上|中午吃|晚饭吃|曾经|吃过|刚吃/
const currentOffer = /今天有|还在卖|现在有|还供应|还有卖|推荐|去吃|去试|去点/
const refers = (f: KnownFact, word: string) => f.title === word || f.content === word ||
  f.title.includes('《' + word + '》') || f.title.endsWith('：' + word) ||
  (f.kind === 'bulletin' || f.kind === 'activity') && f.content.includes(word)

/** The server checks private world vocabulary without sending any catalog to the model.
 * Speaking about a fact is independent of whether the listener needs a new copy. */
export function knowledgeIssue(s: Student, peer: Student, world: PublicWorldState, day: number, tick: number,
    line: string, context: readonly { text: string }[]) {
  const known = (s.knownFacts ?? []).filter(f => f.day < day || f.day === day && f.tick <= tick)
  const dish = dishRequest(line)
  if (dish && /(?:我|刚才|刚刚|刚|上次一起|今天)(?:刚|也|都|才|刚刚|一起|刚才)*(?:吃了|吃的|吃完|点了|点的)/.test(line) &&
      !/没吃|想吃|上次|以前|昨天|前天|那天|你吃|你点|如果/.test(line)) {
    const direct = known.filter(f => f.kind === 'dish' && f.status !== 'heard' && f.day === day)
    const recent = direct.filter(f => tick - f.tick < mealGap)
    if (!(recent.length ? recent : direct).some(f => f.title === dish.item)) return '菜品与本人用餐记录不符，请按实际结果回答'
  }
  if (/(?:靠里|最里|左边|右边|第?[一二三四五六七八九十\d]+号?)(?:的)?(?:那家|那个窗口|窗口)/.test(line) &&
      /我.*(?:吃|试过|点)|味道|汤挺|刚吃|我去的/.test(line) && !/[?？]|不记得|没留意/.test(line)) return '用餐记录没有窗口信息，可以只说实际吃到的菜'
  const protectedWords = new Set([...menu, ...Object.values(world.dailyMenu).flat(), ...world.libraryBooks,
    ...calendar(day).map(a => a.title), ...world.timetable.flatMap(c => [c.courseName, c.topic]),
    ...Object.values(world.bulletinBoards).flatMap(posts => posts.flatMap(p => [p.title, p.content])),
    ...known.map(f => f.title), ...Array.from(line.matchAll(/《([^》]+)》/g), m => m[1])])
  const eligible = new Set(shareableFacts(s, day, tick))
  for (const word of protectedWords) {
    if (!word || !line.includes(word)) continue
    const matches = known.filter(f => refers(f, word))
    const quoted = context.some(l => l.text.includes(word))
    const echo = quoted && !firstHand.test(line) && /[?？]|你说|你提|听起来|听着|没看|没读|没吃|没上|没听|没试|没去/.test(line)
    if (echo) continue
    const scheduled = world.timetable.some(c => c.courseName === word && c.targetStudentIds.includes(s.id)
      && c.startTick >= tick) && /待会|等会|接下来|要上|去上|课表/.test(line)
    if (scheduled && !firstHand.test(line)) continue
    if (!matches.length) return '没有亲历或听说过这条具体信息，请换成一般描述或问对方'
    if (matches.some(f => {
      if (f.status === 'heard' && (!hearsay.test(line) || firstHand.test(line))) return false
      if (f.kind === 'dish' && !eligible.has(f)) {
        return f.status !== 'heard' && pastMeal.test(line) && !currentOffer.test(line)
      }
      // Attendance itself was checked against actual visits separately. The
      // end of a session stops recommendations, not a conversation on exit.
      if (f.kind === 'activity' && !eligible.has(f) && f.status !== 'heard') {
        return /以前|上次|曾经|那天|刚听|听完|看完|逛完|喝完|听了|参加了|逛了|尝了|喝了|取消了/.test(line)
          && !/还在|正好去|快去|还可以去/.test(line)
      }
      return eligible.has(f) || peer.knownFacts?.some(k => k.id === f.id)
    })) continue
    return '这条消息仅是听说、已经过期或达到转述上限，请保留来源或只谈当下'
  }
}

/** An utterance carries at most one new item. A short answer can identify
 * the item without revealing an unsaid course topic, time window or notice. */
export function spokenReference(s: Student, peer: Student, day: number, tick: number, text: string, previous = '') {
  const facts = shareableFacts(s, day, tick).filter(f => f.title && text.includes(f.title))
    .sort((a, b) => b.day - a.day || b.tick - a.tick)
  for (const f of facts) {
    if (peer.knownFacts?.some(other => other.id === f.id)) continue
    const sentence = text.split(/(?<=[。！？!?])/).find(c => c.includes(f.title)) ?? ''
    if (/[？?]|吗$/.test(sentence) && !firstHand.test(sentence.split(/[，,]/)[0])) continue
    const clause = sentence.split(/[，,]/).find(c => c.includes(f.title)) ?? ''
    const before = text.slice(0, text.indexOf(f.title))
    if (/没(?:有)?(?:读|看|尝|上|听|吃|找到)|不确定|哪有|想(?:去|吃|读)|你(?:也|有)?(?:吃|读|上|听|看)/.test(before)) continue
    if (f.status === 'heard' && !hearsay.test(text)) continue
    const shortAnswer = f.kind === 'course' && /哪门|什么课|啥课/.test(previous) ||
      f.kind === 'book' && /哪本|什么书|书名/.test(previous) ||
      f.kind === 'dish' && /吃什么|吃的啥|吃的什么|吃了什么|点了什么|什么菜/.test(previous)
    if (!shortAnswer && !hearsay.test(text) && !firstHand.test(before) &&
      !/吃完|学的|学了|上完|讲了|刚上|刚读|点的|读的|看的|有|供应|贴了|公告|海报|告示/.test(clause)) continue
    if (f.kind === 'activity' && (!venues[f.locale] || !text.includes(venues[f.locale]))) continue
    return { ...f, content: f.content && text.includes(f.content) ? f.content : f.title }
  }
}
