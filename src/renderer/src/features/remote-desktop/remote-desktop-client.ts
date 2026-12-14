// Unified client transport for Remote Desktop:
// - `hostId === null`: speaks to `window.kettu.remoteDesktop` (local host in desktop app, or
//   connected remote host in the web client).
// - `hostId !== null`: speaks to a paired remote host via `window.kettu.hosts.request` and
//   `window.kettu.hosts.onSession`, decoding base64 frame payloads to `Uint8Array`.

import { useCallback, useEffect, useSyncExternalStore } from 'react'
import {
  isRemoteDesktopLocalMethod,
  type RemoteDesktopBinaryViewerHandle,
  type RemoteDesktopBinaryViewerOpenParams,
  type RemoteDesktopContract,
  type RemoteDesktopEvent,
  type RemoteDesktopHostStatus,
  type RemoteDesktopMethod,
  type RemoteDesktopRemoteMethod,
} from '@shared/remote-desktop'

function decodeBase64Bytes(text: string): Uint8Array {
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function normalizeEvent(raw: unknown): RemoteDesktopEvent | null {
  if (!raw || typeof raw !== 'object') return null
  const evt = raw as { type?: unknown; data?: unknown }
  if (typeof evt.type !== 'string' || !evt.type.startsWith('remoteDesktop.')) return null
  if (evt.type === 'remoteDesktop.frame' && typeof evt.data === 'string') {
    return {
      ...(raw as Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }>),
      data: decodeBase64Bytes(evt.data),
    }
  }
  return raw as RemoteDesktopEvent
}

/**
 * Opens a zero-base64 binary Data Lane viewer session (`rd/control` + `rd/video`) when supported
 * by the platform bridge (Desktop remote hosts and Web clients). Returns null for local desktop
 * preview so the caller uses the local MessagePort RPC path directly.
 */
export function openRemoteDesktopBinaryViewer(
  hostId: string | null,
  params?: RemoteDesktopBinaryViewerOpenParams,
): RemoteDesktopBinaryViewerHandle | null {
  const opener = window.kettu.remoteDesktop.openBinaryViewer
  if (!opener) return null
  if (hostId === null && window.kettu.client === 'desktop') return null
  return opener(hostId, params)
}

export async function requestRemoteDesktop<M extends RemoteDesktopMethod>(
  hostId: string | null,
  method: M,
  params: RemoteDesktopContract[M]['params'],
): Promise<RemoteDesktopContract[M]['result']> {
  if (hostId === null) {
    return window.kettu.remoteDesktop.request(method, params)
  }
  if (isRemoteDesktopLocalMethod(method)) {
    throw new Error('This Remote Desktop action is only available locally on the host computer')
  }
  return (await window.kettu.hosts.request(
    hostId,
    method as RemoteDesktopRemoteMethod,
    params,
  )) as RemoteDesktopContract[M]['result']
}

export function subscribeRemoteDesktop(
  hostId: string | null,
  listener: (event: RemoteDesktopEvent) => void,
): () => void {
  if (hostId === null) {
    return window.kettu.remoteDesktop.onEvent((event) => {
      const normalized = normalizeEvent(event)
      if (normalized) listener(normalized)
    })
  }
  return window.kettu.hosts.onSession((eventHostId, change) => {
    if (eventHostId !== hostId || change.kind !== 'event') return
    const normalized = normalizeEvent(change.event)
    if (normalized) listener(normalized)
  })
}

const UNSUPPORTED_STATUS: RemoteDesktopHostStatus = {
  supported: false,
  installed: false,
  enabled: false,
  permissions: { screenRecording: false, accessibility: false },
  permissionsReady: false,
  hardwareEncoder: false,
  displays: [],
  activeController: null,
  viewerCount: 0,
  agentOperator: null,
}

const statusCache = new Map<string, RemoteDesktopHostStatus>()
const statusRevisions = new Map<string, number>()
const inFlightStatus = new Map<string, Promise<RemoteDesktopHostStatus>>()
const statusListeners = new Map<string, Set<() => void>>()
const allStatusListeners = new Set<() => void>()
const liveSubscriptions = new Map<string, { count: number; unsub: () => void }>()
let allStatusesSnapshot: Readonly<Record<string, RemoteDesktopHostStatus>> = {}

