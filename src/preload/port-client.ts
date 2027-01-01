// The renderer's end of a host port. It lives in the preload's isolated world and never hands
// the port itself to the page.

import type { HostResetEvent } from '@shared/ipc'
import type {
  FromPort,
  PortConnectionState,
  PortError,
  PortErrorCode,
  PortReady,
} from '@shared/port-rpc'
import {
  BEFORE_FIRST_CONNECTION,
  HeldInput,
  terminalAck,
  terminalInput,
} from '@shared/terminal-input'

/** The DOM `MessagePort` members the client uses; the preload has no DOM typings. */
export interface ClientPort {
  postMessage(message: unknown): void
  start(): void
  close(): void
  onmessage: ((event: { data: unknown }) => void) | null
  onclose?: (() => void) | null
}

/** How a client reaches main: asking for a port, and hearing about ports and resets. */
export interface PortTransport {
  requestPort(): void
  /** `early`: the host still starts, answers what it can, and says on the port when it is ready. */
  onPort(listener: (port: ClientPort, early?: boolean) => void): void
  onReset(listener: (event: HostResetEvent) => void): void
}

export interface PortClientOptions {
  label: string // "agent host", for error messages
  methods: readonly string[]
  transport: PortTransport
  /** Connect on the first request instead of at once, so an unused host never starts. */
  lazy: boolean
  /** How long a request waits for its answer before it fails with `timeout`; null for no limit. */
  limitMs?(method: string): number | null
}

/**
 * How a failed request reaches the page. `contextBridge` drops an `Error`'s own properties, so
 * the code would be lost; a plain object keeps it. `new PortRequestError(error)` from
 * `@shared/port-rpc` turns it back into an `Error`, and `isPortError` recognizes it.
 */
export interface PortRejection extends PortError {
  name: 'PortRequestError'
}

interface Pending {
  resolve(value: unknown): void
  reject(error: PortRejection): void
}

interface Request extends Pending {
  kind: 'request'
  method: string
  params: unknown
  cause: string | undefined
}

type Queued = Request | { kind: 'notify'; method: string; params: unknown }

export function portError(code: PortErrorCode, message: string, data?: unknown): PortRejection {
  return { name: 'PortRequestError', code, message, ...(data === undefined ? {} : { data }) }
}

/** The reset event as main sent it, with only the fields a client knows. */
export function resetOf(event: unknown): HostResetEvent {
  const { failed, revoked, idle, reason } = (event ?? {}) as Partial<
    Record<keyof HostResetEvent, unknown>
  >
  return {
    failed: failed === true,
    ...(revoked === true ? { revoked: true } : {}),
    ...(idle === true ? { idle: true } : {}),
    ...(typeof reason === 'string' ? { reason } : {}),
  }
}

export class PortClient<Event> {
  private port: ClientPort | null = null
  private state: PortConnectionState | null = null
  private requested = false
  /** What the host said on why it stays down. */
  private reason: string | undefined
  private nextId = 1
  private readonly inFlight = new Map<number, Request>()
  private queued: Queued[] = []
  private readonly held = new HeldInput<Queued>((entry) => {
    this.queued = this.queued.filter((other) => other !== entry)
    if (entry.kind === 'request') entry.reject(this.away())
  })
  /** Whether there was a port since it was asked for, so one missing now is a dropped one. */
  private attached = false
  /** The port's host still starts, which the page is not told: it only gets what answers there are. */
  private early = false
  private readonly eventListeners = new Set<(event: Event) => void>()
  private readonly connectionListeners = new Set<(state: PortConnectionState) => void>()

  constructor(private readonly options: PortClientOptions) {
    options.transport.onPort((port, early) => this.attach(port, early === true))
    options.transport.onReset((event) => this.reset(event))
    if (!options.lazy) this.connect()
  }

