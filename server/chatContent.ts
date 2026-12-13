import { hobbyActions, hobbyFromText, interestsOf, type HobbyId } from '../src/shared/hobbies'
import type { KnownFact, StudentKernelSnapshot as Student } from '../src/shared/simContracts'
import { cafe, classroom, field, library, plaza } from './environment/calendar'
import type { EnvironmentMemory } from './memoryStore'
import { completedMeal, mealGap } from './meals'
import { disclosures, reactToFact } from './socialChoices'
import type { ActiveChatSession } from './socialStore'

const nameQuestion = /怎么称呼|(?:^|你|您|同学|[，。])叫(?:什么|啥)(?:名|呀|啊|呢|[?？]|$)|你(?:的)?名字是/
const majorQuestion = /什么专业|哪个专业|哪个系|学什么(?:的|专业)|读什么专业|什么系/
const hobbyQuestion = /有什么爱好|平时(?:喜欢|爱|都)(?:做|干|玩)?(?:什么|啥)(?:呀|啊|呢|[?？]|$)|爱好是什么/
const sign = /立牌|门口.*牌子|新品|新口味|限定饮/
const questions = /[？?]|吗|哪|什么|怎么|啥|有没有|多久|多长时间/
const asksVisit = /去听了吗|去过了吗|去了吗|参加了吗|去没去|有没有去|有没有参加/
const clarify = /^(?:嗯|怎么啦|哪张|哪一张|哪儿|说说看|什么|有推荐|写的什么|上面写|叫啥|讲什么|讲了什么|有什么消息)[呀呢啊吗?!？。！]*$/
const interestQuestions: Record<HobbyId, [string, string]> = {
  drawing: ['你平时画画喜欢从哪儿下笔？', '先大概勾一下轮廓，细节慢慢添。'],
  gaming: ['你玩游戏的时候喜欢自己琢磨吗？', '嗯，卡住了也喜欢先自己试试。'],
  piano: ['你练琴的时候怎么对付难弹的地方？', '放慢一点，把那几小节单拎出来练。'],
  sport: ['你做体能训练时怎么安排休息？', '一组做完，先让呼吸缓下来。'],
}

// A venue can disambiguate a sign. An empty seat is not a request for a recommendation.
function onTopic(f: KnownFact, text: string, locale: string) {
  if (text.includes(f.title)) return true
  if (sign.test(text)) return f.kind === 'activity' && f.locale === locale
  if (/摄影展|照片展|看展|展板/.test(text)) return f.kind === 'activity' && f.locale === library
  if (/歌会|听现场|演出/.test(text)) return f.kind === 'activity' && f.locale === field
  const notice = text.match(/讲座|读书会|跑团/)
  if (notice) return (f.kind === 'bulletin' || f.kind === 'activity') && f.title.includes(notice[0])
  if (/公告|告示|海报|通知|招募|招新/.test(text)) return (f.kind === 'bulletin' || f.kind === 'activity') && f.locale === locale
  if (/看.*书|借.*书|读.*书|哪本|书名|书单|这本书/.test(text)) return f.kind === 'book'
  if (/课程|哪门|什么课|啥课|课上|门课|课.*讲了/.test(text)) return f.kind === 'course'
  if (/吃什么|吃的什么|吃啥|吃了什么|什么菜|点的啥|点了什么|推荐.*吃|推荐.*菜|吃[的了].*哪个窗口|吃得怎么样/.test(text)) {
    return locale === cafe && !/食堂/.test(text) ? f.kind === 'activity' && f.locale === cafe : f.kind === 'dish'
  }
  if (/新活动|有什么活动|校园活动/.test(text)) return f.kind === 'activity'
  return false
}

/** The caller has checked ownership, expiry and provenance. A listener's
 * knowledge is only used for deduplication, never sent to the speaker. */
