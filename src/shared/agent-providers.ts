// 按智能体与按会话选用纯静态模型服务商的共享契约与兼容规则。
// 仅直连上游（或用户自用的本地反代如 Magpie / CLIProxy），不包含内置本地网关概念。

import { canonicalClaudeModel, harnessOf } from './agents'
import { documentedClaudeEfforts } from './claude-efforts'
import { applyRememberedEffort, carriedEffort, modelHasNoLevels } from './effort'
import {
  hasOwnLevels,
  listedByOpenCode,
  providerStartLevels,
  type EffortProvider,
} from './provider-start-levels'
import {
  defaultProviderModelId,
  isLoopbackUrl,
  modelProtocols,
  PROVIDER_PROTOCOLS,
  providerModelsCleared,
  providerProtocols,
  splitGeminiEndpoint,
  type DiscoveredConfigProvider,
  type ModelProvider,
  type ProviderAuthKind,
  type ProviderBalance,
  type ProviderBalanceSpec,
  type ProviderEndpoints,
  type ProviderModel,
  type ProviderModelSelection,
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
  /**
   * Turned on by a version that did so for every provider, not by the user, so nothing automatic
   * picks from it. No longer set.
   */
  auto?: boolean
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
  /** Chosen model option value sent to the host on handoff to the agent's own account. */
  targetModelValue?: string
  /** Config option ID for `targetModelValue` from the options the picker showed. */
  targetModelOptionId?: string
  /** Non-model option edits staged while a handoff to the agent's own account is pending. */
  targetOptions?: Record<string, string | boolean>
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
    goose: ['chat', 'responses', 'anthropic', 'gemini'],
    'fast-agent': ['chat', 'responses', 'anthropic'],
    codewhale: ['chat', 'responses', 'anthropic'],
    deepagents: ['anthropic', 'responses'],
    poolside: ['chat'],
    dirac: ['chat'],
    sigit: ['chat'],
    glm: ['chat'],
    kilo: ['anthropic', 'chat', 'responses'],
    junie: ['chat', 'responses', 'anthropic', 'gemini'],
    'mistral-vibe': ['chat', 'responses', 'anthropic'],
    codebuddy: ['chat', 'responses'],
    minion: ['chat'],
    omp: ['anthropic', 'chat', 'responses', 'gemini'],
    vtcode: ['chat', 'responses', 'anthropic', 'gemini'],
    qoder: ['chat', 'responses', 'anthropic', 'gemini'],
    'qoder-cn': ['chat', 'responses', 'anthropic', 'gemini'],
    'crow-cli': ['chat'],
    dimcode: ['chat', 'responses', 'anthropic', 'gemini'],
    kimchi: ['chat', 'responses', 'anthropic', 'gemini'],
    muse: ['responses'],
    trae: ['chat', 'responses', 'anthropic', 'gemini'],
    // It has no Gemini endpoint of its own; a Gemini provider reaches it through the bridge.
    zcode: ['chat', 'responses', 'anthropic'],
    // The SDK has a provider for each protocol; its ACP fallback cannot take a model API.
    cline: ['chat', 'responses', 'anthropic', 'gemini'],
    // Its gateway settings take a Gemini or an OpenAI chat endpoint; others go through the bridge.
    antigravity: ['gemini', 'chat'],
    copilot: ['chat', 'responses', 'anthropic'],
    qwen: ['chat', 'responses', 'anthropic', 'gemini'],
    // Its Responses wire is reached only on the vendor's own endpoints, and a Gemini key goes in
    // the address instead of a header.
    stakpak: ['anthropic', 'chat'],
    grok: ['chat', 'responses', 'anthropic'],
    minimax: ['anthropic', 'chat', 'responses', 'gemini'],
    kimi: ['anthropic', 'chat', 'responses', 'gemini'],
    droid: ['anthropic', 'responses', 'chat'],
    // Its Anthropic transport needs a package that Hermes installs on first use, which a session on
    // a model API never may; an Anthropic or Gemini provider goes through the bridge.
    hermes: ['chat', 'responses'],
  }

/** What a harness can send on one protocol on its own, from its own settings. */
export interface HarnessProtocolLimits {
  /** The auth schemes it sends; a Gemini endpoint always takes `x-goog-api-key`. */
  auth: readonly ProviderAuthKind[]
  /** Whether a provider's custom headers can be added to its requests, or which sets can be. */
  headers: boolean | ((headers: Readonly<Record<string, string>>) => boolean)
  /** Whether it can be pointed at the endpoint; any when absent. */
  endpoint?: (url: string) => boolean
}

const BEARER: readonly ProviderAuthKind[] = ['bearer', 'none']
const X_API_KEY: readonly ProviderAuthKind[] = ['x-api-key', 'none']
const ANY_AUTH: readonly ProviderAuthKind[] = ['bearer', 'x-api-key', 'none']

/** Goose reads its headers from one `Name=Value,Name=Value` variable, so a comma ends a header. */
function noCommas(headers: Readonly<Record<string, string>>): boolean {
  return Object.entries(headers).every(
    ([name, value]) => !name.includes(',') && !value.includes(','),
  )
}

/**
 * CodeBuddy and Muse Code take their headers from one variable with a header on each line, and
 * set the authorization ones themselves.
 */
function lineHeaders(headers: Readonly<Record<string, string>>): boolean {
  return Object.entries(headers).every(
    ([name, value]) =>
      /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) &&
      !['authorization', 'x-request-id'].includes(name.toLowerCase()) &&
      !/[\r\n]/.test(value),
  )
}

/** OMP replaces a header's value that names a variable of its environment with that variable's value. */
function noEnvNames(headers: Readonly<Record<string, string>>): boolean {
  return Object.values(headers).every((value) => !/^[A-Z_][A-Z0-9_]*$/.test(value))
}

/** Junie expands `${NAME}` in a header's value, so a value that holds one cannot be sent as it is. */
function noReferences(headers: Readonly<Record<string, string>>): boolean {
  return Object.values(headers).every((value) => !value.includes('${'))
}

/**
 * Kimchi runs a header value that starts with `!` as a command, and replaces one that is the name
 * of a variable, written with a `$`, by what the variable holds.
 */
function noKimchiExpansion(headers: Readonly<Record<string, string>>): boolean {
  return Object.values(headers).every(
    (value) => !value.startsWith('!') && !/^\$[A-Za-z_]/.test(value),
  )
}

/** Whether Antigravity's gateway takes an endpoint at this address: `https`, or `http` on this computer. */
export function agyTakesGateway(url: string): boolean {
  try {
    const { protocol } = new URL(url)
    return protocol === 'https:' || (protocol === 'http:' && isLoopbackUrl(url))
  } catch {
    return false
  }
}

/** Copilot takes its headers from one variable with a header on each line, and sets the authorization itself. */
function copilotHeaders(headers: Readonly<Record<string, string>>): boolean {
  return (
    lineHeaders(headers) && Object.keys(headers).every((name) => name.toLowerCase() !== 'x-api-key')
  )
}

/** Qwen Code expands `$NAME` and `${NAME}` in a header's value from its environment. */
function noDollar(headers: Readonly<Record<string, string>>): boolean {
  return Object.values(headers).every((value) => !value.includes('$'))
}

/** Whether an endpoint URL carries no query string, for harnesses whose URL joining drops or mangles one. */
function noQuery(url: string): boolean {
  try {
    return new URL(url.trim()).search === ''
  } catch {
    return true
  }
}

