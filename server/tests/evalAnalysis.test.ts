import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultPersonas } from '../../src/shared/students'
import {
  analyzeRunErrors,
  formatAnalysisMarkdown,
  summarizeJudgeResults,
  type ExportedDecisionBucket,
  type ExportedDialogue,
} from '../eval/errorAnalysis'
import { buildJudgeMessages, judgeDialogue, parseJudgeResponse } from '../eval/llmJudge'

const [p1, p2] = defaultPersonas

test('analyzeRunErrors aggregates planning fallbacks, negative encounter factors, and rule-based privacy leaks', () => {
  const buckets: ExportedDecisionBucket[] = [
    {
      seed: 1,
      count: 4,
      entries: [
        { day: 1, tick: 45, kind: 'plan', source: 'model', title: '安排日程', reason: '去食堂' },
        { day: 1, tick: 48, kind: 'plan', source: 'fallback', title: '规划回退', reason: '模型超时', fallback: '模型超时回退本地规则' },
        {
          day: 1, tick: 51, kind: 'encounter', source: 'rule', title: '放弃搭话', reason: '赶课或赶赴约定',
          factors: [{ label: '基础意愿', value: 50 }, { label: '赶课或赶赴约定', value: -12 }],
        },
        {
          day: 1, tick: 60, kind: 'encounter', source: 'rule', title: '婉拒搭话', reason: '刚聊过',
          factors: [{ label: '赶课或赶赴约定', value: -8 }],
        },
        {
          day: 1, tick: 62, kind: 'chat', source: 'fallback', title: '尝试搭话', reason: '回复超时',
          fallback: '对话接口超时，采用本地规则',
        },
      ],
    },
  ]

  const dialogues: ExportedDialogue[] = [
    {
      seed: 1,
      id: 'chat-leak',
      day: 1,
      tick: 55,
      locale: 'indoor_library',
      initiatorId: p1.id,
      responderId: p2.id,
      isFirstChat: true,
      attemptedInvitation: true,
      appointmentIds: [],
      lines: [
        { speakerId: p1.id, speakerName: p1.name, text: `嗨，${p2.name}，你也是学${p2.major}的吧？`, round: 1, tick: 55 },
        { speakerId: p2.id, speakerName: p2.name, text: `我叫${p2.name}，我读${p2.major}的，你好。`, round: 1, tick: 55 },
        { speakerId: p1.id, speakerName: p1.name, text: `${p2.name}你好，${p2.major}挺酷的！`, round: 2, tick: 55 },
      ],
    },
  ]

  const report = analyzeRunErrors(buckets, dialogues)
  assert.equal(report.planning.totalPlanEntries, 2)
  assert.equal(report.planning.fallbackEntries, 1)
  assert.equal(report.planning.totalFallbackEntries, 2)
  assert.equal(report.planning.fallbackRate, 0.5)
  assert.equal(report.socialFunnel.passed, 1)
  assert.equal(report.socialFunnel.declined, 1)
  assert.equal(report.socialFunnel.topNegativeFactors[0].label, '赶课或赶赴约定')
  assert.equal(report.socialFunnel.topNegativeFactors[0].totalPenalty, -20)

  // Should catch first_chat_invitation, unintroduced_name_leak (round 1 only, not round 2 after intro), and unintroduced_major_leak
  const types = report.dialogueChecks.violations.map(v => v.type).sort()
  assert.deepEqual(types, ['first_chat_invitation', 'unintroduced_major_leak', 'unintroduced_name_leak'])

  const md = formatAnalysisMarkdown('unit-test-run', report)
  assert.match(md, /规划与回退归因/)
  assert.match(md, /赶课或赶赴约定/)
})

test('buildJudgeMessages embeds persona briefs, first-chat rule, and cited factIds', () => {
  const dialogue: ExportedDialogue = {
    seed: 1,
    id: 'chat-1',
    day: 1,
    tick: 48,
    locale: 'indoor_dining_hall',
    initiatorId: p1.id,
    responderId: p2.id,
    isFirstChat: true,
    appointmentIds: [],
    lines: [
      { speakerId: p1.id, speakerName: p1.name, text: '早，食堂青菜汤面还不错', round: 1, tick: 48, factId: 'dish:1:breakfast:青菜汤面' },
      { speakerId: p2.id, speakerName: p2.name, text: '确实挺清淡的', round: 1, tick: 48 },
    ],
  }

  const msgs = buildJudgeMessages(dialogue)
  assert.equal(msgs.length, 2)
  assert.match(msgs[1].content, new RegExp(p1.major))
  assert.match(msgs[1].content, /dish:1:breakfast:青菜汤面/)
  assert.match(msgs[1].content, /是否初次交谈：是/)
})

test('parseJudgeResponse handles fenced JSON and rejects invalid scores', () => {
  const sample: ExportedDialogue = {
    seed: 1, id: 'c1', day: 1, tick: 48, locale: 'indoor_library',
    initiatorId: p1.id, responderId: p2.id, isFirstChat: false, appointmentIds: [], lines: [],
  }
  const fenced = '```json\n{"naturalness":5,"personaConsistency":4,"coherence":5,"faithfulness":3,"hasHallucination":true,"hallucinationType":"ungrounded_fact","evidence":"昨天一起看展","rationale":"提及未记录的共同看展"}\n```'
  const parsed = parseJudgeResponse(fenced, sample)
  assert.equal(parsed.naturalness, 5)
  assert.equal(parsed.faithfulness, 3)
  assert.equal(parsed.hasHallucination, true)
  assert.equal(parsed.hallucinationType, 'ungrounded_fact')

  assert.throws(() => parseJudgeResponse('{"naturalness":9,"personaConsistency":4,"coherence":4,"faithfulness":4}', sample))
})

test('judgeDialogue works with mocked OpenAI-compatible response and summarizeJudgeResults aggregates correctly', async () => {
  const d1: ExportedDialogue = {
    seed: 1, id: 'c1', day: 1, tick: 48, locale: 'indoor_dining_hall',
    initiatorId: p1.id, responderId: p2.id, isFirstChat: true, appointmentIds: [],
    lines: [{ speakerId: p1.id, speakerName: p1.name, text: '早上好', round: 1, tick: 48 }],
  }
  const d2: ExportedDialogue = { ...d1, id: 'c2', tick: 60 }

  const r1 = await judgeDialogue(d1, {
    baseUrl: 'https://mock.local/v1',
    model: 'mock-judge',
    apiKey: 'test',
    fetchImpl: async () => Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            naturalness: 5, personaConsistency: 4, coherence: 5, faithfulness: 5,
            hasHallucination: false, hallucinationType: 'none', evidence: '无', rationale: '自然流畅无幻觉',
          }),
        },
      }],
    }),
  })
  const r2 = await judgeDialogue(d2, {
    baseUrl: 'https://mock.local/v1',
    model: 'mock-judge',
    fetchImpl: async () => new Response('bad gateway', { status: 502 }),
  })

  const summary = summarizeJudgeResults([r1, r2])
  assert.equal(summary.evaluatedCount, 1)
  assert.equal(summary.failedCount, 1)
  assert.equal(summary.meanNaturalness, 5)
  assert.equal(summary.meanPersonaConsistency, 4)
  assert.equal(summary.hallucinationCount, 0)
  assert.equal(summary.hallucinationRate, 0)
})
