import { create } from 'zustand'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { CONTEXT_REFRESH_MS, type ContextReport } from '@shared/context'
export type { ContextReport } from '@shared/context'
import type { ResetSpendCode } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type {
  GatewayRequestLogItem,
  GatewayRequestLogPage,
  GatewayUsageSummary,
  ProviderUsageCardStats,
  UsageAgentId,
  UsageScope,
  UsageStatus,
  UsageSummary,
  UsageTotal,
} from '@shared/usage'
import { monthWindow } from '@renderer/features/usage/currency'
import {
  addDays,
  clockZones,
  comparison,
  dayOf,
  dayStarts,
  firstDayOfWeek,
  heatmapRange,
  hourStarts,
  oneDay,
  rangeOf,
  type AgentFilter,
  type Comparison,
  type DayRange,
  type Generations,
  type Metric,
  type ProviderFilter,
  type RangeChoice,
  type UsageViewMode,
} from '@renderer/features/usage/model'
import {
  addCost,
  mergeGatewaySummaries,
  mergeProviderOverviews,
  mergeSummaries,
} from '@renderer/features/usage/merge'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { limitWays, type LimitWay } from '@renderer/lib/plan-readings'
import {
  isUsagePageFresh,
  shouldAutoSyncHost,
  USAGE_SYNC_FRESH_MS,
  USAGE_VISIT_FRESH_MS,
  type UsagePageFreshnessInput,
} from '@renderer/lib/usage-freshness'
import { agentsOn, listedAgents, useAgentsStore } from './agents'

export {
  isUsagePageFresh,
  shouldAutoSyncHost,
  USAGE_SYNC_FRESH_MS,
  USAGE_VISIT_FRESH_MS,
  type UsagePageFreshnessInput,
}
import { otherHosts, shownHosts, useHostsStore } from './hosts'
import { useViewStore } from './view'

/** What the usage page shows; kept while the app runs, back to the defaults on launch. */
export interface UsageFilters {
  /** Which view of the Usage page is shown: overall usage or the Kettu gateway view. */
  view: UsageViewMode
  /** What the figures count: tokens, requests (turns under Kettu only), or cost. */
  metric: Metric
  /** Metric selected inside the Kettu gateway view (defaults to requests). */
  gatewayMetric: Metric
  agent: AgentFilter
  /** Selected provider id, or 'all' for all providers and subscriptions. */
  provider: ProviderFilter
  /** Selected gateway source filter ('session:<agentId>' or 'key:<keyId>'), or 'all'. */
  gatewaySource: string | 'all'
  range: RangeChoice
  scope: UsageScope
  /** Selected model id ('' for unknown model), or null for all models. */
  model: string | null
  /** Selected project path ('' for no project / scratch), or null for all projects. */
  project: string | null
}

/** The page's figures, with the days they were read for. */
export interface UsagePage {
  /** The hosts they were read for, as `usageKey` names them. */
  key: string
  /** The range, source and drill-down filters they were read for. */
  filters: Pick<UsageFilters, 'range' | 'scope' | 'model' | 'project' | 'provider'>
  /** The `figures` generation of the range and source they were read for. */
  generation: number
  today: number
  firstDay: number
  /** The day starts the summary's `day` indexes into, plus the end of the last day. */
  starts: number[]
  range: DayRange
  summary: UsageSummary
  /** Monthly and daily totals for each provider with gateway traffic, for provider cards. */
  providerCards: ProviderUsageCardStats[]
  /** Each host's agents with usage in the range, by host id, '' for this computer. */
  used: Record<string, AgentId[]>
  /** A one-day range's sums per hour, for its trend; null for a longer range. */
  hours: { starts: number[]; summary: UsageSummary } | null
  /** The days the summary's hours of the day cover: the range, or the last 30 days for one day. */
  clock: DayRange
  /** What the figures are set against; the days before the range are among `starts`. */
  compare: Comparison
  /** Yesterday up to the time it was read, when today is set against it. */
  sameTime: UsageSummary | null
}

/** Kettu gateway view figures and series for the active filters. */
export interface GatewayPage {
  key: string
  filters: {
    range: RangeChoice
    provider: ProviderFilter
    source: string | 'all'
  }
  today: number
  firstDay: number
  starts: number[]
  range: DayRange
  hourly: boolean
  compare: Comparison
  summary: GatewayUsageSummary
}

export interface GatewayLogState {
  items: GatewayRequestLogItem[]
  total: number
  errorTotal: number
  hasMore: boolean
  loading: boolean
  loadingMore: boolean
  error: string | null
  errorsOnly: boolean
}

/** Days the hours of the day cover when the range is one day, whose trend is by hour already. */
export const CLOCK_DAYS = 30

