import { defaultPersonas, type StudentPersona } from '../../src/shared/students'
import type { DecisionEntry } from '../../src/shared/simContracts'

export interface ExportedDialogueLine {
  speakerId: string
  speakerName: string
  text: string
  round: number
  tick: number
  factId?: string
}

export interface ExportedDialogue {
  seed: number
  id: string
  day: number
  tick: number
  locale: string
  initiatorId: string
  responderId: string
  isFirstChat: boolean
  attemptedInvitation?: boolean
  appointmentIds: string[]
  lines: ExportedDialogueLine[]
}

export interface ExportedDecisionBucket {
  seed: number
  count: number
  entries: DecisionEntry[]
}

export interface CountItem {
  label: string
  count: number
  ratio?: number
}

export interface RuleViolation {
  seed: number
  dialogueId: string
  day: number
  tick: number
  type: 'first_chat_invitation' | 'first_chat_too_long' | 'unintroduced_name_leak' | 'unintroduced_major_leak'
  speakerId: string
  detail: string
  utterance: string
}

export interface ErrorAttributionReport {
  totalDecisionEntries: number
  byKind: CountItem[]
  bySource: CountItem[]
  planning: {
    totalPlanEntries: number
    modelPlanEntries: number
    rulePlanEntries: number
    fallbackEntries: number
    totalFallbackEntries: number
    fallbackRate: number | null
    topFallbackReasons: CountItem[]
  }
  socialFunnel: {
    passed: number
    attempts: number
    declined: number
    invitations: number
    acceptedInvitations: number
    declinedInvitations: number
    topPassReasons: CountItem[]
    topDeclineReasons: CountItem[]
    topNegativeFactors: { label: string; count: number; totalPenalty: number; avgPenalty: number }[]
  }
  goals: {
    created: number
    completed: number
    expiredOrUnfinished: number
    topUnfinishedReasons: CountItem[]
  }
  dialogueChecks: {
    totalDialogues: number
    firstChats: number
    violationCount: number
    violationsByType: CountItem[]
    violations: RuleViolation[]
  }
}

export interface JudgeDialogueResult {
  seed: number
  dialogueId: string
  day: number
  tick: number
  locale: string
  isFirstChat: boolean
  naturalness: number
  personaConsistency: number
  coherence: number
  faithfulness: number
  hasHallucination: boolean
  hallucinationType: 'none' | 'ungrounded_fact' | 'privacy_leak' | 'temporal_conflict' | 'persona_drift'
  evidence: string
  rationale: string
  parseError?: string
}

export interface JudgeSummary {
  evaluatedCount: number
  failedCount: number
  meanNaturalness: number | null
  meanPersonaConsistency: number | null
  meanCoherence: number | null
  meanFaithfulness: number | null
  overallMean: number | null
  hallucinationCount: number
  hallucinationRate: number | null
  hallucinationsByType: CountItem[]
}

function round4(n: number): number {
  return +n.toFixed(4)
}

function ratio(num: number, den: number): number | null {
  return den > 0 ? round4(num / den) : null
}

function topCounts(map: Map<string, number>, total?: number, limit = 10): CountItem[] {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([label, count]) => ({
      label,
      count,
      ...(total && total > 0 ? { ratio: round4(count / total) } : {}),
    }))
}

function bump(map: Map<string, number>, key: string) {
  const clean = key.trim() || '(未记录原因)'
  map.set(clean, (map.get(clean) ?? 0) + 1)
}

function normalizeReason(reason?: string): string {
  if (!reason) return '(未记录原因)'
  const clean = reason.replace(/\s+/g, ' ').trim()
  return clean.length > 48 ? clean.slice(0, 48) + '…' : clean
}

function detectsSelfIntro(text: string, persona: StudentPersona): { introducedName: boolean; introducedMajor: boolean } {
  const nameIntro = text.includes(persona.name) && /(我叫|我是|名字是|叫我)/.test(text)
  const majorIntro = text.includes(persona.major) && /(我是|我学|我读|读|专业|系)/.test(text)
  return { introducedName: nameIntro, introducedMajor: majorIntro }
}

/**
 * Deterministic rule-based error attribution over exported decisions and dialogues.
 * Zero LLM calls; safe for CI and offline regression analysis.
 */
