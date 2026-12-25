// Per-turn cost and per-model token breakdown, stored on `turn_end` entries and shared by
// the agent host and renderer.

import type { AgentAccount, PlanLimit } from './agent-host'
import { harnessOf, type AgentId } from './agents'
import type { TurnUsageDisplay } from './settings'
import type { SessionUsage, SessionUsageCost } from './thread'

/** Per-model token and cost breakdown for one completed turn. */
export interface TurnModelUsage {
  /** Normalized model identifier (e.g. `claude-sonnet-4-6`); empty string when unknown. */
  model: string
  /** Uncached input tokens neither read from nor written to the prompt cache. */
  input: number
  /** Output tokens; excludes `reasoning` only for harnesses that report reasoning separately. */
  output: number
  /** Reasoning tokens reported separately from output; omitted or 0 when already included. */
  reasoning?: number
  /** Input tokens served from the prompt cache. */
  cacheRead: number
  /** Input tokens written into the prompt cache. */
  cacheWrite: number
  /** USD cost for this model at API prices, or null when the model has no known price. */
  costUsd: number | null
}

/** Aggregated per-model token and cost details for a completed turn. */
export interface TurnUsage {
  /** One entry per distinct model used during the turn. */
  models: TurnModelUsage[]
  /**
   * Total USD cost across priced models in this turn, or null when no model has a known price.
   * When some models are priced and others are not, this sums the priced models and `partialCost` is true.
   */
  costUsd: number | null
  /** Set when some models in the turn were priced while at least one model had no known price. */
  partialCost?: true
  /**
   * Whether the turn ran on a subscription account, making API-priced cost an estimate rather
   * than a billed charge. Omitted when unknown (e.g. hydrated from legacy usage rows).
   */
  subscription?: boolean
  /** Date of the API price list used to compute costs (YYYY-MM-DD), when priced from the table. */
  pricesAsOf?: string
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

/** Validates a single per-model usage item from stored or wire data. */
export function isTurnModelUsage(value: unknown): value is TurnModelUsage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  return (
    typeof raw.model === 'string' &&
    isNonNegativeFinite(raw.input) &&
    isNonNegativeFinite(raw.output) &&
    (raw.reasoning === undefined || isNonNegativeFinite(raw.reasoning)) &&
    isNonNegativeFinite(raw.cacheRead) &&
    isNonNegativeFinite(raw.cacheWrite) &&
    (raw.costUsd === null || isNonNegativeFinite(raw.costUsd))
  )
}

/** Validates a `TurnUsage` payload from stored or wire data. */
export function isTurnUsage(value: unknown): value is TurnUsage {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.models) || raw.models.length === 0) return false
  if (!raw.models.every(isTurnModelUsage)) return false
  if (raw.costUsd !== null && !isNonNegativeFinite(raw.costUsd)) return false
  if (raw.partialCost !== undefined && raw.partialCost !== true) return false
  if (raw.subscription !== undefined && typeof raw.subscription !== 'boolean') return false
  if (raw.pricesAsOf !== undefined && typeof raw.pricesAsOf !== 'string') return false
  return true
}

/** Total tokens for a single model row, counting separate reasoning tokens when present. */
export function turnModelTotalTokens(
  model: Pick<TurnModelUsage, 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite'>,
): number {
  return model.input + model.output + (model.reasoning ?? 0) + model.cacheRead + model.cacheWrite
}

/** Total input tokens (uncached + cache read + cache write) for a single model row. */
export function turnModelTotalInput(
  model: Pick<TurnModelUsage, 'input' | 'cacheRead' | 'cacheWrite'>,
): number {
  return model.input + model.cacheRead + model.cacheWrite
}

/**
 * Prompt cache hit rate for a single model row: `cacheRead / (input + cacheRead + cacheWrite)`.
 * Matches the formula used across Kettu's Usage page and prompt cache checks; returns null when
 * total input is zero.
 */
export function turnModelCacheHitRate(
  model: Pick<TurnModelUsage, 'input' | 'cacheRead' | 'cacheWrite'>,
): number | null {
  const totalInput = turnModelTotalInput(model)
  return totalInput > 0 ? model.cacheRead / totalInput : null
}

