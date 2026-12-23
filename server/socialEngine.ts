import { randomUUID } from 'node:crypto'
import { weekday } from '../src/shared/activities'
import { hobbyActions, hobbyAvailable, hobbyByDorm, hobbyFromText, hobbyNames, hobbySlots, interestsOf } from '../src/shared/hobbies'
import { coursesForDay } from '../src/shared/timetable'
import type { CampusLocale, CampusTopology } from '../src/campusRoutes'
import { campusEventRegistry, matchesLocale, type OpenAIFunctionTool } from '../src/events'
import type { CampusWeather, StudentFrame } from '../src/shared/protocol'
import { CHAT_LINES_PER_TICK, CHAT_ROUNDS_PER_TICK, TICKS_PER_DAY, type DecisionEntry, type InterruptedTrip, type KnownFact, type StudentKernelSnapshot, type WorldMeta } from '../src/shared/simContracts'
import type { OpenAiCompatibleClient } from './llm/client'
import {
  APPOINTMENT_RESPONSE_TOOLS, CHAT_ACCEPT_TOOLS, CHAT_TURN_TOOLS, encounterTools,
  buildAppointmentResponsePrompt, buildChatAcceptPrompt, buildChatTurnPrompt,
  buildEncounterDecisionPrompt, buildStudentSystemPrompt, type SocialPromptInput,
} from './llm/prompts'
import type { MemoryStore } from './memoryStore'
import type { RelationshipStore } from './relationships'
import { SocialStore, type ActiveChatSession, type ChatInvitation as Invitation, type ChatLine, type SocialAppointment } from './socialStore'

import { currentContext, knownPeer, logDecision, selectMemories, selectMemoriesAsync } from './decisions'
import { createEmbeddingProviderFromEnv } from './retrieval/embeddingProvider'
import { conversationHistory, dialogueGist, reversesTask } from './dialogueRecall'
import { assumesSameLesson, classContext, greetingIssue, meetingConflict, meetingPoint, meetingsWith } from './socialEvidence'
import { knowledgeIssue, spokenReference } from './spokenKnowledge'
import { receiveFact, shareableFacts } from './motivation'
import { hobbyActivityLine, hobbyExchange, hostHobby, knownHobbies, latestSharedHobby } from './hobbyChat'
import { conversationFacts, localAnswer, localReplyLine } from './chatContent'
import { exitConversation } from './exitConversation'
import { disclosures, factExchange, localExchange, recognition, socialRules, spokenFact, topicVenue, willingness, type Departure } from './socialChoices'
import type { PublicWorldState } from './worldState'
import { redactText } from './safeText'
import { completedMeal, repeatsMeal, sameSitting, urgentMeal } from './meals'
import { LOW_ENERGY } from '../src/shared/studentNeeds'
import { unsupportedAttendance } from './activityEvidence'
import { chooseSocialAction, type SocialDecision as Decision } from './llm/social'

type Student = StudentKernelSnapshot
export interface SocialHost {
  students(): Student[]
  world(): PublicWorldState
  runSignal(): AbortSignal
  meta: WorldMeta
  topology: CampusTopology
  weather(): CampusWeather
  position(student: Student): Pick<StudentFrame, 'position' | 'locale'>
  trip(student: Student): InterruptedTrip | undefined
  beginChat(chat: ActiveChatSession): void
  extendChat(chat: ActiveChatSession, tick: number): void
  endChat(chat: ActiveChatSession): void
  addAppointment(appointment: SocialAppointment): void
  removeAppointment(appointment: SocialAppointment, reason: string): void
  say(student: Student, text: string): void
}

interface Pair { a: Student; b: Student; locale: string; distance: number; maxSlots: number; departing: boolean }
export interface EncounterOutcome {
  ok: boolean
  status: 'started' | 'passed' | 'declined' | 'unavailable'
  message: string
  initiatorId?: string
  responderId?: string
  chatId?: string
}

function casual(text: unknown, fallback: string) {
  const chars = typeof text === 'string' ? [...text.trim()] : []
  return chars.length > 0 && chars.length <= 30 ? chars.join('') : fallback
}

const unavailable = (message: string): EncounterOutcome => ({ ok: false, status: 'unavailable', message })
const farewell = /(?:回头见|再见|拜拜|我先走[了啦咯]|我先去忙[了啦]|那我不打扰你了)[。！!.~～]*$/

// Ordinary speech can never create an appointment. Redirect promises to the
// two-party tool flow without trying to infer a schedule from free text.
function promisesMeeting(text: string) {
  const line = text.replace(/\s+/g, '')
  if (/来我(?:的)?(?:寝室|宿舍)|去你(?:的)?(?:寝室|宿舍)/.test(line) && hobbyFromText(line)) return true
  if (/不见不散|说定了|就这么定|就定在|一言为定|约好了|到时(?:候)?见|等你来|我去找你|我一定到|我准时到|我会去的/.test(line)) return true
  if (!/上次|那次|昨天|前天|之前/.test(line)
    && /(?:一起|一块儿?|结伴|咱俩|约你|约个|约一下|咱们约|陪你|带你).{0,12}(?:去|来|吃|喝|见|走|玩|看|跑|聊|碰|自习|复习|练|读|画|弹|打|健身|运动|吧|吗|[?？])/.test(line)) return true
  return /(?:明[早晚天日]|后天|(?:周|星期)[一二三四五六日天末]|下次|改天|待会|一会儿|今晚|早上|中午|下午|晚上|[\d一二三四五六七八九十两]点|\d[:：]\d)/.test(line)
    && /(?:[再来]?见[啊吧吗啦哦咯喽。！？!?.]*$|见面|碰头|会合|集合|碰面|等[你我]|找[你我]|留[个位座]|试聊|一起|一块|约|记下了|我就去|我也去|算我|我到|我来|我带|你带|我请)/.test(line)
}

function appointmentTime(day: number, tick: number) {
  return `${weekday(day)} ${Math.floor(tick / 6)}:${String(tick % 6 * 10).padStart(2, '0')}`
}

export class SocialEngine {
  private readonly displayed = new Map<string, ChatLine>()

  constructor(private readonly host: SocialHost, readonly store: SocialStore, private readonly memory: MemoryStore,
    private readonly relationships: RelationshipStore, private readonly client: OpenAiCompatibleClient,
    private readonly rng: () => number = Math.random) {}

  reset() { this.displayed.clear() }

  private student(id: string) {
    return this.host.students().find(person => person.id === id)!
  }

  private place(id: string) {
    return this.host.topology.locales.find(p => p.id === id)
  }

  private distance(from: string, to: string) {
    return from === to ? 0 : this.host.topology.slots_10min[from]?.[to] ?? Infinity
  }

  private travel(student: Student, from: string, to: string) {
    const trip = this.host.trip(student)
    return Math.max(this.distance(from, to), trip ? trip.remainingSlots + this.distance(trip.targetLocale, to) : 0)
  }

  private eligible(s: Student) {
    const active = s.schedule[s.activeStepIndex]
    return !s.chatPartnerId && !s.appointmentId && s.energy > LOW_ENERGY && !!active && active.eventId !== 'attend_class'
      && active.eventId !== 'eat_at_canteen' && !urgentMeal(s.hunger, this.host.meta.tickInDay)
      && !(s.destination && s.schedule[s.activeStepIndex + 1]?.eventId === 'eat_at_canteen')
      && !active.approachForAppointmentId && !active.args.appointment_id && !s.interruptedTrip?.approachForAppointmentId
      && !!campusEventRegistry.get(active.eventId)?.interruptible
  }

  private justFinished(s: Student, locale: string): Departure | undefined {
    const { day, tickInDay: tick } = this.host.meta
    for (const e of this.memory.experiences(s.id, day)) {
      if (e.day !== day || e.tick !== tick || e.locale !== locale) continue
      if (completedMeal(e, day, tick)) return 'meal'
      if (e.eventId === 'attend_class' && Array.isArray(e.details.courses) && e.details.courses.length) return 'class'
      if ((e.eventId === 'join_activity' && e.details.attended === true) ||
          e.eventId === 'drink_at_cafe' || e.eventId === 'jog_at_sports_field') return 'activity'
    }
  }

