// Usage in the host: writes Kettu's record, schedules the log scans while Usage on this
// computer is on, picks the source each agent counts from, and answers the page.

import { harnessOf } from '@shared/agents'
import type { Platform } from '@shared/platform'
import {
  sortAgentIds,
  type AgentId,
  type HarnessId,
  type TokenTotals,
  type TurnUsage,
} from '@shared/thread'
import {
  partsTotal,
  projectPlugin,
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
  type AntigravitySessionUsageSnapshot,
  type AntigravitySessionUsageTarget,
  type AntigravitySubagentUsageTarget,
} from './antigravity-subagents'
import type {
  BucketPage,
  BucketQuery,
  DbSummaryFilter,
  SourceMap,
  SourceStats,
  UsageDbStatus,
} from './db'
import { deduplicateReaderLocations, type RealpathFn } from './locations'
import { PRICES, type LogReader, type UsageRow } from './model'
import type { LogChanges, ScanResult } from './protocol'
import type { UsageStore } from './store'
import { UsageLogWatcher } from './watcher'

export interface UsageTimings {
  /** After launch, how long the first scan waits for startup to settle. */
  firstScanMs: number
  intervalMs: number
  /** Debounce window before scanning after a watched log directory changes. */
  watchDebounceMs: number
  /** Debounce window before re-scanning a log-backed agent after a Kettu turn completes. */
  turnSyncDebounceMs: number
  /** Set false in tests or constrained environments to skip OS filesystem watchers. */
  enableWatcher: boolean
}

const TIMINGS: UsageTimings = {
  firstScanMs: 8_000,
  intervalMs: 10 * 60_000,
  watchDebounceMs: 2_000,
  turnSyncDebounceMs: 1_500,
  enableWatcher: true,
}

/** Harnesses that write the same log format and may share a folder. */
const LOG_FORMAT_PEERS: Partial<Record<HarnessId, HarnessId>> = { pi: 'omp', omp: 'pi' }

const unusable = (status: UsageDbStatus) => status === 'unavailable' || status === 'newer'

export interface UsageManagerDeps {
  store: UsageStore | null
  readers: readonly LogReader[]
  /** Added agent ids currently configured in settings, for dynamic per-instance log readers. */
  addedAgents?: readonly AgentId[]
  fromComputer: boolean
  /** Agents whose local log scanning is turned off by the user. */
  disabledLogAgents?: readonly AgentId[]
  /** Extra user-configured local log paths per agent. */
  customLogPaths?: Readonly<Partial<Record<AgentId, readonly string[]>>>
  /** Persisted user-defined display order of agents on this host. */
  agentOrder?: () => readonly AgentId[] | undefined
  platform: Platform
  home: string
  /** Optional realpath override for canonical path deduplication (defaults to fs/promises realpath). */
  realpath?: RealpathFn
  /** The agent's own resolved environment, once it is ready. */
  env(agentId: AgentId): Promise<Record<string, string | undefined>>
  /** Whether a folder is one of Kettu's No project folders. */
  isScratch(path: string): boolean
  /** The project a session's worktree belongs to, so its usage counts there; null for others. */
  worktreeProject?(path: string): string | null
  /** A plugin's name, for what it asked models; one that was removed has a name too. */
  pluginName?(pluginId: string): string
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

/** Each with whether its log folders are to be walked, whatever the watcher noticed. */
type ScannedAgents = Map<AgentId, boolean>

interface DedupeDiff {
  changedLocations: AgentId[]
  unshared: AgentId[]
  sharedChanged: boolean
}

function sameStringList(a: readonly string[] | undefined, b: readonly string[]): boolean {
  return a !== undefined && a.length === b.length && a.every((item, i) => item === b[i])
}

function sameAgentMap(a: ReadonlyMap<AgentId, AgentId>, b: ReadonlyMap<AgentId, AgentId>): boolean {
  if (a.size !== b.size) return false
  for (const [key, value] of a) if (b.get(key) !== value) return false
  return true
}

export class UsageManager {
  private fromComputer: boolean
  private disabledLogAgents: Set<AgentId>
  private customLogPaths: Partial<Record<AgentId, string[]>>
  private readonly timings: UsageTimings
  private readonly now: () => number
  private progress: ScanProgress | null = null
  private activeReaders: LogReader[] = []
  private readonly readerById = new Map<AgentId, LogReader>()
  private readonly logs = new Map<AgentId, LogState>()
  private stats: SourceStats[] = []
  /** The last time they were asked for, and how often rows had changed by then. */
  private statsAsked: { changes: number; answered: Promise<void> } | null = null
  /** The first read of them, without which it is not known what an agent's usage counts from. */
  private statsRead: Promise<void> = Promise.resolve()
  /** The status every window and device has, as text; null when they may not have the same. */
  private sent: string | null = null
  private readonly summaries = new Map<string, Promise<UsageSummary>>()
  private unavailable = false
  private firstTimer: ReturnType<typeof setTimeout> | null = null
  private interval: ReturnType<typeof setInterval> | null = null
  /** The scan that runs or is queued last; it resolves with its error, if it failed. */
  private scanning: Promise<Error | null> | null = null
  /** The scan under way; `cancelled` once the setting was turned off, so none joins it. */
  private runningScan: { agents: ScannedAgents | null; cancelled: boolean } | null = null
  /** The one scan that waits to start, which later asks join; null `agents` stands for all. */
  private waitingScan: { agents: ScannedAgents | null } | null = null
  private stopped = false
  /** The database is closing: what an agent still reports while the host quits is not recorded. */
  private closed = false
  /** The environments the locations are shown with, by agent; the readers see the same ones. */
  private envs: Partial<Record<AgentId, Record<string, string | undefined>>> = {}
  /** Deduplicated instances mapped to the earlier instance of the same harness that scans their folder. */
  private sharedWith = new Map<AgentId, AgentId>()
  /** Last canonical location keys per active reader, used to detect folder moves. */
  private canonicalKeys = new Map<AgentId, string[]>()
  /** Agents whose next scan must ignore saved cursors to re-attribute rows after ownership changes. */
  private readonly pendingFullScan = new Set<AgentId>()
  /** Monotonic guard so an older async deduplication never overwrites a newer one. */
  private dedupeGen = 0
  /** Bounded OS directory watcher that triggers incremental scans on external CLI writes. */
  private watcher: UsageLogWatcher | null = null
  /** Where the agents' logs are, kept while a scan runs, since finding them lists folders. */
  private located: Map<string, string[]> | null = null
  /** Pending agents awaiting debounced log sync after a Kettu turn completed. */
  private readonly pendingTurnSync = new Set<AgentId>()
  private turnSyncTimer: ReturnType<typeof setTimeout> | null = null
  /** Antigravity subagent usage collector (records `source = 'kettu'` rows idempotently). */
  private readonly agySubagents: AntigravitySubagentUsageCollector

