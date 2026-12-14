import { createServer, type IncomingMessage } from 'node:http'
import { Readable } from 'node:stream'
import { DEFAULT_STATE_DIR } from './stateFiles'
import { WebSocket, WebSocketServer } from 'ws'
import { TICKS_PER_DAY, type ClientToServerMsg, type ServerToClientMsg, type WorldResetOptions, type PauseRequest } from '../src/shared/simContracts'
import { CampusSimulationEngine } from './engine'
import { RecordingError } from './recordingStore'
import { commandAction, httpAction, TeamConflict } from './teamWorkspace'
import { watchCustomCatalog } from './customCatalog'
import { containsCredential, TeamBudget, teamCommand, teamHttp, teamRoute, teamSite, teamSocket, WS_SUBPROTOCOL, WsTicketStore, type TeamSite } from './teamAccess'

function encounterCommand(value: unknown): Extract<ClientToServerMsg, { type: 'trigger_encounter' }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('偶遇参数必须是对象')
  const { initiatorId, responderId } = value as Record<string, unknown>
  if ((initiatorId !== undefined && (typeof initiatorId !== 'string' || !initiatorId.trim())) ||
      (responderId !== undefined && (typeof responderId !== 'string' || !responderId.trim()))) throw new Error('同学编号必须是非空文字')
  return { type: 'trigger_encounter', initiatorId, responderId }
}

function requestObject(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请发送 JSON 对象')
  return value as Record<string, unknown>
}

function recordingId(value: unknown): string | undefined {
  if (value === undefined) return
  if (typeof value !== 'string' || !value.trim()) throw new Error('请指定当前录像编号。')
  return value
}

function resetOptions(value: unknown): WorldResetOptions {
  const { startTick, resetPersonas, recordingAction, autoRecord, recordingTitle, expectedRecordingId } = requestObject(value)
  if (startTick !== undefined &&
      (typeof startTick !== 'number' || !Number.isInteger(startTick) || startTick < 0 || startTick >= TICKS_PER_DAY)) {
    throw new Error('重置时的起始帧必须是 0～143 的整数')
  }
  if (resetPersonas !== undefined && typeof resetPersonas !== 'boolean') throw new Error('恢复人设选项必须为布尔值')
  if (autoRecord !== undefined && typeof autoRecord !== 'boolean') throw new Error('自动录制选项必须为布尔值')
  if (recordingTitle !== undefined && typeof recordingTitle !== 'string') throw new Error('录像标题必须为文字')
  if (recordingAction !== undefined && recordingAction !== 'save' && recordingAction !== 'discard') {
    throw new Error('请选择保存或放弃当前录像')
  }
  return { startTick, resetPersonas, recordingAction, autoRecord, recordingTitle,
    ...(expectedRecordingId !== undefined && { expectedRecordingId: recordingId(expectedRecordingId) }) }
}

export function parseCommand(input: string): ClientToServerMsg {
  const value: unknown = JSON.parse(input)
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('命令必须是 JSON 对象')
  const cmd = value as Record<string, unknown>
  switch (cmd.type) {
    case 'pause': case 'play': case 'step_once': return { type: cmd.type }
    case 'trigger_encounter': return encounterCommand(cmd)
    case 'set_speed':
      if (cmd.speed === 1 || cmd.speed === 2 || cmd.speed === 5) return { type: cmd.type, speed: cmd.speed }
      throw new Error('播放倍速可选 1、2 或 5')
    case 'set_weather':
      if (cmd.weather === 'clear' || cmd.weather === 'cloudy' || cmd.weather === 'rain' || cmd.weather === 'snow') {
        return { type: cmd.type, weather: cmd.weather }
      }
      throw new Error('无法识别这种校园天气')
    case 'reset_day': return { type: cmd.type, ...resetOptions(cmd) }
    case 'move': case 'speak': case 'interrupt_agent': {
      if (typeof cmd.agentId !== 'string' || !cmd.agentId) throw new Error('请选择要操作的同学')
      if (cmd.type === 'speak') return { type: cmd.type, agentId: cmd.agentId }
      if (cmd.type === 'interrupt_agent') {
        if (cmd.reason !== undefined && typeof cmd.reason !== 'string') throw new Error('打断原因必须是文字')
        return { type: cmd.type, agentId: cmd.agentId, reason: cmd.reason }
      }
      if (typeof cmd.destination !== 'string' || !cmd.destination) throw new Error('请选择移动目的地')
      return { type: cmd.type, agentId: cmd.agentId, destination: cmd.destination }
    }
    default: throw new Error('无法识别这个校园内核命令')
  }
}

