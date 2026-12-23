export type GistStrategy = 'baseline' | 'qa-preserving'

export interface GistLine {
  speakerId: string
  text: string
}

const FILLER_RE = /^(?:嗯|哦|好的?|行|没事|没关系|谢谢(?:啊)?|谢啦|不客气|那?我先走[了啦]|回头见|再见|嗯，怎么了|你好|嗨|又碰见了)[。！？?!…]*$/
const QUESTION_RE = /[？?]|吗$|呢$/
const GREETING_PREFIX_RE = /^(?:早上好|早安|早|中午好|晚上好|你好|嗨|嘿|嗯|哦|对了|好巧|同学)[，,！!。.\s]+/
const CONFIRMATION_RE = /(?:^|[，,。])(?:确实|其实)?是我(?:在|要|想|得|的|负责)/
const CORRECTION_RE = /是你(?:在|要|想|的|负责)|你自己(?:在|要|想)/
const CLOSING_RE = /^(?:那?我先|回头见|再见|拜拜|先忙|不打扰)/
const SUBSTANTIVE_FACT_RE = /《[^》]+》|图书馆|食堂|镜湖|操场|教学楼|花房|咖啡厅|摄影展|读书会|跑团|讲座|拿铁|牛腩饭|馄饨|米线|汤面|鱼粉|水饺|南瓜|排骨汤|苔藓|青苔|水样|采样|草图|边界条件|找到了|没找到|还没|去了|没去|周[一二三四五六日]|点见|约[好定]/

export function resolveGistStrategy(explicit?: GistStrategy): GistStrategy {
  if (explicit === 'baseline' || explicit === 'qa-preserving') return explicit
  const envVal = process.env.CAMPUS_GIST_STRATEGY?.trim().toLowerCase()
  return envVal === 'qa-preserving' ? 'qa-preserving' : 'baseline'
}

function toIndirectSpeech(text: string, isSelf: boolean): string {
  const cleaned = text.replace(GREETING_PREFIX_RE, '').trim() || text.trim()
  return cleaned.replace(/《[^》]*》|[我你](?!们|俩)/g, word =>
    word.length > 1 ? word : (word === '我') === isSelf ? '我' : '对方',
  )
}

function truncateClean(text: string, limit: number): string {
  if (text.length <= limit) return text
  // Prefer breaking at punctuation near the end rather than mid-word
  const slice = text.slice(0, limit - 1)
  const punct = Math.max(slice.lastIndexOf('，'), slice.lastIndexOf('。'), slice.lastIndexOf('；'))
  if (punct >= Math.floor(limit * 0.6)) return slice.slice(0, punct) + '…'
  return slice + '…'
}

/**
 * QA-preserving dialogue compressor.
 *
 * Compared to baseline fixed-width truncation (16–23 chars per turn), this strategy:
 * 1. Strips greeting prefixes so character budget goes to substantive content.
 * 2. Prioritizes keeping complete "question -> substantive answer" pairs and factual/appointment conclusions.
 * 3. Allocates asymmetric budgets: concise question (~20 chars) + generous answer (~46 chars)
 *    within the 110-char memory key limit so answers are not truncated mid-clause.
 */
