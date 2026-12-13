import type { DecisionEntry, KnownFact, StudentKernelSnapshot as Student } from '../src/shared/simContracts'
import { TICKS_PER_DAY } from '../src/shared/simContracts'
import { hobbyNames, interestsOf } from '../src/shared/hobbies'
import { disclosedHobbies, knownHobbies } from './hobbyChat'
import type { DialogueMemory } from './memoryStore'
import type { Relationship } from './relationships'
import type { ChatLine } from './socialStore'
import { isCurrentDish } from './worldState'
import { cafe, currentActivity, field, library, venues } from './environment/calendar'

/** Tunable weights. Only the student whose decision it is supplies motives and memories. */
export const socialRules = {
  base: 50, tendency: 20, relation: 20, fatigue: 25, urgency: 35, needs: 30, topic: 20,
  nod: 30, talk: 50, brief: 54, short: 61, invite: 60, commit: 68, deep: 75,
  chance: { road: 0.36, library: 0.16, ordinary: 0.48, departure: 0.56, familiar: 0.21, cap: 0.86,
    repeatFactors: [1, 1, 0.5, 0.25] },
  proximity: { walking: 160, room: 340, familiarPriority: 0.28, distancePenalty: 0.35 },
  // Completed conversations, never a sighting, nod or refused greeting. Receptivity
  // benefits more than initiative. Saturate to leave room for fatigue or a deadline.
  recognition: { initiate: [0, 9, 12, 14], accept: [0, 14, 17, 20], maxBonus: 3, initialFamiliarity: 8 },
  exitBonus: { class: 6, meal: 5, activity: 7 },
  venue: { indoor_library: -15, outdoor_road_01: -5, indoor_flower_cafe: 10,
    indoor_dining_hall: 8, outdoor_plaza_01: 8, outdoor_sports_field: 5, outdoor_mirror_lake: 7 } as Record<string, number>,
}

export type Departure = keyof typeof socialRules.exitBonus

/** A previous conversation makes a familiar face easier to approach. A poor
 * relationship should not become an advantage just by meeting more often. */
export function recognition(count: number, relationship: Relationship, initiation: boolean) {
  if (!count) return 0
  const rules = socialRules.recognition
  const levels = initiation ? rules.initiate : rules.accept
  const prior = levels[Math.min(count, levels.length - 1)]
  const familiarity = Math.min(1, Math.max(0, relationship.familiarity - rules.initialFamiliarity) / 24)
  const rapport = Math.max(0, Math.min(1, 1 + relationship.affinity / 25))
  return Math.round((prior + familiarity * rules.maxBonus) * rapport)
}

