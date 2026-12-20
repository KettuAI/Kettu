// Browser-side independent Data Lane (`role: 'data'`) over direct WebSocket, self-hosted relay
// WebSocket, or browser-native WebRTC P2P (`kettu-data` DataChannel).
// Strictly enforces fail-closed for `'no-official'` targets: NEVER dials official relay WebSockets.
// Uses only cross-platform primitives declared in `runtime.d.ts`.

import { portError } from '../hosts-text'
import { PortRequestError } from '../port-rpc'
import {
  DATA_LANE_FEATURE,
  DATA_LANE_IDLE_MS,
  type DataLaneControlMessage,
  type LaneTarget,
} from './data-lane'
import type { DeviceChannel } from './device-channel'
import {
  DEVICE_KEEPALIVE,
  KEEPALIVE_VERSION,
  Keepalive,
  keepaliveMessage,
  type Ping,
  type Pong,
} from './keepalive'
import { awaitWelcome, openChannel, type Dial, type HostLink } from './link'
import { P2pPunchError, type P2pFailureReason } from './p2p'
import { StreamMux, type MuxStream, type OpenStreamOptions } from './stream-mux'
import type { Transport } from './transport'

const WELCOME_TIMEOUT_MS = 15_000

export type WebDataLaneRouteKind = 'lan-direct' | 'direct' | 'own-relay' | 'p2p'

export interface WebDataLaneOptions {
  link: HostLink
  /**
   * Direct (non-official-relay) WebSocket dialer when the web client is served directly by the
   * host (`lan-direct` / `direct`) or by a self-hosted `kettu-relay` (`own-relay`).
   * Must be omitted/null on hosted web pages (`app.kettu.sh`) so official relays are NEVER dialed.
   */
  direct?: {
    dial: Dial
    routeKind: 'lan-direct' | 'direct' | 'own-relay'
  } | null
  idleMs?: number
}

interface ActiveWebLane {
  readonly channel: DeviceChannel
  readonly transport: Transport
  readonly mux: StreamMux
  readonly routeKind: WebDataLaneRouteKind
  readonly keepalive: Keepalive | null
  idleTimer: ReturnType<typeof setTimeout> | null
  closed: boolean
  close(): void
}

export interface OpenedWebDataStream {
  stream: MuxStream
  routeKind: WebDataLaneRouteKind
}

/**
 * Manages a lazy `role: 'data'` encrypted `StreamMux` connection for web clients.
 * For hosted web clients (where `direct` is absent), automatically triggers WebRTC P2P
 * (`kettu-data` DataChannel) via `HostLink` with strict fail-closed semantics (zero official relay).
 */
export class WebDataLane {
  private active: ActiveWebLane | null = null
  private pending: Promise<ActiveWebLane> | null = null
  private disposed = false

  constructor(private readonly options: WebDataLaneOptions) {}

  get routeKind(): WebDataLaneRouteKind | null {
    return this.active && !this.active.closed ? this.active.routeKind : null
  }

  /** Configured non-official-relay route kind, or null on hosted P2P-only pages. */
  get directRouteKind(): 'lan-direct' | 'direct' | 'own-relay' | null {
    return this.options.direct?.routeKind ?? null
  }

  async openStream(
    target: LaneTarget,
    options?: OpenStreamOptions & { bypassP2pBackoff?: boolean },
  ): Promise<OpenedWebDataStream> {
    if (this.disposed) {
      throw new PortRequestError({ code: 'unavailable', message: 'Web data lane is closed' })
    }
    const existing = this.active
    if (existing && !existing.closed) {
      try {
        const stream = await existing.mux.openStream(target, options)
        return { stream, routeKind: existing.routeKind }
      } catch (error) {
        if (!existing.closed || options?.signal?.aborted || this.disposed) throw error
      }
    }

    const lane = await this.acquire(options?.signal, options?.bypassP2pBackoff === true)
    const stream = await lane.mux.openStream(target, options)
    return { stream, routeKind: lane.routeKind }
  }

  close(): void {
    this.disposed = true
    this.active?.close()
    this.active = null
  }

  private async acquire(signal?: AbortSignal, bypassBackoff = false): Promise<ActiveWebLane> {
    if (this.active && !this.active.closed) return this.active
    if (!this.pending) {
      this.pending = this.dial(signal, bypassBackoff).finally(() => {
        this.pending = null
      })
      this.pending.catch(() => {})
    }
    return this.pending
  }

