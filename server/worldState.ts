import { coursesForDay, type CampusCourse } from '../src/shared/timetable'
import { hobbyActions, hobbyByDorm } from '../src/shared/hobbies'
import type { CampusTopology } from '../src/campusRoutes'
import type { StudentFrame } from '../src/shared/protocol'
import type { ScheduleStep, StudentKernelSnapshot } from '../src/shared/simContracts'
import { defaultPersonas, type StudentPersona } from '../src/shared/students'
import type { MemoryStore } from './memoryStore'
import { chooseBook, library, libraryCatalogue, requestedBook, wantsShelfBook } from './library'
import { chooseMeal, mealAt, mealEvent, menuCycle } from './meals'
import { DEFAULT_STATE_DIR, readState, writeState } from './stateFiles'

const classroom = 'indoor_teaching_building'
const plazaBoard = 'plaza_bulletin_board'
const lectureBoard = 'lecture_bulletin'
type BoardId = typeof plazaBoard | typeof lectureBoard
export type { CampusCourse } from '../src/shared/timetable'
export type CampusTimetable = CampusCourse[]
export interface BulletinPost {
  id: string
  boardId: BoardId
  title: string
  content: string
  authorName: string
  day: number
  tick: number
}

export interface PublicWorldState {
  timetable: CampusTimetable
  bulletinBoards: Record<BoardId, BulletinPost[]>
  dailyMenu: { breakfast: string[]; lunch: string[]; dinner: string[] }
  libraryBooks: string[]
}

export { mealAt } from './meals'

export function isCurrentDish(factId: string | undefined, day: number, tick: number) {
  return factId?.startsWith(`dish:${day}:${mealAt(tick)}:`)
}

const requestText = (value: unknown) => typeof value === 'string' ? value.trim() : ''

/** Stable replay reference. The private daily archive key can differ between runs. */
export function activitySource(day: number, studentId: string, eventId: string, tick: number) {
  return [day, studentId, eventId, tick].join('/')
}

/** Weekly event posters now come from the calendar. Keep student posts and
 * the original food notice ID when opening a world from an earlier version. */
function seededBoards(saved?: PublicWorldState['bulletinBoards']): PublicWorldState['bulletinBoards'] {
  const posts = (board: BoardId) => (saved?.[board] ?? []).filter(p =>
    !p.id.startsWith(board + '/initial/') && !p.id.startsWith('notice-'))
  return {
    [plazaBoard]: [{ id: plazaBoard + '/initial/2', boardId: plazaBoard, title: '食堂上新', authorName: '食堂二号窗口',
      content: '午餐二号窗口轮换供应椒盐南瓜，小份也可以单点，以当天菜单为准。', day: 1, tick: 0 }, ...posts(plazaBoard)],
    [lectureBoard]: posts(lectureBoard),
  }
}

interface Attendance {
  attended: number
  observed: number
  firstTick?: number
  lastTick?: number
}

interface SavedWorld extends PublicWorldState {
  day: number
  attendance?: Record<string, Attendance>
}

export class WorldStateStore {
  private world: PublicWorldState
  private day: number
  private readonly attendance = new Map<string, Attendance>()

  constructor(topology: CampusTopology, private readonly stateDir: string | null = DEFAULT_STATE_DIR,
      private readonly roster: () => readonly StudentPersona[] = () => defaultPersonas) {
    const saved = readState<SavedWorld>(stateDir, 'world.json')
    this.day = saved?.day ?? 1
    for (const [key, value] of Object.entries(saved?.attendance ?? {})) this.attendance.set(key, value)
    const display = topology.locales.find(l => l.id === library)?.props.filter(p => p.definition.startsWith('core:book-')).map(p => p.name)
    this.world = {
      timetable: coursesForDay(this.day, roster()), libraryBooks: libraryCatalogue(display ?? []),
      bulletinBoards: seededBoards(saved?.bulletinBoards), dailyMenu: menuCycle[(this.day - 1) % menuCycle.length],
    }
    this.persist()
  }

  private persist() { writeState(this.stateDir, 'world.json', { day: this.day, ...this.world, attendance: Object.fromEntries(this.attendance) }) }

  reset() {
    this.day = 1
    this.world.timetable = coursesForDay(1, this.roster())
    this.world.bulletinBoards = seededBoards()
    this.world.dailyMenu = menuCycle[0]
    this.attendance.clear()
    this.persist()
  }

  private setDay(day: number) {
    if (this.day === day) return
    this.day = day
    this.world.timetable = coursesForDay(day, this.roster())
    this.world.dailyMenu = menuCycle[(day - 1) % menuCycle.length]
    this.attendance.clear()
    this.persist()
  }

