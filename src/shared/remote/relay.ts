// The Kettu relay as its clients speak it. A host keeps a control socket on every relay while it
// is signed in to a Kettu account: it proves it holds the Ed25519 key its id is derived from and
// sends its access token, and for each device that asks for it opens one more socket that the
// relay joins to the device's. From then on the relay passes binary messages unchanged, which are
// the channel's Noise messages, and answers the text `ping` with `pong` on any socket. It joins
// only devices signed in to the host's account; whether a device may connect is still the host's
// to decide inside the channel. Imports nothing of Node.js, since browsers run it too.

import { currentPrimitives } from './primitives'

/** The relay's protocol, which `GET /v1` names. */
export const RELAY_PROTOCOL = 1

/** The project's main relay, which lists the other regions. */
export const RELAY_URL = 'https://relay.kettu.sh'

/** Points a development run at another relay. */
export const RELAY_URL_ENV = 'KETTU_RELAY_URL'

/** The main relay: the project's, or the origin `KETTU_RELAY_URL` names; throws for one that is none. */
export function relayUrlFrom(value: string | undefined): string {
  const raw = value?.trim()
  if (!raw) return RELAY_URL
  const origin = relayOrigin(raw)
  if (!origin) throw new Error(`${RELAY_URL_ENV} must be an http or https origin`)
  return origin
}

/** The first line of the text a host signs. */
export const SIGN_IN_CONTEXT = 'kettu-relay/1'

/** The text a socket sends to be answered with `pong`. */
export const PING = 'ping'
export const PONG = 'pong'

/** A host's control socket has this long from the challenge to its sign-in. */
export const SIGN_IN_TIMEOUT_MS = 10_000
/** A device's socket has this long from opening to its `connect`. */
export const CONNECT_TIMEOUT_MS = 10_000
/** A host has this long from `incoming` to opening the accept socket. */
export const ACCEPT_TIMEOUT_MS = 10_000
/** How long past its expiry a host's access token is still taken, for clocks that drift. */
export const TOKEN_GRACE_MS = 5 * 60_000

/** The longest message the relay passes; a longer one closes the socket with 1009. */
export const MAX_RELAY_MESSAGE = 64 * 1024
/** Devices joined to one host at once. */
export const MAX_DEVICE_CONNECTIONS = 16
/** The most regions a client takes from one list. */
export const MAX_REGIONS = 8
/** Maximum saved self-hosted relay entries in host configuration. */
export const MAX_SAVED_OWN_RELAYS = 8
/** Maximum simultaneously enabled self-hosted relays on one host. */
export const MAX_ENABLED_OWN_RELAYS = 5

/** Cloud relay pool tier advertised in the signed region list and relay tokens. */
export type RelayGroup = 'official' | 'community'

/** Host-level routing mode across configured relay groups and self-hosted relays. */
export type RelayRoutingMode = 'priority' | 'auto'

/** Wire routing policy advertised by a host in welcomes, pairing links, and `relay.own`. */
export interface RelayPolicy {
  mode: RelayRoutingMode
  /** Ordered slot tokens: `'official'`, `'community'`, or `'own:<origin>'`. */
  order: string[]
}

const OWN_RELAY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_OWN_RELAY_NAME = 64

export const isRelayGroup = (value: unknown): value is RelayGroup =>
  value === 'official' || value === 'community'

export const isRelayRoutingMode = (value: unknown): value is RelayRoutingMode =>
  value === 'priority' || value === 'auto'

export const isOwnRelayId = (value: unknown): value is string =>
  typeof value === 'string' && OWN_RELAY_ID_RE.test(value)

export const isPolicySlot = (value: unknown): value is string => {
  if (value === 'official' || value === 'community') return true
  if (typeof value !== 'string' || !value.startsWith('own:')) return false
  const origin = value.slice('own:'.length)
  return origin.length > 0 && relayOrigin(origin) === origin
}

export function parseRelayGroups(value: unknown): RelayGroup[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: RelayGroup[] = []
  for (const entry of value) {
    if (isRelayGroup(entry) && !out.includes(entry)) out.push(entry)
  }
  return out
}

/**
 * Parses account-level cloud relay entitlements, returning `undefined` when absent, invalid,
 * empty, or containing only unrecognized values so callers distinguish unknown/unhydrated
 * state from a confirmed `'community'`-only Free account.
 */
export function parseAccountRelayGroups(value: unknown): RelayGroup[] | undefined {
  const groups = parseRelayGroups(value)
  return groups && groups.length > 0 ? groups : undefined
}

