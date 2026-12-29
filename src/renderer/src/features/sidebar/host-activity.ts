import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { collectWorkflowStepSessions, hasWorkflowSessionWaiting } from '@shared/activity-workflow'
import type { Project, SessionSummary } from '@shared/agent-host'
import { waitingElsewhereCount as countWaitingElsewhere } from '@shared/computer-switcher'
import { findProjectForPath } from '@shared/project-ownership'
import { needsYou, userWaitingCount } from '@shared/session-groups'
import type { TaskSummary } from '@shared/workflow'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isAway, type OtherHost } from '@renderer/stores/hosts'
import {
  isProjectArchived,
  isSessionInArchivedProject,
  useProjectsStore,
} from '@renderer/stores/projects'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'

/** What a computer has going on: what waits for you (errors included) and what runs. */
export interface HostActivity {
  waiting: number
  running: number
}

const NONE: HostActivity = { waiting: 0, running: 0 }

/** The key a computer's activity is kept under; this computer's is the empty string. */
export function hostActivityKey(hostId: string | null): string {
  return hostId ?? ''
}

function isWaiting(summary: SessionSummary): boolean {
  return (
    needsYou(summary) ||
    summary.folderAsk !== undefined ||
    userWaitingCount(summary) > 0 ||
    summary.attention === 'error' ||
    summary.status === 'failed'
  )
}

// A wait that is not the user's is a Bot answering for its work session, which counts as running.
function isRunning(summary: SessionSummary): boolean {
  return (
    summary.status === 'running' ||
    summary.status === 'starting' ||
    hasWorkflowSessionWaiting(summary)
  )
}

/** The running tasks that count, each once on its own computer. */
function countedTasks(
  tasks: Record<string, TaskSummary>,
  projects: readonly Project[],
): TaskSummary[] {
  return Object.values(tasks).filter((task) => {
    if (task.archivedAt != null || task.status !== 'running') return false
    const owner = findProjectForPath(projects, task.projectPath)
    return !(owner && isProjectArchived(owner))
  })
}

// The sessions a counted task already stands for: its steps' and their sub-sessions, on its own
// computer only, so a step that runs on another one still counts there.
function sessionsInTasks(
  byId: Record<string, SessionSummary>,
  tasks: readonly TaskSummary[],
): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const task of tasks) {
    const hostId = hostOfPath(task.projectPath)
    for (const session of collectWorkflowStepSessions(task, byId)) {
      if (hostOfSession(session) === hostId) ids.add(session.id)
    }
  }
  return ids
}

// One line per computer with something going on, so a store change that moves no count leaves
// the subscribers alone.
function sessionSignature(
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  tasks: readonly TaskSummary[],
): string {
  const inTasks = sessionsInTasks(byId, tasks)
  const counts = new Map<string, [number, number]>()
  for (const summary of Object.values(byId)) {
    if (summary.archivedAt != null || summary.side || inTasks.has(summary.id)) continue
    const waiting = isWaiting(summary)
    const running = !waiting && isRunning(summary)
    if (!waiting && !running) continue
    if (isSessionInArchivedProject(summary, projects)) continue
    const key = hostActivityKey(hostOfSession(summary))
    const entry = counts.get(key) ?? [0, 0]
    if (waiting) entry[0]++
    else entry[1]++
    counts.set(key, entry)
  }
  return [...counts].map(([key, [w, r]]) => `${key}\t${w}\t${r}`).join('\n')
}

function addSignature(into: Map<string, HostActivity>, signature: string): void {
  if (!signature) return
  for (const line of signature.split('\n')) {
    const [key = '', w = '0', r = '0'] = line.split('\t')
    const prev = into.get(key) ?? NONE
    into.set(key, { waiting: prev.waiting + Number(w), running: prev.running + Number(r) })
  }
}

/**
 * Each computer's waiting and running sessions and tasks, keyed by `hostActivityKey`. A running
 * task counts once on its computer, its steps' sessions there not again. Unread is not counted, and
 * neither is anything in an archived project. Off while `enabled` is false, so a closed menu costs
 * nothing.
 */
export function useHostActivity(enabled = true): ReadonlyMap<string, HostActivity> {
  const projects = useProjectsStore((s) => s.projects)
  const tasks = useTasksStore(
    useShallow((s) => (enabled ? countedTasks(s.summaries, projects) : [])),
  )
  const sessions = useSessionsStore((s) =>
    enabled ? sessionSignature(s.byId, projects, tasks) : '',
  )
  return useMemo(() => {
    const map = new Map<string, HostActivity>()
    addSignature(map, sessions)
    for (const task of tasks) {
      const key = hostActivityKey(hostOfPath(task.projectPath))
      const { waiting, running } = map.get(key) ?? NONE
      const waits = task.needsYou || task.error
      map.set(key, {
        waiting: waiting + (waits ? 1 : 0),
        running: running + (waits ? 0 : 1),
      })
    }
    return map
  }, [sessions, tasks])
}

export function activityOf(
  map: ReadonlyMap<string, HostActivity>,
  hostId: string | null,
): HostActivity {
  return map.get(hostActivityKey(hostId)) ?? NONE
}

/** Count of waiting items on reachable computers not currently shown in `shownIds`. */
export function waitingElsewhereCount(
  map: ReadonlyMap<string, HostActivity>,
  hosts: readonly OtherHost[],
  shownIds: readonly (string | null)[],
  homeHostAway = false,
): number {
  return countWaitingElsewhere(
    (id) => activityOf(map, id).waiting,
    hosts.map((host) => ({ id: host.id, away: isAway(host.connection) })),
    shownIds,
    homeHostAway,
  )
}

/** Whether a reachable computer outside `shown` has something waiting; offline ones do not count. */
export function waitingElsewhere(
  map: ReadonlyMap<string, HostActivity>,
  hosts: readonly OtherHost[],
  shown: string | null | readonly (string | null)[],
  homeHostAway = false,
): boolean {
  const shownIds = Array.isArray(shown) ? shown : [shown]
  return waitingElsewhereCount(map, hosts, shownIds, homeHostAway) > 0
}
