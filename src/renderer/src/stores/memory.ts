import { useSyncExternalStore } from 'react'
import { create } from 'zustand'
import type { MemoryProvidersConfig } from '@shared/memory'
import {
  MemoryProvidersQueue,
  type EnqueueMemoryProviderChangeOptions,
  type MemoryProviderMutationOutcome,
  type MemoryProvidersOverviewToken,
  type MemoryProvidersQueueSnapshot,
} from '@shared/memory-providers'

interface MemoryStore {
  /** How many times each host's memory or its switch changed, by host id, '' for this computer. */
  changes: Record<string, number>
  /** The project Settings › Memory shows, as its host writes the path, by host id. */
  project: Record<string, string>
}

/** Kettu's memory as the window follows it: a page that shows a host's reads again on a change. */
export const useMemoryStore = create<MemoryStore>()(() => ({ changes: {}, project: {} }))

const keyOf = (hostId: string | null): string => hostId ?? ''

const providerQueues = new Map<string, MemoryProvidersQueue>()

function providersQueueFor(hostId: string | null): MemoryProvidersQueue {
  const key = keyOf(hostId)
  let queue = providerQueues.get(key)
  if (!queue) {
    queue = new MemoryProvidersQueue()
    providerQueues.set(key, queue)
  }
  return queue
}

/** Captures queue freshness state right before starting a `memory.overview` request on `hostId`. */
export function beginMemoryProvidersOverviewRead(
  hostId: string | null,
): MemoryProvidersOverviewToken {
  return providersQueueFor(hostId).beginOverviewRead()
}

/** Reconciles a completed `memory.overview` provider config with the host's mutation queue. */
export function completeMemoryProvidersOverviewRead(
  hostId: string | null,
  providers: MemoryProvidersConfig,
  token: MemoryProvidersOverviewToken,
): 'applied' | 'deferred' | 'stale' {
  return providersQueueFor(hostId).completeOverviewRead(providers, token)
}

/** Enqueues a serialized `memory.setProviders` update on `hostId` against the latest confirmed config. */
export function enqueueMemoryProvidersChange<TMeta = undefined>(
  hostId: string | null,
  options: EnqueueMemoryProviderChangeOptions<TMeta>,
): Promise<MemoryProviderMutationOutcome<TMeta>> {
  return providersQueueFor(hostId).enqueue(options)
}

/** Live snapshot of `hostId`'s memory providers mutation queue (effective config + per-target busy). */
export function useMemoryProvidersQueueState(hostId: string | null): MemoryProvidersQueueSnapshot {
  const queue = providersQueueFor(hostId)
  return useSyncExternalStore(queue.subscribe, queue.getSnapshot)
}

/** A host's memory changed, null being this computer. */
export function memoryChanged(hostId: string | null): void {
  const key = keyOf(hostId)
  useMemoryStore.setState((s) => ({
    changes: { ...s.changes, [key]: (s.changes[key] ?? 0) + 1 },
  }))
}

/** A count that moves on every change of the host's memory, for a read to depend on. */
export function useMemoryChanges(hostId: string | null): number {
  return useMemoryStore((s) => s.changes[keyOf(hostId)] ?? 0)
}

/** Sentinel stored in `project` when Settings > Memory shows entries across all projects. */
export const ALL_MEMORY_PROJECTS = '*'

/** The project Settings › Memory shows for the host, null until one is chosen. */
export function useMemoryProject(hostId: string | null): string | null {
  return useMemoryStore((s) => s.project[keyOf(hostId)] ?? null)
}

/** Reads the host's current selected memory project without subscribing. */
export function getMemoryProject(hostId: string | null): string | null {
  return useMemoryStore.getState().project[keyOf(hostId)] ?? null
}

export function chooseMemoryProject(hostId: string | null, project: string): void {
  const key = keyOf(hostId)
  useMemoryStore.setState((s) =>
    s.project[key] === project ? s : { project: { ...s.project, [key]: project } },
  )
}
