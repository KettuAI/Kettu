// What the process that runs Cline's SDK does for the agent host: its providers and models, and
// its sessions. Each session has a core of its own, made at its first prompt as Cline's own ACP
// mode makes one, so a session nobody prompted leaves nothing in Cline's store. Nothing here
// reports usage: the SDK is given no telemetry service.

import { createHash, randomBytes } from 'node:crypto'
import path from 'node:path'
import { hasQuotaOrRateLimitJsonError } from '../errors'
import { SERVICE_NAME } from '../service-name'
import { GATEWAY_TOOL } from '../tool-gateway'
import {
  ERROR,
  METHOD,
  type ApprovalParams,
  type ApprovalResult,
  type ClineApiModel,
  type ClineEvent,
  type ClineMcpServer,
  type ClineModel,
  type ClineModelApi,
  type ClineProvider,
  type ClineSettings,
  type CompactResult,
  type HelloResult,
  type ModelsParams,
  type ModelsResult,
  type OpenParams,
  type OpenResult,
  type PromptParams,
  type QuestionParams,
  type QuestionResult,
  type RewindParams,
  type RewindResult,
  type SetParams,
  type SetResult,
  type SignInParams,
  type SteerResult,
  type TurnResult,
} from './protocol'
import type {
  Sdk,
  SdkApprovalRequest,
  SdkCore,
  SdkMcpManager,
  SdkMessage,
  SdkModelInfo,
  SdkProviderSettingsManager,
  SdkSessionEvent,
  SdkTool,
  SdkToolContext,
  SdkToolPolicy,
} from './sdk'

/** The provider a host without one starts on, as Cline's own CLI does. */
const DEFAULT_PROVIDER = 'cline'
/** The providers Cline signs in to with its own page, which a signed-out host offers. */
const SIGN_IN_PROVIDERS = ['cline', 'cline-pass', 'openai-codex']
/** Tools that run without asking, as in Cline's own terminal interface. */
const SAFE_TOOLS = [
  'ask_followup_question',
  'ask_question',
  'fetch_web_content',
  'read_files',
  'search_codebase',
  'skills',
  'submit_and_exit',
]
/** The reason Cline's hosts give a rejected call, which its runtime reads as the user's own. */
const USER_REJECTED = 'This tool call was rejected by the user and not executed.'
const AUTH_ERRORS = [
  '401',
  '403',
  'unauthorized',
  'forbidden',
  'invalid token',
  'expired token',
  'authentication',
]
/** OpenAI's limit on a function name, which Cline's own MCP tool names keep to. */
const TOOL_NAME_LIMIT = 64
/** The input a compaction by hand shrinks toward for a model no catalog sizes, as Cline's CLI. */
const FALLBACK_INPUT_TOKENS = 64_000

/** What a model of a model API is taken to hold and write when its provider names no figure. */
const API_CONTEXT_WINDOW = 128_000
const API_MAX_TOKENS = 8192
/** Synthetic user-role notices inserted by Cline's runtime that do not count as user turns. */
const SYNTHETIC_USER_KINDS: ReadonlySet<string> = new Set([
  'auto_compaction',
  'compaction_budget_emergency',
  'completion_reminder',
  'loop_detection_notice',
  'manual_compaction',
  'mistake_stop_notice',
  'recovery_notice',
])

/**
 * The input a model takes, which Cline compacts against: a catalog that names it beside the whole
 * window, the reply included, means the smaller.
 */
function inputWindow(info: SdkModelInfo): number | undefined {
  const { contextWindow: window, maxInputTokens: input } = info
  if (typeof input !== 'number') return typeof window === 'number' ? window : undefined
  return typeof window === 'number' ? Math.min(input, window) : input
}

export class HostError extends Error {
  constructor(
    readonly code: number,
    message: string,
    // The process cannot translate, so the agent host words a refusal it names by reason.
    readonly reason?: 'signIn' | 'betweenTurns' | 'compactionOff' | 'noPoint' | 'compacted',
  ) {
    super(message)
  }
}

interface Session {
  id: string
  cwd: string
  settings: ClineSettings
  mcpServers: ClineMcpServer[]
  instructions: string | null
  core: SdkCore | null
  off: (() => void) | null
  manager: SdkMcpManager | null
  /** The conversation the next core starts from: the store's, or the core's before it. */
  messages: SdkMessage[] | null
  running: boolean
  /** Stops the compaction the user asked for while it runs. */
  compacting: AbortController | null
  /** A failure the running turn cannot go on from, which its answer carries. */
  fatal: string | null
  /** Tools the user allowed for the rest of the session. */
  allowed: Set<string>
  /** MCP tools that run without asking, by the name the model calls them. */
  autoAllowed: Set<string>
  /** True when Kettu permission plugins subscribe to `session.permissionRequested`. */
  hasPermissionPlugins: boolean
  /** The model API the session runs on, which Cline's own providers and settings never touch. */
  modelApi: ClineModelApi | null
}

/** The agent host, as this process reaches it. */
export interface HostPeer {
  ask<T>(method: string, params: unknown): Promise<T>
  notify(method: string, params: unknown): void
  /** A line for the Agent's diagnostics. */
  log(text: string): void
}

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error) {
    return String((error as { message: unknown }).message)
  }
  return String(error)
}