export function willingness(person: Student, initiation: boolean, day: number, tick: number, locale: string,
    relationship: Relationship, dialogues: readonly DialogueMemory[], slack: number, departure?: Departure) {
  const tendency = initiation ? person.persona?.initiative : person.persona?.receptivity
  const limits = socialRules
  const factors: NonNullable<DecisionEntry['factors']> = []
  const add = (label: string, value: number) => { if (Math.round(value)) factors.push({ label, value: Math.round(value) }) }
  add('基础意愿', limits.base)
  add(initiation ? '主动倾向' : '接受倾向', ((tendency ?? 50) - 50) / 50 * limits.tendency)
  add(locale === 'indoor_library' ? '图书馆宜安静' : '场合', limits.venue[locale] ?? 3)
  if (departure) add(({ class: '刚下课', meal: '刚吃完饭', activity: '刚结束活动' })[departure], limits.exitBonus[departure])
  const tired = Math.max(0, 45 - person.energy), hungry = Math.max(0, person.hunger - 60)
  add(tired >= hungry ? '想先歇一会儿' : '肚子饿了', -Math.min(limits.needs, (tired + hungry) * 0.8))
  if (slack < 4) add('赶课或赶赴约定', -Math.min(limits.urgency, (4 - slack) * 9))
  let fatigue = 0, count = 0
  for (const record of dialogues) {
    const age = (day - record.day) * TICKS_PER_DAY + tick - record.tick
    const slots = record.slots ?? 1
    if (age >= 0 && age - slots < 12) fatigue += 6 + 3 * Math.min(slots, 12 - age + slots)
    if (age >= slots && record.peerIds.includes(relationship.targetId)) count++
  }
  const relationshipScore = (relationship.familiarity - limits.recognition.initialFamiliarity) * 0.3 + relationship.affinity * 0.32
  add('熟悉与好感', Math.max(-limits.relation, Math.min(limits.relation, relationshipScore)))
  const history = '已交谈 ' + count + ' 次'
  add(history, recognition(count, relationship, initiation))
  add('近两小时的交谈', -Math.min(limits.fatigue, fatigue))
  const goal = person.goals?.find(g => g.status === 'active' && g.locale === locale)
  if (goal) add('正在专心完成目标', -10)
  const related = person.knownFacts?.some(f => f.locale === locale && (f.kind !== 'dish' || isCurrentDish(f.id, day, tick))
    && (f.kind !== 'activity' || currentActivity(f.id, day, tick)))
  add('现场话题', Math.min(limits.topic, related ? 6 : 0))
  const disclosed = knownHobbies(dialogues, relationship.targetId)
  if (interestsOf(person.persona).some(h => disclosed.includes(hobbyNames[h]))) add('聊过共同爱好', 4)
  const score = Math.min(100, Math.max(0, factors.reduce((sum, f) => sum + f.value, 0)))
  const strongest = factors.slice(1).sort((a, b) => score < limits.talk ? a.value - b.value : b.value - a.value)[0]
  const reason = strongest?.label
  const explanation: Record<string, string> = {
    主动倾向: strongest?.value > 0 ? '平时乐于主动认识同学' : '不习惯主动开口',
    接受倾向: strongest?.value > 0 ? '愿意停下来听听' : '此刻更想独处',
    熟悉与好感: strongest?.value > 0 ? '跟对方比较熟' : '和对方不太合得来',
    近两小时的交谈: '这两小时聊得不少，想安静一会儿',
    [history]: '之前聊过，可以接着上回的话题聊',
    现场话题: '想聊聊在这里的见闻',
    刚下课: '下课了，正好聊几句', 刚吃完饭: '刚吃完饭，有空打个招呼', 刚结束活动: '活动刚结束，想说说感受',
    场合: strongest?.value > 0 ? '这里方便聊几句' : '还在路上，想先赶到目的地',
  }
  return { score, factors, reason: explanation[reason] ?? reason ?? '此刻有空' }
}

type Exchange = [topic: string, opening: string, response: string, follow: string, close: string]
const scenes: Record<string, Exchange[]> = {
  indoor_library: [
    ['图书馆座位', '同学，旁边有人吗？', '没有，坐吧。', '谢谢。', '不客气。'],
    ['窗边自习', '我坐窗边会打扰你吗？', '没事，你坐。', '好，谢谢啊。', '嗯。'],
    ['图书馆自习', '同学，这边能小声讨论吗？', '要不去外面说？', '也是，我出去说。', '嗯，谢谢。'],
  ],
  indoor_dining_hall: [
    ['食堂拼桌', '同学，能拼个桌吗？', '可以啊。', '那我坐这边。', '好。'],
    ['食堂排队', '你好，你在排队吗？', '对，排这儿就行。', '哦好，谢谢。', '没事。'],
    ['食堂座位', '这边还有人要坐吗？', '没，你坐吧。', '好嘞。', '嗯。'],
    ['吃饭', '这桌靠里面的位置空着吗？', '嗯，我就一个人。', '谢谢，那我坐里面。', '行。'],
    ['取餐', '同学，取餐也是排这条队吗？', '对，跟着排就行。', '谢啦。', '嗯。'],
    ['用餐', '不好意思，能让一下吗？', '哦，你进来吧。', '谢谢啊。', '没事。'],
    ['餐盘', '同学，我手里的盘子能先搁这儿吗？', '没问题。', '谢谢，腾个手。', '嗯。'],
    ['餐桌', '同学，方便往旁边挪一点吗？', '啊，好。', '谢谢，这下放得下了。', '嗯。'],
    ['餐具', '筷子是在那头拿吗？', '嗯，跟勺子放一块儿。', '看见了，谢谢。', '不客气。'],
    ['食堂座位', '椅子能往外拉一点吗？', '可以，你慢点。', '好，谢啦。', '嗯。'],
  ],
  indoor_teaching_building: [
    ['教室座位', '同学，你旁边这位子有人吗？', '没有。', '谢谢。', '没事。'],
    ['教室过道', '不好意思，借过一下？', '哦，好。', '谢谢啦。', '没事。'],
    ['教学楼公告栏', '同学，这层有公告栏吗？', '有，就在那边。', '我看到了，谢谢。', '嗯。'],
    ['教室采光', '能把这边窗帘拉开点吗？', '行啊，不晃眼就好。', '那我拉开一半。', '这样正好。'],
  ],
  indoor_flower_cafe: [
    ['咖啡厅座位', '这椅子你还用吗？', '不用，拿吧。', '谢谢啊。', '不客气。'],
    ['咖啡', '同学，你也在等咖啡吗？', '对，刚到。', '那我排你后面吧。', '好。'],
  ],
  outdoor_sports_field: [
    ['跑步', '同学，慢跑走外圈吗？', '嗯，我一般靠外。', '那我也靠外跑。', '好。'],
    ['操场', '这条跑道有人用吗？', '你先跑吧。', '好，谢谢。', '没事。'],
  ],
  outdoor_mirror_lake: [
    ['镜湖散步', '沿着湖能绕一整圈吗？', '我也没走完过。', '那我去看看。', '好。'],
    ['湖边', '同学，你也来湖边歇会儿？', '嗯，透透气。', '这边挺舒服的。', '是啊。'],
  ],
  outdoor_plaza_01: [
    ['广场公告栏', '同学，公告栏是在这边吗？', '嗯，就在广场上。', '看到了，谢谢。', '不客气。'],
    ['广场', '不好意思，我从这儿过一下。', '哦，你过。', '谢谢。', '没事。'],
    ['广场人流', '同学，这边能通到教学楼吧？', '嗯，能过去。', '好，我走这边。', '嗯。'],
  ],
  outdoor_road_01: [
    ['校园路口', '同学，借过一下。', '好，你先走。', '谢谢！', '没事。'],
    ['校园步道', '不好意思，挡着你了吗？', '没事儿。', '那我往边上走。', '好。'],
    ['校园步道', '抱歉，差点撞到你。', '没关系。', '你先走吧。', '好。'],
  ],
}

