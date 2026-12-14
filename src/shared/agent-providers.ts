// 按智能体与按会话选用纯静态模型服务商的共享契约与兼容规则。
// 仅直连上游（或用户自用的本地反代如 Magpie / CLIProxy），不包含内置本地网关概念。

import { harnessOf } from './agents'
import { carriedEffort } from './effort'
import {
  modelProtocols,
  PROVIDER_PROTOCOLS,
  providerProtocols,
  type DiscoveredConfigProvider,
  type ModelProvider,
  type ProviderBalance,
  type ProviderBalanceSpec,
  type ProviderEndpoints,
  type ProviderModel,
  type ProviderProtocol,
  type ProviderProtocolTestResult,
  type ProviderStatus,
} from './providers'
import type { AgentId, ConfigOption, HarnessId, SessionProviderView } from './thread'

export type { DiscoveredConfigProvider }

/** “同时写入终端配置”直写状态（写入前自动加密备份原文件）。 */
export interface AgentProviderTerminalConfig {
  enabled: boolean
  /** 一旦 Kettu 在写入前完成过加密备份即为 true。 */
  backedUp?: boolean
}

/** Binding of one model provider to an agent, with optional model roles, terminal write, and conversion toggle. */
export interface AgentProviderBinding {
  providerId: string
  /** Optional legacy main model; omitted when the session model menu chooses directly. */
  mainModel?: string
  /** Optional fast/auxiliary model override; null or omitted follows the session model. */
  fastModel?: string | null
  /** Optional subagent model override; null or omitted follows the session model. */
  subagentModel?: string | null
  /** Explicit context window override in tokens; uses model metadata when null or omitted. */
  contextWindow?: number | null
  terminal?: AgentProviderTerminalConfig
  /** Whether Kettu converts protocols locally when agent and provider differ; defaults to true when absent. */
  convert?: boolean
}

/** 智能体设置页中配置的新建会话默认来源（官方账号或某个已绑定服务商）。 */
export type AgentDefaultProviderChoice =
  | { kind: 'official'; model?: string | null }
  | { kind: 'provider'; providerId: string; model?: string | null }

/** 每个智能体持久化的模型服务商配置。 */
export interface AgentProvidersConfig {
  bindings: AgentProviderBinding[]
  defaultSelection?: AgentDefaultProviderChoice | null
  /** When true, official/native login and models are hidden and sessions never fall back to them. */
  officialDisabled?: boolean
}

/** Input item for replacing an agent's selected providers. */
export interface AgentProviderSelectionInput {
  providerId: string
  mainModel?: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  convert?: boolean
}

/** Input for updating a single agent-provider binding. */
export interface AgentProviderBindingUpdateInput {
  providerId: string
  mainModel?: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  terminal?: { enabled: boolean }
  convert?: boolean
}

/** 会话当前激活的提供方目标。 */
export type SessionProviderTarget =
  | { kind: 'official' }
  | {
      kind: 'provider'
      providerId: string
      protocol: ProviderProtocol
      model: string
    }

/** 已开始会话中从当前目标切换到新目标时的衔接方式。 */
export type ProviderSwitchMode =
  | { kind: 'in-place' }
  | { kind: 'same-protocol' }
  | { kind: 'handoff'; reason: 'protocol' | 'thinking-format' | 'official-boundary' }

/** 预约在下一轮发送时生效的服务商切换状态。 */
export interface PendingProviderSwitch {
  target: SessionProviderTarget
  targetProviderName: string
  targetModel: string
  mode: 'same-protocol' | 'handoff'
  reason?: 'protocol' | 'thinking-format' | 'official-boundary'
  /** 切换前的目标，便于用户在发出下一轮前撤销。 */
  previousTarget: SessionProviderTarget
  previousModelValue: string
}

/** 本机反代不可达时展示在输入框上方的轻量提示状态。 */
export interface ProviderDownNoticeState {
  kind: 'local-proxy'
  providerId: string
  providerName: string
  endpointLabel?: string | null
  message?: string | null
}