function isAuthError(message: string): boolean {
  if (hasQuotaOrRateLimitJsonError(message)) return false
  const text = message.toLowerCase()
  return AUTH_ERRORS.some((pattern) => text.includes(pattern))
}

/** Extracts user-visible text from a persisted Cline message. */
function messageText(message: SdkMessage): string {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .flatMap((item) => {
      const block =
        typeof item === 'object' && item !== null
          ? (item as { type?: unknown; text?: unknown })
          : null
      return block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
    })
    .join('\n')
}

/** Fallback user-run span when an older or stand-in SDK does not export `getUserRunSpan`. */
function fallbackUserRunSpan(message: SdkMessage): number {
  if (message.role !== 'user') return 0
  const meta = message.metadata
  if (meta?.displayOnly === true) return 0
  const kind = typeof meta?.kind === 'string' ? meta.kind : undefined
  const stored = meta?.userRunSpan
  const span =
    typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 ? stored : undefined
  if (kind === 'compaction' || kind === 'compaction_summary') return span ?? 1
  if (span !== undefined) return span
  if (kind && SYNTHETIC_USER_KINDS.has(kind)) return 0
  if (typeof message.content === 'string') return message.content.trim() ? 1 : 0
  if (!Array.isArray(message.content)) return 0
  let hasToolResult = false
  let hasMedia = false
  let hasText = false
  for (const item of message.content) {
    const block =
      typeof item === 'object' && item !== null
        ? (item as { type?: unknown; text?: unknown })
        : null
    if (!block) continue
    if (block.type === 'tool_result' || block.type === 'tool-result') hasToolResult = true
    else if (block.type === 'image' || block.type === 'file') hasMedia = true
    else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      hasText = true
    }
  }
  if (hasToolResult && !hasText) return 0
  return hasText || hasMedia ? 1 : 0
}

/** The name the model calls an MCP tool by, as Cline's own transform makes it. */
export function mcpToolName(serverName: string, toolName: string): string {
  const raw = `${serverName}__${toolName}`
  const plain = raw.replace(/[^a-zA-Z0-9_-]+/g, '_')
  if (plain === raw && raw.length <= TOOL_NAME_LIMIT) return raw
  const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8)
  return `${plain.slice(0, TOOL_NAME_LIMIT - 9) || 'mcp_tool'}_${hash}`
}

const KETTU_GATEWAY_TOOL = mcpToolName(SERVICE_NAME, GATEWAY_TOOL)

/**
 * Unwraps a `kettu__call_kettu_tool` call targeting Kettu's own server so permission checks evaluate
 * the actual built-in tool (and auto-allow read-only schema lookups without `arguments`).
 */
function kettuGatewayTarget(
  session: Session,
  toolName: string,
  input: unknown,
): { scopedName: string; lookupOnly: boolean } | null {
  if (toolName !== KETTU_GATEWAY_TOOL) return null
  if (!session.mcpServers.some((server) => server.name === SERVICE_NAME)) return null
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  if (record.server !== undefined) return null
  if (typeof record.tool !== 'string' || record.tool.length === 0) return null
  return {
    scopedName: mcpToolName(SERVICE_NAME, record.tool),
    lookupOnly: record.arguments === undefined,
  }
}

/** The SDK's description of a model of a model API, which no catalog of Cline's lists. */
function knownModel(model: ClineApiModel): SdkModelInfo & { contextWindow: number } {
  const window = model.contextWindow ?? API_CONTEXT_WINDOW
  return {
    id: model.id,
    name: model.name,
    contextWindow: window,
    maxInputTokens: window,
    maxTokens: model.maxTokens ?? API_MAX_TOKENS,
    capabilities: [
      'tools',
      'streaming',
      ...(model.images ? ['images'] : []),
      ...(model.reasoning ? ['reasoning'] : []),
    ],
  }
}

/** The models a model API offers, with `model` among them even when its provider did not list it. */
function apiModels(api: ClineModelApi, model: string): ClineApiModel[] {
  return api.models.some((item) => item.id === model)
    ? api.models
    : [...api.models, { id: model, name: model, reasoning: false, images: false }]
}

/** Words of an error with the key of a model API taken out. */
function withoutKey(text: string, api: ClineModelApi | null): string {
  return api && api.apiKey.length >= 4 ? text.split(api.apiKey).join('***') : text
}

export class Host {
  private readonly sessions = new Map<string, Session>()
  private readonly settings: SdkProviderSettingsManager
  private service: Promise<SdkCore> | null = null

  constructor(
    private readonly sdk: Sdk,
    private readonly peer: HostPeer,
  ) {
    this.settings = new sdk.ProviderSettingsManager()
  }

