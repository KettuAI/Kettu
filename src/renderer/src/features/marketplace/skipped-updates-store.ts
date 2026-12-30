// Per-host client-side ledger of Marketplace update versions the user chose to skip.
// Kettu plugins store skips on the host via `plugins.declineUpdate`; native plugins, skills,
// MCP servers, workflows, themes, and cards record their skipped target version here so sidebar
// dots and Installed update lists stay quiet until a newer version is published.

import { create } from 'zustand'
import { readJson, writeJson } from '@renderer/lib/storage'

const STORAGE_KEY = 'kettu.marketplace.skippedUpdates'

export const EMPTY_SKIPPED_UPDATES: Readonly<Record<string, string>> = Object.freeze({})

type SkippedByHost = Record<string, Record<string, string>>

function hostKey(hostId: string | null): string {
  return hostId ?? 'local'
}

function loadSkipped(): SkippedByHost {
  const raw = readJson<unknown>(STORAGE_KEY, {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const cleaned: SkippedByHost = {}
  for (const [host, map] of Object.entries(raw as Record<string, unknown>)) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue
    const entries: Record<string, string> = {}
    for (const [key, version] of Object.entries(map as Record<string, unknown>)) {
      if (typeof version === 'string' && version.length > 0) {
        entries[key] = version
      }
    }
    if (Object.keys(entries).length > 0) cleaned[host] = entries
  }
  return cleaned
}

interface SkippedUpdatesState {
  byHost: SkippedByHost
  skip: (hostId: string | null, key: string, version: string) => void
  clear: (hostId: string | null, key: string) => void
}

export const useSkippedUpdatesStore = create<SkippedUpdatesState>()((set) => ({
  byHost: loadSkipped(),

  skip: (hostId, key, version) => {
    if (!version) return
    const host = hostKey(hostId)
    set((state) => {
      const current = state.byHost[host]
      if (current?.[key] === version) return state
      const next: SkippedByHost = {
        ...state.byHost,
        [host]: { ...current, [key]: version },
      }
      writeJson(STORAGE_KEY, next)
      return { byHost: next }
    })
  },

  clear: (hostId, key) => {
    const host = hostKey(hostId)
    set((state) => {
      const current = state.byHost[host]
      if (!current || !(key in current)) return state
      const nextHost = { ...current }
      delete nextHost[key]
      const next: SkippedByHost = { ...state.byHost }
      if (Object.keys(nextHost).length > 0) next[host] = nextHost
      else delete next[host]
      writeJson(STORAGE_KEY, next)
      return { byHost: next }
    })
  },
}))

export function useSkippedUpdates(hostId: string | null): Readonly<Record<string, string>> {
  const key = hostKey(hostId)
  return useSkippedUpdatesStore((s) => s.byHost[key] ?? EMPTY_SKIPPED_UPDATES)
}

export function readSkippedUpdates(hostId: string | null): Readonly<Record<string, string>> {
  return useSkippedUpdatesStore.getState().byHost[hostKey(hostId)] ?? EMPTY_SKIPPED_UPDATES
}

export function skipMarketplaceUpdateVersion(
  hostId: string | null,
  key: string,
  version: string,
): void {
  useSkippedUpdatesStore.getState().skip(hostId, key, version)
}

export function clearMarketplaceUpdateVersion(hostId: string | null, key: string): void {
  useSkippedUpdatesStore.getState().clear(hostId, key)
}