  private pair(a: Student, b: Student, timetable: PublicWorldState['timetable']): Pair | undefined {
    const { day, tickInDay } = this.host.meta
    if (a === b || !this.eligible(a) || !this.eligible(b) || this.store.isOnCooldown(a.id, b.id, day, tickInDay)) return
    const p = this.host.position(a), q = this.host.position(b)
    const distance = Math.hypot(p.position[0] - q.position[0], p.position[1] - q.position[1])
    // Scans run after activation of the next action. At a venue exit a student
    // can already have a destination while still standing at the door. Preserve
    // that whole journey if a conversation starts here.
    const { walking, room } = socialRules.proximity
    const atDoor = (s: Student) => !s.destination ||
      s.schedule[s.activeStepIndex].eventId === 'move_to' && this.host.trip(s)?.elapsedRatio === 0
    const departing = p.locale === q.locale && distance <= walking && atDoor(a) && atDoor(b) &&
      !!(this.justFinished(a, p.locale) || this.justFinished(b, q.locale))
    let locale = p.locale
    if (!departing && (a.destination || b.destination)) {
      if (!a.destination || !b.destination || !p.locale.startsWith('outdoor_') || !q.locale.startsWith('outdoor_') || distance > walking) return
      locale = 'outdoor_road_01'
    } else if (p.locale !== q.locale || distance > room) return
    let maxSlots = Math.min(locale === 'indoor_library' ? 2 : 4, TICKS_PER_DAY - tickInDay)
    for (const member of [a, b]) {
      const trip = this.host.trip(member)
      if (trip) maxSlots = Math.min(maxSlots, TICKS_PER_DAY - tickInDay - trip.remainingSlots)
      for (const appt of this.store.activeAppointmentsFor(member.id, day)) {
        maxSlots = Math.min(maxSlots, appt.startTick - tickInDay - this.travel(member, locale, appt.locale))
      }
      // Sparse plans may not have materialized the next course yet.
      for (const course of timetable) {
        if (course.startTick > tickInDay && course.targetStudentIds.includes(member.id)) {
          maxSlots = Math.min(maxSlots, course.startTick - tickInDay - this.travel(member, locale, course.locale))
        }
      }
      for (const step of member.schedule.slice(member.activeStepIndex + 1)) {
        if (step.eventId === 'attend_class') {
          maxSlots = Math.min(maxSlots, step.startTick - tickInDay - this.travel(member, locale, step.locale))
        }
      }
    }
    if (maxSlots < 1) return
    return { a, b, distance, locale, maxSlots, departing }
  }

  private pairs() {
    const pairs: Pair[] = []
    const { timetable } = this.host.world()
    const students = [...this.host.students()].sort((a, b) => a.id.localeCompare(b.id))
    for (let i = 0; i < students.length; i++) {
      for (const b of students.slice(i + 1)) {
        const pair = this.pair(students[i], b, timetable)
        if (pair) pairs.push(pair)
      }
    }
    return pairs.sort((p, q) => p.distance - q.distance)
  }

  private attempted(student: Student) {
    return this.store.attempted(student.id, this.host.meta.day, this.host.meta.tickInDay)
  }

  private recognition(s: Student, peer: Student) {
    const history = this.memory.dialogues(s.id).filter(d => d.peerIds.includes(peer.id))
    return { score: history.length ? recognition(history.length, this.relationships.getRelationships(s.id)[peer.id], false) : 0,
      today: history.filter(d => d.day === this.host.meta.day).length }
  }

  async scan() {
    // A live event is better discussed once it has actually finished. Don't
    // interrupt the very experience that supplies the topic of conversation.
    const attending = (s: Student) => s.schedule[s.activeStepIndex]?.eventId === 'join_activity'
    const pairs = this.pairs().filter(p => !attending(p.a) && !attending(p.b))
    const entered = this.store.entered(pairs)
    const candidates: { pair: Pair; priority: number }[] = []
    const { chance, proximity, recognition: levels } = socialRules
    const fresh = pairs.filter(({ a, b }, i) => entered[i] && !this.attempted(a) && !this.attempted(b))
    const others = new Map<Student, number>()
    for (const { a, b } of fresh) {
      others.set(a, (others.get(a) ?? 0) + 1)
      others.set(b, (others.get(b) ?? 0) + 1)
    }
    for (const pair of fresh) {
      this.host.runSignal().throwIfAborted()
      const base = pair.departing ? chance.departure : pair.locale === 'indoor_library' ? chance.library
        : pair.locale === 'outdoor_road_01' ? chance.road : chance.ordinary
      const left = this.recognition(pair.a, pair.b), right = this.recognition(pair.b, pair.a)
      const mutual = Math.min(left.score, right.score) / (levels.accept.at(-1)! + levels.maxBonus)
      // After two chats today give other classmates a chance to meet. This
      // affects automatic encounters only, never a friend's actual response.
      const repeat = chance.repeatFactors[Math.min(left.today, right.today, chance.repeatFactors.length - 1)]
      // Share attention across the people arriving together. Six students
      // leaving one class should not produce fifteen full-probability draws.
      const crowd = Math.max(others.get(pair.a)!, others.get(pair.b)!)
      const likelihood = Math.min(chance.cap, base + Math.min(base / 2, chance.familiar) * mutual)
      if (this.rng() >= likelihood * repeat / crowd) continue
      // A crowded doorway often has several pairs at exactly zero distance.
      // A random rank avoids pairing by roster order, while retaining a slight
      // preference for nearby acquaintances over a complete stranger.
      const priority = this.rng() + proximity.familiarPriority * mutual * repeat - proximity.distancePenalty * pair.distance / proximity.room
      candidates.push({ pair, priority })
    }
    for (const { pair } of candidates.sort((x, y) => y.priority - x.priority)) {
      this.host.runSignal().throwIfAborted()
      if (this.attempted(pair.a) || this.attempted(pair.b)) continue
      const a = pair.a.persona?.initiative ?? 50, b = pair.b.persona?.initiative ?? 50
      const swap = this.rng() * (a + b || 2) >= (a + b ? a : 1)
      await this.encounter(swap ? { ...pair, a: pair.b, b: pair.a } : pair, 'auto')
    }
  }

  async trigger(initiatorId?: string, responderId?: string, planned?: { openingLine: string; maxRounds: number }): Promise<EncounterOutcome> {
    const initiator = initiatorId ? this.student(initiatorId) : undefined
    const responder = responderId ? this.student(responderId) : undefined
    if (initiatorId && !initiator || responderId && !responder) return unavailable('找不到指定的校园同学。')
    if (initiator && initiator === responder) return unavailable('请选择两位不同的同学。')
    for (const s of [initiator, responder]) {
      if (!s) continue
      const activity = s.schedule[s.activeStepIndex]?.eventId
      if (activity === 'attend_class') return unavailable(s.name + '正在上课，等下课再聊吧。')
      if (activity === 'sleep_in_dorm') return unavailable(s.name + '还在睡觉。')
      if (activity === 'eat_at_canteen') return unavailable(s.name + '正在吃饭，等吃完再聊吧。')
      if (urgentMeal(s.hunger, this.host.meta.tickInDay)) return unavailable(s.name + '很饿，想先去吃饭。')
      if (s.energy <= LOW_ENERGY) return unavailable(s.name + '精力不足，想先休息。')
      if (!this.eligible(s)) return unavailable(s.name + '正在交谈、赴约或忙别的事。')
      if (this.attempted(s)) return unavailable(s.name + '刚决定过要不要搭话，稍后再试。')
    }
    const pairs = this.pairs()
    const nearest = pairs.find(p => (!initiator || p.a === initiator || p.b === initiator)
      && (!responder || p.a === responder || p.b === responder) && !this.attempted(p.a) && !this.attempted(p.b))
    if (!nearest) {
      if (initiator && responder && this.store.isOnCooldown(initiator.id, responder.id, this.host.meta.day, this.host.meta.tickInDay)) {
        return unavailable('两人才刚碰过面，等一会儿再聊吧。')
      }
      return unavailable('附近暂无合适的同学，需要两人靠近且有时间赶上接下来的约定。')
    }
    const swap = nearest.b === initiator || nearest.a === responder
    return this.encounter(swap ? { ...nearest, a: nearest.b, b: nearest.a } : nearest, planned ? 'scheduled' : 'manual', planned)
  }