/** 各内置智能体适配器原生支持的静态直连协议列表。 */
export const HARNESS_SUPPORTED_PROTOCOLS: Partial<Record<HarnessId, readonly ProviderProtocol[]>> =
  {
    'claude-code': ['anthropic'],
    codex: ['responses'],
    opencode: ['anthropic', 'chat', 'responses'],
    pi: ['anthropic', 'chat', 'responses'],
    deepseek: ['chat', 'responses', 'anthropic'],
    gemini: ['gemini'],
  }

export function supportedProtocolsForHarness(harnessId: HarnessId): readonly ProviderProtocol[] {
  return HARNESS_SUPPORTED_PROTOCOLS[harnessId] ?? []
}

export function supportsModelProviders(harnessId: HarnessId): boolean {
  return supportedProtocolsForHarness(harnessId).length > 0
}

/** Harnesses whose terminal configuration file Kettu can write and clear for a provider binding. */
export const TERMINAL_CONFIG_HARNESSES: readonly HarnessId[] = [
  'claude-code',
  'codex',
  'opencode',
  'pi',
]

export function supportsTerminalProviderConfig(harnessId: HarnessId): boolean {
  return TERMINAL_CONFIG_HARNESSES.includes(harnessId)
}

export type HarnessCompatibilityResult =
  | { compatible: true; protocol: ProviderProtocol }
  | {
      compatible: false
      availableProtocols: ProviderProtocol[]
      supportedProtocols: readonly ProviderProtocol[]
    }

/** 为智能体与服务商端点挑选最优先的原生兼容协议。 */
export function checkHarnessProviderCompatibility(
  harnessId: HarnessId,
  endpoints: ProviderEndpoints,
): HarnessCompatibilityResult {
  const supported = supportedProtocolsForHarness(harnessId)
  const available = PROVIDER_PROTOCOLS.filter((proto) => {
    const url = endpoints[proto]
    return typeof url === 'string' && url.trim() !== ''
  })
  for (const proto of supported) {
    if (available.includes(proto)) {
      return { compatible: true, protocol: proto }
    }
  }
  return {
    compatible: false,
    availableProtocols: available,
    supportedProtocols: supported,
  }
}

/** Upstream conversion order for each target protocol when its native endpoint is unavailable. */
export const PROTOCOL_CONVERSION_PREFERENCE: Record<ProviderProtocol, readonly ProviderProtocol[]> =
  {
    anthropic: ['gemini', 'chat', 'responses'],
    // Gemini first: its native endpoint keeps thought signatures on tool calls.
    responses: ['gemini', 'chat', 'anthropic'],
    gemini: ['chat', 'anthropic', 'responses'],
    chat: ['anthropic', 'responses', 'gemini'],
  }

/** Upstream conversion preference for harnesses that only speak one native protocol. */
export const CONVERSION_UPSTREAM_PREFERENCE: Partial<
  Record<
    HarnessId,
    {
      agentProtocol: ProviderProtocol
      upstreams: readonly ProviderProtocol[]
    }
  >
> = {
  'claude-code': {
    agentProtocol: 'anthropic',
    upstreams: PROTOCOL_CONVERSION_PREFERENCE.anthropic,
  },
  // Gemini first: its native endpoint keeps thought signatures on tool calls.
  codex: {
    agentProtocol: 'responses',
    upstreams: PROTOCOL_CONVERSION_PREFERENCE.responses,
  },
  gemini: {
    agentProtocol: 'gemini',
    upstreams: PROTOCOL_CONVERSION_PREFERENCE.gemini,
  },
}

/**
 * When `protocol` did not probe `ok` directly, picks the preferred `ok` upstream protocol that
 * Kettu's local protocol bridge will convert through, carrying that upstream's measured latency.
 * Returns null when `protocol` is already directly `ok` or no other protocol probed `ok`.
 */
