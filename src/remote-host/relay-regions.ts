// The remote host's relay regions, for both of its sides. It keeps the main relay's signed list for
// this computer's location and what the main relay offers. As a host, it picks the regions to sign
// in to from that list and from the regions its devices prefer, kept per device for 30 days, and
// tells devices its list and its leg to each region. As a device, it times its own leg to each
// region, tells hosts its fastest, and ranks a host's regions by the whole path. It counts the day
// for the round trip report and sends it once the day is over. A region at an IP address is used
// only with a relay token, which is all such a region ever gets.

import path from 'node:path'
import type { P2pFailureReason } from '@shared/remote/p2p'
import { effectiveRtt, failurePenalty } from '@shared/remote/paths'
import {
  MAX_REGIONS,
  RELAY_PROTOCOL,
  RELAY_TOKENS_FEATURE,
  REGIONS_FEATURE,
  REPORTS_FEATURE,
  parseRelayInfo,
  relayInfoPath,
  reportsPath,
  trustedRelay,
  type RelayGroup,
  type RelayRegion,
} from '@shared/remote/relay'
import {
  DeviceRegions,
  RegionSource,
  RegionTimes,
  parseSavedRegionList,
  type SavedRegionList,
} from '@shared/remote/region-source'
import {
  PREFERENCE_TTL_MS,
  asRelay,
  hostRegions,
  isRegionId,
  parseRelayPrefer,
  parseRelayPreference,
  parseRelayRegions,
  parseSignedRegionList,
  regionGroupOf,
  sortOfficialRelayNodes,
  verifyRegionList,
  type ListedRegion,
  type RankedRegion,
  type RelayPreferMessage,
  type RelayPreference,
  type RelayRegionsMessage,
  type SignedRegionList,
} from '@shared/remote/relay-regions'
import type { RelayRegionStatus, RelayStatus } from '@shared/remote/relay-host'
import { DEVICE_ID } from '@shared/remote/device'
import { RelayStats, parseRelayStats, type RelayStatsState } from '@shared/remote/relay-report'
import { JsonFile, type LogFn } from '../agent-host/storage'
import { jsonOf, relayRequest } from './relay-net'

/** How long reading the main relay's features, the list or a report may take. */
const REQUEST_TIMEOUT_MS = 15_000
/** How long one `GET /v1/ping` may take. */
const PING_TIMEOUT_MS = 5_000
/** How often the main relay's features are read again, as main reads them for the tokens. */
const FEATURES_MS = 10 * 60_000
/** How often the features are read and the regions timed again when due, and a report looked for. */
const TICK_MS = 10 * 60_000
/** The first look for a report after the start. */
const FIRST_REPORT_MS = 60_000
/** The most devices whose preferred regions are kept. */
const MAX_PREFERENCES = 64

interface Preference {
  seenAt: number
  /** The regions' ids, as the device sent them. */
  ids: string[]
  list: SignedRegionList
  /** Its list's serial: below the newest seen, the list may name regions since withdrawn. */
  serial: number
  /** The regions, as its list gave them. */
  regions: ListedRegion[]
}

interface PreferencesFile {
  version: 1
  devices: Record<string, { seenAt: number; ids: string[]; list: SignedRegionList }>
}

interface RegionsFile {
  version: 1
  saved: SavedRegionList | null
}

interface StatsFile {
  version: 1
  stats: RelayStatsState | null
}

export interface RemoteRegionsOptions {
  userDataPath: string
  /** The main relay's origin. */
  main: string
  app: 'desktop' | 'daemon'
  keys: Readonly<Record<string, string>>
  /** Whether this process connects to hosts as a device, which times its own leg. */
  device: boolean
  /** The account's access token now; null while the relay may not be used at all. */
  accessToken(): string | null
  /** The relay token now; null where the relays take the access token. */
  relayToken(): string | null
  /** Whether Use the Kettu relay is on. */
  relayOn(): boolean
  /** Whether Kettu cloud services are permitted (false in Local mode; defaults to true). */
  cloudAllowed?(): boolean
  /** The regions the host signs in to, null for those `GET /v1` lists. */
  plan(regions: RelayRegion[] | null): void
  /** Paid official-tier regions for the independent official switch (never includes `main`). */
  planOfficial?(regions: RelayRegion[]): void
  /** Community-tier + fallback main regions for the independent community switch. */
  planCommunity?(regions: RelayRegion[] | null): void
  /** The list or the host's regions changed: devices hear `relay.regions` again. */
  hostChanged(): void
  /**
   * This device timed its regions again, so hosts' regions rank anew; `prefer` when its fastest
   * changed too, which hosts then hear in `relay.prefer`.
   */
  timesChanged(prefer: boolean): void
  /** Explicit host-selected region ids; null or absent uses automatic RTT-ranked selection. */
  selectedRegions?: readonly string[] | null
  /** Initial serialized client relay preference (`'auto'`, `'official:<id>'`, `'own:<origin>'`). */
  relayPreference?: string
  /** Live host-to-region RTT from an active control socket, when available. */
  hostLegRtt?(url: string): number | null
  /** Stable host relay id used to spread peer hosts deterministically across low-penalty nodes. */
  hostId?(): string | null
  /** Forces a fresh RTT probe on active host control sockets during manual speed tests. */
  measureHostLegs?(): Promise<void>
  /** Measured RTTs or available regions changed, so the host's status report should refresh. */
  statusChanged?(): void
  log: LogFn
  now?: () => number
}

function normalizeSelectedRegions(regions: readonly string[] | null | undefined): string[] | null {
  if (!regions || regions.length === 0) return null
  const kept: string[] = []
  for (const id of regions) {
    if (!isRegionId(id) || id === 'main' || kept.includes(id)) continue
    kept.push(id)
  }
  return kept.length > 0 ? kept : null
}

