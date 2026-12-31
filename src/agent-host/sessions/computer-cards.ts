// Cards for computer use: its apps and its setup.

import type {
  ComputerApp,
  ComputerAppAnswer,
  ComputerAppDecision,
  ComputerSetupStep,
  ComputerSetupOutcome,
} from '@shared/computer-use'
import { pluginOfCaller } from '@shared/plugin-caller'
import type { FromDevice, SessionView, Patch, ComputerUseView } from '@shared/thread'
import { notFound } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import type { RequestCards } from './request-cards'

/** What it needs of the session manager. */
export interface ComputerCardsHost {
  readonly live: Map<string, Live>
  readonly requestCards: RequestCards
  readonly setupRequests: Map<
    number,
    {
      sessionId: string
      entryId: string
      declinedBy: FromDevice | null
      mirrored?: { sessionId: string; entryId: string }
    }
  >
  readonly deps: SessionManagerDeps
  isExternalBotSession(sessionId: string): boolean
  update(live: Live, changes: Partial<SessionView>): void
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  stopWaiting(live: Live): void
  touch(sessionId: string): void
  updateBadge(): void
  recordOf(sessionId: string): SessionRecord
}

/** Asks before an agent uses an app, and guides the setup. */
export class ComputerCards {
  constructor(private readonly host: ComputerCardsHost) {}

  /**
   * 判断当前会话回合是否允许使用 Computer use，返回 null 表示放行：
   * 允许本机窗口、已配对远程设备及跨会话/跨主机调度发起的回合，仅拦截无活跃回合或外部不可信渠道触发的隔离会话。
   */
  computerRefusal(sessionId: string): string | null {
    if (pluginOfCaller(sessionId) !== null) return null
    const live = this.host.live.get(sessionId)
    if (!live?.turn) return 'Computer use works only during a turn the user sent.'
    if (this.host.isExternalBotSession(sessionId)) {
      return 'Computer use is not allowed in sessions triggered by external untrusted channels.'
    }
    return null
  }

  /** The session took or released the computer, or moved to another app: its bar shows it. */
  computerUsing(sessionId: string, view: ComputerUseView | null): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    this.host.update(live, { computer: view })
  }

  /**
   * An agent wants to use an app for the first time in the session, which waits for the user in
   * its thread and marks the session as waiting, as a permission request does.
   */
  computerAppAsked(sessionId: string, requestId: number, app: ComputerApp): void {
    this.host.requestCards.computerAppAsked(sessionId, requestId, app)
  }

  /**
   * Mirrors a pending local `bot_work` Computer Use app approval card into the Bot's main
   * conversation so the user can approve/deny it directly and wake the work session.
   */
  mirrorComputerAppToBotMain(
    mainSessionId: string,
    requestId: number,
    app: ComputerApp,
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    return this.host.requestCards.mirrorComputerAppToBotMain(
      mainSessionId,
      requestId,
      app,
      workSessionId,
      workSessionTitle,
    )
  }

  /** The wait ended, so the card takes the answer, labelled with the device that gave it. */
  computerAppSettled(requestId: number, decision: ComputerAppAnswer): void {
    this.host.requestCards.computerAppSettled(requestId, decision)
  }

  /**
   * A window's or a device's answer to a first use of an app. The first one counts and goes to the
   * call that asked, whose wait then settles the card; a later one hears where the first was given.
   */
  answerComputerApp(
    sessionId: string,
    entryId: string,
    decision: ComputerAppDecision,
    device?: FromDevice,
  ): number {
    return this.host.requestCards.answerComputerApp(sessionId, entryId, decision, device)
  }

  /**
   * An agent's call found computer use off or a permission missing: the setup waits in its thread
   * and marks the session as waiting, as a permission request does.
   */
  computerSetupAsked(sessionId: string, requestId: number, steps: ComputerSetupStep[]): void {
    this.host.requestCards.computerSetupAsked(sessionId, requestId, steps)
  }

  /**
   * Mirrors a pending local `bot_work` Computer Use setup card into the Bot's main conversation
   * so the user can finish setup or decline directly without the work session timing out silently.
   */
  mirrorComputerSetupToBotMain(
    mainSessionId: string,
    requestId: number,
    steps: ComputerSetupStep[],
    workSessionId: string,
    workSessionTitle: string,
  ): Promise<string | null> {
    return this.host.requestCards.mirrorComputerSetupToBotMain(
      mainSessionId,
      requestId,
      steps,
      workSessionId,
      workSessionTitle,
    )
  }

  /** Steps of a waiting setup were done: its card moves on to the next. */
  computerSetupDone(requestId: number, done: ComputerSetupStep[]): void {
    const waiting = this.host.setupRequests.get(requestId)
    if (!waiting) return
    const updateOn = (targetSessionId: string, targetEntryId: string) => {
      const live = this.host.live.get(targetSessionId)
      if (!live || live.thread.byId[targetEntryId]?.kind !== 'computer_setup') return
      this.host.emit(live, [{ op: 'entry.update', id: targetEntryId, changes: { done } }])
    }
    updateOn(waiting.sessionId, waiting.entryId)
    if (waiting.mirrored) {
      updateOn(waiting.mirrored.sessionId, waiting.mirrored.entryId)
    }
  }

  /** The setup ended: the card shows how, with the device that said Not now. */
  computerSetupSettled(requestId: number, outcome: ComputerSetupOutcome): void {
    const waiting = this.host.setupRequests.get(requestId)
    if (!waiting) return
    this.host.setupRequests.delete(requestId)
    const device = outcome === 'declined' ? waiting.declinedBy : null
    const settleOn = (targetSessionId: string, targetEntryId: string) => {
      const live = this.host.live.get(targetSessionId)
      if (!live) return
      live.setups.delete(requestId)
      const entry = live.thread.byId[targetEntryId]
      if (entry?.kind === 'computer_setup') {
        this.host.emit(live, [
          {
            op: 'entry.update',
            id: targetEntryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
      }
      this.host.stopWaiting(live)
      this.host.touch(live.id)
    }
    settleOn(waiting.sessionId, waiting.entryId)
    if (waiting.mirrored) {
      settleOn(waiting.mirrored.sessionId, waiting.mirrored.entryId)
    }
    this.host.updateBadge()
    if (waiting.mirrored) {
      this.host.deps.botWorkComputerRequestSettled?.(
        waiting.sessionId,
        `computer_setup:${requestId}`,
      )
    }
  }

  /** Not now from a window or a device: the id of the setup the service is to end. */
  declineComputerSetup(sessionId: string, entryId: string, device?: FromDevice): number {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const requestId = live && [...live.setups].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.host.setupRequests.get(requestId)
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.setup.gone'))
    waiting.declinedBy = device ?? null
    return requestId
  }
}
