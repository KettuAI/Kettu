// The reminders set beside sessions, and the timer that tells of each once its time comes. The
// time is read from the wall clock, so a sleep, a closed Kettu or a changed clock makes one late
// at most, never told twice: that it was told is on disk before anyone hears of it.

import { randomUUID } from 'node:crypto'
import path from 'node:path'
import type { HostEvent } from '@shared/agent-host'
import {
  isExpectedReminder,
  parseSessionReminder,
  REMINDER_CHANGED,
  REMINDER_HANDLED,
  REMINDER_LIMITS,
  reminderNote,
  wallOf,
  wallTime,
  type SessionReminder,
  type SessionReminderHow,
  type SetReminderParams,
} from '@shared/session-reminders'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import { JsonFile, type LogFn } from '../storage'

export interface RemindersFile {
  version: 1
  reminders: SessionReminder[]
}

/** The longest the timer waits, so a sleep or a changed clock is seen within a minute. */
export const REMINDER_TICK_MS = 60_000
/** How late one is told before it says when it was meant for. */
export const REMINDER_LATE_MS = 2 * 60_000

export interface RemindersDeps {
  file: Pick<JsonFile<RemindersFile>, 'load' | 'save' | 'flush'>
  sessions: {
    has(sessionId: string): boolean
    /** Whether the session may be one of the list on disk that did not read. */
    unreadable(sessionId: string): boolean
    archived(sessionId: string): boolean
  }
  changed(event: Extract<HostEvent, { type: 'reminder.changed' }>): void
  /** Tells the user; `late` when its time passed while nothing could tell it. */
  due(reminder: SessionReminder, late: boolean): void
  /** A due reminder was handled or put off, wherever it was. */
  settled(sessionId: string): void
  now?: () => number
}

export function remindersFile(userDataPath: string, log: LogFn): JsonFile<RemindersFile> {
  return new JsonFile<RemindersFile>({
    file: path.join(userDataPath, 'state', 'reminders.json'),
    version: 1,
    migrations: {},
    parse: (data) => {
      if (!Array.isArray(data.reminders)) return 'reminders is not an array'
      const reminders = data.reminders.flatMap((raw) => parseSessionReminder(raw) ?? [])
      return { version: 1, reminders }
    },
    empty: () => ({ version: 1, reminders: [] }),
    log,
  })
}

export class SessionReminders {
  private readonly items = new Map<string, SessionReminder>()
  /** What an undo puts back, by reminder: how it was before its last change; null when new. */
  private readonly undos = new Map<string, { after: number; before: SessionReminder | null }>()
  /** Those of archived sessions, which clients were told are gone. */
  private readonly hidden = new Set<string>()
  private readonly now: () => number
  private timer: ReturnType<typeof setTimeout> | null = null
  private running = false

  constructor(private readonly deps: RemindersDeps) {
    this.now = deps.now ?? Date.now
  }

  /** Reads the file; after the sessions, whose deleted ones take their reminders along. */
  async load(): Promise<void> {
    const { sessions } = this.deps
    const { reminders } = await this.deps.file.load()
    this.items.clear()
    for (const item of reminders) {
      if (sessions.has(item.sessionId) || sessions.unreadable(item.sessionId)) {
        this.items.set(item.id, item)
        if (sessions.archived(item.sessionId)) this.hidden.add(item.id)
      }
    }
    if (this.items.size !== reminders.length) this.save()
  }

  /** Starts telling, with what came due while Kettu was closed. */
  start(): void {
    this.running = true
    this.check()
  }

