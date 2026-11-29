import { create } from 'zustand'
import type { AutoFixWatch } from '@shared/autofix'
import type { PullRequest } from '@shared/git'
import { hostAt } from '@renderer/lib/host'
import { gitHostKey } from './git'

export interface AutoFixStore {
  byHost: Record<string, Record<string, AutoFixWatch>>
  pending: Record<string, boolean>
}

function pendingKey(hostId: string | null, prUrl: string): string {
  return `${gitHostKey(hostId)}\0${prUrl}`
}

export const autoFixHostKey = (hostId: string | null): string => hostId ?? ''

export const useAutoFixStore = create<AutoFixStore>(() => ({
  byHost: {},
  pending: {},
}))

export function receiveAutoFixWatch(hostId: string | null, watch: AutoFixWatch): void {
  const key = gitHostKey(hostId)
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
    const watches = await hostAt(hostId, 'autofix.snapshot', undefined)
    const key = gitHostKey(hostId)
    const next: Record<string, AutoFixWatch> = {}
    for (const watch of watches) {
      next[watch.prUrl] = watch
    }
    useAutoFixStore.setState((state) => ({
      byHost: {
        ...state.byHost,
        [key]: next,
      },
    }))
  } catch (error) {
    console.warn('Could not load AutoFix snapshot', error)
  }
}

export function autoFixHostClosed(hostId: string | null): void {
  const key = gitHostKey(hostId)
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

export async function toggleAutoFix(
  hostId: string | null,
  projectPath: string,
  pr: PullRequest,
  enabled?: boolean,
): Promise<AutoFixWatch | null> {
  const pKey = pendingKey(hostId, pr.url)
  if (useAutoFixStore.getState().pending[pKey]) return null
  useAutoFixStore.setState((state) => ({
    pending: { ...state.pending, [pKey]: true },
  }))
  try {
    const watch = await hostAt(hostId, 'autofix.toggle', { projectPath, pr, enabled })
    receiveAutoFixWatch(hostId, watch)
    return watch
  } finally {
    useAutoFixStore.setState((state) => {
      const nextPending = { ...state.pending }
      delete nextPending[pKey]
      return { pending: nextPending }
    })
  }
}

export async function retryAutoFix(
  hostId: string | null,
  prUrl: string,
): Promise<AutoFixWatch | null> {
  const pKey = pendingKey(hostId, prUrl)
  if (useAutoFixStore.getState().pending[pKey]) return null
  useAutoFixStore.setState((state) => ({
    pending: { ...state.pending, [pKey]: true },
  }))
  try {
    const watch = await hostAt(hostId, 'autofix.retry', { prUrl })
    receiveAutoFixWatch(hostId, watch)
    return watch
  } finally {
    useAutoFixStore.setState((state) => {
      const nextPending = { ...state.pending }
      delete nextPending[pKey]
      return { pending: nextPending }
    })
  }
}
