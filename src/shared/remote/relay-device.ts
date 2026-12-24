// A device's side of the relay: asks each of a host's relays in turn to join it to the host, the
// next one starting when the one before has not joined in a moment, and keeps the first that
// does. It asks each to say when its region drains, which it may later do on the joined socket.
// Runs on the standard WebSocket API alone, so the desktop app and the web client share it.

import {
  CONNECT_TIMEOUT_MS,
  connectMessage,
  connectSocketPath,
  isDrain,
  isJoined,
  relayRefusal,
  relaySocketUrl,
  type RelayRefusal,
} from './relay'

/** How long a relay has to join before the next one is asked too (auto mode). */
export const RELAY_STAGGER_MS = 2000

/** How long a priority tier waits on blackhole silence before advancing to the next tier. */
export const PRIORITY_TIER_STAGGER_MS = 1800

export type RelayDialResult =
  | { kind: 'joined'; socket: WebSocket; relay: string }
  /** Every relay that answered said the host is not signed in to it. */
  | { kind: 'offline' }
  /** A relay refused this device's account: it is not the host's, or the sign-in is not valid. */
  | { kind: 'forbidden' }
  /** A relay refused for another reason, such as too many connections. */
  | { kind: 'refused'; reason: RelayRefusal }
  /** No relay answered. */
  | { kind: 'unreachable' }
  | { kind: 'aborted' }

/** A relay to try: its origin, and the pin of its certificate when it is at an IP address. */
export interface RelayEndpoint {
  url: string
  pin?: string
  /** Overrides `options.token` for this endpoint (e.g. `null` for an own relay). */
  token?: string | null
  /** Explicit self-hosted relay flag: guarantees `token: null` is always sent. */
  own?: boolean
  /** Priority tier index (0 = highest) used when `mode === 'priority'`. */
  tier?: number
  /** True when this endpoint is currently cooling down after recent failures. */
  coolingDown?: boolean
}

/** How one relay's try ended, for the day's report. */
export type RelayAttempt = 'joined' | 'unreachable' | 'answered'

export interface RelayDialOptions {
  /** The relays, in the order to try them. */
  relays: (string | RelayEndpoint)[]
  /** The host's relay id. */
  id: string
  /**
   * This device's relay token, or its access token where the relays take no other; null for a
   * relay the host's owner runs, which takes none.
   */
  token: string | null
  /** `own` for a relay its owner runs, which is reached without a proxy. */
  openSocket(url: string, pin?: string, own?: boolean): WebSocket
  /** A relay's try ended: it joined, it could not be reached, or it answered without joining. */
  attempted?(relay: string, outcome: RelayAttempt): void
  /** The relay that joined says its region drains; the session should move. */
  drained?(relay: string): void
  /** Dialing strategy: `'priority'` dials tier-by-tier; `'auto'` (default) staggers across all relays. */
  mode?: 'priority' | 'auto'
  /** Optional predicate identifying endpoints currently cooling down (deferred in `'priority'` mode). */
  isCoolingDown?(url: string): boolean
  /** How long the whole try has. */
  timeoutMs: number
  staggerMs?: number
  /** Blackhole stagger delay between priority tiers (defaults to `staggerMs` or 1800ms). */
  tierStaggerMs?: number
  signal?: AbortSignal
}

