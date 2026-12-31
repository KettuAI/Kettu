// Noticing a turn that went silent.

import type { SessionView, TurnWaitState } from '@shared/thread'
import type { AgentConnection, PromptResult } from '../connection'
import { t } from '../i18n'
import type { RunningTurns } from './running-turns'
import type { MapperEffect } from '../session-updates'
import type { ResponseStep } from '@shared/turn-phase'
import type { Live, Turn, SilentStallState } from './live'
import type { SessionTimings, SessionManagerDeps } from './deps'
import { retryWaitState } from './model-retry'
import { hasBlockingThreadEntryForModelWait, sameTurnWait } from './thread-activity'
import { BotReportStallError } from './turn-errors'

/** What it needs of the session manager. */
export interface StallWatchHost {
  readonly timings: SessionTimings
  readonly now: () => number
  readonly runningTurns: RunningTurns
  readonly deps: SessionManagerDeps
  workingSubagents(live: Live): { child: Live; waiting: boolean }[]
  stopped(): boolean
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  canReopen(live: Live): boolean
  detachStale(live: Live): Promise<void>
}

/** Ends an attempt that has shown no sign of life for too long. */
export class StallWatch {
  constructor(private readonly host: StallWatchHost) {}

  /**
   * 判断当前回合是否属于 Bot 主会话（含其下各对话）由工作汇报/系统唤醒触发的执行回合。
   * 仅在此类自动唤醒路径启用保守型静默超时探测，不影响普通用户手动消息与系统压缩回合。
   */
  isBotWakeupTurn(
    live: Live,
    turn: Pick<Turn, 'entryId' | 'interSession' | 'byAgent' | 'autoCompact'>,
  ): boolean {
    if (live.record.origin !== 'bot_main') return false
    if (turn.byAgent || turn.autoCompact !== undefined) return false
    if (turn.interSession) return true
    const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    return entry?.kind === 'user' && (entry.from !== undefined || entry.kettu === true)
  }

  /** 判断当前会话是否正处于合法的交互审批、后台等待或工具/子代理运行中，命中时绝不判定为静默卡死。 */
  private hasSilentStallBlockingActivity(live: Live): boolean {
    return (
      live.thread.session.status === 'awaiting_permission' ||
      live.thread.session.waitingBackground === true ||
      live.permissions.size > 0 ||
      live.origins.size > 0 ||
      live.apps.size > 0 ||
      live.setups.size > 0 ||
      live.fileAccessRequests.size > 0 ||
      live.ask !== null ||
      live.workRequests.size > 0 ||
      live.activity.current(live.thread) !== null ||
      this.host.workingSubagents(live).length > 0
    )
  }

