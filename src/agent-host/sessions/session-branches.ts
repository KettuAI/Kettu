// The branches of a session's repository.

import type { SessionBranchesResult } from '@shared/agent-host'
import type { SessionView, ConfigOption } from '@shared/thread'
import type { SessionProviderLaunchSpec } from '../providers/adapters'
import { agentError } from '../agent-manager/errors'
import type { AgentRuntime } from '../agent-manager/deps'
import type { SessionOptions, AgentConnection } from '../connection'
import { HostError } from '../errors'
import { t } from '../i18n'
import { createAgyAutoCompactState } from '../acp/agy-compact'
import type { SessionRecord } from '../storage'
import type { StoredOrigin } from '../threads/origins'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { workDir } from './worktree-records'
import { busyError } from './notices'
import type { Replays, BeforeReplay } from './replays'
import type { Suggestions } from './suggestions'

/** What it needs of the session manager. */
export interface SessionBranchesHost {
  readonly deps: SessionManagerDeps
  readonly branchSwitches: Map<string, Promise<void>>
  readonly live: Map<string, Live>
  readonly historyEdits: Map<string, Promise<void>>
  readonly turnUndos: Map<string, Promise<void>>
  readonly replays: Replays
  readonly suggestions: Suggestions
  readonly now: () => number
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
  refreshRelease(from: Live): void
  cwdOf(live: Live, options?: { recoverGone?: boolean; hintText?: string }): Promise<string>
  attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    options?: { freshPrefix?: boolean; aside?: boolean },
  ): Promise<SessionOptions>
  keptOrigins(sessionId: string): Promise<StoredOrigin[]>
  attach(live: Live, connection: AgentConnection): void
  update(live: Live, changes: Partial<SessionView>): void
  adoptBridgeLease(live: Live, launch?: SessionProviderLaunchSpec): void
  opened(
    live: Live,
    config: ConfigOption[],
    modelLevels?: Record<string, ConfigOption | null>,
    modelSpeeds?: Record<string, ConfigOption | null>,
  ): void
  flushPatches(live: Live): void
  persist(live: Live): void
  touch(sessionId: string): void
  checkpoint(live: Live, options?: { afterShutdown?: boolean; final?: boolean }): void
  resumeDeferredDispatch(live: Live): void
}

/** Lists the branches and switches between them. */
export class SessionBranches {
  constructor(private readonly host: SessionBranchesHost) {}

  // Native session branches (Pi): browse and switch between branches inside the same session ID.

