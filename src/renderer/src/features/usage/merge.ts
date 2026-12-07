// Usage read from several hosts with the same days and clock, added up as one host's.

import {
  addCurrencyAmounts,
  type CurrencyAmounts,
  type GatewayModelRow,
  type GatewayPeriodBucket,
  type GatewayProviderRow,
  type GatewaySourceOption,
  type GatewaySourceRow,
  type GatewayUsageErrorKind,
  type GatewayUsageSummary,
  type ProviderUsageCardStats,
  type TokenParts,
  type UsageSummary,
} from '@shared/usage'

const COUNTS = [
  'requests',
  'turns',
  'unpricedTokens',
  'cacheSaved',
  'input',
  'output',
  'reasoning',
  'cacheRead',
  'cacheWrite',
] as const

/** Dollars of two sums; null only while neither had a priced model. */
export function addCost(a: number | null, b: number | null): number | null {
  return a === null ? b : b === null ? a : a + b
}

function mergeCurrencies(
  a: CurrencyAmounts | undefined,
  b: CurrencyAmounts | undefined,
): CurrencyAmounts | undefined {
  if (!a && !b) return undefined
  const next: CurrencyAmounts = {}
  addCurrencyAmounts(next, a)
  addCurrencyAmounts(next, b)
  return Object.keys(next).length > 0 ? next : undefined
}

function addParts(a: TokenParts, b: TokenParts): TokenParts {
  const sum = { cost: addCost(a.cost, b.cost) } as TokenParts
  for (const key of COUNTS) sum[key] = a[key] + b[key]
  const costs = mergeCurrencies(a.costs, b.costs)
  const gatewayCosts = mergeCurrencies(a.gatewayCosts, b.gatewayCosts)
  const subscriptionCosts = mergeCurrencies(a.subscriptionCosts, b.subscriptionCosts)
  const cacheSavedByCurrency = mergeCurrencies(a.cacheSavedByCurrency, b.cacheSavedByCurrency)
  if (costs) sum.costs = costs
  if (gatewayCosts) sum.gatewayCosts = gatewayCosts
  if (subscriptionCosts) sum.subscriptionCosts = subscriptionCosts
  if (cacheSavedByCurrency) sum.cacheSavedByCurrency = cacheSavedByCurrency
  return sum
}

function mergeRows<T extends TokenParts>(lists: readonly T[][], key: (row: T) => string): T[] {
  const rows = new Map<string, T>()
  for (const list of lists) {
    for (const row of list) {
      const id = key(row)
      const was = rows.get(id)
      rows.set(id, was ? { ...was, ...addParts(was, row) } : row)
    }
  }
  return [...rows.values()]
}

/**
 * The hosts' summaries as one. Agents of the same id on two hosts, as each one's default Claude
 * Code, count as one agent; another host's projects already name their host in their path.
 */
export function mergeSummaries(summaries: readonly UsageSummary[]): UsageSummary {
  if (summaries.length === 1) return summaries[0]!
  const firsts = summaries.map((s) => s.first).filter((first): first is number => first !== null)
  const sources: UsageSummary['sources'] = {}
  const unpricedByProvider: Record<string, number> = {}
  for (const summary of summaries) {
    for (const [agentId, source] of Object.entries(summary.sources)) {
      sources[agentId as keyof typeof sources] ??= source
    }
    for (const [provider, tok] of Object.entries(summary.unpricedByProvider ?? {})) {
      unpricedByProvider[provider] = (unpricedByProvider[provider] ?? 0) + tok
    }
  }
  const providers = [...new Set(summaries.flatMap((s) => s.providers ?? []))].sort()
  const hasGatewayTraffic = summaries.some((s) => s.hasGatewayTraffic === true)
  return {
    days: mergeRows(
      summaries.map((s) => s.days),
      (row) => `${row.day}\n${row.agentId}`,
    ),
    clock: mergeRows(
      summaries.map((s) => s.clock),
      (row) => `${row.hour}\n${row.agentId}`,
    ),
    models: mergeRows(
      summaries.map((s) => s.models),
      (row) => JSON.stringify([row.agentId, row.model]),
    ),
    projects: mergeRows(
      summaries.map((s) => s.projects),
      (row) => JSON.stringify([row.agentId, row.project]),
    ),
    sources,
    first: firsts.length > 0 ? Math.min(...firsts) : null,
    agents: [...new Set(summaries.flatMap((s) => s.agents))],
    providers,
    hasGatewayTraffic,
    ...(Object.keys(unpricedByProvider).length > 0 ? { unpricedByProvider } : {}),
    pricesAsOf: summaries[0]!.pricesAsOf,
  }
}

