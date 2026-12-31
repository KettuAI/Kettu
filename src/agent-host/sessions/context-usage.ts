// How full the context is, and what it is made of.

import type { ContextBreakdown } from '@shared/agent-host'
import { type ContextEstimates, contextKey } from '@shared/context'
import { antigravityAutoCompactThreshold } from '@shared/settings'
import { type SessionView, harnessOf } from '@shared/thread'
import { parseContextReport } from '../acp/claude-reports'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import type { SessionOptions } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { observeAgyAutoCompactUsage } from '../acp/agy-compact'
import { enrichBreakdownAutoCompact } from './auto-compact-sync'
import { withHiddenSession } from '../agent-manager/hidden-activity'
import { runReport, CONTEXT_REPORT } from '../reports'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionTimings, SessionManagerDeps } from './deps'
import { workDir } from './worktree-records'
import { busyError } from './notices'
import { sameContextBreakdown } from './usage-values'

/** What it needs of the session manager. */
export interface ContextUsageHost {
  readonly live: Map<string, Live>
  readonly contextRuns: Map<string, Promise<ContextBreakdown | null>>
  readonly now: () => number
  readonly timings: SessionTimings
  readonly deps: SessionManagerDeps
  update(live: Live, changes: Partial<SessionView>): void
  refreshRelease(from: Live): void
  recordOf(sessionId: string): SessionRecord
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  maybeStartProactiveAgyAutoCompact(live: Live): boolean
  inFront(sessionId: string): boolean
  stopped(): boolean
}

/** Reads the context of a session and keeps it current. */
export class ContextUsage {
  private readonly contextEstimateRuns = new WeakMap<Live, Promise<ContextEstimates | null>>()

  constructor(private readonly host: ContextUsageHost) {}

  contextEstimates(sessionId: string): Promise<ContextEstimates | null> {
    const live = this.host.live.get(sessionId)
    const connection = live?.connection
    if (!live || !connection?.readContextEstimates || !this.contextCurrent(live)) {
      return Promise.resolve(null)
    }
    const running = this.contextEstimateRuns.get(live)
    if (running) return running
    const { acpSessionId } = live.record
    const read = connection
      .readContextEstimates(acpSessionId, workDir(live.record))
      .then((estimates) =>
        this.contextCurrent(live) &&
        live.connection === connection &&
        live.record.acpSessionId === acpSessionId
          ? estimates
          : null,
      )
      .catch((error: unknown) => {
        throw agentError(error)
      })
      .finally(() => this.contextEstimateRuns.delete(live))
    this.contextEstimateRuns.set(live, read)
    return read
  }