export function parseRelayPolicy(value: unknown): RelayPolicy | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { mode, order } = value as Record<string, unknown>
  if (!isRelayRoutingMode(mode) || !Array.isArray(order)) return undefined
  const normalized: string[] = []
  for (const slot of order.slice(0, 16)) {
    if (isPolicySlot(slot) && !normalized.includes(slot)) normalized.push(slot)
  }
  return { mode, order: normalized }
}

/** A host's id on the relay: the first 16 bytes of its Ed25519 key's SHA-256, in base32. */
export const RELAY_HOST_ID = /^[a-z2-7]{26}$/

/** The one-time tokens of `incoming`, nonces and the like: base64url. */
const RELAY_TOKEN = /^[A-Za-z0-9_-]{16,128}$/

/** The longest Kettu access token a message carries. */
const MAX_ACCESS_TOKEN = 4096

/** Prefix and payload bounds of a Kettu relay token (`kr1.<payload>.<signature>`). */
const RELAY_TOKEN_PREFIX = 'kr1.'
const MAX_RELAY_TOKEN_PAYLOAD = 1024
const TOKEN_FAMILY_ID = /^[A-Za-z0-9_-]{1,64}$/

const ED25519_KEY_BYTES = 32
const ED25519_SIGNATURE_BYTES = 64

/** How the relay closes a socket, each with the reason a client shows. */
export const RELAY_CLOSE = {
  /** A message that is malformed or out of turn. */
  malformed: 4400,
  /** A key that is not the id's, a signature that does not verify, or a lapsed token. */
  unauthorized: 4401,
  /** A device without a valid token, or signed in to another account than the host's. */
  forbidden: 4403,
  /** The host is not signed in, did not accept in time, or the accept token is not one. */
  offline: 4404,
  /** No sign-in or connect in time. */
  timeout: 4408,
  /** Another sign-in for the same id took this one's place. */
  replaced: 4409,
  /** A message over MAX_RELAY_MESSAGE. */
  tooBig: 1009,
  /** Too many connections, at once or in a minute. */
  tooMany: 4429,
} as const

export type RelayCloseCode = (typeof RELAY_CLOSE)[keyof typeof RELAY_CLOSE]

/** Why a relay closed a socket, as the clients' states name it. */
export type RelayRefusal =
  | 'malformed'
  | 'unauthorized'
  | 'forbidden'
  | 'offline'
  | 'timeout'
  | 'replaced'
  | 'too_big'
  | 'too_many'

const REFUSALS: Record<number, RelayRefusal> = {
  [RELAY_CLOSE.malformed]: 'malformed',
  [RELAY_CLOSE.unauthorized]: 'unauthorized',
  [RELAY_CLOSE.forbidden]: 'forbidden',
  [RELAY_CLOSE.offline]: 'offline',
  [RELAY_CLOSE.timeout]: 'timeout',
  [RELAY_CLOSE.replaced]: 'replaced',
  [RELAY_CLOSE.tooBig]: 'too_big',
  [RELAY_CLOSE.tooMany]: 'too_many',
}

/** The reason behind a close code, or null for a close that is not the relay's refusal. */
export function relayRefusal(code: number): RelayRefusal | null {
  return REFUSALS[code] ?? null
}

/** What the relay sends a host on its control socket. */
export type RelayToHost =
  | { type: 'challenge'; nonce: string }
  | { type: 'ready' }
  | { type: 'incoming'; token: string }
  | { type: 'replaced' }
  /** The region is being emptied: the host signs in elsewhere and leaves it. Only once `ready`. */
  | { type: 'drain' }

/** What a host sends on its control socket. */
export type HostToRelay =
  | { type: 'sign-in'; publicKey: string; signature: string; token: string }
  | { type: 'token'; token: string }
  /** Lists the host to its account's devices; null takes it off the list. Only once `ready`. */
  | { type: 'profile'; profile: RelayHostProfile | null }

/** How a relay with HOSTS_FEATURE lists a host to the devices of its account. */
export interface RelayHostProfile {
  /** The host's X25519 public key, the channel's, in base64url. */
  key: string
  /** 1 to MAX_PROFILE_NAME characters, trimmed, without control characters. */
  name: string
  /** As Node.js's `process.platform` names it. */
  platform: string
}

/** A host of the account as `GET /v1/hosts` lists it. */
export interface RelayListedHost extends RelayHostProfile {
  id: string
  /**
   * The host's signed-in client id (`token_family.id`) at the account service when the relay
   * knows it; absent from older relays or hosts signed in without one.
   */
  clientId?: string
}

