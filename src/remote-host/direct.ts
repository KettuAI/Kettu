// Direct connections on the same network or a VPN: TCP on every interface, IPv4 and IPv6, or on the
// interfaces and addresses the owner picked alone, each connection a stream transport the remote host answers as any other. No TLS: the channel inside
// is the encryption. Browsers reach the same port: a connection that starts with an HTTP request
// goes to the web server, which serves the web client and its channel as a WebSocket.
// connectTransport is the other side, for a device or the desktop app.

import { connect, createServer, isIPv4, isIPv6, type Server, type Socket } from 'node:net'
import { networkInterfaces } from 'node:os'
import { PORT_IN_USE_RETRY_DELAYS_MS } from '@shared/port-retry'
import type { DirectStatus, DirectUnavailable } from '@shared/host-control'
import { listenText, readListen, type DirectListen } from '@shared/remote/listen'
import type { DirectAddress } from '@shared/remote/protocol'
import type { Transport } from '@shared/remote/transport'
import type { DirectSettings } from '@shared/settings'
import type { LogFn } from '../agent-host/storage'
import {
  directAddresses,
  findAddresses,
  isUnheardOwn,
  onlyListening,
  resolveListen,
  type Interfaces,
} from './addresses'
import { CLOSE_GRACE_MS, HandshakeLimits, sourceOf } from './limits'
import type { RemoteServer } from './server'
import { streamTransport } from './stream-transport'
import { WebServer } from './web'

/** How often the interfaces are read again, as when the computer joins another network. */
export const CHECK_ADDRESSES_MS = 30_000

/** How often while the owner picked where to listen, so an address that comes back is soon used. */
export const CHECK_PICKED_MS = 5_000

/** Stands for every address among the listeners, when the owner picked none. */
const EVERYWHERE = '*'

export { PORT_IN_USE_RETRY_DELAYS_MS }

/** TCP keepalive, so the session of a device that left the network without a word ends. */
const KEEPALIVE_MS = 30_000

/** How long a connection has for its first bytes, which tell a channel from a browser's request. */
const FIRST_BYTES_TIMEOUT_MS = 10_000

/** Connections waiting for their first bytes at once; more are cut. */
export const MAX_UNREAD = 64

/** Unread connections one source may hold at once, so a single peer cannot starve others. */
export const MAX_UNREAD_PER_SOURCE = 8

const SOCKET_OPTIONS = { noDelay: true, keepAlive: true, keepAliveInitialDelay: KEEPALIVE_MS }

export interface DirectListenerOptions {
  server: Pick<RemoteServer, 'accept' | 'refusedOne' | 'setAddresses' | 'frameFile'>
  /** The status changed. */
  changed(): void
  log: LogFn
  /** Where to listen when the settings name nothing: every interface unless a test names one. */
  host?: string
  interfaces?: () => Interfaces
  limits?: HandshakeLimits
  /** The folder of the web client's built files, for browsers; null in a build without one. */
  webRoot?: string | null
  firstBytesTimeoutMs?: number
  /** How often all-interface checks and recoverable bind retries run; defaults to `CHECK_ADDRESSES_MS`. */
  checkAddressesMs?: number
  /** How often picked interfaces and addresses are looked for; defaults to `CHECK_PICKED_MS`. */
  checkPickedMs?: number
  /** Backoff delays (ms) for retrying transient `EADDRINUSE` binds; defaults to `PORT_IN_USE_RETRY_DELAYS_MS`. */
  retryDelaysMs?: readonly number[]
}

/** The listener for direct connections, which follows its settings. */
export class DirectListener {
  /** The open listeners by the address each is bound to, or `EVERYWHERE` for the only one. */
  private readonly listeners = new Map<string, Server>()
  private listen: DirectListen = null
  /** What the owner picked that nothing listens on now. */
  private unavailable: DirectUnavailable[] = []
  /** The port the settings ask for, which may differ from the bound one only in tests (0). */
  private port: number | null = null
  private boundPort = 0
  private own: unknown[] = []
  private webEnabled = false
  private lastSettings: DirectSettings | undefined
  private failure: Extract<DirectStatus, { state: 'failed' }> | null = null
  private current: DirectStatus = { state: 'off' }
  private readonly sockets = new Set<Socket>()
  /** Connections that have sent nothing yet. */
  private readonly unread = new Set<Socket>()
  private readonly unreadBySource = new Map<string, number>()
  private readonly limits: HandshakeLimits
  private readonly web: WebServer
  private timer: ReturnType<typeof setInterval> | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private retryAttempt = 0
  private retryGeneration = 0
  private changes: Promise<void> = Promise.resolve()
  private stopped = false

