// Bridges a Desktop renderer Remote Desktop viewer MessagePort directly to a remote host's
// binary Data Lane (`rd/control` + `rd/video`) with zero base64, zero main-process hop, and
// strict fail-closed semantics (never falls back to official relays).

import { randomUUID } from 'node:crypto'
import type { PortChannel } from '@shared/port-channel'
import { PortRequestError } from '@shared/port-rpc'
import {
  REMOTE_DESKTOP_ID,
  encodeRemoteDesktopControlMessage,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
  RemoteDesktopControlDecoder,
  RemoteDesktopVideoStreamDecoder,
  type RemoteDesktopBinaryViewerOpenParams,
  type RemoteDesktopHostToViewerControl,
  type RemoteDesktopRouteKind,
  type RemoteDesktopViewerError,
  type RemoteDesktopViewerInbound,
  type RemoteDesktopViewerOutbound,
} from '@shared/remote-desktop'
import type { MuxStream } from '@shared/remote/stream-mux'
import type { LogFn } from '../agent-host/storage'
import type { HostClient, HostRouteInfo } from './client'
import type { DataLaneRouteKind } from './data-lane'

function toViewerRouteKind(route: DataLaneRouteKind): RemoteDesktopRouteKind {
  if (route === 'official-relay' || route === 'community-relay' || route === 'main-relay') {
    return 'relay'
  }
  return route
}

function fallbackRouteKindOf(route?: DataLaneRouteKind | null): RemoteDesktopRouteKind {
  return route ? toViewerRouteKind(route) : 'direct'
}

function canFallbackToControlRpc(info: HostRouteInfo): boolean {
  const blockedRdRelay = info.onBlockedRdRelay ?? info.onOfficialRelay
  return info.online && !info.supportsDataLane && !blockedRdRelay
}

function viewerErrorOf(error: unknown): RemoteDesktopViewerError {
  if (error instanceof PortRequestError) {
    const data =
      error.data && typeof error.data === 'object' && !Array.isArray(error.data)
        ? (error.data as Record<string, unknown>)
        : null
    return {
      code: error.code,
      message: error.message,
      ...(data?.officialRelayRestricted === true ? { officialRelayRestricted: true } : {}),
      ...(typeof data?.p2pReason === 'string' ? { p2pReason: data.p2pReason } : {}),
      ...(typeof data?.retryAfterMs === 'number' && data.retryAfterMs > 0
        ? { retryAfterMs: data.retryAfterMs }
        : {}),
    }
  }
  return {
    code: 'unavailable',
    message: error instanceof Error && error.message ? error.message : 'Remote Desktop failed',
  }
}

/**
 * Runs one Desktop binary Remote Desktop viewer session over `port`, connecting to `hostId` via
 * `rd/control` + `rd/video` binary Data Lane streams (strictly `'no-official'`).
 */
