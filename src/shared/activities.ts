export const CONCERT_STAGE = [4368, 1848] as const
export const meetingSigns = {
  lecture: [2568, 1032], 'reading-club': [4050, 1032], 'running-club': [4128, 2226],
} as const
export const activityKinds = ['concert', 'drink', 'exhibition', 'lecture', 'reading-club', 'running-club'] as const

export function maxVisitSlots(id: string) {
  return id.startsWith('lecture-') || id.startsWith('reading-club-') ? 6 : 4
}

/** The public scene is for the observer. A planner only receives personal options. */
export interface ActivityWindow {
  day: number
  untilDay: number
  startTick: number
  endTick: number
}

export interface CampusActivity extends ActivityWindow {
  id: string
  kind: typeof activityKinds[number]
  title: string
  locale: string
  phase: 'announced' | 'setup' | 'live' | 'closed' | 'cancelled'
  remaining?: number
}

export interface ActivityOption extends ActivityWindow {
  id: string
  title: string
  locale: string
  interest: number
  action: 'inspect_activity' | 'join_activity'
}

export interface Perception {
  key: string
  day: number
  tick: number
  locale: string
  sense: 'sight' | 'sound' | 'notice' | 'experience'
  text: string
  interest: number
  processed: boolean
}

export function weekday(day: number) {
  return ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][(day - 1) % 7]
}
