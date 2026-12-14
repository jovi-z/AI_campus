import {
  createTownMap, studentPortrait, type CameraPreset, type MapDocument, type ResidentEntry,
} from './renderer'
import type { CampusWeather } from './shared/protocol'
import { districtNames, type DistrictId } from './renderer/cityLayout'
import { weekday, type CampusActivity } from './shared/activities'
import { needReminder } from './shared/studentNeeds'
import { LocalCampusBridge, type CampusBridge, type CampusWorldFrame, type StudentFrame } from './campusBridge'
import type { CampusTopology } from './campusRoutes'
import { campusEndpoint, WebSocketCampusBridge } from './wsCampusBridge'
import { ReplayCampusBridge } from './replayCampusBridge'
import { BASE_MS_PER_TICK, KERNEL_VERSION, SLOT_MINUTES, type SocialAppointmentSummary, type StudentKernelSnapshot, type WorldMeta } from './shared/simContracts'
import { campusEventRegistry } from './events'
import { element, errorText, feedback } from './handbook/controls'
import { studentHandbook } from './handbook/student'
import { activityHandbook } from './handbook/activities'
import { timetableEntry } from './handbook/timetable'
import { recordingHandbook } from './handbook/replay'
import { pauseControls } from './handbook/autoPause'
import { teamHandbook } from './handbook/team'
import './sandbox.css'

async function loadJson<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error(url + ' (' + response.status + ')')
  return response.json() as Promise<T>
}

const timeText = (minutes: number) =>
  [Math.floor(minutes / 60), minutes % 60].map(value => String(value).padStart(2, '0')).join(':')

function asResident(student: StudentFrame): ResidentEntry {
  return { locale: student.locale, member: {
    id: student.id, name: student.name, appearance: { look: student.look },
    at: student.position, seatPropId: student.seatPropId ?? null, verb: student.verb ?? student.status, route: student.route,
    faceToward: student.faceToward,
    thought: student.thought && {
      sim_minutes: student.thought.sequence, text: student.thought.text, line: student.thought.text,
    },
  } }
}

function timelineEntry(clock: string, description: string) {
  const li = document.createElement('li')
  const time = document.createElement('span')
  time.className = 'timestamp'
  time.textContent = clock
  const text = document.createElement('span')
  text.textContent = description
  li.append(time, text)
  return li
}

const appointmentStatus: Record<SocialAppointmentSummary['status'], string> = {
  proposed: '待答复', accepted: '已约好', active: '进行中', completed: '已完成', missed: '错过了', cancelled: '已取消',
}

