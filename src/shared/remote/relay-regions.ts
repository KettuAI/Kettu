// The signed region list: the relays a client may use beside the main one, which the main relay
// orders for the client's location and a host and its devices forward to each other over the
// channel. A region at an IP address is taken only from a list that verifies against a built-in
// key, and its certificate only by the pin the list gives. From the list, a host picks the
// regions it signs in to, and a device ranks the host's regions by the round trip of the whole
// path. Imports nothing of Node.js, since browsers run it too.

import { effectiveRtt, failurePenalty } from './paths'
import {
  MAX_ENABLED_OWN_RELAYS,
  MAX_REGIONS,
  RELAY_URL,
  decodeRelayBytes,
  isOwnRelayId,
  isRelayGroup,
  parseRelayGroups,
  parseRelayPolicy,
  relayOrigin,
  trustedRelay,
  verifyRelaySignature,
  type RelayGroup,
  type RelayPolicy,
  type RelayRegion,
  type RelayRoutingMode,
} from './relay'

export type { RelayGroup, RelayPolicy, RelayRoutingMode }

/** The text the list's signature covers starts with this line, followed by the payload. */
export const REGION_LIST_CONTEXT = 'kettu-regions/1\n'

/** The keys a list may be signed with, the current and the next: raw Ed25519, base64url. */
export const REGION_KEYS: Readonly<Record<string, string>> = {
  r1: 'KzQciiotgrhYBuE9ORd809wCrytrmi_fp-zqZkpjS90',
  r2: 'IhKnOcq-e_NDb-mUBQywPg89-eHA5YXBAjwo4M06kIA',
}

/** Adds keys for a development relay: `id=key` pairs, comma separated. */
export const REGION_KEYS_ENV = 'KETTU_REGION_KEYS'

/** The most regions and STUN servers taken from one list. */
export const MAX_LISTED_REGIONS = 48
export const MAX_STUN = 8

/** How often a client asks for a new list, and how soon after the last read a failure may. */
export const REGIONS_CHECK_MS = 10 * 60_000
export const REGIONS_RETRY_GAP_MS = 30_000

/** A host signs in to this many of its own list's local regions beside the main relay. */
export const OWN_REGIONS = 2
/** A host also signs in to this many cross-country backup regions from its own list. */
export const OVERSEAS_BACKUP_REGIONS = 1
/** A device tells its host this many of its fastest regions. */
export const PREFERRED_REGIONS = 2
/** A host forgets a device's preferred regions this long after it last saw the device. */
export const PREFERENCE_TTL_MS = 30 * 24 * 60 * 60_000
/** A device measures its regions again this long after the last time. */
export const MEASURE_EVERY_MS = 4 * 60 * 60_000
/**
 * A region that said it drains is passed over this long. A region emptied for good is gone from
 * the list within a minute; one that drained to restart is used again soon after.
 */
export const DRAINED_MS = 2 * 60_000

/** The channel feature of hosts that send `relay.regions` and devices that read it. */
export const REGIONS_CHANNEL_FEATURE = 'relay-regions'

/** The list as the main relay answers it and the channel carries it. */
export interface SignedRegionList {
  /** The id of the key that signed it. */
  key: string
  /** The list itself: base64url of its UTF-8 JSON. */
  payload: string
  /** Ed25519 over REGION_LIST_CONTEXT followed by `payload` as sent, base64url. */
  signature: string
}

/** `probe` regions are only measured, never signed in to or connected through. */
export type RegionState = 'active' | 'probe'

export interface ListedRegion {
  id: string
  name: string
  /** 可选的多语言区域显示名映射（键为 BCP 47 语言标签，例如 `en`、`zh-CN`）。 */
  names?: Record<string, string>
  /** ISO 3166 country code, or null when the list gives none. */
  country: string | null
  /** The region's origin. */
  url: string
  /** The pin of a region at an IP address; null for a region under the main relay's domain. */
  pin: string | null
  state: RegionState
  /** Whether this region carries high-bandwidth Data Lane traffic; omitted when false. */
  bulk?: boolean
  /** Cloud relay tier (`'official'` or `'community'`); omitted on main or legacy lists. */
  group?: RelayGroup
  /** Server-reported load penalty in ms (0..60_000, default 0 when omitted in signed list). */
  penaltyMs: number
}

/**
 * Resolves the effective relay pool tier for a listed or active region:
 * - `id === 'main'` is always the fallback `'main'` relay (never `'official'`).
 * - Explicit `'official'` or `'community'` is preserved.
 * - Non-main regions omitting `group` (legacy signed lists) default to `'community'`.
 */
export function regionGroupOf(
  region: Pick<ListedRegion, 'id' | 'group'> | Pick<RelayRegion, 'id' | 'group'>,
): RelayGroup | 'main' {
  if (region.id === 'main') return 'main'
  return isRelayGroup(region.group) ? region.group : 'community'
}

/** A list that verified. */
export interface RegionList {
  serial: number
  issuedAt: number
  /** Where the main relay placed the request the list was made for. */
  place: { country: string | null; asn: number | null }
  regions: ListedRegion[]
  /** STUN servers, `host:port`. */
  stun: string[]
}

