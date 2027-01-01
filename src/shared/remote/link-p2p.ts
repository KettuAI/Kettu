// Shared single-flight WebRTC P2P connector and background Control Lane upgrade scheduler.
// Coalesces concurrent Control Lane (`kettu`) and Data Lane (`kettu-data`) requests onto a
// single `RTCPeerConnection`, enforces exponential backoff, and runs zero Node.js imports.

import { startDeviceChannel, type DeviceChannel } from './device-channel'
import type { KeyPair } from './noise'
import {
  P2P_DATA_FEATURE,
  P2P_DATA_LABEL,
  P2P_FEATURE,
  P2P_LABEL,
  P2P_OPEN_TIMEOUT_MS,
  P2pBackoff,
  P2pPunchError,
  PeerOffer,
  type P2pChannelLabel,
  type P2pFailureReason,
  type P2pMessage,
  type PeerSystem,
} from './p2p'
import {
  rankPaths,
  RECENT_DROP_COOLDOWN_MS,
  shouldMove,
  shouldPreferP2p,
  SLOWER_P2P_RECHECK_MS,
  type PathRef,
  type PathTimes,
} from './paths'
import type { P2pLinkStatus } from './sessions'
import type { Transport } from './transport'

export interface OpenPeerChannelOptions {
  label: P2pChannelLabel
  features: readonly string[]
  system: PeerSystem | null
  send(message: P2pMessage): void
  isClosed(): boolean
  signal?: AbortSignal
  bypassBackoff?: boolean
  timeoutMs?: number
  makeAbortError?: () => Error
}

interface InflightPunch {
  readonly offer: PeerOffer
  readonly initialLabel: P2pChannelLabel
  initialTaken: boolean
  waiters: number
  abortedByAllWaiters: boolean
  timedOutByAllWaiters: boolean
  readonly promise: Promise<{ offer: PeerOffer; initialTransport: Transport }>
}

function defaultAbortError(): Error {
  const err = new Error('P2P dial aborted')
  err.name = 'AbortError'
  return err
}

export interface SlowerThanRelayDecision {
  readonly p2pRtt: number
  readonly relayRtt: number
  readonly relayKey?: string
  readonly until: number
}

/**
 * Manages outbound WebRTC `PeerOffer` signaling, single-`RTCPeerConnection` dual-channel sharing,
 * single-flight punch coalescing, and exponential failure backoff for one remote host link.
 */
export class PeerConnector {
  private readonly offers = new Map<string, PeerOffer>()
  private activePeer: PeerOffer | null = null
  private inflight: InflightPunch | null = null
  private lastFailure: P2pFailureReason | null = null
  private slowerDecision: SlowerThanRelayDecision | null = null
  readonly backoff: P2pBackoff

  constructor(
    private readonly options: {
      now?: () => number
      punched?: (opened: boolean, reason?: P2pFailureReason) => void
      onStateChange?: () => void
    } = {},
  ) {
    this.backoff = new P2pBackoff(undefined, undefined, options.now ?? Date.now)
  }

  /** Current P2P negotiation state and last failure reason for topology observability. */
  status(isPeerActive: boolean): P2pLinkStatus {
    if (isPeerActive) return { state: 'connected' }
    if (this.inflight !== null) return { state: 'punching' }
    const now = (this.options.now ?? Date.now)()
    if (this.slowerDecision !== null) {
      return {
        state: 'slower_than_relay',
        p2pRtt: Math.round(this.slowerDecision.p2pRtt),
        relayRtt: Math.round(this.slowerDecision.relayRtt),
        ...(this.slowerDecision.until > now ? { retryAt: this.slowerDecision.until } : {}),
      }
    }
    if (this.hasActivePeer) return { state: 'connected' }
    if (this.lastFailure !== null) {
      const waitMs = this.backoff.retryAfterMs()
      return {
        state: 'failed',
        reason: this.lastFailure,
        ...(waitMs > 0 ? { retryAt: now + waitMs } : {}),
      }
    }
    return { state: 'idle' }
  }

  /** Active `slower_than_relay` decision while within its cooldown window, or null when expired. */
  get activeSlowerDecision(): SlowerThanRelayDecision | null {
    if (!this.slowerDecision) return null
    const now = (this.options.now ?? Date.now)()
    return now < this.slowerDecision.until ? this.slowerDecision : null
  }