export function analyzeRunErrors(
  decisionBuckets: ExportedDecisionBucket[],
  dialogues: ExportedDialogue[],
  personas: readonly StudentPersona[] = defaultPersonas
): ErrorAttributionReport {
  const personaMap = new Map(personas.map(p => [p.id, p]))
  const allEntries = decisionBuckets.flatMap(b => b.entries)

  const byKindMap = new Map<string, number>()
  const bySourceMap = new Map<string, number>()
  const fallbackReasons = new Map<string, number>()
  const passReasons = new Map<string, number>()
  const declineReasons = new Map<string, number>()
  const unfinishedGoalReasons = new Map<string, number>()
  const negativeFactors = new Map<string, { count: number; totalPenalty: number }>()

  let totalPlanEntries = 0
  let modelPlanEntries = 0
  let rulePlanEntries = 0
  let planFallbackEntries = 0
  let totalFallbackEntries = 0

  let passed = 0
  let attempts = 0
  let declined = 0
  let invitations = 0
  let acceptedInvitations = 0
  let declinedInvitations = 0

  let goalsCreated = 0
  let goalsCompleted = 0
  let goalsExpired = 0

  for (const entry of allEntries) {
    bump(byKindMap, entry.kind)
    bump(bySourceMap, entry.source)

    const isFallback = entry.source === 'fallback'
      || Boolean(entry.fallback)
      || entry.title.includes('回退')
      || entry.title.includes('兜底')

    if (entry.kind === 'plan') {
      totalPlanEntries++
      if (entry.source === 'model') modelPlanEntries++
      if (entry.source === 'rule') rulePlanEntries++
      if (isFallback) planFallbackEntries++
    }
    if (isFallback) {
      totalFallbackEntries++
      bump(fallbackReasons, normalizeReason(entry.fallback || entry.reason || entry.title))
    }

    if (entry.title === '放弃搭话') {
      passed++
      bump(passReasons, normalizeReason(entry.reason))
    } else if (entry.title === '尝试搭话') {
      attempts++
    } else if (entry.title === '婉拒搭话') {
      declined++
      bump(declineReasons, normalizeReason(entry.reason))
    } else if (entry.title === '发出邀约') {
      invitations++
    } else if (entry.title === '接受邀约') {
      acceptedInvitations++
    } else if (entry.title === '婉拒邀约' || entry.title === '拒绝邀约') {
      declinedInvitations++
      bump(declineReasons, normalizeReason(entry.reason))
    }

    if (entry.kind === 'goal') {
      if (entry.title.includes('待办') || entry.title.includes('临时目标')) goalsCreated++
      else if (entry.title.includes('完成') || entry.title.includes('达成')) goalsCompleted++
      else if (entry.title.includes('未完成') || entry.title.includes('过期') || entry.title.includes('放弃')) {
        goalsExpired++
        bump(unfinishedGoalReasons, normalizeReason(entry.reason || entry.result))
      }
    }

    for (const factor of entry.factors ?? []) {
      if (factor.value < 0) {
        const prev = negativeFactors.get(factor.label) ?? { count: 0, totalPenalty: 0 }
        prev.count++
        prev.totalPenalty += factor.value
        negativeFactors.set(factor.label, prev)
      }
    }
  }

  // Deterministic boundary & privacy checks on dialogues
  const violations: RuleViolation[] = []
  const violationsByTypeMap = new Map<string, number>()

  for (const chat of dialogues) {
    if (chat.isFirstChat) {
      if (chat.attemptedInvitation || chat.appointmentIds.length > 0) {
        const v: RuleViolation = {
          seed: chat.seed,
          dialogueId: chat.id,
          day: chat.day,
          tick: chat.tick,
          type: 'first_chat_invitation',
          speakerId: chat.initiatorId,
          detail: '初聊阶段触发了邀约或生成了约定',
          utterance: chat.lines[0]?.text ?? '',
        }
        violations.push(v)
        bump(violationsByTypeMap, v.type)
      }
      if (chat.lines.length > 8) {
        const v: RuleViolation = {
          seed: chat.seed,
          dialogueId: chat.id,
          day: chat.day,
          tick: chat.tick,
          type: 'first_chat_too_long',
          speakerId: chat.initiatorId,
          detail: `初聊句数达到 ${chat.lines.length} 句，超过 2 帧（8 句）上限`,
          utterance: chat.lines.at(-1)?.text ?? '',
        }
        violations.push(v)
        bump(violationsByTypeMap, v.type)
      }

      // Check whether either speaker mentions the partner's name/major before the partner introduces themselves.
      const introducedName = new Set<string>()
      const introducedMajor = new Set<string>()
      for (const line of chat.lines) {
        const speaker = personaMap.get(line.speakerId)
        const partnerId = line.speakerId === chat.initiatorId ? chat.responderId : chat.initiatorId
        const partner = personaMap.get(partnerId)
        if (partner) {
          if (!introducedName.has(partner.id) && line.text.includes(partner.name)) {
            const v: RuleViolation = {
              seed: chat.seed,
              dialogueId: chat.id,
              day: chat.day,
              tick: chat.tick,
              type: 'unintroduced_name_leak',
              speakerId: line.speakerId,
              detail: `初聊中在对方自我介绍前直接叫出对方姓名「${partner.name}」`,
              utterance: line.text,
            }
            violations.push(v)
            bump(violationsByTypeMap, v.type)
          }
          if (!introducedMajor.has(partner.id) && partner.major.length >= 2 && line.text.includes(partner.major)) {
            const v: RuleViolation = {
              seed: chat.seed,
              dialogueId: chat.id,
              day: chat.day,
              tick: chat.tick,
              type: 'unintroduced_major_leak',
              speakerId: line.speakerId,
              detail: `初聊中在对方告知前直接说出对方专业「${partner.major}」`,
              utterance: line.text,
            }
            violations.push(v)
            bump(violationsByTypeMap, v.type)
          }
        }
        if (speaker) {
          const intro = detectsSelfIntro(line.text, speaker)
          if (intro.introducedName) introducedName.add(speaker.id)
          if (intro.introducedMajor) introducedMajor.add(speaker.id)
        }
      }
    }
  }

  const topNegativeFactors = [...negativeFactors.entries()]
    .map(([label, stats]) => ({
      label,
      count: stats.count,
      totalPenalty: stats.totalPenalty,
      avgPenalty: round4(stats.totalPenalty / stats.count),
    }))
    .sort((a, b) => a.totalPenalty - b.totalPenalty || b.count - a.count)
    .slice(0, 10)

  return {
    totalDecisionEntries: allEntries.length,
    byKind: topCounts(byKindMap, allEntries.length),
    bySource: topCounts(bySourceMap, allEntries.length),
    planning: {
      totalPlanEntries,
      modelPlanEntries,
      rulePlanEntries,
      fallbackEntries: planFallbackEntries,
      totalFallbackEntries,
      fallbackRate: ratio(planFallbackEntries, totalPlanEntries),
      topFallbackReasons: topCounts(fallbackReasons, totalFallbackEntries),
    },
    socialFunnel: {
      passed,
      attempts,
      declined,
      invitations,
      acceptedInvitations,
      declinedInvitations,
      topPassReasons: topCounts(passReasons, passed),
      topDeclineReasons: topCounts(declineReasons, declined + declinedInvitations),
      topNegativeFactors,
    },
    goals: {
      created: goalsCreated,
      completed: goalsCompleted,
      expiredOrUnfinished: goalsExpired,
      topUnfinishedReasons: topCounts(unfinishedGoalReasons, goalsExpired),
    },
    dialogueChecks: {
      totalDialogues: dialogues.length,
      firstChats: dialogues.filter(d => d.isFirstChat).length,
      violationCount: violations.length,
      violationsByType: topCounts(violationsByTypeMap, dialogues.length),
      violations,
    },
  }
}

