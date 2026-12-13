import assert from 'node:assert/strict'
import test from 'node:test'
import { defaultPersonas } from '../../src/shared/students'
import type { ScheduleStep } from '../../src/shared/simContracts'
import { CampusSimulationEngine } from '../engine'
import { library } from '../library'
import { shareableFacts } from '../motivation'

test('model reading chooses on site, records only on finish, and reveals no other shelf items in the next prompt', async t => {
  const reader = defaultPersonas[4]
  const prompts: string[] = []
  const engine = await CampusSimulationEngine.create({ sparse: true, stateDir: null, recordingsDir: null, rng: () => 1,
    startTick: 45, env: { LLM_API_KEY: 'fixture-only-key', LLM_BASE_URL: 'https://localhost.test/v1', LLM_MODEL: 'mock' },
    fetchImpl: async (_, init) => {
      const input = JSON.parse(String(init?.body)).messages
      const person = defaultPersonas.find(p => input[0].content.includes(p.name))!
      let step: ScheduleStep = { startTick: 45, endTick: 51, slots: 6, eventId: 'idle', locale: person.dorm, args: {} }
      if (person.id === reader.id) {
        prompts.push(input[1].content)
        if (prompts.length === 1) step = { ...step, eventId: 'move_to', endTick: 47, slots: 2, args: { target_locale: library } }
        else {
          const tick = prompts.length === 2 ? 47 : 49
          step = { startTick: tick, endTick: tick + 2, slots: 2, eventId: 'study_in_library', locale: library,
            args: tick === 47 ? { topic: '翻翻现代诗集，给周末读书会找点可聊的' } : { mode: 'study', topic: '整理读书会提纲' } }
        }
      }
      return Response.json({ choices: [{ message: { content: JSON.stringify({ steps: [step] }) } }] })
    } })
  t.after(() => engine.dispose())
  const s = engine.students[4], titles = engine.getWorldState().libraryBooks
  assert.equal(prompts.length, 1)
  await engine.stepTick()
  await engine.stepTick()
  assert.equal(prompts.length, 2)
  assert.ok(titles.every(title => prompts.every(text => !text.includes(title))))
  const title = String(s.schedule[s.activeStepIndex].args.book_title)
  assert.equal(s.locale, library)
  assert.equal(s.verb, '阅读')
  assert.ok(titles.includes(title) && s.thought?.text.includes(title))
  assert.equal(s.goals![0].status, 'active')
  await engine.stepTick()
  assert.deepEqual(shareableFacts(s, 1), [])
  await engine.stepTick()
  assert.equal(s.goals![0].status, 'completed')
  assert.equal(s.verb, '自习')
  assert.deepEqual(shareableFacts(s, 1).map(f => f.title), [title])
  assert.ok(prompts[2].includes(title))
  assert.ok(titles.filter(t => t !== title).every(t => !prompts[2].includes(t)))
  assert.equal(engine.getStudentMemory(s.id).environmentMemories[0].details.book, title)
  const replay = engine.recordings.get(engine.recordings.active!.id)
  assert.equal(replay.frames.at(-1)?.students[4].knownFacts?.[0].title, title)
  assert.doesNotThrow(() => engine.recordings.importRecording(replay))
})
