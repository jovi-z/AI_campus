import type { CampusBridge } from '../campusBridge'
import { WebSocketCampusBridge } from '../wsCampusBridge'
import type { TeamEntry, TeamSummary } from '../shared/team'
import type { WorldSave } from '../shared/worldSaves'
import { element, errorText, tickTime } from './controls'
import { costEditor } from './teamCosts'

const stamp = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
})
const when = (iso: string) => stamp.format(new Date(iso))
const campusTime = (value: { day: number; tickInDay: number }) => '第 ' + value.day + ' 天 ' + tickTime(value.tickInDay)
const button = (id: string) => element<HTMLButtonElement>(id)
const saveLabels = { manual: '手动', reset: '重置前', restore: '恢复前' }

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, style = '') {
  const el = document.createElement(tag)
  el.textContent = text
  el.className = style
  return el
}

function set(id: string, text: string) {
  const target = element(id)
  if (target.textContent !== text) target.textContent = text
}

function members({ members, user }: TeamSummary) {
  const sessions = members.reduce((n, m) => n + m.connections, 0)
  set('team-presence', members.length + ' 人在线 · ' + sessions + ' 个连接')
  element('team-people').replaceChildren(...members.map(m => {
    const item = node('li', '')
    const info = node('div', '')
    const title = node('strong', m.user)
    if (m.user === user) title.append(node('span', '我', 'team-chip'))
    info.append(title, node('small', when(m.since) + ' 连接 · ' + m.connections + ' 个页面'))
    const last = m.last
    const action = last ? (last.ok ? '' : '未成功 · ') + last.action : '暂无操作'
    info.append(node('p', action, last && !last.ok ? 'team-error' : ''))
    if (last) info.append(node('small', when(last.at)))
    item.append(node('span', Array.from(m.user)[0]?.toUpperCase() || '·', 'team-avatar'), info)
    return item
  }))
}

function logItem(entry: TeamEntry) {
  const li = node('li', '')
  const actor = node('strong', entry.user)
  li.append(actor, node('small', when(entry.at) + ' · ' + campusTime(entry)), node('p', entry.action))
  if (!entry.ok) actor.append(node('span', '未成功', 'team-chip team-error'))
  return li
}

function fileItem(save: WorldSave) {
  const li = node('li', ''), info = node('div', ''), actions = node('div', '', 'team-buttons')
  const name = node('strong', save.name)
  name.prepend(node('span', saveLabels[save.kind], 'team-chip'))
  const size = save.bytes < 1048576 ? Math.ceil(save.bytes / 1024) + ' KB' : (save.bytes / 1048576).toFixed(1) + ' MB'
  info.append(name, node('p', campusTime(save) + ' · ' + save.user), node('small', when(save.createdAt) + ' · ' + size))
  const restore = node('button', '恢复'), remove = node('button', '删除', 'team-delete')
  restore.dataset.restore = remove.dataset.delete = save.id
  actions.append(restore, remove)
  li.append(info, actions)
  return li
}

