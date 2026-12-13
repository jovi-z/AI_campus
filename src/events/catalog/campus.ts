import { defineEvent } from '../registry'
import { hobbyActivity, hobbyParameter } from './hobbies'
import { maxVisitSlots } from '../../shared/activities'

const venues = ['outdoor_sports_field', 'indoor_flower_cafe', 'indoor_library', 'indoor_teaching_building'] as const
const checkNotice = '请先查看现场信息，核对已知的活动编号、地点和开放时段。'

/** 校园场景专属事件示例（按当前所在地点动态暴露给 LLM） */
export const campusEvents = [
  defineEvent({
    ...hobbyActivity,
    id: 'practice_hobby',
    name: '在寝室练习爱好',
    category: 'solo',
    description: '课余使用自己寝室里的绘板、钢琴、电竞桌或运动器具。',
    scope: { kind: 'locales', locales: ['home_*'], maxParticipants: 1 },
    interruptible: true,
    parameters: { hobby: hobbyParameter },
    visual: { verb: '练习爱好', poseHint: 'busy', visualNotes: '学生在自己的设备前练习。' },
  }),

  defineEvent<{ slots: number }>({
    id: 'sleep_in_dorm',
    name: '在宿舍睡觉',
    category: 'solo',
    description: '在自己宿舍的单人床上睡觉或午休，大幅恢复精力。睡眠中不会被路人打扰。',
    scope: {
      kind: 'locales',
      locales: ['home_*'],
      props: ['bed'],
    },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 54 },
    interruptible: false,
    effects: {
      energyDeltaPerSlot: 8,
      hungerDeltaPerSlot: 0.5,
    },
    visual: {
      verb: '睡觉',
      poseHint: 'sleep',
      propAnchor: 'bed',
      bubbleTemplate: '晚安，好好睡一觉……',
      visualNotes: '小人走到宿舍单人床边躺下闭眼，头顶周期性飘出 zzz 粒子特效；鼠标悬停掀开屋顶可见睡姿。',
    },
    status: 'ready',
  }),

  defineEvent<{ meal_note?: string }>({
    id: 'eat_at_canteen',
    name: '在校园食堂用餐',
    category: 'solo',
    description: '在食堂递餐口打饭后坐到餐桌旁享用正餐，快速消除饥饿感。',
    scope: {
      kind: 'locales',
      locales: ['indoor_dining_hall'],
      props: ['dining_table'],
    },
    timing: { kind: 'fixed', slots: 2 },
    interruptible: true,
    parameters: {
      meal_note: { type: 'string', description: '仅填自己已知且想点的当餐具体菜名，未知则省略。偏好如清淡、热食写在 note，到窗口再按当餐菜单点菜。' },
    },
    effects: {
      hungerDeltaOnFinish: -75,
      energyDeltaOnFinish: 12,
    },
    visual: {
      verb: '吃饭',
      poseHint: 'eat',
      propAnchor: 'dining_table',
      bubbleTemplate: (_ctx, args) => (args.meal_note ? `想吃${String(args.meal_note)}，看看窗口有没有。` : '看看今天窗口有什么。'),
      visualNotes: '小人走到食堂餐桌旁坐下，触发内置 eat 端碗吃饭动画并冒出食物热气（steam 特效）。',
    },
    status: 'ready',
  }),

  defineEvent<{ slots: number }>({
    id: 'attend_class',
    name: '在教学楼上课',
    category: 'solo',
    description: '按本人课表在教学楼听课，通常一整堂 60 至 90 分钟。',
    scope: {
      kind: 'locales',
      locales: ['indoor_teaching_building'],
      props: ['lecture_desk'],
    },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 9 },
    interruptible: true,
    effects: { energyDeltaPerSlot: -2, hungerDeltaPerSlot: 1.5 },
    visual: {
      verb: '上课',
      poseHint: 'write',
      propAnchor: 'lecture_desk',
      bubbleTemplate: '把老师刚讲的例题记下来。',
      visualNotes: '学生坐在各自的课桌前，低头写课堂笔记。',
    },
    status: 'ready',
  }),

  defineEvent<{ slots: number; mode?: 'read' | 'study'; topic?: string; book_title?: string }>({
    id: 'study_in_library',
    name: '在图书馆阅读或自习',
    category: 'solo',
    description: '在图书馆阅读桌或写作桌专注看书、写作业或查资料。',
    scope: {
      kind: 'locales',
      locales: ['indoor_library'],
      props: ['reading_table'],
    },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 12 },
    interruptible: true,
    parameters: {
      mode: { type: 'string', enum: ['read', 'study'], description: 'read 到馆选书或查找参考书，可能未找到。study 自习或复习自己的资料' },
      topic: { type: 'string', description: '查找资料时写学科主题，休闲阅读时可省略。自习写复习主题或课程名' },
      book_title: { type: 'string', description: '已知的具体书名。留空会在到馆阅读时从书架上挑选' },
    },
    effects: {
      energyDeltaPerSlot: -2,
      hungerDeltaPerSlot: 1.5,
    },
    visual: {
      verb: '阅读',
      poseHint: 'read',
      propAnchor: 'reading_table',
      bubbleTemplate: (_ctx, args) => args.search_miss ? '没找到合适的书，再查查目录吧。' : args.mode === 'read' || args.book_title
        ? '看看书架上有什么。' : args.topic ? `整理一下${String(args.topic)}。` : '安静自习一会儿。',
      visualNotes: '小人走到图书馆阅读桌或写作桌前，触发内置 read 翻书姿势（若 topic 包含写作/画图可切换 write 姿势）。',
    },
    status: 'ready',
  }),

  defineEvent<{ slots: number; drink?: string }>({
    id: 'drink_at_cafe',
    name: '在校园咖啡厅喝咖啡放松',
    category: 'solo',
    description: '在花房咖啡厅点一杯饮品或小甜点，坐下来休息提神、整理思路。',
    scope: {
      kind: 'locales',
      locales: ['indoor_flower_cafe'],
      props: ['seat'],
    },
    timing: { kind: 'bounded', minSlots: 1, maxSlots: 4 },
    interruptible: true,
    parameters: {
      drink: { type: 'string', description: '想点的饮品（如：拿铁、手冲咖啡、抹茶蛋糕）' },
    },
    effects: {
      energyDeltaPerSlot: 5,
      hungerDeltaOnFinish: -20,
    },
    visual: {
      verb: '喝咖啡',
      poseHint: 'drink',
      propAnchor: 'small_table_greenhouse_chair_south__seat',
      bubbleTemplate: (_ctx, args) => (args.drink ? `来一杯${String(args.drink)}提提神~` : '咖啡香气真让人放松'),
      visualNotes: '小人先靠近点单柜台停顿片刻，再坐到咖啡厅花房座位或主厅座位，触发 drink 端杯姿势与轻微热气特效。',
    },
    status: 'draft',
  }),

  defineEvent<{ slots: number }>({
    id: 'jog_at_sports_field',
    name: '在运动场慢跑锻炼',
    category: 'solo',
    description: '沿着运动场的红白塑胶跑道慢跑刷圈，锻炼身体但会消耗精力并增加饥饿感。',
    scope: {
      kind: 'locales',
      locales: ['outdoor_sports_field'],
    },
    timing: { kind: 'bounded', minSlots: 2, maxSlots: 6 },
    interruptible: true,
    effects: {
      energyDeltaPerSlot: -4,
      hungerDeltaPerSlot: 3,
    },
    visual: {
      verb: '跑步锻炼',
      poseHint: 'busy',
      bubbleTemplate: '绕着操场再跑两圈！',
      visualNotes: '小人在运动场塑胶跑道区域沿椭圆轨迹较快步速循环慢跑（可加速走路帧率），结束后走到场边长椅擦汗歇脚。',
    },
    status: 'draft',
  }),

  defineEvent({
    id: 'inspect_activity',
    name: '查看现场信息',
    category: 'solo',
    description: '留意附近的告示、海报或菜单，可能没有新消息。',
    scope: { kind: 'locales', locales: [...venues, 'outdoor_plaza_01'], maxParticipants: 1 },
    timing: { kind: 'fixed', slots: 1 },
    interruptible: true,
    validateArgs: (_ctx, args) => Object.keys(args).length === 0
      ? { ok: true } : { ok: false, reason: '查看现场信息无需参数，请将 args 留空。' },
    visual: { verb: '查看现场信息', poseHint: 'read', bubbleTemplate: '看看这边有什么新消息。',
      visualNotes: '停在现场，抬头浏览周围的告示或菜单。' },
    status: 'ready',
  }),

  defineEvent<{ activity_id: string; slots: number }>({
    id: 'join_activity',
    name: '参加现场活动',
    category: 'solo',
    description: '在已知的开放时段到现场参与活动，具体情况以到场时为准。',
    scope: { kind: 'locales', locales: venues, maxParticipants: 1 },
    timing: { kind: 'bounded', minSlots: 1, maxSlots: 6 },
    parameters: { activity_id: { type: 'string', required: true, description: '从自己已了解的活动中选一个编号' } },
    interruptible: true,
    isAvailable: ctx => ctx.canJoinActivity ? { ok: true } : { ok: false, reason: checkNotice },
    validateArgs: (ctx, args) => Object.keys(args).every(key => key === 'activity_id' || key === 'slots') &&
      ctx.canJoinActivity?.(args.activity_id, args.slots) && args.slots <= maxVisitSlots(args.activity_id)
      ? { ok: true } : { ok: false, reason: checkNotice },
    visual: { verb: '参加活动', poseHint: 'stand', bubbleTemplate: '到了，去现场看看。',
      visualNotes: '在现场停留一段时间，结束后按实际体验记录见闻。' },
    status: 'ready',
  }),

  defineEvent({
    id: 'read_bulletin_board',
    name: '查看校园公告栏',
    category: 'solo',
    description: '在广场或教学楼查看这块公告板上实际张贴的通知，记下标题和内容。',
    scope: { kind: 'locales', locales: ['outdoor_plaza_01', 'indoor_teaching_building'], props: ['plaza_bulletin_board', 'lecture_bulletin'] },
    timing: { kind: 'fixed', slots: 1 },
    interruptible: true,
    visual: { verb: '看公告', poseHint: 'read', propAnchor: 'plaza_bulletin_board', bubbleTemplate: '看看今天贴了什么。', visualNotes: '学生停在当前公告板前，抬头浏览新通知。' },
    status: 'ready',
  }),

  defineEvent<{ title: string; content: string; linked_event_id?: string }>({
    id: 'post_campus_bulletin',
    name: '在中心广场张贴校园海报',
    category: 'social',
    description: '在中心广场校园公告栏张贴活动通知、读书派对海报或寻物启事，所有路过查看公告栏的人都能看见。',
    scope: {
      kind: 'locales',
      locales: ['outdoor_plaza_01'],
      props: ['plaza_bulletin_board'],
      maxParticipants: 1,
    },
    timing: { kind: 'fixed', slots: 1 },
    interruptible: true,
    parameters: {
      title: { type: 'string', required: true, description: '海报标题' },
      content: { type: 'string', required: true, description: '海报正文（含时间、地点、欢迎谁来）' },
      linked_event_id: { type: 'string', description: '关联的聚会/派对事件 ID（可选）' },
    },
    visual: {
      verb: '张贴海报',
      poseHint: 'post',
      propAnchor: 'plaza_bulletin_board',
      bubbleTemplate: (_ctx, args) => `贴好了！「${String(args.title)}」`,
      visualNotes: '小人走到中心广场公告栏正前方，触发内置 post 张贴动作，并在头顶弹出刚贴出的海报标题气泡。',
    },
    status: 'ready',
  }),
] as const
