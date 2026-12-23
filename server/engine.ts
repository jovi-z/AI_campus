import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { CampusRoutes, routeMinutes, walkingSlots, walkProgress, type CampusTopology, type Point } from '../src/campusRoutes'
import { hobbyActions, hobbyByDorm } from '../src/shared/hobbies'
import { TIMETABLE_VERSION } from '../src/shared/timetable'
import { campusEventRegistry, type EventRuntimeContext } from '../src/events'
import type { CampusWeather, StudentFrame } from '../src/shared/protocol'
import { roomActivity, settleStudents } from '../src/shared/studentPlaces'
import { campusStudents } from '../src/shared/students'
import { HUNGRY, LOW_ENERGY, needReminder } from '../src/shared/studentNeeds'
import {
  BASE_MS_PER_TICK, CHAT_ROUNDS_PER_TICK, KERNEL_VERSION, SLOT_MINUTES, TICKS_PER_DAY,
  type PauseRequest, type PauseTarget,
  type ClientToServerMsg, type KernelWorldFrame, type PlannerPort, type ScheduleStep,
  type ServerToClientMsg, type StudentKernelSnapshot, type WorldMeta, type PlannerContext, type WorldResetOptions,
} from '../src/shared/simContracts'
import type { RecordedTickFrame } from '../src/shared/recordingContracts'
import { MockPlanner, planFallbackSegment } from './mockPlanner'
import { runValidationBarrier } from './validator'
import { endLocale, ScheduleTools } from './scheduleTools'
import { SocialEngine } from './socialEngine'
import { SocialStore, type ActiveChatSession, type SocialAppointment, type SocialSnapshot } from './socialStore'
import { LlmPlanner, type SparsePlannerPort } from './llm/planner'
import type { PlanningInput } from './llm/prompts'
import { LlmConfigStore } from './llm/config'
import { teamFetch } from './teamFetch'
import { TeamConflict, TeamWorkspace } from './teamWorkspace'
import { WorldSaves } from './worldSaves'
import { OpenAiCompatibleClient, withAbort } from './llm/client'
import { MemoryStore, type DialogueMemory } from './memoryStore'
import { PersonaStore } from './personas'
import { RelationshipStore } from './relationships'
import { WorldStateStore } from './worldState'
import { activitiesAt, advanceEnvironment, freshEnvironment, posters, plaza, classroom, field, type EnvironmentState } from './environment/calendar'
import { discoverAtFinish, interact, isSpecialOrder, visitAt } from './environment/interactions'
import { migrateSeedNotices, prunePerceptions, readActivity, senseEnvironment } from './environment/perception'
import { CONCERT_STAGE } from '../src/shared/activities'
import { dream_consolidate } from './dream'
import { currentContext, logDecision, personalView, protectLog, selectMemoriesAsync } from './decisions'
import { createEmbeddingProviderFromEnv } from './retrieval/embeddingProvider'
import { mealEvent, urgentMeal } from './meals'
import { needsBreak } from './needs'
import { pauseReached, pauseTarget } from './autoPause'
import { ensureGoals, expireGoals, finishGoals, matchesGoal, restoreFacts, syncGoals } from './motivation'
import { library } from './library'
import { DEFAULT_STATE_DIR, readState, writeState } from './stateFiles'
import { DEFAULT_RECORDINGS_DIR, RecordingError, RecordingStore } from './recordingStore'

export interface EngineOptions {
  rng?: () => number
  startTick?: number
  msPerTick?: number
  planner?: PlannerPort | SparsePlannerPort
  sparse?: boolean
  team?: boolean
  stateDir?: string | null
  recordingsDir?: string | null
  /** Embedded benchmarks and legacy clients may explicitly opt into manual recording. */
  automaticRecording?: boolean
  fetchImpl?: typeof fetch
  env?: NodeJS.ProcessEnv
  topology?: CampusTopology
}

interface Checkpoint {
  environment?: EnvironmentState
  mapHash: string
  day: number
  tick: number
  weather: CampusWeather
  students: StudentKernelSnapshot[]
  walks: [string, Omit<Walk, 'legs'>][]
  awaitingWake: string[]
  social?: SocialSnapshot
  pending?: 'midnight' | { decisions: string[]; fraction: number; destination?: string }
  waitingForFirstPlay?: boolean
  slotFraction?: number
  running?: boolean
  pendingRecording?: RecordingIntent
  temporaryRecordingId?: string
  expectedFrameCount?: number
  autoPause?: PauseTarget
  pausedAtTarget?: boolean
}

interface RecordingIntent { id: string; title?: string; temporary?: boolean }
interface ResetIntent { resetTick: number; resetPersonas: boolean; recording?: RecordingIntent; discardTemporaryId?: string }

async function mapConcurrent<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>) {
  const results: R[] = []
  let next = 0
  async function worker() {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index])
    }
  }
  // Drain every worker before the command queue hands its stores to a new run.
  const workers = await Promise.allSettled(Array.from({ length: Math.min(items.length, limit) }, worker))
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason
  return results
}

type Legs = NonNullable<ReturnType<CampusRoutes['plan']>>
interface Walk {
  legs: Legs
  minutes: number
  from: string
  target: string
  totalSlots: number
  startRatio: number
  /** Fractional start preserves the position when interrupted between clock ticks. */
  startTime: number
  endTick: number
}

const bounded = (value: number) => Math.max(0, Math.min(100, value))
const isTravel = (step: ScheduleStep) => step.eventId === 'move_to' || step.eventId === 'resume_move'
function validStart(tick: number) {
  if (!Number.isInteger(tick) || tick < 0 || tick >= TICKS_PER_DAY) throw new Error('起始帧必须是 0～143 的整数')
  return tick
}

/** Logical time and physiology change only inside serialized whole-slot transitions. */
export class CampusSimulationEngine {
  readonly topology: CampusTopology
  readonly routes: CampusRoutes
  readonly meta: WorldMeta
  students: StudentKernelSnapshot[]
  weather: CampusWeather = 'clear'
  private readonly planner: PlannerPort
  private readonly sparsePlanner?: SparsePlannerPort
  readonly config: LlmConfigStore
  private readonly client: OpenAiCompatibleClient
  readonly team?: TeamWorkspace
  private readonly rng: () => number
  memory!: MemoryStore
  relationships!: RelationshipStore
  social!: SocialStore
  readonly recordings: RecordingStore
  private encounters: SocialEngine
  private socialFraction?: number
  private personas!: PersonaStore
  private world!: WorldStateStore
  private environment = freshEnvironment(1)
  private readonly stateDir: string | null
  private readonly automaticRecording: boolean
  private savedClock?: Checkpoint | ResetIntent
  private deadlineTimer?: ReturnType<typeof setTimeout>
  private resumeOnConnect = true
  private readonly awaitingWake = new Set<string>()
  private readonly initialTick: number
  private readonly baseMs: number
  private readonly walks = new Map<string, Walk>()
  private readonly listeners = new Set<(message: ServerToClientMsg) => void>()
  private pending: Promise<void> = Promise.resolve()
  private initialization: Promise<void> = Promise.resolve()
  private timer?: ReturnType<typeof setInterval>
  private timerStepPending = false
  private fraction = 0
  private anchor = performance.now()
  private frameSequence = 0
  private bubbleSequence = 0
  private lastCommittedFrame?: KernelWorldFrame
  private runEpoch = 0
  private runController = new AbortController()
  private needsFirstPlan = false

  get waitingForFirstPlay() { return this.needsFirstPlan || this.runController.signal.aborted }

  static async create(options: EngineOptions = {}) {
    const engine = CampusSimulationEngine.start(options)
    await engine.ready()
    return engine
  }

  /** The server can accept subscriptions while the first students are considering their day. */
  static start(options: EngineOptions = {}) {
    if (options.team && options.stateDir) WorldSaves.recover(options.stateDir)
    const engine = new CampusSimulationEngine(options)
    engine.initialization = engine.enqueueVoid(async () => {
      if (!await engine.restore()) {
        engine.runController.signal.throwIfAborted()
        if (options.team && !engine.savedClock) {
          // Deploying or opening the site must not spend the team's model credit.
          engine.needsFirstPlan = true
          engine.meta.barrierStatus = 'ready'
          engine.meta.barrierSummary = '共享校园已就绪，等待开始'
        } else {
          if (engine.sparsePlanner) await engine.beginSparseDay(engine.initialTick, engine.memory.latestDay(), true)
          else await engine.plan(engine.students, engine.initialTick, 1)
          await engine.scanEncounters()
        }
      }
      engine.restoreCapture()
      engine.savedClock = undefined
      engine.checkPauseTarget()
      engine.armDeadline()
      engine.checkpoint()
      engine.publishSnapshot()
    })
    return engine
  }

  ready() { return this.initialization }

  private constructor(options: EngineOptions) {
    this.topology = options.topology ?? JSON.parse(readFileSync(new URL('../public/campus_topology.json', import.meta.url), 'utf8'))
    this.routes = new CampusRoutes(this.topology)
    this.initialTick = validStart(options.startTick ?? 45)
    this.baseMs = options.msPerTick ?? BASE_MS_PER_TICK
    if (!Number.isFinite(this.baseMs) || this.baseMs <= 0) throw new Error('每帧播放时间必须大于零')
    // Embedded engines are isolated by default. The HTTP server supplies its project state directory.
    this.stateDir = options.stateDir ?? null
    this.rng = options.rng ?? Math.random
    if (options.team) this.team = new TeamWorkspace(this.stateDir, this.topology.map_hash)
    this.loadWorldStores()
    this.config = options.planner instanceof LlmPlanner ? options.planner.client.config :
      new LlmConfigStore({ stateDir: this.stateDir, env: options.env, team: options.team })
    let recordingsDir = options.recordingsDir
    if (recordingsDir === undefined && this.stateDir !== null) {
      recordingsDir = resolve(this.stateDir) === resolve(DEFAULT_STATE_DIR) ? DEFAULT_RECORDINGS_DIR : join(this.stateDir, 'recordings')
    }
    this.savedClock = readState<Checkpoint | ResetIntent>(this.stateDir, 'clock.json')
    const previous = this.savedClock
    const resumeId = previous && !('resetTick' in previous)
      ? previous.temporaryRecordingId ?? (previous.pendingRecording?.temporary ? previous.pendingRecording.id : undefined)
      : undefined
    this.automaticRecording = options.automaticRecording ?? true
    this.recordings = new RecordingStore(recordingsDir ?? null, this.topology.map_hash, () => this.config.secretValues(),
      this.automaticRecording ? resumeId : undefined)
    this.client = options.planner instanceof LlmPlanner ? options.planner.client :
      new OpenAiCompatibleClient(this.config, { fetchImpl: options.team ? teamFetch : options.fetchImpl, costs: this.team?.costs })
    this.planner = options.planner && 'planDay' in options.planner ? options.planner : new MockPlanner()
    this.sparsePlanner = options.planner && 'planGap' in options.planner ? options.planner :
      options.sparse ? new LlmPlanner(this.client) : undefined
    this.meta = { kernelVersion: KERNEL_VERSION, day: 1, tickInDay: this.initialTick, slotMinutes: SLOT_MINUTES, ticksPerDay: TICKS_PER_DAY,
      timetableVersion: TIMETABLE_VERSION,
      running: false, msPerTick: this.baseMs, barrierStatus: 'planning', barrierSummary: '正在校验今日日程' }
    this.students = this.freshStudents()
    this.encounters = this.createEncounters()
  }

  private loadWorldStores() {
    this.personas = new PersonaStore(this.stateDir)
    this.memory = new MemoryStore(this.stateDir, () => this.personas.all())
    this.world = new WorldStateStore(this.topology, this.stateDir, () => this.personas.all())
    this.relationships = new RelationshipStore(this.personas.all(), this.stateDir)
    this.social = new SocialStore(this.stateDir)
  }

