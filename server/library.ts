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
  if (request && !/《.+》/.test(request) && /笔记|讲义|课件|作业|草图/.test(request)) return false
  if (args.mode === 'read') return !/自带|自己带|私人资料|个人笔记/.test(aim)
  if (request) return /《.+》/.test(request) || !/资料|教材|习题|论文/.test(request)
  if (/自带|自己带|私[有人]|无书|不借书|不看书|读书会提纲|读书笔记/.test(aim)) return false
  if (/(?:翻阅|读一读|翻读|阅读).{0,16}(?:笔记|讲义|课件|作业|草图|习题|资料|教材|论文)/.test(aim)) return false
  return /图鉴|辨识手册|查阅.{0,12}(?:馆藏|专著|参考书)|诗集|诗选|(?:找|翻|读)(?:几首|首|现代)?诗|散文集|小说|找本书|挑本书|翻书|借书|看书|读书(?!会)|读一本|读本书|选书|翻阅|找书|读一读|阅读(?!室|区|桌)|翻翻《|读《|翻读|翻.{0,8}的书/.test(aim)
}

// The shelves on the map are display copies. The library desk also has a
// subject catalogue. Neither list is given to the planner or the model.
const references: Record<string, RegExp> = {
  '春芽与叶片：校园植物辨识图鉴': /植物|新芽|春芽|嫩芽|顶芽|侧芽|叶脉|叶序|叶片|树木|树种|草木|物候|自然观察/,
  '校园苔藓与蕨类观察手册': /苔藓|蕨类|自然观察/,
  '建筑采光与空间速写': /建筑|采光|光影|窗洞|日照|透视|速写/,
  '园林建筑与庭院设计': /园林|景观|庭院/,
  '数据结构与算法设计实例': /算法|数据结构|图论|复杂度|动态规划|排序|编程|程序设计/,
  '城市街区与公共空间调查': /城乡|街区|城市|公共空间|人流|交通规划/,
  '中国现代文学作品选读': /现代文学|现当代文学|中国文学|现代散文|现代小说/,
  '现代诗选与赏读': /诗歌|诗选|诗集|现代诗|读.{0,3}诗/,
  '湖泊生态与水质采样实务': /湖泊|湖水|水质|水样|水体|水环境|采样|环境工程/,
}

const leisure: Record<string, RegExp> = {
  '写给下一位读者': /文学|读书会|书信|写作|散文/,
  '最后一班慢船': /小说|旅行|故事/,
  '镇上的猫会说话吗': /动物|猫|童话/,
  '居民手册·第〇版': /城市生活|日常生活/,
  '第十三级台阶': /推理|悬疑/,
  '失眠者年鉴': /睡眠|失眠/,
  '如何优雅地迟到': /日常生活|迟到/,
}

export function libraryCatalogue(display: string[]) {
  return display.length ? [...new Set([...display, ...Object.keys(references)])] : []
}

type Reader = Pick<StudentKernelSnapshot, 'id' | 'knownFacts' | 'persona'>

export function requestedBook(step: ScheduleStep) {
  if (typeof step.args.requested_book === 'string') return step.args.requested_book
  const intent = value(step.args.topic) + ' ' + value(step.note)
  return value(step.args.book_title) || intent.match(/《([^》]+)》/u)?.[1] || ''
}

/** Resolve at the library desk, never while validating a future plan. */
export function chooseBook(books: string[], reader: Reader, step: ScheduleStep, day: number) {
  if (step.eventId !== 'study_in_library' || step.locale !== library || !books.length || !wantsShelfBook(step)) return
  const request = requestedBook(step)
  const topic = value(step.args.topic)
  const intent = topic + ' ' + value(step.note)
  const words = compact(value(step.args.book_title) || request || intent)
  const exact = books.find(title => words.includes(compact(title)))
  if (exact) return { title: exact, substituted: !!request && !compact(request).includes(compact(exact)) }

  // Choose a relevant shelf first. An unread novel must never outrank the
  // only relevant reference, even if the reader has consulted it before.
  const subject = request + ' ' + (topic || value(step.note))
  const referencesFound = Object.keys(references).filter(title => references[title].test(subject))
  const stories = books.filter(title => leisure[title]?.test(subject))
  const specialist = /图鉴|手册|专业|研究|论文|教材|参考书|查阅|查找|资料|辨识|学术|专著|物理|化学|工程|天文|数学|技术/.test(subject)
  const browsing = /随便|随手|休闲|放松|闲书|找本书|挑本书|感兴趣|课外|自由阅读/.test(subject) ||
    /^(看书|读书|阅读|翻书)$/.test(topic)
  let available: string[]
  if (referencesFound.length) available = referencesFound.filter(title => books.includes(title))
  else if (specialist) return
  else if (stories.length) available = stories
  else {
    // Legacy plans sometimes supplied a placeholder title for casual reading.
    // A specific modern lookup must come back empty if no shelf fits.
    if (!browsing && (request ? step.args.mode === 'read' : topic)) return
    available = books.filter(title => !references[title])
  }
  if (!available.length) return

  const profile = reader.persona?.hobbies.join(' ') ?? ''
  const alreadyRead = new Set(reader.knownFacts?.filter(f => f.kind === 'book' && f.status !== 'heard').map(f => f.title))
  const score = (title: string) => Number(!alreadyRead.has(title)) * 2 + Number(!!leisure[title]?.test(profile))
  const best = Math.max(...available.map(score))
  const candidates = available.filter(title => score(title) === best)
  const index = (day + step.startTick + (Number(reader.id.slice(-2)) || 0)) % candidates.length
  return { title: candidates[index], substituted: !!request }
}