function localViewer(origin: string | null) {
  if (origin === null) return true
  try {
    const url = new URL(origin)
    return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

async function jsonBody(request: Request, maxBytes = 256 * 1024): Promise<unknown> {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new HttpError(415, '请发送 application/json 正文')
  }
  const reader = request.body?.getReader()
  if (!reader) throw new HttpError(400, '缺少 JSON 正文')
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) {
      void reader.cancel()
      throw new HttpError(413, 'JSON 正文过大')
    }
    chunks.push(value)
  }
  // Native parser errors can quote the request, including newly submitted API keys.
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { throw new HttpError(400, 'JSON 正文格式错误') }
}

/** The HTTP entry point uses this same router in production and in isolated kernel tests. */
export async function handleCampusRequest(engine: CampusSimulationEngine, request: Request, site?: TeamSite,
    budget?: TeamBudget, wsTickets?: WsTicketStore): Promise<Response> {
  const origin = request.headers.get('origin')
  const headers = new Headers({ 'Cache-Control': 'no-store', 'Vary': 'Origin' })
  const json = (value: unknown, status = 200) => {
    if (!site) return Response.json(value, { status, headers })
    const body = JSON.stringify(value)
    if (containsCredential(engine, body)) return Response.json({ error: '响应包含受保护的内容。' }, { status: 400, headers })
    headers.set('Content-Type', 'application/json')
    return new Response(body, { status, headers })
  }
  if (!site && !localViewer(origin)) return json({ error: '请从本地校园查看器访问' }, 403)
  if (!site && origin) {
    headers.set('Access-Control-Allow-Origin', origin)
    headers.set('Access-Control-Allow-Methods', 'GET, PATCH, PUT, POST, DELETE, OPTIONS')
    headers.set('Access-Control-Allow-Headers', 'Content-Type')
  }
  const method = request.method
  const parsedUrl = new URL(request.url)
  const path = parsedUrl.pathname
  const session = site && teamHttp(site, request)
  const team = site && engine.team
  if (site) {
    if (!session || !teamRoute(method, path)) return json({ error: '无权访问该接口。' }, 403)
    if (method !== 'GET' && budget && !budget.allow(session.user)) return json({ error: '操作太频繁，请稍后再试。' }, 429)
    if (path === '/api/session') return json({ ...session, modelEnabled: engine.students.some(s => !!engine.config.resolve(s.id)) })
    if (method === 'POST' && path === '/api/ws-ticket') {
      if (!wsTickets) return json({ error: '当前模式不支持连接票据。' }, 400)
      return json({ ticket: wsTickets.issue(session.user) })
    }
  }
  async function route() {
    if (session && team && path.startsWith('/api/team')) {
      if (method === 'GET' && path === '/api/team') return json(team.summary(session.user, engine))
      if (method === 'GET' && path === '/api/team/log') {
        const before = parsedUrl.searchParams.has('before') ? Number(parsedUrl.searchParams.get('before')) : undefined
        if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new HttpError(400, '日志位置无效。')
        return json(team.log(before))
      }
      if (method === 'PUT' && path === '/api/team/budget') {
        team.costs.update(await jsonBody(request), engine.getLlmConfig())
        return json({ ok: true })
      }
      if (method === 'POST' && path === '/api/team/saves') {
        const { name } = requestObject(await jsonBody(request))
        if (typeof name !== 'string' || containsCredential(engine, JSON.stringify(name)) ||
            engine.recordings.sanitizeTitle(name) !== name.trim()) throw new HttpError(400, '请输入有效的存档名称，请勿包含敏感信息。')
        await engine.saveTeamWorld(name, session.user)
        return json({ ok: true })
      }
      const save = /^\/api\/team\/saves\/([a-f0-9-]{36})(\/restore)?$/.exec(path)
      if (method === 'POST' && save?.[2]) {
        const { expectedRecordingId, revision } = requestObject(await jsonBody(request))
        if (typeof expectedRecordingId !== 'string' || typeof revision !== 'number') throw new TeamConflict('请重新确认当前世界。')
        await engine.restoreTeamWorld(save[1], session.user, expectedRecordingId, revision)
        return json({ ok: true })
      }
      if (method === 'DELETE' && save && !save[2]) {
        team.saves.remove(save[1])
        return json({ ok: true })
      }
    }
    if (method === 'OPTIONS') return new Response(null, { status: 204, headers })
    if (method === 'GET') {
      switch (path) {
        case '/health': return json({ ok: true, ...engine.meta, studentCount: engine.students.length })
        case '/api/world/state': return json(engine.getWorldState())
        case '/api/recordings': return json({ recordings: engine.recordings.list(), activeRecordingId: engine.recordings.active?.id })
        case '/api/students': return json(engine.getStudents())
        case '/api/relationships': return json(engine.getRelationships())
        case '/api/social': return json(engine.getSocialState())
        case '/api/llm/config': return json(engine.getLlmConfig())
        case '/api/llm/stats': return json(engine.getLlmStats())
      }
    }
    if (method === 'PUT' && path === '/api/world/auto-pause') {
      const { target, play, expectedRecordingId } = requestObject(await jsonBody(request))
      if (play !== undefined && typeof play !== 'boolean') throw new Error('播放设置必须为布尔值。')
      return json(await engine.setAutoPause(target as PauseRequest, play, recordingId(expectedRecordingId)))
    }
    if (method === 'POST') {
      switch (path) {
        case '/api/world/reset': {
          const options = resetOptions(request.body ? await jsonBody(request) : {})
          if (site && !options.expectedRecordingId) throw new HttpError(409, '请确认当前录像后再重置。')
          return json(await (session ? engine.resetSharedWorld(options, session.user) : engine.resetWorld(options)))
        }
        case '/api/recordings/export': {
          const { id, title } = requestObject(await jsonBody(request))
          const expected = recordingId(id)
          if (!expected) throw new Error('请指定当前录像编号。')
          if (title !== undefined && typeof title !== 'string') throw new Error('录像标题必须为文字')
          return json(engine.exportRecording(expected, title))
        }
        case '/api/recordings/start': {
          const { title } = requestObject(request.body ? await jsonBody(request) : {})
          if (title !== undefined && typeof title !== 'string') throw new Error('录像标题必须为文字')
          return json(await engine.startRecording(title))
        }
        case '/api/recordings/stop': return json(await engine.stopRecording())
        case '/api/recordings/import': return json(engine.recordings.importRecording(await jsonBody(request, 50 * 1024 * 1024)))
      }
    }
    const recording = /^\/api\/recordings\/([^/]+)$/.exec(path)
    if (recording) {
      const id = recording[1]
      if (method === 'GET') {
        return json(site || parsedUrl.searchParams.get('compact') === '1'
          ? engine.recordings.getCompact(id)
          : engine.recordings.get(id))
      }
      if (method === 'PATCH') {
        const { title } = requestObject(await jsonBody(request))
        if (typeof title !== 'string' || !title.trim()) throw new Error('请输入录像标题')
        return json(await engine.renameRecording(id, title))
      }
      if (method === 'DELETE') {
        engine.recordings.delete(id)
        return json({ ok: true })
      }
    }
    const student = /^\/api\/students\/([^/]+)\/(persona|memory)$/.exec(path)
    if (student) {
      const [, id, section] = student
      if (!engine.students.some(s => s.id === id)) return json({ error: '找不到这位同学' }, 404)
      if (method === 'GET' && section === 'memory') return json(engine.getStudentMemory(id))
      if (method === 'PATCH' && section === 'persona') return json(await engine.updatePersona(id, await jsonBody(request)))
    }
    if (method === 'PUT' && path === '/api/llm/config') return json(await engine.updateLlmConfig(await jsonBody(request)))
    const providerRoute = /^\/api\/llm\/providers\/([^/]+)$/.exec(path)
    if (providerRoute && method === 'DELETE') {
      let id: string
      try { id = decodeURIComponent(providerRoute[1]) }
      catch { throw new HttpError(400, '服务编号格式无效') }
      if (!engine.getLlmConfig().providers.some(provider => provider.id === id)) {
        return json({ error: '找不到指定的模型服务。' }, 404)
      }
      const revision = site ? requestObject(await jsonBody(request)).revision : undefined
      return json(await engine.deleteLlmProvider(id, revision))
    }
    if (method === 'POST' && path === '/api/social/encounter') {
      const { initiatorId, responderId } = encounterCommand(request.body ? await jsonBody(request) : {})
      return json(await engine.triggerEncounter(initiatorId, responderId))
    }
    if (method === 'POST' && path === '/api/dev/dream') {
      await engine.runNightlyDreams()
      return json({ ok: true })
    }
    return json({ error: '接口不存在' }, 404)
  }
  try {
    if (team && session && method !== 'GET') {
      const replacesWorld = path === '/api/world/reset' || path.endsWith('/restore')
      return await team.operation(session.user, httpAction(method, path), engine.meta, route, replacesWorld)
    }
    return await route()
  } catch (error) {
    if (error instanceof TeamConflict) return json({ error: error.message }, 409)
    if (error instanceof HttpError || error instanceof RecordingError) return json({ error: error.message }, error.status)
    if (site && !(error instanceof Error && !('code' in error) && !(error instanceof SyntaxError))) {
      return json({ error: '请求未完成，请检查输入或稍后重试。' }, 400)
    }
    // The config parser and persona validator return field-level, key-free feedback.
    return json({ error: error instanceof Error ? error.message : '请求未完成' }, 400)
  }
}

