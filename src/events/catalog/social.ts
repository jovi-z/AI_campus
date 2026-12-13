import { defineEvent } from '../registry'
import { hobbyActivity, hobbyParameter } from './hobbies'
import { TICKS_PER_DAY } from '../../shared/simContracts'

const pairScope = { kind: 'locales', minParticipants: 2, maxParticipants: 2 } as const
const appointmentParams = {
  appointment_id: { type: 'string', description: '这次双人约定的 ID' },
  partner_id: { type: 'string', description: '同行同学的 ID' },
} as const

/** 双人偶遇与多人邀约/派对事件模板 */
export const socialEvents = [
  defineEvent({
    ...hobbyActivity,
    id: 'hobby_together',
    name: '一起体验爱好',
    category: 'social',
    description: '聊到具体爱好后，邀请同学来自己的寝室一起画画、弹琴、玩游戏或锻炼。',
    scope: { ...pairScope, locales: ['home_*'] },
    interruptible: false,
    parameters: { ...appointmentParams, hobby: hobbyParameter },
    visual: { verb: '一起练习', poseHint: 'busy', visualNotes: '两人在邀请人的设备旁一同活动。' },
  }),

  defineEvent<{ slots: number; target_id: string; opening_line: string; max_slots: number }>({
    id: 'initiate_chat',
    name: '向在场同学搭话',
    category: 'social',
    description: '向附近同学搭话。双方合计每四句占一帧，开场和回应计入，结束时不足四句按一帧算。',
    scope: {
      kind: 'locales',
      locales: [
        'outdoor_*',
        'indoor_library',
        'indoor_dining_hall',
        'indoor_flower_cafe',
        'indoor_teaching_building',
        'home_*',
      ],
      requireOtherAgent: true,
      minParticipants: 2,
      maxParticipants: 2,
    },
    timing: { kind: 'bounded', minSlots: 1, maxSlots: 4 },
    interruptible: true,
    parameters: {
      target_id: { type: 'string', required: true, description: '要搭话的对象 ID' },
      opening_line: { type: 'string', required: true, description: '第一句开场白' },
      max_slots: { type: 'integer', required: true, minimum: 1, maximum: 4, description: '最多交谈几帧，每帧两轮共四句，初次交谈和图书馆最多两帧' },
    },
    effects: {
      relationDeltaRange: [-5, 8],
    },
    visual: {
      verb: '交谈',
      poseHint: 'stand',
      bubbleTemplate: (_ctx, args) => String(args.opening_line),
      visualNotes: '双方小人走到相距约 1.5 米处彼此面朝对方站立，轮流张嘴说话并交替弹出对话气泡，听话的一方偶尔点头。',
    },
    validateArgs: (ctx, args) => {
      if (ctx.locale === 'indoor_library' && args.max_slots > 2) {
        return { ok: false, reason: '图书馆内交谈最多两帧（四轮）' }
      }
      if (args.slots > args.max_slots) {
        return { ok: false, reason: '聊天帧数 slots 不能超过约定的 max_slots' }
      }
      if (!ctx.nearbyAgentIds.includes(args.target_id)) {
        return { ok: false, reason: `目标 ${args.target_id} 不在当前地点，无法当面搭话` }
      }
      return { ok: true }
    },
    status: 'ready',
  }),

  defineEvent({
    id: 'dine_together',
    name: '一起在食堂吃饭',
    category: 'social',
    description: '和约好的同学坐在相邻餐桌旁一起用餐。',
    scope: { ...pairScope, locales: ['indoor_dining_hall'], props: ['dining_table'] },
    timing: { kind: 'fixed', slots: 2 },
    interruptible: false,
    parameters: appointmentParams,
    effects: { hungerDeltaOnFinish: -75, energyDeltaOnFinish: 12 },
    visual: { verb: '吃饭', poseHint: 'eat', propAnchor: 'dining_table', visualNotes: '两位同学坐在相邻餐位，边吃边聊。' },
    status: 'ready',
  }),

  defineEvent({
    id: 'cafe_hangout',
    name: '一起在咖啡厅聊天',
    category: 'social',
    description: '在花房咖啡厅找两个相邻座位，一起喝咖啡说说近况。',
    scope: { ...pairScope, locales: ['indoor_flower_cafe'], props: ['seat'] },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 4 },
    interruptible: false,
    parameters: appointmentParams,
    effects: { energyDeltaPerSlot: 5, hungerDeltaOnFinish: -20 },
    visual: { verb: '喝咖啡', poseHint: 'drink', propAnchor: 'seat', visualNotes: '两位同学坐在一起，交谈时偶尔端起咖啡杯。' },
    status: 'ready',
  }),

  defineEvent({
    id: 'study_together',
    name: '一起在图书馆自习',
    category: 'social',
    description: '在相邻的阅读桌前安静自习，偶尔轻声讨论。',
    scope: { ...pairScope, locales: ['indoor_library'], props: ['reading_table'] },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 6 },
    interruptible: false,
    parameters: appointmentParams,
    effects: { energyDeltaPerSlot: -2, hungerDeltaPerSlot: 1.5 },
    visual: { verb: '阅读', poseHint: 'read', propAnchor: 'reading_table', visualNotes: '两位同学并排看书，一起翻阅笔记。' },
    status: 'ready',
  }),

  defineEvent({
    id: 'exercise_or_walk_together',
    name: '一起慢跑或湖边散步',
    category: 'social',
    description: '和同学在运动场慢跑，或到镜湖边一起散步。',
    scope: { ...pairScope, locales: ['outdoor_sports_field', 'outdoor_mirror_lake'] },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 4 },
    interruptible: false,
    parameters: appointmentParams,
    effects: { energyDeltaPerSlot: -3, hungerDeltaPerSlot: 2.5 },
    visual: { verb: '散步', poseHint: 'stand', visualNotes: '两人结伴同行，休息时转向对方交谈。' },
    status: 'ready',
  }),

  defineEvent<{
    title: string
    locale: string
    start_tick: number
    duration_slots: number
    invite_ids: string[]
    event_type: 'appointment' | 'group_activity' | 'party'
  }>({
    id: 'propose_social_event',
    name: '发起双人邀约或校园派对',
    category: 'group',
    description: '创建一个未来的双人约会、小组活动或多人校园派对，向指定对象发出邀请并写入后续日程承诺。',
    scope: { kind: 'global' },
    timing: { kind: 'fixed', slots: 1 },
    interruptible: true,
    parameters: {
      event_type: {
        type: 'string',
        required: true,
        enum: ['appointment', 'group_activity', 'party'],
        description: '活动类型：appointment(双人邀约) / group_activity(小组自习或运动) / party(多人校园派对)',
      },
      title: { type: 'string', required: true, description: '活动主题（如：咖啡厅秋日读书派对）' },
      locale: { type: 'string', required: true, description: '约定举办地点 ID' },
      start_tick: { type: 'integer', required: true, minimum: 0, maximum: TICKS_PER_DAY - 1, description: '当天开始时间帧索引' },
      duration_slots: { type: 'integer', required: true, minimum: 2, maximum: 24, description: '活动持续帧数' },
      invite_ids: {
        type: 'array',
        itemsType: 'string',
        required: true,
        description: '首批邀请的同学 ID 列表',
      },
    },
    effects: {
      relationDeltaRange: [3, 12],
    },
    visual: {
      verb: '筹划活动',
      poseHint: 'write',
      bubbleTemplate: (_ctx, args) => `想约大家一起「${String(args.title)}」！`,
      visualNotes:
        '发起阶段：小人头顶弹出邀约气泡；派对正式开始时：所有到场参与者围聚在目标场地的座位/广场中央形成聚会圈，按回合轮流弹出欢快对话气泡与音符/欢呼小特效。',
    },
    validateArgs: (ctx, args) => {
      if (args.start_tick <= ctx.tick) {
        return { ok: false, reason: '活动开始时间必须晚于当前时间帧' }
      }
      if (!Array.isArray(args.invite_ids) || args.invite_ids.length === 0) {
        return { ok: false, reason: '至少需要邀请一位同学' }
      }
      return { ok: true }
    },
    status: 'draft',
  }),
] as const