/**
 * Goose carries OpenAI query parameters on `OPENAI_BASE_PATH` (resolved via `Url::join`), except
 * when the query string ends with `/` (which Goose's path normalization trims) or a Chat query
 * contains `/responses` (which Goose classifies as the Responses wire).
 */
function gooseOpenAiEndpoint(url: string, protocol: 'chat' | 'responses'): boolean {
  try {
    const { search } = new URL(url.trim())
    if (!search) return true
    if (search.endsWith('/')) return false
    if (protocol === 'chat' && search.toLowerCase().includes('/responses')) return false
    return true
  } catch {
    return true
  }
}

/**
 * Harnesses whose own settings cannot express every provider on every protocol. A provider the
 * harness cannot carry exactly, with another auth scheme or custom headers, is reached through
 * Kettu's protocol bridge instead, which sends them upstream and gives the harness only a
 * session token. A harness or protocol left out here sends everything a provider has.
 */
export const HARNESS_PROTOCOL_LIMITS: Partial<
  Record<HarnessId, Partial<Record<ProviderProtocol, HarnessProtocolLimits>>>
> = {
  goose: {
    chat: {
      auth: BEARER,
      headers: noCommas,
      endpoint: (url) => gooseOpenAiEndpoint(url, 'chat'),
    },
    responses: {
      auth: BEARER,
      headers: noCommas,
      endpoint: (url) => gooseOpenAiEndpoint(url, 'responses'),
    },
    anthropic: { auth: X_API_KEY, headers: false, endpoint: noQuery },
    // Goose's Google provider adds `v1beta` to the host itself (via `Url::join`, which drops queries).
    gemini: {
      auth: ['bearer', 'x-api-key', 'none'],
      headers: false,
      endpoint: (url) =>
        noQuery(url) && splitGeminiEndpoint(url).version.toLowerCase() === 'v1beta',
    },
  },
  'fast-agent': {
    chat: { auth: BEARER, headers: true },
    responses: { auth: BEARER, headers: true },
    anthropic: { auth: X_API_KEY, headers: true },
  },
  codewhale: {
    chat: { auth: BEARER, headers: true },
    responses: { auth: BEARER, headers: true },
    anthropic: { auth: X_API_KEY, headers: true },
  },
  deepagents: {
    anthropic: { auth: BEARER, headers: false },
    responses: { auth: BEARER, headers: false },
  },
  junie: {
    chat: { auth: ANY_AUTH, headers: noReferences },
    responses: { auth: ANY_AUTH, headers: noReferences },
    anthropic: { auth: ANY_AUTH, headers: noReferences },
    gemini: { auth: ANY_AUTH, headers: noReferences },
  },
  // Its Anthropic adapter sends only `x-api-key`; the OpenAI ones take either scheme.
  'mistral-vibe': {
    chat: { auth: ANY_AUTH, headers: true },
    responses: { auth: ANY_AUTH, headers: true },
    anthropic: { auth: X_API_KEY, headers: true },
  },
  // It sends its key as a bearer token, and a header the launch adds as well.
  omp: {
    chat: { auth: ANY_AUTH, headers: noEnvNames },
    responses: { auth: ANY_AUTH, headers: noEnvNames },
    anthropic: { auth: ANY_AUTH, headers: noEnvNames },
    gemini: { auth: ANY_AUTH, headers: noEnvNames },
  },
  // It sends its key as both `Authorization: Bearer` and `x-api-key`.
  codebuddy: {
    chat: { auth: ANY_AUTH, headers: lineHeaders },
    responses: { auth: ANY_AUTH, headers: lineHeaders },
  },
  // VT Code has no setting for headers, and each of its providers sends its own auth scheme.
  vtcode: {
    chat: { auth: BEARER, headers: false },
    responses: { auth: BEARER, headers: false },
    anthropic: { auth: X_API_KEY, headers: false },
    gemini: { auth: ANY_AUTH, headers: false },
  },
  // Qoder's provider settings have a key and an auth scheme, and no headers.
  qoder: {
    chat: { auth: ANY_AUTH, headers: false },
    responses: { auth: ANY_AUTH, headers: false },
    anthropic: { auth: ANY_AUTH, headers: false },
    gemini: { auth: ANY_AUTH, headers: false },
  },
  'qoder-cn': {
    chat: { auth: ANY_AUTH, headers: false },
    responses: { auth: ANY_AUTH, headers: false },
    anthropic: { auth: ANY_AUTH, headers: false },
    gemini: { auth: ANY_AUTH, headers: false },
  },
  // DimCode sends a bearer key on the OpenAI protocols, or the header its credential names.
  dimcode: {
    chat: { auth: ANY_AUTH, headers: true },
    responses: { auth: ANY_AUTH, headers: true },
    anthropic: { auth: X_API_KEY, headers: true },
    // It adds `v1beta` to the host itself.
    gemini: {
      auth: ANY_AUTH,
      headers: true,
      endpoint: (url) =>
        noQuery(url) && splitGeminiEndpoint(url).version.toLowerCase() === 'v1beta',
    },
  },
  // It sends a bearer key on the OpenAI protocols and its own header on the others, and the other
  // scheme as well when a provider needs it.
  kimchi: {
    chat: { auth: ANY_AUTH, headers: noKimchiExpansion },
    responses: { auth: ANY_AUTH, headers: noKimchiExpansion },
    anthropic: { auth: ANY_AUTH, headers: noKimchiExpansion },
    gemini: { auth: ANY_AUTH, headers: noKimchiExpansion },
  },
  // Muse Code speaks Responses only, with a bearer key.
  muse: { responses: { auth: BEARER, headers: lineHeaders } },
  // Each of TRAE's model blocks sends its protocol's own auth scheme, and has no setting for
  // headers that keeps their values out of the arguments.
  trae: {
    chat: { auth: BEARER, headers: false },
    responses: { auth: BEARER, headers: false },
    anthropic: { auth: X_API_KEY, headers: false },
    gemini: { auth: ANY_AUTH, headers: false },
  },
  // crow-cli's OpenAI client sends a bearer key and has no setting for headers.
  'crow-cli': { chat: { auth: BEARER, headers: false } },
  // Minion's OpenAI client has no setting for headers.
  minion: { chat: { auth: BEARER, headers: false } },
  // Copilot sends a bearer key or the header a provider names on the OpenAI protocols, and
  // `x-api-key` or a bearer token on Anthropic's.
  copilot: {
    chat: { auth: ANY_AUTH, headers: copilotHeaders },
    responses: { auth: ANY_AUTH, headers: copilotHeaders },
    anthropic: { auth: ANY_AUTH, headers: copilotHeaders },
  },
  // Qwen Code sends a bearer key, with the header a provider names added to it.
  qwen: {
    chat: { auth: ANY_AUTH, headers: noDollar },
    responses: { auth: ANY_AUTH, headers: noDollar },
    anthropic: { auth: ANY_AUTH, headers: noDollar },
    gemini: {
      auth: ANY_AUTH,
      headers: noDollar,
      // It joins the version to the host itself.
      endpoint: (url) =>
        noQuery(url) && splitGeminiEndpoint(url).version.toLowerCase() === 'v1beta',
    },
  },
  // Grok sends a bearer key, and the header a provider names as well, on every backend.
  grok: {
    chat: { auth: ANY_AUTH, headers: true },
    responses: { auth: ANY_AUTH, headers: true },
    anthropic: { auth: ANY_AUTH, headers: true },
  },
  // MiniMax Code sends a bearer key on the OpenAI protocols and its own header on the others.
  minimax: {
    chat: { auth: BEARER, headers: true },
    responses: { auth: BEARER, headers: true },
    anthropic: { auth: X_API_KEY, headers: true },
    gemini: { auth: ANY_AUTH, headers: true },
  },
  // Kimi Code takes its headers from one variable with a header on each line, never the
  // authorization, and adds the version of a Gemini endpoint itself.
  kimi: {
    chat: { auth: BEARER, headers: lineHeaders },
    responses: { auth: BEARER, headers: lineHeaders },
    anthropic: { auth: X_API_KEY, headers: lineHeaders },
    gemini: {
      auth: ANY_AUTH,
      headers: lineHeaders,
      endpoint: (url) =>
        noQuery(url) && splitGeminiEndpoint(url).version.toLowerCase() === 'v1beta',
    },
  },
  // Factory Droid sends a bearer key on the OpenAI protocols and its own header, or a bearer token,
  // on Anthropic's, and expands `${NAME}` in a header's value.
  droid: {
    chat: { auth: BEARER, headers: noReferences },
    responses: { auth: BEARER, headers: noReferences },
    anthropic: { auth: ANY_AUTH, headers: noReferences },
  },
  // Hermes sends a bearer key, adds the headers a provider names, and expands `${NAME}` in every
  // value of its config.
  hermes: {
    chat: { auth: BEARER, headers: noReferences },
    responses: { auth: BEARER, headers: noReferences },
  },
  // Stakpak's providers send their own scheme and have no setting for headers.
  stakpak: {
    anthropic: { auth: X_API_KEY, headers: false },
    chat: { auth: BEARER, headers: false },
  },
  poolside: { chat: { auth: BEARER, headers: false } },
  dirac: { chat: { auth: BEARER, headers: false } },
  sigit: { chat: { auth: BEARER, headers: false } },
  // Its gateway sends a bearer key or any header, and adds the API version to the address itself.
  antigravity: {
    gemini: {
      auth: ANY_AUTH,
      headers: true,
      endpoint: (url) =>
        noQuery(url) && agyTakesGateway(url) && splitGeminiEndpoint(url).version === 'v1beta',
    },
    // Its client adds `/v1/chat/completions`, so an address that does not end in `/v1` is not one.
    chat: {
      auth: ANY_AUTH,
      headers: true,
      endpoint: (url) => agyTakesGateway(url) && /\/v1$/.test(url.trim().replace(/\/+$/, '')),
    },
  },
}