  refreshTimetable() {
    this.world.timetable = coursesForDay(this.day, this.roster())
    this.persist()
  }

  snapshot(day = this.day): PublicWorldState {
    this.setDay(day)
    return structuredClone(this.world)
  }

  /** Account for the actual occupied slot, including a class interrupted before onFinish. */
  observeSlot(student: Pick<StudentFrame, 'id' | 'locale'>, step: ScheduleStep, day: number, endTick: number, memory: MemoryStore) {
    this.setDay(day)
    const tick = endTick - 1
    for (const course of this.world.timetable) {
      if (!course.targetStudentIds.includes(student.id) || tick < course.startTick || tick >= course.endTick) continue
      const key = [memory.dayId(student.id, day), student.id, course.id].join('/')
      const presence = this.attendance.get(key) ?? { attended: 0, observed: 0 }
      if (presence.lastTick !== undefined && tick <= presence.lastTick) continue
      presence.lastTick = tick
      presence.observed++
      if (step.eventId === 'attend_class' && step.locale === course.locale) {
        presence.attended++
        presence.firstTick ??= tick
      }
      this.attendance.set(key, presence)
      if (endTick !== course.endTick) {
        this.persist()
        continue
      }
      const status = !presence.attended ? 'skipped' : presence.attended === course.endTick - course.startTick ? 'attended'
        : presence.firstTick! > course.startTick ? 'late' : 'partial'
      const label = { skipped: '未出席', attended: '全程出席', late: '晚到', partial: '部分出席' }[status]
      const actual = !presence.attended ? step.note ?? step.args.reason : undefined
      memory.recordEnvironment(student.id, { day, tick: endTick, locale: student.locale, eventId: 'class_attendance',
        summary: `${course.courseName}${presence.attended ? '（' + course.topic + '）' : ''}：${label}${actual ? '，当时在' + actual : ''}。`,
        details: { courseId: course.id, courseName: course.courseName, ...(presence.attended && { topic: course.topic }), status, ...presence,
          actualEventId: step.eventId, ...(actual ? { actualActivity: actual } : {}) } }, key + '/attendance')
      this.attendance.delete(key)
      this.persist()
    }
  }

  /** Pin the chosen title on this specific active step so a restart or later
   * change in the student's interests cannot change what they were reading. */
  openBook(student: StudentKernelSnapshot, step: ScheduleStep, day: number) {
    if (student.locale !== library || step.locale !== library || !wantsShelfBook(step)) return
    const choice = chooseBook(this.world.libraryBooks, student, step, day)
    step.args.requested_book = requestedBook(step)
    if (choice) {
      delete step.args.search_miss
      step.args.book_title = choice.title
      if (choice.substituted) step.args.substituted = true
      else delete step.args.substituted
    } else {
      step.args.search_miss = true
      delete step.args.book_title
      delete step.args.substituted
    }
    return choice
  }

  private serving(studentId: string, step: ScheduleStep) {
    const meal = mealAt(step.startTick)
    const roster = this.roster()
    const index = roster.findIndex(p => p.id === studentId)
    const habits = roster[index]?.habits ?? ''
    return { meal, ...chooseMeal(this.world.dailyMenu[meal], step, habits, this.day + index) }
  }

  // Select on arrival. Only finishStep can turn the order into a meal memory.
  orderMeal(student: StudentKernelSnapshot, step: ScheduleStep, day: number) {
    if (!mealEvent(step.eventId) || step.locale !== 'indoor_dining_hall' || student.locale !== step.locale) return
    this.setDay(day)
    const order = this.serving(student.id, step)
    step.args.served_dish = order.dish
    if (order.requestedDish) step.args.requested_dish = order.requestedDish
    else delete step.args.requested_dish
    if (order.substituted) step.args.substituted = true
    else delete step.args.substituted
    return order
  }

  mealBubble(step: ScheduleStep) {
    const { served_dish: dish, substituted, requested_dish: request } = step.args
    if (substituted) return `这餐没有${request}，换成${dish}吧。`
    if (request && request !== dish) return `想吃${request}，就点${dish}吧。`
    return `这次就吃${dish}吧。`
  }