  private createEncounters() {
    return new SocialEngine({
      students: () => this.students, runSignal: () => this.runController.signal,
      topology: this.topology, meta: this.meta, weather: () => this.weather,
      world: () => this.getWorldState(),
      position: s => this.positionOf(s, this.clockFraction()), trip: s => this.remainingTrip(s, this.clockFraction()),
      say: (s, text) => this.say(s, text), beginChat: chat => this.beginChat(chat),
      extendChat: (chat, tick) => this.extendChat(chat, tick), endChat: chat => this.endChat(chat),
      addAppointment: a => this.addAppointment(a), removeAppointment: (a, reason) => this.removeAppointment(a, reason),
    }, this.social, this.memory, this.relationships, this.client, this.rng)
  }

  private freshStudents(): StudentKernelSnapshot[] {
    const students: StudentKernelSnapshot[] = campusStudents(this.routes, this.personas.all()).map(student => ({
      ...student, goals: [], knownFacts: [], decisionLog: [], perceptions: [], activityOptions: [],
      persona: this.personas.get(student.id),
      providerId: this.config.providerIdFor(student.id), verb: '歇脚', hunger: 30, energy: 75,
      schedule: [], activeStepIndex: 0, actionHistory: [], validationAttempts: 0, lastValidationErrors: [] }))
    for (const s of students) protectLog(s, () => this.config.secretValues())
    return students
  }

  private prepareGoals(s: StudentKernelSnapshot) {
    const { day, tickInDay } = this.meta
    prunePerceptions(s, day, tickInDay)
    ensureGoals(s, day, tickInDay, this.memory.lastDream(s.id)?.unresolvedWishes ?? [])
  }

  private serialize<T>(task: () => Promise<T> | T) {
    const next = this.pending.then(task)
    this.pending = next.then(() => {}, () => {})
    return next
  }

  private enqueue<T>(task: () => Promise<T> | T) {
    const epoch = this.runEpoch
    return this.serialize(() => {
      if (epoch !== this.runEpoch) throw new DOMException('世界已重置', 'AbortError')
      this.runController.signal.throwIfAborted()
      return task()
    })
  }

  private enqueueVoid(task: () => Promise<void> | void) {
    const epoch = this.runEpoch
    return this.enqueue(task).catch(error => {
      if (epoch === this.runEpoch || !(error instanceof DOMException && error.name === 'AbortError')) throw error
    })
  }

  private checkpoint(pending?: Checkpoint['pending'], pendingRecording?: RecordingIntent, captureNext = false) {
    if (!this.stateDir || this.runController.signal.aborted || (!pending && this.meta.barrierStatus !== 'ready')) return
    const active = this.recordings.active
    const data: Checkpoint = { mapHash: this.topology.map_hash, day: this.meta.day, tick: this.meta.tickInDay,
      temporaryRecordingId: active?.temporary ? active.id : undefined,
      expectedFrameCount: active?.temporary ? active.frameCount + Number(captureNext) : undefined,
      autoPause: this.meta.autoPause, pausedAtTarget: this.meta.pausedAtTarget,
      weather: this.weather, students: this.students, awaitingWake: [...this.awaitingWake], social: this.social.snapshot(), pending,
      environment: this.environment,
      waitingForFirstPlay: this.needsFirstPlan, running: this.meta.running, pendingRecording,
      slotFraction: this.team && !pending ? this.clockFraction() : undefined,
      walks: [...this.walks].map(([id, { legs: _legs, ...walk }]) => [id, walk]) }
    writeState(this.stateDir, 'clock.json', data)
  }

  private async restore(fromSave = false) {
    const data = this.savedClock
    if (!data) return false
    if ('resetTick' in data) {
      this.clearWorld(data)
      return true
    }
    if (data.mapHash !== this.topology.map_hash) throw new Error('校园存档与当前地图版本不一致')
    // Social and student files can be individually ahead after an interrupted write. Replay the committed clock boundary.
    if (data.social) this.social.restore(data.social)
    this.students = data.students
    Object.assign(this.meta, { day: data.day, tickInDay: data.tick, barrierStatus: 'ready', barrierSummary: '已恢复校园日程' })
    if (data.autoPause) this.meta.autoPause = data.autoPause
    if (data.pausedAtTarget) this.meta.pausedAtTarget = true
    this.resumeOnConnect = data.running !== false
    if (this.team && typeof data.slotFraction === 'number' && data.slotFraction >= 0 && data.slotFraction <= 1) {
      this.anchorAt(data.slotFraction)
    }
    this.weather = data.weather
    this.environment = data.environment ?? freshEnvironment(data.day)
    advanceEnvironment(this.environment, data.day, data.tick, this.weather)
    for (const id of data.awaitingWake) this.awaitingWake.add(id)
    for (const [id, walk] of data.walks) {
      const legs = this.routes.plan(this.routes.locales.get(walk.from)!.arrival_node, this.routes.locales.get(walk.target)!.arrival_node)!
      this.walks.set(id, { ...walk, legs, minutes: routeMinutes(legs) })
    }
    for (const student of this.students) {
      this.refreshMetadata(student)
      protectLog(student, () => this.config.secretValues())
      student.decisionLog ??= []
      if (!student.knownFacts) restoreFacts(student, this.memory.experiences(student.id))
      migrateSeedNotices(student)
      prunePerceptions(student, data.day, data.tick)
      if (!data.waitingForFirstPlay && data.pending !== 'midnight' && !student.goals?.length) {
        this.prepareGoals(student)
        syncGoals(student, data.day, data.tick)
      }
      this.bubbleSequence = Math.max(this.bubbleSequence, student.thought?.sequence ?? 0)
    }
    if (data.waitingForFirstPlay) {
      this.needsFirstPlan = true
      this.meta.barrierSummary = '校园已重置，等待开始'
      if (data.pendingRecording) this.finishResetRecording(data.pendingRecording)
      return true
    }
    if (data.pending === 'midnight') await this.finishNight()
    else {
      this.encounters.reconcileCatalog()
      const pending = data.pending
      const candidates = this.students.filter(s => pending?.decisions.includes(s.id) || !s.schedule[s.activeStepIndex])
      if (fromSave && candidates.length) throw new Error('这份存档缺少当前日程，已取消恢复。')
      if (candidates.length) {
        await this.activateSparse(candidates, pending?.fraction, pending?.destination)
        await this.startScheduledChats()
      }
    }
    return true
  }

  private refreshMetadata(student: StudentKernelSnapshot) {
    const persona = this.personas.get(student.id)
    const { name, gender, major, dorm, look } = persona
    Object.assign(student, { name, gender, major, dorm, look, persona, providerId: this.config.providerIdFor(student.id) })
  }

  getStudents() {
    return this.students.map(({ id, status, providerId }) => ({ ...this.personas.get(id), status, providerId }))
  }
  private activities() { return activitiesAt(this.environment, this.meta.day, this.meta.tickInDay) }
  getWorldState() {
    const world = this.world.snapshot(this.meta.day)
    const activities = this.activities()
    world.bulletinBoards.plaza_bulletin_board.push(...posters(activities, plaza))
    world.bulletinBoards.lecture_bulletin.push(...posters(activities, classroom))
    return world
  }
  getRelationships() { return this.relationships.all() }
  getSocialState() {
    return { ...this.social.snapshot(), pairActivities: campusEventRegistry.listPairActivities().map(({ id, name, scope, timing }) =>
      ({ id, name, scope, timing })) }
  }
  getStudentMemory(id: string) { return { ...this.memory.active(id), relationships: this.relationships.getRelationships(id) } }
  getLlmConfig() { return this.config.getPublic() }
  getLlmStats() { return this.client.getStats() }

  private modelsUsed() {
    return Object.fromEntries(this.students.map(({ id }) => {
      const provider = this.config.resolve(id)
      return [id, provider ? provider.name + ' · ' + provider.model : '本地确定性规划']
    }))
  }

  private recordingFrame(fraction = this.clockFraction()): RecordedTickFrame {
    const { day, tickInDay } = this.meta
    const chats = this.social.activeChatsFor(day)
    return {
      index: this.recordings.active?.frameCount ?? 0, day, tickInDay, weather: this.weather,
      timetableVersion: this.meta.timetableVersion,
      activities: this.activities(),
      ...(fraction > 0 ? { slotFraction: Math.min(fraction, 1) } : {}),
      students: this.students.map(s => ({ ...s, ...this.positionOf(s, fraction) })),
      walks: [...this.walks].map(([studentId, { legs: _legs, ...walk }]) => ({ studentId, ...walk })),
      appointments: this.social.visibleAppointments(day),
      activeChats: chats.map(({ id, initiatorId, responderId, locale, day, startTick, maxRounds, maxSlots, roundsCompleted }) =>
        ({ id, initiatorId, responderId, locale, day, startTick, maxRounds, maxSlots, roundsCompleted })),
      chatLinesInSlot: chats.flatMap(chat => chat.lines.filter(line => line.tick === tickInDay)
        .map(({ speakerId, speakerName, text, round }) => ({ chatId: chat.id, speakerId, speakerName, text, round }))),
      memories: Object.fromEntries(this.students.map(s => [s.id, this.getStudentMemory(s.id)])),
      relationships: this.getRelationships(), bulletinBoards: this.getWorldState().bulletinBoards,
    }
  }

  private restoreCapture() {
    if (!this.automaticRecording || this.runController.signal.aborted) return
    const active = this.recordings.active
    const clock = this.savedClock
    const expected = clock && 'temporaryRecordingId' in clock && clock.temporaryRecordingId === active?.id
      ? clock.expectedFrameCount ?? 0 : 0
    if (!active) {
      // Persist ownership before creating the first frame. Existing worlds start
      // here, without fabricating footage for earlier unrecorded ticks.
      const intent = { id: randomUUID(), temporary: true }
      this.checkpoint(undefined, intent)
      this.finishResetRecording(intent)
    } else if (active.endDay < this.meta.day || (active.endDay === this.meta.day &&
        (active.endTick < this.meta.tickInDay || active.endTick === this.meta.tickInDay && active.frameCount < expected))) {
      // Recovery may have committed a clock boundary just before the frame write.
      this.captureRecording(0)
    }
  }

  private captureRecording(fraction?: number) {
    if (this.recordings.active && !this.runController.signal.aborted) {
      this.recordings.capture(this.recordingFrame(fraction), this.modelsUsed())
    }
  }

  private commitFrame(fraction?: number) {
    // Weather, conversations and profile edits can produce multiple frames at
    // the same tick. Persist the exact expected count before the archive write.
    this.checkpoint(undefined, undefined, true)
    this.captureRecording(fraction)
  }

  startRecording(title?: string) {
    return this.enqueue(() => {
      const active = this.recordings.active
      if (active?.temporary) {
        const recording = title?.trim() ? this.recordings.rename(active.id, title) : active
        this.publishSnapshot()
        return recording
      }
      const recording = this.recordings.start(title, this.modelsUsed(), this.recordingFrame())
      this.publishSnapshot()
      return recording
    })
  }

  stopRecording() {
    return this.enqueue(() => {
      const active = this.recordings.active
      if (active?.temporary) return this.recordings.archiveCurrent(active.id)
      const recording = this.recordings.stop()
      this.publishSnapshot()
      return recording
    })
  }

  exportRecording(expectedId: string, title?: string) {
    // A model may be thinking for tens of seconds. The store already contains
    // only committed frames, so exporting needs no access to its pending draft.
    if (this.runController.signal.aborted) throw new RecordingError(409, '世界正在重置，请稍后重试。')
    return this.recordings.archiveCurrent(expectedId, title)
  }

