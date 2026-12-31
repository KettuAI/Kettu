// Cards that ask before a Bot is created, changed or deleted.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import type {
  Patch,
  SessionView,
  BotChangeEntry,
  FromDevice,
  BotChangeOutcome,
} from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import type { BotAnswer, BotAsk } from '../bots/tools'
import { notFound, HostError } from '../errors'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { Live } from './live'
import type { SessionEntryMap } from './entry-map'
import type { SessionManagerDeps } from './deps'
import { BOT_ATTENTION } from './constants'
import type { Permissions } from './permissions'

/** What it needs of the session manager. */
export interface BotChangeCardsHost {
  readonly live: Map<string, Live>
  readonly now: () => number
  readonly deps: SessionManagerDeps
  readonly botWaits: SessionEntryMap<(answer: BotAnswer) => void>
  readonly permissions: Permissions
  nextId(live: Live, prefix?: string): string
  emit(live: Live, patches: readonly Patch[], options?: { deferTouch?: boolean }): boolean
  update(live: Live, changes: Partial<SessionView>): void
  touch(sessionId: string): void
  updateBadge(): void
  titleOf(live: Live): string
  recordOf(sessionId: string): SessionRecord
  persist(live: Live): void
}

/** Shows the Bot cards and takes their answers. */
export class BotChangeCards {
  constructor(private readonly host: BotChangeCardsHost) {}

  /** Prompts a mandatory confirmation card for Bot create/update/delete/role edits in all modes. */
  botAsked(
    sessionId: string,
    ask: BotAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotAnswer> } | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: BotChangeEntry = {
      kind: 'bot_change',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: this.host.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`bot:${entry.id}`, entry.id)
    this.host.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.host.update(live, { status: 'awaiting_permission' })
    }
    this.host.touch(live.id)
    this.host.updateBadge()
    const body = t(BOT_ATTENTION[ask.action], { name: ask.bot.name })
    this.host.deps.events.attention(live.id, 'permission', this.host.titleOf(live), body, {
      id: entry.id,
    })
    const answer = new Promise<BotAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBot(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.host.botWaits.set(sessionId, entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** Handles a user's confirm/decline decision on a Bot confirmation card. */
  answerBotChange(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    keepSessions?: boolean,
    device?: FromDevice,
    createdBotId?: string,
  ): void {
    this.host.recordOf(sessionId)
    const live = this.host.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_change') throw notFound(t('session.waiting.bot.gone'))
    if (entry.outcome !== null || !this.host.botWaits.has(sessionId, entryId)) {
      throw new HostError('not_found', t('session.waiting.bot.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleBot(
      sessionId,
      entryId,
      decision === 'confirm'
        ? {
            decision: 'confirm',
            keepSessions,
            ...(createdBotId ? { createdBotId } : {}),
          }
        : { decision: 'decline' },
      device,
    )
  }

  /** Records an immediately-applied Bot self-update receipt line in the conversation thread (no confirmation wait). */
  botChangeApplied(sessionId: string, ask: BotAsk, outcome: BotChangeOutcome): string | null {
    const live = this.host.live.get(sessionId)
    if (!live) return null
    const entry: BotChangeEntry = {
      kind: 'bot_change',
      id: this.host.nextId(live),
      ...ask,
      expiresAt: this.host.now(),
      outcome,
      after: agentEntryBefore(live.thread),
    }
    this.host.emit(live, [{ op: 'entry.add', entry }])
    this.host.touch(live.id)
    if (live.saved) this.host.persist(live)
    return entry.id
  }

  /** Records the settled outcome on a Bot confirmation card entry. */
  botSettled(sessionId: string, entryId: string, outcome: BotChangeOutcome): void {
    const live = this.host.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'bot_change') return
    this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  settleBot(sessionId: string, entryId: string, answer: BotAnswer, device?: FromDevice): void {
    const resolve = this.host.botWaits.take(sessionId, entryId)
    const live = this.host.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'bot_change' && entry.outcome === null) {
        if (answer.decision !== 'confirm') {
          const outcome: BotChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.host.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.host.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.host.permissions.stopWaiting(live)
      this.host.touch(live.id)
      this.host.updateBadge()
    }
    resolve?.(answer)
  }
}