  private sharedHobby(s: Student, peer: Student) {
    return latestSharedHobby(this.memory.experiences(s.id, this.host.meta.day - 6), peer.id)
  }

  private prompt(s: Student, peer: Student, locale: string, tick: number, score: number): SocialPromptInput {
    const memories = selectMemories(this.memory, s, this.host.meta.day, locale, peer.id, tick)
    return this.buildSocialPrompt(s, peer, locale, tick, score, memories)
  }

  private async promptAsync(s: Student, peer: Student, locale: string, tick: number, score: number): Promise<SocialPromptInput> {
    const memories = await selectMemoriesAsync(this.memory, s, this.host.meta.day, locale, peer.id, tick, {
      embeddingProvider: createEmbeddingProviderFromEnv(),
    })
    return this.buildSocialPrompt(s, peer, locale, tick, score, memories)
  }

  private buildSocialPrompt(s: Student, peer: Student, locale: string, tick: number, score: number, memories: string[]): SocialPromptInput {
    const known = knownPeer(this.memory, s.id, peer.id)
    const state = currentContext(this.memory, s, this.host.meta.day, tick)
    const played = this.sharedHobby(s, peer)
    if (played) memories.unshift('第' + played.day + '天和眼前同学一起' + hobbyActions[played.hobby] + '。')
    const finished = this.justFinished(s, locale)
    const departure = finished && ({ class: '刚刚下课', meal: '刚刚吃完饭', activity: '刚刚结束活动' })[finished]
    return { selfId: s.id, peerName: known.name ?? '这位同学', peerMajor: known.major, count: known.count, departure,
      lesson: classContext(this.memory, s.id, peer.id, this.host.meta.day, tick),
      peerHobbies: knownHobbies(this.memory.dialogues(s.id), peer.id),
      immediateState: state.text, justAte: state.justAte,
      placeName: this.place(locale)?.name ?? locale, day: this.host.meta.day, tick, activity: s.verb,
      readiness: score >= socialRules.deep ? '愿意多聊一会儿' : '可以短聊几句',
      memories: memories.slice(0, 6),
      relationship: this.relationships.getRelationships(s.id)[peer.id] }
  }

  private willingness(s: Student, peer: Student, locale: string, initiation: boolean) {
    const { day, tickInDay: tick } = this.host.meta
    const next = [
      ...this.store.activeAppointmentsFor(s.id, day),
      ...this.host.world().timetable.filter(c => c.targetStudentIds.includes(s.id) && c.startTick > tick),
    ]
    const slack = Math.min(...next.map(e => e.startTick - tick - this.travel(s, locale, e.locale)))
    return willingness(s, initiation, day, tick, locale, this.relationships.getRelationships(s.id)[peer.id],
      this.memory.dialogues(s.id), slack, this.justFinished(s, locale))
  }

  private speechIssue(line: string, input: SocialPromptInput, peer: Student, appointment: boolean,
      context: readonly { text: string }[] = []) {
    if (!line || line.includes('〔已隐藏〕') || /[\r\n]/.test(line)) return '回复不是有效的单句台词'
    const meeting = meetingPoint(line)
    if (meeting && input.meetingLocale !== meeting) return input.meetingLocale
      ? '碰面地点与登记地点不一致，请按' + this.place(input.meetingLocale)?.name + '回应'
      : '双方还未确认这次见面，请先询问意愿'
    if (!appointment && promisesMeeting(line)) return '普通回复不能直接约定活动'
    if (unsupportedAttendance(this.memory, input.selfId, line, context, input.day, input.tick)) return '没有本人参加该活动的记录'
    const givenName = /^[\u3400-\u9fff]{3,4}$/.test(peer.name) ? peer.name.slice(1) : ''
    if ((!input.peerMajor && line.includes(peer.major)) || (input.peerName !== peer.name &&
      (line.includes(peer.name) || givenName && line.includes(givenName)))
      || (!input.count && /上次|上回|又见面|好久不见|最近怎么样|老朋友|一起|咱俩|约个|下次约|约你|等你/.test(line))) return '使用了未经确认的身份或交往经历'
    const { selfId, day, tick } = input
    const s = this.student(selfId)
    const greeting = greetingIssue(line, tick)
    if (greeting) return greeting
    if (input.lesson !== 'same' && assumesSameLesson(line)) return '没有共同上这节课的记录，可问对方上了什么课'
    if (input.count) {
      const history = conversationHistory(this.memory, selfId, peer.id, day, tick)
      if (reversesTask(line, selfId, history.reports)) return '这件事的归属与本人自述不符，别把自己的任务问给对方'
      if (!appointment && !context.length && line.length > 6 && history.openings.includes(line)) return '向这位同学重复了先前的开场，请换个切入点'
      if (/(?:我叫|我的名字是|你可以叫我)/.test(line) && line.includes(s.name)
        && history.gaveName && !/名字|怎么称呼|叫什么/.test(context.at(-1)?.text ?? '')) return '已经向对方介绍过姓名了'
      const conflict = meetingConflict(meetingsWith(this.memory, selfId, peer.id, day, tick), day, line, context)
      if (conflict) return conflict
    }
    return knowledgeIssue(s, peer, this.host.world(), day, tick, line, context)
  }

  private speech(text: unknown, backup: string, input: SocialPromptInput, peer: Student, appointment = false,
      context: readonly { text: string }[] = []) {
    const line = casual(typeof text === 'string' ? redactText(text, this.client.config.secretValues()) : '', '')
    if (this.speechIssue(line, input, peer, appointment, context)) return backup
    if (input.justAte && /(?:^|[，。！ ]|我)(?:我)?(?:也|还|都|快|有点|真的|已经|正好)*(?:没吃|饿[死坏了着得啦啊]|肚子饿|空着肚子)/.test(line)
      && !/[?？]/.test(line)) return appointment ? '' : '我刚吃过了。'
    return line
  }

  /** Only confirmed words from this conversation can add to a partner's profile mid-chat. */
  private heard(input: SocialPromptInput, peer: Student, lines: ChatLine[]) {
    const [selfIntro] = disclosures(lines, [peer])
    if (selfIntro?.name) input.peerName = selfIntro.name
    if (selfIntro?.major) input.peerMajor = selfIntro.major
    if (selfIntro?.hobbies) input.peerHobbies = [...new Set([...(input.peerHobbies ?? []), ...selfIntro.hobbies])]
    return input
  }

  private facts(s: Student, peer: Student, day: number, tick: number) {
    const shared = new Set(this.memory.dialogues(s.id).filter(d => d.peerIds.includes(peer.id)).flatMap(d => d.sharedFactIds ?? []))
    const discussedCourses = new Set(s.knownFacts?.filter(f => f.kind === 'course' && shared.has(f.id)).map(f => f.title))
    return shareableFacts(s, day, tick).filter(f => [...f.title].length <= 18 && !shared.has(f.id)
      && !peer.knownFacts?.some(other => other.id === f.id)
      && !(f.kind === 'course' && discussedCourses.has(f.title))
      && !(f.kind === 'bulletin' && /午餐/.test(f.content) && (tick < 61 || tick >= 98)))
  }

  private async decide(s: Student, prompt: string, tools: OpenAIFunctionTool[], fallback: Decision,
      input: SocialPromptInput, peer: Student, context: readonly { text: string }[] = []): Promise<Decision> {
    const signal = this.host.runSignal()
    signal.throwIfAborted()
    if (!s.persona || !this.client.config.resolve(s.id)) return fallback
    const result = await chooseSocialAction(this.client, s.id, [
      { role: 'system', content: buildStudentSystemPrompt(s.persona, true) }, { role: 'user', content: prompt },
    ], tools, fallback, signal, choice => {
      const { openingLine, text, closingLine, reply } = choice.args
      const line = choice.name === 'start_chat' ? openingLine : choice.name === 'reply_chat' ? text :
        choice.name === 'end_chat' ? closingLine : ['accept_chat', 'decline_chat', 'respond_appointment'].includes(choice.name) ? reply : undefined
      if (typeof line !== 'string') return
      return this.speechIssue(redactText(line.trim(), this.client.config.secretValues()), input, peer,
        choice.name === 'respond_appointment', context)
    })
    signal.throwIfAborted()
    if (result.recovered) logDecision(s, { day: input.day, tick: input.tick, kind: 'chat', title: '模型重试成功',
      reason: result.recovered, peerId: peer.id, source: 'model', result: '使用第二次回复' })
    return result
  }

