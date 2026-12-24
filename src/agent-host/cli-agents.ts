// Host-side RPC handler for the local `kettu agents` CLI subcommand family.
// Enforces independent opt-in gating (`cli.agents.enabled`), strict CLI session ownership
// (`startedBy === 'external:cli'`), non-escalating permission ceilings, and event-driven `wait`.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { harnessOf } from '@shared/agents'
import { isAgentId, type AgentId, type SessionStatus } from '@shared/thread'
import {
  CLI_AGENTS_DEFAULT_LABEL,
  CLI_AGENTS_DEFAULT_TIMEOUT_SEC,
  CLI_AGENTS_MAX_TIMEOUT_SEC,
  CLI_AGENTS_STARTER,
  DEFAULT_CLI_AGENTS_SETTINGS,
  type CliAgentEntry,
  type CliAgentsCommand,
  type CliAgentsErrorCode,
  type CliAgentsRpcRequest,
  type CliAgentsRpcResponse,
  type CliAgentsRpcResult,
  type CliAgentsSettings,
  type CliHistoryResult,
  type CliHistoryTurn,
  type CliListResult,
  type CliRoleEntry,
  type CliRunResult,
  type CliSendResult,
  type CliSessionSummary,
  type CliSessionsResult,
  type CliShowResult,
  type CliStatusResult,
  type CliWaitResult,
} from '@shared/cli-agents'
import type { HostBridgeRef, RemoteHistoryTurn, RemoteSessionInspect } from '@shared/host-dispatch'
import { hostReachable, unreachableText } from '@shared/host-reach'
import type { Platform } from '@shared/platform'
import { formatPortErrorMessage } from '@shared/port-rpc'
import { folded, type Caller } from './artifacts/tools'
import { formatHistoryTurn, type HistoryPage } from './carried-context'
import { HostError } from './errors'
import { samePath } from './paths'
import type { SessionDispatcher } from './session-dispatcher'
import {
  isRanked,
  isUnrankedFullAccessMode,
  modeRank,
  normalizeModeAlias,
  STARTED_MAX,
} from './started-mode'
import { SessionTools } from './session-tools'
import { HISTORY_LIMIT, LIST_DEFAULT, LIST_LIMIT } from './session-tools/limits'
import { toolStatus } from './session-tools/status'
import type { ToolChoices, ToolMode, ToolSession } from './session-tools/types'

const HISTORY_DEFAULT = 5
const HISTORY_TURN_BYTES = 24 * 1024
const WORKING_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])
const ERROR_STATUSES: ReadonlySet<SessionStatus> = new Set(['failed', 'auth_required'])

/** Event emitted when a local or remote session updates, finishes a turn, or is removed. */
export interface CliSessionEvent {
  hostId: string | null
  sessionId: string
  kind: 'update' | 'turn_ended' | 'removed' | 'host_offline' | 'host_online'
}

export interface CliAgentsSessionsPort {
  info(sessionId: string): ToolSession | null
  list(projectPath: string): ToolSession[]
  listAll?(): ToolSession[]
  lastReply(sessionId: string): Promise<string | null>
  history(sessionId: string, before: number | undefined, limit: number): Promise<HistoryPage>
  mode(sessionId: string): Promise<ToolMode | null>
  choices(sessionId: string): Promise<ToolChoices>
  held(sessionId: string): boolean
  agentLabel(agentId: AgentId): string
  permissionCount?(sessionId: string): number
  pendingCount?(sessionId: string): number
  dispatcher?: SessionDispatcher
}

export interface CliAgentsServiceDeps {
  sessionTools: SessionTools
  sessions: CliAgentsSessionsPort
  platform?: Platform
  subscribeSessionEvents?(listener: (event: CliSessionEvent) => void): () => void
  now?: () => number
}

const CLI_CALLER: Caller = {
  sessionId: CLI_AGENTS_STARTER,
  project: '',
  external: {
    starterId: CLI_AGENTS_STARTER,
    label: CLI_AGENTS_DEFAULT_LABEL,
    transport: 'bridge',
  },
}

class CliAgentsError extends Error {
  constructor(
    readonly code: CliAgentsErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CliAgentsError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

function titleOf(session: Pick<ToolSession, 'title'>): string {
  return session.title ?? 'Untitled session'
}

function toolResultText(result: CallToolResult): string {
  for (const item of result.content) {
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim() !== '') {
      return item.text
    }
  }
  return 'Request failed.'
}

function mapToolError(result: CallToolResult): CliAgentsError {
  const structured = isRecord(result.structuredContent) ? result.structuredContent : null
  const rawCode = typeof structured?.code === 'string' ? structured.code : null
  const message =
    typeof structured?.message === 'string' && structured.message.trim() !== ''
      ? structured.message
      : toolResultText(result)
  switch (rawCode) {
    case 'not_allowed':
    case 'not_found':
    case 'invalid':
    case 'busy':
      return new CliAgentsError(rawCode, message)
    default:
      return new CliAgentsError('internal', message)
  }
}

function mapHostOrUnknownError(error: unknown): CliAgentsError {
  if (error instanceof CliAgentsError) return error
  if (error instanceof HostError) {
    switch (error.code) {
      case 'not_found':
        return new CliAgentsError('not_found', error.message)
      case 'invalid_params':
        return new CliAgentsError('invalid', error.message)
      case 'restricted':
        return new CliAgentsError('not_allowed', error.message)
      case 'busy':
        return new CliAgentsError('busy', error.message)
      default:
        return new CliAgentsError('unavailable', error.message)
    }
  }
  return new CliAgentsError('internal', formatPortErrorMessage(error))
}

function nonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new CliAgentsError('invalid', `${field} must be a non-empty string.`)
  }
  return value
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') {
    throw new CliAgentsError('invalid', `${field} must be a string.`)
  }
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function optionalPositiveInt(
  value: unknown,
  field: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliAgentsError('invalid', `${field} must be an integer from ${min} to ${max}.`)
  }
  return value
}

