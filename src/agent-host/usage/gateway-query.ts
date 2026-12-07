// Aggregation and log-enrichment helpers for Kettu gateway usage queries.

import type { AgentId } from '@shared/thread'
import {
  addCurrencyAmounts,
  type CurrencyAmounts,
  type GatewayModelRow,
  type GatewayPeriodBucket,
  type GatewayProviderRow,
  type GatewayRequestLogItem,
  type GatewayRetryFollowUp,
  type GatewaySourceOption,
  type GatewaySourceRow,
  type GatewaySummaryTotals,
  type GatewayUsageErrorKind,
  type GatewayUsageProtocol,
  type GatewayUsageSummary,
} from '@shared/usage'
import type { ProviderPricingInfo } from './provider-pricing'
import { computeTokenCost, normalizeModel, PRICES, resolveModelPricing } from './model'

export interface StoredGatewayRequest {
  id: string
  start: number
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
  normModel: string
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
}

export interface LegacyGatewayBucketRow {
  quarter: number
  agentId: AgentId | ''
  provider: string
  model: string
  rows: number
  input: number
  output: number
  reasoning: number
  cacheRead: number
  cacheWrite: number
  cacheWrite1h: number
}

export function isGatewayError(row: Pick<StoredGatewayRequest, 'status' | 'errorKind'>): boolean {
  return row.errorKind !== null || (row.status !== null && row.status >= 400)
}

export function gatewaySourceKey(
  row: Pick<StoredGatewayRequest, 'sourceKind' | 'agentId' | 'keyId'>,
): string {
  return row.sourceKind === 'session' ? `session:${row.agentId}` : `key:${row.keyId ?? ''}`
}

export function gatewayRowTokens(
  row: Pick<StoredGatewayRequest, 'input' | 'output' | 'reasoning' | 'cacheRead' | 'cacheWrite'>,
): number {
  return row.input + row.output + (row.reasoning ?? 0) + row.cacheRead + row.cacheWrite
}

export function computeGatewayRowCost(
  row: Pick<
    StoredGatewayRequest,
    | 'provider'
    | 'model'
    | 'servedModel'
    | 'status'
    | 'errorKind'
    | 'input'
    | 'output'
    | 'reasoning'
    | 'cacheRead'
    | 'cacheWrite'
    | 'cacheWrite1h'
  >,
  pricing: ReadonlyMap<string, ProviderPricingInfo>,
): { cost: number | null; currency: string | null } {
  if (isGatewayError(row)) return { cost: null, currency: null }
  const total = gatewayRowTokens(row)
  if (total <= 0) return { cost: null, currency: null }
  const modelName = row.servedModel || row.model
  const resolved = resolveModelPricing(modelName, row.provider, pricing)
  if (!resolved) return { cost: null, currency: null }
  const { cost } = computeTokenCost(
    {
      input: row.input,
      output: row.output,
      reasoning: row.reasoning ?? 0,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      cacheWrite1h: row.cacheWrite1h,
    },
    resolved.price,
  )
  return { cost, currency: resolved.currency }
}

/** Computes the p-th percentile (0..1) of an ascending numeric array. */
export function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null
  if (sorted.length === 1) return sorted[0]!
  const idx = (sorted.length - 1) * p
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  const weight = idx - lo
  return Math.round(sorted[lo]! * (1 - weight) + sorted[hi]! * weight)
}

