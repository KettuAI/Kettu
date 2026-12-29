// Keeps the remote host holding fresh tokens of the account this computer is signed in to, while
// it may use the relay: the access token, which the push gateway takes, and, once the main relay
// takes them, a relay token for the relays in its place, which can do nothing else and lapses
// within the hour. Both are refreshed before they stop being used and gone once signed out. The
// renderer never sees either.

import {
  parseAccountRelayGroups,
  parseRelayInfo,
  relayInfoPath,
  relayTokenGroups,
  type RelayGroup,
} from '@shared/remote/relay'

/** Tried again this soon after a token could not be had, as without the network. */
const RETRY_MS = 60_000
/** Maximum backoff wait after repeated rate limits (429) or persistent 4401 refusals. */
export const MAX_BACKOFF_MS = 15 * 60_000
/** Never sooner than this between two reads, whatever the expiry says. */
const MIN_WAIT_MS = 30_000
/** A relay token is renewed once less than this is left of it. */
export const RELAY_TOKEN_RENEW_MS = 10 * 60_000
/** Minimum gap between forced refreshes triggered by relay 4401 refusals. */
export const UNAUTHORIZED_COOLDOWN_MS = RETRY_MS
/** Node.js timers cap delays at 2^31 - 1 ms (~24.8 days). */
const MAX_TIMER_MS = 2 ** 31 - 1

function rateLimitDelayMs(error: unknown, streak: number): number | null {
  if (!error || typeof error !== 'object') return null
  const record = error as { status?: unknown; code?: unknown; retryAfter?: unknown }
  const retryAfterSec =
    typeof record.retryAfter === 'number' &&
    Number.isFinite(record.retryAfter) &&
    record.retryAfter > 0
      ? record.retryAfter
      : null
  const isRateLimited =
    record.status === 429 || record.code === 'rate_limited' || retryAfterSec !== null
  if (!isRateLimited) return null
  const backoff = Math.min(MAX_BACKOFF_MS, RETRY_MS * 2 ** Math.min(Math.max(0, streak - 1), 4))
  return Math.max(backoff, retryAfterSec !== null ? Math.ceil(retryAfterSec * 1000) : 0)
}

export interface Expiring {
  token: string
  expiresAt: number
  /** Optional cloud relay groups carried alongside a relay-only token response. */
  relayGroups?: RelayGroup[]
}

export interface RelayTokenOptions {
  /**
   * A fresh access token and when to stop using it; null while signed out or when none can be had.
   * When `refused` matches the cached access token, refreshes it even if it has not expired yet.
   */
  current(refused?: string | null): Promise<Expiring | null>
  /**
   * A relay token for the access token, when the main relay takes them; null when it does not,
   * so the relays get the access token as before. Rejects when one cannot be had now.
   */
  exchange?(accessToken: string): Promise<Expiring | null>
  /** Whether this computer is signed in now. */
  signedIn(): boolean
  /** Whether anything uses the relay now: remote access, or a host reached through it. */
  needed(): boolean
  /** The tokens to hand on: both null once signed out; `relay` null where the relays take none. */
  send(token: string | null, relay: string | null): void
  now?: () => number
}

/** How long reading what the main relay offers may take. */
const FEATURES_TIMEOUT_MS = 15_000