export function summarizeJudgeResults(results: JudgeDialogueResult[]): JudgeSummary {
  const valid = results.filter(r => !r.parseError)
  const failedCount = results.length - valid.length
  const mean = (pick: (r: JudgeDialogueResult) => number) =>
    valid.length > 0 ? round4(valid.reduce((sum, r) => sum + pick(r), 0) / valid.length) : null

  const meanNaturalness = mean(r => r.naturalness)
  const meanPersonaConsistency = mean(r => r.personaConsistency)
  const meanCoherence = mean(r => r.coherence)
  const meanFaithfulness = mean(r => r.faithfulness)
  const overallMean = valid.length > 0
    ? round4((meanNaturalness! + meanPersonaConsistency! + meanCoherence! + meanFaithfulness!) / 4)
    : null

  const hallucinated = valid.filter(r => r.hasHallucination)
  const byType = new Map<string, number>()
  for (const r of hallucinated) bump(byType, r.hallucinationType)

  return {
    evaluatedCount: valid.length,
    failedCount,
    meanNaturalness,
    meanPersonaConsistency,
    meanCoherence,
    meanFaithfulness,
    overallMean,
    hallucinationCount: hallucinated.length,
    hallucinationRate: ratio(hallucinated.length, valid.length),
    hallucinationsByType: topCounts(byType, valid.length),
  }
}