export function conversationFacts(chat: ActiveChatSession, s: Student, peer: Student, candidates: KnownFact[]) {
  const last = chat.lines.at(-1)
  if (!last || last.factId) return []
  const text = last.text.trim()
  if (asksVisit.test(text)) return []
  // A second distinct fact is useful when the listener explicitly asks for
  // one. A casual acknowledgement should never trigger another announcement.
  if (chat.lines.some(l => l.speakerId === s.id && l.factId) && !questions.test(text)) return []
  if (nameQuestion.test(text) || majorQuestion.test(text) || hobbyQuestion.test(text) ||
      /再见|回头见|不感兴趣|不了|不想|先走|没空|不用了/.test(text)) return []
  const previous = chat.lines.at(-2)?.text ?? ''
  const asksMore = clarify.test(text) || /写的什么|写了什么|有推荐/.test(text)
  const rank = (f: KnownFact) => {
    if (peer.knownFacts?.some(other => other.id === f.id) || chat.lines.some(l => l.factId === f.id)) return 0
    if (chat.leadFactId === f.id && chat.lines.length === 2 && chat.initiatorId === s.id &&
        (asksMore || text === chat.exchange?.[2])) return 3
    if (onTopic(f, text, chat.locale)) return 2
    if (asksMore && !sign.test(text) && onTopic(f, previous, chat.locale)) return 1
    return 0
  }
  return candidates.map(f => ({ f, score: rank(f) })).filter(row => row.score > 0)
    .sort((a, b) => b.score - a.score || b.f.day - a.f.day || b.f.tick - a.f.tick)
    .slice(0, 3).map(row => row.f)
}

function personalAnswer(s: Student, question: string, experiences: readonly EnvironmentMemory[] = [], day?: number, tick?: number) {
  if (nameQuestion.test(question)) return '我叫' + s.name + '。'
  if (majorQuestion.test(question)) return '我读' + s.major + '。'
  if (day !== undefined && tick !== undefined) {
    const recent = experiences.filter(e => e.day === day && e.tick <= tick).sort((a, b) => b.tick - a.tick)
    if (/哪门|什么课|啥课|哪节课/.test(question)) {
      const course = s.knownFacts?.filter(f => f.kind === 'course' && f.status !== 'heard' &&
        f.day === day && f.tick <= tick && tick - f.tick <= 3).sort((a, b) => b.tick - a.tick)[0]
      if (course) return '我刚上的是《' + course.title + '》。'
    }
    const meal = recent.find(e => completedMeal(e, day, tick) && tick - e.tick < mealGap)
    if (meal && /吃完|吃过|吃饭了|吃了没|吃的|吃了什么|吃啥|吃什么|吃得|点的|点了|哪个窗口|哪家|饿不饿/.test(question)) {
      const dish = meal.details.dish
      const answer = typeof dish === 'string' ? '我吃的是' + dish + '。' : '我刚吃完。'
      return /窗口|哪家/.test(question) ? '窗口没留意，' + answer : answer
    }
    if (/书.*找[着到]|找[着到].*书|资料.*找[着到]/.test(question)) {
      const visit = recent.find(e => e.eventId === 'study_in_library')
      if (visit?.details.searchMiss) return '这次没找到合适的。'
      if (visit && !visit.details.book) return '我去自习了，没借书。'
    }
  }
  if (/跑/.test(question) && /多久|多长时间|多少分钟|几分钟/.test(question)) {
    const run = experiences.filter(e => e.eventId === 'jog_at_sports_field' &&
      (!e.details.status || e.details.status === 'completed')).at(-1)
    const minutes = run?.details.minutes
    return typeof minutes === 'number' && minutes > 0 ? '上回跑了' + minutes + '分钟。' : '看体力吧，累了就停下来走走。'
  }
  if (/吃过了吗|吃饭了吗|吃没吃|吃了没|吃饭了没|饿了吗|饿不饿/.test(question)) {
    return s.hunger >= 55 ? '有点饿了，正想着去吃点东西。' : '现在还不太饿。'
  }
  if (asksVisit.test(question)) return '具体情况我也说不准。'
  const hobby = hobbyFromText(question)
  const interests = interestsOf(s.persona)
  if (hobby && question === interestQuestions[hobby][0]) {
    return interests.includes(hobby) ? interestQuestions[hobby][1] : '最近没怎么顾得上。'
  }
  if (hobby && /你[^，。？！]*(?:喜欢|爱好|平时|常不常|会不会)/.test(question)) {
    return interests.includes(hobby) ? '我喜欢' + hobbyActions[hobby] + '。' : '我平时接触得不多。'
  }
  if (hobbyQuestion.test(question) && interests.length) return '我喜欢' + hobbyActions[interests[0]] + '。'
}

