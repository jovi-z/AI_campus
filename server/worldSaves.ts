import { createHash, randomUUID } from 'node:crypto'
import { closeSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync,
  renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { KERNEL_VERSION, TICKS_PER_DAY } from '../src/shared/simContracts'
import { defaultPersonas } from '../src/shared/students'
import type { WorldSave } from '../src/shared/worldSaves'

const schemaVersion = 1
const maximumBytes = 64 * 1024 * 1024
const manualLimit = 30, safetyLimit = 10
const saveId = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
const required = ['clock.json', 'world.json', 'relationships.json', 'social.json']
const worldFiles = [...required, 'personas.json', ...defaultPersonas.map(s => 'students/' + s.id + '.json')]
const journal = '.restore-in-progress'
const damaged = '存档不完整或校验失败，无法恢复。'
type Files = Map<string, Buffer>
type Manifest = {
  schemaVersion: number
  kernelVersion: string
  mapHash: string
  entry: WorldSave
  hashes: Record<string, string>
}

class SaveError extends Error {}
function check(ok: unknown, message = damaged): asserts ok {
  if (!ok) throw new SaveError(message)
}

// Never relay filesystem paths, malformed file fragments or native parser errors.
function safe<T>(work: () => T): T {
  try { return work() } catch (error) {
    if (error instanceof SaveError) throw error
    throw new SaveError('读写存档失败，请检查服务器存储空间或稍后重试。')
  }
}

function digest(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex')
}

function directory(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  check(!info || info.isDirectory())
  return !!info
}

function syncDir(path: string) {
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function read(path: string, max: number) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  check(info.isFile() && info.nlink === 1)
  check(info.size <= max, '存档超出 64 MiB 或清单过大，无法处理。')
  const raw = readFileSync(path)
  check(raw.length === info.size)
  return raw
}

function object(raw: Buffer): Record<string, unknown> {
  let value
  try { value = JSON.parse(raw.toString('utf8')) } catch { throw new SaveError(damaged) }
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value
}

// Never derive any filesystem path from request data or a manifest. Files in a
// private save directory have flat names. The live engine uses students/*.json.
function collect(dir: string, saved = false) {
  const files: Files = new Map()
  check(directory(dir))
  if (!saved) directory(join(dir, 'students'))
  let bytes = 0
  for (const file of worldFiles) {
    const data = read(join(dir, saved ? basename(file) : file), maximumBytes - bytes)
    if (!data) {
      check(!required.includes(file))
      continue
    }
    bytes += data.length
    files.set(file, data)
  }
  return files
}

function normalizeWorld(files: Files, mapHash: string) {
  const clock = object(files.get('clock.json')!)
  check(!('pending' in clock || 'resetTick' in clock), '世界正在处理日程，请等本轮完成后再存档。')
  check(clock.mapHash === mapHash, '存档与当前校园地图不匹配。')
  const { day, tick, students } = clock
  check(typeof day === 'number' && Number.isSafeInteger(day) && day >= 1)
  check(typeof tick === 'number' && Number.isInteger(tick) && tick >= 0 && tick < TICKS_PER_DAY)
  check(Array.isArray(students) && students.length === defaultPersonas.length &&
    defaultPersonas.every(p => students.some(s => s?.id === p.id && Array.isArray(s.schedule))))
  check(Array.isArray(clock.awaitingWake) && Array.isArray(clock.walks))
  for (const [path, raw] of files) {
    if (path === 'clock.json') continue
    const item = object(raw)
    if (path === 'world.json') check(Array.isArray(item.timetable) && item.bulletinBoards && item.dailyMenu)
    if (path === 'relationships.json') check(defaultPersonas.every(p => item[p.id]))
    if (path === 'social.json') check(Array.isArray(item.appointments) && Array.isArray(item.activeChats) && item.cooldowns)
    if (path.startsWith('students/')) {
      check(item.day === day && Array.isArray(item.todaySchedule) && Array.isArray(item.archivedDays) &&
        Array.isArray(item.dialogueMemories) && Array.isArray(item.environmentMemories) && Array.isArray(item.dreamSummaries))
    }
  }
  // An old reminder must never fire in the restored branch, and its next frame
  // must not be appended to the recording of the previous experiment.
  for (const key of ['temporaryRecordingId', 'expectedFrameCount', 'pendingRecording', 'autoPause', 'pausedAtTarget']) {
    delete clock[key]
  }
  clock.running = false
  files.set('clock.json', Buffer.from(JSON.stringify(clock)))
  return { day, tickInDay: tick }
}

function bytes(files: Files) {
  let sum = 0
  for (const data of files.values()) sum += data.length
  return sum
}

function hashes(files: Files) {
  return Object.fromEntries([...files].map(([name, data]) => [name, digest(data)]))
}

function write(path: string, data: string | Buffer) {
  writeFileSync(path, data, { flag: 'wx', mode: 0o600, flush: true })
}

// Publish a complete folder by rename. No partially written snapshot is ever
// listed. The restore journal uses the same container but retains the raw clock.
function publish(root: string, name: string, files: Files, meta?: Omit<Manifest, 'hashes'>) {
  const staging = mkdtempSync(join(root, '.writing-'))
  try {
    for (const [file, data] of files) write(join(staging, basename(file)), data)
    const manifest = { ...meta, hashes: hashes(files) }
    write(join(staging, 'manifest.json'), JSON.stringify({ manifest, checksum: digest(JSON.stringify(manifest)) }))
    syncDir(staging)
    renameSync(staging, join(root, name))
    syncDir(root)
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}

function header(folder: string) {
  check(directory(folder), '找不到这份存档，请刷新后重试。')
  const raw = read(join(folder, 'manifest.json'), 8192)
  check(raw)
  const { manifest, checksum } = object(raw)
  check(manifest && typeof manifest === 'object' && checksum === digest(JSON.stringify(manifest)))
  return manifest as Manifest
}

function contents(folder: string, manifest: Manifest) {
  const files = collect(folder, true)
  check(JSON.stringify(hashes(files)) === JSON.stringify(manifest.hashes))
  return files
}

// Remove from the visible namespace before deleting any child. An interruption
// after the rename can only leave a hidden folder, not a partial journal.
function discard(root: string, name: string) {
  const trash = join(root, '.removed-' + randomUUID())
  renameSync(join(root, name), trash)
  syncDir(root)
  rmSync(trash, { recursive: true, force: true })
}

function apply(dir: string, files: Files) {
  const students = join(dir, 'students')
  if (!directory(students)) mkdirSync(students, { mode: 0o700 })
  for (const file of worldFiles) {
    const target = join(dir, file)
    const data = files.get(file)
    if (!data) {
      // An untouched world need not have a personal override or memory file.
      // Never retain those files from a later branch.
      rmSync(target, { force: true })
      continue
    }
    const temp = target + '.' + randomUUID() + '.tmp'
    try {
      write(temp, data)
      renameSync(temp, target)
    } finally { rmSync(temp, { force: true }) }
  }
  syncDir(students)
  syncDir(dir)
}

function validName(name: unknown): name is string {
  return typeof name === 'string' && !!name.trim() && name.length <= 48 && !/[\u0000-\u001f\u007f]/.test(name)
}

function validAccount(user: unknown): user is string {
  return typeof user === 'string' && /^(?:owner|member\d{2})$/.test(user)
}

function summary(m: Manifest, id: string): WorldSave {
  const entry = m.entry
  check(entry && entry.id === id && validName(entry.name) && validAccount(entry.user))
  const { name, user, kind, day, tickInDay, createdAt, bytes } = entry
  check(['manual', 'reset', 'restore'].includes(kind) && Number.isSafeInteger(day) && day >= 1)
  check(Number.isInteger(tickInDay) && tickInDay >= 0 && tickInDay < TICKS_PER_DAY)
  check(typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)) && new Date(createdAt).toISOString() === createdAt)
  check(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= maximumBytes)
  return { id, name, user, kind, day, tickInDay, createdAt, bytes }
}

