// The reminders beside sessions, of this window's host and of every connected one, each kept by
// its session's computer. Handled ones stay for the overview's history.

import { create } from 'zustand'
import type { HostEvent } from '@shared/agent-host'
import type {
  SessionReminder,
  SessionReminderHow,
  SetReminderParams,
} from '@shared/session-reminders'
import { host, hostAt, sessionHost } from '@renderer/lib/host'

type Changed = Extract<HostEvent, { type: 'reminder.changed' }>

interface RemindersStore {
  byId: Record<string, SessionReminder>
  /** The reminder that is set or due for a session, by session. */
  openBySession: Record<string, SessionReminder>
}

export const useRemindersStore = create<RemindersStore>()(() => ({ byId: {}, openBySession: {} }))

/** Which host each reminder is of. */
const hosts = new Map<string, string | null>()
/** The read each host is in, with the events that came meanwhile. */
const loads = new Map<string | null, Changed[]>()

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
export async function loadReminders(hostId: string | null): Promise<void> {
  const events: Changed[] = []
  loads.set(hostId, events)
  try {
    const { reminders } = await hostAt(hostId, 'reminders.list', {})
    if (loads.get(hostId) !== events) return
    let byId = without(hostId)
    for (const reminder of reminders) {
      byId = apply(byId, { type: 'reminder.changed', reminder }, hostId)
    }
    for (const event of events) byId = apply(byId, event, hostId)
    put(byId)
  } catch {
    // The host is older, or went away again; its next connection reads them.
  } finally {
    if (loads.get(hostId) === events) loads.delete(hostId)
  }
}

export function receiveReminder(event: Changed, hostId: string | null): void {
  loads.get(hostId)?.push(event)
  const { byId } = useRemindersStore.getState()
  const next = apply(byId, event, hostId)
  if (next !== byId) put(next)
}

export function remindersHostClosed(hostId: string): void {
  loads.delete(hostId)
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

export const setReminder = async (params: SetReminderParams): Promise<SessionReminder> =>
  took((await host('reminders.set', params)).reminder)

export const cancelReminder = async (sessionId: string) =>
  (await host('reminders.cancel', { sessionId })).cancelled

export const completeReminder = async (
  { sessionId, id }: Pick<SessionReminder, 'sessionId' | 'id'>,
  how: SessionReminderHow,
): Promise<SessionReminder> =>
  took((await host('reminders.complete', { sessionId, id, how })).reminder)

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
