// Bridges a paired remote device's `remoteDesktop.*` RPC requests and `sh.kettu.remote-desktop`
// Data Lane streams (`rd/control`, `rd/video`) to the host's `RemoteDesktopHostService` in main.

import { portError } from '@shared/hosts-text'
import type { PortChannel } from '@shared/port-channel'
import type { PortError } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import {
  REMOTE_DESKTOP_ID,
  isRemoteDesktopLocalMethod,
  isRemoteDesktopMethod,
  REMOTE_DESKTOP_CONTROL_CHANNEL,
  REMOTE_DESKTOP_VIDEO_CHANNEL,
} from '@shared/remote-desktop'
import type { LogFn } from '../agent-host/storage'
import type { RemoteDesktopLanePortMessage } from '../main/remote-desktop/host-service'
import type { DataLaneRouter, IncomingLaneRequest } from './data-lane'

const MAX_WAITING = 1024

const unavailable = (): PortError => ({
  code: 'unavailable',
  message: 'Remote desktop is unavailable on this host',
})

const tooMany = (): PortError => ({
  code: 'busy',
  message: 'Too many remote desktop requests in flight',
})

const forbiddenLocalOnly = (method: string): PortError => ({
  code: 'forbidden',
  message: `Method "${method}" is only allowed locally on the host computer`,
})

const officialRelayRestricted = (): PortError =>
  portError('restricted', 'remoteDesktop.officialRelayRestricted')

function isRemoteDesktopFrameEvent(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false
  const message = data as Record<string, unknown>
  if (message.type !== 'event') return false
  const event = message.event as Record<string, unknown> | null
  return event?.type === 'remoteDesktop.frame'
}

type Request = { type: 'request'; id?: unknown; method: string; params?: unknown }

const OPEN_VIEWER = Symbol('open')
type ViewerChange = typeof OPEN_VIEWER | string | null

function viewerIdOf(value: unknown): string | null {
  const id = (value as { viewerId?: unknown } | null)?.viewerId
  return typeof id === 'string' ? id : null
}

// Do not retain RPC payloads or input events while waiting for a reply.
function viewerChange(request: Request): ViewerChange {
  if (request.method === 'remoteDesktop.open') return OPEN_VIEWER
  if (request.method === 'remoteDesktop.close') return viewerIdOf(request.params)
  return null
}

/** True when `method` belongs to the `remoteDesktop.*` namespace. */
export function isRemoteDesktopRpcMethod(method: unknown): method is string {
  return isRemoteDesktopMethod(method)
}

function base64(value: unknown): string | null {
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('base64')
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
  }
  return null
}

/** Converts `remoteDesktop.frame.data` binary payloads to base64 strings for JSON channels. */
export function forRemoteDesktopChannel(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data
  const message = data as Record<string, unknown>
  if (message.type === 'event') {
    const event = message.event as Record<string, unknown> | null
    if (event?.type === 'remoteDesktop.frame' && typeof event.data !== 'string') {
      const encoded = base64(event.data)
      return { ...message, event: { ...event, data: encoded ?? '' } }
    }
  }
  return data
}

export interface DeviceRemoteDesktopOptions {
  device: PortDevice
  /** Current network path of the paired device's session (`direct`, `p2p`, or `relay`). */
  via(): 'direct' | 'p2p' | 'relay'
  /**
   * Authoritative 7-way Remote Desktop gate: true when the active connection runs over a blocked
   * relay tier (`community-relay` or `main-relay`). Paid `official-relay`, `own-relay`, `p2p`,
   * `ssh`, `direct`, and `lan-direct` are permitted.
   */
  viaBlockedRelay?: () => boolean
  /** Legacy fallback used only when `viaBlockedRelay` is omitted. */
  viaOfficialRelay?: () => boolean
  /** Legacy alias for `viaBlockedRelay`; kept for callers that only report the primary relay. */
  viaMainRelay?: () => boolean
  open(device: PortDevice, via: 'direct' | 'p2p' | 'relay'): Promise<PortChannel | null>
  noteActivity?(): void
  send(value: unknown): void
  log: LogFn
}

export class DeviceRemoteDesktop {
  private state: 'idle' | 'opening' | 'open' | 'ended' = 'idle'
  private port: PortChannel | null = null
  private generation = 0
  private readonly queued: Request[] = []
  private readonly waiting = new Map<number, ViewerChange>()
  // Main authorizes close by device, not by port. Index the opening port's set, not the port.
  private static readonly viewerOwners = new Map<string, Set<string>>()
  private readonly viewers = new Set<string>()

  constructor(private readonly options: DeviceRemoteDesktopOptions) {}

  // The port stays open between RPCs. Only viewers owned by this port count.
  isBusy(): boolean {
    return this.queued.length > 0 || this.waiting.size > 0 || this.viewers.size > 0
  }

  private isBlockedRelay(): boolean {
    if (this.options.viaBlockedRelay) return this.options.viaBlockedRelay() === true
    return this.options.viaOfficialRelay?.() === true || this.options.viaMainRelay?.() === true
  }

