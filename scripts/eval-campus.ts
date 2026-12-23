/**
 * Campus Town NLP evaluation harness.
 * Supports deterministic offline runs (zero API cost) and real OpenAI-compatible LLM runs (e.g. DeepSeek).
 * Outputs summary.json, metrics.csv, dialogues.json, and decisions.json into .local/eval/ by default.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CampusSimulationEngine } from '../server/engine'
import type { MemoryStrategy } from '../server/retrieval/memoryRanker'
import type { ActiveChatSession } from '../server/socialStore'
import { TICKS_PER_DAY, type DecisionEntry, type StudentGoal } from '../src/shared/simContracts'

type EvalMode = 'offline' | 'llm'

interface PersonaOverride {
  studentId: string
  patch: { initiative?: number; receptivity?: number }
}

interface CliOptions {
  mode: EvalMode
  memoryStrategy: MemoryStrategy
  days: number
  seeds: number[]
  startTick: number
  tag: string
  outDir: string
  concurrency?: number
  personaOverrides: PersonaOverride[]
}

interface TransferRecord {
  id: string
  to: string
  from: string
  hops: number
  day: number
  tick: number
}

interface LlmPurposeSummary {
  calls: number
  succeeded: number
  timeouts: number
  failed: number
  cancelled: number
  retries: number
  httpRequests: number
  avgMs: number | null
  maxMs: number
  successRate: number | null
  retryRate: number | null
}

interface SeedRunResult {
  seed: number
  days: number
  wallMs: number
  chats: ActiveChatSession[]
  firstChatIds: Set<string>
  logs: DecisionEntry[]
  goals: StudentGoal[]
  appointments: ReturnType<CampusSimulationEngine['getSocialState']>['appointments']
  transfers: TransferRecord[]
  llmStats: ReturnType<CampusSimulationEngine['getLlmStats']>
}

const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat'

function printHelp() {
  console.log(`Usage: pnpm eval:campus -- [options]

Options:
  --mode=offline|llm     Evaluation mode (default: offline)
  --memory-strategy=baseline|hybrid  Memory retrieval strategy (default: baseline)
  --days=<n>             Campus days per seed (default: 1)
  --seeds=<a,b,c>        Comma-separated integer seeds (default: 1)
  --start-tick=<n>       Starting tick 0..143 (default: 0)
  --tag=<name>           Experiment tag for output naming (default: baseline)
  --out=<dir>            Output directory (default: .local/eval/<tag>-<mode>-<strategy>-d<days>)
  --concurrency=<n>      Max concurrent LLM requests in llm mode (default: env or 3)
  --persona-override=... Override student social tendencies, e.g. student_04:initiative=95,receptivity=95
  --help                 Show this help message

Environment variables (only used when --mode=llm):
  DEEPSEEK_API_KEY       Auto-configures DeepSeek (${DEFAULT_DEEPSEEK_BASE_URL}, ${DEFAULT_DEEPSEEK_MODEL})
  LLM_API_KEY            API key for custom OpenAI-compatible provider
  LLM_BASE_URL           Base URL override (default: ${DEFAULT_DEEPSEEK_BASE_URL})
  LLM_MODEL              Model name override (default: ${DEFAULT_DEEPSEEK_MODEL})
`)
}

function parseArgs(argv: string[]): CliOptions {
  const args = new Map<string, string>()
  for (const raw of argv) {
    if (raw === '--') continue
    if (raw === '--help' || raw === '-h') {
      printHelp()
      process.exit(0)
    }
    const match = raw.match(/^--([a-z-]+)=(.*)$/)
    if (!match) throw new Error(`Unrecognized argument: ${raw}. Use --help for usage.`)
    args.set(match[1], match[2])
  }

  const modeRaw = args.get('mode') ?? 'offline'
  if (modeRaw !== 'offline' && modeRaw !== 'llm') {
    throw new Error(`Invalid --mode="${modeRaw}". Expected "offline" or "llm".`)
  }

  const strategyRaw = args.get('memory-strategy') ?? 'baseline'
  if (strategyRaw !== 'baseline' && strategyRaw !== 'hybrid' && strategyRaw !== 'embedding' && strategyRaw !== 'dual') {
    throw new Error(`Invalid --memory-strategy="${strategyRaw}". Expected "baseline", "hybrid", "embedding", or "dual".`)
  }
  const gistStrategyRaw = args.get('gist-strategy')
  if (gistStrategyRaw !== undefined && gistStrategyRaw !== 'baseline' && gistStrategyRaw !== 'qa-preserving') {
    throw new Error(`Invalid --gist-strategy="${gistStrategyRaw}". Expected "baseline" or "qa-preserving".`)
  }
  if (gistStrategyRaw) process.env.CAMPUS_GIST_STRATEGY = gistStrategyRaw

  const days = Number(args.get('days') ?? '1')
  if (!Number.isInteger(days) || days < 1) {
    throw new Error(`Invalid --days="${args.get('days')}". Expected a positive integer.`)
  }

  const seedsRaw = args.get('seeds') ?? '1'
  const seeds = seedsRaw.split(/[,\s]+/).filter(Boolean).map(s => Number(s))
  if (!seeds.length || seeds.some(n => !Number.isInteger(n))) {
    throw new Error(`Invalid --seeds="${seedsRaw}". Expected comma- or space-separated integers.`)
  }

  const startTick = Number(args.get('start-tick') ?? '0')
  if (!Number.isInteger(startTick) || startTick < 0 || startTick >= TICKS_PER_DAY) {
    throw new Error(`Invalid --start-tick="${args.get('start-tick')}". Expected integer 0..${TICKS_PER_DAY - 1}.`)
  }

  const tag = (args.get('tag') ?? 'baseline').replace(/[^a-zA-Z0-9._-]/g, '_')
  const outDir = resolve(args.get('out') ?? `.local/eval/${tag}-${modeRaw}-${strategyRaw}-d${days}`)

  const concurrencyRaw = args.get('concurrency')
  let concurrency: number | undefined
  if (concurrencyRaw !== undefined) {
    concurrency = Number(concurrencyRaw)
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error(`Invalid --concurrency="${concurrencyRaw}". Expected a positive integer.`)
    }
  }

  const overridesRaw = args.get('persona-override')
  const personaOverrides: PersonaOverride[] = []
  if (overridesRaw) {
    for (const entry of overridesRaw.split(';').map(s => s.trim()).filter(Boolean)) {
      const [studentId, rest] = entry.split(':', 2)
      if (!studentId || !rest) throw new Error(`Invalid --persona-override entry "${entry}". Expected student_04:initiative=95,receptivity=95`)
      const patch: { initiative?: number; receptivity?: number } = {}
      for (const kv of rest.split(',').map(s => s.trim()).filter(Boolean)) {
        const [k, v] = kv.split('=', 2)
        const num = Number(v)
        if ((k !== 'initiative' && k !== 'receptivity') || !Number.isInteger(num) || num < 0 || num > 100) {
          throw new Error(`Invalid persona field "${kv}". Expected initiative/receptivity in 0..100.`)
        }
        patch[k] = num
      }
      personaOverrides.push({ studentId: studentId.trim(), patch })
    }
  }

  return { mode: modeRaw, memoryStrategy: strategyRaw, days, seeds, startTick, tag, outDir, concurrency, personaOverrides }
}

function seeded(value: number) {
  return () => (value = (Math.imul(1664525, value) + 1013904223) >>> 0) / 4294967296
}

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? +(numerator / denominator).toFixed(4) : null
}

function isLocalUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase()
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]'
  } catch {
    return false
  }
}

function loadDotEnv(filePath = resolve('.env')): Record<string, string> {
  const loaded: Record<string, string> = {}
  if (!existsSync(filePath)) return loaded
  const content = readFileSync(filePath, 'utf8')
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    let val = line.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    if (key) loaded[key] = val
  }
  return loaded
}

function resolveLlmEnv(concurrency?: number): { env: Record<string, string | undefined>; meta: { baseUrl: string; model: string; maxConcurrency: number } } {
  const dotEnv = loadDotEnv()
  const readEnv = (k: string) => process.env[k] || dotEnv[k]
  const apiKey = readEnv('LLM_API_KEY') || readEnv('DEEPSEEK_API_KEY') || readEnv('OPENAI_API_KEY')
  const baseUrl = readEnv('LLM_BASE_URL') || (readEnv('OPENAI_API_KEY') && !readEnv('DEEPSEEK_API_KEY')
    ? 'https://api.openai.com/v1' : DEFAULT_DEEPSEEK_BASE_URL)
  const model = readEnv('LLM_MODEL') || (readEnv('OPENAI_API_KEY') && !readEnv('DEEPSEEK_API_KEY')
    ? 'gpt-4o-mini' : DEFAULT_DEEPSEEK_MODEL)
  const maxConcurrency = concurrency ?? (Number(readEnv('LLM_MAX_CONCURRENCY')) || 3)

  if (!apiKey && !isLocalUrl(baseUrl)) {
    throw new Error(
      `Missing API key for --mode=llm (${baseUrl}). Set DEEPSEEK_API_KEY or LLM_API_KEY in your shell or .env file.`
    )
  }

  const env: Record<string, string | undefined> = {
    LLM_BASE_URL: baseUrl,
    LLM_MODEL: model,
    LLM_MAX_CONCURRENCY: String(maxConcurrency),
  }
  if (apiKey) env.LLM_API_KEY = apiKey

  return { env, meta: { baseUrl, model, maxConcurrency } }
}

function computeDistinct(texts: string[]) {
  const unigrams: string[] = []
  const bigrams: string[] = []
  let totalChars = 0

  for (const raw of texts) {
    const trimmed = raw.trim()
    totalChars += trimmed.length
    // Strip punctuation and whitespace for character-level Distinct-1/2 (robust for Chinese text).
    const clean = trimmed.replace(/[\s\p{P}\p{S}]+/gu, '')
    const chars = Array.from(clean)
    for (let i = 0; i < chars.length; i++) {
      unigrams.push(chars[i])
      if (i + 1 < chars.length) bigrams.push(chars[i] + chars[i + 1])
    }
  }

  return {
    totalUtterances: texts.length,
    meanUtteranceLen: ratio(totalChars, texts.length),
    distinct1: ratio(new Set(unigrams).size, unigrams.length),
    distinct2: ratio(new Set(bigrams).size, bigrams.length),
  }
}

function aggregateLlmStats(runs: SeedRunResult[]) {
  const byPurpose = new Map<string, {
    calls: number; succeeded: number; timeouts: number; failed: number
    cancelled: number; retries: number; httpRequests: number; totalMs: number; maxMs: number
  }>()

  const add = (key: string, row: SeedRunResult['llmStats'][number]) => {
    const acc = byPurpose.get(key) ?? {
      calls: 0, succeeded: 0, timeouts: 0, failed: 0, cancelled: 0,
      retries: 0, httpRequests: 0, totalMs: 0, maxMs: 0,
    }
    acc.calls += row.calls
    acc.succeeded += row.succeeded
    acc.timeouts += row.timeouts
    acc.failed += row.failed
    acc.cancelled += row.cancelled
    acc.retries += row.retries
    acc.httpRequests += row.httpRequests
    acc.totalMs += row.avgMs * row.calls
    acc.maxMs = Math.max(acc.maxMs, row.maxMs)
    byPurpose.set(key, acc)
  }

  for (const run of runs) {
    for (const row of run.llmStats) {
      add('all', row)
      add(row.purpose, row)
    }
  }

  const format = (key: string): LlmPurposeSummary => {
    const acc = byPurpose.get(key)
    if (!acc) {
      return {
        calls: 0, succeeded: 0, timeouts: 0, failed: 0, cancelled: 0,
        retries: 0, httpRequests: 0, avgMs: null, maxMs: 0, successRate: null, retryRate: null,
      }
    }
    return {
      calls: acc.calls,
      succeeded: acc.succeeded,
      timeouts: acc.timeouts,
      failed: acc.failed,
      cancelled: acc.cancelled,
      retries: acc.retries,
      httpRequests: acc.httpRequests,
      avgMs: acc.calls ? Math.round(acc.totalMs / acc.calls) : null,
      maxMs: acc.maxMs,
      successRate: ratio(acc.succeeded, acc.calls),
      retryRate: ratio(acc.retries, acc.calls),
    }
  }

  return {
    all: format('all'),
    plan: format('plan'),
    social: format('social'),
    dream: format('dream'),
  }
}

function summarize(runs: SeedRunResult[]) {
  const days = runs.reduce((n, r) => n + r.days, 0)
  const chats = runs.flatMap(r => r.chats)
  const first = runs.flatMap(r => r.chats.filter(c => r.firstChatIds.has(c.id)))
  const openingTypes = new Set(chats.map(c => c.lines[0]?.text ?? '')).size
  const logs = runs.flatMap(r => r.logs)
  const countLog = (title: string) => logs.filter(l => l.title === title).length
  const fallbackLogs = logs.filter(l =>
    l.source === 'fallback' || Boolean(l.fallback) || l.title.includes('回退') || l.title.includes('兜底')
  ).length
  const goals = runs.flatMap(r => r.goals)
  const appointments = runs.flatMap(r => r.appointments)
  const transfers = runs.flatMap(r => r.transfers)

  const attempts = countLog('尝试搭话')
  const declined = countLog('婉拒搭话')
  const invitations = countLog('发出邀约')
  const accepted = countLog('接受邀约')
  const completedGoals = goals.filter(g => g.status === 'completed').length
  const shortTerm = goals.filter(g => g.kind === 'opportunity')
  const utterances = chats.flatMap(c => c.lines.map(line => line.text))
  const textMetrics = computeDistinct(utterances)
  const llm = aggregateLlmStats(runs)

  return {
    days,
    wallSeconds: +(runs.reduce((n, r) => n + r.wallMs, 0) / 1000).toFixed(2),
    chats: chats.length,
    chatsPerDay: ratio(chats.length, days),
    openingTypes,
    repeatedOpeningRate: ratio(chats.length - openingTypes, chats.length),
    firstChats: first.length,
    meanFirstLines: ratio(first.reduce((n, c) => n + c.lines.length, 0), first.length),
    maxFirstLines: Math.max(0, ...first.map(c => c.lines.length)),
    firstInvites: first.filter(c => c.attemptedInvitation || c.appointmentIds.length).length,
    passed: countLog('放弃搭话'),
    attempts,
    declined,
    refusalRate: ratio(declined, attempts),
    invitations,
    appointments: appointments.length,
    acceptanceRate: ratio(accepted, invitations),
    fulfilled: appointments.filter(a => a.status === 'completed').length,
    heardOnce: transfers.filter(p => p.hops === 1).length,
    heardTwice: transfers.filter(p => p.hops === 2).length,
    verified: countLog('消息已核实'),
    goals: goals.length,
    completed: completedGoals,
    completionRate: ratio(completedGoals, goals.length),
    opportunities: shortTerm.length,
    completedOpportunities: shortTerm.filter(g => g.status === 'completed').length,
    fallbackLogs,
    ...textMetrics,
    llmCalls: llm.all.calls,
    llmSuccessRate: llm.all.successRate,
    llmTimeouts: llm.all.timeouts,
    llmFailed: llm.all.failed,
    llmRetries: llm.all.retries,
    llmAvgMs: llm.all.avgMs,
    llmMaxMs: llm.all.maxMs,
    llmByPurpose: llm,
  }
}

async function runSeed(options: CliOptions, seed: number, llmEnv?: Record<string, string | undefined>): Promise<SeedRunResult> {
  const start = performance.now()
  const engine = await CampusSimulationEngine.create({
    sparse: true,
    startTick: options.startTick,
    env: options.mode === 'llm' ? (llmEnv ?? {}) : {},
    automaticRecording: false,
    stateDir: null,
    recordingsDir: null,
    rng: seeded(seed),
    ...(options.mode === 'offline' ? { fetchImpl: async () => { throw new Error('Offline mode forbids network requests') } } : {}),
  })

  for (const ov of options.personaOverrides) {
    await engine.updatePersona(ov.studentId, ov.patch)
  }

  const chats = new Map<string, ActiveChatSession>()
  const firstChatIds = new Set<string>()
  const seenPairs = new Set<string>()
  const logs = new Set<DecisionEntry>()
  const goals = new Map<string, StudentGoal>()
  const transfers = new Map<string, TransferRecord>()
  const totalTicks = TICKS_PER_DAY * options.days

  const collectSnapshot = () => {
    for (const chat of engine.getSocialState().activeChats) {
      const pair = [chat.initiatorId, chat.responderId].sort().join('-')
      if (!seenPairs.has(pair)) firstChatIds.add(chat.id)
      seenPairs.add(pair)
      chats.set(chat.id, chat)
    }
    for (const student of engine.students) {
      for (const entry of student.decisionLog ?? []) logs.add(entry)
      for (const goal of student.goals ?? []) goals.set(goal.id, goal)
      for (const fact of student.knownFacts ?? []) {
        if (fact.status === 'heard' && fact.fromId) {
          transfers.set(`${student.id}/${fact.id}`, {
            id: fact.id,
            to: student.id,
            from: fact.fromId,
            hops: fact.hops,
            day: fact.day,
            tick: fact.tick,
          })
        }
      }
    }
  }

  try {
    for (let step = 0; step < totalTicks; step++) {
      collectSnapshot()
      await engine.stepTick()
      if (options.mode === 'llm' && (step + 1) % 12 === 0) {
        const elapsedSec = ((performance.now() - start) / 1000).toFixed(1)
        console.log(`[seed=${seed}] tick ${step + 1}/${totalTicks} (${elapsedSec}s)`)
      }
    }
    collectSnapshot()

    return {
      seed,
      days: options.days,
      wallMs: Math.round(performance.now() - start),
      chats: [...chats.values()],
      firstChatIds,
      logs: [...logs],
      goals: [...goals.values()],
      appointments: engine.getSocialState().appointments,
      transfers: [...transfers.values()],
      llmStats: engine.getLlmStats(),
    }
  } finally {
    engine.dispose()
  }
}

function toCsv(rows: Record<string, unknown>[], columns: string[]): string {
  const escape = (value: unknown) => {
    if (value === null || value === undefined) return ''
    const str = String(value)
    return /[",\n\r]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str
  }
  return [
    columns.join(','),
    ...rows.map(row => columns.map(col => escape(row[col])).join(',')),
  ].join('\n') + '\n'
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const llmResolved = options.mode === 'llm' ? resolveLlmEnv(options.concurrency) : undefined
  const prevMemoryStrategy = process.env.CAMPUS_MEMORY_STRATEGY
  process.env.CAMPUS_MEMORY_STRATEGY = options.memoryStrategy

  const runs: SeedRunResult[] = []
  try {
    for (const seed of options.seeds) {
      runs.push(await runSeed(options, seed, llmResolved?.env))
    }
  } finally {
    if (prevMemoryStrategy === undefined) delete process.env.CAMPUS_MEMORY_STRATEGY
    else process.env.CAMPUS_MEMORY_STRATEGY = prevMemoryStrategy
  }

  const overall = summarize(runs)
  const perSeed = runs.map(run => ({ seed: run.seed, ...summarize([run]) }))

  mkdirSync(options.outDir, { recursive: true })

  const summaryPayload = {
    meta: {
      tag: options.tag,
      mode: options.mode,
      memoryStrategy: options.memoryStrategy,
      days: options.days,
      seeds: options.seeds,
      startTick: options.startTick,
      generatedAt: new Date().toISOString(),
      ...(options.personaOverrides.length ? { personaOverrides: options.personaOverrides } : {}),
      ...(llmResolved ? { llm: llmResolved.meta } : {}),
    },
    overall,
    perSeed,
    transfers: runs.flatMap(r => r.transfers.map(t => ({ seed: r.seed, ...t }))),
  }
  writeFileSync(resolve(options.outDir, 'summary.json'), JSON.stringify(summaryPayload, null, 2), 'utf8')

  const csvColumns = [
    'scope', 'tag', 'mode', 'memoryStrategy', 'days', 'wallSeconds',
    'chats', 'chatsPerDay', 'openingTypes', 'repeatedOpeningRate',
    'firstChats', 'meanFirstLines', 'maxFirstLines', 'firstInvites',
    'attempts', 'declined', 'refusalRate', 'invitations', 'appointments', 'acceptanceRate', 'fulfilled',
    'heardOnce', 'heardTwice', 'verified', 'goals', 'completed', 'completionRate',
    'fallbackLogs', 'totalUtterances', 'meanUtteranceLen', 'distinct1', 'distinct2',
    'llmCalls', 'llmSuccessRate', 'llmTimeouts', 'llmFailed', 'llmRetries', 'llmAvgMs', 'llmMaxMs',
  ]
  const csvRows = [
    { scope: 'overall', tag: options.tag, mode: options.mode, memoryStrategy: options.memoryStrategy, ...overall },
    ...perSeed.map(row => ({ scope: `seed_${row.seed}`, tag: options.tag, mode: options.mode, memoryStrategy: options.memoryStrategy, ...row })),
  ]
  writeFileSync(resolve(options.outDir, 'metrics.csv'), toCsv(csvRows, csvColumns), 'utf8')

  const dialoguesPayload = runs.flatMap(run =>
    run.chats.map(chat => ({
      seed: run.seed,
      id: chat.id,
      day: chat.day,
      tick: chat.startTick,
      locale: chat.locale,
      initiatorId: chat.initiatorId,
      responderId: chat.responderId,
      isFirstChat: run.firstChatIds.has(chat.id),
      attemptedInvitation: chat.attemptedInvitation,
      appointmentIds: chat.appointmentIds,
      lines: chat.lines,
    }))
  )
  writeFileSync(resolve(options.outDir, 'dialogues.json'), JSON.stringify(dialoguesPayload, null, 2), 'utf8')

  const decisionsPayload = runs.map(run => ({
    seed: run.seed,
    count: run.logs.length,
    entries: run.logs,
  }))
  writeFileSync(resolve(options.outDir, 'decisions.json'), JSON.stringify(decisionsPayload, null, 2), 'utf8')

  console.log(JSON.stringify({
    outDir: options.outDir,
    tag: options.tag,
    mode: options.mode,
    memoryStrategy: options.memoryStrategy,
    overall: {
      days: overall.days,
      chats: overall.chats,
      repeatedOpeningRate: overall.repeatedOpeningRate,
      distinct1: overall.distinct1,
      distinct2: overall.distinct2,
      refusalRate: overall.refusalRate,
      acceptanceRate: overall.acceptanceRate,
      completionRate: overall.completionRate,
      llmCalls: overall.llmCalls,
      llmSuccessRate: overall.llmSuccessRate,
      llmAvgMs: overall.llmAvgMs,
    },
  }, null, 2))
}

await main()
