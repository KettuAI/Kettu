// Sub-agents: their threads, state, usage and end.

import { randomUUID } from 'node:crypto'
import {
  type AgentId,
  type SessionStatus,
  type SessionView,
  type Patch,
  type StopReason,
  type QuestionEnd,
  harnessOf,
  type TokenTotals,
  type SessionUsage,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { AgentConnection } from '../connection'
import { logText } from '../localized-error'
import { isInside } from '../paths'
import type { SessionRecord } from '../storage'
import {
  type MapperEffect,
  type SubagentState,
  addTokenTotals,
  isStopReason,
} from '../session-updates'
import {
  type StoredThread,
  type StoredWindow,
  type ThreadPage,
  type PositionedEntry,
  settled,
} from '../threads/model'
import type { TurnUsage } from '@shared/turn-usage'
import type { ThreadStore } from '../threads/store'
import type { AntigravitySubagentUsageTarget } from '../usage/antigravity-subagents'
import type { Live } from './live'
import type { SessionManagerDeps, SessionTimings } from './deps'
import { isIgnoredUpstreamTitle } from './titles'
import { hasUnendedThreadEntries } from './stored-entries'
import { cloneWorktreeRecord, workDir } from './worktree-records'
import { idNumber } from './fork'
import { mergePiSubagentUsage } from './summary-diff'
import type { OutsideTurns } from './outside-turns'
import type { Replays } from './replays'
import type { SubagentRecords } from './subagent-records'
import { subagentTurnUsage } from './subagent-turn-usage'
import type { UpdateResume } from './update-resume'

/** What it needs of the session manager. */
export interface SubagentsHost {
  readonly now: () => number
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly records: Map<string, SessionRecord>
  readonly missing: Set<string>
  readonly replays: Replays
  readonly updateResume: UpdateResume
  readonly subagentRecords: SubagentRecords
  readonly watchers: Map<string, Set<string>>
  readonly timings: SessionTimings
  readonly outsideTurns: OutsideTurns
  findByAcp(agentId: AgentId, acpSessionId: string): SessionRecord | undefined
  effectiveStepAllowedPaths(live: Live): readonly string[] | undefined
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  update(live: Live, changes: Partial<SessionView>): void
  save(live: Live): void
  attach(live: Live, connection: AgentConnection): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  markNoForkRewind(live: Live): void
  touch(sessionId: string): void
  blockingWaitingCount(live: Live): number
  closeOpenEntries(live: Live, stopReason?: StopReason | null): void
  nextId(live: Live, prefix?: string): string
  rootOf(live: Live): Live | null
  refreshRelease(from: Live): void
  isLiveDirectPromptableSwarmWorker(sessionId: string): boolean
  drainQueue(live: Live, chosen?: boolean): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  readThread(record: SessionRecord, window?: boolean): Promise<StoredThread | null>
  fill(live: Live, stored: StoredThread | StoredWindow): void
  stopped(): boolean
  inFront(sessionId: string): boolean
  persist(live: Live): void
  hasChanges(live: Live): boolean
  dropLive(live: Live, options?: { unload?: boolean }): void
  readPage<T extends ThreadPage>(
    record: SessionRecord,
    read: (store: ThreadStore) => Promise<T | null>,
    options?: { anyHead?: boolean },
  ): Promise<T | null>
  endBackground(live: Live): void
  clearPermissions(
    live: Live,
    result: 'cancelled' | 'withdrawn',
    keepNonBlocking?: boolean,
    end?: QuestionEnd | null,
  ): void
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
  has(sessionId: string): boolean
}

/** Follows an agent's sub-agents in sessions of their own. */
export class Subagents {
  /** 正在按需从磁盘恢复到活跃内存的单个历史子代理，按会话 ID 去重。 */
  private readonly preparingSubagents = new Map<string, Promise<void>>()
  /** 子代理异步从 SQLite 恢复期间到达的父会话 subagent 变更，水合完成后按到达顺序重放。 */
  private readonly pendingSubagentEffects = new Map<
    string,
    Array<{ parent: Live; effect: Extract<MapperEffect, { kind: 'subagent' }> }>
  >()

  constructor(private readonly host: SubagentsHost) {}

  // Sub-sessions from the subagents RFD.

  applySubagent(parent: Live, effect: Extract<MapperEffect, { kind: 'subagent' }>): void {
    const { agentId } = parent.record
    if (effect.sessionId === parent.record.acpSessionId) return
    const now = this.host.now()
    // One a history names is as old as its parent, as far as anything tells.
    const madeAt = parent.replaying ? parent.thread.session.updatedAt : now
    let record = this.host.findByAcp(agentId, effect.sessionId)
    if (record && (record.id === parent.id || record.origin !== 'subagent')) return
    const subagentTitle = isIgnoredUpstreamTitle(agentId, effect.title) ? undefined : effect.title
    if (!record) {
      record = {
        id: randomUUID(),
        agentId,
        acpSessionId: effect.sessionId,
        projectPath: parent.record.projectPath,
        ...(parent.record.worktree
          ? { worktree: cloneWorktreeRecord(parent.record.worktree) }
          : {}),
        title: subagentTitle ?? null,
        createdAt: madeAt,
        updatedAt: madeAt,
        lastViewedAt: null,
        parentId: parent.id,
        origin: 'subagent',
        description: effect.description ?? null,
        branch: null,
        ...(parent.record.configDir ? { configDir: parent.record.configDir } : {}),
        ...(this.host.effectiveStepAllowedPaths(parent)?.length
          ? { stepAllowedPaths: [...this.host.effectiveStepAllowedPaths(parent)!] }
          : {}),
      }
    }
    // 正在异步水合历史子代理时，所有新到达的变更按序入队，避免乱序或覆盖磁盘历史。
    if (this.preparingSubagents.has(record.id)) {
      let queued = this.pendingSubagentEffects.get(record.id)
      if (!queued) {
        queued = []
        this.pendingSubagentEffects.set(record.id, queued)
      }
      queued.push({ parent, effect })
      return
    }
    let child = this.host.live.get(record.id)
    // 已落盘但从活跃内存卸载的历史子代理被非回放事件重新唤醒时，先从 SQLite 恢复再重放变更。
    if (
      !child &&
      !parent.replaying &&
      this.host.deps.threads &&
      this.host.records.has(record.id) &&
      record.origin === 'subagent'
    ) {
      let queued = this.pendingSubagentEffects.get(record.id)
      if (!queued) {
        queued = []
        this.pendingSubagentEffects.set(record.id, queued)
      }
      queued.push({ parent, effect })
      void this.prepareSubagentLive(parent, record.acpSessionId)
      return
    }
    if (!child) {
      child = this.host.makeLive(record, false, 'ready')
      child.replaying = parent.replaying
      child.unread = false
      this.host.update(child, {
        subagent: {
          description: record.description,
          canCancel: false,
          stateKnown: true,
          stopReason: null,
        },
      })
    }
    if (parent.saved && !child.saved) this.host.save(child)
    if (parent.connection) this.host.attach(child, parent.connection)
    child.mentioned = true
    this.host.missing.delete(child.id)

    const entryId = `s:${child.id}`
    if (!parent.thread.byId[entryId]) {
      this.host.emit(parent, [
        { op: 'entry.add', entry: { kind: 'subagent', id: entryId, sessionId: child.id } },
      ])
    }
    if (
      harnessOf(parent.record.agentId) === 'antigravity' &&
      parent.record.origin !== 'subagent' &&
      parent.record.acpSessionId !== ''
    ) {
      this.host.markNoForkRewind(parent)
    }

    const info = child.thread.session.subagent ?? {
      description: null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const changes: Partial<SessionView> = {}
    const nextInfo = { ...info }
    const keepChildTitle =
      child.record.customTitle !== undefined ||
      child.record.titleSource === 'given' ||
      child.record.titleSource === 'written'
    if (subagentTitle !== undefined && !keepChildTitle) changes.title = subagentTitle
    if (effect.description !== undefined) {
      nextInfo.description = effect.description
      child.record.description = effect.description
    }
    if (effect.canCancel !== undefined) nextInfo.canCancel = effect.canCancel
    if (effect.model !== undefined) nextInfo.model = effect.model
    if (effect.effort !== undefined) nextInfo.effort = effect.effort
    if (effect.swarmMember !== undefined) {
      nextInfo.swarmMember = effect.swarmMember
    }
    // The path is the agent's word: only one inside the folder it works in is kept.
    if (
      effect.worktree &&
      isInside(effect.worktree.path, workDir(parent.record), this.host.deps.platform)
    ) {
      child.record.agentWorktree = { ...effect.worktree }
    }
    if (effect.state) this.applySubagentState(child, effect.state, changes, nextInfo, now)
    changes.subagent = nextInfo
    this.host.update(child, changes)
    this.host.replays.record(child)
    if (child.replaying) return
    this.host.touch(child.id)
    this.host.updateResume.syncRunningSnapshot()
  }

  private applySubagentState(
    child: Live,
    state: SubagentState,
    changes: Partial<SessionView>,
    info: NonNullable<SessionView['subagent']>,
    now: number,
  ): void {
    switch (state.kind) {
      case 'running':
      case 'requires_action':
        if (child.unloadTimer) {
          clearTimeout(child.unloadTimer)
          child.unloadTimer = null
        }
        if (!child.childRunning) child.childStartedAt = now
        child.childRunning = true
        info.stateKnown = true
        changes.status =
          this.host.blockingWaitingCount(child) > 0 ? 'awaiting_permission' : 'running'
        changes.error = null
        if (!child.replaying) changes.updatedAt = now
        break
      case 'idle': {
        const startedAt = child.childStartedAt
        child.childRunning = false
        child.childStartedAt = null
        info.stateKnown = true
        info.stopReason = state.stopReason
        if (!child.replaying) changes.updatedAt = now
        this.helperEnded(child)
        this.host.subagentRecords.schedule(child, true)
        if (state.error) {
          changes.status = 'failed'
          changes.error = state.error
        } else {
          changes.status =
            this.host.blockingWaitingCount(child) > 0 ? 'awaiting_permission' : 'ready'
          changes.error = null
        }
        // A replay reports work the totals already hold.
        let turnUsage: TurnUsage | null = null
        if (state.tokens && !child.replaying) {
          const usage = child.thread.session.usage
          changes.usage = {
            used: usage?.used ?? 0,
            size: usage?.size ?? 0,
            cost: usage?.cost ?? null,
            tokens: addTokenTotals(usage?.tokens ?? null, state.tokens),
          }
          turnUsage = subagentTurnUsage(this.host.deps.agents, child, state, now)
        }
        if (!child.replaying) {
          this.host.closeOpenEntries(child)
          if (
            isStopReason(state.stopReason) &&
            (startedAt !== null || this.hasUnendedWork(child) || turnUsage !== null)
          ) {
            this.host.emit(child, [
              {
                op: 'entry.add',
                entry: {
                  kind: 'turn_end',
                  id: this.host.nextId(child),
                  stopReason: state.stopReason,
                  durationMs: startedAt !== null ? Math.max(0, now - startedAt) : 0,
                  after: agentEntryBefore(child.thread),
                  ...(turnUsage ? { usage: turnUsage } : {}),
                },
              },
            ])
          }
        }
        if (startedAt !== null && !child.replaying) {
          this.host.deps.events.subagentEnded?.(child.id)
          const parentRoot = this.host.rootOf(child)
          if (
            parentRoot &&
            parentRoot !== child &&
            parentRoot.record.origin === 'bot_work' &&
            parentRoot.turn &&
            !parentRoot.turn.ended
          ) {
            parentRoot.turn.lastActivityAt = this.host.now()
            this.host.deps.onBotWorkActivity?.(parentRoot.id, 'activity')
          }
        }
        if (!child.replaying) {
          if (harnessOf(child.record.agentId) === 'antigravity') {
            const root = this.host.rootOf(child)
            // 仅统计在当前 agy 进程周期内实际运行过并刚结束的子代理，避免静态历史登记误触发热回收。
            if (startedAt !== null && child.record.acpSessionId) {
              if (root && root !== child) {
                root.agyCompletedSubagentIds.add(child.record.acpSessionId)
                this.host.refreshRelease(root)
              }
            }
            // 子代理进入终态时，异步采集该子代理（及其嵌套后代）的落盘用量并幂等写入 usage.db。
            if (child.record.acpSessionId) {
              this.syncAntigravitySubagentUsage(root ?? child, { child, retryIfEmpty: true })
            }
          } else if (harnessOf(child.record.agentId) === 'pi') {
            if (child.record.acpSessionId) {
              this.syncPiSubagentUsage(child)
            }
          }
          // Flush and either drain queued direct messages for active Swarm workers or schedule unload.
          queueMicrotask(() => {
            if (this.host.live.get(child.id) !== child) return
            if (
              child.thread.session.queue.length > 0 &&
              !child.thread.session.queuePaused &&
              this.host.isLiveDirectPromptableSwarmWorker(child.id)
            ) {
              this.host.drainQueue(child)
            }
            this.host.checkpoint(child, { final: true })
            this.scheduleSubagentUnload(child)
          })
        }
        break
      }
      case 'unknown':
      case 'cleared':
        info.stateKnown = false
        break
    }
  }

  /** 判断指定 agy 子代理是否已在宿主索引中登记（无论当前是否驻留活跃内存）。 */
  hasStoredSubagent(agentId: AgentId, acpSessionId: string): boolean {
    if (!acpSessionId) return false
    const found = this.host.findByAcp(agentId, acpSessionId)
    return found !== undefined && found.origin === 'subagent' && this.host.records.has(found.id)
  }

  /**
   * 当历史已卸载的子代理被父会话重新唤醒前，仅把这单个子代理从本地 threads SQLite
   * 恢复到活跃内存并重新绑定连接，保证既有历史条目与位置指针连续不丢失，并按序重放排队变更。
   */
  async prepareSubagentLive(parent: Live, acpSessionId: string): Promise<void> {
    if (!acpSessionId) return
    const record = this.host.findByAcp(parent.record.agentId, acpSessionId)
    if (!record || record.origin !== 'subagent') return
    const existing = this.host.live.get(record.id)
    if (existing) {
      if (existing.unloadTimer) {
        clearTimeout(existing.unloadTimer)
        existing.unloadTimer = null
      }
      if (parent.connection && existing.connection !== parent.connection) {
        this.host.attach(existing, parent.connection)
      }
      return
    }
    let pending = this.preparingSubagents.get(record.id)
    if (!pending) {
      pending = (async () => {
        const stored = await this.host.readThread(record, true)
        if (!this.host.records.has(record.id)) {
          this.pendingSubagentEffects.delete(record.id)
          return
        }
        if (!this.host.live.has(record.id)) {
          const child = this.host.makeLive(record, true, 'ready')
          child.unread = false
          if (stored) this.host.fill(child, stored)
          if (parent.connection) this.host.attach(child, parent.connection)
        }
      })().finally(() => {
        this.preparingSubagents.delete(record.id)
        this.drainPendingSubagentEffects(record.id)
      })
      this.preparingSubagents.set(record.id, pending)
    }
    await pending
  }

  private drainPendingSubagentEffects(sessionId: string): void {
    const queued = this.pendingSubagentEffects.get(sessionId)
    if (!queued || queued.length === 0) return
    this.pendingSubagentEffects.delete(sessionId)
    for (const item of queued) {
      if (this.host.live.get(item.parent.id) !== item.parent) continue
      if (!this.host.records.has(sessionId)) break
      this.applySubagent(item.parent, item.effect)
    }
  }

  /** 判断一个已结束的子代理（全 harness 通用）当前是否满足安全卸载出宿主活跃内存的条件。 */
  private canUnloadSubagent(child: Live): boolean {
    if (!this.host.deps.threads || this.host.stopped()) return false
    if (this.host.live.get(child.id) !== child) return false
    if (child.record.origin !== 'subagent') return false
    if (!child.saved || child.closing || child.replaying || child.partial) return false
    if (child.childRunning || child.permissions.size > 0) return false
    if (child.turn && !child.turn.ended) return false
    const { status, queue, queuePaused } = child.thread.session
    if (status === 'running' || status === 'starting' || status === 'awaiting_permission') {
      return false
    }
    if (queue.length > 0 && !queuePaused && this.host.isLiveDirectPromptableSwarmWorker(child.id)) {
      return false
    }
    // Claude Code 在父会话 turn 结束时才会通过 resized() 补发子代理的上下文窗口大小，避免提前卸载丢掉窗口信息。
    if (
      harnessOf(child.record.agentId) === 'claude-code' &&
      child.thread.session.usage?.size === 0 &&
      child.record.parentId
    ) {
      const parent = this.host.live.get(child.record.parentId)
      if (parent?.turn) return false
    }
    // Keep Antigravity subagents live while their parent or root turn (or background wait) is
    // still active so transient SQLite glitches cannot unload them mid-turn and drop live streams.
    if (harnessOf(child.record.agentId) === 'antigravity' && child.record.parentId) {
      const parent = this.host.live.get(child.record.parentId)
      const root = this.host.rootOf(child)
      if (
        (parent?.turn && !parent.turn.ended) ||
        parent?.thread.session.waitingBackground === true ||
        (root?.turn && !root.turn.ended) ||
        root?.thread.session.waitingBackground === true
      ) {
        return false
      }
    }
    if (this.host.inFront(child.id) || this.host.watchers.has(child.id)) return false
    return true
  }

  /** 为已结束且无人观看的子代理排期执行落盘卸载，避免常驻宿主内存。 */
  scheduleSubagentUnload(child: Live, delayMs = this.host.timings.unloadSubagentMs): void {
    if (!this.canUnloadSubagent(child)) return
    if (child.unloadTimer) clearTimeout(child.unloadTimer)
    child.unloadTimer = setTimeout(
      () => {
        child.unloadTimer = null
        void this.unloadSubagent(child)
      },
      Math.max(0, delayMs),
    )
    child.unloadTimer.unref?.()
  }

  /** 先确认最新状态与历史已写入 threads SQLite，再将该子代理从活跃内存卸载（保留索引记录与可恢复路由）。 */
  private async unloadSubagent(child: Live): Promise<void> {
    if (!this.canUnloadSubagent(child)) return
    this.host.persist(child)
    this.host.checkpoint(child, { final: true })
    const saved = await child.lastWrite.catch(() => false)
    if (!saved) return
    if (!this.canUnloadSubagent(child)) return
    // 若等待写盘期间又有新脏数据进来，留给下一轮落盘再卸，避免丢数据。
    if (this.host.hasChanges(child)) {
      this.scheduleSubagentUnload(child)
      return
    }
    this.host.dropLive(child, { unload: true })
    this.host.touch(child.id)
  }

  /** 沿父链收集所有祖先会话的 `acpSessionId`，供子代理用量采集严格排除父会话自身。 */
  private ancestorAcpSessionIds(record: SessionRecord): string[] {
    const out: string[] = []
    const visited = new Set<string>([record.id])
    let curId = record.parentId
    while (curId && !visited.has(curId)) {
      visited.add(curId)
      const parent = this.host.live.get(curId)?.record ?? this.host.records.get(curId)
      if (!parent) break
      if (parent.acpSessionId) out.push(parent.acpSessionId)
      curId = parent.parentId
    }
    return out
  }

  /** 递归收集宿主索引与活跃内存中挂在 `sessionId` 下的所有子代理 `acpSessionId`。 */
  private descendantSubagentAcpIds(sessionId: string): string[] {
    const childrenByParent = new Map<string, SessionRecord[]>()
    const seenRecords = new Set<string>()
    const addRecord = (rec: SessionRecord): void => {
      if (seenRecords.has(rec.id) || rec.origin !== 'subagent' || !rec.parentId) return
      seenRecords.add(rec.id)
      let list = childrenByParent.get(rec.parentId)
      if (!list) {
        list = []
        childrenByParent.set(rec.parentId, list)
      }
      list.push(rec)
    }
    for (const live of this.host.live.values()) addRecord(live.record)
    for (const rec of this.host.records.values()) addRecord(rec)

    const acpIds: string[] = []
    const visited = new Set<string>([sessionId])
    const queue: string[] = [sessionId]
    while (queue.length > 0) {
      const parentId = queue.shift()!
      const children = childrenByParent.get(parentId)
      if (!children) continue
      for (const child of children) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        if (child.acpSessionId) acpIds.push(child.acpSessionId)
        queue.push(child.id)
      }
    }
    return acpIds
  }

  /** 将采集到的 Antigravity 子代理累计 token 精确同步到仍在活跃内存中的子代理视图（不重复累加）。 */
  private applySubagentTokenTotals(
    agentId: AgentId,
    totalsByAcpId: Record<string, TokenTotals>,
  ): void {
    if (this.host.stopped() || Object.keys(totalsByAcpId).length === 0) return
    for (const live of this.host.live.values()) {
      if (live.record.agentId !== agentId || live.record.origin !== 'subagent') continue
      const acpId = live.record.acpSessionId
      if (!acpId) continue
      const totals = totalsByAcpId[acpId.toLowerCase()]
      if (!totals) continue
      const usage = live.thread.session.usage
      const prev = usage?.tokens
      if (
        prev &&
        prev.total === totals.total &&
        prev.input === totals.input &&
        prev.output === totals.output &&
        prev.thought === totals.thought &&
        prev.cacheRead === totals.cacheRead &&
        prev.cacheWrite === totals.cacheWrite
      ) {
        continue
      }
      this.host.update(live, {
        usage: {
          used: usage?.used ?? 0,
          size: usage?.size ?? 0,
          ...(usage?.autoCompactWindow !== undefined
            ? { autoCompactWindow: usage.autoCompactWindow }
            : {}),
          cost: usage?.cost ?? null,
          tokens: totals,
          ...(usage?.cache ? { cache: usage.cache } : {}),
          ...(usage?.pending ? { pending: true } : {}),
        },
      })
      this.host.persist(live)
    }
  }

  /**
   * 异步采集 Antigravity 子代理（含嵌套后代）落盘用量并幂等写入 `usage.db` (`source = 'kettu'`)。
   * - 传入 `child` 时仅采集该子代理及其后代（并严格排除所有祖先）；
   * - 未传 `child` 时以 `owner` 作为父会话兜底采集整个子代理树（并严格排除 `owner` 自身）。
   */
  syncAntigravitySubagentUsage(
    owner: Live,
    options: { child?: Live; retryIfEmpty?: boolean } = {},
  ): void {
    const usage = this.host.deps.usage
    if (!usage?.recordAntigravitySubagents || this.host.stopped()) return
    const subject = options.child ?? owner
    const { agentId } = subject.record
    if (harnessOf(agentId) !== 'antigravity') return
    const configDir =
      subject.record.configDir ??
      owner.record.configDir ??
      this.host.deps.agents.runningConfig(agentId)?.chosen ??
      this.host.deps.agents.environmentConfig(agentId) ??
      null

    let target: AntigravitySubagentUsageTarget
    if (options.child) {
      const child = options.child
      if (!child.record.acpSessionId) return
      const exclude = this.ancestorAcpSessionIds(child.record)
      if (owner.id !== child.id && owner.record.acpSessionId) {
        exclude.push(owner.record.acpSessionId)
      }
      target = {
        agentId,
        configDir,
        excludeSessionIds: exclude,
        parentSessionIds: [child.record.acpSessionId],
        childSessionIds: [child.record.acpSessionId, ...this.descendantSubagentAcpIds(child.id)],
        project: child.record.projectPath ?? owner.record.projectPath,
        includeDescendants: true,
        retryIfEmpty: options.retryIfEmpty === true,
      }
    } else {
      if (!owner.record.acpSessionId) return
      target = {
        agentId,
        configDir,
        excludeSessionIds: [owner.record.acpSessionId],
        parentSessionIds: [owner.record.acpSessionId],
        childSessionIds: this.descendantSubagentAcpIds(owner.id),
        project: owner.record.projectPath,
        includeDescendants: true,
        retryIfEmpty: options.retryIfEmpty === true,
      }
    }

    void usage
      .recordAntigravitySubagents(target)
      .then((totalsByAcpId) => {
        this.applySubagentTokenTotals(agentId, totalsByAcpId)
      })
      .catch((error: unknown) => {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not sync Antigravity subagent usage for ${owner.id}: ${logText(error)}`,
        )
      })
  }

  /**
   * 异步采集已进入终态的本地 Pi 子代理 `.jsonl` 累计用量，使未点开查看正文的子代理也能在
   * 同组会话用量面板显示准确 Token 与费用（幂等替换，绝不重复累加）。
   */
  private syncPiSubagentUsage(child: Live): void {
    if (
      this.host.stopped() ||
      harnessOf(child.record.agentId) !== 'pi' ||
      !child.record.acpSessionId
    ) {
      return
    }
    const connection =
      child.connection ?? this.host.deps.agents.runtime(child.record.agentId)?.connection
    if (!connection?.readSubagentUsage) return
    const sessionId = child.id
    const acpSessionId = child.record.acpSessionId
    const cwd = workDir(child.record)
    void (async () => {
      try {
        let computed = await connection.readSubagentUsage!(acpSessionId, cwd)
        if (!computed && !this.host.stopped()) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 400)
            timer.unref?.()
          })
          if (this.host.stopped()) return
          computed = await connection.readSubagentUsage!(acpSessionId, cwd)
        }
        if (!computed || this.host.stopped()) return
        await this.applyPiSubagentUsage(sessionId, computed)
      } catch (error) {
        this.host.deps.diagnostics.log(
          'warn',
          `Could not sync Pi subagent usage for ${sessionId}: ${logText(error)}`,
        )
      }
    })()
  }

  private async applyPiSubagentUsage(sessionId: string, computed: SessionUsage): Promise<void> {
    if (this.host.stopped()) return
    const live = this.host.live.get(sessionId)
    if (live) {
      const next = mergePiSubagentUsage(live.thread.session.usage, computed)
      if (!next) return
      this.host.update(live, { usage: next })
      this.host.persist(live)
      if (!live.childRunning && this.host.deps.threads) {
        this.host.checkpoint(live, { final: true })
      }
      return
    }
    const record = this.host.records.get(sessionId)
    if (!record || !this.host.deps.threads) return
    const stored = await this.host.readPage(record, (store) =>
      store.page(record.id, null, null, 'refs', true),
    )
    if (
      !stored ||
      this.host.stopped() ||
      this.host.live.has(sessionId) ||
      !this.host.records.has(sessionId)
    )
      return
    const next = mergePiSubagentUsage(stored.session.usage, computed)
    if (!next) return
    await this.host.deps.threads
      .write(record.id, {
        head: stored.head,
        session: { ...stored.session, usage: next },
        entries: [],
      })
      .catch(() => {})
  }

  private hasOpenThreadEntries(live: Live): boolean {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (!entry) continue
      if (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) {
        return true
      }
      if ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming) {
        return true
      }
    }
    return false
  }

  hasUnendedWork(live: Live): boolean {
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (!entry) continue
      if (entry.kind === 'turn_end') return false
      if (entry.kind === 'tool' || entry.kind === 'agent' || entry.kind === 'thought') return true
    }
    return false
  }

  /** What waited for a subagent to end goes, once its new state is kept. */
  private helperEnded(child: Live): void {
    queueMicrotask(() => {
      const root = this.host.rootOf(child)
      if (root && root !== child) this.host.outsideTurns.settle(root)
    })
  }

  /**
   * Idempotently converges an interrupted/orphaned live native subagent to a settled terminal state:
   * closes any `pending`/`in_progress` tool calls and streaming entries, records a `cancelled`
   * `turn_end` when unended work exists, and updates `subagent.stopReason`.
   */
  convergeStoppedSubagent(
    child: Live,
    options: {
      force?: boolean
      targetStatus?: SessionStatus
      notifyEnded?: boolean
      /** It ended before now, with a process that is gone, so its time stays. */
      endedBefore?: boolean
    } = {},
  ): boolean {
    const status = child.thread.session.status
    const wasRunning =
      child.childRunning ||
      child.childStartedAt !== null ||
      status === 'running' ||
      status === 'awaiting_permission' ||
      status === 'starting'
    const hasOpen = this.hasOpenThreadEntries(child)
    const hasUnended = this.hasUnendedWork(child)
    const missingStopReason =
      child.thread.session.subagent?.stopReason === null &&
      (wasRunning || hasOpen || hasUnended || child.thread.session.subagent?.stateKnown === true)
    if (!options.force && !wasRunning && !hasOpen && !missingStopReason) {
      return false
    }
    const now = this.host.now()
    const startedAt = child.childStartedAt
    child.childRunning = false
    child.childStartedAt = null
    this.host.endBackground(child)
    this.host.clearPermissions(child, 'withdrawn')
    this.host.closeOpenEntries(child)
    const info = child.thread.session.subagent ?? {
      description: child.record.description ?? null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const existingStopReason: StopReason | null = isStopReason(info.stopReason)
      ? info.stopReason
      : null
    const nextStopReason: StopReason =
      options.force || wasRunning ? 'cancelled' : (existingStopReason ?? 'cancelled')
    if (startedAt !== null || hasUnended) {
      this.host.emit(child, [
        {
          op: 'entry.add',
          entry: {
            kind: 'turn_end',
            id: this.host.nextId(child),
            stopReason: nextStopReason,
            durationMs: startedAt !== null ? Math.max(0, now - startedAt) : 0,
            after: agentEntryBefore(child.thread),
          },
        },
      ])
    }
    this.host.update(child, {
      status: options.targetStatus ?? 'ready',
      error: null,
      ...(options.endedBefore ? {} : { updatedAt: now }),
      subagent: {
        ...info,
        canCancel: false,
        stateKnown: true,
        stopReason: nextStopReason,
      },
    })
    this.host.persist(child)
    this.host.touch(child.id)
    this.helperEnded(child)
    this.host.updateResume.syncRunningSnapshot()
    if (options.notifyEnded && startedAt !== null) {
      this.host.deps.events.subagentEnded?.(child.id)
      const parentRoot = this.host.rootOf(child)
      if (
        parentRoot &&
        parentRoot !== child &&
        parentRoot.record.origin === 'bot_work' &&
        parentRoot.turn &&
        !parentRoot.turn.ended
      ) {
        parentRoot.turn.lastActivityAt = this.host.now()
        this.host.deps.onBotWorkActivity?.(parentRoot.id, 'activity')
      }
    }
    return true
  }

  /** Converges active live native subagents of `parent` after its backing process exited. */
  convergeSubagentsOnProcessExit(parent: Live): void {
    for (const desc of this.host.descendants(parent.id, 'subagent')) {
      const child = this.host.live.get(desc.id)
      if (!child || child.turn) continue
      if (this.convergeStoppedSubagent(child, { notifyEnded: true })) {
        this.host.checkpoint(child, { final: true })
      }
    }
  }

  /**
   * Re-attaches live subagents and reconciles any orphaned/unconverged Antigravity subagents
   * (both in memory and persisted in `threads.db`) after a parent process crash or reconnect.
   */
  async reconcileOrphanedSubagents(
    parent: Live,
    connection: AgentConnection,
    options: { attachLive: boolean },
  ): Promise<void> {
    const isAgy = harnessOf(parent.record.agentId) === 'antigravity'
    for (const child of this.host.descendants(parent.id, 'subagent')) {
      if (parent.closing || this.host.live.get(parent.id) !== parent) return
      const childLive = this.host.live.get(child.id)
      if (childLive) {
        if (options.attachLive) this.host.attach(childLive, connection)
        if (isAgy) {
          const converged = this.convergeStoppedSubagent(childLive, {
            targetStatus: 'ready',
            notifyEnded: true,
            endedBefore: true,
          })
          if (converged) {
            this.host.checkpoint(childLive, { final: true })
            continue
          }
        }
        if (options.attachLive && childLive.thread.session.status === 'closed') {
          const info = childLive.thread.session.subagent
          this.host.update(childLive, {
            status: 'ready',
            ...(info ? { subagent: { ...info, stateKnown: false } } : {}),
          })
          this.host.touch(childLive.id)
        }
        continue
      }
      if (isAgy && this.host.deps.threads) {
        await this.reconcileStoredAgySubagent(child)
      }
    }
  }

  /**
   * Reconciles a persisted, unloaded Antigravity subagent in `threads.db` whose process exited
   * mid-work without settling open `in_progress` tool calls or `subagent.stopReason`.
   */
  private async reconcileStoredAgySubagent(record: SessionRecord): Promise<void> {
    if (
      !this.host.deps.threads ||
      this.host.stopped() ||
      this.host.live.has(record.id) ||
      !this.host.has(record.id)
    ) {
      return
    }
    const page = await this.host.readPage(record, (store) =>
      store.page(record.id, null, null, 'refs'),
    )
    if (!page || this.host.stopped() || this.host.live.has(record.id) || !this.host.has(record.id))
      return
    const hasOpen = page.entries.some(
      (entry) =>
        (entry.kind === 'tool' && (entry.status === 'pending' || entry.status === 'in_progress')) ||
        ((entry.kind === 'agent' || entry.kind === 'thought') && entry.streaming),
    )
    const hasUnended = hasUnendedThreadEntries(page.entries)
    const missingStopReason =
      (page.session.subagent == null || page.session.subagent.stopReason === null) &&
      (hasOpen || hasUnended || page.session.subagent?.stateKnown === true)
    if (!hasOpen && !missingStopReason) return

    const stored = await this.host.readThread(record, true)
    if (
      !stored ||
      this.host.stopped() ||
      this.host.live.has(record.id) ||
      !this.host.has(record.id)
    )
      return
    const now = this.host.now()
    const updatedEntries: PositionedEntry[] = []
    let nextPos = 0
    let maxId = 0
    for (const item of stored.entries) {
      nextPos = Math.max(nextPos, item.pos + 1)
      maxId = Math.max(maxId, idNumber(item.entry.id))
      const next = settled(item.entry, now)
      if (next !== item.entry) updatedEntries.push({ pos: item.pos, entry: next })
    }
    for (const item of stored.setAside) {
      nextPos = Math.max(nextPos, item.pos + 1)
      maxId = Math.max(maxId, idNumber(item.entry.id))
    }
    const left =
      'left' in stored && Array.isArray(stored.left) ? (stored.left as [string, number][]) : []
    for (const [id, pos] of left) {
      nextPos = Math.max(nextPos, pos + 1)
      maxId = Math.max(maxId, idNumber(id))
    }
    const storedEntries = stored.entries.map((item) => item.entry)
    if (hasUnendedThreadEntries(storedEntries)) {
      const after =
        stored.entries.findLast(
          (item) =>
            item.entry.kind === 'tool' ||
            item.entry.kind === 'agent' ||
            item.entry.kind === 'thought',
        )?.entry.id ?? null
      updatedEntries.push({
        pos: nextPos,
        entry: {
          kind: 'turn_end',
          id: `e:${maxId + 1}`,
          stopReason: 'cancelled',
          durationMs: 0,
          after,
        },
      })
    }
    const baseSubagent = stored.session.subagent ?? {
      description: record.description ?? null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const nextSubagent = {
      ...baseSubagent,
      canCancel: false,
      stateKnown: true,
      stopReason: baseSubagent.stopReason ?? 'cancelled',
    }
    const sessionChanged =
      stored.session.subagent?.stopReason !== nextSubagent.stopReason ||
      stored.session.subagent?.stateKnown !== nextSubagent.stateKnown ||
      stored.session.subagent?.canCancel !== nextSubagent.canCancel
    if (updatedEntries.length === 0 && !sessionChanged) return
    try {
      await this.host.deps.threads.write(record.id, {
        head: stored.head,
        ...(sessionChanged ? { session: { ...stored.session, subagent: nextSubagent } } : {}),
        entries: updatedEntries,
      })
      this.host.touch(record.id)
    } catch (error) {
      this.host.deps.diagnostics.log(
        'warn',
        `Could not reconcile orphaned Antigravity subagent ${record.id}: ${(error as Error).message}`,
      )
    }
  }

  /** Converges a stopped native subagent to idle locally so archive checks see it settled. */
  forceSubagentStopped(child: Live): void {
    this.convergeStoppedSubagent(child, { force: true, targetStatus: 'ready' })
  }
}