  constructor(private readonly options: DirectListenerOptions) {
    this.limits = options.limits ?? new HandshakeLimits()
    this.web = new WebServer({
      root: options.webRoot ?? null,
      server: options.server,
      limits: this.limits,
      log: options.log,
    })
  }

  get status(): DirectStatus {
    return this.current
  }

  /** Listens, stops or takes new addresses as the settings say; changes apply in order. */
  apply(settings: DirectSettings | undefined): Promise<void> {
    const generation = ++this.retryGeneration
    this.clearRetryTimer()
    this.retryAttempt = 0
    this.lastSettings = settings
    this.changes = this.changes.then(() => this.applyNow(settings, generation))
    return this.changes
  }

  /** Reads the interfaces again and tells devices when the addresses changed; retries failed binds. */
  checkAddresses(): void {
    if (this.stopped) return
    if (this.listen === null && this.listeners.size === 0) {
      if (this.canRecover()) {
        this.changes = this.changes.then(() => this.bind(this.retryGeneration))
      }
      return
    }
    if (this.listen !== null && this.port !== null) {
      this.changes = this.changes.then(() => this.bind(this.retryGeneration))
      return
    }
    this.refresh()
  }

  /**
   * Stops listening; the channels stay for the remote host to end with a reason, and the browsers'
   * requests end.
   */
  stop(): void {
    this.stopped = true
    this.retryGeneration++
    this.clearRetryTimer()
    this.closeListeners()
    this.endUnclaimed()
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private schedulePortRetry(generation: number): void {
    const delays = this.options.retryDelaysMs ?? PORT_IN_USE_RETRY_DELAYS_MS
    if (this.stopped || generation !== this.retryGeneration || this.retryAttempt >= delays.length) {
      return
    }
    const delay = delays[this.retryAttempt++]!
    this.clearRetryTimer()
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      if (this.stopped || generation !== this.retryGeneration) return
      this.changes = this.changes.then(() => this.bind(generation))
    }, delay)
    this.retryTimer.unref?.()
  }

  private async applyNow(settings: DirectSettings | undefined, generation: number): Promise<void> {
    if (this.stopped || generation !== this.retryGeneration) return
    const port = settings?.enabled === true ? settings.port : null
    if (!settings || port === null || !Number.isSafeInteger(port) || port < 0 || port > 65535) {
      this.webEnabled = false
      this.clearRetryTimer()
      this.closeListeners()
      this.endUnclaimed()
      this.port = null
      this.listen = null
      this.failure = null
      this.own = []
      for (const socket of this.sockets) socket.destroy()
      return this.refresh()
    }
    this.own = Array.isArray(settings.addresses) ? settings.addresses : []
    const nextWeb = settings.web === true
    const webTurnedOff = this.webEnabled && !nextWeb
    this.webEnabled = nextWeb
    if (webTurnedOff) this.web.endAll()
    const listen = readListen(settings.listen)
    const samePlace = this.port === port && JSON.stringify(this.listen) === JSON.stringify(listen)
    if (!samePlace || this.listeners.size === 0) {
      this.clearRetryTimer()
      this.closeListeners()
      this.endUnclaimed()
      this.boundPort = 0
      this.failure = null
      this.unavailable = []
    }
    this.port = port
    this.listen = listen
    await this.bind(generation)
  }

  /**
   * Opens a listener at each address there should be one at and has none, and closes the others.
   * What the owner picked and the computer does not have now is left out and said so: it never
   * widens to every address.
   */
  private async bind(generation: number): Promise<void> {
    const stale = (): boolean => this.stopped || generation !== this.retryGeneration
    const port = this.port
    if (stale() || port === null) return
    const picked = this.listen === null ? null : resolveListen(this.listen, this.readInterfaces())
    const wanted = picked ? picked.hosts : [EVERYWHERE]
    for (const [host, listener] of this.listeners) {
      if (wanted.includes(host)) continue
      listener.close()
      this.listeners.delete(host)
    }
    const unavailable: DirectUnavailable[] = (picked?.missing ?? []).map((target) => ({
      target: listenText(target),
      reason: 'address_missing',
    }))
    for (const host of wanted) {
      if (this.listeners.has(host)) continue
      let listener: Server
      try {
        listener = await this.open(
          this.boundPort || port,
          host === EVERYWHERE ? this.options.host : host,
        )
      } catch (error) {
        if (stale()) return
        const code = (error as NodeJS.ErrnoException).code
        const reason = failureOf(code)
        // Picked addresses are tried again and again, so each problem is logged once.
        if (!this.unavailable.some((had) => had.target === host && had.reason === reason)) {
          const at = host === EVERYWHERE ? `port ${port}` : `port ${port} at a picked address`
          this.options.log('warn', `Direct connections cannot listen on ${at}: ${code}`)
        }
        unavailable.push({ target: host, reason })
        continue
      }
      if (stale()) {
        listener.close()
        return
      }
      const address = listener.address()
      this.boundPort = typeof address === 'object' && address ? address.port : port
      this.listeners.set(host, listener)
    }
    this.unavailable = unavailable
    if (this.listeners.size > 0) {
      this.failure = null
    } else {
      const problem = unavailable.find((entry) => entry.reason !== 'address_missing')
      this.failure = { state: 'failed', port, reason: problem?.reason ?? 'address_missing' }
    }
    this.watch()
    this.refresh()
    if (!unavailable.some((entry) => entry.reason === 'port_in_use')) this.retryAttempt = 0
    else if (!this.retryTimer) this.schedulePortRetry(generation)
  }

  private canRecover(): boolean {
    return (
      !this.stopped &&
      this.port !== null &&
      this.lastSettings?.enabled === true &&
      this.failure !== null &&
      this.failure.reason !== 'not_permitted'
    )
  }

  /** Reads the interfaces again from time to time, sooner while the owner picked where to listen. */
  private watch(): void {
    if (this.stopped) return
    const shouldWatch = this.listen !== null || this.listeners.size > 0 || this.canRecover()
    if (!shouldWatch) {
      if (this.timer) {
        clearInterval(this.timer)
        this.timer = null
      }
      return
    }
    if (this.timer) return
    this.timer = setInterval(
      () => this.checkAddresses(),
      this.listen === null
        ? (this.options.checkAddressesMs ?? CHECK_ADDRESSES_MS)
        : (this.options.checkPickedMs ?? CHECK_PICKED_MS),
    )
    this.timer.unref?.()
  }

  private open(port: number, host: string | undefined): Promise<Server> {
    const listener = createServer(SOCKET_OPTIONS, (socket) => this.take(socket))
    return new Promise((resolve, reject) => {
      listener.once('error', reject)
      // Without a host Node.js listens on :: when IPv6 is there, taking IPv4 too, else 0.0.0.0.
      listener.listen({ port, host, ipv6Only: host?.includes(':') === true }, () => {
        listener.off('error', reject)
        listener.on('error', (error) => {
          this.options.log('warn', `Direct connections: ${error.message}`)
        })
        resolve(listener)
      })
    })
  }

  private closeListeners(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    // Stops taking connections at once; its callback would wait for the open ones, which go on.
    for (const listener of this.listeners.values()) listener.close()
    this.listeners.clear()
  }

  /** Ends the connections no channel has: those that sent nothing yet and the HTTP ones. */
  private endUnclaimed(): void {
    for (const socket of this.unread) socket.destroy()
    this.web.endAll()
  }

  /** Waits for a connection's first bytes, which say whether it is a channel or a browser's. */
  private take(socket: Socket): void {
    socket.on('error', () => {})
    if (socket.destroyed) return
    this.sockets.add(socket)
    socket.once('close', () => this.sockets.delete(socket))
    const source = socket.remoteAddress ? sourceOf(socket.remoteAddress) : null
    const sourceCount = source !== null ? (this.unreadBySource.get(source) ?? 0) : 0
    if (
      this.unread.size >= MAX_UNREAD ||
      (source !== null && sourceCount >= MAX_UNREAD_PER_SOURCE)
    ) {
      socket.destroy()
      this.options.server.refusedOne()
      return
    }
    this.unread.add(socket)
    if (source !== null) this.unreadBySource.set(source, sourceCount + 1)
    const timeout = this.options.firstBytesTimeoutMs ?? FIRST_BYTES_TIMEOUT_MS
    const timer = setTimeout(() => socket.destroy(), timeout)
    const read = (): void => {
      clearTimeout(timer)
      if (!this.unread.delete(socket)) return
      if (source !== null) {
        const remaining = (this.unreadBySource.get(source) ?? 1) - 1
        if (remaining <= 0) this.unreadBySource.delete(source)
        else this.unreadBySource.set(source, remaining)
      }
      socket.off('data', first)
      socket.off('close', read)
    }
    const first = (chunk: Buffer): void => {
      read()
      socket.pause()
      socket.unshift(chunk)
      // A channel starts with the 2-byte big-endian length of the device's first handshake
      // message, about a hundred bytes and far below the 0x4100 an uppercase first byte would
      // mean, so only an HTTP request starts with a method's letter.
      const byte = chunk[0]!
      if (byte >= 0x41 && byte <= 0x5a) {
        if (!this.webEnabled) {
          socket.destroy()
          return
        }
        this.web.take(socket)
      } else {
        this.channel(socket)
      }
      socket.resume()
    }
    socket.on('data', first)
    socket.once('close', read)
  }

  private channel(socket: Socket): void {
    const address = socket.remoteAddress
    const settle = address ? this.limits.admit(address) : null
    if (!settle) {
      socket.destroy()
      if (address) this.options.server.refusedOne()
      return
    }
    socket.once('close', settle)
    this.options.server.accept(
      directTransport(socket, settle),
      address && isLanRemoteAddress(address) ? 'lan-direct' : 'direct',
      address ? { address } : {},
    )
  }

  private refresh(): void {
    const { status, addresses } = this.report()
    if (JSON.stringify(status) === JSON.stringify(this.current)) return
    this.current = status
    this.options.server.setAddresses(addresses)
    this.options.changed()
  }

  private report(): { status: DirectStatus; addresses: DirectAddress[] } {
    const unavailable =
      this.listen !== null && this.unavailable.length > 0 ? { unavailable: this.unavailable } : {}
    if (this.listeners.size === 0) {
      return {
        status: this.failure ? { ...this.failure, ...unavailable } : { state: 'off' },
        addresses: [],
      }
    }
    const port = this.boundPort
    const interfaces = this.readInterfaces()
    if (this.listen === null) {
      const addresses = directAddresses(this.own, findAddresses(interfaces, port))
      return { status: { state: 'listening', port, addresses }, addresses }
    }
    const on = new Set(this.listeners.keys())
    const addresses = directAddresses(
      this.own,
      findAddresses(onlyListening(interfaces, on), port),
    ).filter((address) => !isUnheardOwn(address, interfaces, on, port))
    return {
      status: { state: 'listening', port, addresses, on: [...on], ...unavailable },
      addresses,
    }
  }

  private readInterfaces(): Interfaces {
    try {
      return (this.options.interfaces ?? networkInterfaces)()
    } catch (error) {
      this.options.log('warn', `Could not read the network interfaces: ${(error as Error).message}`)
      return {}
    }
  }
}

