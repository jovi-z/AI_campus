import type { TeamSession } from '../server/teamAccess'
import type { CampusBridge, CampusCommand } from './campusBridge'
import type { CampusWorldFrame } from './shared/protocol'
import type { ClientToServerMsg, ServerToClientMsg, StudentKernelSnapshot, WorldMeta } from './shared/simContracts'

type FrameListener = (frame: CampusWorldFrame) => void
type MetaListener = (meta: WorldMeta, students: readonly StudentKernelSnapshot[]) => void
type Snapshot = Extract<ServerToClientMsg, { type: 'snapshot' }>

/** Only a loopback development page may choose a separate simulation server. */
export function campusEndpoint(page: URL) {
  if (['localhost', '127.0.0.1', '[::1]'].includes(page.hostname)) {
    return { url: page.searchParams.get('ws') ?? 'ws://127.0.0.1:8789', shared: false }
  }
  if (page.protocol !== 'https:') throw new Error('请使用 HTTPS 地址访问共享校园。')
  return { url: 'wss://' + page.host + '/ws', shared: true }
}

const WS_SUBPROTOCOL = 'jinghu-v1'

async function teamSession(): Promise<TeamSession> {
  const response = await fetch('/api/session', {
    credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000),
  })
  if (!response.ok) throw new Error('无法确认小组身份，请重新登录。')
  const session = await response.json()
  if (!session || typeof session.user !== 'string' || !session.user || session.role !== 'owner') {
    throw new Error('共享校园的身份信息无效。')
  }
  return session
}

async function teamWsTicket(): Promise<string> {
  const response = await fetch('/api/ws-ticket', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(12000),
  })
  if (!response.ok) throw new Error('无法获取校园连接票据，请重新载入。')
  const body = await response.json()
  if (!body || typeof body.ticket !== 'string' || !body.ticket) {
    throw new Error('共享校园的连接票据无效。')
  }
  return body.ticket
}

export class WebSocketCampusBridge implements CampusBridge {
  private readonly frames = new Set<FrameListener>()
  private readonly metadata = new Set<MetaListener>()
  private snapshot?: Snapshot
  private frame?: CampusWorldFrame
  onDisconnect?: () => void
  onCommandError?: (message: string) => void

  private constructor(private readonly socket: WebSocket, readonly team?: TeamSession) {
    socket.onmessage = ({ data }) => {
      if (typeof data !== 'string') return
      let message: ServerToClientMsg
      try {
        message = JSON.parse(data)
      } catch {
        return
      }
      if (!message) return
      if (message.type === 'error') {
        this.onCommandError?.(message.message)
        return
      }
      if (message.type !== 'snapshot' && message.type !== 'frame') return
      if (!message.frame || !Number.isInteger(message.frame.tick) || !Array.isArray(message.frame.students)) return
      if (this.frame && message.frame.tick <= this.frame.tick) return
      if (message.type === 'snapshot') {
        if (!message.meta) return
        this.snapshot = message
        for (const listener of this.metadata) listener(message.meta, message.frame.students)
      }
      this.frame = message.frame
      for (const listener of this.frames) listener(this.frame)
    }
    socket.onclose = () => this.onDisconnect?.()
  }

  /** A connected socket is usable once it has supplied a full inspector snapshot. */
  static async connect({ url, shared }: ReturnType<typeof campusEndpoint>): Promise<WebSocketCampusBridge> {
    const session = shared ? await teamSession() : undefined
    const ticket = shared ? await teamWsTicket() : undefined
    const socket = ticket ? new WebSocket(url, [WS_SUBPROTOCOL, ticket]) : new WebSocket(url)
    const bridge = new WebSocketCampusBridge(socket, session)
    let timeout: number | undefined
    const aborted = new AbortController()
    let unsubscribe: (() => void) | undefined
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = () => reject(new Error('校园内核未连接'))
        socket.addEventListener('error', fail, { signal: aborted.signal })
        socket.addEventListener('close', fail, { signal: aborted.signal })
        timeout = window.setTimeout(fail, shared ? 12000 : 1200)
        unsubscribe = bridge.subscribeMeta(() => resolve())
      })
      return bridge
    } catch (error) {
      bridge.dispose()
      throw error
    } finally {
      aborted.abort()
      window.clearTimeout(timeout)
      unsubscribe?.()
    }
  }

  get connected() {
    return this.socket.readyState === WebSocket.OPEN
  }

  async request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
    if (!this.connected) throw new Error('校园内核已断开')
    const base = new URL(this.socket.url)
    base.protocol = base.protocol === 'wss:' ? 'https:' : 'http:'
    const url = new URL(path, base.origin)
    if (this.team && url.origin !== location.origin) throw new Error('共享校园只允许访问本站接口。')
    const response = await fetch(url, { method, signal, credentials: this.team ? 'same-origin' : 'omit', cache: 'no-store',
      redirect: this.team ? 'error' : 'follow',
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) })
    if (!response.ok) {
      const result = await response.json().catch(() => ({}))
      throw new Error(typeof result.error === 'string' ? result.error : `校园内核响应异常 (${response.status})`)
    }
    return response.json() as Promise<T>
  }

  subscribe(listener: FrameListener) {
    this.frames.add(listener)
    if (this.frame) listener(this.frame)
    return () => this.frames.delete(listener)
  }

  subscribeMeta(listener: MetaListener) {
    this.metadata.add(listener)
    if (this.snapshot) listener(this.snapshot.meta, this.snapshot.frame.students)
    return () => this.metadata.delete(listener)
  }

  dispatch(command: CampusCommand) {
    switch (command.type) {
      case 'weather':
        this.dispatchKernel({ type: 'set_weather', weather: command.weather })
        break
      case 'move':
        this.dispatchKernel({ type: 'move', agentId: command.student, destination: command.destination })
        break
      case 'speak':
        this.dispatchKernel({ type: 'speak', agentId: command.student })
        break
    }
  }

  dispatchKernel(command: ClientToServerMsg) {
    if (this.connected) this.socket.send(JSON.stringify(command))
  }

  dispose() {
    this.socket.onclose = null
    this.socket.onmessage = null
    this.frames.clear()
    this.metadata.clear()
    this.socket.close()
  }
}