  request(request: Request): void {
    if (this.state === 'ended') return
    if (isRemoteDesktopLocalMethod(request.method)) {
      this.refuse(request.id, forbiddenLocalOnly(request.method))
      return
    }
    if (request.method === 'remoteDesktop.open' && this.isBlockedRelay()) {
      this.refuse(request.id, officialRelayRestricted())
      return
    }
    if (this.queued.length + this.waiting.size >= MAX_WAITING) {
      this.refuse(request.id, tooMany())
      return
    }
    if (this.state === 'open') {
      this.forward(request)
      return
    }
    this.queued.push(request)
    if (this.state === 'idle') void this.openPort()
  }

  /**
   * Stops any active or opening Remote Desktop session immediately when the paired device
   * moves onto a blocked relay tier (`community-relay` or `main-relay`).
   */
  movedToBlockedRelay(): void {
    if (this.state === 'open' || this.state === 'opening') {
      this.close(officialRelayRestricted())
    }
  }

  /** Legacy alias for `movedToBlockedRelay()`. */
  movedToOfficialRelay(): void {
    this.movedToBlockedRelay()
  }

  /** Legacy alias for `movedToBlockedRelay()`. */
  movedToMainRelay(): void {
    this.movedToBlockedRelay()
  }

  close(error: PortError | null): void {
    if (this.state === 'ended') return
    const port = this.port
    this.port = null
    this.generation++
    this.state = error ? 'idle' : 'ended'
    this.reset(error ?? unavailable())
    port?.close()
  }

  private async openPort(): Promise<void> {
    this.state = 'opening'
    const generation = ++this.generation
    const port = await this.options.open(this.options.device, this.options.via()).catch(() => null)
    if (generation !== this.generation) {
      port?.close()
      return
    }
    if (!port) {
      this.state = 'idle'
      this.reset(unavailable())
      return
    }
    this.port = port
    this.state = 'open'

    port.onMessage((data) => {
      if (this.port !== port) return
      this.observeReply(data)
      if (this.isBlockedRelay() && isRemoteDesktopFrameEvent(data)) {
        return
      }
      this.options.send(forRemoteDesktopChannel(data))
    })

    port.onClose(() => {
      if (this.port !== port) return
      this.options.log(
        'info',
        `The remote desktop port of paired device ${this.options.device.id} closed`,
      )
      this.port = null
      this.state = 'idle'
      this.reset(unavailable())
    })

    for (const req of this.queued.splice(0)) this.forward(req)
  }

  private observeReply(data: unknown): void {
    if (!data || typeof data !== 'object') return
    const { type, id, event, result } = data as Record<string, unknown>
    if (type === 'event') return this.observeEvent(event)
    if (type === 'response' || type === 'error') this.answer(id, type, result)
  }

  private answer(id: unknown, type: 'response' | 'error', result: unknown): void {
    if (typeof id !== 'number') return
    const change = this.waiting.get(id)
    if (!this.waiting.delete(id)) return
    if (type === 'response' && change) return this.updateViewer(change, result)
    if (!this.isBusy()) this.options.noteActivity?.()
  }

  private observeEvent(event: unknown): void {
    const closed = event as { type?: unknown; viewerId?: unknown } | null
    if (closed?.type !== 'remoteDesktop.closed' || typeof closed.viewerId !== 'string') return
    this.removeViewer(closed.viewerId)
  }

  private viewerKey(viewerId: string): string {
    return `${this.options.device.id}:${viewerId}`
  }

  private updateViewer(change: NonNullable<ViewerChange>, result: unknown): void {
    if (change !== OPEN_VIEWER) return this.removeViewer(change)
    const viewerId = viewerIdOf(result)
    if (!viewerId) return this.options.noteActivity?.()
    const key = this.viewerKey(viewerId)
    DeviceRemoteDesktop.viewerOwners.get(key)?.delete(key)
    this.viewers.add(key)
    DeviceRemoteDesktop.viewerOwners.set(key, this.viewers)
  }

  private removeViewer(viewerId: string): void {
    const key = this.viewerKey(viewerId)
    const owner = DeviceRemoteDesktop.viewerOwners.get(key)
    if (!owner) return
    owner.delete(key)
    DeviceRemoteDesktop.viewerOwners.delete(key)
    this.options.noteActivity?.()
  }

  private forward(request: Request): void {
    if (typeof request.id === 'number' && Number.isSafeInteger(request.id)) {
      this.waiting.set(request.id, viewerChange(request))
    }
    this.port?.send(request)
  }

  private refuse(id: unknown, error: PortError): void {
    if (typeof id === 'number') {
      this.options.send({ type: 'error', id, error })
    }
  }

  private reset(error: PortError): void {
    const busy = this.isBusy()
    for (const req of this.queued.splice(0)) this.refuse(req.id, error)
    for (const id of this.waiting.keys()) this.refuse(id, error)
    this.waiting.clear()
    for (const key of this.viewers) DeviceRemoteDesktop.viewerOwners.delete(key)
    this.viewers.clear()
    if (busy) this.options.noteActivity?.()
  }
}