  stop(): void {
    this.running = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  /** The computer woke. */
  woke(): void {
    if (this.running) this.check()
  }

  list(): SessionReminder[] {
    return [...this.items.values()].filter((item) => this.shown(item)).map((item) => ({ ...item }))
  }

  /** Whether `sessionId` currently has an open (pending or due) reminder. */
  hasOpenFor(sessionId: string): boolean {
    return this.openOf(sessionId) !== null
  }

  /** Sets the session's one reminder, or changes the one it has. */
  set(params: SetReminderParams): SessionReminder {
    const { sessionId } = params
    if (!this.deps.sessions.has(sessionId)) throw notFound(t('session.notFound'))
    if (this.deps.sessions.archived(sessionId)) throw invalidParams(t('reminders.archived'))
    const now = this.now()
    if (params.at <= now) throw invalidParams(t('reminders.past'))
    if (params.at > now + REMINDER_LIMITS.maxAheadMs) throw invalidParams(t('reminders.tooFar'))
    const open = this.openOf(sessionId)
    if (params.id !== undefined && open?.id !== params.id) throw handled()
    const { expected } = params
    if (!open && expected !== undefined && expected !== null) throw handled()
    if (open && expected !== undefined && !(expected && isExpectedReminder(open, expected))) {
      throw changed(open)
    }
    // Another computer's clock may stand in another time zone; the moment alone holds then.
    const wall = params.wall !== undefined && wallOf(params.at) === params.wall
    const note = params.note === undefined ? open?.note : reminderNote(params.note)
    const next: SessionReminder = {
      id: open?.id ?? randomUUID(),
      sessionId,
      at: params.at,
      ...(wall ? { wall: params.wall } : {}),
      ...(note ? { note } : {}),
      setAt: now,
      updatedAt: this.stamp(open),
      status: 'pending',
    }
    this.put(next, open ?? null)
    if (open?.status === 'due') this.deps.settled(sessionId)
    this.check()
    return { ...next }
  }

  /** Takes back one that has not come due; answers what an undo names. */
  cancel(sessionId: string): { id: string; updatedAt: number } | null {
    const item = this.openOf(sessionId)
    if (item?.status !== 'pending') return null
    const updatedAt = this.stamp(item)
    this.undos.set(item.id, { after: updatedAt, before: item })
    this.remove(item.id)
    this.check()
    return { id: item.id, updatedAt }
  }

  /** Handles a due one. One handled elsewhere first answers as it is, and counts once. */
  complete(sessionId: string, id: string, how: SessionReminderHow): SessionReminder {
    const item = this.items.get(id)
    if (item?.sessionId !== sessionId) throw notFound(t('reminders.notFound'))
    if (item.status !== 'due') return { ...item }
    const next: SessionReminder = {
      ...item,
      status: 'done',
      doneAt: this.now(),
      how,
      updatedAt: this.stamp(item),
    }
    this.put(next, item)
    this.trim()
    this.deps.settled(sessionId)
    return { ...next }
  }

  /** The session was opened where nothing else handles a reminder, as from a phone's notice. */
  opened(sessionId: string): void {
    const item = this.openOf(sessionId)
    if (item?.status === 'due') this.complete(sessionId, item.id, 'opened')
  }

  /**
   * Puts back what the change that left `updatedAt` replaced. Beside an archived session it comes
   * back hidden, and the answer is null, as for one that is gone: clients show what is answered.
   */
  undo(sessionId: string, id: string, updatedAt: number): SessionReminder | null {
    const entry = this.undos.get(id)
    const current = this.items.get(id)
    const owner = current ?? entry?.before
    if (owner && owner.sessionId !== sessionId) throw notFound(t('reminders.notFound'))
    const open = this.openOf(sessionId)
    if (
      !entry ||
      entry.after !== updatedAt ||
      (current !== undefined && current.updatedAt !== updatedAt) ||
      (open !== null && open.id !== id) ||
      !this.deps.sessions.has(sessionId)
    ) {
      throw handled()
    }
    this.undos.delete(id)
    if (!entry.before) {
      this.remove(id)
      this.check()
      return null
    }
    const back = { ...entry.before, updatedAt: this.stamp(current ?? entry.before) }
    this.items.set(id, back)
    // The session may have been archived, or restored, while the item was away.
    if (this.deps.sessions.archived(sessionId)) this.hidden.add(id)
    else this.hidden.delete(id)
    this.save()
    this.tell(back)
    this.check()
    return this.shown(back) ? { ...back } : null
  }

  /**
   * A session changed: archived, it hides its reminder, and hides those of the sessions below
   * it; back again, each shows, and tells of itself when its time passed meanwhile.
   */
  sessionsChanged(changedIds?: ReadonlySet<string>, checkDescendants = false): void {
    if (this.items.size === 0) return
    let back = false
    for (const item of this.items.values()) {
      if (changedIds && !checkDescendants && !changedIds.has(item.sessionId)) continue
      const hide = this.deps.sessions.archived(item.sessionId)
      if (hide === this.hidden.has(item.id)) continue
      if (hide) {
        this.hidden.add(item.id)
        this.deps.changed({ type: 'reminder.changed', removedId: item.id })
      } else {
        this.hidden.delete(item.id)
        this.tell(item)
        back = true
      }
    }
    if (back) this.check()
  }

  /** The session was deleted, and its reminders with it. */
  sessionRemoved(sessionId: string): void {
    const gone = [...this.items.values()].filter((item) => item.sessionId === sessionId)
    for (const { id } of gone) {
      this.remove(id)
      this.undos.delete(id)
    }
  }

  private shown(item: SessionReminder): boolean {
    return !this.hidden.has(item.id) && this.deps.sessions.has(item.sessionId)
  }

  private openOf(sessionId: string): SessionReminder | null {
    for (const item of this.items.values()) {
      if (item.sessionId === sessionId && item.status !== 'done') return item
    }
    return null
  }

  private stamp(previous: SessionReminder | null | undefined): number {
    return Math.max(this.now(), (previous?.updatedAt ?? 0) + 1)
  }

  private put(next: SessionReminder, before: SessionReminder | null): void {
    this.undos.set(next.id, { after: next.updatedAt, before })
    this.items.set(next.id, next)
    this.save()
    this.tell(next)
  }

  private remove(id: string): void {
    this.items.delete(id)
    this.hidden.delete(id)
    this.save()
    this.deps.changed({ type: 'reminder.changed', removedId: id })
  }

  private tell(item: SessionReminder): void {
    if (this.shown(item)) this.deps.changed({ type: 'reminder.changed', reminder: { ...item } })
  }

  private trim(): void {
    const done = [...this.items.values()]
      .filter((item) => item.status === 'done')
      .sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0))
    for (const { id } of done.slice(REMINDER_LIMITS.maxDone)) {
      this.remove(id)
      this.undos.delete(id)
    }
  }

  private save(): void {
    this.deps.file.save({ version: 1, reminders: [...this.items.values()] })
  }

  /** Tells what is due, then waits for the next. */
  private check(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.running) return
    redetectTimeZone()
    const now = this.now()
    let next = Infinity
    for (const item of [...this.items.values()]) {
      if (item.status !== 'pending' || !this.shown(item)) continue
      // In a new time zone the same clock time is another moment.
      const at = item.wall === undefined ? item.at : (wallTime(item.wall) ?? item.at)
      if (at > now) {
        next = Math.min(next, at)
        if (at !== item.at) this.move(item, at)
        continue
      }
      const due: SessionReminder = {
        ...item,
        at,
        status: 'due',
        dueAt: now,
        updatedAt: this.stamp(item),
      }
      this.undos.delete(item.id)
      this.items.set(item.id, due)
      this.save()
      this.tell(due)
      void this.announce(due, now - at >= REMINDER_LATE_MS)
    }
    if (next === Infinity) return
    this.timer = setTimeout(() => this.check(), Math.min(REMINDER_TICK_MS, next - now))
    this.timer.unref?.()
  }

  /** Tells the user once the disk knows it was told, unless it was handled in that moment. */
  private async announce(due: SessionReminder, late: boolean): Promise<void> {
    await this.deps.file.flush().catch(() => {})
    if (this.items.get(due.id) === due && this.shown(due)) this.deps.due({ ...due }, late)
  }

  private move(item: SessionReminder, at: number): void {
    const moved = { ...item, at }
    this.items.set(item.id, moved)
    this.save()
    this.tell(moved)
  }
}

/** Node.js reads the system's time zone once, and again only when `TZ` changes. */
function redetectTimeZone(): void {
  if (process.env.TZ === undefined) delete process.env.TZ
}

function handled(): HostError {
  return new HostError('conflict', t('reminders.handled'), { reason: REMINDER_HANDLED })
}

function changed(reminder: SessionReminder): HostError {
  return new HostError('conflict', t('reminders.changed'), {
    reason: REMINDER_CHANGED,
    reminder: { ...reminder },
  })
}
