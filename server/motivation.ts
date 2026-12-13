import type { KnownFact, ScheduleStep, StudentGoal, StudentKernelSnapshot as Student } from '../src/shared/simContracts'
import { logDecision } from './decisions'
import { hobbyActions, hobbyByDorm, hobbyFromText, interestsOf } from '../src/shared/hobbies'
import { currentActivity, venues } from './environment/calendar'
import { hearActivity, restoreNotices } from './environment/perception'
import type { EnvironmentMemory } from './memoryStore'
import { library, wantsShelfBook } from './library'
import { activitySource, isCurrentDish, type BulletinPost, type CampusCourse } from './worldState'

const classroom = 'indoor_teaching_building'
const plaza = 'outdoor_plaza_01'
const field = 'outdoor_sports_field'
const study = 'study_in_library'
const read = 'read_bulletin_board'
const meal = 'eat_at_canteen'

type Objective = Pick<StudentGoal, 'eventId' | 'locale' | 'title' | 'args'>
const studyTopic = (topic: string): Objective => ({
  eventId: study, locale: library, title: '去图书馆整理' + topic, args: { mode: 'study', topic },
})

// Choose only activities the campus can actually execute. A wish influences a choice,
// but no part of a dream becomes evidence of a class, a book or a public notice.
const interests: [RegExp, Objective][] = [
  [/慢跑|晨跑|跑步|跑两圈|跑团|锻炼/, { eventId: 'jog_at_sports_field', locale: field, title: '去运动场慢跑几圈' }],
  [/公告|广场|海报|人流|城乡规划/, { eventId: read, locale: plaza, title: '去中心广场看看校园活动' }],
  [/建筑|草图|速写|采光/, studyTopic('建筑草图')],
  [/算法|程序|边界条件|计算机|数据结构/, studyTopic('算法练习')],
  [/植物|新芽|苔藓|生物/, studyTopic('植物观察笔记')],
  [/读书|阅读|看书|借书|文学|诗|图书馆/, { eventId: study, locale: library, title: '去图书馆找本书读一读', args: { mode: 'read' } }],
]

function primary(s: Student, day: number, wishes: string[]) {
  if (s.energy <= 20) return { eventId: 'drink_at_cafe', locale: 'indoor_flower_cafe',
    title: '找个空档去花房咖啡厅歇一会儿', reason: '最近有些疲惫，今天想给自己留点休息时间。' }
  // A talk's subject is not an assignment. A route with sampling stops
  // needs a map first, not a generic workout in the dorm.
  const actionable = wishes.filter(text => !/讲座|听讲|看展|摄影展|歌会/.test(text))
  if (actionable.some(text => /采样|水样/.test(text) && /路线|沿湖|镜湖|串.*点|理成.*图/.test(text))) {
    return { ...studyTopic('镜湖采样路线'), reason: '想沿湖核对采样点，先把路线标在图上。' }
  }
  const hobby = hobbyByDorm[s.dorm]
  if (hobby && interestsOf(s.persona).includes(hobby)) {
    const wish = actionable.some(text => hobbyFromText(text) === hobby &&
      (hobby !== 'sport' || /寝室|宿舍|力量|体能|跳绳|哑铃|拉伸|训练垫/.test(text)))
    const freeDay = (day - 1) % 7 === 5 + Number(s.id.slice(-2)) % 2
    if (wish || (freeDay && !actionable.length)) return { eventId: 'practice_hobby', args: { hobby }, locale: s.dorm,
      title: '找时间在寝室' + hobbyActions[hobby], reason: wish ? '昨晚还惦记着这件事。' : '周末没有课，想给喜欢的事情留点时间。' }
  }
  const clues = [
    ...actionable.map(text => ['昨晚还惦记着', text]), ['最近在关注', s.persona?.bio],
    ['平时喜欢', s.persona?.hobbies.join(' ')], ['专业方向涉及', s.major],
  ]
  for (const [reason, text] of clues) {
    for (const [pattern, objective] of interests) {
      const clue = text?.match(pattern)?.[0]
      if (!clue) continue
      // Follow a related lead from yesterday before repeating a generic routine.
      // Never use a dream's wording as the source of a named book or activity.
      const lead = s.knownFacts?.find(f => f.day === day - 1 && f.kind !== 'dish' && f.kind !== 'activity' &&
        (f.status === 'heard' || f.kind === 'course') && pattern.test(f.title + f.content) &&
        !s.goals?.some(g => g.factId === f.id && g.status === 'completed'))
      if (lead) return { ...opportunity(lead), factId: lead.id,
        reason: `昨天${lead.status === 'heard' ? '听同学提到' : '上了'}《${lead.title}》，跟自己关注的“${clue}”有关。` }
      return { ...structuredClone(objective), reason: `${reason}“${clue}”，想趁今天有空继续。` }
    }
  }
  return { ...studyTopic('课堂笔记'), reason: '今天有空就复习一下，以免把学过的内容忘了。' }
}

