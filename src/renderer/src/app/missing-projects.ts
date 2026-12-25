// On-demand recovery checks for projects whose folders were missing (e.g. an unmounted external
// drive). Runs only when at least one missing project exists, deduplicates overlapping checks per
// host, and never starts background polling timers.

import { create } from 'zustand'
import type { Project } from '@shared/agent-host'
import { errorCode, hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useProjectsStore } from '@renderer/stores/projects'
import { useViewStore } from '@renderer/stores/view'

interface MissingRecheckState {
  /** Host keys (`''` for local, else hostId) with a missing-folder check currently in flight. */
  checkingHosts: Readonly<Record<string, boolean>>
}

export const useMissingRecheckStore = create<MissingRecheckState>()(() => ({
  checkingHosts: {},
}))

const hostKey = (hostId: string | null): string => hostId ?? ''
const inFlightByHost = new Map<string, Promise<void>>()

/** Whether `project` has its primary folder or any extra source folder currently marked missing. */
export function isProjectMissingAnyFolder(
  project: Pick<Project, 'missing' | 'missingFolders'>,
): boolean {
  return project.missing || (project.missingFolders?.length ?? 0) > 0
}

/** Whether `hostId` currently has a missing-folder recheck in progress. */
export function useIsRecheckingMissingHost(hostId: string | null): boolean {
  const key = hostKey(hostId)
  return useMissingRecheckStore((s) => s.checkingHosts[key] === true)
}

function setHostChecking(key: string, checking: boolean): void {
  useMissingRecheckStore.setState((state) => {
    const prev = state.checkingHosts[key] === true
    if (prev === checking) return state
    const next = { ...state.checkingHosts }
    if (checking) next[key] = true
    else delete next[key]
    return { checkingHosts: next }
  })
}

async function recheckHost(hostId: string | null, rawPath?: string): Promise<void> {
  const key = hostKey(hostId)
  const existing = inFlightByHost.get(key)
  if (existing) return existing
  setHostChecking(key, true)
  const run = (async () => {
    try {
      let projects: Project[]
      try {
        projects = await hostAt(
          hostId,
          'projects.refreshMissing',
          rawPath ? { path: rawPath } : undefined,
        )
      } catch (error) {
        // Older remote hosts without `projects.refreshMissing` fall back to `projects.list`.
        if (errorCode(error) !== 'unknown_method') return
        projects = await hostAt(hostId, 'projects.list', undefined)
      }
      useProjectsStore.getState().setAll(projects, hostId)
    } catch {
      // Offline hosts or transient errors leave current project state intact.
    } finally {
      inFlightByHost.delete(key)
      setHostChecking(key, false)
    }
  })()
  inFlightByHost.set(key, run)
  return run
}

/**
 * Re-checks missing project folders on demand. When `projectPath` is given, only checks if that
 * project is currently missing; otherwise checks every host that currently has any missing
 * project. Returns immediately without sending any RPC when nothing is missing.
 */
export async function recheckMissingProjects(projectPath?: string): Promise<void> {
  const { projects } = useProjectsStore.getState()
  if (projectPath) {
    const target = projects.find((project) => project.path === projectPath)
    if (!target || !isProjectMissingAnyFolder(target)) return
    const hostId = hostOfPath(target.path)
    await recheckHost(hostId, hostPath(target.path))
    return
  }
  const hosts = new Set<string | null>()
  for (const project of projects) {
    if (isProjectMissingAnyFolder(project)) hosts.add(hostOfPath(project.path))
  }
  if (hosts.size === 0) return
  await Promise.all([...hosts].map((hostId) => recheckHost(hostId)))
}

/**
 * Watches active view navigation so opening or entering a missing project checks once on demand
 * without any polling timers.
 */
export function watchMissingProjects(): () => void {
  let lastChecked: string | null = null
  return useViewStore.subscribe((state, previous) => {
    const nextPath = state.projectPath
    if (nextPath === previous.projectPath) return
    if (!nextPath) {
      lastChecked = null
      return
    }
    const target = useProjectsStore.getState().projects.find((p) => p.path === nextPath)
    if (!target || !isProjectMissingAnyFolder(target)) {
      lastChecked = null
      return
    }
    if (lastChecked === nextPath) return
    lastChecked = nextPath
    void recheckMissingProjects(nextPath)
  })
}
