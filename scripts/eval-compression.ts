import fs from 'node:fs'
import path from 'node:path'
import { dialogueGist } from '../server/dialogueRecall'
import { compressDialogueQaPreserving } from '../server/retrieval/dialogueCompressor'

interface DialogueLine {
  speakerId: string
  speakerName: string
  text: string
  round: number
  tick: number
}

interface DialogueRecord {
  seed: number
  id: string
  day: number
  tick: number
  locale: string
  initiatorId: string
  responderId: string
  lines: DialogueLine[]
}

const QUESTION_RE = /[？?]|吗$|呢$/
const FILLER_RE = /^(?:嗯|哦|好的?|行|没事|没关系|谢谢(?:啊)?|谢啦|不客气|那?我先走[了啦]|回头见|再见|你好|嗨)[。！？?!…]*$/
const ENTITY_PATTERNS: RegExp[] = [
  /《[^》]+》/g,
  /图书馆|食堂|镜湖|操场|教学楼|花房|咖啡厅|寝室|宿舍/g,
  /摄影展|读书会|跑团|讲座|拿铁|牛腩饭|小馄饨|菌菇米线|青菜汤面|酸汤鱼粉|荠菜水饺|椒盐南瓜|冬瓜排骨汤|番茄鸡蛋盖饭|小米粥|玉米浓汤|苔藓|青苔|水样|采样书?|草图|边界条件|叶绿体|植物图鉴|白板|窗子海报/g,
]

function extractEntities(text: string): string[] {
  const found = new Set<string>()
  for (const re of ENTITY_PATTERNS) {
    for (const m of text.matchAll(re)) found.add(m[0])
  }
  return [...found]
}

function contentBigrams(text: string): Set<string> {
  const cleaned = text.replace(/^(?:早上好|早安|早|你好|嗨|嗯|哦|对了|好巧)[，,！!。\s]+/, '')
  const runs = cleaned.match(/[\u4e00-\u9fff]+/g) ?? []
  const set = new Set<string>()
  for (const run of runs) {
    const chars = [...run]
    for (let i = 0; i + 1 < chars.length; i++) set.add(chars[i] + chars[i + 1])
  }
  return set
}

function evaluateGist(lines: DialogueLine[], selfId: string, gist: string) {
  const rawText = lines.map(l => l.text).join(' ')
  const entities = extractEntities(rawText)
  const keptEntities = entities.filter(e => gist.includes(e))

  // Find substantive Q&A pairs in the dialogue
  const qaAnswers: string[] = []
  for (let i = 1; i < lines.length; i++) {
    if (QUESTION_RE.test(lines[i - 1].text) && lines[i].speakerId !== lines[i - 1].speakerId && !FILLER_RE.test(lines[i].text)) {
      qaAnswers.push(lines[i].text)
    }
  }

  let bestAnswerRetention = 0
  let answerTruncated = false
  if (qaAnswers.length > 0) {
    const gistBigrams = contentBigrams(gist)
    for (const ans of qaAnswers) {
      const ansBigrams = contentBigrams(ans)
      if (ansBigrams.size === 0) continue
      let hit = 0
      for (const bg of ansBigrams) if (gistBigrams.has(bg)) hit++
      bestAnswerRetention = Math.max(bestAnswerRetention, hit / ansBigrams.size)
    }
    // Check if any answer segment in gist ends with ellipsis truncation
    const parts = gist.split(' / ')
    const answerParts = parts.filter(p => p.includes('陈述 · '))
    answerTruncated = answerParts.length > 0 && answerParts.every(p => p.endsWith('…'))
  }

  return {
    rawChars: rawText.length,
    gistChars: gist.length,
    compressionRatio: rawText.length > 0 ? gist.length / rawText.length : 0,
    entityCount: entities.length,
    entityRetention: entities.length > 0 ? keptEntities.length / entities.length : 1,
    hasQa: qaAnswers.length > 0,
    bestAnswerRetention,
    answerTruncated,
    within110Limit: gist.length <= 110,
  }
}

