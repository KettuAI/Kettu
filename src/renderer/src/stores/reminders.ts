// The reminders beside sessions, of this window's host and of every connected one, each kept by
// its session's computer. Handled ones stay for the overview's history.

import { create } from 'zustand'
import type { HostEvent } from '@shared/agent-host'
import {
  parseSessionReminder,
  REMINDER_CHANGED,
  REMINDER_HANDLED,
  type SessionReminder,
  type SessionReminderHow,
  type SetReminderParams,
} from '@shared/session-reminders'
import { errorCode, host, hostAt, sessionHost } from '@renderer/lib/host'

type Changed = Extract<HostEvent, { type: 'reminder.changed' }>

interface RemindersStore {
  byId: Record<string, SessionReminder>
  /** The reminder that is set or due for a session, by session. */
  openBySession: Record<string, SessionReminder>
}

export const useRemindersStore = create<RemindersStore>()(() => ({ byId: {}, openBySession: {} }))

/** Which host each reminder is of. */
const hosts = new Map<string, string | null>()

/** A read of a host's reminders, over its tries. */
interface Load {
  /** What came since the last try began. */
  events: Changed[]
  /** The sessions opened meanwhile. */
  opened: Set<string>
  retry?: ReturnType<typeof setTimeout>
}

/** The read each host is in. */
const loads = new Map<string | null, Load>()

/** How long to wait after each failed try; past the last, the next connection reads them. */
const RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000]

function put(byId: Record<string, SessionReminder>): void {
  const openBySession: Record<string, SessionReminder> = {}
  for (const item of Object.values(byId)) {
    if (item.status !== 'done') openBySession[item.sessionId] = item
  }
  useRemindersStore.setState({ byId, openBySession })
}

function apply(
  byId: Record<string, SessionReminder>,
  { reminder, removedId }: Changed,
  hostId: string | null,
): Record<string, SessionReminder> {
  if (reminder) {
    const known = byId[reminder.id]
    if (known && known.updatedAt > reminder.updatedAt) return byId
    hosts.set(reminder.id, hostId)
    return { ...byId, [reminder.id]: reminder }
  }
  if (removedId === undefined || !byId[removedId]) return byId
  hosts.delete(removedId)
  const next = { ...byId }
  delete next[removedId]
  return next
}

/** Reads a host's reminders. One from before it had any answers with an error, and has none. */
export function loadReminders(hostId: string | null): Promise<void> {
  const opened = loads.get(hostId)?.opened ?? new Set<string>()
  stopLoad(hostId)
  const load: Load = { events: [], opened }
  loads.set(hostId, load)
  return read(hostId, load, 0)
}

async function read(hostId: string | null, load: Load, tries: number): Promise<void> {
  load.events = []
  try {
    const { reminders } = await hostAt(hostId, 'reminders.list', {})
    if (loads.get(hostId) !== load) return
    let byId = without(hostId)
    for (const reminder of reminders) {
      byId = apply(byId, { type: 'reminder.changed', reminder }, hostId)
    }
    for (const event of load.events) byId = apply(byId, event, hostId)
    put(byId)
  } catch (error) {
    if (loads.get(hostId) !== load) return
    const wait = RETRY_MS[tries]
    if (wait !== undefined && errorCode(error) !== 'unknown_method') {
      load.retry = setTimeout(() => void read(hostId, load, tries + 1), wait)
      return
    }
  }
  loads.delete(hostId)
  load.opened.forEach(handleDue)
}

function stopLoad(hostId: string | null): void {
  clearTimeout(loads.get(hostId)?.retry)
  loads.delete(hostId)
}

/** This computer's host went away; what it told stays until its reminders are read again. */
export function remindersHostLost(): void {
  stopLoad(null)
}

export function receiveReminder(event: Changed, hostId: string | null): void {
  const load = loads.get(hostId)
  load?.events.push(event)
  // Open already when its time came, which handles nothing.
  if (event.reminder?.status === 'due') load?.opened.delete(event.reminder.sessionId)
  const { byId } = useRemindersStore.getState()
  const next = apply(byId, event, hostId)
  if (next !== byId) put(next)
}

export function remindersHostClosed(hostId: string): void {
  stopLoad(hostId)
  put(without(hostId))
}

function without(hostId: string | null): Record<string, SessionReminder> {
  const { byId } = useRemindersStore.getState()
  return Object.fromEntries(Object.entries(byId).filter(([id]) => hosts.get(id) !== hostId))
}

/** Takes a host's answer at once, which its event says again. */
function took<T extends SessionReminder | null>(reminder: T): T {
  if (reminder) {
    receiveReminder({ type: 'reminder.changed', reminder }, sessionHost(reminder.sessionId))
  }
  return reminder
}

/** Sets one; null when it was changed since `expected`, and the store has it as it is now. */
export async function setReminder(params: SetReminderParams): Promise<SessionReminder | null> {
  try {
    return took((await host('reminders.set', params)).reminder)
  } catch (error) {
    const data = (error as { data?: { reason?: unknown; reminder?: unknown } } | null)?.data
    if (data?.reason === REMINDER_HANDLED) {
      const hostId = sessionHost(params.sessionId)
      const stale = useRemindersStore.getState().openBySession[params.sessionId]
      if (stale && (params.id === undefined || stale.id === params.id)) {
        receiveReminder({ type: 'reminder.changed', removedId: stale.id }, hostId)
      }
      void loadReminders(hostId)
      throw error
    }
    if (data?.reason !== REMINDER_CHANGED) throw error
    took(parseSessionReminder(data.reminder))
    return null
  }
}

export const cancelReminder = async (sessionId: string) =>
  (await host('reminders.cancel', { sessionId })).cancelled

export const completeReminder = async (
  { sessionId, id }: Pick<SessionReminder, 'sessionId' | 'id'>,
  how: SessionReminderHow,
): Promise<SessionReminder> =>
  took((await host('reminders.complete', { sessionId, id, how })).reminder)

/**
 * The user went to these sessions, from wherever: a due reminder of one is handled, as its Open
 * does. One the host cannot be told of stays due there.
 */
export function remindedSessionsOpened(sessionIds: readonly string[]): void {
  for (const id of sessionIds) {
    loads.get(sessionHost(id))?.opened.add(id)
    handleDue(id)
  }
}

function handleDue(sessionId: string): void {
  const reminder = useRemindersStore.getState().openBySession[sessionId]
  if (reminder?.status === 'due') void completeReminder(reminder, 'opened').catch(() => {})
}

export const undoReminder = async (
  sessionId: string,
  { id, updatedAt }: Pick<SessionReminder, 'id' | 'updatedAt'>,
): Promise<void> => {
  took((await host('reminders.undo', { sessionId, id, updatedAt })).reminder)
}

/** The session's reminder that has not come due yet. */
export function usePendingReminder(sessionId: string): SessionReminder | null {
  return useRemindersStore((s) => {
    const item = s.openBySession[sessionId]
    return item?.status === 'pending' ? item : null
  })
}

/** Which host keeps a reminder. */
export const reminderHost = (id: string): string | null => hosts.get(id) ?? null