  /** 武装保守型静默超时计时器；仅在超时全过程保持零流式/工具/交互活动时触发唤醒回调。 */
  armSilentStall(
    live: Live,
    turn: Turn,
    onStall?: () => void,
    options?: { resetRetries?: boolean },
  ): void {
    const existing = turn.silentStall
    const callback = onStall ?? existing?.onStall ?? null
    if (existing?.timer) {
      clearTimeout(existing.timer)
      existing.timer = null
    }
    const state: SilentStallState = {
      timer: null,
      active: false,
      retries: options?.resetRetries ? 0 : (existing?.retries ?? 0),
      onStall: callback,
    }
    turn.silentStall = state
    const timeoutMs = this.host.timings.botReportSilentStallMs
    if (!callback || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return
    const timer = setTimeout(() => {
      if (state.timer !== timer) return
      state.timer = null
      if (
        this.host.stopped() ||
        live.closing ||
        live.removing ||
        turn.ended ||
        live.turn !== turn ||
        turn.cancelRequested ||
        state.active
      ) {
        return
      }
      if (this.hasSilentStallBlockingActivity(live)) {
        state.active = true
        return
      }
      state.onStall?.()
    }, timeoutMs)
    timer.unref?.()
    state.timer = timer
  }

  /** Whether the turn is blocked on active tools, compaction, background wait, or user input rather than waiting silently on the model. */
  private isBlockedFromModelWait(live: Live): boolean {
    return (
      live.thread.session.status !== 'running' ||
      live.thread.session.waitingBackground === true ||
      live.permissions.size > 0 ||
      live.origins.size > 0 ||
      live.apps.size > 0 ||
      live.setups.size > 0 ||
      live.fileAccessRequests.size > 0 ||
      live.ask !== null ||
      live.workRequests.size > 0 ||
      live.interruptibleWaits.size > 0 ||
      live.activity.current(live.thread) !== null ||
      hasBlockingThreadEntryForModelWait(live.thread)
    )
  }

  /** Clears the per-turn silent model-wait timer. */
  disarmModelWait(turn: Turn | null): void {
    if (!turn) return
    if (turn.modelWaitTimer !== null) {
      clearTimeout(turn.modelWaitTimer)
      turn.modelWaitTimer = null
    }
    turn.modelWaitDueAt = 0
  }

  /** Applies an ephemeral `modelWait` update when changed; returns true if the visible state changed. */
  setModelWait(
    live: Live,
    next: TurnWaitState | null,
    options?: { deferTouch?: boolean },
  ): boolean {
    const prev = live.thread.session.modelWait ?? null
    if (sameTurnWait(prev, next)) return false
    this.host.update(live, { modelWait: next })
    if (!options?.deferTouch) this.host.touch(live.id)
    return true
  }

  /** Lazily arms the silence timer that surfaces `waiting_model` after `timings.modelWaitMs`. */
  armModelWait(live: Live, turn: Turn): void {
    const thresholdMs = this.host.timings.modelWaitMs
    if (
      this.host.stopped() ||
      live.closing ||
      live.removing ||
      turn.ended ||
      live.turn !== turn ||
      turn.cancelRequested ||
      !turn.promptDispatched ||
      !Number.isFinite(thresholdMs) ||
      thresholdMs <= 0
    ) {
      this.disarmModelWait(turn)
      return
    }
    if (this.isBlockedFromModelWait(live)) {
      this.disarmModelWait(turn)
      return
    }
    const now = this.host.now()
    const dueAt = turn.lastActivityAt + thresholdMs
    const remaining = Math.max(0, dueAt - now)
    // Keep an existing earlier timer so high-frequency streaming chunks never churn setTimeout.
    if (turn.modelWaitTimer !== null && turn.modelWaitDueAt <= dueAt) return
    this.disarmModelWait(turn)
    turn.modelWaitDueAt = now + remaining
    const timer = setTimeout(() => {
      if (turn.modelWaitTimer !== timer) return
      turn.modelWaitTimer = null
      turn.modelWaitDueAt = 0
      if (
        this.host.stopped() ||
        live.closing ||
        live.removing ||
        turn.ended ||
        live.turn !== turn ||
        turn.cancelRequested ||
        !turn.promptDispatched
      ) {
        return
      }
      if (this.isBlockedFromModelWait(live)) return
      const currentNow = this.host.now()
      const left = turn.lastActivityAt + this.host.timings.modelWaitMs - currentNow
      if (left > 0) {
        this.armModelWait(live, turn)
        return
      }
      const existing = live.thread.session.modelWait ?? null
      const next: TurnWaitState = existing
        ? { ...existing, since: existing.since || turn.lastActivityAt }
        : turn.lastOutputAt !== null
          ? { since: turn.lastOutputAt, responded: true }
          : { since: turn.lastActivityAt }
      this.setModelWait(live, next)
    }, remaining)
    timer.unref?.()
    turn.modelWaitTimer = timer
  }

  /** Records substantive model/tool activity, clears any active `modelWait`, and re-arms silence tracking when idle-between-steps. */
  noteModelActivity(
    live: Live,
    turn: Turn | null,
    options?: {
      deferTouch?: boolean
      skipBotWorkNotify?: boolean
      /** What the activity was; without it, the next response has yet to start. */
      step?: ResponseStep | null
    },
  ): boolean {
    if (!turn || turn.ended || live.turn !== turn) return false
    this.host.runningTurns.given(turn)
    turn.lastActivityAt = this.host.now()
    if (options?.step === 'output') turn.lastOutputAt = turn.lastActivityAt
    else if (options?.step !== null) turn.lastOutputAt = null
    const cleared = this.setModelWait(live, null, options)
    if (this.isBlockedFromModelWait(live)) {
      this.disarmModelWait(turn)
    } else {
      this.armModelWait(live, turn)
    }
    if (options?.skipBotWorkNotify !== true && live.record.origin === 'bot_work') {
      this.host.deps.onBotWorkActivity?.(live.id, 'activity')
    }
    return cleared
  }

  /** Surfaces an upstream model retry/timeout event onto `SessionView.modelWait` and `SessionSummary`. */
  recordModelRetry(live: Live, effect: Extract<MapperEffect, { kind: 'modelRetry' }>): void {
    const turn = live.turn
    if (
      live.replaying ||
      !turn ||
      turn.ended ||
      turn.cancelRequested ||
      !turn.promptDispatched ||
      this.isBlockedFromModelWait(live)
    ) {
      return
    }
    if (effect.observedAt !== undefined && effect.observedAt < turn.lastActivityAt - 2_000) {
      return
    }
    const before = live.thread.session.modelWait ?? null
    const next = retryWaitState(effect, before, turn.lastActivityAt, this.host.now())
    this.disarmModelWait(turn)
    this.setModelWait(live, next)
    // Behind a proxy that is gone an agent can retry for minutes, and rarely names the cause.
    void this.host.deps.agents.checkProxyUnreachable?.(live.record.agentId, effect.error)
  }

  /** 记录当前回合已产生真实流式输出、工具调用或交互审批活动，并立即解除静默超时监控。 */
  noteTurnStreamActivity(turn: Turn | null): void {
    const state = turn?.silentStall
    if (!state) return
    state.active = true
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
  }

  /** 清理静默超时计时器（保留 `retries` 与状态，供回合内切换尝试或收尾使用）。 */
  disarmSilentStallTimer(turn: Turn): void {
    const state = turn.silentStall
    if (!state?.timer) return
    clearTimeout(state.timer)
    state.timer = null
  }

  /** 彻底解除当前回合的静默超时监控并清理计时器，防止取消/关闭/用户接管后残留触发。 */
  disarmSilentStall(turn: Turn): void {
    const state = turn.silentStall
    if (!state) return
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    state.active = true
    state.onStall = null
  }

  /** 构造 Bot 工作汇报静默超时并重试失败后的标准化可重试错误。 */
  botReportStallError(live: Live): BotReportStallError {
    const agent = this.host.deps.agents.name(live.record.agentId)
    return new BotReportStallError(
      t('notice.botReportStalled.title', { agent }),
      t('notice.botReportStalled.description'),
    )
  }

  /**
   * 取消已命中静默超时的底层请求并在支持时释放僵死会话连接，确保不留幽灵事件或重复通知。
   * 若会话仍有后台工作或不支持 `closeSession`/`resume`，则仅取消当前请求并按需登记 `unansweredCancel`。
   */
  async abortStalledAttempt(
    live: Live,
    turn: Turn,
    connection: AgentConnection,
    sending: Promise<PromptResult>,
  ): Promise<{ settled: boolean; detached: boolean }> {
    const sendingSettled = sending.then(
      () => true,
      () => true,
    )
    let settled = false
    if (live.connection === connection && !connection.isClosed) {
      void connection.cancel(live.record.acpSessionId).catch(() => {})
      let cancelTimer: ReturnType<typeof setTimeout> | null = null
      let onTurnEnded: (() => void) | null = null
      try {
        const waitEnded = new Promise<boolean>((resolve) => {
          onTurnEnded = () => resolve(false)
          turn.ends.push(onTurnEnded)
        })
        const waitTimeout = new Promise<boolean>((resolve) => {
          cancelTimer = setTimeout(() => resolve(false), this.host.timings.cancelFallbackMs)
          cancelTimer.unref?.()
        })
        settled = await Promise.race([sendingSettled, waitEnded, waitTimeout])
      } finally {
        if (cancelTimer) clearTimeout(cancelTimer)
        if (onTurnEnded) {
          const idx = turn.ends.indexOf(onTurnEnded)
          if (idx >= 0) turn.ends.splice(idx, 1)
        }
      }
    }
    if (turn.ended || live.turn !== turn || live.closing || live.removing || turn.cancelRequested) {
      return { settled, detached: live.connection === null }
    }
    const runtime = this.host.deps.agents.runtime(live.record.agentId)
    const canDetach =
      live.connection === connection &&
      runtime?.init.capabilities.closeSession === true &&
      this.host.canReopen(live) &&
      !live.background &&
      live.scheduled === 0 &&
      this.host.workingSubagents(live).length === 0
    if (canDetach) {
      await this.host.detachStale(live)
      return { settled, detached: true }
    }
    if (!settled) {
      live.unansweredCancel = turn
    }
    return { settled, detached: false }
  }
}