function renderInspector(meta: WorldMeta | undefined, student: StudentKernelSnapshot | undefined,
    locales: Map<string, string>, peers: readonly StudentKernelSnapshot[], replay: boolean, readOnly: boolean) {
  const badge = element('connection-mode')
  badge.textContent = replay ? '只读回放' : meta?.recording?.active ? `${meta.recording.temporary ? '暂存' : '录制'} ${meta.recording.frameCount} 帧`
    : meta ? '内核在线' : '离线演示'
  badge.title = meta ? `每帧 ${meta.slotMinutes} 分钟 · 内核 ${meta.kernelVersion ?? '版本未记录'}` : '当前使用离线演示，启动校园内核后刷新页面即可连接'
  const warning = element('kernel-version-warning')
  warning.hidden = !meta || replay || meta.kernelVersion === KERNEL_VERSION
  if (!warning.hidden) warning.textContent = `内核（${meta?.kernelVersion ?? '旧版'}）和页面（${KERNEL_VERSION}）版本不一致，请重启校园内核并刷新页面。`
  badge.classList.toggle('online', !!meta)
  element('local-clock').hidden = !!meta
  element('time-adjust').hidden = !!meta
  element('playback-actions').hidden = !meta || replay || readOnly
  element('interrupt').hidden = element('encounter').hidden = !meta || !student || replay || readOnly
  element('kernel-playback').hidden = !meta
  element('kernel-inspector').hidden = !meta || !student
  if (!meta) return
  const clock = (tick: number) => timeText(tick * meta.slotMinutes)
  element('kernel-day').textContent = `第 ${meta.day} 天 · ${weekday(meta.day)}`
  element('kernel-clock').textContent = clock(meta.tickInDay)
  const planning = meta.barrierStatus === 'planning'
  element('kernel-tick').textContent = planning ? '思考中…' : `${meta.tickInDay} / ${meta.ticksPerDay} 帧`
  const play = element<HTMLButtonElement>('play-pause')
  play.textContent = meta.running ? '⏸ 暂停' : '▶ 播放'
  play.disabled = replay || (planning && !meta.running)
  element<HTMLButtonElement>('step-once').disabled = replay || planning || meta.running
  element<HTMLSelectElement>('kernel-speed').value = String(BASE_MS_PER_TICK / meta.msPerTick)
  if (!student) return
  element<HTMLButtonElement>('interrupt').disabled = replay || planning
  const encounter = element<HTMLButtonElement>('encounter')
  encounter.disabled = replay || planning || encounter.getAttribute('aria-busy') === 'true'
  const peerName = (id: string) => peers.find(peer => peer.id === id)?.name ?? id
  const appointments = (meta.appointments ?? []).filter(a => a.day >= meta.day && a.participantIds.includes(student.id))
    .sort((a, b) => a.day - b.day || a.startTick - b.startTick)
  element('today-appointments').hidden = !appointments.length
  element('appointment-list').replaceChildren(...appointments.map(a => {
    const item = document.createElement('li')
    const withWhom = a.participantIds.filter(id => id !== student.id).map(peerName).join('、')
    const when = a.day === meta.day ? '今天' : a.day === meta.day + 1 ? '明天' : `第 ${a.day} 天 · ${weekday(a.day)}`
    item.textContent = `${when} ${clock(a.startTick)} · ${a.title} · ${withWhom}（${appointmentStatus[a.status]}）`
    return item
  }))
  for (const stat of ['energy', 'hunger'] as const) {
    element<HTMLMeterElement>(stat).value = student[stat]
    element(stat + '-value').textContent = String(Math.round(student[stat]))
  }
  const current = student.schedule[student.activeStepIndex]
  const active = current && current.startTick <= meta.tickInDay && current.endTick > meta.tickInDay ? current : undefined
  const reminder = needReminder(student, active?.eventId)
  const notice = element('needs-reminder')
  if (notice.textContent !== reminder) notice.textContent = reminder
  notice.hidden = !reminder
  const start = student.schedule.findIndex(step => step.endTick > meta.tickInDay)
  element('step-progress').textContent = active ? `${meta.tickInDay - active.startTick}/${active.slots} 帧` : ''
  const visibleSteps = replay ? student.schedule : start < 0 ? [] : student.schedule.slice(start, start + 4)
  const steps = visibleSteps.map(step => {
    const walking = step.eventId === 'move_to' || step.eventId === 'resume_move'
    const place = walking ? String(step.args.target_locale) : step.locale
    const verb = step.eventId === 'resume_move' ? '继续前往' : campusEventRegistry.get(step.eventId)?.visual.verb ?? step.eventId
    const activity = step.eventId === 'join_activity'
      ? student.knownFacts?.find(f => f.kind === 'activity' && f.id === step.args.activity_id) : undefined
    const scheduled = timetableEntry(meta, student, step)
    const description = step.eventId === 'attend_class' && scheduled ? scheduled :
      `${scheduled ?? activity?.title ?? verb} · ${locales.get(place) ?? place}`
    const li = timelineEntry(`${clock(step.startTick)}–${clock(step.endTick)}`, description)
    li.title = `${step.slots * meta.slotMinutes} 分钟 · ${step.slots} 个时间片`
    if (typeof step.args.appointment_id === 'string') {
      const appointment = appointments.find(a => a.id === step.args.appointment_id)
      const partner = typeof step.args.partner_id === 'string' ? peerName(step.args.partner_id) : ''
      const caption = document.createElement('strong')
      caption.className = 'appointment-badge'
      caption.textContent = '约定'
      li.lastElementChild!.replaceChildren(caption, ' ' + [scheduled ?? appointment?.title ?? step.note ?? verb, partner].filter(Boolean).join(' · '))
    }
    if (step === active) li.setAttribute('aria-current', 'step')
    return li
  })
  element('schedule').replaceChildren(...steps)
  if (!steps.length) {
    const hint = document.createElement('li')
    hint.className = 'handbook-empty'
    hint.textContent = planning ? '正在安排接下来的日程…' : '暂无待办日程'
    element('schedule').append(hint)
  }
  const history = (replay ? [...student.actionHistory] : student.actionHistory.slice(-4)).reverse().map(entry => {
    const day = entry.day === meta.day ? '' : `第${entry.day}天 `
    return timelineEntry(day + clock(entry.tick), entry.text)
  })
  element('history').replaceChildren(...history)
  element('history-empty').hidden = history.length > 0
}