/** 分解卡片的分组维度。 */
export type UsageBreakdownGrouping = 'model' | 'project' | 'agent' | 'type'

export interface UsageTrendLegendState {
  drawn: string
  hidden: readonly UsageAgentId[]
}

/** 用量页运行期 UI 状态（分解卡片分组/展开、趋势图图例与滚动位置，非持久化）。 */
export interface UsageUiState {
  breakdownGrouping: UsageBreakdownGrouping
  breakdownExpanded: boolean
  trendLegend: UsageTrendLegendState
  scrollTop: number
}

export const DEFAULT_USAGE_UI: UsageUiState = {
  breakdownGrouping: 'model',
  breakdownExpanded: false,
  trendLegend: { drawn: '', hidden: [] },
  scrollTop: 0,
}

interface UsageStore {
  /** Each session's last context breakdown. */
  context: Record<string, ContextReport>
  status: UsageStatus | null
  /** Today's tokens on the window's hosts, for the sidebar; null until read. */
  today: number | null
  /** Today's estimated cost in dollars; null until read, or while no model had a price. */
  todayCost: number | null
  filters: UsageFilters
  /** 用量页非持久化 UI 状态，切去其他会话再切回时保留。 */
  ui: UsageUiState
  /** How many times the filters have changed; the page carries `figures` once its figures arrive. */
  generations: Generations
  page: UsagePage | null
  loading: boolean
  error: string | null
  gatewayPage: GatewayPage | null
  gatewayLoading: boolean
  gatewayError: string | null
  gatewayLog: GatewayLogState
}

export const DEFAULT_FILTERS: UsageFilters = {
  view: 'usage',
  metric: 'tokens',
  gatewayMetric: 'requests',
  agent: 'all',
  provider: 'all',
  gatewaySource: 'all',
  range: { kind: '1' },
  scope: 'computer',
  model: null,
  project: null,
}

const DEFAULT_GATEWAY_LOG: GatewayLogState = {
  items: [],
  total: 0,
  errorTotal: 0,
  hasMore: false,
  loading: false,
  loadingMore: false,
  error: null,
  errorsOnly: false,
}

export const useUsageStore = create<UsageStore>()(() => ({
  context: {},
  status: null,
  today: null,
  todayCost: null,
  filters: DEFAULT_FILTERS,
  ui: DEFAULT_USAGE_UI,
  generations: { agent: 0, figures: 0 },
  page: null,
  loading: false,
  error: null,
  gatewayPage: null,
  gatewayLoading: false,
  gatewayError: null,
  gatewayLog: DEFAULT_GATEWAY_LOG,
}))

/** 更新用量页运行期 UI 状态（分解卡片维度、展开态、趋势图例与滚动位置）。 */
export function setUsageUi(patch: Partial<UsageUiState>): void {
  useUsageStore.setState((s) => ({ ui: { ...s.ui, ...patch } }))
}

function setReport(sessionId: string, report: ContextReport): void {
  useUsageStore.setState((s) => ({ context: { ...s.context, [sessionId]: report } }))
}

/** Reads a report on demand for hosts without a pushed snapshot, or retries a stale snapshot. */
export function loadContext(sessionId: string, key: string, force = false): void {
  const current = useUsageStore.getState().context[sessionId]
  const fresh = current?.breakdown && Date.now() - current.breakdown.observedAt < CONTEXT_REFRESH_MS
  if (current && (current.loading || (!force && fresh && current.key === key && !current.error)))
    return
  setReport(sessionId, {
    key,
    breakdown: current?.breakdown ?? null,
    loading: true,
    error: null,
  })
  host('sessions.context', { sessionId })
    .then((breakdown) =>
      setReport(sessionId, {
        key: breakdown ? `${breakdown.used}/${breakdown.size}` : key,
        breakdown,
        loading: false,
        error: null,
      }),
    )
    .catch((error: unknown) =>
      setReport(sessionId, {
        key,
        breakdown: current?.breakdown ?? null,
        loading: false,
        error: errorMessage(error),
      }),
    )
}

/** Asks the agent for the current use of its plan limits; they arrive in its status. */
export function refreshLimits(agentId: AgentId, hostId: string | null = null): Promise<void> {
  return hostAt(hostId, 'agents.refreshLimits', { agentId })
}

/** Spends one of an account's reset credits through `hostId`'s agent; it cannot be undone. */
export function spendReset(
  hostId: string | null,
  agentId: AgentId,
  creditId: string,
  requestId: string,
): Promise<{ code: ResetSpendCode }> {
  return hostAt(hostId, 'agents.spendReset', { agentId, creditId, requestId })
}

