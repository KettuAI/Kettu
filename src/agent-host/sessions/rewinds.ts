// Going back to an earlier message.

import { shouldPreservePendingRewind } from './rewind-failure'
import type { SessionBranchesResult } from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import {
  isEditablePrompt,
  promptLine,
  promptOccurrence,
  turnsFrom,
  usedAtEnd,
  hasAgentOutput,
} from '@shared/rewind'
import {
  type UserContent,
  type Patch,
  type SessionView,
  harnessOf,
  type ThreadEntry,
} from '@shared/thread'
import { parseCodexResumeProviderError } from '../codex/connection'
import { agentError } from '../agent-manager/errors'
import {
  type AgentConnection,
  type RewindPoint,
  RewindPointMissingError,
  type RewoundSession,
  RewindUnsupportedError,
} from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import type { SessionRecord, RewoundRecord } from '../storage'
import { newTurnScope } from '../session-updates'
import type { PositionedEntry } from '../threads/model'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import type { AtLimitController } from './at-limit'
import { attachmentIds } from './stored-entries'
import { busyError } from './notices'
import { rewindForkAnchor, rewindSessionStart } from './fork'
import { asWritten } from './plugin-messages'
import type { DecisionCards } from './decision-cards'
import type { ProviderPins } from './provider-pins'
import type { Suggestions } from './suggestions'
import type { FrozenPrefixes } from './frozen-prefixes'
import type { SessionBranches } from './session-branches'
import type { Permissions } from './permissions'
import type { Checkpoints } from './checkpoints'

/** What it needs of the session manager. */
export interface RewindsHost {
  readonly historyEdits: Map<string, Promise<void>>
  readonly turnUndos: Map<string, Promise<void>>
  readonly branchSwitches: Map<string, Promise<void>>
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly atLimit: AtLimitController
  readonly suggestions: Suggestions
  readonly decisions: DecisionCards
  readonly now: () => number
  readonly checkpoints: Checkpoints
  readonly permissions: Permissions
  readonly providerPins: ProviderPins
  readonly frozenPrefixes: FrozenPrefixes
  readonly sessionBranches: SessionBranches
  assertRegistered(sessionId: string): void
  recordOf(sessionId: string): SessionRecord
  isArchived(record: SessionRecord): boolean
  isTeardownPending(sessionId: string): boolean
  hasActiveTransition(
    live: Live,
    options?: {
      ignoreHandoff?: boolean
      ignoreRewinding?: boolean
      ignoreHistoryEdit?: boolean
      ignoreTurnUndo?: boolean
      ignoreBranchSwitch?: boolean
    },
  ): boolean
  beginExclusiveReservation(map: Map<string, Promise<void>>, sessionId: string): () => void
  revive(sessionId: string): Promise<Live>
  isLiveCurrent(sessionId: string, live: Live): boolean
  rewindAbortedError(sessionId: string, live: Live): HostError
  refreshRelease(from: Live): void
  ensureWhole(live: Live): Promise<void>
  composerCopy(live: Live, content: readonly UserContent[]): Promise<UserContent[]>
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  persist(live: Live): void
  touch(sessionId: string): void
  resumeDeferredDispatch(live: Live): void
  pauseQueue(live: Live): void
  cancel(sessionId: string, options?: { byUser?: boolean }): Promise<void>
  closeAll(
    records: readonly SessionRecord[],
    kept: boolean,
    options?: { preserveOutsideTail?: boolean; keepQueueState?: boolean },
  ): Promise<void>
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
  letGo(live: Live, restarting?: boolean): Promise<void>
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  connect(
    live: Live,
    targetMode?: string,
    options?: {
      recoverMissingHistory?: boolean
      recoverGoneWorktree?: boolean
      worktreeHintText?: string
      fallbackModel?: string
    },
  ): Promise<AgentConnection>
  abortProactiveCompact(live: Live): Promise<void>
  usesTailBaseline(harness: HarnessId): boolean
  noteOutsideTail(record: SessionRecord): Promise<void>
  save(live: Live): void
}

/** Cuts a session at a message and puts back what a failed attempt removed. */
export class Rewinds {
  constructor(private readonly host: RewindsHost) {}

