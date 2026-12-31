// Restarting an agent under its session.

import type { SessionView, Patch, AgentId } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { agentError } from '../agent-manager/errors'
import { type AgentConnection, AgentRequestError } from '../connection'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live, PendingRestart, ToolNames } from './live'
import type { SessionManagerDeps, SessionTimings } from './deps'
import { RESTART_CHECK_MS } from './constants'
import { busyError, unknownSession } from './notices'
import { toolChange } from './tool-names'
import type { LibraryChanges } from './library-changes'

/** What it needs of the session manager. */
export interface SessionRestartsHost {
  readonly libraryChanges: LibraryChanges
  readonly deps: SessionManagerDeps
  readonly now: () => number
  readonly live: Map<string, Live>
  readonly timings: SessionTimings
  recordOf(sessionId: string): SessionRecord
  refuseIfCannotSend(sessionId: string, options?: { allowRecoverGoneWorktree?: boolean }): void
  refuseIfClosing(sessionId: string): void
  revive(sessionId: string): Promise<Live>
  isLiveCurrent(sessionId: string, live: Live): boolean
  waitsForWorktree(live: Live): boolean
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
  blockingWaitingCount(live: Live): number
  cancel(sessionId: string, options?: { byUser?: boolean }): Promise<void>
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  drainQueue(live: Live, chosen?: boolean): void
  resumeDeferredDispatch(live: Live): void
  refreshRelease(from: Live): void
  isTeardownPending(sessionId: string): boolean
  beginHandoff(live: Live): { token: symbol; generation: number }
  isHandoffOwned(live: Live, token: symbol, generation: number): boolean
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
  pauseQueue(live: Live): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  nextId(live: Live, prefix?: string): string
  persist(live: Live): void
  descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[]
  closeAll(
    records: readonly SessionRecord[],
    kept: boolean,
    options?: { preserveOutsideTail?: boolean; keepQueueState?: boolean },
  ): Promise<void>
  letGo(live: Live, restarting?: boolean): Promise<void>
}

/** Restarts a session when what its agent started with has changed. */
export class SessionRestarts {
  /** The process a restart ended, by session, until it is gone; the next attach waits for it. */
  private readonly exiting = new Map<string, Promise<void>>()

  constructor(private readonly host: SessionRestartsHost) {}

  /** The user goes on with the old extensions: this change is not mentioned again. */
  dismissRestartHint(sessionId: string): void {
    this.host.libraryChanges.dismissHint(sessionId)
  }

  /** A Bot's list or its switch changed: its open sessions take the new set. */
  botToolsChanged(): void {
    this.host.libraryChanges.changed()
  }

  /** Why the agent's sessions cannot be restarted, as far as its running process tells. */
  restartRefusal(agentId: AgentId): string | null {
    const caps = this.host.deps.agents.runtime(agentId)?.init.capabilities
    if (!caps || (caps.closeSession && (caps.resumeSession || caps.loadSession))) return null
    return t('session.restart.unsupported', { agent: this.host.deps.agents.name(agentId) })
  }

