// 各智能体的纯静态模型服务商适配器：
// 1) 会话直连启动参数（直接连接上游或本机反代地址，按 authKind 与 headers 原样鉴权，无内置网关）；
// 2) “同时写入终端配置”直写与精准清理（写入前强制通过 SealedConfigBackups 加密备份）；
// 3) 只读扫描既有配置文件中的第三方服务商或本机反代（绝不因环回地址丢弃令牌）。

import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser'
import {
  parse as parseToml,
  patch as patchToml,
  stringify as stringifyToml,
} from '@decimalturn/toml-patch'
import type {
  AgentProviderBinding,
  DiscoveredConfigProvider,
  ProviderRoute,
  RouteModel,
} from '@shared/agent-providers'
import {
  checkHarnessProviderCompatibility,
  CONTEXT_WINDOW_PRESETS,
  providerModelEffortLevels,
  resolveProviderRoute,
} from '@shared/agent-providers'
import { piClaudeTraits, piThinkingLevels } from '@shared/pi-levels'
import type { Platform } from '@shared/platform'
import {
  isLoopbackUrl,
  normalizeProtocolEndpointUrl,
  splitGeminiEndpoint,
  type ModelProvider,
  type ModelReasoningLevel,
  type ProviderAuthKind,
  type ProviderModel,
  type ProviderProtocol,
} from '@shared/providers'
import type { AgentId, HarnessId } from '@shared/thread'
import { claudeProviderAutoCompactWindow } from '../claude/compact-window'
import { hasCustomClaudeBaseUrl, mergeClaudeSettings } from '../claude/reports'
import {
  CODEX_CLI_ORIGINATOR,
  CODEX_ORIGINATOR_ENV,
  isOfficialOpenAIEndpoint,
  resolveCodexHome,
} from '../codex/originator'
import { isKettuCatalog, setCatalog, type CodexWindow } from '../codex/model-catalog'
import type { SealedConfigBackups } from '../config-backup'
import { getEnv, type Env } from '../find-command'
import { openCodeUserConfigFiles } from '../opencode/config-fingerprint'
import { piAgentDir } from '../pi/session-files'
import { isObject, readSettings } from '../settings-file'
import {
  formatAnthropicCustomHeaders,
  hostLabelOf,
  managedProviderKey,
  matchPresetByEndpoint,
  matchExistingProvider,
  parseAnthropicCustomHeaders,
  redactKeyLast4,
  sanitizeCustomHeaders,
  validateBaseUrl,
  validateModelId,
  validateSecretToken,
} from './backup'
import { buildAcpProviderLaunch, type ProviderUserContext } from './acp-launch'
import type { ProviderDaemon } from './hermes-gateway'
import { importedClaudeWindow } from './model-facts'
import { PRIVATE_DIR_TOKEN, type PrivateRunCheck, type PrivateRunMirror } from './private-run'
import type { ClineApiProvider, ClineModelApi } from '../cline/protocol'
import { zcodeApiType, type ZCodeProviderPayload } from '../zcode/provider-file'
import { appendUrlPath, KEYLESS, withVersion } from './acp-launch-common'
import {
  PROVIDER_EXTENSION_FILE,
  PROVIDER_EXTENSION_SOURCE,
  PROVIDER_EXTENSION_VARIABLE,
} from './provider-extension'
import type { ProviderPresetHint } from './port'

/** Claude Code 用于自定义模型服务商的环境变量列表。 */
export const CLAUDE_PROVIDER_ENV_KEYS = [
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
] as const

/** Pi 扩展读取单会话模型服务商注册信息的环境变量（扩展加载后立即删除）。 */
export const PI_PROVIDERS_ENV = 'KETTU_MODEL_PROVIDERS'

export interface SessionProviderLaunchInput {
  harnessId: HarnessId
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
  /** 本次会话实际使用的模型 ID（在菜单切模型时覆盖 binding.mainModel）。 */
  model: string
  /** 上游或本机反代的真实协议端点地址。 */
  baseUrl: string
  /** 解密后的真实 API Key / 本机反代令牌；免鉴权服务为 null。 */
  apiKey: string | null
  /** Where the agent's own folders are, for a harness that is given a mirror of one. */
  user?: ProviderUserContext
  /** What the user wrote for this provider in Pi's own `models.json`. */
  piUserCompat?: PiUserCompat
}

export type PiThinkingLevelKey = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type PiThinkingLevelMap = Partial<Record<PiThinkingLevelKey, string | null>>

export interface PiRegisteredProviderPayload {
  providerKey: string
  name: string
  baseUrl: string
  apiKey: string
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses'
  /** The specific model ID selected for this session (rather than always defaulting to models[0]). */
  model: string
  headers?: Record<string, string>
  models: {
    id: string
    name: string
    reasoning: boolean
    thinkingLevelMap?: PiThinkingLevelMap
    input: ('text' | 'image')[]
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number }
    contextWindow: number
    maxTokens: number
    compat?: Record<string, unknown>
  }[]
}

export interface DshProviderLaunchModel {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  input?: ('text' | 'image')[]
  reasoningEfforts?: readonly string[]
}

/** DeepSeek Harness (`dsh --profile sdk`) 单会话静态模型服务商直连配置。 */
export interface DshProviderLaunchPayload {
  providerKey: string
  displayName: string
  api: 'anthropic-messages' | 'openai-completions' | 'openai-responses'
  baseUrl: string
  model: string
  authKind: ProviderAuthKind
  /** 仅通过子进程环境变量传入 dsh，绝不写入临时 `--patch` 文件或用户配置文件。 */
  apiKey: string | null
  headers?: Record<string, string>
  models: DshProviderLaunchModel[]
}

/** Per-process token lease held by a converted session against the local protocol bridge. */
export interface SessionBridgeLease {
  readonly token: string
  readonly upstreamProtocol: ProviderProtocol
  /** Bridge origin baked into the session launch configuration when the lease was issued. */
  readonly launchOrigin?: string
  /** Live loopback origin of the local protocol bridge; updates if an unavoidable port fallback happens. */
  readonly origin?: string
  /** Live protocol-formatted base URL on the local bridge; updates alongside `origin`. */
  readonly baseUrl?: string
  /** Subscribes to unavoidable bridge origin changes while this lease remains active. */
  onOriginChange?: (listener: (nextOrigin: string, previousOrigin: string) => void) => () => void
  release(): void
}

/** 启动或打开 Kettu 托管会话时应用到智能体适配器的覆盖配置。 */
export interface SessionProviderLaunchSpec {
  /** 合并到智能体进程环境的变量。 */
  env: Record<string, string>
  /** 启动独立会话服务商进程时追加的命令行参数（如 Gemini CLI 的 `--model`）。 */
  args?: string[]
  /** Arguments that go before the harness's own launch arguments, ahead of its subcommand. */
  argsBefore?: string[]
  /**
   * Files the process reads, by path relative to a folder of its own that only the user can read
   * and Kettu removes when it ends; `PRIVATE_DIR_TOKEN` in `env` and `args` stands for that folder.
   */
  files?: Record<string, string>
  /** Mirrors of the user's own harness folders in that folder, with the files the launch overlays. */
  mirrors?: PrivateRunMirror[]
  /** Files of the user's that the start is refused over, since they would send the session elsewhere. */
  checks?: PrivateRunCheck[]
  /** The model to select over ACP once a session opens, for a harness whose launch cannot name it. */
  acpModel?: string
  /** A process the harness starts on its own and leaves running, which the session stops as it ends. */
  daemon?: ProviderDaemon
  /** Claude Code `--settings` 标志级环境变量覆盖（优先级高于用户 settings.json）。 */
  claudeFlagEnv?: Record<string, string>
  /** Codex `thread/start` / `thread/resume` 的 `config` 覆盖与 provider 标识。 */
  codexThreadConfig?: {
    modelProvider: string
    model: string
    config: Record<string, unknown>
    /** The model's context window, which `config` alone cannot give every model. */
    window?: CodexWindow
  }
  /** OpenCode 对应的 provider 键、目标模型引用与配置段（供 OPENCODE_CONFIG_CONTENT 注入）。 */
  opencodeProviderEntry?: {
    providerKey: string
    modelRef: { providerID: string; id: string }
    config: Record<string, unknown>
  }
  /** Pi 扩展注册单个模型服务商的负载（通过进程环境变量传入并在加载后销毁）。 */
  piProvider?: PiRegisteredProviderPayload
  /** DeepSeek Harness 会话级临时 `--patch` 服务商直连负载（零侵入，不改写用户原 `cordis.patch.yml`）。 */
  dshProvider?: DshProviderLaunchPayload
  /** The model API a ZCode session runs on, which its connection writes to a private file. */
  zcodeProvider?: ZCodeProviderPayload
  /** The model API a Cline session runs on, which stays in the memory of the process that runs its SDK. */
  clineProvider?: ClineModelApi
  /** Tunable reasoning effort levels for the chosen provider model on this harness (`[]` when explicitly disabled). */
  effortLevels?: readonly string[]
  /** Present only when this launch routes through Kettu's local protocol conversion sidecar. */
  bridgeLease?: SessionBridgeLease
}

export interface TerminalConfigContext {
  agentId: AgentId
  harnessId: HarnessId
  env: Env
  platform: Platform
  home?: string
  /** 多实例智能体（如自定义 Claude Code / Codex）的独立配置目录。 */
  configDir?: string | null
}

export interface TerminalWriteParams extends TerminalConfigContext {
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
  /** 服务商对应协议的真实上游或本机反代地址。 */
  baseUrl: string
  /** 服务商解密后的真实 API Key / 本机反代令牌；免鉴权本地服务为 null。 */
  token: string | null
  /** 写入前用于自动加密备份原文件的备份管理器。 */
  backups: SealedConfigBackups
  /** Writes the catalog Codex needs for the model's window; null without one. */
  codexCatalog?: (model: string, window: CodexWindow | null) => Promise<string | null>
}

export interface TerminalClearParams extends TerminalConfigContext {
  providerId: string
  /** 清理前用于自动加密备份原文件的备份管理器。 */
  backups: SealedConfigBackups
}

export interface DiscoverContext extends TerminalConfigContext {
  presets: readonly ProviderPresetHint[]
  existingProviders: readonly ModelProvider[]
  /** Reads a provider's key, to tell those sharing an address apart. */
  readProviderKey?: (providerId: string) => Promise<string | null>
  /** The providers the agent already uses. */
  boundProviderIds?: readonly string[]
}

