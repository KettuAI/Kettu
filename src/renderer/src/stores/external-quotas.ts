import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { ExternalQuotaSnapshot } from '@shared/external-quotas'
import { errorMessage, hostAt } from '@renderer/lib/host'

const RING_SOURCES_KEY = 'kettu:external-quota:ring-sources:v1'
const COLLAPSED_SOURCES_KEY = 'kettu:external-quota:collapsed:v1'

export interface ExternalQuotaHostSlice {
  snapshot: ExternalQuotaSnapshot | null
  loading: boolean
  loaded: boolean
  error: string | null
}

export const EMPTY_EXTERNAL_QUOTA_SLICE: ExternalQuotaHostSlice = {
  snapshot: null,
  loading: false,
  loaded: false,
  error: null,
}

const EMPTY_SNAPSHOT: ExternalQuotaSnapshot = {
  sources: [],
  cards: [],
  updatedAt: 0,
}

export function externalQuotaHostKey(hostId: string | null): string {
  return hostId ?? ''
}

export function externalSourcePrefKey(hostId: string | null, sourceKey: string): string {
  return `${hostId ?? ''}\0${sourceKey}`
}

function readBoolMap(storageKey: string): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(storageKey)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'boolean') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeBoolMap(storageKey: string, map: Record<string, boolean>): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(map))
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

interface ExternalQuotasState {
  byHost: Record<string, ExternalQuotaHostSlice>
  /** External sources opted into the main ring & summary tile (`prefKey -> true`). */
  ringSources: Record<string, boolean>
  /** External source sections collapsed by the user (`prefKey -> true`). */
  collapsedSources: Record<string, boolean>
}

export const useExternalQuotasStore = create<ExternalQuotasState>(() => ({
  byHost: {},
  ringSources: readBoolMap(RING_SOURCES_KEY),
  collapsedSources: readBoolMap(COLLAPSED_SOURCES_KEY),
}))

const readSeq = new Map<string, number>()

function nextSeq(key: string): number {
  const n = (readSeq.get(key) ?? 0) + 1
  readSeq.set(key, n)
  return n
}

function isLatestSeq(key: string, seq: number): boolean {
  return readSeq.get(key) === seq
}

/** Loads the cached external quota snapshot from one host. */
export async function loadExternalQuotas(hostId: string | null): Promise<ExternalQuotaSnapshot> {
  const key = externalQuotaHostKey(hostId)
  const seq = nextSeq(key)
  useExternalQuotasStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [key]: {
        ...(s.byHost[key] ?? EMPTY_EXTERNAL_QUOTA_SLICE),
        loading: true,
        error: null,
      },
    },
  }))
  try {
    const snapshot = await hostAt(hostId, 'usage.externalQuotas', undefined)
    if (isLatestSeq(key, seq)) {
      useExternalQuotasStore.setState((s) => ({
        byHost: {
          ...s.byHost,
          [key]: {
            snapshot,
            loading: false,
            loaded: true,
            error: null,
          },
        },
      }))
    }
    return snapshot
  } catch (error) {
    const message = errorMessage(error)
    // Older remote hosts may not implement usage.externalQuotas yet; treat as empty cleanly.
    const unsupported = /unknown method|not implemented|method not found/i.test(message)
    if (isLatestSeq(key, seq)) {
      useExternalQuotasStore.setState((s) => ({
        byHost: {
          ...s.byHost,
          [key]: {
            snapshot: unsupported ? EMPTY_SNAPSHOT : (s.byHost[key]?.snapshot ?? EMPTY_SNAPSHOT),
            loading: false,
            loaded: true,
            error: unsupported ? null : message,
          },
        },
      }))
    }
    return EMPTY_SNAPSHOT
  }
}

/** Loads the cached snapshot once per host if not already loaded or loading. */
export function ensureExternalQuotas(hostId: string | null): void {
  const key = externalQuotaHostKey(hostId)
  const slice = useExternalQuotasStore.getState().byHost[key]
  if (slice?.loaded || slice?.loading) return
  void loadExternalQuotas(hostId)
}

