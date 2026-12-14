/**
 * Error attribution + LLM-as-a-Judge semantic quality & hallucination analyzer.
 * Reads exported artifacts from scripts/eval-campus.ts (decisions.json, dialogues.json, summary.json)
 * and writes error_analysis.json, judge_results.json, judge_summary.csv, and analysis_report.md.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import {
  analyzeRunErrors,
  formatAnalysisMarkdown,
  summarizeJudgeResults,
  type ExportedDecisionBucket,
  type ExportedDialogue,
  type JudgeDialogueResult,
} from '../server/eval/errorAnalysis'
import { buildJudgeMessages, judgeDialogue } from '../server/eval/llmJudge'

type JudgeMode = 'on' | 'off' | 'dry-run'

interface CliOptions {
  dir: string
  judge: JudgeMode
  judgeModel?: string
  maxSamples?: number
  concurrency: number
}

const DEFAULT_DEEPSEEK_BASE_URL = 'https://api.deepseek.com/v1'
const DEFAULT_DEEPSEEK_MODEL = 'deepseek-chat'

function printHelp() {
  console.log(`Usage: pnpm eval:analyze -- --dir=<eval-output-dir> [options]

Options:
  --dir=<path>           Directory produced by eval:campus (required)
  --judge=on|off|dry-run Run LLM-as-a-Judge evaluation (default: off)
  --judge-model=<name>   Override judge model name (default: deepseek-chat)
  --max-samples=<n>      Limit number of dialogues judged (default: all)
  --concurrency=<n>      Parallel judge requests (default: 3)
  --help                 Show this help message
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

  const dirRaw = args.get('dir')
  if (!dirRaw) throw new Error('Missing required argument --dir=<eval-output-dir>.')
  const dir = resolve(dirRaw)

  const judgeRaw = args.get('judge') ?? 'off'
  if (judgeRaw !== 'on' && judgeRaw !== 'off' && judgeRaw !== 'dry-run') {
    throw new Error(`Invalid --judge="${judgeRaw}". Expected "on", "off", or "dry-run".`)
  }

  const maxSamplesRaw = args.get('max-samples')
  let maxSamples: number | undefined
  if (maxSamplesRaw !== undefined) {
    maxSamples = Number(maxSamplesRaw)
    if (!Number.isInteger(maxSamples) || maxSamples < 1) {
      throw new Error(`Invalid --max-samples="${maxSamplesRaw}". Expected positive integer.`)
    }
  }

  const concurrency = Number(args.get('concurrency') ?? '3')
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid --concurrency="${args.get('concurrency')}". Expected positive integer.`)
  }

  return {
    dir,
    judge: judgeRaw,
    judgeModel: args.get('judge-model'),
    maxSamples,
    concurrency,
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

function resolveJudgeConfig(overrideModel?: string) {
  const dotEnv = loadDotEnv()
  const readEnv = (k: string) => process.env[k] || dotEnv[k]
  const apiKey = readEnv('JUDGE_API_KEY') || readEnv('LLM_API_KEY') || readEnv('DEEPSEEK_API_KEY') || readEnv('OPENAI_API_KEY')
  const baseUrl = readEnv('JUDGE_BASE_URL') || readEnv('LLM_BASE_URL') || DEFAULT_DEEPSEEK_BASE_URL
  const model = overrideModel || readEnv('JUDGE_MODEL') || readEnv('LLM_MODEL') || DEFAULT_DEEPSEEK_MODEL
  if (!apiKey) {
    throw new Error('Missing API key for --judge=on. Set DEEPSEEK_API_KEY or LLM_API_KEY in .env or environment.')
  }
  return { baseUrl, model, apiKey }
}

async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  async function runWorker() {
    while (next < items.length) {
      const idx = next++
      results[idx] = await worker(items[idx], idx)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runWorker()))
  return results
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
  const decisionsPath = resolve(options.dir, 'decisions.json')
  const dialoguesPath = resolve(options.dir, 'dialogues.json')
  if (!existsSync(decisionsPath) || !existsSync(dialoguesPath)) {
    throw new Error(`Expected decisions.json and dialogues.json in ${options.dir}`)
  }

  const decisions = JSON.parse(readFileSync(decisionsPath, 'utf8')) as ExportedDecisionBucket[]
  const dialogues = JSON.parse(readFileSync(dialoguesPath, 'utf8')) as ExportedDialogue[]
  const errorReport = analyzeRunErrors(decisions, dialogues)
  writeFileSync(resolve(options.dir, 'error_analysis.json'), JSON.stringify(errorReport, null, 2), 'utf8')

  const targets = options.maxSamples ? dialogues.slice(0, options.maxSamples) : dialogues
  let judgeResults: JudgeDialogueResult[] | undefined
  let judgeSummary: ReturnType<typeof summarizeJudgeResults> | undefined
  let judgeMeta: { mode: JudgeMode; baseUrl?: string; model?: string; sampled: number } = {
    mode: options.judge,
    sampled: targets.length,
  }

  if (options.judge === 'dry-run') {
    const prompts = targets.map(d => ({ dialogueId: d.id, messages: buildJudgeMessages(d) }))
    writeFileSync(resolve(options.dir, 'judge_dry_run.json'), JSON.stringify(prompts, null, 2), 'utf8')
  } else if (options.judge === 'on') {
    const config = resolveJudgeConfig(options.judgeModel)
    judgeMeta = { mode: 'on', baseUrl: config.baseUrl, model: config.model, sampled: targets.length }
    judgeResults = await mapWithConcurrency(targets, options.concurrency, async (dialogue, idx) => {
      const res = await judgeDialogue(dialogue, config)
      console.log(`[judge ${idx + 1}/${targets.length}] day=${dialogue.day} tick=${dialogue.tick} nat=${res.naturalness} per=${res.personaConsistency} coh=${res.coherence} faith=${res.faithfulness} hallu=${res.hasHallucination ? res.hallucinationType : 'none'}${res.parseError ? ' ERR=' + res.parseError : ''}`)
      return res
    })
    judgeSummary = summarizeJudgeResults(judgeResults)

    writeFileSync(
      resolve(options.dir, 'judge_results.json'),
      JSON.stringify({ meta: judgeMeta, summary: judgeSummary, results: judgeResults }, null, 2),
      'utf8'
    )

    const csvColumns = [
      'seed', 'dialogueId', 'day', 'tick', 'locale', 'isFirstChat',
      'naturalness', 'personaConsistency', 'coherence', 'faithfulness',
      'hasHallucination', 'hallucinationType', 'evidence', 'rationale', 'parseError',
    ]
    writeFileSync(
      resolve(options.dir, 'judge_summary.csv'),
      toCsv(judgeResults as unknown as Record<string, unknown>[], csvColumns),
      'utf8'
    )
  }

  const markdown = formatAnalysisMarkdown(basename(options.dir), errorReport, judgeSummary, judgeResults)
  writeFileSync(resolve(options.dir, 'analysis_report.md'), markdown, 'utf8')

  console.log(JSON.stringify({
    dir: options.dir,
    errorAttribution: {
      totalDecisionEntries: errorReport.totalDecisionEntries,
      planFallbackEntries: errorReport.planning.fallbackEntries,
      planFallbackRate: errorReport.planning.fallbackRate,
      passed: errorReport.socialFunnel.passed,
      declined: errorReport.socialFunnel.declined,
      ruleViolations: errorReport.dialogueChecks.violationCount,
    },
    ...(judgeSummary ? { judge: judgeSummary } : { judge: judgeMeta }),
  }, null, 2))
}

await main()
