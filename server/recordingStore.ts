import { randomUUID } from 'node:crypto'
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  renameSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  CampusRecording, CompactCampusRecording, CompactTickFrame, RecordedTickFrame,
  RecordingMarker, RecordingSummary, StoredCampusRecording,
} from '../src/shared/recordingContracts'
import { compactFrame, compactRecording, inflateFrame, inflateRecording } from '../src/shared/recordingCodec'
import { activityKinds } from '../src/shared/activities'
import { KERNEL_VERSION, SLOT_MINUTES, TICKS_PER_DAY } from '../src/shared/simContracts'
import { redactText } from './safeText'
import { readState } from './stateFiles'

export const DEFAULT_RECORDINGS_DIR = fileURLToPath(new URL('../.local/recordings/', import.meta.url))

export class RecordingError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function invalid(): never { throw new RecordingError(400, '录像格式无效，请选择包含完整校园时间帧的第 1 或第 2 版录像。') }

const safeFileId = /^[a-zA-Z0-9_-]{1,96}$/
const temporaryId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const schemaFields = new Set<string>()
const credentialField = /api.?key|authorization|authentication|auth.?token|bearer|password|passwd|secret|token|credential|^auth$|headers?|cookie|^providers?$|llm.?config|^base.?url$|^__proto__$|^prototype$|^constructor$/i

function label(value: string, limit: number, secrets: readonly string[]) {
  return redactText(value, secrets).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim().slice(0, limit)
}

type ObjectValue = Record<string, unknown>
function obj(value: unknown): ObjectValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as ObjectValue
}

type Read<T> = (value: unknown) => T
function shape<P extends Record<string, Read<unknown>>>(fields: P): Read<{ [K in keyof P]: ReturnType<P[K]> }> {
  for (const field of Object.keys(fields)) schemaFields.add(field)
  return value => {
    const raw = obj(value)
    const result: ObjectValue = {}
    for (const [field, parse] of Object.entries(fields)) {
      const v = parse(raw[field])
      if (v !== undefined) result[field] = v
    }
    return result as { [K in keyof P]: ReturnType<P[K]> }
  }
}
function list<T>(read: Read<T>): Read<T[]> {
  return value => Array.isArray(value) ? value.map(v => read(v)) : invalid()
}
function dictionary<T>(read: Read<T>): Read<Record<string, T>> {
  return value => Object.fromEntries(Object.entries(obj(value))
    .filter(([key]) => !credentialField.test(key)).map(([key, v]) => [key, read(v)]))
}
function opt<T>(read: Read<T>): Read<T | undefined> {
  return value => value === undefined ? undefined : read(value)
}
function choice<const T extends string>(...options: T[]): Read<T> {
  return value => typeof value === 'string' && options.includes(value as T) ? value as T : invalid()
}
const str = (v: unknown) => typeof v === 'string' ? v : invalid()
const nonempty = (v: unknown) => str(v).trim().length ? str(v) : invalid()
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : invalid()
const bool = (v: unknown) => typeof v === 'boolean' ? v : invalid()
function integer(min = 0, max = Number.MAX_SAFE_INTEGER): Read<number> {
  return v => Number.isSafeInteger(v) && num(v) >= min && num(v) <= max ? num(v) : invalid()
}
const day = integer(1)
const tick = integer(0, TICKS_PER_DAY - 1)
const boundary = integer(0, TICKS_PER_DAY)
const fraction = (v: unknown) => num(v) >= 0 && num(v) <= 1 ? num(v) : invalid()
const strings = list(str)
const point = (v: unknown): [number, number] => Array.isArray(v) && v.length === 2 ? [num(v[0]), num(v[1])] : invalid()
const textColor = (v: unknown) => /^#[0-9a-f]{6}$/i.test(str(v)) ? str(v) : invalid()