export interface DiscoveredSecret {
  discovered: DiscoveredConfigProvider
  /** 从配置文件现读的原始密钥/令牌，仅在 Host 导入加密库时使用，绝不下发前端。 */
  key: string | null
}

function pathMod(platform: Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix
}

function resolveHome(env: Env, platform: Platform, home?: string): string {
  return (
    home ??
    getEnv(env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform)?.trim() ??
    os.homedir()
  )
}

/** 解析各智能体对应的终端配置文件路径。 */
export function terminalConfigPath(ctx: TerminalConfigContext): string | null {
  const p = pathMod(ctx.platform)
  const home = resolveHome(ctx.env, ctx.platform, ctx.home)
  switch (ctx.harnessId) {
    case 'claude-code': {
      const dir =
        ctx.configDir?.trim() ||
        getEnv(ctx.env, 'CLAUDE_CONFIG_DIR', ctx.platform)?.trim() ||
        p.join(home, '.claude')
      return p.join(p.resolve(home, dir), 'settings.json')
    }
    case 'codex': {
      const dir = ctx.configDir?.trim()
        ? p.resolve(home, ctx.configDir.trim())
        : resolveCodexHome(ctx.env, ctx.platform, home)
      return p.join(dir, 'config.toml')
    }
    case 'opencode': {
      const files = openCodeUserConfigFiles(
        (name) => getEnv(ctx.env, name, ctx.platform),
        home,
        ctx.platform,
      )
      // 优先使用主配置目录下的 opencode.json / opencode.jsonc，跳过末尾的 auth.json。
      return files.find((file) => !file.endsWith('auth.json')) ?? null
    }
    case 'pi': {
      const dir = piAgentDir(ctx.env, home, ctx.platform, ctx.configDir ?? null)
      return p.join(dir, 'models.json')
    }
    default:
      return null
  }
}

/**
 * The window set for this provider in Settings. Settings offers only the presets, so any other
 * size came with an imported configuration, where it was written for the model beside it.
 */
function bindingWindow(binding: AgentProviderBinding, modelId: string): number | null {
  const size = binding.contextWindow
  if (typeof size !== 'number' || size <= 0) return null
  return CONTEXT_WINDOW_PRESETS.includes(size) ||
    !binding.mainModel ||
    binding.mainModel === modelId
    ? size
    : null
}

/** 解析生效的上下文窗口（绑定显式覆盖优先，其次取模型元数据）。 */
export function resolveBindingContextWindow(
  provider: ModelProvider,
  binding: AgentProviderBinding,
  modelId: string,
): number | null {
  const set = bindingWindow(binding, modelId)
  if (set !== null) return set
  const found = provider.models.find((m) => m.id === modelId)
  if (typeof found?.contextWindow === 'number' && found.contextWindow > 0) {
    return found.contextWindow
  }
  return null
}

/** `resolveBindingContextWindow` for Codex, with whether anyone but public data says so. */
export function codexWindow(
  provider: ModelProvider,
  binding: AgentProviderBinding,
  modelId: string,
): CodexWindow | null {
  const tokens = resolveBindingContextWindow(provider, binding, modelId)
  if (tokens === null) return null
  const chosen = bindingWindow(binding, modelId) !== null
  const filled = provider.models.find((model) => model.id === modelId)?.contextFilled === true
  return { tokens, guessed: !chosen && filled }
}

function piApiForProtocol(
  protocol: ProviderProtocol,
): 'anthropic-messages' | 'openai-completions' | 'openai-responses' {
  if (protocol === 'anthropic') return 'anthropic-messages'
  if (protocol === 'responses') return 'openai-responses'
  return 'openai-completions'
}

function openCodeNpmForProtocol(protocol: ProviderProtocol): string {
  if (protocol === 'anthropic') return '@ai-sdk/anthropic'
  if (protocol === 'responses') return '@ai-sdk/openai'
  return '@ai-sdk/openai-compatible'
}

// `@ai-sdk/anthropic` appends `/messages` directly to `baseURL` (its default is
// `https://api.anthropic.com/v1`), while Kettu stores Anthropic endpoints without `/v1`
// for `@anthropic-ai/sdk` consumers (Claude Code, Pi, DeepSeek Harness). Append `/v1`
// unless the path already ends with a version segment so gateways receive `/v1/messages`.
function normalizeOpenCodeBaseUrl(baseUrl: string, protocol: ProviderProtocol): string {
  const normalized = normalizeProtocolEndpointUrl(baseUrl, protocol)
  if (protocol !== 'anthropic') return normalized
  const parsed = new URL(normalized)
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  if (/\/v\d+(?:(?:alpha|beta)\d*)?$/i.test(cleanPath)) return normalized
  parsed.pathname = `${cleanPath}/v1`
  return parsed.toString()
}

const OPENCODE_ANTHROPIC_THINKING_BUDGETS: Readonly<Record<string, number>> = {
  minimal: 2_000,
  low: 4_000,
  medium: 8_000,
  high: 16_000,
  xhigh: 24_000,
  max: 31_999,
}

function buildOpenCodeModelVariants(
  levels: readonly string[],
  protocol: ProviderProtocol,
): Record<string, Record<string, unknown>> | undefined {
  if (levels.length === 0) return undefined
  const variants: Record<string, Record<string, unknown>> = {}
  for (const level of levels) {
    if (protocol === 'anthropic') {
      variants[level] =
        level === 'none'
          ? { thinking: { type: 'disabled' } }
          : {
              thinking: {
                type: 'enabled',
                budgetTokens: OPENCODE_ANTHROPIC_THINKING_BUDGETS[level] ?? 16_000,
              },
            }
    } else {
      variants[level] = { reasoningEffort: level }
    }
  }
  return variants
}

