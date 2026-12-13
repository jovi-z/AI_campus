import { weekday, type ActivityWindow, type CampusActivity } from '../shared/activities'
import type { WorldMeta } from '../shared/simContracts'
import { element, tickTime } from './controls'

export function activityTime({ day, untilDay, startTick, endTick }: ActivityWindow) {
  const period = untilDay > day ? `${weekday(day)}至${weekday(untilDay)} 每天` : `第 ${day} 天 · ${weekday(day)}`
  return `${period}  ${tickTime(startTick)}–${tickTime(endTick)}`
}

function phaseLabel(activity: CampusActivity, today: number) {
  const { phase, kind, untilDay, remaining } = activity
  switch (phase) {
    case 'cancelled': return '已取消'
    case 'announced': return '预告'
    case 'setup': return '布置中'
    case 'closed': return untilDay > today ? '今日结束' : '已结束'
    case 'live':
      if (kind === 'drink') return remaining === 0 ? '已售罄' : '供应中'
      return kind === 'exhibition' ? '展出中' : '进行中'
  }
}

function activityRow(activity: CampusActivity, place: string, day: number) {
  const row = document.createElement('li')
  const button = document.createElement('button')
  button.type = 'button'
  button.dataset.activity = activity.id
  button.dataset.kind = activity.kind
  button.dataset.phase = activity.remaining === 0 && activity.phase === 'live' ? 'sold' : activity.phase
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  icon.classList.add('icon')
  icon.setAttribute('aria-hidden', 'true')
  const use = document.createElementNS(icon.namespaceURI, 'use')
  const iconId = { lecture: 'campus', 'reading-club': 'book', 'running-club': 'walk',
    concert: 'concert', drink: 'drink', exhibition: 'exhibition' }[activity.kind]
  use.setAttribute('href', '#i-' + iconId)
  icon.append(use)
  const title = document.createElement('strong')
  title.textContent = activity.title
  const badge = document.createElement('span')
  badge.className = 'activity-phase'
  badge.textContent = phaseLabel(activity, day)
  const time = document.createElement('span')
  time.className = 'activity-time'
  time.textContent = activityTime(activity)
  const locale = document.createElement('span')
  locale.className = 'activity-place'
  const stock = activity.phase === 'live' && activity.remaining ? ` · 剩余 ${activity.remaining} 杯` : ''
  locale.textContent = place + stock
  const locate = document.createElement('span')
  locate.className = 'activity-locate'
  locate.textContent = '定位'
  button.append(icon, title, badge, time, locale, locate)
  row.append(button)
  return row
}

/** The observer's board is deliberately separate from each student's personal clues. */
export function activityHandbook(signal: AbortSignal, locales: Map<string, string>,
    focus: (activity: CampusActivity) => void) {
  const open = element<HTMLButtonElement>('open-activities')
  const dialog = element<HTMLDialogElement>('activities-dialog')
  const list = element('activity-list')
  const clock = element('activities-time')
  let activities: readonly CampusActivity[] = []
  let key = ''
  let lastActivities: readonly CampusActivity[] | undefined
  let lastMeta: WorldMeta | undefined

  open.addEventListener('click', () => dialog.showModal(), { signal })
  element('close-activities').addEventListener('click', () => dialog.close(), { signal })
  list.addEventListener('click', event => {
    const id = (event.target as Element).closest<HTMLButtonElement>('[data-activity]')?.dataset.activity
    const selected = activities.find(activity => activity.id === id)
    if (selected) {
      dialog.close()
      focus(selected)
    }
  }, { signal })

  return (next: readonly CampusActivity[] | undefined, meta: WorldMeta | undefined) => {
    if (next === lastActivities && meta === lastMeta) return
    lastActivities = next
    lastMeta = meta
    open.hidden = !next || !meta
    if (!next || !meta) {
      if (dialog.open) dialog.close()
      return
    }
    const { day, tickInDay } = meta
    const now = `第 ${day} 天 · ${weekday(day)}  ${tickTime(tickInDay)}`
    if (clock.textContent !== now) clock.textContent = now
    const nextKey = JSON.stringify([day, next])
    if (nextKey === key) return
    key = nextKey
    const rank = { live: 0, setup: 1, announced: 2, closed: 3, cancelled: 4 }
    activities = [...next].sort((a, b) => rank[a.phase] - rank[b.phase] || a.day - b.day || a.startTick - b.startTick)
    const live = activities.filter(a => a.phase === 'live' && a.remaining !== 0).length
    open.classList.toggle('has-live', live > 0)
    open.title = live ? `校园动态 · ${live} 项进行中` : '查看校园动态'
    const focused = (document.activeElement as HTMLElement | null)?.dataset.activity
    list.replaceChildren(...activities.map(activity => activityRow(activity, locales.get(activity.locale) ?? activity.locale, day)))
    if (!activities.length) {
      const empty = document.createElement('li')
      empty.className = 'handbook-empty'
      empty.textContent = '暂时没有公布的活动。校园动态会随时间更新。'
      list.append(empty)
    }
    if (focused) {
      const target = [...list.querySelectorAll('button')].find(b => b.dataset.activity === focused) ?? element('close-activities')
      target.focus({ preventScroll: true })
    }
  }
}
