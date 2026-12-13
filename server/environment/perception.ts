import { CONCERT_STAGE, meetingSigns, type ActivityOption, type CampusActivity, type Perception } from '../../src/shared/activities'
import type { StudentFrame } from '../../src/shared/protocol'
import type { KnownFact, StudentKernelSnapshot as Student } from '../../src/shared/simContracts'
import { logDecision } from '../decisions'
import type { EnvironmentMemory } from '../memoryStore'
import { activitiesAt, calendar, description, expired, freshEnvironment, plaza, postedAt, venues, windowOf,
  type EnvironmentState } from './calendar'

type Location = Pick<StudentFrame, 'position' | 'locale'>
type Cue = Pick<Perception, 'sense' | 'text' | 'locale'> & { key: string; salience: number }
const soldSign = '咖啡厅门口的牌子上写着，今天的限定饮品已经售罄。'

const signs: Record<CampusActivity['kind'], [number, number, number]> = {
  concert: [...CONCERT_STAGE, 580], drink: [3974, 3104, 190], exhibition: [3900, 1012, 190],
  lecture: [...meetingSigns.lecture, 165], 'reading-club': [...meetingSigns['reading-club'], 165],
  'running-club': [...meetingSigns['running-club'], 205],
}

/** Only the visible/audible clue is matched to interests. Seeing scaffolding
 * cannot trigger a music preference until there is actual evidence of music. */
function affinity(s: Student, text: string) {
  const profile = [s.major, s.persona?.hobbies.join(' '), s.persona?.bio, s.persona?.customNotes].join(' ')
  return [
    [/歌|音乐|掌声|试音/, /音乐|唱歌|广播剧|节奏|现代诗|社交/],
    [/桂花/, /花草|植物|甜食|美食/],
    [/摄影|照片|展板|画框/, /摄影|速写|采光|建筑|照片|艺术|漫步/],
    [/柜台|饮品|拿铁|咖啡|新品/, /饮品|拿铁|咖啡|甜品|美食|熬夜|读书/],
    [/舞台|灯光|布景/, /建筑|规划|采光|灯光|草图/],
    [/讲座|窗户|建筑/, /建筑|规划|采光|草图|速写/],
    [/读书|共读|书签/, /读书|阅读|文学|写作|诗/],
    [/跑团|慢跑|热身/, /跑步|慢跑|运动|篮球|足球|健身/],
  ].some(([clue, interest]) => clue.test(text) && interest.test(profile))
}

function interest(s: Student, text: string, heard = false, eventId?: string) {
  const attention = s.persona?.observation ?? 60
  const needs = Math.max(0, 45 - s.energy) + Math.max(0, s.hunger - 65)
  // Curiosity about a sign and the wish to actually attend are distinct.
  // A small stable variation for this week's edition applies only after reading.
  const curiosity = eventId ? attention * .18 + (roll(s.id + '/' + eventId) - 50) * .22 : attention * .27
  return Math.round(Math.max(0, Math.min(100, 43 + curiosity + (affinity(s, text) ? 27 : 0)
    + (heard ? 6 : 0) - Math.min(35, needs))))
}

// A stable draw per stimulus avoids both rerolling every ten minutes and
// perturbing the social simulation's RNG stream when a sign is added.
function roll(key: string) {
  let n = 2166136261
  for (const c of key) n = Math.imul(n ^ c.charCodeAt(0), 16777619)
  return (n >>> 0) % 100
}

function cues(a: CampusActivity, day: number, tick: number, point: Location): Cue[] {
  const atVenue = point.locale === a.locale
  const outside = point.locale.startsWith('outdoor_')
  const [x, y, radius] = signs[a.kind]
  const distance = Math.hypot(point.position[0] - x, point.position[1] - y)
  const result: Cue[] = []
  const add = (key: string, sense: Cue['sense'], text: string, salience: number) =>
    result.push({ key: a.id + '/' + key, sense, text, locale: point.locale, salience })
  if (a.phase === 'cancelled') {
    if (atVenue || point.locale === plaza) add('cancel', 'notice', '告示写着，今天的操场歌会因天气取消。', 85)
    return result
  }
  if (expired(a, day, tick)) return result
  if (a.kind === 'concert' && outside && distance <= 750 && (a.phase === 'live' || day === a.day && tick >= 108 && tick < a.startTick)) {
    if (a.phase === 'live') add('sound', 'sound', '操场方向传来歌声和一阵阵掌声。', 80)
    else add('check', 'sound', '操场那边有人在用麦克风试音。', 46)
  }
  if (!(atVenue || outside && distance <= radius)) return result
  if (a.kind === 'lecture' || a.kind === 'reading-club' || a.kind === 'running-club') {
    const live = atVenue && a.phase === 'live'
    const [poster, scene] = {
      lecture: ['教学楼门口贴了张画着窗户的讲座海报。', '一层有人在投影幕前讲解建筑的窗户。'],
      'reading-club': ['图书馆门口的共读海报上夹着彩色书签。', '窗边围坐着几个人，正在轮流读书。'],
      'running-club': ['操场边竖起一块慢跑招募牌。', '一群人在操场上跟着领队热身慢跑。'],
    }[a.kind]
    add(live ? 'scene' : 'poster', 'sight', live ? scene : poster, live ? 75 : 38)
  }
  if (a.kind === 'concert' && a.phase === 'announced') add('banner', 'sight', '操场边多了一块彩色的活动预告牌。', 40)
  if (a.kind === 'concert' && a.phase === 'setup') add('stage', 'sight', '操场草坪上搭起了舞台，旁边摆着音箱。', 57)
  if (a.kind === 'concert' && a.phase === 'live') add('lights', 'sight', '操场的舞台亮起了灯，有人在台上唱歌。', 77)
  if (a.kind === 'drink') {
    if (a.remaining === 0) add('sold', 'notice', soldSign, 85)
    else add('menu', 'sight', '花房咖啡厅门口多了一块手写的新品立牌。', 45)
  }
  if (a.kind === 'exhibition') {
    if (atVenue && a.phase === 'live') add('frames', 'sight', '图书馆大厅里多了几排装着照片的展板。', 50)
    else add('poster', 'sight', '图书馆门口多了一张印着照片的展览海报。', 42)
  }
  return result
}