export function teamHandbook(signal: AbortSignal, user: string) {
  const options = { signal }
  const dialog = element<HTMLDialogElement>('team-dialog')
  const confirm = element<HTMLDialogElement>('team-confirm')
  const trigger = button('open-team')
  const tabs = element('team-tabs').querySelectorAll('button')
  const files = element('team-files')
  const name = element<HTMLInputElement>('team-name')
  const more = button('team-more')
  const costs = costEditor(signal)
  const entries = element('team-entries')
  let source: WebSocketCampusBridge | undefined
  let replay = false
  let snapshot: TeamSummary | undefined
  let pending: { id: string; restore: boolean; clock: TeamSummary['clock'] } | undefined
  let problem = ''
  let busy = false
  let reading: AbortController | undefined
  let timer: number | undefined
  let page = 'team-members'
  let oldest: number | undefined
  let newest: number | undefined
  let loadingLog = false
  let filesKey = ''
  let peopleKey = ''

  trigger.hidden = false
  element('team-reset-note').hidden = false

  function canWrite() {
    return !!source?.connected && !!snapshot && !problem && !busy && !replay
  }

  function canRestore() {
    const clock = snapshot?.clock
    return canWrite() && !!clock?.ready && !clock.running && !!clock.recordingId
  }

  // Retain pages already read when new operations arrive. Restart at the top if
  // a long absence created a gap, so the next page always has a valid cursor.
  function showLog(recent: TeamEntry[]) {
    if (newest === recent[0]?.id && entries.childNodes.length) return
    const overlap = recent.findIndex(entry => entry.id === newest)
    if (overlap === -1) {
      entries.replaceChildren(...recent.map(logItem))
      if (!recent.length) entries.textContent = '暂无操作记录。'
      oldest = recent.at(-1)?.id
      more.hidden = !oldest || oldest <= 1
    } else {
      entries.prepend(...recent.slice(0, overlap).map(logItem))
    }
    newest = recent[0]?.id
  }

  more.addEventListener('click', async () => {
    const remote = source, cursor = oldest
    if (!remote || !cursor || loadingLog) return
    loadingLog = true
    more.disabled = true
    try {
      const result = await remote.request<{ entries: TeamEntry[]; more: boolean }>(
        '/api/team/log?before=' + cursor, 'GET', undefined, AbortSignal.any([signal, AbortSignal.timeout(12000)]))
      if (source !== remote || cursor !== oldest || signal.aborted) return
      entries.append(...result.entries.map(logItem))
      oldest = result.entries.at(-1)?.id
      more.hidden = !result.more || !oldest
      set('team-result', '')
    } catch (error) {
      if (source === remote && !signal.aborted) set('team-result', errorText(error))
    } finally {
      loadingLog = more.disabled = false
    }
  }, options)

  function showSaves({ saves, clock }: TeamSummary) {
    const manual = saves.filter(save => save.kind === 'manual').length
    set('team-storage', '手动 ' + manual + ' / 30 · 自动 ' + (saves.length - manual) + ' / 10')
    const key = JSON.stringify(saves)
    if (key !== filesKey) {
      filesKey = key
      files.replaceChildren(...saves.map(fileItem))
      if (!saves.length) files.textContent = '暂无存档。可以先为当前世界创建一份。'
    }
    const writable = canWrite()
    button('team-save').disabled = !writable || manual >= 30 || (!clock.ready && !clock.running)
    name.disabled = !writable
    button('team-pause').hidden = !clock.running || replay
    button('team-pause').disabled = !writable
    set('team-save-state', (manual >= 30 ? '手动存档已满，请先清理。' : '') +
      (clock.running ? '存档会等待当前步骤完成。恢复前请先暂停。'
        : !clock.ready ? '正在处理当前步骤，请稍候。' : '恢复会改变全组进度，世界将保持暂停。'))
    for (const b of files.querySelectorAll('button')) b.disabled = b.dataset.restore ? !canRestore() : !writable
  }

  function render() {
    const alert = snapshot?.costs.alerts.join(' ') ?? ''
    const state = !source ? '共享校园已断开' : problem || (!snapshot ? '正在同步' : '')
    set('team-count', !snapshot || state ? '小组协作' : snapshot.members.length + ' 人在线')
    set('team-badge', state ? (problem ? '同步异常' : state) : alert ? '预算提醒' : '小组协作 ↗')
    trigger.title = state || alert || '查看小组协作'
    trigger.classList.toggle('warn', !!alert || !!problem || !source)
    if (!dialog.open) return
    set('team-sync', state || (replay ? '回放中 · 此处显示共享校园实时数据，仅供查看。' : ''))
    set('team-alerts', alert)
    element('team-scroll').hidden = !snapshot
    if (!snapshot) return
    const { clock } = snapshot
    set('team-clock', user + ' · ' + campusTime(clock) + (clock.running ? ' · 运行中' : ' · 已暂停'))
    if (page === 'team-members') {
      const key = JSON.stringify(snapshot.members)
      if (key !== peopleKey) members(snapshot)
      peopleKey = key
    }
    if (page === 'team-log') {
      more.disabled = !source || loadingLog
      showLog(snapshot.recent)
    }
    if (page === 'team-costs') {
      costs.show(snapshot.costs)
      element<HTMLFieldSetElement>('team-settings').disabled = !canWrite()
    }
    if (page === 'team-saves') showSaves(snapshot)
    const check = pending
    if (check && confirm.open && (!canWrite() || !snapshot.saves.some(s => s.id === check.id)
        || (check.restore && (!canRestore() || check.clock.recordingId !== clock.recordingId || check.clock.revision !== clock.revision)))) {
      confirm.close()
      set('team-result', '连接、世界或存档已变化，请重新确认。')
    }
  }

  async function refresh() {
    window.clearTimeout(timer)
    if (!source || busy || document.hidden || signal.aborted) return
    reading?.abort()
    const request = reading = new AbortController()
    try {
      const data = await source.request<TeamSummary>('/api/team', 'GET', undefined,
        AbortSignal.any([signal, request.signal, AbortSignal.timeout(12000)]))
      if (request.signal.aborted || signal.aborted) return
      if (data.user !== user) throw new Error('登录账号已变更，请刷新页面。')
      snapshot = data
      problem = ''
    } catch (error) {
      if (signal.aborted || request.signal.aborted) return
      problem = '同步失败，稍后自动重试。' + errorText(error)
    }
    render()
    timer = window.setTimeout(refresh, dialog.open ? 3000 : 8000)
  }

  async function write(path: string, method: string, body: unknown, success: string, complete?: () => void) {
    if (!source || !canWrite()) return
    const remote = source
    reading?.abort()
    busy = true
    set('team-result', '正在提交，请等待当前步骤完成…')
    render()
    try {
      await remote.request('/api/team/' + path, method, body, signal)
      if (source !== remote || signal.aborted) return
      complete?.()
      set('team-result', success)
    } catch (error) {
      if (source === remote && !signal.aborted) set('team-result', errorText(error))
    } finally {
      busy = false
      await refresh()
    }
  }

  function switchPage(next: string) {
    page = next
    for (const tab of tabs) {
      const id = tab.getAttribute('aria-controls')!
      tab.setAttribute('aria-pressed', String(page === id))
      element(id).hidden = id !== page
    }
    element('team-scroll').scrollTop = 0
    render()
  }
  function open(page: string) {
    dialog.showModal()
    switchPage(page)
    void refresh()
  }
  trigger.addEventListener('click', () => open(snapshot?.costs.alerts.length ? 'team-costs' : 'team-members'), options)
  button('team-mode').addEventListener('click', () => open('team-members'), options)
  button('close-team').addEventListener('click', () => dialog.close(), options)
  dialog.addEventListener('close', () => {
    if (!busy) set('team-result', '')
  }, options)
  for (const tab of tabs) tab.addEventListener('click', () => switchPage(tab.getAttribute('aria-controls')!), options)

  button('team-reload').addEventListener('click', () => {
    costs.reset()
    render()
    set('team-result', '')
    void refresh()
  }, options)
  element('team-budget').addEventListener('submit', event => {
    event.preventDefault()
    if (!canWrite() || button('team-apply').disabled) return
    try {
      void write('budget', 'PUT', costs.read(), '全组预算与单价已更新。', costs.reset)
    } catch (error) { set('team-result', errorText(error)) }
  }, options)

  button('team-pause').addEventListener('click', () => {
    if (!canWrite() || !snapshot?.clock.running) return
    source?.dispatchKernel({ type: 'pause' })
    button('team-pause').disabled = true
    window.clearTimeout(timer)
    timer = window.setTimeout(refresh, 450)
  }, options)
  element('team-create').addEventListener('submit', event => {
    event.preventDefault()
    if (!canWrite() || button('team-save').disabled) return
    if (!name.value.trim()) return set('team-result', '请填写存档名称。')
    void write('saves', 'POST', { name: name.value.trim() }, '已为全组保存世界存档。', () => { name.value = '' })
  }, options)

  files.addEventListener('click', event => {
    const b = event.target
    if (!(b instanceof HTMLButtonElement) || b.disabled || !canWrite() || !snapshot) return
    const id = b.dataset.restore ?? b.dataset.delete
    const save = snapshot.saves.find(s => s.id === id)
    if (!save) return
    const restore = !!b.dataset.restore
    pending = { id: save.id, restore, clock: snapshot.clock }
    set('team-confirm-title', restore ? '恢复全组世界？' : '删除全组存档？')
    set('team-target', save.name + ' · ' + campusTime(save) + '\n' + save.user + ' · ' + when(save.createdAt))
    set('team-effect', restore
      ? '全组将从当前的' + campusTime(snapshot.clock) + '切换到此存档。系统会自动备份当前世界，保存本轮录像并开始新的暂存录像。恢复后保持暂停，自动暂停计划会清除。全组操作日志、模型配置、费用统计与预算不变。'
      : '此操作会永久删除这份存档，所有成员都将无法用它恢复进度。当前运行的世界不受影响。')
    set('team-commit', restore ? '确认恢复全组世界' : '永久删除存档')
    confirm.showModal()
  }, options)
  button('team-cancel').addEventListener('click', () => confirm.close(), options)
  button('team-commit').addEventListener('click', () => {
    if (!confirm.open || !pending || !canWrite()) return
    const { id, restore, clock } = pending
    const path = 'saves/' + encodeURIComponent(id)
    confirm.close()
    pending = undefined
    if (restore && canRestore()) {
      void write(path + '/restore', 'POST', { expectedRecordingId: clock.recordingId, revision: clock.revision },
        '已恢复存档，世界已暂停。可在自动存档中找回之前的进度。')
    } else if (!restore) void write(path, 'DELETE', undefined, '已删除存档。')
  }, options)

  document.addEventListener('visibilitychange', refresh, options)
  signal.addEventListener('abort', () => {
    window.clearTimeout(timer)
    confirm.close()
    dialog.close()
    trigger.hidden = element('team-reset-note').hidden = true
  }, { once: true })

  return (live: CampusBridge, inReplay: boolean) => {
    const connected = live instanceof WebSocketCampusBridge && live.connected ? live : undefined
    if (connected === source && replay === inReplay) return
    reading?.abort()
    source = connected
    replay = inReplay
    render()
    void refresh()
  }
}
