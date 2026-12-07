// Usage in the host: writes Kettu's record, schedules the log scans while Usage on this
// computer is on, picks the source each agent counts from, and answers the page.

import { harnessOf } from '@shared/agents'
import type { GatewayRequestRecord, GatewayRequestStart } from '@shared/gateway'
import type { Platform } from '@shared/platform'
import { sortAgentIds, type AgentId, type TokenTotals, type TurnUsage } from '@shared/thread'
import {
  addCurrencyAmounts,
  partsTotal,
  type ClockRequest,
  type CurrencyAmounts,
  type GatewayRequestLogItem,
  type GatewayRequestLogPage,
  type GatewayUsageSummary,
  type ProjectUsage,
  type ProviderUsageCardStats,
  type ScanProgress,
  type UsageAgentId,
  type UsageLogStatus,
  type UsageScope,
  type UsageStatus,
  type UsageSummary,
  type UsageSummaryFilter,
  type UsageTotal,
} from '@shared/usage'
import type { LogFn } from '../storage'
import {
  AntigravitySubagentUsageCollector,
  type AntigravitySubagentUsageTarget,
} from './antigravity-subagents'
import type {
  DbSummaryFilter,
  GatewayRequestsQuery,
  GatewaySummaryParams,
  SourceMap,
  SourceStats,
  UsageDbStatus,
} from './db'
import { PRICES, type LogReader, type UsageRow } from './model'
import type { ProviderPricingInfo } from './provider-pricing'
import type { ScanResult } from './protocol'
import type { UsageStore } from './store'

export interface UsageTimings {
  /** After launch, how long the first scan waits for startup to settle. */
  firstScanMs: number
  intervalMs: number
}

const TIMINGS: UsageTimings = { firstScanMs: 8_000, intervalMs: 10 * 60_000 }

const unusable = (status: UsageDbStatus) => status === 'unavailable' || status === 'newer'

export interface UsageManagerDeps {
  store: UsageStore | null
  readers: readonly LogReader[]
  fromComputer: boolean
  platform: Platform
  home: string
  /** The agent's own resolved environment, once it is ready. */
  env(agentId: AgentId): Promise<Record<string, string | undefined>>
  /** Whether a folder is one of Kettu's No project folders. */
  isScratch(path: string): boolean
  /** The project a session's worktree belongs to, so its usage counts there; null for others. */
  worktreeProject?(path: string): string | null
  /** Directory holding local gateway day logs (`<userData>/gateway`), or null if disabled. */
  gatewayDir?: string | null
  /** Resolves a gateway key id to its display name, when available. */
  gatewayKeyName?: (keyId: string) => string | null
  log: LogFn
  changed(): void
  status(status: UsageStatus): void
  now?: () => number
  timings?: Partial<UsageTimings>
}

interface LogState {
  found: boolean | null
  syncedAt: number | null
  error: string | null
}

export class UsageManager {
  private fromComputer: boolean
  private readonly timings: UsageTimings
  private readonly now: () => number
  private progress: ScanProgress | null = null
  private readonly logs = new Map<AgentId, LogState>()
  private stats: SourceStats[] = []
  private unavailable = false
  private firstTimer: ReturnType<typeof setTimeout> | null = null
  private interval: ReturnType<typeof setInterval> | null = null
  /** The scan that runs or is queued last; it resolves with its error, if it failed. */
  private scanning: Promise<Error | null> | null = null
  /** Turning the setting off cancelled `scanning`, so a full scan follows it instead of joining. */
  private scanCancelled = false
  private stopped = false
  /** The environments the locations are shown with, by agent; the readers see the same ones. */
  private envs: Partial<Record<AgentId, Record<string, string | undefined>>> = {}
  /** In-flight gateway requests reported by live `request.start` events, keyed by request id. */
  private readonly liveGateway = new Map<string, GatewayRequestStart>()
  /** Antigravity subagent on-disk usage collector. */
  private readonly agySubagents: AntigravitySubagentUsageCollector