/** Joins the host through the first relay that can, or says why none did. */
export function dialRelay(options: RelayDialOptions): Promise<RelayDialResult> {
  const { id, token, openSocket, timeoutMs, signal } = options
  const relays: RelayEndpoint[] = options.relays.map((relay) =>
    typeof relay === 'string' ? { url: relay } : relay,
  )
  const mode = options.mode ?? 'auto'
  const stagger = options.staggerMs ?? RELAY_STAGGER_MS
  const tierStagger = options.tierStaggerMs ?? options.staggerMs ?? PRIORITY_TIER_STAGGER_MS
  return new Promise((resolve) => {
    const sockets = new Set<WebSocket>()
    const refusals: RelayRefusal[] = []
    let unsettled = relays.length
    let done = false
    let staggerTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (result: RelayDialResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (staggerTimer) clearTimeout(staggerTimer)
      signal?.removeEventListener('abort', abort)
      for (const socket of sockets) {
        if (result.kind !== 'joined' || socket !== result.socket) close(socket)
      }
      sockets.clear()
      resolve(result)
    }
    const verdict = (): RelayDialResult => {
      if (refusals.includes('forbidden')) return { kind: 'forbidden' }
      if (refusals.length === 0) return { kind: 'unreachable' }
      if (refusals.every((reason) => reason === 'offline')) return { kind: 'offline' }
      return { kind: 'refused', reason: refusals.find((reason) => reason !== 'offline')! }
    }
    const abort = (): void => finish({ kind: 'aborted' })
    const timer = setTimeout(() => finish(verdict()), timeoutMs)

    if (signal?.aborted) return finish({ kind: 'aborted' })
    signal?.addEventListener('abort', abort, { once: true })
    if (relays.length === 0) return finish({ kind: 'unreachable' })

    const attempt = (endpoint: RelayEndpoint, onSettled: () => void): void => {
      const relay = endpoint.url
      let socket: WebSocket
      try {
        socket = openSocket(
          relaySocketUrl(relay, connectSocketPath(id)),
          endpoint.pin,
          endpoint.own,
        )
      } catch {
        options.attempted?.(relay, 'unreachable')
        unsettled--
        if (!done) {
          if (unsettled === 0) return finish(verdict())
          onSettled()
        }
        return
      }
      sockets.add(socket)
      let opened = false
      const connectTimer = setTimeout(() => close(socket), CONNECT_TIMEOUT_MS + timeoutMs)
      const onMessage = (event: MessageEvent): void => {
        if (done || !isJoined(event.data)) return
        cleanup()
        options.attempted?.(relay, 'joined')
        const { drained } = options
        if (drained) {
          const onDrain = (later: MessageEvent): void => {
            if (!isDrain(later.data)) return
            socket.removeEventListener('message', onDrain)
            drained(relay)
          }
          socket.addEventListener('message', onDrain)
        }
        finish({ kind: 'joined', socket, relay })
      }
      const onOpen = (): void => {
        opened = true
        // Enforce zero token leakage: self-hosted endpoints NEVER receive Kettu tokens.
        const endpointToken =
          endpoint.own === true ? null : endpoint.token !== undefined ? endpoint.token : token
        socket.send(JSON.stringify(connectMessage(endpointToken)))
      }
      const onClose = (event: CloseEvent): void => {
        cleanup()
        sockets.delete(socket)
        if (opened) {
          const reason = relayRefusal(event.code)
          // A relay that closed without a reason answered, but said nothing of the host.
          refusals.push(reason ?? 'offline')
        }
        if (!done) options.attempted?.(relay, opened ? 'answered' : 'unreachable')
        unsettled--
        if (done) return
        if (unsettled === 0) return finish(verdict())
        onSettled()
      }
      const cleanup = (): void => {
        clearTimeout(connectTimer)
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('message', onMessage)
        socket.removeEventListener('close', onClose)
      }
      socket.addEventListener('open', onOpen)
      socket.addEventListener('message', onMessage)
      socket.addEventListener('close', onClose)
    }

    if (mode === 'priority') {
      // Group endpoints by tier; defer any cooling-down endpoint behind all healthy tiers
      // so healthy lower-priority tiers advance at 0ms without blocking on a known-broken node.
      const healthyByTier = new Map<number, RelayEndpoint[]>()
      const coolingByTier = new Map<number, RelayEndpoint[]>()
      relays.forEach((endpoint, index) => {
        const tierKey = endpoint.tier ?? index
        const cooling =
          endpoint.coolingDown === true || options.isCoolingDown?.(endpoint.url) === true
        const bucket = cooling ? coolingByTier : healthyByTier
        const list = bucket.get(tierKey)
        if (list) list.push(endpoint)
        else bucket.set(tierKey, [endpoint])
      })
      const tiers: RelayEndpoint[][] = [
        ...[...healthyByTier.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list),
        ...[...coolingByTier.entries()].sort((a, b) => a[0] - b[0]).map(([, list]) => list),
      ]
      const tierPending = tiers.map((list) => list.length)
      let currentTier = -1

      const startTier = (index: number): void => {
        if (staggerTimer) clearTimeout(staggerTimer)
        staggerTimer = null
        if (done || index >= tiers.length || index <= currentTier) return
        currentTier = index
        const group = tiers[index]!
        // Arm blackhole stagger timer before launching attempts so synchronous failures can clear it.
        if (index + 1 < tiers.length) {
          staggerTimer = setTimeout(() => startTier(index + 1), tierStagger)
        }
        for (const endpoint of group) {
          if (done) return
          attempt(endpoint, () => {
            tierPending[index] = (tierPending[index] ?? 1) - 1
            // When every endpoint in the current frontier tier explicitly fails/refuses,
            // advance immediately (0ms) to the next tier!
            if (tierPending[index] === 0 && index === currentTier && index + 1 < tiers.length) {
              startTier(index + 1)
            }
          })
        }
      }

      startTier(0)
      return
    }

    let next = 0
    const startNext = (): void => {
      if (staggerTimer) clearTimeout(staggerTimer)
      staggerTimer = null
      if (done || next >= relays.length) return
      attempt(relays[next++]!, () => startNext())
      if (next < relays.length) staggerTimer = setTimeout(startNext, stagger)
    }
    startNext()
  })
}

function close(socket: WebSocket): void {
  try {
    socket.close(1000)
  } catch {
    // Already closing.
  }
}
