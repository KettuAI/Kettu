// What failed to install on which computer, kept while the window is open so the item page's
// list of computers, Installed's Needs you cards and its side-by-side table can show the cause
// and offer another try. Nothing is stored on disk: a failure that outlives the window is moot.

import { create } from 'zustand'
import {
  createPluginRetryRegistry,
  type MatrixKind,
  type PluginInstallRetryParams,
  type PluginRetryHandler,
} from '@shared/marketplace-computers'

export type { PluginInstallRetryParams }

/**
 * How a failed install is retried: serializable parameters for interactive plugin installs
 * (dispatched to the currently mounted Marketplace dialog host), or a stateless callback for
 * non-interactive batch installs.
 */
export type InstallFailureRetry = PluginInstallRetryParams | (() => void)

export interface InstallFailure {
  hostId: string | null
  /** The thing's key, the same on every computer. */
  key: string
  kind: MatrixKind
  name: string
  meta: string
  /** Why it failed, when the host or the install said. */
  reason: string | null
  at: number
  /** Tries the install again on that computer. */
  retry: InstallFailureRetry
}

interface FailureStore {
  failures: Record<string, InstallFailure>
  record: (failure: InstallFailure) => void
  clear: (hostId: string | null, key: string) => void
}

export const failureId = (hostId: string | null, key: string): string => `${hostId ?? ''}|${key}`

const pluginRetryRegistry = createPluginRetryRegistry()

/** Registers a mounted plugin-install host so cross-page failure retries open a live consent card. */
export function registerPluginRetryHost(handler: PluginRetryHandler): () => void {
  return pluginRetryRegistry.register(handler)
}

/** Retries a recorded install failure via the mounted plugin host or its stateless callback. */
export function retryInstallFailure(failure: Pick<InstallFailure, 'retry'>): Promise<boolean> {
  if (typeof failure.retry === 'function') {
    failure.retry()
    return Promise.resolve(true)
  }
  return pluginRetryRegistry.dispatch(failure.retry)
}

export const useInstallFailures = create<FailureStore>()((set) => ({
  failures: {},
  record: (failure) =>
    set((state) => ({
      failures: { ...state.failures, [failureId(failure.hostId, failure.key)]: failure },
    })),
  clear: (hostId, key) =>
    set((state) => {
      const id = failureId(hostId, key)
      if (!(id in state.failures)) return state
      return {
        failures: Object.fromEntries(Object.entries(state.failures).filter(([k]) => k !== id)),
      }
    }),
}))

/** The failure recorded for one computer and thing, if any. */
export function useInstallFailure(
  hostId: string | null,
  key: string | null,
): InstallFailure | null {
  return useInstallFailures((state) =>
    key ? (state.failures[failureId(hostId, key)] ?? null) : null,
  )
}
