// Resolves the active Bot webhook ingress route between Official Kettu Connectors
// (`https://connectors.kettu.sh`) and an enabled Self-Hosted Relay (`kettu-relay >= 0.2.0`
// advertising `features: ["webhooks"]`). Guarantees strict credential isolation:
// Kettu OAuth tokens only ever go to official connectors, and own-relay access keys only
// ever go to the configured own-relay origin.

import type { BotWebhookRoute } from '@shared/bots'
import { parseRelayInfo, relayInfoPath, WEBHOOKS_FEATURE } from '@shared/remote/relay'
import type { HostWebhookRouteInfo } from '@shared/settings'
import { readRelayInfo } from '../remote-host/relay-net'

export const DEFAULT_CONNECTORS_URL = 'https://connectors.kettu.sh'
export const OWN_RELAY_ON_DEMAND_PROBE_WAIT_MS = 3_000
const CAPABILITY_TTL_MS = 10 * 60_000

export function sameRelayFeatureList(
  a: readonly string[] | null,
  b: readonly string[] | null,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  return a.every((item, index) => item === b[index])
}

export function officialConnectorsUrl(env: NodeJS.ProcessEnv = process.env): string {
  return env.KETTU_CONNECTORS_URL?.trim().replace(/\/+$/, '') || DEFAULT_CONNECTORS_URL
}

interface CachedCapabilities {
  key: string
  features: string[] | null
  checkedAt: number
}

/** Caches `GET /v1` feature discovery for multiple self-hosted relays (keyed by origin + TLS pin). */
export class OwnRelayCapabilities {
  private readonly cached = new Map<string, CachedCapabilities>()
  private readonly inflight = new Map<string, Promise<string[] | null>>()

  constructor(
    private readonly fetchInfo: (url: string, pin?: string) => Promise<unknown> = readRelayInfo,
    private readonly now: () => number = () => Date.now(),
  ) {}

  private cacheKey(url: string, pin: string | null): string {
    return `${url.replace(/\/+$/, '')}|${pin ?? ''}`
  }

  /** Seeds capabilities from a freshly completed `checkOwnRelay` handshake. */
  seed(url: string, pin: string | null, features: readonly string[] | undefined): void {
    if (!features) return
    const key = this.cacheKey(url, pin)
    this.inflight.delete(key)
    this.cached.set(key, {
      key,
      features: [...features],
      checkedAt: this.now(),
    })
  }

  /** Synchronously returns cached features for `(url, pin)`, or null if uncached. */
  peek(url: string, pin: string | null): string[] | null {
    const key = this.cacheKey(url, pin)
    return this.cached.get(key)?.features ?? null
  }

  peekFresh(url: string, pin: string | null): string[] | null {
    const hit = this.cached.get(this.cacheKey(url, pin))
    return hit && this.now() - hit.checkedAt < CAPABILITY_TTL_MS ? hit.features : null
  }

  /** Clears cached capabilities (for one `(url, pin)` when given, or all cached entries). */
  clear(url?: string, pin?: string | null): void {
    if (url !== undefined) {
      const key = this.cacheKey(url, pin ?? null)
      this.cached.delete(key)
      this.inflight.delete(key)
      return
    }
    this.cached.clear()
    this.inflight.clear()
  }

  /** Ensures features for `(url, pin)` are fetched (reusing a 10-minute cache per relay). */
  async ensure(url: string, pin: string | null): Promise<string[] | null> {
    const hit = this.peekFresh(url, pin)
    if (hit) return hit
    const origin = url.replace(/\/+$/, '')
    const key = this.cacheKey(origin, pin)
    const existing = this.inflight.get(key)
    if (existing) {
      return existing
    }
    const { promise, resolve } = Promise.withResolvers<string[] | null>()
    this.inflight.set(key, promise)
    const probe = (async (): Promise<string[] | null> => {
      try {
        const raw = await this.fetchInfo(`${origin}${relayInfoPath()}`, pin ?? undefined)
        if (this.inflight.get(key) !== promise) return this.peekFresh(url, pin)
        const info = parseRelayInfo(raw)
        if (!info) {
          // Do not poison the positive TTL cache on transient non-200/invalid responses so
          // on-demand re-probes can recover once the relay is ready.
          return this.cached.get(key)?.features ?? null
        }
        const features = [...info.features]
        this.cached.set(key, { key, features, checkedAt: this.now() })
        return features
      } catch {
        if (this.inflight.get(key) !== promise) return this.peekFresh(url, pin)
        // Keep last known features if any; otherwise leave null so callers can retry later.
        return this.cached.get(key)?.features ?? null
      } finally {
        if (this.inflight.get(key) === promise) this.inflight.delete(key)
      }
    })()
    resolve(probe)
    return promise
  }