  finishStep(student: Pick<StudentFrame, 'id' | 'name'>, step: ScheduleStep, day: number, memory: MemoryStore,
      notices: BulletinPost[] = []) {
    if ('status' in step && step.status !== 'completed') return
    this.setDay(day)
    const { args, locale, endTick: tick, eventId } = step
    const boardId = locale === classroom ? lectureBoard : plazaBoard
    const eventKey = [memory.dayId(student.id, day), student.id, eventId, tick].join('/')
    const record = (summary: string, details: Record<string, unknown>) =>
      memory.recordEnvironment(student.id, { day, tick, locale, eventId, summary, details }, eventKey)
    switch (eventId) {
      case 'post_campus_bulletin': {
        const posts = this.world.bulletinBoards[boardId]
        const id = activitySource(day, student.id, eventId, tick)
        let post = posts.find(p => p.id === id || p.id === eventKey)
        if (!post) {
          post = { id, day, tick, boardId, title: String(args.title),
            content: String(args.content), authorName: student.name }
          posts.push(post)
          this.persist()
        }
        return record(`贴了《${post.title}》：${post.content}`, { post })
      }
      case 'read_bulletin_board': {
        const posts = [...this.world.bulletinBoards[boardId], ...notices]
        return record(posts.map(p => `《${p.title}》：${p.content}`).join('\n') || '公告栏现在是空的。', { boardId, posts })
      }
      case 'practice_hobby': {
        const hobby = hobbyByDorm[locale]
        if (hobby && args.hobby === hobby) return record('在寝室' + hobbyActions[hobby] + '，练习了' + step.slots * 10 + '分钟。', { hobby, slots: step.slots })
        return
      }
      case 'attend_class': {
        const courses = this.world.timetable.filter(c => c.locale === locale && c.targetStudentIds.includes(student.id) &&
          c.startTick < tick && c.endTick > step.startTick)
        return courses.length
          ? record(courses.map(c => `听${c.instructor}老师讲《${c.courseName}》，记下了“${c.topic}”。`).join(''), { courses })
          : record('到了教学楼，课表上这个时段没有课，在课桌旁整理了笔记。', { courses: [] })
      }
      case 'dine_together':
      case 'eat_at_canteen': {
        if (locale !== 'indoor_dining_hall' || step.endTick - step.startTick < 2) return
        const details = this.serving(student.id, step)
        const { dish, substituted } = details
        const served = substituted ? `没找到想吃的，改选了${dish}` : `吃了${dish}`
        if (eventId === 'eat_at_canteen') return record(`在食堂${served}。`, details)
        const { appointment_id: appointmentId, partner_id: peerId } = args
        if (typeof appointmentId !== 'string' || typeof peerId !== 'string') return
        const peer = memory.roster().find(p => p.id === peerId)?.name ?? '同学'
        // The social ledger closes this same appointment just after consumption.
        // Use its idempotency key so the factual serving and the meeting stay one memory.
        return memory.recordEnvironment(student.id, { day, tick, locale, eventId,
          summary: `和${peer}在食堂一起用餐，我${served}。`,
          details: { ...details, appointmentId, appointmentDay: day, participantIds: [student.id, peerId],
            ...(step.note && { plannedTitle: step.note }), status: 'completed' } },
          `${appointmentId}:completed:${student.id}`)
      }
      case 'study_in_library': {
        const slots = tick - step.startTick
        if (locale !== library || slots < 2) return
        const topic = requestText(args.topic)
        if (!wantsShelfBook(step) && !args.search_miss) {
          return record(`在图书馆自习了${slots * 10}分钟。`, { ...(topic && { topic }), slots })
        }
        const request = requestedBook(step)
        const intent = { ...(topic && { requestedTopic: topic }), ...(request && { requestedBook: request }) }
        const choice = chooseBook(this.world.libraryBooks, student, step, day)
        if (!choice) {
          return record('在图书馆查了目录，没有找到符合要求的馆藏。', { ...intent, searchMiss: true, slots })
        }
        const book = choice.title
        const substituted = choice.substituted || args.substituted === true
        return record(`在图书馆${substituted ? '没找到指定的书，改翻了' : '读了'}《${book}》${slots * 10}分钟。`,
          { ...intent, book, slots, ...(substituted && { substituted }) })
      }
      case 'drink_at_cafe': {
        const drink = typeof args.drink === 'string' ? args.drink : '热拿铁'
        const substituted = args.substituted === true
        return record(`在花房咖啡厅${substituted ? '没点到限定饮品，改点了' : '点了'}${drink}，坐了${step.slots * 10}分钟。`,
          { drink, ...(substituted && { substituted }) })
      }
      case 'jog_at_sports_field':
        return record(`沿操场跑道慢跑了${step.slots * 10}分钟。`, { minutes: step.slots * 10 })
    }
  }
}