  private async dial(signal?: AbortSignal, bypassBackoff = false): Promise<ActiveWebLane> {
    const { link, direct } = this.options
    const creds = link.dataCredentials

    let transport: Transport
    let routeKind: WebDataLaneRouteKind
    if (direct) {
      transport = await direct.dial()
      routeKind = direct.routeKind
    } else {
      // Hosted web client: STRICT FAIL-CLOSED — only WebRTC P2P (`kettu-data`), NEVER official relay.
      try {
        transport = await link.openP2pDataTransport(signal, { bypassBackoff })
        routeKind = 'p2p'
      } catch (error) {
        if (signal?.aborted) throw error
        const p2pReason: P2pFailureReason =
          error instanceof P2pPunchError ? error.reason : 'ice_failed'
        const retryAfterMs = (error as { retryAfterMs?: number } | null)?.retryAfterMs
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: {
            officialRelayRestricted: true,
            p2pReason,
            ...(typeof retryAfterMs === 'number' && retryAfterMs > 0 ? { retryAfterMs } : {}),
          },
        })
      }
    }

    let opened: { channel: DeviceChannel; transport: Transport }
    try {
      opened = await openChannel(() => Promise.resolve(transport), {
        hostKey: creds.hostKey,
        key: creds.key,
        hello: creds.hello,
        ...(signal ? { signal } : {}),
      })
    } catch (error) {
      transport.close()
      if (routeKind === 'p2p' && !(error instanceof PortRequestError)) {
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: { officialRelayRestricted: true, p2pReason: 'ice_failed' },
        })
      }
      throw error
    }

    const answer = await awaitWelcome(opened, WELCOME_TIMEOUT_MS)
    if (!('welcome' in answer)) {
      opened.channel.close()
      if (routeKind === 'p2p') {
        throw new PortRequestError({
          ...portError('restricted', 'remoteDesktop.officialRelayRestricted'),
          data: { officialRelayRestricted: true, p2pReason: 'closed' },
        })
      }
      throw new PortRequestError({
        code: answer.closing === 'removed' ? 'forbidden' : 'host_offline',
        message: answer.closing
          ? `Host closed data lane: ${answer.closing}`
          : 'Data lane closed before welcome',
      })
    }

    if (!answer.welcome.features.includes(DATA_LANE_FEATURE)) {
      opened.channel.close()
      throw new PortRequestError({
        code: 'unavailable',
        message: 'Host does not support binary data lanes',
      })
    }

    if (this.disposed || signal?.aborted) {
      opened.channel.close()
      throw new PortRequestError({ code: 'unavailable', message: 'Web data lane aborted' })
    }

    const idleMs = this.options.idleMs ?? DATA_LANE_IDLE_MS
    let laneClosed = false
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    let keepalive: Keepalive | null = null
    let activeLaneRef: ActiveWebLane | null = null

    const closeLane = (): void => {
      if (laneClosed) return
      laneClosed = true
      if (activeLaneRef) activeLaneRef.closed = true
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
        if (activeLaneRef) activeLaneRef.idleTimer = null
      }
      keepalive?.stop()
      mux.close({ code: 'unavailable', message: 'Web data lane closed' })
      opened.channel.close()
      if (activeLaneRef && this.active === activeLaneRef) this.active = null
    }

    const armIdle = (): void => {
      if (laneClosed || idleTimer !== null || mux.activeCount > 0) return
      idleTimer = setTimeout(() => {
        idleTimer = null
        if (activeLaneRef) activeLaneRef.idleTimer = null
        if (!laneClosed && mux.activeCount === 0) closeLane()
      }, idleMs)
      if (activeLaneRef) activeLaneRef.idleTimer = idleTimer
    }

    const mux = new StreamMux({
      role: 'initiator',
      transport: {
        sendJson: (message: DataLaneControlMessage) => opened.channel.send(message),
        sendBytes: (stream: number, data: Uint8Array) => opened.channel.sendBytes(stream, data),
        buffered: () => opened.transport.buffered(),
        drained: () => opened.transport.drained(),
      },
      onActiveCountChange: (count) => {
        if (laneClosed) return
        if (count > 0 && idleTimer !== null) {
          clearTimeout(idleTimer)
          idleTimer = null
          if (activeLaneRef) activeLaneRef.idleTimer = null
        } else if (count === 0) {
          armIdle()
        }
      },
    })

    keepalive =
      answer.welcome.protocol >= KEEPALIVE_VERSION
        ? new Keepalive({
            ...DEVICE_KEEPALIVE,
            ping: () => {
              void opened.channel.send({ type: 'ping' } satisfies Ping).catch(() => {})
            },
            silent: () => closeLane(),
          })
        : null

    const lane: ActiveWebLane = {
      channel: opened.channel,
      transport: opened.transport,
      mux,
      routeKind,
      keepalive,
      idleTimer,
      closed: laneClosed,
      close: closeLane,
    }
    activeLaneRef = lane

    const handleJson = (value: unknown): void => {
      if (lane.closed) return
      keepalive?.heard()
      const pingPong = keepaliveMessage(value)
      if (pingPong === 'ping') {
        void opened.channel.send({ type: 'pong' } satisfies Pong).catch(() => {})
      }
      if (pingPong) return
      mux.handleMessage({ kind: 'json', value })
    }

    const handleBytes = (stream: number, data: Uint8Array): void => {
      if (lane.closed) return
      keepalive?.heard()
      mux.handleMessage({ kind: 'bytes', stream, data })
    }

    opened.channel.onMessage(handleJson)
    opened.channel.onBytes(handleBytes)
    void opened.channel.closed.then(() => closeLane())

    for (const item of answer.later) {
      if (item.kind === 'json') handleJson(item.value)
      else handleBytes(item.stream, item.data)
    }

    this.active?.close()
    this.active = lane
    armIdle()
    return lane
  }
}