function connectViewer(
  map: ReturnType<typeof createTownMap>,
  bridge: CampusBridge,
  topology: CampusTopology,
  endpoint: ReturnType<typeof campusEndpoint>,
) {
  const studentList = element('students')
  const guide = element('guide')
  const tracking = element<HTMLButtonElement>('follow')
  const toggle = element<HTMLButtonElement>('guide-toggle')
  const guideBody = element('guide-body')
  const destination = element<HTMLSelectElement>('destination')
  const time = element<HTMLInputElement>('time')
  const move = element<HTMLButtonElement>('move')
  const speak = element<HTMLButtonElement>('speak')
  const notice = element('notice')
  const compact = window.matchMedia('(max-width: 720px)')
  const districtPicker = element('district-picker'), cityView = element('city-view')
  const shortcuts = districtPicker.querySelectorAll<HTMLButtonElement>('[data-district]')
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  const locales = new Map(topology.locales.map(locale => [locale.id, locale.name]))
  const weatherButtons = document.querySelectorAll<HTMLButtonElement>('[data-weather]')
  let selected = ''
  let frame: CampusWorldFrame | undefined
  let profileKey = ''
  let followed: string | null = null
  let lastDetails = ''
  let meta: WorldMeta | undefined
  let kernelStudents: readonly StudentKernelSnapshot[] = []
  let live = bridge
  let liveGuideExpanded = true

  const team = bridge instanceof WebSocketCampusBridge ? bridge.team : undefined
  const updateTeam = team && teamHandbook(listeners.signal, team.user)
  function teamStatus(problem?: string) {
    if (!team) return
    const bar = element('team-session')
    bar.hidden = false
    bar.classList.toggle('interrupted', !!problem)
    element('guide-title').textContent = problem ? '连接中断' : '校园手册'
    element('team-account').textContent = problem ? '已断开' : team.user
    element('team-mode').textContent = problem || '共享校园 · 小组协作 ↗'
    updateTeam?.(live, bridge instanceof ReplayCampusBridge)
  }
  teamStatus()
  const updateHandbook = studentHandbook(listeners.signal, locales)
  const updatePause = pauseControls(listeners.signal)
  function focusActivity(activity: CampusActivity) {
    showDistricts(false)
    if (compact.matches) {
      setExpanded(false)
      toggle.focus({ preventScroll: true })
    }
    follow(null)
    map.focusActivity(activity)
  }
  const updateActivities = activityHandbook(listeners.signal, locales, focusActivity)
  const updateRecordings = recordingHandbook(listeners.signal, {
    focusActivity,
    enter(recording) {
      if (!(live instanceof WebSocketCampusBridge) || !live.connected) return
      const replay = new ReplayCampusBridge(recording, topology)
      liveGuideExpanded = !guideBody.hidden
      if (!team) live.dispatchKernel({ type: 'pause' })
      bindSource(replay)
      setExpanded(true)
      element('exit-replay').focus()
    },
    exit() {
      if (!(bridge instanceof ReplayCampusBridge)) return
      const replay = bridge
      bindSource(live)
      replay.dispose()
      setExpanded(liveGuideExpanded)
      const focusTarget = liveGuideExpanded && live instanceof WebSocketCampusBridge ? element('open-recordings') : toggle
      focusTarget.focus()
    },
    select,
  }, endpoint.shared)

  function showInspector() {
    const replay = bridge instanceof ReplayCampusBridge ? bridge : undefined
    const remote = bridge instanceof WebSocketCampusBridge && bridge.connected && meta ? bridge : undefined
    const disconnected = !!team && !remote && !replay
    element('command-bar').hidden = disconnected
    for (const button of weatherButtons) button.disabled = !!replay || disconnected
    updateRecordings(remote, replay, meta)
    updateTeam?.(live, !!replay)
    updatePause(remote, meta)
    updateHandbook(replay ?? remote, meta, selected, kernelStudents)
    updateActivities(frame?.activities, meta)
    renderInspector(meta, kernelStudents.find(s => s.id === selected), locales, kernelStudents, !!replay, disconnected)
    if (disconnected) {
      const badge = element('connection-mode')
      badge.classList.remove('online')
      badge.textContent = '未同步'
      badge.title = '当前画面停留在上次连接时的状态'
    }
  }

  for (const locale of topology.locales) destination.add(new Option(locale.name, locale.id))
  destination.value = 'outdoor_plaza_01'

  function applyInsets() {
    const rect = guide.getBoundingClientRect()
    const expanded = !guideBody.hidden
    const dock = element('replay-dock')
    let bottom = dock.hidden ? 55 : window.innerHeight - dock.getBoundingClientRect().top + 10
    let top = compact.matches ? 60 : 26
    if (!districtPicker.hidden) {
      const tray = districtPicker.getBoundingClientRect()
      if (compact.matches || !dock.hidden) top = tray.bottom + 10
      else bottom = window.innerHeight - tray.top + 10
      if (compact.matches && !expanded) bottom = window.innerHeight - rect.top + 8
    }
    map.setViewInsets({
      left: 12, top,
      right: !compact.matches && expanded ? window.innerWidth - rect.left + 12 : 12,
      bottom: compact.matches && expanded ? Math.max(bottom, window.innerHeight - rect.top + 10) : bottom,
    })
  }

  function setExpanded(on: boolean) {
    if (compact.matches && on) showDistricts(false)
    guideBody.hidden = !on
    toggle.setAttribute('aria-expanded', String(on))
    toggle.title = on ? '收起校园手册' : '展开校园手册'
    toggle.setAttribute('aria-label', toggle.title)
    guide.classList.toggle('collapsed', !on)
    applyInsets()
  }

  function showFollow(id: string | null) {
    followed = id
    tracking.setAttribute('aria-pressed', String(!!id))
    tracking.querySelector('span')!.textContent = id ? '取消跟随' : '跟随视角'
  }

  function follow(id: string | null) {
    if (id) showDistricts(false)
    showFollow(id)
    if (id) map.setSelected(id)
    map.watch(id, () => showFollow(null))
  }
  tracking.addEventListener('click', () => follow(followed === selected ? null : selected), options)

  function select(id: string) {
    if (!frame?.students.some(student => student.id === id)) return
    if (selected !== id) {
      element('guide-content').scrollTop = 0
      for (const panel of guide.querySelectorAll('[role="tabpanel"]')) panel.scrollTop = 0
    }
    selected = id
    follow(id)
    showDetails()
    showInspector()
  }

  function showDetails() {
    const student = frame?.students.find(member => member.id === selected)
    const key = JSON.stringify([selected, student?.locale, student?.status, student?.destination, destination.value, !!meta])
    if (key === lastDetails) return
    lastDetails = key
    for (const button of studentList.querySelectorAll<HTMLButtonElement>('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.student === selected))
    }
    element('selected-name').textContent = student?.name ?? '学生动态'
    tracking.disabled = !student
    element('selected-major').textContent = student?.major ?? ''
    element('student-status').textContent = student?.status ?? ''
    let place = student ? (locales.get(student.locale) ?? '校园步道') : '暂无在校学生'
    if (student?.destination) place += ' → ' + locales.get(student.destination)
    element('current-locale').textContent = place
    const target = destination.value
    const minutes = student && topology.minutes[student.locale]?.[target]
    const slots = student && topology.slots_10min[student.locale]?.[target]
    const duration = meta && slots !== undefined ? slots * meta.slotMinutes : Math.round(minutes ?? 0)
    const travelTime = element('travel-time')
    travelTime.textContent = student?.destination ? (student.destination === target ? '前往中' : '步行中')
      : student && student.locale === target ? '已在此处' : duration ? `约 ${duration} 分钟` : ''
    travelTime.title = meta && !student?.destination && minutes && slots
      ? `预计步行 ${minutes.toFixed(1)} 分钟，日程四舍五入后至少占 1 帧，本次 ${slots} 帧（${duration} 分钟）` : ''
    move.disabled = bridge instanceof ReplayCampusBridge || !student || (student.destination ?? student.locale) === destination.value
    speak.disabled = bridge instanceof ReplayCampusBridge || !student
  }

  function showProfiles(students: readonly StudentFrame[]) {
    const key = JSON.stringify(students.map(s => [s.id, s.name, s.major, s.gender, s.look]))
    if (key === profileKey) return
    profileKey = key
    const buttons = students.map(student => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'student'
      button.dataset.student = student.id
      button.title = [student.name, student.gender, student.major, locales.get(student.dorm)].join(' · ')
      const icon = document.createElement('span')
      icon.className = 'portrait'
      icon.style.setProperty('--shirt', student.look.top)
      const image = document.createElement('img')
      image.alt = ''
      image.src = studentPortrait(student.look)
      icon.append(image)
      const label = document.createElement('span')
      label.className = 'profile-label'
      const name = document.createElement('strong')
      name.textContent = student.name
      label.append(name)
      button.append(icon, label)
      return button
    })
    studentList.replaceChildren(...buttons)
    element('student-count').textContent = students.length + ' 人'
    if (!students.some(s => s.id === selected)) {
      selected = students[0]?.id ?? ''
      map.setSelected(selected || null)
      showInspector()
    }
    lastDetails = ''
  }

  function drawFrame(next: CampusWorldFrame) {
    if (frame && next.tick <= frame.tick) return
    if (frame?.minutes !== next.minutes || frame.weather !== next.weather) {
      map.setScenery(next.minutes, next.weather)
      const clock = timeText(next.minutes)
      element<HTMLOutputElement>('clock').value = clock
      const hour = next.minutes / 60
      const night = hour < 6 || hour >= 19
      guide.classList.toggle('night', night)
      element('mini-clock').textContent = clock
      element('local-period').textContent = night ? '夜晚' : hour < 9 ? '清晨' : hour < 12 ? '上午' : hour < 14 ? '中午' : hour < 17 ? '下午' : '傍晚'
      time.value = String(next.minutes)
      time.setAttribute('aria-valuetext', clock)
      time.style.setProperty('--progress', (next.minutes / 14.4) + '%')
      for (const button of weatherButtons) {
        button.setAttribute('aria-pressed', String(button.dataset.weather === next.weather))
      }
    }
    const first = !frame
    frame = next
    map.setActivities(next.activities)
    updateActivities(next.activities, meta)
    map.update(next.students.map(asResident), first || next.snap)
    if (!(bridge instanceof ReplayCampusBridge) || first) showProfiles(next.students)
    showDetails()
  }

  let unsubscribe: (() => void) | undefined
  function bindSource(source: CampusBridge) {
    unsubscribe?.()
    bridge = source
    lastDetails = ''
    frame = undefined
    meta = undefined
    kernelStudents = []
    destination.disabled = source instanceof ReplayCampusBridge
    showInspector()
    const offFrames = source.subscribe(drawFrame)
    const offMeta = source.subscribeMeta?.((next, students) => {
      meta = next
      kernelStudents = students
      if (source instanceof ReplayCampusBridge) showProfiles(students)
      showDetails()
      showInspector()
    })
    showDetails()
    unsubscribe = () => {
      offFrames()
      offMeta?.()
    }
  }
  bindSource(bridge)
  const message = element('kernel-message')
  function watchConnection(remote: WebSocketCampusBridge) {
    remote.onCommandError = text => {
      message.textContent = text
      message.hidden = false
    }
    remote.onDisconnect = async () => {
      if (listeners.signal.aborted || live !== remote) return
      remote.dispose()
      // A shared campus must never silently turn into a separate local simulation.
      const fallback = team ? remote : new LocalCampusBridge(topology)
      live = fallback
      if (bridge === remote) bindSource(fallback)
      message.hidden = true
      if (team) teamStatus('正在重连共享校园…')
      else notice.textContent = '内核连接中断，暂时显示离线演示，正在重连…'
      for (const wait of [500, 1000, 2000, 4000, 8000, 12000]) {
        await new Promise(resolve => window.setTimeout(resolve, wait))
        if (listeners.signal.aborted || live !== fallback) return
        const next = await WebSocketCampusBridge.connect(endpoint).catch(() => undefined)
        if (!next) continue
        if (listeners.signal.aborted || live !== fallback || !next.connected) {
          next.dispose()
          return
        }
        if (team && next.team?.user !== team.user) {
          next.dispose()
          location.reload()
          return
        }
        live = next
        watchConnection(next)
        // Keep a read-only replay at the viewer's chosen frame.
        if (bridge === fallback) bindSource(next)
        fallback.dispose()
        teamStatus()
        notice.textContent = '已重新连接校园内核。'
        return
      }
      if (team) teamStatus('无法连接共享校园，请刷新重试')
      else notice.textContent = '暂时无法连接内核，已切换到离线演示。内核启动后刷新页面即可连接。'
    }
  }
  if (bridge instanceof WebSocketCampusBridge) watchConnection(bridge)
  element('play-pause').addEventListener('click', () =>
    bridge.dispatchKernel?.({ type: meta?.running ? 'pause' : 'play' }), options)
  element('step-once').addEventListener('click', () => bridge.dispatchKernel?.({ type: 'step_once' }), options)
  const speed = element<HTMLSelectElement>('kernel-speed')
  speed.addEventListener('change', () =>
    bridge.dispatchKernel?.({ type: 'set_speed', speed: Number(speed.value) as 1 | 2 | 5 }), options)
  element('interrupt').addEventListener('click', () => {
    if (!selected) return
    message.hidden = true
    if (followed !== selected) follow(selected)
    bridge.dispatchKernel?.({ type: 'interrupt_agent', agentId: selected, reason: '手册测试打断' })
  }, options)
  const encounter = element<HTMLButtonElement>('encounter')
  encounter.addEventListener('click', async () => {
    if (!(bridge instanceof WebSocketCampusBridge) || !selected) return
    const remote = bridge
    const initiatorId = selected
    encounter.setAttribute('aria-busy', 'true')
    encounter.disabled = true
    feedback('正在寻找附近的同学…')
    try {
      const result = await remote.request<{ message: string; initiatorId?: string; status: string }>(
        '/api/social/encounter', 'POST', { initiatorId }, listeners.signal)
      if (remote !== bridge || selected !== initiatorId) return
      if (result.status === 'started' && result.initiatorId === initiatorId) select(initiatorId)
      const paused = result.status === 'started' && !meta?.running
      feedback(result.message + (paused ? ' 点击播放或单步继续对话。' : ''))
    } catch (error) {
      if (remote === bridge && !listeners.signal.aborted) feedback(errorText(error))
    } finally {
      encounter.removeAttribute('aria-busy')
      encounter.disabled = bridge instanceof ReplayCampusBridge || meta?.barrierStatus === 'planning'
    }
  }, options)
  toggle.addEventListener('click', () => setExpanded(guideBody.hidden), options)
  compact.addEventListener('change', () => setExpanded(!compact.matches), options)
  setExpanded(!compact.matches)
  const resize = new ResizeObserver(applyInsets)
  resize.observe(guide)
  resize.observe(element('replay-dock'))
  window.addEventListener('resize', applyInsets, options)
  studentList.addEventListener('click', event => {
    const id = (event.target as Element).closest<HTMLButtonElement>('[data-student]')?.dataset.student
    if (id) select(id)
  }, options)
  map.onVillagerClick = select
  time.addEventListener('input', () => bridge.dispatch({ type: 'time', minutes: time.valueAsNumber }), options)
  for (const button of weatherButtons) {
    button.addEventListener('click', () =>
      bridge.dispatch({ type: 'weather', weather: button.dataset.weather as CampusWeather }), options)
  }
  function showDistricts(open: boolean) {
    if (!open && districtPicker.hidden) return
    districtPicker.hidden = !open
    cityView.setAttribute('aria-expanded', String(open))
    for (const shortcut of shortcuts) shortcut.setAttribute('aria-pressed', 'false')
    if (open && compact.matches) setExpanded(false)
    else applyInsets()
  }
  for (const shortcut of shortcuts) {
    const id = shortcut.dataset.district as DistrictId
    shortcut.append(districtNames[id])
    shortcut.addEventListener('click', () => {
      for (const item of shortcuts) item.setAttribute('aria-pressed', String(shortcut === item))
      follow(null)
      applyInsets()
      map.focusDistrict(id)
      notice.textContent = '正在浏览' + districtNames[id] + '，' + shortcut.title
    }, options)
  }
  window.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || districtPicker.hidden || document.querySelector('dialog[open]')) return
    showDistricts(false)
    cityView.focus()
  }, options)
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-camera]')) {
    button.addEventListener('click', () => {
      follow(null)
      showDistricts(button === cityView && (districtPicker.hidden || !!districtPicker.querySelector('[aria-pressed=true]')))
      map.cameraPreset(button.dataset.camera as CameraPreset)
    }, options)
  }
  destination.addEventListener('change', showDetails, options)
  move.addEventListener('click', () => {
    if (!selected) return
    message.hidden = true
    if (followed !== selected) follow(selected)
    bridge.dispatch({ type: 'move', student: selected, destination: destination.value })
    notice.textContent = '请求前往' + locales.get(destination.value)
  }, options)
  speak.addEventListener('click', () => {
    if (!selected) return
    if (followed !== selected) follow(selected)
    bridge.dispatch({ type: 'speak', student: selected })
  }, options)

  map.cameraPreset(compact.matches ? 'street' : 'center')
  return () => {
    listeners.abort()
    resize.disconnect()
    unsubscribe?.()
    bridge.dispose()
    if (bridge !== live) live.dispose()
    map.dispose()
  }
}