  renameRecording(id: string, title: string) {
    return this.enqueue(() => {
      const recording = this.recordings.rename(id, title)
      if (id === this.recordings.active?.id) this.publishSnapshot()
      return recording
    })
  }

  updatePersona(id: string, patch: unknown) {
    return this.enqueue(async () => {
      const student = this.findStudent(id)
      const previous = this.personas.get(id)
      const persona = this.personas.update(id, patch)
      this.refreshMetadata(student)
      this.relationships.refreshPersona(persona)
      if (previous.major !== persona.major) this.world.refreshTimetable()
      if (this.sparsePlanner) {
        if (previous.major !== persona.major) {
          const classes = this.getWorldState().timetable.filter(c => c.targetStudentIds.includes(id))
          student.schedule = student.schedule.filter((step, index) => {
            if (index <= student.activeStepIndex || step.eventId !== 'attend_class' ||
                classes.some(c => c.startTick <= step.startTick && step.endTick <= c.endTick)) return true
            this.memory.cancelStep(id, this.meta.day, step, '专业变更，按新课表重新安排')
            return false
          })
          this.syncMemory(student)
        }
        // Moving rooms affects future bed reservations. The student finishes any current rest where they are.
        if (previous.dorm !== persona.dorm) {
          student.schedule = student.schedule.filter((step, index) => {
            if (index <= student.activeStepIndex || !['sleep_in_dorm', 'practice_hobby'].includes(step.eventId) || step.locale === persona.dorm) return true
            this.memory.cancelStep(id, this.meta.day, step, '换了宿舍，重新安排就寝地点')
            return false
          })
          this.syncMemory(student)
        }
        const current = student.schedule[student.activeStepIndex]
        if (previous.wakeTick !== persona.wakeTick && this.awaitingWake.has(id) && current?.eventId === 'sleep_in_dorm') {
          const tick = this.meta.tickInDay
          const end = Math.max(tick, persona.wakeTick)
          student.schedule = this.morningSleep(student, student.schedule[0].startTick, end)
          await this.activateSparse([student], this.clockFraction())
          await this.startScheduledChats()
        }
      }
      this.commitFrame()
      this.publishSnapshot()
      return persona
    })
  }

  updateLlmConfig(input: unknown) {
    return this.enqueue(() => {
      const config = this.config.replace(input)
      for (const student of this.students) this.refreshMetadata(student)
      this.publishSnapshot()
      return config
    })
  }

  deleteLlmProvider(id: string, revision?: unknown) {
    return this.enqueue(() => {
      const config = this.config.removeProvider(id, revision)
      for (const student of this.students) this.refreshMetadata(student)
      this.publishSnapshot()
      return config
    })
  }

  recordDialogue(id: string, record: Omit<DialogueMemory, 'id'>) {
    return this.enqueue(() => {
      const entry = this.memory.recordDialogue(id, record)
      this.commitFrame()
      this.publishSnapshot()
      return entry
    })
  }

  private plannerContext(student: StudentKernelSnapshot, requestedDestination?: string): PlannerContext {
    const { id, name, dorm, hunger, energy } = student
    const currLocale = student.interruptedTrip?.fromLocale ?? student.locale
    return { day: this.meta.day, currTick: this.meta.tickInDay, currLocale, student: { id, name, dorm, hunger, energy, major: student.major },
      weather: this.weather, topology: this.topology, requestedDestination, interruptedTrip: student.interruptedTrip,
      goals: structuredClone(student.goals ?? []),
      hobbies: student.persona?.hobbies,
      activityOptions: structuredClone(student.activityOptions ?? []),
      nearbyAgentIds: this.students.filter(peer => peer.id !== id && !peer.destination && peer.locale === currLocale).map(p => p.id) }
  }

  private syncMemory(student: StudentKernelSnapshot, active = true) {
    this.memory.syncSchedule(student.id, this.meta.day, student.schedule, student.activeStepIndex, active)
  }

  /** First/last partial slots belong to an overnight sleep which spans both daily ledgers. */
  private morningSleep(student: StudentKernelSnapshot, tick: number, wake: number) {
    const steps: ScheduleStep[] = []
    let start = tick
    while (start < wake) {
      const remaining = wake - start
      const slots = remaining === 55 ? 53 : Math.min(54, remaining)
      steps.push({ startTick: start, endTick: start + slots, slots, locale: student.locale, eventId: 'sleep_in_dorm',
        args: { slots }, note: '还在睡，等闹钟响' })
      start += slots
    }
    return steps
  }

  private async beginSparseDay(tick: number, day: number, initial: boolean) {
    this.runController.signal.throwIfAborted()
    Object.assign(this.meta, { day, tickInDay: tick })
    advanceEnvironment(this.environment, day, tick, this.weather)
    this.world.snapshot(day)
    this.walks.clear()
    this.lastCommittedFrame = undefined
    for (const student of this.students) {
      const slept = student.schedule.at(-1)?.eventId === 'sleep_in_dorm'
      const appointments = this.social.activeAppointmentsFor(student.id, day)
        .filter(a => a.status === 'accepted' && a.startTick >= tick && a.type === 'appointment')
      const first = appointments[0]
      const wake = Math.min(this.personas.get(student.id).wakeTick, first
        ? first.startTick - (this.topology.slots_10min[student.locale]?.[first.locale] ?? 0) : TICKS_PER_DAY)
      this.awaitingWake.add(student.id)
      student.schedule = (initial && student.locale === student.dorm) || slept ? this.morningSleep(student, tick, wake) : []
      for (const a of appointments) {
        const step = this.appointmentStep(a, student.id)
        if (step) student.schedule.push(step)
      }
      student.activeStepIndex = 0
      if (!initial) {
        student.actionHistory = []
        student.decisionLog = []
      }
      this.prepareGoals(student)
    }
    this.encounters.reconcileCatalog()
    await this.activateSparse()
  }

  private thinking(agents: StudentKernelSnapshot[], summary: string) {
    this.runController.signal.throwIfAborted()
    this.meta.barrierStatus = 'planning'
    this.meta.barrierSummary = summary
    this.meta.thinkingAgentIds = agents.map(s => s.id)
    this.publishSnapshot()
  }

  private async dreams(agents: StudentKernelSnapshot[], advanceDay: boolean) {
    this.thinking(agents, agents.map(s => s.name).join('、') + '正在梦里回顾这一天…')
    await mapConcurrent(agents, this.config.maxConcurrency, async student => {
      await this.dreamFor(student, this.meta.day, advanceDay)
    })
  }

  private dreamFor(student: StudentKernelSnapshot, day: number, advanceDay: boolean) {
    return dream_consolidate({ persona: this.personas.get(student.id), day,
      memory: this.memory, relationships: this.relationships, client: this.client.config.resolve(student.id) ? this.client : undefined,
      advanceDay, signal: this.runController.signal })
  }

  private async finishNight() {
    const day = this.meta.day
    const sleepers = this.students.filter(s => s.schedule.at(-1)?.eventId === 'sleep_in_dorm')
    for (const student of this.students) {
      if (!sleepers.includes(student) && this.memory.active(student.id).day === day) this.memory.archiveDay(student.id, day)
    }
    if (sleepers.length) await this.dreams(sleepers, true)
    if (this.sparsePlanner || this.social.appointmentsForDay(day + 1).some(a => a.status === 'accepted')) {
      await this.beginSparseDay(0, day + 1, false)
    }
    else await this.plan(this.students, 0, day + 1)
    this.lastCommittedFrame = undefined
    await this.scanEncounters()
  }

  runNightlyDreams() {
    return this.enqueueVoid(async () => {
      const fraction = this.clockFraction()
      this.anchorAt(fraction)
      try {
        await this.dreams(this.students, false)
        this.captureRecording(fraction)
      }
      finally {
        if (!this.runController.signal.aborted) {
          Object.assign(this.meta, { barrierStatus: 'ready', barrierSummary: '梦境整理完毕', thinkingAgentIds: [] })
          this.anchorAt(fraction)
          this.publishSnapshot()
        }
      }
    })
  }

  private async decide(student: StudentKernelSnapshot, requestedDestination?: string) {
    const signal = this.runController.signal
    signal.throwIfAborted()
    const ctx = this.plannerContext(student, requestedDestination)
    const experiences = this.memory.experiences(student.id, ctx.day)
    const draft = new ScheduleTools(ctx, student.schedule, undefined, experiences)
    const configured = this.sparsePlanner instanceof LlmPlanner && !!this.config.resolve(student.id)
    if (urgentMeal(student.hunger, ctx.currTick) || student.energy <= LOW_ENERGY) {
      const recovery = needsBreak(ctx, student.schedule, this.getWorldState().timetable, experiences)
      if (recovery) return { student, draft: recovery, attempts: 0, errors: [] as string[], model: false,
        fallback: undefined, recollections: undefined }
    }
    if (!this.sparsePlanner || this.sparsePlanner instanceof LlmPlanner && !configured ||
        ctx.currTick >= 135 || requestedDestination) {
      this.fillLocalGap(draft)
      return { student, draft, attempts: 0, errors: [] as string[], model: false,
        fallback: undefined, recollections: undefined }
    }
    const view = personalView(this.memory, student.id)
    const recollections = await selectMemoriesAsync(this.memory, student, ctx.day, ctx.currLocale, undefined, ctx.currTick, {
      embeddingProvider: createEmbeddingProviderFromEnv(),
    })
    const world = this.getWorldState()
    world.timetable = world.timetable.filter(course => course.targetStudentIds.includes(student.id))
      .map(course => ({ ...course, topic: '' }))
    world.bulletinBoards = { plaza_bulletin_board: [], lecture_bulletin: [] }
    world.dailyMenu = { breakfast: [], lunch: [], dinner: [] }
    // Crossing the library threshold is not a shelf interaction. The desk
    // resolves the book only when an actual reading step starts.
    world.libraryBooks = []
    const input: PlanningInput = { ...ctx, persona: this.personas.get(student.id), schedule: draft.schedule,
      memory: this.memory.active(student.id), relationships: view.relationships(this.relationships.getRelationships(student.id)),
      world, recollections, mask: view.mask, immediateState: currentContext(this.memory, student, ctx.day, ctx.currTick).text,
      perceptions: student.perceptions?.filter(p => !p.processed).slice(-3)
        .map(p => '第' + p.day + '天 ' + Math.floor(p.tick / 6) + ':' + String(p.tick % 6 * 10).padStart(2, '0') + ' ' + p.text),
      appointments: this.social.upcomingFor(student.id, this.meta.day) }
    let attempts = 0
    let errors: string[] = []
    try {
      const decide = this.awaitingWake.has(student.id) ? 'planWakeUp' : 'planGap'
      const result = await withAbort(signal, () => this.sparsePlanner![decide](input, draft.execute, signal))
      attempts = result.attempts
      errors = result.errors
    } catch {
      signal.throwIfAborted()
      errors = ['规划器暂时不可用，已采用本地安排。']
    }
    const local = !draft.schedule.some(step => step.startTick === ctx.currTick)
    if (local) this.fillLocalGap(draft)
    const model = configured && attempts > 0 && !local
    const fallback = local && (configured || errors.length) ? '规划器未提供可执行安排，已由本地规则补足。' : undefined
    return { student, draft, attempts, errors, model, fallback, recollections }
  }

  private fillLocalGap(draft: ScheduleTools) {
    const steps = planFallbackSegment(draft.ctx, draft.schedule, this.getWorldState().timetable,
      this.memory.experiences(draft.ctx.student.id, draft.ctx.day))
    const result = draft.execute('plan_schedule_segment', { steps })
    if (!result.ok) throw new Error('本地日程未通过校验：' + result.message)
  }