const REGION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

/** Whether `value` is a valid official relay region identifier. */
export const isRegionId = (value: unknown): value is string =>
  typeof value === 'string' && REGION_ID.test(value)

/**
 * Cross-platform relay preference model shared by desktop, web, and mobile clients.
 * Serialized as `'auto'`, `'official:<id>'`, or `'own:<origin>'`.
 */
export type RelayPreference =
  { kind: 'automatic' } | { kind: 'official'; id: string } | { kind: 'own'; origin: string }

function parseOwnPreferenceOrigin(raw: string): string | null {
  const origin = relayOrigin(raw)
  if (!origin) return null
  const parsed = URL.parse(raw)
  if (
    !parsed ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search ||
    parsed.hash
  ) {
    return null
  }
  return origin
}

/** Parses a serialized relay preference (`'auto'`, `'official:<id>'`, `'own:<origin>'`). */
export function parseRelayPreference(raw: unknown): RelayPreference {
  if (typeof raw !== 'string') return { kind: 'automatic' }
  const value = raw.trim()
  if (value === '' || value === 'auto') return { kind: 'automatic' }
  if (value.startsWith('official:')) {
    const id = value.slice('official:'.length)
    return isRegionId(id) ? { kind: 'official', id } : { kind: 'automatic' }
  }
  if (value.startsWith('own:')) {
    const origin = parseOwnPreferenceOrigin(value.slice('own:'.length))
    return origin ? { kind: 'own', origin } : { kind: 'automatic' }
  }
  return { kind: 'automatic' }
}

/** Serializes a relay preference into its canonical cross-platform string representation. */
export function serializeRelayPreference(pref: RelayPreference): string {
  switch (pref.kind) {
    case 'automatic':
      return 'auto'
    case 'official':
      return isRegionId(pref.id) ? `official:${pref.id}` : 'auto'
    case 'own': {
      const origin = parseOwnPreferenceOrigin(pref.origin)
      return origin ? `own:${origin}` : 'auto'
    }
  }
}
const COUNTRY = /^[A-Z]{2}$/
const KEY_ID = /^[a-z0-9][a-z0-9-]{0,15}$/
const BASE64URL = /^[A-Za-z0-9_-]+$/
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/
// C0 and C1 control characters and DEL.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const MAX_NAME = 64
const LOCALE_KEY = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/
const MAX_REGION_NAMES = 16

/** A region's name as its signed list gives it, the words a device shows for it. */
export const isRegionName = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_NAME && !CONTROL.test(value)