function answerSign(s: Student) {
  return s.knownFacts?.some(f => f.kind === 'activity' && f.locale === s.locale && f.status !== 'heard')
    ? '看了，你想知道上面写的什么吗？' : '还没看清，上面写了什么呀？'
}

export function localAnswer(s: Student, opening: string, fallback: string, experiences?: readonly EnvironmentMemory[], day?: number, tick?: number) {
  if (sign.test(opening) && questions.test(opening)) return answerSign(s)
  return personalAnswer(s, opening, experiences, day, tick) ?? fallback
}

type Introduction = { name?: string; major?: string; count: number }
type Exchange = NonNullable<ActiveChatSession['exchange']>

// A preference is an opening for further questions without assuming that
// both students did the same thing before they met.
const followUps: Record<string, [string, string, string, string][]> = {
  [cafe]: [
    ['你平时喜欢喝甜一点的吗？', '有一点甜就好。', '太甜了就喝不出香味了。', '对，我也这么想。'],
    ['你比较喜欢热的还是冰的？', '看心情吧，今天想喝点热的。', '捧在手里也暖和。', '嗯，挺舒服的。'],
  ],
  [field]: [
    ['你喜欢早上跑还是傍晚跑？', '我喜欢傍晚走走。', '这边傍晚的光挺好看。', '是啊，走起来也舒服。'],
    ['你跑步时会听歌吗？', '我怕一听歌就越跑越快。', '那可以试试慢一点的曲子。', '好主意，挑首轻松的。'],
  ],
  [classroom]: [
    ['你喜欢坐靠窗的位置吗？', '靠窗容易走神。', '是啊，不知不觉就看起树来了。', '对，尤其是起风的时候。'],
    ['上课时来不及记的地方，你怎么办？', '先记几个词，下课再补。', '我一着急就爱抄整句话。', '把长句拆开会快点。'],
    ['你平时在哪儿整理笔记？', '喜欢找个安静的角落。', '这边下课的时候有点吵。', '等大家散了就好。'],
  ],
  [plaza]: [
    ['你平时会留意公告栏吗？', '有空会看看，偶尔能找到有趣的事。', '我喜欢看大家自己画的海报。', '手绘的确实挺显眼。'],
    ['你喜欢这边热闹点还是清静点？', '热闹点好，路过也有意思。', '光是坐着看人来人往就挺有趣。', '嗯，时间过得特别快。'],
  ],
  outdoor_mirror_lake: [
    ['你喜欢走这边还是另一边？', '这边吧，有树荫。', '我也喜欢这边的树影。', '天气好就想多走一会儿。'],
    ['你拍照会拍树还是水面？', '水面吧，连树的倒影都能拍进去。', '那得等湖面平静一点。', '起点波纹也挺好看的。'],
  ],
  indoor_dining_hall: [
    ['你一般喜欢吃面还是吃饭？', '看当天想吃什么吧。', '我天冷就想吃碗热面。', '嗯，连汤都能喝完。'],
    ['你选窗口会先看排了多少人吗？', '人少的先看，再看菜单。', '我倒是会好奇大家都在排什么。', '有时候纯粹是出餐慢。'],
    ['你饭后喜欢坐会儿还是出去走走？', '有空就去外面透透气。', '我也觉得走几步舒服些。', '嗯，还能换换脑子。'],
  ],
}