  constructor(private readonly deps: UsageManagerDeps) {
    this.fromComputer = deps.fromComputer
    this.timings = { ...TIMINGS, ...deps.timings }
    this.now = deps.now ?? Date.now
    for (const reader of deps.readers) {
      this.logs.set(reader.agentId, { found: null, syncedAt: null, error: null })
    }
    this.agySubagents = new AntigravitySubagentUsageCollector({
      home: deps.home,
      platform: deps.platform,
      write: async (rows) => {
        if (rows.length === 0 || !this.deps.store) return
        await this.deps.store.write(rows)
      },
      log: deps.log,
    })
  }

  /** Reads the stored figures, then scans once startup has settled and every interval after. */
  start(): void {
    const { store } = this.deps
    if (!store) {
      this.unavailable = true
      return
    }
    void store.ready.then((status) => {
      this.unavailable = unusable(status)
      void this.refreshStats()
    })
    void this.readEnvs(this.deps.readers.map((r) => r.agentId)).then(() => this.publish())
    this.firstTimer = setTimeout(() => {
      this.firstTimer = null
      void this.scan()
    }, this.timings.firstScanMs)
    this.interval = setInterval(() => void this.scan(), this.timings.intervalMs)
    this.interval.unref?.()
  }

  /** Stops the timers and any scan, and closes the database. */
  async close(): Promise<void> {
    this.stop()
    await this.deps.store?.close()
  }

  stop(): void {
    this.stopped = true
    this.agySubagents.stop()
    if (this.firstTimer) clearTimeout(this.firstTimer)
    if (this.interval) clearInterval(this.interval)
    this.firstTimer = null
    this.interval = null
    if (this.scanning) {
      this.scanCancelled = true
      void this.deps.store?.cancel().catch(() => {})
    }
  }

  /** The setting changed: turning it on starts the first import, off stops a scan. */
  setFromComputer(on: boolean): void {
    if (on === this.fromComputer) return
    this.fromComputer = on
    if (on) void this.scan()
    else {
      if (this.scanning) this.scanCancelled = true
      void this.deps.store?.cancel().catch(() => {})
    }
    this.publish()
    this.deps.changed()
  }

  /** Adds Kettu's rows for a turn; a failure is logged and the turn goes on. */
  record(rows: UsageRow[]): void {
    if (rows.length === 0 || !this.deps.store) return
    this.deps.store
      .write(rows)
      .catch((error: unknown) =>
        this.deps.log('warn', `Could not record a turn's usage: ${(error as Error).message}`),
      )
  }

  /** Tracks an in-flight gateway request so an open gateway view shows it live. */
  recordGatewayStart(event: GatewayRequestStart): void {
    if (!event.id || this.stopped) return
    this.pruneLiveGateway()
    this.liveGateway.set(event.id, event)
    this.deps.changed()
  }

  /** Persists a finished gateway request from a live `request.end` event and deduplicates it. */
  recordGatewayEnd(record: GatewayRequestRecord): void {
    if (!record.id) return
    this.liveGateway.delete(record.id)
    if (!this.deps.store || this.stopped) return
    this.deps.store
      .writeGateway([record])
      .catch((error: unknown) =>
        this.deps.log('warn', `Could not record gateway usage: ${(error as Error).message}`),
      )
  }

  /** Updates provider-specific pricing and currency overrides used for cost estimates. */
  setProviderPricing(providers: readonly ProviderPricingInfo[]): void {
    if (!this.deps.store || this.stopped) return
    this.deps.store
      .setProviderPricing([...providers])
      .catch((error: unknown) =>
        this.deps.log('warn', `Could not update provider pricing: ${(error as Error).message}`),
      )
  }

  private pruneLiveGateway(): void {
    const cutoff = this.now() - 10 * 60_000
    for (const [id, item] of this.liveGateway) {
      if (item.start < cutoff) this.liveGateway.delete(id)
    }
  }