  constructor(private readonly deps: UsageManagerDeps) {
    this.fromComputer = deps.fromComputer
    this.disabledLogAgents = new Set(deps.disabledLogAgents ?? [])
    this.customLogPaths = normalizeCustomLogPaths(deps.customLogPaths)
    this.timings = { ...TIMINGS, ...deps.timings }
    this.now = deps.now ?? Date.now
    this.rebuildReaders(deps.addedAgents ?? [])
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

  private rebuildReaders(addedAgents: readonly AgentId[]): {
    added: AgentId[]
    removed: AgentId[]
  } {
    const nextReaders: LogReader[] = []
    const nextById = new Map<AgentId, LogReader>()
    const seen = new Set<AgentId>()
    for (const base of this.deps.readers) {
      if (!seen.has(base.agentId)) {
        seen.add(base.agentId)
        nextReaders.push(base)
        nextById.set(base.agentId, base)
      }
      if (!base.forAgent) continue
      for (const id of addedAgents) {
        if (id === base.agentId || harnessOf(id) !== base.agentId || seen.has(id)) continue
        seen.add(id)
        const reader = this.readerById.get(id) ?? base.forAgent(id)
        nextReaders.push(reader)
        nextById.set(id, reader)
      }
    }

    const added: AgentId[] = []
    const removed: AgentId[] = []
    for (const id of nextById.keys()) {
      if (!this.readerById.has(id)) added.push(id)
    }
    for (const id of this.readerById.keys()) {
      if (!nextById.has(id)) removed.push(id)
    }

    this.activeReaders = nextReaders
    this.readerById.clear()
    for (const [id, reader] of nextById) this.readerById.set(id, reader)

    for (const id of added) {
      this.logs.set(id, { found: null, syncedAt: null, error: null })
    }
    for (const id of removed) {
      this.logs.delete(id)
      delete this.envs[id]
      this.sharedWith.delete(id)
      this.canonicalKeys.delete(id)
      this.pendingFullScan.delete(id)
    }
    return { added, removed }
  }

  /** Reads the stored figures, then scans once startup has settled and every interval after. */
  start(): void {
    const { store } = this.deps
    if (!store) {
      this.unavailable = true
      return
    }
    this.statsRead = store.ready.then((status) => {
      this.unavailable = unusable(status)
      return this.refreshStats()
    })
    void this.readEnvs(this.activeReaders.map((r) => r.agentId)).then(() => this.publish())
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
    this.closed = true
    await this.deps.store?.close()
  }

  /** Releases SQLite page cache if the usage worker is currently running (never wakes an idle one). */
  async shrinkMemory(): Promise<void> {
    if (this.stopped || this.closed) return
    await this.deps.store?.shrinkMemory()
  }

  stop(): void {
    this.stopped = true
    this.agySubagents.stop()
    this.closeWatcher()
    this.clearTurnSync()
    if (this.firstTimer) clearTimeout(this.firstTimer)
    if (this.interval) clearInterval(this.interval)
    this.firstTimer = null
    this.interval = null
    if (this.scanning) {
      if (this.runningScan) this.runningScan.cancelled = true
      void this.deps.store?.cancel().catch(() => {})
    }
  }

  private closeWatcher(): void {
    if (!this.watcher) return
    this.watcher.close()
    this.watcher = null
  }

  private clearTurnSync(): void {
    if (this.turnSyncTimer) {
      clearTimeout(this.turnSyncTimer)
      this.turnSyncTimer = null
    }
    this.pendingTurnSync.clear()
  }

  private syncWatchers(): void {
    if (
      !this.fromComputer ||
      this.stopped ||
      this.unavailable ||
      !this.deps.store ||
      !this.timings.enableWatcher
    ) {
      this.closeWatcher()
      return
    }
    const targets = new Map<AgentId, readonly string[]>()
    for (const reader of this.activeReaders) {
      const id = reader.agentId
      if (this.disabledLogAgents.has(id) || this.sharedWith.has(id)) continue
      if (!(id in this.envs) && id.includes('~')) continue
      const locations = this.locationsOf(reader, this.excludePathsFor(id))
      if (locations.length > 0) targets.set(id, locations)
    }
    if (targets.size === 0) {
      this.closeWatcher()
      return
    }
    if (!this.watcher) {
      this.watcher = new UsageLogWatcher({
        home: this.deps.home,
        platform: this.deps.platform,
        debounceMs: this.timings.watchDebounceMs,
        onAgentsChanged: (agentIds) => {
          if (!this.fromComputer || this.stopped) return
          void this.syncAgents(agentIds, () => false)
        },
      })
    }
    this.watcher.update(targets)
  }

  private locationsOf(reader: LogReader, excluded?: readonly string[]): string[] {
    const id = reader.agentId
    const key = excluded ? `${id} exclusive` : id
    const known = this.located?.get(key)
    if (known) return known
    const locations = reader.locations(
      this.envs[id] ?? {},
      this.deps.home,
      this.deps.platform,
      this.customLogPaths[id],
      excluded,
    )
    this.located?.set(key, locations)
    return locations
  }

  private excludePathsFor(agentId: AgentId): string[] | undefined {
    // Only default harness instances run sibling auto-discovery; exclude locations explicitly
    // configured on added instances of the same harness so multi-account attribution stays intact.
    if (agentId.includes('~')) return undefined
    const excluded: string[] = []
    for (const reader of this.activeReaders) {
      if (reader.agentId === agentId || harnessOf(reader.agentId) !== agentId) continue
      if (!(reader.agentId in this.envs)) continue
      excluded.push(...this.locationsOf(reader))
    }
    return excluded.length > 0 ? excluded : undefined
  }

  /**
   * The folders of the harness that reads the same log format, so a folder both read is split by
   * file owner. Instances with log scanning off count too: their files are not the other's.
   */
  private peerPathsFor(agentId: AgentId): string[] {
    const peer = LOG_FORMAT_PEERS[harnessOf(agentId)]
    if (!peer) return []
    return this.activeReaders
      .filter((reader) => harnessOf(reader.agentId) === peer)
      .flatMap((reader) => this.locationsOf(reader))
  }

  /** The agents that read the same log format as these, whose files may change owner with them. */
  private peersOf(agentIds: Iterable<AgentId>): AgentId[] {
    const peers = new Set([...agentIds].map((id) => LOG_FORMAT_PEERS[harnessOf(id)]))
    return this.activeReaders
      .map((reader) => reader.agentId)
      .filter((id) => peers.has(harnessOf(id)))
  }

  private scheduleTurnSync(agentIds: readonly AgentId[]): void {
    if (!this.fromComputer || this.stopped || !this.deps.store) return
    let added = false
    for (const id of agentIds) {
      let target: AgentId | null = null
      if (this.readerById.has(id)) {
        target = this.sharedWith.get(id) ?? id
      } else {
        const base = harnessOf(id)
        if (this.readerById.has(base)) target = this.sharedWith.get(base) ?? base
      }
      if (!target || this.disabledLogAgents.has(target)) continue
      this.pendingTurnSync.add(target)
      added = true
    }
    if (!added) return
    if (this.turnSyncTimer) clearTimeout(this.turnSyncTimer)
    this.turnSyncTimer = setTimeout(() => {
      this.turnSyncTimer = null
      if (!this.fromComputer || this.stopped || this.pendingTurnSync.size === 0) return
      const batch = [...this.pendingTurnSync]
      this.pendingTurnSync.clear()
      // A turn may have gone into a log the watcher does not follow.
      void this.syncAgents(batch, (id) => !this.watcher?.follows(id))
    }, this.timings.turnSyncDebounceMs)
    this.turnSyncTimer.unref?.()
  }

  /** The setting changed: turning it on starts the first import, off stops a scan. */
  setFromComputer(on: boolean): void {
    if (on === this.fromComputer) return
    this.fromComputer = on
    if (on) {
      this.syncWatchers()
      void this.scan()
    } else {
      this.closeWatcher()
      this.clearTurnSync()
      if (this.runningScan) this.runningScan.cancelled = true
      void this.deps.store?.cancel().catch(() => {})
    }
    this.publish()
    this.deps.changed()
  }

  /** Updates per-agent log scanning opt-outs and custom scan paths. */
  async setLogOptions(
    disabledLogAgents: readonly AgentId[] = [],
    customLogPaths: Readonly<Partial<Record<AgentId, readonly string[]>>> = {},
  ): Promise<void> {
    const nextDisabled = new Set(disabledLogAgents)
    const nextCustom = normalizeCustomLogPaths(customLogPaths)
    const prevDisabled = this.disabledLogAgents
    const prevCustom = this.customLogPaths
    const disabledChanged =
      prevDisabled.size !== nextDisabled.size ||
      [...prevDisabled].some((id) => !nextDisabled.has(id))
    const customChanged = JSON.stringify(prevCustom) !== JSON.stringify(nextCustom)
    if (!disabledChanged && !customChanged) return

    const toScan = new Set<AgentId>()
    const moved: AgentId[] = []
    const reenabled: AgentId[] = []
    for (const reader of this.activeReaders) {
      const id = reader.agentId
      const wasDisabled = prevDisabled.has(id)
      const isDisabled = nextDisabled.has(id)
      const pathsChanged =
        JSON.stringify(prevCustom[id] ?? []) !== JSON.stringify(nextCustom[id] ?? [])
      if (!isDisabled && (wasDisabled || pathsChanged)) toScan.add(id)
      if (pathsChanged) moved.push(id)
      if (!isDisabled && wasDisabled) reenabled.push(id)
    }

    this.disabledLogAgents = nextDisabled
    this.customLogPaths = nextCustom
    const diff = await this.recomputeDeduplication()
    for (const id of reenabled) {
      const harness = harnessOf(id)
      if (
        !this.sharedWith.has(id) &&
        this.activeReaders.some((r) => r.agentId !== id && harnessOf(r.agentId) === harness)
      ) {
        this.pendingFullScan.add(id)
      }
    }
    for (const id of [...diff.changedLocations, ...diff.unshared]) {
      if (!nextDisabled.has(id)) toScan.add(id)
    }
    for (const id of this.peersOf([...moved, ...diff.changedLocations])) toScan.add(id)
    this.publish()
    this.deps.changed()
    const scannable = [...toScan].filter(
      (id) =>
        this.readerById.has(id) && !this.sharedWith.has(id) && !this.disabledLogAgents.has(id),
    )
    if (this.fromComputer && scannable.length > 0) await this.scan(scannable)
  }

  /** Adds Kettu's rows for a turn; a failure is logged and the turn goes on. */
  record(rows: UsageRow[]): void {
    if (rows.length === 0 || !this.deps.store || this.closed) return
    this.deps.store
      .write(rows)
      .catch((error: unknown) =>
        this.deps.log('warn', `Could not record a turn's usage: ${(error as Error).message}`),
      )
    if (this.fromComputer && !this.stopped) {
      this.scheduleTurnSync([...new Set(rows.map((row) => row.agentId))])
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

  /**
   * Returns aggregated Kettu-recorded usage for an Antigravity subagent stored under
   * `ob-sub:<agentId>:<acpSessionId>:` keys.
   */
  async subagentTurnUsage(agentId: AgentId, acpSessionId: string): Promise<TurnUsage | null> {
    const { store } = this.deps
    if (!store || this.unavailable || !acpSessionId.trim()) return null
    try {
      return await store.subagentTurnUsage(agentId, acpSessionId)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not read subagent usage for ${agentId}/${acpSessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * Reads an Antigravity session's current on-disk cumulative tokens and API-estimated cost
   * without writing to `usage.db` (used for live `waitingBackground` parents and subagent fallback).
   */
  async readAntigravitySessionSnapshot(
    target: AntigravitySessionUsageTarget,
  ): Promise<AntigravitySessionUsageSnapshot | null> {
    if (this.stopped) return null
    try {
      return await this.agySubagents.readSessionSnapshot(target)
    } catch (error) {
      this.deps.log(
        'warn',
        `Could not read Antigravity session snapshot for ${target.acpSessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /** Reads what is new in the logs; one scan at a time, and nothing while the setting is off. */
  async sync(): Promise<void> {
    const error = await this.scan()
    if (error) throw error
  }

  /**
   * Reads what is new in these agents' logs, after any scan that runs; a failure is logged. Where
   * `walks` is false, an agent's folders are walked only when the watcher cannot say what changed.
   */
  async syncAgents(
    agentIds: AgentId[],
    walks: (agentId: AgentId) => boolean = () => true,
  ): Promise<void> {
    const agents = new Set<AgentId>()
    for (const id of agentIds) {
      let target: AgentId | null = null
      if (this.readerById.has(id)) {
        target = this.sharedWith.get(id) ?? id
      } else {
        const base = harnessOf(id)
        if (this.readerById.has(base)) target = this.sharedWith.get(base) ?? base
      }
      if (target) agents.add(target)
    }
    if (agents.size > 0) await this.scan([...agents], walks)
  }

  /** Updates dynamic per-instance readers when added agents or config folders change. */
  async syncAddedAgents(
    addedAgents: readonly AgentId[],
    refreshAgentIds: readonly AgentId[] = [],
  ): Promise<void> {
    const { added, removed } = this.rebuildReaders(addedAgents)
    const toRead = new Set<AgentId>(added)
    for (const id of refreshAgentIds) {
      if (this.readerById.has(id)) toRead.add(id)
    }
    if (toRead.size > 0 || removed.length > 0) {
      const affectedHarnesses = new Set<HarnessId>([
        ...[...toRead, ...removed].map((id) => harnessOf(id)),
      ])
      for (const reader of this.activeReaders) {
        if (affectedHarnesses.has(harnessOf(reader.agentId))) toRead.add(reader.agentId)
      }
    }
    const diff =
      toRead.size > 0 ? await this.readEnvs([...toRead]) : await this.recomputeDeduplication()
    this.publish()
    if (added.length > 0 || removed.length > 0 || diff.sharedChanged) {
      this.deps.changed()
    }
    const toScan = new Set<AgentId>()
    const changed = [...added, ...refreshAgentIds, ...diff.changedLocations, ...diff.unshared]
    for (const id of [...changed, ...this.peersOf([...changed, ...removed])]) {
      if (this.readerById.has(id) && !this.sharedWith.has(id) && !this.disabledLogAgents.has(id)) {
        toScan.add(id)
      }
    }
    if (this.fromComputer && toScan.size > 0) await this.scan([...toScan])
  }

  /** Re-reads cached reader environments (e.g. after shell env recovery) and publishes status. */
  async refreshEnvs(agentIds?: AgentId[]): Promise<void> {
    const targets = (agentIds ?? this.activeReaders.map((r) => r.agentId)).filter((id) =>
      this.readerById.has(id),
    )
    if (targets.length === 0) return
    const diff = await this.readEnvs(targets)
    this.publish()
    if (diff.sharedChanged) this.deps.changed()
    const scannable = new Set<AgentId>()
    const peers = this.peersOf(diff.changedLocations)
    for (const id of [...targets, ...diff.changedLocations, ...diff.unshared, ...peers]) {
      if (this.readerById.has(id) && !this.sharedWith.has(id) && !this.disabledLogAgents.has(id)) {
        scannable.add(id)
      }
    }
    if (this.fromComputer && scannable.size > 0) void this.scan([...scannable])
  }

  /** A failure is logged, and the promise resolves with it for the callers that report it. */
  private scan(
    agents?: AgentId[],
    walks: (agentId: AgentId) => boolean = () => true,
  ): Promise<Error | null> {
    const { store } = this.deps
    if (!store || !this.fromComputer || this.stopped || this.unavailable) {
      return this.scanning ?? Promise.resolve(null)
    }
    // A full scan asked for while one runs joins it; behind any other scan it has to follow.
    const running = this.runningScan
    if (!agents && running && !running.agents && !running.cancelled && this.scanning) {
      return this.scanning
    }
    // Whatever is asked for while a scan still waits joins that one, widening it as needed, so a
    // burst of log writes during a long import queues one scan instead of one per quiet moment.
    if (this.waitingScan && this.scanning) {
      const waiting = this.waitingScan.agents
      if (!agents) this.waitingScan.agents = null
      else for (const id of agents) waiting?.set(id, walks(id) || (waiting.get(id) ?? false))
      return this.scanning
    }
    const request: { agents: ScannedAgents | null } = {
      agents: agents ? new Map(agents.map((id) => [id, walks(id)])) : null,
    }
    this.waitingScan = request
    const run = (this.scanning ?? Promise.resolve(null))
      .then(async () => {
        this.waitingScan = null
        const wanted = request.agents
        this.runningScan = { agents: wanted, cancelled: false }
        // The setting may have been turned off while this scan waited for the one before.
        if (!this.fromComputer || this.stopped) return null
        const requested = wanted
          ? [...wanted.keys()].filter((id) => this.readerById.has(id))
          : this.activeReaders.map((r) => r.agentId)
        if (requested.length === 0) return null
        const diff = await this.readEnvs(requested)
        if (!this.fromComputer || this.stopped) return null
        if (diff.sharedChanged) this.deps.changed()
        const scanned = requested.filter(
          (id) =>
            this.readerById.has(id) && !this.sharedWith.has(id) && !this.disabledLogAgents.has(id),
        )
        if (scanned.length === 0) {
          this.publish()
          return null
        }
        const envs: Partial<Record<AgentId, Record<string, string | undefined>>> = {}
        const extraPaths: Partial<Record<AgentId, readonly string[]>> = {}
        const excludePaths: Partial<Record<AgentId, readonly string[]>> = {}
        const peerPaths: Partial<Record<AgentId, readonly string[]>> = {}
        const changed: Partial<Record<AgentId, LogChanges>> = {}
        for (const id of scanned) {
          envs[id] = this.envs[id] ?? {}
          const custom = this.customLogPaths[id]
          if (custom && custom.length > 0) extraPaths[id] = custom
          const excluded = this.excludePathsFor(id)
          if (excluded && excluded.length > 0) excludePaths[id] = excluded
          const peers = this.peerPathsFor(id)
          if (peers.length > 0) peerPaths[id] = peers
          // Asked also for a walk, which covers what was noticed until now.
          const noticed = this.watcher?.take(id)
          const walk = (wanted?.get(id) ?? true) || this.pendingFullScan.has(id)
          if (noticed && !walk) changed[id] = noticed
        }
        const sharesFormat = scanned.some((id) => LOG_FORMAT_PEERS[harnessOf(id)])
        const ignoreCursors = scanned.filter((id) => this.pendingFullScan.has(id))
        const scanDedupeGen = this.dedupeGen
        const outcome = await store.scan({
          agents: scanned,
          envs,
          extraPaths,
          ...(Object.keys(excludePaths).length > 0 ? { excludePaths } : {}),
          ...(Object.keys(peerPaths).length > 0 ? { peerPaths } : {}),
          ...(sharesFormat
            ? { peerFolders: { pi: this.peerPathsFor('omp'), omp: this.peerPathsFor('pi') } }
            : {}),
          ...(ignoreCursors.length > 0 ? { ignoreCursors } : {}),
          ...(Object.keys(changed).length > 0 ? { changed } : {}),
          home: this.deps.home,
          platform: this.deps.platform,
        })
        if (!outcome.cancelled && this.dedupeGen === scanDedupeGen) {
          for (const result of outcome.results) {
            if (result.error === null) this.pendingFullScan.delete(result.agentId)
          }
        }
        this.applyResults(outcome.results)
        this.syncWatchers()
        await this.refreshStats()
        return null
      })
      .catch((error: unknown) => {
        this.deps.log('warn', `The usage scan failed: ${(error as Error).message}`)
        this.publish()
        return error as Error
      })
    const tracked: Promise<Error | null> = run.finally(() => {
      // The scan that waits, if any, starts only after this.
      this.runningScan = null
      this.located = null
      if (this.scanning === tracked) this.scanning = null
    })
    this.scanning = tracked
    return tracked
  }

  private async readEnvs(agents: AgentId[]): Promise<DedupeDiff> {
    // Include unread siblings of the same harness, and of one sharing its log format, so
    // deduplication compares resolved folders.
    const toFetch = new Set<AgentId>()
    const harnesses = new Set<HarnessId>()
    for (const id of agents) {
      if (!this.readerById.has(id)) continue
      toFetch.add(id)
      harnesses.add(harnessOf(id))
      const peer = LOG_FORMAT_PEERS[harnessOf(id)]
      if (peer) harnesses.add(peer)
    }
    for (const reader of this.activeReaders) {
      if (harnesses.has(harnessOf(reader.agentId)) && !(reader.agentId in this.envs)) {
        toFetch.add(reader.agentId)
      }
    }
    const read = await Promise.all(
      [...toFetch].map(async (id) => [id, await this.deps.env(id)] as const),
    )
    for (const [id, env] of read) {
      if (this.readerById.has(id)) this.envs[id] = env
    }
    return this.recomputeDeduplication()
  }

  private async recomputeDeduplication(): Promise<DedupeDiff> {
    const gen = ++this.dedupeGen
    this.located = this.runningScan ? new Map() : null
    // Exclude disabled instances so they never claim a shared folder and block enabled siblings.
    const entries = this.activeReaders
      .filter((reader) => !this.disabledLogAgents.has(reader.agentId))
      .map((reader) => ({
        agentId: reader.agentId,
        locations: this.locationsOf(reader, this.excludePathsFor(reader.agentId)),
      }))
    const result = await deduplicateReaderLocations(
      entries,
      this.deps.home,
      this.deps.platform,
      this.deps.realpath,
    )
    if (gen !== this.dedupeGen) {
      return { changedLocations: [], unshared: [], sharedChanged: false }
    }

    const changedLocations: AgentId[] = []
    const unshared: AgentId[] = []
    const resetLogs = new Set<AgentId>(result.sharedWith.keys())
    for (const reader of this.activeReaders) {
      const id = reader.agentId
      const prevKeys = this.canonicalKeys.get(id)
      const nextKeys = result.canonicalKeys.get(id)
      const wasShared = this.sharedWith.has(id)
      const isShared = result.sharedWith.has(id)
      if (nextKeys === undefined) {
        this.pendingFullScan.delete(id)
        if (wasShared || prevKeys !== undefined) resetLogs.add(id)
        continue
      }
      if (wasShared && !isShared) {
        unshared.push(id)
        this.pendingFullScan.add(id)
      } else if (!wasShared && isShared) {
        const owner = result.sharedWith.get(id)
        if (
          owner &&
          (prevKeys !== undefined || this.stats.some((s) => s.agentId === id && s.source === 'log'))
        ) {
          this.pendingFullScan.add(owner)
        }
      } else if (!isShared && prevKeys !== undefined && !sameStringList(prevKeys, nextKeys)) {
        changedLocations.push(id)
      }
    }
    const sharedChanged = !sameAgentMap(this.sharedWith, result.sharedWith)
    this.sharedWith = result.sharedWith
    this.canonicalKeys = result.canonicalKeys

    for (const id of [...resetLogs, ...changedLocations, ...unshared]) {
      if (this.logs.has(id)) this.logs.set(id, { found: null, syncedAt: null, error: null })
    }
    this.syncWatchers()
    return { changedLocations, unshared, sharedChanged }
  }

  private applyResults(results: ScanResult[]): void {
    const at = this.now()
    for (const result of results) {
      if (
        !this.logs.has(result.agentId) ||
        this.sharedWith.has(result.agentId) ||
        this.disabledLogAgents.has(result.agentId)
      ) {
        continue
      }
      this.logs.set(result.agentId, { found: result.found, syncedAt: at, error: result.error })
    }
  }

  /** Forgets an agent's imported history and reads its logs again. */
  async reimport(agentId: AgentId): Promise<void> {
    const { store } = this.deps
    const reader = this.readerById.get(agentId)
    if (!store || !reader || this.sharedWith.has(agentId) || this.disabledLogAgents.has(agentId))
      return
    // Harnesses without per-instance readers (e.g. antigravity) scan added instances in the base
    // reader, so reimporting the base reader also clears its added instances' logs.
    const includeAdded = !agentId.includes('~') && !reader.forAgent
    await store.removeLogs(agentId, includeAdded)
    if (!this.logs.has(agentId)) return
    this.logs.set(agentId, { found: null, syncedAt: null, error: null })
    await this.refreshStats(true)
    this.deps.changed()
    const error = await this.scan([agentId])
    if (error) throw error
  }

  async clearRecord(): Promise<void> {
    this.agySubagents.clear()
    await this.deps.store?.clearRecord()
    await this.refreshStats(true)
    this.deps.changed()
  }

  /** The store restarted its worker, or stopped trying; the page reads again either way. */
  storeStatus(status: UsageDbStatus): void {
    this.unavailable = unusable(status)
    void this.refreshStats(true).then(() => this.deps.changed())
  }

  /** The store wrote rows; the page reads again, once the first days and counts are current. */
  rowsChanged(): void {
    void this.refreshStats().then(() => this.deps.changed())
  }

  progressed(progress: ScanProgress | null): void {
    this.progress = progress
    // The end of a scan is told together with what it found.
    if (progress === null && this.runningScan) return
    this.publish()
  }

  /** Asks for the first days and counts again when rows changed since, or when told to. */
  private async refreshStats(always = false): Promise<void> {
    const { store } = this.deps
    if (!store) return
    if (always || this.statsAsked?.changes !== store.changes) {
      const answered = store.stats().then(
        (stats) => {
          this.stats = stats
        },
        () => {
          // The database is not open; the status says so.
          if (this.statsAsked === asked) this.statsAsked = null
        },
      )
      const asked = { changes: store.changes, answered }
      this.statsAsked = asked
    }
    await this.statsAsked?.answered
    this.publish()
  }

  private publish(): void {
    if (this.stopped) return
    const status = this.currentStatus()
    const text = JSON.stringify(status)
    if (text === this.sent) return
    this.sent = text
    this.deps.status(status)
  }

  /** The source each agent counts from in a scope. */
  sources(scope: UsageScope): SourceMap {
    const map: SourceMap = {}
    // Every agent with usage, removed and added ones too, and those whose logs are read.
    const agentIds = new Set<AgentId>([
      ...this.stats.map((s) => s.agentId),
      ...[...this.logs.keys()].filter((id) => !this.sharedWith.has(id)),
    ])
    for (const agentId of agentIds) {
      map[agentId] = scope === 'computer' && this.countsLogs(agentId) ? 'log' : 'kettu'
    }
    return map
  }

  private countsLogs(agentId: AgentId): boolean {
    if (!this.fromComputer) return false
    if (this.disabledLogAgents.has(agentId)) return false
    // Deduplicated instances follow their folder owner so Kettu turns are not double-counted.
    const owner = this.sharedWith.get(agentId)
    if (owner) return this.countsLogs(owner)

    const state = this.logs.get(agentId)
    if (state) {
      // A folder that holds no usage (another layout, or a version that logs zeros) must not
      // hide the turns Kettu recorded itself, so the logs count only once they gave a row.
      // Before this run's first scan, or after a scan failure, logs imported earlier still count.
      return state.found !== false && this.hasLogRows(agentId)
    }
    const base = harnessOf(agentId)
    if (base === agentId) return false
    if (this.disabledLogAgents.has(base)) return false
    const baseReader = this.readerById.get(base)
    if (!baseReader) return false
    // Removed dynamic instances keep counting previously imported logs regardless of default logs.
    if (baseReader.forAgent) return this.hasLogRows(agentId)
    // Shared-reader added accounts (e.g. antigravity~*) count from logs while the base reader is active.
    const baseState = this.logs.get(base)
    if (!baseState || baseState.found === false) return false
    return this.hasLogRows(agentId)
  }

  private hasLogRows(agentId: AgentId): boolean {
    const harness = harnessOf(agentId)
    const reader = this.readerById.get(agentId) ?? this.readerById.get(harness)
    // A reader shared by a harness's accounts files each row under the account it belongs to, so
    // any account's rows show the logs are read, and a turn Kettu ran under another account
    // already has its row there.
    const shared = reader !== undefined && !reader.forAgent
    return this.stats.some(
      (s) =>
        s.source === 'log' &&
        s.rows > 0 &&
        (s.agentId === agentId || (shared && harnessOf(s.agentId) === harness)),
    )
  }

  /** Whoever asks for the same while it is worked out shares the answer. */
  async summary(
    dayStarts: number[],
    from: number,
    to: number,
    scope: UsageScope,
    clock?: ClockRequest,
    filter?: UsageSummaryFilter,
  ): Promise<UsageSummary> {
    await this.statsRead
    const sources = this.sources(scope)
    const first = this.stats
      .filter((s) => sources[s.agentId] === s.source)
      .reduce<number | null>((min, s) => (min === null || s.first < min ? s.first : min), null)
    const agents = this.agentsWithUsage()
    const { changes } = this.deps.store ?? {}
    const asked = { dayStarts, from, to, clock, filter, sources, first, agents, changes }
    const key = JSON.stringify(asked)
    const running = this.summaries.get(key)
    if (running) return running
    const answer = this.summarize(dayStarts, from, to, clock, filter, { sources, first, agents })
    this.summaries.set(key, answer)
    const done = (): boolean => this.summaries.delete(key)
    answer.then(done, done)
    return answer
  }

  private async summarize(
    dayStarts: number[],
    from: number,
    to: number,
    clock: ClockRequest | undefined,
    filter: UsageSummaryFilter | undefined,
    { sources, first, agents }: Pick<UsageSummary, 'sources' | 'first' | 'agents'>,
  ): Promise<UsageSummary> {
    const { store } = this.deps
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
      summary.projects.map((p) => {
        const plugin = projectPlugin(p.project)
        if (plugin !== null) {
          return { ...p, scratch: false, plugin: this.deps.pluginName?.(plugin) ?? plugin }
        }
        return {
          ...p,
          project: (p.project !== null && this.deps.worktreeProject?.(p.project)) || p.project,
          scratch: p.project !== null && this.deps.isScratch(p.project),
        }
      }),
    )
    return { ...summary, projects, sources, first, agents }
  }

  /**
   * The folders use is stored under, each with the project it counts for: null for a folder of a
   * session without one, and the project itself for a session's worktree.
   */
  async storedFolders(): Promise<{ folder: string; project: string | null }[]> {
    const { store } = this.deps
    if (!store || this.unavailable) return []
    return (await store.projects()).map((folder) => ({ folder, project: this.projectOf(folder) }))
  }

  projectOf(folder: string): string | null {
    if (folder === '' || projectPlugin(folder) !== null || this.deps.isScratch(folder)) return null
    return this.deps.worktreeProject?.(folder) || folder
  }

  /** The stored quarter hours of a range, both sources of an agent as they are. */
  async buckets(query: BucketQuery): Promise<BucketPage> {
    const { store } = this.deps
    return !store || this.unavailable ? { rows: [], next: null } : store.buckets(query)
  }

  private agentsWithUsage(): AgentId[] {
    const scopes = [this.sources('computer'), this.sources('kettu')]
    return sortAgentIds(
      this.stats
        .filter((s) => scopes.some((sources) => sources[s.agentId] === s.source))
        .map((s) => s.agentId),
      this.deps.agentOrder?.(),
    )
  }

  async total(from: number, to: number): Promise<UsageTotal> {
    await this.statsRead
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
      const unknown = (sum.unknownRequests ?? 0) + (row.unknownRequests ?? 0)
      if (unknown > 0) sum.unknownRequests = unknown
      sum.turns += row.turns
      sum.unpricedTokens += row.unpricedTokens
      sum.cacheSaved += row.cacheSaved
      // A priced agent adds up; the cost stays null while every agent it holds is unpriced.
      if (row.cost !== null) sum.cost = (sum.cost ?? 0) + row.cost
    }
    return sum
  }

  /** For one that asks. If it is not what was sent last, not all have the same any more. */
  status(): UsageStatus {
    const status = this.currentStatus()
    if (JSON.stringify(status) !== this.sent) this.sent = null
    return status
  }

  private currentStatus(): UsageStatus {
    const record = this.stats.filter((s) => s.source === 'kettu')
    const logs: UsageLogStatus[] = this.activeReaders.map((reader) => {
      const sharedWith = this.sharedWith.get(reader.agentId)
      const disabled = this.disabledLogAgents.has(reader.agentId)
      const state = sharedWith ? undefined : this.logs.get(reader.agentId)
      const stats = sharedWith
        ? undefined
        : this.stats.find((s) => s.agentId === reader.agentId && s.source === 'log')
      const hasEnv = reader.agentId in this.envs
      const locations =
        !hasEnv && reader.agentId.includes('~')
          ? []
          : this.locationsOf(reader, this.excludePathsFor(reader.agentId))
      return {
        agentId: reader.agentId,
        locations,
        found: state?.found ?? null,
        rows: stats?.rows ?? 0,
        first: stats?.first ?? null,
        last: stats?.last ?? null,
        syncedAt: state?.syncedAt ?? null,
        error: state?.error ?? null,
        ...(sharedWith ? { sharedWith } : {}),
        ...(disabled ? { disabled: true } : {}),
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

function normalizeCustomLogPaths(
  raw: Readonly<Partial<Record<AgentId, readonly string[]>>> | undefined,
): Partial<Record<AgentId, string[]>> {
  const out: Partial<Record<AgentId, string[]>> = {}
  if (!raw) return out
  for (const [id, paths] of Object.entries(raw)) {
    if (!Array.isArray(paths)) continue
    const cleaned = [...new Set(paths.map((item) => item.trim()).filter(Boolean))]
    if (cleaned.length > 0) out[id as AgentId] = cleaned
  }
  return out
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
    const unknown = (known.unknownRequests ?? 0) + (row.unknownRequests ?? 0)
    if (unknown > 0) known.unknownRequests = unknown
    known.turns += row.turns
    known.cost =
      known.cost === null && row.cost === null ? null : (known.cost ?? 0) + (row.cost ?? 0)
    known.unpricedTokens += row.unpricedTokens
    known.cacheSaved += row.cacheSaved
    known.input += row.input
    known.output += row.output
    known.reasoning += row.reasoning
    known.cacheRead += row.cacheRead
    known.cacheWrite += row.cacheWrite
  }
  return [...merged.values()]
}