/** What the main relay at `origin` offers, as its `GET /v1` says; rejects when it cannot say. */
export async function readRelayFeatures(origin: string): Promise<string[]> {
  const response = await fetch(`${origin}${relayInfoPath()}`, {
    signal: AbortSignal.timeout(FEATURES_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`it answered ${response.status}`)
  const info = parseRelayInfo(await response.json())
  if (!info) throw new Error('it is not a Kettu relay of this protocol')
  return info.features
}

/** How long what the main relay offers is taken as read. */
const FEATURES_MS = 10 * 60_000

/**
 * Whether the main relay offers a feature, read again at most every 10 minutes; while it cannot
 * be read, the last answer, none at first.
 */
export class RelayFeatures {
  private features: string[] = []
  private readAt = -Infinity
  private reading: Promise<void> | null = null

  constructor(
    private readonly read: () => Promise<string[]>,
    private readonly now: () => number = Date.now,
  ) {}

  async has(feature: string): Promise<boolean> {
    if (this.now() - this.readAt >= FEATURES_MS) {
      this.reading ??= this.read()
        .then((features) => {
          this.features = features
          this.readAt = this.now()
        })
        .catch(() => {})
        .finally(() => {
          this.reading = null
        })
      await this.reading
    }
    return this.features.includes(feature)
  }
}

export class RelayToken {
  private timer: ReturnType<typeof setTimeout> | null = null
  private reading: Promise<void> | null = null
  /** Goes up when none are handed on any more, so a read from before hands on nothing. */
  private epoch = 0
  private stopped = false
  /** The relay token sent last. */
  private relay: Expiring | null = null
  /** The credential last handed to the remote host for relay sign-ins. */
  private sentCredential: { token: string; kind: 'access' | 'relay' } | null = null
  /** Wall-clock timestamp (ms) when the next scheduled read is due, or null if none. */
  private renewAt: number | null = null
  /** Refused credential carried by the pending timer, if any. */
  private scheduledRefused: string | undefined = undefined
  /** Wall-clock timestamp (ms) of the last refresh triggered by a relay 4401 refusal. */
  private lastUnauthorizedAt = -Infinity
  /** Consecutive 4401 refusals without a clean renewal in between, for escalating cooldowns. */
  private unauthorizedStreak = 0
  /** Wall-clock timestamp (ms) before which `/api/v1/relay/token` must not be called due to 429. */
  private rateLimitedUntil = 0
  /** Consecutive 429 responses from the account service. */
  private rateLimitStreak = 0
  /** Refusal reported while a read was already in flight, re-checked once that read settles. */
  private pendingRefused: string | null = null

  constructor(private readonly options: RelayTokenOptions) {}

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** Cloud relay groups reported by the latest relay token, or null when unknown/signed out. */
  relayGroups(): RelayGroup[] | null {
    if (!this.relay) return null
    return parseAccountRelayGroups(this.relay.relayGroups) ?? relayTokenGroups(this.relay.token)
  }

  /** The sign-in or what uses the relay changed: reads tokens now, or hands on none. */
  update(): void {
    if (this.stopped) return
    if (!this.options.signedIn() || !this.options.needed()) {
      this.clear()
      this.epoch++
      this.reading = null
      this.relay = null
      this.pendingRefused = null
      this.lastUnauthorizedAt = -Infinity
      this.unauthorizedStreak = 0
      this.rateLimitedUntil = 0
      this.rateLimitStreak = 0
      this.send(null, null)
      return
    }
    if (!this.timer && !this.reading) void this.read()
  }

  /** Like `update`, resolving once the tokens were handed on, or none can be had now. */
  ready(): Promise<void> {
    this.update()
    return this.reading ?? Promise.resolve()
  }

  /**
   * The system woke from sleep or the wall clock jumped: monotonic timers do not advance during
   * suspend, so refresh now if renewal is due by the wall clock or re-arm for the remaining wait.
   */
  resume(): void {
    if (this.stopped || this.reading) return
    if (!this.options.signedIn() || !this.options.needed()) return
    const now = this.now()
    const refused = this.scheduledRefused
    if (this.renewAt === null || now >= this.renewAt) {
      void this.read(refused)
      return
    }
    this.schedule(Math.max(0, this.renewAt - now), refused)
  }

  /**
   * An official relay refused the active credential (4401): refresh immediately when the refused
   * credential is still current and outside the cooldown window, or wait out the cooldown so a
   * persistent refusal never spin-loops the account service.
   */
  unauthorized(refusedToken?: string): void {
    if (this.stopped || !this.options.signedIn() || !this.options.needed()) return
    const active = this.sentCredential
    if (refusedToken !== undefined && active !== null && refusedToken !== active.token) return
    const refused = refusedToken ?? active?.token
    if (this.reading) {
      this.pendingRefused = refused ?? null
      return
    }
    const now = this.now()
    if (now < this.rateLimitedUntil) {
      const wait = this.rateLimitedUntil - now
      if (this.renewAt === null || now + wait < this.renewAt) {
        this.schedule(wait, refused)
      }
      return
    }
    const elapsed = now - this.lastUnauthorizedAt
    if (elapsed >= MAX_BACKOFF_MS) {
      this.unauthorizedStreak = 0
    }
    const cooldown =
      this.unauthorizedStreak > 0
        ? Math.min(
            MAX_BACKOFF_MS,
            UNAUTHORIZED_COOLDOWN_MS * 2 ** Math.min(this.unauthorizedStreak - 1, 4),
          )
        : UNAUTHORIZED_COOLDOWN_MS
    if (elapsed >= 0 && elapsed < cooldown) {
      const wait = cooldown - elapsed
      if (this.renewAt === null || now + wait < this.renewAt) {
        this.schedule(wait, refused)
      }
      return
    }
    this.lastUnauthorizedAt = now
    void this.read(refused)
  }

  stop(): void {
    this.stopped = true
    this.clear()
  }

  private read(refused?: string): Promise<void> {
    this.clear()
    if (refused !== undefined) {
      this.lastUnauthorizedAt = this.now()
      this.unauthorizedStreak++
    }
    const refusedAccess =
      refused !== undefined &&
      this.sentCredential?.kind === 'access' &&
      this.sentCredential.token === refused
        ? refused
        : undefined
    const epoch = this.epoch
    this.reading = (async () => {
      const access = await this.options.current(refusedAccess).catch(() => null)
      let relay: Expiring | null = null
      let failed = false
      if (epoch !== this.epoch) return
      if (access && this.options.exchange) {
        const checkNow = this.now()
        const existingFresh =
          this.relay !== null &&
          this.relay.token !== refused &&
          this.relay.expiresAt - checkNow > RELAY_TOKEN_RENEW_MS
        if (existingFresh) {
          relay = this.relay
        } else if (checkNow < this.rateLimitedUntil) {
          failed = true
        } else {
          try {
            relay = await this.options.exchange(access.token)
            this.rateLimitStreak = 0
            this.rateLimitedUntil = 0
            if (refused === undefined) this.unauthorizedStreak = 0
          } catch (error) {
            failed = true
            const delayMs = rateLimitDelayMs(error, this.rateLimitStreak + 1)
            if (delayMs !== null) {
              this.rateLimitStreak++
              this.rateLimitedUntil = this.now() + delayMs
            }
            relay = null
          }
        }
      }
      if (epoch !== this.epoch) return
      this.reading = null
      if (this.stopped) return
      if (!this.options.signedIn() || !this.options.needed()) {
        this.relay = null
        this.pendingRefused = null
        this.send(null, null)
        return
      }
      const now = this.now()
      if (!access) {
        if (this.relay && (this.relay.token === refused || this.relay.expiresAt <= now)) {
          this.relay = null
        }
        this.pendingRefused = null
        // Service could not be reached: keep `sentCredential` and any non-expired relay token
        // so a later retry or 4401 once the network returns still recovers cleanly.
        return this.schedule(RETRY_MS, refused)
      }
      // Without a new relay token, keep the one sent before until it actually expires unless it
      // was just refused; else fall back to the access token, which the main relay alone takes.
      if (failed && this.relay && this.relay.token !== refused && this.relay.expiresAt > now) {
        relay = this.relay
      }
      this.relay = relay
      this.send(access.token, relay?.token ?? null)
      const renew = Math.min(
        access.expiresAt - now,
        relay ? relay.expiresAt - RELAY_TOKEN_RENEW_MS - now : Infinity,
      )
      const rateWait = this.rateLimitedUntil > now ? this.rateLimitedUntil - now : 0
      const baseRetryWait = rateWait > 0 ? rateWait : RETRY_MS
      const retryWait =
        failed && relay
          ? Math.min(baseRetryWait, Math.max(1, relay.expiresAt - now))
          : baseRetryWait
      this.schedule(failed ? retryWait : Math.max(MIN_WAIT_MS, renew))
      const pending = this.pendingRefused
      this.pendingRefused = null
      if (pending !== null && pending === this.sentCredential?.token) {
        this.unauthorized(pending)
      }
    })()
    return this.reading
  }

  private send(token: string | null, relay: string | null): void {
    this.sentCredential =
      token === null
        ? null
        : relay !== null
          ? { token: relay, kind: 'relay' }
          : { token, kind: 'access' }
    this.options.send(token, relay)
  }

  private schedule(ms: number, refused?: string): void {
    this.clear()
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, ms))
    this.renewAt = this.now() + delay
    this.scheduledRefused = refused
    this.timer = setTimeout(() => {
      this.timer = null
      this.renewAt = null
      const pending = this.scheduledRefused
      this.scheduledRefused = undefined
      void this.read(pending)
    }, delay)
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.renewAt = null
    this.scheduledRefused = undefined
  }
}
