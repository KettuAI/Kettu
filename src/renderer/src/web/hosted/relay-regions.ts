// The hosted web client's relay regions. The relays get a relay token once the main relay takes
// them, else the access token, which then goes to the main relay alone. The main relay's signed
// list gives the regions, of which a browser uses only those under the main relay's domain, since
// it cannot check a certificate by a pin. This browser's leg to each is timed while the page is in
// front, each host's regions are ranked by the whole path, and the day is counted for the round
// trip report, sent once it is over.

import { AccountApi, AccountServiceError } from '@shared/account-api'
import type {
  ClientRelayNodes,
  ClientRelayOfficialNode,
  ClientRelayOwnNode,
} from '@shared/remote/hosts'
import type { P2pFailureReason } from '@shared/remote/p2p'
import { effectiveRtt, failurePenalty } from '@shared/remote/paths'
import {
  MAX_REGIONS,
  RELAY_TOKENS_FEATURE,
  REGIONS_FEATURE,
  REPORTS_FEATURE,
  hostOwnRelays,
  parseAccountRelayGroups,
  parseRelayInfo,
  relayInfoPath,
  relayTokenGroups,
  reportsPath,
  trustedRelay,
  type HostRelay,
  type RelayGroup,
  type RelayPolicy,
  type RelayRegion,
} from '@shared/remote/relay'
import type { RelayAttempt, RelayEndpoint } from '@shared/remote/relay-device'
import {
  REGIONS_CHANNEL_FEATURE,
  parseRelayOwn,
  parseRelayPreference,
  parseRelayRegions,
  regionGroupOf,
  serializeRelayPreference,
  sortOfficialRelayNodes,
  type ListedRegion,
  type RelayOwnEntry,
  type RelayPreferMessage,
  type RelayPreference,
  type RelayRegionsMessage,
} from '@shared/remote/relay-regions'
import { RelayStats, parseRelayStats } from '@shared/remote/relay-report'
import { DeviceRegions, RegionSource, RegionTimes } from '@shared/remote/region-source'
import type { HostLink } from '@shared/remote/link'
import { HOSTED_STORE, run } from '../storage'
import type { HostedAccount } from './account'
import type { DialRegions } from './hosts'

/** A relay token is renewed once less than this is left of it. */
const RENEW_MS = 10 * 60_000
/** Minimum pause after a non-429 relay-token fetch failure before retrying. */
const EXCHANGE_RETRY_MS = 15_000
/** Maximum backoff after repeated 429 responses on `/api/v1/relay/token`. */
const EXCHANGE_MAX_BACKOFF_MS = 15 * 60_000
/** How long what the main relay offers is taken as read. */
const FEATURES_MS = 10 * 60_000
/** How often the regions are timed again when due and a report is looked for. */
const TICK_MS = 60 * 60_000
const TIMEOUT_MS = 15_000
const STATS = 'relay-stats'
/** Maximum cold-start community domain regions included when ranked host regions are empty. */
const COLD_START_COMMUNITY_REGIONS = 3
/** localStorage key persisting the hosted web client's preferred relay node. */
export const RELAY_PREFERENCE_STORAGE_KEY = 'kettu.relayPreference'

interface HostedOwnRelayState {
  id?: string
  name?: string
  url: string
  hostRtt: number | null
}

const visible = (): boolean =>
  typeof document === 'undefined' || document.visibilityState === 'visible'

function defaultStorage(): Pick<Storage, 'getItem' | 'setItem'> | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

function loadStoredPreference(storage: Pick<Storage, 'getItem'> | null): RelayPreference {
  try {
    return parseRelayPreference(storage?.getItem(RELAY_PREFERENCE_STORAGE_KEY))
  } catch {
    return { kind: 'automatic' }
  }
}

function saveStoredPreference(
  storage: Pick<Storage, 'setItem'> | null,
  pref: RelayPreference,
): void {
  try {
    storage?.setItem(RELAY_PREFERENCE_STORAGE_KEY, serializeRelayPreference(pref))
  } catch {
    // Private browsing or a full storage quota: the preference still applies for this session.
  }
}

