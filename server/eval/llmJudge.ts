import { defaultPersonas, type StudentPersona } from '../../src/shared/students'
import type { ExportedDialogue, JudgeDialogueResult } from './errorAnalysis'

export interface JudgeClientConfig {
  baseUrl: string
  model: string
  apiKey?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface JudgePromptMessage {
  role: 'system' | 'user'
  content: string
}

const VALID_HALLUCINATION_TYPES = new Set([
  'none',
  'ungrounded_fact',
  'privacy_leak',
  'temporal_conflict',
  'persona_drift',
] as const)

const JUDGE_SYSTEM_PROMPT = `你是一位严谨的 NLP 多智能体对话评测专家（LLM-as-a-Judge）。
你需要根据给定的校园场景、双方学生档案、是否初次交谈、以及对话中引用的已核实事实 ID，对一段中文多轮校园对话进行客观打分与幻觉核查。

评分维度（均为 1 到 5 的整数，5 分最好）：
1. naturalness（自然度）：是否像真实中国大学生的日常口语，避免机械重复、过度书面或翻译腔。
2. personaConsistency（人设一致性）：语气与话题是否符合双方专业、性格与兴趣特征，不出现明显人设漂移。
3. coherence（上下文连贯性）：多轮回应是否紧扣上一句，没有答非所问、逻辑断裂或突兀结束。
4. faithfulness（事实忠实度 / 无幻觉）：是否遵守校园事实边界。特别注意：
   - 初聊阶段若在对方未自我介绍前直接叫出对方姓名或专业，属于 privacy_leak；
   - 若把明显未提供的具体校园事件/地点/历史约定说得像必然发生过，属于 ungrounded_fact；
   - 若出现明显时间错乱（如早上说晚上刚吃完晚饭），属于 temporal_conflict；
   - 若发言与档案人设明显矛盾，属于 persona_drift；
   - 若无上述问题，hallucinationType 必须为 "none"，hasHallucination 必须为 false。

请只输出一个合法 JSON 对象，不要附加任何解释或 Markdown 代码块，字段严格如下：
{
  "naturalness": 1-5整数,
  "personaConsistency": 1-5整数,
  "coherence": 1-5整数,
  "faithfulness": 1-5整数,
  "hasHallucination": true或false,
  "hallucinationType": "none" | "ungrounded_fact" | "privacy_leak" | "temporal_conflict" | "persona_drift",
  "evidence": "引用的关键原话片段（无幻觉可写无）",
  "rationale": "50字以内中文简评"
}`

function formatPersonaBrief(p?: StudentPersona): string {
  if (!p) return '未知学生'
  return `${p.name}（ID: ${p.id}，专业：${p.major}，性格：${p.personality}，说话风格：${p.speakingStyle}，兴趣：${p.hobbies.join('、')}）`
}

export function buildJudgeMessages(
  dialogue: ExportedDialogue,
  personas: readonly StudentPersona[] = defaultPersonas
): JudgePromptMessage[] {
  const map = new Map(personas.map(p => [p.id, p]))
  const initiator = map.get(dialogue.initiatorId)
  const responder = map.get(dialogue.responderId)
  const timeStr = `${Math.floor(dialogue.tick / 6)}:${String((dialogue.tick % 6) * 10).padStart(2, '0')}`

  const citedFacts = dialogue.lines
    .filter(l => l.factId)
    .map(l => `- 第${l.round}轮 ${l.speakerName} 引用事实ID：${l.factId}`)

  const transcript = dialogue.lines
    .map(l => `[R${l.round} ${l.speakerName}] ${l.text}`)
    .join('\n')

  const userContent = [
    `【对话元信息】`,
    `- 时间：第 ${dialogue.day} 天 ${timeStr}（tick=${dialogue.tick}）`,
    `- 地点：${dialogue.locale}`,
    `- 是否初次交谈：${dialogue.isFirstChat ? '是（未自我介绍前双方不应提前知道对方姓名和专业）' : '否'}`,
    `- 发起方：${formatPersonaBrief(initiator)}`,
    `- 回应方：${formatPersonaBrief(responder)}`,
    '',
    `【系统记录的已核实事实引用】`,
    citedFacts.length ? citedFacts.join('\n') : '（本场对话未显式绑定 factId，属于日常寒暄或一般话题）',
    '',
    `【对话原话】`,
    transcript,
  ].join('\n')

  return [
    { role: 'system', content: JUDGE_SYSTEM_PROMPT },
    { role: 'user', content: userContent },
  ]
}

function clampScore(value: unknown, field: string): number {
  const num = Number(value)
  if (!Number.isFinite(num) || num < 1 || num > 5) {
    throw new Error(`Invalid score for ${field}: ${String(value)}`)
  }
  return Math.round(num)
}

export function parseJudgeResponse(rawText: string, dialogue: ExportedDialogue): JudgeDialogueResult {
  const trimmed = rawText.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : trimmed
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Judge reply does not contain a JSON object')
  }