function failureOf(code: string | undefined): DirectUnavailable['reason'] {
  if (code === 'EADDRINUSE') return 'port_in_use'
  if (code === 'EACCES' || code === 'EPERM') return 'not_permitted'
  // Gone since the interfaces were read, or an IPv6 address the system is still checking.
  if (code === 'EADDRNOTAVAIL') return 'address_missing'
  return 'other'
}

/** True when a socket remote address belongs to loopback, link-local, or private LAN space. */
function isLanRemoteAddress(raw: string): boolean {
  const address = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  if (isIPv4(address)) {
    const parts = address.split('.').map(Number)
    const a = parts[0] ?? -1
    const b = parts[1] ?? -1
    return (
      a === 127 ||
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 169 && b === 254)
    )
  }
  if (isIPv6(address)) {
    const lower = address.toLowerCase()
    if (lower === '::1') return true
    const head = lower.startsWith('::') ? 0 : parseInt(lower.split(':')[0] ?? '0', 16)
    return (head & 0xfe00) === 0xfc00 || (head & 0xffc0) === 0xfe80
  }
  return false
}

/** A socket's transport, whose close gives up on an end that does not close in turn. */
function socketTransport(socket: Socket): Transport {
  const transport = streamTransport(socket)
  return {
    ...transport,
    close: () => {
      transport.close()
      setTimeout(() => socket.destroy(), CLOSE_GRACE_MS).unref()
    },
  }
}

/** A direct connection's transport; the handshake settles at the host's first message or the end. */
function directTransport(socket: Socket, settle: () => void): Transport {
  const transport = socketTransport(socket)
  return {
    ...transport,
    send: (message) => {
      settle()
      transport.send(message)
    },
    close: () => {
      settle()
      transport.close()
    },
  }
}

/**
 * Connects to a host's direct address; it rejects when the connection cannot be made, or when
 * `signal` aborts before it is.
 */
export function connectTransport(address: DirectAddress, signal?: AbortSignal): Promise<Transport> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    const socket = connect({ host: address.host, port: address.port, ...SOCKET_OPTIONS })
    const abort = (): void => {
      socket.destroy()
      reject(signal!.reason)
    }
    const failed = (error: Error): void => {
      signal?.removeEventListener('abort', abort)
      reject(error)
    }
    signal?.addEventListener('abort', abort, { once: true })
    socket.once('error', failed)
    socket.once('connect', () => {
      signal?.removeEventListener('abort', abort)
      socket.off('error', failed)
      resolve(socketTransport(socket))
    })
  })
}