export function formatAnalysisMarkdown(
  runTitle: string,
  errorReport: ErrorAttributionReport,
  judgeSummary?: JudgeSummary,
  judgeResults?: JudgeDialogueResult[]
): string {
  const lines: string[] = [
    `# 误差归因与 LLM-as-a-Judge 评测报告：${runTitle}`,
    '',
    '## 1. 规划与回退归因',
    `- 决策日志总条数：${errorReport.totalDecisionEntries}`,
    `- 日程规划总计：${errorReport.planning.totalPlanEntries}（模型：${errorReport.planning.modelPlanEntries}，规则：${errorReport.planning.rulePlanEntries}，规划回退：${errorReport.planning.fallbackEntries}，规划回退率：${errorReport.planning.fallbackRate ?? 'N/A'}，全类型回退总计：${errorReport.planning.totalFallbackEntries}）`,
  ]

  if (errorReport.planning.topFallbackReasons.length) {
    lines.push('- 高频回退原因：')
    for (const item of errorReport.planning.topFallbackReasons.slice(0, 5)) {
      lines.push(`  - ${item.label}：${item.count} 次`)
    }
  }

  lines.push(
    '',
    '## 2. 社交与邀约流失漏斗',
    `- 放弃搭话：${errorReport.socialFunnel.passed}｜尝试搭话：${errorReport.socialFunnel.attempts}｜婉拒搭话：${errorReport.socialFunnel.declined}`,
    `- 发出邀约：${errorReport.socialFunnel.invitations}｜接受邀约：${errorReport.socialFunnel.acceptedInvitations}｜婉拒邀约：${errorReport.socialFunnel.declinedInvitations}`
  )

  if (errorReport.socialFunnel.topNegativeFactors.length) {
    lines.push('- 主要负向阻断因子（按累计扣分排序）：')
    for (const f of errorReport.socialFunnel.topNegativeFactors.slice(0, 6)) {
      lines.push(`  - ${f.label}：出现 ${f.count} 次，累计扣分 ${f.totalPenalty}（均值 ${f.avgPenalty}）`)
    }
  }

  lines.push(
    '',
    '## 3. 规则级幻觉与边界违规初筛',
    `- 覆盖对话：${errorReport.dialogueChecks.totalDialogues} 场（其中初聊 ${errorReport.dialogueChecks.firstChats} 场）`,
    `- 规则检出违规：${errorReport.dialogueChecks.violationCount} 次`
  )
  for (const v of errorReport.dialogueChecks.violations.slice(0, 5)) {
    lines.push(`  - [Day ${v.day} Tick ${v.tick}] ${v.type}：${v.detail}（原话：「${v.utterance}」）`)
  }

  if (judgeSummary) {
    lines.push(
      '',
      '## 4. LLM-as-a-Judge 语义质量与幻觉评测',
      `- 有效评审场次：${judgeSummary.evaluatedCount}（解析失败 ${judgeSummary.failedCount}）`,
      `- 自然度（Naturalness）：**${judgeSummary.meanNaturalness ?? 'N/A'} / 5**`,
      `- 人设一致性（Persona Consistency）：**${judgeSummary.meanPersonaConsistency ?? 'N/A'} / 5**`,
      `- 上下文连贯性（Coherence）：**${judgeSummary.meanCoherence ?? 'N/A'} / 5**`,
      `- 事实忠实度（Faithfulness）：**${judgeSummary.meanFaithfulness ?? 'N/A'} / 5**`,
      `- 综合均分：**${judgeSummary.overallMean ?? 'N/A'} / 5**`,
      `- 判定存在幻觉：${judgeSummary.hallucinationCount} 场（幻觉率 ${judgeSummary.hallucinationRate ?? 'N/A'}）`
    )
    if (judgeSummary.hallucinationsByType.length) {
      lines.push('- 幻觉类型分布：')
      for (const h of judgeSummary.hallucinationsByType) {
        lines.push(`  - ${h.label}：${h.count} 次`)
      }
    }
    const flagged = (judgeResults ?? []).filter(r => r.hasHallucination || r.faithfulness <= 3)
    if (flagged.length) {
      lines.push('', '### 典型低忠实度 / 疑似幻觉案例')
      for (const r of flagged.slice(0, 5)) {
        lines.push(`- **Day ${r.day} Tick ${r.tick}（${r.locale}）**｜忠实度 ${r.faithfulness}/5｜类型：\`${r.hallucinationType}\`｜理由：${r.rationale}`)
      }
    }
  }

  return lines.join('\n') + '\n'
}