const PI_THINKING_MAP_KEYS: readonly PiThinkingLevelKey[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

// Pi enables off..high by default when omitted and keeps xhigh/max opt-in unless mapped to a
// string; setting a level to null hides it from Pi's available thinking levels.
function buildPiThinkingLevelMap(levels: readonly string[]): PiThinkingLevelMap | undefined {
  const allowed = new Set(levels)
  const map: PiThinkingLevelMap = {}
  for (const key of PI_THINKING_MAP_KEYS) {
    if (key === 'xhigh' || key === 'max') {
      if (allowed.has(key)) map[key] = key
    } else if (!allowed.has(key)) {
      map[key] = null
    }
  }
  return Object.keys(map).length > 0 ? map : undefined
}

const PI_DEFAULT_CONTEXT_WINDOW = 128_000
const PI_MAX_TOKENS_CAP = 32_000
const PI_FALLBACK_MIN_MAX_TOKENS = 4_096

function positiveSafeInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function resolvePiMaxTokens(
  contextWindow: number,
  maxOutputTokens: number | null | undefined,
): number {
  const declared = positiveSafeInt(maxOutputTokens)
  if (declared !== null) {
    return Math.min(PI_MAX_TOKENS_CAP, contextWindow, declared)
  }
  return Math.min(
    PI_MAX_TOKENS_CAP,
    contextWindow,
    Math.max(PI_FALLBACK_MIN_MAX_TOKENS, Math.floor(contextWindow / 4)),
  )
}

/** The `compat` fields a user added to a managed provider in Pi's `models.json`. */
export interface PiUserCompat {
  provider: Record<string, unknown>
  models: ReadonlyMap<string, Record<string, unknown>>
}

function piUserCompatOf(entry: unknown): PiUserCompat {
  const provider = isObject(entry) ? entry : {}
  const models = new Map<string, Record<string, unknown>>()
  for (const model of Array.isArray(provider.models) ? (provider.models as unknown[]) : []) {
    if (!isObject(model) || typeof model.id !== 'string' || !isObject(model.compat)) continue
    // Fields as Kettu writes them are its own from an earlier write, not the user's.
    const written: Record<string, unknown> = { ...piClaudeTraits(model.id)?.compat }
    const own = Object.entries(model.compat).filter(([key, value]) => written[key] !== value)
    if (own.length > 0) models.set(model.id, Object.fromEntries(own))
  }
  return { provider: isObject(provider.compat) ? provider.compat : {}, models }
}

/** Reads the user's own `compat` for a managed provider; none when the file cannot be read. */
export async function readPiUserCompat(
  ctx: TerminalConfigContext,
  providerId: string,
): Promise<PiUserCompat | undefined> {
  const file = terminalConfigPath(ctx)
  if (ctx.harnessId !== 'pi' || !file) return undefined
  try {
    const { providers } = parseJsoncObject(file, await readTextOrEmpty(file))
    return piUserCompatOf(isObject(providers) ? providers[managedProviderKey(providerId)] : null)
  } catch {
    // Pi reports a broken file itself.
    return undefined
  }
}

function buildPiModelEntry(
  m: Pick<ProviderModel, 'id' | 'name' | 'maxOutputTokens' | 'reasoning' | 'reasoningLevels'> & {
    contextWindow?: number | null
  },
  selectedModel: string,
  contextWindow: number | null,
  protocol: ProviderProtocol,
  userCompat?: PiUserCompat,
): PiRegisteredProviderPayload['models'][number] {
  const ctx =
    (m.id === selectedModel ? positiveSafeInt(contextWindow) : null) ??
    positiveSafeInt(m.contextWindow) ??
    PI_DEFAULT_CONTEXT_WINDOW
  const hasExplicitLevels = Boolean(m.reasoningLevels && m.reasoningLevels.length > 0)
  const piLevels =
    m.reasoning !== false && hasExplicitLevels ? providerModelEffortLevels('pi', m) : []
  const claude = protocol === 'anthropic' ? piClaudeTraits(m.id) : null
  const thinkingLevelMap =
    piLevels.length > 0
      ? buildPiThinkingLevelMap(piLevels)
      : m.reasoning !== false
        ? claude?.thinkingLevelMap
        : undefined
  const compat = { ...claude?.compat, ...userCompat?.provider, ...userCompat?.models.get(m.id) }
  return {
    id: m.id,
    name: m.name ?? m.id,
    reasoning: m.reasoning !== false,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: ['text', 'image'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: ctx,
    maxTokens: resolvePiMaxTokens(ctx, m.maxOutputTokens),
    ...(Object.keys(compat).length > 0 ? { compat } : {}),
  }
}

function findHeaderInsensitive(
  headers: Readonly<Record<string, string>>,
  target: string,
): string | null {
  const lower = target.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v
  }
  return null
}

/** 构造 OpenCode 的单个 provider 配置对象，供进程级 `OPENCODE_CONFIG_CONTENT` 与终端写入复用。 */
export function buildOpenCodeProviderEntry(params: {
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
  baseUrl: string
  apiKey: string | null
  model?: string
}): {
  providerKey: string
  modelRef: { providerID: string; id: string }
  config: Record<string, unknown>
} {
  const baseUrl = normalizeOpenCodeBaseUrl(
    validateBaseUrl(params.baseUrl, params.protocol),
    params.protocol,
  )
  const fallbackModel =
    params.provider.models.find((m) => m.enabled)?.id ?? params.provider.models[0]?.id ?? ''
  const model = validateModelId(params.model || params.binding.mainModel || fallbackModel)
  const token = params.apiKey ? validateSecretToken(params.apiKey) : null
  const contextWindow = resolveBindingContextWindow(params.provider, params.binding, model)
  const providerKey = managedProviderKey(params.provider.id)
  const customHeaders = sanitizeCustomHeaders(params.provider.headers)

  const modelsRecord: Record<string, unknown> = {}
  const listed =
    params.provider.models.length > 0
      ? params.provider.models
      : [{ id: model, name: model, contextWindow: contextWindow ?? undefined }]
  for (const m of listed) {
    const limit =
      m.id === model && contextWindow
        ? { context: contextWindow }
        : m.contextWindow
          ? { context: m.contextWindow }
          : undefined
    const levels = providerModelEffortLevels('opencode', m)
    const variants = buildOpenCodeModelVariants(levels, params.protocol)
    modelsRecord[m.id] = {
      name: m.name ?? m.id,
      ...(limit ? { limit } : {}),
      ...(variants ? { reasoning: true, variants } : {}),
    }
  }
  if (!modelsRecord[model]) {
    modelsRecord[model] = {
      name: model,
      ...(contextWindow ? { limit: { context: contextWindow } } : {}),
    }
  }

  const headers: Record<string, string> = { ...customHeaders }
  const options: Record<string, unknown> = { baseURL: baseUrl }
  if (token && params.provider.authKind !== 'none') {
    options.apiKey = token
    // `@ai-sdk/anthropic` 默认仅发 `x-api-key`，对要求 Bearer 鉴权的兼容端点补充 Authorization 头。
    if (params.protocol === 'anthropic' && params.provider.authKind === 'bearer') {
      if (!findHeaderInsensitive(headers, 'authorization')) {
        headers.Authorization = `Bearer ${token}`
      }
    }
    // `@ai-sdk/openai*` 默认发 `Authorization: Bearer`，对要求 `x-api-key` 的端点补充该请求头。
    if (params.protocol !== 'anthropic' && params.provider.authKind === 'x-api-key') {
      if (!findHeaderInsensitive(headers, 'x-api-key')) {
        headers['x-api-key'] = token
      }
    }
  }
  if (Object.keys(headers).length > 0) {
    options.headers = headers
  }

  const config: Record<string, unknown> = {
    npm: openCodeNpmForProtocol(params.protocol),
    name: params.provider.name,
    options,
    models: modelsRecord,
  }
  return {
    providerKey,
    modelRef: { providerID: providerKey, id: model },
    config,
  }
}

const KILO_KEY_VARIABLE = 'KETTU_PROVIDER_KEY'
const KILO_KEY_REFERENCE = `{env:${KILO_KEY_VARIABLE}}`

/**
 * Kilo Code's launch on a provider: its inline config, in the shape OpenCode takes, which makes the
 * provider the only one the session has and its model the session's own. The key stays in the
 * environment, which the config names, and each auth scheme is sent as it is: Anthropic's bearer
 * token alone, `x-api-key` on the OpenAI protocols as a header.
 */
/** What Kilo asks for when a model has no limit of its own. */
const KILO_OUTPUT_TOKENS = 32_000

/** Kilo drops a model whose `limit` has a context but no output, and a provider left with no model fails every prompt. */
function withOutputLimits(models: unknown): unknown {
  if (typeof models !== 'object' || models === null) return models
  return Object.fromEntries(
    Object.entries(models as Record<string, Record<string, unknown>>).map(([id, entry]) => {
      const limit = entry.limit as { context?: unknown; output?: unknown } | undefined
      if (typeof limit?.context !== 'number' || limit.output !== undefined) return [id, entry]
      const output = Math.max(1, Math.min(KILO_OUTPUT_TOKENS, Math.floor(limit.context / 2)))
      return [id, { ...entry, limit: { ...limit, output } }]
    }),
  )
}

function buildKiloLaunch(params: {
  provider: ModelProvider
  binding: AgentProviderBinding
  protocol: ProviderProtocol
  baseUrl: string
  token: string | null
  model: string
}): SessionProviderLaunchSpec {
  const { provider, protocol, token } = params
  const built = buildOpenCodeProviderEntry({
    provider,
    binding: params.binding,
    protocol,
    baseUrl: params.baseUrl,
    apiKey: null,
    model: params.model,
  })
  const options = { ...(built.config.options as Record<string, unknown>) }
  const headers: Record<string, string> = {
    ...((options.headers as Record<string, string> | undefined) ?? {}),
  }
  const keyed = token !== null && provider.authKind !== 'none'
  if (protocol === 'anthropic') {
    // Its SDK refuses a request without a key, which a keyless endpoint gets a placeholder for.
    if (!keyed) options.apiKey = 'local-no-key'
    else if (provider.authKind === 'bearer') options.authToken = KILO_KEY_REFERENCE
    else options.apiKey = KILO_KEY_REFERENCE
  } else if (keyed) {
    if (provider.authKind === 'bearer') options.apiKey = KILO_KEY_REFERENCE
    else if (!findHeaderInsensitive(headers, 'x-api-key')) headers['x-api-key'] = KILO_KEY_REFERENCE
  }
  if (Object.keys(headers).length > 0) options.headers = headers
  const content = {
    provider: {
      [built.providerKey]: {
        ...built.config,
        options,
        models: withOutputLimits(built.config.models),
      },
    },
    model: `${built.modelRef.providerID}/${built.modelRef.id}`,
    // Without it Kilo's own gateway is asked for its models when a session opens.
    enabled_providers: [built.providerKey],
  }
  return {
    env: {
      KILO_CONFIG_CONTENT: JSON.stringify(content),
      // A session on a model API of the user's own neither reports usage nor asks for a catalog.
      KILO_TELEMETRY_LEVEL: 'off',
      KILO_DISABLE_MODELS_FETCH: '1',
      ...(keyed ? { [KILO_KEY_VARIABLE]: token } : {}),
    },
  }
}

const EXTENSION_KEY_VARIABLE = 'KETTU_PROVIDER_KEY'

type ExtensionModel = PiRegisteredProviderPayload['models'][number] & {
  /** The levels the user listed, which OMP takes in place of Pi's `thinkingLevelMap`. */
  thinking?: { efforts: string[] }
}

type ExtensionProviderPayload = Omit<PiRegisteredProviderPayload, 'api' | 'models'> & {
  api: PiRegisteredProviderPayload['api'] | 'google-generative-ai'
  models: ExtensionModel[]
}

/**
 * The launch of a Pi-family harness that loads Kettu's provider extension with `-e` and takes
 * its model by flag. The key is named in the payload and held in a variable of its own, which
 * the harness resolves when it sends a request, so it is in no argument and no file.
 */
function buildExtensionLaunch(params: {
  provider: ModelProvider
  protocol: ProviderProtocol
  baseUrl: string
  token: string | null
  model: string
  contextWindow: number | null
  customHeaders: Readonly<Record<string, string>>
}): SessionProviderLaunchSpec {
  const { provider, protocol, model, contextWindow } = params
  const providerKey = managedProviderKey(provider.id)
  const listed =
    provider.models.length > 0
      ? provider.models
      : [{ id: model, name: model, contextWindow: contextWindow ?? undefined }]
  const entryOf = (m: Parameters<typeof buildPiModelEntry>[0]): ExtensionModel => {
    const entry = buildPiModelEntry(m, model, contextWindow, protocol)
    if (!m.reasoningLevels?.length) return entry
    const efforts = providerModelEffortLevels('omp', m).filter((level) => level !== 'off')
    return efforts.length > 0 ? { ...entry, thinking: { efforts } } : entry
  }
  const models = listed.map(entryOf)
  if (!models.some((m) => m.id === model)) {
    models.unshift(entryOf({ id: model, name: model, contextWindow }))
  }
  const keyed = params.token !== null && provider.authKind !== 'none'
  const headers: Record<string, string> = { ...params.customHeaders }
  // It always sends the key as a bearer token; a gateway that reads `x-api-key` gets that too,
  // by the name of the variable, which it resolves in a header's value as in the key.
  if (keyed && provider.authKind === 'x-api-key' && protocol !== 'gemini') {
    if (!findHeaderInsensitive(headers, 'x-api-key')) headers['x-api-key'] = EXTENSION_KEY_VARIABLE
  }
  let baseUrl = params.baseUrl
  if (protocol === 'gemini') {
    // Its Google client takes the version as part of the base.
    const { base, version } = splitGeminiEndpoint(baseUrl)
    baseUrl = appendUrlPath(base, version)
  }
  const payload: ExtensionProviderPayload = {
    providerKey,
    name: provider.name,
    baseUrl,
    apiKey: EXTENSION_KEY_VARIABLE,
    api: protocol === 'gemini' ? 'google-generative-ai' : piApiForProtocol(protocol),
    model,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    models,
  }
  return {
    env: {
      [PROVIDER_EXTENSION_VARIABLE]: JSON.stringify([payload]),
      [EXTENSION_KEY_VARIABLE]: keyed ? params.token! : 'local-no-key',
    },
    // The provider extension and the model go before the harness's own words, which end in its
    // subcommand or mode flag.
    argsBefore: [
      '--model',
      `${providerKey}/${model}`,
      '-e',
      `${PRIVATE_DIR_TOKEN}/${PROVIDER_EXTENSION_FILE}`,
    ],
    files: { [PROVIDER_EXTENSION_FILE]: PROVIDER_EXTENSION_SOURCE },
  }
}

/**
 * 为显式选用模型服务商的 Kettu 会话构建纯静态直连覆盖参数。
 * 严格遵循服务商声明的 `authKind`（bearer / x-api-key / none）与 `headers`，
 * 完整保留本机反代（如 Magpie / CLIProxy）令牌，绝不覆盖未选服务商的普通会话。
 */
export function buildSessionProviderLaunch(
  input: SessionProviderLaunchInput,
): SessionProviderLaunchSpec {
  const fallbackModel =
    input.provider.models.find((m) => m.enabled)?.id ?? input.provider.models[0]?.id ?? ''
  const model = validateModelId(input.model || input.binding.mainModel || fallbackModel)
  const fastModel = input.binding.fastModel?.trim()
    ? validateModelId(input.binding.fastModel)
    : model
  const subagentModel = input.binding.subagentModel?.trim()
    ? validateModelId(input.binding.subagentModel)
    : model
  const token = input.apiKey ? validateSecretToken(input.apiKey) : null
  const baseUrl = validateBaseUrl(input.baseUrl, input.protocol)
  const contextWindow = resolveBindingContextWindow(input.provider, input.binding, model)
  const modelMeta = input.provider.models.find((m) => m.id === model) ?? null
  const effortLevels = providerModelEffortLevels(input.harnessId, modelMeta ?? { id: model })
  const providerKey = managedProviderKey(input.provider.id)
  const customHeaders = sanitizeCustomHeaders(input.provider.headers)

  switch (input.harnessId) {
    case 'claude-code': {
      const authEnv: Record<string, string> =
        input.provider.authKind === 'x-api-key' && token
          ? {
              ANTHROPIC_API_KEY: token,
              // 清空另一把鉴权变量，避免 shell 或 settings.json 继承的旧令牌覆盖本次选择。
              ANTHROPIC_AUTH_TOKEN: '',
            }
          : input.provider.authKind === 'bearer' && token
            ? {
                ANTHROPIC_AUTH_TOKEN: token,
                ANTHROPIC_API_KEY: '',
              }
            : {
                // Without either, Claude Code asks for its own sign-in, or sends the one it has to
                // this provider. A provider that needs a key and has none is refused before this.
                ANTHROPIC_AUTH_TOKEN:
                  input.provider.authKind === 'none' || input.provider.isLocal
                    ? 'local-no-key'
                    : '',
                ANTHROPIC_API_KEY: '',
              }
      const encodedHeaders = formatAnthropicCustomHeaders(customHeaders)
      const autoCompactWindow = claudeProviderAutoCompactWindow(model, contextWindow)
      const claudeEnv: Record<string, string> = {
        ANTHROPIC_BASE_URL: baseUrl,
        ...authEnv,
        // Always set ANTHROPIC_CUSTOM_HEADERS (empty string when unused) so headers written by
        // external tools into ~/.claude/settings.json or shell env never leak into this session.
        ANTHROPIC_CUSTOM_HEADERS: encodedHeaders ?? '',
        ANTHROPIC_MODEL: model,
        ANTHROPIC_SMALL_FAST_MODEL: fastModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: fastModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: model,
        ANTHROPIC_DEFAULT_OPUS_MODEL: model,
        CLAUDE_CODE_SUBAGENT_MODEL: subagentModel,
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: contextWindow ? String(contextWindow) : '',
        ...(autoCompactWindow !== null
          ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(autoCompactWindow) }
          : {}),
      }
      return {
        env: claudeEnv,
        claudeFlagEnv: claudeEnv,
        effortLevels,
      }
    }

    case 'codex': {
      const httpHeaders: Record<string, string> = { ...customHeaders }
      if (
        input.provider.authKind === 'x-api-key' &&
        token &&
        !findHeaderInsensitive(httpHeaders, 'x-api-key')
      ) {
        httpHeaders['x-api-key'] = token
      }
      const entry: Record<string, unknown> = {
        name: input.provider.name,
        base_url: baseUrl,
        wire_api: 'responses',
        requires_openai_auth: false,
        ...(input.provider.authKind === 'bearer' && token
          ? { experimental_bearer_token: token }
          : {}),
        ...(Object.keys(httpHeaders).length > 0 ? { http_headers: httpHeaders } : {}),
      }
      const window = codexWindow(input.provider, input.binding, model)
      const config: Record<string, unknown> = {
        model_provider: providerKey,
        model,
        // 第三方模型服务商会话重置 service_tier，避免用户 ~/.codex/config.toml 中的 `fast` 泄漏并触发不支持告警。
        service_tier: 'default',
        ...(contextWindow ? { model_context_window: contextWindow } : {}),
        model_providers: {
          [providerKey]: entry,
        },
      }
      return {
        env: { [CODEX_ORIGINATOR_ENV]: CODEX_CLI_ORIGINATOR },
        codexThreadConfig: {
          modelProvider: providerKey,
          model,
          config,
          ...(window ? { window } : {}),
        },
        effortLevels,
      }
    }

    case 'opencode': {
      const opencodeProviderEntry = buildOpenCodeProviderEntry({
        provider: input.provider,
        binding: input.binding,
        protocol: input.protocol,
        baseUrl,
        apiKey: token,
        model,
      })
      return {
        env: {},
        opencodeProviderEntry,
        effortLevels,
      }
    }

    case 'kilo': {
      if (input.protocol === 'gemini') {
        throw new Error('kilo cannot use a gemini endpoint directly')
      }
      return {
        ...buildKiloLaunch({
          provider: input.provider,
          binding: input.binding,
          protocol: input.protocol,
          baseUrl,
          token,
          model,
        }),
        effortLevels,
      }
    }

    case 'omp':
      return {
        ...buildExtensionLaunch({
          provider: input.provider,
          protocol: input.protocol,
          baseUrl,
          token,
          model,
          contextWindow,
          customHeaders,
        }),
        effortLevels,
      }

    case 'pi': {
      const listed =
        input.provider.models.length > 0
          ? input.provider.models
          : [
              {
                id: model,
                name: model,
                contextWindow: contextWindow ?? undefined,
              },
            ]
      const entryOf = (m: Parameters<typeof buildPiModelEntry>[0]) =>
        buildPiModelEntry(m, model, contextWindow, input.protocol, input.piUserCompat)
      const piModels = listed.map(entryOf)
      if (!piModels.some((m) => m.id === model)) {
        piModels.unshift(entryOf({ id: model, name: model, contextWindow }))
      }
      const headers: Record<string, string> = { ...customHeaders }
      if (token && input.provider.authKind === 'bearer' && input.protocol === 'anthropic') {
        if (!findHeaderInsensitive(headers, 'authorization')) {
          headers.Authorization = `Bearer ${token}`
        }
      } else if (
        token &&
        input.provider.authKind === 'x-api-key' &&
        input.protocol !== 'anthropic'
      ) {
        if (!findHeaderInsensitive(headers, 'x-api-key')) {
          headers['x-api-key'] = token
        }
      }
      const payload: PiRegisteredProviderPayload = {
        providerKey,
        name: input.provider.name,
        baseUrl,
        apiKey: token && input.provider.authKind !== 'none' ? token : 'local-no-key',
        api: piApiForProtocol(input.protocol),
        model,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        models: piModels,
      }
      return {
        env: { [PI_PROVIDERS_ENV]: JSON.stringify([payload]) },
        piProvider: payload,
        // The levels the entry offers, unless the user listed the model's own.
        effortLevels: modelMeta?.reasoningLevels?.length
          ? effortLevels
          : piThinkingLevels(piModels.find((m) => m.id === model)!),
      }
    }

    case 'deepseek': {
      const listed =
        input.provider.models.length > 0
          ? input.provider.models
          : [
              {
                id: model,
                name: model,
                contextWindow: contextWindow ?? undefined,
                maxOutputTokens: undefined,
              },
            ]
      const seen = new Set<string>()
      const dshModels: DshProviderLaunchModel[] = []
      const pushModel = (entry: {
        id: string
        name?: string
        contextWindow?: number | null
        maxOutputTokens?: number | null
        reasoning?: boolean
        reasoningLevels?: readonly ModelReasoningLevel[]
      }): void => {
        const trimmedId = entry.id.trim()
        if (!trimmedId || seen.has(trimmedId)) return
        seen.add(trimmedId)
        const ctx = (trimmedId === model ? contextWindow : null) ?? entry.contextWindow ?? null
        const maxTokens =
          typeof entry.maxOutputTokens === 'number' &&
          Number.isInteger(entry.maxOutputTokens) &&
          entry.maxOutputTokens > 0
            ? entry.maxOutputTokens
            : undefined
        const reasoningEfforts = providerModelEffortLevels('deepseek', entry)
        dshModels.push({
          id: trimmedId,
          name: entry.name?.trim() || trimmedId,
          ...(typeof ctx === 'number' && Number.isInteger(ctx) && ctx > 0
            ? { contextWindow: ctx }
            : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
          input: ['text', 'image'],
          ...(reasoningEfforts.length > 0 ? { reasoningEfforts } : {}),
        })
      }
      for (const m of listed) {
        pushModel(m)
      }
      pushModel({ id: model, name: model, contextWindow })
      if (fastModel !== model) pushModel({ id: fastModel, name: fastModel })
      if (subagentModel !== model && subagentModel !== fastModel) {
        pushModel({ id: subagentModel, name: subagentModel })
      }

      const headers: Record<string, string> = { ...customHeaders }
      let resolvedApiKey: string | null = null
      if (input.protocol === 'anthropic') {
        if (token && input.provider.authKind === 'bearer') {
          if (!findHeaderInsensitive(headers, 'authorization')) {
            headers.Authorization = `Bearer ${token}`
          }
        } else if (token && input.provider.authKind === 'x-api-key') {
          resolvedApiKey = token
        } else {
          // pi-ai 的 anthropic-messages 要求存在 apiKey 或鉴权头；免鉴权本机反代未自带鉴权头时补占位符。
          const hasExplicitAuth =
            Boolean(findHeaderInsensitive(headers, 'authorization')) ||
            Boolean(findHeaderInsensitive(headers, 'x-api-key')) ||
            Boolean(findHeaderInsensitive(headers, 'cf-aig-authorization'))
          if (!hasExplicitAuth) resolvedApiKey = 'local-no-key'
        }
      } else {
        if (token && input.provider.authKind === 'bearer') {
          resolvedApiKey = token
        } else if (token && input.provider.authKind === 'x-api-key') {
          if (!findHeaderInsensitive(headers, 'x-api-key')) {
            headers['x-api-key'] = token
          }
          resolvedApiKey = token
        } else {
          // pi-ai 的 OpenAI 系列协议要求存在 apiKey 或 Authorization 头；免鉴权本机反代补占位符。
          const hasExplicitAuth =
            Boolean(findHeaderInsensitive(headers, 'authorization')) ||
            Boolean(findHeaderInsensitive(headers, 'cf-aig-authorization'))
          if (!hasExplicitAuth) resolvedApiKey = 'local-no-key'
        }
      }

      const dshProvider: DshProviderLaunchPayload = {
        providerKey,
        displayName: input.provider.name.trim() || providerKey,
        api: piApiForProtocol(input.protocol),
        baseUrl,
        model,
        authKind: input.provider.authKind,
        apiKey: resolvedApiKey,
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        models: dshModels,
      }
      return {
        env: {},
        dshProvider,
        effortLevels,
      }
    }

    case 'gemini': {
      // Google's SDK adds the API version to the base URL itself.
      const { base, version } = splitGeminiEndpoint(baseUrl)
      const headers = Object.entries(customHeaders)
        .map(([name, value]) => `${name}: ${value}`)
        .join(', ')
      const trimmedModel = model.trim()
      return {
        env: {
          GOOGLE_GEMINI_BASE_URL: base,
          GOOGLE_GENAI_API_VERSION: version,
          // Set even when empty, so a key from the shell or a `.env` never reaches this endpoint.
          GEMINI_API_KEY: token ?? '',
          GEMINI_MODEL: trimmedModel,
          // Gateway auth and model.name come from the settings of the home Kettu gives the process (gemini-home.ts).
          ...(headers ? { GEMINI_CLI_CUSTOM_HEADERS: headers } : {}),
        },
        ...(trimmedModel ? { args: ['--model', trimmedModel] } : {}),
      }
    }

    case 'cline': {
      const headers: Record<string, string> = { ...customHeaders }
      let providerId: ClineApiProvider
      let url = baseUrl
      switch (input.protocol) {
        case 'chat':
          providerId = 'openai-compatible'
          break
        case 'responses':
          providerId = 'openai-native'
          break
        case 'anthropic':
          providerId = 'anthropic'
          // The SDK joins `/messages` to the base as it is.
          url = withVersion(baseUrl)
          break
        case 'gemini': {
          const { base, version } = splitGeminiEndpoint(baseUrl)
          providerId = 'gemini'
          url = appendUrlPath(base, version)
          break
        }
      }
      // The SDK sends its key as a bearer token, `x-api-key` for Anthropic and `x-goog-api-key` for
      // Gemini, and refuses to start without one, so a placeholder stands in for a missing key.
      if (token && providerId === 'anthropic' && input.provider.authKind === 'bearer') {
        if (!findHeaderInsensitive(headers, 'authorization')) {
          headers.Authorization = `Bearer ${token}`
        }
      } else if (
        token &&
        providerId !== 'anthropic' &&
        providerId !== 'gemini' &&
        input.provider.authKind === 'x-api-key' &&
        !findHeaderInsensitive(headers, 'x-api-key')
      ) {
        headers['x-api-key'] = token
      }
      const listed = input.provider.models.filter((m) => m.enabled || m.id === model)
      return {
        env: {},
        clineProvider: {
          providerId,
          name: input.provider.name.trim() || providerKey,
          baseUrl: url,
          apiKey: token ?? KEYLESS,
          headers,
          model,
          models: listed.map((m) => {
            const window = m.id === model && contextWindow ? contextWindow : m.contextWindow
            return {
              id: m.id,
              name: m.name?.trim() || m.id,
              ...(window ? { contextWindow: window } : {}),
              ...(m.maxOutputTokens ? { maxTokens: m.maxOutputTokens } : {}),
              reasoning: m.reasoning === true,
              images: true,
            }
          }),
        },
      }
    }

    case 'zcode': {
      const api = zcodeApiType(input.protocol)
      if (!api) throw new Error(`ZCode cannot use a ${input.protocol} endpoint directly`)
      const headers: Record<string, string> = { ...customHeaders }
      // ZCode sends its key as a bearer token; the Anthropic protocol also as `x-api-key`.
      if (
        input.provider.authKind === 'x-api-key' &&
        token &&
        api !== 'anthropic-messages' &&
        !findHeaderInsensitive(headers, 'x-api-key')
      ) {
        headers['x-api-key'] = token
      }
      const models = input.provider.models
        .filter((m) => m.enabled || m.id === model)
        .map((m) => ({ id: m.id, name: m.name?.trim() || m.id }))
      return {
        env: {},
        zcodeProvider: {
          api,
          providerName: input.provider.name.trim() || providerKey,
          baseUrl,
          apiKey: token ?? KEYLESS,
          headers,
          model,
          models,
        },
      }
    }

    default: {
      const modelEfforts: Record<string, readonly string[]> = {}
      for (const entry of input.provider.models) {
        if (!entry.enabled && entry.id !== model) continue
        const levels = providerModelEffortLevels(input.harnessId, entry)
        if (levels.length > 0) {
          modelEfforts[entry.id] = levels
        } else if (input.harnessId === 'hermes' && entry.reasoning === false) {
          // Explicitly pin non-reasoning Hermes models to `none` so Hermes does not fall back to
          // its full 8-level reasoning ladder on an empty per-model entry.
          modelEfforts[entry.id] = ['none']
        }
      }
      if (effortLevels.length > 0 && !(model in modelEfforts)) {
        modelEfforts[model] = effortLevels
      }
      const launch = buildAcpProviderLaunch({
        harnessId: input.harnessId,
        protocol: input.protocol,
        baseUrl,
        token,
        model,
        headers: customHeaders,
        modelIds: input.provider.models.filter((m) => m.enabled).map((m) => m.id),
        maxOutputTokens: modelMeta?.maxOutputTokens ?? null,
        contextWindow,
        authKind: input.provider.authKind,
        efforts: effortLevels,
        ...(Object.keys(modelEfforts).length > 0 ? { modelEfforts } : {}),
        ...(input.user ? { user: input.user } : {}),
      })
      if (!launch) return { env: {} }
      return { ...launch, ...(effortLevels.length > 0 ? { effortLevels } : {}) }
    }
  }
}

/** Claude Code 用户原生配置端点特征：是否指向非官方 `ANTHROPIC_BASE_URL` 以及是否配置了 `apiKeyHelper`。 */
export interface ClaudeNativeEndpointInfo {
  customBaseUrl: boolean
  hasApiKeyHelper: boolean
}

function readJsoncFileSyncOrEmpty(file: string): Record<string, unknown> {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  if (text.trim() === '') return {}
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  return errors.length === 0 && isObject(parsed) ? parsed : {}
}

/**
 * 同步检查 Claude Code 用户原生 `settings.json` + `settings.local.json` 与进程环境：
 * 识别是否正在通过非官方 `ANTHROPIC_BASE_URL`（尤其是配合 `apiKeyHelper`）直接访问第三方端点。
 */
export function inspectClaudeNativeEndpoint(ctx: TerminalConfigContext): ClaudeNativeEndpointInfo {
  if (ctx.harnessId !== 'claude-code') {
    return { customBaseUrl: false, hasApiKeyHelper: false }
  }
  const settingsFile = terminalConfigPath(ctx)
  let merged: Record<string, unknown> = {}
  if (settingsFile) {
    const p = pathMod(ctx.platform)
    const localFile = p.join(p.dirname(settingsFile), 'settings.local.json')
    merged = mergeClaudeSettings(
      readJsoncFileSyncOrEmpty(settingsFile),
      readJsoncFileSyncOrEmpty(localFile),
    )
  }
  return {
    customBaseUrl: hasCustomClaudeBaseUrl(ctx.env, merged, ctx.platform),
    hasApiKeyHelper: typeof merged.apiKeyHelper === 'string' && merged.apiKeyHelper.trim() !== '',
  }
}

/**
 * Synchronously inspects Codex `config.toml` and returns the active `kettu_*` `model_provider`
 * key (checking the active profile first, then top-level `model_provider`), or null otherwise.
 */
export function inspectCodexManagedProvider(ctx: TerminalConfigContext): string | null {
  if (ctx.harnessId !== 'codex') return null
  const file = terminalConfigPath(ctx)
  if (!file) return null
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (text.trim() === '') return null
  let parsed: unknown
  try {
    parsed = parseToml(text)
  } catch {
    return null
  }
  if (!isObject(parsed)) return null
  const profileName = nonEmpty(parsed.profile)
  const profiles = isObject(parsed.profiles) ? parsed.profiles : null
  const activeProfile =
    profileName && profiles && isObject(profiles[profileName]) ? profiles[profileName] : null
  const active = nonEmpty(activeProfile?.model_provider) ?? nonEmpty(parsed.model_provider)
  return active && active.startsWith('kettu_') ? active : null
}

/**
 * 仅当用户显式从第三方服务商切回官方订阅时调用，用于屏蔽用户终端 `settings.json` 或 shell 中
 * 残留的第三方 `ANTHROPIC_*` 环境变量。未显式切换的默认会话严禁调用本函数。
 * 若用户配置依赖 `apiKeyHelper` 配合非官方端点，清空 `ANTHROPIC_BASE_URL` 会导致把第三方
 * helper 产出的密钥发往 `api.anthropic.com`（永久 401），此时返回空对象保持零侵入透传。
 */
export function buildOfficialClaudeIsolationEnv(
  userSettings: Record<string, unknown>,
  shellEnv: Readonly<Env>,
  platform: Platform,
): Record<string, string> {
  if (!hasCustomClaudeBaseUrl(shellEnv, userSettings, platform)) return {}
  if (typeof userSettings.apiKeyHelper === 'string' && userSettings.apiKeyHelper.trim() !== '') {
    return {}
  }
  const settingsEnv = isObject(userSettings.env) ? userSettings.env : {}
  const clear: Record<string, string> = {}
  for (const key of CLAUDE_PROVIDER_ENV_KEYS) {
    if (typeof settingsEnv[key] === 'string' || getEnv(shellEnv, key, platform) !== undefined) {
      clear[key] = ''
    }
  }
  return clear
}

function hasNonEmptyClaudeEnvVar(
  settingsEnv: Record<string, unknown>,
  shellEnv: Readonly<Env>,
  key: string,
  platform: Platform,
): boolean {
  const fromShell = getEnv(shellEnv, key, platform)
  if (fromShell !== undefined && fromShell.trim() !== '') return true
  if (platform !== 'win32') {
    const value = settingsEnv[key]
    return typeof value === 'string' && value.trim() !== ''
  }
  const upper = key.toUpperCase()
  return Object.entries(settingsEnv).some(
    ([name, value]) =>
      name.toUpperCase() === upper && typeof value === 'string' && value.trim() !== '',
  )
}

/**
 * Clears a stale `CLAUDE_CODE_AUTO_COMPACT_WINDOW` left beside a non-official `ANTHROPIC_BASE_URL`
 * in `~/.claude/settings.json` or the shell so another provider's cap cannot leak into a Kettu
 * custom-provider session or block `/autocompact`. Leaves explicit user settings untouched when
 * no foreign gateway base URL is present.
 */
export function buildForeignClaudeCompactWindowClear(
  userSettings: Record<string, unknown>,
  shellEnv: Readonly<Env>,
  platform: Platform,
): Record<string, string> {
  if (!hasCustomClaudeBaseUrl(shellEnv, userSettings, platform)) return {}
  const settingsEnv = isObject(userSettings.env) ? userSettings.env : {}
  return hasNonEmptyClaudeEnvVar(settingsEnv, shellEnv, 'CLAUDE_CODE_AUTO_COMPACT_WINDOW', platform)
    ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '' }
    : {}
}