const look = shape({
  hair: choice('short', 'spiky', 'split', 'crop', 'bob', 'long', 'parted', 'bun', 'ponytail', 'twintail', 'afro',
    'mohawk', 'bald', 'twin_buns', 'curls', 'scallion', 'm_bangs', 'm_long'),
  outfit: choice('jacket', 'coat', 'cardigan', 'dress', 'apron', 'book', 'suit', 'overalls', 'tee', 'hoodie', 'robe',
    'clown', 'space', 'armor', 'skeleton', 'tiger_skirt', 'bellyband', 'kasaya', 'bikini', 'swim_trunks', 'general'),
  headwear: opt(choice('cat_ears', 'bunny_ears', 'horns', 'antennae', 'halo', 'crown', 'top_hat', 'wizard_hat', 'chef_hat',
    'circlet', 'pig_ears', 'aureole', 'scholar_cap', 'topknot_crown', 'feather_crown', 'official_hat')),
  face: opt(choice('glasses', 'sunglasses', 'eye_patch', 'clown_nose', 'monkey_face', 'pig_snout', 'forehead_dot')),
  beard_style: opt(choice('long', 'bushy', 'goatee')),
  held: opt(choice('fan', 'guandao', 'snake_spear', 'spear', 'halberd', 'golden_staff', 'rake')),
  hair_color: textColor, eye_color: textColor, skin: textColor, top: textColor, bottom: textColor, accent: textColor,
  hair_tip: opt(textColor), collar: opt(textColor), apron: opt(textColor), belt: opt(textColor), ornament: opt(textColor),
  headband: opt(textColor), hat: opt(bool), ahoge: opt(bool), clip: opt(bool), beard: opt(bool),
  pattern: opt(shape({ on: choice('top', 'bottom'), color: textColor, rows: v => {
    const rows = strings(v)
    return rows.length === 4 && rows.every(row => /^[#.]{4}$/.test(row)) ? rows : invalid()
  } })),
})
const identity = { id: nonempty, name: nonempty, gender: choice('男', '女'), major: str, dorm: nonempty, look }
const persona = shape({ ...identity, wakeTick: tick, personality: str, hobbies: strings, habits: str,
  initiative: opt(integer(0, 100)), receptivity: opt(integer(0, 100)), observation: opt(integer(0, 100)),
  speakingStyle: str, bio: str, customNotes: opt(str) })
const scheduleFields = { startTick: tick, endTick: boundary, slots: integer(1), locale: nonempty,
  eventId: nonempty, args: obj, note: opt(str), approachForAppointmentId: opt(str) }
const trip = shape({ fromLocale: nonempty, targetLocale: nonempty, totalSlots: integer(1), remainingSlots: integer(),
  elapsedRatio: num, approachForAppointmentId: opt(str) })
const goal = shape({ id: nonempty, day, kind: choice('primary', 'opportunity'), title: str, reason: str,
  status: choice('pending', 'active', 'completed', 'expired'), locale: nonempty, eventId: nonempty,
  args: opt(dictionary(str)), factId: opt(str) })
const activityTime = { day, untilDay: day, startTick: tick, endTick: boundary }
const activity = shape({ ...activityTime, id: nonempty, title: str, locale: nonempty,
  kind: choice(...activityKinds), phase: choice('announced', 'setup', 'live', 'closed', 'cancelled'),
  remaining: opt(integer()) })
const option = shape({ ...activityTime, id: nonempty, title: str, locale: nonempty, interest: integer(0, 100),
  action: choice('inspect_activity', 'join_activity') })
const perception = shape({ key: nonempty, day, tick: boundary, locale: nonempty, sense: choice('sight', 'sound', 'notice', 'experience'),
  text: str, interest: integer(0, 100), processed: bool })
const fact = shape({ id: nonempty, kind: choice('bulletin', 'dish', 'course', 'book', 'activity'), title: str,
  activity: opt(shape(activityTime)),
  content: str, locale: nonempty, sourceId: nonempty, sourceDay: day, day, tick: boundary,
  status: choice('direct', 'heard', 'verified'), fromId: opt(str), hops: integer(0, 2) })
const decision = shape({ day, tick: boundary, kind: choice('plan', 'encounter', 'chat', 'invitation', 'information', 'goal', 'perception'),
  title: str, reason: str, source: choice('rule', 'model', 'fallback', 'manual'),
  trigger: opt(choice('auto', 'manual', 'scheduled')), peerId: opt(str), score: opt(integer(0, 100)),
  factors: opt(list(shape({ label: str, value: num }))), memories: opt(strings), goals: opt(strings),
  result: opt(str), fallback: opt(str) })
const student = shape({
  perceptions: opt(list(perception)), activityOptions: opt(list(option)),
  goals: opt(list(goal)), knownFacts: opt(list(fact)), decisionLog: opt(list(decision)),
  ...identity, persona: opt(persona), providerId: opt(str), locale: nonempty, position: point,
  seatPropId: opt(str), faceToward: opt(point), appointmentId: opt(str), chatPartnerId: opt(str),
  status: str, verb: str, destination: opt(str), route: strings, thought: opt(shape({ sequence: integer(), text: str })),
  hunger: num, energy: num, schedule: list(shape(scheduleFields)), activeStepIndex: integer(-1),
  actionHistory: list(shape({ day, tick: boundary, locale: str, eventId: str, text: str })), interruptedTrip: opt(trip),
  validationAttempts: integer(), lastValidationErrors: list(shape({ stepIndex: integer(-1), code: str, message: str })),
})
const relationRow = dictionary(shape({ targetId: nonempty, targetName: str, familiarity: num, affinity: num, tag: str,
  memo: str, lastUpdatedDay: day, history: list(shape({ day, note: str, affinityDelta: num,
    source: opt(choice('dream', 'social')), dayId: opt(str) })) }))
const memory = shape({
  day, dayId: nonempty, todaySchedule: list(shape({ ...scheduleFields,
    status: choice('completed', 'active', 'planned', 'cancelled'), reason: opt(str) })),
  environmentMemories: list(shape({ id: nonempty, day, tick: boundary, locale: str, eventId: str, summary: str, details: obj })),
  dialogueMemories: list(shape({ id: nonempty, day, tick: boundary, locale: str, peerIds: strings, summary: str, lines: strings,
    topic: opt(str), slots: opt(integer(1)), sharedFactIds: opt(strings),
    introductions: opt(list(shape({ studentId: nonempty, name: opt(str), major: opt(str), hobbies: opt(strings) }))) })),
  dreamSummaries: list(shape({ nightOfDay: day, summary: str, fuzzyHighlights: strings, unresolvedWishes: strings, createdAt: str })),
  relationships: relationRow,
})
const boardId = choice('plaza_bulletin_board', 'lecture_bulletin')
const posts = list(shape({ id: nonempty, boardId, title: str, content: str, authorName: str, day, tick: boundary }))
const frameSchema: Read<RecordedTickFrame> = shape({
  timetableVersion: opt(integer(1)), activities: opt(list(activity)),
  index: integer(), day, tickInDay: tick, slotFraction: opt(fraction), weather: choice('clear', 'cloudy', 'rain', 'snow'), students: list(student),
  walks: list(shape({ studentId: nonempty, from: nonempty, target: nonempty, minutes: num, totalSlots: integer(1),
    startRatio: num, startTime: num, endTick: boundary })),
  activeChats: list(shape({ id: nonempty, initiatorId: nonempty, responderId: nonempty, locale: nonempty, day, startTick: tick,
    maxRounds: integer(1), maxSlots: integer(1), roundsCompleted: integer() })),
  appointments: list(shape({ id: nonempty, type: choice('appointment', 'group_activity', 'party'), activityEventId: str,
    title: str, hostId: nonempty, participantIds: strings, locale: nonempty, day, startTick: tick, durationSlots: integer(1),
    status: choice('proposed', 'accepted', 'active', 'completed', 'missed', 'cancelled') })),
  chatLinesInSlot: list(shape({ chatId: nonempty, speakerId: nonempty, speakerName: str, text: str, round: integer() })),
  memories: dictionary(memory), relationships: dictionary(relationRow),
  bulletinBoards: shape({ plaza_bulletin_board: posts, lecture_bulletin: posts }),
})
const markerSchema: Read<RecordingMarker> = shape({ id: nonempty, frameIndex: integer(), day, tickInDay: tick,
  kind: choice('chat', 'appointment', 'missed', 'poster', 'dream'), title: str, participantIds: strings, locale: opt(str) })

/** args and details are extensible JSON. Traverse them as well as the allowlisted schema. */
function redact(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 64) invalid()
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map(item => redact(item, secrets, depth + 1))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !credentialField.test(key) && !secrets.some(secret => secret && key === secret))
      .map(([key, item]) => [schemaFields.has(key) ? key : redactText(key, secrets), redact(item, secrets, depth + 1)]))
  }
  if (value === null || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value
  if (value === undefined) return undefined
  return invalid()
}

