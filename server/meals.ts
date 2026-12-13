import { HUNGRY } from '../src/shared/studentNeeds'
import type { EnvironmentMemory } from './memoryStore'
import type { ScheduleStep } from '../src/shared/simContracts'

export const menuCycle = [
  { breakfast: ['鲜肉包和豆浆', '青菜汤面', '茶叶蛋'], lunch: ['番茄鸡蛋盖饭', '菌菇米线', '椒盐南瓜'], dinner: ['小馄饨', '时蔬炒饭', '冬瓜排骨汤'] },
  { breakfast: ['葱油花卷', '小米粥', '鸡蛋饼'], lunch: ['土豆牛腩饭', '香菇青菜', '酸汤鱼粉'], dinner: ['荠菜水饺', '照烧鸡排饭', '玉米浓汤'] },
]

export function mealAt(tick: number) {
  return tick < 61 ? 'breakfast' : tick < 98 ? 'lunch' : 'dinner'
}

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

const dishes = [...new Set(menuCycle.flatMap(day => Object.values(day).flat()))]
const aliases: [RegExp, string][] = [
  [/豆浆[和配加、]?(?:鲜肉|肉)?包子?|(?:鲜肉|肉)?包子?[和配加、]?豆浆|肉包|包子|豆浆/, '鲜肉包和豆浆'],
  [/汤面/, '青菜汤面'], [/米线/, '菌菇米线'], [/馄饨/, '小馄饨'], [/排骨汤/, '冬瓜排骨汤'],
  [/花卷/, '葱油花卷'], [/牛腩饭/, '土豆牛腩饭'], [/鱼粉/, '酸汤鱼粉'],
  [/饺子|水饺/, '荠菜水饺'], [/鸡排饭/, '照烧鸡排饭'], [/玉米汤/, '玉米浓汤'],
]

// Only a concrete order can be unavailable. Waiting for a friend, asking
// what's on offer, or wanting a light meal are not missing menu items.
export function dishRequest(text: string) {
  const words = text.replace(/\s+/gu, '')
  const named = dishes.find(dish => words.includes(dish))
  if (named) return { request: named, item: named }
  const unknown = words.match(/(?:龙虾|牛肉|鸡肉|猪肉|叉烧|鳗鱼|海鲜|排骨|红烧肉|咖喱|豚骨|牛腩|西红柿鸡蛋)(?:盖浇饭|盖饭|炒饭|饭|拉面|汤面|面|粉|汤|粥|水饺|饺子)/u)?.[0]
  if (unknown) return { request: unknown, item: unknown }
  for (const [pattern, item] of aliases) {
    const request = words.match(pattern)?.[0]
    if (request) return { request, item }
  }
}

// First match the student's current preference, then their usual habits.
// This ranks actual dishes at the window, never predicts future availability.
const preferences: [RegExp, RegExp][] = [
  [/清淡|清爽|少油|不油|素食|蔬菜|吃素|素的/, /青菜|南瓜|小米粥|花卷|玉米浓汤/],
  [/清淡|少吃|少点|垫|别太撑|简单|轻食|少量|不太饿/, /粥|茶叶蛋|青菜|南瓜|汤$|馄饨/],
  [/面食|面条|汤面|米线|米粉/, /面|米线|鱼粉|馄饨|水饺|花卷/],
  [/热|暖|汤|带水/, /汤|粥|米线|馄饨|水饺|豆浆/],
  [/喝汤|热汤|带汤|有汤|碗汤|汤水|汤类/, /汤|米线|馄饨|鱼粉/],
  [/吃饱|顶饱|管饱|吃肉|饿坏|米饭|主食|能量/, /饭|肉包|饺|饼|面/],
  [/蛋白|肉类|荤菜/, /肉|蛋|鱼|鸡排|排骨|牛腩/],
]

function preferenceScore(text: string, dish: string) {
  return preferences.filter(([want, match]) => want.test(text) && match.test(dish)).length
}

export function chooseMeal(menu: string[], step: ScheduleStep, habits: string, seed: number) {
  const note = typeof step.args.meal_note === 'string' ? step.args.meal_note : ''
  const intent = dishRequest(note) ?? dishRequest(step.note ?? '')
  const wishes = note + ' ' + (step.note ?? '')
  const score = (dish: string) => preferenceScore(wishes, dish) * (preferences.length + 1) + preferenceScore(habits, dish)
  const best = Math.max(...menu.map(score))
  const options = menu.filter(dish => score(dish) === best)
  const pinned = step.args.served_dish
  const dish = intent && menu.includes(intent.item) ? intent.item
    : typeof pinned === 'string' && menu.includes(pinned) ? pinned : options[seed % options.length]
  return { dish, ...(intent && { requestedDish: intent.request }), ...(intent && intent.item !== dish && { substituted: true }) }
}
