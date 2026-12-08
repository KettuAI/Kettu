// Shared types and pure compatibility rules for choosing model providers per agent and per session.
// Reuses the provider library and gateway contracts from `./providers` and `./gateway`.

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

/** How "Also write to terminal config" authenticates requests from the user's terminal. */
export type TerminalConfigMode = 'gateway' | 'direct'

export interface AgentProviderTerminalConfig {
  enabled: boolean
  mode: TerminalConfigMode
  /** Dedicated gateway key id created for this agent when `mode === 'gateway'`. */
  gatewayKeyId?: string | null
  /** True once Kettu has saved an encrypted backup before modifying the terminal config file. */
  backedUp?: boolean
}

/** One provider attached to an agent, with that agent's model roles and terminal config toggle. */
export interface AgentProviderBinding {
  providerId: string
  mainModel: string
  /** Null or omitted follows `mainModel`. */
  fastModel?: string | null
  /** Null or omitted follows `mainModel`. */
  subagentModel?: string | null
  /** Explicit context window override in tokens; null or omitted uses the model's preset. */
  contextWindow?: number | null
  terminal?: AgentProviderTerminalConfig
}

/** New-session default model/provider choice configured on an agent's page. */
export type AgentDefaultProviderChoice =
  | { kind: 'official'; model?: string | null }
  | { kind: 'provider'; providerId: string; model?: string | null }

/** Persisted per-agent model provider configuration. */
export interface AgentProvidersConfig {
  bindings: AgentProviderBinding[]
  defaultSelection?: AgentDefaultProviderChoice | null
}

/** Input item when setting the selected providers for an agent. */
export interface AgentProviderSelectionInput {
  providerId: string
  mainModel?: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
}

/** Input when updating one provider binding's models, context window, and terminal toggle. */
export interface AgentProviderBindingUpdateInput {
  providerId: string
  mainModel: string
  fastModel?: string | null
  subagentModel?: string | null
  contextWindow?: number | null
  terminal?: { enabled: boolean; mode: TerminalConfigMode }
}

/** Active provider target for a session. */
export type SessionProviderTarget =
  | { kind: 'official' }
  | {
      kind: 'provider'
      providerId: string
      protocol: ProviderProtocol
      model: string
    }

/** How switching from the current session target to a newly picked target behaves. */
export type ProviderSwitchMode =
  | { kind: 'in-place' }
  | { kind: 'same-protocol' }
  | { kind: 'handoff'; reason: 'protocol' | 'thinking-format' | 'official-boundary' }

/** Pending switch scheduled for the next turn of an existing session. */
export interface PendingProviderSwitch {
  target: SessionProviderTarget
  targetProviderName: string
  targetModel: string
  mode: 'same-protocol' | 'handoff'
  reason?: 'protocol' | 'thinking-format' | 'official-boundary'
  /** Previous model choice so the user can undo before sending the next turn. */
  previousTarget: SessionProviderTarget
  previousModelValue: string
}

/** Per-turn routing change reported when a router/aggregator served a different model. */
export interface ServedModelRouteNotice {
  requestedModel: string
  servedModel: string
  providerId: string
  providerName: string
  reason?: string | null
}

/** Gateway or local-provider unavailability notice displayed above the session composer. */
export interface ProviderDownNoticeState {
  kind: 'kettu-gateway' | 'local-gateway'
  providerId: string
  providerName: string
  endpointLabel?: string | null
  message?: string | null
}

/** Native wire protocols each built-in harness adapter speaks directly. */
export const HARNESS_SUPPORTED_PROTOCOLS: Partial<Record<HarnessId, readonly ProviderProtocol[]>> =
  {
    'claude-code': ['anthropic'],
    codex: ['responses'],
    opencode: ['anthropic', 'chat', 'responses'],
    pi: ['anthropic', 'chat', 'responses'],
  }

export function supportedProtocolsForHarness(harnessId: HarnessId): readonly ProviderProtocol[] {
  return HARNESS_SUPPORTED_PROTOCOLS[harnessId] ?? []
}

export function supportsModelProviders(harnessId: HarnessId): boolean {
  return supportedProtocolsForHarness(harnessId).length > 0
}

export type HarnessCompatibilityResult =
  | {
      compatible: true
      /** Wire protocol the harness speaks to Kettu gateway. */
      protocol: ProviderProtocol
      /** True when Kettu gateway translates between `protocol` and `upstreamProtocol`. */
      translated?: boolean
      /** Upstream protocol endpoint selected on the provider (same as `protocol` when native). */
      upstreamProtocol?: ProviderProtocol
    }
  | {
      compatible: false
      availableProtocols: ProviderProtocol[]
      supportedProtocols: readonly ProviderProtocol[]
    }