function optionalTimeoutSec(value: unknown): number {
  if (value === undefined) return CLI_AGENTS_DEFAULT_TIMEOUT_SEC
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value <= 0 ||
    value > CLI_AGENTS_MAX_TIMEOUT_SEC
  ) {
    throw new CliAgentsError(
      'invalid',
      `timeoutSec must be a positive number up to ${CLI_AGENTS_MAX_TIMEOUT_SEC}.`,
    )
  }
  return value
}

function parseModeValue(value: unknown): { id: string; name: string } | null {
  if (!isRecord(value)) return null
  if (typeof value.id === 'string' && typeof value.name === 'string') {
    return { id: value.id, name: value.name }
  }
  return null
}

/**
 * The command that runs `kettu agents` here: the daemon's own `kettu`, else the desktop app's
 * bridge. An AppImage mounts its files at a new path every start, so there the image itself runs,
 * as Node.js, whether or not the app is open.
 */
export function cliAgentsCommand(options: {
  daemonCommand: string | null
  bridge: string | null
  appImage: string | null
  dataArg: string | null
}): CliAgentsCommand | null {
  const args = ['agents', ...(options.dataArg ? ['--data', options.dataArg] : [])]
  if (options.daemonCommand) return { command: options.daemonCommand, args }
  if (options.appImage) {
    const load =
      'require(require("path").join(process.execPath,"../resources/app.asar/out/main/agents-cli.js"))'
    return {
      command: 'env',
      // Without a --no-sandbox among the arguments the image's launcher may put one first, which
      // Node.js refuses; after the `--` it only tells the launcher not to.
      args: ['ELECTRON_RUN_AS_NODE=1', options.appImage, '-e', load, '--', '--no-sandbox', ...args],
    }
  }
  return options.bridge ? { command: options.bridge, args } : null
}

const DISABLED_MESSAGE =
  'Local CLI agent control is disabled. In the Kettu app, turn on "Command line" under Marketplace > Installed > Built into Kettu; on a daemon, run `kettu agents on`.'

/** Handles local `/cli/agents` RPC requests with strict opt-in gating and CLI ownership checks. */
export class CliAgentsService {
  private config: CliAgentsSettings = { ...DEFAULT_CLI_AGENTS_SETTINGS }
  /** Aborted when the switch goes off, so a running `wait` ends with it. */
  private turnedOff = new AbortController()
  private readonly platform: Platform
  private readonly now: () => number

  constructor(private readonly deps: CliAgentsServiceDeps) {
    this.platform = deps.platform ?? (process.platform as Platform)
    this.now = deps.now ?? (() => Date.now())
  }

  get enabled(): boolean {
    return this.config.enabled
  }

  configure(settings: CliAgentsSettings): void {
    this.config = { enabled: settings.enabled === true }
    if (!this.config.enabled) {
      this.turnedOff.abort()
      this.turnedOff = new AbortController()
    }
  }