  /** Report only the committed plan and its actual context, never the model's draft. */
  private logPlan(student: StudentKernelSnapshot, draft: ScheduleTools, model: boolean,
      fallback?: string, recollections?: string[]) {
    const { day, currTick: tick, requestedDestination, interruptedTrip } = draft.ctx
    const steps = student.schedule.filter(step => draft.added(step))
    const first = steps.find(step => step.startTick === tick)
    if (!first) return
    const goals = (draft.ctx.goals ?? []).filter(g => g.status === 'pending' &&
      steps.some(step => matchesGoal(student, g, step)))
    const activity = steps.find(step => !isTravel(step) && step.eventId !== 'idle')
    const option = draft.ctx.activityOptions?.find(o => o.action === activity?.eventId && o.locale === activity.locale &&
      (o.action !== 'join_activity' || o.id === activity.args.activity_id))
    const cues = student.perceptions?.filter(p => !p.processed).slice(-3) ?? []
    if (!requestedDestination) for (const cue of cues) cue.processed = true
    const reason = requestedDestination ? '按手册指令前往' + this.localeName(requestedDestination)
      : interruptedTrip ? '继续走完刚才中断的路。'
      : first.approachForAppointmentId ? '给已约好的活动留出路程。'
      : option ? (option.action === 'inspect_activity' ? '想去现场确认刚才的线索。' : '有空参加「' + option.title + '」，时间和路程都合适。')
      : goals.length ? '利用这段时间推进「' + goals[0].title + '」。'
      : activity?.eventId === 'attend_class' ? '安排上课并预留路程。'
      : activity?.eventId === 'practice_hobby' ? '这段空档够回寝室' + hobbyActions[hobbyByDorm[activity.locale]] + '。'
      : activity?.eventId === 'eat_at_canteen' ? (student.hunger >= HUNGRY
        ? '饥饿已达 ' + Math.round(student.hunger) + '，赶得上后续安排，先去吃饭。' : '这段时间安排去食堂吃饭。')
      : student.energy <= LOW_ENERGY && (first.eventId === 'idle' || first.eventId === 'sleep_in_dorm')
        ? '精力只剩 ' + Math.round(student.energy) + '，先休息一会儿。'
      : activity?.eventId === 'sleep_in_dorm' ? '回宿舍休息。'
      : activity ? '趁这段空档去' + this.localeName(activity.locale) + '，' +
        (campusEventRegistry.get(activity.eventId)?.name ?? '安排活动') + '。'
      : '暂时没有其他安排，留一点空闲时间。'
    logDecision(student, { day, tick, kind: 'plan', title: draft.removed.length ? '调整计划' : '安排日程',
      reason, source: requestedDestination ? 'manual' : fallback ? 'fallback' : model ? 'model' : 'rule',
      memories: requestedDestination ? [] : [...cues.map(c => c.text), ...(recollections ?? [])], goals: goals.map(g => g.title), fallback,
      result: steps.slice(0, 3).map(step => isTravel(step) ? '前往' + this.localeName(endLocale(step))
        : campusEventRegistry.get(step.eventId)?.name ?? step.eventId).join(' → ') })
  }

  /** The clock stays at this decision boundary until every student's private draft is ready. */
  private async activateSparse(candidates = this.students, fraction = 0, requestedDestination?: string) {
    const signal = this.runController.signal
    signal.throwIfAborted()
    this.anchorAt(fraction)
    const tick = this.meta.tickInDay
    const needsPlan = candidates.filter(student =>
      !student.schedule.some(s => s.startTick <= tick && tick < s.endTick))
    this.checkpoint({ decisions: candidates.map(s => s.id), fraction, destination: requestedDestination })
    if (needsPlan.length) {
      this.thinking(needsPlan, needsPlan.map(s => s.name).join('、') + '正在思考接下来的安排…')
      const decisions = await mapConcurrent(needsPlan, this.config.maxConcurrency, student => this.decide(student, requestedDestination))
      signal.throwIfAborted()
      for (const { student, draft, attempts, errors, model, fallback, recollections } of decisions) {
        this.awaitingWake.delete(student.id)
        this.commitEdits(student, draft)
        student.validationAttempts = attempts
        student.lastValidationErrors = errors.map(message => ({ stepIndex: -1, code: 'planning_feedback', message }))
        this.logPlan(student, draft, model, fallback, recollections)
      }
      // A cancellation can release a partner outside this barrier or invalidate a concurrent
      // draft's walk. Fill the newly opened gap against the committed schedules.
      candidates = [...new Set([...candidates, ...this.students.filter(s => s.activeStepIndex < 0)])]
      for (const student of candidates) {
        if (student.schedule.some(step => step.startTick <= tick && tick < step.endTick)) continue
        const draft = new ScheduleTools(this.plannerContext(student), student.schedule)
        this.fillLocalGap(draft)
        this.commitEdits(student, draft)
        this.logPlan(student, draft, false, '原约定已改变，重新补足空档。')
      }
    }
    const sleeping = candidates.filter(student => student.schedule.some(s =>
      s.eventId === 'sleep_in_dorm' && s.startTick <= tick && tick < s.endTick) && this.memory.pendingDreamDays(student.id).length)
    if (sleeping.length) {
      this.thinking(sleeping, sleeping.map(s => s.name).join('、') + '在梦里回想前一天的事…')
      await mapConcurrent(sleeping, this.config.maxConcurrency, async student => {
        for (const day of this.memory.pendingDreamDays(student.id)) await this.dreamFor(student, day, false)
      })
    }
    signal.throwIfAborted()
    Object.assign(this.meta, { barrierStatus: 'ready', thinkingAgentIds: [], barrierSummary: '日程已就绪' })
    for (const student of candidates) {
      student.activeStepIndex = student.schedule.findIndex(step => step.startTick <= tick && tick < step.endTick)
      this.startAction(student, fraction)
      this.syncMemory(student)
    }
    this.settleStudents()
    this.anchorAt(fraction)
  }

  private commitEdits(student: StudentKernelSnapshot, draft: ScheduleTools) {
    for (const { step, reason } of draft.removed) {
      if (typeof step.args.appointment_id === 'string') this.encounters.cancelAppointment(step.args.appointment_id, reason)
      else this.memory.cancelStep(student.id, this.meta.day, step, reason)
    }
    // Another participant may have cancelled a shared anchor in this same planning barrier.
    const locked = this.social.activeAppointmentsFor(student.id, this.meta.day)
    student.schedule = draft.schedule.filter(s => {
      const id = s.args.appointment_id ?? s.approachForAppointmentId
      return typeof id !== 'string' || s.endTick <= this.meta.tickInDay || locked.some(a => a.id === id)
    })
  }

  applyScheduleTool(id: string, name: string, args: unknown) {
    return this.enqueue(async () => {
      const student = this.findStudent(id)
      if (!this.sparsePlanner && !this.social.activeAppointmentsFor(id, this.meta.day).length) {
        return { ok: false, covered: true, message: '原子日程工具需要启用分段规划。' }
      }
      const active = student.schedule[student.activeStepIndex]
      const draft = new ScheduleTools(this.plannerContext(student), student.schedule, active)
      const result = draft.execute(name, args)
      if (result.ok) {
        const fraction = this.clockFraction()
        this.commitEdits(student, draft)
        student.activeStepIndex = student.schedule.indexOf(active)
        logDecision(student, { day: this.meta.day, tick: this.meta.tickInDay, kind: 'plan', source: 'manual',
          title: '日程调整', reason: draft.removed[0]?.reason ?? '手动添加日程片段，通过路程与时间校验。',
          result: result.message })
        const released = this.students.filter(s => s.activeStepIndex < 0)
        if (released.length) {
          await this.activateSparse(released, fraction)
          await this.startScheduledChats()
        }
        if (!released.includes(student)) this.syncMemory(student)
        this.commitFrame(fraction)
        this.publishSnapshot()
      }
      return result
    })
  }

  private clockFraction() {
    if (this.socialFraction !== undefined) return this.socialFraction
    if (!this.meta.running || this.meta.barrierStatus === 'planning') return this.fraction
    return Math.min(1, this.fraction + (performance.now() - this.anchor) / this.meta.msPerTick)
  }

  private anchorAt(fraction: number) {
    this.fraction = fraction
    this.anchor = performance.now()
  }

  private async plan(agents: StudentKernelSnapshot[], tick: number, day: number,
      replan?: { fraction: number; requestedDestination?: string }) {
    const signal = this.runController.signal
    signal.throwIfAborted()
    const fraction = replan?.fraction ?? 0
    this.anchorAt(fraction)
    this.meta.barrierStatus = 'planning'
    this.meta.barrierSummary = `正在校验${agents.length}位同学的日程`
    this.publishSnapshot()
    // Stage tomorrow's clock separately. Observers stay at 23:50 until all proposals pass.
    const meta = { ...this.meta, day, tickInDay: tick }
    const worldStudents = replan ? this.students : agents
    await withAbort(signal, () => runValidationBarrier({ signal, meta, students: worldStudents, topology: this.topology,
      weather: this.weather, replan: Boolean(replan), requestedDestination: replan?.requestedDestination },
      agents.map(student => student.id), this.planner))
    signal.throwIfAborted()
    if (!replan) {
      this.students = worldStudents
      this.walks.clear()
    }
    Object.assign(this.meta, { day, tickInDay: tick, barrierStatus: 'ready', barrierSummary: meta.barrierSummary })
    advanceEnvironment(this.environment, day, tick, this.weather)
    for (const student of agents) {
      if (!replan) {
        student.decisionLog = []
        this.prepareGoals(student)
      }
      logDecision(student, { day, tick, kind: 'plan', source: replan ? 'manual' : 'rule',
        title: replan ? '重新安排' : '安排全天日程', reason: meta.barrierSummary })
      this.startAction(student, fraction)
      this.syncMemory(student)
    }
    this.settleStudents()
    this.lastCommittedFrame = undefined
    this.anchorAt(fraction)
  }

  private localeName = (id: string) => this.routes.locales.get(id)?.name ?? id

  private pointAt(locale: string): Point {
    const node = this.routes.nodes.get(this.routes.locales.get(locale)!.arrival_node)!
    return [node.x, node.y]
  }

  private say(student: StudentKernelSnapshot, text: string) {
    student.thought = { sequence: ++this.bubbleSequence, text }
  }

  private remainingTrip(student: StudentKernelSnapshot, fraction: number) {
    const walk = this.walks.get(student.id)
    if (!walk) return student.interruptedTrip
    const elapsedRatio = this.walkRatio(walk, fraction)
    const approach = student.schedule[student.activeStepIndex]?.approachForAppointmentId ?? student.interruptedTrip?.approachForAppointmentId
    return { fromLocale: walk.from, targetLocale: walk.target, totalSlots: walk.totalSlots, elapsedRatio,
      ...(approach ? { approachForAppointmentId: approach } : {}),
      // The original reservation was already rounded. Only the actual distance
      // left determines the cost of resuming, including between-tick stops.
      remainingSlots: Math.max(1, walkingSlots(walk.minutes * (1 - elapsedRatio), SLOT_MINUTES)) }
  }