export function resolveConvertedProtocolProbe(
  protocol: ProviderProtocol,
  results: Partial<Record<ProviderProtocol, ProviderProtocolTestResult>> | null | undefined,
): { upstream: ProviderProtocol; latencyMs: number | null } | null {
  if (!results) return null
  if (results[protocol]?.status === 'ok') return null
  for (const upstream of PROTOCOL_CONVERSION_PREFERENCE[protocol]) {
    const candidate = results[upstream]
    if (candidate?.status === 'ok') {
      return { upstream, latencyMs: candidate.latencyMs }
    }
  }
  return null
}

/**
 * Filters configured protocols against the latest probe results: when at least one configured
 * protocol probed `ok`, protocols whose latest probe returned `unsupported` or `error` are
 * skipped so routing uses verified endpoints (or converts through them) instead of failing paths.
 */
function usableProviderProtocols(
  provider: Pick<ModelProvider, 'endpoints'> & {
    status?: Pick<ProviderStatus, 'protocols'> | null
  },
  model?: Pick<ProviderModel, 'protocols'> | null,
): ProviderProtocol[] {
  const configured = model ? modelProtocols(provider, model) : providerProtocols(provider)
  const probed = provider.status?.protocols
  if (!probed) return configured

  const hasAnyProbedOk = providerProtocols(provider).some((proto) => probed[proto]?.status === 'ok')
  if (!hasAnyProbedOk) return configured

  return configured.filter((proto) => {
    const status = probed[proto]?.status
    return status !== 'error' && status !== 'unsupported'
  })
}

/** Whether protocol conversion is enabled for a binding (defaults to true when absent). */
export function isProviderConversionEnabled(
  binding?: Pick<AgentProviderBinding, 'convert'> | null,
): boolean {
  return binding?.convert !== false
}

export type ProviderRouteUnavailableReason =
  'unsupported-agent' | 'no-endpoints' | 'conversion-disabled' | 'no-compatible-protocol'

export type ProviderRoute =
  | {
      kind: 'direct'
      protocol: ProviderProtocol
    }
  | {
      kind: 'convert'
      /** Protocol spoken between the agent process and Kettu's local bridge. */
      agentProtocol: ProviderProtocol
      /** Protocol spoken between Kettu's local bridge and the upstream provider. */
      upstreamProtocol: ProviderProtocol
    }
  | {
      kind: 'unavailable'
      reason: ProviderRouteUnavailableReason
      /** Set when `reason === 'conversion-disabled'`. */
      agentProtocol?: ProviderProtocol
      /** Set when `reason === 'conversion-disabled'`. */
      upstreamProtocol?: ProviderProtocol
      availableProtocols: ProviderProtocol[]
      supportedProtocols: readonly ProviderProtocol[]
    }

/**
 * Resolves how an agent reaches a model provider:
 * - `direct` whenever the agent and provider share a native protocol (unchanged direct path);
 * - `convert` when protocols differ, the harness has a supported conversion path (Claude Code
 *   prefers Gemini, OpenAI Chat, then Responses; Codex prefers Gemini, OpenAI Chat, then
 *   Anthropic; Gemini CLI prefers OpenAI Chat, Anthropic, then Responses), and the binding has
 *   conversion enabled (default true);
 * - `unavailable` with a structured reason otherwise.
 */
