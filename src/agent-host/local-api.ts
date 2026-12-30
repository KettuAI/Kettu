// Opt-in local loopback HTTP control API for trusted same-user tools on this computer (such as
// LAN/IM bridges, personal assistants, CLI wrappers, and companion editors).
// Strictly binds 127.0.0.1, requires a per-run 256-bit random Bearer token written to a 0600
// connection file inside Kettu's userDataPath, and enforces configurable permission ceilings.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { AgentStatus, Project, SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import {
  DEFAULT_LOCAL_API_CONFIG,
  isLocalApiMaxMode,
  type LocalApiConfig,
  type LocalApiMaxMode,
  type LocalApiSaveInput,
  type LocalApiStatus,
} from '@shared/local-api'
import { isAgentId, type AgentId } from '@shared/thread'
import { HostError } from './errors'
import type { LogFn } from './storage'

export const LOCAL_API_FILE = 'local-api.json'
export const LOCAL_API_CONFIG_FILE = 'local-api-config.json'

const MAX_BODY_BYTES = 24 * 1024 * 1024
const MAX_LOCAL_IMAGES = 6
const MAX_LOCAL_IMAGE_BYTES = 8 * 1024 * 1024
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const MAX_SSE_CLIENTS = 16
const SSE_KEEPALIVE_MS = 25_000
const MAX_OWNED_SESSIONS = 500

export interface LocalImageInput {
  mimeType: string
  data: string
  name?: string
}

export interface LocalMessageImage {
  mimeType: string
  blob?: string
  data?: string
}

export interface LocalMessageItem {
  role: 'user' | 'assistant'
  text: string
  runId: string
  at: number | null
  images?: LocalMessageImage[]
}

export interface LocalBotChatResult {
  botId: string
  chatId: string
  sessionId: string | null
  title: string
}

export interface LocalSessionDetail {
  session: SessionSummary
  messages: LocalMessageItem[]
  itemCount: number
  turnCount: number
}

export interface LocalStartResult {
  session: SessionSummary
  runId: string
}

export interface LocalSendResult {
  sessionId: string
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  runId: string
  reason?: string
}

export interface LocalApiDeps {
  userDataPath: string
  appVersion: string
  defaultAgent: () => AgentId | null
  agents: () => Promise<AgentStatus[]> | AgentStatus[]
  projects: () => Promise<Project[]> | Project[]
  addProject: (folderPath: string) => Promise<Project>
  listSessions: (projectPath?: string) => SessionSummary[]
  readSession: (sessionId: string, messages?: number) => Promise<LocalSessionDetail | null>
  startSession: (params: {
    projectPath: string | null
    agentId: AgentId
    model?: string
    mode?: string
    title?: string
    prompt: string
  }) => Promise<LocalStartResult>
  sendSession: (
    sessionId: string,
    prompt: string,
    now?: boolean,
    images?: readonly LocalImageInput[],
  ) => Promise<LocalSendResult>
  sendBotMain?: (
    botId: string,
    prompt: string,
    images?: readonly LocalImageInput[],
  ) => Promise<LocalSendResult>
  cancelSession?: (sessionId: string) => Promise<void>
  archiveSession?: (sessionId: string) => Promise<void>
  listBots: () => Promise<BotView[]> | BotView[]
  createBotChat?: (params: {
    botId: string
    title?: string
    prompt?: string
    images?: readonly LocalImageInput[]
  }) => Promise<LocalBotChatResult>
  onListeningChange?: (port: number | null) => void
  log: LogFn
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer)
    total += buf.length
    if (total > MAX_BODY_BYTES) {
      throw new HostError('invalid_params', 'Request body is too large')
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HostError('invalid_params', 'Invalid JSON body')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HostError('invalid_params', 'JSON body must be an object')
  }
  return parsed as Record<string, unknown>
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new HostError('invalid_params', `${field} must be a non-empty string`)
  }
  return value.trim()
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') {
    throw new HostError('invalid_params', 'Optional string field must be a string')
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function parseLocalImages(raw: unknown): LocalImageInput[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    throw new HostError('invalid_params', 'images must be an array')
  }
  if (raw.length > MAX_LOCAL_IMAGES) {
    throw new HostError('invalid_params', `images must have at most ${MAX_LOCAL_IMAGES} items`)
  }
  const out: LocalImageInput[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new HostError('invalid_params', 'each image must be an object')
    }
    const obj = item as Record<string, unknown>
    const rawMime = typeof obj.mimeType === 'string' ? obj.mimeType.trim().toLowerCase() : ''
    const mimeType = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime
    if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
      throw new HostError('invalid_params', `unsupported image mimeType: ${rawMime || 'empty'}`)
    }
    if (typeof obj.data !== 'string' || obj.data.trim() === '') {
      throw new HostError('invalid_params', 'image data must be a non-empty base64 string')
    }
    const cleaned = obj.data.trim().replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, '')
    const approxBytes = Math.floor((cleaned.length * 3) / 4)
    if (approxBytes === 0 || approxBytes > MAX_LOCAL_IMAGE_BYTES) {
      throw new HostError('invalid_params', 'image exceeds maximum allowed size (8 MiB)')
    }
    const name = optionalString(obj.name)
    out.push({ mimeType, data: cleaned, ...(name ? { name } : {}) })
  }
  return out
}