/** Aggregated token totals across all models in a turn. */
export interface TurnUsageTotals {
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  totalInput: number
  cacheHitRate: number | null
}

/** Sums token counts and computes the overall prompt cache hit rate across all models in a turn. */
export function summarizeTurnUsage(usage: Pick<TurnUsage, 'models'>): TurnUsageTotals {
  let input = 0
  let output = 0
  let reasoning = 0
  let cacheRead = 0
  let cacheWrite = 0
  for (const model of usage.models) {
    input += model.input
    output += model.output
    reasoning += model.reasoning ?? 0
    cacheRead += model.cacheRead
    cacheWrite += model.cacheWrite
  }
  const totalInput = input + cacheRead + cacheWrite
  const totalTokens = input + output + reasoning + cacheRead + cacheWrite
  return {
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    totalTokens,
    totalInput,
    cacheHitRate: totalInput > 0 ? cacheRead / totalInput : null,
  }
}

export interface TurnUsageTriggerFormat {
  usage: TurnUsage | null
  display: TurnUsageDisplay
  subscription: boolean
  formatTokens: (totalTokens: number) => string
  formatExactTokens: (totalTokens: number) => string
  formatCost: (usd: number, estimated: boolean, exact?: boolean) => string
  noPriceLabel: string
  subscriptionNote: string
}

/**
 * Computes the compact label and hover title for the per-turn usage button under a reply.
 * Unpriced turns always show tokens regardless of `display`; priced turns follow `display`
 * (`cost`, `tokens`, or `both`). Returns null when the turn has no positive token total.
 */
export function formatTurnUsageTrigger({
  usage,
  display,
  subscription,
  formatTokens,
  formatExactTokens,
  formatCost,
  noPriceLabel,
  subscriptionNote,
}: TurnUsageTriggerFormat): { text: string; title: string } | null {
  if (!usage || usage.models.length === 0) return null
  const { totalTokens } = summarizeTurnUsage(usage)
  if (totalTokens <= 0) return null

  const tokensText = formatTokens(totalTokens)
  const exactTokens = formatExactTokens(totalTokens)
  if (usage.costUsd === null) {
    return {
      text: tokensText,
      title: `${exactTokens} · ${noPriceLabel}`,
    }
  }

  const costText = formatCost(usage.costUsd, subscription, false)
  const exactCost = formatCost(usage.costUsd, subscription, true)
  const costTitle = subscription ? `${exactCost} · ${subscriptionNote}` : exactCost

  if (display === 'tokens') {
    return {
      text: tokensText,
      title: `${exactTokens} · ${costTitle}`,
    }
  }
  if (display === 'both') {
    return {
      text: `${tokensText} · ${costText}`,
      title: `${exactTokens} · ${costTitle}`,
    }
  }
  return {
    text: costText,
    title: costTitle,
  }
}

/**
 * Determines whether an agent is billed via a subscription plan rather than pay-per-use API rates.
 * DeepSeek platform accounts are pay-as-you-go balances rather than fixed-price subscriptions.
 * Returns `undefined` when billing type cannot be determined.
 */
export function isSubscriptionAccount(
  agentId: AgentId,
  account: Pick<AgentAccount, 'kind'> | null | undefined,
  limits?: readonly Pick<PlanLimit, 'window'>[] | null,
): boolean | undefined {
  if (account && account.kind !== 'none') {
    if (account.kind === 'account') {
      return harnessOf(agentId) !== 'deepseek'
    }
    return false
  }
  if (limits && limits.length > 0) return true
  return undefined
}

/** 单轮估算费用的最小输入结构，同时兼容内存 `TurnUsage` 与数据库标量提取结果。 */
export interface TurnCostSample {
  costUsd: number | null
  partialCost?: boolean
}

/** 判断会话用量是否携带合法的 Token 统计（显式 0 视作已知）。 */
export function hasKnownSessionTokens(usage: SessionUsage | null | undefined): boolean {
  const tok = usage?.tokens
  return (
    tok !== null &&
    tok !== undefined &&
    Number.isFinite(tok.total) &&
    Number.isFinite(tok.input) &&
    Number.isFinite(tok.output)
  )
}

