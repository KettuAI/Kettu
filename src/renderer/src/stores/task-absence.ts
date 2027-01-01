// Why a task is not among the listed ones: a list that failed to load says nothing about it, so
// only lists that were read without it make it gone.

import { useShallow } from 'zustand/react/shallow'
import { learnTaskHost, taskHost } from '@renderer/lib/host'
import { isAway, otherHosts, useHostsStore } from './hosts'
import { useTasksStore } from './tasks'
import { openTask } from './view'

export type TaskAbsence =
  | { kind: 'loading' }
  /** Every list it may be on was read without it. */
  | { kind: 'gone' }
  /** Its computer is not connected. */
  | { kind: 'away' }
  /** A list it may be on failed to load. */
  | { kind: 'failed'; error: string }

type Tasks = ReturnType<typeof useTasksStore.getState>
type Hosts = ReturnType<typeof useHostsStore.getState>

const LOADING: TaskAbsence = { kind: 'loading' }
const GONE: TaskAbsence = { kind: 'gone' }
const AWAY: TaskAbsence = { kind: 'away' }

/** The hosts whose lists may have the task: its own, or each one connected while that is unknown. */
function hostsOf(taskId: string, hosts: Hosts): (string | null)[] {
  const home = taskHost(taskId)
  if (home !== null) return [home]
  const connected = otherHosts(hosts).filter((host) => host.connection.state === 'online')
  return [null, ...connected.map((host) => host.id)]
}

function listError(hostId: string | null, tasks: Tasks): string | null {
  return hostId === null ? tasks.error : (tasks.remoteErrors[hostId] ?? null)
}

/** What a task missing from the summaries is; asked only for one that is missing. */
function absenceOf(taskId: string, tasks: Tasks, hosts: Hosts): TaskAbsence {
  const home = taskHost(taskId)
  const connection = otherHosts(hosts).find((host) => host.id === home)?.connection ?? null
  if (isAway(connection)) return AWAY
  const lists = hostsOf(taskId, hosts)
  const loading = lists.some((id) => (id === null ? !tasks.loaded : !tasks.remoteSettled[id]))
  if (loading) return LOADING
  for (const id of lists) {
    const error = listError(id, tasks)
    if (error !== null) return { kind: 'failed', error }
  }
  return GONE
}

export function useTaskAbsence(taskId: string): TaskAbsence {
  const hosts = useHostsStore()
  return useTasksStore(useShallow((tasks) => absenceOf(taskId, tasks, hosts)))
}

/** Whether no list has the task and every list it may be on was read. */
export function taskGone(taskId: string): boolean {
  const tasks = useTasksStore.getState()
  return (
    !tasks.summaries[taskId] && absenceOf(taskId, tasks, useHostsStore.getState()).kind === 'gone'
  )
}

/** Reads the lists again that failed to load and may have the task; nothing while they are read. */
export function retryTaskLists(taskId: string): void {
  const tasks = useTasksStore.getState()
  if (tasks.summaries[taskId]) return
  for (const id of hostsOf(taskId, useHostsStore.getState())) {
    if (listError(id, tasks) !== null) void tasks.reload(id)
  }
}

/**
 * Opens a task a conversation on `hostId` started, which may be on no list that was read; with
 * `stepId`, at what waits for the user in that step.
 */
export function openTaskOn(taskId: string, hostId: string | null, stepId?: string): void {
  if (hostId !== null && !useTasksStore.getState().summaries[taskId]) learnTaskHost(taskId, hostId)
  openTask(taskId, { stepId })
}