function statusCacheKey(hostId: string | null): string {
  return hostId ?? 'self'
}

function rebuildAllStatusesSnapshot(): void {
  const next: Record<string, RemoteDesktopHostStatus> = {}
  for (const [key, value] of statusCache) next[key] = value
  allStatusesSnapshot = next
}

function notifyAllStatusListeners(): void {
  rebuildAllStatusesSnapshot()
  if (allStatusListeners.size === 0) return
  for (const listener of [...allStatusListeners]) {
    listener()
  }
}

function bumpStatusRevision(key: string): number {
  const next = (statusRevisions.get(key) ?? 0) + 1
  statusRevisions.set(key, next)
  return next
}

function notifyStatusListeners(key: string): void {
  notifyAllStatusListeners()
  const listeners = statusListeners.get(key)
  if (!listeners || listeners.size === 0) return
  for (const listener of [...listeners]) {
    listener()
  }
}

function isSameHostStatus(
  prev: RemoteDesktopHostStatus | undefined,
  next: RemoteDesktopHostStatus,
): boolean {
  if (!prev) return false
  if (prev === next) return true
  return (
    prev.supported === next.supported &&
    prev.installed === next.installed &&
    prev.enabled === next.enabled &&
    prev.permissionsReady === next.permissionsReady &&
    prev.permissions.screenRecording === next.permissions.screenRecording &&
    prev.permissions.accessibility === next.permissions.accessibility &&
    prev.hardwareEncoder === next.hardwareEncoder &&
    prev.viewerCount === next.viewerCount &&
    prev.activeController?.viewerId === next.activeController?.viewerId &&
    prev.activeController?.deviceId === next.activeController?.deviceId &&
    prev.activeController?.deviceName === next.activeController?.deviceName &&
    prev.activeController?.via === next.activeController?.via &&
    prev.agentOperator?.sessionId === next.agentOperator?.sessionId &&
    prev.agentOperator?.agentName === next.agentOperator?.agentName &&
    prev.displays.length === next.displays.length &&
    prev.displays.every((display, index) => {
      const other = next.displays[index]
      return (
        other !== undefined &&
        display.id === other.id &&
        display.index === other.index &&
        display.name === other.name &&
        display.width === other.width &&
        display.height === other.height &&
        display.scaleFactor === other.scaleFactor &&
        display.primary === other.primary
      )
    })
  )
}

function writeStatusCache(key: string, next: RemoteDesktopHostStatus): void {
  bumpStatusRevision(key)
  if (isSameHostStatus(statusCache.get(key), next)) return
  statusCache.set(key, next)
  notifyStatusListeners(key)
}

function subscribeCachedStatus(key: string, listener: () => void): () => void {
  let listeners = statusListeners.get(key)
  if (!listeners) {
    listeners = new Set()
    statusListeners.set(key, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = statusListeners.get(key)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) statusListeners.delete(key)
  }
}

function retainLiveStatusSubscription(hostId: string | null): () => void {
  const key = statusCacheKey(hostId)
  const existing = liveSubscriptions.get(key)
  if (existing) {
    existing.count += 1
  } else {
    const unsub = subscribeRemoteDesktop(hostId, (event) => {
      if (event.type === 'remoteDesktop.status') {
        writeStatusCache(key, event.status)
      }
    })
    liveSubscriptions.set(key, { count: 1, unsub })
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const entry = liveSubscriptions.get(key)
    if (!entry) return
    entry.count -= 1
    if (entry.count <= 0) {
      liveSubscriptions.delete(key)
      entry.unsub()
    }
  }
}