/** What reads every plan limit this window knows of, by card key, each account once. */
export function planLimitWays(): Map<string, LimitWay[]> {
  const state = useAgentsStore.getState()
  const hosts = [null, ...otherHosts(useHostsStore.getState()).map((h) => h.id)]
  return limitWays(
    hosts.map((hostId) => ({ hostId, agents: listedAgents(agentsOn(state, hostId)) })),
    reachable,
  )
}

/** Reads a card's limits through the first of `ways` that answers; rejects as the last one did. */
export async function readLimitsThrough(ways: readonly LimitWay[]): Promise<void> {
  let error: unknown = new Error('No host to read the plan limits through')
  for (const way of ways) {
    try {
      await refreshLimits(way.agentId, way.hostId)
      return
    } catch (failed) {
      error = failed
    }
  }
  throw error
}

/** The hosts the window's usage covers, this computer (null) first: the one chosen, or each. */
export function usageHosts(): (string | null)[] {
  return shownHosts(otherHosts(useHostsStore.getState()), useViewStore.getState().hostFilter)
}

const ALL_HOSTS = '*'

/** One host's id, '' for this computer, or every host. */
function usageKey(hosts: readonly (string | null)[]): string {
  return hosts.length === 1 ? (hosts[0] ?? '') : ALL_HOSTS
}

/** Whether a host answers now: this computer always, another while it is online. */
export function reachable(hostId: string | null): boolean {
  if (hostId === null) return true
  const other = otherHosts(useHostsStore.getState()).find((h) => h.id === hostId)
  return other?.connection.state === 'online'
}

/** The last page read for each choice of hosts, shown while a chosen host is away. */
const keptPages = new BoundedMap<string, UsagePage>(20)
const keptGatewayPages = new BoundedMap<string, GatewayPage>(20)

/** Each host's answers behind the page, so a change on one host reads only that host again. */
interface PageParts {
  /** The read they came from, as `request` numbers it. */
  request: number
  page: UsagePage
  /** By host; a host that did not answer is absent. */
  summaries: Map<string | null, UsageSummary>
  /** Monthly/daily provider overviews, by host. */
  providerCards: Map<string | null, ProviderUsageCardStats[]>
  /** A one-day range's sums per hour, by host. */
  hours: Map<string | null, UsageSummary>
  /** Yesterday up to the same time, by host, when today is set against it. */
  sameTime: Map<string | null, UsageSummary>
}

let pageOpen = false
let request = 0
let gatewayRequest = 0
let gatewayLogRequest = 0
let parts: PageParts | null = null
let reading: Promise<void> | null = null
let readAgain = false
/** 每次收到用量变更或主机集合变化时递增，用于使短时访问缓存立即失效。 */
let dirtyEpoch = 0
/** 最近一次成功落盘 `page` 对应的毫秒时间戳，0 表示已过期或尚未读取。 */
let pageReadAt = 0
/** 各主机最近一次触发 `usage.sync` 的毫秒时间戳（键为 hostId，本机为 ''）。 */
const lastSyncedAt = new Map<string, number>()
/** Hosts whose usage changed while the whole page was read, read again once it is. */
const changedMeanwhile = new Set<string | null>()

/** The page came into view or left it; while it shows, a change in the figures reads them again. */
export function usagePageShown(shown: boolean): void {
  pageOpen = shown
  if (!shown) return
  const now = Date.now()
  const hosts = usageHosts()
  const key = usageKey(hosts)
  const targets = hosts.filter(reachable)
  const { page, error, filters, generations } = useUsageStore.getState()
  const fresh =
    targets.length > 0 &&
    isUsagePageFresh({
      page,
      error,
      filters,
      figuresGeneration: generations.figures,
      key,
      today: dayOf(now),
      firstDay: firstDayOfWeek(currentLocale()),
      readAt: pageReadAt,
      now,
      dirty: pageReadAt === 0,
    })
  // 数据仍在新鲜期内或已有整页读取在途时，直接复用缓存，避免切页瞬间重复打出多路 SQL 查询。
  if (!fresh && !reading) readPage()
  if (filters.view === 'gateway') void loadGatewayPage()
  // 进入用量页时按节流窗口触发后台日志扫描，短时间内反复切页不重复扫盘。
  for (const hostId of targets) {
    const hostKey = hostId ?? ''
    if (!shouldAutoSyncHost(lastSyncedAt.get(hostKey), now)) continue
    lastSyncedAt.set(hostKey, now)
    void hostAt(hostId, 'usage.sync', undefined).catch(() => {
      if (lastSyncedAt.get(hostKey) === now) lastSyncedAt.delete(hostKey)
    })
  }
}