  // Edit from a message: the turns from it leave the thread at once and are set aside, kept on
  // disk, until the next message cuts the agent's own session there and drops them, or Put back
  // returns them.

  /**
   * Takes the turns from `entryId` on out of the thread and hands back the message for the
   * composer, its attachments as new records; `draft` is what the composer held, for Put back.
   * What runs stops first, as for an agent switch: the turn, its subagents and background work.
   */
  async rewind(
    sessionId: string,
    entryId: string,
    draft: UserContent[],
  ): Promise<{ content: UserContent[] }> {
    this.host.assertRegistered(sessionId)
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    if (this.host.isArchived(record)) throw new HostError('restricted', t('rewind.archived'))
    if (
      this.host.historyEdits.has(sessionId) ||
      this.host.turnUndos.has(sessionId) ||
      this.host.branchSwitches.has(sessionId) ||
      this.host.isTeardownPending(sessionId)
    ) {
      throw new HostError('busy', t('rewind.starting'))
    }
    const existingLive = this.host.live.get(sessionId)
    if (
      existingLive &&
      (existingLive.prepared ||
        existingLive.first ||
        existingLive.heldFirst ||
        existingLive.closing ||
        existingLive.removing ||
        this.host.hasActiveTransition(existingLive))
    ) {
      throw new HostError('busy', t('rewind.starting'))
    }
    let live: Live | null = null
    const releaseHistoryEdit = this.host.beginExclusiveReservation(
      this.host.historyEdits,
      sessionId,
    )
    try {
      live = await this.host.revive(sessionId)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw this.host.rewindAbortedError(sessionId, live)
      }
      this.host.refreshRelease(live)
      await this.host.ensureWhole(live)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw this.host.rewindAbortedError(sessionId, live)
      }
      if (
        live.prepared ||
        live.first ||
        live.heldFirst ||
        this.host.hasActiveTransition(live, { ignoreHistoryEdit: true })
      ) {
        throw new HostError('busy', t('rewind.starting'))
      }
      const agent = this.host.deps.agents.name(live.record.agentId)
      if (!this.host.deps.agents.status(live.record.agentId).capabilities.rewind) {
        throw new HostError('restricted', t('rewind.unsupported', { agent }))
      }
      if (live.record.noRewind) throw new HostError('restricted', t('rewind.olderThread'))
      const isAgy = harnessOf(live.record.agentId) === 'antigravity'
      const editable = (): boolean => {
        const at = live!.thread.order.indexOf(entryId)
        return at >= 0 && isEditablePrompt(live!.thread, at)
      }
      if (!editable()) throw new HostError('restricted', t('rewind.notEligible'))
      const guardAgySubagentFork = async (): Promise<void> => {
        if (!isAgy) return
        const idx = live!.thread.order.indexOf(entryId)
        if (idx < 0) return
        const anchor = rewindForkAnchor(live!.thread, live!.record, idx)
        if (anchor.isFirst) return
        const sessionStart = rewindSessionStart(live!.thread, live!.record, idx)
        if (!(await this.isAgyForkRewindBlocked(live!, sessionStart))) return
        this.markNoForkRewind(live!)
        throw new HostError('restricted', t('rewind.agySubagentUnsupported', { agent }))
      }
      await guardAgySubagentFork()
      this.host.atLimit.clearRelayChain(sessionId)
      await this.stopForRewind(live)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw this.host.rewindAbortedError(sessionId, live)
      }
      const { status } = live.thread.session
      if (status === 'starting' || live.silentReplay || status === 'auth_required') {
        throw busyError(live.silentReplay ? 'starting' : status)
      }
      if (!editable()) throw new HostError('restricted', t('rewind.notEligible'))
      await guardAgySubagentFork()
      const entry = live.thread.byId[entryId] as Extract<ThreadEntry, { kind: 'user' }>
      const at = live.thread.order.indexOf(entryId)
      const anchor = rewindForkAnchor(live.thread, live.record, at)
      const point: RewindPoint = {
        ref: entry.agentRef ?? null,
        text: promptLine(entry.content),
        occurrence: promptOccurrence(live.thread, at),
        isFirst: anchor.isFirst,
        previousForkPoint: anchor.previousForkPoint,
      }
      const suffixAt = (): PositionedEntry[] =>
        live!.thread.order.slice(at).flatMap((id) => {
          const item = live!.thread.byId[id]
          const pos = live!.positions.get(id)
          return item && pos !== undefined ? [{ pos, entry: item }] : []
        })
      const previewAside = suffixAt()
      const priorBefore = live.record.rewound
      const priorCutBefore = live.setAside?.[0]?.pos
      const afterPriorBefore =
        priorBefore !== undefined &&
        priorCutBefore !== undefined &&
        previewAside[0] !== undefined &&
        previewAside[0].pos >= priorCutBefore
      // When rewinding an entry added after an already-pending cut (e.g. a failed send while
      // rewound), keep the earlier staged cut instead of trying to stage an unsent prompt.
      if (!afterPriorBefore) {
        await this.stageRewind(
          live,
          point,
          previewAside.map(({ entry: item }) => item),
        )
        if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
          throw this.host.rewindAbortedError(sessionId, live)
        }
      }
      // One plugins changed is edited as the user wrote it.
      const typed = entry.rewritten ? asWritten(entry.content, entry.rewritten) : entry.content
      const content = await this.host.composerCopy(live, typed)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        const copiedIds = attachmentIds(content)
        if (copiedIds.length > 0) void this.host.deps.attachments?.release(copiedIds)
        throw this.host.rewindAbortedError(sessionId, live)
      }
      if (
        live.thread.order.indexOf(entryId) !== at ||
        live.thread.byId[entryId] !== entry ||
        !editable()
      ) {
        const copiedIds = attachmentIds(content)
        if (copiedIds.length > 0) void this.host.deps.attachments?.release(copiedIds)
        throw new HostError('restricted', t('rewind.notEligible'))
      }
      const aside = suffixAt()
      const prior = live.record.rewound
      const priorCutPos = live.setAside?.[0]?.pos
      const afterPrior =
        prior !== undefined &&
        priorCutPos !== undefined &&
        aside[0] !== undefined &&
        aside[0].pos >= priorCutPos
      const carried = live.record.carried
      const carry =
        carried && aside.some((item) => item.entry.id === carried.entryId)
          ? carried.carry
          : prior?.carry
      // Put back restores the ending, not a continuation planned before the edit.
      const lastTurn = prior ? prior.lastTurn : live.record.lastTurn
      const stowed = lastTurn ? { ...lastTurn } : undefined
      if (stowed) {
        delete stowed.continuesAt
        delete stowed.continuesBy
        delete stowed.continuePaused
      }
      const currentUsage = live.thread.session.usage
      live.record.rewound = {
        entryId: afterPrior ? prior.entryId : entryId,
        turns: turnsFrom(live.thread, at) + (prior?.turns ?? 0),
        draft: prior?.draft ?? draft,
        used: prior ? prior.used : currentUsage && !currentUsage.pending ? currentUsage.used : null,
        point: afterPrior ? prior.point : point,
        ...(carry ? { carry } : {}),
        ...(stowed ? { lastTurn: stowed } : {}),
      }
      delete live.record.lastTurn
      this.host.atLimit.clearTimer(live.id)
      live.setAside = [...aside, ...(live.setAside ?? [])].sort((a, b) => a.pos - b.pos)
      live.setAsideDirty = true
      if (aside[0]) live.cutAt = Math.min(live.cutAt ?? aside[0].pos, aside[0].pos)
      live.failure = null
      live.historyGeneration++
      this.host.emit(live, [{ op: 'thread.truncate', id: entryId }])
      const used = usedAtEnd(live.thread)
      const usage = live.thread.session.usage
      const nextUsage =
        usage && used !== null
          ? {
              used,
              size: usage.size,
              ...(usage.autoCompactWindow !== undefined
                ? { autoCompactWindow: usage.autoCompactWindow }
                : {}),
              cost: usage.cost,
              tokens: usage.tokens,
              ...(usage.cache ? { cache: usage.cache } : {}),
            }
          : null
      if (nextUsage) live.usageVersion++
      live.lastBreakdown = null
      live.contextRevision++
      this.host.suggestions.stopSuggesting(live.id)
      this.host.decisions.resolveInboxOnContinuation(live.id, { outcome: 'Rewound in session' })
      this.host.update(live, {
        ...(live.thread.session.status === 'failed' ? { status: 'closed' } : {}),
        rewound: { turns: live.record.rewound.turns },
        ...(nextUsage ? { usage: nextUsage } : {}),
        ...(live.thread.session.suggestion ? { suggestion: null } : {}),
        ...(live.thread.session.suggestionSkippedReason ? { suggestionSkippedReason: null } : {}),
        context: undefined,
        error: null,
        updatedAt: this.host.now(),
      })
      this.host.persist(live)
      this.host.touch(live.id)
      this.host.checkpoints.checkpoint(live)
      this.host.deps.diagnostics.event(live.record.agentId, 'session rewound', live.id)
      return { content }
    } finally {
      releaseHistoryEdit()
      if (live && this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
    }
  }

  /** Stops what runs in a session an edit goes back in: its turn, subagents and its agent's session. */
  private async stopForRewind(live: Live): Promise<void> {
    this.host.pauseQueue(live)
    const turn = live.turn
    if (turn && !turn.ended) {
      const ended = new Promise<void>((resolve) => turn.ends.push(resolve))
      await this.host.cancel(live.id, { byUser: false })
      await ended
    }
    this.host.permissions.clearPermissions(live, 'cancelled')
    await this.host.closeAll(this.host.descendants(live.id, 'subagent'), true)
    await this.host.letGo(live)
    if (live.detaching) await live.detaching.catch(() => {})
    if (live.thread.session.status === 'ready') this.host.update(live, { status: 'closed' })
  }

  /**
   * Put back: the turns an edit set aside return where they were, with the context and the last
   * turn's ending they had; what the composer held before is handed back.
   */
  async putBack(sessionId: string): Promise<{ draft: UserContent[] }> {
    this.host.assertRegistered(sessionId)
    const record = this.host.recordOf(sessionId)
    if (this.host.isArchived(record)) throw new HostError('restricted', t('rewind.archived'))
    if (
      this.host.historyEdits.has(sessionId) ||
      this.host.turnUndos.has(sessionId) ||
      this.host.branchSwitches.has(sessionId) ||
      this.host.isTeardownPending(sessionId)
    ) {
      throw busyError(this.host.live.get(sessionId)?.thread.session.status ?? 'closed')
    }
    const existingLive = this.host.live.get(sessionId)
    if (
      existingLive &&
      (existingLive.closing ||
        existingLive.removing ||
        this.host.hasActiveTransition(existingLive) ||
        (existingLive.turn && !existingLive.turn.ended))
    ) {
      throw busyError(existingLive.thread.session.status)
    }
    let live: Live | null = null
    const releaseHistoryEdit = this.host.beginExclusiveReservation(
      this.host.historyEdits,
      sessionId,
    )
    try {
      live = await this.host.revive(sessionId)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw this.host.rewindAbortedError(sessionId, live)
      }
      this.host.refreshRelease(live)
      await this.host.ensureWhole(live)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw this.host.rewindAbortedError(sessionId, live)
      }
      const rewound = live.record.rewound
      const aside = live.setAside
      if (!rewound || !aside) throw new HostError('restricted', t('rewind.nothing'))
      if (
        this.host.hasActiveTransition(live, { ignoreHistoryEdit: true }) ||
        (live.turn && !live.turn.ended)
      ) {
        throw busyError(live.thread.session.status)
      }
      await this.unstageRewind(live)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw this.host.rewindAbortedError(sessionId, live)
      }
      if (live.record.rewound !== rewound || live.setAside !== aside) {
        throw new HostError('restricted', t('rewind.nothing'))
      }
      this.restoreRewoundState(live, rewound)
      const held = new Set(this.host.deps.attachments?.held(attachmentIds(rewound.draft)) ?? [])
      const draft = rewound.draft.filter(
        (item) =>
          item.type !== 'ref' || item.ref.kind !== 'attachment' || held.has(item.ref.attachment.id),
      )
      return { draft }
    } finally {
      releaseHistoryEdit()
      if (live && this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
    }
  }

  /**
   * 撤销挂起的回退态：将 `live.setAside` 中被暂存的对话条目按原位置放回，
   * 清除 `record.rewound` 与暂存状态，并恢复用量与上一轮结局。
   */
  private restoreRewoundState(live: Live, rewound: RewoundRecord): void {
    const aside = live.setAside ?? []
    if (aside.length > 0) {
      const from = aside[0]?.pos ?? live.nextPos
      // Entries added since, as a notice or failed prompt, follow the returned ones as they followed the cut.
      const later = live.thread.order.flatMap((id) => {
        const entry = live.thread.byId[id]
        const pos = live.positions.get(id)
        return entry && pos !== undefined && pos > from ? [{ pos, entry }] : []
      })
      if (later[0]) this.host.emit(live, [{ op: 'thread.truncate', id: later[0].entry.id }])
      const back = [...aside, ...later].sort((a, b) => a.pos - b.pos)
      for (const { pos, entry } of back) live.positions.set(entry.id, pos)
      this.host.emit(
        live,
        back.map(({ entry }): Patch => ({ op: 'entry.add', entry })),
      )
      live.cutAt = Math.min(live.cutAt ?? from, from)
    }
    live.setAside = null
    live.setAsideDirty = true
    delete live.record.rewound
    live.historyGeneration++
    if (rewound.lastTurn) live.record.lastTurn = rewound.lastTurn
    const usage = live.thread.session.usage
    const nextUsage =
      usage && rewound.used !== null
        ? {
            used: rewound.used,
            size: usage.size,
            ...(usage.autoCompactWindow !== undefined
              ? { autoCompactWindow: usage.autoCompactWindow }
              : {}),
            cost: usage.cost,
            tokens: usage.tokens,
            ...(usage.cache ? { cache: usage.cache } : {}),
          }
        : null
    if (nextUsage) live.usageVersion++
    live.lastBreakdown = null
    live.contextRevision++
    this.host.update(live, {
      rewound: null,
      ...(usage?.cost && live.costFromTurns ? { usage } : {}),
      ...(nextUsage ? { usage: nextUsage } : {}),
      context: undefined,
      updatedAt: this.host.now(),
    })
    this.host.persist(live)
    this.host.touch(live.id)
    this.host.checkpoints.checkpoint(live)
  }

  /**
   * 当底层智能体历史确认缺失目标回退点时，自动撤销已损坏的回退挂起态并放回原对话，
   * 避免后续每一轮发送都重复命中同一错误而卡死会话。
   */
  private async restoreFailedRewind(
    live: Live,
    record: SessionRecord,
    rewound: RewoundRecord,
  ): Promise<void> {
    await this.unstageRewind(live).catch(() => {})
    if (
      !this.host.isLiveCurrent(live.id, live) ||
      live.record !== record ||
      record.rewound !== rewound
    ) {
      return
    }
    this.restoreRewoundState(live, rewound)
  }

  pendingRewoundView(live: Live): NonNullable<SessionView['rewound']> | null {
    return live.record.rewound && !live.rewinding ? { turns: live.record.rewound.turns } : null
  }

  /**
   * Re-exposes a preserved pending rewind on the session view once no turn or rewind cut is
   * active (for example after `applyRewind` fails transiently), keeping view and record aligned.
   */
  syncPendingRewoundView(live: Live): void {
    if (!this.host.isLiveCurrent(live.id, live) || (live.turn && !live.turn.ended)) return
    const expected = this.pendingRewoundView(live)
    const current = live.thread.session.rewound ?? null
    if (current?.turns === expected?.turns && Boolean(current) === Boolean(expected)) return
    this.host.update(live, { rewound: expected })
  }

  /**
   * An agent whose cut takes back the files stages it as the edit goes back, so the files go back
   * with the turns; when that fails nothing has changed.
   */
  private async stageRewind(
    live: Live,
    point: RewindPoint,
    suffix: readonly ThreadEntry[],
  ): Promise<void> {
    const connection = await this.fileRewinder(live)
    if (!connection) return
    try {
      await connection.stageRewind!(live.record.acpSessionId, await this.host.cwdOf(live), point)
    } catch (error) {
      // A trailing turn that failed before reaching the agent has no agent history or file edits.
      if (
        error instanceof RewindPointMissingError &&
        suffix.length > 0 &&
        !hasAgentOutput(suffix) &&
        !live.record.rewound
      ) {
        return
      }
      throw agentError(error)
    }
  }

  /** Put back clears what the edit staged, so the files it took back return with the turns. */
  private async unstageRewind(live: Live): Promise<void> {
    const connection = await this.fileRewinder(live)
    if (!connection) return
    try {
      await connection.unstageRewind!(live.record.acpSessionId, await this.host.cwdOf(live))
    } catch (error) {
      throw agentError(error)
    }
  }

  /** The connection of an agent whose cut takes back the files, for a session it holds. */
  private async fileRewinder(live: Live): Promise<AgentConnection | null> {
    const { record } = live
    if (record.acpSessionId === '') return null
    if (!this.host.deps.agents.status(record.agentId).capabilities.rewindFiles) return null
    const runtime = await this.host.deps.agents.ensureReady(record.agentId)
    const { connection } = runtime
    if (
      !runtime.init.capabilities.rewindFiles ||
      !connection.stageRewind ||
      !connection.unstageRewind
    ) {
      const agent = this.host.deps.agents.name(record.agentId)
      throw new HostError('restricted', t('rewind.unsupported', { agent }))
    }
    return connection
  }

  /** Cuts the agent's own session where an edit went back to, once, before anything else reaches it. */
  applyRewind(
    live: Live,
    options?: { deferDrain?: boolean; skipDanglingProvider?: boolean },
  ): Promise<void> {
    if (!live.record.rewound) return Promise.resolve()
    live.rewinding ??= this.cutAgentSession(live, options).finally(() => {
      live.rewinding = null
      if (this.host.isLiveCurrent(live.id, live)) {
        this.host.refreshRelease(live)
        if (!options?.deferDrain) this.host.resumeDeferredDispatch(live)
      }
    })
    return live.rewinding
  }

  /**
   * The agent's session is cut before the edited message, the same one or a new one carrying on
   * with what came before; only then are the set-aside entries dropped. Transient failures keep
   * the pending rewind for Put back or another try; non-transient failures restore the set-aside
   * turns and clear the pending rewind so subsequent sends are not stuck.
   */
  private async cutAgentSession(
    live: Live,
    options?: { skipDanglingProvider?: boolean },
  ): Promise<void> {
    await this.host.ensureWhole(live)
    const { record } = live
    const rewound = record.rewound
    if (!rewound) return
    const agent = this.host.deps.agents.name(record.agentId)
    let from = record.acpSessionId
    let cut: RewoundSession = { sessionId: from }
    const skipDangling =
      options?.skipDanglingProvider === true &&
      (await this.host.providerPins.isDanglingProvider(record))
    if (skipDangling) {
      cut = { sessionId: '' }
    } else if (from !== '') {
      const runtime = await this.host.deps.agents.ensureReady(record.agentId)
      const { connection } = runtime
      if (!runtime.init.capabilities.rewind || !connection.rewindSession) {
        if (live.record === record && record.rewound === rewound) {
          await this.restoreFailedRewind(live, record, rewound)
        }
        throw new HostError(
          'restricted',
          t('rewind.failedMissing', { reason: t('rewind.unsupported', { agent }) }),
        )
      }
      let skipRewind = false
      if (connection.rewindsOpen) {
        try {
          await this.host.connect(live)
          from = record.acpSessionId
          cut = { sessionId: from }
        } catch (connectError) {
          if (
            options?.skipDanglingProvider === true &&
            harnessOf(record.agentId) === 'codex' &&
            parseCodexResumeProviderError(connectError)?.kind === 'missing'
          ) {
            skipRewind = true
            cut = { sessionId: '' }
          } else {
            throw connectError
          }
        }
      }
      if (!skipRewind && from !== '') {
        if (live.proactiveCompact) {
          await this.host.abortProactiveCompact(live)
        }
        try {
          cut = await connection.rewindSession(
            from,
            await this.host.cwdOf(live),
            rewound.point,
            record.customTitle ?? live.thread.session.title,
          )
        } catch (error) {
          const asideEntries = (live.setAside ?? []).map(({ entry }) => entry)
          // Cutting before the very first prompt always starts from a fresh empty session, so a
          // missing transcript (e.g. a first turn cancelled or hung before flushing) can cut cleanly.
          // Measure prior turns against the cut position when available so an already-cancelled
          // follow-up prompt (with `live.turn === null`) is not miscounted as a prior turn.
          const cutPos = live.setAside?.[0]?.pos
          const priorIds =
            cutPos !== undefined
              ? live.thread.order.filter((id) => (live.positions.get(id) ?? Infinity) < cutPos)
              : (() => {
                  const currentAt = live.turn?.entryId
                    ? live.thread.order.indexOf(live.turn.entryId)
                    : -1
                  return currentAt >= 0 ? live.thread.order.slice(0, currentAt) : live.thread.order
                })()
          const hasPriorTurns = priorIds.some((id) => live.thread.byId[id]?.kind === 'user')
          if (error instanceof RewindPointMissingError && !hasPriorTurns) {
            cut = { sessionId: '' }
          } else if (
            // Only treat a missing rewind point as "agent is already before this cut" when the
            // set-aside suffix has no agent-recorded output (e.g. a trailing turn that failed before
            // entering the agent's own history).
            error instanceof RewindPointMissingError &&
            asideEntries.length > 0 &&
            !hasAgentOutput(asideEntries)
          ) {
            cut = { sessionId: from }
          } else if (error instanceof RewindUnsupportedError) {
            if (
              error.reason === 'subagent' &&
              this.host.isLiveCurrent(live.id, live) &&
              live.record === record &&
              record.acpSessionId === from
            ) {
              this.markNoForkRewind(live)
            }
            if (live.record === record && record.rewound === rewound) {
              await this.restoreFailedRewind(live, record, rewound)
            }
            const mapped = agentError(error)
            throw new HostError(
              mapped.code,
              t('rewind.failedMissing', { reason: mapped.message }),
              mapped.data,
            )
          } else {
            const mapped = agentError(error)
            const preserve = shouldPreservePendingRewind(error, mapped)
            if (!preserve && live.record === record && record.rewound === rewound) {
              await this.restoreFailedRewind(live, record, rewound)
            }
            throw new HostError(
              mapped.code,
              t(preserve ? 'rewind.failed' : 'rewind.failedMissing', { reason: mapped.message }),
              mapped.data,
            )
          }
        }
      }
    }
    if (
      !this.host.isLiveCurrent(live.id, live) ||
      live.record !== record ||
      record.rewound !== rewound
    ) {
      return
    }
    const aside = new Set((live.setAside ?? []).map(({ entry }) => entry.id))
    if (record.memorySentAt && aside.has(record.memorySentAt)) {
      delete record.memorySentTo
      delete record.memorySentAt
    }
    if (cut.sessionId !== from) {
      await this.host.letGo(live)
      record.acpSessionId = cut.sessionId
      live.scope = newTurnScope()
      delete record.branchLeafId
      // The copy keeps what the session was started with, as its system prompt.
      if (cut.sessionId === '') {
        delete record.systemPromptSentTo
        delete record.memorySentTo
        delete record.suggestRoute
        delete record.noForkRewind
        this.host.frozenPrefixes.clearPromptPrefix(record)
      } else {
        if (record.systemPromptSentTo === from) record.systemPromptSentTo = cut.sessionId
        if (record.memorySentTo === from) record.memorySentTo = cut.sessionId
        if (record.promptPrefixRef?.acpSessionId === from) {
          record.promptPrefixRef = {
            ...record.promptPrefixRef,
            acpSessionId: cut.sessionId,
          }
          delete record.promptPrefixSnapshot
        } else {
          this.host.frozenPrefixes.clearPromptPrefix(record)
        }
      }
      const renamed = Object.entries(cut.refs ?? {})
      const refs = new Map(renamed)
      const patches = live.thread.order.flatMap((id): Patch[] => {
        const entry = live.thread.byId[id]
        const ref = entry?.kind === 'user' && entry.agentRef ? refs.get(entry.agentRef) : undefined
        return ref ? [{ op: 'entry.update', id, changes: { agentRef: ref } }] : []
      })
      if (patches.length > 0) this.host.emit(live, patches)
      this.host.update(live, {
        acpSessionId: cut.sessionId || null,
        ...(cut.sessionId === '' && live.thread.session.noForkRewind
          ? { noForkRewind: false }
          : {}),
        ...(live.thread.session.status === 'ready' ? { status: 'closed' } : {}),
      })
    }
    if (rewound.carry) record.carry = rewound.carry
    delete record.rewound
    live.historyGeneration++
    live.setAside = null
    live.setAsideDirty = true
    live.lastCacheSample = null
    live.compactedSinceBaseline = false
    live.contextOverflowCompactTried = false
    live.contextOverflowNoticeShown = false
    live.agyAutoCompact = createAgyAutoCompactState()
    this.host.update(live, { rewound: null, cacheDrop: null })
    if (record.acpSessionId === '') {
      delete record.outsideTail
    } else if (this.host.usesTailBaseline(harnessOf(record.agentId))) {
      await this.host.noteOutsideTail(record)
    }
    this.host.save(live)
    // A session cut to nothing gets its new one as the turn attaches, which writes it whole.
    if (record.acpSessionId) this.host.checkpoints.checkpoint(live)
    this.host.deps.diagnostics.event(record.agentId, 'session cut for an edit', live.id)
  }

  branches(sessionId: string): Promise<SessionBranchesResult> {
    return this.host.sessionBranches.branches(sessionId)
  }

  switchBranch(sessionId: string, branchId: string): Promise<SessionBranchesResult> {
    return this.host.sessionBranches.switchBranch(sessionId, branchId)
  }

  markNoForkRewind(live: Live): void {
    if (live.record.noForkRewind) return
    live.record.noForkRewind = true
    this.host.persist(live)
    this.host.update(live, { noForkRewind: true })
  }

  private async isAgyForkRewindBlocked(live: Live, sessionStart: number): Promise<boolean> {
    const id = live.record.acpSessionId
    if (id === '') return false
    if (live.record.noForkRewind) return true
    for (let i = sessionStart; i < live.thread.order.length; i++) {
      if (live.thread.byId[live.thread.order[i]!]?.kind === 'subagent') return true
    }
    if (live.setAside?.some(({ entry }) => entry.kind === 'subagent')) return true
    const connection =
      live.connection ?? this.host.deps.agents.runtime(live.record.agentId)?.connection
    if (connection?.canForkRewind) {
      const can = await this.host
        .cwdOf(live)
        .then((cwd) => connection.canForkRewind!(id, cwd))
        .catch(() => true)
      if (!can) return true
    }
    return false
  }

  /** An agent that cannot cut every session it has says which, as for an older Codex thread. */
  checkRewind(live: Live, connection: AgentConnection): void {
    const { record } = live
    const id = record.acpSessionId
    if (id === '' || record.origin === 'subagent') return
    if (connection.canRewind && !record.noRewind) {
      void this.host
        .cwdOf(live)
        .then((cwd) => connection.canRewind!(id, cwd))
        .then(
          (can) => {
            if (can || record.acpSessionId !== id || this.host.live.get(live.id) !== live) return
            record.noRewind = true
            this.host.persist(live)
            this.host.update(live, { noRewind: true })
          },
          (error: unknown) => {
            this.host.deps.diagnostics.log(
              'warn',
              `Could not ask whether session ${live.id} can be cut: ${(error as Error).message}`,
            )
          },
        )
    }
    if (connection.canForkRewind && !record.noForkRewind) {
      void this.host
        .cwdOf(live)
        .then((cwd) => connection.canForkRewind!(id, cwd))
        .then(
          (can) => {
            if (can || record.acpSessionId !== id || this.host.live.get(live.id) !== live) return
            this.markNoForkRewind(live)
          },
          (error: unknown) => {
            this.host.deps.diagnostics.log(
              'warn',
              `Could not ask whether session ${live.id} can fork-rewind: ${(error as Error).message}`,
            )
          },
        )
    }
  }
}
