/** Only these fields are sent to a player, never the private contents of a save. */
export interface WorldSave {
  id: string
  name: string
  user: string
  kind: 'manual' | 'reset' | 'restore'
  day: number
  tickInDay: number
  createdAt: string
  bytes: number
}
