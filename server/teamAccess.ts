import { randomBytes } from 'node:crypto'
import type { ClientToServerMsg } from '../src/shared/simContracts'
import type { CampusSimulationEngine } from './engine'

export interface TeamSite { origin: string; socket: string }
export interface TeamSession { user: string; role: 'owner' }

export const WS_SUBPROTOCOL = 'jinghu-v1'
const WS_TICKET_TTL_MS = 30_000
const WS_TICKET_MAX = 256

/** Short-lived, single-use WebSocket tickets issued over authenticated HTTPS POST.
 * Allows Safari and other browsers that omit HTTP Basic Auth on wss:// upgrades to connect safely. */
export class WsTicketStore {
  private readonly tickets = new Map<string, { user: string; until: number }>()

  private prune(now: number) {
    for (const [token, entry] of this.tickets) {
      if (now >= entry.until) this.tickets.delete(token)
    }
  }

  issue(user: string, now = Date.now()): string {
    this.prune(now)
    if (this.tickets.size >= WS_TICKET_MAX) {
      const oldest = this.tickets.keys().next().value
      if (oldest) this.tickets.delete(oldest)
    }
    const token = randomBytes(24).toString('hex')
    this.tickets.set(token, { user, until: now + WS_TICKET_TTL_MS })
    return token
  }

  consume(protocolHeader: string | string[] | undefined, now = Date.now()): TeamSession | undefined {
    this.prune(now)
    if (!protocolHeader || Array.isArray(protocolHeader)) return
    const parts = protocolHeader.split(',').map(part => part.trim()).filter(Boolean)
    if (parts.length !== 2 || parts[0] !== WS_SUBPROTOCOL) return
    const token = parts[1]
    if (!/^[a-f0-9]{48}$/.test(token)) return
    const entry = this.tickets.get(token)
    if (!entry) return
    this.tickets.delete(token)
    if (now >= entry.until) return
    return identity(entry.user)
  }
}

/** The only trusted identity source is the authenticating proxy on a private Unix socket.
 * Never turn on header-based authentication on the local development TCP listener. */
export function teamSite(env: NodeJS.ProcessEnv): TeamSite | undefined {
  const origin = env.CAMPUS_PUBLIC_ORIGIN
  const socket = env.CAMPUS_SOCKET
  if (origin === undefined && socket === undefined) return
  if (!origin || !origin.startsWith('https://') || new URL(origin).origin !== origin ||
      !socket?.startsWith('/') || socket.length > 100) throw new Error('协作模式需要 HTTPS 来源和专用套接字')
  return { origin, socket }
}

function identity(user: string | null | undefined): TeamSession | undefined {
  // Individual credentials, equal access to the shared world and write-only provider secrets.
  if (user && /^(?:owner|member\d{2})$/.test(user)) return { user, role: 'owner' }
}

export function teamHttp(site: TeamSite, request: Request): TeamSession | undefined {
  const origin = request.headers.get('origin')
  const from = request.headers.get('sec-fetch-site')
  if (from && from !== 'same-origin' && from !== 'none') return
  if ((request.method !== 'GET' || origin !== null) && origin !== site.origin) return
  return identity(request.headers.get('x-campus-user'))
}

export function teamSocket(site: TeamSite, path: string | undefined, origin: string | undefined,
    user: string | string[] | undefined, protocol?: string | string[], tickets?: WsTicketStore): TeamSession | undefined {
  if (path !== '/ws' || origin !== site.origin || Array.isArray(user)) return
  return identity(user) ?? tickets?.consume(protocol)
}

/** Explicit permissions. Model administration returns metadata only. */
export function teamRoute(method: string, path: string) {
  if (method === 'GET') return [
    '/api/session', '/health', '/api/world/state', '/api/students', '/api/relationships', '/api/social', '/api/recordings',
    '/api/llm/config', '/api/llm/stats', '/api/team', '/api/team/log',
  ].includes(path) || /^\/api\/(?:students\/[^/]+\/memory|recordings\/[^/]+)$/.test(path)
  if (method === 'POST' && (path === '/api/team/saves' || /^\/api\/team\/saves\/[a-f0-9-]{36}\/restore$/.test(path))) return true
  if (method === 'DELETE' && /^\/api\/team\/saves\/[a-f0-9-]{36}$/.test(path)) return true
  if (method === 'PUT' && path === '/api/team/budget') return true
  if (method === 'PATCH' && /^\/api\/students\/[^/]+\/persona$/.test(path)) return true
  if (method === 'POST' && ['/api/social/encounter', '/api/recordings/export'].includes(path)) return true
  if (method === 'PUT') return path === '/api/world/auto-pause' || path === '/api/llm/config'
  if (method === 'DELETE' && /^\/api\/llm\/providers\/[^/]+$/.test(path)) return true
  if (method === 'PATCH' || method === 'DELETE') return /^\/api\/recordings\/[^/]+$/.test(path)
  return method === 'POST' && ['/api/ws-ticket', '/api/world/reset', '/api/recordings/import'].includes(path)
}

export function teamCommand(command: ClientToServerMsg) {
  // The handbook uses the authenticated HTTP reset route, with the current recording id.
  return ['play', 'pause', 'step_once', 'set_speed', 'set_weather', 'interrupt_agent', 'trigger_encounter',
    'move', 'speak'].includes(command.type)
}

/** One budget per account across tabs and connections. Avoid queueing expensive work behind a slow model. */
export class TeamBudget {
  private readonly windows = new Map<string, { until: number; count: number }>()
  allow(user: string, now = Date.now()) {
    let window = this.windows.get(user)
    if (!window || now >= window.until) {
      window = { until: now + 10_000, count: 0 }
      this.windows.set(user, window)
    }
    return ++window.count <= 25
  }
}

/** Last check on complete JSON, including model replies, historical frames and error text.
 * Treat an exact configured secret in the output as an error, never transmit partial data. */
export function containsCredential(engine: CampusSimulationEngine, json: string) {
  return engine.config.secretValues().some(secret => {
    const literal = JSON.stringify(secret)
    return json.includes(secret.length < 8 ? literal : literal.slice(1, -1))
  })
}