  /**
   * Executes one `/cli/agents` RPC request and returns `{ status, body }` for HTTP transport.
   * Never throws; all errors are mapped to structured `CliAgentsRpcResponse` payloads.
   */
  async handle(
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<{ httpStatus: number; body: CliAgentsRpcResponse<CliAgentsRpcResult> }> {
    try {
      const request = this.validateRequest(raw)
      if (request.action === 'status') {
        const data: CliStatusResult = { enabled: this.config.enabled }
        return { httpStatus: 200, body: { ok: true, data } }
      }
      if (!this.config.enabled) {
        return {
          httpStatus: 403,
          body: {
            ok: false,
            code: 'disabled',
            message: DISABLED_MESSAGE,
          },
        }
      }
      const data = await this.dispatch(request, signal)
      return { httpStatus: 200, body: { ok: true, data } }
    } catch (error) {
      const mapped = mapHostOrUnknownError(error)
      return {
        httpStatus: this.httpStatusOf(mapped.code),
        body: { ok: false, code: mapped.code, message: mapped.message },
      }
    }
  }

  private httpStatusOf(code: CliAgentsErrorCode): number {
    switch (code) {
      case 'disabled':
      case 'not_allowed':
        return 403
      case 'not_found':
        return 404
      case 'invalid':
        return 400
      case 'busy':
        return 409
      case 'unavailable':
        return 503
      default:
        return 500
    }
  }

  private validateRequest(raw: unknown): CliAgentsRpcRequest {
    if (!isRecord(raw) || typeof raw.action !== 'string') {
      throw new CliAgentsError(
        'invalid',
        'Request body must be a JSON object with an "action" field.',
      )
    }
    switch (raw.action) {
      case 'status':
        return { action: 'status' }
      case 'list':
        return {
          action: 'list',
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
          ...(optionalString(raw.agent, 'agent') !== undefined
            ? { agent: optionalString(raw.agent, 'agent') }
            : {}),
        }
      case 'run':
        return {
          action: 'run',
          project: nonEmptyString(raw.project, 'project').trim(),
          agent: nonEmptyString(raw.agent, 'agent').trim(),
          prompt: nonEmptyString(raw.prompt, 'prompt'),
          ...(optionalString(raw.model, 'model') !== undefined
            ? { model: optionalString(raw.model, 'model') }
            : {}),
          ...(optionalString(raw.effort, 'effort') !== undefined
            ? { effort: optionalString(raw.effort, 'effort') }
            : {}),
          ...(optionalString(raw.mode, 'mode') !== undefined
            ? { mode: optionalString(raw.mode, 'mode') }
            : {}),
          ...(optionalString(raw.title, 'title') !== undefined
            ? { title: optionalString(raw.title, 'title') }
            : {}),
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
        }
      case 'send':
        if (raw.now !== undefined && typeof raw.now !== 'boolean') {
          throw new CliAgentsError('invalid', 'now must be a boolean.')
        }
        return {
          action: 'send',
          id: nonEmptyString(raw.id, 'id').trim(),
          prompt: nonEmptyString(raw.prompt, 'prompt'),
          ...(raw.now !== undefined ? { now: raw.now } : {}),
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
        }
      case 'wait':
        return {
          action: 'wait',
          id: nonEmptyString(raw.id, 'id').trim(),
          ...(optionalPositiveInt(raw.turn, 'turn', 1, Number.MAX_SAFE_INTEGER) !== undefined
            ? { turn: optionalPositiveInt(raw.turn, 'turn', 1, Number.MAX_SAFE_INTEGER) }
            : {}),
          timeoutSec: optionalTimeoutSec(raw.timeoutSec),
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
        }
      case 'show':
        return {
          action: 'show',
          id: nonEmptyString(raw.id, 'id').trim(),
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
        }
      case 'history':
        return {
          action: 'history',
          id: nonEmptyString(raw.id, 'id').trim(),
          ...(optionalPositiveInt(raw.before, 'before', 1, Number.MAX_SAFE_INTEGER) !== undefined
            ? { before: optionalPositiveInt(raw.before, 'before', 1, Number.MAX_SAFE_INTEGER) }
            : {}),
          ...(optionalPositiveInt(raw.limit, 'limit', 1, HISTORY_LIMIT) !== undefined
            ? { limit: optionalPositiveInt(raw.limit, 'limit', 1, HISTORY_LIMIT) }
            : {}),
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
        }
      case 'sessions':
        if (raw.archived !== undefined && typeof raw.archived !== 'boolean') {
          throw new CliAgentsError('invalid', 'archived must be a boolean.')
        }
        return {
          action: 'sessions',
          ...(optionalString(raw.project, 'project') !== undefined
            ? { project: optionalString(raw.project, 'project') }
            : {}),
          ...(optionalString(raw.query, 'query') !== undefined
            ? { query: optionalString(raw.query, 'query') }
            : {}),
          ...(raw.archived !== undefined ? { archived: raw.archived } : {}),
          ...(optionalPositiveInt(raw.limit, 'limit', 1, LIST_LIMIT) !== undefined
            ? { limit: optionalPositiveInt(raw.limit, 'limit', 1, LIST_LIMIT) }
            : {}),
          ...(optionalString(raw.host, 'host') !== undefined
            ? { host: optionalString(raw.host, 'host') }
            : {}),
        }
      default:
        throw new CliAgentsError('invalid', `Unknown CLI agents action "${raw.action}".`)
    }
  }

  private async dispatch(
    request: Exclude<CliAgentsRpcRequest, { action: 'status' }>,
    signal?: AbortSignal,
  ): Promise<CliAgentsRpcResult> {
    switch (request.action) {
      case 'list':
        return this.list(request)
      case 'run':
        return this.run(request)
      case 'send':
        return this.send(request)
      case 'wait':
        return this.wait(request, signal)
      case 'show':
        return this.show(request)
      case 'history':
        return this.history(request)
      case 'sessions':
        return this.sessions(request)
    }
  }

  private async resolveRemoteHost(hostRef: string | undefined): Promise<HostBridgeRef | null> {
    if (!hostRef) return null
    const norm = hostRef.trim().toLowerCase()
    if (norm === '' || norm === 'local' || norm === 'self' || norm === 'this') return null
    const dispatcher = this.deps.sessions.dispatcher
    if (!dispatcher) {
      throw new CliAgentsError(
        'not_found',
        `Remote host "${hostRef}" is not available on this host.`,
      )
    }
    let resolved: HostBridgeRef
    try {
      resolved = await dispatcher.resolveHost(hostRef)
    } catch (error) {
      throw mapHostOrUnknownError(error)
    }
    if (resolved.self || !resolved.hostId) return null
    if (!hostReachable(resolved)) {
      throw new CliAgentsError(
        'unavailable',
        unreachableText(
          resolved,
          `Host "${resolved.name}" (${resolved.hostId}) is currently offline.`,
        ),
      )
    }
    return resolved
  }

  /**
   * Enforces strict CLI ownership: a CLI caller may only inspect, read history, send messages,
   * or wait on sessions created by `CLI_AGENTS_STARTER` (`'external:cli'`).
   */
  private requireLocalOwnedSession(id: string): ToolSession {
    const direct = this.deps.sessions.info(id)
    if (direct) {
      if (direct.startedBy !== CLI_AGENTS_STARTER) {
        throw new CliAgentsError(
          'not_allowed',
          'CLI can only access sessions created by `kettu agents run`, not existing user or external MCP sessions.',
        )
      }
      return direct
    }
    // Check if an owned session matches by `acpSessionId` without exposing non-owned sessions.
    const all = this.deps.sessions.listAll?.() ?? []
    const matches = all.filter(
      (s) => s.startedBy === CLI_AGENTS_STARTER && s.origin !== 'subagent' && s.acpSessionId === id,
    )
    if (matches.length === 1) return matches[0]!
    if (matches.length > 1) {
      throw new CliAgentsError(
        'invalid',
        `Session id "${id}" matched multiple CLI sessions; pass the exact Kettu session id.`,
      )
    }
    throw new CliAgentsError('not_found', `Session "${id}" was not found.`)
  }

  private requireRemoteOwnedSession(remoteHost: HostBridgeRef, id: string): void {
    const dispatcher = this.deps.sessions.dispatcher
    if (
      !remoteHost.hostId ||
      !dispatcher?.isRemoteStartedBy(CLI_AGENTS_STARTER, remoteHost.hostId, id)
    ) {
      throw new CliAgentsError(
        'not_allowed',
        'CLI can only access remote sessions created by `kettu agents run`, not existing user or external MCP sessions.',
      )
    }
  }

  private async list(
    req: Extract<CliAgentsRpcRequest, { action: 'list' }>,
  ): Promise<CliListResult> {
    const remoteHost = await this.resolveRemoteHost(req.host)
    const call = await this.deps.sessionTools.call(CLI_CALLER, 'list_agents', {
      ...(req.host ? { host: req.host } : {}),
      ...(req.agent ? { agent: req.agent } : {}),
    })
    if (call.isError) throw mapToolError(call)
    const sc = isRecord(call.structuredContent) ? call.structuredContent : {}
    const rawAgents = Array.isArray(sc.agents) ? sc.agents : []
    const agents: CliAgentEntry[] = rawAgents.filter(isRecord).map((a) => ({
      id: String(a.id ?? ''),
      name: String(a.name ?? ''),
      harness: String(a.harness ?? ''),
      status: String(a.status ?? ''),
      modes: Array.isArray(a.modes)
        ? a.modes.filter(isRecord).map((m) => ({
            id: String(m.id ?? ''),
            name: String(m.name ?? ''),
            description: String(m.description ?? ''),
          }))
        : [],
      models: Array.isArray(a.models)
        ? a.models.filter(isRecord).map((m) => ({
            id: String(m.id ?? ''),
            name: String(m.name ?? ''),
            ...(Array.isArray(m.efforts)
              ? { efforts: m.efforts.filter((e): e is string => typeof e === 'string') }
              : {}),
          }))
        : null,
      efforts: Array.isArray(a.efforts)
        ? a.efforts.filter((e): e is string => typeof e === 'string')
        : null,
      ...(Array.isArray(a.service_tiers)
        ? {
            serviceTiers: a.service_tiers.filter(isRecord).map((t) => ({
              id: String(t.id ?? ''),
              name: String(t.name ?? ''),
            })),
          }
        : {}),
    }))
    const rawRoles = Array.isArray(sc.roles) ? sc.roles : []
    const roles: CliRoleEntry[] = rawRoles.filter(isRecord).map((r) => ({
      id: String(r.id ?? ''),
      name: String(r.name ?? ''),
      description: String(r.description ?? ''),
      ...(typeof r.agent === 'string' ? { agent: r.agent } : {}),
      ...(typeof r.model === 'string' ? { model: r.model } : {}),
      ...(typeof r.effort === 'string' ? { effort: r.effort } : {}),
    }))
    return {
      hostId: remoteHost?.hostId ?? null,
      hostName: remoteHost?.name ?? null,
      agents,
      roles,
    }
  }

  private async run(req: Extract<CliAgentsRpcRequest, { action: 'run' }>): Promise<CliRunResult> {
    if (req.mode !== undefined) {
      if (isAgentId(req.agent)) {
        const harness = harnessOf(req.agent)
        if (isRanked(harness)) {
          const normalized = normalizeModeAlias(harness, req.mode)
          const rank = modeRank(harness, normalized)
          if (rank !== null && rank > STARTED_MAX) {
            throw new CliAgentsError(
              'not_allowed',
              `Permission mode "${req.mode}" exceeds the CLI permission ceiling (Full access is not allowed). Run \`kettu agents list\` to see allowed modes.`,
            )
          }
        } else if (isUnrankedFullAccessMode(req.mode)) {
          throw new CliAgentsError(
            'not_allowed',
            `Permission mode "${req.mode}" exceeds the CLI permission ceiling (Full access is not allowed). Run \`kettu agents list\` to see allowed modes.`,
          )
        }
      }
    }
    const remoteHost = await this.resolveRemoteHost(req.host)
    const call = await this.deps.sessionTools.call(CLI_CALLER, 'start_session', {
      project: req.project,
      agent: req.agent,
      prompt: req.prompt,
      ...(req.model ? { model: req.model } : {}),
      ...(req.effort ? { effort: req.effort } : {}),
      ...(req.mode ? { mode: req.mode } : {}),
      ...(req.title ? { title: req.title } : {}),
      ...(req.host ? { host: req.host } : {}),
    })
    if (call.isError) throw mapToolError(call)
    const sc = isRecord(call.structuredContent) ? call.structuredContent : {}
    const sessionId = typeof sc.id === 'string' ? sc.id : ''
    if (!sessionId) {
      throw new CliAgentsError('internal', 'Started session returned no session id.')
    }
    const localSession = remoteHost ? null : this.deps.sessions.info(sessionId)
    const sessionStatus: SessionStatus =
      localSession?.status ??
      (typeof sc.status === 'string' ? (sc.status as SessionStatus) : 'running')
    const modeValue =
      typeof sc.mode === 'string'
        ? { id: sc.mode, name: typeof sc.mode_name === 'string' ? sc.mode_name : sc.mode }
        : parseModeValue(sc.mode)
    const modelValue =
      typeof sc.model === 'string'
        ? { id: sc.model, name: typeof sc.model_name === 'string' ? sc.model_name : sc.model }
        : parseModeValue(sc.model)
    const effortValue =
      typeof sc.effort === 'string'
        ? { id: sc.effort, name: typeof sc.effort_name === 'string' ? sc.effort_name : sc.effort }
        : parseModeValue(sc.effort)

    return {
      id: sessionId,
      turn: 1,
      title:
        typeof sc.title === 'string' ? sc.title : titleOf({ title: localSession?.title ?? null }),
      agent: typeof sc.agent === 'string' ? sc.agent : req.agent,
      status: typeof sc.status === 'string' ? sc.status : toolStatus(sessionStatus),
      sessionStatus,
      projectPath:
        typeof sc.project === 'string' ? sc.project : (localSession?.projectPath ?? req.project),
      mode: modeValue,
      model: modelValue,
      effort: effortValue,
      held: sc.held === true || (!remoteHost && this.deps.sessions.held(sessionId)),
      modeLowered: sc.mode_lowered === true,
      hostId: remoteHost?.hostId ?? null,
      hostName: remoteHost?.name ?? null,
    }
  }

  private async send(
    req: Extract<CliAgentsRpcRequest, { action: 'send' }>,
  ): Promise<CliSendResult> {
    const remoteHost = await this.resolveRemoteHost(req.host)
    let targetId = req.id
    let beforeTurns: number
    if (remoteHost && remoteHost.hostId) {
      this.requireRemoteOwnedSession(remoteHost, targetId)
      const remoteHistory = await this.deps.sessions
        .dispatcher!.readRemoteHistory(remoteHost.hostId, targetId)
        .catch(() => [] as RemoteHistoryTurn[])
      beforeTurns = remoteHistory.length
    } else {
      const session = this.requireLocalOwnedSession(targetId)
      targetId = session.id
      const page = await this.deps.sessions.history(session.id, undefined, 1)
      beforeTurns = page.total
    }

    const call = await this.deps.sessionTools.call(CLI_CALLER, 'send_message', {
      id: targetId,
      text: req.prompt,
      ...(req.now ? { now: true } : {}),
      ...(req.host ? { host: req.host } : {}),
    })
    if (call.isError) throw mapToolError(call)
    const sc = isRecord(call.structuredContent) ? call.structuredContent : {}
    const delivered = (
      sc.delivered === 'sent' ||
      sc.delivered === 'queued' ||
      sc.delivered === 'steered' ||
      sc.delivered === 'interrupted'
        ? sc.delivered
        : 'sent'
    ) as CliSendResult['delivered']
    const reason = typeof sc.reason === 'string' ? sc.reason : undefined

    let turn: number
    if (remoteHost && remoteHost.hostId) {
      turn = delivered === 'steered' ? Math.max(1, beforeTurns) : beforeTurns + 1
    } else {
      const afterTurns = (await this.deps.sessions.history(targetId, undefined, 1)).total
      const pending = this.deps.sessions.pendingCount?.(targetId) ?? 0
      if (delivered === 'sent') {
        turn = Math.max(beforeTurns + 1, afterTurns)
      } else if (delivered === 'steered') {
        turn = Math.max(1, afterTurns)
      } else {
        turn = afterTurns + Math.max(1, pending)
      }
    }

    return {
      id: targetId,
      delivered,
      ...(reason ? { reason } : {}),
      turn,
      hostId: remoteHost?.hostId ?? null,
      hostName: remoteHost?.name ?? null,
    }
  }

  private async show(
    req: Extract<CliAgentsRpcRequest, { action: 'show' }>,
  ): Promise<CliShowResult> {
    const remoteHost = await this.resolveRemoteHost(req.host)
    if (remoteHost && remoteHost.hostId) {
      this.requireRemoteOwnedSession(remoteHost, req.id)
      const [inspected, remoteHistory] = await Promise.all([
        this.deps.sessions.dispatcher!.inspectRemoteSession(remoteHost.hostId, req.id),
        this.deps.sessions.dispatcher!.readRemoteHistory(remoteHost.hostId, req.id).catch(() => []),
      ])
      return this.formatRemoteShow(remoteHost, inspected, remoteHistory.length)
    }

    const session = this.requireLocalOwnedSession(req.id)
    const [reply, mode, choices, page] = await Promise.all([
      this.deps.sessions.lastReply(session.id),
      this.deps.sessions.mode(session.id),
      this.deps.sessions.choices(session.id),
      this.deps.sessions.history(session.id, undefined, 1),
    ])
    const permissionCount = this.localPermissionCount(session)
    return {
      id: session.id,
      title: titleOf(session),
      agent: session.agentId,
      status: toolStatus(session.status),
      sessionStatus: session.status,
      archived: session.archived,
      held: this.deps.sessions.held(session.id),
      permissionCount,
      projectPath: session.projectPath,
      mode,
      model: choices.model,
      effort: choices.effort,
      totalTurns: page.total,
      reply,
      error: session.error ?? null,
      updatedAt: iso(session.updatedAt),
      hostId: null,
      hostName: null,
    }
  }

  private formatRemoteShow(
    remoteHost: HostBridgeRef,
    inspected: RemoteSessionInspect,
    totalTurns: number,
  ): CliShowResult {
    const s = inspected.summary
    return {
      id: s.id,
      title: s.title ?? 'Untitled session',
      agent: s.agentId,
      status: toolStatus(s.status),
      sessionStatus: s.status,
      archived: s.archivedAt !== null,
      held: inspected.held === true,
      permissionCount: s.permissionCount,
      projectPath: s.projectPath,
      mode: inspected.mode,
      model: inspected.choices.model,
      effort: inspected.choices.effort,
      totalTurns,
      reply: inspected.lastReply,
      error: s.error ?? null,
      updatedAt: iso(s.updatedAt),
      hostId: remoteHost.hostId,
      hostName: remoteHost.name,
    }
  }

  private async history(
    req: Extract<CliAgentsRpcRequest, { action: 'history' }>,
  ): Promise<CliHistoryResult> {
    const before = req.before
    const limit = req.limit ?? HISTORY_DEFAULT
    const remoteHost = await this.resolveRemoteHost(req.host)

    if (remoteHost && remoteHost.hostId) {
      this.requireRemoteOwnedSession(remoteHost, req.id)
      const remoteTurns = await this.deps.sessions.dispatcher!.readRemoteHistory(
        remoteHost.hostId,
        req.id,
      )
      const bounded =
        before === undefined ? remoteTurns : remoteTurns.filter((turn) => turn.number < before)
      const slice = bounded.slice(-limit)
      const turns: CliHistoryTurn[] = slice.map((turn) => ({
        number: turn.number,
        agent: turn.agentName,
        text: turn.text,
      }))
      const first = turns[0]?.number ?? null
      return {
        id: req.id,
        totalTurns: remoteTurns.length,
        moreBefore: first !== null && first > 1 ? first : null,
        turns,
        hostId: remoteHost.hostId,
        hostName: remoteHost.name,
      }
    }

    const session = this.requireLocalOwnedSession(req.id)
    const page = await this.deps.sessions.history(session.id, before, limit)
    const turns: CliHistoryTurn[] = page.turns.map((turn) => {
      const label = this.deps.sessions.agentLabel(turn.agentId)
      return {
        number: turn.number,
        agent: label,
        user: turn.user,
        reply: turn.reply ?? turn.assistant,
        text: formatHistoryTurn(turn, label, HISTORY_TURN_BYTES),
      }
    })
    const first = turns[0]?.number ?? null
    return {
      id: session.id,
      totalTurns: page.total,
      moreBefore: first !== null && first > 1 ? first : null,
      turns,
      hostId: null,
      hostName: null,
    }
  }

  private async sessions(
    req: Extract<CliAgentsRpcRequest, { action: 'sessions' }>,
  ): Promise<CliSessionsResult> {
    const limit = req.limit ?? LIST_DEFAULT
    const includeArchived = req.archived === true
    const match = req.query ? folded(req.query) : ''
    const remoteHost = await this.resolveRemoteHost(req.host)

    if (remoteHost && remoteHost.hostId) {
      const dispatcher = this.deps.sessions.dispatcher!
      let resolvedProject: string | undefined
      if (req.project && req.project !== '*' && req.project.toLowerCase() !== 'all') {
        const target = await dispatcher.resolveTarget(remoteHost.hostId)
        const matched = dispatcher.resolveProject(target, req.project, null)
        resolvedProject = matched.path ?? undefined
      }
      const summaries = await dispatcher.listRemoteSessions(remoteHost.hostId, resolvedProject)
      const owned = summaries
        .filter(
          (s) =>
            s.origin !== 'subagent' &&
            (includeArchived || s.archivedAt === null) &&
            dispatcher.isRemoteStartedBy(CLI_AGENTS_STARTER, remoteHost.hostId!, s.id),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const filtered =
        match === ''
          ? owned
          : owned.filter((s) => folded(s.title ?? 'Untitled session').includes(match))
      const listed: CliSessionSummary[] = filtered.slice(0, limit).map((s) => ({
        id: s.id,
        title: s.title ?? 'Untitled session',
        agent: s.agentId,
        status: toolStatus(s.status),
        sessionStatus: s.status,
        archived: s.archivedAt !== null,
        projectPath: s.projectPath,
        updatedAt: iso(s.updatedAt),
        createdAt: iso(s.createdAt),
        permissionCount: s.permissionCount,
        ...(s.error ? { error: s.error } : {}),
        hostId: remoteHost.hostId,
        hostName: remoteHost.name,
      }))
      return {
        hostId: remoteHost.hostId,
        hostName: remoteHost.name,
        sessions: listed,
      }
    }

    let source: ToolSession[]
    if (req.project && req.project !== '*' && req.project.toLowerCase() !== 'all') {
      let targetPath = req.project
      if (this.deps.sessions.dispatcher) {
        const local = await this.deps.sessions.dispatcher.localTarget()
        const resolved = this.deps.sessions.dispatcher.resolveProject(local, req.project, null)
        if (resolved.path) targetPath = resolved.path
      }
      const pool = this.deps.sessions.listAll
        ? this.deps.sessions
            .listAll()
            .filter(
              (s) =>
                samePath(s.projectPath, targetPath, this.platform) ||
                (s.projectOwner !== undefined &&
                  samePath(s.projectOwner, targetPath, this.platform)),
            )
        : this.deps.sessions.list(targetPath)
      source = pool
    } else {
      source = this.deps.sessions.listAll ? this.deps.sessions.listAll() : []
    }

    const owned = source
      .filter(
        (s) =>
          s.origin !== 'subagent' &&
          s.startedBy === CLI_AGENTS_STARTER &&
          (includeArchived || !s.archived),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
    const filtered = match === '' ? owned : owned.filter((s) => folded(titleOf(s)).includes(match))
    const listed: CliSessionSummary[] = filtered.slice(0, limit).map((s) => ({
      id: s.id,
      title: titleOf(s),
      agent: s.agentId,
      status: toolStatus(s.status),
      sessionStatus: s.status,
      archived: s.archived,
      projectPath: s.projectPath,
      updatedAt: iso(s.updatedAt),
      createdAt: iso(s.createdAt),
      held: this.deps.sessions.held(s.id),
      permissionCount: this.localPermissionCount(s),
      ...(s.error ? { error: s.error } : {}),
      hostId: null,
      hostName: null,
    }))
    return {
      hostId: null,
      hostName: null,
      sessions: listed,
    }
  }

  private localPermissionCount(session: ToolSession): number {
    const reported = this.deps.sessions.permissionCount?.(session.id)
    if (typeof reported === 'number' && Number.isFinite(reported) && reported >= 0) {
      return reported
    }
    return session.status === 'awaiting_permission' ? 1 : 0
  }

  private async localTurnReply(
    sessionId: string,
    targetTurn: number | undefined,
    totalTurns: number,
  ): Promise<string | null> {
    if (targetTurn !== undefined && targetTurn < totalTurns) {
      const page = await this.deps.sessions.history(sessionId, targetTurn + 1, 1)
      const turn = page.turns.find((t) => t.number === targetTurn)
      if (turn) return turn.reply ?? (turn.assistant || null)
    }
    const latest = await this.deps.sessions.lastReply(sessionId)
    if (latest !== null) return latest
    if (targetTurn !== undefined && targetTurn <= totalTurns) {
      const page = await this.deps.sessions.history(sessionId, targetTurn + 1, 1)
      const turn = page.turns.find((t) => t.number === targetTurn)
      if (turn) return turn.reply ?? (turn.assistant || null)
    }
    return null
  }

  private async evaluateWaitState(
    remoteHost: HostBridgeRef | null,
    sessionId: string,
    targetTurn: number | undefined,
  ): Promise<{ done: true; result: CliWaitResult } | { done: false; snapshot: CliWaitResult }> {
    if (remoteHost && remoteHost.hostId) {
      const dispatcher = this.deps.sessions.dispatcher!
      let inspected: RemoteSessionInspect
      try {
        inspected = await dispatcher.inspectRemoteSession(remoteHost.hostId, sessionId)
      } catch (error) {
        if (error instanceof HostError && error.code === 'not_found') {
          return {
            done: true,
            result: {
              id: sessionId,
              status: 'error',
              sessionStatus: null,
              turn: targetTurn ?? null,
              totalTurns: 0,
              permissionCount: 0,
              held: false,
              reply: null,
              error: `Session "${sessionId}" was removed or not found.`,
              updatedAt: iso(this.now()),
              hostId: remoteHost.hostId,
              hostName: remoteHost.name,
            },
          }
        }
        throw error
      }
      const remoteTurns = await dispatcher
        .readRemoteHistory(remoteHost.hostId, sessionId)
        .catch(() => [] as RemoteHistoryTurn[])
      const totalTurns = remoteTurns.length
      const s = inspected.summary
      const held = inspected.held === true
      const permissionCount = s.permissionCount
      const awaitingPermission = s.status === 'awaiting_permission' || permissionCount > 0
      const isWorking = WORKING_STATUSES.has(s.status)
      const isError = ERROR_STATUSES.has(s.status) || s.worktree?.state === 'gone'
      const errorText =
        s.error ?? (s.status === 'auth_required' ? 'Agent authentication required.' : null)
      const base: Omit<CliWaitResult, 'status' | 'reply'> = {
        id: sessionId,
        sessionStatus: s.status,
        turn: targetTurn ?? (totalTurns > 0 ? totalTurns : held ? 1 : null),
        totalTurns,
        permissionCount,
        held,
        error: errorText,
        updatedAt: iso(s.updatedAt),
        hostId: remoteHost.hostId,
        hostName: remoteHost.name,
      }
      const remoteReplyFor = (turnNum: number | undefined): string | null => {
        if (turnNum !== undefined && turnNum < totalTurns) {
          const found = remoteTurns.find((t) => t.number === turnNum)
          if (found) return found.text
        }
        return inspected.lastReply
      }
      return this.decideWaitOutcome({
        base,
        targetTurn,
        totalTurns,
        held,
        awaitingPermission,
        isWorking,
        isError,
        pendingCount: 0,
        resolveReply: async (turnNum) => remoteReplyFor(turnNum),
      })
    }

    const session = this.deps.sessions.info(sessionId)
    if (!session) {
      return {
        done: true,
        result: {
          id: sessionId,
          status: 'error',
          sessionStatus: null,
          turn: targetTurn ?? null,
          totalTurns: 0,
          permissionCount: 0,
          held: false,
          reply: null,
          error: `Session "${sessionId}" was removed or not found.`,
          updatedAt: iso(this.now()),
          hostId: null,
          hostName: null,
        },
      }
    }
    if (session.startedBy !== CLI_AGENTS_STARTER) {
      throw new CliAgentsError(
        'not_allowed',
        'CLI can only access sessions created by `kettu agents run`, not existing user or external MCP sessions.',
      )
    }
    const page = await this.deps.sessions.history(session.id, undefined, 1)
    const totalTurns = page.total
    const held = this.deps.sessions.held(session.id)
    const permissionCount = this.localPermissionCount(session)
    const awaitingPermission = session.status === 'awaiting_permission' || permissionCount > 0
    const isWorking = WORKING_STATUSES.has(session.status)
    const isError = ERROR_STATUSES.has(session.status) || session.worktreeGone === true
    const pendingCount = this.deps.sessions.pendingCount?.(session.id) ?? 0
    const errorText =
      session.error ??
      (session.status === 'auth_required'
        ? 'Agent authentication required.'
        : session.worktreeGone
          ? 'Session worktree was removed.'
          : null)

    const base: Omit<CliWaitResult, 'status' | 'reply'> = {
      id: session.id,
      sessionStatus: session.status,
      turn: targetTurn ?? (totalTurns > 0 ? totalTurns : held ? 1 : null),
      totalTurns,
      permissionCount,
      held,
      error: errorText,
      updatedAt: iso(session.updatedAt),
      hostId: null,
      hostName: null,
    }
    return this.decideWaitOutcome({
      base,
      targetTurn,
      totalTurns,
      held,
      awaitingPermission,
      isWorking,
      isError,
      pendingCount,
      resolveReply: (turnNum) => this.localTurnReply(session.id, turnNum, totalTurns),
    })
  }

  private async decideWaitOutcome(input: {
    base: Omit<CliWaitResult, 'status' | 'reply'>
    targetTurn: number | undefined
    totalTurns: number
    held: boolean
    awaitingPermission: boolean
    isWorking: boolean
    isError: boolean
    pendingCount: number
    resolveReply: (turnNum: number | undefined) => Promise<string | null>
  }): Promise<{ done: true; result: CliWaitResult } | { done: false; snapshot: CliWaitResult }> {
    const {
      base,
      targetTurn,
      totalTurns,
      held,
      awaitingPermission,
      isWorking,
      isError,
      pendingCount,
      resolveReply,
    } = input

    if (targetTurn !== undefined) {
      if (totalTurns > targetTurn) {
        return {
          done: true,
          result: {
            ...base,
            status: 'completed',
            turn: targetTurn,
            reply: await resolveReply(targetTurn),
          },
        }
      }
      if (totalTurns === targetTurn) {
        if (awaitingPermission) {
          return {
            done: true,
            result: {
              ...base,
              status: 'awaiting_permission',
              turn: targetTurn,
              reply: await resolveReply(targetTurn),
            },
          }
        }
        if (isError) {
          return {
            done: true,
            result: {
              ...base,
              status: 'error',
              turn: targetTurn,
              reply: await resolveReply(targetTurn),
            },
          }
        }
        if (!isWorking) {
          return {
            done: true,
            result: {
              ...base,
              status: 'completed',
              turn: targetTurn,
              reply: await resolveReply(targetTurn),
            },
          }
        }
        return {
          done: false,
          snapshot: { ...base, status: 'timeout', turn: targetTurn, reply: null },
        }
      }
      // totalTurns < targetTurn
      if (held && targetTurn === 1) {
        return {
          done: true,
          result: { ...base, status: 'held', turn: 1, reply: null },
        }
      }
      if (awaitingPermission) {
        return {
          done: true,
          result: {
            ...base,
            status: 'awaiting_permission',
            turn: totalTurns > 0 ? totalTurns : targetTurn,
            reply: null,
          },
        }
      }
      if (isError) {
        return {
          done: true,
          result: { ...base, status: 'error', turn: targetTurn, reply: null },
        }
      }
      return {
        done: false,
        snapshot: { ...base, status: 'timeout', turn: targetTurn, reply: null },
      }
    }

    // No explicit targetTurn: wait for current turn / queued work to settle.
    if (held) {
      return {
        done: true,
        result: { ...base, status: 'held', turn: 1, reply: null },
      }
    }
    if (awaitingPermission) {
      return {
        done: true,
        result: {
          ...base,
          status: 'awaiting_permission',
          turn: totalTurns > 0 ? totalTurns : null,
          reply: await resolveReply(undefined),
        },
      }
    }
    if (isError) {
      return {
        done: true,
        result: {
          ...base,
          status: 'error',
          turn: totalTurns > 0 ? totalTurns : null,
          reply: await resolveReply(undefined),
        },
      }
    }
    if (!isWorking && pendingCount === 0) {
      return {
        done: true,
        result: {
          ...base,
          status: 'completed',
          turn: totalTurns > 0 ? totalTurns : null,
          reply: await resolveReply(undefined),
        },
      }
    }
    return {
      done: false,
      snapshot: {
        ...base,
        status: 'timeout',
        turn: totalTurns > 0 ? totalTurns : null,
        reply: null,
      },
    }
  }

  private async wait(
    req: Extract<CliAgentsRpcRequest, { action: 'wait' }>,
    signal?: AbortSignal,
  ): Promise<CliWaitResult> {
    const off = this.turnedOff.signal
    const remoteHost = await this.resolveRemoteHost(req.host)
    let targetId = req.id
    if (remoteHost && remoteHost.hostId) {
      this.requireRemoteOwnedSession(remoteHost, targetId)
    } else {
      const session = this.requireLocalOwnedSession(targetId)
      targetId = session.id
    }

    const timeoutMs = Math.max(
      1,
      Math.round((req.timeoutSec ?? CLI_AGENTS_DEFAULT_TIMEOUT_SEC) * 1000),
    )
    const targetHostId = remoteHost?.hostId ?? null

    if (signal?.aborted) {
      throw new CliAgentsError('unavailable', 'Wait cancelled by client.')
    }
    if (off.aborted) throw new CliAgentsError('disabled', DISABLED_MESSAGE)

    return new Promise<CliWaitResult>((resolve, reject) => {
      let settled = false
      let checking = false
      let recheck = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let unsubscribe: (() => void) | null = null

      const cleanup = (): void => {
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        if (unsubscribe) {
          const fn = unsubscribe
          unsubscribe = null
          fn()
        }
        signal?.removeEventListener('abort', onAbort)
        off.removeEventListener('abort', onOff)
      }

      const finish = (result: CliWaitResult): void => {
        if (settled) return
        settled = true
        cleanup()
        resolve(result)
      }

      const fail = (error: unknown): void => {
        if (settled) return
        settled = true
        cleanup()
        reject(error)
      }

      const onAbort = (): void => {
        fail(new CliAgentsError('unavailable', 'Wait cancelled by client.'))
      }

      const onOff = (): void => {
        fail(new CliAgentsError('disabled', DISABLED_MESSAGE))
      }

      const runCheck = async (): Promise<void> => {
        if (settled) return
        if (checking) {
          recheck = true
          return
        }
        checking = true
        try {
          do {
            recheck = false
            const outcome = await this.evaluateWaitState(remoteHost, targetId, req.turn)
            if (settled) return
            if (outcome.done) {
              finish(outcome.result)
              return
            }
          } while (recheck && !settled)
        } catch (error) {
          fail(error)
        } finally {
          checking = false
        }
      }

      // Subscribe BEFORE the initial check so no state transition can be missed between check & wait.
      if (this.deps.subscribeSessionEvents) {
        unsubscribe = this.deps.subscribeSessionEvents((event) => {
          if (settled) return
          if (event.hostId !== targetHostId) return
          if (
            event.kind === 'host_offline' ||
            event.kind === 'host_online' ||
            event.sessionId === targetId
          ) {
            if (event.kind === 'host_offline' && targetHostId !== null) {
              finish({
                id: targetId,
                status: 'error',
                sessionStatus: null,
                turn: req.turn ?? null,
                totalTurns: 0,
                permissionCount: 0,
                held: false,
                reply: null,
                error: `Host "${remoteHost?.name ?? targetHostId}" went offline while waiting.`,
                updatedAt: iso(this.now()),
                hostId: targetHostId,
                hostName: remoteHost?.name ?? null,
              })
              return
            }
            void runCheck()
          }
        })
      }

      signal?.addEventListener('abort', onAbort, { once: true })
      off.addEventListener('abort', onOff, { once: true })

      timer = setTimeout(() => {
        if (settled) return
        void (async () => {
          try {
            const latest = await this.evaluateWaitState(remoteHost, targetId, req.turn)
            if (settled) return
            if (latest.done) {
              finish(latest.result)
              return
            }
            const reply = remoteHost?.hostId
              ? ((
                  await this.deps.sessions
                    .dispatcher!.inspectRemoteSession(remoteHost.hostId, targetId)
                    .catch(() => null)
                )?.lastReply ?? null)
              : await this.deps.sessions.lastReply(targetId).catch(() => null)
            finish({ ...latest.snapshot, status: 'timeout', reply })
          } catch (error) {
            fail(error)
          }
        })()
      }, timeoutMs)

      void runCheck()
    })
  }
}