/** 判断会话费用是否包含合法的非负金额与非空货币/计费单位。 */
export function hasValidSessionCost(
  cost: SessionUsageCost | null | undefined,
): cost is SessionUsageCost {
  return (
    cost !== null &&
    cost !== undefined &&
    typeof cost.amount === 'number' &&
    Number.isFinite(cost.amount) &&
    cost.amount >= 0 &&
    typeof cost.currency === 'string' &&
    cost.currency.trim().length > 0
  )
}

/**
 * 判断会话费用是否为协议层默认输出的「零占位」而非真实计费零值：
 * OpenCode 在订阅账号、自定义 Provider 或无定价模型下会固定上报 `cost: 0`，
 * 不能视作确认的 `$0.00` 实报费用，应允许回退至内置价目表估算或在无定价时展示为缺失。
 */
export function isPlaceholderSessionCost(
  cost: SessionUsageCost | null | undefined,
  agentId?: AgentId | null,
): boolean {
  if (!hasValidSessionCost(cost)) return false
  if (cost.source === 'estimated') return false
  return Boolean(agentId && harnessOf(agentId) === 'opencode' && cost.amount === 0)
}

/** 判断会话费用是否为可信的协议层实报费用（排除估算值与 OpenCode 零占位）。 */
export function hasReportedSessionCost(
  cost: SessionUsageCost | null | undefined,
  agentId?: AgentId | null,
): cost is SessionUsageCost {
  return (
    hasValidSessionCost(cost) &&
    cost.source !== 'estimated' &&
    !isPlaceholderSessionCost(cost, agentId)
  )
}

/** 清除 OpenCode 协议层零占位费用，保留真实实报费用（含其他智能体显式实报 `$0.00`）与估算费用。 */
export function stripPlaceholderSessionCost(
  usage: SessionUsage | null | undefined,
  agentId?: AgentId | null,
): SessionUsage | null {
  if (!usage) return null
  if (!isPlaceholderSessionCost(usage.cost, agentId)) return usage
  return { ...usage, cost: null }
}

/**
 * 汇总会话各轮 `turn_end.usage.costUsd` 生成兜底估算费用（USD）：
 * - 累加所有有限非负的 `costUsd`；
 * - 若存在任意无定价轮次（`costUsd === null`）或单轮部分无定价（`partialCost === true`），标记 `partial: true`；
 * - 若没有任何轮次具备可用定价，返回 `null`，绝不伪造 `$0.00`。
 */
export function estimateSessionCostFromTurns(
  turns: Iterable<TurnCostSample>,
): SessionUsageCost | null {
  let totalUsd = 0
  let pricedTurns = 0
  let hasUnpriced = false
  for (const turn of turns) {
    if (typeof turn.costUsd === 'number' && Number.isFinite(turn.costUsd) && turn.costUsd >= 0) {
      totalUsd += turn.costUsd
      pricedTurns++
      if (turn.partialCost === true) hasUnpriced = true
    } else if (turn.costUsd === null) {
      hasUnpriced = true
    }
  }
  if (pricedTurns === 0) return null
  return {
    amount: totalUsd,
    currency: 'USD',
    source: 'estimated',
    ...(hasUnpriced ? { partial: true as const } : {}),
  }
}

/**
 * 生成对外返回的会话用量，统一区分协议层实报与单轮估算兜底：
 * - 若协议层已上报可信的非估算 `cost`（不含 OpenCode 零占位），优先保留并显式标记 `source: 'reported'`；
 * - 否则在存在 `estimatedCost` 时以估算值兜底（即便原 `usage` 为 `null` 也构造含费用的兜底对象）；
 * - 若均无有效费用，则保留原有状态（同时剥离 OpenCode 零占位，绝不伪造 `$0.00`）。
 */