/** 校验并解析可选的区域多语言名称映射：缺省或空对象返回 undefined，结构非法返回 null。 */
export function parseRegionNames(value: unknown): Record<string, string> | undefined | null {
  if (value === undefined) return undefined
  const fields = record(value)
  if (!fields) return null
  const entries = Object.entries(fields)
  if (entries.length > MAX_REGION_NAMES) return null
  const parsed: Record<string, string> = {}
  for (const [locale, label] of entries) {
    if (!LOCALE_KEY.test(locale) || !isRegionName(label)) return null
    parsed[locale] = label
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined
}

/** 比较两份可选区域多语言名称映射是否完全一致，用于判断改名时是否需要刷新状态。 */
export function sameRegionNames(
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  const keysA = Object.keys(a)
  if (keysA.length !== Object.keys(b).length) return false
  return keysA.every((key) => a[key] === b[key])
}

/** 根据当前界面语言从多语言映射中选择最匹配的区域展示名，未命中时回退默认名称。 */
export function localizedRegionName(
  name: string | undefined,
  names: Readonly<Record<string, string>> | undefined,
  language?: string | null,
): string | undefined {
  if (!names) return name
  const lookup = new Map<string, string>()
  for (const [locale, label] of Object.entries(names)) {
    lookup.set(locale.toLowerCase(), label)
  }
  const normalized = (language ?? '').trim().replace(/_/g, '-').toLowerCase()
  const candidates: string[] = []
  if (normalized) {
    candidates.push(normalized)
    if (
      normalized === 'zh-tw' ||
      normalized === 'zh-hk' ||
      normalized === 'zh-mo' ||
      normalized.startsWith('zh-hant')
    ) {
      candidates.push('zh-tw', 'zh-hk', 'zh-hant', 'zh-cn', 'zh-hans', 'zh')
    } else if (normalized === 'zh' || normalized.startsWith('zh-')) {
      candidates.push('zh-cn', 'zh-hans', 'zh')
    } else {
      const base = normalized.split('-')[0]
      if (base && base !== normalized) candidates.push(base)
    }
  }
  for (const candidate of candidates) {
    const matched = lookup.get(candidate)
    if (matched) return matched
  }
  return name
}

/** The longest payload taken: up to 48 regions and their localized names fit comfortably. */
const MAX_PAYLOAD = 64 * 1024
const SHA256_BYTES = 32
const ED25519_KEY_BYTES = 32

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** The signed list's three fields, or null when it is not one; nothing is verified yet. */
export function parseSignedRegionList(value: unknown): SignedRegionList | null {
  const fields = record(value)
  if (!fields) return null
  const { key, payload, signature } = fields
  if (typeof key !== 'string' || !KEY_ID.test(key)) return null
  if (typeof payload !== 'string' || payload.length > MAX_PAYLOAD || !BASE64URL.test(payload)) {
    return null
  }
  if (typeof signature !== 'string' || !BASE64URL.test(signature)) return null
  return { key, payload, signature }
}

/**
 * The keys a list from `main` may be signed with: the built-in ones, with those `KETTU_REGION_KEYS`
 * adds or replaces for a development relay; never for the project's relay, however it is written.
 */
export function regionKeys(main: string, extra: string | undefined): Record<string, string> {
  const keys: Record<string, string> = { ...REGION_KEYS }
  const host = URL.parse(main)?.hostname.replace(/\.$/, '')
  if (!host || host === URL.parse(RELAY_URL)!.hostname) return keys
  for (const pair of (extra ?? '').split(',')) {
    const [id, key] = pair.trim().split('=')
    if (id && key && KEY_ID.test(id) && decodeRelayBytes(key)?.length === ED25519_KEY_BYTES) {
      keys[id] = key
    }
  }
  return keys
}

/** Whether `hostname`, as a URL gives it, is an IPv4 or bracketed IPv6 address. */
export function isIpHost(hostname: string): boolean {
  return IPV4.test(hostname) || (hostname.startsWith('[') && hostname.endsWith(']'))
}

/** Whether a pin is one: the base64url of a SHA-256. */
export const isPin = (value: unknown): value is string =>
  typeof value === 'string' && decodeRelayBytes(value)?.length === SHA256_BYTES

/**
 * A region's origin, or null when it may not be used: with a pin, an https URL at an IP address
 * with its port given; without one, a relay under the main relay's parent domain, as before.
 */
export function regionOrigin(url: string, pin: string | null, main: string): string | null {
  const origin = relayOrigin(url)
  if (!origin) return null
  const parsed = URL.parse(origin)!
  if (pin === null) return trustedRelay(origin, main) ? origin : null
  if (parsed.protocol !== 'https:' || !isIpHost(parsed.hostname) || parsed.port === '') return null
  return origin
}

function parseRegion(value: unknown, main: string): ListedRegion | null {
  const fields = record(value)
  if (!fields) return null
  const { id, name, names, country, url, pin, state, bulk, group, penaltyMs } = fields
  if (typeof id !== 'string' || !REGION_ID.test(id)) return null
  if (!isRegionName(name)) return null
  const parsedNames = parseRegionNames(names)
  if (parsedNames === null) return null
  if (country !== undefined && (typeof country !== 'string' || !COUNTRY.test(country))) return null
  if (state !== 'active' && state !== 'probe') return null
  if (pin !== undefined && !isPin(pin)) return null
  if (bulk !== undefined && typeof bulk !== 'boolean') return null
  if (group !== undefined && typeof group !== 'string') return null
  const parsedGroup = isRelayGroup(group) ? group : undefined
  if (penaltyMs !== undefined && !isRtt(penaltyMs)) return null
  if (typeof url !== 'string') return null
  const origin = regionOrigin(url, pin ?? null, main)
  if (!origin) return null
  return {
    id,
    name,
    ...(parsedNames ? { names: parsedNames } : {}),
    country: country ?? null,
    url: origin,
    pin: pin ?? null,
    state,
    ...(bulk === true ? { bulk: true } : {}),
    ...(parsedGroup ? { group: parsedGroup } : {}),
    penaltyMs: penaltyMs ?? 0,
  }
}

const STUN = /^(?:[a-z0-9.-]{1,253}|\[[0-9a-fA-F:.]{2,45}\]):(\d{1,5})$/

function parseStun(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = STUN.exec(value)
  if (!match) return null
  const port = Number(match[1])
  return port >= 1 && port <= 65535 ? value : null
}

/** The list a verified payload holds, or null when it is not one; bad regions are dropped. */
export function parseRegionPayload(value: unknown, main: string): RegionList | null {
  const fields = record(value)
  if (!fields || fields.v !== 1) return null
  const { serial, issuedAt, place, regions, stun } = fields
  if (!isCount(serial) || !isCount(issuedAt) || !Array.isArray(regions)) return null
  const where = record(place)
  const country = typeof where?.country === 'string' && COUNTRY.test(where.country)
  const kept: ListedRegion[] = []
  for (const entry of regions.slice(0, MAX_LISTED_REGIONS)) {
    const region = parseRegion(entry, main)
    if (!region) continue
    if (kept.some((other) => other.id === region.id || other.url === region.url)) continue
    kept.push(region)
  }
  return {
    serial,
    issuedAt,
    place: {
      country: country ? (where!.country as string) : null,
      asn: isCount(where?.asn) ? where.asn : null,
    },
    regions: kept,
    stun: Array.isArray(stun)
      ? stun
          .slice(0, MAX_STUN)
          .map(parseStun)
          .filter((entry): entry is string => entry !== null)
      : [],
  }
}

/**
 * The list a signed answer holds, when its key is one of `keys` and its signature verifies;
 * null for anything else. The serial is the caller's to compare.
 */
export async function verifyRegionList(
  value: unknown,
  main: string,
  keys: Readonly<Record<string, string>> = REGION_KEYS,
): Promise<RegionList | null> {
  const signed = parseSignedRegionList(value)
  if (!signed || !Object.hasOwn(keys, signed.key)) return null
  const key = decodeRelayBytes(keys[signed.key]!)
  const signature = decodeRelayBytes(signed.signature)
  const payload = decodeRelayBytes(signed.payload)
  if (!key || !signature || !payload) return null
  const text = new TextEncoder().encode(`${REGION_LIST_CONTEXT}${signed.payload}`)
  if (!(await verifyRelaySignature(key, signature, text))) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload))
  } catch {
    return null
  }
  return parseRegionPayload(parsed, main)
}

