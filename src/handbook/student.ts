import type { PublicLlmConfig } from '../../server/llm/config'
import type { PersonalMemoryView, RecordedChatCue } from '../shared/recordingContracts'
import { ReplayCampusBridge } from '../replayCampusBridge'
import type { KnownFact, StudentKernelSnapshot, WorldMeta } from '../shared/simContracts'
import type { StudentPersona } from '../shared/students'
import { factSource } from '../shared/factSource'
import { experienceView } from '../shared/experience'
import { TIMETABLE_VERSION } from '../shared/timetable'
import type { WebSocketCampusBridge } from '../wsCampusBridge'
import { element, errorText, feedback, providerOptions, tickTime } from './controls'
import { decisionPanel } from './decisions'
import { activityTime } from './activities'
import { modelSettings } from './models'
import { hobbyPreview, parseHobbies, timetableHandbook } from './timetable'

const tabs = ['schedule', 'memory', 'persona', 'decisions'] as const
type Tab = typeof tabs[number]
const personaFields = ['personality', 'hobbies', 'habits', 'speakingStyle', 'bio', 'customNotes', 'initiative', 'receptivity', 'observation'] as const

function records(lines: { label: string; text: string; transcript?: { id: string; lines: string[] } }[],
    empty: string, openTranscripts?: Set<string | undefined>) {
  if (!lines.length) {
    const p = document.createElement('p')
    p.className = 'handbook-empty'
    p.textContent = empty
    return p
  }
  const ul = document.createElement('ul')
  ul.className = 'handbook-records'
  for (const row of lines) {
    const li = document.createElement('li')
    const small = document.createElement('small')
    small.textContent = row.label
    const p = document.createElement('p')
    p.textContent = row.text
    li.append(small, p)
    if (row.transcript?.lines.length) {
      const details = document.createElement('details')
      details.dataset.dialogue = row.transcript.id
      details.open = openTranscripts?.has(row.transcript.id) ?? false
      const summary = document.createElement('summary')
      summary.textContent = `查看原话（${row.transcript.lines.length}句）`
      const lines = document.createElement('ol')
      lines.className = 'dialogue-lines'
      for (const spoken of row.transcript.lines) {
        const line = document.createElement('li')
        line.textContent = spoken
        lines.append(line)
      }
      details.append(summary, lines)
      li.append(details)
    }
    ul.append(li)
  }
  return ul
}

function knownFacts(facts: KnownFact[], day: number, locales: Map<string, string>, names: Map<string, string>, open: boolean) {
  const kind = { bulletin: '公告', dish: '菜品', book: '图书', course: '课程', activity: '活动' }
  const section = document.createElement('details')
  section.id = 'known-facts'
  section.open = open
  const label = document.createElement('summary')
  const heard = facts.filter(f => f.status === 'heard').length
  label.textContent = `已知信息 · ${facts.length} 条` + (heard ? `（${heard} 条待核实）` : '')
  const list = [...facts].sort((a, b) => b.day - a.day || b.tick - a.tick)
  section.append(label, records(list.map(f => {
    const place = locales.get(f.locale) ?? f.locale
    const source = f.fromId ? `${names.get(f.fromId) ?? '同学'}转告` : ''
    const origin = [`第 ${f.sourceDay} 天`, place, source, f.hops ? `转述 ${f.hops} 次` : ''].filter(Boolean)
    const title = f.content.includes(f.title) ? f.content : [f.title, f.content].filter(Boolean).join(' · ')
    const type = f.kind === 'dish' && f.sourceDay < day ? '往日菜品' : kind[f.kind]
    const timing = f.activity && !/\d{1,2}:\d{2}/.test(title) ? activityTime(f.activity) : ''
    const attribution = f.kind === 'activity' ? [place, source, f.hops ? `转述 ${f.hops} 次` : ''].filter(Boolean).join(' · ')
      : '来源 · ' + origin.join(' · ')
    return { label: `${factSource(f)} · ${type} · 第 ${f.day} 天 ${tickTime(f.tick)}`,
      text: [title, timing, attribution].filter(Boolean).join('\n') }
  }), '还没有亲自了解或听说的消息。'))
  return section
}

