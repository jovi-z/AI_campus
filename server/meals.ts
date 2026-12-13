import { HUNGRY } from '../src/shared/studentNeeds'
import type { EnvironmentMemory } from './memoryStore'
import { mealAt } from './worldState'

export const mealGap = 6
export const mealEvent = (id: string) => id === 'eat_at_canteen' || id === 'dine_together'
export const urgentMeal = (hunger: number, tick: number) => hunger >= HUNGRY && tick >= 42 && tick < 135

export function completedMeal(e: EnvironmentMemory, day: number, tick: number) {
  return e.day === day && e.tick <= tick && (e.eventId === 'eat_at_canteen'
    ? e.details.status === undefined || e.details.status === 'completed'
    : e.eventId === 'dine_together' && e.details.status === 'completed')
}

/** A full meal takes two slots. Legacy meals have the completion tick but no menu. */
export function repeatsMeal(start: number, hunger: number, today: readonly EnvironmentMemory[]) {
  return today.some(e => start - e.tick < mealGap ||
    (hunger < HUNGRY && (e.details.meal ?? mealAt(e.tick - 2)) === mealAt(start)))
}

export function sameSitting(a: number, b: number, urgent = false) {
  return Math.abs(a - b) < 2 + mealGap || (!urgent && mealAt(a) === mealAt(b))
}
