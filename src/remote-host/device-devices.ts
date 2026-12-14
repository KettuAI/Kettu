// A paired device's port to the device host: its `devices.*` requests go there, and the host's
// answers and events come back. The channel carries JSON, so frames, screenshots and the device
// frame's pictures travel as base64; each device acknowledges its own frames, so a slow phone skips ahead on its own.

import { DEVICE_METHODS } from '@shared/device-host'
import { portError } from '@shared/hosts-text'
import type { PortChannel } from '@shared/port-channel'
import type { PortError } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { LogFn } from '../agent-host/storage'

/** The device host's own methods; the agent host's `devices.*`, such as answering a card, are not. */
export function isDeviceMethod(method: unknown): method is string {
  return typeof method === 'string' && (DEVICE_METHODS as readonly string[]).includes(method)
}

// Built when used, so their words follow the language the host was last told.
const unavailable = (): PortError => portError('unavailable', 'devices.hostNotRunning')
const tooMany = (): PortError => portError('busy', 'devices.tooMany')
const mainRelayRestricted = (): PortError => portError('restricted', 'devices.mainRelayRestricted')
const MAX_WAITING = 1024

function isDeviceFrameEvent(data: unknown): boolean {
  if (typeof data !== 'object' || data === null) return false
  const message = data as Record<string, unknown>
  if (message.type !== 'event') return false
  const event = message.event as Record<string, unknown> | null
  return event?.type === 'device.frame'
}

type Request = { type: 'request'; id?: unknown; method: string; params?: unknown }

export interface DeviceDevicesOptions {
  device: PortDevice
  /** True when the paired device's active connection runs over the official primary fallback relay. */
  viaMainRelay?: () => boolean
  /** A port to the device host for the device, or null while it cannot have one. */
  open(device: PortDevice): Promise<PortChannel | null>
  send(value: unknown): void
  log: LogFn
}

function base64(value: unknown): string | null {
  if (value instanceof ArrayBuffer) return Buffer.from(value).toString('base64')
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
  }
  return null
}

/** The host's message as the channel carries it: binary payloads as base64 strings. */
export function forChannel(data: unknown): unknown {
  if (typeof data !== 'object' || data === null) return data
  const message = data as Record<string, unknown>
  if (message.type === 'event') {
    const event = message.event as Record<string, unknown> | null
    if (event?.type === 'device.frame') {
      const encoded = base64(event.data)
      return { ...message, event: { ...event, data: encoded ?? '' } }
    }
    return data
  }
  if (message.type === 'response') {
    const result = message.result as Record<string, unknown> | null
    if (!result || typeof result !== 'object') return data
    const png = base64(result.png)
    if (png !== null) return { ...message, result: { ...result, png } }
    const frame = result.frame as { images?: unknown } | null | undefined
    if (frame && Array.isArray(frame.images)) {
      const images = frame.images.map((image: Record<string, unknown>) => {
        const button = image.button as Record<string, unknown> | null | undefined
        return {
          ...image,
          png: base64(image.png) ?? '',
          ...(button && { button: { ...button, down: base64(button.down) } }),
        }
      })
      return { ...message, result: { ...result, frame: { ...frame, images } } }
    }
  }
  return data
}

function isEmptyParams(params: unknown): boolean {
  if (params === undefined) return true
  return (
    typeof params === 'object' &&
    params !== null &&
    !Array.isArray(params) &&
    Object.keys(params).length === 0
  )
}

export class DeviceDevices {
  private state: 'idle' | 'opening' | 'open' | 'ended' = 'idle'
  private port: PortChannel | null = null
  private generation = 0
  private readonly queued: Request[] = []
  private readonly waiting = new Set<number>()
  private foreground = true
  private clientWatching = false
  private hostWatching = false
  private watchSeq = 0
  private nextInternalId = -1
  private readonly internalIds = new Map<number, { seq: number; watching: boolean }>()
  private readonly pendingWatch = new Map<number, number>()

  constructor(private readonly options: DeviceDevicesOptions) {}

  request(request: Request): void {
    if (this.state === 'ended') return
    if (request.method === 'devices.watch' && this.options.viaMainRelay?.() === true) {
      return this.refuse(request.id, mainRelayRestricted())
    }
    if (this.queued.length + this.waiting.size >= MAX_WAITING)
      return this.refuse(request.id, tooMany())
    let outgoing = request
    if (request.method === 'devices.unwatchList' && isEmptyParams(request.params)) {
      this.watchSeq++
      this.clientWatching = false
      this.hostWatching = false
      if (this.state === 'idle') {
        if (typeof request.id === 'number') {
          this.options.send({ type: 'response', id: request.id, result: null })
        }
        return
      }
    } else if (request.method === 'devices.watchList' && isEmptyParams(request.params)) {
      const seq = ++this.watchSeq
      this.clientWatching = true
      if (this.options.device.deviceListWatch && !this.foreground) {
        this.hostWatching = false
        if (this.state === 'idle') {
          if (typeof request.id === 'number') {
            this.options.send({ type: 'response', id: request.id, result: null })
          }
          return
        }
        if (typeof request.id === 'number') this.pendingWatch.set(request.id, seq)
        outgoing = { ...request, method: 'devices.unwatchList' }
      } else {
        this.hostWatching = true
        if (typeof request.id === 'number') this.pendingWatch.set(request.id, seq)
      }
    }
    if (this.state === 'open') return this.forward(outgoing)
    this.queued.push(outgoing)
    if (this.state === 'idle') void this.openPort()
  }

