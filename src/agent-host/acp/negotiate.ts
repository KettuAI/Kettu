// Dual-stack ACP protocol negotiator: probes an agent over its stream for ACP v2 with seamless
// fallback to ACP v1, then hands the negotiated stream to either `AcpConnection` (v1) or
// `AcpV2Connection` (v2) without restarting the agent process or re-sending `initialize`.

import { harnessOf, type AgentId } from '@shared/agents'
import type { ContextBreakdown, ContextEstimates } from '@shared/context'
import type { AnyMessage } from '@agentclientprotocol/sdk/unstable'
import type { ConfigOption } from '@shared/thread'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type CollectedTurn,
  type CollectOptions,
  type ForkPoint,
  type ListedSession,
  type OpenedSession,
  type PromptBlock,
  type PromptOptions,
  type PromptResult,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SignInClient,
  type UpstreamSync,
} from '../connection'
import type { AgentTransport } from '../driver'
import { t } from '../i18n'
import { v1ClientCapabilities, v2ClientCapabilities } from './client-capabilities'
import type { AcpHooks } from './connection'
import { acpTransport, type AcpTransport } from './transport'
import { formatRpcErrorMessage } from './rpc-error'
import { geminiOAuthAuthError, inspectGeminiSavedAuth } from './gemini-auth'

const UNSUPPORTED_PROTOCOL_VERSION = -32022
const AUTH_REQUIRED = -32000

type ProtocolMode = 'auto' | 1 | 2

interface Negotiated {
  version: 1 | 2
  result: unknown
  buffered: AnyMessage[]
}