const catchUp: Record<string, Exchange> = {
  meal: ['食堂午饭', '上回说的食堂，你今天还去吗？', '想去看看，有点饿了。', '我也在想吃什么。', '嗯，到时候看看。'],
  book: ['自习', '上次说的自习，你一般去图书馆吗？', '嗯，那里安静。', '我也喜欢靠窗的位置。', '那边光线好。'],
  run: ['运动', '上回聊到跑步，你喜欢跑几圈？', '看当天体力吧。', '我也是，跑累了就走走。', '慢慢来挺好的。'],
  cafe: ['咖啡', '上次说的咖啡，你喜欢哪种？', '我还是喜欢奶味重一点的。', '我也喝不太惯苦的。', '是吧。'],
}

export function topicVenue(text: string) {
  if (/食堂|午餐|晚餐|饭|面条|吃点|小吃/.test(text)) return 'indoor_dining_hall'
  if (/图书馆|自习|读书|借书|看书|笔记/.test(text)) return 'indoor_library'
  if (/跑步|运动|操场|慢跑/.test(text)) return 'outdoor_sports_field'
  if (/咖啡|拿铁/.test(text)) return 'indoor_flower_cafe'
  if (/湖边|镜湖|散步/.test(text)) return 'outdoor_mirror_lake'
}