/** Harnesses that reach every provider through the protocol bridge, never directly. */
export const BRIDGED_HARNESSES: ReadonlySet<HarnessId> = new Set<HarnessId>(['glm'])

/**
 * Stakpak picks the provider of a request from the model's name, byte for byte and in this order,
 * and any name that matches none of them goes to its own service, so a provider's model is only
 * reachable on the protocol its name selects.
 */
function stakpakWire(modelId: string): ProviderProtocol | null {
  if (modelId.startsWith('anthropic/') || modelId.includes('claude')) return 'anthropic'
  if (modelId.startsWith('openai/') || modelId.includes('gpt')) return 'chat'
  return null
}

/**
 * Harnesses that run a model on the protocol its name selects, not the one a provider offers:
 * they hold only the models that name can reach on the protocol. A model outside them is not
 * offered, and is reached on the one protocol its name selects, through the bridge when the
 * provider does not speak it.
 */
const HARNESS_MODEL_WIRES: Partial<
  Record<HarnessId, (modelId: string) => ProviderProtocol | null>
> = { stakpak: stakpakWire }

/**
 * The protocols `harnessId` takes `modelId` on: all of its own, or, for a harness that routes a
 * model by its name, the one that name selects (none when it selects none it speaks).
 */
export function protocolsForModel(
  harnessId: HarnessId,
  modelId?: string | null,
): readonly ProviderProtocol[] {
  const supported = supportedProtocolsForHarness(harnessId)
  const wire = HARNESS_MODEL_WIRES[harnessId]
  if (!wire || !modelId) return supported
  const selected = wire(modelId)
  return selected && supported.includes(selected) ? [selected] : []
}

/** Harnesses that never convert protocols: a provider must offer one of their own. */
const DIRECT_ONLY_HARNESSES: ReadonlySet<HarnessId> = new Set<HarnessId>([
  'opencode',
  'pi',
  'deepseek',
])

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

/** What a route is resolved for beside the harness: a model, whose protocols and name may narrow it. */
export type RouteModel = Pick<ProviderModel, 'protocols'> & Partial<Pick<ProviderModel, 'id'>>

/** The model to resolve a route for: its entry, or only its name when the provider's list lacks it. */
export function routeModelOf(
  provider: Pick<ModelProvider, 'models'>,
  modelId: string | null | undefined,
): RouteModel | null {
  if (!modelId) return null
  return provider.models.find((model) => model.id === modelId) ?? { id: modelId }
}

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

/** Whether `harnessId` sends `provider`'s auth scheme and headers unchanged on `protocol`. */
function carriesProvider(
  harnessId: HarnessId,
  protocol: ProviderProtocol,
  provider: Partial<Pick<ModelProvider, 'authKind' | 'headers'>> & Pick<ModelProvider, 'endpoints'>,
): boolean {
  const limits = HARNESS_PROTOCOL_LIMITS[harnessId]?.[protocol]
  if (!limits) return true
  const endpoint = provider.endpoints[protocol]
  if (limits.endpoint && endpoint && !limits.endpoint(endpoint)) return false
  if (protocol !== 'gemini' && provider.authKind && !limits.auth.includes(provider.authKind)) {
    return false
  }
  const headers = provider.headers ?? {}
  if (Object.keys(headers).length === 0) return true
  return typeof limits.headers === 'function' ? limits.headers(headers) : limits.headers
}

/**
 * How a harness reaches a provider it cannot take directly: through the bridge on the first of
 * its own protocols the provider also offers, which changes nothing in the request, else on its
 * first protocol, with the upstream the bridge converts to taken in conversion order.
 */
function conversionPlan(
  supported: readonly ProviderProtocol[],
  available: readonly ProviderProtocol[],
): { agentProtocol: ProviderProtocol; upstreamProtocol: ProviderProtocol } | null {
  const shared = supported.find((proto) => available.includes(proto))
  if (shared) return { agentProtocol: shared, upstreamProtocol: shared }
  const agentProtocol = supported[0]
  if (!agentProtocol) return null
  const upstreamProtocol = PROTOCOL_CONVERSION_PREFERENCE[agentProtocol].find((proto) =>
    available.includes(proto),
  )
  return upstreamProtocol ? { agentProtocol, upstreamProtocol } : null
}

/**
 * Resolves how an agent reaches a model provider:
 * - `direct` whenever the agent and provider share a native protocol the agent sends the
 *   provider's auth scheme and headers on (unchanged direct path);
 * - `convert` through the local bridge when protocols differ, or when the agent cannot send the
 *   provider's auth scheme or headers itself, or always for a bridged harness, and the binding
 *   has conversion enabled (default true). Claude Code prefers Gemini, OpenAI Chat, then
 *   Responses upstream; Codex Gemini, OpenAI Chat, then Anthropic; Gemini CLI OpenAI Chat,
 *   Anthropic, then Responses;
 * - `unavailable` with a structured reason otherwise.
 */
