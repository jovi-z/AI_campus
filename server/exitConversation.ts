import type { KnownFact, StudentKernelSnapshot as Student } from '../src/shared/simContracts'
import type { ActiveChatSession } from './socialStore'
import type { DialogueMemory, MemoryStore } from './memoryStore'
import { attended } from './activityEvidence'
import type { Departure } from './socialChoices'
import { cafe, calendar, field } from './environment/calendar'

type Exchange = NonNullable<ActiveChatSession['exchange']>
type Opener = { exchange: Exchange; id?: string }

/** Both speakers are still by the door. The respondent can have a different
 * destination and need not have attended the initiator's class or activity. */
export function exitConversation(a: Student, b: Student, locale: string, day: number, tick: number,
    left: Departure, both: boolean, facts: KnownFact[], history: DialogueMemory[], memory: MemoryStore): Opener {
  const options: Opener[] = []
  const add = (exchange: Exchange, fact?: KnownFact) => options.push({ exchange, id: fact?.id })
  const fresh = facts.find(f => f.day === day && f.tick === tick && f.status !== 'heard' &&
    f.kind === (left === 'meal' ? 'dish' : 'course'))
  const visit = (s: Student) => memory.experiences(s.id, day).find(e =>
    e.day === day && e.tick === tick && e.locale === locale && attended(e))?.details.activityId
  const id = left === 'activity' && visit(a)
  const kind = id && calendar(day).find(event => event.id === id && event.locale === locale)?.kind
  const together = id && both && id === visit(b)
  if (left === 'class') {
    add(['课后整理', '刚下课，想找个地方理一下笔记。你平时去哪儿？',
      '我一般找个安静的角落。', '这边走廊人还挺多的。', '嗯，等会儿应该就散了。'])
    add(['下课', '刚下课出来，人一下子多起来了。', both ? '是啊，我也刚下课。' : '这会儿走廊挺热闹的。',
      '你也从这边出去吗？', b.destination ? '我先出去看看。' : '我还想在这儿待会儿。'])
    add(['记笔记', '我刚才都快记不过来了。你上课用纸记还是电脑记？',
      '看情况，画图的话用纸顺手。', '我也是，空白的地方还能补两句。', '对，记个大概回去再理。'])
    add(['课间', '下课了想松快一下，你一般怎么放松？', '我会出去走两步。', '我也想找个地方透透气。', '湖边就挺舒服的。'])
    if (fresh) add(['刚上的课', '刚听完一节挺有意思的课。', '什么课呀？', '还得回去消化一下。', '原来是这门课。'], fresh)
  } else if (left === 'meal') {
    add(['饭点', '我刚吃完。你平时都几点来食堂？', '没个准儿，看课表。', '我也是，有时候得错开饭点。', '人少点就不用排太久。'])
    add(['饭后', '你觉得这边饭菜口味怎么样？', both ? '刚吃完，觉得还行。你呢？' : '你觉得呢？',
      '我刚吃完，感觉挺合口味的。', '那下次可以再来。'])
    add(['饭后散步', '你吃完饭会想出去走走吗？', '有时候会，换换脑子。', '我也喜欢慢慢转一圈。', '饭后吹点风挺舒服。'])
    add(['食堂座位', '你来这里喜欢坐窗边还是过道？', '窗边吧，能看看外面。', '我也喜欢，就是很难占到。', '下回早点来试试。'])
    if (fresh) {
      add(['饭后推荐', '我今天点的这份还挺合口味。', '你吃了什么呀？', '我还挺喜欢的。', '听着不错。'], fresh)
      add(['食堂口味', '今天这顿倒是没选错。', '点了什么，推荐一下？', '这次味道挺好。', '我记住了。'], fresh)
    }
  } else if (kind === 'lecture') {
    add(['建筑讲座', '刚听了个讲座，现在看这扇窗都觉得有意思。', together ? '我也刚听完。你注意到什么了？' : '讲什么的呀？',
      '讲怎么从窗户看校园里的建筑。', '那我也看看。'])
  } else if (kind === 'reading-club') {
    add(['窗边读书会', '我刚参加了读书会，听得有点想找本书看。', together ? '我也刚从那边出来。喜欢哪类书？' : '平时喜欢看什么？',
      '想找本短一点的，课间也能翻翻。', '短篇集倒挺合适。'])
  } else if (kind === 'running-club') {
    add(['跑团慢跑', '刚跟跑团跑了一会儿，得缓口气。', together ? '我也刚跑完，先走两步吧。' : '配速快吗？',
      '我觉得还能跟得上。', '嗯，慢慢来。'])
  } else if (kind === 'exhibition') {
    add(['摄影展', '我刚逛了摄影展，你看过吗？', together ? '看了，我也刚出来。' : '有什么好看的吗？',
      '我挺喜欢那张湖边的照片。', '我也喜欢看风景照。'])
  } else if (locale === cafe) {
    add(['咖啡厅饮品', '喝完这杯，想换个口味了。你平时爱喝什么？',
      '我比较喜欢奶味浓一点的。', '我也喝不惯太苦的。', '嗯，喝着舒服。'])
    add(['咖啡厅', '我刚坐了一会儿，这边适合看书吗？', '有点吵，得看你习不习惯。', '看闲书倒是还好。', '嗯，做题就难了。'])
  } else if (locale === field) {
    add(['操场', '这边能坐一会儿吗？', '可以，旁边没人。', '谢谢，刚好能吹吹风。', '是啊，这边凉快。'])
    add(['操场', '你平时什么时候来操场？', '一般是傍晚，你呢？', '我喜欢人少的时候。', '安静些确实舒服。'])
  } else {
    add(['活动散场', '我想出去透口气，你也往外走吗？', b.destination ? '嗯，正要出去。' : '我还想待会儿。',
      '好，那我先走了。', '回头见。'])
  }
  // Prefer a different opening from the pair's recent exchanges.
  const seed = day * 13 + tick + Number(a.id.slice(-2)) * 3 + Number(b.id.slice(-2)) + history.length
  const used = new Set(history.slice(-4).map(row => row.topic))
  const freshOpeners = options.filter(o => !used.has(o.exchange[0]))
  const pool = freshOpeners.length ? freshOpeners : options
  return pool[seed % pool.length]
}