/** The feature of a relay that takes hosts' profiles and lists them on `GET /v1/hosts`. */
export const HOSTS_FEATURE = 'hosts'

/** The main relay answers `GET /v1/regions` with the signed region list. */
export const REGIONS_FEATURE = 'regions'

/** The relays take relay tokens from the account service in place of the access token. */
export const RELAY_TOKENS_FEATURE = 'relay-tokens'

/** A region being emptied says so on the sockets of hosts and of devices that asked. */
export const DRAIN_FEATURE = 'drain'

/** The main relay takes the daily round trip reports on `POST /v1/reports`. */
export const REPORTS_FEATURE = 'reports'

/**
 * A relay the owner runs: hosts sign in with its access key in place of an account's token, and
 * devices connect with no token, since the host alone decides inside the channel who may connect.
 */
export const ACCESS_KEY_FEATURE = 'access-key'

/** The relay serves the web client on its own origin, its pairing page at `/pair`. */
export const WEB_FEATURE = 'web'

/** The relay forwards external Bot webhook requests (`/v1/host` + `/hooks/<entryId>`). */
export const WEBHOOKS_FEATURE = 'webhooks'

/** The relay hosts zero-knowledge E2EE configuration sync blobs (`/v1/sync/*`). */
export const SYNC_FEATURE = 'sync'

/** The longest name a profile carries. */
export const MAX_PROFILE_NAME = 64

/** The most hosts `GET /v1/hosts` lists. */
export const MAX_LISTED_HOSTS = 64

const PLATFORM = /^[a-z0-9_-]{1,32}$/
// C0 and C1 control characters and DEL.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/
const X25519_KEY_BYTES = 32
const MAX_FEATURES = 16
const MAX_FEATURE = 32

/**
 * What a device sends first, and what the relay answers once the host accepted; with DRAIN_FEATURE
 * among its features, the relay may later send `drain` on the joined socket as text. A device
 * sends no token to a relay with ACCESS_KEY_FEATURE, which joins any device to the host.
 */
export type DeviceToRelay = { type: 'connect'; token?: string; features?: string[] }
export type RelayToDevice = { type: 'joined' } | { type: 'drain' }

/** A region `GET /v1` lists, or one of the signed list with the pin of its certificate. */
export interface RelayRegion {
  id: string
  url: string
  /** 面向用户展示的节点区域名称（来自签名区域清单，例如「上海一区」），缺失时界面回退显示区域 ID。 */
  name?: string
  /** 可选的多语言区域名称映射（例如 `{ en: 'Shanghai', 'zh-CN': '上海' }`），用于按当前界面语言展示。 */
  names?: Record<string, string>
  /**
   * The base64url SHA-256 of the region's certificate's SubjectPublicKeyInfo, which alone
   * vouches for a region at an IP address; only a verified signed list gives one.
   */
  pin?: string
  /** Whether this region supports high-bandwidth Data Lane traffic; omitted when false. */
  bulk?: boolean
  /** Cloud relay tier (`'official'` or `'community'`); omitted on main or older region lists. */
  group?: RelayGroup
}

/** What `GET /v1` answers. */
export interface RelayInfo {
  relay: 'kettu'
  protocol: number
  regions: RelayRegion[]
  /** What the relay offers beyond the protocol, as HOSTS_FEATURE; none from an older relay. */
  features: string[]
  /** The relay program's version, which a relay the owner runs says; null when it says none. */
  version: string | null
  /** Optional STUN endpoints (`host:port`, `stun:host:port`, or `:port`) offered by this relay. */
  stun?: string[]
}

function toBase64Url(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null
  const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

export const encodeRelayBytes = toBase64Url
export const decodeRelayBytes = fromBase64Url

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567'

/** RFC 4648 base32 in lowercase, without padding. */
export function base32(bytes: Uint8Array): string {
  let bits = 0
  let value = 0
  let text = ''
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      text += BASE32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) text += BASE32[(value << (5 - bits)) & 31]
  return text
}

/** The relay id of a host's Ed25519 public key. */
export async function relayHostId(publicKey: Uint8Array): Promise<string> {
  if (publicKey.length !== ED25519_KEY_BYTES) throw new RangeError('An Ed25519 key is 32 bytes')
  const digest = await currentPrimitives().sha256(publicKey)
  return base32(digest.subarray(0, 16))
}