export function setUsageFilters(patch: Partial<UsageFilters>): void {
  const { filters: before, generations, gatewayPage } = useUsageStore.getState()
  const filters = { ...before, ...patch }
  // The agent filter is applied to the figures already read.
  const readUsage =
    filters.range !== before.range ||
    filters.scope !== before.scope ||
    filters.model !== before.model ||
    filters.project !== before.project ||
    filters.provider !== before.provider
  const enteredGateway = filters.view === 'gateway' && before.view !== 'gateway'
  const readGateway =
    filters.view === 'gateway' &&
    (enteredGateway ||
      !gatewayPage ||
      filters.range !== before.range ||
      filters.provider !== before.provider ||
      filters.gatewaySource !== before.gatewaySource)
  useUsageStore.setState({
    filters,
    generations: {
      agent: generations.agent + (filters.agent !== before.agent ? 1 : 0),
      figures: generations.figures + (readUsage ? 1 : 0),
    },
  })
  if (readUsage) void loadUsagePage()
  if (readGateway) void loadGatewayPage()
}

/**
 * Asks each host and adds up those that answer; only when none does is it a failure, so a host
 * that drops mid-read leaves the rest of All hosts.
 */
async function readEach<T>(
  hosts: readonly (string | null)[],
  read: (hostId: string | null) => Promise<T>,
): Promise<T[]> {
  const settled = await Promise.allSettled(hosts.map(read))
  const answers = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
  if (answers.length === 0) {
    throw (settled.find((result) => result.status === 'rejected') as PromiseRejectedResult).reason
  }
  return answers
}

/**
 * Reads the page's figures for its filters, from the window's hosts added up; a slower answer to an
 * older request is dropped. A chosen host that is away keeps what was last read from it.
 */
export async function loadUsagePage(): Promise<void> {
  const id = ++request
  const startedDirty = dirtyEpoch
  const hosts = usageHosts()
  const key = usageKey(hosts)
  const targets = hosts.filter(reachable)
  if (targets.length === 0) {
    pageReadAt = 0
    useUsageStore.setState({ page: keptPages.get(key) ?? null, loading: false, error: null })
    return
  }
  const { filters, generations, page } = useUsageStore.getState()
  const today = dayOf(Date.now())
  const firstDay = firstDayOfWeek(currentLocale())
  useUsageStore.setState({ loading: true })
  try {
    let first = page?.key === key ? page.summary.first : null
    for (let pass = 0; pass < 2; pass++) {
      const range = rangeOf(filters.range, today, first)
      const heat = heatmapRange(today, firstDay)
      const compare = comparison(filters.range, range, today, Date.now())
      // The heatmap always shows the last 53 weeks, whatever the range, and the days before the
      // range are what it is set against.
      const starts = dayStarts({
        from: Math.min(
          range.from,
          heat.from,
          compare.kind === 'before' ? compare.range.from : range.from,
        ),
        to: Math.max(range.to, heat.to),
      })
      const hourly = oneDay(range) ? hourStarts(range) : null
      const clock = hourly ? { from: addDays(range.to, -CLOCK_DAYS), to: range.to } : range
      const sameTime = compare.kind === 'sameTime' ? compare.range : null
      const read = async (span: DayRange, boundaries: number[], byHour = false) =>
        new Map(
          await readEach(
            targets,
            async (hostId) =>
              [
                hostId,
                await hostAt(
                  hostId,
                  'usage.summary',
                  summaryParams(
                    span,
                    filters.scope,
                    boundaries,
                    byHour ? clock : null,
                    filters.model,
                    filters.project,
                    filters.provider,
                  ),
                ),
              ] as const,
          ),
        )
      const month = monthWindow(Date.now())
      const readProviderOverviews = async () => {
        const entries = await Promise.all(
          targets.map(async (hostId) => {
            try {
              const list = await hostAt(hostId, 'usage.providersOverview', {
                monthFrom: month.from,
                monthTo: month.to,
                todayFrom: today,
                todayTo: addDays(today, 1),
              })
              return [hostId, list] as const
            } catch {
              return [hostId, [] as ProviderUsageCardStats[]] as const
            }
          }),
        )
        return new Map<string | null, ProviderUsageCardStats[]>(entries)
      }
      // All time starts at the first day with usage of this scope, known only from the answer, so
      // its hours are read after it; any other range's along with it.
      const settled = filters.range.kind !== 'all'
      const [summaries, providerCardsMap, early, before] = await Promise.all([
        read(range, starts, true),
        readProviderOverviews(),
        settled && hourly ? read(range, hourly) : null,
        sameTime ? read(sameTime, [sameTime.from, sameTime.to]) : null,
      ])
      if (id !== request) return
      const summary = mergeSummaries([...summaries.values()])
      if (pass === 0 && rangeOf(filters.range, today, summary.first).from !== range.from) {
        first = summary.first
        continue
      }
      const hours = hourly && (early ?? (await read(range, hourly)))
      if (id !== request) return
      const next: UsagePage = {
        key,
        filters: {
          range: filters.range,
          scope: filters.scope,
          model: filters.model,
          project: filters.project,
          provider: filters.provider,
        },
        generation: generations.figures,
        today,
        firstDay,
        starts,
        range,
        summary,
        providerCards: mergeProviderOverviews([...providerCardsMap.values()]),
        used: usedBy(summaries),
        hours:
          hourly && hours ? { starts: hourly, summary: mergeSummaries([...hours.values()]) } : null,
        clock,
        compare,
        sameTime: before ? mergeSummaries([...before.values()]) : null,
      }
      parts = {
        request: id,
        page: next,
        summaries,
        providerCards: providerCardsMap,
        hours: hours ?? new Map(),
        sameTime: before ?? new Map(),
      }
      keptPages.set(key, next)
      pageReadAt = startedDirty === dirtyEpoch ? Date.now() : 0
      useUsageStore.setState({ page: next, loading: false, error: null })
      return
    }
  } catch (error) {
    if (id === request) useUsageStore.setState({ loading: false, error: errorMessage(error) })
  }
}