/** Merges per-provider monthly/daily card figures across hosts. */
export function mergeProviderOverviews(
  lists: readonly ProviderUsageCardStats[][],
): ProviderUsageCardStats[] {
  if (lists.length === 1) return lists[0]!
  const map = new Map<string, ProviderUsageCardStats>()
  for (const list of lists) {
    for (const item of list) {
      const prev = map.get(item.provider)
      if (!prev) {
        map.set(item.provider, {
          ...item,
          monthCosts: { ...item.monthCosts },
          todayCosts: { ...item.todayCosts },
        })
        continue
      }
      prev.monthTokens += item.monthTokens
      prev.monthRequests += item.monthRequests
      addCurrencyAmounts(prev.monthCosts, item.monthCosts)
      prev.monthUnpricedTokens += item.monthUnpricedTokens
      prev.todayTokens += item.todayTokens
      prev.todayRequests += item.todayRequests
      addCurrencyAmounts(prev.todayCosts, item.todayCosts)
      prev.todayUnpricedTokens += item.todayUnpricedTokens
    }
  }
  return [...map.values()].sort(
    (a, b) => b.monthRequests - a.monthRequests || b.monthTokens - a.monthTokens,
  )
}

/** Merges Kettu gateway summaries across hosts. */
export function mergeGatewaySummaries(
  summaries: readonly GatewayUsageSummary[],
): GatewayUsageSummary {
  if (summaries.length === 1) return summaries[0]!
  const firsts = summaries.map((s) => s.first).filter((v): v is number => v !== null)
  const errorsByKind: Partial<Record<GatewayUsageErrorKind, number>> = {}
  const costs: CurrencyAmounts = {}
  const unpricedByProvider: Record<string, number> = {}
  let requests = 0
  let errors = 0
  let tokens = 0
  let input = 0
  let output = 0
  let reasoning = 0
  let cacheRead = 0
  let cacheWrite = 0
  let unpricedTokens = 0
  let ttftP50Sum = 0
  let ttftP50Weight = 0
  let ttftP95Max: number | null = null

  const sourceOpts = new Map<string, GatewaySourceOption>()
  const periodMap = new Map<string, GatewayPeriodBucket>()
  const bySourceMap = new Map<string, GatewaySourceRow>()
  const byModelMap = new Map<string, GatewayModelRow>()
  const byProviderMap = new Map<string, GatewayProviderRow>()
  const byProviderTtftWeight = new Map<string, number>()
  const miniBarMap = new Map<
    number,
    { from: number; to: number; requests: number; tokens: number }
  >()
  let compare: GatewayUsageSummary['compare'] = null

  for (const s of summaries) {
    requests += s.totals.requests
    errors += s.totals.errors
    tokens += s.totals.tokens
    input += s.totals.input
    output += s.totals.output
    reasoning += s.totals.reasoning
    cacheRead += s.totals.cacheRead
    cacheWrite += s.totals.cacheWrite
    unpricedTokens += s.totals.unpricedTokens
    addCurrencyAmounts(costs, s.totals.costs)
    for (const [k, v] of Object.entries(s.totals.errorsByKind)) {
      if (v)
        errorsByKind[k as GatewayUsageErrorKind] =
          (errorsByKind[k as GatewayUsageErrorKind] ?? 0) + v
    }
    for (const [p, v] of Object.entries(s.totals.unpricedByProvider)) {
      unpricedByProvider[p] = (unpricedByProvider[p] ?? 0) + v
    }
    const okCount = Math.max(0, s.totals.requests - s.totals.errors)
    if (s.totals.ttftP50Ms !== null && okCount > 0) {
      ttftP50Sum += s.totals.ttftP50Ms * okCount
      ttftP50Weight += okCount
    }
    if (s.totals.ttftP95Ms !== null) {
      ttftP95Max =
        ttftP95Max === null ? s.totals.ttftP95Ms : Math.max(ttftP95Max, s.totals.ttftP95Ms)
    }
    for (const opt of s.sources) {
      const prev = sourceOpts.get(opt.key)
      if (!prev) sourceOpts.set(opt.key, { ...opt })
      else if (opt.kind === 'session') {
        prev.sessionCount = (prev.sessionCount ?? 0) + (opt.sessionCount ?? 0)
      }
    }
    for (const p of s.periods) {
      const k = `${p.period}\n${p.provider}`
      const prev = periodMap.get(k)
      if (!prev) periodMap.set(k, { ...p, costs: { ...p.costs } })
      else {
        prev.requests += p.requests
        prev.errors += p.errors
        prev.tokens += p.tokens
        addCurrencyAmounts(prev.costs, p.costs)
        if (!prev.dominantKey && p.dominantKey) prev.dominantKey = p.dominantKey
      }
    }
    for (const r of s.bySource) {
      const prev = bySourceMap.get(r.key)
      if (!prev) bySourceMap.set(r.key, { ...r, costs: { ...r.costs } })
      else {
        prev.sessionCount += r.sessionCount
        prev.requests += r.requests
        prev.tokens += r.tokens
        prev.unpricedTokens += r.unpricedTokens
        addCurrencyAmounts(prev.costs, r.costs)
      }
    }
    for (const m of s.byModel) {
      const k = `${m.provider}\n${m.model}`
      const prev = byModelMap.get(k)
      if (!prev) byModelMap.set(k, { ...m, costs: { ...m.costs } })
      else {
        prev.requests += m.requests
        prev.tokens += m.tokens
        prev.unpricedTokens += m.unpricedTokens
        addCurrencyAmounts(prev.costs, m.costs)
      }
    }
    for (const pr of s.byProvider) {
      const prev = byProviderMap.get(pr.provider)
      const w = Math.max(0, pr.requests - pr.errors)
      if (!prev) {
        byProviderMap.set(pr.provider, { ...pr, costs: { ...pr.costs } })
        byProviderTtftWeight.set(pr.provider, pr.ttftP50Ms !== null ? w : 0)
      } else {
        prev.requests += pr.requests
        prev.errors += pr.errors
        prev.tokens += pr.tokens
        prev.input += pr.input
        prev.output += pr.output
        prev.reasoning += pr.reasoning
        prev.cacheRead += pr.cacheRead
        prev.cacheWrite += pr.cacheWrite
        prev.unpricedTokens += pr.unpricedTokens
        addCurrencyAmounts(prev.costs, pr.costs)
        if (pr.ttftP50Ms !== null && w > 0) {
          const prevWeight = byProviderTtftWeight.get(pr.provider) ?? 0
          const prevSum = (prev.ttftP50Ms ?? 0) * prevWeight
          const nextWeight = prevWeight + w
          byProviderTtftWeight.set(pr.provider, nextWeight)
          prev.ttftP50Ms = Math.round((prevSum + pr.ttftP50Ms * w) / nextWeight)
        }
      }
    }
    for (const b of s.miniBars) {
      const prev = miniBarMap.get(b.from)
      if (!prev) miniBarMap.set(b.from, { ...b })
      else {
        prev.requests += b.requests
        prev.tokens += b.tokens
      }
    }
    if (s.compare) {
      if (!compare) {
        compare = {
          requests: s.compare.requests,
          tokens: s.compare.tokens,
          costs: { ...s.compare.costs },
        }
      } else {
        compare.requests += s.compare.requests
        compare.tokens += s.compare.tokens
        addCurrencyAmounts(compare.costs, s.compare.costs)
      }
    }
  }

  const inputSide = input + cacheRead + cacheWrite
  const byProvider: GatewayProviderRow[] = [...byProviderMap.values()]
    .map((row) => {
      const inSide = row.input + row.cacheRead + row.cacheWrite
      return {
        ...row,
        errorRate: row.requests > 0 ? row.errors / row.requests : 0,
        cacheHitRate: inSide > 0 ? row.cacheRead / inSide : null,
      }
    })
    .sort((a, b) => b.requests - a.requests || b.tokens - a.tokens)

  return {
    hasTraffic: summaries.some((s) => s.hasTraffic),
    first: firsts.length > 0 ? Math.min(...firsts) : null,
    providers: [...new Set(summaries.flatMap((s) => s.providers))].sort(),
    sources: [...sourceOpts.values()],
    totals: {
      requests,
      errors,
      errorRate: requests > 0 ? errors / requests : 0,
      errorsByKind,
      tokens,
      input,
      output,
      reasoning,
      cacheRead,
      cacheWrite,
      cacheHitRate: inputSide > 0 ? cacheRead / inputSide : null,
      costs,
      unpricedTokens,
      unpricedByProvider,
      ttftP50Ms: ttftP50Weight > 0 ? Math.round(ttftP50Sum / ttftP50Weight) : null,
      ttftP95Ms: ttftP95Max,
    },
    compare,
    miniBars: [...miniBarMap.values()].sort((a, b) => a.from - b.from),
    periods: [...periodMap.values()],
    bySource: [...bySourceMap.values()].sort(
      (a, b) => b.requests - a.requests || b.tokens - a.tokens,
    ),
    byModel: [...byModelMap.values()].sort(
      (a, b) => b.requests - a.requests || b.tokens - a.tokens,
    ),
    byProvider,
    pricesAsOf: summaries[0]!.pricesAsOf,
    readAt: Math.max(...summaries.map((s) => s.readAt)),
  }
}