export function compressDialogueQaPreserving(
  lines: readonly GistLine[],
  selfId: string,
  maxTotalChars = 104,
): string | undefined {
  const content = lines.filter((l, i) =>
    l.text && (!FILLER_RE.test(l.text) ||
      (i > 0 && QUESTION_RE.test(lines[i - 1].text) && /^(嗯|好的?|行)[。！!]*$/.test(l.text))),
  )
  if (!content.length) return undefined

  // Priority 1: Explicit attribution correction pair must always be preserved.
  const correctionAt = content.findIndex((l, i) =>
    i > 0 && CONFIRMATION_RE.test(l.text) && CORRECTION_RE.test(content[i - 1].text),
  )
  if (correctionAt > 0) {
    const picked = [content[correctionAt - 1], content[correctionAt]]
    return picked.map(l => {
      const self = l.speakerId === selfId
      const tag = (QUESTION_RE.test(l.text) ? (self ? '我提问' : '对方提问') : (self ? '我陈述' : '对方陈述')) + ' · '
      return tag + truncateClean(toIndirectSpeech(l.text, self), 44)
    }).join(' / ')
  }

  // Score candidate Q&A pairs: prefer pairs whose answer carries concrete facts/outcomes.
  interface QaPair { qIdx: number; aIdx: number; score: number }
  const qaPairs: QaPair[] = []
  for (let i = 1; i < content.length; i++) {
    const prev = content[i - 1]
    const cur = content[i]
    if (QUESTION_RE.test(prev.text) && cur.speakerId !== prev.speakerId && !FILLER_RE.test(cur.text) && !CLOSING_RE.test(cur.text)) {
      let score = 1
      if (!QUESTION_RE.test(cur.text)) score += 2
      if (SUBSTANTIVE_FACT_RE.test(cur.text)) score += 3
      if (SUBSTANTIVE_FACT_RE.test(prev.text)) score += 1
      // Slight recency bonus for later resolved Q&A
      score += i * 0.05
      qaPairs.push({ qIdx: i - 1, aIdx: i, score })
    }
  }
  qaPairs.sort((a, b) => b.score - a.score)

  const selected: Array<{ line: GistLine; role: 'q' | 'a' | 'fact' }> = []
  const used = new Set<number>()

  if (qaPairs.length > 0) {
    const best = qaPairs[0]
    selected.push({ line: content[best.qIdx], role: 'q' })
    selected.push({ line: content[best.aIdx], role: 'a' })
    used.add(best.qIdx)
    used.add(best.aIdx)

    // Optionally add one more substantive fact/conclusion line (e.g., appointment or earlier fact)
    let bestExtra = -1
    let bestExtraScore = 0
    for (let i = 0; i < content.length; i++) {
      if (used.has(i) || CLOSING_RE.test(content[i].text)) continue
      const s = (SUBSTANTIVE_FACT_RE.test(content[i].text) ? 3 : 0) + (!QUESTION_RE.test(content[i].text) ? 1 : 0)
      if (s > bestExtraScore) {
        bestExtraScore = s
        bestExtra = i
      }
    }
    if (bestExtra >= 0 && bestExtraScore >= 3) {
      if (bestExtra < best.qIdx) selected.unshift({ line: content[bestExtra], role: 'fact' })
      else selected.push({ line: content[bestExtra], role: 'fact' })
    }
  } else {
    // No explicit Q&A pair: pick up to 2 highest-information non-closing statements
    const ranked = content
      .map((line, idx) => ({
        idx,
        line,
        score: (SUBSTANTIVE_FACT_RE.test(line.text) ? 3 : 0) + (!CLOSING_RE.test(line.text) ? 1 : 0) + (idx === 0 ? 0.5 : 0),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 2)
      .sort((a, b) => a.idx - b.idx)
    for (const r of ranked) selected.push({ line: r.line, role: 'fact' })
  }

  // Allocate asymmetric budgets: answers get the largest share so conclusions stay intact
  const separatorOverhead = (selected.length - 1) * 3 // " / "
  const tagOverhead = selected.length * 7 // e.g. "对方陈述 · "
  const avail = Math.max(36, maxTotalChars - separatorOverhead - tagOverhead)
  const weights = selected.map(s => (s.role === 'a' ? 2.2 : s.role === 'fact' ? 1.4 : 1.0))
  const totalWeight = weights.reduce((a, b) => a + b, 0)

  return selected.map((item, idx) => {
    const self = item.line.speakerId === selfId
    const subject = self ? '我' : '对方'
    const tag = (QUESTION_RE.test(item.line.text) ? subject + '提问' : subject + '陈述') + ' · '
    const budget = Math.max(16, Math.floor((avail * weights[idx]) / totalWeight))
    return tag + truncateClean(toIndirectSpeech(item.line.text, self), budget)
  }).join(' / ')
}
