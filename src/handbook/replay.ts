import { inflateRecording } from '../shared/recordingCodec'
import type { CampusActivity } from '../shared/activities'
import type { CampusRecording, RecordingMarker, RecordingSummary, StoredCampusRecording } from '../shared/recordingContracts'
import type { WorldMeta } from '../shared/simContracts'
import type { ReplayCampusBridge } from '../replayCampusBridge'
import type { WebSocketCampusBridge } from '../wsCampusBridge'
import { element, errorText, feedback, tickTime } from './controls'

const icons: Record<RecordingMarker['kind'], string> = {
  chat: '💬', appointment: '🤝', missed: '💔', poster: '📢', dream: '🌙',
}

const dayTime = (day: number, tick: number) => `第 ${day} 天 ${tickTime(tick)}`

function formatSize(bytes?: number) {
  if (bytes === undefined || !Number.isFinite(bytes)) return ''
  if (bytes < 1024) return ` · ${bytes} B`
  if (bytes < 1024 * 1024) return ` · ${(bytes / 1024).toFixed(1)} KB`
  return ` · ${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function makeButton(label: string, click: () => void) {
  const button = document.createElement('button')
  button.type = 'button'
  button.textContent = label
  button.addEventListener('click', click)
  return button
}

function download(recording: StoredCampusRecording) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(recording)], { type: 'application/json' }))
  const a = document.createElement('a')
  const title = recording.title.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-').trim().replace(/[. ]+$/g, '').slice(0, 100)
  a.href = url
  a.download = (title || '校园录像') + '.campus-recording.json'
  document.body.append(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function recordingHandbook(signal: AbortSignal, actions: {
  focusActivity: (activity: CampusActivity) => void
  enter: (recording: CampusRecording) => void
  exit: () => void
  select: (studentId: string) => void
}, shared = false) {
  const options = { signal }
  const library = element<HTMLDialogElement>('recordings-dialog')
  const reset = element<HTMLDialogElement>('reset-dialog')
  const list = element('recordings-list')
  const status = element('library-feedback')
  const resetStatus = element('reset-feedback')
  const title = element<HTMLInputElement>('recording-title')
  const file = element<HTMLInputElement>('recording-file')
  const stripExport = element<HTMLButtonElement>('record-toggle')
  const libraryExport = element<HTMLButtonElement>('library-record-toggle')
  const resetExport = element<HTMLButtonElement>('reset-export')
  const preview = element<HTMLButtonElement>('record-preview')
  const confirmReset = element<HTMLButtonElement>('confirm-reset')
  const recordForm = element<HTMLFormElement>('record-form')
  const range = element('record-range')
  const slider = element<HTMLInputElement>('replay-slider')
  const dockPlay = element<HTMLButtonElement>('replay-play')
  const bookmarks = element('replay-markers')
  const activityJump = element<HTMLSelectElement>('replay-activities')
  let moments: ReturnType<ReplayCampusBridge['getActivityMoments']> = []
  const speeds = document.querySelectorAll<HTMLButtonElement>('[data-replay-speed]')
  let live: WebSocketCampusBridge | undefined
  let replay: ReplayCampusBridge | undefined
  let recording: WorldMeta['recording']
  let resetRecordingId: string | undefined
  let busy = false
  let listRequest = 0

  if (shared) {
    preview.title = '仅在此页面回放，其他成员的校园继续运行'
    element('record-hint').textContent = '回放只影响你的页面，不会暂停共享校园。导出时会在小组录像库保存副本并下载 JSON。重置时清除本轮暂存。'
  }

  activityJump.addEventListener('change', () => {
    const moment = moments[activityJump.selectedIndex - 1]
    activityJump.selectedIndex = 0
    if (!replay || !moment) return
    replay.pause()
    replay.seek(moment.index)
    actions.focusActivity(moment.activity)
  }, options)

  function temporaryId() {
    return recording?.active && recording.temporary ? recording.id : undefined
  }

  function renderControls() {
    const id = temporaryId()
    const unavailable = !live || !id
    stripExport.disabled = libraryExport.disabled = preview.disabled = title.disabled = busy || unavailable
    stripExport.title = id ? '保存本轮至录像库并下载 JSON，仿真继续运行' : '自动录像暂不可用，请检查内核版本'
    recordForm.hidden = unavailable
    element('record-unavailable').hidden = !unavailable
    if (library.open && id && recording) {
      const { startDay, startTick, frameCount, markerCount } = recording
      const since = startDay !== undefined && startTick !== undefined ? dayTime(startDay, startTick) + ' 起 · ' : ''
      range.textContent = `${since}${frameCount} 帧 · ${markerCount} 个标记`
    }
    element('reset-active').hidden = unavailable
    confirmReset.disabled = resetExport.disabled = busy || unavailable || resetRecordingId !== id
    element<HTMLButtonElement>('import-recording').disabled = busy
  }

  async function run(target: HTMLElement, work: (remote: WebSocketCampusBridge) => Promise<void>) {
    const remote = live
    if (!remote || busy || replay) return
    target.textContent = ''
    busy = true
    renderControls()
    try {
      await work(remote)
    } catch (error) {
      if (live === remote && !signal.aborted) {
        target.textContent = errorText(error)
        target.hidden = false
      }
    } finally {
      busy = false
      renderControls()
    }
  }

  function readRecording(remote: WebSocketCampusBridge, id: string) {
    return remote.request<StoredCampusRecording>('/api/recordings/' + encodeURIComponent(id) + '?compact=1', 'GET', undefined, signal)
  }

  function playRecording(id: string) {
    void run(status, async remote => {
      const stored = await readRecording(remote, id)
      if (remote !== live || !library.open) return
      if (stored.temporary && id !== temporaryId()) throw new Error('校园已重置，请重新选择录像。')
      const recording = inflateRecording(stored)
      library.close()
      actions.enter(recording)
    })
  }

  function recordingRow(summary: RecordingSummary) {
    const row = document.createElement('li')
    const heading = document.createElement('strong')
    heading.textContent = summary.title
    const span = document.createElement('p')
    span.textContent = `${dayTime(summary.startDay, summary.startTick)} → ${dayTime(summary.endDay, summary.endTick)} · ${summary.frameCount} 帧${formatSize(summary.fileSizeBytes)}`
    span.textContent += summary.kernelVersion ? ' · 内核 ' + summary.kernelVersion : ' · 旧录像，版本未记录'
    const stats = document.createElement('p')
    stats.textContent = `💬 ${summary.chatCount} 对话 · 🤝 ${summary.appointmentCount} 约会 · 🌙 ${summary.dreamCount} 梦境`
    const models = document.createElement('div')
    models.className = 'record-models'
    for (const model of new Set(Object.values(summary.modelsUsed))) {
      const badge = document.createElement('span')
      badge.textContent = model
      models.append(badge)
    }
    const controls = document.createElement('div')
    controls.className = 'record-actions'
    const edit = document.createElement('form')
    edit.hidden = true
    edit.className = 'record-edit'
    const path = '/api/recordings/' + encodeURIComponent(summary.id)
    const open = makeButton('回放', () => playRecording(summary.id))
    const rename = makeButton('重命名', () => {
      const input = document.createElement('input')
      input.required = true
      input.maxLength = 120
      input.value = summary.title
      input.setAttribute('aria-label', '新录像标题')
      const save = document.createElement('button')
      save.type = 'submit'
      save.textContent = '保存'
      edit.onsubmit = e => {
        e.preventDefault()
        void run(status, async remote => {
          await remote.request(path, 'PATCH', { title: input.value.trim() }, signal)
          await refreshList()
        })
      }
      edit.replaceChildren(input, save, cancel())
      edit.hidden = false
      input.focus()
      input.select()
    })
    const exportButton = makeButton('导出 JSON', () => void run(status, async remote => {
      const data = await readRecording(remote, summary.id)
      if (remote === live && library.open) download(data)
    }))
    function cancel() {
      return makeButton('取消', () => { edit.hidden = true })
    }
    const remove = makeButton('删除', () => {
      const label = document.createElement('span')
      label.textContent = '永久删除这份录像？'
      const confirm = makeButton('确认删除', () => void run(status, async remote => {
        await remote.request(path, 'DELETE', undefined, signal)
        await refreshList()
      }))
      edit.replaceChildren(label, cancel(), confirm)
      edit.onsubmit = e => e.preventDefault()
      edit.hidden = false
      edit.querySelector('button')?.focus()
    })
    controls.append(open, rename, exportButton, remove)
    row.append(heading, span, stats, models, controls, edit)
    return row
  }

  async function refreshList() {
    const remote = live
    if (!remote || !library.open) return
    const request = ++listRequest
    try {
      const result = await remote.request<{ recordings: RecordingSummary[] }>('/api/recordings', 'GET', undefined, signal)
      if (live !== remote || !library.open || request !== listRequest) return
      const saved = result.recordings.filter(r => r.status === 'saved' && !r.temporary)
      list.replaceChildren(...saved.map(recordingRow))
      if (!saved.length) {
        const empty = document.createElement('li')
        empty.className = 'archive-empty'
        empty.textContent = '还没有已保存的录像。'
        list.append(empty)
      }
    } catch (error) {
      if (!signal.aborted && live === remote && request === listRequest) status.textContent = errorText(error)
    }
  }

  function exportRun(target: HTMLElement, id: string | undefined, name?: string) {
    if (!id || id !== temporaryId()) return
    void run(target, async remote => {
      target.hidden = false
      target.textContent = '正在导出录像…'
      // Archive first so the downloaded frames stay identical even if the clock advances.
      const saved = await remote.request<RecordingSummary>('/api/recordings/export', 'POST', { id, title: name || undefined }, signal)
      if (live !== remote) return
      if (library.open) void refreshList()
      if (target === status && id === temporaryId()) title.value = ''
      try {
        const stored = await readRecording(remote, saved.id)
        if (remote !== live || signal.aborted) return
        download(stored)
      } catch {
        throw new Error('已保留录像副本，下载未完成。请在「已保存的录像」中重新导出。')
      }
      const message = `已保存至${dayTime(saved.endDay, saved.endTick)}，已请求下载 ${saved.frameCount} 帧录像。`
      if (target === resetStatus && reset.open && resetRecordingId !== temporaryId()) return
      target.textContent = message
    })
  }

  stripExport.addEventListener('click', () => exportRun(element('kernel-message'), temporaryId()), options)
  preview.addEventListener('click', () => {
    const id = temporaryId()
    if (id) playRecording(id)
  }, options)
  recordForm.addEventListener('submit', e => {
    e.preventDefault()
    exportRun(status, temporaryId(), title.value.trim())
  }, options)
  element('open-recordings').addEventListener('click', () => {
    if (!live || replay) return
    status.textContent = ''
    list.replaceChildren()
    library.showModal()
    renderControls()
    void refreshList()
  }, options)
  element('close-recordings').addEventListener('click', () => library.close(), options)
  element('import-recording').addEventListener('click', () => { if (!busy) file.click() }, options)
  file.addEventListener('change', () => {
    const selected = file.files?.[0]
    file.value = ''
    if (!selected) return
    void run(status, async remote => {
      let data: unknown
      try { data = JSON.parse(await selected.text()) }
      catch { throw new Error('无法读取录像，请选择有效的 JSON 文件。') }
      if (remote !== live || !library.open) return
      const result = await remote.request<RecordingSummary & { mapHashMismatch?: boolean }>('/api/recordings/import', 'POST', data, signal)
      if (remote !== live) return
      status.textContent = `已导入《${result.title}》` + (result.mapHashMismatch ? ' · 录像使用了不同版本的校园地图。' : '')
      await refreshList()
    })
  }, options)

  const resetForm = element<HTMLFormElement>('reset-form')
  element('open-reset').addEventListener('click', () => {
    if (!live || replay) return
    resetForm.reset()
    resetRecordingId = temporaryId()
    resetStatus.textContent = resetRecordingId ? '' : '自动录像暂不可用，请先检查内核版本再重置。'
    renderControls()
    reset.showModal()
  }, options)
  resetExport.addEventListener('click', () => exportRun(resetStatus, resetRecordingId), options)
  element('cancel-reset').addEventListener('click', () => reset.close(), options)
  resetForm.addEventListener('submit', event => {
    event.preventDefault()
    if (!resetRecordingId || resetRecordingId !== temporaryId()) return
    void run(resetStatus, async remote => {
      const result = await remote.request<{ day: number; tickInDay: number }>('/api/world/reset', 'POST', {
        startTick: Number(element<HTMLSelectElement>('reset-time').value),
        resetPersonas: element<HTMLInputElement>('reset-personas').checked,
        expectedRecordingId: resetRecordingId,
      }, signal)
      if (remote !== live) return
      reset.close()
      feedback(`已重置至${dayTime(result.day, result.tickInDay)}，校园时钟已暂停，新一轮将自动记录。`)
    })
  }, options)

  element('exit-replay').addEventListener('click', actions.exit, options)
  dockPlay.addEventListener('click', () => { if (replay?.getState().playing) replay.pause(); else replay?.play() }, options)
  element('replay-prev').addEventListener('click', () => replay?.step(-1), options)
  element('replay-next').addEventListener('click', () => replay?.step(1), options)
  for (const btn of speeds) {
    btn.addEventListener('click', () => replay?.setSpeed(Number(btn.dataset.replaySpeed) as 1 | 2 | 5 | 10), options)
  }
  slider.addEventListener('input', () => replay?.seek(slider.valueAsNumber), options)

  return (remote: WebSocketCampusBridge | undefined, current: ReplayCampusBridge | undefined, meta?: WorldMeta) => {
    const changed = current !== replay
    const previousId = recording?.id
    live = remote
    replay = current
    recording = meta?.recording
    if (previousId !== recording?.id) {
      title.value = ''
      if (reset.open && live && resetRecordingId !== temporaryId()) {
        resetStatus.textContent = '当前世界已变化，请关闭后重新打开重置窗口。'
      }
      if (library.open && live) void refreshList()
    }
    element('open-recordings').hidden = !live
    element('open-reset').hidden = !live
    stripExport.hidden = !live
    element('replay-banner').hidden = !replay
    element('replay-dock').hidden = !replay
    document.body.classList.toggle('in-replay', !!replay)
    if (!live) {
      if (library.open) library.close()
      if (reset.open) reset.close()
    }
    renderControls()
    if (!replay) return
    const state = replay.getState()
    element('replay-heading').textContent = '🎬 回放模式 · ' + state.title
    element('replay-time').textContent = `第 ${state.day} 天 · ${tickTime(state.tickInDay)}`
    element('replay-position').textContent = `帧 ${state.frameIndex + 1} / ${state.frameCount}`
    slider.max = String(state.frameCount - 1)
    slider.value = String(state.frameIndex)
    slider.setAttribute('aria-valuetext', dayTime(state.day, state.tickInDay))
    element<HTMLButtonElement>('replay-prev').disabled = state.frameIndex === 0
    element<HTMLButtonElement>('replay-next').disabled = state.frameIndex + 1 === state.frameCount
    dockPlay.textContent = state.playing ? '⏸' : '▶'
    dockPlay.disabled = state.frameCount < 2 && !replay.getChatLinesInSlot().length
    dockPlay.setAttribute('aria-label', state.playing ? '暂停回放' : '播放回放')
    for (const btn of speeds) btn.setAttribute('aria-pressed', String(Number(btn.dataset.replaySpeed) === state.speed))
    if (changed) {
      moments = replay.getActivityMoments()
      activityJump.hidden = !moments.length
      activityJump.replaceChildren(new Option('活动跳转', ''), ...moments.map(({ day, tick, activity: a }, i) => {
        const phase = a.phase === 'cancelled' ? '取消' : a.phase === 'setup' ? '搭台' : a.remaining === 0 ? '售罄' :
          { concert: '演出', drink: '供应', exhibition: '展出', lecture: '开讲',
            'reading-club': '共读', 'running-club': '开跑' }[a.kind]
        return new Option(dayTime(day, tick) + ' · ' + a.title + ' · ' + phase, String(i))
      }))
      bookmarks.hidden = !state.markers.length
      bookmarks.replaceChildren(...state.markers.map(m => {
        const button = makeButton(`${icons[m.kind]} ${m.title}`, () => {
          replay?.seek(m.frameIndex)
          if (m.participantIds[0]) actions.select(m.participantIds[0])
        })
        button.title = dayTime(m.day, m.tickInDay) + ' · ' + m.title
        button.dataset.frame = String(m.frameIndex)
        return button
      }))
    }
    const activeFrame = String(state.frameIndex)
    for (const button of bookmarks.querySelectorAll<HTMLButtonElement>('button[aria-current="true"]')) {
      if (button.dataset.frame !== activeFrame) button.removeAttribute('aria-current')
    }
    const active = bookmarks.querySelectorAll<HTMLButtonElement>('[data-frame="' + activeFrame + '"]')
    if (active.length && !active[0].hasAttribute('aria-current')) {
      active.forEach(b => b.setAttribute('aria-current', 'true'))
      bookmarks.scrollLeft = active[0].offsetLeft - bookmarks.clientWidth / 3
    }
  }
}