/**
 * The newest serial seen across every list, the main relay's and those forwarded: a list below
 * it is refused, one equal to it, as from another place, is taken.
 */
export class RegionSerial {
  private newest = -1

  get current(): number {
    return this.newest
  }

  /** Whether a list of `serial` may be taken, keeping it as the newest when it is. */
  take(serial: number): boolean {
    if (serial < this.newest) return false
    this.newest = serial
    return true
  }
}

/** Converts a listed region into a relay connection entry, preserving display metadata, pin, bulk, and group. */
export const asRelay = (region: ListedRegion): RelayRegion => ({
  id: region.id,
  url: region.url,
  name: region.name,
  ...(region.names ? { names: region.names } : {}),
  ...(region.pin ? { pin: region.pin } : {}),
  ...(region.bulk ? { bulk: true } : {}),
  ...(region.group ? { group: region.group } : {}),
})

export interface HostRegionsInput {
  /** The main relay's origin. */
  main: string
  /** The host's own list. */
  own: RegionList
  /** The regions the host's devices prefer, the device seen last first. */
  preferred: readonly ListedRegion[]
  /** Regions that said they drain, by origin: never signed in to again until the list changes. */
  draining?: ReadonlySet<string>
  /** Measured host-to-region round trip in milliseconds, used to rank automatic region picks. */
  hostRtt?: (region: ListedRegion) => number | null
  /** Optional stable host identifier used to spread equal-score hosts across peer regions. */
  hostId?: string
  /** Optional pool filter (`'official'` or `'community'`). When `'official'`, `includeMain` defaults to false. */
  group?: RelayGroup
  /** Whether to prepend the fallback main relay; defaults to `group !== 'official'`. */
  includeMain?: boolean
  /**
   * Legacy manual host-selected region ids; ignored so host region planning stays purely automatic
   * and never fights with device preferences.
   */
  selected?: readonly string[] | null
}

/**
 * Deterministic spread in `[0, 15]` ms for `(hostId, regionId)` so hosts in the same area
 * distribute across comparable low-penalty nodes instead of piling onto one. Returns 0 when
 * `hostId` is empty.
 */
export function hostRegionSpreadMs(hostId: string, regionId: string): number {
  if (!hostId) return 0
  const key = `${hostId}:${regionId}`
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % 16
}

/**
 * Where a host signs in: the main relay always, then up to OWN_REGIONS best-scored local regions
 * (preferring clean `penaltyMs === 0` domestic regions when `own.place.country` is known, while
 * letting penalized domestic regions compete by composite score against clean cross-country
 * regions), plus OVERSEAS_BACKUP_REGIONS low-penalty cross-country backup region, followed by
 * device preferred regions, at most MAX_REGIONS in all.
 */