export function resolveProviderRoute(
  agent: AgentId | HarnessId,
  provider: Pick<ModelProvider, 'endpoints'> &
    Partial<Pick<ModelProvider, 'authKind' | 'headers'>> & {
      status?: Pick<ProviderStatus, 'protocols'> | null
    },
  binding?: Pick<AgentProviderBinding, 'convert'> | null,
  model?: RouteModel | null,
): ProviderRoute {
  const harnessId = harnessOf(agent)
  const supported = protocolsForModel(harnessId, model?.id)
  const available = usableProviderProtocols(provider, model)

  if (supported.length === 0) {
    return {
      kind: 'unavailable',
      reason: supportsModelProviders(harnessId) ? 'no-compatible-protocol' : 'unsupported-agent',
      availableProtocols: available,
      supportedProtocols: supported,
    }
  }

  if (!BRIDGED_HARNESSES.has(harnessId)) {
    for (const proto of supported) {
      if (available.includes(proto) && carriesProvider(harnessId, proto, provider)) {
        return { kind: 'direct', protocol: proto }
      }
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

  const conversion = DIRECT_ONLY_HARNESSES.has(harnessId)
    ? null
    : conversionPlan(supported, available)
  if (conversion) {
    // A pass-through on one protocol converts nothing, so the binding's switch does not apply.
    const converts = conversion.agentProtocol !== conversion.upstreamProtocol
    if (converts && !isProviderConversionEnabled(binding)) {
      return {
        kind: 'unavailable',
        reason: 'conversion-disabled',
        agentProtocol: conversion.agentProtocol,
        upstreamProtocol: conversion.upstreamProtocol,
        availableProtocols: available,
        supportedProtocols: supported,
      }
    }
    return {
      kind: 'convert',
      agentProtocol: conversion.agentProtocol,
      upstreamProtocol: conversion.upstreamProtocol,
    }
  }

  return {
    kind: 'unavailable',
    reason: 'no-compatible-protocol',
    availableProtocols: available,
    supportedProtocols: supported,
  }
}

/** The agent's default source, left out when it is a provider that offers no model any more. */
export function effectiveDefaultSelection(
  config: AgentProvidersConfig | null | undefined,
  providers: readonly (Pick<ModelProvider, 'id'> & Partial<ProviderModelSelection>)[],
): AgentProvidersConfig['defaultSelection'] {
  const selection = config?.defaultSelection
  if (selection?.kind !== 'provider') return selection
  const provider = providers.find((p) => p.id === selection.providerId)
  return provider && providerModelsCleared(provider) ? undefined : selection
}

/** Returns whether `agent` has at least one bound provider with a usable route and a model. */
export function hasUsableBoundProvider(
  agent: AgentId | HarnessId,
  config: Pick<AgentProvidersConfig, 'bindings'> | null | undefined,
  providers: readonly (Pick<ModelProvider, 'id' | 'endpoints'> &
    Partial<ProviderModelSelection> & {
      status?: Pick<ProviderStatus, 'protocols'> | null
    })[],
): boolean {
  const harnessId = harnessOf(agent)
  if (!supportsModelProviders(harnessId)) return false
  if (!config || config.bindings.length === 0) return false
  const byId = new Map(providers.map((provider) => [provider.id, provider]))
  for (const binding of config.bindings) {
    const provider = byId.get(binding.providerId)
    if (!provider || providerModelsCleared(provider)) continue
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
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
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

/**
 * Format a provider balance in its own currency without exchange conversion. One whose last read
 * failed keeps the amount read before, so show when that was beside it.
 */
export function formatProviderBalance(
  balance: ProviderBalance | null | undefined,
  unlimitedLabel?: string,
): string | null {
  if (!balance) return null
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

/**
 * Points every reference to a model provider in stored data at its new id: `providerId` fields and
 * encoded model choices, also those that are keys. Returns `value` itself when it holds none.
 */
export function moveProviderRefs<T>(value: T, fromId: string, toId: string): T {
  const fromPrefix = encodeProviderModelChoice(fromId, '')
  const visit = (node: unknown): unknown => {
    if (typeof node === 'string') {
      return node.startsWith(fromPrefix)
        ? encodeProviderModelChoice(toId, node.slice(fromPrefix.length))
        : node
    }
    if (Array.isArray(node)) {
      const next = node.map(visit)
      return next.some((item, index) => item !== node[index]) ? next : node
    }
    if (typeof node !== 'object' || node === null) return node
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(node)) {
      const at = visit(key) as string
      next[at] = key === 'providerId' && item === fromId ? toId : visit(item)
      if (at !== key || next[at] !== item) changed = true
    }
    return changed ? next : node
  }
  return visit(value) as T
}

/** How much of a binding is the user's own: all of it, settings on one added by default, or none. */
function ownChoice(binding: AgentProviderBinding): number {
  if (!binding.auto) return 2
  const { mainModel, fastModel, subagentModel, contextWindow, convert, terminal } = binding
  const set = mainModel || fastModel || subagentModel || contextWindow || terminal?.enabled
  return set || convert !== undefined ? 1 : 0
}

/**
 * Leaves one binding for each provider id, the user's own rather than one added by default, where
 * it stood. Providers that only share a name or an address are different ones and all stay.
 */
export function mergeProviderBindings(
  bindings: readonly AgentProviderBinding[],
): AgentProviderBinding[] {
  const kept = new Map<string, AgentProviderBinding>()
  for (const binding of bindings) {
    const other = kept.get(binding.providerId)
    if (!other || ownChoice(binding) > ownChoice(other)) kept.set(binding.providerId, binding)
  }
  return bindings.filter((binding) => kept.get(binding.providerId) === binding)
}

const HERMES_KETTU_MODEL_PREFIX = 'custom:kettu:'
/** The one model in the config of a Kimi Code process that runs on a model provider. */
export const KIMI_KETTU_MODEL = 'kettu-model'

/**
 * Whether a raw model identifier comes from a Kettu-managed synthetic provider injection
 * (e.g. `kettu_*` for Pi/OpenCode/Codex/DeepSeek, `custom:kettu:*` for Hermes, `custom:kettu`
 * for Junie/ZCode, `custom:kettu-*` for Droid, `kettu-model` for Kimi Code) rather than an
 * agent's own native catalog.
 */
export function isKettuManagedModelValue(value: string): boolean {
  const lower = value.trim().toLowerCase()
  return (
    lower.startsWith('kettu_') ||
    lower === 'custom:kettu' ||
    lower === KIMI_KETTU_MODEL ||
    lower.startsWith(HERMES_KETTU_MODEL_PREFIX) ||
    lower.startsWith('custom:kettu-')
  )
}

/**
 * Whether a model choice comes from a Kettu-managed synthetic provider injection, matching both
 * synthetic value prefixes (`kettu_*`, `custom:kettu:*`, etc.) and Hermes's temporary mirrored
 * provider group (`group: "kettu"`).
 */
export function isKettuManagedModelChoice(choice: {
  value: string
  group?: string | null
}): boolean {
  if (isKettuManagedModelValue(choice.value)) return true
  return choice.group?.trim().toLowerCase() === 'kettu'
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
const CLAUDE_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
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
const DIRAC_EFFORT_LEVELS: readonly string[] = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
const DIRAC_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const DEEPSEEK_EFFORT_LEVELS: readonly string[] = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const DEEPSEEK_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max']
const JUNIE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh']
const JUNIE_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const CODEBUDDY_EFFORT_LEVELS: readonly string[] = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const CODEBUDDY_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const QODER_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max']
const QODER_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const DIMCODE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const THREE_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const GROK_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'xhigh']
const GROK_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const KIMCHI_EFFORT_LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh']
const KIMCHI_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']
const VIBE_EFFORT_LEVELS: readonly string[] = ['off', 'low', 'medium', 'high', 'max']
const VIBE_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max']
const HERMES_EFFORT_LEVELS: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]
const HERMES_DEFAULT_EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high']

/**
 * Built-in Antigravity (`agy`) gateway models whose `-<level>` variants `agy` groups under the
 * bare model id, strips back to that bare id on upstream requests, and maps to real
 * `thinkingLevel` / `reasoning_effort` parameters. Any other model or suffix is forwarded verbatim
 * on the wire (e.g. `gpt-5.2-high` or `gemini-4-neon-max`), which upstream APIs reject.
 */
const ANTIGRAVITY_CATALOG_EFFORT_LEVELS: Readonly<Record<string, readonly string[]>> = {
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-hydrogen': ['low', 'medium', 'high', 'xhigh'],
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-argon': ['low', 'medium', 'high'],
  'gemini-3.8-flash': ['low', 'medium', 'high'],
}

/**
 * Returns the ordered effort levels that Antigravity (`agy`) natively supports as `-<level>`
 * gateway variants for `modelId` while stripping the suffix back to the bare `modelId` on
 * upstream requests, or an empty array when `modelId` is outside `agy`'s stripped catalog.
 */
export function antigravityCatalogEffortLevels(
  modelId: string | null | undefined,
): readonly string[] {
  if (!modelId) return []
  return ANTIGRAVITY_CATALOG_EFFORT_LEVELS[modelId.trim()] ?? []
}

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
    case 'antigravity':
      return 'thought_level'
    case 'omp':
      return 'thinking'
    case 'opencode':
    case 'kilo':
      return 'effort'
    case 'deepseek':
      return 'effort'
    case 'dirac':
      return 'reasoning_effort'
    case 'junie':
      return 'effort'
    case 'mistral-vibe':
      return 'thinking'
    case 'codebuddy':
      return 'thought_level'
    case 'qoder':
    case 'qoder-cn':
    case 'qwen':
    case 'grok':
      return 'reasoning_effort'
    case 'minimax':
      return 'thinkingEffort'
    case 'kimi':
      return 'thinking'
    case 'droid':
    case 'hermes':
      return 'reasoning_effort'
    case 'dimcode':
      return 'thought_level'
    case 'kimchi':
      return 'reasoning_effort'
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
      // A gateway lists Claude's own models by their names, mostly without their levels.
      const documented = documentedClaudeEfforts(model?.id)
      return documented?.length ? documented : [...CLAUDE_DEFAULT_EFFORT_LEVELS]
    }
    case 'pi':
    case 'omp': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, PI_EFFORT_LEVELS, {
          none: 'off',
        })
        if (levels.length > 0) return levels
      }
      return [...(harnessId === 'omp' ? PI_EFFORT_LEVELS : PI_DEFAULT_EFFORT_LEVELS)]
    }
    case 'opencode':
    case 'kilo': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, OPENCODE_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...OPENCODE_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'deepseek': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, DEEPSEEK_EFFORT_LEVELS, {
          none: 'off',
        })
        // dsh-llm-pi-ai rejects reasoningEfforts dicts with no level beyond "off".
        if (levels.some((level) => level !== 'off')) return levels
        if (levels.length > 0) return []
      }
      if (model?.reasoning === true) return [...DEEPSEEK_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'dirac': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, DIRAC_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...DIRAC_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'junie': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, JUNIE_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...JUNIE_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'codebuddy': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, CODEBUDDY_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...CODEBUDDY_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'qoder':
    case 'qoder-cn':
    case 'qwen': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, QODER_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...QODER_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'kimchi': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, KIMCHI_EFFORT_LEVELS, { none: 'off' })
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...KIMCHI_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'dimcode': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, DIMCODE_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...DIMCODE_EFFORT_LEVELS]
      return []
    }
    case 'grok': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, GROK_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...GROK_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'minimax':
    case 'kimi':
    case 'droid': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, THREE_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...THREE_EFFORT_LEVELS]
      return []
    }
    case 'mistral-vibe': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, VIBE_EFFORT_LEVELS, { none: 'off' })
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...VIBE_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'hermes': {
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, HERMES_EFFORT_LEVELS)
        if (levels.length > 0) return levels
      }
      if (model?.reasoning === true) return [...HERMES_DEFAULT_EFFORT_LEVELS]
      return []
    }
    case 'antigravity': {
      const catalog = antigravityCatalogEffortLevels(model?.id)
      if (catalog.length < 2) return []
      if (model?.reasoningLevels && model.reasoningLevels.length > 0) {
        const levels = normalize(model.reasoningLevels, catalog)
        // agy only groups >= 2 `-<level>` gateway variants under the bare model id to expose thought_level.
        return levels.length >= 2 ? levels : []
      }
      return [...catalog]
    }
    default:
      return []
  }
}