  async serve(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case METHOD.hello:
        return this.hello()
      case METHOD.models:
        return this.models((params as ModelsParams).provider)
      case METHOD.open:
        return this.open(params as OpenParams)
      case METHOD.prompt:
        return this.prompt(params as PromptParams)
      case METHOD.steer:
        return this.steer(params as PromptParams)
      case METHOD.compact:
        return this.compact((params as { sessionId: string }).sessionId)
      case METHOD.rewind:
        return this.rewind(params as RewindParams)
      case METHOD.cancel:
        return this.cancel((params as { sessionId: string }).sessionId)
      case METHOD.set:
        return this.set(params as SetParams)
      case METHOD.close:
        return this.close((params as { sessionId: string }).sessionId)
      case METHOD.signIn:
        return this.signIn(params as SignInParams)
      case METHOD.shutdown:
        await this.shutdown()
        return {}
      default:
        throw new HostError(-32601, `No method ${method}`)
    }
  }

  // Providers and models.

  private async provider(id: string): Promise<ClineProvider> {
    const { sdk } = this
    const known = await sdk.Llms.getProvider(id).catch(() => undefined)
    return {
      id,
      name: known?.name ?? id,
      ready: sdk.isProviderSettingsUsable(id, this.settings.getProviderSettings(id)),
      oauth: sdk.isOAuthProvider(id),
    }
  }

  /** The providers Cline is set up for, and the ones it signs in to with a page. */
  private async providers(): Promise<ClineProvider[]> {
    const stored = Object.keys(this.settings.read().providers ?? {})
    const ids = [...new Set([...stored, ...SIGN_IN_PROVIDERS])]
    const all = await Promise.all(ids.map((id) => this.provider(id)))
    return all.filter((provider) => provider.ready || SIGN_IN_PROVIDERS.includes(provider.id))
  }

  private lastProvider(): string | null {
    return this.settings.getLastUsedProviderSettings({ isClinePassEnabled: true })?.provider ?? null
  }

  private async hello(): Promise<HelloResult> {
    return {
      core: this.sdk.CORE_BUILD_VERSION,
      providers: await this.providers(),
      provider: this.lastProvider(),
    }
  }

  private async models(provider: string): Promise<ModelsResult> {
    const known = await this.sdk.Llms.getModelsForProvider(provider, { filter: 'chat' })
    const models = Object.entries(known).map(([id, info]): ClineModel => {
      const window = inputWindow(info)
      return {
        id,
        name: info.name ?? id,
        ...(info.description ? { description: info.description } : {}),
        ...(window === undefined ? {} : { contextWindow: window }),
        reasoning: info.capabilities?.includes('reasoning') === true,
        images: info.capabilities?.includes('images') === true,
      }
    })
    const ids = new Set(models.map((model) => model.id))
    const saved = this.settings.getProviderSettings(provider)?.model
    const preset = (await this.sdk.Llms.getProvider(provider).catch(() => undefined))
      ?.defaultModelId
    const model = [saved, preset].find((id) => id !== undefined && ids.has(id))
    // A model set up by hand may be in no catalog, and still is the one Cline runs.
    return { models, model: model ?? saved ?? models[0]?.id ?? '' }
  }

  /** Whether the provider reasons unless told otherwise, as Cline's own CLI reads its settings. */
  private thinks(provider: string): boolean {
    const reasoning = this.settings.getProviderSettings(provider)?.reasoning
    if (!reasoning || reasoning.enabled === false || reasoning.effort === 'none') return false
    return reasoning.enabled === true || typeof reasoning.effort === 'string'
  }

  // Sessions.

  /** A core that only reads Cline's store, shared by every session. */
  private store(): Promise<SdkCore> {
    this.service ??= this.sdk.ClineCore.create({ clientName: 'kettu', backendMode: 'local' })
    return this.service
  }

  private require(sessionId: string): Session {
    const session = this.sessions.get(sessionId)
    if (!session) throw new HostError(ERROR.noSession, `No session ${sessionId}`)
    return session
  }

  private async open(params: OpenParams): Promise<OpenResult> {
    const existing = this.sessions.get(params.sessionId)
    if (existing) {
      existing.mcpServers = params.mcpServers
      existing.instructions = params.instructions
      if (params.hasPermissionPlugins !== undefined) {
        existing.hasPermissionPlugins = params.hasPermissionPlugins
      }
      await this.useModelApi(existing, params.modelApi ?? null)
      return this.opened(existing, existing.messages !== null || existing.core !== null)
    }
    let messages: SdkMessage[] = []
    let row: { provider: string; model: string } | undefined
    let missing: OpenResult['missing']
    if (params.resume) {
      const store = await this.store()
      let unread = false
      const failed = (): undefined => void (unread = true)
      row = (await store.get(params.sessionId).catch(failed)) ?? undefined
      messages = (await store.readMessages(params.sessionId).catch(failed)) ?? []
      if (messages.length === 0) missing = unread || row ? 'unread' : 'none'
    }
    // A session on a model API reads none of Cline's providers, signed in or not.
    const api = params.modelApi ?? null
    const ready = api ? [] : (await this.providers()).filter((provider) => provider.ready)
    if (!api && ready.length === 0 && !row) {
      throw new HostError(
        ERROR.authRequired,
        'Sign in to Cline before starting a session',
        'signIn',
      )
    }
    const last = api ? null : this.lastProvider()
    const provider =
      api?.providerId ??
      params.settings.provider ??
      row?.provider ??
      (last && ready.some((item) => item.id === last) ? last : (ready[0]?.id ?? DEFAULT_PROVIDER))
    const asked = params.settings.model
    const model = api
      ? asked && api.models.some((item) => item.id === asked)
        ? asked
        : api.model
      : (asked ?? row?.model ?? (await this.models(provider)).model)
    const session: Session = {
      id: params.sessionId,
      cwd: params.cwd,
      settings: {
        provider,
        model,
        mode: params.settings.mode ?? 'act',
        thinking: params.settings.thinking ?? (api ? false : this.thinks(provider)),
        autoApprove: params.settings.autoApprove ?? false,
      },
      mcpServers: params.mcpServers,
      instructions: params.instructions,
      core: null,
      off: null,
      manager: null,
      messages: messages.length > 0 ? messages : null,
      running: false,
      compacting: null,
      fatal: null,
      allowed: new Set(),
      autoAllowed: new Set(),
      hasPermissionPlugins: params.hasPermissionPlugins === true,
      modelApi: api,
    }
    this.sessions.set(session.id, session)
    const result = await this.opened(session, messages.length > 0)
    return missing ? { ...result, missing } : result
  }

  private async opened(session: Session, stored: boolean): Promise<OpenResult> {
    const api = session.modelApi
    return {
      stored,
      settings: session.settings,
      providers: api
        ? [{ id: api.providerId, name: api.name, ready: true, oauth: false }]
        : await this.providers(),
      models: (await this.sessionModels(session)).models,
    }
  }

  /** The models a session offers: its model API's, or those of the Cline provider it runs on. */
  private async sessionModels(session: Session): Promise<ModelsResult> {
    const api = session.modelApi
    if (!api) return this.models(session.settings.provider)
    return { models: apiModels(api, session.settings.model), model: api.model }
  }

  /**
   * Puts a session on `api`, or back on Cline's own providers when it is null. A change ends the
   * core, so the next prompt starts one with the endpoint, key and headers it is given.
   */
  private async useModelApi(session: Session, api: ClineModelApi | null): Promise<void> {
    const before = session.modelApi
    if (!api && !before) return
    if (session.running) return
    if (JSON.stringify(api) !== JSON.stringify(before)) {
      await this.teardown(session, 'kettu_model_api_change')
    }
    session.modelApi = api
    if (api) {
      session.settings.provider = api.providerId
      if (!api.models.some((item) => item.id === session.settings.model)) {
        session.settings.model = api.model
      }
    }
  }

  /** What the SDK starts a core on: Cline's saved provider, or the session's model API in memory. */
  private providerConfig(
    session: Pick<Session, 'modelApi'>,
    provider: string,
    model: string,
  ): Record<string, unknown> {
    const api = session.modelApi
    if (api) {
      const models = apiModels(api, model)
      const info = knownModel(models.find((item) => item.id === model) ?? models[0]!)
      return {
        providerId: api.providerId,
        modelId: model,
        apiKey: api.apiKey,
        baseUrl: api.baseUrl,
        // Given even when empty: headers saved in Cline's settings for this provider would
        // otherwise be sent to this endpoint.
        headers: api.headers,
        knownModels: Object.fromEntries(models.map((item) => [item.id, knownModel(item)])),
        // A window or output cap saved for the same provider id would win over knownModels.
        providerConfig: {
          providerId: api.providerId,
          modelId: model,
          maxInputTokens: info.contextWindow,
          maxOutputTokens: info.maxTokens,
        },
      }
    }
    const saved = this.settings.getProviderSettings(provider)
    return {
      providerId: provider,
      modelId: model,
      apiKey: this.sdk.getPersistedProviderApiKey(provider, saved) ?? '',
    }
  }

  /** The code of a failed turn: a model API's refusal is never a sign-in Cline lost. */
  private failureCode(session: Pick<Session, 'modelApi'>, message: string): number {
    return !session.modelApi && isAuthError(message) ? ERROR.authRequired : ERROR.failed
  }

  /** The session's MCP servers as tools; one that cannot be reached is left out. */
  private async mcpTools(session: Session): Promise<SdkTool[]> {
    const { sdk } = this
    if (session.mcpServers.length === 0) return []
    const manager = new sdk.InMemoryMcpManager({
      clientFactory: sdk.createDefaultMcpServerClientFactory(),
    })
    session.manager = manager
    const tools: SdkTool[] = []
    for (const server of session.mcpServers) {
      const { name, autoAllow, ...transport } = server
      try {
        await manager.registerServer({ name, transport })
        tools.push(...(await sdk.createMcpTools({ serverName: name, provider: manager })))
        for (const tool of autoAllow) session.autoAllowed.add(mcpToolName(name, tool))
      } catch (error) {
        this.peer.log(`MCP server ${name} is unavailable: ${messageOf(error)}`)
      }
    }
    return tools
  }

  /** Starts the session's core if it has none, carrying the conversation it had. */
  private async ensureCore(session: Session): Promise<SdkCore> {
    if (session.core) return session.core
    const { sdk } = this
    const { provider, model, mode, thinking } = session.settings
    const saved = session.modelApi ? undefined : this.settings.getProviderSettings(provider)
    const policies: Record<string, SdkToolPolicy> = { '*': { autoApprove: false } }
    for (const name of SAFE_TOOLS) policies[name] = { autoApprove: true }
    const core = await sdk.ClineCore.create({
      clientName: 'kettu',
      backendMode: 'local',
      capabilities: {
        requestToolApproval: (request) => this.approve(session, request),
        toolExecutors: {
          askQuestion: (question, options, context) =>
            this.question(session, question, options, context),
        },
      },
      toolPolicies: policies,
    })
    const off = core.subscribe((event) => this.forward(session, event))
    try {
      const tools = await this.mcpTools(session)
      const systemPrompt = sdk.getClineDefaultSystemPrompt({
        ide: 'Kettu',
        workspaceRoot: session.cwd,
        workspaceName: path.basename(session.cwd),
        metadata: await sdk.buildWorkspaceMetadata(session.cwd),
        ...(session.instructions ? { rules: session.instructions } : {}),
        mode,
        providerId: provider,
        platform: process.platform,
        // The user changes the mode in Kettu, so the model has no tool that does.
        planModeSwitchTool: false,
      })
      const effort = saved?.reasoning?.effort
      await core.start({
        source: 'cli',
        interactive: true,
        toolPolicies: policies,
        config: {
          sessionId: session.id,
          ...this.providerConfig(session, provider, model),
          systemPrompt,
          mode,
          thinking,
          ...(thinking && effort && effort !== 'none' ? { reasoningEffort: effort } : {}),
          enableTools: true,
          enableSpawnAgent: true,
          enableAgentTeams: false,
          cwd: session.cwd,
          workspaceRoot: session.cwd,
          compaction: this.compacts(),
          ...(tools.length > 0 ? { extraTools: tools } : {}),
        },
        ...(session.messages ? { initialMessages: session.messages } : {}),
        ...(await this.compaction(session)),
      })
    } catch (error) {
      off()
      await this.disposeMcp(session)
      await core.dispose('kettu_start_failed').catch(() => {})
      throw error
    }
    session.core = core
    session.off = off
    session.messages = null
    return core
  }

  /** Whether a session compacts and how: the user's setting in Cline, read as its own CLI does. */
  private compacts(): { enabled: boolean; strategy?: string } {
    const mode = this.sdk.readCompactionModeGlobally()
    if (mode === undefined) return { enabled: true }
    return mode === 'off' ? { enabled: false } : { enabled: true, strategy: mode }
  }

  /** The compacted view of the carried conversation, when Cline keeps one for the session. */
  private async compaction(session: Session): Promise<{ initialCompactionState?: unknown }> {
    const messages = session.messages
    if (!messages) return {}
    try {
      const store = await this.store()
      const state = await store.readSessionCompactionState(session.id)
      if (!state) return {}
      const compacted = this.sdk.projectSessionCompactionState(state, messages)
      if (!compacted) return {}
      return {
        initialCompactionState: this.sdk.createSessionCompactionState({
          sourceMessages: messages,
          compactedMessages: compacted,
          systemPrompt: (state as { system_prompt?: string }).system_prompt,
        }),
      }
    } catch {
      return {}
    }
  }

  private async disposeMcp(session: Session): Promise<void> {
    const manager = session.manager
    session.manager = null
    session.autoAllowed.clear()
    await manager?.dispose().catch(() => {})
  }

  /** Ends the session's core, keeping its conversation for the one that follows. */
  private async teardown(session: Session, reason: string): Promise<void> {
    const core = session.core
    if (!core) return
    session.messages = await core.readMessages(session.id).catch(() => null)
    if (session.messages?.length === 0) session.messages = null
    session.off?.()
    session.off = null
    session.core = null
    await core.abort(session.id).catch(() => {})
    await core.dispose(reason).catch(() => {})
    await this.disposeMcp(session)
  }

  private forward(session: Session, event: SdkSessionEvent): void {
    if (event.type !== 'agent_event' || event.payload?.sessionId !== session.id) return
    const { event: agent } = event.payload as { event: ClineEvent & { error?: unknown } }
    if (agent.type === 'error') {
      const message = withoutKey(messageOf(agent.error), session.modelApi)
      if (!agent.recoverable) session.fatal = message
      this.peer.notify(METHOD.event, {
        sessionId: session.id,
        event: { ...agent, error: { message } },
      })
      return
    }
    this.peer.notify(METHOD.event, { sessionId: session.id, event: agent })
  }

  // Turns.

  private async prompt(params: PromptParams): Promise<TurnResult> {
    const session = this.require(params.sessionId)
    if (session.running) throw new HostError(ERROR.failed, 'A turn is already running')
    if (params.hasPermissionPlugins !== undefined) {
      session.hasPermissionPlugins = params.hasPermissionPlugins
    }
    session.running = true
    session.fatal = null
    try {
      const core = await this.ensureCore(session)
      const before = core.readLiveMessages
        ? await core.readLiveMessages(session.id).catch(() => [])
        : await core.readMessages(session.id).catch(() => [])
      const userRef = String(this.countUserRuns(before) + 1)
      const result = await core.send({
        sessionId: session.id,
        prompt: params.text,
        mode: session.settings.mode,
        ...(params.images.length > 0 ? { userImages: params.images } : {}),
        ...(params.files.length > 0 ? { userFiles: params.files } : {}),
      })
      const finishReason = result?.finishReason ?? 'completed'
      // The runtime reports a failure it cannot go on from as an event and still answers.
      if (session.fatal && finishReason !== 'aborted') {
        throw new HostError(this.failureCode(session, session.fatal), session.fatal)
      }
      const usage = result?.usage
      return {
        finishReason,
        model: result?.model?.id ?? session.settings.model,
        userRef,
        usage: usage
          ? {
              inputTokens: usage.inputTokens ?? 0,
              outputTokens: usage.outputTokens ?? 0,
              cacheReadTokens: usage.cacheReadTokens ?? 0,
              cacheWriteTokens: usage.cacheWriteTokens ?? 0,
              cost: typeof usage.totalCost === 'number' ? usage.totalCost : null,
            }
          : null,
      }
    } catch (error) {
      if (error instanceof HostError) throw error
      const message = withoutKey(messageOf(error), session.modelApi)
      throw new HostError(this.failureCode(session, message), message)
    } finally {
      session.running = false
    }
  }

  /**
   * Compacts the conversation because the user asked, as Cline's own `/compact` does: the whole
   * of it is summarized into the session's working context, and its stored messages stay. Its
   * notices go out as a turn's do, which draw the divider.
   */
  private async compact(sessionId: string): Promise<CompactResult> {
    const session = this.require(sessionId)
    if (session.running) throw new HostError(ERROR.failed, 'A turn is already running')
    const setting = this.compacts()
    if (!setting.enabled) {
      throw new HostError(ERROR.failed, 'Compaction is off in Cline', 'compactionOff')
    }
    // A session nobody prompted has nothing to compact, and gets no core for it.
    if (!session.core && !session.messages) return { finishReason: 'completed', empty: true }
    session.running = true
    const abort = new AbortController()
    session.compacting = abort
    const event = (event: ClineEvent): void =>
      this.peer.notify(METHOD.event, { sessionId: session.id, event })
    try {
      const core = await this.ensureCore(session)
      const all = await core.readMessages(session.id)
      // Each `/compact` summarizes the whole conversation, never the summary before it.
      const conversation = all.filter((message) => message.metadata?.displayOnly !== true)
      if (conversation.length === 0) return { finishReason: 'completed', empty: true }
      const { sdk } = this
      const { provider, model } = session.settings
      const api = session.modelApi
      const saved = api ? undefined : this.settings.getProviderSettings(provider)
      const apiKey = api ? api.apiKey : sdk.getPersistedProviderApiKey(provider, saved)
      const apiModel = api ? apiModels(api, model).find((item) => item.id === model) : undefined
      const known = apiModel
        ? knownModel(apiModel)
        : (await sdk.Llms.getModelsForProvider(provider).catch(() => undefined))?.[model]
      const pass = sdk.createContextCompactionPrepareTurn(
        {
          providerConfig: sdk.toProviderConfig({
            ...saved,
            provider,
            model,
            ...(apiKey ? { apiKey } : {}),
            // Without its endpoint the summary would go to the provider's own host.
            ...(api
              ? {
                  baseUrl: api.baseUrl,
                  headers: api.headers,
                  ...(apiModel ? { contextWindow: knownModel(apiModel).contextWindow } : {}),
                }
              : {}),
          }),
          providerId: provider,
          modelId: model,
          compaction: setting,
          sessionId: session.id,
        },
        { mode: 'manual' },
      )
      const result = await pass?.({
        agentId: 'kettu',
        conversationId: session.id,
        parentAgentId: null,
        iteration: 0,
        messages: conversation,
        apiMessages: conversation,
        abortSignal: abort.signal,
        systemPrompt: '',
        tools: [],
        model: {
          id: model,
          provider,
          info: known
            ? { ...known, id: model }
            : { id: model, maxInputTokens: FALLBACK_INPUT_TOKENS },
        },
        emitStatusNotice: (message, metadata) =>
          event({
            type: 'notice',
            noticeType: 'status',
            message,
            ...(typeof metadata?.reason === 'string' ? { reason: metadata.reason } : {}),
            ...(metadata ? { metadata } : {}),
          }),
      })
      if (abort.signal.aborted) return { finishReason: 'aborted', empty: false }
      if (result?.messages) {
        const state = sdk.createSessionCompactionState({
          sourceMessages: all,
          compactedMessages: result.messages,
          conversationId: session.id,
          systemPrompt: result.systemPrompt,
        })
        const kept = await core.updateSessionCompactionState(session.id, state)
        if (!kept.updated) throw new Error('Cline did not keep the compacted context')
      }
      return { finishReason: 'completed', empty: false }
    } catch (error) {
      if (abort.signal.aborted) return { finishReason: 'aborted', empty: false }
      const message = withoutKey(messageOf(error), session.modelApi)
      // Ends the divider as failed; the error the turn fails with says why.
      event({ type: 'error', error: { message }, recoverable: false, iteration: 0 })
      throw new HostError(this.failureCode(session, message), message)
    } finally {
      session.running = false
      session.compacting = null
    }
  }

  private userRunSpan(message: SdkMessage): number {
    return this.sdk.getUserRunSpan ? this.sdk.getUserRunSpan(message) : fallbackUserRunSpan(message)
  }

  private countUserRuns(messages: readonly SdkMessage[]): number {
    let total = 0
    for (const message of messages) total += this.userRunSpan(message)
    return total
  }

  /**
   * Cuts a Cline session before the selected user run by writing a new persisted session seeded
   * with the canonical prefix via `initialMessages`. Leaves the original session intact and never
   * touches workspace files.
   */
  private async rewind(params: RewindParams): Promise<RewindResult> {
    const existing = this.sessions.get(params.sessionId)
    if (existing?.running) throw new HostError(ERROR.failed, 'A turn is already running')
    const store = await this.store()
    const messages = existing?.core
      ? existing.core.readLiveMessages
        ? await existing.core.readLiveMessages(params.sessionId)
        : await existing.core.readMessages(params.sessionId)
      : (existing?.messages ?? (await store.readMessages(params.sessionId).catch(() => [])))
    if (messages.length === 0) {
      throw new HostError(ERROR.failed, 'The message is not in the session history', 'noPoint')
    }

    const runs: {
      index: number
      firstRun: number
      runCount: number
      span: number
      text: string
    }[] = []
    let cursor = 0
    for (let index = 0; index < messages.length; index++) {
      const message = messages[index]!
      const span = this.userRunSpan(message)
      if (span < 1) continue
      const firstRun = cursor + 1
      cursor += span
      runs.push({ index, firstRun, runCount: cursor, span, text: messageText(message) })
    }

    const line = params.text.trim()
    let target: (typeof runs)[number] | undefined
    const refNumber =
      params.ref !== null && /^\d+$/.test(params.ref) ? Number.parseInt(params.ref, 10) : null
    if (refNumber !== null && refNumber >= 1) {
      const byRef = runs.find((run) => run.firstRun <= refNumber && refNumber <= run.runCount)
      if (byRef) {
        if (byRef.span !== 1) {
          throw new HostError(
            ERROR.failed,
            `Cannot fork before run ${refNumber} because it is folded into a compacted message`,
            'compacted',
          )
        }
        if (line === '' || byRef.text.includes(line)) target = byRef
      }
    }
    if (!target) {
      let seen = 0
      for (const run of runs) {
        if (line !== '' && !run.text.includes(line)) continue
        if (++seen === params.occurrence) {
          target = run
          break
        }
      }
    }
    if (!target) {
      throw new HostError(ERROR.failed, 'The message is not in the session history', 'noPoint')
    }
    if (target.span !== 1) {
      throw new HostError(
        ERROR.failed,
        `Cannot fork before run ${target.runCount} because it is folded into a compacted message`,
        'compacted',
      )
    }

    let trimmed: SdkMessage[]
    try {
      trimmed = this.sdk.trimMessagesBeforeUserRun
        ? this.sdk.trimMessagesBeforeUserRun(messages, target.runCount)
        : messages.slice(0, target.index)
    } catch (error) {
      const text = messageOf(error)
      throw new HostError(
        ERROR.failed,
        text,
        /folded into a compacted/i.test(text) ? 'compacted' : 'noPoint',
      )
    }
    if (trimmed.length === 0) return { sessionId: '' }

    const row = await store.get(params.sessionId).catch(() => undefined)
    const provider =
      existing?.settings.provider ?? row?.provider ?? this.lastProvider() ?? DEFAULT_PROVIDER
    const model = existing?.settings.model ?? row?.model ?? (await this.models(provider)).model
    const mode = existing?.settings.mode ?? 'act'
    const thinking =
      existing?.settings.thinking ?? (existing?.modelApi ? false : this.thinks(provider))
    const cwd = params.cwd || existing?.cwd || row?.cwd || process.cwd()
    const newSessionId = `${Date.now()}_${randomBytes(4).toString('hex')}_kettu`

    const compactionSource = existing?.core ?? store
    const priorCompaction = await compactionSource
      .readSessionCompactionState(params.sessionId)
      .catch(() => undefined)
    let initialCompactionState: unknown
    if (priorCompaction) {
      const projected = this.sdk.projectSessionCompactionState(priorCompaction, trimmed)
      if (projected) {
        initialCompactionState = this.sdk.createSessionCompactionState({
          sourceMessages: trimmed,
          compactedMessages: projected,
          conversationId: newSessionId,
          systemPrompt: (priorCompaction as { system_prompt?: string }).system_prompt,
        })
      }
    }

    const sessionMetadata = this.sdk.createForkSessionMetadata?.({
      metadata: row?.metadata ?? null,
      forkedFromSessionId: params.sessionId,
      forkedAt: new Date().toISOString(),
      source: 'cli',
      beforeRunCount: target.runCount,
    })

    const saved = existing?.modelApi ? undefined : this.settings.getProviderSettings(provider)
    const effort = saved?.reasoning?.effort
    const core = await this.sdk.ClineCore.create({ clientName: 'kettu', backendMode: 'local' })
    try {
      const systemPrompt = this.sdk.getClineDefaultSystemPrompt({
        ide: 'Kettu',
        workspaceRoot: cwd,
        workspaceName: path.basename(cwd),
        metadata: await this.sdk.buildWorkspaceMetadata(cwd),
        ...(existing?.instructions ? { rules: existing.instructions } : {}),
        mode,
        providerId: provider,
        platform: process.platform,
        planModeSwitchTool: false,
      })
      await core.start({
        source: 'cli',
        interactive: true,
        config: {
          sessionId: newSessionId,
          ...this.providerConfig(existing ?? { modelApi: null }, provider, model),
          systemPrompt,
          mode,
          thinking,
          ...(thinking && effort && effort !== 'none' ? { reasoningEffort: effort } : {}),
          enableTools: false,
          enableSpawnAgent: false,
          enableAgentTeams: false,
          cwd,
          workspaceRoot: cwd,
          compaction: this.compacts(),
        },
        initialMessages: trimmed,
        ...(initialCompactionState ? { initialCompactionState } : {}),
        ...(sessionMetadata ? { sessionMetadata } : {}),
      })
    } finally {
      await core.dispose('kettu_rewind').catch(() => {})
    }
    return { sessionId: newSessionId }
  }

  private async steer(params: PromptParams): Promise<SteerResult> {
    const session = this.require(params.sessionId)
    // A compaction is no turn of the core's, so a message waits for it to end.
    if (!session.running || !session.core || session.compacting) return { injected: false }
    // Resolves once the runtime queued it; the running turn's own answer carries the rest.
    void session.core
      .send({
        sessionId: session.id,
        prompt: params.text,
        delivery: 'steer',
        ...(params.images.length > 0 ? { userImages: params.images } : {}),
        ...(params.files.length > 0 ? { userFiles: params.files } : {}),
      })
      .catch((error: unknown) => {
        this.peer.log(`A steered message failed: ${messageOf(error)}`)
      })
    return { injected: true }
  }

  private async cancel(sessionId: string): Promise<Record<string, never>> {
    const session = this.sessions.get(sessionId)
    if (session?.compacting) session.compacting.abort()
    else if (session?.core && session.running) {
      await session.core.abort(session.id, new Error('The user stopped the turn')).catch(() => {})
    }
    return {}
  }

  private async set(params: SetParams): Promise<SetResult> {
    const session = this.require(params.sessionId)
    const { settings } = session
    const next = params.settings
    if (next.autoApprove !== undefined) settings.autoApprove = next.autoApprove
    // A session on a model API keeps the one provider it was given.
    const provider =
      !session.modelApi && next.provider !== undefined && next.provider !== settings.provider
    const mode = next.mode !== undefined && next.mode !== settings.mode
    if (provider || mode) {
      if (session.running) {
        throw new HostError(ERROR.failed, 'Change it between turns', 'betweenTurns')
      }
      // Both shape the system prompt and the tools, so the next prompt starts a core with them.
      await this.teardown(session, provider ? 'kettu_provider_change' : 'kettu_mode_change')
      if (mode) settings.mode = next.mode!
      if (provider) {
        settings.provider = next.provider!
        const offered = await this.models(settings.provider)
        const keeps = offered.models.some((model) => model.id === settings.model)
        settings.model = next.model ?? (keeps ? settings.model : offered.model)
        settings.thinking = next.thinking ?? this.thinks(settings.provider)
      }
    }
    if (next.model !== undefined && next.model !== settings.model) {
      settings.model = next.model
      await session.core?.updateSessionModel(session.id, next.model)
    }
    if (next.thinking !== undefined && next.thinking !== settings.thinking) {
      settings.thinking = next.thinking
      await session.core?.updateSessionConnection(session.id, { thinking: next.thinking })
    }
    return { settings, models: (await this.sessionModels(session)).models }
  }

  private async close(sessionId: string): Promise<Record<string, never>> {
    const session = this.sessions.get(sessionId)
    if (!session) return {}
    this.sessions.delete(sessionId)
    session.compacting?.abort()
    await this.teardown(session, 'kettu_session_closed')
    return {}
  }

  private async signIn(params: SignInParams): Promise<{ providers: ClineProvider[] }> {
    await this.sdk.loginAndSaveLocalProviderOAuthCredentials(
      this.settings,
      params.provider,
      (url) => void this.peer.ask(METHOD.openUrl, { url }).catch(() => {}),
    )
    return { providers: await this.providers() }
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()]
    this.sessions.clear()
    await Promise.all(sessions.map((session) => this.teardown(session, 'kettu_shutdown')))
    const service = this.service
    this.service = null
    if (service) await (await service).dispose('kettu_shutdown').catch(() => {})
  }

  // What the SDK asks.

  private async approve(
    session: Session,
    request: SdkApprovalRequest,
  ): Promise<{ approved: boolean; reason?: string }> {
    const { toolName } = request
    const gatewayTarget = kettuGatewayTarget(session, toolName, request.input)
    const autoApproved =
      session.settings.autoApprove ||
      session.allowed.has(toolName) ||
      session.autoAllowed.has(toolName) ||
      (gatewayTarget !== null &&
        (gatewayTarget.lookupOnly ||
          session.allowed.has(gatewayTarget.scopedName) ||
          session.autoAllowed.has(gatewayTarget.scopedName)))
    if (autoApproved && !session.hasPermissionPlugins) {
      return { approved: true }
    }
    const params: ApprovalParams = {
      sessionId: session.id,
      toolCallId: request.toolCallId,
      toolName,
      input: request.input,
      ...(autoApproved ? { autoApproved: true } : {}),
    }
    let answer: ApprovalResult
    try {
      answer = await this.peer.ask<ApprovalResult>(METHOD.approval, params)
    } catch {
      return { approved: false, reason: 'Permission request failed' }
    }
    if (!autoApproved && answer.approved && answer.always) {
      if (gatewayTarget) {
        // Scope "always allow" to the unwrapped Kettu tool rather than the entire gateway.
        session.allowed.add(gatewayTarget.scopedName)
      } else if (toolName !== KETTU_GATEWAY_TOOL) {
        session.allowed.add(toolName)
      }
    }
    return answer.approved
      ? { approved: true }
      : { approved: false, reason: answer.reason ?? USER_REJECTED }
  }

  private async question(
    session: Session,
    question: string,
    options: string[],
    context: SdkToolContext,
  ): Promise<string> {
    const params: QuestionParams = {
      sessionId: session.id,
      toolCallId: context.toolCallId ?? null,
      question,
      options,
    }
    const { answer } = await this.peer.ask<QuestionResult>(METHOD.question, params)
    return answer ?? 'The user closed the question without answering it.'
  }
}