  /** Keep feasible plans on either side of each shared commitment, leaving real travel time in each gap. */
  private preserveFuture(student: StudentKernelSnapshot, active: ScheduleStep) {
    const trip = student.interruptedTrip
    let locale = trip?.targetLocale ?? endLocale(active)
    let tick = active.endTick + (trip?.remainingSlots ?? 0)
    const prefix = student.schedule.slice(0, student.schedule.indexOf(active) + 1)
    const future = student.schedule.slice(prefix.length)
    const anchors = future.filter(s => s.args.appointment_id)
    for (const step of future) {
      const next = anchors.find(a => a !== step && a.startTick >= step.startTick)
      const canReach = tick + this.topology.slots_10min[locale][step.locale] <= step.startTick
      const canLeave = !next || step.endTick + this.topology.slots_10min[endLocale(step)][next.locale] <= next.startTick
      if (step.args.appointment_id || (canReach && canLeave && step.eventId !== 'resume_move')) {
        prefix.push(step)
        locale = endLocale(step)
        tick = step.endTick
      } else this.memory.cancelStep(student.id, this.meta.day, step, '为当面交谈和约定留出时间')
    }
    student.schedule = prefix
    this.syncMemory(student)
  }

  private beginChat(chat: ActiveChatSession) {
    const pair = [this.findStudent(chat.initiatorId), this.findStudent(chat.responderId)]
    const fraction = this.clockFraction()
    if (fraction > 0 && fraction < 1) chat.startFraction = fraction
    for (const [i, student] of pair.entries()) {
      const peer = pair[1 - i]
      const current = student.schedule[student.activeStepIndex]
      const { position, locale } = this.positionOf(student, fraction)
      student.interruptedTrip = this.remainingTrip(student, fraction)
      this.walks.delete(student.id)
      if (current) {
        const reason = '遇见' + peer.name + '，停下来聊了几句'
        campusEventRegistry.get(current.eventId)?.handlers?.onInterrupt?.(this.context(student, current), current.args, reason,
          this.meta.tickInDay - current.startTick)
        this.memory.cancelStep(student.id, chat.day, current, reason)
        this.remember(student, current, reason)
      }
      Object.assign(student, { position, locale, route: [], destination: undefined, seatPropId: undefined,
        verb: '交谈', status: '和' + peer.name + '交谈', chatPartnerId: peer.id })
      // Reserve only the time actually used. A short reply must not cancel plans
      // that would conflict only with a hypothetical longer conversation.
      const step: ScheduleStep = { eventId: 'initiate_chat', locale, startTick: chat.startTick, slots: 1,
        endTick: chat.startTick + 1, note: '和' + peer.name + '聊天',
        args: { slots: 1, max_slots: chat.maxSlots, target_id: peer.id, opening_line: chat.lines[0]?.text ?? '嗨，好巧呀！' } }
      student.schedule.splice(student.activeStepIndex, 1, step)
      syncGoals(student, chat.day, chat.startTick)
      this.preserveFuture(student, step)
    }
    // Meet between their feet. Keep each original walking position in the interrupted route.
    const [a, b] = pair
    const dx = b.position[0] - a.position[0], dy = b.position[1] - a.position[1]
    const distance = Math.hypot(dx, dy)
    const midX = (a.position[0] + b.position[0]) / 2, midY = (a.position[1] + b.position[1]) / 2
    const offsetX = distance ? 22 * dx / distance : 22
    const offsetY = distance ? 22 * dy / distance : 0
    a.position = [midX - offsetX, midY - offsetY]
    b.position = [midX + offsetX, midY + offsetY]
    a.faceToward = [...b.position]
    b.faceToward = [...a.position]
  }

  private extendChat(chat: ActiveChatSession, tick: number) {
    for (const id of [chat.initiatorId, chat.responderId]) {
      const student = this.findStudent(id)
      const step = student.schedule[student.activeStepIndex]
      if (step?.eventId !== 'initiate_chat' || step.endTick > tick) continue
      step.endTick = tick + 1
      step.args.slots = step.slots = step.endTick - step.startTick
      this.preserveFuture(student, step)
    }
  }

  private endChat(chat: ActiveChatSession) {
    for (const id of [chat.initiatorId, chat.responderId]) {
      const student = this.findStudent(id)
      const step = student.schedule[student.activeStepIndex]
      if (step?.eventId === 'initiate_chat') {
        step.endTick = this.meta.tickInDay
        step.slots = step.endTick - step.startTick
        step.args.slots = step.slots
        this.remember(student, step, '结束' + step.note, step.endTick)
        student.activeStepIndex++
        this.syncMemory(student, false)
      }
      delete student.chatPartnerId
      delete student.faceToward
    }
  }

  private appointmentStep(a: SocialAppointment, id: string): ScheduleStep | undefined {
    const event = campusEventRegistry.listPairActivities().find(e => e.id === a.activityEventId)
    if (!event) return
    return { eventId: event.id, startTick: a.startTick, endTick: a.startTick + a.durationSlots,
      slots: a.durationSlots, locale: a.locale, note: a.title, args: { appointment_id: a.id,
        ...(event.id === 'hobby_together' ? { hobby: hobbyByDorm[a.locale] } : {}),
        partner_id: a.participantIds.find(p => p !== id), ...(event.timing.kind === 'bounded' ? { slots: a.durationSlots } : {}) } }
  }

  private addAppointment(a: SocialAppointment) {
    if (a.day !== this.meta.day) return
    for (const id of a.participantIds) {
      const student = this.findStudent(id)
      const active = student.schedule[student.activeStepIndex]
      const step = this.appointmentStep(a, id)
      if (!step) return
      student.schedule.push(step)
      // On a tie the commitment wins; preserveFuture removes the displaced ordinary step.
      student.schedule.sort((x, y) => x.startTick - y.startTick || Number(!!y.args.appointment_id) - Number(!!x.args.appointment_id))
      this.preserveFuture(student, active)
    }
  }

  private removeAppointment(a: SocialAppointment, reason: string) {
    if (a.day !== this.meta.day) return
    for (const id of a.participantIds) {
      const student = this.findStudent(id)
      const active = student.schedule[student.activeStepIndex]
      const walk = this.walks.get(id)
      const trip = student.interruptedTrip
      if (trip?.approachForAppointmentId === a.id) {
        if (active?.eventId === 'resume_move') active.approachForAppointmentId = a.id
        if ((walk ? this.walkRatio(walk, this.clockFraction()) : trip.elapsedRatio) === 0) delete student.interruptedTrip
        else delete trip.approachForAppointmentId
      }
      if (active?.approachForAppointmentId === a.id && walk && this.walkRatio(walk, this.clockFraction()) > 0) {
        // A student who already left the door finishes the real journey. Release their wait at its destination.
        delete active.approachForAppointmentId
      }
      const removed = student.schedule.filter(step => step.args.appointment_id === a.id ||
        (step.approachForAppointmentId === a.id && step.endTick > this.meta.tickInDay))
      if (removed.length) {
        for (const step of removed) this.memory.cancelStep(id, a.day, step, reason)
        student.schedule = student.schedule.filter(step => !removed.includes(step))
        student.activeStepIndex = student.schedule.indexOf(active)
        if (student.activeStepIndex < 0) {
          this.walks.delete(id)
          delete student.destination
          student.route = []
          const future = student.schedule.findIndex(s => s.endTick > this.meta.tickInDay)
          this.memory.syncSchedule(id, a.day, student.schedule, future < 0 ? student.schedule.length : future, false)
        } else this.syncMemory(student)
      }
      if (student.appointmentId === a.id) {
        delete student.appointmentId
        delete student.faceToward
      }
    }
  }

  private remember(student: StudentKernelSnapshot, step: ScheduleStep, text: string, tick = this.meta.tickInDay) {
    student.actionHistory.push({ day: this.meta.day + Math.floor(tick / TICKS_PER_DAY), tick: tick % TICKS_PER_DAY,
      eventId: step.eventId, locale: student.locale, text })
  }

  private context(student: StudentKernelSnapshot, step: ScheduleStep): EventRuntimeContext {
    return { agentId: student.id, agentName: student.name, locale: student.locale, tick: this.meta.tickInDay,
      weather: this.weather, hunger: student.hunger, energy: student.energy,
      nearbyAgentIds: this.students.filter(peer => peer.id !== student.id && !this.walks.has(peer.id) && peer.locale === student.locale).map(peer => peer.id),
      availablePropIds: this.routes.locales.get(student.locale)!.props.map(prop => prop.id),
      travelSlots: (from, to) => this.topology.slots_10min[from]?.[to], localeName: this.localeName,
      emitBubble: text => this.say(student, text), recordMemory: text => this.remember(student, step, text),
      applyNeeds: ({ hunger = 0, energy = 0 }) => {
        student.hunger = bounded(student.hunger + hunger)
        student.energy = bounded(student.energy + energy)
      },
    }
  }

  private checkConcert(student: StudentKernelSnapshot) {
    const step = student.schedule[student.activeStepIndex]
    if (student.locale !== field || step?.eventId !== 'join_activity' || !this.environment.cancelled) return false
    const stage = this.activities().find(a => a.id === step.args.activity_id && a.phase === 'cancelled')
    if (!stage) return false
    readActivity(student, stage, this.meta.day, this.meta.tickInDay)
    student.status = student.verb = '查看取消通知'
    this.say(student, '歌会取消了，看来得换个安排。')
    return true
  }

  private currentVisit(student: StudentKernelSnapshot) {
    const step = student.schedule[student.activeStepIndex]
    if (step?.eventId !== 'join_activity') return
    const visit = visitAt(this.environment, student, step, this.meta.day, this.meta.tickInDay)
    if (visit && !visit.failed) return visit.activity
  }

  private actionBubble(student: StudentKernelSnapshot, step: ScheduleStep) {
    if (mealEvent(step.eventId) && step.args.served_dish) return this.world.mealBubble(step)
    if (step.eventId === 'study_in_library' && student.locale === library && student.verb === '阅读' && step.args.book_title) {
      return (step.args.substituted ? '没找到那本，先翻翻' : '读一会儿') + '《' + step.args.book_title + '》。'
    }
    if (step.eventId === 'practice_hobby') {
      const lines = {
        drawing: student.id === 'student_03' ? '叶脉留点白，等底色干。' : '先把窗框的透视找准。',
        piano: '这一小节放慢一点，先练左手。', gaming: '换个走法试试，应该能过。',
        sport: student.id === 'student_04' ? '练几组弓步，接球能稳点。' : '先拉伸，小腿放松一下。',
      }
      return lines[hobbyByDorm[step.locale]]
    }
    if (isSpecialOrder(step, this.meta.day)) return '先看看柜台今天供应什么。'
    if (step.eventId === 'join_activity') {
      const item = this.currentVisit(student)
      if (item) {
        const lines = {
          drink: ['试试新口味。', '桂花闻着好香。', '这杯有椰奶诶。', '还好赶上了。'],
          concert: ['这边灯光真好看。', '鼓点好清楚。', '就在这儿听一会儿吧。', '这首我好像听过。', '喜欢这句歌词。', '这儿听得清。'],
          exhibition: ['这张光线真好。', '这是在哪儿拍的？', '倒影真清楚。', '慢慢逛一圈。'],
          lecture: ['这扇窗画一下。', '原来朝向也有讲究。', '记一下老师举的例子。'],
          'reading-club': ['先听听大家的选书。', '这段我想再读一遍。', '窗边正好有空位。'],
          'running-club': ['跟上队伍就好。', '先慢慢热个身。', '这个配速还挺舒服。'],
        }[item.kind]
        return lines[this.students.indexOf(student) % lines.length]
      }
      return '先看看现场的告示吧。'
    }
    const template = campusEventRegistry.get(step.eventId)!.visual.bubbleTemplate
    if (typeof template === 'function') return template(this.context(student, step), step.args)
    return template?.replace(/\{(\w+)\}/g, (match, key: string) => String(step.args[key] ?? match))
  }

