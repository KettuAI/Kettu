// Unified client transport for Remote Desktop:
// - `hostId === null`: speaks to `window.kettu.remoteDesktop` (local host in desktop app, or
//   connected remote host in the web client).
// - `hostId !== null`: speaks to a paired remote host via `window.kettu.hosts.request` and
//   `window.kettu.hosts.onSession`, decoding base64 frame payloads to `Uint8Array`.

import { useCallback, useEffect, useState } from 'react'
import {
  isRemoteDesktopLocalMethod,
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

/**
 * Fetches and live-tracks `remoteDesktop.status` for a target host (`hostId === null` for the
 * web client's connected host or local desktop host; `hostId !== null` for a paired desktop host).
 */
export function useRemoteDesktopHostStatus(
  hostId: string | null,
  enabled: boolean,
): {
  status: RemoteDesktopHostStatus | null
  loading: boolean
  refresh: () => void
} {
  const [tick, setTick] = useState(0)
  const fetchKey = `${hostId ?? 'self'}:${tick}`
  const [fetched, setFetched] = useState<{
    key: string
    status: RemoteDesktopHostStatus
  } | null>(null)

  const refresh = useCallback(() => {
    setTick((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void requestRemoteDesktop(hostId, 'remoteDesktop.status', {})
      .then((next) => {
        if (!cancelled) {
          setFetched({ key: fetchKey, status: next })
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFetched({ key: fetchKey, status: UNSUPPORTED_STATUS })
        }
      })

    const unsub = subscribeRemoteDesktop(hostId, (event) => {
      if (event.type === 'remoteDesktop.status' && !cancelled) {
        setFetched({ key: fetchKey, status: event.status })
      }
    })

    return () => {
      cancelled = true
      unsub()
    }
  }, [hostId, enabled, fetchKey])

  const status = enabled && fetched?.key === fetchKey ? fetched.status : null
  const loading = enabled && fetched?.key !== fetchKey
  return { status, loading, refresh }
}