  request(method: string, params: unknown, cause?: string): Promise<unknown> {
    if (typeof method !== 'string' || !this.options.methods.includes(method)) {
      return Promise.reject(portError('unknown_method', `Unknown method "${String(method)}"`))
    }
    this.connect()
    if (this.state === 'revoked') {
      return Promise.reject(
        portError('window_revoked', 'Window access was paused until it reloads'),
      )
    }
    if (this.state === 'failed') {
      return Promise.reject(this.notRunning())
    }
    return new Promise((resolve, reject) => {
      const pending = this.limited(method, { resolve, reject })
      const request: Request = { kind: 'request', method, params, cause, ...pending }
      if (this.port) this.post(this.port, request)
      else this.enqueue(request)
    })
  }

  /**
   * Sends a one-way message without allocating a response slot or waiting for a reply.
   * Used for latency-sensitive terminal input and flow-control acknowledgements. Without a port it
   * waits for one, typing in a terminal only for a moment.
   */
  notify(method: string, params: unknown): void {
    if (typeof method !== 'string' || !this.options.methods.includes(method)) return
    this.connect()
    if (this.state === 'revoked' || this.state === 'failed') return
    if (this.port && !this.early) this.postNotify(this.port, method, params)
    else this.enqueue({ kind: 'notify', method, params })
  }

  private enqueue(entry: Queued): void {
    // Each is about output of the connection that went, so the newest says enough.
    const acked = terminalAck(entry.method, entry.params)
    if (acked !== null) {
      this.queued = this.queued.filter(
        (other) => other.kind !== 'notify' || terminalAck(other.method, other.params) !== acked,
      )
    }
    this.queued.push(entry)
    const input = terminalInput(entry.method, entry.params)
    if (input) this.held.hold(entry, input, this.attached ? Date.now() : BEFORE_FIRST_CONNECTION)
  }

  /** Empties the queue. */
  private takeQueued(): Queued[] {
    const queued = this.queued
    this.queued = []
    this.held.clear()
    return queued
  }

  private away(): PortRejection {
    return portError('unavailable', `The ${this.options.label} was not connected`)
  }