/** A clue may only be a sound or a glimpse. Never fill in missing details from the observer's board. */
function personalPerceptions(student: StudentKernelSnapshot, locales: Map<string, string>, open: boolean) {
  const clues = student.perceptions ?? []
  const options = student.activityOptions ?? []
  const sense = { sight: '看到', sound: '听见', notice: '读到告示', experience: '亲身体验' }
  const section = document.createElement('details')
  section.id = 'perceptions'
  section.open = open
  const label = document.createElement('summary')
  const active = student.schedule[student.activeStepIndex]
  label.textContent = `环境感知 · ${clues.length} 条近期线索` + (options.length ? ` · ${options.length} 项活动` : '')
  section.append(label)
  if (options.length) {
    const intentions = records(options.map(option => {
      const place = locales.get(option.locale) ?? option.locale
      const inspect = option.action === 'inspect_activity'
      const underway = active?.eventId === option.action && active.locale === option.locale
      const status = inspect ? (underway ? '正在查看' : '想去了解') : (underway ? '正在参加' : '考虑参加')
      const fact = student.knownFacts?.find(f => f.id === option.id)
      const source = fact ? `\n第 ${fact.day} 天 ${tickTime(fact.tick)} ${fact.status === 'verified' ? '核实了消息' : '读到告示'}` : ''
      return {
        label: status + ' · 兴趣 ' + option.interest,
        text: inspect ? `去${place}看看具体情况` : `${place} · ${option.title}\n${activityTime(option)}${source}`,
      }
    }), '')
    intentions.classList.add('intentions')
    section.append(intentions)
  }
  const latest = [...clues].sort((a, b) => b.day - a.day || b.tick - a.tick)
  section.append(records(latest.map(p => ({
    label: `第 ${p.day} 天 ${tickTime(p.tick)} · ${locales.get(p.locale) ?? p.locale} · ${sense[p.sense]}`,
    text: `${p.text}\n兴趣 ${p.interest} · ${p.processed ? '已考虑' : '留待下次规划'}`,
  })), '最近四小时没有新的环境线索。'))
  return section
}