function fetchRemoteDesktopHostStatus(
  hostId: string | null,
  force = false,
): Promise<RemoteDesktopHostStatus> {
  const key = statusCacheKey(hostId)
  if (!force) {
    const existing = inFlightStatus.get(key)
    if (existing) return existing
  }
  const startRevision = force ? bumpStatusRevision(key) : (statusRevisions.get(key) ?? 0)
  const pending = requestRemoteDesktop(hostId, 'remoteDesktop.status', {})
    .then((next) => {
      if ((statusRevisions.get(key) ?? 0) === startRevision) {
        writeStatusCache(key, next)
      }
      return statusCache.get(key) ?? next
    })
    .catch(() => {
      if ((statusRevisions.get(key) ?? 0) === startRevision) {
        writeStatusCache(key, UNSUPPORTED_STATUS)
      }
      return statusCache.get(key) ?? UNSUPPORTED_STATUS
    })
    .finally(() => {
      if (inFlightStatus.get(key) === pending) {
        inFlightStatus.delete(key)
      }
    })
  inFlightStatus.set(key, pending)
  return pending
}

/**
 * Prefetches `remoteDesktop.status` for a host into the module-level cache so menus can render
 * settled availability immediately on open without jumping in size. Concurrent requests for the
 * same host share a single in-flight RPC.
 */
export function prefetchRemoteDesktopHostStatus(hostId: string | null): void {
  void fetchRemoteDesktopHostStatus(hostId)
}

/** Forces a fresh `remoteDesktop.status` fetch for `hostId` and updates the shared cache. */
export function refreshRemoteDesktopHostStatus(
  hostId: string | null,
): Promise<RemoteDesktopHostStatus> {
  return fetchRemoteDesktopHostStatus(hostId, true)
}

/** Keeps a ref-counted live `remoteDesktop.status` event subscription active for `hostId`. */
export function retainRemoteDesktopStatusSubscription(hostId: string | null): () => void {
  return retainLiveStatusSubscription(hostId)
}

/** Subscribes to the snapshot of all cached per-host Remote Desktop statuses (`key = hostId ?? 'self'`). */
export function useCachedRemoteDesktopStatuses(): Readonly<
  Record<string, RemoteDesktopHostStatus>
> {
  return useSyncExternalStore(
    (onStoreChange) => {
      allStatusListeners.add(onStoreChange)
      return () => {
        allStatusListeners.delete(onStoreChange)
      }
    },
    () => allStatusesSnapshot,
    () => allStatusesSnapshot,
  )
}

/**
 * Clears cached `remoteDesktop.status` state for one host (or all hosts when omitted) and
 * invalidates any in-flight request so stale responses cannot repopulate the cache.
 */
export function clearRemoteDesktopHostStatusCache(hostId?: string | null): void {
  if (hostId === undefined) {
    for (const key of inFlightStatus.keys()) bumpStatusRevision(key)
    statusCache.clear()
    inFlightStatus.clear()
    notifyAllStatusListeners()
    for (const key of statusListeners.keys()) notifyStatusListeners(key)
    return
  }
  const key = statusCacheKey(hostId)
  bumpStatusRevision(key)
  inFlightStatus.delete(key)
  if (statusCache.delete(key)) {
    notifyStatusListeners(key)
  }
}

/**
 * Fetches and live-tracks `remoteDesktop.status` for a target host (`hostId === null` for the
 * web client's connected host or local desktop host; `hostId !== null` for a paired desktop host).
 * Reads synchronously from the per-host cache when `enabled` is true and refreshes in the
 * background so menus reopen without flashing back to a loading state.
 */
export function useRemoteDesktopHostStatus(
  hostId: string | null,
  enabled: boolean,
): {
  status: RemoteDesktopHostStatus | null
  loading: boolean
  refresh: () => void
} {
  const key = statusCacheKey(hostId)
  const subscribe = useCallback(
    (onStoreChange: () => void) => (enabled ? subscribeCachedStatus(key, onStoreChange) : () => {}),
    [key, enabled],
  )
  const getSnapshot = useCallback(
    () => (enabled ? (statusCache.get(key) ?? null) : null),
    [key, enabled],
  )
  const status = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const refresh = useCallback(() => {
    if (!enabled) return
    void fetchRemoteDesktopHostStatus(hostId, true)
  }, [hostId, enabled])

  useEffect(() => {
    if (!enabled) return
    void fetchRemoteDesktopHostStatus(hostId)
    return retainLiveStatusSubscription(hostId)
  }, [hostId, enabled])

  const loading = enabled && status === null
  return { status, loading, refresh }
}