/** The 16 bytes behind a relay id, as a pairing code carries them; null for no id. */
export function relayIdBytes(id: string): Uint8Array | null {
  if (!RELAY_HOST_ID.test(id)) return null
  const bytes = new Uint8Array(16)
  let bits = 0
  let value = 0
  let at = 0
  for (const char of id) {
    value = (value << 5) | BASE32.indexOf(char)
    bits += 5
    if (bits >= 8) {
      bytes[at++] = (value >>> (bits - 8)) & 0xff
      bits -= 8
    }
  }
  // The last character's two spare bits are zero in an id this side made.
  return (value & ((1 << bits) - 1)) === 0 ? bytes : null
}

/**
 * The text a host signs to sign in: the context, the relay's origin, its id and the relay's
 * nonce, one per line, so a signature cannot be replayed to another relay, id or challenge.
 */
export function signInText(origin: string, id: string, nonce: string): Uint8Array {
  return new TextEncoder().encode([SIGN_IN_CONTEXT, origin, id, nonce].join('\n'))
}

/** A relay's origin as the host signs it: the https or http origin of its URL. */
export function relayOrigin(url: string): string | null {
  const parsed = URL.parse(url)
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return null
  if (parsed.username || parsed.password) return null
  return parsed.origin
}

/** The WebSocket URL of a path on a relay, given by its origin. */
export function relaySocketUrl(origin: string, path: string): string {
  return `${origin.replace(/^http/, 'ws')}${path}`
}

export const relayInfoPath = (): string => '/v1'
/** The signed region list for the request's location, on the main relay. */
export const regionsPath = (): string => '/v1/regions'
/** Answers 204 on every region, for timing a round trip. */
export const pingPath = (): string => '/v1/ping'
/** Takes the daily round trip report, on the main relay. */
export const reportsPath = (): string => '/v1/reports'
export const hostSocketPath = (id: string): string => `/v1/hosts/${id}`
export const connectSocketPath = (id: string): string => `/v1/hosts/${id}/connect`
export const acceptSocketPath = (id: string, token: string): string =>
  `/v1/hosts/${id}/accept/${token}`
/** Lists the account's hosts, with the account's access token as a bearer token. */
export const hostsPath = (): string => '/v1/hosts'

/**
 * Whether a relay named by a region list, a pairing code or a welcome is one the account's token
 * may be sent to: the main relay's host, or another host under the same parent domain, over the
 * same scheme. Anything else could take the token.
 */
export function trustedRelay(origin: string, main: string): boolean {
  const relay = URL.parse(origin)
  const ours = URL.parse(main)
  if (!relay || !ours || relay.protocol !== ours.protocol) return false
  if (relay.host === ours.host) return true
  const labels = ours.hostname.split('.')
  // A main relay on a name of its own, as localhost or an address, vouches for no other.
  if (labels.length < 3 || /^[0-9.]+$/.test(ours.hostname)) return false
  return relay.hostname.endsWith(`.${labels.slice(1).join('.')}`)
}

/** The relays to use, in order: the main one, then each region not the same. */
export function relayList(main: string, regions: readonly RelayRegion[]): RelayRegion[] {
  const origin = relayOrigin(main)
  if (!origin) return []
  const listed = regions.find((region) => relayOrigin(region.url) === origin)
  const list: RelayRegion[] = [{ id: listed?.id ?? 'main', url: origin }]
  for (const region of regions) {
    const url = relayOrigin(region.url)
    if (!url || !trustedRelay(url, origin) || list.some((kept) => kept.url === url)) continue
    list.push({ id: region.id, url })
    if (list.length === MAX_REGIONS) break
  }
  return list
}

const REGION_ID = /^[a-z0-9][a-z0-9-]{0,31}$/

const RELAY_STUN_HOST_PORT_RE = /^(?:[a-z0-9.-]{1,253}|\[[0-9a-fA-F:.]{2,45}\]|):(\d{1,5})$/