export function localReplyLine(chat: ActiveChatSession, s: Student, peer: Student, tick: number, exchange: Exchange,
    goodbye: string, self: Introduction, other: Introduction, knownInterests: readonly string[] = [],
    experiences?: readonly EnvironmentMemory[]) {
  const { lines, locale } = chat
  if (chat.attemptedInvitation || chat.appointmentIds.length) return goodbye
  const last = lines.at(-1)!
  const first = s.id === chat.initiatorId
  const room = lines.length + 1 < chat.maxRounds * 2
  const scripted = lines[0].text === exchange[1]
  const interrupted = (s.interruptedTrip?.elapsedRatio ?? 0) > 0 || locale === 'outdoor_road_01'
  const shared = last.factId && s.knownFacts?.find(f => f.id === last.factId)
  if (shared && shared.kind === 'book' && shared.status === 'heard' && shared.day === chat.day &&
      shared.tick === last.tick && lines.length + 3 <= chat.maxRounds * 2 &&
      lines.filter(l => l.factId).length === 1 && !interrupted) return '这本我记下了。还读过什么书吗？'
  // The reply may be the first line in the next frame. Use the time of
  // disclosure to separate a new fact from one previously heard elsewhere.
  if (shared) return reactToFact(shared, chat.day, last.tick ?? tick)
  const text = last.text
  if (/还(?:看|读)过.*书/.test(text)) return '最近就这本印象最深。'
  const shortRequest = /借过|不打扰|挪|过一下|能让一下|能通到|先走|椅子|取餐|筷子/.test(lines[0].text)
  const preserveTopic = /^(饭后散步|饭后|记笔记|课间|课后整理|活动散场|咖啡厅|建筑讲座|窗边读书会|周末读书会|跑团慢跑|跑团招新|摄影展)$/.test(exchange[0])
  const topics = shortRequest || preserveTopic ? undefined : followUps[locale]
  const follow = topics?.find(topic => topic.includes(text))
  if (follow && follow.indexOf(text) < follow.length - 1) return follow[follow.indexOf(text) + 1]
  if (questions.test(text)) {
    const answer = personalAnswer(s, text, experiences, chat.day, tick)
    if (answer) return answer
    if (sign.test(text)) return room ? answerSign(s) : '我还没仔细看。'
  }
  const spoken = disclosures(lines, [s, peer])
  const mine = spoken.find(d => d.studentId === s.id)
  const theirs = spoken.find(d => d.studentId === peer.id)
  if (!mine?.name && !self.name && theirs?.name && text.includes(theirs.name)) return '我叫' + s.name + '。'
  if (!mine?.major && !self.major && theirs?.major && text.includes(theirs.major)) return '我读' + s.major + '。'
  const seed = chat.day * 13 + chat.startTick + s.id.charCodeAt(s.id.length - 1) + peer.id.charCodeAt(peer.id.length - 1) * 3
  const introduce = first && room && !interrupted && locale !== library &&
    !self.name && !mine?.name && !other.name && !theirs?.name && (other.count > 0 || seed % 4 === 1)
  const introduction = seed % 3 === 0 ? '我叫' + s.name + '，你呢？' : '对了，我叫' + s.name + '，怎么称呼你呀？'
  if (lines.length <= 3) {
    if (topics && first && room && chat.maxRounds >= 3 && !interrupted && scripted && !questions.test(text) &&
        !chat.leadFactId && !exchange[0].startsWith('爱好') && !/不打扰|先走/.test(text)) {
      return topics[seed % topics.length][0]
    }
    if (scripted) return exchange[first ? 3 : 4]
    if (questions.test(text)) return room && !text.includes('你怎么看') ? '我还不太确定。你怎么看？' : '这事我还得再想想。'
    return first ? '嗯，谢谢。' : '好。'
  }
  if (interrupted || shortRequest || locale === library || /先走|再见|回头见|不打扰|有事|不用了|不客气|^好[。！]?$/.test(text)) return goodbye
  if (first && room) {
    // A mutual introduction or a shared item may be the natural end of a
    // short exchange. Do not turn it into a survey of name, major and hobbies.
    if (spoken.some(d => d.name || d.major) || lines.some(l => l.factId)) return goodbye
    if (introduce) return introduction
    if (!self.major && !mine?.major && !other.major && !theirs?.major && (other.count || locale === classroom && seed % 3 === 0)) {
      return '我读的是' + s.major + '，你呢？'
    }
    if (lines.some(l => hobbyFromText(l.text) || hobbyQuestion.test(l.text))) return goodbye
    if (other.count && seed % 3 !== 0) {
      const interest = hobbyFromText(knownInterests.join('、'))
      return interest ? interestQuestions[interest][0] : '你平时喜欢做什么？'
    }
    if (!follow && topics && !lines.some(l => topics.some(t => t.includes(l.text)))) return topics[seed % topics.length][0]
  }
  return goodbye
}
