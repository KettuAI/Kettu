// The remote host's way out to the internet, under the proxy settings the parent process hands it.
//
// - The Kettu relays are tried directly first and through the proxy when that does not connect, so
//   a proxy that is on takes no one to a farther region. What worked is remembered for a while.
// - Pushes, and the releases' checksums an install over SSH checks, take the proxy as set.
// - A relay the owner runs, and computers reached on the local network or peer to peer, never
//   take a proxy: they use `relay-net.ts` and the direct connections, not this.
//
// A certificate or a region's pin is checked in the TLS connection inside the tunnel, exactly as
// on a direct one, before anything is sent.

import net, { isIP, type Socket } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import tls from 'node:tls'
import type { NodeRuntime } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { ProxySettings } from '@shared/settings'
import type { Env } from '../agent-host/find-command'
import { proxyFetch, type Fetch } from '../agent-host/proxy-fetch'
import {
  isLoopbackHost,
  redactCredentialsInText,
  resolveProxyForUrl,
  type SystemProxyResolver,
} from '../agent-host/proxy-resolve'
import { applyProxy, resolveShellEnvironment } from '../agent-host/shell-env'
import type { LogFn } from '../agent-host/storage'
import { openProxyTunnel } from './proxy-tunnel'
import {
  RelayAgent,
  openRelaySocket,
  pinnedConnect,
  relayRequest,
  type RelayRequest,
  type RelayResponse,
} from './relay-net'

/** How long the first route has before the other is tried beside it. */
const HEAD_START_MS = 2_500
/** How long one route may take to connect. */
const CONNECT_TIMEOUT_MS = 15_000
/** How long the proxy goes first for a relay that was reached only through it. */
const REMEMBER_MS = 30 * 60_000
/** How long after a failed read of the environment it is read again. */
const ENV_RETRY_MS = 5 * 60_000
/** How long the parent process has to name the system's proxy. */
const SYSTEM_PROXY_TIMEOUT_MS = 1_500
/** The longest answer taken from a Kettu relay: a region list or the account's hosts. */
const MAX_ANSWER = 4 * 1024 * 1024

type Route = 'direct' | 'proxy'

export interface RemoteNetworkOptions {
  platform: Platform
  /** The environment whose proxy variables apply; null while it could not be read. */
  readEnv(): Promise<Env | null>
  /** Asks the parent process for the system's proxy for an address. */
  askSystemProxy(callId: number, url: string): void
  log: LogFn
  /** Opens a plain connection without a proxy; for tests. */
  dial?(host: string, port: number): Socket
  headStartMs?: number
  now?: () => number
}

/** Reads the proxy variables as agents get them, the login shell's included. */
export async function loginEnvironment(
  platform: Platform,
  nodeRuntime: NodeRuntime,
): Promise<Env | null> {
  const resolved = await resolveShellEnvironment({
    platform,
    nodeRuntime,
    baseEnv: process.env,
    readNpmGlobalPrefix: null,
  })
  return resolved.source === 'fallback' ? null : resolved.env
}

export class RemoteNetwork {
  private proxy: ProxySettings = { mode: 'off' }
  /** Counts the changes of the proxy, so a connection begun under an old one is not kept. */
  private generation = 0
  private env: Promise<Env | null> | null = null
  private envUntil = Infinity
  /** The relays last reached only through the proxy, and until when it goes first for them. */
  private readonly proxied = new Map<string, number>()
  private readonly tunnels = new Set<Socket>()
  private readonly agents = new Map<string, RelayAgent>()
  private readonly systemCalls = new Map<number, (proxy: string | null) => void>()
  private nextCall = 1
  private readonly now: () => number

  constructor(private readonly options: RemoteNetworkOptions) {
    this.now = options.now ?? Date.now
  }

