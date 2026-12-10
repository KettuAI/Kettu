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

/** Caches `GET /v1` feature discovery for the configured self-hosted relay (with optional TLS pin). */
export class OwnRelayCapabilities {
  private cached: CachedCapabilities | null = null
  private inflight: { key: string; promise: Promise<string[] | null> } | null = null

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
    this.cached = {
      key: this.cacheKey(url, pin),
      features: [...features],
      checkedAt: this.now(),
    }
  }

  /** Synchronously returns cached features for `(url, pin)`, or null if uncached/different relay. */
  peek(url: string, pin: string | null): string[] | null {
    const key = this.cacheKey(url, pin)
    if (!this.cached || this.cached.key !== key) return null
    return this.cached.features
  }

  /** Clears cached capabilities (e.g. when the own relay is changed or removed). */
  clear(): void {
    this.cached = null
    this.inflight = null
  }

  /** Ensures features for `(url, pin)` are fetched (reusing a 10-minute cache). */
  async ensure(url: string, pin: string | null): Promise<string[] | null> {
    const origin = url.replace(/\/+$/, '')
    const key = this.cacheKey(origin, pin)
    if (
      this.cached &&
      this.cached.key === key &&
      this.now() - this.cached.checkedAt < CAPABILITY_TTL_MS
    ) {
      return this.cached.features
    }
    if (this.inflight && this.inflight.key === key) {
      return this.inflight.promise
    }
    const promise = (async (): Promise<string[] | null> => {
      try {
        const raw = await this.fetchInfo(`${origin}${relayInfoPath()}`, pin ?? undefined)
        const info = parseRelayInfo(raw)
        if (!info) {
          // Do not poison the positive TTL cache on transient non-200/invalid responses so
          // on-demand re-probes can recover once the relay is ready.
          return this.cached?.key === key ? this.cached.features : null
        }
        const features = [...info.features]
        this.cached = { key, features, checkedAt: this.now() }
        return features
      } catch {
        // Keep last known features if any; otherwise leave null so callers can retry later.
        return this.cached?.key === key ? this.cached.features : null
      } finally {
        if (this.inflight?.key === key) this.inflight = null
      }
    })()
    this.inflight = { key, promise }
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
  const ownOrigin = input.ownRelay?.url.trim().replace(/\/+$/, '') ?? ''
  const ownActive = input.ownRelayEnabled && ownOrigin.length > 0 && Boolean(input.ownRelayKey)

  if (ownActive && input.ownRelay) {
    const supportsWebhooks = input.ownRelayFeatures?.includes(WEBHOOKS_FEATURE)
    if (supportsWebhooks === true) {
      return {
        info: {
          mode: 'own-relay',
          baseUrl: `${ownOrigin}/hooks/`,
          unavailable: null,
        },
        route: {
          kind: 'own-relay',
          url: ownOrigin,
          token: input.ownRelayKey,
          pin: input.ownRelay.pin ?? null,
        },
      }
    }
    if (supportsWebhooks === false) {
      if (officialAvailable && input.officialRelayEnabled) {
        return {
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
        }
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
    // Capabilities not probed yet: prefer official if available & enabled; otherwise wait or use own-relay once probed.
    if (officialAvailable && input.officialRelayEnabled) {
      return {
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
      }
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
    return {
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
    }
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