export function buildGatewaySummary(params: {
  rows: readonly StoredGatewayRequest[]
  legacyBuckets: readonly LegacyGatewayBucketRow[]
  compareRows: readonly StoredGatewayRequest[]
  compareLegacyBuckets: readonly LegacyGatewayBucketRow[]
  miniBarRows: readonly StoredGatewayRequest[]
  miniBarStarts: readonly number[]
  dayStarts: readonly number[]
  allProviders: readonly string[]
  allSources: readonly GatewaySourceOption[]
  hasTraffic: boolean
  first: number | null
  pricing: ReadonlyMap<string, ProviderPricingInfo>
  now: number
}): GatewayUsageSummary {
  const {
    rows,
    legacyBuckets,
    compareRows,
    compareLegacyBuckets,
    miniBarRows,
    miniBarStarts,
    dayStarts,
    allProviders,
    allSources,
    hasTraffic,
    first,
    pricing,
    now,
  } = params

  const errorsByKind: Partial<Record<GatewayUsageErrorKind, number>> = {}
  const costs: CurrencyAmounts = {}
  const unpricedByProvider: Record<string, number> = {}
  const allTtfts: number[] = []

  const totals: GatewaySummaryTotals = {
    requests: 0,
    errors: 0,
    errorRate: 0,
    errorsByKind,
    tokens: 0,
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheHitRate: null,
    costs,
    unpricedTokens: 0,
    unpricedByProvider,
    ttftP50Ms: null,
    ttftP95Ms: null,
  }

  interface PeriodAcc {
    period: number
    provider: string
    requests: number
    errors: number
    tokens: number
    costs: CurrencyAmounts
  }
  const periodMap = new Map<string, PeriodAcc>()
  const periodKeyCounts = new Map<
    number,
    Map<string, { keyName: string | null; requests: number }>
  >()
  const periodTotalCounts = new Map<number, number>()

  interface SourceAcc {
    key: string
    kind: 'session' | 'key'
    agentId?: AgentId
    sessions: Set<string>
    keyId?: string
    keyName?: string | null
    requests: number
    tokens: number
    costs: CurrencyAmounts
    unpricedTokens: number
  }
  const sourceMap = new Map<string, SourceAcc>()

  interface ModelAcc {
    model: string
    provider: string
    requests: number
    tokens: number
    costs: CurrencyAmounts
    unpricedTokens: number
  }
  const modelMap = new Map<string, ModelAcc>()

  interface ProviderAcc {
    provider: string
    requests: number
    errors: number
    tokens: number
    input: number
    output: number
    reasoning: number
    cacheRead: number
    cacheWrite: number
    costs: CurrencyAmounts
    unpricedTokens: number
    ttfts: number[]
  }
  const providerMap = new Map<string, ProviderAcc>()

  const findPeriod = (at: number): number => {
    if (dayStarts.length < 2) return -1
    if (at < dayStarts[0]! || at >= dayStarts[dayStarts.length - 1]!) return -1
    let lo = 0
    let hi = dayStarts.length - 2
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (at < dayStarts[mid]!) hi = mid - 1
      else if (at >= dayStarts[mid + 1]!) lo = mid + 1
      else return mid
    }
    return -1
  }

  const addProvider = (provider: string): ProviderAcc => {
    let acc = providerMap.get(provider)
    if (!acc) {
      acc = {
        provider,
        requests: 0,
        errors: 0,
        tokens: 0,
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costs: {},
        unpricedTokens: 0,
        ttfts: [],
      }
      providerMap.set(provider, acc)
    }
    return acc
  }

  for (const row of rows) {
    const failed = isGatewayError(row)
    const tok = failed ? 0 : gatewayRowTokens(row)
    const { cost, currency } = computeGatewayRowCost(row, pricing)
    const unpriced = !failed && cost === null ? tok : 0
    const rowCosts: CurrencyAmounts = cost !== null && currency ? { [currency]: cost } : {}

    totals.requests += 1
    if (failed) {
      totals.errors += 1
      const kind = row.errorKind ?? 'upstream'
      errorsByKind[kind] = (errorsByKind[kind] ?? 0) + 1
    } else {
      totals.tokens += tok
      totals.input += row.input
      totals.output += row.output
      totals.reasoning += row.reasoning ?? 0
      totals.cacheRead += row.cacheRead
      totals.cacheWrite += row.cacheWrite
      addCurrencyAmounts(totals.costs, rowCosts)
      if (unpriced > 0) {
        totals.unpricedTokens += unpriced
        unpricedByProvider[row.provider] = (unpricedByProvider[row.provider] ?? 0) + unpriced
      }
      if (row.ttftMs !== null && row.ttftMs >= 0) allTtfts.push(row.ttftMs)
    }

    const period = findPeriod(row.start)
    if (period >= 0) {
      const pKey = `${period}\n${row.provider}`
      let pAcc = periodMap.get(pKey)
      if (!pAcc) {
        pAcc = {
          period,
          provider: row.provider,
          requests: 0,
          errors: 0,
          tokens: 0,
          costs: {},
        }
        periodMap.set(pKey, pAcc)
      }
      pAcc.requests += 1
      if (failed) pAcc.errors += 1
      pAcc.tokens += tok
      addCurrencyAmounts(pAcc.costs, rowCosts)

      periodTotalCounts.set(period, (periodTotalCounts.get(period) ?? 0) + 1)
      if (row.sourceKind === 'key' && row.keyId) {
        let keyMap = periodKeyCounts.get(period)
        if (!keyMap) {
          keyMap = new Map()
          periodKeyCounts.set(period, keyMap)
        }
        const prev = keyMap.get(row.keyId)
        keyMap.set(row.keyId, {
          keyName: prev?.keyName ?? row.keyName,
          requests: (prev?.requests ?? 0) + 1,
        })
      }
    }

    const sKey = gatewaySourceKey(row)
    let sAcc = sourceMap.get(sKey)
    if (!sAcc) {
      sAcc = {
        key: sKey,
        kind: row.sourceKind,
        ...(row.sourceKind === 'session' && row.agentId ? { agentId: row.agentId } : {}),
        sessions: new Set(),
        ...(row.sourceKind === 'key' && row.keyId ? { keyId: row.keyId } : {}),
        keyName: row.keyName,
        requests: 0,
        tokens: 0,
        costs: {},
        unpricedTokens: 0,
      }
      sourceMap.set(sKey, sAcc)
    }
    if (row.sourceKind === 'session' && row.sessionId) sAcc.sessions.add(row.sessionId)
    if (!sAcc.keyName && row.keyName) sAcc.keyName = row.keyName
    sAcc.requests += 1
    sAcc.tokens += tok
    addCurrencyAmounts(sAcc.costs, rowCosts)
    sAcc.unpricedTokens += unpriced

    const displayModel = row.servedModel || row.model
    const mKey = `${row.provider}\n${displayModel}`
    let mAcc = modelMap.get(mKey)
    if (!mAcc) {
      mAcc = {
        model: displayModel,
        provider: row.provider,
        requests: 0,
        tokens: 0,
        costs: {},
        unpricedTokens: 0,
      }
      modelMap.set(mKey, mAcc)
    }
    mAcc.requests += 1
    mAcc.tokens += tok
    addCurrencyAmounts(mAcc.costs, rowCosts)
    mAcc.unpricedTokens += unpriced

    const provAcc = addProvider(row.provider)
    provAcc.requests += 1
    if (failed) provAcc.errors += 1
    else {
      provAcc.tokens += tok
      provAcc.input += row.input
      provAcc.output += row.output
      provAcc.reasoning += row.reasoning ?? 0
      provAcc.cacheRead += row.cacheRead
      provAcc.cacheWrite += row.cacheWrite
      addCurrencyAmounts(provAcc.costs, rowCosts)
      provAcc.unpricedTokens += unpriced
      if (row.ttftMs !== null && row.ttftMs >= 0) provAcc.ttfts.push(row.ttftMs)
    }
  }

  // Fold buckets older than the 90-day detail retention window into totals, periods, and tables.
  for (const b of legacyBuckets) {
    const tok = b.input + b.output + b.reasoning + b.cacheRead + b.cacheWrite
    const resolved = resolveModelPricing(b.model, b.provider, pricing)
    const computed = resolved
      ? computeTokenCost(
          {
            input: b.input,
            output: b.output,
            reasoning: b.reasoning,
            cacheRead: b.cacheRead,
            cacheWrite: b.cacheWrite,
            cacheWrite1h: b.cacheWrite1h,
          },
          resolved.price,
        )
      : null
    const rowCosts: CurrencyAmounts =
      resolved && computed ? { [resolved.currency]: computed.cost } : {}
    const unpriced = resolved ? 0 : tok

    totals.requests += b.rows
    totals.tokens += tok
    totals.input += b.input
    totals.output += b.output
    totals.reasoning += b.reasoning
    totals.cacheRead += b.cacheRead
    totals.cacheWrite += b.cacheWrite
    addCurrencyAmounts(totals.costs, rowCosts)
    if (unpriced > 0) {
      totals.unpricedTokens += unpriced
      unpricedByProvider[b.provider] = (unpricedByProvider[b.provider] ?? 0) + unpriced
    }

    const period = findPeriod(b.quarter * 900_000)
    if (period >= 0) {
      const pKey = `${period}\n${b.provider}`
      let pAcc = periodMap.get(pKey)
      if (!pAcc) {
        pAcc = { period, provider: b.provider, requests: 0, errors: 0, tokens: 0, costs: {} }
        periodMap.set(pKey, pAcc)
      }
      pAcc.requests += b.rows
      pAcc.tokens += tok
      addCurrencyAmounts(pAcc.costs, rowCosts)
    }

    const provAcc = addProvider(b.provider)
    provAcc.requests += b.rows
    provAcc.tokens += tok
    provAcc.input += b.input
    provAcc.output += b.output
    provAcc.reasoning += b.reasoning
    provAcc.cacheRead += b.cacheRead
    provAcc.cacheWrite += b.cacheWrite
    addCurrencyAmounts(provAcc.costs, rowCosts)
    provAcc.unpricedTokens += unpriced

    const mKey = `${b.provider}\n${b.model}`
    let mAcc = modelMap.get(mKey)
    if (!mAcc) {
      mAcc = {
        model: b.model,
        provider: b.provider,
        requests: 0,
        tokens: 0,
        costs: {},
        unpricedTokens: 0,
      }
      modelMap.set(mKey, mAcc)
    }
    mAcc.requests += b.rows
    mAcc.tokens += tok
    addCurrencyAmounts(mAcc.costs, rowCosts)
    mAcc.unpricedTokens += unpriced

    const sKey = b.agentId ? `session:${b.agentId}` : 'key:'
    let sAcc = sourceMap.get(sKey)
    if (!sAcc) {
      sAcc = {
        key: sKey,
        kind: b.agentId ? 'session' : 'key',
        ...(b.agentId ? { agentId: b.agentId } : {}),
        sessions: new Set(),
        requests: 0,
        tokens: 0,
        costs: {},
        unpricedTokens: 0,
      }
      sourceMap.set(sKey, sAcc)
    }
    sAcc.requests += b.rows
    sAcc.tokens += tok
    addCurrencyAmounts(sAcc.costs, rowCosts)
    sAcc.unpricedTokens += unpriced
  }

  totals.errorRate = totals.requests > 0 ? totals.errors / totals.requests : 0
  const totalInputSide = totals.input + totals.cacheRead + totals.cacheWrite
  totals.cacheHitRate = totalInputSide > 0 ? totals.cacheRead / totalInputSide : null
  allTtfts.sort((a, b) => a - b)
  totals.ttftP50Ms = percentile(allTtfts, 0.5)
  totals.ttftP95Ms = percentile(allTtfts, 0.95)

  // Attach dominant gateway key metadata to periods where one key accounts for most requests.
  const dominantByPeriod = new Map<
    number,
    { keyId: string; keyName: string | null; requests: number }
  >()
  for (const [period, keyMap] of periodKeyCounts) {
    const periodTotal = periodTotalCounts.get(period) ?? 0
    let best: { keyId: string; keyName: string | null; requests: number } | null = null
    for (const [keyId, info] of keyMap) {
      if (!best || info.requests > best.requests) {
        best = { keyId, keyName: info.keyName, requests: info.requests }
      }
    }
    if (best && periodTotal > 0 && best.requests >= 10 && best.requests / periodTotal >= 0.7) {
      dominantByPeriod.set(period, best)
    }
  }

  const periods: GatewayPeriodBucket[] = [...periodMap.values()].map((acc) => {
    const dom = dominantByPeriod.get(acc.period)
    return {
      period: acc.period,
      provider: acc.provider,
      requests: acc.requests,
      errors: acc.errors,
      tokens: acc.tokens,
      costs: acc.costs,
      ...(dom ? { dominantKey: dom } : {}),
    }
  })

  const bySource: GatewaySourceRow[] = [...sourceMap.values()]
    .map((acc) => ({
      key: acc.key,
      kind: acc.kind,
      ...(acc.agentId ? { agentId: acc.agentId } : {}),
      sessionCount: acc.sessions.size,
      ...(acc.keyId ? { keyId: acc.keyId } : {}),
      ...(acc.keyName !== undefined ? { keyName: acc.keyName } : {}),
      requests: acc.requests,
      tokens: acc.tokens,
      costs: acc.costs,
      unpricedTokens: acc.unpricedTokens,
    }))
    .sort((a, b) => b.requests - a.requests || b.tokens - a.tokens)

  const byModel: GatewayModelRow[] = [...modelMap.values()].sort(
    (a, b) => b.requests - a.requests || b.tokens - a.tokens,
  )

  const byProvider: GatewayProviderRow[] = [...providerMap.values()]
    .map((acc) => {
      acc.ttfts.sort((a, b) => a - b)
      const inSide = acc.input + acc.cacheRead + acc.cacheWrite
      return {
        provider: acc.provider,
        requests: acc.requests,
        errors: acc.errors,
        errorRate: acc.requests > 0 ? acc.errors / acc.requests : 0,
        tokens: acc.tokens,
        input: acc.input,
        output: acc.output,
        reasoning: acc.reasoning,
        cacheRead: acc.cacheRead,
        cacheWrite: acc.cacheWrite,
        cacheHitRate: inSide > 0 ? acc.cacheRead / inSide : null,
        costs: acc.costs,
        unpricedTokens: acc.unpricedTokens,
        ttftP50Ms: percentile(acc.ttfts, 0.5),
      }
    })
    .sort((a, b) => b.requests - a.requests || b.tokens - a.tokens)

  let compare: GatewayUsageSummary['compare'] = null
  if (compareRows.length > 0 || compareLegacyBuckets.length > 0) {
    const compareCosts: CurrencyAmounts = {}
    let compareRequests = 0
    let compareTokens = 0
    for (const row of compareRows) {
      compareRequests += 1
      if (!isGatewayError(row)) {
        compareTokens += gatewayRowTokens(row)
        const { cost, currency } = computeGatewayRowCost(row, pricing)
        if (cost !== null && currency) addCurrencyAmounts(compareCosts, { [currency]: cost })
      }
    }
    for (const b of compareLegacyBuckets) {
      compareRequests += b.rows
      compareTokens += b.input + b.output + b.reasoning + b.cacheRead + b.cacheWrite
      const resolved = resolveModelPricing(b.model, b.provider, pricing)
      if (resolved) {
        const { cost } = computeTokenCost(
          {
            input: b.input,
            output: b.output,
            reasoning: b.reasoning,
            cacheRead: b.cacheRead,
            cacheWrite: b.cacheWrite,
            cacheWrite1h: b.cacheWrite1h,
          },
          resolved.price,
        )
        addCurrencyAmounts(compareCosts, { [resolved.currency]: cost })
      }
    }
    compare = { requests: compareRequests, tokens: compareTokens, costs: compareCosts }
  }

  const miniBars: GatewayUsageSummary['miniBars'] = []
  for (let i = 0; i < miniBarStarts.length - 1; i++) {
    miniBars.push({
      from: miniBarStarts[i]!,
      to: miniBarStarts[i + 1]!,
      requests: 0,
      tokens: 0,
    })
  }
  for (const row of miniBarRows) {
    for (const bar of miniBars) {
      if (row.start >= bar.from && row.start < bar.to) {
        bar.requests += 1
        if (!isGatewayError(row)) bar.tokens += gatewayRowTokens(row)
        break
      }
    }
  }

  return {
    hasTraffic,
    first,
    providers: [...allProviders],
    sources: [...allSources],
    totals,
    compare,
    miniBars,
    periods,
    bySource,
    byModel,
    byProvider,
    pricesAsOf: PRICES.asOf,
    readAt: now,
  }
}