const GATEWAY_LOG_PAGE_SIZE = 20

/** Reads the Kettu gateway view summary and first page of request logs for the active filters. */
export async function loadGatewayPage(): Promise<void> {
  const id = ++gatewayRequest
  const hosts = usageHosts()
  const key = usageKey(hosts)
  const targets = hosts.filter(reachable)
  if (targets.length === 0) {
    useUsageStore.setState({
      gatewayPage: keptGatewayPages.get(key) ?? null,
      gatewayLoading: false,
      gatewayError: null,
    })
    return
  }
  const { filters, gatewayPage } = useUsageStore.getState()
  const now = Date.now()
  const today = dayOf(now)
  const firstDay = firstDayOfWeek(currentLocale())
  useUsageStore.setState({ gatewayLoading: true })
  try {
    let first = gatewayPage?.key === key ? gatewayPage.summary.first : null
    for (let pass = 0; pass < 2; pass++) {
      const range = rangeOf(filters.range, today, first)
      const hourly = oneDay(range)
      const starts = hourly ? hourStarts(range) : dayStarts(range)
      const compare = comparison(filters.range, range, today, now)
      const miniBarStarts = hourly
        ? dayStarts({ from: addDays(range.from, -6), to: range.to })
        : starts.length <= 32
          ? starts
          : dayStarts({ from: addDays(range.to, -14), to: range.to })
      const compareBounds =
        compare.kind === 'before' || compare.kind === 'sameTime'
          ? { compareFrom: compare.range.from, compareTo: compare.range.to }
          : {}
      const params = {
        dayStarts: starts,
        from: range.from,
        to: range.to,
        ...compareBounds,
        miniBarStarts,
        ...(filters.provider !== 'all' ? { provider: filters.provider } : {}),
        ...(filters.gatewaySource !== 'all' ? { sourceKey: filters.gatewaySource } : {}),
      }
      const answers = await readEach(targets, (hostId) =>
        hostAt(hostId, 'usage.gatewaySummary', params),
      )
      if (id !== gatewayRequest) return
      const summary = mergeGatewaySummaries(answers)
      if (pass === 0 && rangeOf(filters.range, today, summary.first).from !== range.from) {
        first = summary.first
        continue
      }
      const next: GatewayPage = {
        key,
        filters: {
          range: filters.range,
          provider: filters.provider,
          source: filters.gatewaySource,
        },
        today,
        firstDay,
        starts,
        range,
        hourly,
        compare,
        summary,
      }
      keptGatewayPages.set(key, next)
      useUsageStore.setState({ gatewayPage: next, gatewayLoading: false, gatewayError: null })
      void loadGatewayRequests(true)
      return
    }
  } catch (error) {
    if (id === gatewayRequest) {
      useUsageStore.setState({ gatewayLoading: false, gatewayError: errorMessage(error) })
    }
  }
}