export function hostRegions(input: HostRegionsInput): RelayRegion[] {
  const { main, own, preferred, draining, hostRtt, hostId = '', group } = input
  const includeMain = input.includeMain ?? group !== 'official'
  const listedMain = own.regions.find((region) => region.url === main)
  const picked: RelayRegion[] = includeMain ? [{ id: listedMain?.id ?? 'main', url: main }] : []
  const matchesGroup = (region: ListedRegion): boolean => {
    if (!group) return true
    if (region.url === main || region.id === 'main') return false
    return regionGroupOf(region) === group
  }
  const usable = (region: ListedRegion): boolean =>
    region.state === 'active' &&
    matchesGroup(region) &&
    !draining?.has(region.url) &&
    !picked.some((kept) => kept.url === region.url || kept.id === region.id)

  const ownCandidates = own.regions
    .map((region, order) => {
      const rtt = hostRtt ? hostRtt(region) : null
      const spread = hostRegionSpreadMs(hostId, region.id)
      const score = rtt !== null ? effectiveRtt(rtt) + region.penaltyMs + spread : null
      return { region, order, rtt, spread, score }
    })
    .filter(({ region }) => usable(region))

  const compareCandidates = (
    a: (typeof ownCandidates)[number],
    b: (typeof ownCandidates)[number],
  ): number => {
    if (hostRtt) {
      if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
      if (a.score === null && b.score !== null) return 1
      if (a.score !== null && b.score === null) return -1
    }
    if (a.region.penaltyMs !== b.region.penaltyMs) return a.region.penaltyMs - b.region.penaltyMs
    const aOrderScore = a.order * 4 + a.spread
    const bOrderScore = b.order * 4 + b.spread
    if (aOrderScore !== bOrderScore) return aOrderScore - bOrderScore
    return a.order - b.order
  }
  ownCandidates.sort(compareCandidates)

  const ownCountry = own.place.country
  let fromOwn = 0
  if (ownCountry !== null) {
    for (const { region } of ownCandidates) {
      if (fromOwn === OWN_REGIONS || picked.length === MAX_REGIONS) break
      if (region.country !== ownCountry || region.penaltyMs > 0 || !usable(region)) continue
      picked.push(asRelay(region))
      fromOwn++
    }
  }
  for (const { region } of ownCandidates) {
    if (fromOwn === OWN_REGIONS || picked.length === MAX_REGIONS) break
    if (!usable(region)) continue
    picked.push(asRelay(region))
    fromOwn++
  }

  if (ownCountry !== null && picked.length < MAX_REGIONS) {
    const crossCountry = ownCandidates
      .filter(
        ({ region }) => region.country !== null && region.country !== ownCountry && usable(region),
      )
      .sort((a, b) => {
        const aZeroPenalty = a.region.penaltyMs === 0
        const bZeroPenalty = b.region.penaltyMs === 0
        if (aZeroPenalty !== bZeroPenalty) return aZeroPenalty ? -1 : 1
        return compareCandidates(a, b)
      })
    let backup = 0
    for (const { region } of crossCountry) {
      if (backup === OVERSEAS_BACKUP_REGIONS || picked.length === MAX_REGIONS) break
      if (!usable(region)) continue
      picked.push(asRelay(region))
      backup++
    }
  }

  for (const region of preferred) {
    if (picked.length === MAX_REGIONS) break
    if (usable(region)) picked.push(asRelay(region))
  }

  // Ensure the official pool retains at least one browser-reachable domain (non-pin) node when
  // available, staying within MAX_REGIONS without falling back to main or community nodes.
  if (group === 'official') {
    const hasOfficialDomain = picked.some(
      (kept) =>
        kept.url !== main && kept.id !== 'main' && !kept.pin && trustedRelay(kept.url, main),
    )
    if (!hasOfficialDomain) {
      const domainCandidate =
        ownCandidates.find(
          ({ region }) => !region.pin && trustedRelay(region.url, main) && usable(region),
        )?.region ??
        preferred.find((region) => !region.pin && trustedRelay(region.url, main) && usable(region))
      if (domainCandidate) {
        if (picked.length < MAX_REGIONS) {
          picked.push(asRelay(domainCandidate))
        } else {
          for (let i = picked.length - 1; i >= 0; i--) {
            if (picked[i]!.pin) {
              picked[i] = asRelay(domainCandidate)
              break
            }
          }
        }
      }
    }
  }
  return picked
}

/** A region a host is signed in to, with its leg: the host's round trip, null before the first. */
export interface HostLegRegion extends RelayRegion {
  hostRtt: number | null
  penaltyMs?: number
}

/** A region a device may reach the host through, with the whole path's round trip when known. */
export interface RankedRegion extends RelayRegion {
  rtt: number | null
  penaltyMs?: number
}

export interface RankRegionsOptions {
  /** Prefer bulk-tagged nodes ahead of regular nodes for Data Lane routing. */
  preferBulk?: boolean
  /** Optional recent failure count per region for composite stability scoring. */
  failures?: (region: RelayRegion) => number
}

/**
 * The host's regions in the order to try them: by composite stability score (sweet-spot compressed
 * total RTT + load penalty + failure penalty), those with either leg unknown after those with both.
 */
export function rankRegions(
  regions: readonly HostLegRegion[],
  deviceRtt: (region: RelayRegion) => number | null,
  options?: RankRegionsOptions,
): RankedRegion[] {
  const preferBulk = options?.preferBulk === true
  const ranked = regions.map((region, order) => {
    const device = deviceRtt(region)
    const rtt = device === null || region.hostRtt === null ? null : device + region.hostRtt
    const penaltyMs = region.penaltyMs ?? 0
    const failPenalty = options?.failures ? failurePenalty(options.failures(region)) : 0
    const score = rtt === null ? null : effectiveRtt(rtt) + penaltyMs + failPenalty
    const entry: RankedRegion = { id: region.id, url: region.url, rtt, penaltyMs }
    if (region.pin) entry.pin = region.pin
    if (region.bulk) entry.bulk = true
    if (region.group) entry.group = region.group
    return { entry, order, score, unknownPenalty: penaltyMs + failPenalty }
  })
  ranked.sort((a, b) => {
    if (preferBulk) {
      const aBulk = a.entry.bulk === true
      const bBulk = b.entry.bulk === true
      if (aBulk !== bBulk) return aBulk ? -1 : 1
    }
    if (a.score !== null && b.score !== null && a.score !== b.score) return a.score - b.score
    if (a.score === null && b.score !== null) return 1
    if (a.score !== null && b.score === null) return -1
    if (a.unknownPenalty !== b.unknownPenalty) return a.unknownPenalty - b.unknownPenalty
    return a.order - b.order
  })
  return ranked.map(({ entry }) => entry)
}