function renderMemories(memory: PersonalMemoryView, student: StudentKernelSnapshot, locales: Map<string, string>, peers: readonly StudentKernelSnapshot[],
    boards?: ReturnType<ReplayCampusBridge['getBulletinBoards']>, spoken?: RecordedChatCue[]) {
  const heading = (title: string) => {
    const h = document.createElement('h3')
    h.textContent = title
    return h
  }
  const when = (tick: number, locale: string) => tickTime(tick) + ' · ' + (locales.get(locale) ?? locale)
  const names = new Map(peers.map(p => [p.id, p.name]))
  const titles = new Map(student.knownFacts?.map(f => [f.id, f.title]))
  const panel = element('panel-memory')
  const open = new Set([...panel.querySelectorAll<HTMLDetailsElement>('details[open]')].map(d => d.dataset.dialogue))
  const boardOpen = panel.querySelector<HTMLDetailsElement>('.recorded-boards')?.open ?? false
  const factsOpen = panel.querySelector<HTMLDetailsElement>('#known-facts')?.open ?? false
  const cluesOpen = panel.querySelector<HTMLDetailsElement>('#perceptions')?.open ?? false
  panel.replaceChildren(
    ...(student.perceptions || student.activityOptions ? [personalPerceptions(student, locales, cluesOpen)] : []),
    ...(student.knownFacts ? [knownFacts(student.knownFacts, memory.day, locales, names, factsOpen)] : []),
    heading('今日见闻 · 实际记录'),
    records([...memory.environmentMemories].reverse().map(m => {
      const { result, intention } = experienceView(m)
      const peer = Array.isArray(m.details.participantIds) && m.details.participantIds.find(id => id !== student.id)
      return { label: when(m.tick, m.locale) + (peer ? ' · ' + (names.get(peer) ?? '同学') : ''),
        text: result + (intention ? '\n原打算 · ' + intention : '') }
    }), '今天还没有校园见闻。'),
    heading('同学对话 · 个人表述'), records([...memory.dialogueMemories].reverse().map(m => {
      const shared = m.sharedFactIds?.map(id => titles.get(id)).filter(Boolean)
      const notes = [m.summary]
      for (const intro of m.introductions ?? []) {
        const who = intro.studentId === student.id ? '自己' : (names.get(intro.studentId) ?? '同学')
        const details = [intro.name && '姓名', intro.major && '专业', intro.hobbies?.length && '爱好（' + intro.hobbies.join('、') + '）'].filter(Boolean)
        if (details.length) notes.push(`${who}介绍了` + details.join('和'))
      }
      if (shared?.length) notes.push('分享了' + shared.join('、'))
      return {
        label: [when(m.tick, m.locale), m.peerIds.map(id => names.get(id) ?? id).join('、'), m.topic].filter(Boolean).join(' · '),
        text: notes.join('\n'), transcript: m,
      }
    }), '今天还没有对话记录。', open),
    heading('梦境手记 · 主观印象'), records([...memory.dreamSummaries].reverse().map(d => ({
      label: `第 ${d.nightOfDay} 天夜里`,
      text: [d.summary, ...d.fuzzyHighlights.map(h => '· ' + h), ...d.unresolvedWishes.map(w => '还想做：' + w)].join('\n'),
    })), '过夜后会留下梦境。'))
  if (spoken?.length) {
    const lines = document.createElement('ol')
    lines.className = 'slot-dialogue'
    for (const cue of spoken) {
      const line = document.createElement('li')
      line.textContent = cue.speakerName + '：' + cue.text
      lines.append(line)
    }
    panel.prepend(heading('本帧对话原话'), lines)
  }
  if (boards) {
    const board = document.createElement('details')
    board.className = 'recorded-boards'
    board.open = boardOpen
    const label = document.createElement('summary')
    label.textContent = '此刻的校园公告'
    board.append(label, records(Object.values(boards).flat().map(post => ({
      label: `${post.boardId === 'lecture_bulletin' ? '教学楼' : '校园广场'} · ${post.authorName}`,
      text: `《${post.title}》\n${post.content}`,
    })), '公告栏现在是空的。'))
    panel.append(board)
  }
}