/** Max gap between consecutive requests from the same source+provider+model to treat as a retry chain. */
const RETRY_GAP_MS = 120_000

/**
 * Derives retry attempt numbers and follow-up outcomes for failed gateway requests by inspecting
 * neighboring requests from the same source, provider, and normalized model.
 */
export function annotateGatewayRetries(
  items: GatewayRequestLogItem[],
  neighbors: readonly StoredGatewayRequest[],
): GatewayRequestLogItem[] {
  if (items.length === 0 || neighbors.length === 0) return items
  const groups = new Map<string, StoredGatewayRequest[]>()
  const groupKey = (r: {
    sourceKind: 'session' | 'key'
    sessionId: string | null
    keyId: string | null
    provider: string
    model: string
  }) =>
    `${r.sourceKind}:${r.sourceKind === 'session' ? (r.sessionId ?? '') : (r.keyId ?? '')}:${r.provider}:${normalizeModel(r.model)}`

  for (const row of neighbors) {
    const key = groupKey(row)
    const list = groups.get(key)
    if (list) list.push(row)
    else groups.set(key, [row])
  }
  for (const list of groups.values()) {
    list.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id))
  }

  return items.map((item) => {
    if (!isGatewayError(item)) return item
    const chain = groups.get(groupKey(item))
    if (!chain) return item
    const idx = chain.findIndex((r) => r.id === item.id)
    if (idx < 0) return item

    // Walk backwards across consecutive failures within RETRY_GAP_MS to determine retry attempt number.
    let priorFailures = 0
    for (let i = idx - 1; i >= 0; i--) {
      const prev = chain[i]!
      const next = chain[i + 1]!
      if (next.start - prev.start > RETRY_GAP_MS) break
      if (!isGatewayError(prev)) break
      priorFailures++
    }
    const attempt = priorFailures > 0 ? priorFailures + 1 : null

    // Look forward for a subsequent successful retry within RETRY_GAP_MS.
    let followUp: GatewayRetryFollowUp | null = null
    let step = priorFailures + 1
    for (let i = idx + 1; i < chain.length; i++) {
      const prev = chain[i - 1]!
      const curr = chain[i]!
      if (curr.start - prev.start > RETRY_GAP_MS) break
      step++
      if (!isGatewayError(curr)) {
        followUp = {
          at: curr.start,
          attempt: step,
          status: curr.status,
          ttftMs: curr.ttftMs,
        }
        break
      }
    }

    return {
      ...item,
      ...(attempt !== null ? { retryAttempt: attempt } : {}),
      ...(followUp !== null ? { retryFollowUp: followUp } : {}),
    }
  })
}