  private startAction(student: StudentKernelSnapshot, fraction: number) {
    const step = student.schedule[student.activeStepIndex]
    const event = campusEventRegistry.get(step.eventId)!
    this.walks.delete(student.id)
    delete student.destination
    student.route = []
    const book = step.eventId === 'study_in_library' && this.world.openBook(student, step, this.meta.day)
    syncGoals(student, this.meta.day, this.meta.tickInDay)
    if (step.eventId === 'initiate_chat') {
      student.verb = student.status = '留意周围'
      return
    }
    student.verb = step.eventId === 'practice_hobby' || step.eventId === 'hobby_together'
      ? hobbyActions[hobbyByDorm[step.locale]] ?? event.visual.verb : event.visual.verb
    if (step.eventId === 'study_in_library' && !book) student.verb = '自习'
    if (step.eventId === 'join_activity') {
      const item = this.currentVisit(student)
      if (!item) student.verb = '查看现场信息'
      if (item?.kind === 'lecture') student.verb = '听讲座'
      if (item?.kind === 'reading-club') student.verb = '参加读书会'
      if (item?.kind === 'running-club') student.verb = '跑团慢跑'
    }
    student.status = student.verb
    if (this.checkConcert(student)) return
    if (typeof step.args.appointment_id === 'string') {
      const appointment = this.social.activeAppointmentsFor(student.id, this.meta.day).find(a => a.id === step.args.appointment_id)
      if (appointment?.status !== 'active') {
        const peer = this.findStudent(String(step.args.partner_id))
        student.status = student.verb = student.locale === step.locale ? '等待' + peer.name + '赴约' : '尚未到达约定地点'
        return
      }
    }
    if (isTravel(step)) {
      delete student.seatPropId
      const trip = step.eventId === 'resume_move' ? student.interruptedTrip : undefined
      const from = trip?.fromLocale ?? step.locale
      const target = String(step.args.target_locale)
      const legs = this.routes.plan(this.routes.locales.get(from)!.arrival_node, this.routes.locales.get(target)!.arrival_node)
      if (!legs?.length) throw new Error(`校园路网缺少从${this.localeName(from)}到${this.localeName(target)}的步行路线`)
      const minutes = routeMinutes(legs)
      this.walks.set(student.id, { legs, minutes, from, target, totalSlots: trip?.totalSlots ?? step.slots,
        startRatio: trip?.elapsedRatio ?? 0, startTime: step.startTick + fraction, endTick: step.endTick })
      student.destination = target
      student.route = legs.map(leg => leg.edge.id)
      student.status = '步行中'
      student.position = this.positionOf(student, fraction).position
    }
    if (this.world.orderMeal(student, step, this.meta.day)) syncGoals(student, this.meta.day, this.meta.tickInDay)
    const bubble = this.actionBubble(student, step)
    if (bubble) this.say(student, bubble)
    event.handlers?.onStart?.(this.context(student, step), step.args)
  }

  private settleStudents() {
    settleStudents(this.routes, this.students,
      student => {
        const kind = this.currentVisit(student)?.kind
        if (kind === 'lecture' || kind === 'reading-club') return roomActivity(student.locale)
        return campusEventRegistry.get(student.schedule[student.activeStepIndex]?.eventId)
      })
    for (const student of this.students) {
      if (student.locale === field && !student.destination && this.currentVisit(student)?.kind === 'concert') {
        const index = this.students.indexOf(student)
        student.position = index < 3 ? [4190 + index * 178, 2150] : [4338 + (index - 3) * 156, 2260]
        student.faceToward = [...CONCERT_STAGE]
      }
      if (!student.appointmentId) continue
      const peer = this.students.find(p => p !== student && p.appointmentId === student.appointmentId)
      if (peer) student.faceToward = [...peer.position]
    }
  }

  private walkRatio(walk: Walk, fraction: number) {
    return walkProgress(walk, this.meta.tickInDay + fraction)
  }

  private positionOf(student: StudentKernelSnapshot, fraction: number): Pick<StudentFrame, 'locale' | 'position'> {
    const walk = this.walks.get(student.id)
    if (!walk) return { locale: student.locale, position: student.position }
    const sample = this.routes.sample(walk.legs, walk.minutes * this.walkRatio(walk, fraction))
    return sample ? { locale: sample.locale, position: sample.position } : { locale: walk.target, position: this.pointAt(walk.target) }
  }

  private consumeSlot(student: StudentKernelSnapshot, endTick: number) {
    const step = student.schedule[student.activeStepIndex]
    const event = campusEventRegistry.get(step.eventId)!
    const effects = this.currentVisit(student)?.kind === 'running-club' ?
      campusEventRegistry.get('jog_at_sports_field')?.effects : event.effects
    const ctx = this.context(student, step)
    this.world.observeSlot(student, step, this.meta.day, endTick, this.memory)
    if (student.chatPartnerId) return // The session owns the end boundary (including early endings).
    if (typeof step.args.appointment_id === 'string' && this.social.appointment(step.args.appointment_id)?.status !== 'active') return
    ctx.applyNeeds({ hunger: effects?.hungerDeltaPerSlot, energy: effects?.energyDeltaPerSlot })
    event.handlers?.onTick?.(this.context(student, step), step.args, endTick - step.startTick, step.slots)
    if (endTick !== step.endTick) {
      if (this.walks.has(student.id)) student.position = this.positionOf(student, 1).position
      return
    }
    ctx.applyNeeds({ hunger: effects?.hungerDeltaOnFinish, energy: effects?.energyDeltaOnFinish })
    const walk = this.walks.get(student.id)
    if (walk) {
      student.locale = walk.target
      student.position = this.pointAt(walk.target)
      delete student.interruptedTrip
      delete student.destination
      student.route = []
      this.walks.delete(student.id)
    }
    event.handlers?.onFinish?.(this.context(student, step), step.args)
    const actual = isSpecialOrder(step, this.meta.day) ? { ...step, args: { ...step.args, drink: '热拿铁', substituted: true } } : step
    const notices = step.eventId === 'read_bulletin_board'
      ? posters(activitiesAt(this.environment, this.meta.day, endTick), step.locale) : []
    const eventMemory = interact(this.environment, student, step, this.meta.day, endTick, this.memory)
      ?? this.world.finishStep(student, actual, this.meta.day, this.memory, notices)
    discoverAtFinish(this.environment, student, step, this.meta.day, endTick)
    finishGoals(student, this.meta.day, endTick, step, eventMemory)
    const result = ['join_activity', 'inspect_activity', 'eat_at_canteen', 'dine_together', 'study_in_library',
      'drink_at_cafe', 'practice_hobby', 'attend_class'].includes(step.eventId) ? eventMemory?.summary : undefined
    this.remember(student, step, result ?? (walk ? `已抵达${this.localeName(walk.target)}` : `完成${step.note ?? event.name}`), endTick)
    student.activeStepIndex++
  }

  private sense(student: StudentKernelSnapshot, fraction: number) {
    const { day, tickInDay: tick } = this.meta
    const busy = student.schedule.some(s => s.startTick >= tick && s.startTick - tick < 4 &&
      (s.eventId === 'attend_class' || s.args.appointment_id || s.approachForAppointmentId))
    senseEnvironment(student, this.environment, day, tick, this.activities(), [this.positionOf(student, fraction)], busy)
  }

  /** Only reopen optional idle time, at an action boundary. A sign cannot
   * cancel a scheduled activity, a class, an appointment or a journey. */
  private reconsider(student: StudentKernelSnapshot, tick: number) {
    const counts = this.environment.reconsidered
    const id = student.id
    const next = student.schedule[student.activeStepIndex]
    if (!this.sparsePlanner || next?.eventId !== 'idle' || next.startTick !== tick ||
        next.approachForAppointmentId || student.interruptedTrip || student.appointmentId ||
        student.schedule[student.activeStepIndex + 1] || student.hunger >= HUNGRY || student.energy <= LOW_ENERGY ||
        (counts[id] ?? 0) >= 2 || !student.perceptions?.some(p => !p.processed && p.interest >= 70) ||
        !student.activityOptions?.some(o => o.day <= this.meta.day && o.startTick < next.endTick && tick < o.endTick)) return
    const reason = '刚注意到感兴趣的活动，趁休息时间重新考虑。'
    counts[id] = (counts[id] ?? 0) + 1
    this.memory.cancelStep(id, this.meta.day, next, reason)
    student.schedule.splice(student.activeStepIndex, 1)
    logDecision(student, { day: this.meta.day, tick, kind: 'perception', title: '重新考虑空档', reason, source: 'rule' })
  }

  /** Recheck a pre-booked stretch at each slot boundary, including immediately
   * after a class or walk. A gap is handled by decide() instead. */
  private addressNeeds(student: StudentKernelSnapshot) {
    const { day, tickInDay: tick } = this.meta
    if ((!urgentMeal(student.hunger, tick) && student.energy > LOW_ENERGY) || student.chatPartnerId ||
        student.appointmentId || student.interruptedTrip || this.walks.has(student.id)) return false
    const current = student.schedule[student.activeStepIndex]
    if (!current || current.startTick > tick || current.endTick <= tick) return false
    const draft = needsBreak(this.plannerContext(student), student.schedule, this.getWorldState().timetable,
      this.memory.experiences(student.id, day))
    if (!draft) return false
    if (current.startTick < tick) {
      const reason = draft.removed.find(r => r.step === current)!.reason
      campusEventRegistry.get(current.eventId)?.handlers?.onInterrupt?.(this.context(student, current), current.args,
        reason, tick - current.startTick)
      this.remember(student, current, reason)
    }
    this.commitEdits(student, draft)
    student.activeStepIndex = student.schedule.findIndex(s => s.startTick === tick)
    this.logPlan(student, draft, false)
    return true
  }

  private alertNeeds(student: StudentKernelSnapshot, prior: { hunger: number; energy: number }) {
    const active = student.schedule[student.activeStepIndex]
    const reminder = needReminder(student)
    if (!reminder || !active || active.eventId === 'sleep_in_dorm') return
    const { day, tickInDay: tick } = this.meta
    const hungry = student.hunger >= HUNGRY
    const title = hungry ? '饥饿提醒' : '精力提醒'
    const continued = hungry ? prior.hunger >= HUNGRY : prior.energy <= LOW_ENERGY
    // The log survives restart. Suppress repeated warnings while waiting for
    // a class to end or when energy fluctuates near the threshold.
    if (student.decisionLog?.some(l => l.day === day && l.title === title && (continued || tick - l.tick < 6))) return
    const eating = mealEvent(active.eventId)
    const result = eating ? '正在用餐。' : active.eventId === 'attend_class' ? '下课后再调整。'
      : student.appointmentId || active.approachForAppointmentId ? '先履行约定。'
      : student.destination ? '正在前往' + this.localeName(student.destination) : student.status
    logDecision(student, { day, tick, kind: 'plan', title, source: 'rule', reason: reminder, result })
    if (!student.chatPartnerId && !student.appointmentId && !eating) this.say(student, reminder)
  }

