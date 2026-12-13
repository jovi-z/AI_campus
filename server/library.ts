import type { ScheduleStep, StudentKernelSnapshot } from '../src/shared/simContracts'

export const library = 'indoor_library'
const value = (text: unknown) => typeof text === 'string' ? text.trim() : ''
const compact = (text: string) => text.replace(/[\s《》“”‘’·，、]/gu, '')

/** Older plans only specified a topic. Reading intentions still work, but
 * ordinary coursework, notes and items brought from home are not library books. */
export function wantsShelfBook(step: ScheduleStep) {
  const { args, note } = step
  const request = value(args.book_title)
  const aim = value(args.topic) + ' ' + value(note)
  if (args.mode === 'study' || /自带|自己带|私[有人]|无书|不借书|不看书/.test(request + ' ' + value(note))) return false
  if (request && !/《.+》/.test(request) && /笔记|讲义|课件|资料|作业|草图|教材|习题|论文/.test(request)) return false
  if (args.mode === 'read' || request) return true
  if (/自带|自己带|私[有人]|无书|不借书|不看书|读书会提纲|读书笔记/.test(aim)) return false
  if (/(?:翻阅|读一读|翻读|阅读).{0,16}(?:笔记|讲义|课件|作业|草图|习题|资料|教材|论文)/.test(aim)) return false
  return /诗集|诗选|(?:找|翻|读)(?:几首|首|现代)?诗|散文集|小说|找本书|挑本书|翻书|借书|看书|读书(?!会)|读一本|读本书|选书|翻阅|找书|读一读|阅读(?!室|区|桌)|翻翻《|读《|翻读|翻.{0,8}的书/.test(aim)
}

// Shelving cues only rank physical titles on this map. They do not become
// facts about a book's contents or add titles to the student's knowledge.
const shelfCues: Record<string, RegExp> = {
  '写给下一位读者': /诗|文学|读书会|书信|写作/,
  '最后一班慢船': /诗|文学|旅行|湖|水/,
  '镇上的猫会说话吗': /动植物|生物|动物|猫|自然/,
  '居民手册·第〇版': /城市|城乡|建筑|街区|规划/,
  '第十三级台阶': /推理|逻辑|算法|数学/,
  '失眠者年鉴': /睡眠|心理|失眠/,
  '如何优雅地迟到': /日常生活|时间|迟到/,
}

type Reader = Pick<StudentKernelSnapshot, 'id' | 'knownFacts' | 'persona'>

/** Resolve at the library desk, never while validating a future plan. */
export function chooseBook(books: string[], reader: Reader, step: ScheduleStep, day: number) {
  if (step.eventId !== 'study_in_library' || step.locale !== library || !books.length || !wantsShelfBook(step)) return
  const request = value(step.args.book_title)
  const intent = value(step.args.topic) + ' ' + value(step.note)
  const words = compact(request || intent)
  const exact = books.find(title => words.includes(compact(title)))
  if (exact) return { title: exact, substituted: false }

  const profile = reader.persona?.hobbies.join(' ') ?? ''
  const alreadyRead = new Set(reader.knownFacts?.filter(f => f.kind === 'book' && f.status !== 'heard').map(f => f.title))
  const score = (title: string) => {
    const cues = shelfCues[title]
    return Number(!alreadyRead.has(title)) * 5 + (cues?.test(intent) ? 4 : Number(!!cues?.test(profile)))
  }
  const best = Math.max(...books.map(score))
  const candidates = books.filter(title => score(title) === best)
  const index = (day + step.startTick + (Number(reader.id.slice(-2)) || 0)) % candidates.length
  return { title: candidates[index], substituted: !!request }
}
