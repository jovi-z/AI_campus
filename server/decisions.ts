import type { DecisionEntry, StudentKernelSnapshot } from '../src/shared/simContracts'
import { factSource } from '../src/shared/factSource'
import { describeExperience } from '../src/shared/experience'
import { needReminder } from '../src/shared/studentNeeds'
import { attended } from './activityEvidence'
import { archivedSpeech, conversationHistory, introduction, recallDialogue } from './dialogueRecall'
import { meetingsWith } from './socialEvidence'
import type { DialogueMemory, MemoryStore } from './memoryStore'
import type { Relationship } from './relationships'
import { redactText } from './safeText'
import { isCurrentDish, mealAt } from './worldState'
import { completedMeal, mealGap } from './meals'
import { currentActivity } from './environment/calendar'
import { rankBaseline, rankDualHybrid, rankHybrid, resolveMemoryStrategy, type MemoryCandidate, type MemoryStrategy } from './retrieval/memoryRanker'
import type { EmbeddingProvider } from './retrieval/embeddingProvider'

// Keep the observer's trace separate from what the student remembers.
const redactors = new WeakMap<StudentKernelSnapshot, () => string[]>()
export function protectLog(student: StudentKernelSnapshot, secrets: () => string[]) {
  redactors.set(student, secrets)
}

export function logDecision(student: StudentKernelSnapshot, entry: DecisionEntry) {
  const secrets = redactors.get(student)?.() ?? []
  const safe = (value: string) => redactText(value, secrets).replace(/\s+/g, ' ').trim().slice(0, 150)
  const trace: DecisionEntry = {
    day: entry.day, tick: entry.tick, kind: entry.kind, source: entry.source,
    title: safe(entry.title), reason: safe(entry.reason),
  }
  if (entry.trigger) trace.trigger = entry.trigger
  if (entry.peerId) trace.peerId = entry.peerId
  if (entry.score !== undefined) trace.score = entry.score
  if (entry.factors) trace.factors = entry.factors.map(({ label, value }) => ({ label: safe(label), value }))
  if (entry.memories?.length) trace.memories = entry.memories.slice(0, 6).map(safe)
  if (entry.goals?.length) trace.goals = entry.goals.map(safe)
  if (entry.result) trace.result = safe(entry.result)
  if (entry.fallback) trace.fallback = safe(entry.fallback)
  const log = student.decisionLog ??= []
  if (log.length && log[0].day !== entry.day) log.length = 0
  log.push(trace)
}

function introductions(rows: readonly DialogueMemory[], id: string, peerId: string, roster: ReturnType<MemoryStore['roster']>) {
  const peer: { name?: string; major?: string; count: number } = { count: 0 }
  const self = roster.find(p => p.id === id), other = roster.find(p => p.id === peerId)
  for (const row of rows) {
    if (!row.peerIds.includes(peerId)) continue
    peer.count++
    for (const intro of row.introductions ?? []) {
      if (intro.studentId !== peerId) continue
      if (intro.name) peer.name = intro.name
      if (intro.major) peer.major = intro.major
    }
    if (self && other && (!peer.name || !peer.major)) {
      const answer = introduction(archivedSpeech(row, self, other), other)
      if (answer.name) peer.name = other.name
      if (answer.major) peer.major = other.major
    }
  }
  return peer
}

export function knownPeer(memory: MemoryStore, id: string, peerId: string) {
  return introductions(memory.dialogues(id), id, peerId, memory.roster())
}

/** Personal state is independent of the six recollections. An invitation, a
 * cancelled meal or an unexecuted schedule note cannot establish that I ate. */
