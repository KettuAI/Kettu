// The usage page's data, as the agent host serves it.

import type { AgentId } from './thread'

export type UsageSource = 'kettu' | 'log' | 'gateway'

/** An agent id, or '' for external gateway key requests that do not belong to a Kettu agent. */
export type UsageAgentId = AgentId | ''

/** Which numbers the page counts: the logs where they are on, or Kettu's record alone. */
export type UsageScope = 'computer' | 'kettu'

/** Monetary totals grouped by ISO currency code (e.g. `{ CNY: 31.2, USD: 4.85 }`), never converted. */
export type CurrencyAmounts = Partial<Record<string, number>>

/** Optional breakdown drill-down filters applied when computing a usage summary. */
export interface UsageSummaryFilter {
  /** Exact model id, or '' for rows without a recorded model. */
  model?: string
  /** Canonical project path, or '' for no-project and scratch folders. */
  project?: string
  /** Provider id, or '' for subscription / non-provider usage. */
  provider?: string
}

/** What a token sum carries beside the tokens: how many rows, turns, and what they cost. */
export interface UsageFigures {
  /** The rows summed: one per request in an agent's log, gateway record, or Kettu's rows. */
  requests: number
  /** Kettu's turns, one per turn whatever its models; 0 for imported logs. */
  turns: number
  /** Dollars over the USD-priced models; null when none of them is priced in USD. */
  cost: number | null
  /** Costs grouped by ISO currency code (no FX conversion). */
  costs?: CurrencyAmounts
  /** Costs from gateway requests, grouped by ISO currency code. */
  gatewayCosts?: CurrencyAmounts
  /** Costs from subscription / non-gateway usage, grouped by ISO currency code. */
  subscriptionCosts?: CurrencyAmounts
  /** Tokens of the models without a price, which no cost counts. */
  unpricedTokens: number
  /** Dollars the cache reads saved: cache reads times the input price less the cache read price. */
  cacheSaved: number
  /** Cache read savings grouped by ISO currency code. */
  cacheSavedByCurrency?: CurrencyAmounts
}

/** Token counts; `reasoning` is 0 for agents whose output already includes it. */
export interface TokenParts extends UsageFigures {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
}

export interface DayUsage extends TokenParts {
  /** Index into the request's days. */
  day: number
  agentId: UsageAgentId
}

export interface ModelUsage extends TokenParts {
  agentId: UsageAgentId
  model: string
}

export interface ProjectUsage extends TokenParts {
  agentId: UsageAgentId
  /** The working folder, or null when the agent recorded none. */
  project: string | null
  /** The folder is one of Kettu's No project folders. */
  scratch: boolean
}

/** A stretch of the asking page's clocks on one UTC offset, until the next zone starts. */
export interface ClockZone {
  from: number
  /** Minutes east of UTC, a multiple of 15. */
  offset: number
}

/**
 * The range to sum by hour of the day, and the page's zones over it, ascending, the first from
 * at or before `from`, so each quarter hour counts into the local hour it began in.
 */
export interface ClockRequest {
  from: number
  to: number
  zones: ClockZone[]
}

export interface HourUsage extends TokenParts {
  /** The local hour of the day, 0 to 23. */
  hour: number
  agentId: UsageAgentId
}

export interface UsageSummary {
  days: DayUsage[]
  /** The clock request's range by hour of the day; empty when none was asked. */
  clock: HourUsage[]
  models: ModelUsage[]
  projects: ProjectUsage[]
  /** The source each agent counted from; an agent left out has nothing to count. */
  sources: Partial<Record<AgentId, UsageSource>>
  /** The first quarter hour with usage under those sources, or null with none. */
  first: number | null
  /** The agents with usage under either scope, at any time, so both offer the same agent filter. */
  agents: AgentId[]
  /** Providers that have recorded gateway usage, for the provider filter. */
  providers?: string[]
  /** Whether this host has any gateway traffic at all; controls the Gateway view switch. */
  hasGatewayTraffic?: boolean
  /** Unpriced tokens broken down by provider id ('' for non-provider rows). */
  unpricedByProvider?: Record<string, number>
  /** The date of the price list the cost was computed with. */
  pricesAsOf: string
}

export interface UsageTotal extends UsageFigures {
  total: number
  byAgent: Partial<Record<AgentId, number>>
}

export type GatewayUsageProtocol = 'anthropic' | 'chat' | 'responses'

export type GatewayUsageErrorKind =
  'rate_limit' | 'balance' | 'auth' | 'timeout' | 'upstream' | 'cancelled'

/** Monthly and daily summary for one provider, shown on the Usage view's provider cards. */
export interface ProviderUsageCardStats {
  provider: string
  monthTokens: number
  monthRequests: number
  monthCosts: CurrencyAmounts
  monthUnpricedTokens: number
  todayTokens: number
  todayRequests: number
  todayCosts: CurrencyAmounts
  todayUnpricedTokens: number
}

/** One filterable source in the Kettu gateway view (an agent's sessions or a gateway key). */
export interface GatewaySourceOption {
  /** Stable filter key: `session:<agentId>` or `key:<keyId>`. */
  key: string
  kind: 'session' | 'key'
  agentId?: AgentId
  keyId?: string
  keyName?: string | null
  sessionCount?: number
}