function statusOfError(error: unknown): number {
  if (error instanceof HostError) {
    switch (error.code) {
      case 'invalid_params':
        return 400
      case 'not_found':
        return 404
      case 'busy':
        return 409
      case 'restricted':
      case 'forbidden':
        return 403
      default:
        return 500
    }
  }
  return 500
}

function tokenMatches(actual: string, expected: Buffer): boolean {
  const actualBuf = Buffer.from(actual, 'utf8')
  if (actualBuf.length !== expected.length) return false
  return timingSafeEqual(actualBuf, expected)
}

function modeRank(mode: string): number {
  const low = mode.trim().toLowerCase()
  if (low === 'read-only' || low === 'plan' || low === 'default') return 0
  if (
    low === 'full-access' ||
    low === 'dangerously-skip-permissions' ||
    low === 'bypasspermissions' ||
    low === 'agent-full-access'
  ) {
    return 2
  }
  return 1
}

function ceilingRank(maxMode: LocalApiMaxMode): number {
  if (maxMode === 'read-only') return 0
  if (maxMode === 'full-access') return 2
  return 1
}

function normalizePort(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1024 || value > 65535) {
    throw new HostError('invalid_params', 'port must be null or an integer between 1024 and 65535')
  }
  return value
}

function normalizeConfig(raw: unknown): LocalApiConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...DEFAULT_LOCAL_API_CONFIG }
  }
  const o = raw as Record<string, unknown>
  const enabled = typeof o.enabled === 'boolean' ? o.enabled : DEFAULT_LOCAL_API_CONFIG.enabled
  let port: number | null = DEFAULT_LOCAL_API_CONFIG.port
  if (typeof o.port === 'number' && Number.isInteger(o.port) && o.port >= 1024 && o.port <= 65535) {
    port = o.port
  }
  const maxMode: LocalApiMaxMode = isLocalApiMaxMode(o.maxMode)
    ? o.maxMode
    : DEFAULT_LOCAL_API_CONFIG.maxMode
  const allowSendToUserSessions =
    typeof o.allowSendToUserSessions === 'boolean'
      ? o.allowSendToUserSessions
      : DEFAULT_LOCAL_API_CONFIG.allowSendToUserSessions
  return { enabled, port, maxMode, allowSendToUserSessions }
}

function isUsableAgent(agent: AgentStatus): boolean {
  if (agent.disabled || agent.uninstalled || agent.registered === false) return false
  const state = String((agent as { state?: unknown }).state ?? '').toLowerCase()
  if (state === 'not-installed' || state === 'not_installed') return false
  return true
}