export function resolveSessionUsageCost(
  usage: SessionUsage | null,
  estimatedCost: SessionUsageCost | null,
  options?: { agentId?: AgentId | null },
): SessionUsage | null {
  const agentId = options?.agentId
  const normalized = stripPlaceholderSessionCost(usage, agentId)
  if (normalized && hasReportedSessionCost(normalized.cost, agentId)) {
    const cost: SessionUsageCost =
      normalized.cost.source === 'reported'
        ? normalized.cost
        : { amount: normalized.cost.amount, currency: normalized.cost.currency, source: 'reported' }
    return cost === normalized.cost ? normalized : { ...normalized, cost }
  }
  if (!estimatedCost) return normalized
  if (!normalized) {
    return {
      used: 0,
      size: 0,
      cost: estimatedCost,
      tokens: null,
    }
  }
  return {
    ...normalized,
    cost: estimatedCost,
  }
}

export type UsageLoadState = 'ready' | 'loading' | 'error'

export interface MemberUsageState {
  loadState: UsageLoadState
  usage: SessionUsage | null
}

/**
 * 合并单会话的实时副本用量与后端 `sessions.usages` 拉取结果，严格保证 Token 与费用来自同一统计范围：
 * - 绝不将实时 `tokens` 与后端不同范围的 `cost` 混拼成同一条用量；
 * - 剥离 OpenCode 协议层 `cost: 0` 零占位，同时严格保留其他智能体显式实报的 `$0.00`；
 * - 实时副本缺少可信费用且后端仍在拉取估算时保持 `loading`，避免首帧误闪「无费用/无数据」。
 */
export function mergeMemberUsageSource(params: {
  agentId?: AgentId | null
  hasLive: boolean
  liveUsage?: SessionUsage | null
  hasFetched: boolean
  fetched?: MemberUsageState
  loading: boolean
}): MemberUsageState {
  const { agentId, hasLive, hasFetched, fetched, loading } = params
  const fetchedUsage =
    fetched?.loadState === 'ready' ? stripPlaceholderSessionCost(fetched.usage, agentId) : null

  if (!hasLive) {
    if (hasFetched && fetched) {
      return fetched.loadState === 'ready' ? { loadState: 'ready', usage: fetchedUsage } : fetched
    }
    return loading ? { loadState: 'loading', usage: null } : { loadState: 'ready', usage: null }
  }

  const liveUsage = stripPlaceholderSessionCost(params.liveUsage, agentId)
  const liveTok = hasKnownSessionTokens(liveUsage)
  const liveCost = hasValidSessionCost(liveUsage?.cost)
  const fetchedTok = hasKnownSessionTokens(fetchedUsage)
  const fetchedCost = hasValidSessionCost(fetchedUsage?.cost)

  if (liveCost && liveUsage) {
    const liveEstimated = liveUsage.cost!.source === 'estimated'
    const fetchedEstimated = fetchedUsage?.cost?.source === 'estimated'
    const canSupersedeWithFetched =
      fetchedCost &&
      fetchedUsage !== null &&
      (liveEstimated || !fetchedEstimated) &&
      ((!liveTok && fetchedTok) ||
        (liveTok &&
          fetchedTok &&
          (fetchedUsage.tokens!.total > liveUsage.tokens!.total ||
            (fetchedUsage.tokens!.total === liveUsage.tokens!.total &&
              fetchedUsage.cost!.amount === liveUsage.cost!.amount &&
              fetchedUsage.cost!.currency === liveUsage.cost!.currency &&
              !liveUsage.cost?.source &&
              Boolean(fetchedUsage.cost?.source)))))
    return {
      loadState: 'ready',
      usage: canSupersedeWithFetched ? fetchedUsage : liveUsage,
    }
  }

  if (fetchedCost && fetchedUsage) {
    return { loadState: 'ready', usage: fetchedUsage }
  }

  const awaitingCostEstimate =
    loading &&
    (!hasFetched ||
      (fetched?.loadState === 'ready' &&
        (!fetchedTok || (liveTok && liveUsage!.tokens!.total > fetchedUsage!.tokens!.total))))
  if (awaitingCostEstimate) {
    return { loadState: 'loading', usage: null }
  }

  if (liveTok && fetchedTok) {
    return {
      loadState: 'ready',
      usage: fetchedUsage!.tokens!.total > liveUsage!.tokens!.total ? fetchedUsage : liveUsage,
    }
  }
  if (fetchedTok) return { loadState: 'ready', usage: fetchedUsage }
  if (liveTok) return { loadState: 'ready', usage: liveUsage }
  if (!liveUsage && fetched?.loadState === 'error') return fetched
  return { loadState: 'ready', usage: liveUsage ?? fetchedUsage }
}

