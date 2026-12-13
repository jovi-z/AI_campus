import type { ClientToServerMsg, WorldMeta } from '../src/shared/simContracts'
import type { TeamEntry, TeamMember, TeamSummary } from '../src/shared/team'
import type { CampusSimulationEngine } from './engine'
import { TeamCosts } from './llm/costs'
import { readState, writeState } from './stateFiles'
import { WorldSaves } from './worldSaves'

// Never serialize request text, paths, model configuration or exception messages into the audit trail.
export function httpAction(method: string, path: string) {
  switch (path) {
    case '/api/world/reset': return '重置世界'
    case '/api/world/auto-pause': return '调整自动暂停'
    case '/api/llm/config': return '修改模型服务或学生绑定'
    case '/api/recordings/import': return '导入录像'
    case '/api/recordings/export': return '导出录像'
    case '/api/social/encounter': return '尝试偶遇'
    case '/api/team/budget': return '修改模型单价或月预算'
    case '/api/team/saves': return '保存世界'
  }
  if (path.startsWith('/api/team/saves/')) return method === 'DELETE' ? '删除世界存档' : '恢复世界存档'
  if (path.startsWith('/api/llm/providers/')) return '删除模型服务'
  if (path.startsWith('/api/students/')) return '修改学生人设'
  return method === 'DELETE' ? '删除录像' : '修改录像标题'
}

export function commandAction(cmd: ClientToServerMsg) {
  switch (cmd.type) {
    case 'set_weather': return '切换天气为' + ({ clear: '晴天', cloudy: '多云', rain: '雨天', snow: '雪天' })[cmd.weather]
    case 'set_speed': return '调整为 ' + cmd.speed + ' 倍速'
    case 'pause': return '暂停世界'
    case 'play': return '开始运行'
    case 'step_once': return '前进一帧'
    case 'trigger_encounter': return '尝试偶遇'
    case 'interrupt_agent': return '打断学生行动'
    case 'move': return '调整学生目的地'
    case 'speak': return '让学生发言'
    case 'reset_day': return '重置世界'
  }
}

export class TeamConflict extends Error {}

export class TeamWorkspace {
  readonly costs: TeamCosts
  private readonly snapshots?: WorldSaves
  private readonly online = new Map<string, TeamMember>()
  private entries: TeamEntry[]
  private writes = 0
  private replacing = false

  constructor(private readonly dir: string | null, mapHash: string) {
    this.entries = readState<TeamEntry[]>(dir, 'team-log.json') ?? []
    this.costs = new TeamCosts(dir)
    if (dir) this.snapshots = new WorldSaves(dir, mapHash)
  }

  get saves() {
    if (!this.snapshots) throw new Error('共享世界尚未配置存档目录。')
    return this.snapshots
  }

  connect(user: string) {
    const member = this.online.get(user) ?? { user, connections: 0, since: new Date().toISOString() }
    member.connections++
    this.online.set(user, member)
    let left = false
    return () => {
      if (left) return
      left = true
      if (!--member.connections) this.online.delete(user)
    }
  }

  log(before?: number) {
    const matches = before === undefined ? this.entries : this.entries.filter(e => e.id < before)
    return { entries: matches.slice(0, 50), more: matches.length > 50 }
  }

  get revision() { return this.entries.find(entry => entry.ok)?.id ?? 0 }

  summary(user: string, engine: CampusSimulationEngine): TeamSummary {
    const { day, tickInDay, running, barrierStatus } = engine.meta
    return {
      user, latest: this.entries[0]?.id ?? 0, recent: this.entries.slice(0, 15),
      members: Array.from(this.online.values(), m => ({ ...m, last: this.entries.find(e => e.user === m.user) })),
      costs: this.costs.summary(engine.getLlmConfig()), saves: this.snapshots?.list() ?? [],
      clock: { day, tickInDay, running, ready: barrierStatus === 'ready' && !this.replacing,
        recordingId: engine.recordings.active?.id, revision: this.revision },
    }
  }

  record(user: string, action: string, ok: boolean, { day, tickInDay }: Pick<WorldMeta, 'day' | 'tickInDay'>) {
    const id = (this.entries[0]?.id ?? 0) + 1
    this.entries.unshift({ id, user, action, ok, at: new Date().toISOString(), day, tickInDay })
    this.entries.length = Math.min(this.entries.length, 2000)
    // A failed disk write must not turn a completed operation into a retryable action.
    try { writeState(this.dir, 'team-log.json', this.entries) }
    catch { console.error('协作日志写入失败，已暂存在内存中。') }
  }

  async operation<T>(user: string, action: string, meta: WorldMeta, run: () => Promise<T>, replace = false) {
    const when = { day: meta.day, tickInDay: meta.tickInDay }
    if (this.replacing || (replace && this.writes)) {
      this.record(user, action, false, when)
      throw new TeamConflict('有其他操作尚未完成，请刷新后重试。')
    }
    this.writes++
    if (replace) this.replacing = true
    let ok = false
    try {
      const result = await run()
      ok = !(result instanceof Response) || result.ok
      return result
    } finally {
      this.writes--
      if (replace) this.replacing = false
      this.record(user, action, ok, when)
    }
  }
}
