import { useMemo } from 'react'
import type { Project, SessionSummary } from '@shared/agent-host'
import { findProjectForPath } from '@shared/project-ownership'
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
  return summary.permissionCount > 0 || summary.attention === 'error' || summary.status === 'failed'
}

function isRunning(summary: SessionSummary): boolean {
  return summary.status === 'running' || summary.status === 'starting'
}

// One line per computer with something going on, so a store change that moves no count leaves
// the subscribers alone.
function sessionSignature(
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
): string {
  const counts = new Map<string, [number, number]>()
  for (const summary of Object.values(byId)) {
    if (summary.archivedAt != null) continue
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

function taskSignature(tasks: Record<string, TaskSummary>, projects: readonly Project[]): string {
  const counts = new Map<string, [number, number]>()
  for (const task of Object.values(tasks)) {
    if (task.archivedAt != null || task.status !== 'running') continue
    const owner = findProjectForPath(projects, task.projectPath)
    if (owner && isProjectArchived(owner)) continue
    const key = hostActivityKey(hostOfPath(task.projectPath))
    const entry = counts.get(key) ?? [0, 0]
    if (task.needsYou || task.error) entry[0]++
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
 * Each computer's waiting and running sessions and tasks, keyed by `hostActivityKey`. Unread is
 * not counted, and neither is anything in an archived project. Off while `enabled` is false, so a
 * closed menu costs nothing.
 */
export function useHostActivity(enabled = true): ReadonlyMap<string, HostActivity> {
  const projects = useProjectsStore((s) => s.projects)
  const sessions = useSessionsStore((s) => (enabled ? sessionSignature(s.byId, projects) : ''))
  const tasks = useTasksStore((s) => (enabled ? taskSignature(s.summaries, projects) : ''))
  return useMemo(() => {
    const map = new Map<string, HostActivity>()
    addSignature(map, sessions)
    addSignature(map, tasks)
    return map
  }, [sessions, tasks])
}

export function activityOf(
  map: ReadonlyMap<string, HostActivity>,
  hostId: string | null,
): HostActivity {
  return map.get(hostActivityKey(hostId)) ?? NONE
}

/** Whether a computer other than `shownId` has something waiting; offline ones do not count. */
export function waitingElsewhere(
  map: ReadonlyMap<string, HostActivity>,
  hosts: readonly OtherHost[],
  shownId: string | null,
): boolean {
  const reachable = hosts.filter((host) => !isAway(host.connection))
  const ids = [null, ...reachable.map((host) => host.id)]
  return ids.some((id) => id !== shownId && activityOf(map, id).waiting > 0)
}