function validateRoster(frame: RecordedTickFrame, roster: Set<string>) {
  const ids = new Set(frame.students.map(s => s.id))
  if (!ids.size || ids.size !== frame.students.length || ids.size !== roster.size) invalid()
  for (const s of frame.students) {
    if (!roster.has(s.id) || !safeFileId.test(s.id) || !Object.hasOwn(frame.memories, s.id) ||
        !Object.hasOwn(frame.relationships, s.id) || s.persona && s.persona.id !== s.id) invalid()
    if (s.knownFacts?.some(f => f.fromId && !ids.has(f.fromId)) ||
        s.decisionLog?.some(d => d.peerId && !ids.has(d.peerId))) invalid()
  }
  const peers = (row: RecordedTickFrame['relationships'][string]) => {
    for (const [id, r] of Object.entries(row)) if (!ids.has(id) || id !== r.targetId) invalid()
  }
  for (const [id, m] of Object.entries(frame.memories)) {
    if (!ids.has(id) || m.dialogueMemories.some(d => d.peerIds.some(peer => !ids.has(peer)) ||
      d.introductions?.some(intro => !ids.has(intro.studentId)))) invalid()
    peers(m.relationships)
  }
  for (const [id, row] of Object.entries(frame.relationships)) {
    if (!ids.has(id)) invalid()
    peers(row)
  }
  for (const w of frame.walks) {
    if (!ids.has(w.studentId) || w.minutes <= 0 || w.startRatio < 0 || w.startRatio > 1 ||
        w.startTime < 0 || w.startTime >= w.endTick) invalid()
  }
  if (frame.chatLinesInSlot.some(c => !ids.has(c.speakerId)) ||
      frame.activeChats.some(c => !ids.has(c.initiatorId) || !ids.has(c.responderId)) ||
      frame.appointments.some(a => !ids.has(a.hostId) || a.participantIds.some(id => !ids.has(id)))) invalid()
}