export function studentHandbook(signal: AbortSignal, locales: Map<string, string>) {
  const options = { signal }
  const renderDecisions = decisionPanel(locales)
  const updateTimetable = timetableHandbook(signal, locales)
  const personaForm = element<HTMLFormElement>('persona-form')
  const routing = element<HTMLFormElement>('routing-form')
  const provider = routing.elements.namedItem('provider') as HTMLSelectElement
  let remote: WebSocketCampusBridge | undefined
  let replay: ReplayCampusBridge | undefined
  let meta: WorldMeta | undefined
  let selected: StudentKernelSnapshot | undefined
  let students: readonly StudentKernelSnapshot[] = []
  let tab: Tab = 'schedule'
  let revision = 0
  let lastRead = -1
  let loadingMemory = false
  let scope = new AbortController()
  let config: PublicLlmConfig | undefined
  let personaKey = ''

  function showRouting(next: PublicLlmConfig) {
    config = next
    if (selected) providerOptions(provider, next.providers, next.studentProviders[selected.id] ?? '', '跟随默认服务')
    routing.hidden = false
  }
  const updateModels = modelSettings(signal, next => {
    showRouting(next)
    feedback('模型配置已保存')
  })

  const personaInput = (key: string) => personaForm.elements.namedItem(key) as HTMLInputElement | HTMLTextAreaElement
  const hobbies = personaInput('hobbies')
  hobbies.addEventListener('input', () => hobbyPreview(hobbies.value), options)
  function showPersona(persona: StudentPersona, reset: boolean) {
    const key = JSON.stringify(persona)
    if (!reset && key === personaKey) return
    personaKey = key
    for (const name of personaFields) {
      const field = personaInput(name)
      const value = name === 'hobbies' ? persona.hobbies.join('、') : String(persona[name] ?? '')
      if (field.type === 'number') field.placeholder = replay ? '未记录' : ''
      if (reset || field.value === field.defaultValue) field.value = value
      field.defaultValue = value
    }
    element('hobby-preview').hidden = meta?.timetableVersion !== TIMETABLE_VERSION
    if (meta?.timetableVersion === TIMETABLE_VERSION) hobbyPreview(hobbies.value)
  }

  function resetScope() {
    scope.abort()
    scope = new AbortController()
    lastRead = -1
    loadingMemory = false
    personaKey = ''
    feedback('')
    element('panel-memory').textContent = '读取记忆中…'
    element('relationship-list').textContent = '读取关系中…'
    routing.hidden = true
  }

  function readConfig() {
    if (!remote || !selected) return
    const request = scope.signal
    void remote.request<PublicLlmConfig>('/api/llm/config', 'GET', undefined, request).then(result => {
      if (!request.aborted) showRouting(result)
    }).catch(error => { if (!request.aborted) feedback(errorText(error)) })
  }

  async function readMemory() {
    if ((!remote && !replay) || !selected || !meta || (tab !== 'memory' && tab !== 'persona') || loadingMemory) return
    if (lastRead === revision) return
    lastRead = revision
    loadingMemory = true
    const request = scope.signal
    try {
      const m = replay ? replay.getStudentMemory(selected.id) :
        await remote!.request<PersonalMemoryView>('/api/students/' + selected.id + '/memory', 'GET', undefined, request)
      if (request.aborted || !m) return
      if (tab === 'memory') {
        const lines = replay?.getChatLinesInSlot() ?? []
        const studentId = selected.id
        const chats = new Set(lines.filter(line => line.speakerId === studentId).map(line => line.chatId))
        for (const chat of meta.activeChats ?? []) {
          if (chat.initiatorId === studentId || chat.responderId === studentId) chats.add(chat.id)
        }
        renderMemories(m, selected, locales, students, replay?.getBulletinBoards(), lines.filter(line => chats.has(line.chatId)))
      }
      else element('relationship-list').replaceChildren(records(Object.values(replay ? replay.getRelationships()[selected.id] ?? {} : m.relationships).map(r => ({
        label: `${r.targetName} · ${r.tag} · 熟悉 ${r.familiarity} · 好感 ${r.affinity}`, text: r.memo,
      })), '暂时没有同学关系。'))
    } catch (error) {
      if (!request.aborted) element(tab === 'memory' ? 'panel-memory' : 'relationship-list').textContent = errorText(error)
    } finally {
      if (!request.aborted) {
        loadingMemory = false
        void readMemory() // Pick up a snapshot that arrived during this request.
      }
    }
  }

  function selectTab(next: Tab) {
    if (next === tab) return
    tab = next
    resetScope()
    for (const name of tabs) {
      const active = name === tab
      element('panel-' + name).hidden = !active
      const control = element('tab-' + name)
      control.setAttribute('aria-selected', String(active))
      control.tabIndex = active ? 0 : -1
    }
    if (tab === 'persona' && selected?.persona) {
      showPersona(selected.persona, true)
      readConfig()
    }
    if (tab === 'decisions' && selected) renderDecisions(selected, students, !!replay)
    const panel = element('panel-' + tab)
    panel.scrollTop = 0
    // Small screens scroll the whole handbook under a sticky tab bar.
    if (getComputedStyle(panel).overflowY === 'visible') panel.scrollIntoView({ block: 'start' })
    void readMemory()
  }
  for (const [index, name] of tabs.entries()) {
    const button = element('tab-' + name)
    button.addEventListener('click', () => selectTab(name), options)
    button.addEventListener('keydown', e => {
      const i = { ArrowRight: index + 1, ArrowLeft: index - 1, Home: 0, End: tabs.length - 1 }[e.key]
      if (i === undefined) return
      e.preventDefault()
      const next = tabs[(i + tabs.length) % tabs.length]
      selectTab(next)
      element('tab-' + next).focus()
    }, options)
  }
  async function save(form: HTMLFormElement, write: () => Promise<void>) {
    const button = form.querySelector<HTMLButtonElement>('[type=submit]')!
    button.disabled = true
    const current = scope.signal
    try {
      await write()
      if (!current.aborted) feedback('已保存')
    } catch (error) {
      if (!current.aborted) feedback(errorText(error))
    } finally {
      button.disabled = false
    }
  }
  personaForm.addEventListener('submit', event => {
    event.preventDefault()
    if (!selected || !remote) return
    const id = selected.id
    const bridge = remote, request = scope.signal
    const patch = Object.fromEntries(personaFields.map(key => {
      const value = personaInput(key).value.trim()
      if (personaInput(key).type === 'number') return [key, Number(value)]
      return [key, key === 'hobbies' ? parseHobbies(value) : value]
    }))
    void save(personaForm, async () => {
      const result = await bridge.request<StudentPersona>('/api/students/' + id + '/persona', 'PATCH', patch, request)
      if (!request.aborted) showPersona(result, true)
    })
  }, options)
  routing.addEventListener('submit', event => {
    event.preventDefault()
    if (!selected || !remote || !config) return
    const id = selected.id
    const bridge = remote, request = scope.signal
    const binding = provider.value
    void save(routing, async () => {
      const next = await bridge.request<PublicLlmConfig>('/api/llm/config', 'GET', undefined, request)
      if (request.aborted) return
      if (binding) next.studentProviders[id] = binding
      else delete next.studentProviders[id]
      const result = await bridge.request<PublicLlmConfig>('/api/llm/config', 'PUT', next, request)
      if (!request.aborted) showRouting(result)
    })
  }, options)
  signal.addEventListener('abort', () => scope.abort(), { once: true })

  return (bridge: WebSocketCampusBridge | ReplayCampusBridge | undefined, next: WorldMeta | undefined,
    id: string, peers: readonly StudentKernelSnapshot[]) => {
    const student = peers.find(p => p.id === id)
    const changed = (replay ?? remote) !== bridge || selected?.id !== student?.id
    const changedProvider = selected?.providerId !== student?.providerId
    if (next !== meta) revision++
    replay = bridge instanceof ReplayCampusBridge ? bridge : undefined
    remote = bridge instanceof ReplayCampusBridge ? undefined : bridge
    selected = student
    students = peers
    meta = next
    updateModels(remote, peers)
    updateTimetable(next, student, peers)
    if (changed) {
      resetScope()
      const readOnly = !!replay || !remote
      for (const name of personaFields) personaInput(name).readOnly = readOnly
      personaForm.querySelector<HTMLButtonElement>('button')!.hidden = readOnly
    }
    personaForm.hidden = !student?.persona
    const banner = element('thinking-banner')
    banner.hidden = !next || next.barrierStatus !== 'planning'
    if (next && !banner.hidden) {
      const names = peers.filter(p => next.thinkingAgentIds?.includes(p.id)).map(p => p.name)
      banner.textContent = next.barrierSummary || (names.join('、') || '同学们') + '正在思考接下来的安排…'
    }
    if (tab === 'persona' && student?.persona) {
      showPersona(student.persona, changed)
      if (changed || changedProvider) readConfig()
    }
    if (tab === 'decisions' && student) renderDecisions(student, peers, !!replay)
    void readMemory()
  }
}