  const parsed = JSON.parse(candidate.slice(start, end + 1)) as Record<string, unknown>
  const naturalness = clampScore(parsed.naturalness, 'naturalness')
  const personaConsistency = clampScore(parsed.personaConsistency, 'personaConsistency')
  const coherence = clampScore(parsed.coherence, 'coherence')
  const faithfulness = clampScore(parsed.faithfulness, 'faithfulness')

  const rawType = typeof parsed.hallucinationType === 'string' ? parsed.hallucinationType.trim() : 'none'
  const hallucinationType = VALID_HALLUCINATION_TYPES.has(rawType as JudgeDialogueResult['hallucinationType'])
    ? (rawType as JudgeDialogueResult['hallucinationType'])
    : 'none'
  const hasHallucination = typeof parsed.hasHallucination === 'boolean'
    ? parsed.hasHallucination
    : hallucinationType !== 'none'

  return {
    seed: dialogue.seed,
    dialogueId: dialogue.id,
    day: dialogue.day,
    tick: dialogue.tick,
    locale: dialogue.locale,
    isFirstChat: dialogue.isFirstChat,
    naturalness,
    personaConsistency,
    coherence,
    faithfulness,
    hasHallucination,
    hallucinationType: hasHallucination ? (hallucinationType === 'none' ? 'ungrounded_fact' : hallucinationType) : 'none',
    evidence: typeof parsed.evidence === 'string' ? parsed.evidence.trim().slice(0, 160) : '',
    rationale: typeof parsed.rationale === 'string' ? parsed.rationale.trim().slice(0, 200) : '',
  }
}

export async function judgeDialogue(
  dialogue: ExportedDialogue,
  config: JudgeClientConfig,
  personas: readonly StudentPersona[] = defaultPersonas
): Promise<JudgeDialogueResult> {
  const fetchImpl = config.fetchImpl ?? fetch
  const messages = buildJudgeMessages(dialogue, personas)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`

  const signal = AbortSignal.timeout(config.timeoutMs ?? 30_000)
  try {
    const response = await fetchImpl(config.baseUrl.replace(/\/$/, '') + '/chat/completions', {
      method: 'POST',
      headers,
      signal,
      body: JSON.stringify({
        model: config.model,
        messages,
        temperature: 0,
        max_tokens: 400,
      }),
    })
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] }
    const content = payload.choices?.[0]?.message?.content ?? ''
    return parseJudgeResponse(content, dialogue)
  } catch (error) {
    return {
      seed: dialogue.seed,
      dialogueId: dialogue.id,
      day: dialogue.day,
      tick: dialogue.tick,
      locale: dialogue.locale,
      isFirstChat: dialogue.isFirstChat,
      naturalness: 0,
      personaConsistency: 0,
      coherence: 0,
      faithfulness: 0,
      hasHallucination: false,
      hallucinationType: 'none',
      evidence: '',
      rationale: '',
      parseError: error instanceof Error ? error.message : String(error),
    }
  }
}