  /**
   * Ensures features for `(url, pin)` are probed on demand, waiting at most `waitMs` so callers
   * (such as opening Cloud & Sync settings) never hang on an unreachable relay. If the underlying
   * probe finishes after `waitMs`, `onSettled` still fires with `timedOut: true`.
   */
  async ensureWithin(
    url: string,
    pin: string | null,
    waitMs = OWN_RELAY_ON_DEMAND_PROBE_WAIT_MS,
    onSettled?: (features: string[] | null, timedOut: boolean) => void,
  ): Promise<string[] | null> {
    let timedOut = false
    const probe = this.ensure(url, pin).then((features) => {
      onSettled?.(features, timedOut)
      return features
    })
    let timer: ReturnType<typeof setTimeout> | null = null
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        resolve(null)
      }, waitMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([probe, timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}

export interface BotWebhookOwnRelayCandidate {
  id: string
  url: string
  pin: string | null
  enabled: boolean
  key: string | null
  features: readonly string[] | null
}

export interface ResolveBotWebhookRouteInput {
  officialUrl?: string
  cloudEnabled: boolean
  signedIn: boolean
  officialRelayEnabled: boolean
  officialAccessToken: string | null
  ownRelayEnabled: boolean
  ownRelay: { url: string; pin: string | null } | null
  ownRelayKey: string | null
  ownRelayFeatures: readonly string[] | null
  /** All configured self-hosted relays in host priority order, each with its own key & features. */
  ownRelays?: readonly BotWebhookOwnRelayCandidate[]
  /** Explicit self-hosted relay ID bound for Bot webhooks (`null` = auto first with `webhooks`). */
  webhookRelayId?: string | null
}

export interface ResolvedBotWebhookRoute {
  /** Non-secret routing summary sent to `agent-host` and shown in Bot settings UI. */
  info: HostWebhookRouteInfo
  /** Active credentialed route for `account_context`, or null when unavailable. */
  route: BotWebhookRoute | null
}

export function resolveBotWebhookRoute(
  input: ResolveBotWebhookRouteInput,
): ResolvedBotWebhookRoute {
  const officialOrigin = (input.officialUrl ?? officialConnectorsUrl()).replace(/\/+$/, '')
  const officialAvailable = input.cloudEnabled && input.signedIn
  const officialResult = (): ResolvedBotWebhookRoute => ({
    info: {
      mode: 'official',
      baseUrl: `${officialOrigin}/hooks/`,
      unavailable: null,
    },
    route: {
      kind: 'official',
      url: officialOrigin,
      token: input.officialAccessToken,
      pin: null,
    },
  })

  const activeCandidates: {
    id: string
    origin: string
    pin: string | null
    key: string
    features: readonly string[] | null
  }[] = []
  if (input.ownRelays !== undefined) {
    for (const entry of input.ownRelays) {
      const origin = entry.url.trim().replace(/\/+$/, '')
      if (!entry.enabled || origin.length === 0 || !entry.key) continue
      activeCandidates.push({
        id: entry.id,
        origin,
        pin: entry.pin ?? null,
        key: entry.key,
        features: entry.features,
      })
    }
  } else {
    const ownOrigin = input.ownRelay?.url.trim().replace(/\/+$/, '') ?? ''
    if (input.ownRelayEnabled && ownOrigin.length > 0 && input.ownRelayKey) {
      activeCandidates.push({
        id: 'default',
        origin: ownOrigin,
        pin: input.ownRelay?.pin ?? null,
        key: input.ownRelayKey,
        features: input.ownRelayFeatures,
      })
    }
  }

  const scopedCandidates = input.webhookRelayId
    ? activeCandidates.filter((entry) => entry.id === input.webhookRelayId)
    : activeCandidates

  if (scopedCandidates.length > 0) {
    const supported = scopedCandidates.find((entry) => entry.features?.includes(WEBHOOKS_FEATURE))
    if (supported) {
      return {
        info: {
          mode: 'own-relay',
          baseUrl: `${supported.origin}/hooks/`,
          unavailable: null,
        },
        route: {
          kind: 'own-relay',
          url: supported.origin,
          token: supported.key,
          pin: supported.pin,
        },
      }
    }
    const allProbedUnsupported = scopedCandidates.every(
      (entry) => entry.features !== null && !entry.features.includes(WEBHOOKS_FEATURE),
    )
    if (allProbedUnsupported) {
      if (officialAvailable && input.officialRelayEnabled) {
        return officialResult()
      }
      return {
        info: {
          mode: 'none',
          baseUrl: null,
          unavailable: 'own_relay_upgrade_required',
        },
        route: null,
      }
    }
    // Capabilities not probed yet: fall back to official connectors if available & enabled.
    if (officialAvailable && input.officialRelayEnabled) {
      return officialResult()
    }
    return {
      info: {
        mode: 'none',
        baseUrl: null,
        unavailable: null,
      },
      route: null,
    }
  }

  if (officialAvailable) {
    return officialResult()
  }

  return {
    info: {
      mode: 'none',
      baseUrl: null,
      unavailable: null,
    },
    route: null,
  }
}