async function start() {
  const endpoint = campusEndpoint(new URL(location.href))
  if (import.meta.env.DEV && !endpoint.shared) {
    const studioLink = document.createElement('a')
    studioLink.href = '/event-studio.html'
    studioLink.textContent = '事件工坊 · DEV'
    studioLink.className = 'studio-link'
    document.querySelector('.campus-title')?.append(studioLink)
  }
  const [doc, topology] = await Promise.all([
    loadJson<MapDocument>('/campus_map.json'), loadJson<CampusTopology>('/campus_topology.json'),
  ])
  if (doc.id !== topology.map_id || doc.content_hash !== topology.map_hash) {
    throw new Error('地图与步行路线版本不匹配，请重新生成校园地图。')
  }
  const map = createTownMap(doc, element('map'))
  const connection = WebSocketCampusBridge.connect(endpoint).catch(error => {
    if (endpoint.shared) throw error
    return undefined
  })
  try {
    const [remote] = await Promise.all([connection, map.ready])
    if (endpoint.shared && !remote?.connected) throw new Error('共享校园连接中断，请重新载入。')
    const bridge = remote?.connected ? remote : new LocalCampusBridge(topology)
    element('step-once').textContent = `单步 +${SLOT_MINUTES}分`
    const stop = connectViewer(map, bridge, topology, endpoint)
    window.addEventListener('pagehide', event => { if (!event.persisted) stop() })
    import.meta.hot?.dispose(stop)
  } catch (error) {
    const remote = await connection.catch(() => undefined)
    remote?.dispose()
    map.dispose()
    throw error
  }
  element('loading').hidden = true
}

void start().catch((error: unknown) => {
  const loading = element('loading')
  const message = document.createElement('span')
  message.textContent = '校园载入失败。' + (error instanceof Error ? error.message : String(error))
  const retry = document.createElement('button')
  retry.textContent = '重新载入'
  retry.onclick = () => location.reload()
  loading.replaceChildren(message, retry)
  console.error(error)
})