  /** Reads the native branch tree of a session, whether currently live or closed on disk. */
  async branches(sessionId: string): Promise<SessionBranchesResult> {
    this.host.assertRegistered(sessionId)
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('branch.subagent'))
    }
    const agent = this.host.deps.agents.name(record.agentId)
    if (!this.host.deps.agents.status(record.agentId).capabilities.branches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    if (record.acpSessionId === '') {
      return { activeLeafId: null, branchCount: 0, hasBranches: false, nodes: [] }
    }
    const runtime = await this.host.deps.agents.ensureReady(record.agentId)
    const { connection } = runtime
    if (!runtime.init.capabilities.branches || !connection.listBranches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    try {
      return await connection.listBranches(
        record.acpSessionId,
        workDir(record),
        record.branchLeafId,
      )
    } catch (error) {
      throw agentError(error)
    }
  }

  /**
   * Switches a session's active native branch to `branchId`, rebuilds Kettu's thread history from
   * the newly active root-to-leaf path, persists the selection for future reopen/reconnect, and
   * broadcasts the updated thread to all connected clients. Strictly blocked while running or busy.
   */
  async switchBranch(sessionId: string, branchId: string): Promise<SessionBranchesResult> {
    this.host.assertRegistered(sessionId)
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('branch.subagent'))
    }
    if (this.host.isArchived(record)) {
      throw new HostError('restricted', t('branch.archived'))
    }
    const agent = this.host.deps.agents.name(record.agentId)
    if (!this.host.deps.agents.status(record.agentId).capabilities.branches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    if (this.host.branchSwitches.has(sessionId) || this.host.live.get(sessionId)?.switchingBranch) {
      throw new HostError('busy', t('branch.switching'))
    }
    if (
      this.host.historyEdits.has(sessionId) ||
      this.host.turnUndos.has(sessionId) ||
      this.host.isTeardownPending(sessionId)
    ) {
      throw new HostError('busy', t('branch.starting'))
    }
    const existingLive = this.host.live.get(sessionId)
    if (
      existingLive &&
      (existingLive.closing ||
        existingLive.removing ||
        existingLive.prepared ||
        existingLive.first ||
        existingLive.heldFirst ||
        this.host.hasActiveTransition(existingLive))
    ) {
      throw new HostError('busy', t('branch.starting'))
    }

    let live: Live | null = null
    let before: BeforeReplay | null = null
    let replay: ReturnType<Replays['begin']> | undefined
    let attach: SessionOptions | undefined
    const releaseBranchSwitch = this.host.beginExclusiveReservation(
      this.host.branchSwitches,
      sessionId,
    )
    try {
      live = await this.host.revive(sessionId)
      if (!this.host.isLiveCurrent(sessionId, live)) {
        throw busyError(live.thread.session.status)
      }
      if (this.host.isArchived(live.record)) {
        throw new HostError('restricted', t('branch.archived'))
      }
      if (live.switchingBranch) {
        throw new HostError('busy', t('branch.switching'))
      }
      if (
        live.prepared ||
        live.first ||
        live.heldFirst ||
        this.host.hasActiveTransition(live, { ignoreBranchSwitch: true })
      ) {
        throw new HostError('busy', t('branch.starting'))
      }
      if (live.record.rewound) {
        throw new HostError('restricted', t('branch.rewound'))
      }
      const status = live.thread.session.status
      if (
        (live.turn && !live.turn.ended) ||
        status === 'running' ||
        status === 'awaiting_permission' ||
        status === 'starting' ||
        live.silentReplay ||
        live.permissions.size > 0
      ) {
        throw new HostError('busy', t('branch.running'))
      }
      if (status === 'auth_required') throw busyError(status)
      if (live.record.acpSessionId === '') {
        throw new HostError('restricted', t('branch.starting'))
      }

      live.switchingBranch = true
      this.host.refreshRelease(live)
      const runtime = await this.host.deps.agents.ensureReady(live.record.agentId)
      const { connection } = runtime
      if (!runtime.init.capabilities.branches || !connection.switchBranch) {
        throw new HostError('restricted', t('branch.unsupported', { agent }))
      }
      const cwd = await this.host.cwdOf(live)
      attach = await this.host.attachOptions(live.id, live.record, runtime)
      const keptOrigins = await this.host.keptOrigins(live.id)
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw busyError(live.thread.session.status)
      }
      if (live.connection !== connection) this.host.attach(live, connection)
      replay = this.host.replays.begin(live)
      attach = { ...attach, signal: replay.signal }
      const { setup, branches } = await connection.switchBranch(
        live.record.acpSessionId,
        cwd,
        branchId,
        attach,
        () => {
          if (!live || !this.host.isLiveCurrent(sessionId, live)) return
          before = this.host.replays.remember(live)
          // Drop prior replay keeper so Kettu-only entries from the previous branch are not grafted
          // onto the newly active branch.
          live.keeper = null
          live.replayWorkflowResults = null
          live.replayPlanItems = null
          live.replayCompactions = null
          live.replayUserTurns = 0
          this.host.update(live, { lastRequest: null })
          this.host.replays.prepare(live, connection)
        },
      )
      if (!this.host.isLiveCurrent(sessionId, live) || this.host.isArchived(live.record)) {
        throw busyError(live.thread.session.status)
      }
      this.host.adoptBridgeLease(live, attach.providerLaunch)
      this.host.replays.finish(live, true, keptOrigins)
      before = null
      this.host.opened(live, setup.config)
      live.record.branchLeafId = branches.activeLeafId
      live.historyGeneration++
      delete live.record.lastTurn
      delete live.record.memorySentTo
      delete live.record.memorySentAt
      live.lastCacheSample = null
      live.compactedSinceBaseline = false
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.agyAutoCompact = createAgyAutoCompactState()
      live.lastBreakdown = null
      live.failure = null
      this.host.suggestions.stopSuggesting(live.id)
      this.host.update(live, {
        status: 'ready',
        error: null,
        suggestion: null,
        cacheDrop: null,
        context: undefined,
        updatedAt: this.host.now(),
      })
      this.host.flushPatches(live)
      this.host.persist(live)
      this.host.touch(live.id)
      this.host.checkpoint(live)
      this.host.deps.diagnostics.event(live.record.agentId, 'session branch switched', live.id)
      return branches
    } catch (error) {
      attach?.providerLaunch?.bridgeLease?.release()
      if (live && before) this.host.replays.abandon(live, before)
      if (error instanceof HostError) throw error
      const mapped = agentError(error)
      throw new HostError(mapped.code, t('branch.failed', { reason: mapped.message }), mapped.data)
    } finally {
      if (live) live.switchingBranch = false
      replay?.end()
      releaseBranchSwitch()
      if (live && this.host.isLiveCurrent(sessionId, live)) {
        this.host.refreshRelease(live)
        this.host.resumeDeferredDispatch(live)
      }
    }
  }
}