function parseRelayInfoStunEntry(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > 256 || /\s/.test(trimmed) || trimmed.includes('@')) {
    return null
  }
  let body = trimmed
  let prefix = ''
  if (/^stuns?:/i.test(trimmed)) {
    const idx = trimmed.indexOf(':') + 1
    prefix = trimmed.slice(0, idx).toLowerCase()
    body = trimmed.slice(idx).split(/[/?#]/, 1)[0] ?? ''
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !RELAY_STUN_HOST_PORT_RE.test(trimmed)) {
    // Strictly reject TURN (`turn:`, `turns:`) and non-STUN schemes.
    return null
  }
  const match = RELAY_STUN_HOST_PORT_RE.exec(body)
  if (!match) return null
  // Bare `:port` cannot carry a `stun:` scheme prefix until resolved against the relay hostname.
  if (prefix && body.startsWith(':')) return null
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return `${prefix}${body}`
}

/** What `GET /v1` answered, or null when it is not a Kettu relay of this protocol. */
export function parseRelayInfo(value: unknown): RelayInfo | null {
  if (typeof value !== 'object' || value === null) return null
  const { relay, protocol, regions, features, stun } = value as Record<string, unknown>
  // A relay the owner runs has no regions, and may leave the list out.
  if (relay !== 'kettu' || protocol !== RELAY_PROTOCOL) return null
  if (regions !== undefined && !Array.isArray(regions)) return null
  const kept: RelayRegion[] = []
  for (const region of (regions ?? []).slice(0, MAX_REGIONS)) {
    const { id, url } = (region ?? {}) as Record<string, unknown>
    if (typeof id !== 'string' || !REGION_ID.test(id) || typeof url !== 'string') continue
    const origin = relayOrigin(url)
    if (origin) kept.push({ id, url: origin })
  }
  const offered = Array.isArray(features)
    ? features
        .slice(0, MAX_FEATURES)
        .filter(
          (feature): feature is string =>
            typeof feature === 'string' && feature.length > 0 && feature.length <= MAX_FEATURE,
        )
    : []
  const stunEntries: string[] = []
  if (Array.isArray(stun)) {
    for (const entry of stun.slice(0, MAX_REGIONS)) {
      const parsed = parseRelayInfoStunEntry(entry)
      if (parsed && !stunEntries.includes(parsed)) stunEntries.push(parsed)
    }
  }
  const { version } = value as Record<string, unknown>
  const said =
    typeof version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(version) ? version : null
  return {
    relay,
    protocol,
    regions: kept,
    features: offered,
    version: said,
    ...(stunEntries.length > 0 ? { stun: stunEntries } : {}),
  }
}

const isProfileName = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= MAX_PROFILE_NAME &&
  value.trim() === value &&
  !CONTROL.test(value)

const isProfileKey = (value: unknown): value is string =>
  typeof value === 'string' && decodeRelayBytes(value)?.length === X25519_KEY_BYTES

/**
 * A host's profile: its key, and its name cut to what a profile carries without its control
 * characters; null when nothing of the name is left or the platform is not one.
 */
export function hostProfile(
  publicKey: Uint8Array,
  name: string,
  platform: string,
): RelayHostProfile | null {
  if (publicKey.length !== X25519_KEY_BYTES || !PLATFORM.test(platform)) return null
  let kept = ''
  for (const char of name.replace(new RegExp(CONTROL.source, 'g'), '').trim()) {
    if (kept.length + char.length > MAX_PROFILE_NAME) break
    kept += char
  }
  kept = kept.trim()
  return kept ? { key: toBase64Url(publicKey), name: kept, platform } : null
}

function parseProfile(value: unknown): RelayHostProfile | null {
  if (typeof value !== 'object' || value === null) return null
  const { key, name, platform } = value as Record<string, unknown>
  if (!isProfileKey(key) || !isProfileName(name)) return null
  if (typeof platform !== 'string' || !PLATFORM.test(platform)) return null
  return { key, name, platform }
}

/** What `GET /v1/hosts` answered, or null when any of it is not what a relay lists. */
export function parseRelayHosts(value: unknown): RelayListedHost[] | null {
  if (typeof value !== 'object' || value === null) return null
  const { hosts } = value as Record<string, unknown>
  if (!Array.isArray(hosts) || hosts.length > MAX_LISTED_HOSTS) return null
  const listed: RelayListedHost[] = []
  for (const entry of hosts) {
    const profile = parseProfile(entry)
    const { id, clientId } = entry as { id?: unknown; clientId?: unknown }
    if (!profile || typeof id !== 'string' || !RELAY_HOST_ID.test(id)) return null
    listed.push({
      id,
      ...profile,
      ...(typeof clientId === 'string' && TOKEN_FAMILY_ID.test(clientId) ? { clientId } : {}),
    })
  }
  return listed
}

function parseJson(text: unknown): Record<string, unknown> | null {
  if (typeof text !== 'string' || text.length > MAX_RELAY_MESSAGE) return null
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

const isRelayToken = (value: unknown): value is string =>
  typeof value === 'string' && RELAY_TOKEN.test(value)

const isAccessToken = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ACCESS_TOKEN

/** A text message from the relay on a host's control socket, or null when it is none. */
export function parseRelayToHost(text: unknown): RelayToHost | null {
  const message = parseJson(text)
  if (!message) return null
  switch (message.type) {
    case 'challenge':
      return isRelayToken(message.nonce) ? { type: 'challenge', nonce: message.nonce } : null
    case 'incoming':
      return isRelayToken(message.token) ? { type: 'incoming', token: message.token } : null
    case 'ready':
    case 'replaced':
    case 'drain':
      return { type: message.type }
    default:
      return null
  }
}

/** A text message from a host on its control socket, as the relay reads it. */
export function parseHostToRelay(text: unknown): HostToRelay | null {
  const message = parseJson(text)
  if (!message) return null
  if (message.type === 'token') {
    return isAccessToken(message.token) ? { type: 'token', token: message.token } : null
  }
  if (message.type === 'profile') {
    if (message.profile === null) return { type: 'profile', profile: null }
    const profile = parseProfile(message.profile)
    return profile ? { type: 'profile', profile } : null
  }
  if (message.type !== 'sign-in') return null
  const { publicKey, signature, token } = message
  if (typeof publicKey !== 'string' || typeof signature !== 'string') return null
  if (decodeRelayBytes(publicKey)?.length !== ED25519_KEY_BYTES) return null
  if (decodeRelayBytes(signature)?.length !== ED25519_SIGNATURE_BYTES) return null
  if (!isAccessToken(token)) return null
  return { type: 'sign-in', publicKey, signature, token }
}

/** A device's first message, as the relay reads it; without a token for a relay that takes none. */
export function parseDeviceToRelay(text: unknown): DeviceToRelay | null {
  const message = parseJson(text)
  if (message?.type !== 'connect') return null
  const { token, features } = message
  if (token !== undefined && !isAccessToken(token)) return null
  if (features !== undefined && !Array.isArray(features)) return null
  const kept = (features ?? [])
    .slice(0, MAX_FEATURES)
    .filter(
      (feature): feature is string =>
        typeof feature === 'string' && feature.length > 0 && feature.length <= MAX_FEATURE,
    )
  return {
    type: 'connect',
    ...(token === undefined ? {} : { token }),
    ...(kept.length > 0 ? { features: kept } : {}),
  }
}

/**
 * A device's `connect`, asking the relay to say when the region drains; with no token for a relay
 * the host's owner runs, which must never get the account's.
 */
export function connectMessage(token: string | null): DeviceToRelay {
  return token === null
    ? { type: 'connect', features: [DRAIN_FEATURE] }
    : { type: 'connect', token, features: [DRAIN_FEATURE] }
}

/** Whether a text message from the relay on a device's socket is `joined`. */
export function isJoined(text: unknown): boolean {
  return parseJson(text)?.type === 'joined'
}

/** Whether a text message from the relay on a joined device's socket is `drain`. */
export function isDrain(text: unknown): boolean {
  return parseJson(text)?.type === 'drain'
}

/** A one-time token or nonce for the relay to hand out: 32 random bytes in base64url. */
export function newRelayToken(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

/**
 * A self-hosted relay endpoint advertised on a host alongside cloud relays, or alone.
 */
export interface OwnRelayEndpoint {
  id?: string
  name?: string
  url: string
  pin?: string
}

/**
 * Where a host is on the relay: its id and its relays' origins in order. A legacy pure-own host
 * carries the own relay as `urls: [origin]` with optional `pin`; when running alongside cloud
 * relays, `own` and `owns` carry self-hosted relay endpoints separately so account tokens never
 * leak to them.
 */
export interface HostRelay {
  id: string
  urls: string[]
  /** The pin of the first relay's certificate, which alone vouches for it. */
  pin?: string
  /** The host's primary enabled self-hosted relay, preserved for legacy compatibility. */
  own?: OwnRelayEndpoint
  /** Up to 5 enabled self-hosted relays in host priority order. */
  owns?: OwnRelayEndpoint[]
  /** Cloud relay groups actively served by the host (`'official'`, `'community'`). */
  groups?: RelayGroup[]
  /** Host routing policy (`mode` and priority slot order). */
  policy?: RelayPolicy
}

function parseOwnRelayEndpoint(value: unknown): OwnRelayEndpoint | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const { id, name, url, pin } = value as Record<string, unknown>
  if (typeof url !== 'string' || relayOrigin(url) !== url) return undefined
  const pinned =
    typeof pin === 'string' && decodeRelayBytes(pin)?.length === 32 && url.startsWith('https:')
  const validId = isOwnRelayId(id) ? id : undefined
  const validName =
    typeof name === 'string' &&
    name.trim().length > 0 &&
    name.trim().length <= MAX_OWN_RELAY_NAME &&
    !CONTROL.test(name.trim())
      ? name.trim()
      : undefined
  return {
    ...(validId ? { id: validId } : {}),
    ...(validName ? { name: validName } : {}),
    url,
    ...(pinned ? { pin: pin as string } : {}),
  }
}

/** A host's relay as a welcome or a stored host carries it, or null when it is not one. */
export function parseHostRelay(value: unknown): HostRelay | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { id, urls, pin, own, owns, groups, policy } = value as Record<string, unknown>
  if (typeof id !== 'string' || !RELAY_HOST_ID.test(id) || !Array.isArray(urls)) return null
  const kept = urls
    .slice(0, MAX_REGIONS * 2)
    .filter((url): url is string => typeof url === 'string' && relayOrigin(url) === url)
  const pinned =
    typeof pin === 'string' && decodeRelayBytes(pin)?.length === 32 && kept[0]?.startsWith('https:')
  const ownEndpoint = parseOwnRelayEndpoint(own)
  let parsedOwns: OwnRelayEndpoint[] | undefined
  if (Array.isArray(owns)) {
    const list: OwnRelayEndpoint[] = []
    for (const raw of owns) {
      if (list.length >= MAX_ENABLED_OWN_RELAYS) break
      const ep = parseOwnRelayEndpoint(raw)
      if (!ep || list.some((item) => item.url === ep.url)) continue
      list.push(ep)
    }
    if (list.length > 0) parsedOwns = list
  }
  const parsedGroups = parseRelayGroups(groups)
  const parsedPolicy = parseRelayPolicy(policy)
  const effectiveOwn = ownEndpoint ?? parsedOwns?.[0]
  return {
    id,
    urls: kept,
    ...(pinned ? { pin: pin as string } : {}),
    ...(effectiveOwn ? { own: effectiveOwn } : {}),
    ...(parsedOwns ? { owns: parsedOwns } : {}),
    ...(parsedGroups !== undefined ? { groups: parsedGroups } : {}),
    ...(parsedPolicy ? { policy: parsedPolicy } : {}),
  }
}

/**
 * Whether a host's relay uses ONLY self-hosted relays rather than the Kettu cloud relays: none of
 * the relays it names is under the main relay's domain, or only `own`/`owns` are set.
 */
export function isOwnRelay(relay: HostRelay, main: string): boolean {
  if (relay.groups && relay.groups.length > 0) return false
  if (relay.urls.length === 0) {
    return relay.own !== undefined || (relay.owns !== undefined && relay.owns.length > 0)
  }
  return !relay.urls.some((url) => trustedRelay(url, main))
}

/**
 * Returns the host's primary self-hosted relay endpoint from `relay.own`, `relay.owns[0]`, or
 * legacy own-only `relay.urls`.
 */
export function hostOwnRelay(relay: HostRelay, main: string): OwnRelayEndpoint | null {
  if (relay.own) return relay.own
  if (relay.owns?.[0]) return relay.owns[0]
  if (isOwnRelay(relay, main) && relay.urls[0]) {
    return relay.pin ? { url: relay.urls[0], pin: relay.pin } : { url: relay.urls[0] }
  }
  return null
}

/**
 * Returns all distinct self-hosted relay endpoints advertised by `relay` in host priority order
 * (never returning origins trusted under `main`).
 */
export function hostOwnRelays(relay: HostRelay, main: string): OwnRelayEndpoint[] {
  const out: OwnRelayEndpoint[] = []
  const add = (ep: OwnRelayEndpoint | null | undefined): void => {
    if (!ep || out.length >= MAX_ENABLED_OWN_RELAYS) return
    if (trustedRelay(ep.url, main)) return
    if (out.some((existing) => existing.url === ep.url)) return
    out.push(ep)
  }
  if (relay.owns) {
    for (const ep of relay.owns) add(ep)
  }
  add(relay.own)
  if (out.length === 0 && isOwnRelay(relay, main) && relay.urls[0]) {
    add(relay.pin ? { url: relay.urls[0], pin: relay.pin } : { url: relay.urls[0] })
  }
  return out
}

/**
 * Returns all official Kettu relay URLs declared by the host (trusted under `main`).
 */
export function officialRelayUrls(relay: HostRelay, main: string): string[] {
  return relay.urls.filter((url) => trustedRelay(url, main))
}

export const isRelayHostId = (value: unknown): value is string =>
  typeof value === 'string' && RELAY_HOST_ID.test(value)

export const isRelayNonce = isRelayToken

const ED25519_PKCS8_PREFIX = Uint8Array.of(
  0x30,
  0x2e,
  0x02,
  0x01,
  0x00,
  0x30,
  0x05,
  0x06,
  0x03,
  0x2b,
  0x65,
  0x70,
  0x04,
  0x22,
  0x04,
  0x20,
)

/** A host's key for the relay: its public half, raw, and signing with the private one. */
export interface RelayKey {
  publicKey: Uint8Array
  sign(data: Uint8Array): Promise<Uint8Array>
}

const buffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer

/** The key whose private half is the 32-byte Ed25519 seed. */
export async function importRelayKey(seed: Uint8Array): Promise<RelayKey> {
  if (seed.length !== ED25519_KEY_BYTES) throw new RangeError('An Ed25519 seed is 32 bytes')
  const pkcs8 = new Uint8Array(ED25519_PKCS8_PREFIX.length + seed.length)
  pkcs8.set(ED25519_PKCS8_PREFIX)
  pkcs8.set(seed, ED25519_PKCS8_PREFIX.length)
  const privateKey = await crypto.subtle.importKey('pkcs8', buffer(pkcs8), 'Ed25519', true, [
    'sign',
  ])
  const jwk = await crypto.subtle.exportKey('jwk', privateKey)
  const publicKey = decodeRelayBytes(jwk.x ?? '')
  if (publicKey?.length !== ED25519_KEY_BYTES) throw new Error('The key has no public half')
  return {
    publicKey,
    sign: async (data) =>
      new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, buffer(data))),
  }
}