/** Reads a page of Kettu gateway request log entries for the active gateway filters. */
export async function loadGatewayRequests(reset = true): Promise<void> {
  const id = ++gatewayLogRequest
  const hosts = usageHosts()
  const targets = hosts.filter(reachable)
  const { filters, gatewayPage, gatewayLog } = useUsageStore.getState()
  if (targets.length === 0) return

  const today = dayOf(Date.now())
  const range =
    gatewayPage?.range ?? rangeOf(filters.range, today, gatewayPage?.summary.first ?? null)
  const settledItems = reset ? [] : gatewayLog.items.filter((item) => !item.running)
  const tail = settledItems.at(-1)

  useUsageStore.setState({
    gatewayLog: {
      ...gatewayLog,
      loading: reset,
      loadingMore: !reset,
      error: null,
    },
  })
  try {
    const params = {
      from: range.from,
      to: range.to,
      ...(filters.provider !== 'all' ? { provider: filters.provider } : {}),
      ...(filters.gatewaySource !== 'all' ? { sourceKey: filters.gatewaySource } : {}),
      ...(gatewayLog.errorsOnly ? { errorsOnly: true } : {}),
      limit: GATEWAY_LOG_PAGE_SIZE,
      ...(!reset && tail ? { beforeStart: tail.start, beforeId: tail.id } : {}),
    }
    const pages: GatewayRequestLogPage[] = await readEach(targets, (hostId) =>
      hostAt(hostId, 'usage.gatewayRequests', params),
    )
    if (id !== gatewayLogRequest) return
    const total = pages.reduce((sum, p) => sum + p.total, 0)
    const errorTotal = pages.reduce((sum, p) => sum + p.errorTotal, 0)
    const hasMore = pages.some((p) => p.hasMore)
    const freshItems = pages.flatMap((p) => p.items)
    const combined = reset ? freshItems : [...gatewayLog.items, ...freshItems]
    const seen = new Set<string>()
    const deduped: GatewayRequestLogItem[] = []
    for (const item of combined) {
      const k = `${item.running ? '1' : '0'}:${item.id}`
      if (seen.has(k)) continue
      seen.add(k)
      deduped.push(item)
    }
    deduped.sort((a, b) => {
      if (a.running !== b.running) return a.running ? -1 : 1
      return b.start - a.start || b.id.localeCompare(a.id)
    })
    useUsageStore.setState((s) => ({
      gatewayLog: {
        ...s.gatewayLog,
        items: deduped,
        total,
        errorTotal,
        hasMore,
        loading: false,
        loadingMore: false,
        error: null,
      },
    }))
  } catch (error) {
    if (id === gatewayLogRequest) {
      useUsageStore.setState((s) => ({
        gatewayLog: {
          ...s.gatewayLog,
          loading: false,
          loadingMore: false,
          error: errorMessage(error),
        },
      }))
    }
  }
}

export function setGatewayErrorsOnly(errorsOnly: boolean): void {
  useUsageStore.setState((s) => ({
    gatewayLog: { ...s.gatewayLog, errorsOnly },
  }))
  void loadGatewayRequests(true)
}

/** Each answering host's agents with usage in the range, as `UsagePage.used` holds them. */
function usedBy(summaries: ReadonlyMap<string | null, UsageSummary>): Record<string, AgentId[]> {
  return Object.fromEntries(
    [...summaries].map(([hostId, summary]) => [
      hostId ?? '',
      summary.agents.filter((id) => Boolean(id)),
    ]),
  )
}

/** What the page asks a host: its range by day, with the hours of the day over `clock`. */
function summaryParams(
  range: DayRange,
  scope: UsageScope,
  dayStarts: number[],
  clock: DayRange | null,
  model: string | null,
  project: string | null,
  provider: ProviderFilter = 'all',
) {
  return {
    dayStarts,
    from: range.from,
    to: range.to,
    scope,
    ...(clock && { clock: { ...clock, zones: clockZones(clock.from, clock.to) } }),
    ...(model !== null && { model }),
    ...(project !== null && { project }),
    ...(provider !== 'all' && { provider }),
  }
}

/**
 * Reads one host's part of the page again and adds it to the others' as last read. The whole page
 * is read instead when its parts are not the page shown, or when the change moves where All time
 * starts.
 */
