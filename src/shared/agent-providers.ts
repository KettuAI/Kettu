// 按智能体与按会话选用纯静态模型服务商的共享契约与兼容规则。
// 仅直连上游（或用户自用的本地反代如 Magpie / CLIProxy），不包含内置本地网关概念。

import {
  PROVIDER_PROTOCOLS,
  type DiscoveredConfigProvider,
  type ModelProvider,
  type ProviderBalance,
  type ProviderEndpoints,
  type ProviderProtocol,
} from './providers'
import type { AgentId, HarnessId, SessionProviderView } from './thread'

export type { DiscoveredConfigProvider }

/** “同时写入终端配置”直写状态（写入前自动加密备份原文件）。 */
export interface AgentProviderTerminalConfig {
  enabled: boolean
  /** 一旦 Kettu 在写入前完成过加密备份即为 true。 */
  backedUp?: boolean
}

/** 绑定到单个智能体的服务商条目，包含模型角色映射与终端配置直写开关。 */
export interface AgentProviderBinding {
  providerId: string
  mainModel: string
  /** 为 null 或省略时跟随 mainModel。 */
  fastModel?: string | null
  /** 为 null 或省略时跟随 mainModel。 */
  subagentModel?: string | null
  /** 显式覆盖的上下文窗口（token 数）；为 null 或省略时使用模型预设。 */
  contextWindow?: number | null
  terminal?: AgentProviderTerminalConfig
}

/** 智能体设置页中配置的新建会话默认来源（官方账号或某个已绑定服务商）。 */
export type AgentDefaultProviderChoice =
  | { kind: 'official'; model?: string | null }
  | { kind: 'provider'; providerId: string; model?: string | null }

/** 每个智能体持久化的模型服务商配置。 */
export interface AgentProvidersConfig {
  bindings: AgentProviderBinding[]
  defaultSelection?: AgentDefaultProviderChoice | null
}

/** 批量设置智能体已选服务商时的入参项。 */
export interface AgentProviderSelectionInput {
  providerId: string
  mainModel?: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
}

/** 更新单个服务商绑定的模型、上下文窗口与终端配置开关时的入参。 */
export interface AgentProviderBindingUpdateInput {
  providerId: string
  mainModel: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  terminal?: { enabled: boolean }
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
  }

export function supportedProtocolsForHarness(harnessId: HarnessId): readonly ProviderProtocol[] {
  return HARNESS_SUPPORTED_PROTOCOLS[harnessId] ?? []
}

export function supportsModelProviders(harnessId: HarnessId): boolean {
  return supportedProtocolsForHarness(harnessId).length > 0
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

/**
 * 判定已有会话中从 `current` 切换到 `next` 的策略：
 * - 首轮未发或同服务商（含同为官方）：原地直接切换；
 * - Claude Code / Codex 跨越官方订阅与第三方服务商边界：按跨智能体交接新建原生会话；
 * - 跨协议切换（如 Anthropic <-> OpenAI Chat/Responses）：交接新建原生会话；
 * - Claude Code 使用思考模型后跨 Anthropic 服务商切换：因思考签名不跨家兼容，交接新建原生会话；
 * - 同协议兼容切换：下一轮生效并提示重建提示词缓存。
 */
export function classifyProviderSwitch(params: {
  harnessId: HarnessId
  hasTurns: boolean
  current: SessionProviderTarget
  next: SessionProviderTarget
  /** 当前会话是否使用过带签名思考块的推理模型。 */
  currentHasReasoning?: boolean
  /** 服务商声明的思考签名不兼容标记（可选）。 */
  incompatibleThinking?: boolean
}): ProviderSwitchMode {
  const { harnessId, hasTurns, current, next, currentHasReasoning, incompatibleThinking } = params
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
  if (current.kind === 'official' || next.kind === 'official') {
    if (harnessId === 'claude-code' || harnessId === 'codex') {
      return { kind: 'handoff', reason: 'official-boundary' }
    }
    return { kind: 'same-protocol' }
  }
  if (current.protocol !== next.protocol) {
    return { kind: 'handoff', reason: 'protocol' }
  }
  if (incompatibleThinking) {
    return { kind: 'handoff', reason: 'thinking-format' }
  }
  if (
    harnessId === 'claude-code' &&
    currentHasReasoning &&
    current.providerId !== next.providerId
  ) {
    return { kind: 'handoff', reason: 'thinking-format' }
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

/** 按服务商原币种格式化余额（如 "¥82.40"、"$12.50"），不做汇率换算。 */
export function formatProviderBalance(balance: ProviderBalance | null | undefined): string | null {
  if (!balance || balance.total === null || !Number.isFinite(balance.total)) return null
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
  discover(agentId: AgentId): Promise<DiscoveredConfigProvider[]>
  importDiscovered(input: {
    agentId: AgentId
    discoveredId: string
    name: string
  }): Promise<AgentProviderImportResult>
  onChanged(listener: (agentId: AgentId) => void): () => void
}