/** A new Ed25519 seed. */
export async function newRelaySeed(): Promise<Uint8Array> {
  const pair = (await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify'])) as {
    privateKey: Parameters<typeof crypto.subtle.exportKey>[1]
  }
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  return pkcs8.slice(pkcs8.length - ED25519_KEY_BYTES)
}

/** Whether `signature` is the key's over `data`. */
export async function verifyRelaySignature(
  publicKey: Uint8Array,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  if (publicKey.length !== ED25519_KEY_BYTES || signature.length !== ED25519_SIGNATURE_BYTES) {
    return false
  }
  try {
    const key = await crypto.subtle.importKey('raw', buffer(publicKey), 'Ed25519', false, [
      'verify',
    ])
    return await crypto.subtle.verify('Ed25519', key, buffer(signature), buffer(data))
  } catch {
    return false
  }
}

/** A host's answer to a challenge from the relay at `origin`. */
export async function signInMessage(
  key: RelayKey,
  origin: string,
  id: string,
  nonce: string,
  token: string,
): Promise<HostToRelay> {
  const signature = await key.sign(signInText(origin, id, nonce))
  return {
    type: 'sign-in',
    publicKey: encodeRelayBytes(key.publicKey),
    signature: encodeRelayBytes(signature),
    token,
  }
}