export function localExchange(s: Student, peer: Student, day: number, tick: number, locale: string, previous?: DialogueMemory) {
  const lastTopic = previous?.lines.map(l => l.replace(/^[^：]{1,12}：/, '')).join(' ') ?? ''
  const venue = topicVenue(lastTopic)
  if (venue && !s.destination && previous?.locale !== locale) {
    if (venue === 'indoor_dining_hall' && locale !== venue && tick <= 106 && lastTopic.includes('食堂')) return [...catchUp.meal] as Exchange
    if (venue === 'indoor_library' && lastTopic.includes('自习')) return [...catchUp.book] as Exchange
    if (venue === 'outdoor_sports_field' && /跑步|慢跑/.test(lastTopic)) return [...catchUp.run] as Exchange
    if (venue === 'indoor_flower_cafe') return [...catchUp.cafe] as Exchange
  }
  const pool = scenes[locale] ?? scenes.outdoor_road_01
  const seed = day * 11 + tick + s.id.charCodeAt(s.id.length - 1) * 7 + peer.id.charCodeAt(peer.id.length - 1)
  // Only the listener knows if they are heading the same way.
  if (locale === 'outdoor_road_01' && s.destination && seed % 3 !== 0) {
    const destinations: Record<string, string> = {
      indoor_library: '图书馆', indoor_teaching_building: '教学楼', indoor_dining_hall: '食堂',
      outdoor_plaza_01: '广场', outdoor_sports_field: '操场', indoor_flower_cafe: '咖啡厅',
    }
    const dest = destinations[s.destination]
    if (previous && dest) return ['路上打招呼', '嗨，我去' + dest + '，你呢？',
      peer.destination === s.destination ? '巧了，我也往那儿走。' : '我往另一边走。', '嗯，回头见。', '好。'] as Exchange
    if (previous) return ['路上打招呼', '好巧，在这儿碰上了。', '是啊，我先走了。', '回头见。', '嗯。'] as Exchange
    if (dest) return ['校园问路', '同学，去' + dest + '往这边走对吧？', '对，往前走。', '好，谢谢！', '没事。'] as Exchange
  }
  const exchange: Exchange = [...pool[seed % pool.length]]
  if (previous && locale !== 'outdoor_road_01') {
    exchange[1] = (seed % 2 ? '又碰见了。' : '嗨，') + exchange[1].replace(/^(同学|你好)，/, '')
  } else if ((s.persona?.initiative ?? 50) < 40 && !/^(不好意思|抱歉)/.test(exchange[1])) {
    exchange[1] = '打扰一下，' + exchange[1].replace(/^(同学|你好)，/, '')
  }
  return exchange
}

const leads: Record<KnownFact['kind'], Exchange[]> = {
  activity: [
    ['校园活动', '你最近有留意学校里的活动吗？', '有什么好玩的吗？', '我也刚听说。', '哦。'],
    ['校园见闻', '最近学校里又有新鲜事了。', '什么呀？', '我还想去看看。', '好。'],
  ],
  bulletin: [
    ['校园海报', '你最近看公告栏了吗？', '怎么啦，有什么消息？', '好像有新海报。', '我回头看看。'],
    ['公告栏', '那张海报你看到没？', '哪张？', '公告栏上那张。', '我回头去找找。'],
    ['校园海报', '你路过的时候有看那边的海报吗？', '哪一张呀？', '公告栏那张。', '好。'],
  ],
  dish: [
    ['食堂菜品', '你想好吃什么了吗？', '还在看呢，你呢？', '我再看看。', '好。'],
    ['吃饭', '你平时会换着窗口吃吗？', '会啊，有推荐的吗？', '我也在挑呢。', '好吧。'],
  ],
  book: [
    ['读书', '你平时去图书馆借书吗？', '偶尔，怎么啦？', '最近想找本书读。', '哦，这样。'],
    ['图书馆', '最近在找书看吗？', '有想推荐的？', '我还在找呢。', '哦，好。'],
  ],
  course: [
    ['课程内容', '有门课讲的东西还挺特别。', '哪门课呀？', '我得看看课表。', '嗯。'],
    ['课程', '我最近留意到一门挺有意思的课。', '哦，讲什么的？', '我得想一想。', '嗯。'],
  ],
}

/** Introduce a public topic only when the speaker has something to say about it. */
export function factExchange(s: Student, previous: DialogueMemory | undefined, day: number, tick: number,
    locale: string, facts: KnownFact[]) {
  if (s.destination) return
  const seed = day * 13 + tick + s.id.charCodeAt(s.id.length - 1)
  const related = (f: KnownFact) => f.locale === locale || topicVenue(f.title) === locale
  const candidates = facts.filter(f => {
    if (previous?.sharedFactIds?.includes(f.id)) return false
    if (f.kind === 'dish') return f.locale === locale && tick <= 115
    if (!previous) return f.kind !== 'course' && f.locale === locale
    return related(f) || seed % 3 !== 0 && (f.day === day || f.status === 'heard')
  })
  const rank = (f: KnownFact) => (related(f) ? 2 : 0) + (f.status === 'heard' ? 1 : 0)
  const fact = candidates.sort((x, y) => rank(y) - rank(x) || y.day - x.day || y.tick - x.tick)[0]
  if (!fact) return
  const exchange: Exchange = [...leads[fact.kind][seed % leads[fact.kind].length]]
  if (fact.kind === 'activity') {
    const topics: Record<string, [string, string, string]> = {
      [cafe]: ['咖啡厅新品', '你平时喝拿铁吗？', '怎么啦，出新口味了？'],
      [library]: ['图书馆', '你最近去图书馆了吗？', '怎么，图书馆有活动？'],
      [field]: ['听歌', '你平时会去听现场吗？', '哪儿有演出呀？'],
    }
    const lead = topics[fact.locale]
    if (lead) [exchange[0], exchange[1], exchange[2]] = lead
  }
  if (!previous) exchange[1] = '同学，' + exchange[1]
  return { id: fact.id, exchange }
}