export class RemoteRegions {
  readonly source: RegionSource
  readonly times: RegionTimes
  readonly devices: DeviceRegions
  private readonly preferences = new Map<string, Preference>()
  private readonly stats: RelayStats
  private features: string[] | null = null
  private featuresAt = -Infinity
  private readingFeatures: Promise<void> | null = null
  private tick: ReturnType<typeof setInterval> | null = null
  private firstReport: ReturnType<typeof setTimeout> | null = null
  private running = false
  private stopped = false
  private sentPlan = 'null'
  private sentOfficialPlan = '[]'
  private sentCommunityPlan = 'null'
  private sentPrefer = ''
  private selectedRegions: string[] | null
  /** Every region's id by its origin, for counting the day by region. */
  private readonly ids = new Map<string, string>()
  private readonly now: () => number

  private constructor(
    readonly options: RemoteRegionsOptions,
    private readonly files: {
      regions: JsonFile<RegionsFile>
      preferences: JsonFile<PreferencesFile>
      stats: JsonFile<StatsFile>
    },
    saved: SavedRegionList | null,
    stats: RelayStatsState | null,
  ) {
    this.now = options.now ?? Date.now
    this.selectedRegions = normalizeSelectedRegions(options.selectedRegions)
    const log = (level: 'info' | 'warn' | 'error', message: string): void =>
      options.log(level, message)
    this.source = new RegionSource({
      main: options.main,
      keys: options.keys,
      saved,
      fetchList: async (url, etag, pin) => {
        const response = await relayRequest(url, {
          headers: etag ? { 'if-none-match': etag } : {},
          ...(pin ? { pin } : {}),
          timeoutMs: REQUEST_TIMEOUT_MS,
        })
        return {
          status: response.status,
          etag: response.header('etag'),
          body: jsonOf(response.text),
        }
      },
      fallbackUrls: () => {
        const regions = (this.source.list?.regions ?? []).filter(
          (region) => region.state === 'active' && region.url !== options.main,
        )
        return regions
          .map((region, order) => ({ region, order, rtt: this.times.rtt(region) }))
          .sort((a, b) => {
            if (a.rtt !== null && b.rtt !== null && a.rtt !== b.rtt) return a.rtt - b.rtt
            if (a.rtt === null && b.rtt !== null) return 1
            if (a.rtt !== null && b.rtt === null) return -1
            return a.order - b.order
          })
          .map(({ region }) => ({
            url: region.url,
            ...(region.pin ? { pin: region.pin } : {}),
          }))
      },
      save: (next) => files.regions.save({ version: 1, saved: next }),
      changed: () => this.listChanged(),
      log,
      now: this.now,
    })
    this.times = new RegionTimes({
      ping: async (region, url) => {
        const response = await relayRequest(url, {
          ...(region.pin ? { pin: region.pin } : {}),
          timeoutMs: PING_TIMEOUT_MS,
        })
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`it answered ${response.status}`)
        }
      },
      measured: (region, rtt) => {
        if (!options.device || !this.isOfficialRegion(region)) return
        if (rtt !== null) this.stats.sample(region.id, rtt)
      },
      changed: () => this.timesChanged(),
      now: this.now,
    })
    this.devices = new DeviceRegions({
      source: this.source,
      times: this.times,
      pinned: true,
      preference: parseRelayPreference(options.relayPreference),
      now: this.now,
    })
    this.stats = new RelayStats({
      state: stats,
      save: (state) => files.stats.save({ version: 1, stats: state }),
      now: this.now,
    })
  }

  static async load(options: RemoteRegionsOptions): Promise<RemoteRegions> {
    const dir = path.join(options.userDataPath, 'remote')
    const regions = new JsonFile<RegionsFile>({
      file: path.join(dir, 'relay-regions.json'),
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, saved: parseSavedRegionList(data.saved) }),
      empty: () => ({ version: 1, saved: null }),
      log: options.log,
    })
    const preferences = new JsonFile<PreferencesFile>({
      file: path.join(dir, 'relay-preferences.json'),
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, devices: parsePreferences(data.devices) }),
      empty: () => ({ version: 1, devices: {} }),
      log: options.log,
    })
    const stats = new JsonFile<StatsFile>({
      file: path.join(dir, 'relay-stats.json'),
      version: 1,
      migrations: {},
      parse: (data) => ({ version: 1, stats: parseRelayStats(data.stats) }),
      empty: () => ({ version: 1, stats: null }),
      log: options.log,
      compact: true,
    })
    const [savedRegions, savedPreferences, savedStats] = await Promise.all([
      regions.load(),
      preferences.load(),
      stats.load(),
    ])
    const loaded = new RemoteRegions(
      options,
      { regions, preferences, stats },
      savedRegions.saved,
      savedStats.stats,
    )
    await loaded.source.load()
    for (const region of loaded.source.list?.regions ?? []) loaded.ids.set(region.url, region.id)
    await loaded.loadPreferences(savedPreferences.devices)
    return loaded
  }

  /** Whether the relays may get the regions of the signed list: only with a relay token. */
  private get listUsable(): boolean {
    return this.options.relayToken() !== null && this.source.list !== null
  }

  /** Whether this process should probe region RTTs (as a device or as an official-relay host). */
  private get shouldMeasure(): boolean {
    return this.running && (this.options.device || this.options.relayOn())
  }

  /** All usable regions to probe, ensuring the main relay is included alongside the signed list. */
  private measurableRegions(): RelayRegion[] {
    const listed = this.devices.ownRegions()
    if (listed.length === 0) return []
    if (listed.some((region) => region.url === this.options.main)) return listed
    return [{ id: 'main', url: this.options.main }, ...listed]
  }

  /** The tokens or Use the Kettu relay changed: starts or stops reading, and picks again. */
  update(): void {
    if (this.stopped) return
    const active = this.options.accessToken() !== null && this.options.cloudAllowed?.() !== false
    if (active && !this.running) {
      this.running = true
      this.tick = setInterval(() => this.onTick(), TICK_MS)
      this.tick.unref?.()
      this.firstReport = setTimeout(() => void this.report(), FIRST_REPORT_MS)
      this.firstReport.unref?.()
    } else if (!active && this.running) {
      this.halt()
    }
    this.replan()
    if (this.shouldMeasure && this.source.list !== null) {
      void this.times.measure(this.measurableRegions())
    }
    if (this.running) void this.readFeatures().then(() => this.featuresRead())
  }

  /** Stops, writing what is kept; settles once it is written. */
  async stop(): Promise<void> {
    this.stopped = true
    this.halt()
    await Promise.all([
      this.files.regions.flush(),
      this.files.preferences.flush(),
      this.files.stats.flush(),
    ])
  }

  private halt(): void {
    this.running = false
    this.source.stop()
    if (this.tick) clearInterval(this.tick)
    if (this.firstReport) clearTimeout(this.firstReport)
    this.tick = null
    this.firstReport = null
  }

  /** What the main relay offers is known: the list to read, and where the tokens may go. */
  private featuresRead(): void {
    if (this.running && (this.features?.includes(REGIONS_FEATURE) || this.source.list !== null)) {
      this.source.start()
    }
    this.replan()
  }

  private onTick(): void {
    void this.readFeatures().then(() => this.featuresRead())
    if (this.shouldMeasure) void this.times.measure(this.measurableRegions())
    void this.report()
    this.prunePreferences()
  }

  private async readFeatures(): Promise<void> {
    if (this.now() - this.featuresAt < FEATURES_MS) return
    this.readingFeatures ??= (async () => {
      try {
        const response = await relayRequest(`${this.options.main}${relayInfoPath()}`, {
          timeoutMs: REQUEST_TIMEOUT_MS,
        })
        const info = response.status === 200 ? parseRelayInfo(jsonOf(response.text)) : null
        if (info?.protocol === RELAY_PROTOCOL) {
          this.features = info.features
          this.featuresAt = this.now()
          for (const region of info.regions) this.ids.set(region.url, region.id)
        }
      } catch (error) {
        this.options.log('warn', `Cannot read the main relay: ${(error as Error).message}`)
      } finally {
        this.readingFeatures = null
      }
    })()
    await this.readingFeatures
  }

  private listChanged(): void {
    for (const region of this.source.list?.regions ?? []) this.ids.set(region.url, region.id)
    this.replan()
    this.options.hostChanged()
    this.options.statusChanged?.()
    if (this.shouldMeasure) void this.times.measure(this.measurableRegions(), true)
    this.timesChanged()
  }

  private timesChanged(): void {
    this.replan()
    this.options.statusChanged?.()
    const prefer = this.preferMessage()
    const key = prefer ? `${prefer.regions.join(',')} ${prefer.list.payload}` : ''
    const changed = key !== this.sentPrefer && prefer !== null
    this.sentPrefer = key
    this.options.timesChanged(changed)
  }

  // The host's side.

  /** Updates the host's explicit region selection (`null` returns to automatic selection). */
  setSelectedRegions(next: readonly string[] | null): void {
    const normalized = normalizeSelectedRegions(next)
    if (JSON.stringify(normalized) === JSON.stringify(this.selectedRegions)) return
    this.selectedRegions = normalized
    this.replan()
    this.options.statusChanged?.()
  }

  /** Current client-side relay preference. */
  getPreference(): RelayPreference {
    return this.devices.getPreference()
  }

  /** Updates the client-side relay preference; returns true when the effective preference changed. */
  setPreference(next: RelayPreference): boolean {
    if (!this.devices.setPreference(next)) return false
    const prefer = this.preferMessage()
    this.sentPrefer = prefer ? `${prefer.regions.join(',')} ${prefer.list.payload}` : ''
    return true
  }

  /** Last measured device-to-own-relay RTT for `origin`, or null when unmeasured. */
  ownRtt(origin: string): number | null {
    return this.times.rtt({ url: origin })
  }

  /** Measures device-to-own-relay RTT via unauthenticated `GET /v1/ping` (honoring `pin`). */
  async measureOwnRelays(relays: readonly RelayRegion[], all = false): Promise<void> {
    if (this.stopped || relays.length === 0) return
    const targets: RelayRegion[] = []
    const seen = new Set<string>()
    for (const relay of relays) {
      if (seen.has(relay.url)) continue
      seen.add(relay.url)
      targets.push({ id: 'own', url: relay.url, ...(relay.pin ? { pin: relay.pin } : {}) })
    }
    await this.times.measure(targets, all)
  }

  /** 手动测速前强制刷新已签名区域清单，确保代理或网络切换后使用最新清单。 */
  private async refreshRegionList(): Promise<void> {
    if (this.features === null) await this.readFeatures()
    if (this.features?.includes(REGIONS_FEATURE) || this.source.list !== null) {
      this.source.start()
      await this.source.refresh()
    }
  }

  /** Forces a fresh RTT probe across all official regions (when signed in) and known own relays. */
  async measureClientRelays(ownRelays: readonly RelayRegion[] = []): Promise<void> {
    if (this.stopped) return
    const targets: RelayRegion[] = []
    const seen = new Set<string>()
    if (this.running) {
      await this.refreshRegionList()
      const listed = this.measurableRegions()
      const official = listed.length > 0 ? listed : [{ id: 'main', url: this.options.main }]
      for (const region of official) {
        if (seen.has(region.url)) continue
        seen.add(region.url)
        targets.push(region)
      }
    }
    for (const own of ownRelays) {
      if (seen.has(own.url)) continue
      seen.add(own.url)
      targets.push({ id: 'own', url: own.url, ...(own.pin ? { pin: own.pin } : {}) })
    }
    if (targets.length === 0) {
      if (this.running) {
        await this.options.measureHostLegs?.()
        this.replan()
        this.options.statusChanged?.()
      }
      return
    }
    await Promise.all([
      this.times.measure(targets, true),
      this.running ? (this.options.measureHostLegs?.() ?? Promise.resolve()) : Promise.resolve(),
    ])
    if (this.running) {
      this.replan()
      this.options.statusChanged?.()
    }
  }

  /** 返回所有可选官方中继区域，统一按「使用中优先 → 实测 RTT 升序（已测优先于未测）→ 原序」排序。 */
  officialNodes(inUseUrls?: ReadonlySet<string>): {
    id: string
    url: string
    name?: string
    names?: Record<string, string>
    group?: RelayGroup
    rtt: number | null
  }[] {
    if (!this.running) return []
    const own = this.source.list
    if (!own) {
      return [{ id: 'main', url: this.options.main, rtt: this.hostRtt({ url: this.options.main }) }]
    }
    const result: {
      id: string
      url: string
      name?: string
      names?: Record<string, string>
      group?: RelayGroup
      rtt: number | null
    }[] = []
    const listedMain = own.regions.find((region) => region.url === this.options.main)
    result.push({
      id: listedMain?.id ?? 'main',
      url: this.options.main,
      ...(listedMain?.name !== undefined ? { name: listedMain.name } : {}),
      ...(listedMain?.names ? { names: listedMain.names } : {}),
      rtt: this.hostRtt({ url: this.options.main }),
    })
    for (const region of own.regions) {
      if (region.state !== 'active' || region.url === this.options.main) continue
      if (result.some((item) => item.url === region.url || item.id === region.id)) continue
      result.push({
        id: region.id,
        url: region.url,
        name: region.name,
        ...(region.names ? { names: region.names } : {}),
        ...(region.group ? { group: region.group } : {}),
        rtt: this.hostRtt(region),
      })
    }
    if (!inUseUrls || inUseUrls.size === 0) return sortOfficialRelayNodes(result)
    return sortOfficialRelayNodes(
      result.map((node) => ({ node, rtt: node.rtt, inUse: inUseUrls.has(node.url) })),
    ).map(({ node }) => node)
  }

  /** Whether `region` belongs to Kettu's official relays (excluded from stats when self-hosted). */
  private isOfficialRegion(region: RelayRegion): boolean {
    if (region.id === 'own') return false
    return this.isOfficialUrl(region.url)
  }

  /** Whether `url` is a verified official Kettu relay origin (domain or verified signed-list node). */
  isOfficialUrl(url: string): boolean {
    return (
      url === this.options.main ||
      trustedRelay(url, this.options.main) ||
      this.ids.has(url) ||
      this.source.regionByUrl(url) !== null
    )
  }

  /** 手动测速：先强制刷新区域清单，再对全部区域与主机控制连接重新测速。 */
  async measureNow(): Promise<void> {
    if (this.stopped || !this.running) return
    await this.refreshRegionList()
    const targets = this.measurableRegions()
    const toProbe = targets.length > 0 ? targets : [{ id: 'main', url: this.options.main }]
    await Promise.all([
      this.times.measure(toProbe, true),
      this.options.measureHostLegs?.() ?? Promise.resolve(),
    ])
    this.replan()
    this.options.statusChanged?.()
  }

  private hostRtt(region: { url: string }): number | null {
    return this.options.hostLegRtt?.(region.url) ?? this.times.rtt(region)
  }

  /**
   * Every usable official region in the signed list—including the main relay and standby regions
   * not currently signed in—with live connection state and host-measured RTT.
   */
  availableRegions(
    connected: readonly RelayStatus[],
    legs: readonly (RelayRegion & { hostRtt: number | null })[],
  ): RelayRegionStatus[] {
    const connectedByUrl = new Map(connected.map((entry) => [entry.url, entry]))
    const legRttByUrl = new Map(legs.map((leg) => [leg.url, leg.hostRtt]))
    const rttOf = (url: string, status?: RelayStatus): number | null => {
      const live = legRttByUrl.get(url)
      if (live !== undefined && live !== null) return live
      if (
        status?.connection.state === 'connected' &&
        status.rtt !== undefined &&
        status.rtt !== null
      ) {
        return status.rtt
      }
      return this.hostRtt({ url })
    }

    const own = this.source.list
    if (!own) {
      return connected.map((entry) => {
        const group = this.regionGroup(entry.url)
        return {
          id: entry.id,
          url: entry.url,
          ...(entry.name !== undefined ? { name: entry.name } : {}),
          ...(entry.names ? { names: entry.names } : {}),
          ...(entry.group ? { group: entry.group } : group && group !== 'main' ? { group } : {}),
          connection: entry.connection,
          rtt: rttOf(entry.url, entry),
        }
      })
    }

    const result: RelayRegionStatus[] = []
    const listedMain = own.regions.find((region) => region.url === this.options.main)
    const connectedMain = connectedByUrl.get(this.options.main)
    const mainName = listedMain?.name ?? connectedMain?.name
    const mainNames = listedMain?.names ?? connectedMain?.names
    result.push({
      id: listedMain?.id ?? connectedMain?.id ?? 'main',
      url: this.options.main,
      ...(mainName !== undefined ? { name: mainName } : {}),
      ...(mainNames ? { names: mainNames } : {}),
      connection: connectedMain?.connection ?? { state: 'standby' },
      rtt: rttOf(this.options.main, connectedMain),
    })

    for (const region of own.regions) {
      if (region.state !== 'active' || region.url === this.options.main) continue
      if (result.some((item) => item.url === region.url || item.id === region.id)) continue
      const status = connectedByUrl.get(region.url)
      const relay = asRelay(region)
      const group = regionGroupOf(region)
      result.push({
        id: relay.id,
        url: relay.url,
        ...(relay.name !== undefined ? { name: relay.name } : {}),
        ...(relay.names ? { names: relay.names } : {}),
        ...(group !== 'main' ? { group } : {}),
        connection: status?.connection ?? { state: 'standby' },
        rtt: rttOf(region.url, status),
      })
    }

    // Preserve any active signed-in region not present in the host's own list (e.g. device-preferred).
    for (const entry of connected) {
      if (result.some((item) => item.url === entry.url || item.id === entry.id)) continue
      const group = this.regionGroup(entry.url)
      result.push({
        id: entry.id,
        url: entry.url,
        ...(entry.name !== undefined ? { name: entry.name } : {}),
        ...(entry.names ? { names: entry.names } : {}),
        ...(entry.group ? { group: entry.group } : group && group !== 'main' ? { group } : {}),
        connection: entry.connection,
        rtt: rttOf(entry.url, entry),
      })
    }

    return result
  }

  private resolvedPreferences(own: { regions: ListedRegion[] }): ListedRegion[] {
    const ownById = new Map(
      own.regions
        .filter((region) => region.state === 'active')
        .map((region) => [region.id, region]),
    )
    const newest = this.source.serial.current
    return [...this.preferences.values()]
      .sort((a, b) => b.seenAt - a.seenAt)
      .flatMap((preference) =>
        preference.ids.flatMap((id) => {
          // Resolve against the host's current verified list first so unrelated serial bumps do
          // not wipe 30-day offline device preferences (and always pick up rotated URLs/pins).
          const current = ownById.get(id)
          if (current) return [current]
          if (preference.serial < newest) return []
          const forwarded = preference.regions.find((region) => region.id === id)
          return forwarded ? [forwarded] : []
        }),
      )
  }

  /**
   * The regions to sign in to: by the region rules with a relay token; with the access token, the
   * main relay alone once it takes relay tokens or before it said, else `GET /v1`'s (null).
   */
  plan(): RelayRegion[] | null {
    if (this.options.relayToken() === null) {
      const takesRelayTokens =
        this.features === null || this.features.includes(RELAY_TOKENS_FEATURE)
      return takesRelayTokens ? [{ id: 'main', url: this.options.main }] : null
    }
    const own = this.source.list
    if (!own) return null
    const hostId = this.options.hostId?.() ?? undefined
    return hostRegions({
      main: this.options.main,
      own,
      preferred: this.resolvedPreferences(own),
      hostRtt: (region) => this.hostRtt(region),
      ...(hostId ? { hostId } : {}),
    })
  }

  /**
   * Paid official-tier regions for the independent official switch. Never includes `main`, and
   * returns `[]` until a relay token and verified signed list with official regions are present.
   */
  planOfficial(): RelayRegion[] {
    if (this.options.relayToken() === null) return []
    const own = this.source.list
    if (!own) return []
    const hostId = this.options.hostId?.() ?? undefined
    return hostRegions({
      main: this.options.main,
      own,
      preferred: this.resolvedPreferences(own),
      hostRtt: (region) => this.hostRtt(region),
      ...(hostId ? { hostId } : {}),
      group: 'official',
      includeMain: false,
    })
  }

  /**
   * Community-tier regions plus the fallback main relay for the independent community switch.
   */
  planCommunity(): RelayRegion[] | null {
    if (this.options.relayToken() === null) {
      const takesRelayTokens =
        this.features === null || this.features.includes(RELAY_TOKENS_FEATURE)
      return takesRelayTokens ? [{ id: 'main', url: this.options.main }] : null
    }
    const own = this.source.list
    if (!own) return null
    const hostId = this.options.hostId?.() ?? undefined
    return hostRegions({
      main: this.options.main,
      own,
      preferred: this.resolvedPreferences(own),
      hostRtt: (region) => this.hostRtt(region),
      ...(hostId ? { hostId } : {}),
      group: 'community',
      includeMain: true,
    })
  }

  /** Picks the regions again, telling the host when they changed. */
  replan(): void {
    const plan = this.plan()
    const key = JSON.stringify(plan)
    if (key !== this.sentPlan) {
      this.sentPlan = key
      this.options.plan(plan)
    }
    if (this.options.planOfficial) {
      const official = this.planOfficial()
      const officialKey = JSON.stringify(official)
      if (officialKey !== this.sentOfficialPlan) {
        this.sentOfficialPlan = officialKey
        this.options.planOfficial(official)
      }
    }
    if (this.options.planCommunity) {
      const community = this.planCommunity()
      const communityKey = JSON.stringify(community)
      if (communityKey !== this.sentCommunityPlan) {
        this.sentCommunityPlan = communityKey
        this.options.planCommunity(community)
      }
    }
  }

  /**
   * What a device that reads it hears of the host's regions; null without a list. Caps entries at
   * `MAX_REGIONS`, deduplicating by `id`, preserving `main` when present, and prioritizing
   * connected official + community legs so `parseRelayRegions()` never rejects the message.
   */
  regionsMessage(
    legs: readonly (RelayRegion & {
      hostRtt: number | null
      connection?: RelayStatus['connection']
    })[],
  ): RelayRegionsMessage | null {
    const signed = this.source.signed
    if (!signed || !this.source.list) return null
    type AnnotatedLeg = {
      id: string
      hostRtt: number | null
      order: number
      connected: boolean
      isMain: boolean
      group: RelayGroup | 'main'
    }
    const byId = new Map<string, AnnotatedLeg>()
    legs.forEach((leg, order) => {
      const isMain = leg.url === this.options.main || leg.id === 'main'
      const connected = leg.connection ? leg.connection.state === 'connected' : true
      const group: RelayGroup | 'main' = isMain
        ? 'main'
        : (leg.group ?? (this.regionGroup(leg.url) === 'official' ? 'official' : 'community'))
      const existing = byId.get(leg.id)
      if (!existing || (!existing.connected && connected)) {
        byId.set(leg.id, {
          id: leg.id,
          hostRtt: leg.hostRtt,
          order: existing?.order ?? order,
          connected,
          isMain,
          group,
        })
      }
    })
    const unique = [...byId.values()].sort((a, b) => a.order - b.order)
    if (unique.length <= MAX_REGIONS) {
      return {
        type: 'relay.regions',
        list: signed,
        regions: unique.map((leg) => ({ id: leg.id, rtt: leg.hostRtt })),
      }
    }
    const compareLegs = (a: AnnotatedLeg, b: AnnotatedLeg): number => {
      if (a.connected !== b.connected) return a.connected ? -1 : 1
      if (a.hostRtt !== null && b.hostRtt !== null && a.hostRtt !== b.hostRtt) {
        return a.hostRtt - b.hostRtt
      }
      if (a.hostRtt === null && b.hostRtt !== null) return 1
      if (a.hostRtt !== null && b.hostRtt === null) return -1
      return a.order - b.order
    }
    const mainLeg = unique.find((leg) => leg.isMain) ?? null
    const officialConnected = unique
      .filter((leg) => !leg.isMain && leg.group === 'official' && leg.connected)
      .sort(compareLegs)
    const communityConnected = unique
      .filter((leg) => !leg.isMain && leg.group !== 'official' && leg.connected)
      .sort(compareLegs)
    const officialOther = unique
      .filter((leg) => !leg.isMain && leg.group === 'official' && !leg.connected)
      .sort(compareLegs)
    const communityOther = unique
      .filter((leg) => !leg.isMain && leg.group !== 'official' && !leg.connected)
      .sort(compareLegs)

    const budget = MAX_REGIONS - (mainLeg ? 1 : 0)
    const picked: AnnotatedLeg[] = []
    const interleave = (a: readonly AnnotatedLeg[], b: readonly AnnotatedLeg[]): void => {
      let i = 0
      let j = 0
      while (picked.length < budget && (i < a.length || j < b.length)) {
        if (i < a.length && picked.length < budget) picked.push(a[i++]!)
        if (j < b.length && picked.length < budget) picked.push(b[j++]!)
      }
    }
    interleave(officialConnected, communityConnected)
    interleave(officialOther, communityOther)
    const selected = mainLeg ? [...picked, mainLeg] : picked
    selected.sort((a, b) => a.order - b.order)
    return {
      type: 'relay.regions',
      list: signed,
      regions: selected.map((leg) => ({ id: leg.id, rtt: leg.hostRtt })),
    }
  }

  /** Whether devices hear of the regions: a host with a verified list. */
  get offered(): boolean {
    return this.source.list !== null
  }

  /** A device's `relay.prefer`: kept with its list when that verifies, and the regions picked again. */
  async preferred(deviceId: string, value: unknown): Promise<void> {
    const message = parseRelayPrefer(value)
    if (!message) return
    const verified = await this.source.verifyDetailed(message.list)
    if (!verified.ok) {
      if (verified.reason === 'stale') {
        this.options.log(
          'info',
          `Device ${deviceId} sent a stale region list (serial ${verified.serial} < ${verified.current}); ignoring`,
        )
      } else {
        this.options.log('warn', `Device ${deviceId} sent a region list that does not verify`)
      }
      return
    }
    const { list } = verified
    const regions = message.regions
      .map((id) => list.regions.find((region) => region.id === id))
      .filter((region): region is ListedRegion => region?.state === 'active')
    this.preferences.set(deviceId, {
      seenAt: this.now(),
      ids: message.regions,
      list: message.list,
      serial: list.serial,
      regions,
    })
    for (const region of regions) this.ids.set(region.url, region.id)
    this.prunePreferences()
    this.savePreferences()
    this.replan()
  }

  /** A device connected: its preference is kept 30 days from now. */
  seen(deviceId: string): void {
    const preference = this.preferences.get(deviceId)
    if (!preference) return
    preference.seenAt = this.now()
    this.savePreferences()
  }

  /** A sign-in to a region was made or failed. */
  hostConnected(region: RelayRegion, ok: boolean): void {
    this.stats.connected(this.idOf(region), ok)
  }

  /** A round trip on a region's control socket. */
  hostMeasured(region: RelayRegion, rtt: number): void {
    this.stats.sample(this.idOf(region), rtt)
  }

  /** A region could not be reached, or said it drains: the list is read again. */
  regionFailed(): void {
    if (!this.running) return
    this.source.failed()
    // Until the main relay said what it offers, only it gets a token; ask it again.
    if (this.features === null) void this.readFeatures().then(() => this.featuresRead())
  }

  /** A region the host is signed in to said it drains. */
  hostDrained(): void {
    if (this.running) void this.source.refresh()
  }

  // The device's side.

  /** A host's `relay.regions`, resolved through the lists this computer holds. */
  async hostRegions(hostId: string, value: unknown): Promise<void> {
    const message = parseRelayRegions(value)
    if (!message || !this.running) return
    const resolved = await this.devices.received(hostId, message)
    for (const region of resolved) this.ids.set(region.url, region.id)
    if (this.options.device) void this.times.measure(resolved)
  }

  /** A host's regions in the order to try them; null where the regions of `GET /v1` are used. */
  ranked(hostId: string): RankedRegion[] | null {
    if (this.options.relayToken() === null) return null
    return this.devices.ranked(hostId)
  }

  /** 为数据面返回优先选择 `bulk` 节点的区域列表；无健康 `bulk` 节点时回落常规节点并标记限速。 */
  rankedForData(hostId: string): { regions: RankedRegion[]; fallbackRateLimited: boolean } | null {
    if (this.options.relayToken() === null) return null
    return this.devices.rankedForData(hostId)
  }

  /** 判断指定官方中继 origin 在已验签区域清单中是否具备 `bulk: true` 大流量能力标记。 */
  regionBulk(url: string): boolean {
    return this.source.regionByUrl(url)?.bulk === true
  }

  /**
   * Active official regions from the verified signed list (including bare-IP pinned nodes with
   * their verified pins), sorted non-drained & non-cooling-down first, then cooling-down, then
   * draining, and by composite stability score within each tier. Empty while no relay token is held.
   */
  activeRegions(): RankedRegion[] {
    if (!this.listUsable) return []
    const list = this.source.list
    if (!list) return []
    const entries = list.regions
      .filter((region) => region.state === 'active')
      .map((region, order) => {
        const rtt = this.times.rtt(region)
        const failPenalty = failurePenalty(this.devices.recentFailureCount(region.url))
        const score = rtt === null ? null : effectiveRtt(rtt) + region.penaltyMs + failPenalty
        return {
          region: {
            id: region.id,
            url: region.url,
            ...(region.name !== undefined ? { name: region.name } : {}),
            ...(region.names ? { names: region.names } : {}),
            ...(region.pin ? { pin: region.pin } : {}),
            ...(region.bulk ? { bulk: true } : {}),
            ...(region.group ? { group: region.group } : {}),
            rtt,
            penaltyMs: region.penaltyMs,
          } satisfies RankedRegion,
          tier: this.devices.isDrained(region.url)
            ? 2
            : this.devices.isCoolingDown(region.url)
              ? 1
              : 0,
          score,
          unknownPenalty: region.penaltyMs + failPenalty,
          order,
        }
      })
    entries.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier
      if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
      if (a.score === null && b.score !== null) return 1
      if (a.score !== null && b.score === null) return -1
      if (a.unknownPenalty !== b.unknownPenalty) return a.unknownPenalty - b.unknownPenalty
      return a.order - b.order
    })
    return entries.map(({ region }) => region)
  }

  /** What this device tells a host: its fastest healthy regions, once timed; only with a relay token. */
  preferMessage(): RelayPreferMessage | null {
    if (!this.listUsable) return null
    return this.devices.prefer()
  }

  /** Records an unexpected drop or dial failure on an official relay and updates preferences if needed. */
  failed(url: string): void {
    if (!this.isOfficialUrl(url)) return
    this.devices.recordFailure(url)
    const prefer = this.preferMessage()
    const key = prefer ? `${prefer.regions.join(',')} ${prefer.list.payload}` : ''
    if (key !== this.sentPrefer && prefer !== null) {
      this.sentPrefer = key
      this.options.timesChanged(true)
    }
  }

  /** Whether an official region is currently marked as draining. */
  isDrained(url: string): boolean {
    return this.devices.isDrained(url)
  }

  /** Whether an official region is currently cooling down after recent failures. */
  isCoolingDown(url: string): boolean {
    return this.devices.isCoolingDown(url)
  }

  /**
   * Authoritative group classification of `url` from the verified signed region list:
   * `'main'` for the fallback main relay, `'official'` or `'community'` for verified listed
   * regions, or `null` when unknown.
   */
  regionGroup(url: string): RelayGroup | 'main' | null {
    if (url === this.options.main) return 'main'
    const listed = this.source.regionByUrl(url)
    return listed ? regionGroupOf(listed) : null
  }

  /** Server-reported load penalty in ms for an official region from the verified list, or 0. */
  regionPenalty(url: string): number {
    return this.devices.regionPenalty(url)
  }

  /** A relay's try ended, for the day's report; one not reached is reason to read the list. */
  dialed(url: string, outcome: 'joined' | 'unreachable' | 'answered'): void {
    if (outcome === 'answered') return
    this.stats.connected(this.idOf({ id: '', url }), outcome === 'joined')
    if (outcome === 'unreachable') {
      this.failed(url)
      this.regionFailed()
    }
  }

  /**
   * The relays the token in hand may go to: any with a relay token, or while the main relay takes
   * none; the main relay alone with the access token once it does, or before it said.
   */
  allowed(urls: string[]): string[] {
    if (this.options.relayToken() !== null) return urls
    if (this.features !== null && !this.features.includes(RELAY_TOKENS_FEATURE)) return urls
    return urls.filter((url) => url === this.options.main)
  }

  /** The relay a session went through says its region drains: tried last for a while. */
  drained(url: string): void {
    this.devices.drain(url)
    this.regionFailed()
  }

  /** The id any verified signed list or relay info gives the region at `url`, or null. */
  regionId(url: string): string | null {
    const id = this.ids.get(url) ?? this.source.regionByUrl(url)?.id
    if (id && isRegionId(id)) return id
    return url === this.options.main ? 'main' : null
  }

  /** The name any verified signed list (own or host-forwarded) gives the region at `url`, or null. */
  regionName(url: string): string | null {
    return this.source.regionByUrl(url)?.name ?? null
  }

  /** Localized name map for the region at `url` from any verified signed list, or null. */
  regionNames(url: string): Record<string, string> | null {
    return this.source.regionByUrl(url)?.names ?? null
  }

  /** Unified RTT for the official region at `url`, or null when unmeasured. */
  regionRtt(url: string): number | null {
    return this.hostRtt({ url })
  }

  // Peer to peer.

  /**
   * The STUN servers of the verified list, as `host:port`. Available whenever a verified signed
   * list is present and Kettu cloud services are permitted (even when host cloud relay switches
   * are off or on an unauthenticated daemon that received a peer-forwarded verified list); empty
   * in Local mode (`cloudAllowed() === false`).
   */
  stun(): string[] {
    if (this.stopped || this.options.cloudAllowed?.() === false) return []
    return this.source.list?.stun ?? []
  }

  /** Verified Ed25519-signed region list, or null when absent or in Local mode. */
  signedList(): SignedRegionList | null {
    if (this.stopped || this.options.cloudAllowed?.() === false) return null
    return this.source.signed
  }

  /**
   * Offline-verifies and adopts a peer-forwarded `SignedRegionList` against `REGION_KEYS` so an
   * unauthenticated daemon or cold host receives verified STUN endpoints without cloud HTTP calls.
   * Strictly no-ops in Local mode (`cloudAllowed() === false`).
   */
  async ingestSignedList(candidate: SignedRegionList): Promise<boolean> {
    if (this.stopped || this.options.cloudAllowed?.() === false) return false
    if (
      this.source.signed?.payload === candidate.payload &&
      this.source.signed.signature === candidate.signature
    ) {
      return false
    }
    const verified = await this.source.verifyDetailed(candidate)
    if (!verified.ok) return false
    this.source.list = verified.list
    this.source.signed = candidate
    for (const region of verified.list.regions) this.ids.set(region.url, region.id)
    this.files.regions.save({
      version: 1,
      saved: { signed: candidate, etag: null, serial: this.source.serial.current },
    })
    return true
  }

  /** A peer to peer attempt ended, for the day's report. */
  punched(opened: boolean, reason?: P2pFailureReason): void {
    if (!this.running || !this.options.relayOn()) return
    this.stats.punched(opened, reason)
  }

  // The report.

  /** Sends the day before's report, once a day, to a main relay that takes it. */
  private async report(): Promise<void> {
    const token = this.options.relayToken()
    if (!token || !this.options.relayOn() || !this.features?.includes(REPORTS_FEATURE)) return
    const body = this.stats.due(this.options.app)
    if (!body) return
    try {
      const response = await relayRequest(`${this.options.main}${reportsPath()}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        timeoutMs: REQUEST_TIMEOUT_MS,
      })
      // A report the relay will never take is not sent again; it tries again tomorrow.
      if (response.status < 500 && response.status !== 401 && response.status !== 429) {
        this.stats.sent(body.day)
      }
      if (response.status >= 300) {
        this.options.log(
          'warn',
          `The relay took no round trip report: it answered ${response.status}`,
        )
      }
    } catch (error) {
      this.options.log('warn', `Cannot send the round trip report: ${(error as Error).message}`)
    }
  }

  private idOf(region: RelayRegion): string {
    return (
      this.ids.get(region.url) ?? (region.id || (region.url === this.options.main ? 'main' : ''))
    )
  }

  private async loadPreferences(devices: PreferencesFile['devices']): Promise<void> {
    for (const [deviceId, entry] of Object.entries(devices)) {
      // Kept from a list that verified when it came; checked again rather than trusted.
      const list = await verifyRegionList(entry.list, this.options.main, this.options.keys)
      if (!list) continue
      this.source.serial.take(list.serial)
      this.source.recordVerified(list)
      const regions = entry.ids
        .map((id) => list.regions.find((region) => region.id === id))
        .filter((region): region is ListedRegion => region?.state === 'active')
      this.preferences.set(deviceId, { ...entry, serial: list.serial, regions })
      for (const region of regions) this.ids.set(region.url, region.id)
    }
    if (this.prunePreferences()) this.savePreferences()
  }

  /** Forgets the preferences of devices not seen for 30 days; whether any went. */
  private prunePreferences(): boolean {
    const before = this.preferences.size
    const cutoff = this.now() - PREFERENCE_TTL_MS
    for (const [deviceId, preference] of this.preferences) {
      if (preference.seenAt < cutoff) this.preferences.delete(deviceId)
    }
    const byAge = [...this.preferences.entries()].sort((a, b) => b[1].seenAt - a[1].seenAt)
    for (const [deviceId] of byAge.slice(MAX_PREFERENCES)) this.preferences.delete(deviceId)
    const changed = this.preferences.size !== before
    if (changed) this.replan()
    return changed
  }

  private savePreferences(): void {
    const devices: PreferencesFile['devices'] = {}
    for (const [deviceId, { seenAt, ids, list }] of this.preferences) {
      devices[deviceId] = { seenAt, ids, list }
    }
    this.files.preferences.save({ version: 1, devices })
  }
}

function parsePreferences(value: unknown): PreferencesFile['devices'] {
  const devices: PreferencesFile['devices'] = {}
  if (typeof value !== 'object' || value === null) return devices
  for (const [deviceId, entry] of Object.entries(value)) {
    const { seenAt, ids, list } = (entry ?? {}) as Record<string, unknown>
    const signed = parseSignedRegionList(list)
    if (!DEVICE_ID.test(deviceId) || typeof seenAt !== 'number' || !signed) continue
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string')) continue
    devices[deviceId] = { seenAt, ids: ids.slice(0, 2) as string[], list: signed }
  }
  return devices
}
