import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defaultPersonas } from '../../src/shared/students'
import { selectMemories, selectMemoriesAsync } from '../decisions'
import { dialogueGist } from '../dialogueRecall'
import { CampusSimulationEngine } from '../engine'
import { compressDialogueQaPreserving, resolveGistStrategy } from '../retrieval/dialogueCompressor'
import type { EmbeddingProvider } from '../retrieval/embeddingProvider'
import { rankBaseline, rankDualHybrid, rankHybrid, resolveMemoryStrategy, tokenize } from '../retrieval/memoryRanker'

const [a, b, c] = defaultPersonas
const local = { sparse: true, startTick: 0, stateDir: null, recordingsDir: null, env: {}, rng: () => 1 }
const library = 'indoor_library'

test('tokenize emits CJK unigrams/bigrams and lowercased ASCII words', () => {
  const tokens = tokenize('图书馆 摄影展 Photo2026')
  assert.ok(tokens.includes('摄影'))
  assert.ok(tokens.includes('影展'))
  assert.ok(tokens.includes('图'))
  assert.ok(tokens.includes('photo2026'))
})

test('rankHybrid promotes semantically relevant older memories over newer unrelated noise', () => {
  const candidates = [
    { priority: 2, day: 3, tick: 60, text: '在操场边散步吹风看云' },
    { priority: 2, day: 3, tick: 55, text: '在走廊整理书包和水杯' },
    { priority: 2, day: 3, tick: 50, text: '在宿舍门口检查钥匙' },
    { priority: 3, day: 2, tick: 40, text: '听说花房咖啡厅的桂花生椰拿铁每天限量三杯' },
  ]
  const baseline = rankBaseline(candidates)
  assert.equal(baseline[0].text, '在操场边散步吹风看云')

  const hybrid = rankHybrid(candidates, {
    day: 3,
    tick: 65,
    query: '想去花房咖啡厅买桂花生椰拿铁',
  })
  assert.equal(hybrid[0].text, '听说花房咖啡厅的桂花生椰拿铁每天限量三杯')
  assert.ok(hybrid[0].relevance > 0.9)
})

test('rankHybrid balances recency decay when relevance and importance are equal', () => {
  const candidates = [
    { priority: 2, day: 1, tick: 10, text: '在图书馆借了建筑史画册' },
    { priority: 2, day: 4, tick: 50, text: '在图书馆借了建筑史画册' },
  ]
  const ranked = rankHybrid(candidates, { day: 4, tick: 60, query: '图书馆 建筑史' })
  assert.equal(ranked[0].day, 4)
  assert.ok(ranked[0].recency > ranked[1].recency)
})

test('resolveMemoryStrategy defaults to baseline and respects explicit override or env var', () => {
  const prev = process.env.CAMPUS_MEMORY_STRATEGY
  try {
    delete process.env.CAMPUS_MEMORY_STRATEGY
    assert.equal(resolveMemoryStrategy(), 'baseline')
    assert.equal(resolveMemoryStrategy('hybrid'), 'hybrid')
    process.env.CAMPUS_MEMORY_STRATEGY = 'hybrid'
    assert.equal(resolveMemoryStrategy(), 'hybrid')
    assert.equal(resolveMemoryStrategy('baseline'), 'baseline')
  } finally {
    if (prev === undefined) delete process.env.CAMPUS_MEMORY_STRATEGY
    else process.env.CAMPUS_MEMORY_STRATEGY = prev
  }
})

test('selectMemories in hybrid mode recalls goal-relevant memories while preserving privacy and expiry boundaries', async t => {
  const engine = await CampusSimulationEngine.create(local)
  t.after(() => engine.dispose())
  const s = engine.students[0]
  s.goals = []
  const memory = engine.memory

  // Add unrelated newer memories in current locale so baseline pushes older relevant memory out of Top-6.
  for (let i = 0; i < 8; i++) {
    memory.recordEnvironment(a.id, {
      day: 1,
      tick: 30 + i,
      locale: library,
      eventId: 'idle',
      summary: `在窗边翻看普通草稿本编号${i}`,
      details: {},
    })
  }
  // Older memory in another locale that directly matches student's query/goal.
  memory.recordEnvironment(a.id, {
    day: 1,
    tick: 10,
    locale: 'outdoor_plaza',
    eventId: 'idle',
    summary: '看到周末草坪歌会乐队试音和舞台灯光预告',
    details: {},
  })
  // Third-party private dialogue and expired dish must still be strictly blocked.
  memory.recordDialogue(a.id, {
    day: 1,
    locale: library,
    tick: 15,
    peerIds: [c.id],
    summary: '和第三人聊周末草坪歌会私密八卦',
    lines: [c.name + '：别告诉别人。'],
  })
  memory.archiveNight(a.id, {
    nightOfDay: 1,
    summary: '梦见了白色的灯塔',
    fuzzyHighlights: [],
    createdAt: '2026-01-01',
    unresolvedWishes: [],
  }, true)
  s.knownFacts = [
    {
      kind: 'dish',
      title: '昨日限定拉面',
      content: '昨日限定拉面',
      id: 'dish:expired',
      status: 'direct',
      locale: library,
      day: 1,
      sourceDay: 1,
      tick: 0,
      sourceId: 'meal',
      hops: 0,
    },
  ]

  const baselinePlan = selectMemories(memory, s, 2, library, undefined, 50, { strategy: 'baseline' })
  assert.ok(!baselinePlan.some(line => line.includes('草坪歌会')))

  const hybridPlan = selectMemories(memory, s, 2, library, undefined, 50, {
    strategy: 'hybrid',
    query: '周末草坪歌会 舞台灯光',
  })
  assert.ok(hybridPlan.some(line => line.includes('草坪歌会')))
  assert.equal(hybridPlan.length, 6)
  assert.match(hybridPlan.at(-1)!, /梦境印象.*不能当成事实.*灯塔/)
  assert.doesNotMatch(hybridPlan.join(''), /昨日限定拉面/)

  // In chat with b, third-party private dialogue with c must never leak even if it matches query.
  const hybridChat = selectMemories(memory, s, 2, library, b.id, 50, {
    strategy: 'hybrid',
    query: '周末草坪歌会 私密八卦',
  })
  assert.doesNotMatch(hybridChat.join(''), /私密八卦|第三人|昨日限定拉面/)
  assert.ok(hybridChat.length <= 6)

  // Chinese locale name mapping allows hybrid retrieval to match place-relevant memories without custom query.
  memory.recordEnvironment(a.id, {
    day: 2,
    tick: 12,
    locale: 'outdoor_plaza_01',
    eventId: 'idle',
    summary: '在花房咖啡厅闻到了烘豆香气并看到手冲菜单',
    details: {},
  })
  const cafeHybrid = selectMemories(memory, s, 2, 'indoor_flower_cafe', undefined, 50, { strategy: 'hybrid' })
  assert.ok(cafeHybrid.some(line => line.includes('花房咖啡厅')))
})

