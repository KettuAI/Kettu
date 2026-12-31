// What runs in a session and what it has used.

import type { StillRunning, RunningWork, SessionUsageItem } from '@shared/agent-host'
import type { BackgroundWork } from '@shared/host-control'
import { type SessionUsage, type SessionUsageCost, harnessOf } from '@shared/thread'
import { t } from '../i18n'
import { logText } from '../localized-error'
import type { SessionRecord } from '../storage'
import type { ThreadHead, PositionedEntry } from '../threads/model'
import {
  hasReportedSessionCost,
  estimateSessionCostFromTurns,
  type TurnCostSample,
  resolveSessionUsageCost,
  hasValidSessionCost,
  hasKnownSessionTokens,
} from '@shared/turn-usage'
import { repriceTurnUsage } from '../usage/record'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { sameStillRunning } from './summary-diff'
import { computeStillRunning } from './agent-tasks'
import { computeBackgroundWork, computeRunningWork } from './running-work'
import type { StoredReads } from './stored-reads'

/** What it needs of the session manager. */
export interface UsagePanelHost {
  readonly now: () => number
  readonly live: Map<string, Live>
  readonly records: Map<string, SessionRecord>
  readonly deps: SessionManagerDeps
  readonly storedReads: StoredReads
  rootOf(live: Live): Live | null
  blockingWaitingCount(live: Live): number
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  touch(sessionId: string): void
  effectiveRecordTitle(
    record: Pick<SessionRecord, 'origin' | 'task' | 'title' | 'routine'>,
    rawTitle?: string | null,
  ): string | null
  waitingCountOf(live: Live, now?: number): number
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
}

/** Lists the running work and the usage of a session. */
export class UsagePanel {
  constructor(private readonly host: UsagePanelHost) {}

  /**
   * Whether a live native subagent is actively running or awaiting user approval. Once its root
   * session reported an explicit background task list with no running work, stale running flags
   * are ignored unless the subagent still holds a blocking permission request.
   */
  subagentActivity(
    child: Live,
    root: Live | null = this.host.rootOf(child),
  ): 'waiting' | 'running' | null {
    const childStatus = child.thread.session.status
    if (
      child.permissions.size > 0 ||
      childStatus === 'awaiting_permission' ||
      this.host.blockingWaitingCount(child) > 0
    ) {
      return 'waiting'
    }
    if (root && root.id !== child.id && root.backgroundListed && !root.background) {
      return null
    }
    if (
      child.childRunning ||
      child.background ||
      childStatus === 'running' ||
      childStatus === 'starting'
    ) {
      return 'running'
    }
    return null
  }

  /**
   * What a top-level session currently runs in the background (both between turns and while a turn
   * is active), by its agent's reports, for the composer live dock and idle sidebar rows; null
   * when the session is inactive or nothing runs in the background.
   */
  stillRunning(live: Live): StillRunning | null {
    return computeStillRunning({
      origin: live.record.origin,
      session: live.thread.session,
      workingSubagents: this.host.workingSubagents(live).length,
      scheduledCount: live.scheduled,
      backgroundRunning: live.background,
      notifiedByWait: live.turn?.notifiedByWait === true,
      reportsBack: live.connection?.reportsBack === true,
      now: this.host.now(),
    })
  }

  /** Sends the session's summary again once its running background work changed. */
  showStillRunning(live: Live): void {
    if (!sameStillRunning(this.stillRunning(live), live.stillShown)) this.host.touch(live.id)
  }

  /** What the session runs beside a turn, as `holdReason` counts it; null when nothing. */
  backgroundWork(live: Live): BackgroundWork | null {
    return computeBackgroundWork(live, this.host.workingSubagents(live), t('session.untitled'))
  }

  /** What ending the session's agent would stop; null when nothing runs. */
  private workOf(live: Live): RunningWork | null {
    const title =
      live.record.customTitle ??
      this.host.effectiveRecordTitle(live.record, live.thread.session.title ?? live.record.title)
    return computeRunningWork(
      live,
      title,
      this.host.waitingCountOf(live),
      this.backgroundWork(live),
    )
  }

  /**
   * What ending these sessions and their sub-sessions would stop, for the ones with any: a session
   * not in memory runs nothing. Subagents count with the session that started them.
   */
  runningWork(sessionIds: readonly string[]): RunningWork[] {
    const seen = new Set<string>()
    const out: RunningWork[] = []
    for (const id of sessionIds) {
      const record = this.host.live.get(id)?.record ?? this.host.records.get(id)
      if (!record) continue
      for (const item of [record, ...this.host.descendants(id)]) {
        if (item.origin === 'subagent' || seen.has(item.id)) continue
        seen.add(item.id)
        const live = this.host.live.get(item.id)
        const work = live ? this.workOf(live) : null
        if (work) out.push(work)
      }
    }
    return out
  }