export function attachRemoteDesktopViewerPort(
  client: HostClient | null,
  hostId: string,
  params: RemoteDesktopBinaryViewerOpenParams | undefined,
  port: PortChannel<RemoteDesktopViewerInbound>,
  log: LogFn,
): void {
  const aborting = new AbortController()
  let closed = false
  let controlStream: MuxStream | null = null
  let videoStream: MuxStream | null = null
  let activeRoute: RemoteDesktopRouteKind | undefined
  let receivedServerClose = false
  const pendingOutbound: RemoteDesktopViewerOutbound[] = []

  const sendToRenderer = (msg: RemoteDesktopViewerInbound): void => {
    if (closed) return
    try {
      port.send(msg)
    } catch {
      cleanup()
    }
  }

  const cleanup = (): void => {
    if (closed) return
    closed = true
    aborting.abort(new Error('Viewer closed'))
    pendingOutbound.length = 0
    const ctrl = controlStream
    const vid = videoStream
    controlStream = null
    videoStream = null
    if (vid && !vid.closed) void vid.cancel().catch(() => {})
    if (ctrl && !ctrl.closed) void ctrl.cancel().catch(() => {})
    port.close()
  }

  const writeControl = (msg: RemoteDesktopViewerOutbound): void => {
    if (closed) return
    if (msg.type === 'close') {
      cleanup()
      return
    }
    if (!controlStream || controlStream.closed) {
      if (pendingOutbound.length < 128) pendingOutbound.push(msg)
      return
    }
    try {
      const encoded = encodeRemoteDesktopControlMessage(msg.message)
      void controlStream.write(encoded).catch(() => {})
    } catch {
      // Ignore malformed outbound control frames.
    }
  }

  port.onMessage((raw) => {
    if (closed || !raw || typeof raw !== 'object') return
    const msg = raw as RemoteDesktopViewerOutbound
    if (msg.type === 'close') {
      cleanup()
      return
    }
    if (msg.type === 'control' && msg.message && typeof msg.message === 'object') {
      writeControl(msg)
    }
  })

  port.onClose(() => cleanup())

  if (!client) {
    sendToRenderer({
      type: 'error',
      error: { code: 'unavailable', message: 'Host client is not running' },
    })
    cleanup()
    return
  }

  void (async () => {
    const info = client.hostRouteInfo(hostId)
    const blockedRdRelay = info.onBlockedRdRelay ?? info.onOfficialRelay
    // Legacy host without Data Lane support: ONLY allow RPC fallback on RD-permitted paths!
    if (canFallbackToControlRpc(info)) {
      sendToRenderer({ type: 'fallback-rpc', routeKind: fallbackRouteKindOf(info.routeKind) })
      cleanup()
      return
    }

    sendToRenderer({
      type: 'phase',
      phase: blockedRdRelay ? 'p2p' : 'connecting',
    })

    const viewerId = `rd_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    const controlMeta: Record<string, unknown> = {
      viewerId,
      mode: params?.mode ?? 'control',
      ...(params?.takeOver === true ? { takeOver: true } : {}),
      ...(params?.quality ? { quality: params.quality } : {}),
      ...(params?.codec ? { codec: params.codec } : {}),
      ...(typeof params?.displayIndex === 'number' ? { displayIndex: params.displayIndex } : {}),
      ...(typeof params?.mapPrimaryModifier === 'boolean'
        ? { mapPrimaryModifier: params.mapPrimaryModifier }
        : {}),
      ...(typeof params?.localCursor === 'boolean' ? { localCursor: params.localCursor } : {}),
      ...(params?.clipboard === true ? { clipboard: true } : {}),
    }

    let openedControl: Awaited<ReturnType<HostClient['openDataStreamWithLane']>>
    try {
      openedControl = await client.openDataStreamWithLane(
        hostId,
        {
          kind: 'plugin',
          pluginId: REMOTE_DESKTOP_ID,
          channel: REMOTE_DESKTOP_CONTROL_CHANNEL,
        },
        controlMeta,
        {
          relayPolicy: 'no-community',
          signal: aborting.signal,
          initWindow: 262_144,
          ...(params?.bypassP2pBackoff ? { bypassP2pBackoff: true } : {}),
        },
      )
    } catch (error) {
      if (closed || aborting.signal.aborted) return
      // Fallback to RPC ONLY if the host is still online without Data Lane support on an
      // RD-permitted route.
      const latestInfo = client.hostRouteInfo(hostId)
      if (
        error instanceof PortRequestError &&
        error.code === 'unavailable' &&
        canFallbackToControlRpc(latestInfo)
      ) {
        sendToRenderer({
          type: 'fallback-rpc',
          routeKind: fallbackRouteKindOf(latestInfo.routeKind),
        })
        cleanup()
        return
      }
      sendToRenderer({ type: 'error', error: viewerErrorOf(error) })
      cleanup()
      return
    }

    if (closed) {
      void openedControl.stream.cancel().catch(() => {})
      return
    }

    controlStream = openedControl.stream
    activeRoute = toViewerRouteKind(openedControl.lane.routeKind)

    const controlDecoder = new RemoteDesktopControlDecoder()
    controlStream.onData((chunk) => {
      controlStream?.consume(chunk.byteLength)
      const decoded = controlDecoder.push(chunk)
      if (!decoded.ok) {
        log('warn', `Invalid rd/control packet from host ${hostId}: ${decoded.message}`)
        return
      }
      for (const raw of decoded.messages) {
        if (!raw || typeof raw !== 'object') continue
        const msg = raw as RemoteDesktopHostToViewerControl
        if (msg.type === 'session.closed') {
          receivedServerClose = true
        }
        sendToRenderer({ type: 'control', message: msg })
      }
    })

    controlStream.onClose(() => {
      if (closed) return
      if (!receivedServerClose) {
        sendToRenderer({
          type: 'closed',
          transportDropped: true,
          ...(activeRoute ? { routeKind: activeRoute } : {}),
        })
      }
      cleanup()
    })

    for (const queued of pendingOutbound.splice(0)) {
      writeControl(queued)
    }

    // Open binary `rd/video` on the exact same Data Lane (`lane.openStream`).
    try {
      videoStream = await openedControl.lane.openStream(
        {
          kind: 'plugin',
          pluginId: REMOTE_DESKTOP_ID,
          channel: REMOTE_DESKTOP_VIDEO_CHANNEL,
        },
        { viewerId },
        {
          signal: aborting.signal,
          initWindow: 1_048_576,
        },
      )
    } catch (error) {
      if (closed || aborting.signal.aborted) return
      sendToRenderer({ type: 'error', error: viewerErrorOf(error) })
      cleanup()
      return
    }

    if (closed) {
      void videoStream.cancel().catch(() => {})
      return
    }

    const videoDecoder = new RemoteDesktopVideoStreamDecoder()
    videoStream.onData((chunk) => {
      videoStream?.consume(chunk.byteLength)
      const decoded = videoDecoder.push(chunk)
      if (!decoded.ok) {
        log('warn', `Invalid rd/video packet from host ${hostId}: ${decoded.message}`)
        return
      }
      for (const packet of decoded.packets) {
        sendToRenderer({ type: 'video', packet })
      }
    })

    videoStream.onClose(() => {
      if (closed) return
      if (!receivedServerClose) {
        sendToRenderer({
          type: 'closed',
          transportDropped: true,
          ...(activeRoute ? { routeKind: activeRoute } : {}),
        })
      }
      cleanup()
    })

    sendToRenderer({ type: 'phase', phase: 'live', routeKind: activeRoute })
  })()
}