export class WorldSaves {
  private readonly root: string

  constructor(private readonly dir: string, private readonly mapHash: string) {
    this.root = join(dir, 'saves')
    safe(() => {
      if (!directory(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!directory(this.root)) {
        mkdirSync(this.root, { mode: 0o700 })
        syncDir(dir)
      }
    })
  }

  /** Must run before any of the engine's JSON stores are opened after a crash. */
  static recover(dir: string) {
    safe(() => {
      const root = join(dir, 'saves')
      if (!directory(dir) || !directory(root)) return
      const pending = join(root, journal)
      if (directory(pending)) {
        apply(dir, contents(pending, header(pending)))
        discard(root, journal)
      }
      for (const file of readdirSync(root)) {
        if (/^\.(?:removed-[0-9a-f-]{36}|writing-[A-Za-z0-9]{6})$/.test(file)) {
          rmSync(join(root, file), { recursive: true, force: true })
        }
      }
    })
  }

  private folder(id: string) {
    check(typeof id === 'string' && saveId.test(id), '存档编号无效。')
    check(directory(this.root))
    return join(this.root, id)
  }

  list(): WorldSave[] {
    return safe(() => {
      check(directory(this.root))
      return readdirSync(this.root).filter(id => saveId.test(id)).flatMap(id => {
        try { return [summary(header(this.folder(id)), id)] }
        catch { return [] } // A corrupt manifest must not hide the rest of the library.
      }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    })
  }

  save(name: string, user: string, kind: WorldSave['kind'] = 'manual', keepId?: string): WorldSave {
    return safe(() => {
      check(validName(name), '请填写不超过 48 个字的存档名称。')
      check(validAccount(user) && ['manual', 'reset', 'restore'].includes(kind))
      const existing = this.list()
      const backups = existing.filter(item => item.kind !== 'manual')
      check(kind !== 'manual' || existing.length - backups.length < manualLimit, '已有 30 份手动存档，请先删除不需要的存档。')
      const files = collect(this.dir)
      const time = normalizeWorld(files, this.mapHash)
      const mostRecent = existing.length ? Date.parse(existing[0].createdAt) : 0
      const entry: WorldSave = { id: randomUUID(), name: name.trim(), user, kind, ...time,
        createdAt: new Date(Math.max(Date.now(), mostRecent + 1)).toISOString(),
        bytes: bytes(files) }
      publish(this.root, entry.id, files, { schemaVersion, kernelVersion: KERNEL_VERSION, mapHash: this.mapHash, entry })
      if (kind !== 'manual' && backups.length >= safetyLimit) {
        const expired = backups.reverse().filter(b => b.id !== keepId).slice(0, backups.length + 1 - safetyLimit)
        for (const backup of expired) this.remove(backup.id)
      }
      return entry
    })
  }

  private open(id: string) {
    const folder = this.folder(id), manifest = header(folder)
    check(manifest.schemaVersion === schemaVersion, '存档格式与当前内核不兼容。')
    check(manifest.mapHash === this.mapHash, '存档与当前校园地图不匹配。')
    const entry = summary(manifest, id)
    const files = contents(folder, manifest)
    check(entry.bytes === bytes(files))
    const { day, tickInDay } = normalizeWorld(files, this.mapHash)
    check(day === entry.day && tickInDay === entry.tickInDay)
    return { files, entry }
  }

  verify(id: string) { return safe(() => this.open(id).entry) }

  /** The caller serializes this operation with simulation writes. The journal
   * remains valid and can be reapplied until every destination file is durable. */
  restore(id: string) {
    safe(() => {
      const { files } = this.open(id)
      check(!directory(join(this.root, journal)), '上一次恢复尚未完成，请重启服务后再试。')
      publish(this.root, journal, collect(this.dir))
      try { apply(this.dir, files) }
      catch (error) {
        WorldSaves.recover(this.dir)
        throw error
      }
      discard(this.root, journal)
    })
  }

  remove(id: string) {
    safe(() => {
      check(directory(this.folder(id)), '找不到这份存档，请刷新后重试。')
      discard(this.root, id)
    })
  }
}