export function resolveProviderRoute(
  agent: AgentId | HarnessId,
  provider: Pick<ModelProvider, 'endpoints'> & {
    status?: Pick<ProviderStatus, 'protocols'> | null
  },
  binding?: Pick<AgentProviderBinding, 'convert'> | null,
  model?: Pick<ProviderModel, 'protocols'> | null,
): ProviderRoute {
  const harnessId = harnessOf(agent)
  const supported = supportedProtocolsForHarness(harnessId)
  const available = usableProviderProtocols(provider, model)

  if (supported.length === 0) {
    return {
      kind: 'unavailable',
      reason: 'unsupported-agent',
      availableProtocols: available,
      supportedProtocols: supported,
    }
  }

  for (const proto of supported) {
    if (available.includes(proto)) {
      return { kind: 'direct', protocol: proto }
    }
  }

  if (available.length === 0) {
    return {
      kind: 'unavailable',
      reason: 'no-endpoints',
      availableProtocols: available,
      supportedProtocols: supported,
    }
  }

  const conversion = CONVERSION_UPSTREAM_PREFERENCE[harnessId]
  if (conversion) {
    for (const upstreamProtocol of conversion.upstreams) {
      if (!available.includes(upstreamProtocol)) continue
      if (!isProviderConversionEnabled(binding)) {
        return {
          kind: 'unavailable',
          reason: 'conversion-disabled',
          agentProtocol: conversion.agentProtocol,
          upstreamProtocol,
          availableProtocols: available,
          supportedProtocols: supported,
        }
      }
      return {
        kind: 'convert',
        agentProtocol: conversion.agentProtocol,
        upstreamProtocol,
      }
    }
  }

  return {
    kind: 'unavailable',
    reason: 'no-compatible-protocol',
    availableProtocols: available,
    supportedProtocols: supported,
  }
}

/** Returns whether `agent` has at least one bound provider with a usable route. */
export function hasUsableBoundProvider(
  agent: AgentId | HarnessId,
  config: Pick<AgentProvidersConfig, 'bindings'> | null | undefined,
  providers: readonly (Pick<ModelProvider, 'id' | 'endpoints'> & {
    status?: Pick<ProviderStatus, 'protocols'> | null
  })[],
): boolean {
  const harnessId = harnessOf(agent)
  if (!supportsModelProviders(harnessId)) return false
  if (!config || config.bindings.length === 0) return false
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  for (const binding of config.bindings) {
    const provider = byId.get(binding.providerId)
    if (!provider) continue
    if (resolveProviderRoute(harnessId, provider, binding).kind !== 'unavailable') {
      return true
    }
  }
  return false
}

/** Returns the upstream protocol used by a resolved route, or null when unavailable. */
export function routeUpstreamProtocol(route: ProviderRoute): ProviderProtocol | null {
  if (route.kind === 'direct') return route.protocol
  if (route.kind === 'convert') return route.upstreamProtocol
  return null
}

/**
 * Classifies how a mid-session provider switch takes effect:
 * - Before the first turn, or within the same provider / official account: in-place.
 * - Switching back from a provider to the official subscription on Claude Code / Codex: handoff
 *   as a change of agent.
 * - Switching to any provider (from official or another provider, including across protocols):
 *   next-turn respawn and resume.
 */
export function classifyProviderSwitch(params: {
  harnessId: HarnessId
  hasTurns: boolean
  current: SessionProviderTarget
  next: SessionProviderTarget
  /** Kept for caller compatibility; cross-provider switches now take effect next turn. */
  currentHasReasoning?: boolean
  /** Kept for caller compatibility; cross-provider switches now take effect next turn. */
  incompatibleThinking?: boolean
}): ProviderSwitchMode {
  const { harnessId, hasTurns, current, next } = params
  if (!hasTurns) return { kind: 'in-place' }
  if (current.kind === 'official' && next.kind === 'official') {
    return { kind: 'in-place' }
  }
  if (
    current.kind === 'provider' &&
    next.kind === 'provider' &&
    current.providerId === next.providerId
  ) {
    return { kind: 'in-place' }
  }
  if (current.kind === 'provider' && next.kind === 'official') {
    if (harnessId === 'claude-code' || harnessId === 'codex') {
      return { kind: 'handoff', reason: 'official-boundary' }
    }
    return { kind: 'same-protocol' }
  }
  return { kind: 'same-protocol' }
}

/** 智能体服务商绑定中常用的上下文窗口预设档位（单位：token）。 */
export const CONTEXT_WINDOW_PRESETS: readonly number[] = [
  64_000, 128_000, 200_000, 256_000, 400_000, 1_000_000,
] as const

