// Parts of the host's handlers of the requests that a retry must not run twice.

import type { PortDevice } from '@shared/remote/device'
import type { FromSession } from '@shared/thread'
import { TASK_START_SCOPE } from '@shared/pending-send'
import type { Sends } from '../sends'
import type { SideQuestionOverrides } from '../connection'
import type { TaskEngine } from '../workflow/engine'

/** The sender as a paired computer names it, with that computer as its home. */
export function fromThere(from: FromSession, device: PortDevice | null | undefined): FromSession {
  return device ? { ...from, hostId: device.id, hostName: from.hostName || device.name } : from
}

/** What a side question sets apart from its session, or undefined for nothing. */
export function sideOverrides({
  model,
  effort,
  fast,
}: SideQuestionOverrides): SideQuestionOverrides | undefined {
  if (model === undefined && effort === undefined && fast === undefined) return undefined
  return {
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(fast !== undefined ? { fast } : {}),
  }
}

/** Starts a task once: a repeat gets the task as it is now, unless it was deleted since. */
export function startTaskOnce(
  sends: Sends,
  tasks: Pick<TaskEngine, 'get' | 'list'>,
  requestId: string | undefined,
  start: () => ReturnType<TaskEngine['start']>,
): ReturnType<TaskEngine['start']> {
  return sends.onceFor(
    TASK_START_SCOPE,
    requestId,
    start,
    (id) => tasks.get(id!),
    ({ id }) => id,
    (id) => tasks.list().some((task) => task.id === id),
  )
}