function main() {
  const root = process.cwd()
  const runDirs = [
    'formal-v1-llm-baseline-d3',
    'formal-v1-llm-hybrid-d3',
    'formal-share-high-llm-baseline-d3',
  ]

  const allDialogues: Array<{ run: string; rec: DialogueRecord }> = []
  for (const dir of runDirs) {
    const file = path.join(root, 'docs', 'eval-results', dir, 'dialogues.json')
    const data = JSON.parse(fs.readFileSync(file, 'utf-8')) as DialogueRecord[]
    for (const rec of data) allDialogues.push({ run: dir, rec })
  }

  const strategies = ['baseline', 'qa-preserving'] as const
  const metricsByStrategy: Record<string, Array<ReturnType<typeof evaluateGist>>> = {
    baseline: [],
    'qa-preserving': [],
  }
  const cases: Array<Record<string, unknown>> = []

  for (const { run, rec } of allDialogues) {
    const simpleLines = rec.lines.map(l => ({ speakerId: l.speakerId, text: l.text }))
    const baseGist = dialogueGist(simpleLines, rec.initiatorId, 'baseline') ?? ''
    const qaGist = compressDialogueQaPreserving(simpleLines, rec.initiatorId) ?? ''

    const baseEval = evaluateGist(rec.lines, rec.initiatorId, baseGist)
    const qaEval = evaluateGist(rec.lines, rec.initiatorId, qaGist)
    metricsByStrategy.baseline.push(baseEval)
    metricsByStrategy['qa-preserving'].push(qaEval)

    cases.push({
      run,
      id: rec.id,
      day: rec.day,
      locale: rec.locale,
      turns: rec.lines.length,
      baseline: { gist: baseGist, ...baseEval },
      'qa-preserving': { gist: qaGist, ...qaEval },
    })
  }

  const summarize = (rows: Array<ReturnType<typeof evaluateGist>>) => {
    const qaRows = rows.filter(r => r.hasQa)
    const entRows = rows.filter(r => r.entityCount > 0)
    const avg = (arr: number[]) => arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(4)) : 0
    return {
      dialogues: rows.length,
      qaDialogues: qaRows.length,
      avgGistChars: avg(rows.map(r => r.gistChars)),
      avgCompressionRatio: avg(rows.map(r => r.compressionRatio)),
      bestAnswerBigramRetention: avg(qaRows.map(r => r.bestAnswerRetention)),
      answerFullTruncationRate: avg(qaRows.map(r => (r.answerTruncated ? 1 : 0))),
      entityRetentionRate: avg(entRows.map(r => r.entityRetention)),
      within110LimitRate: avg(rows.map(r => (r.within110Limit ? 1 : 0))),
    }
  }

  const summary = {
    totalDialogues: allDialogues.length,
    runs: runDirs,
    strategies: {
      baseline: summarize(metricsByStrategy.baseline),
      'qa-preserving': summarize(metricsByStrategy['qa-preserving']),
    },
  }

  const outDir = path.join(root, 'docs', 'eval-results', 'compression-ablation')
  fs.mkdirSync(outDir, { recursive: true })
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf-8')
  fs.writeFileSync(path.join(outDir, 'case_comparisons.json'), JSON.stringify(cases, null, 2), 'utf-8')

  const csvLines = [
    'strategy,dialogues,avgGistChars,avgCompressionRatio,bestAnswerBigramRetention,answerFullTruncationRate,entityRetentionRate,within110LimitRate',
    ...strategies.map(s => {
      const r = summary.strategies[s]
      return [s, r.dialogues, r.avgGistChars, r.avgCompressionRatio, r.bestAnswerBigramRetention, r.answerFullTruncationRate, r.entityRetentionRate, r.within110LimitRate].join(',')
    }),
  ]
  fs.writeFileSync(path.join(outDir, 'metrics.csv'), csvLines.join('\n') + '\n', 'utf-8')

  console.log(JSON.stringify(summary, null, 2))
}

main()