  private async encounter(pair: Pair, trigger: DecisionEntry['trigger'], planned?: { openingLine: string; maxRounds: number }): Promise<EncounterOutcome> {
    const { a, b, locale, maxSlots } = pair
    const { day, tickInDay: tick } = this.host.meta
    const ids = { initiatorId: a.id, responderId: b.id }
    this.store.markAttempt(a.id, b.id, day, tick)
    const first = this.willingness(a, b, locale, true), second = this.willingness(b, a, locale, false)
    const prompt = await this.promptAsync(a, b, locale, tick, first.score)
    const replyPrompt = await this.promptAsync(b, a, locale, tick, second.score)
    const count = Math.min(prompt.count, replyPrompt.count)
    const readiness = Math.min(first.score, second.score)
    const stageLimit = !count ? 4 : count < 3 ? 6 : 8
    const attention = readiness < socialRules.brief ? 2 : readiness < socialRules.short ? 3 : readiness < socialRules.deep ? 5 : 8
    const cap = Math.min(stageLimit, attention, maxSlots * CHAT_ROUNDS_PER_TICK, planned?.maxRounds ?? 8)
    const history = count ? this.memory.dialogues(a.id).filter(row => row.peerIds.includes(b.id)) : []
    const previous = history.at(-1)
    const left = this.justFinished(a, locale)
    const revisit = !left && previous?.topic && topicVenue(previous.topic) && previous.locale !== locale && previous.day === day
    const hobby = !revisit && locale !== 'indoor_library'
      ? hobbyExchange(a, b, day, tick, previous, this.sharedHobby(a, b)?.hobby, !!left) : undefined
    const facts = this.facts(a, b, day, tick)
    const lead = revisit || hobby ? undefined : left
      ? exitConversation(a, b, locale, day, tick, left, left === this.justFinished(b, locale), facts, history, this.memory)
      : factExchange(a, previous, day, tick, locale, facts)
    const exchange = hobby ?? lead?.exchange ?? localExchange(a, b, day, tick, locale, previous)
    if ((prompt.justAte || replyPrompt.justAte) && /食堂午饭|食堂菜品|吃饭|食堂排队|食堂拼桌|食堂座位/.test(exchange[0])) {
      exchange[1] = (count ? '' : '同学，') + '你平时常来这边吃饭吗？'
      exchange[2] = '偶尔来，怎么啦？'
      exchange[3] = prompt.justAte ? '我刚吃完，感觉还不错。' : '随便问问。'
      exchange[4] = '嗯，回头见。'
    }
    if (previous && prompt.peerName === b.name && (day + tick) % 2 === 0) {
      exchange[1] = b.name + '，' + exchange[1].replace(/^(又碰见了。|嗨，|同学，)/, '')
    }
    const [, hello, response] = exchange
    const log = (s: Student, choice: Decision, title: string, result: string) => {
      const { score, factors, reason } = s === a ? first : second
      const place = this.place(locale)?.name ?? '校园里'
      const main = choice.source === 'model' && (choice.name === 'pass_by' || choice.name === 'decline_chat')
        ? '此刻选择继续自己的安排' : reason
      logDecision(s, { day, tick, trigger, kind: 'encounter', peerId: (s === a ? b : a).id, title,
        reason: '在' + place + '遇见' + (s === a ? b : a).name + '，' + main + '。', score, factors,
        source: choice.source ?? 'rule', fallback: choice.fallback, result,
        goals: s.goals?.filter(g => g.status === 'active' || g.status === 'pending').map(g => g.title),
        memories: (s === a ? prompt : replyPrompt).memories })
    }
    let offer: Decision = { name: 'pass_by', args: {} }
    if (first.score >= socialRules.talk) {
      offer = await this.decide(a, buildEncounterDecisionPrompt(prompt, cap), encounterTools(cap),
        { name: 'start_chat', args: planned ?? { openingLine: hello, maxRounds: cap } }, prompt, b)
    }
    this.host.runSignal().throwIfAborted()
    if (offer.name === 'pass_by') {
      this.store.setCooldown(a.id, b.id, day, tick + 2)
      const action = first.score >= socialRules.nod ? '点点头，继续自己的事' : '没有停下来'
      const reason = offer.source === 'model' ? '选择暂不打扰' : first.reason
      log(a, offer, '放弃搭话', action)
      return { ok: true, status: 'passed', message: a.name + action + '（' + reason + '）。', ...ids }
    }
    const opening = this.speech(offer.args.openingLine, hello, prompt, b)
    this.heard(replyPrompt, a, [{ speakerId: a.id, speakerName: a.name, text: opening, round: 1, tick }])
    const decline = second.score < socialRules.nod ? '抱歉，得先走了。' : '不好意思，我得先忙一会儿。'
    const interest = hobbyFromText(opening)
    const fallbackReply = interest && /喜欢|爱好|平时/.test(opening)
      ? interestsOf(b.persona).includes(interest) ? '我也喜欢' + hobbyActions[interest] + '。' : '我平时接触得不多。'
      : '嗯，怎么了？'
    const localReply = opening === hello ? response : localAnswer(b, opening, fallbackReply, this.memory.experiences(b.id, day - 6), day, tick)
    const answer = second.score < socialRules.talk ? { name: 'decline_chat', args: { reply: decline } } :
      await this.decide(b, buildChatAcceptPrompt(replyPrompt, opening), CHAT_ACCEPT_TOOLS,
        { name: 'accept_chat', args: { reply: localReply } }, replyPrompt, a, [{ text: opening }])
    this.host.runSignal().throwIfAborted()
    const declined = answer.name === 'decline_chat'
    const reply = this.speech(answer.args.reply, declined ? decline : localReply, replyPrompt, a, false, [{ text: opening }])
    log(a, offer, '尝试搭话', declined ? '对方婉拒' : '开始交谈')
    log(b, answer, declined ? '婉拒搭话' : '接受搭话', declined ? '继续原来的安排' : '开始交谈')
    if (declined) {
      this.host.say(b, reply)
      this.store.setCooldown(a.id, b.id, day, tick + 4)
      for (const student of [a, b]) this.memory.recordEnvironment(student.id, { day, tick, locale, eventId: 'initiate_chat',
        summary: student === a ? '我想搭话，对方说：“' + reply + '”' : '有同学搭话，我婉拒了。', details: ids })
      return { ok: true, status: 'declined', message: b.name + '：' + reply, ...ids }
    }
    const requested = typeof offer.args.maxRounds === 'number' && Number.isFinite(offer.args.maxRounds)
      ? Math.trunc(offer.args.maxRounds) : cap
    const maxRounds = Math.max(1, Math.min(cap, requested))
    const chat: ActiveChatSession = { id: randomUUID(), ...ids, locale, day, startTick: tick, maxRounds,
      exchange, ...(opening === hello && lead ? { leadFactId: lead.id } : {}), scores: { [a.id]: first.score, [b.id]: second.score },
      maxSlots: Math.ceil(maxRounds / CHAT_ROUNDS_PER_TICK), roundsCompleted: 1, ended: false, appointmentIds: [], lines: [] }
    this.append(chat, a, opening, 1, tick)
    this.append(chat, b, reply, 1, tick)
    if (answer.source && farewell.test(reply)) {
      chat.endReason = '道别'
      chat.endSource = answer.source
    }
    if (!offer.source && !answer.source && !chat.leadFactId && !count &&
        (locale === 'outdoor_road_01' || readiness < socialRules.brief)) {
      chat.endReason = '简单问答后继续自己的事'
    }
    this.host.beginChat(chat)
    await this.prepareSlot(chat, tick)
    this.host.runSignal().throwIfAborted()
    this.playback(0)
    return { ok: true, status: 'started', message: a.name + '和' + b.name + '聊起来了。', ...ids, chatId: chat.id }
  }