async function readHostPart(hostId: string | null): Promise<void> {
  const startedDirty = dirtyEpoch
  const base = parts
  const { page } = useUsageStore.getState()
  if (!pageOpen || !reachable(hostId)) return
  if (!base || !page || base.request !== request || base.page !== page) return readPage()
  if (page.today !== dayOf(Date.now())) return readPage()
  // Yesterday up to the same time has moved on, for every host at once.
  const compare = comparison(page.filters.range, page.range, page.today, Date.now())
  if (compare.kind === 'sameTime' && page.compare.kind === 'sameTime') {
    if (compare.range.to !== page.compare.range.to) return readPage()
  }
  const ask = (dayStarts: number[], clock: DayRange | null, span = page.range) =>
    hostAt(
      hostId,
      'usage.summary',
      summaryParams(
        span,
        page.filters.scope,
        dayStarts,
        clock,
        page.filters.model,
        page.filters.project,
        page.filters.provider,
      ),
    )
  const month = monthWindow(Date.now())
  const sameTime = page.compare.kind === 'sameTime' ? page.compare.range : null
  let summary: UsageSummary | null = null
  let hostProviderCards: ProviderUsageCardStats[] | null = null
  let hours: UsageSummary | null = null
  let before: UsageSummary | null = null
  let failed: unknown = null
  try {
    ;[summary, hostProviderCards, hours, before] = await Promise.all([
      ask(page.starts, page.clock),
      hostAt(hostId, 'usage.providersOverview', {
        monthFrom: month.from,
        monthTo: month.to,
        todayFrom: page.today,
        todayTo: addDays(page.today, 1),
      }).catch(() => null),
      page.hours ? ask(page.hours.starts, null) : null,
      sameTime ? ask([sameTime.from, sameTime.to], null, sameTime) : null,
    ])
  } catch (error) {
    failed = error
  }
  if (parts !== base || base.request !== request || useUsageStore.getState().page !== base.page) {
    return
  }
  // As in a whole read, a host that does not answer is left out, and fails the page only when no
  // other host answered.
  const summaries = new Map(base.summaries)
  const providerCardsMap = new Map(base.providerCards)
  const byHour = new Map(base.hours)
  const sameTimes = new Map(base.sameTime)
  if (summary) summaries.set(hostId, summary)
  else summaries.delete(hostId)
  if (hostProviderCards) providerCardsMap.set(hostId, hostProviderCards)
  else if (!summary) providerCardsMap.delete(hostId)
  if (hours) byHour.set(hostId, hours)
  else byHour.delete(hostId)
  if (before) sameTimes.set(hostId, before)
  else sameTimes.delete(hostId)
  if (summaries.size === 0) {
    useUsageStore.setState({ error: errorMessage(failed) })
    return
  }
  const merged = mergeSummaries([...summaries.values()])
  const shown = base.page
  const moved = rangeOf(shown.filters.range, shown.today, merged.first).from !== shown.range.from
  if (moved || (shown.hours && byHour.size === 0)) return readPage()
  base.summaries = summaries
  base.providerCards = providerCardsMap
  base.hours = byHour
  base.sameTime = sameTimes
  const next: UsagePage = {
    ...shown,
    summary: merged,
    providerCards: mergeProviderOverviews([...providerCardsMap.values()]),
    used: usedBy(summaries),
    hours: shown.hours && {
      starts: shown.hours.starts,
      summary: mergeSummaries([...byHour.values()]),
    },
    sameTime: shown.sameTime && mergeSummaries([...sameTimes.values()]),
  }
  base.page = next
  keptPages.set(next.key, next)
  if (startedDirty === dirtyEpoch) pageReadAt = Date.now()
  useUsageStore.setState({ page: next, error: null })
}

/** Runs a host's read one at a time; asked again while it runs, it runs once more after. */
function oneAtATime(
  reads: Map<string | null, { again: boolean }>,
  hostId: string | null,
  run: () => Promise<void>,
): void {
  const under = reads.get(hostId)
  if (under) {
    under.again = true
    return
  }
  const entry = { again: false }
  reads.set(hostId, entry)
  const go = (): void => {
    void run().finally(() => {
      if (!entry.again) return void reads.delete(hostId)
      entry.again = false
      go()
    })
  }
  go()
}

const partReads = new Map<string | null, { again: boolean }>()
const todayReads = new Map<string | null, { again: boolean }>()

/** The day turned while the page shows: the heatmap ends today, so the figures are read again. */
export function usageDayTurned(day: number): void {
  const { page, filters, gatewayPage } = useUsageStore.getState()
  if (pageOpen && page && page.today !== day) readPage()
  if (pageOpen && filters.view === 'gateway' && gatewayPage && gatewayPage.today !== day) {
    void loadGatewayPage()
  }
}

export async function loadUsageStatus(): Promise<void> {
  try {
    useUsageStore.setState({ status: await host('usage.status', undefined) })
  } catch {
    // The host is not connected; its status arrives with the next event.
  }
}

/** Each host's figures for the sidebar as last read, by the host's id, '' for this computer. */
const keptToday = new Map<string, { day: number; total: UsageTotal }>()
let todayRequest = 0

/**
 * Today's tokens and estimated cost across the agents of the window's hosts, as the sidebar shows
 * them: every host that answers added up, or the one chosen as it was last read while it is away.
 */
export async function loadToday(): Promise<void> {
  const id = ++todayRequest
  const today = dayOf(Date.now())
  const hosts = usageHosts()
  const reached = hosts.filter(reachable)
  await Promise.all(reached.map((hostId) => readToday(hostId, today)))
  if (id === todayRequest) showToday(hosts, reached, today)
}