  /**
   * 批量获取已知会话的实时或持久化用量（按请求顺序去重）：
   * - 未知会话将被忽略；
   * - 协议层已上报会话级 `cost` 时标记 `source: 'reported'` 并优先采用；
   * - 协议层缺失 `cost` 时，按各轮 `turn_end.usage.costUsd` 累加估算费用兜底（USD），
   *   若历史会话尚未落盘 `turn_end.usage`，则回退查询 `usage.sessionTurnUsage` 补齐。
   */
  async usages(sessionIds: readonly string[]): Promise<SessionUsageItem[]> {
    const unique: string[] = []
    const seen = new Set<string>()
    const storedIds: string[] = []
    for (const id of sessionIds) {
      if (seen.has(id)) continue
      seen.add(id)
      const live = this.host.live.get(id)
      if (live) {
        unique.push(id)
        // A partial live thread only keeps its tail window in memory; read full-timeline stored
        // turn_end estimates when no confirmed reported cost exists so tokens and cost stay aligned.
        if (
          live.partial &&
          !hasReportedSessionCost(live.thread.session.usage?.cost, live.record.agentId)
        ) {
          storedIds.push(id)
        }
      } else if (this.host.records.has(id)) {
        unique.push(id)
        storedIds.push(id)
      }
    }
    const stored =
      storedIds.length > 0 && this.host.deps.threads
        ? await this.host.deps.threads.usages(storedIds)
        : {}

    const enrichAntigravityUsage = async (
      record: SessionRecord | undefined,
      base: SessionUsage | null,
      estimated: SessionUsageCost | null,
      waitingBackground: boolean,
    ): Promise<{ base: SessionUsage | null; estimated: SessionUsageCost | null }> => {
      if (!record || harnessOf(record.agentId) !== 'antigravity' || !record.acpSessionId) {
        return { base, estimated }
      }
      const agentId = record.agentId
      let nextBase = base
      let nextEstimated = estimated
      const hasReported = hasReportedSessionCost(nextBase?.cost, agentId)

      // 1. Antigravity subagents write rows under `ob-sub:<agentId>:<acpSessionId>:` rather than `ob:<kettuSessionId>:`.
      if (
        record.origin === 'subagent' &&
        !hasReported &&
        !nextEstimated &&
        this.host.deps.usage?.subagentTurnUsage
      ) {
        const subUsage = await this.host.storedReads.readSubagentTurnUsage(
          agentId,
          record.acpSessionId,
        )
        if (subUsage) {
          nextEstimated = estimateSessionCostFromTurns([subUsage])
        }
      }

      // 2. Backfill cumulative tokens & estimated cost from on-disk trajectory when:
      //    - an Antigravity parent is in `waitingBackground` (mid-turn while subagents run) or missing tokens, or
      //    - an Antigravity subagent still has missing tokens or missing estimated cost.
      const needsSnapshot =
        record.origin === 'subagent'
          ? !nextBase?.tokens || (!hasReported && !nextEstimated)
          : waitingBackground || !nextBase?.tokens
      if (needsSnapshot && this.host.deps.usage?.readAntigravitySessionSnapshot) {
        const configDir =
          record.configDir ??
          this.host.deps.agents.runningConfig?.(agentId)?.chosen ??
          this.host.deps.agents.environmentConfig?.(agentId) ??
          null
        const snapshot = await this.host.storedReads.readAntigravitySessionSnapshot({
          agentId,
          configDir,
          acpSessionId: record.acpSessionId,
          project: record.projectPath,
        })
        if (snapshot) {
          const prevTotal = nextBase?.tokens?.total ?? 0
          const grew = snapshot.totals.total > prevTotal
          if (!nextBase?.tokens || grew) {
            nextBase = {
              used: nextBase?.used ?? 0,
              size: nextBase?.size ?? 0,
              cost: nextBase?.cost ?? null,
              tokens: snapshot.totals,
              ...(nextBase?.cache ? { cache: nextBase.cache } : {}),
              ...(nextBase?.pending ? { pending: true } : {}),
            }
          }
          if (!hasReported && snapshot.costUsd !== null && (grew || !nextEstimated)) {
            nextEstimated = {
              amount: snapshot.costUsd,
              currency: 'USD',
              source: 'estimated',
            }
          }
        }
      }
      return { base: nextBase, estimated: nextEstimated }
    }

    const estimateStoredTurnEnds = async (
      sessionId: string,
      liveThread?: Live['thread'],
    ): Promise<{ estimated: SessionUsageCost | null; hasLegacyTurnEnd: boolean } | null> => {
      const threads = this.host.deps.threads
      if (!threads?.byKind) return null
      let loaded: { head: ThreadHead; entries: PositionedEntry[] } | null
      try {
        loaded = await threads.byKind(sessionId, 'turn_end')
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not read turn_end entries for session ${sessionId}: ${logText(error)}`,
        )
        return null
      }
      if (!loaded) return null
      const samples: TurnCostSample[] = []
      const seenIds = new Set<string>()
      let hasLegacyTurnEnd = false
      for (const item of loaded.entries) {
        if (item.entry.kind !== 'turn_end') continue
        seenIds.add(item.entry.id)
        if (item.entry.usage) samples.push(repriceTurnUsage(item.entry.usage))
        else hasLegacyTurnEnd = true
      }
      if (liveThread) {
        for (const entryId of liveThread.order) {
          if (seenIds.has(entryId)) continue
          const entry = liveThread.byId[entryId]
          if (entry?.kind !== 'turn_end') continue
          if (entry.usage) samples.push(repriceTurnUsage(entry.usage))
          else hasLegacyTurnEnd = true
        }
      }
      return {
        estimated: estimateSessionCostFromTurns(samples),
        hasLegacyTurnEnd,
      }
    }

    return await Promise.all(
      unique.map(async (sessionId) => {
        const live = this.host.live.get(sessionId)
        if (live) {
          const agentId = live.record.agentId
          const raw = live.thread.session.usage
          const waitingBackground = live.thread.session.waitingBackground === true
          if (raw && hasReportedSessionCost(raw.cost, agentId)) {
            const enriched = await enrichAntigravityUsage(live.record, raw, null, waitingBackground)
            return {
              sessionId,
              usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
            }
          }
          let estimated: SessionUsageCost | null = null
          let fallbackEstimated: SessionUsageCost | null = null
          if (live.partial) {
            const storedCost = stored[sessionId]?.cost
            if (
              storedCost &&
              hasValidSessionCost(storedCost) &&
              storedCost.source === 'estimated'
            ) {
              if (storedCost.partial !== true) {
                estimated = storedCost
              } else {
                fallbackEstimated = storedCost
              }
            }
            if (!estimated) {
              const fromStored = await estimateStoredTurnEnds(sessionId, live.thread)
              if (fromStored?.estimated) {
                estimated = fromStored.estimated
              } else if (
                fallbackEstimated &&
                !fromStored &&
                this.host.deps.usage?.sessionTurnUsage
              ) {
                const byTurn = await this.host.storedReads.readSessionTurnUsage(sessionId)
                const fromUsageDb = estimateSessionCostFromTurns(Object.values(byTurn))
                if (fromUsageDb) estimated = fromUsageDb
              }
            }
          }
          if (!estimated) {
            const samples: TurnCostSample[] = []
            let hasLegacyTurnEnd = false
            for (const entryId of live.thread.order) {
              const entry = live.thread.byId[entryId]
              if (entry?.kind !== 'turn_end') continue
              if (entry.usage) samples.push(repriceTurnUsage(entry.usage))
              else hasLegacyTurnEnd = true
            }
            estimated = estimateSessionCostFromTurns(samples)
            if (
              !estimated &&
              (hasLegacyTurnEnd ||
                live.partial ||
                (samples.length === 0 && hasKnownSessionTokens(raw))) &&
              this.host.deps.usage?.sessionTurnUsage
            ) {
              const byTurn = await this.host.storedReads.readSessionTurnUsage(sessionId)
              estimated = estimateSessionCostFromTurns(Object.values(byTurn))
            }
          }
          estimated ??= fallbackEstimated
          const enriched = await enrichAntigravityUsage(
            live.record,
            raw,
            estimated,
            waitingBackground,
          )
          return {
            sessionId,
            usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
          }
        }
        const record = this.host.records.get(sessionId)
        const agentId = record?.agentId ?? null
        const storedUsage = stored[sessionId] ?? null
        if (storedUsage && hasReportedSessionCost(storedUsage.cost, agentId)) {
          const enriched = await enrichAntigravityUsage(record, storedUsage, null, false)
          return {
            sessionId,
            usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
          }
        }
        if (
          storedUsage &&
          hasValidSessionCost(storedUsage.cost) &&
          storedUsage.cost.source === 'estimated' &&
          storedUsage.cost.partial !== true
        ) {
          const enriched = await enrichAntigravityUsage(record, storedUsage, null, false)
          return {
            sessionId,
            usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
          }
        }
        const fallbackEstimated: SessionUsageCost | null =
          storedUsage &&
          hasValidSessionCost(storedUsage.cost) &&
          storedUsage.cost.source === 'estimated'
            ? storedUsage.cost
            : null
        let estimated: SessionUsageCost | null = null
        let fromStored: { estimated: SessionUsageCost | null; hasLegacyTurnEnd: boolean } | null =
          null
        if (storedUsage !== null) {
          fromStored = await estimateStoredTurnEnds(sessionId)
          if (fromStored?.estimated) estimated = fromStored.estimated
        }
        if (
          this.host.deps.usage?.sessionTurnUsage &&
          (!estimated || fromStored?.hasLegacyTurnEnd)
        ) {
          const byTurn = await this.host.storedReads.readSessionTurnUsage(sessionId)
          const fromUsageDb = estimateSessionCostFromTurns(Object.values(byTurn))
          if (
            fromUsageDb &&
            (!estimated ||
              (fromStored?.hasLegacyTurnEnd &&
                (!fromUsageDb.partial || fromUsageDb.amount > estimated.amount)))
          ) {
            estimated = fromUsageDb
          }
        }
        estimated ??= fallbackEstimated
        const enriched = await enrichAntigravityUsage(record, storedUsage, estimated, false)
        return {
          sessionId,
          usage: resolveSessionUsageCost(enriched.base, enriched.estimated, { agentId }),
        }
      }),
    )
  }
}