  private append(chat: ActiveChatSession, s: Student, text: string, round: number, tick: number, factId?: string) {
    // Never teach from rejected proposals, unsent drafts or the mere presence
    // of a tool. Explicit shares already have their own checked payload.
    if (!factId) {
      const peer = this.student(chat.initiatorId === s.id ? chat.responderId : chat.initiatorId)
      const spoken = spokenReference(s, peer, chat.day, tick, text, chat.lines.at(-1)?.text)
      if (spoken && receiveFact(peer, chat.day, tick, spoken, s.id)) {
        factId = spoken.id
        logDecision(s, { day: chat.day, tick, kind: 'information', title: '交谈中分享消息', peerId: peer.id,
          reason: spoken.status === 'heard' ? '明确转述听闻' : '台词提到已知消息', source: 'rule', result: spoken.title })
      }
    }
    chat.lines.push({ speakerId: s.id, speakerName: s.name, text, round, tick, ...(factId ? { factId } : {}) })
  }

  private earliest(chat: ActiveChatSession, locale: string) {
    return chat.startTick + chat.maxSlots + 1 + Math.max(...[chat.initiatorId, chat.responderId].map(id =>
      this.travel(this.student(id), chat.locale, locale)))
  }

  private validActivityCall(eventId: string, person: Student, peerId: string, place: CampusLocale, tick: number,
    duration: number, args: Record<string, unknown>) {
    const call = campusEventRegistry.validateCall(eventId, {
      agentId: person.id, agentName: person.name, locale: place.id, tick, weather: this.host.weather(),
      hunger: person.hunger, energy: person.energy, nearbyAgentIds: [peerId],
      availablePropIds: place.props.map(p => p.id), travelSlots: (from, to) => this.distance(from, to),
    }, args)
    return call.ok && call.slots === duration
  }

  private invitationOptions(chat: ActiveChatSession, speaker: Student) {
    if (chat.pendingInvitation || chat.attemptedInvitation || chat.invitationBlocked || chat.appointmentIds.length) return []
    if (/不打扰|再见|回头见|先走|先忙|先不约|不太方便|没空|下次再/.test(chat.lines.at(-1)?.text ?? '')) return []
    const ids = [chat.initiatorId, chat.responderId]
    if (ids.some((id, i) => (chat.scores?.[id] ?? 0) < socialRules.invite || !knownPeer(this.memory, id, ids[1 - i]).count)) return []
    const venues = chat.lines.map(line => topicVenue(line.text))
    return campusEventRegistry.listPairActivities().filter(e => e.id === 'hobby_together'
      ? !!hostHobby(speaker, chat.lines) : venues.some(venue => venue && matchesLocale(e.scope, venue))).map(e => e.id)
  }

  private validateInvitation(chat: ActiveChatSession, s: Student, peer: Student, args: Record<string, unknown>,
    reject?: (reason: string) => undefined): Invitation | undefined {
    const { activityEventId, title, locale, day = chat.day, startTick, durationSlots, pitch } = args
    const input = this.prompt(s, peer, chat.locale, this.host.meta.tickInDay, socialRules.invite)
    if (typeof locale === 'string') input.meetingLocale = locale
    const spokenPitch = this.speech(pitch, '', input, peer, true, chat.lines)
    const future = day !== chat.day
    if (typeof activityEventId !== 'string' || typeof locale !== 'string' || typeof title !== 'string' || !title.trim()
      || typeof day !== 'number' || !Number.isInteger(day) || day < chat.day || day > chat.day + 7
      || !spokenPitch || typeof startTick !== 'number' || !Number.isInteger(startTick)
      || typeof durationSlots !== 'number' || !Number.isInteger(durationSlots) || durationSlots < 1) return reject?.('日期、时长或邀约台词不合规')
    if (!this.place(locale)) return reject?.('没有这个约定地点')
    if (future ? startTick + durationSlots > 135 : startTick + durationSlots > TICKS_PER_DAY) return reject?.('结束时间太晚')
    if (!future && startTick < this.earliest(chat, locale)) return reject?.('聊天结束后没有足够时间赶到')
    if (!future && (/明[早晚天日]|后天|下周|下星期/.test(spokenPitch) ||
        /周[一二三四五六日]/.test(spokenPitch) && !spokenPitch.includes(weekday(day)))) return reject?.('台词中的日期与提案不一致')
    if (!this.invitationOptions(chat, s).includes(activityEventId)) return reject?.('当前话题或意愿不支持这项邀约')
    const hobby = activityEventId === 'hobby_together' ? hostHobby(s, chat.lines) : undefined
    if (activityEventId === 'hobby_together') {
      if (!hobby || locale !== s.dorm || durationSlots !== hobbySlots[hobby] ||
        (args.hobby !== undefined && args.hobby !== hobby) ||
        (hobbyFromText(title + spokenPitch) ?? hobby) !== hobby) return reject?.('爱好、寝室或活动时长不匹配')
    } else if (!chat.lines.some(line => topicVenue(line.text) === locale)) return reject?.('约定地点与聊天话题不匹配')
    const event = campusEventRegistry.listPairActivities().find(e => e.id === activityEventId)
    const place = this.place(locale)
    if (!event || !place || event.scope.kind !== 'locales' || (event.scope.minParticipants ?? 1) > 2
      || (event.scope.maxParticipants ?? 2) < 2) return reject?.('该活动不支持在这里双人参加')
    const timetable = future ? coursesForDay(day, this.host.students()) : this.host.world().timetable
    for (const [person, other] of [[s, peer], [peer, s]]) {
      if (future && startTick < (person.persona?.wakeTick ?? 45) + this.distance(person.dorm, locale)) return reject?.('起床后无法及时赶到')
      const eventArgs = { ...(event.timing.kind === 'bounded' ? { slots: durationSlots } : {}),
        ...(hobby ? { hobby } : {}), appointment_id: chat.id, partner_id: other.id }
      if (!this.validActivityCall(activityEventId, person, other.id, place, startTick, durationSlots, eventArgs)) return reject?.('不符合活动的开放条件或时长')
      const appointments = this.store.activeAppointmentsFor(person.id, day).map(a => ({ ...a, endTick: a.startTick + a.durationSlots }))
      if (activityEventId === 'dine_together') {
        if (appointments.some(a => a.activityEventId === activityEventId && sameSitting(startTick, a.startTick))) return reject?.('这顿饭已经有约了')
        if (!future) {
          const now = this.host.meta.tickInDay
          const meals = this.memory.experiences(person.id, day).filter(e => completedMeal(e, day, now))
          if (repeatsMeal(startTick, person.hunger, meals) || person.schedule.some(step =>
            step.eventId === 'eat_at_canteen' && step.startTick >= now && sameSitting(step.startTick, startTick))) return reject?.('与已吃或已安排的餐次重复')
        }
      }
      const classes = timetable.filter(c => c.targetStudentIds.includes(person.id) && (future || c.endTick > chat.startTick))
      for (const locked of [...appointments, ...classes]) {
        const finish = startTick + durationSlots, lockedEnd = locked.endTick
        if (!(lockedEnd + this.distance(locked.locale, locale) <= startTick ||
          finish + this.distance(locale, locked.locale) <= locked.startTick)) return reject?.('与课程、已有约定或路程冲突')
      }
    }
    const when = (Math.ceil(day / 7) > Math.ceil(chat.day / 7) ? '下' : '') + appointmentTime(day, startTick)
    if (hobby) return { activityEventId, title: '一起' + hobbyActions[hobby], day, locale, startTick, durationSlots,
      pitch: when + '，要来我寝室一起' + hobbyActions[hobby] + '吗？' }
    const futurePitch = `${when}，去${place.name}${event.visual.verb}吗？`
    return { activityEventId, title: this.speech(title, event.name, input, peer, true),
      day, locale, startTick, durationSlots, pitch: future ? futurePitch : spokenPitch }
  }