  /**
   * Suspends list watching while a `device-list-watch`-capable client is away or in the background,
   * and restores it when the client returns to the foreground.
   */
  setForeground(foreground: boolean): void {
    if (this.foreground === foreground) return
    this.foreground = foreground
    if (this.state === 'ended' || !this.options.device.deviceListWatch) return
    const want = this.foreground && this.clientWatching
    if (want === this.hostWatching) return
    const seq = ++this.watchSeq
    if (!want) {
      this.hostWatching = false
      if (this.state === 'open' || this.state === 'opening') {
        this.sendInternal('devices.unwatchList', seq, false)
      }
      return
    }
    this.hostWatching = true
    this.sendInternal('devices.watchList', seq, true)
  }

  /**
   * Closes and resets the device port when the session dynamically moves onto the official
   * primary fallback relay, immediately tearing down any active live screen stream.
   */
  movedToMainRelay(): void {
    if (this.state === 'open' || this.state === 'opening') {
      this.close(mainRelayRestricted())
    }
  }

  /** Closes the port; with `error` the waiting requests get it and a later request opens again. */
  close(error: PortError | null): void {
    if (this.state === 'ended') return
    const port = this.port
    this.port = null
    this.generation++
    this.state = error ? 'idle' : 'ended'
    this.watchSeq++
    this.clientWatching = false
    this.hostWatching = false
    this.reset(error ?? unavailable())
    port?.close()
  }

  private async openPort(): Promise<void> {
    this.state = 'opening'
    const generation = ++this.generation
    const port = await this.options.open(this.options.device).catch(() => null)
    if (generation !== this.generation) return port?.close()
    if (!port) {
      this.state = 'idle'
      this.watchSeq++
      this.clientWatching = false
      this.hostWatching = false
      return this.reset(unavailable())
    }
    this.port = port
    this.state = 'open'
    port.onMessage((data) => {
      if (this.port !== port) return
      const { type, id } = (data ?? {}) as Record<string, unknown>
      if ((type === 'response' || type === 'error') && typeof id === 'number') {
        const internal = this.internalIds.get(id)
        if (internal !== undefined) {
          this.internalIds.delete(id)
          if (type === 'error' && internal.watching && internal.seq === this.watchSeq) {
            this.hostWatching = false
          }
          return
        }
        const pendingSeq = this.pendingWatch.get(id)
        if (pendingSeq !== undefined) {
          this.pendingWatch.delete(id)
          if (type === 'error' && pendingSeq === this.watchSeq) {
            this.clientWatching = false
            this.hostWatching = false
          }
        }
        this.waiting.delete(id)
      }
      if (this.options.viaMainRelay?.() === true && isDeviceFrameEvent(data)) {
        return
      }
      this.options.send(forChannel(data))
    })
    port.onClose(() => {
      if (this.port !== port) return
      this.options.log('warn', `The device port of paired device ${this.options.device.id} closed`)
      this.port = null
      this.state = 'idle'
      this.watchSeq++
      this.clientWatching = false
      this.hostWatching = false
      this.reset(unavailable())
      this.options.send({ type: 'event', event: { type: 'devices.restarted' } })
    })
    for (const request of this.queued.splice(0)) this.forward(request)
  }

  private sendInternal(
    method: 'devices.watchList' | 'devices.unwatchList',
    seq: number,
    watching: boolean,
  ): void {
    const id = this.nextInternalId--
    this.internalIds.set(id, { seq, watching })
    const request: Request = { type: 'request', id, method, params: {} }
    if (this.state === 'open') {
      this.port?.send(request)
      return
    }
    this.queued.push(request)
    if (this.state === 'idle') void this.openPort()
  }

  private forward(request: Request): void {
    if (
      typeof request.id === 'number' &&
      Number.isSafeInteger(request.id) &&
      !this.internalIds.has(request.id)
    ) {
      this.waiting.add(request.id)
    }
    this.port?.send(request)
  }

  private reset(error: PortError): void {
    for (const request of this.queued.splice(0)) {
      if (typeof request.id === 'number' && this.internalIds.has(request.id)) continue
      this.refuse(request.id, error)
    }
    for (const id of this.waiting) this.refuse(id, error)
    this.waiting.clear()
    this.internalIds.clear()
    this.pendingWatch.clear()
  }

  private refuse(id: unknown, error: PortError): void {
    if (typeof id === 'number') this.options.send({ type: 'error', id, error })
  }
}