/** A `select` config option with an explicit list of choices. */
export type SelectConfigOption = ConfigOption & {
  type: 'select'
  choices: NonNullable<ConfigOption['choices']>
}

const NON_TUNABLE_EFFORT_VALUES: ReadonlySet<string> = new Set(['', 'none', 'off', 'default'])

/**
 * Whether a list of reasoning effort values includes at least one tunable tier beyond placeholder
 * or disabled entries (`none`, `off`, `default`).
 */
export function hasUsableEffortLevels(levels: readonly string[] | null | undefined): boolean {
  if (!levels || levels.length === 0) return false
  return levels.some((level) => !NON_TUNABLE_EFFORT_VALUES.has(level.trim().toLowerCase()))
}

/**
 * Whether a cached or reported `thought_level` option exposes at least one tunable effort choice
 * beyond placeholder/disabled values (`none`, `off`, `default`). Prevents a cached single-choice
 * `none` entry in `agent-options.json` from blocking fallback effort synthesis for custom provider
 * models.
 */
export function hasUsableEffortChoices(
  option: ConfigOption | null | undefined,
): option is SelectConfigOption {
  if (!option || option.type !== 'select' || !option.choices || option.choices.length === 0) {
    return false
  }
  return option.choices.some(
    (choice) => !NON_TUNABLE_EFFORT_VALUES.has(choice.value.trim().toLowerCase()),
  )
}

const CLAUDE_PROVIDER_DEFAULT_EFFORT: readonly [pattern: RegExp, level: string][] = [
  [/(opus|sonnet|haiku)-5-5/, 'medium'],
  [/fable-5-2/, 'medium'],
  [/opus-4-7/, 'xhigh'],
]

/** The choice of an agent that picks the level itself while none is chosen. */
const UNSET_EFFORT = 'default'

function defaultProviderEffort(
  harnessId: HarnessId,
  model: Pick<ProviderModel, 'id'> | null | undefined,
  levels: readonly string[],
): string {
  if (levels.includes(UNSET_EFFORT)) return UNSET_EFFORT
  if (harnessId === 'claude-code') {
    const normalized = model?.id ? canonicalClaudeModel(model.id).replace(/[\s.]+/g, '-') : ''
    const documented =
      (normalized
        ? CLAUDE_PROVIDER_DEFAULT_EFFORT.find(([pattern]) => pattern.test(normalized))?.[1]
        : undefined) ?? 'high'
    const carried = carriedEffort(levels, documented)
    if (carried) return carried
  }
  return levels.includes('medium')
    ? 'medium'
    : (levels.find((level) => !NON_TUNABLE_EFFORT_VALUES.has(level)) ?? levels[0]!)
}

/**
 * Builds a `thought_level` `ConfigOption` for a third-party provider model on `harnessId`,
 * carrying `currentValue` when supported (or lowering to the nearest supported tier). OpenCode is
 * sent no level until one is chosen and then runs at its own, which only its session can tell, so
 * its option has a choice for that, as the ones its sessions report do.
 */
