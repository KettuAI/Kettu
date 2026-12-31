// Turns that fix a pull request with nobody watching.

import { randomUUID } from 'node:crypto'
import type {
  SessionStatus,
  UserContent,
  FromSession,
  FromDevice,
  FromChannel,
  AgentId,
  SessionProviderView,
} from '@shared/thread'
import type { CommentBatchMessage } from '@shared/artifact-comments'
import { t } from '../i18n'
import { pathKey } from '../paths'
import { askingModeForScope } from '../routines/scope'
import type { SessionRecord, JsonFileSaveOptions } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { STEP_SCOPE } from './constants'
import { workDir } from './worktree-records'
import type { ProviderPins } from './provider-pins'

/** What it needs of the session manager. */
export interface AutoFixTurnsHost {
  readonly autoFixTurnTimers: Map<string, ReturnType<typeof setTimeout>>
  readonly autoFixTurnWaits: Map<string, (outcome: { ok: boolean; error: string | null }) => void>
  readonly deps: SessionManagerDeps
  readonly live: Map<string, Live>
  readonly now: () => number
  readonly providerPins: ProviderPins
  readonly autoFixSessions: Set<string>
  stopped(): boolean
  makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live
  addPrompt(
    live: Live,
    content: UserContent[],
    now: number,
    from?: FromSession,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    language?: string,
    channel?: FromChannel,
    options?: { deferTouch?: boolean; commentBatch?: CommentBatchMessage },
  ): string
  touch(sessionId: string): void
  cancel(sessionId: string, options?: { byUser?: boolean }): Promise<void>
  startNew(live: Live): Promise<void>
  closeAll(
    records: readonly SessionRecord[],
    kept: boolean,
    options?: { preserveOutsideTail?: boolean; keepQueueState?: boolean },
  ): Promise<void>
  has(sessionId: string): boolean
  forget(sessionId: string, prepared?: boolean, deferActivityRefresh?: boolean): void
  saveIndex(dirtyIds?: string | readonly string[], options?: JsonFileSaveOptions): void
  removeThreads(sessionIds: string[]): void
}

/** Runs a fix turn to its end or its time limit. */
export class AutoFixTurns {
  constructor(private readonly host: AutoFixTurnsHost) {}

  resolveAutoFixTurn(sessionId: string, outcome: { ok: boolean; error: string | null }): void {
    const timer = this.host.autoFixTurnTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.host.autoFixTurnTimers.delete(sessionId)
    }
    const resolve = this.host.autoFixTurnWaits.get(sessionId)
    if (!resolve) return
    this.host.autoFixTurnWaits.delete(sessionId)
    resolve(outcome)
  }

  hasActiveWritesInProject(projectPath: string): boolean {
    const targetKey = pathKey(projectPath, this.host.deps.platform)
    for (const live of this.host.live.values()) {
      if (!live.turn) continue
      if (pathKey(workDir(live.record), this.host.deps.platform) === targetKey) {
        return true
      }
    }
    return false
  }

  /**
   * Starts a headless workspace-scoped session for PR AutoFix and awaits its first turn outcome.
   */
  async runAutoFixTurn(params: {
    agentId: AgentId
    projectPath: string
    title: string
    prompt: string
    provider?: SessionProviderView | null
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<{ ok: boolean; sessionId: string | null; error: string | null }> {
    const { agents, projects } = this.host.deps
    if (this.host.stopped() || params.signal?.aborted) {
      return { ok: false, sessionId: null, error: 'AutoFix run cancelled' }
    }
    if (!agents.has(params.agentId)) {
      return { ok: false, sessionId: null, error: t('agent.unknown', { agent: params.agentId }) }
    }
    agents.assertEnabled(params.agentId)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (this.host.stopped() || params.signal?.aborted) {
      return { ok: false, sessionId: null, error: 'AutoFix run cancelled' }
    }
    const now = this.host.now()
    const resolvedProvider = this.host.providerPins.resolveInitialProvider(
      params.agentId,
      params.provider,
    )
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      title: params.title,
      titleSource: 'given',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'task',
      description: null,
      branch: null,
      ...(resolvedProvider.provider ? { provider: resolvedProvider.provider } : {}),
      ...(resolvedProvider.explicitOfficial ? { explicitOfficial: true as const } : {}),
    }
    const live = this.host.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.routineScope = STEP_SCOPE
    live.routineMode = askingModeForScope(params.agentId, STEP_SCOPE.level)
    live.startedMode =
      live.routineMode === null
        ? { starter: null, wanted: null, scope: 'cross-scope', ceiling: null }
        : null
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    const entryId = this.host.addPrompt(live, content, now, undefined, undefined, undefined, true)
    live.first = { content, entryId, kettu: true }
    this.host.touch(live.id)

    this.host.autoFixSessions.add(live.id)
    const waitTurn = new Promise<{ ok: boolean; error: string | null }>((resolve) => {
      this.host.autoFixTurnWaits.set(live.id, resolve)
    })

    const timeoutMs = params.timeoutMs ?? 10 * 60_000
    const timeoutTimer = setTimeout(() => {
      live.closing = true
      this.resolveAutoFixTurn(live.id, { ok: false, error: 'AutoFix agent turn timed out' })
      void this.host.cancel(live.id, { byUser: false }).catch(() => {})
    }, timeoutMs)
    timeoutTimer.unref?.()
    this.host.autoFixTurnTimers.set(live.id, timeoutTimer)

    const onAbort = (): void => {
      live.closing = true
      this.resolveAutoFixTurn(live.id, { ok: false, error: 'AutoFix run cancelled' })
      void this.host.cancel(live.id, { byUser: false }).catch(() => {})
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (params.signal?.aborted) {
        live.closing = true
        return { ok: false, sessionId: live.id, error: 'AutoFix run cancelled' }
      }
      let earlyOutcome: { ok: boolean; error: string | null } | null = null
      try {
        earlyOutcome = await Promise.race([this.host.startNew(live).then(() => null), waitTurn])
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.resolveAutoFixTurn(live.id, { ok: false, error: message })
        return {
          ok: false,
          sessionId: live.id,
          error: message,
        }
      }
      if (earlyOutcome !== null) {
        return { ...earlyOutcome, sessionId: live.id }
      }

      const active = this.host.live.get(live.id)
      if (
        this.host.stopped() ||
        params.signal?.aborted ||
        !active ||
        active.thread.session.queuePaused ||
        !active.turn
      ) {
        const reason = params.signal?.aborted
          ? 'AutoFix run cancelled'
          : 'AutoFix session could not start turn'
        this.resolveAutoFixTurn(live.id, { ok: false, error: reason })
        if (active?.turn) {
          void this.host.cancel(live.id, { byUser: false }).catch(() => {})
        }
      }

      const outcome = await waitTurn
      return { ...outcome, sessionId: live.id }
    } finally {
      params.signal?.removeEventListener('abort', onAbort)
      this.host.autoFixSessions.delete(live.id)
      const timer = this.host.autoFixTurnTimers.get(live.id)
      if (timer) {
        clearTimeout(timer)
        this.host.autoFixTurnTimers.delete(live.id)
      }
      this.host.autoFixTurnWaits.delete(live.id)
      if (!this.host.stopped()) {
        if (this.host.live.has(live.id)) {
          await this.host.closeAll([live.record], false).catch(() => {})
        }
        if (this.host.has(live.id)) {
          this.host.forget(live.id)
          this.host.saveIndex([])
          this.host.removeThreads([live.id])
        }
      }
    }
  }
}