  /**
   * The request's callbacks, failing it with `timeout` once its limit passes without an answer,
   * queued or in flight; an answer that comes later is dropped.
   */
  private limited(method: string, pending: Pending): Pending {
    const limitMs = this.options.limitMs?.(method) ?? null
    if (limitMs === null) return pending
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      for (const [id, entry] of this.inFlight) {
        if (entry.resolve === limited.resolve) this.inFlight.delete(id)
      }
      this.queued = this.queued.filter(
        (entry) => entry.kind !== 'request' || entry.resolve !== limited.resolve,
      )
      const seconds = Math.round(limitMs / 1000)
      pending.reject(
        portError('timeout', `The ${this.options.label} did not answer ${method} in ${seconds} s`),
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

  onEvent(listener: (event: Event) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  onConnection(listener: (state: PortConnectionState) => void): () => void {
    this.connectionListeners.add(listener)
    if (this.state) listener(this.state)
    return () => {
      this.connectionListeners.delete(listener)
    }
  }

  connect(): void {
    if (this.requested) return
    this.requested = true
    this.options.transport.requestPort()
  }

  /**
   * Closes the port, so the host sends it nothing, until the next request or `connect()`, which
   * report `connected` again. What was asked and not answered fails.
   */
  disconnect(): void {
    if (!this.requested) return
    this.requested = false
    const message = `The ${this.options.label} connection was closed`
    this.dropPort(message, 'unavailable')
    this.attached = false
    const queued = this.takeQueued()
    for (const entry of queued) {
      if (entry.kind === 'request') entry.reject(portError('unavailable', message))
    }
    this.state = null
  }

  private post(port: ClientPort, request: Request): void {
    const { method, params, cause } = request
    const id = this.nextId++
    this.inFlight.set(id, request)
    try {
      port.postMessage({ type: 'request', id, method, params, ...(cause && { cause }) })
    } catch (error) {
      // Params that cannot be cloned, such as functions, never reach the host.
      this.inFlight.delete(id)
      request.reject(portError('invalid_params', (error as Error).message))
    }
  }

  private postNotify(port: ClientPort, method: string, params: unknown): void {
    try {
      port.postMessage({ type: 'notify', method, params })
    } catch {
      // Uncloneable params never reach the host.
    }
  }

  private attach(port: ClientPort, early: boolean): void {
    if (!this.requested) {
      port.close()
      return
    }
    this.dropPort(`The ${this.options.label} connection was replaced`)
    this.port = port
    this.early = early
    this.nextId = 1
    port.onmessage = (message) => this.receive(port, message.data)
    port.start()
    if (!early) return this.opened(port)
    // One-way messages stay, since the next host could not be told them should this one never get
    // ready.
    const queued = this.queued
    this.queued = queued.filter((entry) => entry.kind === 'notify')
    for (const entry of queued) if (entry.kind === 'request') this.post(port, entry)
  }

  private opened(port: ClientPort): void {
    this.early = false
    this.attached = true
    this.setState('connected')
    this.held.release()
    for (const entry of this.takeQueued()) this.send(port, entry)
  }

  private send(port: ClientPort, entry: Queued): void {
    if (entry.kind === 'notify') this.postNotify(port, entry.method, entry.params)
    else this.post(port, entry)
  }

  private notRunning(): PortRejection {
    const data = this.reason === undefined ? undefined : { reason: this.reason }
    return portError('host_restarted', `The ${this.options.label} is not running`, data)
  }

  private reset({ failed, revoked, idle, reason }: HostResetEvent): void {
    if (!this.requested) return
    this.reason = reason
    if (revoked) {
      const message = 'Window access was paused until it reloads'
      this.dropPort(message, 'window_revoked')
      this.setState('revoked')
      const queued = this.takeQueued()
      for (const entry of queued) {
        if (entry.kind === 'request') entry.reject(portError('window_revoked', message))
      }
      return
    }
    if (idle) {
      if (this.inFlight.size > 0 || this.queued.length > 0) {
        this.dropPort(`The ${this.options.label} paused while idle`)
        this.setState('reconnecting')
        this.options.transport.requestPort()
        return
      }
      this.dropPort(`The ${this.options.label} paused while idle`, 'unavailable')
      this.attached = false
      this.requested = false
      this.state = null
      return
    }
    this.dropPort(`The ${this.options.label} restarted`)
    if (failed) {
      this.setState('failed')
      const queued = this.takeQueued()
      for (const entry of queued) {
        if (entry.kind === 'request') {
          entry.reject(this.notRunning())
        }
      }
      return
    }
    this.setState('reconnecting')
    this.options.transport.requestPort()
  }

  /** Forgets the current port; the host will never answer what is still in flight on it. */
  private dropPort(message: string, code: PortErrorCode = 'host_restarted'): void {
    const { port, early } = this
    this.port = null
    this.early = false
    if (port) {
      port.onmessage = null
      port.close()
    }
    const inFlight = [...this.inFlight.values()]
    this.inFlight.clear()
    // The host never got ready, so they wait for the next one.
    if (early) this.queued.unshift(...inFlight)
    else for (const { reject } of inFlight) reject(portError(code, message))
  }

  private receive(port: ClientPort, data: unknown): void {
    if (port !== this.port || typeof data !== 'object' || data === null) return
    const message = data as FromPort<Event> | PortReady
    if (message.type === 'event') {
      for (const listener of this.eventListeners) {
        try {
          listener(message.event)
        } catch (error) {
          console.error(`A ${this.options.label} event listener failed`, error)
        }
      }
      return
    }
    if (message.type === 'ready') {
      if (this.early) this.opened(port)
      return
    }
    const pending = this.inFlight.get(message.id)
    if (!pending) return
    this.inFlight.delete(message.id)
    if (message.type === 'response') pending.resolve(message.result)
    else if (message.type === 'error') pending.reject(toError(message.error))
  }

  private setState(state: PortConnectionState): void {
    if (this.state === state) return
    this.state = state
    for (const listener of this.connectionListeners) {
      try {
        listener(state)
      } catch (error) {
        console.error(`A ${this.options.label} connection listener failed`, error)
      }
    }
  }
}

export function toError(error: PortError | undefined): PortRejection {
  if (!error || typeof error.message !== 'string' || typeof error.code !== 'string') {
    return portError('internal', 'The host sent a malformed error')
  }
  return portError(error.code, error.message, error.data)
}