function goalLog(s: Student, goal: StudentGoal, tick: number, reason: string) {
  const title = { pending: '目标待办', active: '开始行动', completed: '目标完成', expired: '目标到期' }[goal.status]
  logDecision(s, { day: goal.day, tick, kind: 'goal', title, reason, source: 'rule', goals: [goal.title],
    result: goal.title })
}

export function ensureGoals(s: Student, day: number, tick: number, wishes: string[]) {
  if (s.goals?.some(g => g.day === day && g.kind === 'primary')) return
  const goal: StudentGoal = { ...primary(s, day, wishes), id: `${day}:${s.id}:primary`, day, status: 'pending', kind: 'primary' }
  s.goals = [goal, ...(s.goals ?? []).filter(g => g.day === day)]
  goalLog(s, goal, tick, goal.reason)
}

function opportunity(fact: KnownFact): Objective {
  switch (fact.kind) {
    case 'activity':
      return { eventId: 'inspect_activity', locale: fact.locale, title: '去现场核实' + fact.title }
    case 'bulletin':
      return { eventId: read, locale: fact.locale,
        title: `去${fact.locale === classroom ? '教学楼' : '广场'}核实《${fact.title}》` }
    case 'book':
      return { eventId: study, locale: library, title: `读一读《${fact.title}》`, args: { mode: 'read', book_title: fact.title } }
    case 'course':
      return studyTopic(`《${fact.title}》的资料`)
    case 'dish':
      return { eventId: meal, locale: fact.locale, title: '去食堂尝尝' + fact.title, args: { meal_note: fact.title } }
  }
}

// Derive facts from the saved result of an action. Requested parameters, planned
// activities and attendance summaries (which can describe a missed class) are not proof.
function observations(studentId: string, event: EnvironmentMemory): KnownFact[] {
  const { day, tick, locale, details } = event
  if (details.status !== undefined && details.status !== 'completed') return []
  const sourceId = activitySource(day, studentId, event.eventId, tick)
  const fact = (kind: KnownFact['kind'], key: string, title: string, content: string): KnownFact => ({
    id: kind + ':' + key, kind, title, content, locale, sourceId, sourceDay: day,
    day, tick, status: 'direct', hops: 0,
  })
  switch (event.eventId) {
    case 'post_campus_bulletin':
    case 'read_bulletin_board': {
      const posts = event.eventId === 'post_campus_bulletin' ? [details.post] : details.posts
      if (!Array.isArray(posts)) return []
      return posts.filter((post: BulletinPost) => post?.id && !post.id.startsWith('notice-') && post.title && post.content).map((post: BulletinPost) => ({
        ...fact('bulletin', post.id, post.title, post.content), sourceId: post.id, sourceDay: post.day,
      }))
    }
    case 'attend_class':
      if (!Array.isArray(details.courses)) return []
      return details.courses.map((course: CampusCourse) =>
        fact('course', day + ':' + course.id, course.courseName, course.topic))
    case 'dine_together':
    case 'eat_at_canteen': {
      const dish = details.dish
      if (typeof dish !== 'string' || !dish || !['breakfast', 'lunch', 'dinner'].includes(String(details.meal))) return []
      const label = details.meal === 'breakfast' ? '早餐' : details.meal === 'lunch' ? '午餐' : '晚餐'
      return [fact('dish', [day, details.meal, dish].join(':'), dish, label + '有' + dish)]
    }
    case 'study_in_library':
      return typeof details.book === 'string' && details.book
        ? [fact('book', details.book, details.book, `在图书馆读过《${details.book}》`)] : []
    default: return []
  }
}

