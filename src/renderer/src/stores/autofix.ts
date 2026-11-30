import { create } from 'zustand'
import type { AutoFixWatch } from '@shared/autofix'
import type { PullRequest } from '@shared/git'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage, hostAt } from '@renderer/lib/host'

export interface AutoFixStore {
  byHost: Record<string, Record<string, AutoFixWatch>>
  pending: Record<string, boolean>
}

export const autoFixHostKey = (hostId: string | null): string => hostId ?? ''

export function autoFixPendingKey(hostId: string | null, prUrl: string): string {
  return `${autoFixHostKey(hostId)}\0${prUrl}`
}

export const useAutoFixStore = create<AutoFixStore>(() => ({
  byHost: {},
  pending: {},
}))

const hostRevisions = new Map<string, number>()
const closedRevisions = new Map<string, number>()

export function receiveAutoFixWatch(hostId: string | null, watch: AutoFixWatch): void {
  const key = autoFixHostKey(hostId)
  hostRevisions.set(key, (hostRevisions.get(key) ?? 0) + 1)
  useAutoFixStore.setState((state) => {
    const prevHost = state.byHost[key] ?? {}
    return {
      byHost: {
        ...state.byHost,
        [key]: {
          ...prevHost,
          [watch.prUrl]: watch,
        },
      },
    }
  })
}

export async function loadAutoFixSnapshot(hostId: string | null): Promise<void> {
  try {
    const key = autoFixHostKey(hostId)
    const startRevision = hostRevisions.get(key) ?? 0
    const startClosedRevision = closedRevisions.get(key) ?? 0
    const watches = await hostAt(hostId, 'autofix.snapshot', undefined)
    if ((closedRevisions.get(key) ?? 0) !== startClosedRevision) return
    const next: Record<string, AutoFixWatch> = {}
    for (const watch of watches) {
      next[watch.prUrl] = watch
    }
    useAutoFixStore.setState((state) => {
      const merged: Record<string, AutoFixWatch> = { ...next }
      if ((hostRevisions.get(key) ?? 0) !== startRevision) {
        const current = state.byHost[key] ?? {}
        for (const [url, existing] of Object.entries(current)) {
          const fromSnapshot = merged[url]
          if (!fromSnapshot || existing.updatedAt >= fromSnapshot.updatedAt) {
            merged[url] = existing
          }
        }
      }
      return {
        byHost: {
          ...state.byHost,
          [key]: merged,
        },
      }
    })
  } catch (error) {
    console.warn('Could not load AutoFix snapshot', error)
  }
}

export function autoFixHostClosed(hostId: string | null): void {
  const key = autoFixHostKey(hostId)
  hostRevisions.set(key, (hostRevisions.get(key) ?? 0) + 1)
  closedRevisions.set(key, (closedRevisions.get(key) ?? 0) + 1)
  const prefix = `${key}\0`
  useAutoFixStore.setState((state) => {
    const byHost = { ...state.byHost }
    delete byHost[key]
    const pending = { ...state.pending }
    for (const k of Object.keys(pending)) {
      if (k.startsWith(prefix)) delete pending[k]
    }
    return { byHost, pending }
  })
}

async function runAutoFixAction(
  hostId: string | null,
  prUrl: string,
  action: () => Promise<AutoFixWatch>,
): Promise<AutoFixWatch | null> {
  const pKey = autoFixPendingKey(hostId, prUrl)
  if (useAutoFixStore.getState().pending[pKey]) return null
  useAutoFixStore.setState((state) => ({
    pending: { ...state.pending, [pKey]: true },
  }))
  try {
    const watch = await action()
    receiveAutoFixWatch(hostId, watch)
    return watch
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
    return null
  } finally {
    useAutoFixStore.setState((state) => {
      const nextPending = { ...state.pending }
      delete nextPending[pKey]
      return { pending: nextPending }
    })
  }
}

export async function toggleAutoFix(
  hostId: string | null,
  projectPath: string,
  pr: PullRequest,
  enabled?: boolean,
): Promise<AutoFixWatch | null> {
  return runAutoFixAction(hostId, pr.url, () =>
    hostAt(hostId, 'autofix.toggle', { projectPath, pr, enabled }),
  )
}

export async function retryAutoFix(
  hostId: string | null,
  prUrl: string,
): Promise<AutoFixWatch | null> {
  return runAutoFixAction(hostId, prUrl, () => hostAt(hostId, 'autofix.retry', { prUrl }))
}