/** Actively refreshes one or all external quota sources on a host. */
export async function refreshExternalQuotas(
  hostId: string | null,
  input?: { sourceKey?: string; force?: boolean },
): Promise<ExternalQuotaSnapshot> {
  const key = externalQuotaHostKey(hostId)
  const seq = nextSeq(key)
  useExternalQuotasStore.setState((s) => ({
    byHost: {
      ...s.byHost,
      [key]: {
        ...(s.byHost[key] ?? EMPTY_EXTERNAL_QUOTA_SLICE),
        loading: true,
        error: null,
      },
    },
  }))
  try {
    const snapshot = await hostAt(hostId, 'usage.refreshExternalQuotas', input)
    if (isLatestSeq(key, seq)) {
      useExternalQuotasStore.setState((s) => ({
        byHost: {
          ...s.byHost,
          [key]: {
            snapshot,
            loading: false,
            loaded: true,
            error: null,
          },
        },
      }))
    }
    return snapshot
  } catch (error) {
    const message = errorMessage(error)
    const unsupported = /unknown method|not implemented|method not found/i.test(message)
    if (isLatestSeq(key, seq)) {
      useExternalQuotasStore.setState((s) => ({
        byHost: {
          ...s.byHost,
          [key]: {
            snapshot: unsupported ? EMPTY_SNAPSHOT : (s.byHost[key]?.snapshot ?? EMPTY_SNAPSHOT),
            loading: false,
            loaded: true,
            error: unsupported ? null : message,
          },
        },
      }))
    }
    return useExternalQuotasStore.getState().byHost[key]?.snapshot ?? EMPTY_SNAPSHOT
  }
}

/** Called when a host broadcasts `usage.externalQuotasChanged`. */
export function receiveExternalQuotasChanged(hostId: string | null): void {
  const key = externalQuotaHostKey(hostId)
  if (hostId === null || useExternalQuotasStore.getState().byHost[key]?.loaded) {
    void loadExternalQuotas(hostId)
  }
}

export function setExternalSourceInRing(prefKey: string, included: boolean): void {
  useExternalQuotasStore.setState((s) => {
    const next = { ...s.ringSources }
    if (included) next[prefKey] = true
    else delete next[prefKey]
    writeBoolMap(RING_SOURCES_KEY, next)
    return { ringSources: next }
  })
}

export function toggleExternalSourceInRing(prefKey: string): void {
  const current = Boolean(useExternalQuotasStore.getState().ringSources[prefKey])
  setExternalSourceInRing(prefKey, !current)
}

export function toggleExternalSourceCollapsed(prefKey: string): void {
  useExternalQuotasStore.setState((s) => {
    const next = { ...s.collapsedSources }
    if (next[prefKey]) delete next[prefKey]
    else next[prefKey] = true
    writeBoolMap(COLLAPSED_SOURCES_KEY, next)
    return { collapsedSources: next }
  })
}

/** Ensures and reads one host's external quota slice. */
export function useHostExternalQuotas(hostId: string | null): ExternalQuotaHostSlice {
  const key = externalQuotaHostKey(hostId)
  const slice = useExternalQuotasStore((s) => s.byHost[key] ?? EMPTY_EXTERNAL_QUOTA_SLICE)
  useEffect(() => {
    ensureExternalQuotas(hostId)
  }, [hostId])
  return slice
}

/** Ensures and subscribes to external quota slices for a list of hosts. */
export function useHostsExternalQuotas(hostIds: readonly (string | null)[]): {
  byHost: Record<string, ExternalQuotaHostSlice>
  loading: boolean
} {
  const byHost = useExternalQuotasStore((s) => s.byHost)
  const hostSig = hostIds.map((id) => id ?? '').join('\0')
  useEffect(() => {
    for (const id of hostIds) {
      ensureExternalQuotas(id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hostSig])
  const loading = useMemo(
    () => hostIds.some((id) => byHost[externalQuotaHostKey(id)]?.loading === true),
    [byHost, hostIds],
  )
  return { byHost, loading }
}