export class HostedRelay {
  readonly source: RegionSource
  readonly times: RegionTimes
  readonly devices: DeviceRegions
  private stats: RelayStats | null = null
  private features: string[] | null = null
  private featuresAt = -Infinity
  private relay: { token: string; expiresAt: number; relayGroups?: RelayGroup[] } | null = null
  private relayAccountId: string | null | undefined = undefined
  private relayOnly = false
  private exchanging: Promise<void> | null = null
  private exchangeRetryAt = 0
  private exchangeRateLimitStreak = 0
  private readonly api: AccountApi
  private readonly links = new Map<string, HostLink>()
  private readonly ownRelays = new Map<string, HostedOwnRelayState[]>()
  private readonly hostPolicies = new Map<string, RelayPolicy>()
  private readonly hostGroups = new Map<string, RelayGroup[]>()
  private readonly listeners = new Set<() => void>()
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'> | null
  private sentPrefer = ''

  constructor(
    private readonly account: HostedAccount,
    private readonly main: string,
    accountUrl: string,
    keys: Readonly<Record<string, string>>,
    storage: Pick<Storage, 'getItem' | 'setItem'> | null = defaultStorage(),
  ) {
    this.storage = storage
    this.api = new AccountApi(accountUrl, (url, init) => fetch(url, init))
    this.source = new RegionSource({
      main,
      keys,
      // The browser revalidates with the ETag itself, which a header of the page's own would
      // turn into a preflight.
      fetchList: async (url) => {
        const response = await fetch(url, {
          cache: 'no-cache',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        })
        return {
          status: response.status,
          etag: response.headers.get('etag'),
          body: await response.json().catch(() => null),
        }
      },
      changed: () => {
        void this.times.measure(this.measurableOfficialRegions(), true)
        this.timesChanged()
        this.notify()
      },
      log: (level, message) => console[level](message),
    })
    this.times = new RegionTimes({
      ping: async (_region, url) => {
        const response = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
        if (!response.ok) throw new Error(`it answered ${response.status}`)
      },
      active: visible,
      measured: (region, rtt) => {
        if (!this.isOfficialRegion(region)) return
        if (rtt !== null) this.stats?.sample(region.id, rtt)
      },
      changed: () => {
        this.timesChanged()
        this.notify()
      },
    })
    this.devices = new DeviceRegions({
      source: this.source,
      times: this.times,
      pinned: false,
      preference: loadStoredPreference(this.storage),
    })
  }