  private localInvitation(chat: ActiveChatSession, s: Student, peer: Student) {
    const hobby = hostHobby(s, chat.lines)
    // Give the pair time to actually talk about the hobby before suggesting a visit.
    if (chat.lines.length < 4 && (hobby || chat.exchange?.[0].startsWith('爱好 · ') && chat.lines[0].text === chat.exchange[1])) return
    const venue = hobby ? s.dorm : topicVenue(chat.lines.map(l => l.text).join(' '))
    if (!venue || venue === chat.locale) return
    const earliest = this.earliest(chat, venue)
    for (const event of campusEventRegistry.listPairActivities()) {
      if (!matchesLocale(event.scope, venue)) continue
      const durationSlots = hobby ? hobbySlots[hobby] : event.timing.kind === 'fixed' ? event.timing.slots :
        event.timing.kind === 'bounded' ? event.timing.minSlots : undefined
      // Try a real gap tomorrow if classes, travel or quiet hours rule out today.
      for (const day of [chat.day, chat.day + 1]) {
        if (this.store.appointmentsForDay(day).some(a => a.status !== 'cancelled' &&
          (a.participantIds.includes(s.id) || a.participantIds.includes(peer.id)))) continue
        const first = day === chat.day ? earliest : 54
        const starts = event.id === 'dine_together' ? [72, 108] : [first + 2, 66, 90, 99, 114, 120]
        for (const startTick of starts) {
          if (startTick < first || startTick >= 126) continue
          const pitch = event.id === 'dine_together' ? (startTick === 72 ? '中午一起去食堂吃饭吗？' : '晚饭一起去食堂吃？')
            : appointmentTime(day, startTick) + '，要不要' + (hobby ? '一起' + hobbyActions[hobby] :
              venue === 'outdoor_mirror_lake' ? '一起去湖边走走' :
              venue === 'outdoor_sports_field' ? '一起跑两圈' : event.name) + '？'
          const args = { activityEventId: event.id, title: hobby ? '一起' + hobbyActions[hobby] : event.name,
            locale: venue, day, startTick, durationSlots, pitch }
          if (this.validateInvitation(chat, s, peer, args)) return { name: 'propose_appointment', args }
        }
      }
    }
  }

  private async answerInvitation(chat: ActiveChatSession, s: Student, peer: Student, round: number, tick: number) {
    const { hostId, offer, source } = chat.pendingInvitation!
    delete chat.pendingInvitation
    // Even a saved proposal is not a booking. Recheck availability at the actual reply.
    const valid = hostId === s.id && this.validateInvitation(chat, s, peer, { ...offer })
    chat.attemptedInvitation = true
    if (!valid) {
      this.append(chat, peer, '时间好像不太合适，先不约啦。', round, tick)
      logDecision(s, { day: chat.day, tick, kind: 'invitation', peerId: peer.id, title: '邀约未成立',
        reason: '答复时已不符合邀约条件', source: 'rule' })
      return
    }
    const { pitch, title, day, startTick, durationSlots, locale, activityEventId } = offer
    const prompt = this.heard(await this.promptAsync(peer, s, chat.locale, tick, chat.scores?.[peer.id] ?? socialRules.talk), s, chat.lines)
    prompt.meetingLocale = locale
    const today = day === chat.day
    const hobby = activityEventId === 'hobby_together' ? hobbyByDorm[locale] : undefined
    const score = chat.scores?.[peer.id] ?? 0
    const wantRest = (today && peer.energy < 35) || score < socialRules.commit || startTick >= 126
    const curious = hobby && !interestsOf(peer.persona).includes(hobby)
    const notHungry = today && activityEventId === 'dine_together' && peer.hunger < 20
    const exercised = today && locale === 'outdoor_sports_field' && peer.goals?.some(g => g.status === 'completed' && g.locale === locale)
    const busy = today && startTick >= 108 && peer.goals?.some(g => g.status === 'pending' && g.locale !== locale)
    const hesitant = curious && score < socialRules.deep
    const localAccept = prompt.relationship.affinity >= -10 && !wantRest && !notHungry && !exercised && !busy && !hesitant
    const decline = hesitant ? '我还不太熟，先不约啦。' : !today ? '那天不太方便，先不约啦。'
      : notHungry ? '我还不饿，今天就不去了。' : exercised ? '我今天跑过了，改天吧。'
      : busy ? '晚上还有点事，下次吧。' : '今天想自己歇一会儿，下次再约吧。'
    const answer = await this.decide(peer, buildAppointmentResponsePrompt(prompt,
      title, this.place(locale)!.name, startTick, durationSlots, pitch, day), APPOINTMENT_RESPONSE_TOOLS,
      { name: 'respond_appointment', args: { accept: localAccept,
        reply: localAccept ? (curious ? '好呀，到时候你带我试试吧。' : '好呀，那就说好啦，到时候见。') : decline } },
      prompt, s, chat.lines)
    this.host.runSignal().throwIfAborted()
    // A configured provider timing out is not consent. Offline students can
    // still choose explicitly using their own local rules.
    const reply = this.speech(answer.args.reply, '', prompt, s, true, chat.lines)
    const refuses = /不去|不太?行|去不了|没空|没时间|不太?方便|抽不开|算了|改天|下次吧|再约|再说|不一定|不确定|到时候看|不想去|恐怕|有事|赶不上|先不约/.test(reply)
    const accepted = answer.source !== 'fallback' && answer.args.accept === true && !!reply && !refuses
    let response = refuses ? reply : '我还说不准，先不约了。'
    if (accepted) response = today || !answer.source ? reply : '好，那就到时候见。'
    this.append(chat, peer, response, round, tick)
    const result = accepted ? `双方确认第 ${day} 天 ${appointmentTime(day, startTick)} 在${this.place(locale)!.name}见面` : '没有约定'
    logDecision(s, { kind: 'invitation', day: chat.day, tick, title: '发出邀约', reason: '聊到' + (hobby ? hobbyNames[hobby] : this.place(locale)!.name) + '，双方有空',
      peerId: peer.id, source, result })
    logDecision(peer, { kind: 'invitation', day: chat.day, tick, title: accepted ? '接受邀约' : '婉拒邀约',
      reason: accepted ? '同学邀请' + (hobby ? title : campusEventRegistry.get(activityEventId)!.name) : response,
      peerId: s.id, source: answer.source ?? 'rule',
      memories: prompt.memories, fallback: answer.fallback, result })
    if (!accepted) return
    const appointment: SocialAppointment = { id: randomUUID(), type: 'appointment', activityEventId, title, hostId: s.id,
      participantIds: [s.id, peer.id], invitedIds: [peer.id], acceptedIds: [s.id, peer.id], declinedIds: [], attendeeIds: [],
      day, startTick, durationSlots, locale, graceSlots: 1, maxParticipants: 2, status: 'accepted', createdAt: new Date().toISOString() }
    if (today) this.host.addAppointment(appointment)
    this.store.saveAppointment(appointment)
    chat.appointmentIds.push(appointment.id)
  }

  private localTurn(chat: ActiveChatSession, s: Student, peer: Student, tick: number, facts: KnownFact[],
    canInvite: boolean, exchange: NonNullable<ActiveChatSession['exchange']>) {
    const first = s.id === chat.initiatorId
    const last = chat.lines.at(-1)!
    const goodbye = !first ? '回头见。' : chat.locale === 'indoor_dining_hall' ? '那我先走了。'
      : chat.locale === 'indoor_library' ? '那我不打扰你了。' : '那我先走啦。'
    const text = localReplyLine(chat, s, peer, tick, exchange, goodbye,
      knownPeer(this.memory, peer.id, s.id), knownPeer(this.memory, s.id, peer.id),
      knownHobbies(this.memory.dialogues(s.id), peer.id), this.memory.experiences(s.id, chat.day - 6))
    const fact = facts.find(f => f.id === chat.leadFactId) ?? (/[？?]|什么|哪|怎么/.test(last.text) ? facts[0] : undefined)
    const end: Decision = { name: 'end_chat', args: { closingLine: goodbye } }
    const ordinary = text === goodbye ? end : { name: 'reply_chat', args: { text } }
    const answering = /[?？]|你呢/.test(last.text)
    const fallback: Decision = fact && !chat.attemptedInvitation && !/窗口|哪家/.test(last.text) ? { name: 'share_information', args: { infoId: fact.id } }
      : canInvite && !answering && !last.factId && !this.client.config.resolve(s.id)
        ? this.localInvitation(chat, s, peer) ?? ordinary : ordinary
    return { text, goodbye, fallback }
  }

