// One-off work sessions: a Bot's dispatched task, a routine's run and a workflow step. Their work is
// over with the turn that ends it, so nothing is prepared for a next message until one comes.

import { kettuEventFrom, sessionReportFrom, type ThreadEntry } from '@shared/thread'
import type { SessionRecord } from '../storage'

type OneOffRecord = Pick<SessionRecord, 'origin' | 'task' | 'continued'>

/** Whether the session was started for one piece of work. A `task` that names no step is not. */
export function startedAsOneOff(record: Pick<SessionRecord, 'origin' | 'task'>): boolean {
  return (
    record.origin === 'bot_work' ||
    record.origin === 'routine' ||
    (record.origin === 'task' && record.task !== undefined)
  )
}

/** Whether nobody has written in a one-off session since it was given its work. */
export function isUncontinuedOneOff(record: OneOffRecord): boolean {
  return startedAsOneOff(record) && record.continued !== true
}

/**
 * Whether an entry is a message the user or another session wrote, and not one of Kettu's own: a
 * step's reminder, a card's answer, a restart's resume, or the report of work the session handed out.
 */
export function isWrittenMessage(entry: ThreadEntry): boolean {
  return (
    entry.kind === 'user' &&
    !entry.kettu &&
    !entry.approval &&
    !entry.shown &&
    !entry.from?.handoff &&
    sessionReportFrom(entry) === null &&
    kettuEventFrom(entry) === undefined
  )
}
