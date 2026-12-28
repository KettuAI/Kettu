// Usage read from several hosts with the same days and clock, added up as one host's.

import type { AgentId } from '@shared/thread'
import type { TokenParts, UsageSummary } from '@shared/usage'
import type { UsagePage } from '@renderer/stores/usage'

/** An agent on one computer, null being this one. */
export interface UsagePlace {
  hostId: string | null
  agentId: AgentId
}

/** Each computer's answers behind a page, before they are added up: the same ones in each part. */
export interface HostSummaries {
  /** By host; a host that did not answer all that was asked is absent. */
  summaries: ReadonlyMap<string | null, UsageSummary>
  /** The sums the trend is drawn from when they are not the days'. */
  hours: ReadonlyMap<string | null, UsageSummary>
  /** Yesterday up to the same time, when today is set against it. */
  sameTime: ReadonlyMap<string | null, UsageSummary>
}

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

function addParts(a: TokenParts, b: TokenParts): TokenParts {
  const sum = { cost: addCost(a.cost, b.cost) } as TokenParts
  for (const key of COUNTS) sum[key] = a[key] + b[key]
  const unknown = (a.unknownRequests ?? 0) + (b.unknownRequests ?? 0)
  if (unknown > 0) sum.unknownRequests = unknown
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
  for (const summary of summaries) {
    for (const [agentId, source] of Object.entries(summary.sources)) {
      sources[agentId as keyof typeof sources] ??= source
    }
  }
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
    pricesAsOf: summaries[0]!.pricesAsOf,
  }
}

/** The hosts' summaries as one, with the rows of `places` alone. */
function mergePlaces(
  summaries: ReadonlyMap<string | null, UsageSummary>,
  places: readonly UsagePlace[],
): UsageSummary {
  return mergeSummaries(
    [...summaries].map(([hostId, summary]) => {
      const ids = new Set(places.filter((p) => p.hostId === hostId).map((p) => p.agentId))
      const kept = <T extends { agentId: AgentId }>(rows: readonly T[]): T[] =>
        rows.filter((row) => ids.has(row.agentId))
      return {
        ...summary,
        days: kept(summary.days),
        // A host from before the hours of the day answers without them.
        clock: kept(summary.clock ?? []),
        models: kept(summary.models),
        projects: kept(summary.projects),
        sources: Object.fromEntries(
          Object.entries(summary.sources).filter(([agentId]) => ids.has(agentId as AgentId)),
        ),
      }
    }),
  )
}

/**
 * The page with one account's usage: an agent's id alone does not tell its account, since each
 * computer's default Codex may be signed in to another. The agents listed stay all of the page's.
 */
export function pageOfPlaces(page: UsagePage, places: readonly UsagePlace[]): UsagePage {
  const { summaries, hours, sameTime } = page.byHost
  const missing = page.missing.filter((hostId) => places.some((place) => place.hostId === hostId))
  return {
    ...page,
    missing,
    unread: missing.length > 0 && !places.some((place) => summaries.has(place.hostId)),
    summary: mergePlaces(summaries, places),
    hours: page.hours && { ...page.hours, summary: mergePlaces(hours, places) },
    sameTime: page.sameTime && mergePlaces(sameTime, places),
  }
}