  private async prepareSlot(chat: ActiveChatSession, tick: number) {
    const a = this.student(chat.initiatorId), b = this.student(chat.responderId)
    const exchange = chat.exchange ?? localExchange(a, b, chat.day, tick, chat.locale)
    const earliestStarts = Object.fromEntries(this.host.topology.locales.map(p => [p.id, this.earliest(chat, p.id)]))
    // Round one is already in lines on the first tick. Each subsequent tick
    // starts with a fresh four-line budget, including a deferred invitation reply.
    const spent = chat.lines.filter(line => line.tick === tick).length
    const through = Math.min(chat.maxRounds, chat.roundsCompleted + Math.floor((CHAT_LINES_PER_TICK - spent) / 2))
    while (chat.roundsCompleted < through && !chat.endReason) {
      const round = ++chat.roundsCompleted
      for (const [s, peer] of [[a, b], [b, a]]) {
        if (chat.pendingInvitation) {
          await this.answerInvitation(chat, peer, s, round, tick)
          this.host.runSignal().throwIfAborted()
          continue
        }
        const input = this.heard(await this.promptAsync(s, peer, chat.locale, tick, chat.scores?.[s.id] ?? socialRules.talk), peer, chat.lines)
        const agreement = chat.appointmentIds.at(-1)
        if (agreement) input.meetingLocale = this.store.appointment(agreement)?.locale
        const finalLine = s === b && round === chat.maxRounds
        const invitations = finalLine ? [] : this.invitationOptions(chat, s)
        const facts = conversationFacts(chat, s, peer, this.facts(s, peer, chat.day, tick))
        const prompt = buildChatTurnPrompt({ ...input, round, maxRounds: chat.maxRounds,
          hobbyDorm: invitations.includes('hobby_together') ? s.dorm : undefined,
          memories: input.memories.filter(m => !facts.some(f => m.includes(f.title))).slice(0, 6 - facts.length),
          lines: chat.lines, earliestStarts, invitations, facts, appointments: this.store.upcomingFor(s.id, chat.day) })
        const tools = CHAT_TURN_TOOLS.filter(t => (t.function.name !== 'propose_appointment' || invitations.length)
          && (t.function.name !== 'share_information' || facts.length))
        const { text, goodbye, fallback } = this.localTurn(chat, s, peer, tick, facts, invitations.length > 0, exchange)
        const choice = await this.decide(s, prompt, tools, fallback, input, peer, chat.lines)
        this.host.runSignal().throwIfAborted()
        if (choice.fallback) logDecision(s, { day: chat.day, tick, kind: 'chat', title: '本地接话',
          source: 'fallback', reason: choice.fallback, fallback: choice.fallback, peerId: peer.id })
        if (choice.name === 'end_chat') {
          this.append(chat, s, this.speech(choice.args.closingLine, goodbye, input, peer, false, chat.lines), round, tick)
          chat.endReason = '道别'
          chat.endSource = choice.source ?? 'rule'
          break
        }
        if (choice.name === 'propose_appointment' && !finalLine) {
          let reason = '不符合邀约条件'
          const proposal = this.validateInvitation(chat, s, peer, choice.args, message => { reason = message })
          if (proposal) {
            this.append(chat, s, proposal.pitch, round, tick)
            chat.pendingInvitation = { hostId: s.id, offer: proposal, source: choice.source === 'model' ? 'model' : 'rule' }
            continue
          }
          chat.invitationBlocked = true
          logDecision(s, { day: chat.day, tick, kind: 'invitation', title: '未发出邀约', peerId: peer.id,
            reason, source: 'fallback', fallback: '本次聊天不再提议，继续回应原话题' })
        }
        if (choice.name === 'share_information') {
          const fact = facts.find(f => f.id === choice.args.infoId)
          if (fact) {
            const spoken = spokenFact(fact)
            this.append(chat, s, spoken.text, round, tick, fact.id)
            if (receiveFact(peer, chat.day, tick, spoken.fact, s.id)) {
              logDecision(s, { day: chat.day, tick, kind: 'information', title: '分享消息', peerId: peer.id,
                reason: fact.status === 'heard' ? '转述听闻' : '亲自了解过', source: choice.source ?? 'rule', result: fact.title })
            }
            continue
          }
          logDecision(s, { day: chat.day, tick, kind: 'information', title: '未分享消息', peerId: peer.id,
            reason: '消息不在本人可分享的列表内', source: 'fallback', fallback: '改为简短回应' })
        }
        const line = choice.name === 'reply_chat' ? choice.args.text ?? choice.args.reply : undefined
        const spoken = this.speech(line, text, input, peer, false, chat.lines)
        this.append(chat, s, spoken, round, tick)
        if (choice.source && farewell.test(spoken) || line === undefined && spoken === goodbye) {
          chat.endReason = '道别'
          chat.endSource = line === undefined ? 'fallback' : choice.source
          break
        }
        if (!input.count && !choice.source && s === a && !/[?？]/.test(text)
            && ((chat.scores?.[s.id] ?? 0) < socialRules.short || chat.locale === 'indoor_library' && round === chat.maxRounds)) {
          chat.endReason = '回应后继续原来的安排'
          break
        }
      }
    }
    // A local pair who have finished their topic need not spend ten more
    // minutes just to say goodbye. Never predict or pre-call a model response.
    if (!chat.endReason && !chat.pendingInvitation && chat.roundsCompleted < chat.maxRounds &&
        !this.client.config.resolve(a.id) && !this.client.config.resolve(b.id)) {
      const facts = conversationFacts(chat, a, b, this.facts(a, b, chat.day, tick))
      const next = this.localTurn(chat, a, b, tick, facts, !!this.invitationOptions(chat, a).length, exchange)
      if (next.fallback.name === 'end_chat') chat.endReason = '话题聊完，继续原来的安排'
    }
    this.store.saveChat(chat)
  }

  async advanceChats(endTick: number) {
    for (const chat of this.store.activeChatsFor(this.host.meta.day)) {
      if (endTick <= (chat.lines.at(-1)?.tick ?? chat.startTick)) continue
      if (chat.endReason || chat.roundsCompleted >= chat.maxRounds ||
          endTick >= chat.startTick + chat.maxSlots || endTick >= TICKS_PER_DAY) {
        const a = this.student(chat.initiatorId), b = this.student(chat.responderId)
        const lines = chat.lines.map(line => `${line.speakerName}：${line.text}`)
        const agreement = chat.appointmentIds.flatMap(id => {
          const agreed = this.store.appointment(id)
          return agreed && agreed.status !== 'cancelled' ? [`第 ${agreed.day} 天 ${appointmentTime(agreed.day, agreed.startTick)} ${agreed.title}`] : []
        })
        const introductions = disclosures(chat.lines, [a, b])
        const sharedFactIds = chat.lines.flatMap(l => l.factId ? [l.factId] : [])
        const scripted = chat.exchange && chat.lines[0].text === chat.exchange[1] ? chat.exchange[0] : undefined
        for (const [s, peer] of [[a, b], [b, a]]) {
          const name = introductions.find(i => i.studentId === peer.id)?.name ?? knownPeer(this.memory, s.id, peer.id).name
          const gist = dialogueGist(chat.lines, s.id) ?? '简单打了招呼'
          const topic = scripted ?? gist.split(' / ')[0]
          const summary = `在${this.place(chat.locale)?.name ?? chat.locale}和${name ?? '一位同学'}交谈。 ${gist}`
            + (agreement.length ? ` 还约好了${agreement.join('、')}。` : '')
          this.memory.recordDialogue(s.id, { day: chat.day, tick: chat.startTick, locale: chat.locale, peerIds: [peer.id],
            summary, lines, topic, introductions, sharedFactIds, slots: endTick - chat.startTick }, chat.id)
          logDecision(s, { day: chat.day, tick: endTick, kind: 'chat', title: '结束交谈', peerId: peer.id,
            reason: chat.endReason ?? '聊完了，继续原来的安排', result: '共说了' + lines.length + '句话，用了' + (endTick - chat.startTick) + '帧', source: chat.endSource ?? 'rule' })
          this.relationships.updateRelationship(s.id, peer.id, { day: chat.day, familiarityDelta: 2 }, 'social', chat.id)
        }
        this.store.setCooldown(a.id, b.id, chat.day, endTick + 8)
        chat.ended = true
        chat.endReason ??= '聊完了'
        this.host.endChat(chat)
        this.store.saveChat(chat)
        this.displayed.delete(chat.id)
      } else {
        this.host.extendChat(chat, endTick)
        await this.prepareSlot(chat, endTick)
        this.host.runSignal().throwIfAborted()
      }
    }
    this.playback(0)
  }