/** 数据面选路配置项。 */
export interface BulkRegionSelectionOptions {
  /** 可选 RTT 查询函数（总往返时间或客户端单程 RTT），已知 RTT 升序优先于未知。 */
  rtt?: (region: ListedRegion) => number | null
  /** 当前正在排空的节点 origin 集合；新建数据面连接优先绕开排空节点。 */
  draining?: ReadonlySet<string>
  /** 是否允许包含带证书指纹的裸 IP 节点；默认 true。 */
  pinned?: boolean
  /** 可选白名单（区域 ID 或 origin），用于限定在主机实际已登录的区域集合内挑选。 */
  available?: ReadonlySet<string>
}

/** 数据面中继区域挑选结果。 */
export interface BulkRegionSelection {
  /** 按优先顺序排好的候选区域列表。 */
  regions: ListedRegion[]
  /** 为 true 时表示当前无健康的 bulk 节点，已回落至常规 active 节点并应启用温和限速。 */
  fallbackRateLimited: boolean
}

/**
 * 为数据面（Data Lane）挑选官方中继区域：
 * 1) 仅考虑 `state === 'active'` 的区域（并按 `pinned` / `available` 过滤）；
 * 2) 优先使用未排空的 `bulk: true` 节点（`fallbackRateLimited: false`），不混入小配额常规节点；
 * 3) 当列表内无任何健康的 `bulk` 节点时，平滑回落至常规活跃节点并标记 `fallbackRateLimited: true`。
 */
export function selectBulkRegions(
  list: RegionList | readonly ListedRegion[],
  preferred?: readonly string[] | null,
  options: BulkRegionSelectionOptions = {},
): BulkRegionSelection {
  const source = 'regions' in list ? list.regions : list
  const { rtt, draining, pinned = true, available } = options
  const preferredOrder = new Map<string, number>()
  if (preferred) {
    for (const [index, key] of preferred.entries()) {
      if (!preferredOrder.has(key)) preferredOrder.set(key, index)
    }
  }

  interface Candidate {
    region: ListedRegion
    order: number
    preferredRank: number
    rtt: number | null
    drained: boolean
  }

  const candidates: Candidate[] = []
  for (const [order, region] of source.entries()) {
    if (region.state !== 'active') continue
    if (!pinned && region.pin) continue
    if (available && !available.has(region.id) && !available.has(region.url)) continue
    const idRank = preferredOrder.get(region.id)
    const urlRank = preferredOrder.get(region.url)
    const preferredRank =
      idRank !== undefined && urlRank !== undefined
        ? Math.min(idRank, urlRank)
        : (idRank ?? urlRank ?? Number.POSITIVE_INFINITY)
    candidates.push({
      region,
      order,
      preferredRank,
      rtt: rtt ? rtt(region) : null,
      drained: draining?.has(region.url) === true,
    })
  }

  const compare = (a: Candidate, b: Candidate): number => {
    if (a.preferredRank !== b.preferredRank) return a.preferredRank - b.preferredRank
    if (a.rtt !== null && b.rtt !== null && a.rtt !== b.rtt) return a.rtt - b.rtt
    if (a.rtt === null && b.rtt !== null) return 1
    if (a.rtt !== null && b.rtt === null) return -1
    return a.order - b.order
  }

  const healthyBulk = candidates.filter((c) => c.region.bulk === true && !c.drained).sort(compare)
  const drainingBulk = candidates.filter((c) => c.region.bulk === true && c.drained).sort(compare)
  if (healthyBulk.length > 0) {
    return {
      regions: [...healthyBulk, ...drainingBulk].map((c) => c.region),
      fallbackRateLimited: false,
    }
  }

  const healthyRegular = candidates
    .filter((c) => c.region.bulk !== true && !c.drained)
    .sort(compare)
  const drainingRegular = candidates
    .filter((c) => c.region.bulk !== true && c.drained)
    .sort(compare)
  return {
    regions: [...healthyRegular, ...drainingBulk, ...drainingRegular].map((c) => c.region),
    fallbackRateLimited: true,
  }
}

export interface FastestRegionsOptions {
  pinned: boolean
  /** Optional predicate returning true for regions in repeated-failure cooldown. */
  isCoolingDown?: (region: ListedRegion) => boolean
}

/**
 * A device's best active regions by `effectiveRtt(deviceRtt) + penaltyMs`, excluding regions
 * currently in repeated-failure cooldown unless all measured active regions are cooling down.
 */