function observe(s: Student, event: EnvironmentMemory, silent = false) {
  const facts = observations(s.id, event)
  for (const fact of facts) {
    const known = s.knownFacts ??= []
    const index = known.findIndex(item => item.id === fact.id)
    if (index < 0) known.push(fact)
    else if (known[index].status === 'heard') known[index] = { ...fact, status: 'verified' }
    else continue
    if (!silent) logDecision(s, { day: event.day, tick: event.tick, kind: 'information', source: 'rule',
      title: index < 0 ? '亲自获知' : '消息已核实', reason: fact.title, memories: [fact.content] })
  }
  return facts
}

export function restoreFacts(s: Student, events: EnvironmentMemory[]) {
  for (const event of events) {
    restoreNotices(s, event)
    observe(s, event, true)
  }
}

function eligible(fact: KnownFact, day: number, tick?: number) {
  if (fact.kind === 'activity' && (fact.sourceId.includes('/initial/') || !currentActivity(fact.id, day, tick ?? 0))) return false
  if (fact.hops >= 2 || fact.day > day || (fact.day === day && tick !== undefined && fact.tick > tick)) return false
  return fact.kind !== 'dish' || (fact.sourceDay === day && (tick === undefined || isCurrentDish(fact.id, day, tick)))
}

export function shareableFacts(s: Student, day: number, tick?: number) {
  // A cancellation replaces the advertised window. Don't promote it as an upcoming show.
  return (s.knownFacts ?? []).filter(fact => eligible(fact, day, tick) &&
    (fact.kind !== 'activity' || fact.status === 'heard' || fact.activity))
}

/** Called only for a validated, spoken fact. The sender passes just the portion they said. */
export function receiveFact(s: Student, day: number, tick: number, fact: KnownFact, fromId: string) {
  if (!fromId || fromId === s.id || !eligible(fact, day, tick) ||
      s.knownFacts?.some(f => f.id === fact.id)) return false
  const heard: KnownFact = { ...fact, day, tick, fromId, hops: fact.hops + 1, status: 'heard' }
  if (heard.kind === 'activity') {
    delete heard.activity
    heard.content = (venues[heard.locale] ?? '学校里') + '有' + heard.title
  }
  s.knownFacts ??= []
  s.knownFacts.push(heard)
  logDecision(s, { day, tick, kind: 'information', source: 'rule', title: '听说新消息', peerId: fromId,
    reason: heard.title, result: '尚未核实' })
  if (heard.kind === 'activity') {
    hearActivity(s, day, tick, heard)
    return true
  }
  // A classmate's lunch order is interesting, but doesn't call for a second lunch.
  if (heard.kind === 'dish' && s.knownFacts.some(f => f.status !== 'heard' && isCurrentDish(f.id, day, tick))) return true
  const goals = s.goals ??= []
  if (!goals.some(g => g.day === day && g.kind === 'opportunity')) {
    const goal: StudentGoal = { ...opportunity(heard), day, kind: 'opportunity', status: 'pending', factId: heard.id,
      id: `${day}:${s.id}:opportunity`, reason: `刚听同学提到“${heard.title}”，想亲自了解一下。` }
    goals.push(goal)
    goalLog(s, goal, tick, goal.reason)
  }
  return true
}

// Free-form plans can describe a concrete part of a standing assignment.
// Require both the subject and the type of work, not just a shared noun.
const studyClues: Record<string, RegExp[]> = {
  算法练习: [/算法/, /练习|做题|题解|算法题|推导|刷题/],
  建筑草图: [/建筑|采光|窗洞|窗边/, /草图|速写|画图|手绘/],
  植物观察笔记: [/植物|新芽|苔藓/, /笔记|观察记录|手记/],
  镜湖采样路线: [/采样|水样/, /路线|线路|沿湖.*图|点位图/],
}