export function buildProviderEffortOption(
  harnessId: HarnessId,
  model?: Pick<ProviderModel, 'id' | 'reasoning' | 'reasoningLevels'> | null,
  currentValue?: string | null,
  levels: readonly string[] = providerModelEffortLevels(harnessId, model),
): ConfigOption | null {
  const optionId = providerEffortOptionId(harnessId)
  if (!optionId) return null
  if (levels.length === 0) return null
  const offered =
    harnessId === 'opencode' && !levels.includes(UNSET_EFFORT) ? [UNSET_EFFORT, ...levels] : levels
  const carried = currentValue ? carriedEffort(offered, currentValue) : null
  const value = carried ?? defaultProviderEffort(harnessId, model, offered)
  return {
    id: optionId,
    name: harnessId === 'codex' ? 'Reasoning effort' : harnessId === 'pi' ? 'Thinking' : 'Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: offered.map((level) => ({ value: level, name: capitalizeEffort(level) })),
  }
}

export interface ResolveProviderEffortParams {
  harnessId: HarnessId | null
  providerView: SessionProviderView | null
  providerRecord: EffortProvider | undefined
  knownLevels: Readonly<Record<string, ConfigOption>> | undefined
  fallbackOption: SelectConfigOption | undefined
  pickedValue: string | undefined
  rememberedEfforts?: Readonly<Record<string, string>>
  /**
   * The options an open session reported, when the levels are for that session as it runs. It takes
   * no other levels, so its own show whatever the provider or another session lists for the model.
   */
  sessionConfig?: readonly ConfigOption[]
}

/**
 * Resolves the effective `thought_level` select option for a model:
 * - Official/built-in models (`providerView === null`) return `fallbackOption` untouched.
 * - An open session that reported its options (`sessionConfig`) shows its own levels.
 * - Custom provider models with `reasoning: false` return `undefined`.
 * - Custom provider models with explicit `reasoningLevels` always synthesize from those levels.
 * - Pi's come from what its launch sets, OpenCode's from its earlier session on the same model.
 * - Otherwise reuses cached `knownLevels[model]` only when it exposes usable tunable levels
 *   (ignoring empty or single-choice `none`/`off`/`default` placeholders), falling back to
 *   `buildProviderEffortOption`.
 */
export function stripHermesKettuPrefix(modelId: string): string {
  return modelId.toLowerCase().startsWith(HERMES_KETTU_MODEL_PREFIX)
    ? modelId.slice(HERMES_KETTU_MODEL_PREFIX.length)
    : modelId
}

function findKnownProviderLevels(
  knownLevels: Readonly<Record<string, ConfigOption>> | undefined,
  harnessId: HarnessId,
  modelId: string,
): ConfigOption | undefined {
  if (!knownLevels) return undefined
  const direct = knownLevels[modelId]
  if (direct) return direct
  if (harnessId === 'hermes') {
    const bare = stripHermesKettuPrefix(modelId)
    if (bare !== modelId && knownLevels[bare]) return knownLevels[bare]
    const prefixed = `${HERMES_KETTU_MODEL_PREFIX}${bare}`
    if (knownLevels[prefixed]) return knownLevels[prefixed]
    for (const [key, option] of Object.entries(knownLevels)) {
      if (
        key.toLowerCase().startsWith(HERMES_KETTU_MODEL_PREFIX) &&
        key.slice(HERMES_KETTU_MODEL_PREFIX.length) === bare
      ) {
        return option
      }
    }
  }
  return undefined
}

export function resolveProviderEffortOption({
  harnessId,
  providerView,
  providerRecord,
  knownLevels,
  fallbackOption,
  pickedValue,
  rememberedEfforts,
  sessionConfig,
}: ResolveProviderEffortParams): SelectConfigOption | undefined {
  if (!harnessId || !providerView) return fallbackOption
  if (sessionConfig?.some((o) => o.category === 'model' || o.category === 'thought_level')) {
    return findSelectByCategory(sessionConfig, 'thought_level')
  }
  const lookupModel =
    harnessId === 'hermes' ? stripHermesKettuPrefix(providerView.model) : providerView.model
  const modelMeta =
    providerRecord?.models.find((m) => m.id === providerView.model || m.id === lookupModel) ?? null
  if (modelMeta?.reasoning === false) return undefined
  const fallbackValue =
    hasUsableEffortChoices(fallbackOption) && fallbackOption.value !== undefined
      ? String(fallbackOption.value)
      : undefined
  const effectivePicked = pickedValue ?? (rememberedEfforts ? undefined : fallbackValue)
  let resolved: SelectConfigOption | undefined
  // These take the levels Kettu starts them with, not what they listed for an official model.
  if (
    harnessId !== 'claude-code' &&
    harnessId !== 'deepseek' &&
    harnessId !== 'antigravity' &&
    harnessId !== 'pi' &&
    !hasOwnLevels(modelMeta)
  ) {
    const known =
      harnessId === 'opencode'
        ? listedByOpenCode(providerView, knownLevels)
        : findKnownProviderLevels(knownLevels, harnessId, providerView.model)
    if (hasUsableEffortChoices(known)) {
      const carried = effectivePicked
        ? carriedEffort(
            known.choices.map((c) => c.value),
            effectivePicked,
          )
        : null
      resolved = { ...known, value: carried ?? String(known.value) }
    }
  }
  if (!resolved) {
    const startLevels =
      harnessId === 'pi'
        ? providerStartLevels(harnessId, providerView, providerRecord, undefined)
        : undefined
    const built = buildProviderEffortOption(
      harnessId,
      modelMeta ?? { id: providerView.model },
      effectivePicked,
      startLevels,
    )
    resolved = built?.type === 'select' && built.choices ? (built as SelectConfigOption) : undefined
  }
  if (pickedValue !== undefined) return resolved
  const key = encodeProviderModelChoice(providerView.providerId, providerView.model)
  return applyRememberedEffort(resolved, rememberedEfforts, key)
}

export interface ResolvePickerEffortParams extends ResolveProviderEffortParams {
  isBotMode: boolean
  officialDisabled?: boolean
}

/** Resolves `thought_level` for `AgentModelPicker` in both Bot and session/new-session modes. */
export function resolvePickerEffortOption({
  isBotMode,
  harnessId,
  providerView,
  providerRecord,
  knownLevels,
  fallbackOption,
  pickedValue,
  rememberedEfforts,
  sessionConfig,
  officialDisabled = false,
}: ResolvePickerEffortParams): SelectConfigOption | undefined {
  const effectiveFallback =
    officialDisabled || (isBotMode && providerView !== null) ? undefined : fallbackOption
  return resolveProviderEffortOption({
    harnessId,
    providerView,
    providerRecord,
    knownLevels,
    fallbackOption: effectiveFallback,
    pickedValue,
    rememberedEfforts: isBotMode ? undefined : rememberedEfforts,
    sessionConfig,
  })
}

/**
 * Resolves the effort value to persist when picking a custom provider model in Bot mode,
 * preserving or carrying down `wantedEffort` across the model's resolved effort choices and
 * clearing it when the target model does not support reasoning effort.
 */
