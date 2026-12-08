// Usage in the host: writes Kettu's record, schedules the log scans while Usage on this
// computer is on, picks the source each agent counts from, and answers the page.

import { harnessOf } from '@shared/agents'
import type { Platform } from '@shared/platform'
import { sortAgentIds, type AgentId, type TokenTotals, type TurnUsage } from '@shared/thread'
import {
  partsTotal,
  type ClockRequest,
  type ScanProgress,
  type UsageLogStatus,
  type UsageScope,
  type UsageStatus,
  type UsageSummary,
  type UsageSummaryFilter,
  type ProjectUsage,
  type UsageTotal,
} from '@shared/usage'
import type { LogFn } from '../storage'
import {
  AntigravitySubagentUsageCollector,
  type AntigravitySubagentUsageTarget,
} from './antigravity-subagents'
import type { DbSummaryFilter, SourceMap, SourceStats, UsageDbStatus } from './db'
import { PRICES, type LogReader, type UsageRow } from './model'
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
  /** Antigravity 子代理落盘用量采集器（补齐 `source = 'kettu'` 的子代理消耗并幂等去重）。 */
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
    if (!store || !this.fromComputer || this.stopped || this.unavailable) {
      return this.scanning ?? Promise.resolve(null)
    }
    // A full scan asked for while one runs joins it; a scan of chosen agents follows it.
    if (this.scanning && !agents && !this.scanCancelled) return this.scanning
    this.scanCancelled = false
    const run = (this.scanning ?? Promise.resolve(null))
      .then(async () => {
        // The setting may have been turned off while this scan waited for the one before.
        if (!this.fromComputer || this.stopped) return null
        const scanned = agents ?? this.deps.readers.map((r) => r.agentId)
        const envs = await this.readEnvs(scanned)
        const outcome = await store.scan({
          agents: scanned,
          envs,
          home: this.deps.home,
          platform: this.deps.platform,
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
    const agentIds = new Set<AgentId>([...this.stats.map((s) => s.agentId), ...this.logs.keys()])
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
      .filter((s) => sources[s.agentId] === s.source)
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
      pricesAsOf: PRICES.asOf,
    }
    if (!store || this.unavailable) {
      return empty
    }
    let dbFilter: DbSummaryFilter | undefined
    if (filter && (filter.model !== undefined || filter.project !== undefined)) {
      dbFilter = {}
      if (filter.model !== undefined) dbFilter.model = filter.model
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
    const summary = await store.summary(dayStarts, from, to, sources, clock, dbFilter)
    const projects = mergeProjects(
      summary.projects.map((p) => ({
        ...p,
        project: (p.project !== null && this.deps.worktreeProject?.(p.project)) || p.project,
        scratch: p.project !== null && this.deps.isScratch(p.project),
      })),
    )
    return { ...summary, projects, sources, first, agents }
  }

  private agentsWithUsage(): AgentId[] {
    const scopes = [this.sources('computer'), this.sources('kettu')]
    return sortAgentIds(
      this.stats
        .filter((s) => scopes.some((sources) => sources[s.agentId] === s.source))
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
      byAgent[row.agentId] = (byAgent[row.agentId] ?? 0) + tokens
      sum.total += tokens
      sum.requests += row.requests
      sum.turns += row.turns
      sum.unpricedTokens += row.unpricedTokens
      sum.cacheSaved += row.cacheSaved
      // A priced agent adds up; the cost stays null while every agent it holds is unpriced.
      if (row.cost !== null) sum.cost = (sum.cost ?? 0) + row.cost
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
    known.input += row.input
    known.output += row.output
    known.reasoning += row.reasoning
    known.cacheRead += row.cacheRead
    known.cacheWrite += row.cacheWrite
  }
  return [...merged.values()]
}