/** 将 Kettu 托管的 OpenCode provider 条目无损合并进 `OPENCODE_CONFIG_CONTENT`（保留 skills 等其它键）。 */
export function mergeOpenCodeConfigContent(
  existingContent: string | undefined,
  entries: readonly { providerKey: string; config: Record<string, unknown> }[],
): string {
  let base: Record<string, unknown> = {}
  if (existingContent && existingContent.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(existingContent)
      if (isObject(parsed)) base = { ...parsed }
    } catch {
      base = {}
    }
  }
  const provider = isObject(base.provider) ? { ...base.provider } : {}
  for (const entry of entries) {
    provider[entry.providerKey] = entry.config
  }
  return JSON.stringify({ ...base, provider })
}

// --- 终端配置文件直写与清理 ---

async function readTextOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function parseJsoncObject(file: string, text: string): Record<string, unknown> {
  if (text.trim() === '') return {}
  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(text, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isObject(parsed)) {
    throw new Error(`Cannot parse JSON configuration file: ${file}`)
  }
  return parsed
}

function applyJsoncChanges(
  text: string,
  changes: readonly { path: (string | number)[]; value: unknown }[],
): string {
  let current = text.trim() === '' ? '{}\n' : text
  for (const change of changes) {
    const edits = modify(current, change.path, change.value, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
    })
    current = applyEdits(current, edits)
  }
  if (!current.endsWith('\n')) current += '\n'
  return current
}