  /**
   * 采集 Antigravity 子代理（含嵌套子代理）的落盘用量并幂等写入 `source = 'kettu'`。
   * 返回按小写 `acpSessionId` 键索引的各子代理精确累计 `TokenTotals`；异常时记录日志并安全降级。
   */
  async recordAntigravitySubagents(
    target: AntigravitySubagentUsageTarget,
  ): Promise<Record<string, TokenTotals>> {
    if (!this.deps.store || this.unavailable || this.stopped) return {}
    try {
      return await this.agySubagents.collect(target)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not record Antigravity subagent usage: ${(error as Error).message}`,
      )
      return {}
    }
  }

  /**
   * Returns Kettu-recorded per-turn usage breakdowns for a session, keyed by `turnEntryId`.
   * Resolves to an empty map when the usage database is unavailable or fails.
   */
  async sessionTurnUsage(
    sessionId: string,
    turnEntryIds?: readonly string[],
  ): Promise<Record<string, TurnUsage>> {
    const { store } = this.deps
    if (!store || this.unavailable) return {}
    try {
      return await store.sessionTurnUsage(sessionId, turnEntryIds)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not read per-turn usage for session ${sessionId}: ${(error as Error).message}`,
      )
      return {}
    }
  }

  /** Reads what is new in the logs; one scan at a time, and nothing while the setting is off. */
  async sync(): Promise<void> {
    const error = await this.scan()
    if (error) throw error
  }

  /** Reads what is new in these agents' logs, after any scan that runs; a failure is logged. */
  async syncAgents(agentIds: AgentId[]): Promise<void> {
    // 附加账号（如 antigravity~*）由主 harness reader 扫描，去重映射到对应 reader。
    const seen = new Set<AgentId>()
    const agents: AgentId[] = []
    for (const id of agentIds) {
      const target = this.deps.readers.some((r) => r.agentId === id)
        ? id
        : this.deps.readers.some((r) => r.agentId === harnessOf(id))
          ? harnessOf(id)
          : null
      if (target && !seen.has(target)) {
        seen.add(target)
        agents.push(target)
      }
    }
    if (agents.length > 0) await this.scan(agents)
  }

  /** Re-reads cached reader environments (e.g. after added agent folders change) and publishes status. */
  async refreshEnvs(agentIds?: AgentId[]): Promise<void> {
    const targets = (agentIds ?? this.deps.readers.map((r) => r.agentId)).filter((id) =>
      this.deps.readers.some((r) => r.agentId === id),
    )
    if (targets.length === 0) return
    await this.readEnvs(targets)
    this.publish()
    if (this.fromComputer) void this.scan(targets)
  }

  /** A failure is logged, and the promise resolves with it for the callers that report it. */
  private scan(agents?: AgentId[]): Promise<Error | null> {
    const { store } = this.deps
    if (!store || this.stopped || this.unavailable) {
      return this.scanning ?? Promise.resolve(null)
    }
    const gatewayDir = this.deps.gatewayDir ?? null
    if (!this.fromComputer) {
      if (!gatewayDir || agents) return this.scanning ?? Promise.resolve(null)
      return store
        .scanGateway(gatewayDir)
        .then(() => this.refreshStats())
        .then(() => null)
        .catch((error: unknown) => {
          this.deps.log('warn', `The gateway log scan failed: ${(error as Error).message}`)
          return error as Error
        })
    }
    // A full scan asked for while one runs joins it; a scan of chosen agents follows it.
    if (this.scanning && !agents && !this.scanCancelled) return this.scanning
    this.scanCancelled = false
    const run = (this.scanning ?? Promise.resolve(null))
      .then(async () => {
        // The setting may have been turned off while this scan waited for the one before.
        if (this.stopped) return null
        if (!this.fromComputer) {
          if (gatewayDir && !agents) {
            await store.scanGateway(gatewayDir)
            await this.refreshStats()
          }
          return null
        }
        const scanned = agents ?? this.deps.readers.map((r) => r.agentId)
        const envs = await this.readEnvs(scanned)
        const outcome = await store.scan({
          agents: scanned,
          envs,
          home: this.deps.home,
          platform: this.deps.platform,
          gatewayDir: agents ? null : gatewayDir,
        })
        this.applyResults(outcome.results)
        await this.refreshStats()
        return null
      })
      .catch((error: unknown) => {
        this.deps.log('warn', `The usage scan failed: ${(error as Error).message}`)
        return error as Error
      })
    const tracked: Promise<Error | null> = run.finally(() => {
      if (this.scanning !== tracked) return
      this.scanning = null
      this.scanCancelled = false
    })
    this.scanning = tracked
    return tracked
  }

  private async readEnvs(
    agents: AgentId[],
  ): Promise<Partial<Record<AgentId, Record<string, string | undefined>>>> {
    const read = await Promise.all(agents.map(async (id) => [id, await this.deps.env(id)] as const))
    const envs = Object.fromEntries(read) as Partial<
      Record<AgentId, Record<string, string | undefined>>
    >
    Object.assign(this.envs, envs)
    return envs
  }

  private applyResults(results: ScanResult[]): void {
    const at = this.now()
    for (const result of results) {
      this.logs.set(result.agentId, { found: result.found, syncedAt: at, error: result.error })
    }
  }

  /** Forgets an agent's imported history and reads its logs again. */
  async reimport(agentId: AgentId): Promise<void> {
    const { store } = this.deps
    if (!store || !this.deps.readers.some((r) => r.agentId === agentId)) return
    await store.removeLogs(agentId)
    this.logs.set(agentId, { found: null, syncedAt: null, error: null })
    await this.refreshStats()
    this.deps.changed()
    const error = await this.scan([agentId])
    if (error) throw error
  }

  async clearRecord(): Promise<void> {
    this.agySubagents.clear()
    await this.deps.store?.clearRecord()
    await this.refreshStats()
    this.deps.changed()
  }

  /** The store restarted its worker, or stopped trying; the page reads again either way. */
  storeStatus(status: UsageDbStatus): void {
    this.unavailable = unusable(status)
    void this.refreshStats().then(() => this.deps.changed())
  }

  /** The store wrote rows; the page reads again, once the first days and counts are current. */
  rowsChanged(): void {
    void this.refreshStats().then(() => this.deps.changed())
  }

  progressed(progress: ScanProgress | null): void {
    this.progress = progress
    this.publish()
  }

  private async refreshStats(): Promise<void> {
    const { store } = this.deps
    if (!store) return
    try {
      this.stats = await store.stats()
    } catch {
      // The database is not open; the status says so.
    }
    this.publish()
  }

  private publish(): void {
    if (!this.stopped) this.deps.status(this.status())
  }

  /** The source each agent counts from in a scope. */
  sources(scope: UsageScope): SourceMap {
    const map: SourceMap = {}
    // Every agent with usage, removed and added ones too, and those whose logs are read.
    const agentIds = new Set<AgentId>([
      ...this.stats.map((s) => s.agentId).filter((id): id is AgentId => id !== ''),
      ...this.logs.keys(),
    ])
    for (const agentId of agentIds) {
      map[agentId] = scope === 'computer' && this.countsLogs(agentId) ? 'log' : 'kettu'
    }
    return map
  }

  private countsLogs(agentId: AgentId): boolean {
    if (!this.fromComputer) return false
    const state = this.logs.get(agentId)
    if (state) {
      // Before this run's first scan, logs imported earlier still count.
      if (state.found === null) {
        return this.stats.some((s) => s.agentId === agentId && s.source === 'log')
      }
      return state.found
    }
    // 附加账号（如 antigravity~*）复用主 reader 的本地日志扫描；一旦存在对应 log 记录且主 reader 未失效，
    // 即选用 log 源以避免与 kettu 实时记录重叠统计。
    const base = harnessOf(agentId)
    if (base === agentId) return false
    const baseState = this.logs.get(base)
    if (!baseState || baseState.found === false) return false
    return this.stats.some((s) => s.agentId === agentId && s.source === 'log')
  }

  async summary(
    dayStarts: number[],
    from: number,
    to: number,
    scope: UsageScope,
    clock?: ClockRequest,
    filter?: UsageSummaryFilter,
  ): Promise<UsageSummary> {
    const sources = this.sources(scope)
    const { store } = this.deps
    const first = this.stats
      .filter(
        (s) =>
          (s.source === 'gateway' && (scope === 'computer' || s.agentId !== '')) ||
          (s.agentId !== '' && sources[s.agentId] === s.source),
      )
      .reduce<number | null>((min, s) => (min === null || s.first < min ? s.first : min), null)
    const agents = this.agentsWithUsage()
    const empty: UsageSummary = {
      days: [],
      clock: [],
      models: [],
      projects: [],
      sources,
      first,
      agents,
      providers: [],
      hasGatewayTraffic: false,
      pricesAsOf: PRICES.asOf,
    }
    if (!store || this.unavailable) {
      return empty
    }
    let dbFilter: DbSummaryFilter | undefined
    if (
      filter &&
      (filter.model !== undefined || filter.project !== undefined || filter.provider !== undefined)
    ) {
      dbFilter = {}
      if (filter.model !== undefined) dbFilter.model = filter.model
      if (filter.provider !== undefined) dbFilter.provider = filter.provider
      if (filter.project !== undefined) {
        const stored = await store.projects()
        const matched =
          filter.project === ''
            ? stored.filter((raw) => raw === '' || this.deps.isScratch(raw))
            : stored.filter(
                (raw) =>
                  raw !== '' &&
                  !this.deps.isScratch(raw) &&
                  (this.deps.worktreeProject?.(raw) || raw) === filter.project,
              )
        if (matched.length === 0) return empty
        dbFilter.projects = matched
      }
    }
    const summary = await store.summary(dayStarts, from, to, sources, clock, dbFilter, scope)
    const projects = mergeProjects(
      summary.projects.map((p) => ({
        ...p,
        project: (p.project !== null && this.deps.worktreeProject?.(p.project)) || p.project,
        scratch: p.project !== null && this.deps.isScratch(p.project),
      })),
    )
    return { ...summary, projects, sources, first, agents }
  }

  async providersOverview(
    monthFrom: number,
    monthTo: number,
    todayFrom: number,
    todayTo: number,
  ): Promise<ProviderUsageCardStats[]> {
    const { store } = this.deps
    if (!store || this.unavailable) return []
    return store.providersOverview(monthFrom, monthTo, todayFrom, todayTo)
  }

  async gatewaySummary(params: GatewaySummaryParams): Promise<GatewayUsageSummary> {
    const { store } = this.deps
    if (!store || this.unavailable) {
      return {
        hasTraffic: false,
        first: null,
        providers: [],
        sources: [],
        totals: {
          requests: 0,
          errors: 0,
          errorRate: 0,
          errorsByKind: {},
          tokens: 0,
          input: 0,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheHitRate: null,
          costs: {},
          unpricedTokens: 0,
          unpricedByProvider: {},
          ttftP50Ms: null,
          ttftP95Ms: null,
        },
        compare: null,
        miniBars: [],
        periods: [],
        bySource: [],
        byModel: [],
        byProvider: [],
        pricesAsOf: PRICES.asOf,
        readAt: this.now(),
      }
    }
    const summary = await store.gatewaySummary(params)
    const resolveKeyName = this.deps.gatewayKeyName
    if (!resolveKeyName) return summary
    return {
      ...summary,
      sources: summary.sources.map((opt) =>
        opt.kind === 'key' && opt.keyId && !opt.keyName
          ? { ...opt, keyName: resolveKeyName(opt.keyId) }
          : opt,
      ),
      bySource: summary.bySource.map((row) =>
        row.kind === 'key' && row.keyId && !row.keyName
          ? { ...row, keyName: resolveKeyName(row.keyId) }
          : row,
      ),
      periods: summary.periods.map((p) =>
        p.dominantKey && !p.dominantKey.keyName
          ? {
              ...p,
              dominantKey: {
                ...p.dominantKey,
                keyName: resolveKeyName(p.dominantKey.keyId),
              },
            }
          : p,
      ),
    }
  }

  async gatewayRequests(query: GatewayRequestsQuery): Promise<GatewayRequestLogPage> {
    const { store } = this.deps
    if (!store || this.unavailable) {
      return { items: [], hasMore: false, total: 0, errorTotal: 0, errorsByKind: {} }
    }
    const rawPage = await store.gatewayRequests(query)
    const resolveKeyName = this.deps.gatewayKeyName
    const page: GatewayRequestLogPage = resolveKeyName
      ? {
          ...rawPage,
          items: rawPage.items.map((item) =>
            item.sourceKind === 'key' && item.keyId && !item.keyName
              ? { ...item, keyName: resolveKeyName(item.keyId) }
              : item,
          ),
        }
      : rawPage
    if (query.beforeStart !== undefined || query.errorsOnly) return page
    this.pruneLiveGateway()
    if (this.liveGateway.size === 0) return page
    const existing = new Set(page.items.map((item) => item.id))
    const liveItems: GatewayRequestLogItem[] = []
    for (const live of this.liveGateway.values()) {
      if (existing.has(live.id)) continue
      if (live.start < query.from || live.start >= query.to) continue
      if (query.provider && live.provider !== query.provider) continue
      const sKey =
        live.source.kind === 'session' ? `session:${live.source.agent}` : `key:${live.source.key}`
      if (query.sourceKey && sKey !== query.sourceKey) continue
      liveItems.push({
        id: live.id,
        start: live.start,
        running: true,
        ttftMs: null,
        totalMs: null,
        queueMs: null,
        sourceKind: live.source.kind,
        agentId: live.source.kind === 'session' ? (live.source.agent as UsageAgentId) : '',
        sessionId: live.source.kind === 'session' ? live.source.session : null,
        project: live.source.kind === 'session' && live.source.project ? live.source.project : null,
        keyId: live.source.kind === 'key' ? live.source.key : null,
        keyName: live.source.kind === 'key' ? (resolveKeyName?.(live.source.key) ?? null) : null,
        provider: live.provider,
        protocol: live.protocol ?? 'anthropic',
        model: live.model,
        servedModel: null,
        stream: true,
        maxTokens: null,
        stopReason: null,
        status: null,
        errorKind: null,
        errorText: null,
        responseId: null,
        input: 0,
        output: 0,
        reasoning: null,
        cacheRead: 0,
        cacheWrite: 0,
        cacheWrite1h: 0,
        cost: null,
        currency: null,
      })
    }
    if (liveItems.length === 0) return page
    liveItems.sort((a, b) => b.start - a.start || b.id.localeCompare(a.id))
    return {
      ...page,
      items: [...liveItems, ...page.items],
    }
  }

  private agentsWithUsage(): AgentId[] {
    const scopes = [this.sources('computer'), this.sources('kettu')]
    return sortAgentIds(
      this.stats
        .filter(
          (s): s is SourceStats & { agentId: AgentId } =>
            s.agentId !== '' &&
            (s.source === 'gateway' ||
              scopes.some((sources) => sources[s.agentId as AgentId] === s.source)),
        )
        .map((s) => s.agentId),
    )
  }

  async total(from: number, to: number): Promise<UsageTotal> {
    const { store } = this.deps
    if (!store || this.unavailable) {
      return {
        total: 0,
        byAgent: {},
        requests: 0,
        turns: 0,
        cost: null,
        unpricedTokens: 0,
        cacheSaved: 0,
      }
    }
    const rows = await store.totals(from, to, this.sources('computer'))
    const byAgent: UsageTotal['byAgent'] = {}
    const costs: CurrencyAmounts = {}
    const cacheSavedByCurrency: CurrencyAmounts = {}
    const sum: UsageTotal = {
      total: 0,
      byAgent,
      requests: 0,
      turns: 0,
      cost: null,
      unpricedTokens: 0,
      cacheSaved: 0,
    }
    for (const row of rows) {
      const tokens = partsTotal(row)
      if (row.agentId !== '') {
        byAgent[row.agentId] = (byAgent[row.agentId] ?? 0) + tokens
      }
      sum.total += tokens
      sum.requests += row.requests
      sum.turns += row.turns
      sum.unpricedTokens += row.unpricedTokens
      sum.cacheSaved += row.cacheSaved
      if (row.cost !== null) sum.cost = (sum.cost ?? 0) + row.cost
      addCurrencyAmounts(costs, row.costs)
      addCurrencyAmounts(cacheSavedByCurrency, row.cacheSavedByCurrency)
    }
    if (Object.keys(costs).length > 0) sum.costs = costs
    if (Object.keys(cacheSavedByCurrency).length > 0) {
      sum.cacheSavedByCurrency = cacheSavedByCurrency
    }
    return sum
  }

  status(): UsageStatus {
    const record = this.stats.filter((s) => s.source === 'kettu')
    const logs: UsageLogStatus[] = this.deps.readers.map((reader) => {
      const state = this.logs.get(reader.agentId)
      const stats = this.stats.find((s) => s.agentId === reader.agentId && s.source === 'log')
      return {
        agentId: reader.agentId,
        locations: reader.locations(this.envs[reader.agentId] ?? {}, this.deps.home),
        found: state?.found ?? null,
        rows: stats?.rows ?? 0,
        first: stats?.first ?? null,
        last: stats?.last ?? null,
        syncedAt: state?.syncedAt ?? null,
        error: state?.error ?? null,
      }
    })
    return {
      fromComputer: this.fromComputer,
      scanning: this.progress,
      recordSince: record.length > 0 ? Math.min(...record.map((s) => s.first)) : null,
      logs,
      unavailable: this.unavailable,
    }
  }
}

