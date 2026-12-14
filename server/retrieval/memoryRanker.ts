import { TICKS_PER_DAY } from '../../src/shared/simContracts'

export type MemoryStrategy = 'baseline' | 'hybrid'

export interface MemoryCandidate {
  priority: number
  day: number
  tick: number
  text: string
  /** Optional semantic salience hint in [0, 1]; falls back to priority-based importance. */
  importance?: number
}

export interface RankContext {
  day: number
  tick?: number
  query: string
  weights?: {
    relevance: number
    recency: number
    importance: number
  }
  /** Exponential decay half-life in campus hours (default: 24h). */
  halfLifeHours?: number
}

export interface RankedMemoryCandidate extends MemoryCandidate {
  score: number
  relevance: number
  recency: number
  importance: number
}

const DEFAULT_WEIGHTS = { relevance: 0.45, recency: 0.25, importance: 0.30 }
const DEFAULT_HALF_LIFE_HOURS = 24
const BM25_K1 = 1.5
const BM25_B = 0.75

export function resolveMemoryStrategy(explicit?: MemoryStrategy): MemoryStrategy {
  if (explicit === 'baseline' || explicit === 'hybrid') return explicit
  const envVal = process.env.CAMPUS_MEMORY_STRATEGY?.trim().toLowerCase()
  return envVal === 'hybrid' ? 'hybrid' : 'baseline'
}

/**
 * Lightweight tokenizer for Chinese + English campus memory text.
 * Emits lowercased ASCII words and CJK character unigrams + bigrams so entity names
 * (e.g. "摄影展", "桂花生椰拿铁", "草坪歌会") match reliably without external NLP dependencies.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  const normalized = text.toLowerCase()

  const latinMatches = normalized.match(/[a-z0-9_]+/g)
  if (latinMatches) {
    for (const word of latinMatches) tokens.push(word)
  }

  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g)
  if (cjkRuns) {
    for (const run of cjkRuns) {
      const chars = Array.from(run)
      for (let i = 0; i < chars.length; i++) {
        tokens.push(chars[i])
        if (i + 1 < chars.length) tokens.push(chars[i] + chars[i + 1])
      }
    }
  }

  return tokens
}

function defaultImportance(priority: number): number {
  if (priority <= -2) return 1.0
  if (priority === -1) return 0.98
  switch (priority) {
    case 0: return 0.92
    case 1: return 0.85
    case 2: return 0.65
    case 3: return 0.48
    default: return 0.3
  }
}

function recencyScore(candidateDay: number, candidateTick: number, currentDay: number, currentTick: number, halfLifeHours: number): number {
  const currentSlot = (currentDay - 1) * TICKS_PER_DAY + currentTick
  const candidateSlot = (candidateDay - 1) * TICKS_PER_DAY + candidateTick
  const deltaSlots = Math.max(0, currentSlot - candidateSlot)
  const deltaHours = deltaSlots / 6 // 10 minutes per tick -> 6 ticks per hour
  return Math.pow(0.5, deltaHours / halfLifeHours)
}

function computeBm25Scores(queryTokens: string[], docs: string[][]): number[] {
  const n = docs.length
  if (n === 0 || queryTokens.length === 0) return docs.map(() => 0)

  const uniqueQuery = [...new Set(queryTokens)]
  const df = new Map<string, number>()
  const docTermFreqs = docs.map(tokens => {
    const tf = new Map<string, number>()
    for (const tok of tokens) tf.set(tok, (tf.get(tok) ?? 0) + 1)
    for (const tok of tf.keys()) df.set(tok, (df.get(tok) ?? 0) + 1)
    return tf
  })

  const totalLen = docs.reduce((sum, d) => sum + d.length, 0)
  const avgdl = totalLen > 0 ? totalLen / n : 1

  const rawScores = docs.map((tokens, idx) => {
    const tf = docTermFreqs[idx]
    const dl = tokens.length
    let score = 0
    for (const term of uniqueQuery) {
      const freq = tf.get(term) ?? 0
      if (freq === 0) continue
      const docFreq = df.get(term) ?? 0
      const idf = Math.log(1 + (n - docFreq + 0.5) / (docFreq + 0.5))
      const denom = freq + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl))
      score += idf * ((freq * (BM25_K1 + 1)) / denom)
    }
    return score
  })

  const maxScore = Math.max(...rawScores)
  if (maxScore <= 0) return rawScores.map(() => 0)
  return rawScores.map(s => s / maxScore)
}

export function rankBaseline<T extends MemoryCandidate>(candidates: readonly T[]): T[] {
  return [...candidates].sort((a, b) => a.priority - b.priority || b.day - a.day || b.tick - a.tick)
}

/**
 * Generative Agents style tri-factor memory ranking:
 * score = w_rel * BM25_norm + w_rec * exp_decay + w_imp * importance
 */
export function rankHybrid<T extends MemoryCandidate>(candidates: readonly T[], context: RankContext): (T & RankedMemoryCandidate)[] {
  if (candidates.length === 0) return []

  const weights = context.weights ?? DEFAULT_WEIGHTS
  const halfLifeHours = context.halfLifeHours ?? DEFAULT_HALF_LIFE_HOURS
  const currentTick = context.tick ?? (TICKS_PER_DAY - 1)

  const queryTokens = tokenize(context.query)
  const docTokens = candidates.map(c => tokenize(c.text))
  const relevances = computeBm25Scores(queryTokens, docTokens)

  const ranked = candidates.map((candidate, idx) => {
    const relevance = relevances[idx]
    const recency = recencyScore(candidate.day, candidate.tick, context.day, currentTick, halfLifeHours)
    const importance = candidate.importance ?? defaultImportance(candidate.priority)
    const score = weights.relevance * relevance + weights.recency * recency + weights.importance * importance
    return {
      ...candidate,
      score,
      relevance,
      recency,
      importance,
    }
  })

  ranked.sort((a, b) => {
    const aPinned = a.priority <= -1 ? 0 : 1
    const bPinned = b.priority <= -1 ? 0 : 1
    if (aPinned !== bPinned) return aPinned - bPinned
    if (aPinned === 0 && a.priority !== b.priority) return a.priority - b.priority
    return (Math.abs(b.score - a.score) > 1e-9 ? b.score - a.score : 0)
      || a.priority - b.priority
      || b.day - a.day
      || b.tick - a.tick
  })

  return ranked
}