  /**
   * Ends the session's agent and opens the same session again, so it starts with the extensions
   * as they are now. Resolves once accepted; the view tells how it goes and a line in the thread
   * how it went. While something runs, `now` stops it and `afterTurn` waits for the turn's end.
   * From the turn's end until the agent is back, messages wait in the queue.
   */
  async restart(sessionId: string, when: 'now' | 'afterTurn'): Promise<void> {
    const record = this.host.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.restart.subagent'))
    }
    this.host.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    this.host.refuseIfClosing(sessionId)
    const { agentId } = record
    if (!this.host.deps.agents.has(agentId))
      throw invalidParams(t('agent.unknown', { agent: agentId }))
    this.host.deps.agents.assertEnabled(agentId)
    const refusal = this.restartRefusal(agentId)
    if (refusal !== null) throw new HostError('restricted', refusal)
    const live = await this.host.revive(sessionId)
    this.host.refuseIfClosing(sessionId)
    const { status, queuePaused } = live.thread.session
    if (!this.host.isLiveCurrent(sessionId, live)) throw busyError(status)
    let pending = live.restart
    if (pending) {
      if (pending.running || pending.now || when !== 'now') return
    } else {
      if (
        status === 'starting' ||
        !live.saved ||
        live.prepared ||
        live.opening ||
        live.first ||
        live.heldFirst ||
        this.host.waitsForWorktree(live) ||
        this.host.hasActiveTransition(live)
      ) {
        throw busyError(status)
      }
      pending = {
        running: false,
        now: false,
        unpause: false,
        sendNext: false,
        timer: setInterval(() => this.startRestart(live), RESTART_CHECK_MS),
        since: this.host.now(),
      }
      pending.timer?.unref?.()
      live.restart = pending
    }
    this.showRestart(live)
    if (when === 'now') {
      pending.now = true
      pending.since = this.host.now()
      if (live.turn || live.agentTurn || this.host.blockingWaitingCount(live) > 0) {
        pending.unpause = !queuePaused
        try {
          await this.host.cancel(sessionId, { byUser: false })
        } catch (error) {
          this.dropRestart(live, pending)
          throw error
        }
      }
    }
    this.restartSoon(live)
  }

  /** Takes back a restart that still waits; one under way goes on. */
  cancelRestart(sessionId: string): void {
    const live = this.host.live.get(sessionId)
    if (!live) return void this.host.recordOf(sessionId)
    if (live.restart && !live.restart.running) this.dropRestart(live, live.restart)
  }

  private showRestart(live: Live): void {
    const { restart } = live
    const state = restart ? (restart.running ? 'running' : 'waiting') : null
    if ((live.thread.session.restart ?? null) === state) return
    this.host.update(live, { restart: state })
    this.host.touch(live.id)
  }

  /** The restart is over or taken back: what waited for it goes on. */
  private dropRestart(live: Live, restart: PendingRestart): void {
    if (restart.timer) clearInterval(restart.timer)
    restart.timer = null
    if (live.restart !== restart) return
    live.restart = null
    if (this.host.live.get(live.id) !== live) return
    // What waited starts first: seen idle in between, a Bot's work would count as over.
    if (restart.sendNext && !live.turn) this.host.drainQueue(live, true)
    this.host.resumeDeferredDispatch(live)
    this.showRestart(live)
    this.host.refreshRelease(live)
  }

  /** Whether a restart due sends waiting messages, so what the session does is not over. */
  goesOnAfterRestart(live: Live): boolean {
    const { restart } = live
    const { queue, queuePaused } = live.thread.session
    if (!restart || queue.length === 0) return false
    return !queuePaused || restart.unpause || restart.sendNext
  }

  /** Whether the session's next turn waits for a restart; a running turn takes messages as ever. */
  restartHoldsTurns(live: Live): boolean {
    return live.restart !== null && !live.turn
  }

  restartSoon(live: Live): void {
    if (live.restart && !live.restart.running) queueMicrotask(() => this.startRestart(live))
  }

  /** Starts a waiting restart once nothing runs that it would cut. */
  private startRestart(live: Live): void {
    const { restart } = live
    if (!restart || restart.running) return
    if (!this.host.isLiveCurrent(live.id, live)) return this.dropRestart(live, restart)
    // Its turn was stopped, but the agent goes on by itself or asks again: it ends with the agent.
    const overdue =
      restart.now && this.host.now() - restart.since > this.host.timings.cancelFallbackMs
    if (
      live.turn ||
      live.applyingPendingSwitch ||
      live.deliveringInterSession ||
      this.host.hasActiveTransition(live) ||
      this.host.isTeardownPending(live.id) ||
      (!overdue && (live.agentTurn || this.host.blockingWaitingCount(live) > 0))
    ) {
      return
    }
    restart.running = true
    if (restart.timer) clearInterval(restart.timer)
    restart.timer = null
    void this.runRestart(live, restart)
  }

  private async runRestart(live: Live, restart: PendingRestart): Promise<void> {
    const { agentId } = live.record
    const handoff = this.host.beginHandoff(live)
    const owned = (): boolean => this.host.isHandoffOwned(live, handoff.token, handoff.generation)
    this.showRestart(live)
    try {
      const before = this.host.deps.mcp?.toolNames?.(live.id) ?? null
      await this.host.deps.agents.ensureReady(agentId)
      const refusal = this.restartRefusal(agentId)
      if (refusal !== null) throw new HostError('restricted', refusal)
      if (!owned()) return
      await this.endForRestart(live)
      if (!owned()) return
      // A session that has none of the agent's yet, or whose worktree is gone, gets it with its
      // next message.
      if (live.record.acpSessionId !== '' && live.record.worktree?.removed !== 'branch') {
        await this.host.connect(live, undefined, { recoverMissingHistory: false })
      }
      if (!owned()) return
      this.host.update(live, {
        status: live.connection ? 'ready' : 'closed',
        error: null,
        ...(restart.unpause ? { queuePaused: false } : {}),
      })
      this.addRestartLine(live, before)
      this.host.deps.diagnostics.event(agentId, 'session restarted', live.id)
    } catch (error) {
      if (!owned()) return
      this.host.deps.diagnostics.log(
        'warn',
        `Could not restart session ${live.id}: ${(error as Error).message}`,
      )
      // It stays closed, so the next message opens it as it does any other session.
      this.host.update(live, { status: live.connection ? 'ready' : 'closed', error: null })
      this.host.pauseQueue(live)
      restart.sendNext = false
      this.host.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.host.nextId(live),
            severity: 'warning',
            title: t('notice.restartFailed.title'),
            description: t('notice.restartFailed.description', {
              reason: agentError(error).message,
            }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
    } finally {
      if (live.handoff === handoff.token) live.handoff = null
      if (this.host.live.get(live.id) === live && live.saved) this.host.persist(live)
      this.dropRestart(live, restart)
    }
  }

  /** Ends the session's agent and its subagents; throws while the old process may still write. */
  private async endForRestart(live: Live): Promise<void> {
    const prev = live.detaching
    const tracked = (async () => {
      if (prev) await prev.catch(() => {})
      const children = this.host.descendants(live.id, 'subagent')
      if (children.length > 0) await this.host.closeAll(children, true).catch(() => {})
      await this.host.letGo(live, true)
    })()
    // An attach meanwhile waits for it.
    live.detaching = tracked
    try {
      await tracked
    } finally {
      if (live.detaching === tracked) live.detaching = null
    }
  }

  /** Closes the agent's session and waits until its process is gone, not only told to go. */
  async closeForRestart(
    live: Live,
    connection: AgentConnection,
    acpSessionId: string,
  ): Promise<void> {
    const exit = connection
      .closeSession(acpSessionId, { waitExit: true })
      .catch((error: unknown) => {
        // One the agent no longer has open is closed already.
        if (connection.isClosed) return
        if (error instanceof AgentRequestError && unknownSession(error)) return
        throw error
      })
    this.exiting.set(live.id, exit)
    const over = (): void => {
      if (this.exiting.get(live.id) === exit) this.exiting.delete(live.id)
    }
    exit.then(over, over)
    await this.waitForExit(live)
  }

  /**
   * Waits for the process a restart ended, since two may not write one session. Throws after a
   * while, and the next try waits again.
   */
  async waitForExit(live: Live): Promise<void> {
    const exit = this.exiting.get(live.id)
    if (!exit) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new HostError(
              'busy',
              t('session.restart.stillExiting', {
                agent: this.host.deps.agents.name(live.record.agentId),
              }),
            ),
          ),
        this.host.timings.restartExitMs,
      )
      timer.unref?.()
    })
    try {
      await Promise.race([exit, late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** The line in the thread that says the session was restarted. */
  private addRestartLine(live: Live, before: ToolNames | null): void {
    const id = this.host.nextId(live)
    const description = toolChange(before, this.host.deps.mcp?.toolNames?.(live.id) ?? null)
    this.host.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id,
          severity: 'info',
          title: t('notice.restarted.title'),
          ...(description ? { description } : {}),
          restarted: true,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    live.restartLine = description === null && before ? { id, before } : null
  }

  /** A server the restart added lists its tools once the agent uses it: the line takes them then. */
  fillRestartLine(live: Live): void {
    const line = live.restartLine
    if (!line) return
    const description = toolChange(line.before, this.host.deps.mcp?.toolNames?.(live.id) ?? null)
    if (description === null) return
    live.restartLine = null
    if (description === '' || live.thread.byId[line.id]?.kind !== 'notice') return
    this.host.emit(live, [{ op: 'entry.update', id: line.id, changes: { description } }])
  }
}
