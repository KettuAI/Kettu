// Opens viewers of other computers' screens over a port of their own, for each page that shows one.

import { ipcRenderer } from 'electron'
import type {
  RemoteDesktopBinaryViewerHandle,
  RemoteDesktopBinaryViewerOpenParams,
  RemoteDesktopViewerError,
  RemoteDesktopViewerInbound,
  RemoteDesktopViewerOutbound,
  RemoteDesktopViewerToHostControl,
} from '@shared/remote-desktop'
import type { RemoteDesktopOwnClipboard } from '@shared/remote-desktop-clipboard'
import { invoke, send } from './ipc'
import type { ClientPort } from './port-client'

/** This computer's clipboard, for the pages that show another one's screen. */
export const ownClipboard: RemoteDesktopOwnClipboard = {
  read: () => invoke('remote-desktop:read-clipboard'),
  write: (text) => invoke('remote-desktop:write-clipboard', text),
}

let nextRdViewerSessionId = 1
const pendingRdViewerSessions = new Map<
  number,
  {
    closed: boolean
    attach: (port: ClientPort) => void
    fail: (error: RemoteDesktopViewerError) => void
  }
>()

ipcRenderer.on('remote-desktop:viewer-port', (event, sessionId: number) => {
  const [port] = event.ports as unknown as ClientPort[]
  const entry = pendingRdViewerSessions.get(sessionId)
  pendingRdViewerSessions.delete(sessionId)
  if (!port) {
    if (entry && !entry.closed) {
      entry.fail({ code: 'unavailable', message: 'Remote host service is not running' })
    }
    return
  }
  if (!entry || entry.closed) {
    port.close()
    return
  }
  entry.attach(port)
})

export function openRemoteDesktopBinaryViewer(
  hostId: string | null,
  params?: RemoteDesktopBinaryViewerOpenParams,
): RemoteDesktopBinaryViewerHandle {
  const sessionId = nextRdViewerSessionId++
  const listeners = new Set<(message: RemoteDesktopViewerInbound) => void>()
  const queuedInbound: RemoteDesktopViewerInbound[] = []
  const queuedOutbound: RemoteDesktopViewerToHostControl[] = []
  let port: ClientPort | null = null
  let closed = false

  const deliver = (message: RemoteDesktopViewerInbound): void => {
    if (closed) return
    if (listeners.size === 0) {
      if (queuedInbound.length < 256) queuedInbound.push(message)
      return
    }
    for (const listener of [...listeners]) listener(message)
  }

  const entry = {
    closed: false,
    attach: (nextPort: ClientPort): void => {
      if (closed) {
        nextPort.close()
        return
      }
      port = nextPort
      nextPort.onmessage = (ev: { data: unknown }) => {
        if (closed || !ev.data || typeof ev.data !== 'object') return
        deliver(ev.data as RemoteDesktopViewerInbound)
      }
      nextPort.start()
      for (const msg of queuedOutbound.splice(0)) {
        if (closed) break
        nextPort.postMessage({
          type: 'control',
          message: msg,
        } satisfies RemoteDesktopViewerOutbound)
      }
    },
    fail: (error: RemoteDesktopViewerError): void => {
      if (closed) return
      deliver({ type: 'error', error })
    },
  }

  if (typeof hostId !== 'string' || hostId.length === 0) {
    queueMicrotask(() => {
      deliver({ type: 'fallback-rpc', routeKind: 'local' })
    })
  } else {
    pendingRdViewerSessions.set(sessionId, entry)
    send('remote-desktop:open-viewer', sessionId, hostId, params)
  }

  return {
    send(message) {
      if (closed) return
      if (port) {
        port.postMessage({ type: 'control', message } satisfies RemoteDesktopViewerOutbound)
      } else if (queuedOutbound.length < 128) {
        queuedOutbound.push(message)
      }
    },
    onMessage(listener) {
      listeners.add(listener)
      if (queuedInbound.length > 0) {
        for (const msg of queuedInbound.splice(0)) {
          if (closed || !listeners.has(listener)) break
          listener(msg)
        }
      }
      return () => {
        listeners.delete(listener)
      }
    },
    close() {
      if (closed) return
      closed = true
      entry.closed = true
      pendingRdViewerSessions.delete(sessionId)
      listeners.clear()
      queuedInbound.length = 0
      queuedOutbound.length = 0
      if (port) {
        try {
          port.postMessage({ type: 'close' } satisfies RemoteDesktopViewerOutbound)
        } catch {
          // Ignore close send errors.
        }
        port.close()
        port = null
      }
    },
  }
}