/**
 * 将服务商绑定直写到智能体的终端配置文件，便于用户在外部终端运行 CLI 时共用同一配置。
 * 写入前强制经由 `SealedConfigBackups` 加密备份原文件。
 */
export async function writeTerminalProviderConfig(
  params: TerminalWriteParams,
): Promise<{ file: string; backupId: string | null; written: boolean }> {
  const file = terminalConfigPath(params)
  if (!file) throw new Error(`Terminal configuration is not supported for ${params.harnessId}`)

  const baseUrl = validateBaseUrl(params.baseUrl, params.protocol)
  const fallbackModel =
    params.provider.models.find((m) => m.enabled)?.id ?? params.provider.models[0]?.id ?? ''
  const model = validateModelId(params.binding.mainModel || fallbackModel)
  const fastModel = params.binding.fastModel?.trim()
    ? validateModelId(params.binding.fastModel)
    : model
  const subagentModel = params.binding.subagentModel?.trim()
    ? validateModelId(params.binding.subagentModel)
    : model
  const token = params.token ? validateSecretToken(params.token) : null
  const contextWindow = resolveBindingContextWindow(params.provider, params.binding, model)
  const providerKey = managedProviderKey(params.provider.id)
  const customHeaders = sanitizeCustomHeaders(params.provider.headers)
  const window = codexWindow(params.provider, params.binding, model)
  const catalog = (await params.codexCatalog?.(model, window)) ?? null

  const { backupId, written } = await params.backups.writeFile({
    agentId: params.agentId,
    file,
    reason: 'write',
    nextText: (before) => {
      const text = before ?? ''
      switch (params.harnessId) {
        case 'claude-code': {
          parseJsoncObject(file, text)
          const encodedHeaders = formatAnthropicCustomHeaders(customHeaders)
          const useApiKey = params.provider.authKind === 'x-api-key' && token !== null
          const useAuthToken = params.provider.authKind === 'bearer' && token !== null
          const autoCompactWindow = claudeProviderAutoCompactWindow(model, contextWindow)
          const changes: { path: string[]; value: unknown }[] = [
            { path: ['env', 'ANTHROPIC_BASE_URL'], value: baseUrl },
            { path: ['env', 'ANTHROPIC_API_KEY'], value: useApiKey ? token : undefined },
            { path: ['env', 'ANTHROPIC_AUTH_TOKEN'], value: useAuthToken ? token : undefined },
            { path: ['env', 'ANTHROPIC_CUSTOM_HEADERS'], value: encodedHeaders ?? undefined },
            { path: ['env', 'ANTHROPIC_MODEL'], value: model },
            { path: ['env', 'ANTHROPIC_SMALL_FAST_MODEL'], value: fastModel },
            { path: ['env', 'CLAUDE_CODE_SUBAGENT_MODEL'], value: subagentModel },
            {
              path: ['env', 'CLAUDE_CODE_MAX_CONTEXT_TOKENS'],
              value: contextWindow ? String(contextWindow) : undefined,
            },
            {
              path: ['env', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'],
              value: autoCompactWindow !== null ? String(autoCompactWindow) : undefined,
            },
          ]
          return applyJsoncChanges(text, changes)
        }

        case 'codex': {
          const parsed: unknown = text.trim() === '' ? {} : parseToml(text)
          if (!isObject(parsed)) {
            throw new Error(`Cannot parse TOML configuration file: ${file}`)
          }
          const nextObj: Record<string, unknown> = { ...parsed }
          const providers = isObject(nextObj.model_providers)
            ? { ...(nextObj.model_providers as Record<string, unknown>) }
            : {}
          const httpHeaders: Record<string, string> = { ...customHeaders }
          if (
            params.provider.authKind === 'x-api-key' &&
            token &&
            !findHeaderInsensitive(httpHeaders, 'x-api-key')
          ) {
            httpHeaders['x-api-key'] = token
          }
          providers[providerKey] = {
            name: params.provider.name,
            base_url: baseUrl,
            wire_api: 'responses',
            ...(params.provider.authKind === 'bearer' && token
              ? { experimental_bearer_token: token }
              : {}),
            ...(Object.keys(httpHeaders).length > 0 ? { http_headers: httpHeaders } : {}),
            requires_openai_auth: false,
          }
          nextObj.model_providers = providers
          nextObj.model_provider = providerKey
          nextObj.model = model
          if (contextWindow) nextObj.model_context_window = contextWindow
          setCatalog(nextObj, catalog)
          const next = text.trim() === '' ? stringifyToml(nextObj) : patchToml(text, nextObj)
          return next.endsWith('\n') ? next : `${next}\n`
        }

        case 'opencode': {
          parseJsoncObject(file, text)
          const entry = buildOpenCodeProviderEntry({
            provider: params.provider,
            binding: params.binding,
            protocol: params.protocol,
            baseUrl,
            apiKey: token,
            model,
          })
          const changes: { path: string[]; value: unknown }[] = [
            { path: ['provider', entry.providerKey], value: entry.config },
            { path: ['model'], value: `${entry.providerKey}/${model}` },
            ...(fastModel !== model
              ? [{ path: ['small_model'], value: `${entry.providerKey}/${fastModel}` }]
              : []),
          ]
          return applyJsoncChanges(text, changes)
        }

        case 'pi': {
          const { providers } = parseJsoncObject(file, text)
          const previous = isObject(providers) ? providers[providerKey] : null
          const kept = isObject(previous) ? previous : {}
          const userCompat = piUserCompatOf(previous)
          const listed =
            params.provider.models.length > 0
              ? params.provider.models
              : [
                  {
                    id: model,
                    name: model,
                    contextWindow: contextWindow ?? undefined,
                  },
                ]
          const piModels = listed.map((m) => {
            const entry = buildPiModelEntry(m, model, contextWindow, params.protocol, userCompat)
            // The provider's own `compat` stays where the user wrote it.
            const own = userCompat.models.get(m.id) ?? {}
            const compat = Object.fromEntries(
              Object.entries(entry.compat ?? {}).filter(
                ([key]) => key in own || !(key in userCompat.provider),
              ),
            )
            return { ...entry, compat: Object.keys(compat).length > 0 ? compat : undefined }
          })
          const headers: Record<string, string> = { ...customHeaders }
          if (token && params.provider.authKind === 'bearer' && params.protocol === 'anthropic') {
            if (!findHeaderInsensitive(headers, 'authorization')) {
              headers.Authorization = `Bearer ${token}`
            }
          } else if (
            token &&
            params.provider.authKind === 'x-api-key' &&
            params.protocol !== 'anthropic'
          ) {
            if (!findHeaderInsensitive(headers, 'x-api-key')) {
              headers['x-api-key'] = token
            }
          }
          const providerEntry = {
            baseUrl,
            ...(token && params.provider.authKind !== 'none' ? { apiKey: token } : {}),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            api: piApiForProtocol(params.protocol),
            ...(isObject(kept.compat) ? { compat: kept.compat } : {}),
            ...(isObject(kept.modelOverrides) ? { modelOverrides: kept.modelOverrides } : {}),
            models: piModels,
          }
          return applyJsoncChanges(text, [
            { path: ['providers', providerKey], value: providerEntry },
          ])
        }

        default:
          throw new Error(`Terminal configuration is not supported for ${params.harnessId}`)
      }
    },
  })

  return { file, backupId, written }
}

/**
 * Whether an added Codex instance's isolated `configDir` can safely receive an auto-injected
 * Kettu provider `config.toml` without overriding an explicit `codex login` (`auth.json`) or a
 * user-authored non-Kettu `model_provider`.
 */
export async function canAutoInjectAddedCodexConfig(ctx: TerminalConfigContext): Promise<boolean> {
  if (ctx.harnessId !== 'codex') return false
  const file = terminalConfigPath(ctx)
  if (!file) return false
  const p = pathMod(ctx.platform)
  const authExists = await stat(p.join(p.dirname(file), 'auth.json')).then(
    (info) => info.isFile(),
    () => false,
  )
  if (authExists) return false

  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
  if (text.trim() === '') return true
  let parsed: unknown
  try {
    parsed = parseToml(text)
  } catch {
    return false
  }
  if (!isObject(parsed)) return false
  const active = nonEmpty(parsed.model_provider)
  if (active === null) return true
  return active.startsWith('kettu_')
}

/**
 * Removes Kettu-managed `kettu_*` provider entries from a Codex `config.toml`, keeping any
 * provider ids listed in `keepProviderIds` and leaving all non-Kettu settings untouched.
 */
export async function clearManagedCodexProviderConfig(
  params: TerminalConfigContext & {
    backups: SealedConfigBackups
    keepProviderIds?: readonly string[]
  },
): Promise<boolean> {
  if (params.harnessId !== 'codex') return false
  const file = terminalConfigPath(params)
  if (!file) return false
  const keepKeys = new Set((params.keepProviderIds ?? []).map((id) => managedProviderKey(id)))

  const { written } = await params.backups.writeFile({
    agentId: params.agentId,
    file,
    reason: 'clear',
    nextText: (before) => {
      if (!before || before.trim() === '') return null
      let parsed: unknown
      try {
        parsed = parseToml(before)
      } catch {
        return null
      }
      if (!isObject(parsed)) return null
      const nextObj: Record<string, unknown> = { ...parsed }
      let changed = false
      if (isObject(nextObj.model_providers)) {
        const providers = { ...(nextObj.model_providers as Record<string, unknown>) }
        for (const key of Object.keys(providers)) {
          if (key.startsWith('kettu_') && !keepKeys.has(key)) {
            delete providers[key]
            changed = true
          }
        }
        if (Object.keys(providers).length === 0) delete nextObj.model_providers
        else nextObj.model_providers = providers
      }
      const active = nonEmpty(nextObj.model_provider)
      if (active && active.startsWith('kettu_') && !keepKeys.has(active)) {
        delete nextObj.model_provider
        delete nextObj.model
        delete nextObj.model_context_window
        changed = true
      }
      if (keepKeys.size === 0 && isKettuCatalog(nextObj.model_catalog_json)) {
        delete nextObj.model_catalog_json
        changed = true
      }
      if (!changed) return null
      const next = patchToml(before, nextObj)
      return next.endsWith('\n') ? next : `${next}\n`
    },
  })

  return written
}

/**
 * 仅移除 Kettu 写入的终端服务商配置项，保留用户其它配置与注释；修改前自动加密备份。
 */
export async function clearTerminalProviderConfig(params: TerminalClearParams): Promise<boolean> {
  const file = terminalConfigPath(params)
  if (!file) return false
  const providerKey = managedProviderKey(params.providerId)

  const { written } = await params.backups.writeFile({
    agentId: params.agentId,
    file,
    reason: 'clear',
    nextText: (before) => {
      if (!before || before.trim() === '') return null
      switch (params.harnessId) {
        case 'claude-code': {
          const parsed = parseJsoncObject(file, before)
          if (!isObject(parsed.env)) return null
          const managedKeys = [
            'ANTHROPIC_BASE_URL',
            'ANTHROPIC_AUTH_TOKEN',
            'ANTHROPIC_API_KEY',
            'ANTHROPIC_CUSTOM_HEADERS',
            'ANTHROPIC_MODEL',
            'ANTHROPIC_SMALL_FAST_MODEL',
            'CLAUDE_CODE_SUBAGENT_MODEL',
            'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
            'CLAUDE_CODE_AUTO_COMPACT_WINDOW',
          ]
          if (!managedKeys.some((k) => k in (parsed.env as Record<string, unknown>))) return null
          const remaining = Object.keys(parsed.env).filter((k) => !managedKeys.includes(k))
          const changes: { path: string[]; value: unknown }[] =
            remaining.length === 0
              ? [{ path: ['env'], value: undefined }]
              : managedKeys.map((k) => ({ path: ['env', k], value: undefined }))
          return applyJsoncChanges(before, changes)
        }

        case 'codex': {
          const parsed: unknown = parseToml(before)
          if (!isObject(parsed)) return null
          const nextObj: Record<string, unknown> = { ...parsed }
          let changed = false
          if (isObject(nextObj.model_providers) && providerKey in nextObj.model_providers) {
            const providers = { ...(nextObj.model_providers as Record<string, unknown>) }
            delete providers[providerKey]
            if (Object.keys(providers).length === 0) delete nextObj.model_providers
            else nextObj.model_providers = providers
            changed = true
          }
          if (nextObj.model_provider === providerKey) {
            delete nextObj.model_provider
            delete nextObj.model
            delete nextObj.model_context_window
            changed = true
          }
          if (!changed) return null
          setCatalog(nextObj, null)
          const next = patchToml(before, nextObj)
          return next.endsWith('\n') ? next : `${next}\n`
        }

        case 'opencode': {
          const parsed = parseJsoncObject(file, before)
          const providerMap = isObject(parsed.provider) ? parsed.provider : null
          if (!providerMap || !(providerKey in providerMap)) return null
          const changes: { path: string[]; value: unknown }[] = []
          const remaining = Object.keys(providerMap).filter((k) => k !== providerKey)
          if (remaining.length === 0) {
            changes.push({ path: ['provider'], value: undefined })
          } else {
            changes.push({ path: ['provider', providerKey], value: undefined })
          }
          if (typeof parsed.model === 'string' && parsed.model.startsWith(`${providerKey}/`)) {
            changes.push({ path: ['model'], value: undefined })
          }
          if (
            typeof parsed.small_model === 'string' &&
            parsed.small_model.startsWith(`${providerKey}/`)
          ) {
            changes.push({ path: ['small_model'], value: undefined })
          }
          return applyJsoncChanges(before, changes)
        }

        case 'pi': {
          const parsed = parseJsoncObject(file, before)
          const providers = isObject(parsed.providers) ? parsed.providers : null
          if (!providers || !(providerKey in providers)) return null
          const remaining = Object.keys(providers).filter((k) => k !== providerKey)
          const changes: { path: string[]; value: unknown }[] =
            remaining.length === 0
              ? [{ path: ['providers'], value: undefined }]
              : [{ path: ['providers', providerKey], value: undefined }]
          return applyJsoncChanges(before, changes)
        }

        default:
          return null
      }
    },
  })

  return written
}

// --- 外部配置文件只读发现与导入提取 ---

function nonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim())
    return Number.isSafeInteger(num) && num > 0 ? num : null
  }
  return null
}