test('compressDialogueQaPreserving keeps substantive answers intact and strips greetings', () => {
  const lines = [
    { speakerId: a.id, text: '早上好，刚吃完？我吃的青菜汤面。' },
    { speakerId: b.id, text: '早，我也是。你上次在图书馆找的那本采样实务找到了吗？' },
    { speakerId: a.id, text: '找到了，昨天下午在二楼借到了《湖泊生态与水质采样实务》，正拿它整理镜湖水样笔记。' },
    { speakerId: b.id, text: '好的，那我先走啦，回头见。' },
  ]
  const qa = compressDialogueQaPreserving(lines, a.id)
  assert.ok(qa)
  assert.ok(qa.includes('《湖泊生态与水质采样实务》'))
  assert.ok(qa.includes('找到了'))
  assert.ok(qa.length <= 110)

  const viaGist = dialogueGist(lines, a.id, 'qa-preserving')
  assert.equal(viaGist, qa)
  assert.equal(resolveGistStrategy('qa-preserving'), 'qa-preserving')
})

test('rankDualHybrid combines BM25 and Embedding scores while pinning strong evidence', () => {
  const candidates = [
    { priority: -1, day: 1, tick: 10, text: '交谈自述 · 对方提及找书进展' },
    { priority: 2, day: 3, tick: 50, text: '在走廊整理书包和水杯' },
    { priority: 2, day: 2, tick: 30, text: '在操场参加了30分钟跑团慢跑活动' },
  ]
  // Query has zero lexical overlap with candidate[2], but high cosine similarity
  const queryVec = [1, 0, 0]
  const candVecs = [
    [0, 1, 0],
    [0, 0, 1],
    [0.98, 0.1, 0],
  ]
  const ranked = rankDualHybrid(candidates, { day: 3, tick: 60, query: '室外有氧锻炼' }, queryVec, candVecs, 0.5)
  assert.equal(ranked[0].priority, -1) // pinned strong evidence stays first
  assert.equal(ranked[1].text, '在操场参加了30分钟跑团慢跑活动')
})

test('selectMemoriesAsync uses embeddingProvider in dual mode and gracefully falls back to BM25 on error', async t => {
  const engine = await CampusSimulationEngine.create(local)
  t.after(() => engine.dispose())
  const s = engine.students[0]
  s.goals = []
  const memory = engine.memory

  for (let i = 0; i < 7; i++) {
    memory.recordEnvironment(a.id, {
      day: 1, tick: 30 + i, locale: library, eventId: 'idle',
      summary: `在窗边翻看普通草稿本编号${i}`, details: {},
    })
  }
  memory.recordEnvironment(a.id, {
    day: 1, tick: 5, locale: 'outdoor_sports_field', eventId: 'idle',
    summary: '在操场参加了三公里慢跑跑团', details: {},
  })

  const mockProvider: EmbeddingProvider = {
    model: 'mock-bge',
    async embed(texts) {
      return texts.map(txt => (txt.includes('锻炼') || txt.includes('慢跑') ? [1, 0] : [0, 1]))
    },
  }
  const embeddingResult = await selectMemoriesAsync(memory, s, 2, library, undefined, 50, {
    strategy: 'embedding',
    query: '想找室外有氧锻炼',
    embeddingProvider: mockProvider,
  })
  assert.ok(embeddingResult.some(line => line.includes('慢跑跑团')))

  const dualResult = await selectMemoriesAsync(memory, s, 2, 'outdoor_road_01', undefined, 50, {
    strategy: 'dual',
    query: '想找室外有氧锻炼',
    embeddingProvider: mockProvider,
  })
  assert.ok(dualResult.some(line => line.includes('慢跑跑团')))

  const failingProvider: EmbeddingProvider = {
    model: 'failing-bge',
    async embed() {
      throw new Error('simulated network failure')
    },
  }
  const fallbackResult = await selectMemoriesAsync(memory, s, 2, library, undefined, 50, {
    strategy: 'dual',
    query: '三公里慢跑 跑团',
    embeddingProvider: failingProvider,
  })
  assert.ok(fallbackResult.some(line => line.includes('慢跑跑团')))
})