  /**
   * What fills the session's context, from the agent's connection when it reads it, else from the
   * agent's `/context` report. That runs in a fork, deleted afterwards, so the session's own thread
   * and history stay as they were. Null for an agent without either. A session whose turn runs is
   * read when its connection answers directly, and a report waits for the turn to end. A session
   * no turn runs in is read without attaching it: the fork starts from its transcript on disk, and
   * the agent's idle stop ends it again.
   */
  context(sessionId: string, force = false): Promise<ContextBreakdown | null> {
    const running = this.host.contextRuns.get(sessionId)
    if (running) return running
    const live = this.host.live.get(sessionId)
    const report = live?.thread.session.context
    if (
      live &&
      !force &&
      report &&
      (report.breakdown || report.key === contextKey(live.thread.session.usage)) &&
      !report.error &&
      !live.contextDirty &&
      this.host.now() - live.contextReadAt < this.host.timings.contextRefreshMs
    ) {
      return Promise.resolve(report.breakdown)
    }
    if (live) {
      if (live.contextTimer) clearTimeout(live.contextTimer)
      live.contextTimer = null
      live.contextDirty = false
      live.contextOwed = false
      live.contextReadAt = this.host.now()
    }
    const run = this.readContext(sessionId)
      .catch((error: unknown) => {
        if (live && this.contextCurrent(live)) {
          live.contextFailures++
          const previous = live.thread.session.context
          this.host.update(live, {
            context: {
              key: previous?.key ?? '',
              breakdown: previous?.breakdown ?? null,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
        throw error
      })
      .finally(() => {
        if (this.host.contextRuns.get(sessionId) === run) this.host.contextRuns.delete(sessionId)
        if (live && this.contextCurrent(live)) {
          const active = this.contextActive(live)
          const retry = live.contextFailures > 0 && live.contextFailures <= 3
          if (this.contextWanted(live) && (live.contextDirty || active || retry)) {
            const delay = live.contextDirty
              ? this.host.timings.contextDebounceMs
              : this.host.timings.contextRefreshMs * Math.min(8, 2 ** live.contextFailures)
            this.scheduleContext(live, delay)
          }
          this.host.refreshRelease(live)
        }
      })
    this.host.contextRuns.set(sessionId, run)
    return run
  }

  private async readContext(sessionId: string): Promise<ContextBreakdown | null> {
    const live = this.host.live.get(sessionId)
    const record = live?.record ?? this.host.recordOf(sessionId)
    if (!this.host.deps.agents.hasContext(record.agentId) || record.origin === 'subagent')
      return null
    const status = live?.thread.session.status ?? 'closed'
    // A starting session has no query to read yet. A running one can be read when its connection
    // answers directly, as Claude Code's does; a report in a fork waits for the turn to end.
    if (status === 'starting' || live?.silentReplay) throw busyError('starting')
    const revision = live?.contextRevision
    const usageVersionAtStart = live?.usageVersion
    if (live && this.contextCurrent(live)) {
      const previous = live.thread.session.context
      this.host.update(live, {
        context: {
          key: previous?.key ?? '',
          breakdown: previous?.breakdown ?? null,
          loading: true,
          error: previous?.error ?? null,
        },
      })
    }
    const runtime = await this.host.deps.agents.ensureReady(record.agentId)
    if (live && !this.contextCurrent(live)) return null
    const { connection } = runtime
    const running = status === 'running' || status === 'awaiting_permission'
    if (running && !connection.readContext) throw busyError(status)
    let breakdown: ContextBreakdown | null
    if (connection.readContext) {
      let options: SessionOptions | undefined
      try {
        // A query opened to read gets what an attach hands the agent, so that what Kettu adds,
        // its MCP servers above all, counts as the next turn sends it.
        options = await this.host.attachOptions(sessionId, record, runtime, { aside: true })
        breakdown = await withHiddenSession(runtime, () =>
          connection.readContext!(record.acpSessionId, workDir(record), options!),
        )
      } catch (error) {
        throw agentError(error)
      } finally {
        // Release only the ephemeral readContext lease; never disturb the live session's token.
        options?.providerLaunch?.bridgeLease?.release()
        if (!this.host.live.has(sessionId)) this.host.deps.mcp?.detached(sessionId)
      }
    } else {
      const agent = this.host.deps.agents.name(record.agentId)
      if (!runtime.init.capabilities.forkSession) {
        throw new HostError('agent_unavailable', t('session.cannotFork', { agent }))
      }
      const log = (message: string): void => this.host.deps.diagnostics.log('warn', message)
      let messages: string[]
      try {
        messages = await runReport(
          runtime,
          async () =>
            (
              await connection.forkSession(record.acpSessionId, workDir(record), {
                hidden: 'context',
                ...(record.branchLeafId !== undefined ? { branchLeafId: record.branchLeafId } : {}),
              })
            ).sessionId,
          CONTEXT_REPORT,
          log,
        )
      } catch (error) {
        throw agentError(error)
      }
      const now = this.host.now()
      breakdown =
        messages
          .map((text) => parseContextReport(text, now))
          .findLast((report) => report !== null) ?? null
      if (!breakdown) {
        log(`${agent}: /context gave no report Kettu can read`)
        throw new HostError(
          'agent_error',
          t('agent.unreadableReport', { agent, command: CONTEXT_REPORT.command }),
        )
      }
    }
    if (breakdown) {
      this.applyContextUsage(live, breakdown, revision, usageVersionAtStart)
    } else if (live && this.contextCurrent(live)) {
      const { context: previous, usage } = live.thread.session
      const kept = previous?.breakdown ? previous : { key: contextKey(usage), breakdown: null }
      this.host.update(live, { context: { ...kept, loading: false, error: null } })
    }
    return breakdown
  }

  /**
   * Keeps the session's usage in step with a breakdown: some connections report the context only
   * in the breakdown, and a running turn updates it before the agent's next usage event arrives.
   */
  private applyContextUsage(
    live: Live | undefined,
    rawBreakdown: ContextBreakdown,
    revision?: number,
    usageVersionAtStart?: number,
  ): void {
    if (!live || rawBreakdown.size <= 0 || !this.contextCurrent(live)) return
    const breakdown = enrichBreakdownAutoCompact(live, rawBreakdown, this.host.deps.settings())
    live.contextFailures = 0
    if (revision !== undefined && live.contextRevision !== revision) {
      // Remember the pre-step snapshot without advancing contextUsageVersion so later un-flushed reads stay flagged stale.
      live.lastBreakdown = breakdown
      const current = live.thread.session.context
      if (current?.loading) this.host.update(live, { context: { ...current, loading: false } })
      return
    }
    const usage = live.thread.session.usage
    const previousBreakdown = live.lastBreakdown ?? live.thread.session.context?.breakdown ?? null
    const unchangedSnapshot =
      previousBreakdown !== null && sameContextBreakdown(previousBreakdown, breakdown)
    const staleAgainstAgentUsage = unchangedSnapshot && live.usageVersion > live.contextUsageVersion
    if (staleAgainstAgentUsage) {
      const current = live.thread.session.context
      if (current?.loading) this.host.update(live, { context: { ...current, loading: false } })
      return
    }
    live.contextUsageVersion = usageVersionAtStart ?? live.usageVersion
    live.lastBreakdown = breakdown
    const changes: Partial<SessionView> = {
      context: {
        key: contextKey(breakdown),
        breakdown,
        loading: false,
        error: null,
      },
    }
    // Never overwrite a newer agent usage event with an unchanged pre-step disk breakdown.
    const nextAutoCompact =
      breakdown.autoCompactWindow !== undefined
        ? breakdown.autoCompactWindow
        : usage?.autoCompactWindow !== undefined && usage.autoCompactWindow < breakdown.size
          ? usage.autoCompactWindow
          : undefined
    if (
      !usage ||
      usage.pending ||
      usage.used !== breakdown.used ||
      usage.size !== breakdown.size ||
      usage.autoCompactWindow !== nextAutoCompact
    ) {
      changes.usage = {
        used: breakdown.used,
        size: breakdown.size,
        ...(nextAutoCompact !== undefined ? { autoCompactWindow: nextAutoCompact } : {}),
        cost: usage?.cost ?? null,
        tokens: usage?.tokens ?? null,
        ...(usage?.cache ? { cache: usage.cache } : {}),
      }
    }
    this.host.update(live, changes)
    if (harnessOf(live.record.agentId) === 'antigravity' && live.proactiveCompact === null) {
      const thresholdPercent = antigravityAutoCompactThreshold(this.host.deps.settings())
      observeAgyAutoCompactUsage(live.agyAutoCompact, breakdown, thresholdPercent)
      if (thresholdPercent !== null && live.agyAutoCompact.eligibleTurn !== null) {
        this.host.maybeStartProactiveAgyAutoCompact(live)
      }
    }
  }

  /**
   * Coalesces activity reads; a change during a read is followed by another read. Only a session a
   * port shows is read as it changes; any other is read once its turn ends (`owed`), and again
   * when a port shows it.
   */
  refreshContext(live: Live, delay = 0, owed = false): void {
    if (!this.contextCurrent(live) || !live.connection?.readContext) return
    live.contextDirty = true
    if (owed) live.contextOwed = true
    if (!this.contextWanted(live) || this.host.contextRuns.has(live.id)) return
    this.scheduleContext(live, delay)
  }

  private contextWanted(live: Live): boolean {
    return live.contextOwed || this.host.inFront(live.id)
  }

  contextCurrent(live: Live): boolean {
    return (
      !this.host.stopped() &&
      !live.closing &&
      this.host.live.get(live.id) === live &&
      live.record.origin !== 'subagent'
    )
  }

  private contextActive(live: Live): boolean {
    const status = live.thread.session.status
    return status === 'running' || status === 'awaiting_permission'
  }

  private scheduleContext(live: Live, delay: number): void {
    if (!this.contextCurrent(live) || !live.connection?.readContext) return
    const due = this.host.now() + delay
    if (live.contextTimer && live.contextDueAt <= due) return
    if (live.contextTimer) clearTimeout(live.contextTimer)
    live.contextDueAt = due
    live.contextTimer = setTimeout(() => {
      live.contextTimer = null
      if (!this.contextCurrent(live) || !live.connection?.readContext) return
      void this.context(live.id, true).catch((error: unknown) => {
        this.host.deps.diagnostics.log(
          'warn',
          `${live.id}: the context could not be read: ${(error as Error).message}`,
        )
      })
    }, delay)
    live.contextTimer.unref?.()
  }
}