export function currentContext(memory: MemoryStore, s: StudentKernelSnapshot, day: number, tick: number) {
  const events = memory.experiences(s.id, day).filter(e => e.day === day && e.tick <= tick)
    .sort((x, y) => y.tick - x.tick)
  const meal = events.find(e => completedMeal(e, day, tick))
  const justAte = !!meal && tick - meal.tick < mealGap
  const when = (t: number) => Math.floor(t / 6) + ':' + String(t % 6 * 10).padStart(2, '0')
  const facts = ['精力 ' + Math.round(s.energy) + '/100，饥饿 ' + Math.round(s.hunger) + '/100（越高越饿）。']
  const reminder = needReminder(s)
  if (reminder) facts.push('系统提醒，' + reminder)
  if (meal) {
    const period = { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' }[mealAt(meal.tick - 2)]
    const dish = typeof meal.details.dish === 'string' ? '，吃的是' + meal.details.dish.slice(0, 32) : ''
    facts.push('今天 ' + when(meal.tick) + ' 已吃完' + period + dish + '。' +
      (justAte ? '刚用过餐，不要重复安排或说自己还没吃。' : ''))
  }
  const last = events.find(e => ['study_in_library', 'drink_at_cafe', 'jog_at_sports_field', 'practice_hobby'].includes(e.eventId)
    || attended(e)
    || e.eventId === 'hobby_together' && e.details.status === 'completed'
    || e.eventId === 'attend_class' && Array.isArray(e.details.courses) && e.details.courses.length)
  if (last) facts.push('今天 ' + when(last.tick) + ' 的实际经历：' + describeExperience(last).replace(/\s+/g, ' ').slice(0, 90))
  return { text: personalView(memory, s.id).mask(facts.join(' ')), justAte, mealEndTick: meal?.tick }
}

/** The handbook uses real names. Narration, speaker labels and old classmate memos
 * must not teach an agent a name or major that nobody has disclosed. */
export function personalView(memory: MemoryStore, id: string) {
  const dialogues = memory.dialogues(id)
  const roster = memory.roster(), self = roster.find(p => p.id === id)
  const peers = roster.filter(p => p.id !== id)
    .map(p => ({ ...p, known: introductions(dialogues, id, p.id, roster) }))
  function recall(row: DialogueMemory) {
    const other = peers.find(p => p.id === row.peerIds[0])
    let text = mask(recallDialogue(memory, row, self, other))
    if (other?.major && !other.known.major) text = text.replaceAll(other.major, '其他专业')
    return text
  }
  function mask(text: string) {
    for (const p of peers) {
      if (!p.known.name) text = text.replaceAll(p.name, '那位同学')
      if (!p.known.major) text = text.replaceAll(p.major + '专业', '其他专业')
    }
    return text
  }
  function relationships(row: Record<string, Relationship>) {
    const result: Record<string, Relationship> = {}
    for (const { id: key, known } of peers) {
      const r = row[key]
      if (!r) continue
      const stage = known.count === 0 ? '仅见过面' : known.count < 3 ? '初识' : '熟悉'
      const impression = known.count && r.history.some(h => h.source === 'dream') ? mask(r.memo) : ''
      const memo = [stage, known.major, impression && '主观印象（未经核实）' + impression].filter(Boolean).join('，')
      result[key] = { ...r, targetName: known.name ?? '同学', memo, history: [] }
    }
    return result
  }
  return { mask, relationships, dialogues, recall }
}

export interface SelectMemoriesOptions {
  strategy?: MemoryStrategy
  query?: string
  embeddingProvider?: EmbeddingProvider
  dualBm25Weight?: number
}

const LOCALE_LABELS: Record<string, string> = {
  indoor_library: '图书馆',
  indoor_teaching_building: '教学楼',
  indoor_dining_hall: '食堂',
  indoor_flower_cafe: '花房咖啡厅',
  outdoor_sports_field: '运动场 操场',
  outdoor_plaza_01: '校园广场 中心广场',
  outdoor_mirror_lake: '镜湖 湖畔',
  outdoor_road_01: '校园主干道',
}

function localeQueryLabel(locale: string): string {
  if (LOCALE_LABELS[locale]) return LOCALE_LABELS[locale]
  return /^home_\d+$/.test(locale) ? '宿舍' : locale
}

function buildRetrievalQuery(locale: string, goals: { title: string; locale?: string }[],
    perceptions: { text: string }[], peerDialogues: { topic?: string; summary: string }[], custom?: string): string {
  const parts: string[] = []
  if (custom) parts.push(custom)
  parts.push(localeQueryLabel(locale))
  for (const g of goals) {
    parts.push(g.title)
    if (g.locale) parts.push(localeQueryLabel(g.locale))
  }
  for (const p of perceptions) parts.push(p.text)
  for (const d of peerDialogues) parts.push(d.topic || d.summary)
  return parts.join(' ')
}

/** Fixed priority (baseline) or BM25+recency+importance (hybrid). Never feed raw transcripts,
 * third party private conversations, or yesterday's menu back as present-day facts. */
function collectMemoryCandidates(memory: MemoryStore, s: StudentKernelSnapshot, day: number, locale: string,
    peerId?: string, tick?: number, customQuery?: string) {
  const { mask, dialogues, recall } = personalView(memory, s.id)
  const goals = s.goals?.filter(g => g.status === 'pending' || g.status === 'active') ?? []
  const candidates: MemoryCandidate[] = []
  const priority = (place: string, id?: string) => goals.some(g => id && g.factId === id) ? 1
    : place === locale ? 2 : goals.some(g => g.locale === place) ? 3 : 4
  // Planning receives the structured goals separately. In a conversation they
  // are private context, never a shareable observation.
  if (peerId) for (const g of goals) {
    candidates.push({ priority: 1, day, tick: tick ?? 0, text: '自己的打算（不转述） · ' + g.title, importance: 0.88 })
  }
  const recentPerceptions = (s.perceptions ?? []).filter(p =>
    p.day === day && (tick === undefined || (p.tick <= tick && tick - p.tick < 6))
  ).slice(-3)
  if (peerId && tick !== undefined) {
    const cue = s.perceptions?.slice().reverse().find(p => (p.sense === 'sight' || p.sense === 'sound') &&
      p.locale === locale && p.day === day && p.tick <= tick && tick - p.tick < 3)
    if (cue) candidates.push({ priority: 1, day, tick: cue.tick, text: '刚才留意到（不猜详情） · ' + cue.text, importance: 0.86 })
  }
  if (peerId) {
    for (const e of meetingsWith(memory, s.id, peerId, day, tick ?? 144).slice(0, 2)) {
      const when = Math.floor(e.tick / 6) + ':' + String(e.tick % 6 * 10).padStart(2, '0')
      candidates.push({ priority: -2, day: e.day, tick: e.tick, importance: 1.0,
        text: '与眼前同学的约定结果（' + when + ' 记录）· ' + describeExperience(e) })
    }
    const history = conversationHistory(memory, s.id, peerId, day, tick ?? 144)
    for (const report of history.reports.slice(0, 2)) {
      candidates.push({ priority: -1, day: report.day, tick: report.tick, importance: 0.98,
        text: (report.corrected ? '交谈中已纠正归属 · ' : '交谈自述 · ') +
          (report.ownerId === s.id ? '我本人' : '对方') + '提及自己的事“' + report.topic + '”，' + report.progress })
    }
  }
  const sharedFacts = new Set<string>()
  const peerDialogues: { topic?: string; summary: string }[] = []
  for (const d of dialogues) {
    if (d.day > day || d.day === day && tick !== undefined && d.tick > tick) continue
    if (peerId && !d.peerIds.includes(peerId)) continue
    if (peerId) peerDialogues.push(d)
    for (const id of d.sharedFactIds ?? []) sharedFacts.add(id)
    const subject = peerId ? '与眼前同学的说法（未经核实）' : '交谈自述（未经核实）'
    // Resolve speakers only for the few records that reach the recall limit, memoized for hybrid ranking.
    let cachedText: string | undefined
    candidates.push({ priority: peerId ? 0 : priority(d.locale), day: d.day, tick: d.tick,
      importance: peerId ? 0.92 : 0.68,
      get text() { return cachedText ??= subject + ' · ' + recall(d) } })
  }
  for (const fact of s.knownFacts ?? []) {
    if (fact.kind === 'activity' && !currentActivity(fact.id, day, tick ?? 0)) continue
    if (fact.day > day || (fact.day === day && tick !== undefined && fact.tick > tick)) continue
    if (fact.kind === 'dish' && (fact.sourceDay !== day ||
      tick !== undefined && !isCurrentDish(fact.id, day, tick))) continue
    if (peerId && fact.locale !== locale && !sharedFacts.has(fact.id) && !goals.some(g => g.factId === fact.id)) continue
    const source = factSource(fact) + (fact.status === 'heard' ? '，未核实' : '')
    const content = fact.content.includes(fact.title) ? fact.content : fact.title + ' · ' + fact.content
    const factPriority = peerId && sharedFacts.has(fact.id) ? 1 : priority(fact.locale, fact.id)
    const statusBonus = fact.status === 'heard' ? -0.1 : 0.08
    const baseImp = factPriority <= 1 ? 0.85 : factPriority === 2 ? 0.7 : factPriority === 3 ? 0.55 : 0.4
    candidates.push({ priority: factPriority, day: fact.day, tick: fact.tick,
      text: source + ' · ' + content, importance: Math.max(0.1, Math.min(1, baseImp + statusBonus)) })
  }
  for (const event of memory.experiences(s.id, day - 1)) {
    if (event.day > day || event.day === day && tick !== undefined && event.tick > tick) continue
    if (event.details.appointmentId) {
      if (!peerId) candidates.push({ priority: event.day === day ? 1 : priority(event.locale), day: event.day,
        tick: event.tick, text: '约定结果 · ' + describeExperience(event), importance: event.day === day ? 0.88 : 0.65 })
      continue
    }
    if (['read_bulletin_board', 'post_campus_bulletin', 'eat_at_canteen', 'dine_together', 'class_attendance',
      'initiate_chat', 'attend_class', 'inspect_activity'].includes(event.eventId)) continue
    const visited = attended(event)
    if (event.eventId === 'join_activity' && !visited) continue
    if (peerId && !visited && event.locale !== locale) continue
    // Shelf reading already has a fact with the actual title. A requested
    // reading direction may differ from the book the student found.
    if (event.eventId === 'study_in_library' && (event.details.book || !event.details.topic && !event.details.searchMiss)) continue
    const text = (visited ? '实际参加 · ' : '执行记录 · ') + describeExperience(event)
    const evPriority = visited && sharedFacts.has(String(event.details.activityId)) ? 1 : priority(event.locale)
    candidates.push({ priority: evPriority, day: event.day, tick: event.tick, text,
      importance: visited ? 0.78 : evPriority <= 2 ? 0.55 : 0.35 })
  }
  const query = buildRetrievalQuery(locale, goals, recentPerceptions, peerDialogues.slice(-2), customQuery)
  return { candidates, query, mask }
}

function finalizeMemories(ordered: readonly MemoryCandidate[], memory: MemoryStore, s: StudentKernelSnapshot,
    mask: (value: string) => string, peerId?: string): string[] {
  const chosen = new Map<string, string>()
  const dream = peerId ? undefined : memory.lastDream(s.id)
  let shared = 0
  for (const row of ordered) {
    if (chosen.size >= (dream ? 5 : 6)) break
    if (row.priority === 0 && shared >= 2) continue
    const key = mask(row.text).replace(/\s+/g, ' ').trim().slice(0, 110)
    if (chosen.has(key) || !key) continue
    chosen.set(key, '第' + row.day + '天 ' + key)
    if (row.priority === 0) shared++
  }
  if (dream) chosen.set('dream', '梦境印象（不能当成事实） · ' + mask(dream.summary).slice(0, 110))
  return [...chosen.values()]
}

/** Fixed priority (baseline) or BM25+recency+importance (hybrid). Never feed raw transcripts,
 * third party private conversations, or yesterday's menu back as present-day facts. */
export function selectMemories(memory: MemoryStore, s: StudentKernelSnapshot, day: number, locale: string,
    peerId?: string, tick?: number, options?: SelectMemoriesOptions): string[] {
  const { candidates, query, mask } = collectMemoryCandidates(memory, s, day, locale, peerId, tick, options?.query)
  const strategy = resolveMemoryStrategy(options?.strategy)
  const ordered = strategy !== 'baseline'
    ? rankHybrid(candidates, { day, tick, query })
    : rankBaseline(candidates)
  return finalizeMemories(ordered, memory, s, mask, peerId)
}

/**
 * Async memory selection supporting optional Embedding / Dual-Path (BM25 + Embedding) ranking.
 * Gracefully falls back to synchronous BM25 hybrid ranking if no embeddingProvider is configured or on API error.
 */
export async function selectMemoriesAsync(memory: MemoryStore, s: StudentKernelSnapshot, day: number, locale: string,
    peerId?: string, tick?: number, options?: SelectMemoriesOptions): Promise<string[]> {
  const { candidates, query, mask } = collectMemoryCandidates(memory, s, day, locale, peerId, tick, options?.query)
  const strategy = resolveMemoryStrategy(options?.strategy)
  if (strategy === 'baseline') {
    return finalizeMemories(rankBaseline(candidates), memory, s, mask, peerId)
  }
  if ((strategy === 'embedding' || strategy === 'dual') && options?.embeddingProvider && candidates.length > 0) {
    try {
      const texts = [query, ...candidates.map(c => c.text)]
      const vectors = await options.embeddingProvider.embed(texts)
      const [queryVec, ...candVecs] = vectors
      const bm25Weight = strategy === 'embedding' ? 0 : (options.dualBm25Weight ?? 0.5)
      const ordered = rankDualHybrid(candidates, { day, tick, query }, queryVec, candVecs, bm25Weight)
      return finalizeMemories(ordered, memory, s, mask, peerId)
    } catch {
      // Graceful fallback to zero-dependency BM25 hybrid ranking
    }
  }
  return finalizeMemories(rankHybrid(candidates, { day, tick, query }), memory, s, mask, peerId)
}
