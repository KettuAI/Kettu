// Who is in control of a browser, a terminal or an app.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type { ControlSurface, ControlStep, ControlOutcome } from '@shared/control'
import type {
  Patch,
  SessionView,
  ControlAskEntry,
  FromDevice,
  ControlNoteEntry,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionManagerDeps } from './deps'
import { ANSWERS_KEPT } from './constants'
import type { Permissions } from './permissions'

/** What it needs of the session manager. */
export interface ControlCardsHost {
  readonly live: Map<string, Live>
  readonly deps: SessionManagerDeps
  readonly permissions: Permissions
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  updateBadge(): void
  titleOf(live: Live): string
  recordOf(sessionId: string): SessionRecord
}

/** Asks to hand over control and notes when it changes. */
export class ControlCards {
  constructor(private readonly host: ControlCardsHost) {}

  /**
   * The agent asked the user to do a step on the session's page: the thread shows it, waiting, and
   * the session waits as for a permission. A call made again for the same step adds nothing.
   */
  controlAsked(
    sessionId: string,
    step: { surface: ControlSurface; step: ControlStep; target: string | null; reason: string },
  ): void {
    const live = this.host.live.get(sessionId)
    if (!live || live.ask) return
    const entry: ControlAskEntry = {
      kind: 'control_ask',
      id: this.host.nextId(live),
      ...step,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.ask = { entryId: entry.id, answer: null }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.host.update(live, { status: 'awaiting_permission' })
    this.host.touch(live.id)
    this.host.updateBadge()
    this.host.deps.events.attention(
      live.id,
      'permission',
      this.host.titleOf(live),
      step.target === null
        ? t('attention.controlAsk.nowhere')
        : t(`attention.controlAsk.${step.step}`, { target: step.target }),
      { id: entry.id },
    )
  }

  /**
   * The step ended, with the outcome its call returned or with the turn: the card takes it, labelled
   * with the device that answered it first, if one did.
   */
  controlAskSettled(sessionId: string, outcome: ControlOutcome | 'ended'): void {
    const live = this.host.live.get(sessionId)
    const ask = live?.ask
    if (!live || !ask) return
    live.ask = null
    const device = outcome !== 'ended' && ask.answer?.outcome === outcome ? ask.answer.device : null
    if (outcome !== 'ended') {
      live.asksAnswered.set(ask.entryId, device)
      if (live.asksAnswered.size > ANSWERS_KEPT) {
        live.asksAnswered.delete(live.asksAnswered.keys().next().value!)
      }
    }
    if (live.thread.byId[ask.entryId]?.kind === 'control_ask') {
      this.host.emit(live, [
        {
          op: 'entry.update',
          id: ask.entryId,
          changes: { outcome, ...(device ? { device } : {}) },
        },
      ])
    }
    this.host.permissions.stopWaiting(live)
    this.host.touch(live.id)
    this.host.updateBadge()
  }

  /**
   * A window's or a device's Done or Skip on a step's card. The first one counts, settles the card
   * at once, and goes to the page; a later one hears where the first was given.
   */
  answerControlAsk(
    sessionId: string,
    entryId: string,
    outcome: ControlOutcome,
    device?: FromDevice,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const ask = live?.ask
    const first = ask && ask.entryId === entryId ? ask.answer : null
    if (live && (first || live.asksAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.step.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.asksAnswered.get(entryId) ?? null),
      })
    }
    if (!ask || ask.entryId !== entryId) throw notFound(t('session.waiting.step.gone'))
    ask.answer = { outcome, device: device ?? null }
    this.controlAskSettled(sessionId, outcome)
  }

  /** The user handed a surface back after taking it over: the thread says for how long. */
  controlHandedBack(sessionId: string, surface: ControlSurface, durationMs: number): void {
    this.controlNote(sessionId, surface, { event: 'handed_back', durationMs })
  }

  /** The user's own click or key in the app the agent used took it over: the thread says so. */
  controlPaused(sessionId: string, surface: ControlSurface, app: string): void {
    this.controlNote(sessionId, surface, { event: 'paused', app })
  }

  controlNote(
    sessionId: string,
    surface: ControlSurface,
    note:
      | { event: 'handed_back'; durationMs: number }
      | { event: 'paused'; app: string }
      | { event: 'used'; name: string },
  ): void {
    const live = this.host.live.get(sessionId)
    if (!live) return
    const entry: ControlNoteEntry = {
      kind: 'control_note',
      id: this.host.nextId(live),
      surface,
      after: agentEntryBefore(live.thread),
      ...note,
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
  }
}