export interface GatewayPeriodBucket {
  /** Index into the requested `dayStarts` boundaries. */
  period: number
  provider: string
  requests: number
  errors: number
  tokens: number
  costs: CurrencyAmounts
  /** Dominant gateway key in this period when one key accounts for most requests. */
  dominantKey?: {
    keyId: string
    keyName: string | null
    requests: number
  }
}

export interface GatewaySourceRow {
  key: string
  kind: 'session' | 'key'
  agentId?: AgentId
  sessionCount: number
  keyId?: string
  keyName?: string | null
  requests: number
  tokens: number
  costs: CurrencyAmounts
  unpricedTokens: number
}

export interface GatewayModelRow {
  model: string
  provider: string
  requests: number
  tokens: number
  costs: CurrencyAmounts
  unpricedTokens: number
}

export interface GatewayProviderRow {
  provider: string
  requests: number
  errors: number
  errorRate: number
  tokens: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cacheHitRate: number | null
  costs: CurrencyAmounts
  unpricedTokens: number
  ttftP50Ms: number | null
}

export interface GatewaySummaryTotals {
  requests: number
  errors: number
  errorRate: number
  errorsByKind: Partial<Record<GatewayUsageErrorKind, number>>
  tokens: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cacheHitRate: number | null
  costs: CurrencyAmounts
  unpricedTokens: number
  unpricedByProvider: Record<string, number>
  ttftP50Ms: number | null
  ttftP95Ms: number | null
}

export interface GatewayUsageSummary {
  hasTraffic: boolean
  first: number | null
  providers: string[]
  sources: GatewaySourceOption[]
  totals: GatewaySummaryTotals
  compare: {
    requests: number
    tokens: number
    costs: CurrencyAmounts
  } | null
  /** Period totals for the mini bars on the requests figure card. */
  miniBars: { from: number; to: number; requests: number; tokens: number }[]
  periods: GatewayPeriodBucket[]
  bySource: GatewaySourceRow[]
  byModel: GatewayModelRow[]
  byProvider: GatewayProviderRow[]
  pricesAsOf: string
  readAt: number
}

export interface GatewayRetryFollowUp {
  at: number
  attempt: number
  status: number | null
  ttftMs: number | null
}

/** One row in the gateway request log (completed or currently in flight). */
export interface GatewayRequestLogItem {
  id: string
  start: number
  running?: boolean
  ttftMs: number | null
  totalMs: number | null
  queueMs: number | null
  sourceKind: 'session' | 'key'
  agentId: AgentId | ''
  sessionId: string | null
  project: string | null
  keyId: string | null
  keyName: string | null
  provider: string
  protocol: GatewayUsageProtocol
  model: string
  servedModel: string | null
  stream: boolean | null
  maxTokens: number | null
  stopReason: string | null
  status: number | null
  errorKind: GatewayUsageErrorKind | null
  errorText: string | null
  responseId: string | null
  input: number
  output: number
  reasoning: number | null
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
  cost: number | null
  currency: string | null
  retryAttempt?: number | null
  retryFollowUp?: GatewayRetryFollowUp | null
}

export interface GatewayRequestLogPage {
  items: GatewayRequestLogItem[]
  hasMore: boolean
  total: number
  errorTotal: number
  errorsByKind: Partial<Record<GatewayUsageErrorKind, number>>
}

/** Adds one currency amount map into another in place. */
export function addCurrencyAmounts(
  target: CurrencyAmounts,
  add: CurrencyAmounts | undefined,
): CurrencyAmounts {
  if (!add) return target
  for (const [currency, amount] of Object.entries(add)) {
    if (typeof amount !== 'number' || !Number.isFinite(amount)) continue
    target[currency] = (target[currency] ?? 0) + amount
  }
  return target
}

/** Whether a currency amounts map holds at least one finite non-negative amount. */
export function hasCurrencyAmounts(amounts: CurrencyAmounts | undefined): boolean {
  if (!amounts) return false
  return Object.values(amounts).some((value) => typeof value === 'number' && Number.isFinite(value))
}

export interface ScanProgress {
  files: number
  bytes: number
  doneFiles: number
  doneBytes: number
}

/** One agent's logs, as Settings shows them. */
export interface UsageLogStatus {
  agentId: AgentId
  /** The folders or files its reader looks at. */
  locations: string[]
  /** null until a scan this run has looked. */
  found: boolean | null
  /** Requests imported, and the first and last moments they cover. */
  rows: number
  first: number | null
  last: number | null
  syncedAt: number | null
  error: string | null
}

export interface UsageStatus {
  fromComputer: boolean
  /** The scan running now, or null. */
  scanning: ScanProgress | null
  /** When Kettu's own record starts, or null while it is empty. */
  recordSince: number | null
  logs: UsageLogStatus[]
  /** The database could not be opened, or a newer app wrote it. */
  unavailable: boolean
}

/** A row's total, counting reasoning only where it is reported apart from output. */
export function partsTotal(parts: TokenParts): number {
  return parts.input + parts.output + parts.reasoning + parts.cacheRead + parts.cacheWrite
}