function parseRelayTokenPayload(token: string | null | undefined): Record<string, unknown> | null {
  if (typeof token !== 'string' || !token.startsWith(RELAY_TOKEN_PREFIX)) return null
  const parts = token.slice(RELAY_TOKEN_PREFIX.length).split('.')
  if (parts.length !== 2) return null
  const [payload, signature] = parts as [string, string]
  if (payload.length === 0 || payload.length > MAX_RELAY_TOKEN_PAYLOAD || signature.length === 0) {
    return null
  }
  const bytes = decodeRelayBytes(payload)
  if (!bytes) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
  return parsed as Record<string, unknown>
}

/**
 * The account client id (`token_family.id`) in a Kettu relay token's payload, or null when the
 * token is not a well-formed `kr1.<payload>.<signature>` relay token. Does not verify the
 * signature; only used by a host reading its own token to share its stable client id in welcomes.
 */
export function relayTokenFamily(token: string | null | undefined): string | null {
  const parsed = parseRelayTokenPayload(token)
  if (!parsed) return null
  const family = parsed.f
  return typeof family === 'string' && TOKEN_FAMILY_ID.test(family) ? family : null
}

/**
 * The relay groups (`g` array) carried in a Kettu relay token's payload, or null when the token
 * is not a well-formed `kr1.<payload>.<signature>` token or omits `g`. Does not verify the
 * signature; used by clients to reflect entitled cloud relay tiers in UI and routing gates.
 */
export function relayTokenGroups(token: string | null | undefined): RelayGroup[] | null {
  const parsed = parseRelayTokenPayload(token)
  if (!parsed) return null
  return parseAccountRelayGroups(parsed.g) ?? null
}