function remember(s: Student, entry: Perception, result: string) {
  const recent = s.perceptions ??= []
  recent.push(entry)
  if (recent.length > 9) recent.splice(0, recent.length - 9)
  logDecision(s, { day: entry.day, tick: entry.tick, kind: 'perception', source: 'rule',
    title: { sight: '留意到变化', sound: '听到动静', notice: '查看告示', experience: '现场经历' }[entry.sense],
    reason: entry.text, result: '兴趣 ' + entry.interest + ' / 100，' + result })
}

function addOption(s: Student, option: ActivityOption) {
  if (option.action === 'inspect_activity' && option.interest < 50) return false
  const options = s.activityOptions ??= []
  // A venue can host several events. Keep every confirmed window, even if
  // the student happens to be tired at the moment of reading the notice.
  const existing = options.find(o => o.id === option.id)
  if (existing && existing.interest >= option.interest) return false
  s.activityOptions = [...options.filter(o => o.id !== option.id), option].sort((a, b) => b.interest - a.interest)
  return true
}

function investigate(s: Student, day: number, tick: number, locale: string, score: number) {
  if (tick >= 144) return false
  return addOption(s, { day, untilDay: day, startTick: tick, endTick: Math.min(144, tick + 24), id: 'inspect-' + locale,
    title: '去' + venues[locale] + '了解一下', action: 'inspect_activity', locale, interest: score })
}

export function hearActivity(s: Student, day: number, tick: number, fact: KnownFact) {
  // A classmate mentioned a name and place. No time window or admission is implied.
  investigate(s, day, tick, fact.locale, interest(s, fact.title, true))
}

export function prunePerceptions(s: Student, day: number, tick: number) {
  s.perceptions = (s.perceptions ?? []).filter(p => (day - p.day) * 144 + tick - p.tick < 24)
  s.activityOptions = (s.activityOptions ?? []).filter(o => !expired(o, day, tick))
}

function soldOut(s: Student, a: CampusActivity, day: number, tick: number, locale: string) {
  const key = a.id + '/sold'
  const option = s.activityOptions?.find(o => o.id === a.id)
  const retry = !!option && day < a.untilDay
  if (retry) option.day = day + 1
  else s.activityOptions = s.activityOptions?.filter(o => o.locale !== a.locale)
  if (s.perceptions?.some(p => p.key === key && p.day === day)) return
  remember(s, { day, tick, key, sense: 'notice', text: soldSign, locale, interest: interest(s, soldSign), processed: false },
    retry ? '改天再来' : '今天不再排队')
}

export function senseEnvironment(s: Student, state: EnvironmentState, day: number, tick: number,
    activities: CampusActivity[], locations: Location[], rushing: boolean) {
  prunePerceptions(s, day, tick)
  const active = s.schedule[s.activeStepIndex]
  if (s.chatPartnerId || s.appointmentId || active?.eventId === 'sleep_in_dorm' || active?.eventId === 'attend_class'
    || active?.eventId === 'inspect_activity') return
  for (const point of locations) for (const a of activities) for (const cue of cues(a, day, tick, point)) {
    if (active?.eventId === 'join_activity' && a.kind !== 'concert') continue
    const key = s.id + '/' + cue.key
    if (state.checks.includes(key)) continue
    state.checks.push(key)
    const attention = s.persona?.observation ?? 60
    const score = interest(s, cue.text)
    const chance = cue.salience + (attention - 50) * .5 + (affinity(s, cue.text) ? 18 : 0)
      + (active?.eventId === 'idle' ? 10 : 0) - (rushing ? 35 : 0) - (s.energy < 30 ? 25 : 0)
    if (roll(day + '/' + key) >= chance) continue
    if (a.phase === 'cancelled') {
      readActivity(s, a, day, tick, point.locale)
      continue
    }
    if (a.remaining === 0) {
      soldOut(s, a, day, tick, point.locale)
      continue
    }
    const known = s.knownFacts?.find(f => f.id === a.id && f.status !== 'heard' && f.activity)
    const check = !known && investigate(s, day, tick, a.locale, score)
    remember(s, { day, tick, key: cue.key, locale: cue.locale, text: cue.text, sense: cue.sense, interest: score, processed: false },
      check ? '有空时去现场看看' : '继续原来的安排')
  }
}