/** Sums the rows of an agent that now name the same project, as a worktree's do its project's. */
function mergeProjects(rows: ProjectUsage[]): ProjectUsage[] {
  const merged = new Map<string, ProjectUsage>()
  for (const row of rows) {
    const key = `${row.agentId}\0${row.project ?? ''}`
    const known = merged.get(key)
    if (!known) {
      merged.set(key, { ...row })
      continue
    }
    known.requests += row.requests
    known.turns += row.turns
    known.cost =
      known.cost === null && row.cost === null ? null : (known.cost ?? 0) + (row.cost ?? 0)
    known.unpricedTokens += row.unpricedTokens
    known.cacheSaved += row.cacheSaved
    if (row.costs) {
      known.costs = addCurrencyAmounts({ ...known.costs }, row.costs)
    }
    if (row.gatewayCosts) {
      known.gatewayCosts = addCurrencyAmounts({ ...known.gatewayCosts }, row.gatewayCosts)
    }
    if (row.subscriptionCosts) {
      known.subscriptionCosts = addCurrencyAmounts(
        { ...known.subscriptionCosts },
        row.subscriptionCosts,
      )
    }
    if (row.cacheSavedByCurrency) {
      known.cacheSavedByCurrency = addCurrencyAmounts(
        { ...known.cacheSavedByCurrency },
        row.cacheSavedByCurrency,
      )
    }
    known.input += row.input
    known.output += row.output
    known.reasoning += row.reasoning
    known.cacheRead += row.cacheRead
    known.cacheWrite += row.cacheWrite
  }
  return [...merged.values()]
}