function pickTranslationUpstream(
  clientProtocol: ProviderProtocol,
  available: readonly ProviderProtocol[],
): ProviderProtocol {
  const prefs: readonly ProviderProtocol[] =
    clientProtocol === 'anthropic'
      ? ['chat', 'responses']
      : clientProtocol === 'responses'
        ? ['chat', 'anthropic']
        : ['responses', 'anthropic']
  for (const candidate of prefs) {
    if (available.includes(candidate)) return candidate
  }
  return available[0]!
}

/**
 * Returns the first protocol that both the harness and the provider support natively
 * (required only for direct terminal config without Kettu gateway), or null if translation is needed.
 */
export function hasNativeHarnessEndpoint(
  harnessId: HarnessId,
  endpoints: ProviderEndpoints,
): ProviderProtocol | null {
  const supported = supportedProtocolsForHarness(harnessId)
  for (const proto of supported) {
    const url = endpoints[proto]
    if (typeof url === 'string' && url.trim() !== '') return proto
  }
  return null
}

/**
 * Picks the preferred wire protocol for a harness and a provider's endpoints.
 * Prefers a native protocol match; when none exists, falls back to Kettu gateway's
 * built-in cross-protocol translation so OpenAI and Anthropic providers work with every harness.
 */
export function checkHarnessProviderCompatibility(
  harnessId: HarnessId,
  endpoints: ProviderEndpoints,
): HarnessCompatibilityResult {
  const supported = supportedProtocolsForHarness(harnessId)
  const available = PROVIDER_PROTOCOLS.filter((proto) => {
    const url = endpoints[proto]
    return typeof url === 'string' && url.trim() !== ''
  })
  if (supported.length === 0 || available.length === 0) {
    return {
      compatible: false,
      availableProtocols: available,
      supportedProtocols: supported,
    }
  }
  for (const proto of supported) {
    if (available.includes(proto)) {
      return {
        compatible: true,
        protocol: proto,
        translated: false,
        upstreamProtocol: proto,
      }
    }
  }
  const clientProtocol = supported[0]!
  return {
    compatible: true,
    protocol: clientProtocol,
    translated: true,
    upstreamProtocol: pickTranslationUpstream(clientProtocol, available),
  }
}

/**
 * Classifies how switching from `current` to `next` inside an already-started session works:
 * - Same provider (or both official): handled directly in place.
 * - Crossing the official subscription boundary on Claude Code / Codex: hand off like an agent switch.
 * - Cross-protocol switches (e.g. Anthropic <-> OpenAI Chat/Responses): always hand off.
 * - Switching away from a reasoning model on Claude Code across Anthropic providers: hand off
 *   because signed/provider-specific thinking blocks break on resume.
 * - Same-protocol compatible switches: take effect on the next turn with a prompt cache rebuild notice.
 */
export function classifyProviderSwitch(params: {
  harnessId: HarnessId
  hasTurns: boolean
  current: SessionProviderTarget
  next: SessionProviderTarget
  /** True when the current session has used a reasoning model whose thinking blocks cannot cross providers. */
  currentHasReasoning?: boolean
  /** Optional provider-declared thinking signature incompatibility flag. */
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

/** Common selectable context window presets (in tokens) for agent provider bindings. */
export const CONTEXT_WINDOW_PRESETS: readonly number[] = [
  64_000, 128_000, 200_000, 256_000, 400_000, 1_000_000,
] as const

/** Formats a token count as a compact label matching the UI ("128K", "256K", "1M"). */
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

/** Formats a provider balance in its own currency (e.g. "¥82.40", "$12.50") without conversion. */
export function formatProviderBalance(balance: ProviderBalance | null | undefined): string | null {
  if (!balance || balance.total === null || !Number.isFinite(balance.total)) return null
  const code = balance.currency.trim().toUpperCase()
  const sym = CURRENCY_SYMBOLS[code]
  const fixed = balance.total.toFixed(2)
  return sym ? `${sym}${fixed}` : `${fixed} ${code}`
}

/** Whether a provider is currently reported as unreachable (e.g. a stopped local gateway). */
export function isProviderUnreachable(provider: Pick<ModelProvider, 'status'>): boolean {
  return provider.status.state === 'unreachable'
}

/** Encodes a provider model choice value for the unified session model menu. */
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