export function reactToFact(fact: KnownFact, day: number, tick: number) {
  if (fact.status !== 'heard' || fact.day !== day || fact.tick !== tick) {
    if (fact.status === 'heard') return '哦，我也听说过。'
    return { activity: '我也看到告示了。', bulletin: '我也看到那张了。', dish: '好巧，我也点的这个。', course: '我也上过这门课！', book: '这本我也翻过。' }[fact.kind]
  }
  const reactions = {
    activity: ['哦，我回头看看时间。', '我还没注意到呢。'],
    bulletin: ['我待会儿去看看原文。', '哦，我回头去公告栏看看。'],
    dish: ['哦，听起来不错。', '记住了，谢谢推荐。'],
    book: ['好，我下回借来看看。', '我记一下书名。'],
    course: ['原来还有这门课啊。', '听起来挺有意思的。'],
  }
  return reactions[fact.kind][fact.tick % 2]
}

/** The listener learns only the excerpt that fits in this utterance. */
export function spokenFact(fact: KnownFact) {
  if (fact.kind === 'activity') {
    const { activity: _window, ...publicFact } = fact
    const content = (venues[fact.locale] ?? '学校里') + '有' + fact.title
    return { text: (fact.status === 'heard' ? '听说' : '我看告示说，') + content + '。', fact: { ...publicFact, content } }
  }
  const place = fact.locale === 'indoor_teaching_building' ? '教学楼' : '广场'
  const lead = fact.status === 'heard'
    ? ({ bulletin: '听说' + place + '贴了', dish: '听说食堂有', book: '听说图书馆有', course: '听说有门课叫' })[fact.kind]
    : ({ bulletin: place + '贴了', dish: '我点了', book: '我在图书馆翻了', course: '我上了' })[fact.kind]
  const title = fact.kind === 'dish' ? fact.title : '《' + fact.title + '》'
  const start = lead + title
  const excerpt = (fact.kind === 'bulletin' || fact.kind === 'course') && fact.content !== fact.title ? fact.content : ''
  const budget = Math.max(0, 28 - [...start].length)
  const content = excerpt.split(/[，。！？、]/, 1)[0]
  const detail = fact.kind === 'course' && content ? '讲的是' + content : content
  const fits = detail && [...detail].length <= budget
  const text = start + (fits ? '，' + detail : '') + '。'
  return { text, fact: { ...fact, content: fits ? content : fact.title } }
}

export function disclosures(lines: ChatLine[], students: Student[]): NonNullable<DialogueMemory['introductions']> {
  return students.flatMap(s => {
    const said = lines.filter(l => l.speakerId === s.id).map(l => l.text)
    // A question, a quotation or a third-person guess is not an introduction.
    const statements = said.flatMap(text => text.split(/[，。！,!、；;…]/))
      .map(clause => clause.trim().replace(/^(?:对了|嗯|那|其实|你好|嗨)/, ''))
      .filter(clause => !/[?？]|吗$/.test(clause))
    const declares = (prefixes: string[], value: string, ending: RegExp) =>
      !!value && statements.some(clause => prefixes.some(prefix => {
        const start = prefix + value
        return clause.startsWith(start) && ending.test(clause.slice(start.length))
      }))
    const name = declares(['我叫', '我是', '我名字叫', '我的名字是', '我的名字叫', '叫我', '你可以叫我'],
      s.name, /^(?:就行|就好|就可以|呀|啊|啦|哦|呢)?$/)
    const major = declares(['我是', '我学', '我读', '我是学', '我是读', '我读的是', '我学的是', '我在读', '我的专业是', '我专业是'],
      s.major, /^(?:专业|系)?(?:的|学生|的学生)?(?:呀|啊|啦|哦|呢)?$/)
    const hobbies = disclosedHobbies(s, said)
    return name || major || hobbies.length ? [{ studentId: s.id, ...(name ? { name: s.name } : {}),
      ...(major ? { major: s.major } : {}), ...(hobbies.length ? { hobbies } : {}) }] : []
  })
}