  /** Remaining ms before re-probing a P2P route that previously measured slower than the relay. */
  slowerCooldownMs(): number {
    if (!this.slowerDecision) return 0
    const now = (this.options.now ?? Date.now)()
    if (now >= this.slowerDecision.until) return 0
    return this.slowerDecision.until - now
  }

  /** True while holding off automatic P2P upgrade because the active relay measured faster. */
  get isSlowerThanRelay(): boolean {
    return this.slowerCooldownMs() > 0
  }

  /** True when an established `RTCPeerConnection` is open for instant secondary channel creation. */
  get hasActivePeer(): boolean {
    return this.activePeer?.isReusable === true
  }

  /** True when a P2P attempt can run immediately (warm peer, in-flight punch, or backoff ready). */
  get canAttempt(): boolean {
    return this.hasActivePeer || this.inflight !== null || this.backoff.canAttempt()
  }

  resetBackoff(): void {
    this.backoff.reset()
    this.lastFailure = null
    this.slowerDecision = null
  }

  /**
   * Records that P2P punched cleanly at `p2pRtt` ms but lost the speed comparison to `relayKey`
   * (`relayRtt` ms). Pure bookkeeping: never tears down `activePeer`, so any companion Data Lane
   * stream (`kettu-data`) or rollback Control channel sharing the peer stays uninterrupted until
   * its own transport closes (`SharedPeerConnection` closes the peer once all channels close).
   */
  noteSlowerThanRelay(
    p2pRtt: number,
    relayRtt: number,
    ttlMs = SLOWER_P2P_RECHECK_MS,
    relayKey?: string,
  ): void {
    const now = (this.options.now ?? Date.now)()
    this.lastFailure = null
    this.slowerDecision = {
      p2pRtt: Math.max(0, p2pRtt),
      relayRtt: Math.max(0, relayRtt),
      ...(relayKey ? { relayKey } : {}),
      until: now + Math.max(1_000, ttlMs),
    }
    if (this.activePeer && !this.activePeer.isReusable) {
      this.activePeer = null
    }
    this.options.onStateChange?.()
  }

  /** Records `slower_than_relay` when a session leaves `'p2p'` for a faster `relayRef`. */
  notePromotedRelayFromPeer(fromKey: string, relayRef: PathRef, times: PathTimes): void {
    if (fromKey !== 'p2p' || !relayRef.relay) return
    this.noteSlowerThanRelay(
      times.rtt('p2p') ?? 0,
      times.rtt(relayRef.key) ?? 0,
      SLOWER_P2P_RECHECK_MS,
      relayRef.key,
    )
  }

  /** Records that P2P is currently unsupported without starting an exponential backoff window. */
  noteUnsupported(): void {
    if (this.lastFailure !== 'unsupported') {
      this.lastFailure = 'unsupported'
      this.options.onStateChange?.()
    }
  }

  /** Drops any cached reusable peer connection (e.g. after an established P2P transport drops). */
  clearActivePeer(): void {
    this.activePeer = null
    this.options.onStateChange?.()
  }

  /** Routes an incoming `p2p.*` Control Lane signaling message to its matching offer. */
  signal(message: P2pMessage): void {
    this.offers.get(message.id)?.signal(message)
  }

  /** Cancels any pending un-opened punch without closing an already-reusable active peer. */
  abortInflight(): void {
    const current = this.inflight
    if (!current) return
    this.inflight = null
    current.abortedByAllWaiters = true
    this.offers.delete(current.offer.id)
    current.offer.close()
  }

  /** Cancels all in-flight offers and closes any cached `RTCPeerConnection`. */
  closeAll(): void {
    this.inflight = null
    for (const offer of [...this.offers.values()]) offer.close()
    this.offers.clear()
    this.activePeer = null
  }

