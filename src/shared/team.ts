import type { CostSummary } from './costs'
import type { WorldSave } from './worldSaves'

export interface TeamEntry {
  id: number
  user: string
  at: string
  day: number
  tickInDay: number
  action: string
  ok: boolean
}

export interface TeamMember {
  user: string
  connections: number
  since: string
  last?: TeamEntry
}

export interface TeamSummary {
  user: string
  members: TeamMember[]
  recent: TeamEntry[]
  latest: number
  costs: CostSummary
  saves: WorldSave[]
  clock: {
    day: number
    tickInDay: number
    running: boolean
    ready: boolean
    recordingId?: string
    revision: number
  }
}
