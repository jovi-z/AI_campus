/** The live engine, handbook and replay use the same thresholds. */
export const HUNGRY = 75
export const LOW_ENERGY = 20

export function needReminder(student: { hunger: number; energy: number }, eventId?: string) {
  if (eventId === 'sleep_in_dorm') return ''
  if (student.hunger >= HUNGRY) {
    if (eventId === 'eat_at_canteen' || eventId === 'dine_together') return '正在用餐，吃完后会恢复饱腹感。'
    return '你已经很饿了，尽快找个空档吃饭。'
  }
  if (student.energy <= LOW_ENERGY) return '你已经很累了，尽快休息一会儿。'
  return ''
}