  /**
   * Opens an ordered DataChannel (`kettu` or `kettu-data`), reusing an established
   * `RTCPeerConnection` or coalescing onto an in-flight punch when available.
   */
  async open(params: OpenPeerChannelOptions): Promise<Transport> {
    const { label, features, system, send, isClosed, signal, bypassBackoff } = params
    const makeAbort = params.makeAbortError ?? defaultAbortError
    const now = this.options.now ?? Date.now
    const deadline = params.timeoutMs !== undefined ? now() + Math.max(1, params.timeoutMs) : null
    const remainingMs = (): number | undefined =>
      deadline === null ? undefined : Math.max(1, deadline - now())

    if (isClosed()) {
      throw new P2pPunchError('closed', 'Host session is offline')
    }
    const supported =
      label === P2P_LABEL
        ? features.includes(P2P_FEATURE)
        : features.includes(P2P_DATA_FEATURE) || features.includes(P2P_FEATURE)
    if (!supported) {
      this.lastFailure = 'unsupported'
      throw new P2pPunchError('unsupported', 'Host does not support WebRTC P2P')
    }
    if (!system) {
      this.lastFailure = 'unsupported'
      throw new P2pPunchError('unsupported', 'WebRTC backend is unavailable')
    }
    if (signal?.aborted) throw makeAbort()

    if (this.activePeer?.isReusable) {
      try {
        const transport = await this.activePeer.openChannel(label, remainingMs())
        if (isClosed()) {
          transport.close()
          throw new P2pPunchError('closed', 'Host session is offline')
        }
        if (signal?.aborted) {
          transport.close()
          throw makeAbort()
        }
        this.backoff.recordSuccess()
        return transport
      } catch (error) {
        if (
          isClosed() ||
          signal?.aborted ||
          (error instanceof P2pPunchError && error.reason === 'timeout')
        ) {
          throw error
        }
        this.activePeer = null
      }
    }

    let entry = this.inflight
    if (!entry) {
      if (bypassBackoff) {
        this.backoff.reset()
      } else if (!this.backoff.canAttempt()) {
        const waitMs = this.backoff.retryAfterMs()
        const err = new P2pPunchError('rate_limited', `P2P punch cooling down (${waitMs}ms)`)
        throw Object.assign(err, { retryAfterMs: waitMs })
      }

      const offer = new PeerOffer({
        system,
        label,
        send,
        timeoutMs: Math.max(P2P_OPEN_TIMEOUT_MS, params.timeoutMs ?? 0),
      })
      this.offers.set(offer.id, offer)

      const created: InflightPunch = {
        offer,
        initialLabel: label,
        initialTaken: false,
        waiters: 0,
        abortedByAllWaiters: false,
        timedOutByAllWaiters: false,
        promise: offer.opened.then(
          (initialTransport) => {
            if (this.inflight === created) this.inflight = null
            this.offers.delete(offer.id)
            if (isClosed()) {
              initialTransport.close()
              offer.close()
              throw new P2pPunchError('closed', 'Host session is offline')
            }
            this.activePeer = offer
            this.lastFailure = null
            this.slowerDecision = null
            this.backoff.recordSuccess()
            this.options.punched?.(true)
            this.options.onStateChange?.()
            // Release the initial channel if its primary requester aborted while another waiter won.
            void Promise.resolve()
              .then(() => Promise.resolve())
              .then(() => {
                if (!created.initialTaken) initialTransport.close()
              })
            return { offer, initialTransport }
          },
          (error: unknown) => {
            if (this.inflight === created) this.inflight = null
            this.offers.delete(offer.id)
            if (!isClosed() && !created.abortedByAllWaiters) {
              const reason: P2pFailureReason = created.timedOutByAllWaiters
                ? 'timeout'
                : error instanceof P2pPunchError
                  ? error.reason
                  : 'ice_failed'
              this.lastFailure = reason
              this.backoff.recordFailure(reason)
              this.options.punched?.(false, reason)
            }
            this.options.onStateChange?.()
            throw error
          },
        ),
      }
      created.promise.catch(() => {})
      this.inflight = created
      entry = created
      this.options.onStateChange?.()
    } else if (bypassBackoff) {
      this.backoff.reset()
    }

    entry.waiters++
    let settledWait = false
    let onAbort: (() => void) | null = null
    let waitTimer: ReturnType<typeof setTimeout> | null = null

    try {
      const { offer, initialTransport } = await new Promise<{
        offer: PeerOffer
        initialTransport: Transport
      }>((resolve, reject) => {
        if (signal?.aborted) {
          settledWait = true
          entry.waiters--
          if (entry.waiters <= 0) {
            entry.abortedByAllWaiters = true
            entry.offer.close()
          }
          reject(makeAbort())
          return
        }
        const budget = remainingMs()
        if (budget !== undefined) {
          waitTimer = setTimeout(() => {
            if (settledWait) return
            settledWait = true
            entry.waiters--
            if (entry.waiters <= 0) {
              entry.timedOutByAllWaiters = true
              entry.offer.close()
            }
            reject(new P2pPunchError('timeout', 'P2P punch timed out for this request'))
          }, budget)
          ;(waitTimer as unknown as { unref?: () => void }).unref?.()
        }
        if (signal) {
          onAbort = () => {
            if (settledWait) return
            settledWait = true
            entry.waiters--
            if (entry.waiters <= 0) {
              entry.abortedByAllWaiters = true
              entry.offer.close()
            }
            reject(makeAbort())
          }
          signal.addEventListener('abort', onAbort, { once: true })
        }
        entry.promise.then(
          (res) => {
            if (settledWait) return
            settledWait = true
            entry.waiters--
            resolve(res)
          },
          (err: unknown) => {
            if (settledWait) return
            settledWait = true
            entry.waiters--
            if (signal?.aborted) {
              reject(makeAbort())
              return
            }
            if (isClosed()) {
              reject(new P2pPunchError('closed', 'Host session is offline'))
              return
            }
            const reason: P2pFailureReason =
              err instanceof P2pPunchError ? err.reason : 'ice_failed'
            reject(err instanceof P2pPunchError ? err : new P2pPunchError(reason))
          },
        )
      })

      if (isClosed()) {
        throw new P2pPunchError('closed', 'Host session is offline')
      }
      if (signal?.aborted) throw makeAbort()
      if (deadline !== null && now() >= deadline) {
        throw new P2pPunchError('timeout', 'P2P punch timed out for this request')
      }

      if (!entry.initialTaken && entry.initialLabel === label) {
        entry.initialTaken = true
        return initialTransport
      }

      const secondary = await offer.openChannel(label, remainingMs())
      if (isClosed()) {
        secondary.close()
        throw new P2pPunchError('closed', 'Host session is offline')
      }
      if (signal?.aborted) {
        secondary.close()
        throw makeAbort()
      }
      return secondary
    } finally {
      if (waitTimer) clearTimeout(waitTimer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
    }
  }
}

export interface SharedLinkUpgradeHost<TSession> {
  isStopped(): boolean
  currentSession(): TSession | null
  isRelaySession(session: TSession): boolean
  currentPathRef(session: TSession): PathRef
  isTaking(): boolean
  canResume(): boolean
  comparingPromise(): Promise<boolean> | null
  hasDirectRoutes(): boolean
  sessionFeatures(session: TSession): readonly string[]
  sendSignal(session: TSession, message: P2pMessage): void
  peers(): PeerSystem | null
  hostKey(): Uint8Array
  deviceKey(): KeyPair
  times(): PathTimes
  handshakeTimeoutMs(): number
  defaultUpgradeDelayMs(): number
  moveToPeer(opened: { channel: DeviceChannel; transport: Transport }): void
}

/**
 * Non-disruptive background Control Lane (`kettu`) P2P upgrade coordinator for `shared/remote/link.ts`.
 * Waits until initial relay startup (and any LAN direct probe) settles, punches WebRTC P2P in the
 * background, completes a `Noise_IK` handshake without spending `resumeToken`, and migrates the
 * session seamlessly only when both ends succeed.
 */
export class ControlP2pUpgrader<TSession> {
  private timer: ReturnType<typeof setTimeout> | null = null
  private controller: AbortController | null = null

