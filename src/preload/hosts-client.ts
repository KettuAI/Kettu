// The page's end of its ports to the sessions on other hosts: Electron main's relay port for
// lifecycle, media-grant and discovery calls, and the direct remote-host MessagePort for live
// events and eligible high-volume RPC requests. Never hands either port itself to the page.

import {
  isDirectRemoteMethod,
  isOtherHostMethod,
  type FromHosts,
  type HostSessionChange,
} from '@shared/host-sessions'
import type { ClientPort } from './port-client'
import { portError, toError, type PortRejection } from './port-client'

/** How the client reaches main: asking for the port, and hearing it arrive. */
export interface HostsTransport {
  requestPort(): void
  onPort(listener: (port: ClientPort) => void): void
  /** Optional direct MessagePort to remote-host for live events and eligible direct RPCs. */
  onEventPort?(listener: (port: ClientPort) => void): void
  /** How long a request waits for its answer before it fails with `timeout`; null for no limit. */
  limitMs?(method: string): number | null
}

interface Pending {
  resolve(value: unknown): void
  reject(error: PortRejection): void
}

interface InFlight extends Pending {
  hostId: string
  via: 'main' | 'direct'
}

interface Queued extends Pending {
  hostId: string
  method: string
  params: unknown
}

const offlineError = (): PortRejection => portError('host_offline', 'The host is not connected')

export class HostsClient {
  private port: ClientPort | null = null
  private eventPort: ClientPort | null = null
  private requested = false
  private nextId = 1
  private readonly openHosts = new Set<string>()
  private readonly inFlight = new Map<number, InFlight>()
  private queued: Queued[] = []
  private readonly listeners = new Set<(hostId: string, change: HostSessionChange) => void>()

  constructor(private readonly transport: HostsTransport) {
    transport.onPort((port) => this.attach(port))
    transport.onEventPort?.((port) => this.attachEventPort(port))
  }

  request(hostId: string, method: string, params: unknown): Promise<unknown> {
    if (!isOtherHostMethod(method)) {
      return Promise.reject(portError('unknown_method', `Unknown method "${String(method)}"`))
    }
    this.connect()
    return new Promise((resolve, reject) => {
      const pending = this.limited(method, { resolve, reject })
      if (this.eventPort && this.openHosts.has(hostId) && isDirectRemoteMethod(method)) {
        this.post(this.eventPort, 'direct', hostId, method, params, pending)
      } else if (this.port) {
        this.post(this.port, 'main', hostId, method, params, pending)
      } else {
        this.queued.push({ hostId, method, params, ...pending })
      }
    })
  }

  /**
   * The request's callbacks, failing it with `timeout` once its limit passes without an answer,
   * queued or in flight; an answer that comes later is dropped.
   */
  private limited(method: string, pending: Pending): Pending {
    const limitMs = this.transport.limitMs?.(method) ?? null
    if (limitMs === null) return pending
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      for (const [id, entry] of this.inFlight) {
        if (entry.resolve === limited.resolve) this.inFlight.delete(id)
      }
      this.queued = this.queued.filter((entry) => entry.resolve !== limited.resolve)
      const seconds = Math.round(limitMs / 1000)
      pending.reject(
        portError('timeout', `The remote host did not answer ${method} in ${seconds} s`),
      )
    }, limitMs)
    const limited: Pending = {
      resolve: (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        pending.resolve(value)
      },
      reject: (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        pending.reject(error)
      },
    }
    return limited
  }

  onSession(listener: (hostId: string, change: HostSessionChange) => void): () => void {
    this.listeners.add(listener)
    this.connect()
    return () => {
      this.listeners.delete(listener)
    }
  }

  private connect(): void {
    if (this.requested) return
    this.requested = true
    this.transport.requestPort()
  }

  private post(
    port: ClientPort,
    via: 'main' | 'direct',
    hostId: string,
    method: string,
    params: unknown,
    pending: Pending,
  ): void {
    const id = this.nextId++
    this.inFlight.set(id, { ...pending, hostId, via })
    try {
      port.postMessage({ hostId, message: { type: 'request', id, method, params } })
    } catch (error) {
      this.inFlight.delete(id)
      pending.reject(portError('invalid_params', (error as Error).message))
    }
  }

  private attach(port: ClientPort): void {
    if (!this.requested || this.port) {
      port.close()
      return
    }
    this.port = port
    port.onmessage = (message) => this.receive(port, message.data)
    port.start()
    const queued = this.queued
    this.queued = []
    for (const { hostId, method, params, resolve, reject } of queued) {
      this.post(port, 'main', hostId, method, params, { resolve, reject })
    }
  }

  private attachEventPort(port: ClientPort): void {
    if (!this.requested) {
      port.close()
      return
    }
    if (this.eventPort) this.dropEventPort(this.eventPort)
    this.eventPort = port
    port.onmessage = (message) => this.receive(port, message.data)
    port.onclose = () => this.dropEventPort(port)
    port.start()
  }

  private dropEventPort(port: ClientPort): void {
    if (this.eventPort !== port) return
    this.eventPort = null
    port.onmessage = null
    port.onclose = null
    port.close()
    this.failDirectInFlight()
  }

  private failDirectInFlight(hostId?: string): void {
    for (const [id, pending] of [...this.inFlight]) {
      if (pending.via !== 'direct') continue
      if (hostId !== undefined && pending.hostId !== hostId) continue
      this.inFlight.delete(id)
      pending.reject(offlineError())
    }
  }

  private receive(sourcePort: ClientPort, data: unknown): void {
    if (sourcePort !== this.port && sourcePort !== this.eventPort) return
    if (typeof data !== 'object' || data === null) return
    const message = data as FromHosts
    if (typeof message.hostId !== 'string') return
    if (message.kind === 'open' || message.kind === 'closed') {
      if (sourcePort !== this.port) return
      if (message.kind === 'open') {
        this.openHosts.add(message.hostId)
      } else {
        this.openHosts.delete(message.hostId)
        this.failDirectInFlight(message.hostId)
      }
      return this.emit(message.hostId, { kind: message.kind })
    }
    if (message.kind !== 'message') return
    const inner = message.message
    if (inner.type === 'resync') return this.emit(message.hostId, { kind: 'resync' })
    if (inner.type === 'terminals.restarted') {
      const ids = inner.ids.filter((id): id is string => typeof id === 'string')
      return this.emit(message.hostId, { kind: 'terminals-restarted', ids })
    }
    if (inner.type === 'event')
      return this.emit(message.hostId, { kind: 'event', event: inner.event })
    const pending = this.inFlight.get(inner.id)
    if (!pending) return
    const expectedPort = pending.via === 'direct' ? this.eventPort : this.port
    if (sourcePort !== expectedPort || pending.hostId !== message.hostId) return
    this.inFlight.delete(inner.id)
    if (inner.type === 'response') pending.resolve(inner.result)
    else pending.reject(toError(inner.error))
  }

  private emit(hostId: string, change: HostSessionChange): void {
    for (const listener of this.listeners) {
      try {
        listener(hostId, change)
      } catch (error) {
        console.error('A listener for another host failed', error)
      }
    }
  }
}