/** Reads a host's figure for today; on failure what was last read today stands in. */
async function readToday(hostId: string | null, today: number): Promise<void> {
  try {
    const total = await hostAt(hostId, 'usage.total', { from: today, to: addDays(today, 1) })
    keptToday.set(hostId ?? '', { day: today, total })
  } catch {
    // What was last read today stands in until the host answers.
  }
}

function showToday(
  hosts: readonly (string | null)[],
  reached: readonly (string | null)[],
  today: number,
): void {
  const read = hosts.flatMap((hostId) => {
    const kept = keptToday.get(hostId ?? '')
    const counts = reached.includes(hostId) || hosts.length === 1
    return counts && kept?.day === today ? [kept.total] : []
  })
  useUsageStore.setState({
    today: read.length > 0 ? read.reduce((sum, total) => sum + total.total, 0) : null,
    todayCost: read.length > 0 ? read.map((total) => total.cost).reduce(addCost) : null,
  })
}

/**
 * A host's usage changed, null being this computer: if the window shows it, that host alone is
 * read again, one read at a time, and added to the others as last read.
 */
export function usageChanged(hostId: string | null = null): void {
  // 无论当前是否停留在用量页，只要有新用量事件到达即标脏，保证下次切回立刻刷新。
  dirtyEpoch += 1
  pageReadAt = 0
  if (!usageHosts().includes(hostId)) return
  oneAtATime(todayReads, hostId, async () => {
    const today = dayOf(Date.now())
    if (!reachable(hostId)) return
    await readToday(hostId, today)
    const hosts = usageHosts()
    showToday(hosts, hosts.filter(reachable), today)
  })
  if (!pageOpen) return
  if (useUsageStore.getState().filters.view === 'gateway') void loadGatewayPage()
  if (reading) changedMeanwhile.add(hostId)
  else oneAtATime(partReads, hostId, () => readHostPart(hostId))
}

/** Reads the page, or once more after the read under way, so a scan's notices never pile up. */
function readPage(): void {
  if (reading) {
    readAgain = true
    return
  }
  reading = loadUsagePage().finally(() => {
    reading = null
    const changed = [...changedMeanwhile]
    changedMeanwhile.clear()
    if (!pageOpen) return
    if (readAgain) {
      readAgain = false
      readPage()
    } else {
      for (const hostId of changed) oneAtATime(partReads, hostId, () => readHostPart(hostId))
    }
  })
}

let followedKey: string | null = null
let followedReach = ''

/**
 * Follows the window's host as the account menu chooses it, and which of its hosts answer: the
 * sidebar's figure and the page are read again for them, the page showing what was last read for
 * the new choice meanwhile.
 */
export function followUsageHosts(): void {
  const follow = (): void => {
    const hosts = usageHosts()
    const key = usageKey(hosts)
    const reach = hosts
      .filter(reachable)
      .map((hostId) => hostId ?? '')
      .join('\n')
    if (key === followedKey && reach === followedReach) return
    const first = followedKey === null
    const moved = key !== followedKey
    followedKey = key
    followedReach = reach
    if (first) return
    dirtyEpoch += 1
    pageReadAt = 0
    if (moved) {
      // An answer still coming is for the hosts shown before.
      request++
      gatewayRequest++
      gatewayLogRequest++
      useUsageStore.setState({
        page: keptPages.get(key) ?? null,
        loading: false,
        error: null,
        gatewayPage: keptGatewayPages.get(key) ?? null,
        gatewayLoading: false,
        gatewayError: null,
        gatewayLog: DEFAULT_GATEWAY_LOG,
      })
    }
    void loadToday()
    if (pageOpen) {
      readPage()
      if (useUsageStore.getState().filters.view === 'gateway') void loadGatewayPage()
    }
  }
  useViewStore.subscribe((state, previous) => {
    if (state.hostFilter !== previous.hostFilter) follow()
  })
  useHostsStore.subscribe((state, previous) => {
    if (state.status !== previous.status || state.kept !== previous.kept) follow()
  })
  follow()
}

export function receiveUsageStatus(status: UsageStatus): void {
  useUsageStore.setState({ status })
}

/** Reads a host's logs again, null being this computer. */
export function syncUsage(hostId: string | null = null): Promise<void> {
  lastSyncedAt.set(hostId ?? '', Date.now())
  return hostAt(hostId, 'usage.sync', undefined)
}

export function reimportUsage(agentId: AgentId): Promise<void> {
  dirtyEpoch += 1
  pageReadAt = 0
  lastSyncedAt.clear()
  return host('usage.reimport', { agentId })
}

export function clearUsageRecord(): Promise<void> {
  dirtyEpoch += 1
  pageReadAt = 0
  lastSyncedAt.clear()
  return host('usage.clearRecord', undefined)
}