  constructor(
    private readonly connector: PeerConnector,
    private readonly host: SharedLinkUpgradeHost<TSession>,
  ) {}

  get isRunning(): boolean {
    return this.controller !== null
  }

  cancel(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const current = this.controller
    this.controller = null
    current?.abort()
  }

  /** Immediately retries background Control Lane P2P upgrade, bypassing cooldown/backoff. */
  retryNow(): void {
    this.cancel()
    this.connector.abortInflight()
    this.connector.resetBackoff()
    this.host.times().clearFailures('p2p')
    this.schedule(0, true)
  }

  closeAll(): void {
    this.cancel()
    this.connector.closeAll()
  }

  openDataTransport(params: {
    signal?: AbortSignal
    bypassBackoff?: boolean
    makeAbortError?: () => Error
  }): Promise<Transport> {
    const initial = this.host.currentSession()
    const startedOnline = initial !== null
    return this.connector.open({
      label: P2P_DATA_LABEL,
      features: initial ? this.host.sessionFeatures(initial) : [],
      system: this.host.peers(),
      send: (message) => {
        const active = this.host.currentSession()
        if (active) this.host.sendSignal(active, message)
      },
      isClosed: () =>
        this.host.isStopped() ||
        !startedOnline ||
        (!this.host.currentSession() && !this.host.isTaking()),
      signal: params.signal,
      bypassBackoff: params.bypassBackoff,
      makeAbortError: params.makeAbortError,
    })
  }