function asRequest(req: IncomingMessage) {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const v of value) headers.append(name, v)
    else if (value !== undefined) headers.set(name, value)
  }
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0
  const stream = req.method === 'GET' || req.method === 'HEAD' || !hasBody ? undefined : {
    body: Readable.toWeb(req) as ReadableStream<Uint8Array>, duplex: 'half' as const,
  }
  return new Request(new URL(req.url ?? '/', 'http://127.0.0.1'), { method: req.method, headers, ...stream })
}

async function startServer() {
  const site = teamSite(process.env)
  const budget = new TeamBudget()
  const wsTickets = site ? new WsTicketStore() : undefined
  const port = Number(process.env.PORT ?? 8789)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 必须是合法端口号')
  const startTick = process.env.START_TICK === undefined ? undefined : Number(process.env.START_TICK)
  const stateDir = process.env.CAMPUS_STATE_DIR ?? DEFAULT_STATE_DIR
  const engine = CampusSimulationEngine.start({ startTick, sparse: true, team: !!site, stateDir, recordingsDir: process.env.CAMPUS_RECORDINGS_DIR })
  const stopWatchingCatalog = site ? undefined : watchCustomCatalog()
  const http = createServer(async (req, res) => {
    try {
      const result = await handleCampusRequest(engine, asRequest(req), site, budget, wsTickets)
      res.writeHead(result.status, Object.fromEntries(result.headers))
      res.end(await result.text())
    } catch {
      res.writeHead(400)
      res.end()
    }
  })

  const verifiedSockets = new WeakMap<IncomingMessage, NonNullable<ReturnType<typeof teamSocket>>>()
  const sockets = new WebSocketServer({ server: http, maxPayload: 16 * 1024,
    handleProtocols: site ? protocols => (protocols.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false) : undefined,
    verifyClient: (info: { origin: string; req: IncomingMessage }, done: (res: boolean, code?: number, name?: string) => void) => {
      if (!site) return done(localViewer(info.origin || null))
      const session = teamSocket(site, info.req.url, info.req.headers.origin,
        info.req.headers['x-campus-user'], info.req.headers['sec-websocket-protocol'], wsTickets)
      if (!session) return done(false, 403, 'Forbidden')
      verifiedSockets.set(info.req, session)
      done(true)
    } })
  const awaitingPong = new WeakSet<WebSocket>()
  const heartbeat = site && setInterval(() => {
    for (const socket of sockets.clients) {
      if (socket.readyState !== WebSocket.OPEN) continue
      if (awaitingPong.has(socket)) { socket.terminate(); continue }
      awaitingPong.add(socket)
      socket.ping()
    }
  }, 25_000)
  // Maintenance restarts can leave a paused world untouched when the handbook reconnects.
  let firstViewer = !site && process.env.CAMPUS_START_PAUSED !== '1'
  sockets.on('connection', (socket, req) => {
    const session = verifiedSockets.get(req)
    const leave = session && engine.team?.connect(session.user)
    if (session) socket.on('pong', () => awaitingPong.delete(socket))
    function send(message: ServerToClientMsg) {
      if (socket.readyState !== WebSocket.OPEN) return
      if (site && socket.bufferedAmount > 4 * 1024 * 1024) return socket.terminate()
      const json = JSON.stringify(message)
      if (site && containsCredential(engine, json)) return socket.close(1011, '受保护的内容')
      socket.send(json)
    }
    const unsubscribe = engine.subscribe(send)
    if (firstViewer) {
      firstViewer = false
      void engine.playOnFirstConnection().catch(() => send({ type: 'error', message: '校园时钟启动失败' }))
    }
    socket.on('message', async (data, binary) => {
      try {
        if (binary) throw new Error('请发送 JSON 文本命令')
        if (site && (!session || !budget.allow(session.user))) return socket.close(1008, '操作太频繁')
        const command = parseCommand(data.toString())
        if (site && !teamCommand(command)) throw new Error('请通过手册的确认窗口进行操作。')
        if (session && engine.team) {
          await engine.team.operation(session.user, commandAction(command), engine.meta, () => engine.dispatch(command))
        } else await engine.dispatch(command)
      } catch (error) {
        send({ type: 'error', message: error instanceof Error && !(error instanceof SyntaxError) && !(site && 'code' in error)
          ? error.message : '命令格式错误' })
      }
    })
    socket.on('error', () => socket.terminate())
    socket.once('close', () => { unsubscribe(); leave?.() })
  })
  http.once('error', (error: NodeJS.ErrnoException) => {
    console.error(`校园内核无法监听端口 ${port}（${error.code ?? '监听失败'}）`)
    process.exitCode = 1
    shutdown()
  })
  http.listen(site ? { path: site.socket } : { port, host: '127.0.0.1' }, () => {
    if (site) return console.log('共享校园内核已就绪')
    const address = http.address()
    if (address && typeof address !== 'string') console.log(`校园内核已就绪 ws://127.0.0.1:${address.port}`)
  })

  let closed = false
  function shutdown() {
    if (closed) return
    closed = true
    stopWatchingCatalog?.()
    clearInterval(heartbeat)
    engine.dispose()
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    http.close()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try {
    await engine.ready()
  } catch {
    shutdown()
    throw new Error('校园内核初始化失败')
  }
}

if (import.meta.main) {
  try { await startServer() }
  catch {
    console.error('校园内核初始化失败，请检查本地配置与存档。')
    process.exitCode = 1
  }
}
