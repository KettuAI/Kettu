// Antigravity conversations that no longer answer.

import { harnessOf } from '@shared/thread'
import { agentError } from '../agent-manager/errors'
import {
  agyModelOptionOf,
  isValidAgyModelId,
  pickFallbackAgyModel,
  isAgyPoisonedModelError,
} from '../acp/agy-model'
import { type AgentConnection, AgentRequestError } from '../connection'
import { isContextOverflowError } from '../context-overflow'
import { isOutOfCredit } from '../out-of-credit'
import type { Live, Turn } from './live'
import type { SessionManagerDeps } from './deps'

/** What it needs of the session manager. */
export interface AgyPoisonHost {
  readonly deps: SessionManagerDeps
  canReopen(live: Live): boolean
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  stopped(): boolean
  retract(live: Live, entryIds: readonly string[]): void
  detachStale(live: Live): Promise<void>
}

/** Lets go of an Antigravity conversation that fails before every prompt. */
export class AgyPoison {
  constructor(private readonly host: AgyPoisonHost) {}

  /**
   * 回收因启动模型表为空或模型查找失败而毒化的 Antigravity（`agy acp`）子进程连接：
   * 仅在当前无活跃后台工作/子代理时断开并关闭底层会话子进程，确保下次发送或重试拉起全新进程。
   */
  /** Returns true when a poisoned native Antigravity connection can be evicted right now. */
  canEvictPoisonedAgyNow(live: Live): boolean {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return false
    if (!this.host.canReopen(live)) return false
    return !live.background && live.scheduled === 0 && this.host.workingSubagents(live).length === 0
  }

  /**
   * Returns true when a native Antigravity connection is confirmed poisoned before prompting.
   * Distinguishes confirmed poison (connection poison signal, broken model option, or a poisoned
   * reattach from `attachStored`) from minimal connections returning an empty config on `newSession`.
   */
  hasConfirmedPrePromptAgyPoison(
    live: Live,
    connection: AgentConnection,
    hadConnectionBeforeConnect: boolean,
  ): boolean {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return false
    if (!live.agyPoisonedProcess) return false
    if (!hadConnectionBeforeConnect) return true
    if (connection.isAgySessionPoisoned?.(live.record.acpSessionId) === true) return true
    const modelOption = agyModelOptionOf(live.thread.session.config)
    return (
      modelOption !== undefined &&
      !isValidAgyModelId(modelOption.value) &&
      pickFallbackAgyModel(modelOption) === null
    )
  }

  /** Returns true when a native Antigravity session hit a poisoned model table error. */
  isPoisonedAgyTurnError(live: Live, error: unknown): boolean {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return false
    const mapped = agentError(error)
    if (mapped.code === 'auth_required' || mapped.code === 'agent_unavailable') return false
    if (isOutOfCredit(mapped) || isContextOverflowError(mapped) || isContextOverflowError(error)) {
      return false
    }
    return (
      live.agyPoisonedProcess ||
      isAgyPoisonedModelError(error) ||
      isAgyPoisonedModelError(mapped.message) ||
      live.connection?.isAgySessionPoisoned?.(live.record.acpSessionId) === true
    )
  }

  /** Clears any active poisoned-process backoff timer on `turn`. */
  abortAgyPoisonRetryWait(turn: Turn): void {
    const abort = turn.agyPoisonRetryAbort
    if (!abort) return
    turn.agyPoisonRetryAbort = null
    abort()
  }

  /**
   * Waits for `delayMs` before retrying a turn whose poisoned Antigravity process was evicted.
   * Resolves to `false` immediately if the turn is cancelled, ended, closed, or the host stops.
   */
  waitForAgyPoisonRetry(live: Live, turn: Turn, delayMs: number): Promise<boolean> {
    if (
      this.host.stopped() ||
      turn.ended ||
      turn.cancelRequested ||
      live.closing ||
      live.removing ||
      live.turn !== turn
    ) {
      return Promise.resolve(false)
    }
    if (delayMs <= 0) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (turn.agyPoisonRetryAbort === abort) turn.agyPoisonRetryAbort = null
        resolve(ok)
      }
      const abort = (): void => finish(false)
      const timer = setTimeout(() => finish(true), delayMs)
      timer.unref?.()
      turn.agyPoisonRetryAbort = abort
    })
  }

  /**
   * Removes an intermediate error notice attached to a retried poisoned-process turn error so
   * auto-retry leaves no stale error card when a subsequent attempt succeeds.
   */
  clearAgyPoisonRetryNotice(live: Live, turn: Turn, error: unknown): void {
    const noticeId = error instanceof AgentRequestError ? error.noticeId : null
    if (!noticeId) return
    const entry = live.thread.byId[noticeId]
    if (entry?.kind !== 'notice' || entry.severity !== 'error') return
    const noticeIdx = live.thread.order.indexOf(noticeId)
    if (noticeIdx < 0) return
    if (turn.entryId !== null) {
      const turnIdx = live.thread.order.indexOf(turn.entryId)
      if (turnIdx >= 0 && noticeIdx <= turnIdx) return
    }
    this.host.retract(live, [noticeId])
  }

  async evictPoisonedAgySession(live: Live, reason: string): Promise<void> {
    if (live.record.provider || harnessOf(live.record.agentId) !== 'antigravity') return
    live.agyPoisonedProcess = false
    if (!this.host.canReopen(live)) return
    const canDetachNow =
      !live.background && live.scheduled === 0 && this.host.workingSubagents(live).length === 0
    if (!canDetachNow) {
      if (live.connection) live.releaseAfterIdle = reason
      return
    }
    const agentId = live.record.agentId
    const runtime = this.host.deps.agents.runtime(agentId)
    const hadCloseSession = runtime?.init.capabilities.closeSession === true
    if (live.connection) {
      this.host.deps.diagnostics.log(
        'warn',
        `Session ${live.id} (${agentId}): evicting poisoned agy acp connection (${reason})`,
      )
      this.host.deps.diagnostics.event(
        agentId,
        'agy poisoned process evicted',
        `${live.id}: ${reason}`,
      )
      await this.host.detachStale(live)
    } else if (live.detaching) {
      await live.detaching.catch(() => {})
    }
    if (!hadCloseSession) {
      await this.host.deps.agents.recycleUnhealthy?.(agentId, reason).catch(() => {})
    }
  }
}