  schedule(delayMs?: number, force = false): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.controller || this.host.isStopped()) return
    const session = this.host.currentSession()
    if (!session || !this.host.isRelaySession(session) || !this.host.canResume()) return
    if (!this.host.sessionFeatures(session).includes(P2P_FEATURE) || !this.host.peers()) {
      this.connector.noteUnsupported()
      return
    }
    if (!force && this.host.times().isRepeatedFailureCoolingDown('p2p')) return

    const cooldownMs =
      !force && this.host.times().isCoolingDown('p2p') ? RECENT_DROP_COOLDOWN_MS : 0
    const baseDelay =
      (delayMs ?? this.host.defaultUpgradeDelayMs()) +
      (!force && this.host.hasDirectRoutes() ? 100 : 0)
    const waitMs = Math.max(
      0,
      baseDelay,
      cooldownMs,
      force ? 0 : this.connector.backoff.retryAfterMs(),
      force ? 0 : this.connector.slowerCooldownMs(),
    )
    this.timer = setTimeout(() => {
      this.timer = null
      void this.run(force)
    }, waitMs)
    ;(this.timer as unknown as { unref?: () => void }).unref?.()
  }

  private async run(force = false): Promise<void> {
    if (this.controller || this.host.isStopped()) return
    while (this.host.comparingPromise()) {
      await this.host.comparingPromise()
    }
    const session = this.host.currentSession()
    if (
      this.controller ||
      this.host.isStopped() ||
      !session ||
      !this.host.isRelaySession(session) ||
      this.host.isTaking() ||
      !this.host.canResume() ||
      (!force && this.host.times().isRepeatedFailureCoolingDown('p2p'))
    ) {
      return
    }

    const controller = new AbortController()
    this.controller = controller
    let transport: Transport | null = null
    let recheckDelayMs: number | null = null
    try {
      transport = await this.connector.open({
        label: P2P_LABEL,
        features: this.host.sessionFeatures(session),
        system: this.host.peers(),
        send: (msg) => this.host.sendSignal(session, msg),
        isClosed: () => this.host.isStopped() || this.host.currentSession() !== session,
        signal: controller.signal,
        ...(force ? { bypassBackoff: true } : {}),
      })

      if (
        controller.signal.aborted ||
        this.host.isStopped() ||
        this.host.currentSession() !== session ||
        !this.host.isRelaySession(session) ||
        this.host.isTaking()
      ) {
        transport.close()
        return
      }

      let hsTimer: ReturnType<typeof setTimeout> | undefined
      const openedTransport = transport
      const onAbort = (): void => openedTransport.close()
      controller.signal.addEventListener('abort', onAbort, { once: true })
      let channel: DeviceChannel
      try {
        hsTimer = setTimeout(() => openedTransport.close(), this.host.handshakeTimeoutMs())
        const { opened } = await startDeviceChannel({
          transport: openedTransport,
          hostKey: this.host.hostKey(),
          key: this.host.deviceKey(),
          hello: null,
        })
        channel = await opened
      } finally {
        if (hsTimer) clearTimeout(hsTimer)
        controller.signal.removeEventListener('abort', onAbort)
      }

      // A freshly punched RTCPeerConnection may traverse a new network or route; evaluate its
      // own handshake RTT cleanly without averaging in samples from an earlier closed peer.
      this.host.times().clearSamples('p2p')
      this.host.times().sample('p2p', channel.handshakeMs)
      if (
        controller.signal.aborted ||
        this.host.isStopped() ||
        this.host.currentSession() !== session ||
        !this.host.isRelaySession(session) ||
        this.host.isTaking() ||
        !this.host.canResume()
      ) {
        channel.close()
        openedTransport.close()
        return
      }

      const relayRef = this.host.currentPathRef(session)
      const speed = shouldPreferP2p(relayRef, this.host.times())
      if (!speed.prefer) {
        channel.close()
        openedTransport.close()
        this.connector.noteSlowerThanRelay(
          speed.p2pRtt ?? channel.handshakeMs,
          speed.relayRtt ?? 0,
          SLOWER_P2P_RECHECK_MS,
          relayRef.key,
        )
        recheckDelayMs = SLOWER_P2P_RECHECK_MS
        return
      }

      this.host.moveToPeer({ channel, transport: openedTransport })
    } catch {
      transport?.close()
    } finally {
      if (this.controller === controller) this.controller = null
      if (recheckDelayMs !== null) this.schedule(recheckDelayMs)
    }
  }
}