/** An explicit inspection, a complete poster or a shop menu can confirm the
 * exact advertised hours. A passive observation never calls this for a live event. */
export function readActivity(s: Student, a: CampusActivity, day: number, tick: number, locale = a.locale, restoring = false) {
  const facts = s.knownFacts ??= []
  const index = facts.findIndex(f => f.id === a.id)
  const old = facts[index]
  const content = description(a)
  const cancelled = a.phase === 'cancelled'
  const fact: KnownFact = { id: a.id, kind: 'activity', title: a.title, content, locale: a.locale,
    day, tick, status: old?.status === 'heard' || old?.status === 'verified' ? 'verified' : 'direct',
    sourceId: a.id, sourceDay: day, hops: 0, ...(!cancelled && { activity: windowOf(a) }) }
  s.activityOptions = s.activityOptions?.filter(o => o.action === 'inspect_activity' ? o.locale !== a.locale : !cancelled || o.id !== a.id)
  if (old && old.content === content && old.status !== 'heard' && old.sourceId === a.id) {
    if (a.remaining === 0) soldOut(s, a, day, tick, locale)
    return
  }
  if (old) facts[index] = fact
  else facts.push(fact)
  const score = interest(s, a.title + content, false, a.id)
  const added = !cancelled && !expired(a, day, tick) && addOption(s, { id: a.id, title: a.title, locale: a.locale,
    ...windowOf(a), action: 'join_activity', interest: score })
  if (restoring) return
  remember(s, { key: a.id + '/notice', sense: 'notice', locale, day, tick,
    text: a.title + ' · ' + content, interest: score, processed: false },
    cancelled ? '已撤下原来的意向' : added ? '记下开放时间，有空时参加' : '暂时不另作安排')
  logDecision(s, { day, tick, kind: 'information', title: old?.status === 'heard' ? '消息已核实' : '亲自获知',
    source: 'rule', reason: a.title, result: content })
  if (a.remaining === 0) soldOut(s, a, day, tick, locale)
}

export function recordVisit(s: Student, a: CampusActivity, day: number, tick: number, text: string, success: boolean) {
  s.activityOptions = s.activityOptions?.filter(o => o.id !== a.id)
  remember(s, { key: a.id + '/visit', sense: 'experience', text, locale: a.locale, day, tick,
    interest: interest(s, a.title), processed: false }, success ? '已参加' : '未能参加')
}

export function inspectable(a: CampusActivity, locale: string) {
  return a.locale === locale || postedAt(a, locale)
}

/** Old clocks can lack the personal knowledge array. Reconstruct an exact
 * window only when the student's own archive contains its published ID. */
export function restoreNotices(s: Student, event: EnvironmentMemory) {
  const { eventId, details, day, tick, locale } = event
  if (eventId === 'join_activity') {
    s.activityOptions = s.activityOptions?.filter(o => o.id !== details.activityId)
    return
  }
  const ids = eventId === 'inspect_activity' && Array.isArray(details.notices) ? details.notices :
    eventId === 'read_bulletin_board' && Array.isArray(details.posts) ?
      details.posts.flatMap(p => p?.id?.startsWith('notice-') ? [p.id.slice(7)] : []) : []
  if (!ids.length) return
  const state = freshEnvironment(day)
  state.cancelled = event.summary.includes('今天的操场歌会因天气取消')
  for (const a of activitiesAt(state, day, tick)) {
    if (!ids.includes(a.id) || !inspectable(a, locale) || expired(a, day, tick)) continue
    readActivity(s, a, day, tick, locale, true)
  }
}

const legacyPost = new Map([
  ['plaza_bulletin_board/initial/0', 'reading-club'], ['plaza_bulletin_board/initial/1', 'running-club'],
  ['lecture_bulletin/initial/0', 'lecture'],
])

/** Earlier posters supplied no end time. Retain the original text but do not
 * synthesize a visit option, a new source or a current-week announcement. */
export function migrateSeedNotices(s: Student) {
  const known = s.knownFacts ?? []
  const ids = new Set(known.map(f => f.id))
  s.knownFacts = known.filter(f => {
    const kind = f.kind === 'bulletin' && legacyPost.get(f.sourceId)
    if (!kind) return true
    const edition = calendar(f.day).find(a => a.kind === kind)
    if (!edition || ids.has(edition.id)) return false
    f.kind = 'activity'
    f.id = edition.id
    if (f.status !== 'heard') f.locale = edition.locale
    ids.add(f.id)
    return true
  })
}