  /** Takes new settings: what went through the old proxy ends, for its owner to connect again. */
  setProxy(proxy: ProxySettings): boolean {
    if (JSON.stringify(proxy) === JSON.stringify(this.proxy)) return false
    this.proxy = proxy
    this.generation++
    this.forgetRoutes()
    for (const socket of [...this.tunnels]) socket.destroy()
    return true
  }

  /** The network may be another one: every relay is tried directly first again. */
  forgetRoutes(): void {
    this.proxied.clear()
  }

  /** The parent's answer to `askSystemProxy`. */
  systemProxyResult(callId: number, proxy: string | null): void {
    this.systemCalls.get(callId)?.(proxy)
  }

  /** A fetch that takes the proxy as set, read at each request. */
  readonly fetch: Fetch = (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
    const url = URL.parse(input instanceof Request ? input.url : String(input))
    const local = !url || isLoopbackHost(url.hostname)
    const env = local ? {} : await this.proxyEnv()
    return proxyFetch(() => env, this.options.platform, {
      resolveSystemProxy: this.systemProxy,
    })(input, init)
  }) as Fetch

  /** Opens a WebSocket to a relay; one the owner runs (`own`) is reached directly alone. */
  readonly openSocket = (url: string, pin?: string, own?: boolean): WebSocket =>
    own ? openRelaySocket(url, pin) : openRelaySocket(url, pin, () => this.connect(url, pin))

  /** One request to a relay; one the owner runs (`own`) is reached directly alone. */
  readonly request = (
    url: string,
    request: RelayRequest & { own?: boolean },
  ): Promise<RelayResponse> => {
    const { own, ...rest } = request
    if (own) return relayRequest(url, rest)
    const { origin } = new URL(url)
    const key = `${origin} ${rest.pin ?? ''}`
    let agent = this.agents.get(key)
    if (!agent) {
      agent = new RelayAgent(() => this.connect(origin, rest.pin))
      this.agents.set(key, agent)
    }
    return relayRequest(url, rest, { agent, maxAnswer: MAX_ANSWER })
  }

  /**
   * A connection to a Kettu relay, its certificate checked, by the route that connects: the direct
   * one first, or the proxy where only that worked lately, and the other once the first failed or
   * takes long.
   */
  private async connect(address: string, pin?: string): Promise<Socket> {
    const url = new URL(address.replace(/^ws/i, 'http'))
    const generation = this.generation
    const over = new AbortController()
    let won = false
    const attempt = async (route: Route): Promise<Socket> => {
      const socket = await this.open(url, pin, route, over.signal)
      if (won || (route === 'proxy' && generation !== this.generation)) {
        socket.destroy()
        throw new Error('The connection is no longer needed')
      }
      won = true
      over.abort()
      this.worked(url, route, socket)
      return socket
    }
    const until = this.proxied.get(url.host)
    const proxyFirst = until !== undefined && this.now() < until
    const first = attempt(proxyFirst ? 'proxy' : 'direct')
    const waited = delay(this.options.headStartMs ?? HEAD_START_MS, undefined, {
      signal: over.signal,
    })
    const failed = new Promise<void>((resolve) => first.catch(() => resolve()))
    const second = Promise.race([waited, failed]).then(() =>
      attempt(proxyFirst ? 'direct' : 'proxy'),
    )
    try {
      return await Promise.any([first, second])
    } catch (error) {
      const errors = (error as AggregateError).errors as Error[]
      const [direct, proxied] = proxyFirst ? [errors[1]!, errors[0]!] : [errors[0]!, errors[1]!]
      if (proxied instanceof NoProxy) throw direct
      throw new Error(
        redactCredentialsInText(`${direct.message}; through the proxy: ${proxied.message}`),
        { cause: error },
      )
    }
  }

  private worked(url: URL, route: Route, socket: Socket): void {
    const known = this.proxied.has(url.host)
    if (route === 'direct') {
      this.proxied.delete(url.host)
      if (known) this.options.log('info', `The relay ${url.host} is reached directly again`)
      return
    }
    this.proxied.set(url.host, this.now() + REMEMBER_MS)
    this.tunnels.add(socket)
    socket.once('close', () => this.tunnels.delete(socket))
    if (!known) this.options.log('info', `The relay ${url.host} is reached through the proxy`)
  }

  private async open(
    url: URL,
    pin: string | undefined,
    route: Route,
    signal: AbortSignal,
  ): Promise<Socket> {
    const secure = url.protocol === 'https:'
    if (pin && !secure) throw new Error('A pinned relay is reached over https alone')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const port = Number(url.port) || (secure ? 443 : 80)
    let raw: Socket
    if (route === 'proxy') {
      const proxyUrl = await this.proxyFor(url)
      if (!proxyUrl) throw new NoProxy()
      raw = await openProxyTunnel({ proxyUrl, host, port, timeoutMs: CONNECT_TIMEOUT_MS, signal })
    } else {
      signal.throwIfAborted()
      raw = this.options.dial?.(host, port) ?? net.connect({ host, port })
      if (raw.connecting) await settled(raw, 'connect', signal)
    }
    raw.on('error', () => {})
    if (!secure) return raw
    const options: tls.ConnectionOptions = {
      socket: raw,
      host,
      port,
      ALPNProtocols: ['http/1.1'],
    }
    const socket = pin
      ? pinnedConnect(options, pin)
      : tls.connect({ ...options, servername: isIP(host) ? '' : host })
    await settled(socket, 'secureConnect', signal)
    return socket
  }

  private async proxyFor(url: URL): Promise<string | null> {
    if (this.proxy.mode === 'off' || isLoopbackHost(url.hostname)) return null
    const env = await this.proxyEnv()
    const { platform } = this.options
    return (await resolveProxyForUrl(url, env, platform, this.systemProxy)).url
  }

  /** The proxy variables as the settings have them; the environment is read only when it counts. */
  private async proxyEnv(): Promise<Env> {
    let env: Env = {}
    if (this.proxy.mode === 'environment') {
      if (!this.env || this.now() >= this.envUntil) {
        this.envUntil = Infinity
        this.env = this.options.readEnv().catch(() => null)
      }
      const read = await this.env
      // A read that failed can take its whole time limit, so the next one waits a while.
      if (!read && this.envUntil === Infinity) this.envUntil = this.now() + ENV_RETRY_MS
      env = read ?? process.env
    }
    return applyProxy(env, this.proxy, this.options.platform)
  }

  private readonly systemProxy: SystemProxyResolver = (url) => {
    if (this.proxy.mode !== 'environment') return Promise.resolve(null)
    const callId = this.nextCall++
    return new Promise((resolve) => {
      const settle = (proxy: string | null): void => {
        clearTimeout(timer)
        this.systemCalls.delete(callId)
        resolve(proxy)
      }
      const timer = setTimeout(() => settle(null), SYSTEM_PROXY_TIMEOUT_MS)
      this.systemCalls.set(callId, settle)
      this.options.askSystemProxy(callId, url)
    })
  }
}

class NoProxy extends Error {}

/** Waits for a socket's `event`; ended otherwise, late or no longer needed, it is destroyed. */
function settled(
  socket: Socket,
  event: 'connect' | 'secureConnect',
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      done()
      socket.destroy()
      reject(error)
    }
    const abort = (): void => fail(new Error('The connection is no longer needed'))
    const timer = setTimeout(
      () => fail(new Error('The relay did not answer in time')),
      CONNECT_TIMEOUT_MS,
    )
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      socket.removeListener(event, ready)
      socket.removeListener('close', closed)
    }
    const ready = (): void => {
      // A wrong pin destroys the socket in this same turn; its error follows.
      if (socket.destroyed) return
      done()
      resolve()
    }
    const closed = (): void => fail(new Error('The connection closed before it was made'))
    // Kept, so an error before the socket's next owner listens is no uncaught exception.
    socket.on('error', fail)
    socket.once(event, ready)
    socket.once('close', closed)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}