export function resolveBotPickedProviderEffort({
  harnessId,
  providerView,
  providerRecord,
  knownLevels,
  wantedEffort,
}: {
  harnessId: HarnessId | null
  providerView: SessionProviderView
  providerRecord: Pick<ModelProvider, 'models'> | undefined
  knownLevels: Readonly<Record<string, ConfigOption>> | undefined
  wantedEffort: string | null | undefined
}): string | null {
  if (!wantedEffort) return null
  const effortOpt = resolveProviderEffortOption({
    harnessId,
    providerView,
    providerRecord,
    knownLevels,
    fallbackOption: undefined,
    pickedValue: wantedEffort,
  })
  if (!effortOpt) return null
  const carried = carriedEffort(
    effortOpt.choices.map((c) => c.value),
    wantedEffort,
  )
  if (!carried) return null
  const chosen = effortOpt.choices.find((c) => c.value === carried)
  if (!chosen || /^default$/i.test(chosen.value) || /^default\b/i.test(chosen.name)) return null
  return chosen.value
}

export interface ResolveSideChatEffortParams {
  targetAgentId: AgentId | null
  isOwnAgent: boolean
  modelOverride: string | null
  effortOverride?: string | null
  sessionConfig: readonly ConfigOption[]
  sessionProvider: SessionProviderView | null
  targetCached:
    | {
        config?: readonly ConfigOption[]
        levels?: Readonly<Record<string, ConfigOption>>
        noLevels?: readonly string[]
      }
    | undefined
  targetProviderConfig: AgentProvidersConfig | null | undefined
  providers: readonly ProviderRouteCandidate[]
  defaultProviderModelValue?: string | null
}

export interface ResolvedSideChatEffort {
  /** Target `thought_level` option with `.value` reflecting the inherited or agent-default effort. */
  option: SelectConfigOption | null
  /** Whether `.value` is inherited/carried from the parent session's active effort. */
  followsSession: boolean
  /** Effective explicit effort override clamped to `option`, or null when following / unsupported. */
  effectiveOverride: string | null
}

function isSelectOptionWithChoices(
  option: ConfigOption | null | undefined,
): option is SelectConfigOption {
  return option?.type === 'select' && Array.isArray(option.choices) && option.choices.length > 0
}

function findSelectByCategory(
  config: readonly ConfigOption[] | undefined,
  category: 'model' | 'thought_level',
): SelectConfigOption | undefined {
  return config?.find(
    (option): option is SelectConfigOption =>
      option.category === category && isSelectOptionWithChoices(option),
  )
}

function peerModelAlias(
  modelOption: SelectConfigOption | undefined,
  modelValue: string,
): string | undefined {
  if (!modelOption) return undefined
  const choice = modelOption.choices.find((item) => item.value === modelValue)
  return choice?.shownAs ?? modelOption.choices.find((item) => item.shownAs === modelValue)?.value
}

/**
 * Clamps an explicit side-chat effort override to `option`'s choices: preserves exact matches,
 * carries down to the nearest lower supported level when ranked, and clears unsupported overrides.
 */
export function carrySideChatEffortOverride(
  option: SelectConfigOption | null | undefined,
  wantedEffort: string | null | undefined,
): string | null {
  if (!wantedEffort || !option) return null
  if (option.choices.some((choice) => choice.value === wantedEffort)) return wantedEffort
  return carriedEffort(
    option.choices.map((choice) => choice.value),
    wantedEffort,
  )
}

/**
 * Resolves the side-chat `thought_level` select option, inherited effort value, and clamped
 * explicit override in lockstep with the main composer and host execution path:
 * - Custom Model API targets use `resolveProviderEffortOption` with the parent session's live
 *   effort as fallback when answering on the session's own agent (never baking `effortOverride`
 *   into the option's inherited `.value`).
 * - Official models on the session's own agent carry the parent session's active effort onto the
 *   target model's supported levels, matching host fork/hidden inheritance.
 * - Cross-agent targets and models without parent effort use the target agent/model default.
 */
export function resolveSideChatEffort({
  targetAgentId,
  isOwnAgent,
  modelOverride,
  effortOverride = null,
  sessionConfig,
  sessionProvider,
  targetCached,
  targetProviderConfig,
  providers,
  defaultProviderModelValue = null,
}: ResolveSideChatEffortParams): ResolvedSideChatEffort {
  if (!targetAgentId) {
    return { option: null, followsSession: false, effectiveOverride: null }
  }
  const targetHarness = harnessOf(targetAgentId)
  const liveModelOpt = isOwnAgent ? findSelectByCategory(sessionConfig, 'model') : undefined
  const liveEffortOpt = isOwnAgent
    ? findSelectByCategory(sessionConfig, 'thought_level')
    : undefined
  const liveEffortVal =
    typeof liveEffortOpt?.value === 'string' && liveEffortOpt.value.trim() !== ''
      ? liveEffortOpt.value
      : undefined

  const explicitProvider = modelOverride ? decodeProviderModelChoice(modelOverride) : null
  const providerTarget: SessionProviderView | null = explicitProvider
    ? { providerId: explicitProvider.providerId, model: explicitProvider.modelId }
    : modelOverride === null && isOwnAgent && sessionProvider
      ? sessionProvider
      : modelOverride === null &&
          supportsModelProviders(targetHarness) &&
          targetProviderConfig?.officialDisabled === true
        ? (() => {
            const decodedDefault = defaultProviderModelValue
              ? decodeProviderModelChoice(defaultProviderModelValue)
              : null
            if (decodedDefault) {
              return { providerId: decodedDefault.providerId, model: decodedDefault.modelId }
            }
            return resolveAgentDefaultProviderView({
              harnessId: targetHarness,
              providerConfig: targetProviderConfig,
              providers,
            })
          })()
        : null

  if (providerTarget) {
    const providerRecord = providers.find((provider) => provider.id === providerTarget.providerId)
    const resolved = resolveProviderEffortOption({
      harnessId: targetHarness,
      providerView: providerTarget,
      providerRecord,
      knownLevels: targetCached?.levels,
      fallbackOption: isOwnAgent ? liveEffortOpt : undefined,
      pickedValue: undefined,
      ...(isOwnAgent && providerTarget === sessionProvider ? { sessionConfig } : {}),
    })
    if (!resolved) {
      return { option: null, followsSession: false, effectiveOverride: null }
    }
    const carriedSession =
      isOwnAgent && liveEffortVal ? carrySideChatEffortOverride(resolved, liveEffortVal) : null
    const option =
      carriedSession !== null && carriedSession !== resolved.value
        ? { ...resolved, value: carriedSession }
        : resolved
    return {
      option,
      followsSession: carriedSession !== null,
      effectiveOverride: carrySideChatEffortOverride(option, effortOverride),
    }
  }

  if (isOwnAgent && !sessionProvider) {
    const liveActiveChoice =
      liveModelOpt && typeof liveModelOpt.value === 'string'
        ? liveModelOpt.choices.find((choice) => choice.value === liveModelOpt.value)
        : undefined
    const matchesLiveModel =
      modelOverride === null ||
      (liveModelOpt !== undefined &&
        (modelOverride === liveModelOpt.value ||
          modelOverride === liveActiveChoice?.shownAs ||
          (liveActiveChoice?.modelId !== undefined && modelOverride === liveActiveChoice.modelId)))
    if (matchesLiveModel) {
      if (liveEffortOpt) {
        return {
          option: liveEffortOpt,
          followsSession: true,
          effectiveOverride: carrySideChatEffortOverride(liveEffortOpt, effortOverride),
        }
      }
      if (liveModelOpt) {
        return { option: null, followsSession: false, effectiveOverride: null }
      }
    }
  }

  const cachedModelOpt = findSelectByCategory(targetCached?.config, 'model')
  const lookupModelOpt = liveModelOpt ?? cachedModelOpt
  const effectiveOfficialModel =
    modelOverride ?? (typeof cachedModelOpt?.value === 'string' ? cachedModelOpt.value : null)
  const peer = effectiveOfficialModel
    ? peerModelAlias(lookupModelOpt, effectiveOfficialModel)
    : undefined

  if (
    modelHasNoLevels(targetCached?.noLevels, effectiveOfficialModel) ||
    (peer !== undefined && modelHasNoLevels(targetCached?.noLevels, peer))
  ) {
    return { option: null, followsSession: false, effectiveOverride: null }
  }

  const perModel =
    (effectiveOfficialModel ? targetCached?.levels?.[effectiveOfficialModel] : undefined) ??
    (peer ? targetCached?.levels?.[peer] : undefined)
  const baseOption =
    (isSelectOptionWithChoices(perModel) ? perModel : undefined) ??
    findSelectByCategory(targetCached?.config, 'thought_level') ??
    (isOwnAgent ? liveEffortOpt : undefined)

  if (!baseOption) {
    const optionsKnown = liveModelOpt !== undefined || targetCached !== undefined
    return {
      option: null,
      followsSession: false,
      effectiveOverride: optionsKnown ? null : (effortOverride ?? null),
    }
  }

  const carriedSession =
    isOwnAgent && liveEffortVal ? carrySideChatEffortOverride(baseOption, liveEffortVal) : null
  const option =
    carriedSession !== null && carriedSession !== baseOption.value
      ? { ...baseOption, value: carriedSession }
      : baseOption
  return {
    option,
    followsSession: carriedSession !== null,
    effectiveOverride: carrySideChatEffortOverride(option, effortOverride),
  }
}