function matchesTopic(s: Student, goal: StudentGoal, topic: unknown) {
  const expected = goal.args?.topic
  if (!expected) return true
  if (typeof topic !== 'string' || !topic.trim()) return false
  // Resolve the exact course attached to the goal. "《数据结构》的资料"
  // is a display label; revision may focus on one specific part of it.
  const course = goal.factId && s.knownFacts?.find(f => f.kind === 'course' && f.id === goal.factId)
  const normalize = (text: string) => text.replace(/[\s《》“”‘’]/gu, '')
  if (course) return normalize(topic).includes(normalize(course.title))
  const actual = normalize(topic)
  return actual.includes(normalize(expected)) || (studyClues[expected]?.every(pattern => pattern.test(actual)) ?? false)
}

export function matchesGoal(s: Student, goal: StudentGoal, step: ScheduleStep) {
  const same = goal.eventId === step.eventId || goal.eventId === meal && step.eventId === 'dine_together'
  if (!same || goal.locale !== step.locale) return false
  if (goal.args?.hobby && step.args.hobby !== goal.args.hobby) return false
  if (goal.eventId === study && step.args.search_miss) return false
  if (goal.eventId === meal && goal.args?.meal_note && step.args.served_dish) {
    return step.args.served_dish === goal.args.meal_note
  }
  if (goal.eventId === study && !goal.args?.topic) {
    if (!wantsShelfBook(step)) return false
    return !goal.args?.book_title || String(step.args.book_title ?? '').includes(goal.args.book_title)
  }
  if (goal.eventId === study && wantsShelfBook(step)) return false
  return matchesTopic(s, goal, step.args.topic)
}

export function syncGoals(s: Student, day: number, tick: number) {
  const step = s.schedule[s.activeStepIndex]
  for (const goal of s.goals ?? []) {
    if (goal.day !== day || goal.status === 'completed' || goal.status === 'expired') continue
    const acting = step && step.startTick <= tick && tick < step.endTick && matchesGoal(s, goal, step) &&
      (!goal.args?.meal_note || String(step.args.served_dish ?? step.args.meal_note ?? '').includes(goal.args.meal_note))
    if (!acting && goal.eventId === meal && !isCurrentDish(goal.factId, day, tick)) {
      goal.status = 'expired'
      goalLog(s, goal, tick, '这餐已经停止供应。')
      continue
    }
    const status = acting ? 'active' : 'pending'
    if (goal.status === status) continue
    goal.status = status
    goalLog(s, goal, tick, acting ? `已到达目的地，开始「${goal.title}」。` : `「${goal.title}」中断了，留到下一个空档。`)
  }
}

export function finishGoals(s: Student, day: number, tick: number, step: ScheduleStep, event?: EnvironmentMemory) {
  if (!event || event.eventId !== step.eventId || event.locale !== step.locale || event.day !== day ||
      event.tick !== tick || step.endTick !== tick || event.details.attended === false ||
      ('status' in step && step.status !== 'completed') ||
      (event.details.status !== undefined && event.details.status !== 'completed')) return
  const observed = observe(s, event)
  for (const goal of s.goals ?? []) {
    if (goal.day !== day || goal.status === 'completed' || goal.status === 'expired' || !matchesGoal(s, goal, step)) continue
    // A generic visit to the library or the board does not verify a specific recommendation.
    const confirmation = observed.find(fact => fact.id === goal.factId)
    if (goal.factId && !goal.args?.topic && !confirmation) continue
    if (goal.eventId === meal && !event.details.dish) continue
    if (goal.args?.meal_note && event.details.dish !== goal.args.meal_note) continue
    if (goal.eventId === study && event.details.searchMiss) continue
    if (goal.args?.hobby && event.details.hobby !== goal.args.hobby) continue
    if (!matchesTopic(s, goal, event.details.topic)) continue
    if (goal.args?.book_title && event.details.book !== goal.args.book_title) continue
    if (goal.eventId === study && !goal.args?.topic && !event.details.book) continue
    goal.status = 'completed'
    const evidence = confirmation?.kind === 'bulletin' ? `在公告栏看到了《${confirmation.title}》的原文。`
      : goal.eventId === read ? `读完了公告栏上的 ${observed.length} 条消息。` : event.summary
    goalLog(s, goal, tick, evidence)
  }
}

export function expireGoals(s: Student, day: number, tick: number) {
  for (const goal of s.goals ?? []) {
    if (goal.day !== day || goal.status === 'completed' || goal.status === 'expired') continue
    goal.status = 'expired'
    goalLog(s, goal, tick, '今天没来得及完成，明天再考虑。')
  }
}