function readStringMap(value: unknown): Record<string, string> {
  if (!isObject(value)) return {}
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(value)) {
    const key = k.trim()
    const val = nonEmpty(v)
    if (key && val) out[key] = val
  }
  return out
}

function isOfficialAnthropicUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    return parsed.hostname.toLowerCase() === 'api.anthropic.com'
  } catch {
    return false
  }
}

/**
 * The key to tell providers apart by, or null when OpenCode's or Pi's file names a variable, file or
 * command instead of holding the key itself.
 */
function comparableKey(key: string | null): string | null {
  if (key === null) return null
  const reference = /\{(?:env|file):|^[!$]|^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/
  return reference.test(key) ? null : key
}

async function enrichMatch(
  baseUrl: string,
  key: string | null,
  ctx: DiscoverContext,
): Promise<
  Pick<
    DiscoveredConfigProvider,
    'matchedPresetId' | 'matchedPresetName' | 'matchedProviderId' | 'matchedProviderName'
  >
> {
  const existing = await matchExistingProvider(
    baseUrl,
    key,
    ctx.existingProviders,
    ctx.readProviderKey ?? (async () => null),
    ctx.boundProviderIds,
  )
  const preset = matchPresetByEndpoint(baseUrl, ctx.presets)
  return {
    ...(preset ? { matchedPresetId: preset.id, matchedPresetName: preset.name } : {}),
    ...(existing ? { matchedProviderId: existing.id, matchedProviderName: existing.name } : {}),
  }
}

/**
 * 只读扫描智能体配置文件中的第三方模型服务商或本机反代（如 Magpie / CLIProxy / Ollama）。
 * 严禁修改任何外部文件，也严禁因环回地址丢弃令牌或改写鉴权方式。
 */
export async function scanDiscoveredProvidersWithSecrets(
  ctx: DiscoverContext,
): Promise<DiscoveredSecret[]> {
  const p = pathMod(ctx.platform)
  const home = resolveHome(ctx.env, ctx.platform, ctx.home)
  const results: DiscoveredSecret[] = []

  switch (ctx.harnessId) {
    case 'claude-code': {
      const dir =
        ctx.configDir?.trim() ||
        getEnv(ctx.env, 'CLAUDE_CONFIG_DIR', ctx.platform)?.trim() ||
        p.join(home, '.claude')
      const resolvedDir = p.resolve(home, dir)
      for (const name of ['settings.json', 'settings.local.json'] as const) {
        const file = p.join(resolvedDir, name)
        let settings: Record<string, unknown>
        try {
          settings = await readSettings(file)
        } catch {
          continue
        }
        if (!isObject(settings.env)) continue
        const baseUrl = nonEmpty(settings.env.ANTHROPIC_BASE_URL)
        if (!baseUrl || isOfficialAnthropicUrl(baseUrl)) continue

        const authToken = nonEmpty(settings.env.ANTHROPIC_AUTH_TOKEN)
        const apiKey = nonEmpty(settings.env.ANTHROPIC_API_KEY)
        const rawKey = authToken ?? apiKey
        const keyField = authToken ? 'ANTHROPIC_AUTH_TOKEN' : apiKey ? 'ANTHROPIC_API_KEY' : null
        const authKind: ProviderAuthKind = authToken ? 'bearer' : apiKey ? 'x-api-key' : 'none'
        const headers = parseAnthropicCustomHeaders(settings.env.ANTHROPIC_CUSTOM_HEADERS)
        const local = isLoopbackUrl(baseUrl)
        const model = nonEmpty(settings.env.ANTHROPIC_MODEL)
        const fastModel =
          nonEmpty(settings.env.ANTHROPIC_SMALL_FAST_MODEL) ??
          nonEmpty(settings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL)
        const subagentModel = nonEmpty(settings.env.CLAUDE_CODE_SUBAGENT_MODEL)
        const contextWindow = importedClaudeWindow(settings.env, model)
        results.push({
          discovered: {
            id: `claude:${name}`,
            agentId: ctx.agentId,
            harnessId: ctx.harnessId,
            sourceFile: file,
            sourceFileName: name,
            protocol: 'anthropic',
            baseUrl: baseUrl.replace(/\/+$/, ''),
            hostLabel: hostLabelOf(baseUrl),
            endpointField: 'ANTHROPIC_BASE_URL',
            keyField,
            authKind,
            keyFound: rawKey !== null,
            keyLast4: redactKeyLast4(rawKey),
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
            isLocal: local,
            model,
            modelField: model ? 'ANTHROPIC_MODEL' : null,
            fastModel,
            subagentModel,
            contextWindow,
            ...(await enrichMatch(baseUrl, rawKey, ctx)),
          },
          key: rawKey,
        })
      }
      break
    }

    case 'codex': {
      const file = terminalConfigPath(ctx)
      if (!file) break
      const text = await readTextOrEmpty(file)
      if (text.trim() === '') break
      let parsed: unknown
      try {
        parsed = parseToml(text)
      } catch {
        break
      }
      if (!isObject(parsed)) break
      const activeProvider = nonEmpty(parsed.model_provider)
      const defaultModel = nonEmpty(parsed.model)
      const contextWindow = positiveInt(parsed.model_context_window)
      const providers = isObject(parsed.model_providers) ? parsed.model_providers : {}
      for (const [key, entry] of Object.entries(providers)) {
        if (key.startsWith('kettu_') || !isObject(entry)) continue
        const baseUrl = nonEmpty(entry.base_url)
        if (!baseUrl || isOfficialOpenAIEndpoint(baseUrl)) continue

        const wireApi = nonEmpty(entry.wire_api)
        const protocol: ProviderProtocol = wireApi === 'chat' ? 'chat' : 'responses'
        const bearer = nonEmpty(entry.experimental_bearer_token)
        const envKey = nonEmpty(entry.env_key)
        const rawHeaders = readStringMap(entry.http_headers)
        const xApiKey = findHeaderInsensitive(rawHeaders, 'x-api-key')
        const rawKey =
          bearer ?? (envKey ? nonEmpty(getEnv(ctx.env, envKey, ctx.platform)) : null) ?? xApiKey
        const keyField = bearer
          ? 'experimental_bearer_token'
          : envKey
            ? envKey
            : xApiKey
              ? 'http_headers.x-api-key'
              : null
        const authKind: ProviderAuthKind =
          bearer || (envKey && rawKey) ? 'bearer' : xApiKey ? 'x-api-key' : 'none'
        const extraHeaders: Record<string, string> = {}
        for (const [hk, hv] of Object.entries(rawHeaders)) {
          if (authKind === 'x-api-key' && hk.toLowerCase() === 'x-api-key') continue
          extraHeaders[hk] = hv
        }
        const local = isLoopbackUrl(baseUrl)
        const model = activeProvider === key ? defaultModel : null
        results.push({
          discovered: {
            id: `codex:${key}`,
            agentId: ctx.agentId,
            harnessId: ctx.harnessId,
            sourceFile: file,
            sourceFileName: 'config.toml',
            protocol,
            baseUrl: baseUrl.replace(/\/+$/, ''),
            hostLabel: hostLabelOf(baseUrl),
            endpointField: `model_providers.${key}.base_url`,
            keyField,
            authKind,
            keyFound: rawKey !== null,
            keyLast4: redactKeyLast4(rawKey),
            ...(Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
            isLocal: local,
            model,
            modelField: model ? 'model' : null,
            contextWindow: activeProvider === key ? contextWindow : null,
            configKey: key,
            ...(await enrichMatch(baseUrl, rawKey, ctx)),
          },
          key: rawKey,
        })
      }
      break
    }

    case 'opencode': {
      const files = openCodeUserConfigFiles(
        (name) => getEnv(ctx.env, name, ctx.platform),
        home,
        ctx.platform,
      ).filter((file) => !file.endsWith('auth.json'))
      for (const file of files) {
        const text = await readTextOrEmpty(file)
        if (text.trim() === '') continue
        let parsed: Record<string, unknown>
        try {
          parsed = parseJsoncObject(file, text)
        } catch {
          continue
        }
        const providers = isObject(parsed.provider) ? parsed.provider : null
        if (!providers) continue
        const fileName = p.basename(file)
        for (const [key, entry] of Object.entries(providers)) {
          if (key.startsWith('kettu_') || !isObject(entry)) continue
          const options = isObject(entry.options) ? entry.options : null
          const baseUrl = nonEmpty(options?.baseURL)
          if (!baseUrl) continue
          const npm = nonEmpty(entry.npm)
          const protocol: ProviderProtocol = npm?.includes('anthropic')
            ? 'anthropic'
            : npm === '@ai-sdk/openai'
              ? 'responses'
              : 'chat'
          const rawKey = nonEmpty(options?.apiKey)
          const rawHeaders = readStringMap(options?.headers)
          const hasAuthBearer = Boolean(findHeaderInsensitive(rawHeaders, 'authorization'))
          const hasXApiKey = Boolean(findHeaderInsensitive(rawHeaders, 'x-api-key'))
          const authKind: ProviderAuthKind = rawKey
            ? hasAuthBearer
              ? 'bearer'
              : protocol === 'anthropic' || hasXApiKey
                ? 'x-api-key'
                : 'bearer'
            : 'none'
          const local = isLoopbackUrl(baseUrl)
          const models = isObject(entry.models) ? Object.keys(entry.models) : []
          results.push({
            discovered: {
              id: `opencode:${fileName}:${key}`,
              agentId: ctx.agentId,
              harnessId: ctx.harnessId,
              sourceFile: file,
              sourceFileName: fileName,
              protocol,
              baseUrl: baseUrl.replace(/\/+$/, ''),
              hostLabel: hostLabelOf(baseUrl),
              endpointField: `provider.${key}.options.baseURL`,
              keyField: rawKey ? `provider.${key}.options.apiKey` : null,
              authKind,
              keyFound: rawKey !== null,
              keyLast4: redactKeyLast4(rawKey),
              ...(Object.keys(rawHeaders).length > 0 ? { headers: rawHeaders } : {}),
              isLocal: local,
              model: models[0] ?? null,
              modelField: models[0] ? `provider.${key}.models` : null,
              configKey: key,
              ...(await enrichMatch(baseUrl, comparableKey(rawKey), ctx)),
            },
            key: rawKey,
          })
        }
      }
      break
    }

    case 'pi': {
      const file = terminalConfigPath(ctx)
      if (!file) break
      const text = await readTextOrEmpty(file)
      if (text.trim() === '') break
      let parsed: Record<string, unknown>
      try {
        parsed = parseJsoncObject(file, text)
      } catch {
        break
      }
      const providers = isObject(parsed.providers) ? parsed.providers : null
      if (!providers) break
      for (const [key, entry] of Object.entries(providers)) {
        if (key.startsWith('kettu_') || !isObject(entry)) continue
        const baseUrl = nonEmpty(entry.baseUrl)
        if (!baseUrl) continue
        const api = nonEmpty(entry.api)
        const protocol: ProviderProtocol =
          api === 'anthropic-messages'
            ? 'anthropic'
            : api === 'openai-responses'
              ? 'responses'
              : 'chat'
        const rawKey = nonEmpty(entry.apiKey)
        const rawHeaders = readStringMap(entry.headers)
        const authKind: ProviderAuthKind = rawKey
          ? findHeaderInsensitive(rawHeaders, 'authorization')
            ? 'bearer'
            : protocol === 'anthropic' || findHeaderInsensitive(rawHeaders, 'x-api-key')
              ? 'x-api-key'
              : 'bearer'
          : 'none'
        const local = isLoopbackUrl(baseUrl)
        const modelList = Array.isArray(entry.models) ? entry.models : []
        const firstModel =
          modelList.length > 0 && isObject(modelList[0]) ? nonEmpty(modelList[0].id) : null
        results.push({
          discovered: {
            id: `pi:${key}`,
            agentId: ctx.agentId,
            harnessId: ctx.harnessId,
            sourceFile: file,
            sourceFileName: 'models.json',
            protocol,
            baseUrl: baseUrl.replace(/\/+$/, ''),
            hostLabel: hostLabelOf(baseUrl),
            endpointField: `providers.${key}.baseUrl`,
            keyField: rawKey ? `providers.${key}.apiKey` : null,
            authKind,
            keyFound: rawKey !== null,
            keyLast4: redactKeyLast4(rawKey),
            ...(Object.keys(rawHeaders).length > 0 ? { headers: rawHeaders } : {}),
            isLocal: local,
            model: firstModel,
            modelField: firstModel ? `providers.${key}.models` : null,
            configKey: key,
            ...(await enrichMatch(baseUrl, comparableKey(rawKey), ctx)),
          },
          key: rawKey,
        })
      }
      break
    }

    default:
      break
  }

  return results
}

/** 供客户端展示的脱敏配置发现列表（不含任何明文密钥）。 */
export async function discoverConfigProviders(
  ctx: DiscoverContext,
): Promise<DiscoveredConfigProvider[]> {
  const entries = await scanDiscoveredProvidersWithSecrets(ctx)
  return entries.map((entry) => entry.discovered)
}

/** 解析智能体与服务商之间的原生兼容协议；若无兼容端点则抛错。 */
export function requireCompatibleProtocol(
  harnessId: HarnessId,
  provider: ModelProvider,
): ProviderProtocol {
  const check = checkHarnessProviderCompatibility(harnessId, provider.endpoints)
  if (!check.compatible) {
    throw new Error(`${provider.name} has no endpoint compatible with ${harnessId}`)
  }
  return check.protocol
}

/** Resolves a direct or converted route for a harness and provider, throwing when unavailable. */
export function resolveRequiredProviderRoute(
  harnessId: HarnessId,
  provider: ModelProvider,
  binding?: Pick<AgentProviderBinding, 'convert'> | null,
  model?: RouteModel | null,
): Exclude<ProviderRoute, { kind: 'unavailable' }> {
  const route = resolveProviderRoute(harnessId, provider, binding, model)
  if (route.kind === 'unavailable') {
    if (route.reason === 'conversion-disabled') {
      throw new Error(`Protocol conversion is disabled for ${provider.name} on ${harnessId}`)
    }
    throw new Error(`${provider.name} has no endpoint compatible with ${harnessId}`)
  }
  return route
}