export type OpenRemoteDesktopLanePort = (params: {
  device: PortDevice
  via: 'direct' | 'p2p' | 'relay'
  channel: string
  meta?: Record<string, unknown>
}) => Promise<PortChannel<RemoteDesktopLanePortMessage> | null>

/**
 * Authoritative 7-way Data Lane gate for Remote Desktop streams:
 * blocks `community-relay` and `main-relay`, allows `official-relay`, `own-relay`, `p2p`,
 * `ssh`, `direct`, and `lan-direct`.
 */
export function isBlockedRemoteDesktopLane(request: IncomingLaneRequest): boolean {
  if (request.acceptVia !== undefined) {
    return request.acceptVia === 'community-relay' || request.acceptVia === 'main-relay'
  }
  return (
    request.viaCommunityRelay === true ||
    request.viaMainRelay === true ||
    request.viaOfficialRelay === true
  )
}

/**
 * Registers `sh.kettu.remote-desktop` (`rd/control` and `rd/video`) on `DataLaneRouter`,
 * forwarding raw binary frames to main's `RemoteDesktopHostService` over MessagePort with zero base64.
 */
export function bridgeRemoteDesktopDataLane(
  router: DataLaneRouter,
  openLanePort: OpenRemoteDesktopLanePort,
  log: LogFn,
): () => void {
  const handle = async (request: IncomingLaneRequest, channel: string): Promise<void> => {
    if (isBlockedRemoteDesktopLane(request)) {
      request.reject(officialRelayRestricted())
      return
    }
    const port = await openLanePort({
      device: { id: request.device.id, name: request.device.name },
      via: request.acceptVia === 'p2p' ? 'p2p' : request.via,
      channel,
      ...(request.meta !== undefined ? { meta: request.meta } : {}),
    }).catch(() => null)

    if (!port) {
      request.reject(unavailable())
      return
    }

    await new Promise<void>((resolve) => {
      let settled = false
      let stream: ReturnType<IncomingLaneRequest['accept']> | null = null
      const pendingFromMain: Uint8Array[] = []
      let lastReportedBucket = 0
      const reportBackpressure = (): void => {
        if (!request.bufferedBytes) return
        const bufferedBytes = request.bufferedBytes()
        const bucket = bufferedBytes === 0 ? 0 : Math.floor(bufferedBytes / 65_536) + 1
        if (bucket !== lastReportedBucket) {
          lastReportedBucket = bucket
          port.send({ type: 'lane.backpressure', bufferedBytes })
        }
      }

      const done = (): void => {
        if (settled) return
        settled = true
        resolve()
      }

      port.onMessage((raw) => {
        if (!raw || typeof raw !== 'object') return
        const msg = raw as RemoteDesktopLanePortMessage
        if (msg.type === 'lane.ack') {
          if (settled) return
          if (!msg.ok) {
            request.reject(msg.error)
            port.close()
            done()
            return
          }
          stream = request.accept({
            initWindow: channel === REMOTE_DESKTOP_VIDEO_CHANNEL ? 1_048_576 : 262_144,
          })
          done()
          for (const chunk of pendingFromMain.splice(0)) {
            void stream.write(chunk).catch(() => {})
          }
          stream.onData((chunk) => {
            stream?.consume(chunk.byteLength)
            port.send({ type: 'lane.data', data: chunk })
          })
          stream.onEnd(() => {
            port.send({ type: 'lane.end' })
          })
          stream.onClose((error) => {
            port.send({ type: 'lane.close', ...(error ? { error } : {}) })
            port.close()
          })
          return
        }

        if (msg.type === 'lane.data' && msg.data instanceof Uint8Array) {
          if (stream) {
            reportBackpressure()
            void stream
              .write(msg.data)
              .then(() => reportBackpressure())
              .catch(() => {})
          } else {
            pendingFromMain.push(msg.data)
          }
        } else if (msg.type === 'lane.end') {
          void stream?.end().catch(() => {})
        } else if (msg.type === 'lane.close') {
          if (!settled) {
            request.reject(msg.error ?? unavailable())
            done()
          } else {
            void stream?.cancel(msg.error).catch(() => {})
          }
          port.close()
        }
      })

      port.onClose(() => {
        if (!settled) {
          request.reject(unavailable())
          done()
        } else if (stream && !stream.closed) {
          void stream.cancel(unavailable()).catch(() => {})
        }
      })
    }).catch((error) => {
      log('warn', `Remote desktop lane bridge failed on ${channel}: ${String(error)}`)
    })
  }

  const offControl = router.registerPlugin(
    REMOTE_DESKTOP_ID,
    REMOTE_DESKTOP_CONTROL_CHANNEL,
    (req) => handle(req, REMOTE_DESKTOP_CONTROL_CHANNEL),
  )
  const offVideo = router.registerPlugin(REMOTE_DESKTOP_ID, REMOTE_DESKTOP_VIDEO_CHANNEL, (req) =>
    handle(req, REMOTE_DESKTOP_VIDEO_CHANNEL),
  )

  return () => {
    offControl()
    offVideo()
  }
}
