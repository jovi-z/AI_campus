import { defineEvent } from '../registry'

/** 全局基础事件：任意地点常驻暴露给 LLM */
export const basicEvents = [
  defineEvent<{ slots: number; reason?: string }>({
    id: 'idle',
    name: '原地发呆 / 等待',
    category: 'basic',
    description: '什么都不做，在原地稍微休息、发呆或等人。用于显式填补碎片时间。',
    scope: { kind: 'global' },
    timing: { kind: 'bounded', minSlots: 1, maxSlots: 6 },
    interruptible: true,
    parameters: {
      reason: { type: 'string', description: '发呆或等待的简短原因（可选）' },
    },
    effects: {
      energyDeltaPerSlot: 2,
      hungerDeltaPerSlot: 1,
    },
    visual: {
      verb: '歇脚',
      poseHint: 'rest',
      bubbleTemplate: (_ctx, args) => (args.reason ? String(args.reason) : '稍微发会儿呆……'),
      visualNotes: '小人停在当前位置保持自然呼吸与四处张望；若填了 reason 则偶尔弹出简短心声气泡。',
    },
    status: 'ready',
  }),

  defineEvent<{ target_locale: string }>({
    id: 'move_to',
    name: '前往校园其他地点',
    category: 'basic',
    description: '离开当前地点，沿校园林荫道步行前往目标建筑或室外区域。',
    scope: { kind: 'global' },
    timing: {
      kind: 'dynamic',
      description: '查校园路程表，按整段步行分钟数除以 10 后四舍五入，不同地点至少一帧',
      computeSlots: (ctx, args) => {
        const dest = String(args.target_locale ?? '')
        if (!dest || dest === ctx.locale) return 0
        return ctx.travelSlots?.(ctx.locale, dest) ?? 0
      },
    },
    interruptible: true,
    parameters: {
      target_locale: {
        type: 'string',
        required: true,
        description: '目标地点 ID（如 indoor_library、indoor_dining_hall、outdoor_sports_field）',
      },
    },
    effects: {
      energyDeltaPerSlot: -1,
      hungerDeltaPerSlot: 1,
    },
    visual: {
      verb: '前往',
      poseHint: 'stand',
      bubbleTemplate: (ctx, args) => `出发，去${ctx.localeName?.(String(args.target_locale)) ?? args.target_locale}！`,
      visualNotes: '小人走出当前建筑房门，沿 CampusRoutes 最短路径平滑步行（8帧走路动画）直至进入目标地点入口。',
    },
    validateArgs: (ctx, args) => {
      if (args.target_locale === ctx.locale) {
        return { ok: false, reason: '你已经在该地点了，无需重复移动' }
      }
      return { ok: true }
    },
    status: 'ready',
  }),

  defineEvent<{ target_locale: string; remaining_slots: number }>({
    id: 'resume_move',
    name: '恢复中断的行程',
    category: 'basic',
    description: '路上偶遇搭话或突发事件结束后，从当前中途位置继续前往原定目的地，仅消耗剩余时间片。',
    scope: { kind: 'global' },
    timing: {
      kind: 'dynamic',
      description: '按中断时记录的剩余时间片数计算，剩余路程依实际分钟数四舍五入，至少一帧',
      computeSlots: (_ctx, args) => {
        return typeof args.remaining_slots === 'number' ? args.remaining_slots : 0
      },
    },
    interruptible: true,
    parameters: {
      target_locale: { type: 'string', required: true, description: '原目的地地点 ID' },
      remaining_slots: { type: 'integer', required: true, minimum: 1, description: '剩余步行时间片数' },
    },
    effects: {
      energyDeltaPerSlot: -1,
      hungerDeltaPerSlot: 1,
    },
    visual: {
      verb: '前往',
      poseHint: 'stand',
      bubbleTemplate: '继续赶路吧',
      visualNotes: '小人从路途中暂停的坐标点重新面向目的地，沿剩余路网节点走完剩下路程。',
    },
    status: 'ready',
  }),
] as const
