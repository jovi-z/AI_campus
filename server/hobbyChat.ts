import { hobbyByDorm, hobbyFromText, hobbyNames, interestsOf, type HobbyId } from '../src/shared/hobbies'
import type { StudentKernelSnapshot as Student } from '../src/shared/simContracts'
import type { DialogueMemory, EnvironmentMemory } from './memoryStore'
import type { ChatLine } from './socialStore'

// An interest is private until the speaker describes it as their own. Asking
// "你喜欢画画吗" or discussing a third party never establishes a shared hobby.
export function disclosedHobbies(s: Student, said: string[]) {
  const interests = interestsOf(s.persona)
  const disclosed = new Set<string>()
  for (const clause of said.flatMap(text => text.split(/[，。！？；,!?;]/))) {
    if (!/^我(?:自己|平常|平时|最近|一直|也|最|很|挺|还|特别|比较)*(?:喜欢|爱好是|爱|常|经常|在练)/.test(clause)
      || /不|没|别人|他|她|你|吗|么/.test(clause)) continue
    const id = hobbyFromText(clause)
    if (id && interests.includes(id)) disclosed.add(hobbyNames[id])
  }
  return [...disclosed]
}

export function knownHobbies(dialogues: readonly DialogueMemory[], peerId: string) {
  return [...new Set(dialogues.filter(d => d.peerIds.includes(peerId))
    .flatMap(d => d.introductions?.find(i => i.studentId === peerId)?.hobbies ?? []))]
}

export function latestSharedHobby(events: readonly EnvironmentMemory[], peerId: string) {
  for (let i = events.length - 1; i >= 0; i--) {
    const { details, eventId, locale, day } = events[i]
    if (eventId !== 'hobby_together' || details.status !== 'completed') continue
    if (Array.isArray(details.participantIds) && details.participantIds.includes(peerId) &&
      hobbyByDorm[locale] && details.hobby === hobbyByDorm[locale]) return { day, hobby: hobbyByDorm[locale] }
  }
}

const exchanges: Record<HobbyId, {
  opener: string[]; shared: string; curious: string; follow: string; close: string
  activity: [string, string]
}> = {
  drawing: {
    opener: ['我喜欢画画，可是树影好难画啊。', '我平时爱画速写，树影总画得太实。'],
    shared: '我也喜欢画画，你试过留点白吗？', curious: '树影是要画出每片叶子吗？',
    follow: '我想试试只画一大片浅灰，留几个光斑。', close: '感觉会有风吹过的样子。',
    activity: ['先铺一层浅灰吧，我来调色。', '这几处留白像不像阳光？'],
  },
  piano: {
    opener: ['我喜欢弹钢琴，快的曲子老是越弹越急。', '我平时爱练琴，就是左手总赶拍子。'],
    shared: '我也喜欢弹钢琴，你会左右手分开练吗？', curious: '能不能先只练一只手？',
    follow: '嗯，我想先把左手的节奏练稳。', close: '再合起来应该就顺了。',
    activity: ['我弹低音，你试试右边这几个白键。', '咱们慢一点，从这小节再来一遍。'],
  },
  gaming: {
    opener: ['我喜欢玩解谜游戏，尤其是双人闯关的。', '我平时爱玩游戏，最近想试双人解谜。'],
    shared: '我也喜欢玩游戏，得两个人配合吧？', curious: '两个人怎么解谜呀？',
    follow: '比如一个人踩机关，另一个人去开门。', close: '听着挺考验默契的。',
    activity: ['我来踩机关，你试试那扇门。', '开了！这关咱们换个位置试试。'],
  },
  sport: {
    opener: ['我平时爱运动，想在寝室练练体能。', '我挺喜欢健身的，想找点不吵的动作。'],
    shared: '我也喜欢健身，你练平板支撑吗？', curious: '做平板支撑怎么样？',
    follow: '垫子就够了，还不用跳来跳去。', close: '确实，不怕吵到楼下。',
    activity: ['先活动一下肩膀，再试试平板支撑。', '歇一会儿，换我来计时。'],
  },
}

const followUps: Record<HobbyId, [string, string, string, string]> = {
  drawing: ['上次一块儿画画挺有意思的。', '你还想画点什么？', '想画一张傍晚的校园。', '可以试试把路灯也画进去。'],
  piano: ['上次两个人弹钢琴，比我自己练好玩。', '要不要换首慢点的曲子？', '嗯，我想找一首像说话一样的。', '那可以试试给诗配乐。'],
  gaming: ['上回那个双人游戏还挺有意思。', '你还想玩哪种？', '想试试两个人看到的地图不一样的。', '那就得边走边给对方指路了。'],
  sport: ['上次那组体能训练，强度还行吗？', '还行，中间能多歇一会儿就更好。', '嗯，休息也算训练的一部分。', '那这部分我最擅长了。'],
}

export function hobbyExchange(s: Student, peer: Student, day: number, tick: number, previous?: DialogueMemory,
    played?: HobbyId, atDoor = false): [string, string, string, string, string] | undefined {
  if (!previous || (s.destination && !atDoor) || previous.topic?.startsWith('爱好 · ')) return
  const hobby = hobbyByDorm[s.dorm]
  if (!hobby || !interestsOf(s.persona).includes(hobby)) return
  const seed = day * 13 + tick + s.id.charCodeAt(s.id.length - 1)
  if (seed % 3 !== 0) return
  const topic = '爱好 · ' + hobbyNames[hobby]
  if (played === hobby) return [topic, ...followUps[hobby]]
  const line = exchanges[hobby]
  const reply = interestsOf(peer.persona).includes(hobby) ? line.shared : line.curious
  return [topic, line.opener[seed % 2], reply, line.follow, line.close]
}

/** Only the host can offer their own equipment. A venue or an overheard
 * announcement alone is not a conversation about trying a hobby together. */
export function hostHobby(s: Student, lines: readonly ChatLine[]) {
  const hobby = hobbyByDorm[s.dorm]
  if (!hobby || !interestsOf(s.persona).includes(hobby)) return
  let discussed = false
  for (const line of lines) {
    if (line.factId || hobbyFromText(line.text) !== hobby) continue
    if (/不想|不太?喜欢|没兴趣|不感兴趣|讨厌/.test(line.text)) return
    if (hobby === 'sport' && !/体能|健身|哑铃|拉伸|力量训练|运动(?!场)/.test(line.text)) continue
    discussed = true
  }
  return discussed ? hobby : undefined
}

export function hobbyActivityLine(hobby: HobbyId, second: boolean) {
  return exchanges[hobby].activity[Number(second)]
}