function safeFrame(raw: unknown, secrets: readonly string[]): RecordedTickFrame {
  return redact(frameSchema(raw), secrets) as RecordedTickFrame
}

function safeModels(raw: unknown, students: RecordedTickFrame['students'], secrets: readonly string[]) {
  const models = obj(raw)
  return Object.fromEntries(students.map(s => {
    const display = Object.hasOwn(models, s.id) ? str(models[s.id]) : ''
    if (/[{}]|:\/\/|\b(?:Bearer|Basic)\s+\S+|(?:authorization|api[_-]?key|password)\s*[:=]/i.test(display)) {
      return [s.id, '模型标签已隐藏']
    }
    return [s.id, label(display, 160, secrets) || '本地确定性规划']
  }))
}

interface EventBookmark {
  marker: RecordingMarker
  /** Existing history at frame zero predates the recording. */
  inProgress: boolean
}

function frameEvents(frame: RecordedTickFrame, seen?: Set<string>) {
  const events = new Map<string, EventBookmark>()
  const names = new Map(frame.students.map(s => [s.id, s.name]))
  function add(kind: RecordingMarker['kind'], key: string, title: string, participantIds: string[], locale?: string, inProgress = false) {
    const id = kind + '/' + key
    if (!seen?.has(id) && !events.has(id)) events.set(id, { inProgress, marker: { id, kind, frameIndex: frame.index, day: frame.day,
      tickInDay: frame.tickInDay, title: label(title, 120, []), participantIds, ...(locale ? { locale } : {}) } })
  }
  for (const chat of frame.activeChats) {
    add('chat', chat.id + '/start', names.get(chat.initiatorId) + '与' + names.get(chat.responderId) + '开始聊天',
      [chat.initiatorId, chat.responderId], chat.locale, true)
  }
  for (const a of frame.appointments) {
    if (a.type !== 'appointment' || a.participantIds.length !== 2) continue
    if (a.status === 'accepted' || a.status === 'active') add('appointment', a.id + '/start', '约好' + a.title, a.participantIds, a.locale, true)
    if (a.status === 'completed') add('appointment', a.id + '/end', '完成' + a.title, a.participantIds, a.locale)
    if (a.status === 'missed') add('missed', a.id, '错过约会 · ' + a.title, a.participantIds, a.locale)
  }
  for (const [id, m] of Object.entries(frame.memories)) {
    for (const d of m.dialogueMemories) add('chat', d.id + '/end', d.summary, [id, ...d.peerIds], d.locale)
    for (const d of m.dreamSummaries) add('dream', id + '/' + d.nightOfDay, names.get(id) + '的梦境 · ' + d.summary, [id])
  }
  for (const [board, entries] of Object.entries(frame.bulletinBoards)) {
    for (const post of entries) {
      const author = frame.students.find(s => s.name === post.authorName)
      add('poster', post.id, post.title, author ? [author.id] : [],
        board === 'lecture_bulletin' ? 'indoor_teaching_building' : 'outdoor_plaza_01')
    }
  }
  return events
}