type ProviderRouteCandidate = Pick<
  ModelProvider,
  'id' | 'endpoints' | 'models' | 'modelsPicked'
> & {
  status?: Pick<ProviderStatus, 'protocols'> | null
}

function pickBindingProviderView(
  harnessId: HarnessId,
  binding: AgentProviderBinding,
  providers: readonly ProviderRouteCandidate[],
  preferredModel?: string | null,
): SessionProviderView | null {
  const provider = providers.find((p) => p.id === binding.providerId)
  if (!provider || providerModelsCleared(provider)) return null
  const route = resolveProviderRoute(harnessId, provider, binding)
  const protocol = routeUpstreamProtocol(route)
  if (!protocol) return null
  const model =
    preferredModel?.trim() || binding.mainModel?.trim() || defaultProviderModelId(provider)
  if (!model) return null
  return { providerId: provider.id, protocol, model }
}

/**
 * Resolves an agent's default third-party provider target when no explicit model override is set,
 * matching host start resolution: explicit provider default, then first usable bound provider when
 * official login is disabled or absent (`missingNativeSignIn` with no explicit `defaultSelection`).
 */
export function resolveAgentDefaultProviderView({
  harnessId,
  providerConfig,
  providers,
  missingNativeSignIn = false,
}: {
  harnessId: HarnessId | null
  providerConfig: AgentProvidersConfig | null | undefined
  providers: readonly ProviderRouteCandidate[]
  missingNativeSignIn?: boolean
}): SessionProviderView | null {
  if (!harnessId || !supportsModelProviders(harnessId)) return null
  if (!providerConfig || providerConfig.bindings.length === 0) return null
  const def = effectiveDefaultSelection(providerConfig, providers)
  if (def?.kind === 'provider') {
    const binding = providerConfig.bindings.find((b) => b.providerId === def.providerId)
    const picked = binding
      ? pickBindingProviderView(harnessId, binding, providers, def.model)
      : null
    if (picked) return picked
  }
  if (providerConfig.officialDisabled === true) {
    for (const binding of providerConfig.bindings) {
      const picked = pickBindingProviderView(harnessId, binding, providers)
      if (picked) return picked
    }
  }
  if (!def && missingNativeSignIn) {
    const ordered = [
      ...providerConfig.bindings.filter((b) => Boolean(b.mainModel?.trim())),
      ...providerConfig.bindings.filter((b) => !b.mainModel?.trim()),
    ]
    for (const binding of ordered) {
      const picked = pickBindingProviderView(harnessId, binding, providers)
      if (picked) return picked
    }
  }
  return null
}

/**
 * Resolves the active third-party provider view for a Bot choice:
 * - Encoded `kettu-provider:<id>/<model>` choices decode directly.
 * - Bare model ids resolve to a bound provider only when official models are disabled, or when
 *   the bare id is absent from loaded official choices (or native sign-in is missing) and matched
 *   by a usable bound provider.
 * - Null/empty model choices inherit the agent's default provider via `resolveAgentDefaultProviderView`.
 */
export function resolveBotActiveProvider({
  harnessId,
  botModel,
  providerConfig,
  providers,
  officialModelValues,
  missingNativeSignIn = false,
}: {
  harnessId: HarnessId | null
  botModel: string | null | undefined
  providerConfig: AgentProvidersConfig | null | undefined
  providers: readonly ProviderRouteCandidate[]
  officialModelValues?: readonly string[]
  missingNativeSignIn?: boolean
}): SessionProviderView | null {
  if (!harnessId || !supportsModelProviders(harnessId)) return null
  const trimmed = botModel?.trim() || ''
  if (!trimmed) {
    return resolveAgentDefaultProviderView({
      harnessId,
      providerConfig,
      providers,
      missingNativeSignIn,
    })
  }
  const decoded = decodeProviderModelChoice(trimmed)
  if (decoded) {
    const provider = providers.find((p) => p.id === decoded.providerId)
    const binding = providerConfig?.bindings.find((b) => b.providerId === decoded.providerId)
    const protocol = provider
      ? routeUpstreamProtocol(resolveProviderRoute(harnessId, provider, binding))
      : null
    return {
      providerId: decoded.providerId,
      model: decoded.modelId,
      ...(protocol ? { protocol } : {}),
    }
  }
  if (!providerConfig || providerConfig.bindings.length === 0) return null
  const officialDisabled = providerConfig.officialDisabled === true
  const officialSet = new Set(
    (officialModelValues ?? []).filter((value) => !isKettuManagedModelValue(value)),
  )
  const isKnownOfficial = officialSet.has(trimmed)
  if (!officialDisabled && (isKnownOfficial || (officialSet.size === 0 && !missingNativeSignIn))) {
    return null
  }
  const defProviderId =
    providerConfig.defaultSelection?.kind === 'provider'
      ? providerConfig.defaultSelection.providerId
      : null
  const orderedBindings = defProviderId
    ? [
        ...providerConfig.bindings.filter((b) => b.providerId === defProviderId),
        ...providerConfig.bindings.filter((b) => b.providerId !== defProviderId),
      ]
    : providerConfig.bindings
  for (const binding of orderedBindings) {
    const provider = providers.find((p) => p.id === binding.providerId)
    if (!provider || providerModelsCleared(provider)) continue
    if (!provider.models.some((m) => m.id === trimmed)) continue
    const protocol = routeUpstreamProtocol(resolveProviderRoute(harnessId, provider, binding))
    if (protocol) return { providerId: provider.id, protocol, model: trimmed }
  }
  if (officialDisabled || missingNativeSignIn) {
    for (const binding of orderedBindings) {
      const provider = providers.find((p) => p.id === binding.providerId)
      if (!provider || providerModelsCleared(provider)) continue
      const protocol = routeUpstreamProtocol(resolveProviderRoute(harnessId, provider, binding))
      if (protocol) return { providerId: provider.id, protocol, model: trimmed }
    }
  }
  return null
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