/** 将 token 数格式化为界面紧凑标签（如 "128K"、"256K"、"1M"）。 */
export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return ''
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) {
    return `${tokens / 1_000_000}M`
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`
  }
  return String(Math.round(tokens))
}

const CURRENCY_SYMBOLS: Record<string, string> = {
  CNY: '¥',
  RMB: '¥',
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
}

/**
 * Whether a provider's balance entry reflects an API key's quota limit rather than the
 * upstream account balance. Falls back to `unlimited` and gateway reader ids for cached entries
 * persisted before `scope` was recorded.
 */
export function isProviderKeyQuota(
  balance: ProviderBalance | null | undefined,
  balanceSpec?: ProviderBalanceSpec | null,
): boolean {
  if (balance?.scope === 'key') return true
  if (balance?.scope === 'account') return false
  if (balance?.unlimited) return true
  return balanceSpec?.reader === 'new-api' || balanceSpec?.reader === 'sub2api'
}

/** Format a provider balance in its own currency without exchange conversion. */
export function formatProviderBalance(
  balance: ProviderBalance | null | undefined,
  unlimitedLabel?: string,
): string | null {
  if (!balance || balance.error) return null
  if (balance.unlimited) return unlimitedLabel ?? '∞'
  if (balance.total === null || !Number.isFinite(balance.total)) return null
  const code = balance.currency.trim().toUpperCase()
  const sym = CURRENCY_SYMBOLS[code]
  const fixed = balance.total.toFixed(2)
  return sym ? `${sym}${fixed}` : `${fixed} ${code}`
}

/** 服务商当前是否处于不可达状态（例如本机反代未启动）。 */
export function isProviderUnreachable(provider: Pick<ModelProvider, 'status'>): boolean {
  return provider.status.state === 'unreachable'
}

/** 统一会话模型菜单中用于编码服务商模型选项的前缀。 */
const PROVIDER_CHOICE_PREFIX = 'kettu-provider:'

export function encodeProviderModelChoice(providerId: string, modelId: string): string {
  return `${PROVIDER_CHOICE_PREFIX}${encodeURIComponent(providerId)}/${modelId}`
}

export function decodeProviderModelChoice(
  value: string,
): { providerId: string; modelId: string } | null {
  if (!value.startsWith(PROVIDER_CHOICE_PREFIX)) return null
  const rest = value.slice(PROVIDER_CHOICE_PREFIX.length)
  const slash = rest.indexOf('/')
  if (slash <= 0 || slash === rest.length - 1) return null
  try {
    const providerId = decodeURIComponent(rest.slice(0, slash))
    const modelId = rest.slice(slash + 1)
    if (!providerId || !modelId) return null
    return { providerId, modelId }
  } catch {
    return null
  }
}

export interface AgentProviderImportResult {
  provider: ModelProvider
  config: AgentProvidersConfig
}

export interface SessionProviderSwitchResult {
  applied: 'in-place' | 'next-turn'
  provider: SessionProviderView | null
  /** 为 true 表示当前会话正在执行回合，切换已预约挂起，将在当前回合结束后自动生效。 */
  pending?: boolean
}

/** 判断两个会话模型服务商视图是否指向同一提供方与同一模型（均为空时也视为相同）。 */
export function sameSessionProvider(
  a: SessionProviderView | null | undefined,
  b: SessionProviderView | null | undefined,
): boolean {
  const left = a ?? null
  const right = b ?? null
  if (left === null && right === null) return true
  if (left === null || right === null) return false
  return left.providerId === right.providerId && left.model === right.model
}

const CODEX_EFFORT_LEVELS: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]
const CODEX_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh']
const CLAUDE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
const CLAUDE_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max']
const PI_EFFORT_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const PI_DEFAULT_EFFORT_LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high']
const OPENCODE_EFFORT_LEVELS: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const OPENCODE_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max']

function capitalizeEffort(level: string): string {
  return level.charAt(0).toUpperCase() + level.slice(1)
}

/** Returns the harness's `thought_level` config option id when custom provider effort is supported. */
export function providerEffortOptionId(harnessId: HarnessId): string | null {
  switch (harnessId) {
    case 'codex':
      return 'reasoning_effort'
    case 'claude-code':
      return 'effort'
    case 'pi':
      return 'thought_level'
    case 'opencode':
      return 'effort'
    default:
      return null
  }
}

/**
 * Resolves the tunable reasoning effort levels for a model from a custom provider on a given harness.
 * Returns `[]` when the model explicitly declares `reasoning: false` or the harness has no tunable effort.
 */
export function providerModelEffortLevels(
  harnessId: HarnessId,
  model?: Pick<ProviderModel, 'id' | 'reasoning' | 'reasoningLevels'> | null,
): string[] {
  if (model?.reasoning === false) return []

  const normalize = (
    raw: readonly string[],
    allowed: readonly string[],
    remap?: Readonly<Record<string, string>>,
  ): string[] => {
    const out: string[] = []
    for (const item of raw) {
      const mapped = remap?.[item] ?? item
      if (allowed.includes(mapped) && !out.includes(mapped)) out.push(mapped)
    }
    return out
  }

  switch (harnessId) {
    case 'codex': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, CODEX_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      return [...CODEX_DEFAULT_EFFORT_LEVELS]
    }
    case 'claude-code': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, CLAUDE_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      return [...CLAUDE_DEFAULT_EFFORT_LEVELS]
    }
    case 'pi': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, PI_EFFORT_LEVELS, {
          none: 'off',
        })
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...PI_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'opencode': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, OPENCODE_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...OPENCODE_DEFAULT_EFFORT_LEVELS]
      return []
    }
    default:
      return []
  }
}

/**
 * Builds a `thought_level` `ConfigOption` for a third-party provider model on `harnessId`,
 * carrying `currentValue` when supported (or lowering to the nearest supported tier).
 */
export function buildProviderEffortOption(
  harnessId: HarnessId,
  model?: Pick<ProviderModel, 'id' | 'reasoning' | 'reasoningLevels'> | null,
  currentValue?: string | null,
): ConfigOption | null {
  const optionId = providerEffortOptionId(harnessId)
  if (!optionId) return null
  const levels = providerModelEffortLevels(harnessId, model)
  if (levels.length === 0) return null
  const carried = currentValue ? carriedEffort(levels, currentValue) : null
  const value = carried ?? (levels.includes('medium') ? 'medium' : levels[0]!)
  return {
    id: optionId,
    name: harnessId === 'codex' ? 'Reasoning effort' : harnessId === 'pi' ? 'Thinking' : 'Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: levels.map((level) => ({
      value: level,
      name: harnessId === 'pi' ? `Thinking: ${level}` : capitalizeEffort(level),
    })),
  }
}

export interface AgentProvidersApi {
  listAll(): Promise<Partial<Record<AgentId, AgentProvidersConfig>>>
  get(agentId: AgentId): Promise<AgentProvidersConfig>
  setSelected(
    agentId: AgentId,
    selections: AgentProviderSelectionInput[],
  ): Promise<AgentProvidersConfig>
  updateBinding(
    agentId: AgentId,
    binding: AgentProviderBindingUpdateInput,
  ): Promise<AgentProvidersConfig>
  disconnect(agentId: AgentId, providerId: string): Promise<AgentProvidersConfig>
  setDefault(
    agentId: AgentId,
    choice: AgentDefaultProviderChoice | null,
  ): Promise<AgentProvidersConfig>
  setOfficialDisabled(agentId: AgentId, disabled: boolean): Promise<AgentProvidersConfig>
  discover(agentId: AgentId): Promise<DiscoveredConfigProvider[]>
  importDiscovered(input: {
    agentId: AgentId
    discoveredId: string
    name: string
  }): Promise<AgentProviderImportResult>
  onChanged(listener: (agentId: AgentId) => void): () => void
}