export function fastestRegions(
  list: RegionList,
  deviceRtt: (region: ListedRegion) => number | null,
  options: FastestRegionsOptions,
): string[] {
  const measured = list.regions
    .filter((region) => region.state === 'active' && (options.pinned || !region.pin))
    .map((region, order) => ({
      region,
      order,
      rtt: deviceRtt(region),
      coolingDown: options.isCoolingDown?.(region) === true,
    }))
    .filter(
      (
        entry,
      ): entry is { region: ListedRegion; order: number; rtt: number; coolingDown: boolean } =>
        entry.rtt !== null,
    )
    .map((entry) => ({
      ...entry,
      score: effectiveRtt(entry.rtt) + entry.region.penaltyMs,
    }))

  const healthy = measured.filter((entry) => !entry.coolingDown)
  const pool = healthy.length > 0 ? healthy : measured
  return pool
    .sort((a, b) => (a.score !== b.score ? a.score - b.score : a.order - b.order))
    .slice(0, PREFERRED_REGIONS)
    .map((entry) => entry.region.id)
}

/** Host to device: its signed list and the regions it is signed in to, with its leg to each. */
export interface RelayRegionsMessage {
  type: 'relay.regions'
  list: SignedRegionList
  regions: { id: string; rtt: number | null }[]
}

/** Single self-hosted relay snapshot carried inside `relay.own`. */
export interface RelayOwnEntry {
  id?: string
  name?: string
  url: string
  pin?: string
  rtt: number | null
  connected?: boolean
}

/** Host to device: the host's enabled own relay endpoints, active cloud groups, and routing policy. */
export interface RelayOwnMessage {
  type: 'relay.own'
  own: { url: string; pin?: string; rtt: number | null } | null
  owns?: RelayOwnEntry[]
  groups?: RelayGroup[]
  policy?: RelayPolicy
}

/** Device to host: its fastest regions, and the list they are from. */
export interface RelayPreferMessage {
  type: 'relay.prefer'
  regions: string[]
  list: SignedRegionList
}

const isRtt = (value: unknown): value is number => isCount(value) && value <= 60_000

function parseRelayOwnEntry(value: unknown, main: string): RelayOwnEntry | null {
  const entry = record(value)
  if (!entry || typeof entry.url !== 'string') return null
  const url = relayOrigin(entry.url)
  if (url !== entry.url || trustedRelay(url, main)) return null
  if (entry.rtt !== null && !isRtt(entry.rtt)) return null
  const pin =
    entry.pin === undefined
      ? undefined
      : isPin(entry.pin) && url.startsWith('https:')
        ? entry.pin
        : null
  if (pin === null) return null
  if (entry.connected !== undefined && typeof entry.connected !== 'boolean') return null
  const id = isOwnRelayId(entry.id) ? entry.id : undefined
  const name = isRegionName(entry.name) ? entry.name : undefined
  return {
    ...(id ? { id } : {}),
    ...(name ? { name } : {}),
    url,
    ...(pin !== undefined ? { pin } : {}),
    rtt: entry.rtt,
    ...(entry.connected !== undefined ? { connected: entry.connected } : {}),
  }
}

/** Parses a `relay.own` message from the host, or null when malformed. */
export function parseRelayOwn(value: unknown, main: string): RelayOwnMessage | null {
  const fields = record(value)
  if (fields?.type !== 'relay.own') return null
  let own: { url: string; pin?: string; rtt: number | null } | null
  if (fields.own === null) {
    own = null
  } else {
    const parsedOwn = parseRelayOwnEntry(fields.own, main)
    if (!parsedOwn) return null
    own = {
      url: parsedOwn.url,
      ...(parsedOwn.pin !== undefined ? { pin: parsedOwn.pin } : {}),
      rtt: parsedOwn.rtt,
    }
  }
  let owns: RelayOwnEntry[] | undefined
  if (fields.owns !== undefined) {
    if (!Array.isArray(fields.owns)) return null
    owns = []
    for (const raw of fields.owns.slice(0, MAX_ENABLED_OWN_RELAYS)) {
      const parsed = parseRelayOwnEntry(raw, main)
      if (!parsed) return null
      if (!owns.some((item) => item.url === parsed.url)) owns.push(parsed)
    }
  }
  const groups = fields.groups !== undefined ? parseRelayGroups(fields.groups) : undefined
  if (fields.groups !== undefined && groups === undefined) return null
  const policy = fields.policy !== undefined ? parseRelayPolicy(fields.policy) : undefined
  if (fields.policy !== undefined && !policy) return null
  return {
    type: 'relay.own',
    own,
    ...(owns !== undefined ? { owns } : {}),
    ...(groups !== undefined ? { groups } : {}),
    ...(policy ? { policy } : {}),
  }
}

/** A `relay.regions` as a device reads it, or null when it is not one. */
export function parseRelayRegions(value: unknown): RelayRegionsMessage | null {
  const fields = record(value)
  if (fields?.type !== 'relay.regions' || !Array.isArray(fields.regions)) return null
  const list = parseSignedRegionList(fields.list)
  if (!list || fields.regions.length > MAX_REGIONS) return null
  const regions: RelayRegionsMessage['regions'] = []
  for (const entry of fields.regions) {
    const { id, rtt } = record(entry) ?? {}
    if (typeof id !== 'string' || !REGION_ID.test(id)) return null
    if (rtt !== null && !isRtt(rtt)) return null
    if (!regions.some((kept) => kept.id === id)) regions.push({ id, rtt })
  }
  return { type: 'relay.regions', list, regions }
}

