import { useMemo } from 'react'
import { create } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { CONTEXT_REFRESH_MS, contextKey, type ContextReport } from '@shared/context'
export type { ContextReport } from '@shared/context'
import type { ResetSpendCode } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { UsageScope, UsageStatus, UsageSummary, UsageTotal } from '@shared/usage'
import {
  addDays,
  clockZones,
  comparison,
  dayOf,
  dayStarts,
  dayTotals,
  firstDayOfWeek,
  heatmapRange,
  hourStarts,
  oneDay,
  rangeNearWindow,
  rangeOf,
  TILE_SPARK_DAYS,
  usageTileStats,
  windowUnit,
  type AgentFilter,
  type Comparison,
  type DayRange,
  type Generations,
  type Metric,
  type RangeChoice,
  type UsageTileStats,
  type WindowChoice,
} from '@renderer/features/usage/model'
import {
  addCost,
  mergeSummaries,
  type HostSummaries,
  type UsagePlace,
} from '@renderer/features/usage/merge'
import { errorMessage, host, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { limitWays, type HostAgentList, type LimitWay } from '@renderer/lib/plan-readings'
import { readJson, writeJson } from '@renderer/lib/storage'
import {
  isUsagePageFresh,
  shouldAutoSyncHost,
  USAGE_SYNC_FRESH_MS,
  USAGE_VISIT_FRESH_MS,
  type UsagePageFreshnessInput,
} from '@renderer/lib/usage-freshness'
import { agentsOn, listedAgents, useAgentsStore } from './agents'
import { useAgentProvidersStore, withOfficialDisabledAgents } from './agent-providers'

export {
  isUsagePageFresh,
  shouldAutoSyncHost,
  USAGE_SYNC_FRESH_MS,
  USAGE_VISIT_FRESH_MS,
  type UsagePageFreshnessInput,
}
import { isAway, otherHosts, shownHosts, useHostsStore, type OtherHost } from './hosts'
import { useSettingsStore } from './settings'
import { THIS_COMPUTER, useViewStore } from './view'
import type { WindowHost } from './window-host'

/** What the usage page shows; kept while the app runs, back to the defaults on launch. */
export interface UsageFilters {
  /** What the figures count: tokens, requests (turns under Kettu only), or cost. */
  metric: Metric
  agent: AgentFilter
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
  filters: Pick<UsageFilters, 'range' | 'scope' | 'model' | 'project'>
  /** The `figures` generation of the range and source they were read for. */
  generation: number
  today: number
  firstDay: number
  /** The day starts the summary's `day` indexes into, plus the end of the last day. */
  starts: number[]
  range: DayRange
  summary: UsageSummary
  /** Each host's agents with usage in the range, by host id, '' for this computer. */
  used: Record<string, AgentId[]>
  /**
   * The sums its trend is drawn from when they are not the days': a one-day range's per hour, a
   * plan window's per hour or per part of a day; null for a range of days.
   */
  hours: { unit: 'hour' | 'day'; starts: number[]; summary: UsageSummary } | null
  /** What the summary's hours of the day cover: the range, or the last 30 days for one by hour. */
  clock: DayRange
  /** What the figures are set against; the days before the range are among `starts`. */
  compare: Comparison
  /** Yesterday up to the time it was read, when today is set against it. */
  sameTime: UsageSummary | null
  /** The answers it adds up, for narrowing it to one account's computers. */
  byHost: HostSummaries
  /** The computers whose usage it should hold but does not: away, or without a full answer. */
  missing: (string | null)[]
  /** None of its computers answered, so its figures are unknown rather than nothing. */
  unread: boolean
}

/** Days the hours of the day cover when the range is one day, whose trend is by hour already. */
export const CLOCK_DAYS = 30

/** 分解卡片的分组维度。 */
export type UsageBreakdownGrouping = 'model' | 'project' | 'agent' | 'type'

/** 趋势图图例中被用户手动隐藏的 Agent 集合（按绘制序列标识对齐）。 */
export interface UsageTrendLegendState {
  drawn: string
  hidden: readonly AgentId[]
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

export type UsageViewMode = 'usage' | 'quota'

/** Account chip shown in the Usage toolbar after jumping from a plan-quota card. */
export interface UsageAccountChip {
  /** The account's card on the plan-quota view. */
  card: string
  name: string
  tier: string | null
  agentId: AgentId
  hostId: string | null
  /** Every agent and computer the account is signed in on, which its figures are kept to. */
  places: readonly UsagePlace[]
}

/** A chosen plan window that is over, followed until the account's next one starts. */
export type AwaitedWindow = Pick<WindowChoice, 'card' | 'window' | 'resetsAt'>

/** Unfiltered "now" usage figures for the Usage summary tile (follows computer picker only). */
export interface UsageTileSnapshot extends UsageTileStats {
  key: string
  today: number
}

const USAGE_VIEW_STORAGE = 'usage-page-view'

function readUsageView(): UsageViewMode {
  return readJson<unknown>(USAGE_VIEW_STORAGE, 'usage') === 'quota' ? 'quota' : 'usage'
}

/** A report read on demand. */
export interface ReadContextReport extends ContextReport {
  /** The usage the last finished read was for, which the count it gave need not equal. */
  asked?: string
}

interface UsageStore {
  /** Each session's last context breakdown. */
  context: Record<string, ReadContextReport>
  status: UsageStatus | null
  /** Today's tokens on the window's hosts, for the sidebar; null until read. */
  today: number | null
  /** Today's estimated cost in dollars; null until read, or while no model had a price. */
  todayCost: number | null
  /** Active view on the Usage page, remembered across visits. */
  view: UsageViewMode
  /** Active account badge when filtering usage from a plan-quota card. */
  accountChip: UsageAccountChip | null
  /** The plan window the range goes back to once it starts; null when none was left behind. */
  awaitedWindow: AwaitedWindow | null
  /** Unfiltered "now" snapshot for the Usage summary tile. */
  tile: UsageTileSnapshot | null
  filters: UsageFilters
  /** 用量页独立的本地设备筛选状态（null 表示全部电脑，THIS_COMPUTER 表示本机，或远程主机 ID）。 */
  hostFilter: string | null
  /** 用量页非持久化 UI 状态，切去其他会话再切回时保留。 */
  ui: UsageUiState
  /** How many times the filters have changed; the page carries `figures` once its figures arrive. */
  generations: Generations
  page: UsagePage | null
  loading: boolean
  error: string | null
  clearSession(sessionId: string): void
}

export const DEFAULT_FILTERS: UsageFilters = {
  metric: 'tokens',
  agent: 'all',
  range: { kind: '1' },
  scope: 'computer',
  model: null,
  project: null,
}

export const useUsageStore = create<UsageStore>()(() => ({
  context: {},
  status: null,
  today: null,
  todayCost: null,
  view: readUsageView(),
  accountChip: null,
  awaitedWindow: null,
  tile: null,
  filters: DEFAULT_FILTERS,
  hostFilter: null,
  ui: DEFAULT_USAGE_UI,
  generations: { agent: 0, figures: 0 },
  page: null,
  loading: false,
  error: null,
  clearSession(sessionId) {
    clearSessionContext(sessionId)
  },
}))

/** Switches between the usage statistics view and the plan-quota view, remembering the choice. */
export function setUsageView(view: UsageViewMode): void {
  writeJson(USAGE_VIEW_STORAGE, view)
  if (useUsageStore.getState().view === view) return
  useUsageStore.setState({ view })
}

/** The range once its account is no longer the one shown: a plan window belongs to its account. */
function withoutWindow(range: RangeChoice): RangeChoice {
  return range.kind === 'window' ? { kind: rangeNearWindow(range) } : range
}

/**
 * Jumps from a plan-quota card to the usage view filtered to that account's places, over one of its
 * plan windows when given.
 */
export function openUsageAccount(chip: UsageAccountChip, window?: WindowChoice): void {
  const agent = agentsOfPlaces(chip.places)
  writeJson(USAGE_VIEW_STORAGE, 'usage')
  const before = useUsageStore.getState().filters.range
  const range = window ?? withoutWindow(before)
  const read = range !== before
  useUsageStore.setState((s) => ({
    view: 'usage',
    accountChip: chip.places.length > 0 ? chip : null,
    awaitedWindow: null,
    filters: { ...s.filters, agent, range },
    generations: {
      agent: s.generations.agent + 1,
      figures: s.generations.figures + (read ? 1 : 0),
    },
  }))
  if (read) void loadUsagePage()
}

function agentsOfPlaces(places: readonly UsagePlace[]): AgentFilter {
  const unique = [...new Set(places.map((place) => place.agentId))]
  return unique.length === 0 ? 'all' : unique.length === 1 ? unique[0]! : unique
}

/** The account shown is now signed in elsewhere, or other computers are shown: counts it there. */
export function moveUsageAccount(places: readonly UsagePlace[]): void {
  const { accountChip } = useUsageStore.getState()
  if (!accountChip || places.length === 0) return
  const key = (list: readonly UsagePlace[]) =>
    JSON.stringify(list.map(({ hostId, agentId }) => [hostId, agentId]))
  if (key(places) === key(accountChip.places)) return
  useUsageStore.setState((s) => ({
    accountChip: { ...accountChip, places },
    filters: { ...s.filters, agent: agentsOfPlaces(places) },
    generations: { ...s.generations, agent: s.generations.agent + 1 },
  }))
}

/** The chosen plan window is over: shows a range of days near its length until the next starts. */
export function awaitUsageWindow({ card, window, startsAt, resetsAt }: WindowChoice): void {
  setUsageFilters({ range: { kind: rangeNearWindow({ startsAt, resetsAt }) } })
  useUsageStore.setState({ awaitedWindow: { card, window, resetsAt } })
}

/** Stops following a plan window whose account is no longer the one shown. */
export function forgetAwaitedWindow(): void {
  useUsageStore.setState({ awaitedWindow: null })
}

/** 更新用量页运行期 UI 状态（分解卡片维度、展开态、趋势图例与滚动位置）。 */
export function setUsageUi(patch: Partial<UsageUiState>): void {
  useUsageStore.setState((s) => ({ ui: { ...s.ui, ...patch } }))
}

/** 更新用量页独立的本地设备筛选状态，不影响侧边栏与窗口全局主机范围。 */
export function setUsageHostFilter(hostFilter: string | null): void {
  if (useUsageStore.getState().hostFilter === hostFilter) return
  useUsageStore.setState({ hostFilter })
}

let nextContextRequest = 0
const contextInFlight = new Map<string, number>()
/** When each session's last read began, then ended. */
const contextReadAt = new Map<string, number>()

function setReport(sessionId: string, report: ReadContextReport): void {
  useUsageStore.setState((s) => ({ context: { ...s.context, [sessionId]: report } }))
}

/** Drops a session's cached context breakdown and invalidates any in-flight context read. */
export function clearSessionContext(sessionId: string): void {
  contextInFlight.delete(sessionId)
  contextReadAt.delete(sessionId)
  useUsageStore.setState((s) => {
    if (!(sessionId in s.context)) return s
    const context = { ...s.context }
    delete context[sessionId]
    return { context }
  })
}

/** Whether a finished read was for `key`, whatever count it gave. */
export const answersContext = (report: ReadContextReport | undefined, key: string): boolean =>
  report !== undefined && (report.key === key || report.asked === key)

/** How long until a session's context may be read again without someone asking for it. */
export function contextReadWait(sessionId: string): number {
  const at = contextReadAt.get(sessionId)
  return at === undefined ? 0 : Math.max(0, at + CONTEXT_REFRESH_MS - Date.now())
}

/** Reads a report on demand for hosts without a pushed snapshot, or retries a stale snapshot. */
export function loadContext(sessionId: string, key: string, force = false): void {
  const current = useUsageStore.getState().context[sessionId]
  const fresh = contextReadWait(sessionId) > 0
  if (
    current &&
    (current.loading || (!force && fresh && answersContext(current, key) && !current.error))
  )
    return
  contextReadAt.set(sessionId, Date.now())
  const requestId = ++nextContextRequest
  contextInFlight.set(sessionId, requestId)
  // What the last read gave stays as it was until this one ends, its failure included.
  setReport(sessionId, {
    ...(current ?? { key: '', breakdown: null, error: null }),
    loading: true,
  })
  host('sessions.context', { sessionId })
    .then((breakdown) => {
      if (contextInFlight.get(sessionId) !== requestId) return
      contextInFlight.delete(sessionId)
      contextReadAt.set(sessionId, Date.now())
      setReport(sessionId, {
        key: breakdown ? contextKey(breakdown) : key,
        asked: key,
        breakdown,
        loading: false,
        error: null,
      })
    })
    .catch((error: unknown) => {
      if (contextInFlight.get(sessionId) !== requestId) return
      contextInFlight.delete(sessionId)
      contextReadAt.set(sessionId, Date.now())
      setReport(sessionId, {
        key,
        asked: key,
        breakdown: current?.breakdown ?? null,
        loading: false,
        error: errorMessage(error),
      })
    })
}

/** Asks the agent for the current use of its plan limits; they arrive in its status. */
export function refreshLimits(
  agentId: AgentId,
  hostId: string | null = null,
  options?: { force?: boolean },
): Promise<void> {
  return hostAt(hostId, 'agents.refreshLimits', {
    agentId,
    ...(options?.force ? { force: true } : {}),
  })
}

/** `agents` with the chosen one first: the host reads the limits of a few at a time, in order. */
export function chosenFirst<T extends { id: AgentId }>(
  agents: readonly T[],
  chosen: AgentId | null | undefined,
): T[] {
  return [...agents].sort((a, b) => Number(b.id === chosen) - Number(a.id === chosen))
}

/**
 * Refreshes configured OpenCode agents' provider usage on network reconnect or window focus so
 * failed or empty readings recover automatically without visiting Settings > Agents > Providers.
 */
export function refreshOpenCodeLimits(options?: {
  force?: boolean
  onlyWhenNeedsRecovery?: boolean
  includeRemote?: boolean
  hostIds?: readonly (string | null)[]
}): void {
  const state = useAgentsStore.getState()
  const hosts: readonly (string | null)[] =
    options?.hostIds ??
    (options?.includeRemote
      ? [null, ...otherHosts(useHostsStore.getState()).map((h) => h.id)]
      : [null])
  for (const hostId of hosts) {
    if (!reachable(hostId)) continue
    for (const agent of listedAgents(agentsOn(state, hostId))) {
      if (
        agent.harnessId !== 'opencode' ||
        agent.registered === false ||
        agent.disabled ||
        (agent.state !== 'ready' && agent.state !== 'available')
      ) {
        continue
      }
      if (options?.onlyWhenNeedsRecovery) {
        const needsRecovery =
          agent.providersError !== null ||
          (agent.providers?.length ?? 0) === 0 ||
          agent.providers?.some((provider) => provider.usage?.state === 'error') === true ||
          (agent.account !== null && agent.limits.length === 0)
        if (!needsRecovery) continue
      }
      void refreshLimits(agent.id, hostId, { force: options?.force }).catch(() => {})
    }
  }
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
export function planLimitWays(
  isReachable: (hostId: string | null) => boolean = reachable,
  options?: { force?: boolean },
): Map<string, LimitWay[]> {
  const state = useAgentsStore.getState()
  const providersByHost = useAgentProvidersStore.getState().byHost
  const hosts = [null, ...otherHosts(useHostsStore.getState()).map((h) => h.id)]
  return limitWays(
    hosts.map((hostId) => ({
      hostId,
      agents: withOfficialDisabledAgents(
        listedAgents(agentsOn(state, hostId)),
        providersByHost,
        hostId,
      ),
    })),
    isReachable,
    options,
  )
}

/** Reads a card's limits through the first of `ways` that answers; rejects as the last one did. */
export async function readLimitsThrough(
  ways: readonly LimitWay[],
  options?: { force?: boolean },
): Promise<void> {
  let error: unknown = new Error('No host to read the plan limits through')
  for (const way of ways) {
    try {
      await refreshLimits(way.agentId, way.hostId, options)
      return
    } catch (failed) {
      error = failed
    }
  }
  throw error
}

const ALL_SCOPE_KEY = 'all'

/**
 * 解析用量页当前生效的主机选择键：
 * - 无远程主机时恒为本机（null）；
 * - 筛选落在单台主机（本机或仍在列表中的远程主机）时返回该主机（null 或 hostId）；
 * - 其余情况（默认 null 或被移除主机安全回退）返回 `'all'`（全部电脑）。
 */
export function resolveUsageHostKey(
  hosts: readonly OtherHost[],
  filter: string | null,
): string | null {
  if (hosts.length === 0) return null
  const shown = shownHosts(hosts, filter)
  return shown.length === 1 ? shown[0]! : ALL_SCOPE_KEY
}

/** 仅当已选中的远程主机从主机列表中移除时安全回退为 null（全部电脑），本机与已知主机保持不变。 */
export function pruneUsageHostFilter(
  hosts: readonly OtherHost[],
  filter: string | null,
): string | null {
  if (filter === null || filter === THIS_COMPUTER) return filter
  return hosts.some((host) => host.id === filter) ? filter : null
}

/** 根据用量页当前生效键计算对应的离线远程主机；本机、全部电脑或在线主机均返回 null。 */
export function resolveUsageHostAway(
  hosts: readonly OtherHost[],
  filter: string | null,
): OtherHost | null {
  const key = resolveUsageHostKey(hosts, filter)
  if (key === null || key === ALL_SCOPE_KEY) return null
  const matched = hosts.find((host) => host.id === key)
  return matched && isAway(matched.connection) ? matched : null
}

function useUsageHostKey(): string | null {
  const filter = useUsageStore((s) => s.hostFilter)
  return useHostsStore((s) => resolveUsageHostKey(otherHosts(s), filter))
}

/** 用量页当前筛选的主机范围：单台主机（null 为本机）或全部电脑。 */
export function useUsageHost(): WindowHost {
  const key = useUsageHostKey()
  return key === ALL_SCOPE_KEY ? { kind: 'all' } : { kind: 'one', hostId: key }
}

/** 用量页当前筛选范围内各主机的已启用 Agent 列表，本机（null）在前。 */
export function useUsageHostAgents(): HostAgentList[] {
  const key = useUsageHostKey()
  const others = useHostsStore(useShallow((s) => otherHosts(s).map((h) => h.id)))
  const ids = useMemo(() => (key === ALL_SCOPE_KEY ? [null, ...others] : [key]), [key, others])
  const lists = useAgentsStore(useShallow((s) => ids.map((id) => agentsOn(s, id))))
  const providersByHost = useAgentProvidersStore((s) => s.byHost)
  return useMemo(
    () =>
      ids.map((hostId, index) => ({
        hostId,
        agents: withOfficialDisabledAgents(listedAgents(lists[index]!), providersByHost, hostId),
      })),
    [ids, lists, providersByHost],
  )
}

/** 当用量页聚焦到单台已断开连接的远程主机时返回该主机信息，其余情况返回 null。 */
export function useUsageHostAway(): OtherHost | null {
  const filter = useUsageStore((s) => s.hostFilter)
  return useHostsStore((s) => resolveUsageHostAway(otherHosts(s), filter))
}

/** 用量页当前筛选覆盖的主机列表，本机（null）在前：选中的单台主机，或全部电脑。 */
export function usageHosts(): (string | null)[] {
  return shownHosts(otherHosts(useHostsStore.getState()), useUsageStore.getState().hostFilter)
}

/** 左侧边栏今日用量统计所跟随的窗口全局主机列表，本机（null）在前。 */
export function sidebarUsageHosts(): (string | null)[] {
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
/** Unfiltered "now" 30-day tile snapshot per host key so toolbar filters never shift the tile. */
const keptTiles = new BoundedMap<string, UsageTileSnapshot>(20)
let tileRequest = 0

function tileFromSummary(
  key: string,
  summary: UsageSummary,
  starts: readonly number[],
  today: number,
): UsageTileSnapshot {
  const days = dayTotals(summary, starts, 'all')
  return { key, today, ...usageTileStats(days, today) }
}

function isUnfilteredTilePage(filters: UsagePage['filters']): boolean {
  return filters.scope === 'computer' && filters.model === null && filters.project === null
}

async function loadUsageTile(
  key: string,
  targets: readonly (string | null)[],
  today: number,
): Promise<void> {
  if (targets.length === 0) return
  const id = ++tileRequest
  const range: DayRange = { from: addDays(today, 1 - TILE_SPARK_DAYS), to: addDays(today, 1) }
  const starts = dayStarts(range)
  try {
    const summaries = await readEach(targets, (hostId) =>
      hostAt(hostId, 'usage.summary', summaryParams(range, 'computer', starts, null, null, null)),
    )
    if (id !== tileRequest) return
    const merged = mergeSummaries(summaries)
    const snapshot = tileFromSummary(key, merged, starts, today)
    keptTiles.set(key, snapshot)
    if (usageKey(usageHosts()) === key) {
      useUsageStore.setState({ tile: snapshot })
    }
  } catch {
    // Keep any previous tile snapshot on transient failures.
  }
}

/** Each host's answers behind the page, so a change on one host reads only that host again. */
interface PageParts {
  /** The read they came from, as `request` numbers it. */
  request: number
  page: UsagePage
}

let pageOpen = false
let request = 0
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

/** 触发一次受节流窗口保护的后台日志扫描，用于切入用量页或窗口重新聚焦时补拉外部 CLI 写入。 */
export function triggerUsageFocusSync(): void {
  if (!pageOpen) return
  const now = Date.now()
  const targets = usageHosts().filter(reachable)
  for (const hostId of targets) {
    const hostKey = hostId ?? ''
    if (!shouldAutoSyncHost(lastSyncedAt.get(hostKey), now)) continue
    lastSyncedAt.set(hostKey, now)
    void hostAt(hostId, 'usage.sync', undefined).catch(() => {
      if (lastSyncedAt.get(hostKey) === now) lastSyncedAt.delete(hostKey)
    })
  }
}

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
  // 进入用量页时按节流窗口触发后台日志扫描，短时间内反复切页不重复扫盘。
  triggerUsageFocusSync()
}

export function setUsageFilters(patch: Partial<UsageFilters>): void {
  const { filters: before, generations } = useUsageStore.getState()
  const filters = { ...before, ...patch }
  if (filters.agent !== before.agent && !patch.range) filters.range = withoutWindow(before.range)
  // The agent filter is applied to the figures already read.
  const read =
    filters.range !== before.range ||
    filters.scope !== before.scope ||
    filters.model !== before.model ||
    filters.project !== before.project
  useUsageStore.setState((s) => ({
    filters,
    accountChip: 'agent' in patch ? null : s.accountChip,
    awaitedWindow: 'agent' in patch || 'range' in patch ? null : s.awaitedWindow,
    generations: {
      agent: generations.agent + (filters.agent !== before.agent ? 1 : 0),
      figures: generations.figures + (read ? 1 : 0),
    },
  }))
  if (read) void loadUsagePage()
}

/**
 * Asks each host and adds up those that answer; only when none does is it a failure, so a host
 * that drops mid-read leaves the rest of All hosts.
 */
async function readEach<H, T>(hosts: readonly H[], read: (host: H) => Promise<T>): Promise<T[]> {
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
  let answering = targets
  if (targets.length === 0) {
    pageReadAt = 0
    useUsageStore.setState({
      page: keptPages.get(key) ?? null,
      tile: keptTiles.get(key) ?? null,
      loading: false,
      error: null,
    })
    return
  }
  const { filters, generations, page } = useUsageStore.getState()
  const today = dayOf(Date.now())
  const firstDay = firstDayOfWeek(currentLocale())
  useUsageStore.setState({ loading: true })
  try {
    let first = page?.key === key ? page.summary.first : null
    for (let pass = 0; ; pass++) {
      const range = rangeOf(filters.range, today, first)
      const heat = heatmapRange(today, firstDay)
      const compare = comparison(filters.range, range, today, Date.now())
      const window = filters.range.kind === 'window'
      // The heatmap always shows the last 53 weeks, whatever the range, and the days before the
      // range are what it is set against. A plan window's own days are read apart, being cut.
      const starts = window
        ? dayStarts(heat)
        : dayStarts({
            from: Math.min(
              range.from,
              heat.from,
              compare.kind === 'before' ? compare.range.from : range.from,
            ),
            to: Math.max(range.to, heat.to),
          })
      const unit = window ? windowUnit(range) : oneDay(range) ? 'hour' : null
      const hourly = unit === 'hour' ? hourStarts(range) : unit === 'day' ? dayStarts(range) : null
      const clockEnd = window ? addDays(today, 1) : range.to
      const clock = unit === 'hour' ? { from: addDays(clockEnd, -CLOCK_DAYS), to: clockEnd } : range
      const sameTime = compare.kind === 'sameTime' ? compare.range : null
      const ask = (
        hostId: string | null,
        span: DayRange,
        boundaries: number[],
        clock: DayRange | null = null,
      ) =>
        hostAt(
          hostId,
          'usage.summary',
          summaryParams(span, filters.scope, boundaries, clock, filters.model, filters.project),
        )
      // All time starts at the first day with usage of this scope, known only from the answer, so
      // its hours are read after it; any other range's along with it.
      const settled = filters.range.kind !== 'all'
      // A computer that fails one of its reads is left out of all: every figure adds up the same.
      let answers = await readEach(answering, async (hostId) => {
        const [summary, hours, before] = await Promise.all([
          ask(hostId, range, starts, clock),
          settled && hourly ? ask(hostId, range, hourly) : null,
          sameTime ? ask(hostId, sameTime, [sameTime.from, sameTime.to]) : null,
        ])
        return { hostId, summary, hours, before }
      })
      if (id !== request) return
      answering = answers.map((answer) => answer.hostId)
      const earliest = mergeSummaries(answers.map((answer) => answer.summary)).first
      if (pass === 0 && rangeOf(filters.range, today, earliest).from !== range.from) {
        first = earliest
        continue
      }
      if (hourly && !settled) {
        answers = await readEach(answers, async (answer) => ({
          ...answer,
          hours: await ask(answer.hostId, range, hourly),
        }))
        if (id !== request) return
      }
      const byHost: HostSummaries = {
        summaries: new Map(answers.map((answer) => [answer.hostId, answer.summary])),
        hours: new Map(answers.flatMap(({ hostId, hours }) => (hours ? [[hostId, hours]] : []))),
        sameTime: new Map(
          answers.flatMap(({ hostId, before }) => (before ? [[hostId, before]] : [])),
        ),
      }
      const summary = mergeSummaries([...byHost.summaries.values()])
      const next: UsagePage = {
        key,
        filters: {
          range: filters.range,
          scope: filters.scope,
          model: filters.model,
          project: filters.project,
        },
        generation: generations.figures,
        today,
        firstDay,
        starts,
        range,
        summary,
        used: usedBy(byHost.summaries),
        hours:
          unit && hourly
            ? { unit, starts: hourly, summary: mergeSummaries([...byHost.hours.values()]) }
            : null,
        clock,
        compare,
        sameTime: sameTime ? mergeSummaries([...byHost.sameTime.values()]) : null,
        byHost,
        missing: missingFrom(hosts, byHost),
        unread: false,
      }
      parts = { request: id, page: next }
      keptPages.set(key, next)
      // One that could not be read is asked again on the next visit.
      const whole = targets.every((hostId) => byHost.summaries.has(hostId))
      pageReadAt = whole && startedDirty === dirtyEpoch ? Date.now() : 0
      if (isUnfilteredTilePage(next.filters)) {
        const snapshot = tileFromSummary(key, next.summary, next.starts, next.today)
        keptTiles.set(key, snapshot)
        useUsageStore.setState({ page: next, tile: snapshot, loading: false, error: null })
      } else {
        const existingTile = keptTiles.get(key)
        useUsageStore.setState({
          page: next,
          tile: existingTile ?? null,
          loading: false,
          error: null,
        })
        if (!existingTile || existingTile.today !== today) {
          void loadUsageTile(key, targets, today)
        }
      }
      return
    }
  } catch (error) {
    if (id === request) useUsageStore.setState({ loading: false, error: errorMessage(error) })
  }
}

/** The hosts shown whose usage is not among the answers. */
function missingFrom(
  hosts: readonly (string | null)[],
  { summaries }: HostSummaries,
): (string | null)[] {
  return hosts.filter((hostId) => !summaries.has(hostId))
}

/** Each answering host's agents with usage in the range, as `UsagePage.used` holds them. */
function usedBy(summaries: ReadonlyMap<string | null, UsageSummary>): Record<string, AgentId[]> {
  return Object.fromEntries(
    [...summaries].map(([hostId, summary]) => [hostId ?? '', summary.agents]),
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
) {
  return {
    dayStarts,
    from: range.from,
    to: range.to,
    scope,
    ...(clock && { clock: { ...clock, zones: clockZones(clock.from, clock.to) } }),
    ...(model !== null && { model }),
    ...(project !== null && { project }),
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
      ),
    )
  const sameTime = page.compare.kind === 'sameTime' ? page.compare.range : null
  let summary: UsageSummary | null = null
  let hours: UsageSummary | null = null
  let before: UsageSummary | null = null
  let failed: unknown = null
  try {
    ;[summary, hours, before] = await Promise.all([
      ask(page.starts, page.clock),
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
  const summaries = new Map(base.page.byHost.summaries)
  const byHour = new Map(base.page.byHost.hours)
  const sameTimes = new Map(base.page.byHost.sameTime)
  if (summary) summaries.set(hostId, summary)
  else summaries.delete(hostId)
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
  const answers: HostSummaries = { summaries, hours: byHour, sameTime: sameTimes }
  const next: UsagePage = {
    ...shown,
    summary: merged,
    used: usedBy(summaries),
    hours: shown.hours && {
      ...shown.hours,
      summary: mergeSummaries([...byHour.values()]),
    },
    sameTime: shown.sameTime && mergeSummaries([...sameTimes.values()]),
    byHost: answers,
    missing: missingFrom(usageHosts(), answers),
  }
  base.page = next
  keptPages.set(next.key, next)
  if (startedDirty === dirtyEpoch && !next.missing.some(reachable)) pageReadAt = Date.now()
  if (isUnfilteredTilePage(next.filters)) {
    const snapshot = tileFromSummary(next.key, next.summary, next.starts, next.today)
    keptTiles.set(next.key, snapshot)
    useUsageStore.setState({ page: next, tile: snapshot, error: null })
  } else {
    useUsageStore.setState({ page: next, error: null })
    void loadUsageTile(next.key, usageHosts().filter(reachable), next.today)
  }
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
  const { page } = useUsageStore.getState()
  if (pageOpen && page && page.today !== day) readPage()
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
  const hosts = sidebarUsageHosts()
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
  if (sidebarUsageHosts().includes(hostId)) {
    oneAtATime(todayReads, hostId, async () => {
      const today = dayOf(Date.now())
      if (!reachable(hostId)) return
      await readToday(hostId, today)
      const hosts = sidebarUsageHosts()
      showToday(hosts, hosts.filter(reachable), today)
    })
  }
  if (!pageOpen || !usageHosts().includes(hostId)) return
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

let followedSidebarKey: string | null = null
let followedSidebarReach = ''
let followedPageKey: string | null = null
let followedPageReach = ''
let stopFollowing: (() => void) | null = null

/**
 * 分别追踪侧边栏全局主机范围与用量页独立设备筛选：
 * - 全局主机或其可达性变化时，仅刷新侧边栏今日用量（today / todayCost）；
 * - 用量页本地设备筛选或主机列表/可达性变化时，仅刷新用量页数据（主机被移除时安全回退到全部电脑）。
 */
export function followUsageHosts(): () => void {
  stopFollowing?.()
  followedSidebarKey = null
  followedSidebarReach = ''
  followedPageKey = null
  followedPageReach = ''

  const followSidebar = (): void => {
    const hosts = sidebarUsageHosts()
    const key = hosts.map((hostId) => hostId ?? '').join('\n')
    const reach = hosts
      .filter(reachable)
      .map((hostId) => hostId ?? '')
      .join('\n')
    if (key === followedSidebarKey && reach === followedSidebarReach) return
    const first = followedSidebarKey === null
    followedSidebarKey = key
    followedSidebarReach = reach
    if (first) return
    void loadToday()
  }

  const followPage = (): void => {
    const others = otherHosts(useHostsStore.getState())
    const currentFilter = useUsageStore.getState().hostFilter
    const safeFilter = pruneUsageHostFilter(others, currentFilter)
    if (safeFilter !== currentFilter) {
      useUsageStore.setState({ hostFilter: safeFilter })
    }
    const hosts = usageHosts()
    const key = usageKey(hosts)
    const reach = hosts
      .filter(reachable)
      .map((hostId) => hostId ?? '')
      .join('\n')
    if (key === followedPageKey && reach === followedPageReach) return
    const first = followedPageKey === null
    const moved = key !== followedPageKey
    followedPageKey = key
    followedPageReach = reach
    if (first) return
    dirtyEpoch += 1
    pageReadAt = 0
    if (moved) {
      // 旧主机范围尚未返回的查询结果需作废，并立即切换到目标主机的最近缓存页。
      request++
      tileRequest++
      useUsageStore.setState({
        page: keptPages.get(key) ?? null,
        tile: keptTiles.get(key) ?? null,
        loading: false,
        error: null,
      })
    }
    if (pageOpen) readPage()
  }

  const offView = useViewStore.subscribe((state, previous) => {
    if (state.hostFilter !== previous.hostFilter) followSidebar()
  })
  const offUsage = useUsageStore.subscribe((state, previous) => {
    if (state.hostFilter !== previous.hostFilter) followPage()
  })
  const offHosts = useHostsStore.subscribe((state, previous) => {
    if (state.status !== previous.status || state.kept !== previous.kept) {
      followSidebar()
      followPage()
    }
  })
  const offSettings = useSettingsStore.subscribe((state, previous) => {
    if (state.settings.hostWorkspaces !== previous.settings.hostWorkspaces) {
      followSidebar()
    }
  })
  followSidebar()
  followPage()

  const stop = (): void => {
    offView()
    offUsage()
    offHosts()
    offSettings()
    if (stopFollowing === stop) stopFollowing = null
  }
  stopFollowing = stop
  return stop
}

export function receiveUsageStatus(status: UsageStatus): void {
  useUsageStore.setState({ status })
}

/** Reads a host's logs again, null being this computer. */
export function syncUsage(hostId: string | null = null): Promise<void> {
  lastSyncedAt.set(hostId ?? '', Date.now())
  return hostAt(hostId, 'usage.sync', undefined)
}

/**
 * Reads logs across multiple hosts in parallel; rejects only when every reachable host fails so
 * a transient failure on one host does not block syncing the others.
 */
export async function syncUsageHosts(hosts: readonly (string | null)[]): Promise<void> {
  const targets = hosts.filter(reachable)
  if (targets.length === 0) return
  await readEach(targets, (hostId) => syncUsage(hostId))
}

export function reimportUsage(agentId: AgentId): Promise<void> {
  dirtyEpoch += 1
  pageReadAt = 0
  lastSyncedAt.clear()
  keptTiles.clear()
  return host('usage.reimport', { agentId })
}

export function clearUsageRecord(): Promise<void> {
  dirtyEpoch += 1
  pageReadAt = 0
  lastSyncedAt.clear()
  keptTiles.clear()
  return host('usage.clearRecord', undefined)
}