export function filterComparedLinkRoutes<TRoute extends PathRef>(params: {
  allRoutes: readonly TRoute[]
  current: PathRef
  standbyRef: PathRef | null
  preferred: string | null
  suspect: boolean
  times: PathTimes
}): TRoute[] {
  const { allRoutes, current, standbyRef, preferred, suspect, times } = params
  const allOthers = allRoutes.filter(
    (route) =>
      route.key !== current.key &&
      !(
        !suspect &&
        standbyRef &&
        route.key === standbyRef.key &&
        times.rtt(standbyRef.key) !== null
      ),
  )
  if (!suspect && preferred !== null) {
    if (!current.relay && current.key !== 'p2p') return allOthers.filter((route) => !route.relay)
    if (current.key === preferred) return allOthers.filter((route) => !route.relay)
    return allOthers.filter((route) => !route.relay || route.key === preferred)
  }
  return allOthers
}

export function pickComparedLinkRoute<TOpened extends PathRef>(params: {
  current: PathRef
  opened: readonly TOpened[]
  standbyRef: PathRef | null
  preferred: string | null
  effectiveFailing: boolean
  times: PathTimes
}): { target: TOpened | null; promoteStandby: boolean } {
  const { current, opened, standbyRef, preferred, effectiveFailing, times } = params
  let target: TOpened | null = null
  let promoteStandby = false

  if (!effectiveFailing && preferred !== null) {
    const directOpened = opened.filter((path) => !path.relay)
    if (directOpened.length > 0) {
      const rankedDirect = rankPaths([current, ...directOpened], times)
      const bestDirect = directOpened.find((path) => path === rankedDirect[0])
      if (bestDirect && shouldMove(current, bestDirect, times, false)) {
        target = bestDirect
      }
    }
    if (!target && current.relay && current.key !== preferred) {
      target = opened.find((path) => path.key === preferred) ?? null
    } else if (!target && current.key === 'p2p') {
      const openedPref = opened.find((path) => path.key === preferred) ?? null
      const prefRef: PathRef | null =
        openedPref ?? (standbyRef?.key === preferred ? standbyRef : null)
      if (prefRef && !shouldPreferP2p(prefRef, times).prefer) {
        if (openedPref) target = openedPref
        else if (standbyRef?.key === preferred) promoteStandby = true
      }
    }
    return { target, promoteStandby }
  }

  const kept: PathRef[] = standbyRef ? [standbyRef] : []
  const ranked = rankPaths([current, ...kept, ...opened], times)
  const bestRef = effectiveFailing ? ranked.find((r) => r !== current) : ranked[0]
  if (bestRef && shouldMove(current, bestRef, times, effectiveFailing)) {
    target = opened.find((path) => path === bestRef) ?? null
    if (!target && standbyRef && bestRef === standbyRef) promoteStandby = true
  }
  return { target, promoteStandby }
}
