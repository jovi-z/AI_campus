/** Reproducible offline comparison. Never reads local state or provider credentials. */
import { CampusSimulationEngine } from '../server/engine'
import type { ActiveChatSession } from '../server/socialStore'
import { CHAT_LINES_PER_TICK, TICKS_PER_DAY, type DecisionEntry, type StudentGoal } from '../src/shared/simContracts'

function seeded(value: number) {
  return () => (value = (Math.imul(1664525, value) + 1013904223) >>> 0) / 4294967296
}

async function run(seed: number, days: number) {
  const engine = await CampusSimulationEngine.create({ sparse: true, startTick: 0, env: {}, automaticRecording: false,
    stateDir: null, recordingsDir: null, rng: seeded(seed), fetchImpl: async () => { throw Error('Offline only') } })
  // Save the last state for each observed conversation and keep each day's own log
  // and goal objects until midnight settlement, including completions at 24:00.
  const chats = new Map<string, ActiveChatSession>()
  const first = new Set<string>(), pairs = new Set<string>()
  const logs = new Set<DecisionEntry[]>(), goals = new Map<string, StudentGoal>()
  const transfers = new Map<string, { id: string; to: string; from: string; hops: number; day: number; tick: number }>()
  try {
    for (let tick = 0; tick < TICKS_PER_DAY * days; tick++) {
      for (const chat of engine.getSocialState().activeChats) {
        const pair = [chat.initiatorId, chat.responderId].sort().join('-')
        if (!pairs.has(pair)) first.add(chat.id)
        pairs.add(pair)
        chats.set(chat.id, chat)
      }
      for (const student of engine.students) {
        if (student.decisionLog) logs.add(student.decisionLog)
        for (const goal of student.goals ?? []) goals.set(goal.id, goal)
        for (const fact of student.knownFacts ?? []) {
          if (fact.status === 'heard' && fact.fromId) transfers.set(student.id + '/' + fact.id,
            { id: fact.id, to: student.id, from: fact.fromId, hops: fact.hops, day: fact.day, tick: fact.tick })
        }
      }
      await engine.stepTick()
    }
    let maxLinesPerTick = 0, slotMismatches = 0
    for (const chat of chats.values()) {
      const counts = new Map<number, number>()
      for (const line of chat.lines) counts.set(line.tick, (counts.get(line.tick) ?? 0) + 1)
      maxLinesPerTick = Math.max(maxLinesPerTick, ...counts.values())
      const slots = Math.ceil(chat.lines.length / CHAT_LINES_PER_TICK)
      if (counts.size !== slots || [chat.initiatorId, chat.responderId].some(id =>
        engine.memory.dialogues(id).find(m => m.id === chat.id)?.slots !== slots)) slotMismatches++
    }
    const booksRead = engine.students.flatMap(s => engine.memory.experiences(s.id, 1))
      .filter(m => m.eventId === 'study_in_library' && m.details.book).length
    return { seed, days, chats: [...chats.values()], first, maxLinesPerTick, slotMismatches, booksRead,
      logs: [...logs].flat(), goals: [...goals.values()],
      appointments: engine.getSocialState().appointments, transfers: [...transfers.values()] }
  } finally { engine.dispose() }
}

function summary(runs: Awaited<ReturnType<typeof run>>[]) {
  const days = runs.reduce((n, r) => n + r.days, 0)
  const chats = runs.flatMap(r => r.chats)
  const first = runs.flatMap(r => r.chats.filter(c => r.first.has(c.id)))
  const returning = runs.flatMap(r => r.chats.filter(c => !r.first.has(c.id)))
  const unique = new Set(chats.map(c => c.lines[0].text)).size
  const logs = runs.flatMap(r => r.logs)
  const count = (title: string) => logs.filter(l => l.title === title).length
  const goals = runs.flatMap(r => r.goals)
  const appointments = runs.flatMap(r => r.appointments)
  const paths = runs.flatMap(r => r.transfers)
  const ratio = (a: number, b: number) => b ? +(a / b).toFixed(4) : null
  const attempts = count('尝试搭话'), declined = count('婉拒搭话')
  const completed = goals.filter(g => g.status === 'completed').length
  const shortTerm = goals.filter(g => g.kind === 'opportunity')
  return { days, chats: chats.length, chatsPerDay: ratio(chats.length, days), openingTypes: unique,
    repeatedOpeningRate: ratio(chats.length - unique, chats.length), firstChats: first.length,
    meanFirstLines: ratio(first.reduce((n, c) => n + c.lines.length, 0), first.length),
    returningChats: returning.length,
    meanReturningLines: ratio(returning.reduce((n, c) => n + c.lines.length, 0), returning.length),
    maxLinesPerTick: Math.max(...runs.map(r => r.maxLinesPerTick)),
    slotMismatches: runs.reduce((n, r) => n + r.slotMismatches, 0),
    booksRead: runs.reduce((n, r) => n + r.booksRead, 0),
    maxFirstLines: Math.max(0, ...first.map(c => c.lines.length)),
    firstInvites: first.filter(c => c.attemptedInvitation || c.appointmentIds.length).length, passed: count('放弃搭话'),
    attempts, declined, refusalRate: ratio(declined, attempts),
    invitations: count('发出邀约'), appointments: appointments.length,
    acceptanceRate: ratio(count('接受邀约'), count('发出邀约')),
    fulfilled: appointments.filter(a => a.status === 'completed').length,
    heardOnce: paths.filter(p => p.hops === 1).length, heardTwice: paths.filter(p => p.hops === 2).length,
    verified: count('消息已核实'), goals: goals.length, completed, completionRate: ratio(completed, goals.length),
    opportunities: shortTerm.length, completedOpportunities: shortTerm.filter(g => g.status === 'completed').length }
}

const samples = []
for (let seed = 1; seed <= 10; seed++) samples.push(await run(seed, 1))
const week = await run(1, 7)
console.log(JSON.stringify({ seeds: samples.map(r => ({ seed: r.seed, chats: r.chats.length, first: r.first.size })),
  tenDays: summary(samples), continuousWeek: summary([week]), transfers: week.transfers }, null, 2))