  /** Reads what the main relay offers and its list, and keeps timing and counting the day. */
  async start(): Promise<void> {
    const kept = await run('readonly', (store) => store.get(STATS), HOSTED_STORE).catch(() => null)
    this.stats = new RelayStats({
      state: parseRelayStats(kept),
      save: (state) => void run('readwrite', (store) => store.put(state, STATS), HOSTED_STORE),
    })
    await this.readFeatures()
    if (this.features?.includes(REGIONS_FEATURE)) this.source.start()
    setInterval(() => {
      void this.readFeatures()
      void this.times.measure(this.measurableTargets())
      void this.report()
    }, TICK_MS)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (visible()) void this.times.measure(this.measurableTargets())
      })
    }
    setTimeout(() => void this.report(), 60_000)
  }

  /** Current client-side relay preference. */
  preference(): RelayPreference {
    return this.devices.getPreference()
  }

  /** Updates and persists the relay preference, pushing `relay.prefer` immediately. */
  setPreference(next: RelayPreference | string): void {
    const parsed = typeof next === 'string' ? parseRelayPreference(next) : next
    saveStoredPreference(this.storage, parsed)
    const changed = this.devices.setPreference(parsed)
    if (!changed) return
    const prefer = this.preferMessage()
    this.sentPrefer = prefer ? `${prefer.regions.join()} ${prefer.list.payload}` : ''
    for (const link of this.links.values()) this.sendPreference(link)
    this.notify()
  }

  /** Re-probes latency across all usable official regions and known non-pinned own relays. */
  async refreshSpeeds(): Promise<void> {
    if (this.features === null) await this.readFeatures()
    if (this.features?.includes(REGIONS_FEATURE) || this.source.list !== null) {
      this.source.start()
      await this.source.refresh()
    }
    const targets = this.measurableTargets()
    const toProbe = targets.length > 0 ? targets : [{ id: 'main', url: this.main }]
    await this.times.measure(toProbe, true)
    this.notify()
  }

  /** Subscribes to preference, own-relay, list, or RTT updates. */
  onChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Client-side relay selection snapshot for Settings › Hosts in hosted web sessions. */
  snapshot(currentRelayUrl?: string | null): ClientRelayNodes {
    const official: ClientRelayOfficialNode[] = []
    const list = this.source.list
    const listedMain = list?.regions.find((region) => region.url === this.main)
    official.push({
      id: listedMain?.id ?? 'main',
      url: this.main,
      ...(listedMain?.name !== undefined ? { name: listedMain.name } : {}),
      ...(listedMain?.names ? { names: listedMain.names } : {}),
      ...(listedMain?.group ? { group: listedMain.group } : {}),
      rtt: this.times.rtt({ url: this.main }),
      inUse: currentRelayUrl === this.main,
    })
    for (const region of list?.regions ?? []) {
      if (region.state !== 'active' || region.pin || region.url === this.main) continue
      if (official.some((item) => item.url === region.url || item.id === region.id)) continue
      official.push({
        id: region.id,
        url: region.url,
        name: region.name,
        ...(region.names ? { names: region.names } : {}),
        ...(region.group ? { group: region.group } : {}),
        rtt: this.times.rtt(region),
        inUse: currentRelayUrl === region.url,
      })
    }
    const own: ClientRelayOwnNode[] = []
    const seenOwn = new Set<string>()
    for (const entries of this.ownRelays.values()) {
      for (const entry of entries) {
        if (seenOwn.has(entry.url)) continue
        seenOwn.add(entry.url)
        own.push({
          ...(entry.id ? { id: entry.id } : {}),
          ...(entry.name ? { name: entry.name } : {}),
          origin: entry.url,
          rtt: this.times.rtt({ url: entry.url }),
          inUse: currentRelayUrl === entry.url,
        })
      }
    }
    return {
      preference: serializeRelayPreference(this.preference()),
      official: sortOfficialRelayNodes(official),
      own,
    }
  }

  /**
   * Key of the manually selected `LinkRoute` (`relay <url>`) for `hostId`, or null in automatic
   * mode or when the preferred node is not offered for this host.
   */
  preferredRouteKey(hostId: string, named: string[]): string | null {
    const pref = this.preference()
    if (pref.kind === 'automatic') return null
    if (pref.kind === 'own') {
      const owns = this.ownRelays.get(hostId) ?? []
      const matched = owns.find((entry) => entry.url === pref.origin)
      return matched ? `relay ${matched.url}` : null
    }
    const targetUrl = this.officialUrlForId(pref.id, hostId)
    if (!targetUrl) return null
    const all = this.endpoints(hostId, named)
    return all.some((endpoint) => endpoint.url === targetUrl && endpoint.token !== null)
      ? `relay ${targetUrl}`
      : null
  }

  /** What the relays get: the relay token once the main relay takes them, else the access token. */
  async token(): Promise<string | null> {
    const access = await this.account.accessToken()
    if (!access) {
      this.relay = null
      this.relayAccountId = undefined
      this.relayOnly = false
      this.exchangeRetryAt = 0
      this.exchangeRateLimitStreak = 0
      return null
    }
    const accountId = this.account.accountId
    if (this.relay && this.relayAccountId !== accountId) {
      this.relay = null
      this.relayAccountId = undefined
      this.exchangeRetryAt = 0
      this.exchangeRateLimitStreak = 0
    }
    await this.readFeatures()
    if (!this.features?.includes(RELAY_TOKENS_FEATURE)) {
      this.relayOnly = false
      return access
    }
    const now = Date.now()
    if (!this.relay || this.relay.expiresAt - now < RENEW_MS) {
      if (this.exchanging) {
        await this.exchanging
      } else if (now >= this.exchangeRetryAt) {
        const pending = (async () => {
          try {
            const fetched = await this.api.relayToken(access)
            if (this.account.accountId !== accountId) {
              this.relay = null
              this.relayAccountId = undefined
              this.relayOnly = false
              return
            }
            this.relay = fetched
            this.relayAccountId = accountId
            this.exchangeRetryAt = 0
            this.exchangeRateLimitStreak = 0
            const groups =
              parseAccountRelayGroups(fetched.relayGroups) ?? relayTokenGroups(fetched.token)
            if (groups) {
              await this.account.updateRelayGroups?.(groups).catch(() => undefined)
            }
          } catch (error) {
            const failNow = Date.now()
            if (
              error instanceof AccountServiceError &&
              (error.status === 429 || error.code === 'rate_limited' || error.retryAfter !== null)
            ) {
              this.exchangeRateLimitStreak++
              const backoff = Math.min(
                EXCHANGE_MAX_BACKOFF_MS,
                60_000 * 2 ** Math.min(this.exchangeRateLimitStreak - 1, 4),
              )
              const retryAfterMs =
                error.retryAfter !== null ? Math.ceil(error.retryAfter * 1000) : 0
              this.exchangeRetryAt = failNow + Math.max(backoff, retryAfterMs)
            } else {
              this.exchangeRetryAt = failNow + EXCHANGE_RETRY_MS
            }
            // The one held while it lasts; else the access token, for the main relay alone.
            if (this.relay && this.relay.expiresAt - failNow < 30_000) this.relay = null
          }
        })().finally(() => {
          if (this.exchanging === pending) this.exchanging = null
        })
        this.exchanging = pending
        await pending
      } else if (this.relay && this.relay.expiresAt - now < 30_000) {
        this.relay = null
      }
    }
    if (this.account.accountId !== accountId) {
      this.relayOnly = false
      return null
    }
    this.relayOnly = this.relay !== null
    return this.relay?.token ?? access
  }

  /**
   * The relays the token last given may go to: any with a relay token, or while the main relay
   * takes none; the main relay alone with the access token once it does, or before it said.
   */
  allowed(urls: string[]): string[] {
    if (this.relayOnly) return urls
    if (this.features !== null && !this.features.includes(RELAY_TOKENS_FEATURE)) return urls
    return urls.filter((url) => url === this.main)
  }

  /** Cloud relay groups the current relay token is entitled to, or null when unavailable/unknown. */
  entitledGroups(): RelayGroup[] | null {
    if (!this.relayOnly || !this.relay) return null
    const status = this.account.status?.()
    return (
      parseAccountRelayGroups(this.relay.relayGroups) ??
      relayTokenGroups(this.relay.token) ??
      (status?.state === 'signed-in' ? parseAccountRelayGroups(status.relayGroups) : undefined) ??
      null
    )
  }

  /**
   * Returns the verified signed region list, triggering and awaiting an initial load when the
   * main relay advertises `regions` and the list has not loaded yet.
   */
  async ensureRegions(signal?: AbortSignal): Promise<readonly ListedRegion[] | null> {
    if (signal?.aborted) return null
    const current = (): readonly ListedRegion[] | null => this.source.list?.regions ?? null
    const existing = current()
    if (existing) return existing
    if (this.features === null) await this.readFeatures()
    if (signal?.aborted) return null
    if (!this.features?.includes(REGIONS_FEATURE)) return current()
    this.source.start()
    const refresh = this.source.refresh()
    if (!signal) {
      await refresh
    } else {
      await new Promise<void>((resolve) => {
        if (signal.aborted) return resolve()
        const onAbort = (): void => resolve()
        signal.addEventListener('abort', onAbort, { once: true })
        void refresh.finally(() => {
          signal.removeEventListener('abort', onAbort)
          resolve()
        })
      })
    }
    if (signal?.aborted) return null
    return current()
  }

  /**
   * Returns a `DialRegions` view scoped to a v5 pairing payload's cloud `groups` / `policy`
   * without mutating attached host state before pairing finishes.
   */
  pairingRegions(relay: Pick<HostRelay, 'groups' | 'policy'>): DialRegions {
    if (relay.groups === undefined && relay.policy === undefined) return this
    const overrides = {
      ...(relay.groups !== undefined ? { groups: relay.groups } : {}),
      ...(relay.policy !== undefined ? { policy: relay.policy } : {}),
    }
    return {
      endpoints: (hostId, named) => this.endpoints(hostId, named, overrides),
      dialed: (url, outcome) => this.dialed(url, outcome),
      drained: (url, leave) => this.drained(url, leave),
    }
  }

  /** A host's regions to try, honoring manual preference, host priority policy, and stability score. */
  endpoints(
    hostId: string,
    named: string[],
    overrides?: { groups?: readonly RelayGroup[]; policy?: RelayPolicy },
  ): RelayEndpoint[] {
    const attachedGroups = this.hostGroups.get(hostId)
    let activeGroups: readonly RelayGroup[] | undefined =
      attachedGroups !== undefined && overrides?.groups !== undefined
        ? attachedGroups.filter((group) => overrides.groups!.includes(group))
        : (overrides?.groups ?? attachedGroups)
    const entitled = this.entitledGroups()
    if (entitled !== null) {
      activeGroups =
        activeGroups === undefined
          ? entitled
          : activeGroups.filter((group) => entitled.includes(group))
    }
    const cloudPermitted = activeGroups === undefined || activeGroups.length > 0
    const groupPermitted = (
      url: string,
      id?: string,
      group?: RelayGroup,
      allowUnknownNamed = false,
    ): boolean => {
      if (!activeGroups) return true
      if (activeGroups.length === 0) return false
      if (url === this.main || id === 'main') return activeGroups.includes('community')
      const listed = group === undefined ? this.source.regionByUrl(url) : null
      if (
        allowUnknownNamed &&
        group === undefined &&
        id === undefined &&
        listed === null &&
        trustedRelay(url, this.main)
      ) {
        return activeGroups.length > 0
      }
      const resolvedGroup =
        group !== undefined || id !== undefined
          ? regionGroupOf({ id: id ?? listed?.id ?? '', group: group ?? listed?.group })
          : listed
            ? regionGroupOf(listed)
            : 'community'
      return activeGroups.includes(resolvedGroup === 'official' ? 'official' : 'community')
    }
    const ranked =
      this.relayOnly && cloudPermitted
        ? (this.devices.ranked(hostId) ?? []).filter((region) =>
            groupPermitted(region.url, region.id, region.group),
          )
        : []
    const official: {
      endpoint: RelayEndpoint
      slot: RelayGroup
      tier: number
      score: number | null
      unknownPenalty: number
      order: number
    }[] = ranked.map(({ url, id, group, rtt, penaltyMs }, order) => {
      const penalty = penaltyMs ?? this.devices.regionPenalty(url)
      const failPenalty = failurePenalty(this.devices.recentFailureCount(url))
      const slotGroup: RelayGroup =
        regionGroupOf({ id, group }) === 'official' ? 'official' : 'community'
      return {
        endpoint: { url } as RelayEndpoint,
        slot: slotGroup,
        tier: this.devices.isDrained(url) ? 2 : this.devices.isCoolingDown(url) ? 1 : 0,
        score: rtt !== null ? effectiveRtt(rtt) + penalty + failPenalty : null,
        unknownPenalty: penalty + failPenalty,
        order,
      }
    })
    if (this.relayOnly && ranked.length === 0 && cloudPermitted && this.source.list) {
      let officialCount = 0
      let communityCount = 0
      const candidates = this.source.list.regions
        .filter(
          (region) =>
            region.state === 'active' &&
            !region.pin &&
            region.url !== this.main &&
            trustedRelay(region.url, this.main) &&
            groupPermitted(region.url, region.id, region.group),
        )
        .map((region, idx) => {
          const rtt = this.times.rtt(region)
          const failPenalty = failurePenalty(this.devices.recentFailureCount(region.url))
          const slotGroup: RelayGroup =
            regionGroupOf(region) === 'official' ? 'official' : 'community'
          return {
            region,
            slot: slotGroup,
            tier: this.devices.isDrained(region.url)
              ? 2
              : this.devices.isCoolingDown(region.url)
                ? 1
                : 0,
            score: rtt !== null ? effectiveRtt(rtt) + region.penaltyMs + failPenalty : null,
            unknownPenalty: region.penaltyMs + failPenalty,
            order: idx,
          }
        })
      candidates.sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier
        if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
        if (a.score === null && b.score !== null) return 1
        if (a.score !== null && b.score === null) return -1
        if (a.unknownPenalty !== b.unknownPenalty) return a.unknownPenalty - b.unknownPenalty
        return a.order - b.order
      })
      for (const candidate of candidates) {
        if (official.some((entry) => entry.endpoint.url === candidate.region.url)) continue
        if (candidate.slot === 'official') {
          if (officialCount >= MAX_REGIONS) continue
          officialCount++
        } else {
          if (communityCount >= COLD_START_COMMUNITY_REGIONS) continue
          communityCount++
        }
        official.push({
          endpoint: { url: candidate.region.url },
          slot: candidate.slot,
          tier: candidate.tier,
          score: candidate.score,
          unknownPenalty: candidate.unknownPenalty,
          order: official.length,
        })
      }
    }
    if (cloudPermitted) {
      for (const url of this.allowed(named)) {
        if (!groupPermitted(url, undefined, undefined, true)) continue
        if (official.some((entry) => entry.endpoint.url === url)) continue
        const penalty = this.devices.regionPenalty(url)
        const failPenalty = failurePenalty(this.devices.recentFailureCount(url))
        const listed = this.source.regionByUrl(url)
        const rtt = url !== this.main ? this.times.rtt({ url }) : null
        const slotGroup: RelayGroup =
          listed && regionGroupOf(listed) === 'official' ? 'official' : 'community'
        official.push({
          endpoint: { url },
          slot: slotGroup,
          tier: this.devices.isDrained(url) ? 2 : this.devices.isCoolingDown(url) ? 1 : 0,
          score: rtt !== null ? effectiveRtt(rtt) + penalty + failPenalty : null,
          unknownPenalty: penalty + failPenalty,
          order: official.length,
        })
      }
    }
    const compare = (
      a: { tier: number; score: number | null; unknownPenalty: number; order: number },
      b: { tier: number; score: number | null; unknownPenalty: number; order: number },
    ): number => {
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
      if (a.score === null && b.score !== null) return 1
      if (a.score !== null && b.score === null) return -1
      if (a.unknownPenalty !== b.unknownPenalty) return a.unknownPenalty - b.unknownPenalty
      return a.order - b.order
    }
    official.sort(compare)

    const owns = this.ownRelays.get(hostId) ?? []
    // Browser own-relay endpoints strictly carry `token: null` so Kettu tokens are never leaked.
    const ownEntries = owns.map((own, idx) => {
      const deviceOwnRtt = this.times.rtt({ url: own.url })
      const ownTotalRtt =
        deviceOwnRtt !== null && own.hostRtt !== null ? deviceOwnRtt + own.hostRtt : null
      return {
        endpoint: { url: own.url, token: null } as RelayEndpoint,
        slot: `own:${own.url}`,
        tier: 0,
        score: ownTotalRtt !== null ? effectiveRtt(ownTotalRtt) : null,
        unknownPenalty: 0,
        order: official.length + idx,
      }
    })

    const pref = this.preference()
    if (pref.kind === 'own') {
      const preferredOwn = ownEntries.find((entry) => entry.endpoint.url === pref.origin)
      if (preferredOwn) {
        const restOwns = ownEntries
          .filter((entry) => entry.endpoint.url !== pref.origin)
          .map((entry) => entry.endpoint)
        return [preferredOwn.endpoint, ...official.map((entry) => entry.endpoint), ...restOwns]
      }
    }
    if (pref.kind === 'official') {
      const targetUrl = this.officialUrlForId(pref.id, hostId)
      const orderedOfficial = official.map((entry) => entry.endpoint)
      if (targetUrl) {
        const index = official.findIndex(
          (entry) => entry.endpoint.url === targetUrl && entry.tier === 0,
        )
        if (index > 0) {
          const chosen = orderedOfficial[index]!
          orderedOfficial.splice(index, 1)
          orderedOfficial.unshift(chosen)
        }
      }
      return [...orderedOfficial, ...ownEntries.map((entry) => entry.endpoint)]
    }

    const policy = this.hostPolicies.get(hostId) ?? overrides?.policy
    if (policy?.mode === 'priority' && policy.order.length > 0) {
      const slotRank = new Map(policy.order.map((slot, idx) => [slot, idx]))
      const fallbackRank = policy.order.length
      const combined = [...official, ...ownEntries].map((entry) => ({
        ...entry,
        policyRank: slotRank.get(entry.slot) ?? fallbackRank,
      }))
      combined.sort((a, b) => {
        if (a.policyRank !== b.policyRank) return a.policyRank - b.policyRank
        return compare(a, b)
      })
      return combined.map((entry) => entry.endpoint)
    }

    if (ownEntries.length === 0) return official.map((entry) => entry.endpoint)
    const combined = [...official, ...ownEntries].sort(compare)
    return combined.map((entry) => entry.endpoint)
  }

  /** Server-reported load penalty in ms for an official region URL, or 0. */
  regionPenalty(url: string): number {
    return this.isOfficialUrl(url) ? this.devices.regionPenalty(url) : 0
  }

  /** Records a connection drop or dial failure on an official relay and updates preferences if needed. */
  failed(url: string): void {
    if (!this.isOfficialUrl(url)) return
    this.devices.recordFailure(url)
    this.timesChanged()
  }

  /** The link to a host: hears its regions and own relays, and tells it this browser's preference. */
  attach(link: HostLink, host: HostRelay): void {
    this.links.set(host.id, link)
    if (host.policy) this.hostPolicies.set(host.id, host.policy)
    if (host.groups) this.hostGroups.set(host.id, [...host.groups])
    const initialOwns: HostedOwnRelayState[] = hostOwnRelays(host, this.main)
      .filter((entry) => !entry.pin && !trustedRelay(entry.url, this.main))
      .map((entry) => ({
        ...(entry.id ? { id: entry.id } : {}),
        ...(entry.name ? { name: entry.name } : {}),
        url: entry.url,
        hostRtt: null,
      }))
    if (initialOwns.length > 0) {
      this.ownRelays.set(host.id, initialOwns)
      void this.times.measure(initialOwns.map((entry) => ({ id: 'own', url: entry.url })))
      this.notify()
    }
    // The link hands on what followed the welcome before it says it is connected; the host sends
    // its regions right after the welcome, so they wait for it.
    let early: RelayRegionsMessage | null = null
    link.onMessage((message) => {
      if (message.type === 'relay.own') {
        const parsed = parseRelayOwn(message, this.main)
        if (!parsed) return
        this.applyOwnRelays(
          host.id,
          parsed.owns ?? (parsed.own ? [parsed.own] : []),
          parsed.groups,
          parsed.policy,
        )
        return
      }
      if (message.type !== 'relay.regions') return
      const parsed = parseRelayRegions(message)
      if (!parsed) return
      if (link.state.kind !== 'connected') early = parsed
      else if (this.offered(link)) this.regionsOf(host.id, parsed)
    })
    link.onState((state) => {
      if (state.kind !== 'connected') return
      if (early && this.offered(link)) this.regionsOf(host.id, early)
      early = null
      this.sendPreference(link)
    })
  }

  private applyOwnRelays(
    hostId: string,
    owns: readonly RelayOwnEntry[],
    groups?: readonly RelayGroup[],
    policy?: RelayPolicy,
  ): void {
    let changed = false
    if (groups !== undefined) {
      const prev = this.hostGroups.get(hostId)
      if (JSON.stringify(prev) !== JSON.stringify(groups)) {
        this.hostGroups.set(hostId, [...groups])
        changed = true
      }
    }
    if (policy !== undefined) {
      const prev = this.hostPolicies.get(hostId)
      if (JSON.stringify(prev) !== JSON.stringify(policy)) {
        this.hostPolicies.set(hostId, policy)
        changed = true
      }
    }
    // Browsers cannot verify self-signed certificate pins; ignore IP-only pinned own relays.
    const usable: HostedOwnRelayState[] = owns
      .filter((entry) => entry.pin === undefined && !trustedRelay(entry.url, this.main))
      .map((entry) => ({
        ...(entry.id ? { id: entry.id } : {}),
        ...(entry.name ? { name: entry.name } : {}),
        url: entry.url,
        hostRtt: entry.rtt,
      }))
    const previous = this.ownRelays.get(hostId) ?? []
    if (usable.length === 0) {
      if (this.ownRelays.delete(hostId)) changed = true
    } else {
      if (JSON.stringify(previous) !== JSON.stringify(usable)) {
        this.ownRelays.set(hostId, usable)
        changed = true
      }
      void this.times.measure(usable.map((entry) => ({ id: 'own', url: entry.url })))
    }
    if (changed) this.notify()
  }

  private regionsOf(hostId: string, message: RelayRegionsMessage): void {
    void this.devices.received(hostId, message).then((resolved) => {
      void this.times.measure(resolved)
      this.notify()
    })
  }

  /** The STUN servers of the verified list, as `host:port`. */
  stun(): string[] {
    return this.source.list?.stun ?? []
  }

  /** A peer to peer attempt ended, for the day's report. */
  punched(opened: boolean, reason?: P2pFailureReason): void {
    this.stats?.punched(opened, reason)
  }

  dialed(url: string, outcome: RelayAttempt): void {
    if (outcome === 'answered' || !this.isOfficialUrl(url)) return
    const id = this.idOf(url)
    if (id) this.stats?.connected(id, outcome === 'joined')
    if (outcome === 'unreachable') {
      this.failed(url)
      this.source.failed()
    }
  }

  /** A region that drains is tried last for a while, and left by connecting again. */
  drained(url: string, leave: () => void): void {
    if (this.isOfficialUrl(url)) {
      this.devices.drain(url)
      this.source.failed()
    }
    leave()
  }

  private measurableOfficialRegions(): RelayRegion[] {
    const listed = this.devices.ownRegions()
    if (listed.some((region) => region.url === this.main)) return listed
    return [{ id: 'main', url: this.main }, ...listed]
  }

  private measurableTargets(): RelayRegion[] {
    const targets: RelayRegion[] = [...this.measurableOfficialRegions()]
    const seen = new Set(targets.map((region) => region.url))
    for (const entries of this.ownRelays.values()) {
      for (const own of entries) {
        if (seen.has(own.url)) continue
        seen.add(own.url)
        targets.push({ id: 'own', url: own.url })
      }
    }
    return targets
  }

  private isOfficialRegion(region: RelayRegion): boolean {
    return region.id !== 'own' && this.isOfficialUrl(region.url)
  }

  private isOfficialUrl(url: string): boolean {
    return url === this.main || trustedRelay(url, this.main)
  }

  private officialUrlForId(id: string, hostId: string): string | null {
    const ranked = this.devices.ranked(hostId) ?? []
    const inRanked = ranked.find((region) => region.id === id)
    if (inRanked) return inRanked.url
    if (id === 'main') return this.main
    const listed = this.source.list?.regions.find(
      (region) => region.id === id && region.state === 'active' && !region.pin,
    )
    return listed?.url ?? null
  }

  private notify(): void {
    for (const listener of this.listeners) {
      try {
        listener()
      } catch (error) {
        console.error('A relay listener failed', error)
      }
    }
  }

  private offered(link: HostLink): boolean {
    const { state } = link
    return state.kind === 'connected' && state.welcome.features.includes(REGIONS_CHANNEL_FEATURE)
  }

  private preferMessage(): RelayPreferMessage | null {
    return this.relayOnly ? this.devices.prefer() : null
  }

  private sendPreference(link: HostLink): void {
    const prefer = this.preferMessage()
    if (prefer && this.offered(link)) link.send({ ...prefer })
  }

  private timesChanged(): void {
    const prefer = this.preferMessage()
    const key = prefer ? `${prefer.regions.join()} ${prefer.list.payload}` : ''
    if (key === this.sentPrefer) return
    this.sentPrefer = key
    for (const link of this.links.values()) this.sendPreference(link)
  }

  private idOf(url: string): string | null {
    const listed = this.source.regionByUrl(url)
    return listed?.id ?? (url === this.main ? 'main' : null)
  }

  private async readFeatures(): Promise<void> {
    if (Date.now() - this.featuresAt < FEATURES_MS) return
    try {
      const response = await fetch(`${this.main}${relayInfoPath()}`, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      const info = response.ok ? parseRelayInfo(await response.json()) : null
      if (!info) return
      this.features = info.features
      this.featuresAt = Date.now()
    } catch {
      // Unread, as from a relay that does not answer this page: the regions it named stay in use.
    }
  }

  /** Sends the day before's report, once a day, to a main relay that takes it. */
  private async report(): Promise<void> {
    const token = await this.token()
    if (!token || !this.relayOnly || !this.features?.includes(REPORTS_FEATURE)) return
    const body = this.stats?.due('web')
    if (!body) return
    try {
      const response = await fetch(`${this.main}${reportsPath()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      if (response.status < 500 && response.status !== 401 && response.status !== 429) {
        this.stats?.sent(body.day)
      }
    } catch {
      // Tried again within the hour.
    }
  }
}

/** The hello's features of the hosted web client, which reads `relay.regions`. */
export const HOSTED_FEATURES = [REGIONS_CHANNEL_FEATURE]