function statistics(markers: RecordingMarker[], counted = new Set<string>()) {
  // The opening and closing bookmarks describe the same conversation or agreement.
  const keys = new Set<string>()
  let chatCount = 0, appointmentCount = 0, dreamCount = 0
  for (const m of markers) {
    if (m.kind === 'dream') dreamCount++
    if (m.kind !== 'chat' && m.kind !== 'appointment' && m.kind !== 'missed') continue
    const event = m.id.replace(/^[^/]+\//, '').replace(/\/(?:start|end)$/, '')
    const key = (m.kind === 'chat' ? 'chat/' : 'appointment/') + event
    if (keys.has(key) || counted.has(key)) continue
    keys.add(key)
    if (m.kind === 'chat') chatCount++
    else appointmentCount++
  }
  return { keys, counts: { markerCount: markers.length, chatCount, appointmentCount, dreamCount } }
}

// archiveOf is internal bookkeeping for idempotent downloads, never imported.
type RecordingHeader = Omit<CompactCampusRecording, 'frames'> & { archiveOf?: string }

/** Keep frames first in the JSON object. On a tick we can clone the last committed file,
 * retain its frame prefix, then append only the new compact frame and the updated small footer.
 * COPYFILE_FICLONE uses copy-on-write when available, with a regular OS copy as fallback.
 */
function writeArchive(dir: string, header: RecordingHeader, frames: CompactTickFrame[], prefix?: { id: string; bytes: number }) {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, header.id + '.json')
  const temp = file + '.' + randomUUID() + '.tmp'
  const { markers, ...metadata } = header
  let offset = prefix?.bytes ?? 0
  try {
    if (prefix) {
      copyFileSync(join(dir, prefix.id + '.json'), temp, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
      truncateSync(temp, prefix.bytes)
    }
    const fd = openSync(temp, prefix ? 'a' : 'wx', 0o600)
    let frameEnd: number
    try {
      const write = (data: string) => {
        writeFileSync(fd, data)
        offset += Buffer.byteLength(data)
      }
      if (!prefix) write('{"frames":[')
      for (const [i, frame] of frames.entries()) {
        write((i || prefix ? ',' : '') + JSON.stringify(frame))
      }
      frameEnd = offset
      write('],"markers":' + JSON.stringify(markers) + ',' + JSON.stringify(metadata).slice(1) + '\n')
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temp, file)
    return frameEnd
  } finally {
    rmSync(temp, { force: true })
  }
}

function date(value: unknown, fallback: string) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback
}

function toCompactFrames(frames: readonly RecordedTickFrame[]): CompactTickFrame[] {
  const out: CompactTickFrame[] = []
  let prev: RecordedTickFrame | undefined
  for (const frame of frames) {
    out.push(compactFrame(frame, prev))
    prev = frame
  }
  return out
}

export class RecordingStore {
  private readonly catalog = new Map<string, RecordingSummary>()
  private readonly archiveOf = new Map<string, string>()
  private readonly inMemory = new Map<string, CompactCampusRecording>()
  private current?: RecordingHeader
  private lastFrame?: RecordedTickFrame
  private frameEnd = 0
  private readonly seenEvents = new Set<string>()
  private readonly counted = new Set<string>()