export class LocalApiService {
  private server: Server | null = null
  private port: number | null = null
  private startedAt: number | null = null
  private lastError: string | null = null
  private tokenHex = randomBytes(32).toString('hex')
  private tokenBuf = Buffer.from(this.tokenHex, 'utf8')
  private config: LocalApiConfig = { ...DEFAULT_LOCAL_API_CONFIG }
  private readonly connectFile: string
  private readonly configFile: string
  private readonly ownedSessions = new Set<string>()
  private readonly sseClients = new Set<ServerResponse>()
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly deps: LocalApiDeps) {
    this.connectFile = path.join(deps.userDataPath, LOCAL_API_FILE)
    this.configFile = path.join(deps.userDataPath, LOCAL_API_CONFIG_FILE)
  }

  get listeningPort(): number | null {
    return this.port
  }

  get token(): string {
    return this.tokenHex
  }

  status(): LocalApiStatus {
    const running = this.server !== null && this.port !== null
    return {
      config: { ...this.config },
      running,
      url: running ? `http://127.0.0.1:${this.port}` : null,
      port: this.port,
      connectFile: this.connectFile,
      token: running ? this.tokenHex : null,
      activeSseClients: this.sseClients.size,
      startedAt: this.startedAt,
      error: this.lastError,
    }
  }

  /** Loads persisted config and starts listening only when explicitly enabled. */
  async init(): Promise<void> {
    await this.loadConfig()
    if (!this.config.enabled) {
      await unlink(this.connectFile).catch(() => undefined)
      return
    }
    try {
      await this.start(this.config.port ?? 0)
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error)
      this.deps.log('warn', `Local control API failed to start: ${this.lastError}`)
    }
  }

  async save(input: LocalApiSaveInput): Promise<LocalApiStatus> {
    const next: LocalApiConfig = { ...this.config }
    if (input.enabled !== undefined) next.enabled = Boolean(input.enabled)
    if (input.port !== undefined) next.port = normalizePort(input.port)
    if (input.maxMode !== undefined) {
      if (!isLocalApiMaxMode(input.maxMode)) {
        throw new HostError('invalid_params', 'maxMode must be read-only, auto, or full-access')
      }
      next.maxMode = input.maxMode
    }
    if (input.allowSendToUserSessions !== undefined) {
      next.allowSendToUserSessions = Boolean(input.allowSendToUserSessions)
    }

    const prev = this.config
    this.config = next
    await this.saveConfig()
    this.lastError = null

    if (!next.enabled) {
      await this.stop()
      return this.status()
    }

    const portChanged = prev.port !== next.port
    if (!this.server || portChanged) {
      if (this.server) await this.stop()
      try {
        await this.start(next.port ?? 0)
      } catch (error) {
        this.lastError = error instanceof Error ? error.message : String(error)
        throw new HostError('internal', `Failed to bind local API port: ${this.lastError}`)
      }
    } else {
      await this.writeConnectFile()
    }
    return this.status()
  }

  async rotateToken(): Promise<LocalApiStatus> {
    this.tokenHex = randomBytes(32).toString('hex')
    this.tokenBuf = Buffer.from(this.tokenHex, 'utf8')
    this.closeAllSse()
    if (this.server && this.port !== null) {
      await this.writeConnectFile()
    }
    this.deps.log('info', 'Local control API token rotated')
    return this.status()
  }

  async start(preferredPort = 0): Promise<void> {
    if (this.server) return
    const server = http.createServer((req, res) => {
      void this.handle(req, res)
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(preferredPort, '127.0.0.1', () => {
        server.off('error', reject)
        resolve()
      })
    })
    const address = server.address() as AddressInfo | null
    if (!address) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      throw new Error('LocalApiService did not bind a port')
    }
    this.server = server
    this.port = address.port
    this.startedAt = Date.now()
    this.lastError = null
    this.startKeepalive()
    await this.writeConnectFile()
    this.deps.onListeningChange?.(this.port)
    this.deps.log('info', `Local control API listening on http://127.0.0.1:${this.port}`)
  }

  async stop(): Promise<void> {
    this.stopKeepalive()
    this.closeAllSse()
    const wasListening = this.port !== null
    const server = this.server
    this.server = null
    this.port = null
    this.startedAt = null
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    await unlink(this.connectFile).catch(() => undefined)
    if (wasListening) {
      this.deps.onListeningChange?.(null)
    }
  }

  /** Pushes live session status changes to connected SSE listeners. */
  emitSessionSummary(summary: SessionSummary): void {
    if (this.sseClients.size === 0) return
    const frame = `event: session.summary\ndata: ${JSON.stringify(summary)}\n\n`
    for (const client of this.sseClients) {
      try {
        if (client.writableEnded || client.destroyed) {
          this.sseClients.delete(client)
          continue
        }
        client.write(frame)
      } catch {
        this.sseClients.delete(client)
      }
    }
  }

  private rememberOwnedSession(sessionId: string): void {
    this.ownedSessions.add(sessionId)
    if (this.ownedSessions.size > MAX_OWNED_SESSIONS) {
      const oldest = this.ownedSessions.values().next().value
      if (oldest) this.ownedSessions.delete(oldest)
    }
  }

  private startKeepalive(): void {
    if (this.keepaliveTimer) return
    this.keepaliveTimer = setInterval(() => {
      for (const client of this.sseClients) {
        try {
          if (client.writableEnded || client.destroyed) {
            this.sseClients.delete(client)
            continue
          }
          client.write(': keepalive\n\n')
        } catch {
          this.sseClients.delete(client)
        }
      }
    }, SSE_KEEPALIVE_MS)
    this.keepaliveTimer.unref?.()
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
  }

  private closeAllSse(): void {
    for (const client of this.sseClients) {
      try {
        client.end()
      } catch {
        // Ignore already-closed sockets.
      }
    }
    this.sseClients.clear()
  }

  private async loadConfig(): Promise<void> {
    try {
      const raw = await readFile(this.configFile, 'utf8')
      this.config = normalizeConfig(JSON.parse(raw))
    } catch {
      this.config = { ...DEFAULT_LOCAL_API_CONFIG }
    }
  }

  private async saveConfig(): Promise<void> {
    await mkdir(this.deps.userDataPath, { recursive: true })
    const tmp = `${this.configFile}.${process.pid}.${Date.now()}.tmp`
    const payload = JSON.stringify({ version: 1, ...this.config }, null, 2)
    await writeFile(tmp, `${payload}\n`, { mode: 0o600, encoding: 'utf8' })
    await chmod(tmp, 0o600).catch(() => undefined)
    await rename(tmp, this.configFile)
  }

  private async writeConnectFile(): Promise<void> {
    if (this.port === null) return
    await mkdir(this.deps.userDataPath, { recursive: true })
    const tmp = `${this.connectFile}.${process.pid}.${Date.now()}.tmp`
    const payload = JSON.stringify(
      {
        version: 2,
        url: `http://127.0.0.1:${this.port}`,
        port: this.port,
        token: this.tokenHex,
        maxMode: this.config.maxMode,
        allowSendToUserSessions: this.config.allowSendToUserSessions,
        pid: process.pid,
        startedAt: this.startedAt ?? Date.now(),
      },
      null,
      2,
    )
    await writeFile(tmp, `${payload}\n`, { mode: 0o600, encoding: 'utf8' })
    await chmod(tmp, 0o600).catch(() => undefined)
    await rename(tmp, this.connectFile)
  }

  private authorized(req: IncomingMessage): boolean {
    const auth = req.headers.authorization
    if (!auth || !auth.startsWith('Bearer ')) return false
    return tokenMatches(auth.slice(7).trim(), this.tokenBuf)
  }

  private resolveRequestedMode(requested: string | undefined): string {
    const mode = requested ?? this.config.maxMode
    if (modeRank(mode) > ceilingRank(this.config.maxMode)) {
      throw new HostError(
        'restricted',
        `mode "${mode}" exceeds configured Local Control API ceiling "${this.config.maxMode}"`,
      )
    }
    return mode
  }

  private async assertCanSendToSession(sessionId: string): Promise<void> {
    if (this.config.allowSendToUserSessions) return
    if (this.ownedSessions.has(sessionId)) return
    const bots = await this.deps.listBots()
    if (
      bots.some(
        (b) =>
          b.mainSessionId === sessionId ||
          (Array.isArray(b.chats) && b.chats.some((c) => c.sessionId === sessionId)),
      )
    ) {
      return
    }
    throw new HostError(
      'restricted',
      'Sending to user-created sessions is disabled in Local Control API settings',
    )
  }

  private handleEventsStream(req: IncomingMessage, res: ServerResponse): void {
    if (this.sseClients.size >= MAX_SSE_CLIENTS) {
      sendJson(res, 429, { ok: false, error: 'too_many_sse_clients' })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
    })
    res.write(`event: ready\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`)
    this.sseClients.add(res)
    const cleanup = (): void => {
      this.sseClients.delete(res)
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' })
      return
    }
    const method = (req.method ?? 'GET').toUpperCase()
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = parsedUrl.pathname

    try {
      if (method === 'GET' && pathname === '/health') {
        const sessions = this.deps.listSessions()
        const runningSessions = sessions.filter(
          (s) =>
            s.archivedAt === null &&
            (s.status === 'running' ||
              s.status === 'starting' ||
              s.status === 'awaiting_permission'),
        ).length
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          version: this.deps.appVersion,
          capabilities: ['images', ...(this.deps.createBotChat ? ['bot-chats'] : [])],
          defaultAgent: this.deps.defaultAgent(),
          maxMode: this.config.maxMode,
          allowSendToUserSessions: this.config.allowSendToUserSessions,
          runningSessions,
          totalSessions: sessions.length,
          projectsCount: (await this.deps.projects()).length,
          activeSseClients: this.sseClients.size,
          ts: Date.now(),
        })
        return
      }

      if (method === 'GET' && pathname === '/events') {
        this.handleEventsStream(req, res)
        return
      }

      if (method === 'GET' && pathname === '/agents') {
        const includeAll = parsedUrl.searchParams.get('all') === '1'
        const all = await this.deps.agents()
        const agents = includeAll ? all : all.filter(isUsableAgent)
        sendJson(res, 200, {
          ok: true,
          defaultAgent: this.deps.defaultAgent(),
          agents,
        })
        return
      }

      if (method === 'GET' && pathname === '/projects') {
        sendJson(res, 200, {
          ok: true,
          projects: await this.deps.projects(),
        })
        return
      }

      if (method === 'POST' && pathname === '/projects/add') {
        const body = await readJsonBody(req)
        const folderPath = nonEmptyString(body.path, 'path')
        const project = await this.deps.addProject(folderPath)
        sendJson(res, 200, { ok: true, project })
        return
      }

      if (method === 'GET' && pathname === '/bots') {
        sendJson(res, 200, {
          ok: true,
          bots: await this.deps.listBots(),
        })
        return
      }

      const botChatsMatch = /^\/bots\/([^/]+)\/chats$/.exec(pathname)
      if (method === 'POST' && botChatsMatch) {
        if (!this.deps.createBotChat) {
          sendJson(res, 501, { ok: false, error: 'bot_chats_unsupported' })
          return
        }
        const targetRef = decodeURIComponent(botChatsMatch[1]!)
          .trim()
          .replace(/^@/, '')
          .toLowerCase()
        const body = await readJsonBody(req)
        const title = optionalString(body.title)
        const prompt = optionalString(body.prompt)
        const images = parseLocalImages(body.images)
        const bots = await this.deps.listBots()
        const bot = bots.find(
          (b) => b.id.toLowerCase() === targetRef || b.handle.toLowerCase() === targetRef,
        )
        if (!bot) {
          sendJson(res, 404, { ok: false, error: 'bot_not_found' })
          return
        }
        const created = await this.deps.createBotChat({
          botId: bot.id,
          ...(title ? { title } : {}),
          ...(prompt ? { prompt } : {}),
          ...(images.length > 0 ? { images } : {}),
        })
        if (created.sessionId) this.rememberOwnedSession(created.sessionId)
        sendJson(res, 200, { ok: true, handle: bot.handle, ...created })
        return
      }

      const botSendMatch = /^\/bots\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && botSendMatch) {
        const targetRef = decodeURIComponent(botSendMatch[1]!)
          .trim()
          .replace(/^@/, '')
          .toLowerCase()
        const body = await readJsonBody(req)
        const images = parseLocalImages(body.images)
        const prompt =
          images.length > 0
            ? (optionalString(body.prompt) ?? '')
            : nonEmptyString(body.prompt, 'prompt')
        const now = body.now === true
        const bots = await this.deps.listBots()
        const bot = bots.find(
          (b) => b.id.toLowerCase() === targetRef || b.handle.toLowerCase() === targetRef,
        )
        if (!bot) {
          sendJson(res, 404, { ok: false, error: 'bot_not_found' })
          return
        }
        let sent: LocalSendResult
        if (bot.mainSessionId) {
          sent = await this.deps.sendSession(
            bot.mainSessionId,
            prompt,
            now,
            images.length > 0 ? images : undefined,
          )
        } else if (this.deps.sendBotMain) {
          sent = await this.deps.sendBotMain(bot.id, prompt, images.length > 0 ? images : undefined)
        } else {
          sendJson(res, 404, { ok: false, error: 'bot_not_found' })
          return
        }
        sendJson(res, 200, { ok: true, botId: bot.id, handle: bot.handle, ...sent })
        return
      }

      if (method === 'GET' && pathname === '/sessions') {
        const project = parsedUrl.searchParams.get('project') ?? undefined
        const includeArchived = parsedUrl.searchParams.get('includeArchived') === '1'
        const all = this.deps.listSessions(project && project.trim() !== '' ? project : undefined)
        const sessions = includeArchived ? all : all.filter((s) => s.archivedAt === null)
        sendJson(res, 200, { ok: true, sessions })
        return
      }

      if (method === 'POST' && pathname === '/sessions/start') {
        const body = await readJsonBody(req)
        const prompt = nonEmptyString(body.prompt, 'prompt')
        const rawProject = body.projectPath
        const projectPath =
          rawProject === null || rawProject === undefined || rawProject === ''
            ? null
            : nonEmptyString(rawProject, 'projectPath')
        const rawAgent = optionalString(body.agentId)
        const agentId = rawAgent ?? this.deps.defaultAgent()
        if (!agentId || !isAgentId(agentId)) {
          throw new HostError('invalid_params', 'agentId must be a valid agent id')
        }
        const model = optionalString(body.model)
        const mode = this.resolveRequestedMode(optionalString(body.mode))
        const title = optionalString(body.title)
        const started = await this.deps.startSession({
          projectPath,
          agentId,
          ...(model ? { model } : {}),
          mode,
          ...(title ? { title } : {}),
          prompt,
        })
        this.rememberOwnedSession(started.session.id)
        sendJson(res, 200, {
          ok: true,
          sessionId: started.session.id,
          runId: started.runId,
          session: started.session,
        })
        return
      }

      const sendMatch = /^\/sessions\/([^/]+)\/send$/.exec(pathname)
      if (method === 'POST' && sendMatch) {
        const sessionId = decodeURIComponent(sendMatch[1]!)
        await this.assertCanSendToSession(sessionId)
        const body = await readJsonBody(req)
        const images = parseLocalImages(body.images)
        const prompt =
          images.length > 0
            ? (optionalString(body.prompt) ?? '')
            : nonEmptyString(body.prompt, 'prompt')
        const now = body.now === true
        const sent = await this.deps.sendSession(
          sessionId,
          prompt,
          now,
          images.length > 0 ? images : undefined,
        )
        sendJson(res, 200, { ok: true, ...sent })
        return
      }

      const stopMatch = /^\/sessions\/([^/]+)\/stop$/.exec(pathname)
      if (method === 'POST' && stopMatch) {
        const sessionId = decodeURIComponent(stopMatch[1]!)
        if (!this.deps.cancelSession) {
          sendJson(res, 501, { ok: false, error: 'stop_unsupported' })
          return
        }
        await this.assertCanSendToSession(sessionId)
        await this.deps.cancelSession(sessionId)
        sendJson(res, 200, { ok: true, sessionId })
        return
      }

      const archiveMatch = /^\/sessions\/([^/]+)\/archive$/.exec(pathname)
      if (method === 'POST' && archiveMatch) {
        const sessionId = decodeURIComponent(archiveMatch[1]!)
        if (!this.deps.archiveSession) {
          sendJson(res, 501, { ok: false, error: 'archive_unsupported' })
          return
        }
        await this.assertCanSendToSession(sessionId)
        await this.deps.archiveSession(sessionId)
        sendJson(res, 200, { ok: true, sessionId })
        return
      }

      const detailMatch = /^\/sessions\/([^/]+)$/.exec(pathname)
      if (method === 'GET' && detailMatch) {
        const sessionId = decodeURIComponent(detailMatch[1]!)
        const rawLimit = Number(parsedUrl.searchParams.get('messages') ?? '16')
        const limit = Number.isFinite(rawLimit)
          ? Math.max(1, Math.min(Math.trunc(rawLimit), 100))
          : 16
        const detail = await this.deps.readSession(sessionId, limit)
        if (!detail) {
          sendJson(res, 404, { ok: false, error: 'session_not_found' })
          return
        }
        sendJson(res, 200, { ok: true, ...detail })
        return
      }

      sendJson(res, 404, { ok: false, error: 'not_found' })
    } catch (error) {
      const status = statusOfError(error)
      const message = error instanceof Error ? error.message : String(error)
      if (status >= 500) {
        this.deps.log('warn', `Local control API ${method} ${pathname} failed: ${message}`)
      }
      sendJson(res, status, { ok: false, error: message })
    }
  }
}
