// What the agent host does with a reminder: it marks the session unread, tells the user as it
// tells of a request that waits, and answers the clients' calls. It never writes to the session's
// thread and wakes no agent.

import type { HostToMain } from '@shared/host-control'
import type { HostParams, HostResult, SessionSummary } from '@shared/agent-host'
import type { SessionReminder } from '@shared/session-reminders'
import { cutText } from '@shared/whole-text'
import { notFound } from '../errors'
import { t } from '../i18n'
import { SessionReminders, type RemindersDeps } from './store'

type Attention = Extract<HostToMain, { type: 'host:attention'; sessionId: string }>

/** After the start, so the windows and devices that hear of what was missed are there again. */
const START_DELAY_MS = 3_000
const TITLE_CHARS = 60
const REPLY_CHARS = 2_000

export interface ReminderServiceDeps extends Pick<RemindersDeps, 'file' | 'changed' | 'now'> {
  sessions: {
    has(sessionId: string): boolean
    isUnreadable(sessionId: string): boolean
    isSessionArchived(sessionId: string): boolean
    markUnread(sessionId: string, unread: boolean): void
    lastReply(sessionId: string): Promise<string | null>
    summary(sessionId: string): Pick<SessionSummary, 'title' | 'agentId' | 'attention'>
  }
  front(sessionId: string): NonNullable<Attention['front']>
  attend(message: Attention): void
  /** Its notices on other devices no longer apply. */
  seen(sessionId: string): void
  locale(): string
}

export class ReminderService {
  readonly store: SessionReminders
  /**
   * The devices that read the reminders. One from before clients said in `sessions.show` that they
   * show them is told by this from one that shows none, as a phone.
   */
  private readonly aware = new Set<string>()
  private starting: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly deps: ReminderServiceDeps) {
    const { sessions } = deps
    this.store = new SessionReminders({
      file: deps.file,
      sessions: {
        has: (id) => sessions.has(id),
        unreadable: (id) => sessions.isUnreadable(id),
        archived: (id) => sessions.isSessionArchived(id),
      },
      changed: deps.changed,
      due: (reminder, late) => this.due(reminder, late),
      settled: (sessionId) => {
        if (!sessions.has(sessionId)) return
        // A failure or a request that waits keeps its own mark.
        if (sessions.summary(sessionId).attention === 'unread') {
          sessions.markUnread(sessionId, false)
        } else deps.seen(sessionId)
      },
      ...(deps.now ? { now: deps.now } : {}),
    })
  }

  start(): void {
    this.starting = setTimeout(() => this.store.start(), START_DELAY_MS)
    this.starting.unref?.()
  }

  stop(): void {
    if (this.starting) clearTimeout(this.starting)
    this.store.stop()
  }

  list(deviceId: string | null): HostResult<'reminders.list'> {
    if (deviceId !== null) this.aware.add(deviceId)
    return { reminders: this.store.list() }
  }

  hasOpenFor(sessionId: string): boolean {
    return this.store.hasOpenFor(sessionId)
  }

  set(params: HostParams<'reminders.set'>): HostResult<'reminders.set'> {
    return { reminder: this.store.set(params) }
  }

  cancel({ sessionId }: HostParams<'reminders.cancel'>): HostResult<'reminders.cancel'> {
    return { cancelled: this.store.cancel(sessionId) }
  }

  complete({ sessionId, id, how }: HostParams<'reminders.complete'>): {
    reminder: SessionReminder
  } {
    return { reminder: this.store.complete(sessionId, id, how) }
  }

  undo({ sessionId, id, updatedAt }: HostParams<'reminders.undo'>): {
    reminder: SessionReminder | null
  } {
    return { reminder: this.store.undo(sessionId, id, updatedAt) }
  }

  async lastReply({
    sessionId,
  }: HostParams<'reminders.lastReply'>): Promise<HostResult<'reminders.lastReply'>> {
    if (!this.deps.sessions.has(sessionId)) throw notFound(t('session.notFound'))
    const text = await this.deps.sessions.lastReply(sessionId)
    return { text: text && text.length > REPLY_CHARS ? `${cutText(text, REPLY_CHARS)}…` : text }
  }

  /**
   * A device opened sessions, or shows them when it does not say which it opened. One that shows
   * reminders with their buttons, as `reminders` says, handles them itself; on any other, opening
   * the session handles its due one.
   */
  shown(sessionIds: readonly string[], deviceId: string | null, reminders?: boolean): void {
    if (deviceId === null || (reminders ?? this.aware.has(deviceId))) return
    for (const sessionId of sessionIds) this.store.opened(sessionId)
  }

  private due(reminder: SessionReminder, late: boolean): void {
    const { sessions } = this.deps
    const { sessionId, note } = reminder
    const front = this.deps.front(sessionId)
    if (!front.any) sessions.markUnread(sessionId, true)
    const { title, agentId } = sessions.summary(sessionId)
    const name = title || t('session.untitled')
    const said = note ?? (late ? '' : t('reminders.body'))
    const missed = late ? t('reminders.late', { time: this.when(reminder.at) }) : ''
    this.deps.attend({
      type: 'host:attention',
      sessionId,
      kind: 'turn-ended',
      reminder: { id: reminder.id, ...(note ? { note } : {}) },
      ...(agentId ? { agentId } : {}),
      soundScenario: 'approval',
      title: t('reminders.title', {
        title: name.length > TITLE_CHARS ? `${cutText(name, TITLE_CHARS - 1)}…` : name,
      }),
      body: [missed, said].filter(Boolean).join('\n'),
      front,
    })
  }

  private when(at: number): string {
    return new Intl.DateTimeFormat(this.deps.locale(), {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(at)
  }
}