  playback(fraction: number) {
    const { day, tickInDay } = this.host.meta
    for (const { chatId, peerId, line } of this.store.playbackLines(day, tickInDay, fraction)) {
      const previous = this.displayed.get(chatId)
      if (previous?.round === line.round && previous.tick === line.tick && previous.speakerId === line.speakerId && previous.text === line.text) continue
      delete this.student(peerId).thought
      this.host.say(this.student(line.speakerId), line.text)
      this.displayed.set(chatId, line)
    }
  }

  private appointmentMemory(s: Student, a: SocialAppointment, tick: number, text: string) {
    const day = this.host.meta.day
    logDecision(s, { day, tick, source: 'rule', kind: 'invitation', title: '约定' +
      (a.status === 'missed' ? '未履行' : a.status === 'completed' ? '完成' : '取消'),
      reason: text, peerId: a.participantIds.find(id => id !== s.id) })
    this.memory.recordEnvironment(s.id, { day, tick, locale: a.locale, eventId: a.activityEventId,
      summary: text, details: { appointmentId: a.id, appointmentDay: a.day, status: a.status, participantIds: a.participantIds,
        plannedTitle: a.title, startTick: a.startTick, arrived: a.attendeeIds.includes(s.id),
        ...(a.activityEventId === 'hobby_together' ? { hobby: hobbyByDorm[a.locale] } : {}) } }, `${a.id}:${a.status}:${s.id}`)
  }

  cancelAppointment(id: string, reason: string) {
    const a = this.store.appointment(id)
    if (!a || a.status !== 'accepted' || a.day < this.host.meta.day
      || a.day === this.host.meta.day && a.startTick <= this.host.meta.tickInDay) return false
    this.withdraw(a, reason)
    return true
  }

  private withdraw(a: SocialAppointment, reason: string) {
    a.status = 'cancelled'
    a.cancelReason = reason
    this.store.saveAppointment(a)
    if (a.day === this.host.meta.day) this.host.removeAppointment(a, reason)
    for (const id of a.participantIds) {
      this.appointmentMemory(this.student(id), a, this.host.meta.tickInDay, `“${a.title}”的约定取消了：${reason}`)
    }
  }

  /** A saved promise can outlive the local definition it was made against. */
  reconcileCatalog() {
    const activities = campusEventRegistry.listPairActivities()
    for (const a of this.store.visibleAppointments(this.host.meta.day)) {
      if (a.type !== 'appointment' || (a.status !== 'accepted' && a.status !== 'active')) continue
      const event = activities.find(e => e.id === a.activityEventId)
      // Restore the agreement they made. Transient hunger, weather and availability may have changed since then.
      const valid = event?.scope.kind === 'locales' && matchesLocale(event.scope, a.locale) &&
        (a.activityEventId !== 'hobby_together' || (this.student(a.hostId)?.dorm === a.locale &&
          a.participantIds.includes(a.hostId) && hobbySlots[hobbyByDorm[a.locale]] === a.durationSlots &&
          hobbyAvailable(hobbyByDorm[a.locale], a.startTick, a.durationSlots))) &&
        (event.scope.minParticipants ?? 1) <= 2 && (event.scope.maxParticipants ?? 2) >= 2 &&
        (event.timing.kind !== 'fixed' || event.timing.slots === a.durationSlots) &&
        (event.timing.kind !== 'bounded' || (event.timing.minSlots <= a.durationSlots && a.durationSlots <= event.timing.maxSlots)) &&
        (a.day > this.host.meta.day || a.participantIds.every(id => this.student(id).schedule.some(step => step.eventId === a.activityEventId && step.args.appointment_id === a.id)))
      if (!valid) this.withdraw(a, '活动目录已更新，原约定的地点或时长已不可用')
    }
  }

  updateAppointments(tick: number) {
    const activated: SocialAppointment[] = []
    for (const a of this.store.appointmentsForDay(this.host.meta.day)) {
      if (a.type !== 'appointment' || tick < a.startTick || (a.status !== 'accepted' && a.status !== 'active')) continue
      const members = a.participantIds.map(id => this.student(id))
      const hobby = a.activityEventId === 'hobby_together' ? hobbyByDorm[a.locale] : undefined
      const finish = a.startTick + a.durationSlots
      if (a.status === 'accepted') {
        if (tick <= a.startTick + a.graceSlots) {
          const arrived = members.filter(s => !s.destination && !s.chatPartnerId && s.locale === a.locale
            && s.schedule.some(step => step.eventId === a.activityEventId && step.args.appointment_id === a.id
              && step.startTick === a.startTick))
          for (const s of arrived) {
            if (!a.attendeeIds.includes(s.id)) a.attendeeIds.push(s.id)
            s.appointmentId = a.id
          }
          if (arrived.length === members.length) {
            a.status = 'active'
            activated.push(structuredClone(a))
            const event = campusEventRegistry.listPairActivities().find(e => e.id === a.activityEventId)
            for (const s of members) {
              s.verb = hobby ? hobbyActions[hobby] : event?.visual.verb ?? '交谈'
              s.status = a.title
            }
          } else {
            for (const s of arrived) s.status = s.verb = `等待${members.find(p => p !== s)!.name}赴约`
          }
          this.store.saveAppointment(a)
        } else {
          this.miss(a, members, tick)
          continue
        }
        if (tick === TICKS_PER_DAY && a.status === 'accepted') {
          this.miss(a, members, tick)
          continue
        }
      }
      if (a.status !== 'active') continue
      if (tick < finish) {
        if (hobby) {
          if (tick === a.startTick || tick === finish - 1) {
            const second = tick !== a.startTick
            this.host.say(members[Number(second)], hobbyActivityLine(hobby, second))
          }
        } else if ((tick - a.startTick) % 2 === 0) this.host.say(members[Math.floor((tick - a.startTick) / 2) % members.length],
          tick === a.startTick ? '你也到了，咱们一起吧。' : '有你一起，时间过得真快。')
        continue
      }
      a.status = 'completed'
      this.store.saveAppointment(a)
      for (const s of members) {
        const peer = members.find(p => p !== s)!
        delete s.appointmentId
        delete s.faceToward
        this.appointmentMemory(s, a, tick, `已在${this.place(a.locale)?.name ?? a.locale}和${peer.name}见面赴约。`)
        this.relationships.updateRelationship(s.id, peer.id, { day: a.day, familiarityDelta: 3 }, 'social', a.id)
      }
    }
    return activated
  }

  private miss(a: SocialAppointment, members: Student[], tick: number) {
    a.status = 'missed'
    a.missedByIds = a.participantIds.filter(id => !a.attendeeIds.includes(id))
    this.store.saveAppointment(a)
    const locale = this.place(a.locale)?.name ?? a.locale
    for (const s of members) {
      const peer = members.find(p => p !== s)!
      const attended = a.attendeeIds.includes(s.id)
      const text = attended ? `在${locale}等了${peer.name}，对方放鸽子没来。` : `错过了和${peer.name}在${locale}的约定。`
      this.appointmentMemory(s, a, tick, text)
      if (attended && a.missedByIds.includes(peer.id)) this.relationships.updateRelationship(s.id, peer.id,
        { day: a.day, affinityDelta: -10, memo: text }, 'social', a.id)
      delete s.appointmentId
      delete s.faceToward
    }
    this.host.removeAppointment(a, '约定已过等候时间')
  }
}