/** A `relay.prefer` as a host reads it, or null when it is not one. */
export function parseRelayPrefer(value: unknown): RelayPreferMessage | null {
  const fields = record(value)
  if (fields?.type !== 'relay.prefer' || !Array.isArray(fields.regions)) return null
  const list = parseSignedRegionList(fields.list)
  if (!list || fields.regions.length > PREFERRED_REGIONS) return null
  const regions: string[] = []
  for (const id of fields.regions) {
    if (typeof id !== 'string' || !REGION_ID.test(id)) return null
    if (!regions.includes(id)) regions.push(id)
  }
  return { type: 'relay.prefer', regions, list }
}

/** The median and the 90th percentile of round trips, by nearest rank; null for none. */
export function percentiles(samples: readonly number[]): { median: number; p90: number } | null {
  if (samples.length === 0) return null
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = (p: number): number => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!
  return { median: Math.round(rank(0.5)), p90: Math.round(rank(0.9)) }
}

/** 可参与官方中继节点统一排序的最小节点结构。 */
export interface SortableOfficialRelayNode {
  rtt: number | null
  inUse?: boolean
}

function validMeasuredRtt(rtt: number | null | undefined): number | null {
  return typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 ? rtt : null
}

/**
 * 统一排序官方中继节点：使用中优先 → 实测 RTT 升序（已测优先于未测）→ 原序。
 * 返回新数组，不修改入参顺序。
 */
export function sortOfficialRelayNodes<T extends SortableOfficialRelayNode>(
  nodes: readonly T[],
): T[] {
  return nodes
    .map((node, order) => ({
      node,
      order,
      inUse: node.inUse === true,
      rtt: validMeasuredRtt(node.rtt),
    }))
    .sort((a, b) => {
      if (a.inUse !== b.inUse) return a.inUse ? -1 : 1
      if (a.rtt !== null && b.rtt !== null && a.rtt !== b.rtt) return a.rtt - b.rtt
      if (a.rtt === null && b.rtt !== null) return 1
      if (a.rtt !== null && b.rtt === null) return -1
      return a.order - b.order
    })
    .map(({ node }) => node)
}

/** 官方中继路由选择解析结果，统一供外层摘要与节点选择弹窗消费。 */
export interface OfficialRelaySelection<T extends SortableOfficialRelayNode & { id: string }> {
  /** 当前生效模式：命中可用清单时为手动固定，否则回退为自动择优。 */
  mode: 'auto' | 'manual'
  /** 生效选中态（`'auto'` 或 `'official:<id>'`），用于统一外层摘要与弹窗单选态。 */
  activePreference: string
  /** 归一化后的持久化官方/自动偏好，原选节点暂不可用时保持不变以便恢复。 */
  persistedPreference: string
  /** 持久化偏好指向的官方节点不在当前可用清单时记录其 ID，否则为 `null`。 */
  unavailablePreferenceId: string | null
  /** 按「使用中优先 → 实测 RTT 升序 → 原序」排序后的官方节点清单。 */
  orderedNodes: T[]
  /** 摘要展示的主节点（手动模式为命中节点，自动模式为排序后首节点）。 */
  activeNode: T | null
}

/**
 * 解析客户端官方中继路由展示状态与排序清单：
 * - 当持久化偏好为官方节点且命中当前清单时，保持手动固定态；
 * - 当持久化偏好不在当前清单时，外层与弹窗统一回退高亮 `'auto'` 并标记缺失节点 ID，
 *   同时保留 `persistedPreference` 以便切回直连或清单恢复后自动生效。
 */
export function resolveOfficialRelaySelection<T extends SortableOfficialRelayNode & { id: string }>(
  nodes: readonly T[],
  preference: string,
): OfficialRelaySelection<T> {
  const orderedNodes = sortOfficialRelayNodes(nodes)
  const parsed = parseRelayPreference(preference)
  const persistedPreference = parsed.kind === 'official' ? serializeRelayPreference(parsed) : 'auto'
  if (parsed.kind === 'official') {
    const matched = orderedNodes.find((node) => node.id === parsed.id) ?? null
    if (matched) {
      return {
        mode: 'manual',
        activePreference: persistedPreference,
        persistedPreference,
        unavailablePreferenceId: null,
        orderedNodes,
        activeNode: matched,
      }
    }
    return {
      mode: 'auto',
      activePreference: 'auto',
      persistedPreference,
      unavailablePreferenceId: parsed.id,
      orderedNodes,
      activeNode: orderedNodes[0] ?? null,
    }
  }
  return {
    mode: 'auto',
    activePreference: 'auto',
    persistedPreference: 'auto',
    unavailablePreferenceId: null,
    orderedNodes,
    activeNode: orderedNodes[0] ?? null,
  }
}