/** 按币种或计费单位聚合后的费用总计项。 */
export interface CurrencyAmount {
  currency: string
  amount: number
  /** 该币种汇总包含按内置价目表估算兜底的会话费用时为 `true`。 */
  estimated?: true
}

/** 多会话费用汇总结果，显式区分实报、估算、部分无定价估算及缺失数量。 */
export interface SessionCostRollup {
  /** 按币种聚合的已知费用总计（USD 优先，其余按字母序）；无已知费用时为空。 */
  totals: CurrencyAmount[]
  knownCount: number
  reportedCount: number
  estimatedCount: number
  partialEstimatedCount: number
  missingCount: number
  partial: boolean
}

function compareCurrencyAmounts(a: CurrencyAmount, b: CurrencyAmount): number {
  if (a.currency === b.currency) return 0
  if (a.currency === 'USD') return -1
  if (b.currency === 'USD') return 1
  return a.currency.localeCompare(b.currency)
}

/**
 * 汇总一组会话的费用（支持实报与估算混合、跨币种/计费单位、部分无定价与缺失口径）：
 * - 3 位字母货币码统一转大写聚合，其余计费单位（如 `credits`）转小写聚合；
 * - 同一币种只要包含任意估算来源，该币种项即标记 `estimated: true`；
 * - 缺失或无效费用绝不按 0 计入，存在缺失或部分无定价估算时 `partial` 为 `true`。
 */
export function rollupSessionCosts(
  costs: Iterable<SessionUsageCost | null | undefined>,
): SessionCostRollup {
  let knownCount = 0
  let reportedCount = 0
  let estimatedCount = 0
  let partialEstimatedCount = 0
  let missingCount = 0
  const byCurrency = new Map<string, { amount: number; estimated: boolean }>()

  for (const cost of costs) {
    if (!hasValidSessionCost(cost)) {
      missingCount++
      continue
    }
    knownCount++
    const estimated = cost.source === 'estimated'
    if (estimated) {
      estimatedCount++
      if (cost.partial === true) partialEstimatedCount++
    } else {
      reportedCount++
    }
    const trimmed = cost.currency.trim()
    const code = /^[A-Za-z]{3}$/.test(trimmed) ? trimmed.toUpperCase() : trimmed.toLowerCase()
    const prev = byCurrency.get(code)
    byCurrency.set(code, {
      amount: (prev?.amount ?? 0) + cost.amount,
      estimated: (prev?.estimated ?? false) || estimated,
    })
  }

  const totals: CurrencyAmount[] = [...byCurrency.entries()]
    .map(([currency, item]) => ({
      currency,
      amount: item.amount,
      ...(item.estimated ? { estimated: true as const } : {}),
    }))
    .sort(compareCurrencyAmounts)

  return {
    totals,
    knownCount,
    reportedCount,
    estimatedCount,
    partialEstimatedCount,
    missingCount,
    partial: knownCount > 0 && (missingCount > 0 || partialEstimatedCount > 0),
  }
}

/**
 * Whether a family member is a pure Pi workflow orchestration container (`origin === 'subagent'`
 * with subagent children and no own LLM usage) whose token/cost spend is carried entirely by its
 * child subagents and should not inflate missing-usage warnings.
 */
export function isUsageExemptWorkflowContainer(
  member: { id: string; agentId: AgentId; origin: string },
  usage: SessionUsage | null | undefined,
  subagentChildrenByParent: ReadonlyMap<string, readonly unknown[]>,
): boolean {
  if (member.origin !== 'subagent') return false
  if (harnessOf(member.agentId) !== 'pi') return false
  const tok = usage?.tokens
  const hasTokens =
    tok !== null &&
    tok !== undefined &&
    Number.isFinite(tok.total) &&
    Number.isFinite(tok.input) &&
    Number.isFinite(tok.output)
  if (hasTokens || hasValidSessionCost(usage?.cost)) return false
  if (usage && usage.used > 0) return false
  const children = subagentChildrenByParent.get(member.id)
  return Boolean(children && children.length > 0)
}
