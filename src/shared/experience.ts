import type { EnvironmentMemory } from '../../server/memoryStore'
import { hobbyActions, hobbyByDorm } from './hobbies'

const venues: Record<string, string> = {
  outdoor_sports_field: '操场', outdoor_mirror_lake: '镜湖边', indoor_dining_hall: '食堂',
  indoor_library: '图书馆', indoor_flower_cafe: '花房咖啡厅',
}

export function meetingPlace(locale: string) {
  return venues[locale] ?? (hobbyByDorm[locale] ? '寝室' : '约定地点')
}

/** Also used for pre-upgrade recordings. A user-written appointment title,
 * a search string and a plan note are never proof of the desired outcome. */
export function experienceView(e: EnvironmentMemory): { result: string; intention?: string } {
  const d = e.details
  if (d.appointmentId) {
    const place = meetingPlace(e.locale)
    const intention = typeof d.plannedTitle === 'string' ? d.plannedTitle : e.summary.match(/一起完成了“([^”]+)”/)?.[1]
    if (d.status === 'missed') return { result: place + '的约定未履行。' +
      (d.arrived === true ? '我到场等过。' : d.arrived === false ? '我没到场。' : ''), intention }
    if (d.status === 'cancelled') return { result: place + '的约定已取消。', intention }
    if (d.status !== 'completed') return { result: place + '的约定尚无完成记录。', intention }
    const hobby = hobbyByDorm[e.locale]
    const action = e.eventId === 'study_together' ? '，一起自习' :
      e.eventId === 'cafe_hangout' ? '，一起聊天' :
      e.eventId === 'hobby_together' && hobby && d.hobby === hobby ? '，一起' + hobbyActions[hobby] :
      e.eventId === 'dine_together' ? '，一起用餐' +
        (typeof d.dish === 'string' ? (d.substituted ? '，我换菜后吃了' : '，我吃了') + d.dish : '') : ''
    return { result: '双方已在' + place + '见面赴约' + action + '。', intention }
  }
  if (e.eventId === 'study_in_library') {
    const intention = [d.requestedTopic ?? d.topic, d.requestedBook].filter(v => typeof v === 'string' && v !== d.book).join(' · ')
    if (d.searchMiss) return { result: '在图书馆检索，未找到匹配的馆藏。', intention }
    if (!d.book) return { result: '在图书馆自习。', intention }
    return { result: e.summary, intention }
  }
  if (e.eventId === 'eat_at_canteen' && d.substituted && typeof d.requestedDish === 'string') {
    return { result: e.summary, intention: '点' + d.requestedDish }
  }
  if (e.eventId === 'class_attendance' && d.status === 'skipped') return { result: String(d.courseName ?? '有一堂课') + '未出席。' }
  if (e.eventId === 'idle') return { result: '在原地停留。', intention: e.summary }
  return { result: e.summary }
}

export function describeExperience(e: EnvironmentMemory) {
  const { result, intention } = experienceView(e)
  return result + (intention ? ' 原打算（结果仅以上述记录为准）· ' + intention : '')
}
