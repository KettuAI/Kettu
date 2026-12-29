// ZCode 独立 CLI 宿主驱动连接：
// 1. 认证与订阅：通过 `zcode login [zai|bigmodel] --json --no-browser` 与 `zcode logout --json`
//    实现宿主托管浏览器 OAuth、零解密凭据态同步与多账号独立密钥隔离；
// 2. 会话执行：通过 `zcode --prompt ... --output-format stream-json --mode <mode> [--resume <id>]`
//    直接复用 ZCode standalone OAuth 与 PAT 自动换证链路，并实时流式推送输出。

import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import {
  AgentRequestError,
  type AgentConnection,
  type AgentInit,
  type CollectOptions,
  type ListedSession,
  type McpServer,
  type OpenedSession,
  type PromptBlock,
  type PromptResult,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SignInClient,
} from '../connection'
import type { HostedContext } from '../driver'
import { deleteEnv, getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import { createPrivateRun, PRIVATE_DIR_TOKEN, type PrivateRun } from '../providers/private-run'
import {
  formatZCodeError,
  isZCodeAuthError,
  runZCodeLogout,
  runZCodeOAuthLogin,
  zcodeAuthMethods,
  zcodeProviderForMethod,
} from './auth'
import {
  applyZCodeEnvCompat,
  ensureZCodeIsolatedSecret,
  inspectZCodeSignIn,
  resolveZCodeConfigEnv,
  zcodeAccountCacheFile,
  zcodeCredentialsFile,
  zcodeDataBaseDir,
  zcodeProviderConfigFile,
  ZCODE_BUILTIN_PROVIDER_CONFIG_VAR,
  ZCODE_DATA_BASE_DIR_VAR,
  ZCODE_PERSONAL_PROVIDER_CONFIG_VAR,
} from './credentials'
import {
  inspectZCodeNativeModels,
  renderZCodeNativeOverlayConfig,
  resolveZCodeNativeModelChoice,
} from './model-selection'
import { ZCodeTurnMapper } from './mapper'
import {
  buildZCodeSessionConfig,
  createZCodeSessionConfigDir,
  readZCodeUserConfig,
  sanitizeZCodeMcpName,
  supportsZCodeMcp,
  zcodeAutoAllowedMcpTools,
  type ZCodePermissionHookSpec,
  type ZCodeSessionConfigDir,
} from './mcp-config'
import {
  evaluateZCodePreToolUse,
  startZCodePermissionBridge,
  type ZCodePermissionBridge,
} from './permission-bridge'
import {
  redactSecret,
  renderZCodeProviderFile,
  ZCODE_PROVIDER_FILE,
  type ZCodeProviderPayload,
} from './provider-file'
import { zcodeSessionMapFile, ZCodeSessionStore } from './session-store'

const ZCODE_MODES = ['build', 'edit', 'plan', 'guarded', 'yolo'] as const
type ZCodeMode = (typeof ZCODE_MODES)[number]

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

interface SessionState {
  /** Kettu 侧跟踪该会话的句柄 ID（首轮前为临时 ID，首轮后绑定 ZCode 返回的真实 sessionId）。 */
  id: string
  /** ZCode 后端持久化的真实 sessionId，供后续回合通过 `--resume` 续聊。 */
  remoteSessionId: string | null
  cwd: string
  mode: ZCodeMode
  activeTurn: AbortController | null
  activeMapper: ZCodeTurnMapper | null
  /** The `collect()` runs in flight, each removed as it ends. */
  readonly collects: Set<AbortController>
  hidden: boolean
  /** True once `deleteSession` or `removeHidden` ran so an in-flight turn never re-persists it. */
  deleted: boolean
  /**
   * The model API the session runs on: ZCode reads its endpoint, key and model from a file in a
   * folder of the session's own, which every turn's process is pointed at.
   */
  provider: ProviderRun | null
  /** Native model override/fallback written to a private overlay when `provider_config.json` lacks one. */
  nativeModel: NativeModelRun | null
  mcpServers: readonly McpServer[]
  projectServers: readonly string[]
  skillRoots: readonly string[]
  stepAllowedPaths: readonly string[]
  alwaysAllowedTools: Set<string>
  sessionConfig: ZCodeSessionConfigDir | null
  permissionBridge: ZCodePermissionBridge | null
  permissionHook: ZCodePermissionHookSpec | null
}

interface ProviderRun {
  payload: ZCodeProviderPayload
  /** The model the file starts the next turn on. */
  model: string
  run: PrivateRun
}

interface NativeModelRun {
  providerId: string
  modelId: string
  run: PrivateRun | null
}

function isZCodeMode(value: string): value is ZCodeMode {
  return (ZCODE_MODES as readonly string[]).includes(value)
}

function resolveInitialMode(options?: SessionOptions): ZCodeMode {
  if (options?.initialMode && isZCodeMode(options.initialMode)) return options.initialMode
  return options?.fullAccess ? 'yolo' : 'build'
}

/** Strips sensitive provider keys and MCP Bearer/header secrets from surfaced error text. */
function redactSessionSecrets(text: string, session: SessionState): string {
  let out = text
  if (session.provider) {
    out = redactSecret(out, session.provider.payload.apiKey)
  }
  for (const server of session.mcpServers) {
    if (!server.secret) continue
    if (server.type === 'stdio') {
      for (const item of server.env) out = redactSecret(out, item.value)
    } else {
      for (const item of server.headers) {
        out = redactSecret(out, item.value)
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(item.value.trim())
        if (bearerMatch?.[1]) out = redactSecret(out, bearerMatch[1])
      }
    }
  }
  return out
}

function modeConfigOption(current: ZCodeMode): ConfigOption {
  return {
    id: 'mode',
    name: t('zcode.mode.name'),
    category: 'mode',
    type: 'select',
    value: current,
    choices: [
      {
        value: 'build',
        name: t('zcode.mode.build'),
        description: t('zcode.mode.buildDescription'),
      },
      { value: 'edit', name: t('zcode.mode.edit'), description: t('zcode.mode.editDescription') },
      { value: 'plan', name: t('zcode.mode.plan'), description: t('zcode.mode.planDescription') },
      {
        value: 'guarded',
        name: t('zcode.mode.guarded'),
        description: t('zcode.mode.guardedDescription'),
      },
      { value: 'yolo', name: t('zcode.mode.yolo'), description: t('zcode.mode.yoloDescription') },
    ],
  }
}

/**
 * The options of a session on a model API: its mode, and the models its provider offers. A
 * resumed ZCode conversation keeps the model it began on, so once it has begun only that one is.
 */
function providerConfigOptions(
  provider: ProviderRun,
  mode: ZCodeMode,
  begun: boolean,
): ConfigOption[] {
  const { models } = provider.payload
  const offered = begun
    ? [
        models.find((item) => item.id === provider.model) ?? {
          id: provider.model,
          name: provider.model,
        },
      ]
    : models.some((item) => item.id === provider.model)
      ? models
      : [{ id: provider.model, name: provider.model }, ...models]
  return [
    modeConfigOption(mode),
    {
      id: 'model',
      name: t('zcode.model.name'),
      category: 'model',
      type: 'select',
      value: provider.model,
      choices: offered.map((item) => ({ value: item.id, name: item.name, modelId: item.id })),
    },
  ]
}

/** A failed turn of a session on a model API, with the API's key kept out of the words. */
function providerFailure(text: string, provider: ProviderRun): AgentRequestError {
  return new AgentRequestError(
    'agent_error',
    redactSecret(formatZCodeError(text), provider.payload.apiKey),
  )
}

/** Builds ZCode's mode option and native model option from personal/built-in provider configs. */
export async function buildZCodeConfigOptions(input: {
  env: Env
  home: string
  platform: Platform
  mode?: ZCodeMode
  selectedModel?: string | null
  remoteSessionId?: string | null
  allowFallback?: boolean
}): Promise<ConfigOption[]> {
  const info = await inspectZCodeNativeModels({
    env: input.env,
    home: input.home,
    platform: input.platform,
    remoteSessionId: input.remoteSessionId,
  })
  const options: ConfigOption[] = [modeConfigOption(input.mode ?? 'build')]
  const activeModel =
    input.selectedModel?.trim() ||
    info.explicitDefault?.modelId ||
    (input.allowFallback || input.remoteSessionId
      ? info.sessionSelection?.modelId || info.defaultSelection?.modelId || null
      : null)
  if (activeModel) {
    const choices: { value: string; name: string }[] = []
    const seen = new Set<string>()
    const push = (id: string, name?: string): void => {
      const trimmed = id.trim()
      if (!trimmed || seen.has(trimmed)) return
      seen.add(trimmed)
      choices.push({ value: trimmed, name: name?.trim() || trimmed })
    }
    for (const item of info.candidates) push(item.modelId, item.name)
    push(activeModel)
    options.push({
      id: 'model',
      name: t('zcode.model.name'),
      category: 'model',
      type: 'select',
      value: activeModel,
      choices,
    })
  }
  return options
}

/** 将 Kettu PromptBlock 列表序列化为 ZCode `--prompt` 文本与临时图片附件。 */
async function materializePrompt(
  blocks: readonly PromptBlock[],
): Promise<{ text: string; attachFiles: string[]; cleanup: () => Promise<void> }> {
  const parts: string[] = []
  const attachFiles: string[] = []
  let tempDir: string | null = null

  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        if (block.text.length > 0) parts.push(block.text)
        break
      case 'audio':
        if (block.uri) parts.push(block.uri)
        break
      case 'resource':
        if ('text' in block.resource && block.resource.text.length > 0) {
          parts.push(`--- ${block.resource.uri} ---\n${block.resource.text}`)
        } else if (!('text' in block.resource)) {
          parts.push(block.resource.uri)
        }
        break
      case 'resource_link':
        parts.push(`[${block.name}](${block.uri})`)
        break
      case 'image': {
        tempDir ??= await mkdtemp(path.join(os.tmpdir(), 'kettu-zcode-attach-'))
        const ext = MIME_EXTENSIONS[block.mimeType.toLowerCase()] ?? '.png'
        const file = path.join(tempDir, `image-${attachFiles.length + 1}${ext}`)
        await writeFile(file, Buffer.from(block.data, 'base64'))
        attachFiles.push(file)
        break
      }
    }
  }

  const text =
    parts.join('\n\n').trim() ||
    (attachFiles.length > 0 ? 'Please inspect the attached image.' : '')

  return {
    text,
    attachFiles,
    cleanup: async () => {
      if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

/** 基于 `zcode` 独立 CLI 的 Kettu Hosted AgentConnection 实现。 */
export class ZCodeConnection implements AgentConnection {
  readonly closed: Promise<void>
  readonly hiddenSessions = false
  readonly unpromptedSessions = true
  private resolveClosed!: () => void
  private _isClosed = false
  private cli: string
  private readonly platform: Platform
  private readonly home: string
  private readonly cacheFile: string | null
  private readonly sessionStore: ZCodeSessionStore
  private readonly sessions = new Map<string, SessionState>()
  private readonly targets = new Map<string, SessionTarget>()

  constructor(private readonly context: HostedContext) {
    this.cli = context.spec.command
    this.platform = context.platform ?? (process.platform as Platform)
    this.home =
      context.home ??
      ((this.platform === 'win32'
        ? getEnv(context.env, 'USERPROFILE', this.platform)
        : getEnv(context.env, 'HOME', this.platform)
      )?.trim() ||
        os.homedir())
    const configEnv = this.configEnv()
    const credsFile = zcodeCredentialsFile(configEnv, this.home, this.platform)
    this.cacheFile = context.kettuDir
      ? zcodeAccountCacheFile(context.kettuDir, credsFile, this.platform)
      : null
    const dataBaseDir = zcodeDataBaseDir(configEnv, this.home, this.platform)
    const sessionMapFile = context.kettuDir
      ? zcodeSessionMapFile(context.kettuDir, dataBaseDir, this.platform)
      : null
    this.sessionStore = new ZCodeSessionStore(sessionMapFile, (level, message) =>
      this.context.hooks.log(level, message),
    )
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve
    })
  }

  private configEnv(): Env {
    return resolveZCodeConfigEnv({
      env: this.context.env,
      specEnv: this.context.spec.env,
      home: this.home,
      platform: this.platform,
    })
  }

  get isClosed(): boolean {
    return this._isClosed
  }

  close(): void {
    if (this._isClosed) return
    this._isClosed = true
    for (const session of this.sessions.values()) {
      this.abortRuns(session)
      session.activeTurn = null
      session.activeMapper = null
      void this.teardownSessionResources(session)
    }
    this.sessions.clear()
    this.targets.clear()
    this.resolveClosed()
  }

  /** Stops every process that runs for the session: its turn's and its `collect()` runs'. */
  private abortRuns(session: SessionState): void {
    session.activeTurn?.abort()
    for (const collect of session.collects) collect.abort()
  }

  private get supportsMcp(): boolean {
    return supportsZCodeMcp(this.context.cliVersion)
  }

  private async teardownSessionResources(session: SessionState): Promise<void> {
    const bridge = session.permissionBridge
    const configDir = session.sessionConfig
    const providerRun = session.provider?.run ?? null
    const nativeRun = session.nativeModel?.run ?? null
    session.permissionBridge = null
    session.permissionHook = null
    session.sessionConfig = null
    session.provider = null
    session.nativeModel = null
    await Promise.all([
      bridge?.close().catch(() => {}),
      configDir?.remove().catch(() => {}),
      providerRun?.remove().catch(() => {}),
      nativeRun?.remove().catch(() => {}),
    ])
  }

  private async teardownSessionConfig(session: SessionState): Promise<void> {
    const bridge = session.permissionBridge
    const configDir = session.sessionConfig
    session.permissionBridge = null
    session.permissionHook = null
    session.sessionConfig = null
    await Promise.all([bridge?.close().catch(() => {}), configDir?.remove().catch(() => {})])
  }

  /**
   * Prepares or refreshes the session's isolated `config.json` (MCP servers with Bearer/custom
   * headers, `permission.allowedTools`, and optional `PreToolUse` permission bridge hook).
   */
  private async syncSessionConfig(session: SessionState): Promise<void> {
    const hasMcp =
      this.supportsMcp && (session.mcpServers.length > 0 || session.projectServers.length > 0)
    const wantsBridge = this.supportsMcp && !session.hidden && Boolean(this.context.nodeRuntime)
    if (!hasMcp && !wantsBridge) {
      await this.teardownSessionConfig(session)
      return
    }
    if (!session.sessionConfig) {
      const parentDir = this.context.kettuDir
        ? path.join(this.context.kettuDir, 'session-configs')
        : null
      session.sessionConfig = await createZCodeSessionConfigDir({
        parentDir,
        realHome: this.home,
        platform: this.platform,
      })
      if (this._isClosed || session.deleted || this.sessions.get(session.id) !== session) {
        await this.teardownSessionConfig(session)
        return
      }
    }
    if (wantsBridge && !session.permissionBridge && this.context.nodeRuntime) {
      const bridge = await startZCodePermissionBridge(async (hookInput, hookSignal) => {
        if (!session.activeMapper) {
          return session.stepAllowedPaths.length > 0
            ? {
                hookSpecificOutput: {
                  hookEventName: 'PreToolUse',
                  permissionDecision: 'deny',
                  permissionDecisionReason: 'No active turn mapper for workflow allowed_paths',
                },
              }
            : {}
        }
        const turnSignal = session.activeTurn?.signal
        const signal = turnSignal ? AbortSignal.any([hookSignal, turnSignal]) : hookSignal
        const autoAllowedTools = new Set(zcodeAutoAllowedMcpTools(session.mcpServers))
        const serverNames = new Map<string, string>()
        for (const server of session.mcpServers) {
          serverNames.set(sanitizeZCodeMcpName(server.name), server.name)
        }
        return evaluateZCodePreToolUse(hookInput, {
          target: this.targets.get(session.id) ?? null,
          announceTool: (toolCallId, toolName, rawInput, ctx) =>
            session.activeMapper?.announceTool(toolCallId, toolName, rawInput, ctx) ?? null,
          autoAllowedTools,
          alwaysAllowedTools: session.alwaysAllowedTools,
          serverNames,
          ...(session.stepAllowedPaths.length > 0
            ? {
                stepAllowedPaths: session.stepAllowedPaths,
                cwd: session.cwd,
                platform: this.platform,
              }
            : {}),
          signal,
        })
      })
      if (
        this._isClosed ||
        session.deleted ||
        this.sessions.get(session.id) !== session ||
        !session.sessionConfig
      ) {
        await bridge.close().catch(() => {})
        await this.teardownSessionConfig(session)
        return
      }
      const configDir = session.sessionConfig
      session.permissionBridge = bridge
      session.permissionHook = await bridge.installHook({
        nodeRuntime: this.context.nodeRuntime,
        platform: this.platform,
        comspec: getEnv(this.context.env, 'COMSPEC', this.platform),
        writePrivateFile: (relativePath, content, mode) =>
          configDir.writePrivateFile(relativePath, content, mode),
      })
    }
    const baseConfig = await readZCodeUserConfig(this.home, this.platform)
    if (
      this._isClosed ||
      session.deleted ||
      this.sessions.get(session.id) !== session ||
      !session.sessionConfig
    ) {
      await this.teardownSessionConfig(session)
      return
    }
    const rendered = buildZCodeSessionConfig({
      baseConfig,
      realHome: this.home,
      platform: this.platform,
      env: this.launchEnv(),
      mcpServers: session.mcpServers,
      projectServers: session.projectServers,
      skillRoots: session.skillRoots,
      permissionHook: session.permissionHook,
    })
    await session.sessionConfig.writeConfig(rendered)
  }

  private async resolveProgram(): Promise<{ command: string; baseArgs: readonly string[] }> {
    const command = this.context.currentCli ? await this.context.currentCli(this.cli) : this.cli
    this.cli = command
    // 若 spec.command 是 node / Electron runner（例如运行 zcode.cjs / zcode.mjs），保留其入口参数。
    return { command, baseArgs: this.context.spec.args }
  }

  /**
   * 构造子进程启动环境变量：合并探测得到的 `spec.env`（如 ZCode Desktop 自带 CLI 所需的
   * `ELECTRON_RUN_AS_NODE=1` 与内置/个人 provider config 路径）和实例自身 `context.env`，
   * 同时确保多账号隔离实例不串用默认主目录的 `provider_config.json`。
   */
  private launchEnv(session?: SessionState): Env {
    const specEnv = this.context.spec.env ?? {}
    const merged = resolveZCodeConfigEnv({
      env: this.context.env,
      specEnv,
      home: this.home,
      platform: this.platform,
    })
    // ZCode Desktop 自带 CLI 必须保留 Electron Node 运行时标志，避免意外拉起桌面 GUI 窗口。
    const specElectronAsNode = getEnv(specEnv, 'ELECTRON_RUN_AS_NODE', this.platform)?.trim()
    if (specElectronAsNode) {
      deleteEnv(merged, 'ELECTRON_RUN_AS_NODE', this.platform)
      merged.ELECTRON_RUN_AS_NODE = specElectronAsNode
    }
    const env = applyZCodeEnvCompat(merged, this.platform)
    // A session on a model API or native model overlay reads its file in place of the user's file.
    const run = session?.provider?.run ?? session?.nativeModel?.run
    const file = run?.env[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    if (file) {
      deleteEnv(env, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, this.platform)
      env[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = file
    }
    // Point HOME / USERPROFILE at the session's private config dir so ZCode reads the isolated
    // `.zcode/cli/config.json`, while pinning `ZCODE_DATA_BASE_DIR` and the personal provider
    // config file to the real data root so credentials and provider configs never move into the
    // disposable session directory.
    if (session?.sessionConfig) {
      const realBaseDir = zcodeDataBaseDir(env, this.home, this.platform)
      if (!getEnv(env, ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, this.platform)?.trim()) {
        env[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = zcodeProviderConfigFile(
          env,
          this.home,
          this.platform,
        )
      }
      deleteEnv(env, ZCODE_DATA_BASE_DIR_VAR, this.platform)
      env[ZCODE_DATA_BASE_DIR_VAR] = realBaseDir
      if (this.platform === 'win32') {
        deleteEnv(env, 'USERPROFILE', this.platform)
        env.USERPROFILE = session.sessionConfig.dir
      } else {
        deleteEnv(env, 'HOME', this.platform)
        env.HOME = session.sessionConfig.dir
      }
    }
    return env
  }

  private buildConfig(mode: ZCodeMode, session?: SessionState): Promise<ConfigOption[]> {
    if (session?.provider) {
      return Promise.resolve(
        providerConfigOptions(session.provider, mode, session.remoteSessionId !== null),
      )
    }
    return buildZCodeConfigOptions({
      env: this.launchEnv(),
      home: this.home,
      platform: this.platform,
      mode,
      selectedModel: session?.nativeModel?.modelId ?? null,
      remoteSessionId: session?.remoteSessionId ?? null,
      allowFallback: session !== undefined,
    })
  }

  /**
   * Ensures a native ZCode session has a concrete `defaultModelSelection` overlay whenever
   * `provider_config.json` lacks one or the user explicitly picked a different model in Kettu.
   */
  private async syncNativeModel(
    session: SessionState,
    preferredModel?: string | null,
  ): Promise<void> {
    if (session.provider) {
      const stale = session.nativeModel?.run
      session.nativeModel = null
      await stale?.remove().catch(() => {})
      return
    }
    const wanted = preferredModel?.trim() || null
    const info = await inspectZCodeNativeModels({
      env: this.launchEnv(),
      home: this.home,
      platform: this.platform,
      remoteSessionId: session.remoteSessionId,
    })
    const resolved = resolveZCodeNativeModelChoice(info, wanted)
    const needsOverlay =
      resolved !== null &&
      (info.explicitDefault === null ||
        (wanted !== null &&
          (resolved.modelId !== info.explicitDefault.modelId ||
            resolved.providerId !== info.explicitDefault.providerId)))
    if (!resolved || !needsOverlay) {
      const stale = session.nativeModel?.run
      session.nativeModel = resolved ? { ...resolved, run: null } : null
      await stale?.remove().catch(() => {})
      return
    }
    const content = renderZCodeNativeOverlayConfig(info.personalRaw, resolved)
    const existing = session.nativeModel
    if (existing?.run) {
      await existing.run.write(ZCODE_PROVIDER_FILE, content)
      existing.providerId = resolved.providerId
      existing.modelId = resolved.modelId
      return
    }
    if (!this.context.providerRuns) {
      session.nativeModel = { ...resolved, run: null }
      return
    }
    await this.context.waitForProviderRunsReady?.()
    const run = await createPrivateRun(this.context.providerRuns, {
      files: { [ZCODE_PROVIDER_FILE]: content },
      env: { [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: `${PRIVATE_DIR_TOKEN}/${ZCODE_PROVIDER_FILE}` },
      args: [],
      platform: this.platform,
    })
    session.nativeModel = { ...resolved, run }
  }

  /**
   * Gives the session the model API its launch names, or takes it away when the session goes back
   * to the user's own account. ZCode reads the file at every turn's start, so a file written
   * before the turn is what the turn runs on.
   */
  private async useProvider(
    session: SessionState,
    payload: ZCodeProviderPayload | null,
    model: string = payload?.model ?? '',
  ): Promise<void> {
    const before = session.provider
    if (!payload) {
      session.provider = null
      await before?.run.remove()
      return
    }
    if (!this.context.providerRuns) {
      throw new AgentRequestError(
        'agent_error',
        'This host has no folder for the files of a session on a model API',
      )
    }
    // ZCode refuses a personal provider file without its built-in one beside it.
    if (!getEnv(this.launchEnv(), ZCODE_BUILTIN_PROVIDER_CONFIG_VAR, this.platform)?.trim()) {
      throw new AgentRequestError('agent_error', t('zcode.provider.noBuiltIn'))
    }
    await this.context.waitForProviderRunsReady?.()
    const run = await createPrivateRun(this.context.providerRuns, {
      files: { [ZCODE_PROVIDER_FILE]: renderZCodeProviderFile(payload, model) },
      env: { [ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]: `${PRIVATE_DIR_TOKEN}/${ZCODE_PROVIDER_FILE}` },
      args: [],
      platform: this.platform,
    })
    session.provider = { payload, model, run }
    const staleNative = session.nativeModel?.run
    session.nativeModel = null
    await Promise.all([before?.run.remove(), staleNative?.remove().catch(() => {})])
  }

  async initialize(): Promise<AgentInit> {
    this.assertOpen()
    await Promise.all([
      ensureZCodeIsolatedSecret({
        env: this.context.env,
        home: this.home,
        platform: this.platform,
      }).catch((error: unknown) => {
        this.context.hooks.log(
          'warn',
          `ZCode isolated credential secret setup failed: ${(error as Error).message}`,
        )
      }),
      this.sessionStore.load(),
    ])
    await this.readAuthStatus()
    const mcp = this.supportsMcp
    return {
      name: 'ZCode',
      version: this.context.cliVersion ?? null,
      capabilities: {
        loadSession: false,
        listSessions: false,
        resumeSession: true,
        closeSession: true,
        deleteSession: false,
        forkSession: false,
        forkAtMessage: false,
        ownTitles: 'sent',
        logout: true,
        authStatus: true,
        steering: false,
        mcpHttp: mcp,
        mcpSse: mcp,
        mcpStdio: mcp,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      authMethods: zcodeAuthMethods(),
      raw: { protocol: 'zcode-cli', version: this.context.cliVersion ?? null },
    }
  }

  async readAuthStatus(): Promise<void> {
    this.assertOpen()
    const state = await inspectZCodeSignIn({
      env: this.configEnv(),
      home: this.home,
      platform: this.platform,
      cacheFile: this.cacheFile,
    })
    if (state.signedIn && state.account) {
      this.context.hooks.account(state.account)
      this.context.hooks.authState?.('authenticated')
    } else {
      this.context.hooks.account({ kind: 'none', label: '', email: null })
      this.context.hooks.authState?.('unauthenticated')
    }
  }

  async authenticate(methodId: string, client?: SignInClient): Promise<void> {
    this.assertOpen()
    const provider = zcodeProviderForMethod(methodId)
    if (!provider) {
      throw new AgentRequestError('agent_error', `Unsupported ZCode sign-in method: ${methodId}`)
    }
    const { command, baseArgs } = await this.resolveProgram()
    const outcome = await runZCodeOAuthLogin({
      command,
      baseArgs,
      provider,
      env: this.launchEnv(),
      platform: this.platform,
      home: this.home,
      cacheFile: this.cacheFile,
      spawn: this.context.spawn,
      client,
    })
    this.context.hooks.account(outcome.account)
    this.context.hooks.authState?.('authenticated')
  }

  async logout(): Promise<void> {
    this.assertOpen()
    const { command, baseArgs } = await this.resolveProgram()
    await runZCodeLogout({
      command,
      baseArgs,
      env: this.launchEnv(),
      platform: this.platform,
      home: this.home,
      cacheFile: this.cacheFile,
      spawn: this.context.spawn,
    })
    this.context.hooks.account({ kind: 'none', label: '', email: null })
    this.context.hooks.authState?.('unauthenticated')
  }

  async newSession(cwd: string, options?: SessionOptions): Promise<OpenedSession> {
    this.assertOpen()
    const id = `zcode-${randomUUID()}`
    const mode: ZCodeMode = resolveInitialMode(options)
    const session: SessionState = {
      id,
      remoteSessionId: null,
      cwd,
      mode,
      activeTurn: null,
      activeMapper: null,
      collects: new Set(),
      hidden: options?.hidden !== undefined,
      deleted: false,
      provider: null,
      nativeModel: null,
      mcpServers: options?.mcpServers ? [...options.mcpServers] : [],
      projectServers: options?.projectServers ? [...options.projectServers] : [],
      skillRoots: options?.skillRoots ? [...options.skillRoots] : [],
      stepAllowedPaths: options?.stepAllowedPaths ? [...options.stepAllowedPaths] : [],
      alwaysAllowedTools: new Set<string>(),
      sessionConfig: null,
      permissionBridge: null,
      permissionHook: null,
    }
    this.sessions.set(id, session)
    let config: ConfigOption[]
    try {
      await this.useProvider(session, options?.providerLaunch?.zcodeProvider ?? null)
      if (!session.provider) {
        await this.syncNativeModel(session, options?.initialModel ?? null)
      }
      await this.syncSessionConfig(session)
      config = await this.buildConfig(mode, session)
    } catch (error) {
      this.sessions.delete(id)
      await this.teardownSessionResources(session)
      throw error
    }
    return {
      sessionId: id,
      config,
      ...(this.context.cliVersion ? { harnessVersion: this.context.cliVersion } : {}),
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    return this.resumeSession(sessionId, cwd, options)
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup> {
    this.assertOpen()
    let existing = this.sessions.get(sessionId)
    const persistedRemoteId = existing ? null : await this.sessionStore.get(sessionId)
    this.assertOpen()
    existing = this.sessions.get(sessionId)
    const mode: ZCodeMode = existing?.mode ?? resolveInitialMode(options)
    const importedRemoteId = options?.importedRemoteSessionId?.trim() || null
    const resolvedRemoteId =
      persistedRemoteId ?? importedRemoteId ?? (sessionId.startsWith('zcode-') ? null : sessionId)
    const session: SessionState = existing ?? {
      id: sessionId,
      remoteSessionId: resolvedRemoteId,
      cwd,
      mode,
      activeTurn: null,
      activeMapper: null,
      collects: new Set(),
      hidden: options?.hidden !== undefined,
      deleted: false,
      provider: null,
      nativeModel: null,
      mcpServers: options?.mcpServers ? [...options.mcpServers] : [],
      projectServers: options?.projectServers ? [...options.projectServers] : [],
      skillRoots: options?.skillRoots ? [...options.skillRoots] : [],
      stepAllowedPaths: options?.stepAllowedPaths ? [...options.stepAllowedPaths] : [],
      alwaysAllowedTools: new Set<string>(),
      sessionConfig: null,
      permissionBridge: null,
      permissionHook: null,
    }
    session.cwd = cwd
    if (options?.mcpServers !== undefined) session.mcpServers = [...options.mcpServers]
    if (options?.projectServers !== undefined) session.projectServers = [...options.projectServers]
    if (options?.skillRoots !== undefined) session.skillRoots = [...options.skillRoots]
    if (options?.stepAllowedPaths !== undefined) {
      session.stepAllowedPaths = [...options.stepAllowedPaths]
    }
    if (!existing) this.sessions.set(sessionId, session)
    try {
      // A session attached again keeps the model API it is on until its launch names another.
      if (options?.providerLaunch || !existing) {
        await this.useProvider(session, options?.providerLaunch?.zcodeProvider ?? null)
      }
      if (!session.provider && (options?.initialModel || !existing || options?.providerLaunch)) {
        await this.syncNativeModel(
          session,
          options?.initialModel ?? session.nativeModel?.modelId ?? null,
        )
      }
      if (
        !existing ||
        options?.mcpServers !== undefined ||
        options?.projectServers !== undefined ||
        options?.skillRoots !== undefined ||
        options?.stepAllowedPaths !== undefined
      ) {
        await this.syncSessionConfig(session)
      }
    } catch (error) {
      if (!existing) {
        this.sessions.delete(sessionId)
        await this.teardownSessionResources(session)
      }
      throw error
    }
    const config = await this.buildConfig(mode, session)
    return {
      config,
      ...(this.context.cliVersion ? { harnessVersion: this.context.cliVersion } : {}),
    }
  }

  async forkSession(): Promise<OpenedSession> {
    throw new AgentRequestError('agent_error', 'ZCode CLI does not support session fork')
  }

  async closeSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session) {
      this.abortRuns(session)
      session.activeTurn = null
      session.activeMapper = null
      this.sessions.delete(sessionId)
      await this.teardownSessionResources(session)
    }
    this.targets.delete(sessionId)
  }

  async deleteSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session) session.deleted = true
    await this.closeSession(sessionId)
    await this.sessionStore.delete(sessionId)
  }

  async listSessions(): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    return { sessions: [], nextCursor: null }
  }

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    const session = this.sessions.get(sessionId)
    const startMode = target.startMode()
    if (session && startMode && isZCodeMode(startMode)) {
      session.mode = startMode
    }
  }

  unregister(sessionId: string, target?: SessionTarget): void {
    if (!target || this.targets.get(sessionId) === target) {
      this.targets.delete(sessionId)
    }
  }

  reopen(): void {}

  rootOf(id: string): string {
    return id
  }

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    this.assertOpen()
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new AgentRequestError('agent_error', `Unknown ZCode session: ${sessionId}`)
    }
    if (session.activeTurn) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }

    const abort = new AbortController()
    session.activeTurn = abort
    const ABORTED = Symbol('aborted')
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      if (abort.signal.aborted) {
        resolve(ABORTED)
        return
      }
      abort.signal.addEventListener('abort', () => resolve(ABORTED), { once: true })
    })
    const raceAbort = async <T>(work: Promise<T>): Promise<T | typeof ABORTED> => {
      // Avoid unhandled rejections if cancellation settles before prep work fails.
      work.catch(() => {})
      return Promise.race([work, aborted])
    }
    let materialized: Awaited<ReturnType<typeof materializePrompt>> | null = null
    let observedRemoteSessionId: string | null = null

    try {
      const matPromise = materializePrompt(prompt)
      const matResult = await raceAbort(matPromise)
      if (matResult === ABORTED || abort.signal.aborted) {
        void matPromise.then(
          (m) => m.cleanup(),
          () => {},
        )
        this.assertOpen()
        return { stopReason: 'cancelled', tokens: null, models: [] }
      }
      materialized = matResult
      if (!materialized.text) {
        return { stopReason: 'end_turn', tokens: null, models: [] }
      }

      const secretResult = await raceAbort(
        ensureZCodeIsolatedSecret({
          env: this.context.env,
          home: this.home,
          platform: this.platform,
        }),
      )
      if (secretResult === ABORTED || abort.signal.aborted) {
        this.assertOpen()
        return { stopReason: 'cancelled', tokens: null, models: [] }
      }

      const programResult = await raceAbort(this.resolveProgram())
      if (programResult === ABORTED || abort.signal.aborted) {
        this.assertOpen()
        return { stopReason: 'cancelled', tokens: null, models: [] }
      }
      this.assertOpen()
      if (abort.signal.aborted) {
        return { stopReason: 'cancelled', tokens: null, models: [] }
      }

      const { command, baseArgs } = programResult
      const env = this.launchEnv(session)
      // Without a PreToolUse permission hook (e.g. legacy CLI < 0.16.9), fail closed by clamping
      // auto-allowing modes to `build` when workflow `allowed_paths` is active.
      const effectiveMode: ZCodeMode =
        session.stepAllowedPaths.length > 0 &&
        !session.permissionHook &&
        (session.mode === 'yolo' || session.mode === 'guarded' || session.mode === 'edit')
          ? 'build'
          : session.mode
      const args = [
        ...baseArgs,
        '--prompt',
        materialized.text,
        '--cwd',
        session.cwd,
        '--mode',
        effectiveMode,
        '--output-format',
        'stream-json',
        '--no-color',
      ]
      if (session.remoteSessionId) {
        args.push('--resume', session.remoteSessionId)
      }
      for (const file of materialized.attachFiles) {
        args.push('--attach', file)
      }

      const mapper = new ZCodeTurnMapper()
      session.activeMapper = mapper
      const target = this.targets.get(sessionId)
      let stdoutBuffer = ''
      let nonJsonStdout = ''
      let stderr = ''

      const recordRemoteSessionId = (candidate: string | null | undefined): void => {
        const remoteId = candidate?.trim()
        if (!remoteId) return
        observedRemoteSessionId = remoteId
        session.remoteSessionId = remoteId
        if (this.shouldPersistRemoteSessionId(session, remoteId)) {
          this.sessionStore.remember(session.id, remoteId)
        }
      }

      const processLine = (rawLine: string): void => {
        const line = rawLine.trim()
        if (!line) return
        let parsed: unknown
        try {
          parsed = JSON.parse(line)
        } catch {
          nonJsonStdout += `${line}\n`
          return
        }
        this.context.hooks.traffic('in', parsed)
        if (!target) {
          if (typeof parsed === 'object' && parsed !== null) {
            const obj = parsed as Record<string, unknown>
            if (obj.type === 'result' && typeof obj.sessionId === 'string') {
              recordRemoteSessionId(obj.sessionId)
            }
          }
          return
        }
        const out = mapper.mapLine(parsed, target.context())
        if (out) target.apply(out)
        if (mapper.summary?.sessionId) {
          recordRemoteSessionId(mapper.summary.sessionId)
        }
      }

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        // Separate child teardown from user cancellation so stream-processing errors reject
        // instead of being misclassified as `{ stopReason: 'cancelled' }`.
        const childAbort = new AbortController()
        const childSignal = AbortSignal.any([abort.signal, childAbort.signal])
        let settled = false
        let childClosed = false

        const child = this.context.spawn({
          command,
          args,
          cwd: session.cwd,
          env,
          signal: childSignal,
        })

        const terminateChild = (): void => {
          childAbort.abort()
          if (
            !childClosed &&
            typeof child.kill === 'function' &&
            child.pid === undefined &&
            child.exitCode == null &&
            child.signalCode == null &&
            !child.killed
          ) {
            try {
              child.kill()
            } catch {
              // Process already exited or failed to start.
            }
          }
        }

        const resolveOnce = (code: number | null): void => {
          if (settled) return
          settled = true
          resolve(code)
        }

        const failOnce = (error: unknown, terminate = false): void => {
          if (settled) return
          settled = true
          if (terminate && !childClosed) terminateChild()
          reject(error)
        }

        const safeProcessLine = (line: string): boolean => {
          try {
            processLine(line)
            return true
          } catch (error) {
            failOnce(error, true)
            return false
          }
        }

        const drainStdoutLines = (): boolean => {
          let nl = stdoutBuffer.indexOf('\n')
          while (nl >= 0) {
            const line = stdoutBuffer.slice(0, nl)
            stdoutBuffer = stdoutBuffer.slice(nl + 1)
            if (!safeProcessLine(line)) return false
            nl = stdoutBuffer.indexOf('\n')
          }
          return true
        }

        child.stdin?.end()
        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (settled) return
          stdoutBuffer += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk)
          drainStdoutLines()
        })
        child.stdout?.once('end', () => {
          if (settled) return
          stdoutBuffer += stdoutDecoder.end()
          drainStdoutLines()
        })
        child.stderr?.on('data', (chunk: Buffer | string) => {
          if (settled) return
          stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk)
        })
        child.stderr?.once('end', () => {
          if (settled) return
          stderr += stderrDecoder.end()
        })
        child.once('error', (error) => {
          failOnce(new AgentRequestError('agent_error', formatZCodeError(error.message)))
        })
        child.once('close', (code) => {
          childClosed = true
          if (settled) return
          stdoutBuffer += stdoutDecoder.end()
          stderr += stderrDecoder.end()
          if (!drainStdoutLines()) return
          if (stdoutBuffer.trim().length > 0) {
            const trailing = stdoutBuffer
            stdoutBuffer = ''
            if (!safeProcessLine(trailing)) return
          }
          resolveOnce(code)
        })
      })

      if (target) {
        const finalized = mapper.finalize(target.context())
        if (finalized) target.apply(finalized)
      }

      if (abort.signal.aborted) {
        return { stopReason: 'cancelled', tokens: mapper.finalTokens, models: [] }
      }

      const failureText =
        mapper.error ??
        (exitCode !== 0
          ? stderr.trim() ||
            nonJsonStdout.trim() ||
            `zcode exited with code ${exitCode ?? 'unknown'}`
          : null)
      if (failureText) {
        const sanitized = redactSessionSecrets(failureText, session)
        // A refusal of the model API's key says nothing of the user's own ZCode sign-in.
        if (session.provider) throw providerFailure(sanitized, session.provider)
        if (isZCodeAuthError(sanitized)) {
          this.context.hooks.authState?.('unauthenticated')
          throw new AgentRequestError('auth_required', formatZCodeError(sanitized))
        }
        throw new AgentRequestError('agent_error', formatZCodeError(sanitized))
      }

      const tokens = mapper.finalTokens
      const modelId = mapper.currentModelId
      return {
        stopReason: mapper.finalStopReason,
        tokens,
        models: tokens && modelId ? [{ model: modelId, tokens }] : [],
      }
    } catch (error) {
      if (abort.signal.aborted && !this._isClosed) {
        return { stopReason: 'cancelled', tokens: null, models: [] }
      }
      throw error
    } finally {
      if (session.activeTurn === abort) {
        session.activeTurn = null
        session.activeMapper = null
      }
      if (
        observedRemoteSessionId &&
        this.shouldPersistRemoteSessionId(session, observedRemoteSessionId)
      ) {
        await this.persistRemoteSessionId(session.id, observedRemoteSessionId)
      }
      await materialized?.cleanup()
    }
  }

  async collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    this.assertOpen()
    const session = this.sessions.get(sessionId)
    if (!session) return []
    const blocks: readonly PromptBlock[] =
      typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt
    const abort = new AbortController()
    session.collects.add(abort)
    let materialized: Awaited<ReturnType<typeof materializePrompt>> | null = null
    try {
      materialized = await materializePrompt(blocks)
      if (!materialized.text) return []
      const { command, baseArgs } = await this.resolveProgram()
      this.assertOpen()
      if (abort.signal.aborted) return []
      const env = this.launchEnv(session)
      const args = [
        ...baseArgs,
        '--prompt',
        materialized.text,
        '--cwd',
        session.cwd,
        '--mode',
        'plan',
        '--json',
        '--no-color',
      ]
      if (session.remoteSessionId) args.push('--resume', session.remoteSessionId)
      for (const file of materialized.attachFiles) {
        args.push('--attach', file)
      }
      let stdout = ''
      let stderr = ''
      await new Promise<void>((resolve, reject) => {
        const stdoutDecoder = new StringDecoder('utf8')
        const stderrDecoder = new StringDecoder('utf8')
        const childAbort = new AbortController()
        let settled = false
        let childClosed = false

        const child = this.context.spawn({
          command,
          args,
          cwd: session.cwd,
          env,
          signal: AbortSignal.any([abort.signal, childAbort.signal]),
        })

        const resolveOnce = (): void => {
          if (settled) return
          settled = true
          resolve()
        }

        const failOnce = (error: unknown, terminate = false): void => {
          if (settled) return
          settled = true
          if (terminate && !childClosed) {
            childAbort.abort()
            if (
              !childClosed &&
              typeof child.kill === 'function' &&
              child.pid === undefined &&
              child.exitCode == null &&
              child.signalCode == null &&
              !child.killed
            ) {
              try {
                child.kill()
              } catch {
                // Process already exited or failed to start.
              }
            }
          }
          reject(error)
        }

        child.stdin?.end()
        child.stdout?.on('data', (chunk: Buffer | string) => {
          if (settled) return
          stdout += typeof chunk === 'string' ? chunk : stdoutDecoder.write(chunk)
          try {
            options?.onActivity?.()
          } catch (error) {
            failOnce(error, true)
          }
        })
        child.stdout?.once('end', () => {
          if (settled) return
          stdout += stdoutDecoder.end()
        })
        child.stderr?.on('data', (chunk: Buffer | string) => {
          if (settled) return
          stderr += typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk)
        })
        child.stderr?.once('end', () => {
          if (settled) return
          stderr += stderrDecoder.end()
        })
        child.once('error', (error) => {
          failOnce(new AgentRequestError('agent_error', formatZCodeError(error.message)))
        })
        child.once('close', (code) => {
          childClosed = true
          if (settled) return
          stdout += stdoutDecoder.end()
          stderr += stderrDecoder.end()
          // What a stopped child printed last says nothing of the sign-in or the model API.
          if (code === 0 || abort.signal.aborted) {
            resolveOnce()
            return
          }
          const detail = redactSessionSecrets(
            stderr.trim() || stdout.trim() || `zcode exited with code ${code ?? 'unknown'}`,
            session,
          )
          if (session.provider) {
            failOnce(providerFailure(detail, session.provider))
            return
          }
          if (isZCodeAuthError(detail)) {
            this.context.hooks.authState?.('unauthenticated')
            failOnce(new AgentRequestError('auth_required', formatZCodeError(detail)))
            return
          }
          failOnce(new AgentRequestError('agent_error', formatZCodeError(detail)))
        })
      })
      // The session may be gone, or open again as another one, whose mapping this must not write.
      this.assertOpen()
      if (abort.signal.aborted || this.sessions.get(sessionId) !== session) return []
      let parsed: { response?: unknown; sessionId?: unknown }
      try {
        parsed = JSON.parse(stdout.trim()) as { response?: unknown; sessionId?: unknown }
      } catch {
        return stdout.trim() ? [stdout.trim()] : []
      }
      if (typeof parsed.sessionId === 'string') {
        const remoteId = parsed.sessionId.trim()
        if (remoteId) {
          session.remoteSessionId = remoteId
          if (this.shouldPersistRemoteSessionId(session, remoteId)) {
            await this.persistRemoteSessionId(session.id, remoteId)
          }
        }
      }
      return typeof parsed.response === 'string' && parsed.response.trim()
        ? [parsed.response.trim()]
        : []
    } catch (error) {
      if (abort.signal.aborted && !this._isClosed) return []
      throw error
    } finally {
      session.collects.delete(abort)
      await materialized?.cleanup()
    }
  }

  async steer(): Promise<'injected' | 'promptRequired'> {
    return 'promptRequired'
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session) this.abortRuns(session)
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    this.assertOpen()
    if (!isZCodeMode(modeId)) {
      throw new AgentRequestError('agent_error', `Unsupported ZCode mode: ${modeId}`)
    }
    const session = this.sessions.get(sessionId)
    if (session) session.mode = modeId
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    this.assertOpen()
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new AgentRequestError('agent_error', `Unknown ZCode session: ${sessionId}`)
    }
    if (optionId === 'mode') {
      if (typeof value !== 'string' || !isZCodeMode(value)) {
        throw new AgentRequestError('agent_error', `Unsupported ZCode mode: ${String(value)}`)
      }
      session.mode = value
      return this.buildConfig(session.mode, session)
    }
    if (optionId === 'model') {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new AgentRequestError('agent_error', `Unsupported ZCode model: ${String(value)}`)
      }
      const nextModel = value.trim()
      if (session.provider) {
        if (session.remoteSessionId && nextModel !== session.provider.model) {
          throw new AgentRequestError('agent_error', t('zcode.provider.modelFixed'))
        }
        // ZCode reads its file as a turn starts, so the model of the next turn is what the file names.
        const { payload, run } = session.provider
        await run.write(ZCODE_PROVIDER_FILE, renderZCodeProviderFile(payload, nextModel))
        session.provider.model = nextModel
      } else {
        await this.syncNativeModel(session, nextModel)
      }
    }
    return this.buildConfig(session.mode, session)
  }

  async removeHidden(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (session) session.deleted = true
    await this.closeSession(sessionId)
    await this.sessionStore.delete(sessionId)
  }

  private shouldPersistRemoteSessionId(session: SessionState, remoteId: string): boolean {
    if (session.hidden || session.deleted) return false
    if (!session.id.startsWith('zcode-') && remoteId === session.id) {
      return this.sessionStore.has(session.id)
    }
    return true
  }

  private async persistRemoteSessionId(sessionId: string, remoteSessionId: string): Promise<void> {
    try {
      await this.sessionStore.set(sessionId, remoteSessionId)
    } catch (error) {
      this.context.hooks.log(
        'warn',
        `Could not persist ZCode session mapping for ${sessionId}: ${(error as Error).message}`,
      )
    }
  }

  private assertOpen(): void {
    if (this._isClosed) {
      throw new AgentRequestError('closed', 'ZCode connection is closed')
    }
  }
}