interface RpcResponse {
  id: string | number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

function resolveMode(hooks: AcpHooks): ProtocolMode {
  if (hooks.protocol === 1 || hooks.protocol === 2 || hooks.protocol === 'auto') {
    return hooks.protocol
  }
  const raw = (hooks.env?.KETTU_ACP_PROTOCOL ?? process.env.KETTU_ACP_PROTOCOL ?? '').trim()
  if (raw === '1' || raw === 'v1') return 1
  if (raw === '2' || raw === 'v2') return 2
  return 'auto'
}

interface AcpClient {
  connect(transport: AcpTransport, hooks: AcpHooks): AgentConnection
}

async function loadClient(version: 1 | 2): Promise<AcpClient> {
  if (version === 2) return (await import('./v2/connection')).AcpV2Connection
  return (await import('./connection')).AcpConnection
}

function supportedVersions(data: unknown): number[] {
  if (typeof data !== 'object' || data === null) return []
  const raw = (data as { supported?: unknown }).supported
  if (!Array.isArray(raw)) return []
  return raw.filter((v): v is number => typeof v === 'number')
}

function responseProtocolVersion(result: unknown): number | null {
  if (typeof result !== 'object' || result === null) return null
  const version = (result as { protocolVersion?: unknown }).protocolVersion
  return typeof version === 'number' ? version : null
}

/**
 * Wraps a live stream so the delegated SDK client can run its own standard `initialize` handshake
 * locally against the already-negotiated response without sending a second `initialize` over the
 * wire, then forwards buffered and live traffic transparently.
 */
function createHandedStream(
  raw: AcpTransport,
  negotiatedResult: unknown,
  buffered: AnyMessage[],
  onLocalInitId: (id: string | number) => void,
): AcpTransport {
  let resolveInit!: (id: string | number) => void
  const initIntercepted = new Promise<string | number>((resolve) => {
    resolveInit = resolve
  })
  let intercepted = false
  let rawReader: ReadableStreamDefaultReader<AnyMessage> | null = null
  let rawWriter: WritableStreamDefaultWriter<AnyMessage> | null = null
  let cancelled = false

  const readable = new ReadableStream<AnyMessage>({
    async start(controller) {
      try {
        const initId = await initIntercepted
        if (cancelled) return
        controller.enqueue({
          jsonrpc: '2.0',
          id: initId,
          result: negotiatedResult,
        } as AnyMessage)
        for (const msg of buffered) {
          if (cancelled) return
          controller.enqueue(msg)
        }
        rawReader = raw.stream.readable.getReader()
        for (;;) {
          const { done, value } = await rawReader.read()
          if (done || cancelled) break
          controller.enqueue(value)
        }
        if (!cancelled) controller.close()
      } catch (error) {
        if (!cancelled) controller.error(error)
      } finally {
        rawReader?.releaseLock()
        rawReader = null
      }
    },
    async cancel(reason) {
      cancelled = true
      await rawReader?.cancel(reason).catch(() => {})
    },
  })

  const writable = new WritableStream<AnyMessage>({
    async write(message) {
      if (
        !intercepted &&
        typeof message === 'object' &&
        message !== null &&
        'method' in message &&
        message.method === 'initialize' &&
        'id' in message &&
        (typeof message.id === 'string' || typeof message.id === 'number')
      ) {
        intercepted = true
        onLocalInitId(message.id)
        resolveInit(message.id)
        return
      }
      rawWriter ??= raw.stream.writable.getWriter()
      await rawWriter.write(message)
    },
    async close() {
      if (rawWriter) {
        await rawWriter.close().catch(() => {})
        rawWriter.releaseLock()
        rawWriter = null
      } else {
        await raw.stream.writable.close().catch(() => {})
      }
    },
    async abort(reason) {
      if (rawWriter) {
        await rawWriter.abort(reason).catch(() => {})
        rawWriter.releaseLock()
        rawWriter = null
      } else {
        await raw.stream.writable.abort(reason).catch(() => {})
      }
    },
  })

  return {
    stream: { readable, writable },
    close: () => {
      cancelled = true
      void rawReader?.cancel().catch(() => {})
      raw.close()
    },
  }
}

/**
 * Builds the dual-stack `initialize` params sent on the initial ACP probe. Both `capabilities`
 * (v2) and `clientCapabilities` (v1) carry matching harness-specific `elicitation` capabilities
 * (such as `elicitation.form` for `antigravity` and `omp`) so v1 peers that reply directly to the
 * probe without a second `initialize` see consistent capabilities regardless of which field they
 * read.
 */
export function dualInitializeParams(
  appVersion: string,
  agentId?: AgentId,
): Record<string, unknown> {
  const info = { name: 'Kettu', title: 'Kettu', version: appVersion }
  return {
    protocolVersion: 2,
    info,
    capabilities: v2ClientCapabilities(agentId),
    clientInfo: info,
    clientCapabilities: v1ClientCapabilities(agentId),
  }
}

/**
 * Dual-stack ACP client connection. Automatically negotiates ACP v2 when the peer supports it and
 * falls back to ACP v1 for v1-only agents, exposing a single `AgentConnection`.
 */
export class DualAcpConnection implements AgentConnection {
  private readonly raw: AcpTransport
  private readonly mode: ProtocolMode
  private delegate: AgentConnection | null = null
  private initializing: Promise<AgentInit> | null = null
  private negotiatedVersion: 1 | 2 | null = null
  private closedFlag = false
  private resolveClosed!: () => void
  readonly closed: Promise<void>
  private abortProbe: AbortController | null = null

  readLiveLimits?: (
    existingLimits?: readonly import('@shared/agent-host').PlanLimit[],
  ) => Promise<import('@shared/agent-host').PlanLimit[] | null>
  readContext?: (
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ) => Promise<ContextBreakdown | null>
  readContextEstimates?: (sessionId: string, cwd: string) => Promise<ContextEstimates>
  loadStandaloneSubagent?: (
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ) => Promise<SessionSetup>
  stopTask?: (sessionId: string, taskId: string) => Promise<void>
  cancelTaskPrompt?: (sessionId: string, taskId: string) => string | null
  taskOutput?: (
    sessionId: string,
    taskId: string,
  ) => Promise<{ output: string; truncated: boolean }>
  taskLog?: (
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ) => Promise<import('@shared/agent-host').TaskLogResult>
  canForkRewind?: (sessionId: string, cwd: string) => Promise<boolean>
  rewindSession?: (
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ) => Promise<RewoundSession>

  private constructor(
    transport: AcpTransport,
    private readonly hooks: AcpHooks,
  ) {
    this.raw = transport
    this.mode = resolveMode(hooks)
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve
    })