  private async advanceOneTick() {
    this.runController.signal.throwIfAborted()
    if (this.needsFirstPlan) await this.prepareFirstPlan()
    this.runController.signal.throwIfAborted()
    const endTick = this.meta.tickInDay + 1
    const midnight = endTick === TICKS_PER_DAY
    if (midnight) this.lastCommittedFrame = this.snapshot()
    // Make simultaneous publications visible to every reader, in either roster order.
    const publishing = (student: StudentKernelSnapshot) =>
      Number(student.schedule[student.activeStepIndex].eventId === 'post_campus_bulletin')
    const occupied = new Map(this.students.map(s => [s.id, s.schedule[s.activeStepIndex]]))
    const priorNeeds = new Map(this.students.map(s => [s.id, { hunger: s.hunger, energy: s.energy }]))
    // A short path may pass within earshot even when both endpoints are indoors.
    for (const s of this.students) if (this.walks.has(s.id)) this.sense(s, .5)
    for (const student of [...this.students].sort((a, b) => publishing(b) - publishing(a))) {
      this.consumeSlot(student, endTick)
    }
    this.meta.tickInDay = endTick
    advanceEnvironment(this.environment, this.meta.day, endTick, this.weather)
    this.anchorAt(0)
    this.socialFraction = 0
    let activated: SocialAppointment[]
    try {
      await this.encounters.advanceChats(endTick)
      this.runController.signal.throwIfAborted()
      activated = this.encounters.updateAppointments(endTick)
    } finally {
      this.socialFraction = undefined
    }
    if (midnight) {
      this.meta.tickInDay = TICKS_PER_DAY - 1
      for (const student of this.students) {
        expireGoals(student, this.meta.day, endTick)
        this.syncMemory(student)
      }
      // Midnight clears today's ledger. Keep final transcripts and appointments
      // in a closing keyframe before the students consolidate their dreams.
      this.captureRecording(1)
      this.checkpoint('midnight')
      await this.finishNight()
    } else {
      for (const s of this.students) this.sense(s, 0)
      const finished = this.students.filter(s => {
        const old = occupied.get(s.id)!
        // A one-slot appointment can still be inside its grace window at its nominal end.
        if (typeof old.args.appointment_id === 'string' && this.social.appointment(old.args.appointment_id)?.status === 'accepted') return false
        if (this.addressNeeds(s)) return true
        return !s.chatPartnerId && (old.endTick <= endTick || !s.schedule.includes(old) ||
          activated.some(a => a.participantIds.includes(s.id)))
      })
      if (finished.length) {
        for (const student of finished) {
          this.reconsider(student, endTick)
          this.syncMemory(student, false)
        }
        await this.activateSparse(finished)
      }
      await this.scanEncounters()
      for (const s of this.students) this.alertNeeds(s, priorNeeds.get(s.id)!)
    }
    this.checkPauseTarget()
    this.commitFrame(0)
    this.publishSnapshot()
  }

  stepTick() {
    return this.enqueueVoid(async () => {
      delete this.meta.pausedAtTarget
      await this.advanceOneTick()
    })
  }

  private async scanEncounters() {
    this.runController.signal.throwIfAborted()
    this.socialFraction = 0
    try {
      await this.startScheduledChats()
      this.runController.signal.throwIfAborted()
      await this.encounters.scan()
      this.runController.signal.throwIfAborted()
      this.encounters.playback(0)
    } finally {
      this.socialFraction = undefined
      this.anchorAt(0)
    }
  }

  private async startScheduledChats() {
    for (const student of this.students) {
      this.runController.signal.throwIfAborted()
      const step = student.schedule[student.activeStepIndex]
      if (student.chatPartnerId || step?.eventId !== 'initiate_chat' || step.startTick !== this.meta.tickInDay) continue
      const result = await this.encounters.trigger(student.id, String(step.args.target_id), {
        openingLine: String(step.args.opening_line), maxRounds: CHAT_ROUNDS_PER_TICK * Math.min(step.slots, Number(step.args.max_slots)) })
      this.runController.signal.throwIfAborted()
      if (!student.chatPartnerId) {
        this.logUnavailable(student, result, 'scheduled')
        this.memory.cancelStep(student.id, this.meta.day, step, result.message)
        student.schedule.splice(student.activeStepIndex, 1)
        // A second model request could schedule the same failed conversation at
        // this tick and leave an unevaluated initiate_chat as a completed action.
        const draft = new ScheduleTools(this.plannerContext(student), student.schedule)
        this.fillLocalGap(draft)
        this.commitEdits(student, draft)
        this.logPlan(student, draft, false, '搭话未开始，按原有安排补足这段空档。')
        await this.activateSparse([student], this.socialFraction ?? this.clockFraction())
      }
    }
  }

  private logUnavailable(student: StudentKernelSnapshot | undefined, result: { status: string; message: string },
      trigger: 'manual' | 'scheduled') {
    if (student && result.status === 'unavailable') logDecision(student, {
      day: this.meta.day, tick: this.meta.tickInDay, kind: 'encounter', title: '暂时无法搭话',
      trigger, reason: result.message, source: 'rule', result: '继续原来的安排',
    })
  }

  triggerEncounter(initiatorId?: string, responderId?: string) {
    const epoch = this.runEpoch
    return this.enqueue(async () => {
      if (this.needsFirstPlan) return { ok: false, status: 'unavailable' as const, message: '请先开始校园时钟，生成今日日程。' }
      if (this.clockFraction() >= 1) await this.advanceOneTick()
      this.runController.signal.throwIfAborted()
      const fraction = this.clockFraction()
      this.socialFraction = fraction
      try {
        const result = await this.encounters.trigger(initiatorId, responderId)
        this.runController.signal.throwIfAborted()
        const student = this.students.find(s => s.id === initiatorId)
        this.logUnavailable(student, result, 'manual')
        this.encounters.playback(fraction)
        if (student || result.status !== 'unavailable') this.commitFrame(fraction)
        else this.checkpoint()
        this.publishSnapshot()
        return result
      } finally {
        this.socialFraction = undefined
        this.anchorAt(fraction)
      }
    }).catch(error => {
      if (epoch !== this.runEpoch && error instanceof DOMException && error.name === 'AbortError') {
        return { ok: false, status: 'unavailable' as const, message: '校园时钟已重置，本次偶遇已结束。' }
      }
      throw error
    })
  }

  private findStudent(id: string) {
    const student = this.students.find(member => member.id === id)
    if (!student) throw new Error('找不到这位同学')
    return student
  }

  private async interrupt(id: string, reason: string, destination?: string) {
    if (this.needsFirstPlan) throw new Error('请先开始校园时钟，生成今日日程。')
    let fraction = this.clockFraction()
    if (fraction >= 1) {
      // A command can arrive after the slot deadline but before the next animation callback.
      await this.advanceOneTick()
      this.runController.signal.throwIfAborted()
      fraction = 0
    }
    const student = this.findStudent(id)
    const step = student.schedule[student.activeStepIndex]
    if (student.chatPartnerId || student.appointmentId || step.args.appointment_id) throw new Error('正在与同学交谈或赴约，暂时不能打断')
    if (this.sparsePlanner && !campusEventRegistry.get(step.eventId)?.interruptible) throw new Error('当前活动不可打断')
    const walk = this.walks.get(id)
    const trip = this.remainingTrip(student, fraction)
    // A fresh manual destination can replace a walk still at its door. A walk already on the road must finish first.
    const interrupted = walk && (destination === undefined || trip!.elapsedRatio > 0) ? trip : undefined
    const keepAnchors = this.sparsePlanner || this.social.activeAppointmentsFor(id, this.meta.day).length > 0
    if (destination !== undefined) {
      if (!this.routes.locales.has(destination)) throw new Error('校园内没有这个目的地')
      const start = interrupted?.targetLocale ?? student.locale
      const needed = (interrupted?.remainingSlots ?? 0) + this.topology.slots_10min[start][destination]
      if (needed > TICKS_PER_DAY - this.meta.tickInDay) throw new Error('今天剩余时间不足以走到目的地')
      if (keepAnchors) {
        const anchor = student.schedule[student.activeStepIndex + 1]
        const latest = anchor ? anchor.startTick - this.topology.slots_10min[destination][anchor.locale] :
          TICKS_PER_DAY - this.topology.slots_10min[destination][student.dorm] - 2
        if (this.meta.tickInDay + needed > latest) throw new Error('绕行后赶不上接下来的安排')
      }
    }
    campusEventRegistry.get(step.eventId)?.handlers?.onInterrupt?.(this.context(student, step), step.args, reason,
      this.meta.tickInDay - step.startTick)
    if (walk) student.position = this.positionOf(student, fraction).position
    student.interruptedTrip = interrupted
    this.remember(student, step, `打断${student.verb}，${reason}`)
    if (keepAnchors) {
      this.memory.cancelStep(id, this.meta.day, step, reason)
      student.schedule.splice(student.activeStepIndex, 1)
      this.walks.delete(id)
      await this.activateSparse([student], fraction, destination)
      await this.startScheduledChats()
    } else await this.plan([student], this.meta.tickInDay, this.meta.day, { fraction, requestedDestination: destination })
    this.runController.signal.throwIfAborted()
    logDecision(student, { day: this.meta.day, tick: this.meta.tickInDay, kind: 'plan', source: 'manual',
      title: '临时调整', reason, result: destination ? '前往' + this.localeName(destination) : student.verb })
    if (!student.chatPartnerId) this.say(student, interrupted ? `刚才${reason}，日程排好了，继续去${this.localeName(interrupted.targetLocale)}。`
      : `刚才${reason}，接下来的日程已经排好了。`)
    this.commitFrame(fraction)
    this.publishSnapshot()
  }

  interruptAgent(agentId: string, reason = '临时有事') { return this.enqueueVoid(() => this.interrupt(agentId, reason)) }

  private frame(students: StudentFrame[]) {
    return { tick: ++this.frameSequence, minutes: this.meta.tickInDay * SLOT_MINUTES, weather: this.weather, students,
      activities: this.activities() }
  }

  snapshot(): KernelWorldFrame {
    if (this.lastCommittedFrame) return { ...structuredClone(this.lastCommittedFrame), tick: ++this.frameSequence }
    const fraction = this.clockFraction()
    const students = this.students.map(student => ({ ...student, ...this.positionOf(student, fraction) }))
    return structuredClone({ ...this.frame(students), students })
  }

  private publish(message: ServerToClientMsg) {
    if (this.runController.signal.aborted) return
    for (const listener of this.listeners) listener(message)
  }

  private publishSnapshot(snap = false) {
    if (this.runController.signal.aborted) return
    const recording = this.recordings.active
    this.meta.recording = recording ? { active: true, id: recording.id, title: recording.title,
      temporary: recording.temporary, startDay: recording.startDay, startTick: recording.startTick,
      frameCount: recording.frameCount, markerCount: recording.markerCount } : { active: false, frameCount: 0, markerCount: 0 }
    this.meta.appointments = this.social.visibleAppointments(this.meta.day)
    this.meta.activeChats = this.social.activeChatsFor(this.meta.day).map(({ id, initiatorId, responderId, locale, day, startTick, maxSlots, maxRounds, roundsCompleted }) =>
      ({ id, initiatorId, responderId, locale, day, startTick, maxSlots, maxRounds, roundsCompleted }))
    if (this.listeners.size) this.publish({ type: 'snapshot', frame: { ...this.snapshot(), ...(snap && { snap }) }, meta: { ...this.meta } })
  }

  subscribe(listener: (message: ServerToClientMsg) => void) {
    this.listeners.add(listener)
    listener({ type: 'snapshot', frame: this.snapshot(), meta: { ...this.meta } })
    return () => this.listeners.delete(listener)
  }

  private playbackFrame = () => {
    if (!this.meta.running || this.meta.barrierStatus === 'planning' || this.timerStepPending || this.socialFraction !== undefined) return
    const fraction = this.clockFraction()
    if (fraction >= 1) {
      this.timerStepPending = true
      void this.enqueueVoid(async () => {
        if (this.checkPauseTarget()) {
          this.checkpoint()
          this.publishSnapshot()
        } else if (this.meta.running && this.clockFraction() >= 1) await this.advanceOneTick()
      }).catch((error: Error) => {
        this.setPlaying(false)
        this.publish({ type: 'error', message: error.message })
      }).finally(() => { this.timerStepPending = false })
    } else if ((this.walks.size || this.meta.activeChats?.length) && this.listeners.size) {
      this.encounters.playback(fraction)
      const students = this.students.map(student => {
        const { id, name, gender, major, dorm, look, status, verb, destination, route, thought, seatPropId,
          faceToward, appointmentId, chatPartnerId } = student
        return { id, name, gender, major, dorm, look, status, verb, destination, route, thought, seatPropId, faceToward, appointmentId, chatPartnerId,
          ...this.positionOf(student, fraction) }
      })
      this.publish({ type: 'frame', frame: this.frame(students) })
    }
  }