  constructor(private readonly dir: string | null, private readonly mapHash: string,
      private readonly secretValues: () => string[] = () => [], resumeTemporaryId?: string) {
    if (dir === null || !existsSync(dir)) return
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.json')) continue
      const id = file.name.slice(0, -5)
      if (!safeFileId.test(id)) continue
      const raw = readFileSync(join(dir, file.name))
      let saved: StoredCampusRecording
      try { saved = JSON.parse(raw.toString()) }
      catch (error) {
        if (error instanceof SyntaxError) continue
        throw error
      }
      if (!saved || saved.id !== id || (saved.schemaVersion !== 1 && saved.schemaVersion !== 2) ||
          !Array.isArray(saved.frames) || !saved.frames.length ||
          !['saved', 'recording'].includes(saved.status) || typeof saved.updatedAt !== 'string' || !Array.isArray(saved.markers)) continue
      // Only the matching clock checkpoint owns a live draft. A different
      // campus sharing this directory must neither adopt nor save that draft.
      if (saved.temporary === true) {
        if (id === resumeTemporaryId && temporaryId.test(id) && saved.schemaVersion === 2 &&
            saved.status === 'recording' && saved.mapHash === mapHash) this.resume(saved, raw)
      } else if (saved.schemaVersion === 1) {
        // Automatically migrate legacy v1 files to lossless compact v2 on load.
        const compacted = compactRecording(saved)
        const { frames, ...header } = compacted
        this.persist({ ...header, status: 'saved' }, frames)
      } else if (saved.status === 'recording') {
        const { frames, ...header } = saved
        this.persist({ ...header, status: 'saved' }, frames)
      } else {
        const { frames: _frames, ...header } = saved
        this.index(header)
      }
    }
  }

  /** Rebuild the delta base one frame at a time. Keep the compact prefix exactly
   * as written, including UTF-8 byte offsets for non-ASCII campus content. */
  private resume(saved: CompactCampusRecording, raw: Buffer) {
    const end = raw.lastIndexOf('],"markers":')
    const { frames, ...header } = saved
    if (end < 0 || header.frameCount !== frames.length || header.slotMinutes !== SLOT_MINUTES ||
        header.ticksPerDay !== TICKS_PER_DAY) invalid()
    let latest: RecordedTickFrame | undefined
    for (const [index, delta] of frames.entries()) {
      if (delta.index !== index) invalid()
      latest = inflateFrame(delta, latest)
      if (!index) for (const key of frameEvents(latest).keys()) this.seenEvents.add(key)
    }
    if (!latest || latest.day !== header.endDay || latest.tickInDay !== header.endTick) invalid()
    for (const marker of header.markers) this.seenEvents.add(marker.id)
    for (const key of statistics(header.markers).keys) this.counted.add(key)
    this.current = header
    this.lastFrame = latest
    this.frameEnd = end
    this.index(header)
  }

  get active(): RecordingSummary | undefined { return this.current && structuredClone(this.catalog.get(this.current.id)) }

  list() { return [...this.catalog.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(r => structuredClone(r)) }

  private index(header: RecordingHeader) {
    const { markers, schemaVersion, slotMinutes, ticksPerDay, archiveOf, ...summary } = header
    if (archiveOf && header.status === 'saved') this.archiveOf.set(header.id, archiveOf)
    if (this.dir !== null) summary.fileSizeBytes = statSync(join(this.dir, header.id + '.json')).size
    this.catalog.set(header.id, summary)
    return structuredClone(summary)
  }

  private persist(header: RecordingHeader, frames: CompactTickFrame[], prefixId?: string) {
    if (this.dir !== null) {
      const end = writeArchive(this.dir, header, frames, prefixId ? { id: prefixId, bytes: this.frameEnd } : undefined)
      if (header.status === 'recording') this.frameEnd = end
    } else {
      const prefix = prefixId ? this.inMemory.get(prefixId)!.frames : []
      const allFrames = prefixId === header.id ? prefix : [...prefix]
      for (const frame of frames) allFrames.push(frame)
      this.inMemory.set(header.id, { ...header, frames: allFrames })
    }
    if (header.status === 'recording') this.current = header
    else if (this.current?.id === header.id) {
      this.current = undefined
      this.lastFrame = undefined
    }
    return this.index(header)
  }

  private readStored(id: string): StoredCampusRecording {
    if (!this.catalog.has(id)) throw new RecordingError(404, '找不到这段录像。')
    const rec = this.dir === null
      ? structuredClone(this.inMemory.get(id))
      : readState<StoredCampusRecording>(this.dir, id + '.json')
    if (!rec) throw new RecordingError(404, '找不到这段录像。')
    delete (rec as RecordingHeader).archiveOf
    return rec
  }

  /** Returns a hydrated v1 recording for compatibility with direct frame consumers and tests. */
  get(id: string): CampusRecording {
    return inflateRecording(this.readStored(id))
  }

  /** Returns the compact v2 wire representation for fast replay transfer and slim JSON exports. */
  getCompact(id: string): CompactCampusRecording {
    const rec = this.readStored(id)
    return rec.schemaVersion === 2 ? rec : compactRecording(rec)
  }

  sanitizeTitle(title: string | undefined): string | undefined {
    return title === undefined ? undefined : label(str(title), 100, this.secretValues())
  }

  start(title: string | undefined, modelsUsed: Record<string, string>, frame: RecordedTickFrame, recordingId?: string,
      temporary = false) {
    if (this.current) throw new RecordingError(409, '已有录像正在录制。')
    const secrets = this.secretValues()
    const id = recordingId ?? randomUUID()
    if (!safeFileId.test(id) || id !== redactText(id, secrets) || (temporary && !temporaryId.test(id))) invalid()
    if (this.hasFile(id)) throw new RecordingError(409, '录像编号已被使用。')
    const first = safeFrame({ ...frame, index: 0 }, secrets)
    const now = new Date().toISOString()
    const events = frameEvents(first)
    const markers = [...events.values()].filter(event => event.inProgress).map(event => event.marker)
    const { keys, counts } = statistics(markers)
    const name = this.sanitizeTitle(title)
    const result = this.persist({ id, title: name || '校园录像 · 第 ' + first.day + ' 天', status: 'recording',
      ...(temporary && { temporary: true as const }),
      mapHash: this.mapHash, createdAt: now, updatedAt: now, startDay: first.day, startTick: first.tickInDay,
      endDay: first.day, endTick: first.tickInDay, frameCount: 1, ...counts,
      modelsUsed: safeModels(modelsUsed, first.students, secrets), schemaVersion: 2, kernelVersion: KERNEL_VERSION,
      slotMinutes: SLOT_MINUTES, ticksPerDay: TICKS_PER_DAY, markers }, [compactFrame(first)])
    this.lastFrame = first
    this.seenEvents.clear()
    for (const id of events.keys()) this.seenEvents.add(id)
    this.counted.clear()
    for (const key of keys) this.counted.add(key)
    return result
  }

  capture(frame: RecordedTickFrame, modelsUsed?: Record<string, string>) {
    const rec = this.current
    if (!rec) return
    const secrets = this.secretValues()
    const next = safeFrame({ ...frame, index: rec.frameCount }, secrets)
    const delta = compactFrame(next, this.lastFrame)
    const events = frameEvents(next, this.seenEvents)
    const added = [...events.values()].map(event => event.marker)
    const { keys, counts } = statistics(added, this.counted)
    const result = this.persist({ ...rec, markers: added.length ? [...rec.markers, ...added] : rec.markers,
      markerCount: rec.markerCount + counts.markerCount, chatCount: rec.chatCount + counts.chatCount,
      appointmentCount: rec.appointmentCount + counts.appointmentCount, dreamCount: rec.dreamCount + counts.dreamCount,
      modelsUsed: modelsUsed ? safeModels(modelsUsed, next.students, secrets) : rec.modelsUsed,
      updatedAt: new Date().toISOString(), frameCount: next.index + 1, endDay: next.day, endTick: next.tickInDay }, [delta], rec.id)
    this.lastFrame = next
    for (const key of keys) this.counted.add(key)
    for (const id of events.keys()) this.seenEvents.add(id)
    return result
  }

  /** Snapshot the committed prefix without stopping or splitting the current run. */
  archiveCurrent(expectedId: string, title?: string): RecordingSummary {
    const rec = this.current
    if (!rec?.temporary || rec.id !== expectedId) throw new RecordingError(409, '本次运行已变更，请刷新录像列表。')
    const name = this.sanitizeTitle(title)
    for (const [id, source] of this.archiveOf) {
      const existing = this.catalog.get(id)
      if (source === rec.id && existing?.frameCount === rec.frameCount && (!name || name === existing.title)) {
        return structuredClone(existing)
      }
    }
    const { temporary, ...header } = rec
    const id = randomUUID()
    if (this.hasFile(id)) throw new RecordingError(409, '录像编号已被使用。')
    return this.persist({ ...header, id, archiveOf: rec.id, status: 'saved', updatedAt: new Date().toISOString(),
      title: name || rec.title }, [], rec.id)
  }

  stop() {
    if (!this.current) throw new RecordingError(409, '当前没有正在录制的录像。')
    const { temporary, ...header } = this.current
    return this.persist({ ...header, status: 'saved', updatedAt: new Date().toISOString() }, [], header.id)
  }

  rename(id: string, title: string) {
    const name = label(str(title), 100, this.secretValues())
    if (!name) throw new RecordingError(400, '请填写录像标题。')
    const metadata = { title: name, updatedAt: new Date().toISOString() }
    if (this.current?.id === id) return this.persist({ ...this.current, ...metadata }, [], id)
    const { frames, ...header } = this.getCompact(id)
    return this.persist({ ...header, ...metadata, archiveOf: this.archiveOf.get(id) }, frames)
  }

  private remove(id: string) {
    if (this.dir !== null) rmSync(join(this.dir, id + '.json'), { force: true })
    this.unindex(id)
  }

  private unindex(id: string) {
    this.catalog.delete(id)
    this.archiveOf.delete(id)
    this.inMemory.delete(id)
    if (this.current?.id === id) {
      this.current = undefined
      this.lastFrame = undefined
    }
  }

  discard() { if (this.current) this.remove(this.current.id) }

  /** Reset intents may be replayed before a draft has been adopted by a clock.
   * Never remove an imported, previously exported or otherwise unrelated file. */
  discardTemporary(id: string) {
    if (!temporaryId.test(id) || (this.current && this.current.id !== id)) return
    const rec = this.dir === null ? this.inMemory.get(id)
      : lstatSync(join(this.dir, id + '.json'), { throwIfNoEntry: false })?.isFile()
        ? readState<StoredCampusRecording>(this.dir, id + '.json') : undefined
    if (rec?.id === id && rec.mapHash === this.mapHash && rec.schemaVersion === 2 &&
        rec.temporary === true && rec.status === 'recording') this.remove(id)
    // An externally moved draft must not leave the next world stuck at reset.
    else if (this.current?.id === id && this.current.temporary) this.unindex(id)
  }

  private hasFile(id: string) {
    return this.catalog.has(id) || (this.dir !== null && existsSync(join(this.dir, id + '.json')))
  }

  delete(id: string) {
    if (!this.catalog.has(id)) throw new RecordingError(404, '找不到这段录像。')
    if (id === this.current?.id) throw new RecordingError(409, this.current.temporary
      ? '本轮暂存录像将在重置世界时清除。' : '请先停止录制再删除录像。')
    this.remove(id)
  }

  importRecording(raw: unknown): RecordingSummary & { mapHashMismatch?: boolean } {
    const input = obj(raw)
    if ((input.schemaVersion !== 1 && input.schemaVersion !== 2) ||
        input.slotMinutes !== SLOT_MINUTES || input.ticksPerDay !== TICKS_PER_DAY ||
        !Array.isArray(input.frames) || !input.frames.length) invalid()
    const secrets = this.secretValues()
    const frames: RecordedTickFrame[] = []
    if (input.schemaVersion === 1) {
      for (const f of input.frames) frames.push(safeFrame(f, secrets))
    } else {
      let prev: RecordedTickFrame | undefined
      for (const rawDelta of input.frames) {
        let inflated: RecordedTickFrame
        try { inflated = inflateFrame(obj(rawDelta) as unknown as CompactTickFrame, prev) }
        catch { invalid() }
        const checked = safeFrame(inflated, secrets)
        frames.push(checked)
        prev = checked
      }
    }
    const first = frames[0], last = frames[frames.length - 1]
    const roster = new Set(first.students.map(s => s.id))
    for (const [index, frame] of frames.entries()) {
      if (frame.index !== index) invalid()
      validateRoster(frame, roster)
      const prev = frames[index - 1]
      if (prev && (frame.day < prev.day || frame.day === prev.day && frame.tickInDay < prev.tickInDay)) invalid()
    }
    const markers = list(markerSchema)(input.markers).map(marker => {
      const frame = frames[marker.frameIndex]
      if (!frame || marker.day !== frame.day || marker.tickInDay !== frame.tickInDay ||
          marker.participantIds.some(id => !roster.has(id))) invalid()
      return { ...(redact(marker, secrets) as RecordingMarker), title: label(marker.title, 120, secrets) }
    })
    if (new Set(markers.map(m => m.id)).size !== markers.length) invalid()
    const previousId = typeof input.id === 'string' && safeFileId.test(input.id) && input.id === redactText(input.id, secrets)
      ? input.id : undefined
    const id = previousId && !this.hasFile(previousId) ? previousId : randomUUID()
    const mapHash = label(nonempty(input.mapHash), 160, secrets)
    const now = new Date().toISOString()
    const info = this.persist({ id, mapHash, title: label(str(input.title), 100, secrets) || '导入的校园录像',
      ...(input.kernelVersion !== undefined && { kernelVersion: label(nonempty(input.kernelVersion), 50, secrets) }),
      schemaVersion: 2, slotMinutes: SLOT_MINUTES, ticksPerDay: TICKS_PER_DAY, status: 'saved',
      createdAt: date(input.createdAt, now), updatedAt: now, markers, frameCount: frames.length,
      startDay: first.day, startTick: first.tickInDay, endDay: last.day, endTick: last.tickInDay,
      ...statistics(markers).counts, modelsUsed: safeModels(input.modelsUsed ?? {}, first.students, secrets) }, toCompactFrames(frames))
    return mapHash === this.mapHash ? info : { ...info, mapHashMismatch: true }
  }
}
