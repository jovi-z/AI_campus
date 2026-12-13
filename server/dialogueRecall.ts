import type { StudentPersona } from '../src/shared/students'
import type { DialogueMemory, MemoryStore } from './memoryStore'
import { unsupportedAttendance } from './activityEvidence'

type Line = { speakerId: string; text: string }
type Identity = Pick<StudentPersona, 'id' | 'name' | 'major'>

/** Old records store "speaker：utterance". Only resolve labels against the
 * participants. A stale or ambiguous label is not a self-introduction. */
export function archivedSpeech(d: DialogueMemory, self: Identity, peer: Identity): Line[] {
  if (d.peerIds.length !== 1 || d.peerIds[0] !== peer.id || self.name === peer.name) return []
  const lines: Line[] = []
  for (const line of d.lines) {
    const speaker = [self, peer].find(p => line.startsWith(p.name + '：'))
    if (!speaker) return []
    lines.push({ speakerId: speaker.id, text: line.slice(speaker.name.length + 1).trim() })
  }
  return lines
}

/** Accept a bare answer only to a direct question, never from a speaker
 * label, a third-person reference or somebody guessing a classmate's name. */
export function introduction(lines: readonly Line[], speaker: Identity) {
  let name = false, major = false
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].speakerId !== speaker.id) continue
    const statements = lines[i].text.split(/[，。！,!、；;…]/)
      .map(clause => clause.trim().replace(/^(?:对了|嗯|那|其实|你好|嗨)/, ''))
      .filter(clause => !/[?？]|吗$/.test(clause))
    const declares = (prefixes: string[], value: string, ending: RegExp) =>
      !!value && statements.some(clause => prefixes.some(prefix => {
        const start = prefix + value
        return clause.startsWith(start) && ending.test(clause.slice(start.length))
      }))
    name ||= declares(['我叫', '我是', '我名字叫', '我的名字是', '我的名字叫', '叫我', '你可以叫我'],
      speaker.name, /^(?:就行|就好|就可以|呀|啊|啦|哦|呢)?$/)
    major ||= declares(['我是', '我学', '我读', '我是学', '我是读', '我读的是', '我学的是', '我在读', '我的专业是', '我专业是'],
      speaker.major, /^(?:专业|系)?(?:的|学生|的学生)?(?:呀|啊|啦|哦|呢)?$/)
    if (statements[0] === '我叫' + speaker.name || statements[0] === '我是' + speaker.name) {
      major ||= statements[1] === speaker.major + '的' || statements[1] === speaker.major + '专业的'
    }
    if (!i || lines[i - 1].speakerId === speaker.id) continue
    const question = lines[i - 1].text
    const asksName = /怎么称呼|你叫(?:什么|啥)|你的?名字(?:是|叫|呢)|(?:我叫|我是).{1,8}你呢/.test(question)
    const asksMajor = /什么专业|哪个专业|你学什么|你读什么专业|哪个系|我(?:学|读|是).{1,12}你呢/.test(question)
    if (!asksName && !asksMajor) continue
    const parts = lines[i].text.trim().replace(/^(嗯|你好|哦)[，,]/, '').split(/[，,。！!]/)
    const gaveName = asksName && !!speaker.name && parts[0] === speaker.name
    if (gaveName) name = true
    const answer = parts[gaveName ? 1 : 0]
    if ((asksMajor || gaveName) && speaker.major && answer?.startsWith(speaker.major)
      && /^(?:专业|系)?(?:的|学生|的学生)?$/.test(answer.slice(speaker.major.length))) major = true
  }
  return { name, major }
}

const filler = /^(?:嗯|哦|好的?|行|没事|没关系|谢谢(?:啊)?|谢啦|不客气|那?我先走[了啦]|回头见|再见|嗯，怎么了|你好|嗨|又碰见了)[。！？?!…]*$/
const question = /[？?]|吗$|呢$/

/** Keep the topic and a substantive reply, skipping pleasantries. The raw
 * transcript remains untouched in the handbook. */
export function dialogueGist(lines: readonly Line[], selfId: string) {
  const content = lines.filter((l, i) => l.text && (!filler.test(l.text) ||
    (i > 0 && question.test(lines[i - 1].text) && /^(嗯|好的?|行)[。！!]*$/.test(l.text))))
  if (!content.length) return
  // A substantive question can appear well after an opening pleasantry.
  let answer = -1
  for (let i = content.length - 1; i > 0; i--) {
    const line = content[i], previous = content[i - 1]
    if (question.test(previous.text) && line.speakerId !== previous.speakerId && !question.test(line.text) && !filler.test(line.text)) {
      answer = i
      break
    }
  }
  const selected = answer >= 2 ? [content[0], content[answer - 1], content[answer]] : content.slice(0, 2)
  // A later invitation must not erase the answer to the opening question.
  if (answer >= 3 && question.test(content[0].text) && content[0].speakerId !== content[1].speakerId) {
    selected.splice(1, 0, content[1])
  }
  if (answer < 2 && content.length > 2) {
    const last = content.slice(2).reverse().find(l => !question.test(l.text) &&
      !/^(?:我叫|我是|我读|我学|我也不太清楚|这个我也不太清楚|那?我先|回头见)/.test(l.text))
    if (last) selected.push(last)
  }
  return selected.map(l => {
    const self = l.speakerId === selfId
    const subject = self ? '我' : '对方'
    // Indirect speech. A classmate's "我主持" must not become the reader's task.
    const text = l.text.replace(/^(?:你好|嗨|嗯|同学)[，,]/, '')
      .replace(/《[^》]*》|[我你](?!们|俩)/g, word => word.length > 1 ? word : (word === '我') === self ? '我' : '对方')
    const limit = selected.length === 4 ? 16 : selected.length === 3 ? 23 : 36
    return (question.test(l.text) ? subject + '提问' : subject + '陈述') + ' · ' +
      (text.length > limit ? text.slice(0, limit - 1) + '…' : text)
  }).join(' / ')
}

export function recallDialogue(memory: MemoryStore, d: DialogueMemory, self: Identity | undefined, peer: Identity | undefined) {
  const lines = self && peer ? archivedSpeech(d, self, peer) : []
  // A false first-person claim in an old recording is still only speech.
  // Never consult another student's private history to check their story.
  const checked = lines.map((line, i) => line.speakerId === self?.id &&
    unsupportedAttendance(memory, self.id, line.text, lines.slice(Math.max(0, i - 4), i), d.day, d.tick)
    ? { ...line, text: '曾提及活动，未确认参加' } : line)
  const gist = self && dialogueGist(checked, self.id)
  if (gist) return gist
  // Old unlabelled logs can still carry a useful narrative. Do not adopt
  // an unattributed first-person quote as the student's intention.
  const note = d.topic || d.summary
  return /[我你]/.test(note) ? '曾交谈过，原话的说话人不明确' : note
}