    if (this.mode !== 'auto') this.negotiatedVersion = this.mode
    if (hooks.agentId !== undefined && harnessOf(hooks.agentId) === 'antigravity') {
      // Preserve eager capability checks for Antigravity before `initialize` settles.
      this.readLiveLimits = (existingLimits) =>
        this.requireDelegate().readLiveLimits?.(existingLimits) ?? Promise.resolve(null)
      this.readContext = (sessionId, cwd, options) =>
        this.requireDelegate().readContext?.(sessionId, cwd, options) ?? Promise.resolve(null)
      this.readContextEstimates = (sessionId, cwd) => {
        const d = this.requireDelegate()
        if (!d.readContextEstimates) {
          throw new Error('Context estimates are not available on this connection')
        }
        return d.readContextEstimates(sessionId, cwd)
      }
      this.loadStandaloneSubagent = (sessionId, cwd, options) => {
        const d = this.requireDelegate()
        if (d.loadStandaloneSubagent) return d.loadStandaloneSubagent(sessionId, cwd, options)
        return d.loadSession(sessionId, cwd, options)
      }
      this.stopTask = (sessionId, taskId) => {
        const d = this.requireDelegate()
        if (!d.stopTask) {
          throw new AgentRequestError('agent_error', 'stopTask is not available on this connection')
        }
        return d.stopTask(sessionId, taskId)
      }
      this.cancelTaskPrompt = (sessionId, taskId) =>
        this.delegate?.cancelTaskPrompt?.(sessionId, taskId) ?? null
      this.taskOutput = (sessionId, taskId) => {
        const d = this.requireDelegate()
        if (!d.taskOutput) {
          throw new AgentRequestError(
            'agent_error',
            'taskOutput is not available on this connection',
          )
        }
        return d.taskOutput(sessionId, taskId)
      }
      this.taskLog = (sessionId, taskId, options) => {
        const d = this.requireDelegate()
        if (!d.taskLog) {
          throw new AgentRequestError('agent_error', 'taskLog is not available on this connection')
        }
        return d.taskLog(sessionId, taskId, options)
      }
      this.canForkRewind = (sessionId, cwd) =>
        this.requireDelegate().canForkRewind?.(sessionId, cwd) ?? Promise.resolve(true)
      this.rewindSession = (sessionId, cwd, point, title) => {
        const d = this.requireDelegate()
        if (!d.rewindSession) {
          throw new AgentRequestError(
            'agent_error',
            'rewindSession is not available on this connection',
          )
        }
        return d.rewindSession(sessionId, cwd, point, title)
      }
    }
  }

  static connect(transport: AcpTransport | AgentTransport, hooks: AcpHooks): DualAcpConnection {
    return new DualAcpConnection(acpTransport(transport), hooks)
  }

  /** The ACP protocol version active on this connection once initialized (1 or 2). */
  get protocolVersion(): 1 | 2 | null {
    return this.negotiatedVersion
  }

  private attachDelegate(delegate: AgentConnection, version: 1 | 2): void {
    this.delegate = delegate
    this.negotiatedVersion = version
    this.syncOptionalMethods(delegate)
    void delegate.closed.then(() => {
      this.closedFlag = true
      this.resolveClosed()
    })
  }

  private syncOptionalMethods(delegate: AgentConnection): void {
    this.readLiveLimits = delegate.readLiveLimits
      ? (existingLimits) => delegate.readLiveLimits!(existingLimits)
      : undefined
    this.readContext = delegate.readContext
      ? (sessionId, cwd, options) => delegate.readContext!(sessionId, cwd, options)
      : undefined
    this.readContextEstimates = delegate.readContextEstimates
      ? (sessionId, cwd) => delegate.readContextEstimates!(sessionId, cwd)
      : undefined
    this.loadStandaloneSubagent = delegate.loadStandaloneSubagent
      ? (sessionId, cwd, options) => delegate.loadStandaloneSubagent!(sessionId, cwd, options)
      : undefined
    this.stopTask = delegate.stopTask
      ? (sessionId, taskId) => delegate.stopTask!(sessionId, taskId)
      : undefined
    this.cancelTaskPrompt = delegate.cancelTaskPrompt
      ? (sessionId, taskId) => delegate.cancelTaskPrompt!(sessionId, taskId)
      : undefined
    this.taskOutput = delegate.taskOutput
      ? (sessionId, taskId) => delegate.taskOutput!(sessionId, taskId)
      : undefined
    this.taskLog = delegate.taskLog
      ? (sessionId, taskId, options) => delegate.taskLog!(sessionId, taskId, options)
      : undefined
    this.canForkRewind = delegate.canForkRewind
      ? (sessionId, cwd) => delegate.canForkRewind!(sessionId, cwd)
      : undefined
    this.rewindSession = delegate.rewindSession
      ? (sessionId, cwd, point, title) => delegate.rewindSession!(sessionId, cwd, point, title)
      : undefined
  }

  private requireDelegate(): AgentConnection {
    if (!this.delegate) {
      throw new AgentRequestError('closed', 'ACP connection has not been initialized')
    }
    return this.delegate
  }

  get isClosed(): boolean {
    return this.closedFlag || this.delegate?.isClosed === true
  }

  get ownInstructions(): boolean | undefined {
    return this.delegate?.ownInstructions
  }

  get systemPromptAppend(): boolean {
    return this.delegate?.systemPromptAppend === true
  }

  get reportsBack(): boolean {
    return this.delegate?.reportsBack === true
  }

  get hiddenSessions(): boolean {
    return this.delegate?.hiddenSessions === true
  }

  get unpromptedSessions(): boolean {
    return this.delegate?.unpromptedSessions === true
  }

  get allowsKettuTools(): boolean | undefined {
    return this.delegate?.allowsKettuTools
  }

  get offersFullAccess(): (() => boolean) | undefined {
    const fn = this.delegate?.offersFullAccess
    return fn ? () => fn.call(this.delegate) : undefined
  }

  close(): void {
    if (this.closedFlag) return
    this.closedFlag = true
    this.abortProbe?.abort()
    if (this.delegate) {
      this.delegate.close()
    } else {
      this.raw.close()
      this.resolveClosed()
    }
  }

  initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    // Only one probe and one SDK client may take ownership of the stream.
    if (this.initializing) return this.initializing
    if (this.delegate) return this.delegate.initialize(appVersion, signal)
    this.initializing = this.startClient(appVersion, signal).finally(() => {
      this.initializing = null
    })
    return this.initializing
  }

  private async startClient(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    const target = this.mode === 'auto' ? await this.negotiate(appVersion, signal) : this.mode
    const version = typeof target === 'number' ? target : target.version
    const client = await loadClient(version)
    if (this.closedFlag || signal?.aborted) {
      throw new AgentRequestError('closed', 'Initialize cancelled')
    }
    const delegate =
      typeof target === 'number'
        ? client.connect(this.raw, this.hooks)
        : this.handoff(client, target)
    this.attachDelegate(delegate, version)
    return delegate.initialize(appVersion, signal)
  }

  private async negotiate(appVersion: string, signal?: AbortSignal): Promise<Negotiated> {
    if (this.hooks.agentId && harnessOf(this.hooks.agentId) === 'gemini') {
      const auth = await inspectGeminiSavedAuth({
        env: this.hooks.env,
        home: this.hooks.home,
        platform: this.hooks.platform,
      })
      if (!auth.ok) throw geminiOAuthAuthError(auth.reason)
    }
    return this.probeInitialize(appVersion, signal)
  }

  private handoff(client: AcpClient, negotiated: Negotiated): AgentConnection {
    let localInitId: string | number | null = null
    let suppressedOut = false
    let suppressedIn = false
    const handed = createHandedStream(this.raw, negotiated.result, negotiated.buffered, (id) => {
      localInitId = id
    })
    // Suppress duplicate traffic entries for the synthetic local initialize replay only.
    const delegateHooks: AcpHooks = {
      ...this.hooks,
      traffic: (direction, message) => {
        if (typeof message === 'object' && message !== null && 'id' in message) {
          const msg = message as { id?: unknown; method?: unknown }
          if (
            !suppressedOut &&
            direction === 'out' &&
            msg.method === 'initialize' &&
            (typeof msg.id === 'string' || typeof msg.id === 'number')
          ) {
            suppressedOut = true
            localInitId = msg.id
            return
          }
          if (
            !suppressedIn &&
            direction === 'in' &&
            localInitId !== null &&
            msg.id === localInitId
          ) {
            suppressedIn = true
            return
          }
        }
        this.hooks.traffic(direction, message)
      },
    }
    return client.connect(handed, delegateHooks)
  }

  private async probeInitialize(appVersion: string, signal?: AbortSignal): Promise<Negotiated> {
    const reader = this.raw.stream.readable.getReader()
    const writer = this.raw.stream.writable.getWriter()
    const buffered: AnyMessage[] = []
    const probeAbort = new AbortController()
    this.abortProbe = probeAbort

    const onExternalAbort = (): void => probeAbort.abort()
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    let attemptIndex = 0
    const sendInit = async (params: Record<string, unknown>): Promise<RpcResponse> => {
      const id = `kettu-init-${attemptIndex++}`
      const req = { jsonrpc: '2.0', id, method: 'initialize', params }
      this.hooks.traffic('out', req)
      await writer.write(req as AnyMessage)
      for (;;) {
        if (probeAbort.signal.aborted) {
          throw new AgentRequestError('closed', 'Initialize cancelled')
        }
        const read = await this.readWithAbort(reader, probeAbort.signal)
        if (read.done) {
          throw new AgentRequestError('closed', 'The agent connection closed')
        }
        const msg = read.value as Record<string, unknown> | null
        if (msg && !('method' in msg) && 'id' in msg && msg.id === id) {
          this.hooks.traffic('in', msg)
          return msg as unknown as RpcResponse
        }
        buffered.push(read.value)
      }
    }

    const v1Info = { name: 'Kettu', title: 'Kettu', version: appVersion }
    const v1Caps = v1ClientCapabilities(this.hooks.agentId)
    const v2Caps = v2ClientCapabilities(this.hooks.agentId)

    const dualParams = dualInitializeParams(appVersion, this.hooks.agentId)
    const pureV1Params: Record<string, unknown> = {
      protocolVersion: 1,
      clientInfo: v1Info,
      clientCapabilities: v1Caps,
    }
    const pureV2Params: Record<string, unknown> = {
      protocolVersion: 2,
      info: v1Info,
      capabilities: v2Caps,
    }

    const interpretSuccess = (result: unknown): Negotiated => {
      const version = responseProtocolVersion(result)
      if (version === 2) return { version: 2, result, buffered }
      if (version === 1) return { version: 1, result, buffered }
      throw new Error(
        t('agent.protocolVersion', {
          agent: this.hooks.name ?? t('agent.theAgent'),
          version: String(version),
        }),
      )
    }

    try {
      const first = await sendInit(dualParams)
      if (!first.error) {
        return interpretSuccess(first.result)
      }

      // If the peer explicitly advertises only v2, retry with strict v2 params.
      const supported = supportedVersions(first.error.data)
      if (
        first.error.code === UNSUPPORTED_PROTOCOL_VERSION &&
        supported.includes(2) &&
        !supported.includes(1)
      ) {
        const retryV2 = await sendInit(pureV2Params)
        if (!retryV2.error) return interpretSuccess(retryV2.result)
        throw this.probeError(retryV2.error)
      }

      // Otherwise fall back to strict ACP v1 params for legacy agents that reject v2 fields or version 2.
      const retryV1 = await sendInit(pureV1Params)
      if (!retryV1.error) {
        return interpretSuccess(retryV1.result)
      }

      // If strict v1 was rejected due to v2-only support, try strict v2 as a last resort.
      const v1Supported = supportedVersions(retryV1.error.data)
      if (retryV1.error.code === UNSUPPORTED_PROTOCOL_VERSION && v1Supported.includes(2)) {
        const retryV2 = await sendInit(pureV2Params)
        if (!retryV2.error) return interpretSuccess(retryV2.result)
        throw this.probeError(retryV2.error)
      }

      throw this.probeError(retryV1.error)
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      this.abortProbe = null
      reader.releaseLock()
      writer.releaseLock()
    }
  }

  private readWithAbort(
    reader: ReadableStreamDefaultReader<AnyMessage>,
    signal: AbortSignal,
  ): ReturnType<ReadableStreamDefaultReader<AnyMessage>['read']> {
    if (signal.aborted) {
      return Promise.reject(new AgentRequestError('closed', 'Initialize cancelled'))
    }
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        void reader.cancel().catch(() => {})
        reject(new AgentRequestError('closed', 'Initialize cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      reader.read().then(
        (res) => {
          signal.removeEventListener('abort', onAbort)
          resolve(res)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  }

  private probeError(error: { code: number; message: string; data?: unknown }): AgentRequestError {
    return new AgentRequestError(
      error.code === AUTH_REQUIRED ? 'auth_required' : 'agent_error',
      formatRpcErrorMessage(error),
      error.code,
      error.data,
    )
  }

  authenticate(methodId: string, client?: SignInClient): Promise<void> {
    return this.requireDelegate().authenticate(methodId, client)
  }

  readAuthStatus(options?: { force?: boolean }): Promise<void> {
    const d = this.requireDelegate()
    return d.readAuthStatus ? d.readAuthStatus(options) : Promise.resolve()
  }

  logout(): Promise<void> {
    return this.requireDelegate().logout()
  }

  newSession(cwd: string, options?: SessionOptions): Promise<OpenedSession> {
    return this.requireDelegate().newSession(cwd, options)
  }

  loadSession(sessionId: string, cwd: string, options?: SessionOptions): Promise<SessionSetup> {
    return this.requireDelegate().loadSession(sessionId, cwd, options)
  }

  resumeSession(sessionId: string, cwd: string, options?: SessionOptions): Promise<SessionSetup> {
    return this.requireDelegate().resumeSession(sessionId, cwd, options)
  }

  forkSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    return this.requireDelegate().forkSession(sessionId, cwd, options, point)
  }

  closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void> {
    return this.requireDelegate().closeSession(sessionId, options)
  }

  deleteSession(sessionId: string): Promise<UpstreamSync> {
    return this.requireDelegate().deleteSession(sessionId)
  }

  listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    return this.requireDelegate().listSessions(cwd, cursor)
  }

  register(sessionId: string, target: SessionTarget): void {
    this.requireDelegate().register(sessionId, target)
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    this.delegate?.unregister(sessionId, target, options)
  }

  reopen(sessionId: string): void {
    this.delegate?.reopen(sessionId)
  }

  get kettuMcpDisabled(): boolean {
    return this.delegate?.kettuMcpDisabled === true
  }

  refreshKettuMcpDisabled(): Promise<boolean> {
    return this.delegate?.refreshKettuMcpDisabled
      ? this.delegate.refreshKettuMcpDisabled()
      : Promise.resolve(this.kettuMcpDisabled)
  }

  rootOf(id: string): string {
    return this.delegate ? this.delegate.rootOf(id) : id
  }

  prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    return this.requireDelegate().prompt(sessionId, prompt, sent, options)
  }

  collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    return this.requireDelegate().collect(sessionId, prompt, options)
  }

  collectWithUsage(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<CollectedTurn> {
    const delegate = this.requireDelegate()
    if (delegate.collectWithUsage) return delegate.collectWithUsage(sessionId, prompt, options)
    const startedAt = performance.now()
    return delegate.collect(sessionId, prompt, options).then((texts) => ({
      texts,
      tokens: null,
      model: null,
      models: [],
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      coldStartMs: null,
    }))
  }

  steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    return this.requireDelegate().steer(sessionId, prompt, options)
  }

  cancel(sessionId: string): Promise<void> {
    return this.requireDelegate().cancel(sessionId)
  }

  setMode(sessionId: string, modeId: string): Promise<void> {
    return this.requireDelegate().setMode(sessionId, modeId)
  }

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.requireDelegate().setConfigOption(sessionId, optionId, value)
  }

  isAgySessionPoisoned(sessionId: string): boolean {
    return this.delegate?.isAgySessionPoisoned?.(sessionId) === true
  }

  request<T>(method: string, params?: unknown): Promise<T> {
    const d = this.requireDelegate()
    if (!d.request) {
      throw new AgentRequestError('agent_error', `Method ${method} is not supported`)
    }
    return d.request<T>(method, params)
  }

  removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    return this.requireDelegate().removeHidden(sessionId, log)
  }
}
