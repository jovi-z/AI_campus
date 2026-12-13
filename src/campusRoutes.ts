/** Distances use the generator's topology minutes. Every point is in unfolded map units. */
export type Point = [number, number]

export interface CampusLocale {
  id: string
  name: string
  category: string
  indoor: boolean
  bounds?: { x: number; y: number; width: number; height: number }
  arrival_node: string
  props: { id: string; name: string; definition: string; position?: Point }[]
}

interface CampusNode {
  id: string
  x: number
  y: number
  space: string
  locale: string
}

interface CampusEdge {
  id: string
  from: string
  to: string
  minutes: number
  polyline: Point[]
}

type DistanceMatrix = Record<string, Record<string, number>>

export interface CampusTopology {
  schema_version: number
  map_id: string
  map_hash: string
  locales: CampusLocale[]
  nodes: CampusNode[]
  edges: CampusEdge[]
  minutes: DistanceMatrix
  slots_5min: DistanceMatrix
  slots_10min: DistanceMatrix
}

interface Edge extends CampusEdge {
  lengths: number[]
}

// Fractions always measure from edge.from, even when walking in reverse.
interface Leg { edge: Edge; start: number; end: number }
interface Step { node: string; leg: Leg }

export interface WalkSample {
  position: Point
  locale: string
  edge: Edge
  fraction: number
}

/** Round one entire journey (or the distance still to walk), never individual
 * edges. Any positive distance must occupy at least one simulation tick. */
export function walkingSlots(minutes: number, slotMinutes: number) {
  return minutes === 0 ? 0 : Math.max(1, Math.round(minutes / slotMinutes))
}

/** A resumed walk starts at its interrupted position and rejoins whole-slot timing at the next boundary. */
export function walkProgress(walk: { startRatio: number; startTime: number; endTick: number; totalSlots: number }, time: number) {
  const firstBoundary = Math.min(walk.endTick, Math.floor(walk.startTime) + 1)
  const ratioAt = (tick: number) => 1 - (walk.endTick - tick) / walk.totalSlots
  if (time >= firstBoundary) return Math.min(1, ratioAt(time))
  const span = firstBoundary - walk.startTime
  const phase = span <= 0 ? 1 : Math.max(0, (time - walk.startTime) / span)
  return walk.startRatio + (ratioAt(firstBoundary) - walk.startRatio) * phase
}

const duration = (leg: Leg) => Math.abs(leg.end - leg.start) * leg.edge.minutes

export const routeMinutes = (legs: readonly Leg[]) => legs.reduce((total, leg) => total + duration(leg), 0)

export class CampusRoutes {
  readonly nodes: Map<string, CampusNode>
  readonly locales: Map<string, CampusLocale>
  private adjacency = new Map<string, Step[]>()

  constructor(topology: CampusTopology) {
    this.nodes = new Map(topology.nodes.map(node => [node.id, node]))
    this.locales = new Map(topology.locales.map(locale => [locale.id, locale]))
    for (const node of this.nodes.keys()) this.adjacency.set(node, [])
    for (const raw of topology.edges) {
      const lengths = [0]
      for (let i = 1; i < raw.polyline.length; i++) {
        const [x, y] = raw.polyline[i]
        const [px, py] = raw.polyline[i - 1]
        lengths.push(lengths[i - 1] + Math.hypot(x - px, y - py))
      }
      const edge = { ...raw, lengths }
      this.adjacency.get(edge.from)!.push({ node: edge.to, leg: { edge, start: 0, end: 1 } })
      this.adjacency.get(edge.to)!.push({ node: edge.from, leg: { edge, start: 1, end: 0 } })
    }
  }

  /** Reverse Dijkstra gives the minimum cost via either end when a student is already on an edge. */
  plan(from: string | WalkSample, target: string): Leg[] | undefined {
    const remaining = new Set(this.nodes.keys())
    const distances = new Map([[target, 0]])
    const next = new Map<string, Step>()
    while (remaining.size) {
      let best = Infinity
      let closest: string | undefined
      for (const id of remaining) {
        const distance = distances.get(id) ?? Infinity
        if (distance < best) {
          best = distance
          closest = id
        }
      }
      if (closest === undefined) break
      remaining.delete(closest)
      for (const { node, leg } of this.adjacency.get(closest)!) {
        const candidate = best + leg.edge.minutes
        if (remaining.has(node) && candidate < (distances.get(node) ?? Infinity)) {
          distances.set(node, candidate)
          next.set(node, { node: closest, leg: { edge: leg.edge, start: leg.end, end: leg.start } })
        }
      }
    }

    const legs: Leg[] = []
    let node: string
    if (typeof from === 'string') node = from
    else {
      const { edge, fraction } = from
      const viaA = (distances.get(edge.from) ?? Infinity) + fraction * edge.minutes
      const viaB = (distances.get(edge.to) ?? Infinity) + (1 - fraction) * edge.minutes
      const end = viaA <= viaB ? 0 : 1
      if (end !== fraction) legs.push({ edge, start: fraction, end })
      node = end === 0 ? edge.from : edge.to
    }
    while (node !== target) {
      const step = next.get(node)
      if (!step) return undefined
      legs.push(step.leg)
      node = step.node
    }
    return legs
  }

  /** Sample by elapsed topology minutes, then by arc length within each edge polyline. */
  sample(legs: readonly Leg[], minutes: number): WalkSample | undefined {
    for (const leg of legs) {
      const span = duration(leg)
      if (minutes >= span) {
        minutes -= span
        continue
      }
      const { edge } = leg
      const fraction = leg.start + (leg.end - leg.start) * (minutes / span)
      const { polyline, lengths } = edge
      const distance = fraction * lengths[lengths.length - 1]
      let index = 1
      while (index < lengths.length - 1 && lengths[index] < distance) index++
      const a = polyline[index - 1]
      const b = polyline[index] ?? a
      const weight = (distance - lengths[index - 1]) / (lengths[index] - lengths[index - 1] || 1)
      const position: Point = [a[0] + (b[0] - a[0]) * weight, a[1] + (b[1] - a[1]) * weight]
      const locale = this.nodes.get(fraction < 0.5 ? edge.from : edge.to)!.locale
      return { position, locale, edge, fraction }
    }
    return undefined
  }
}