  private setPlaying(running: boolean) {
    if (this.meta.running === running) return
    this.anchorAt(this.clockFraction())
    this.meta.running = running
    if (running) {
      delete this.meta.pausedAtTarget
      this.timer = setInterval(this.playbackFrame, Math.min(50, this.meta.msPerTick))
      this.timer.unref()
    } else clearInterval(this.timer)
    this.checkpoint()
    this.publishSnapshot()
  }

  /** A timer may fire while a model is still planning. Stop at a committed
   * boundary, never midway through an update or before the final recorded tick. */
  private checkPauseTarget() {
    if (!this.meta.autoPause || !pauseReached(this.meta.autoPause, this.meta)) return false
    this.anchorAt(this.clockFraction())
    clearInterval(this.timer)
    clearTimeout(this.deadlineTimer)
    this.meta.running = false
    delete this.meta.autoPause
    this.meta.pausedAtTarget = true
    this.team?.record('系统', '到达设定时间，自动暂停', true, this.meta)
    return true
  }

  private armDeadline() {
    clearTimeout(this.deadlineTimer)
    const target = this.meta.autoPause
    if (target?.kind !== 'clock') return
    this.deadlineTimer = setTimeout(() => {
      void this.enqueueVoid(() => {
        if (target !== this.meta.autoPause) return
        if (!this.checkPauseTarget()) return this.armDeadline()
        this.checkpoint()
        this.publishSnapshot()
      }).catch(() => this.publish({ type: 'error', message: '自动暂停状态保存失败，请检查存档。' }))
    }, Math.min(2_147_483_647, Math.max(0, target.deadlineMs - Date.now())))
    this.deadlineTimer.unref()
  }

  setAutoPause(request: PauseRequest, play = false, expectedRecordingId?: string) {
    return this.enqueue(async () => {
      if (expectedRecordingId !== undefined && expectedRecordingId !== this.recordings.active?.id) {
        throw new RecordingError(409, '世界已重置，请重新设置暂停时间。')
      }
      const target = pauseTarget(request, this.meta)
      if (target) this.meta.autoPause = target
      else delete this.meta.autoPause
      delete this.meta.pausedAtTarget
      this.armDeadline()
      this.checkpoint()
      this.publishSnapshot()
      if (target && play && !this.meta.running) await this.startPlayback()
      return { ok: true, autoPause: this.meta.autoPause, running: this.meta.running }
    })
  }

  private async prepareFirstPlan() {
    const { tickInDay: tick, day } = this.meta
    if (this.sparsePlanner) await this.beginSparseDay(tick, day, true)
    else await this.plan(this.students, tick, day)
    await this.scanEncounters()
    this.runController.signal.throwIfAborted()
    this.needsFirstPlan = false
    this.commitFrame(0)
    this.publishSnapshot()
  }

  private async startPlayback() {
    if (this.needsFirstPlan) await this.prepareFirstPlan()
    this.runController.signal.throwIfAborted()
    if (this.checkPauseTarget()) {
      this.checkpoint()
      this.publishSnapshot()
    } else this.setPlaying(true)
  }
  play() { return this.enqueueVoid(() => this.startPlayback()) }
  playOnFirstConnection() {
    return this.enqueueVoid(() => {
      if (!this.waitingForFirstPlay && this.resumeOnConnect && !this.meta.pausedAtTarget) return this.startPlayback()
    })
  }
  pause() { return this.enqueueVoid(() => this.setPlaying(false)) }

  private clearWorld(intent: ResetIntent) {
    const tick = validStart(intent.resetTick)
    if (intent.discardTemporaryId) this.recordings.discardTemporary(intent.discardTemporaryId)
    clearTimeout(this.deadlineTimer)
    delete this.meta.autoPause
    delete this.meta.pausedAtTarget
    this.resumeOnConnect = false
    if (intent.resetPersonas) this.personas.reset()
    this.memory.resetAll()
    this.relationships.reset(this.personas.all())
    this.social.reset()
    this.encounters.reset()
    this.world.reset()
    this.environment = freshEnvironment(1)
    this.walks.clear()
    this.awaitingWake.clear()
    this.lastCommittedFrame = undefined
    this.socialFraction = undefined
    this.timerStepPending = false
    this.weather = 'clear'
    this.needsFirstPlan = true
    this.students = this.freshStudents()
    this.runController = new AbortController()
    this.anchorAt(0)
    Object.assign(this.meta, { day: 1, tickInDay: tick, running: false, msPerTick: this.baseMs,
      barrierStatus: 'ready', barrierSummary: '校园已重置，等待开始', thinkingAgentIds: [] })
    this.checkpoint(undefined, intent.recording)
    if (intent.recording) return this.finishResetRecording(intent.recording)
  }

  private finishResetRecording(intent: RecordingIntent) {
    // If Frame 0 reached disk before the process stopped, the store has already
    // recovered it as a saved recording. Keep that file and its original identity.
    const exists = this.recordings.list().some(r => r.id === intent.id)
    const active = exists ? this.recordings.active : this.recordings.start(intent.title, this.modelsUsed(),
      this.recordingFrame(this.team ? this.clockFraction() : 0), intent.id, intent.temporary === true)
    this.checkpoint()
    return active
  }

  private stableSaves() {
    if (!this.team || this.meta.barrierStatus !== 'ready') throw new TeamConflict('请等待校园完成当前时间片。')
    this.checkpoint()
    return this.team.saves
  }

  saveTeamWorld(name: string, user: string) {
    return this.enqueue(() => this.stableSaves().save(name, user, 'manual'))
  }

  async resetSharedWorld(options: WorldResetOptions, user: string) {
    // Wait for a committed tick, then enqueue the reset without waiting on our own queue.
    const task = await this.enqueue(() => {
      if (!options.expectedRecordingId || options.expectedRecordingId !== this.recordings.active?.id) {
        throw new TeamConflict('当前世界已变化，请重新打开重置窗口。')
      }
      this.stableSaves().save('重置前自动存档', user, 'reset')
      return { result: this.resetWorld(options) }
    })
    return task.result
  }

  restoreTeamWorld(id: string, user: string, expectedRecordingId: string, revision: number) {
    return this.enqueue(async () => {
      if (this.meta.running) throw new TeamConflict('请先暂停校园再恢复世界。')
      if (!this.team || revision !== this.team.revision || expectedRecordingId !== this.recordings.active?.id) {
        throw new TeamConflict('共享校园已有变动，请刷新并重新确认。')
      }
      const saves = this.stableSaves()
      saves.verify(id)
      const rollback = saves.save('恢复前自动存档', user, 'restore', id)
      // Finish this timeline before replacing its clock. Never append rewound frames to a draft.
      this.recordings.stop()
      try {
        saves.restore(id)
        await this.reloadSave()
      } catch (error) {
        saves.restore(rollback.id)
        await this.reloadSave()
        throw error
      }
    })
  }

  private async reloadSave() {
    clearInterval(this.timer)
    clearTimeout(this.deadlineTimer)
    this.runEpoch++
    this.runController.abort()
    this.runController = new AbortController()
    this.timerStepPending = false
    this.needsFirstPlan = false
    this.socialFraction = undefined
    this.lastCommittedFrame = undefined
    this.walks.clear()
    this.awaitingWake.clear()
    this.anchorAt(0)
    delete this.meta.autoPause
    delete this.meta.pausedAtTarget
    Object.assign(this.meta, { running: false, msPerTick: this.baseMs, thinkingAgentIds: [] })
    this.loadWorldStores()
    this.encounters = this.createEncounters()
    this.savedClock = readState<Checkpoint>(this.stateDir, 'clock.json')
    // A stable save already contains the decisions for its tick. Opening it must not bill a model.
    if (!await this.restore(true)) throw new Error('存档缺少时钟。')
    this.resumeOnConnect = false
    this.restoreCapture()
    this.savedClock = undefined
    this.checkpoint()
    this.publishSnapshot(true)
  }

  resetWorld(options: WorldResetOptions = {}) {
    const tick = validStart(options.startTick ?? this.initialTick)
    if (options.expectedRecordingId !== undefined &&
        (this.runController.signal.aborted || options.expectedRecordingId !== this.recordings.active?.id)) {
      throw new RecordingError(409, '当前世界已变化，请重新打开重置窗口。')
    }
    const discardRecording = options.recordingAction === 'discard'
    const intent: ResetIntent = { resetTick: tick, resetPersonas: options.resetPersonas === true,
      ...((this.automaticRecording || options.autoRecord === true) && { recording: { id: randomUUID(),
        temporary: this.automaticRecording || undefined, title: this.recordings.sanitizeTitle(options.recordingTitle) } }) }
    // Cancel immediately, before waiting for the old command's catch/finally blocks.
    clearInterval(this.timer)
    this.meta.running = false
    this.runEpoch++
    this.runController.abort()
    // Preserve the order of concurrent reset requests and their recording choices.
    return this.serialize(() => {
      const current = this.recordings.active
      if (current?.temporary) intent.discardTemporaryId = current.id
      const saved = current && !current.temporary && !discardRecording ? this.recordings.stop() : undefined
      if (discardRecording && !current?.temporary) this.recordings.discard()
      // Individual store files are atomic. This intent makes a partially written
      // reset restartable if the process stops before the final clock checkpoint.
      writeState(this.stateDir, 'clock.json', intent)
      const active = this.clearWorld(intent)
      this.publishSnapshot(true)
      return { ok: true as const, day: 1, tickInDay: tick, ...(saved && { savedRecordingId: saved.id }),
        ...(active && { activeRecordingId: active.id }), meta: structuredClone(this.meta) }
    })
  }

  dispatch(command: ClientToServerMsg): Promise<void> {
    const epoch = this.runEpoch
    switch (command.type) {
      case 'play': return this.play()
      case 'pause': return this.pause()
      case 'step_once': return this.stepTick()
      case 'trigger_encounter': return this.triggerEncounter(command.initiatorId, command.responderId).then(result => {
        if (!result.ok && epoch === this.runEpoch) throw new Error(result.message)
      })
      case 'interrupt_agent': return this.interruptAgent(command.agentId, command.reason)
      case 'move': return this.enqueueVoid(() => this.interrupt(command.agentId, '临时调整目的地', command.destination))
      case 'reset_day': return this.resetWorld(command).then(() => {})
      case 'set_speed': return this.enqueueVoid(() => {
        this.anchorAt(this.clockFraction())
        this.meta.msPerTick = this.baseMs / command.speed
        this.publishSnapshot()
      })
      case 'set_weather': return this.enqueueVoid(() => {
        this.weather = command.weather
        const cancelled = this.environment.cancelled
        advanceEnvironment(this.environment, this.meta.day, this.meta.tickInDay, this.weather)
        if (!cancelled && this.environment.cancelled) for (const student of this.students) this.checkConcert(student)
        this.commitFrame()
        this.publishSnapshot()
      })
      case 'speak': return this.enqueueVoid(() => {
        const student = this.findStudent(command.agentId)
        const step = student.schedule[student.activeStepIndex]
        this.say(student, (step && this.actionBubble(student, step)) ?? `我在${this.localeName(student.locale)}，正在${student.verb}。`)
        this.publishSnapshot()
      })
    }
  }

  dispose() {
    clearInterval(this.timer)
    clearTimeout(this.deadlineTimer)
    this.runEpoch++
    this.runController.abort()
    this.meta.running = false
    this.listeners.clear()
  }
}
