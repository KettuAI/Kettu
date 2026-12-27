// Pairing codes: what a code carries to the device, as the fragment of a link, and how the host
// reports a code's progress to whoever opened Add device. The fragment never reaches a server.

import type { PairedDevice } from './device'
import { currentPrimitives } from './primitives'
import type { DirectAddress } from './protocol'
import {
  relayIdBytes,
  relayOrigin,
  base32,
  decodeRelayBytes,
  encodeRelayBytes,
  type RelayGroup,
  type RelayPolicy,
} from './relay'

/**
 * The version of a code with the relay: 2 adds the host's relay id and relays, and is made only
 * while the host uses the relay, so a code without them stays readable by devices that know only 1.
 */
export const PAIRING_VERSION = 2

/**
 * The version of a code whose relay is pinned: 3 adds the pin of the first relay's certificate
 * after the relays, made only for a relay the owner runs at an address, so every other code stays
 * readable by devices that know only 1 and 2.
 */
export const PINNED_PAIRING_VERSION = 3

/**
 * The version of a code carrying both official relays and a self-hosted own relay: 4 encodes the
 * official relay origins (0..4) followed by the own relay origin and optional certificate pin, so
 * clients never send Kettu tokens to the own relay while still racing both transports.
 */
export const DUAL_RELAY_PAIRING_VERSION = 4

/**
 * The version of a code carrying a multi-relay combination (multiple self-hosted relays, explicit
 * cloud relay groups, or host priority routing policy). Simple single-own / default-policy hosts
 * continue emitting versions 1-4 for compatibility with older clients.
 */
export const MULTI_RELAY_PAIRING_VERSION = 5

/** The version of a code without the relay. */
export const DIRECT_PAIRING_VERSION = 1

/** The page that opens a code, in the app where it is installed or in the web client. */
export const PAIRING_URL = 'https://kettu.sh/pair'

/**
 * Unambiguous uppercase alphabet for 8-character short pairing codes (excludes 0, O, 1, I, L),
 * formatted as XXXX-XXXX (for example, K7M9-P4X2).
 */
export const SHORT_PAIRING_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'

/** Raw character count of a short pairing code without the hyphen. */
export const SHORT_PAIRING_LENGTH = 8

const SHORT_PAIRING_CHARS = new Set(SHORT_PAIRING_ALPHABET)

/**
 * Normalizes a user-typed 8-character short pairing code to `XXXX-XXXX`, ignoring case,
 * spaces, and hyphens, or returns null when the text is not a valid short pairing code.
 */
export function normalizeShortPairingCode(raw: string): string | null {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s\u2010-\u2015-]+/g, '')
  if (cleaned.length !== SHORT_PAIRING_LENGTH) return null
  for (const ch of cleaned) {
    if (!SHORT_PAIRING_CHARS.has(ch)) return null
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`
}

/** Whether `raw` is a valid 8-character short pairing code. */
export function isShortPairingCode(raw: string): boolean {
  return normalizeShortPairingCode(raw) !== null
}

/** The secret's bytes, mixed into the handshake as Noise IKpsk1's pre-shared key. */
export const PAIRING_SECRET_BYTES = 32

/** How long a code takes devices. */
export const PAIRING_TTL_MS = 5 * 60_000

/** The failed handshakes that void a code. */
export const PAIRING_ATTEMPTS = 5

/** The most addresses a code carries, so its QR code stays easy to scan. */
export const MAX_PAIRING_ADDRESSES = 16

/** The most relays a code carries. */
export const MAX_PAIRING_RELAYS = 4
/** The most self-hosted relays a v5 pairing code carries. */
export const MAX_PAIRING_OWN_RELAYS = 4
/** The most routing order slots a v5 pairing code carries. */
export const MAX_PAIRING_ORDER = 8

const V5_FLAG_PRIORITY = 0x01
const V5_FLAG_OFFICIAL = 0x02
const V5_FLAG_COMMUNITY = 0x04
const V5_SLOT_OFFICIAL = 0x00
const V5_SLOT_COMMUNITY = 0x01
const V5_SLOT_OWN_BASE = 0x10

const KEY_BYTES = 32
const HEADER_BYTES = 1 + KEY_BYTES + PAIRING_SECRET_BYTES
const RELAY_ID_BYTES = 16
const PIN_BYTES = 32
const MAX_HOST_BYTES = 253
const MAX_RELAY_BYTES = 255

export interface PairingPayload {
  version: number
  /** The host's X25519 public key, which the device's handshake is encrypted to. */
  hostKey: Uint8Array
  secret: Uint8Array
  /** Where the device may connect directly. */
  addresses: DirectAddress[]
  /** From version 2: the host's id on the relay and the relays it is signed in to, in order. */
  relay?: PairingRelay
}

export interface PairingRelay {
  id: string
  /** Each cloud relay's origin, the main one first. */
  urls: string[]
  /** From version 3: the pin of the first relay's certificate, base64url. */
  pin?: string
  /** From version 4: the host's primary self-hosted own relay origin and optional certificate pin. */
  own?: { url: string; pin?: string }
  /** From version 5: up to 4 enabled self-hosted own relays in host priority order. */
  owns?: { url: string; pin?: string }[]
  /** From version 5: cloud relay groups actively served by the host. */
  groups?: RelayGroup[]
  /** From version 5: host routing policy (mode and priority slot order). */
  policy?: RelayPolicy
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

// Hosts are IP addresses or ASCII host names; their full check is the settings', which a host
// runs on its own addresses before a code carries them.
const HOST_CHARS = /^[A-Za-z0-9.:_-]+$/

function isPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535
}

function pairingOwnsOf(relay: PairingRelay): { url: string; pin?: string }[] {
  const out: { url: string; pin?: string }[] = []
  const add = (entry: { url: string; pin?: string } | undefined): void => {
    if (!entry || out.length >= MAX_PAIRING_OWN_RELAYS) return
    if (out.some((existing) => existing.url === entry.url)) return
    out.push(entry)
  }
  if (relay.owns) {
    for (const entry of relay.owns) add(entry)
  }
  add(relay.own)
  return out
}

function needsMultiRelayVersion(relay: PairingRelay): boolean {
  const owns = pairingOwnsOf(relay)
  if (owns.length >= 2) return true
  if (relay.policy !== undefined) return true
  if (relay.groups !== undefined) return true
  return false
}

function isDualRelay(relay: PairingRelay): boolean {
  const own = relay.own ?? relay.owns?.[0]
  if (!own) return false
  const urls = relay.urls.slice(0, MAX_PAIRING_RELAYS)
  return urls.length === 0 || urls.length > 1 || urls[0] !== own.url
}

/**
 * The payload as bytes in base64url: the version, the host's key and the secret; from version 2
 * the relay id's 16 bytes, the number of relays and each as its length and its origin in ASCII;
 * in version 3 the first relay's pin, its 32 bytes; in version 4 the own relay origin (length +
 * ASCII) followed by a 1-byte pin flag and optional 32-byte pin; in version 5 the 1-byte flags,
 * official domain URLs (0..4), own relays (0..4) with optional pins, and routing order slots (0..8);
 * then each address as its length, its host in ASCII and its port in two bytes, big-endian.
 */
export function encodePairing(payload: PairingPayload): string {
  if (payload.hostKey.length !== KEY_BYTES || payload.secret.length !== PAIRING_SECRET_BYTES) {
    throw new RangeError('A pairing code takes a 32-byte key and a 32-byte secret')
  }
  const multi = payload.relay ? needsMultiRelayVersion(payload.relay) : false
  const dual = !multi && payload.relay ? isDualRelay(payload.relay) : false
  const relay = payload.relay ? relayPart(payload.relay, multi, dual) : null
  const addresses = payload.addresses.slice(0, MAX_PAIRING_ADDRESSES)
  const hosts = addresses.map(({ host }) => new TextEncoder().encode(host))
  const length =
    HEADER_BYTES + (relay?.length ?? 0) + hosts.reduce((sum, host) => sum + 3 + host.length, 0)
  const bytes = new Uint8Array(length)
  bytes[0] = !payload.relay
    ? DIRECT_PAIRING_VERSION
    : multi
      ? MULTI_RELAY_PAIRING_VERSION
      : dual
        ? DUAL_RELAY_PAIRING_VERSION
        : (payload.relay.pin ?? payload.relay.own?.pin ?? payload.relay.owns?.[0]?.pin)
          ? PINNED_PAIRING_VERSION
          : PAIRING_VERSION
  bytes.set(payload.hostKey, 1)
  bytes.set(payload.secret, 1 + KEY_BYTES)
  let offset = HEADER_BYTES
  if (relay) {
    bytes.set(relay, offset)
    offset += relay.length
  }
  addresses.forEach(({ host, port }, i) => {
    const encoded = hosts[i]!
    if (encoded.length === 0 || encoded.length > MAX_HOST_BYTES || !HOST_CHARS.test(host)) {
      throw new RangeError(`"${host}" is not a host a pairing code can carry`)
    }
    if (!isPort(port)) throw new RangeError(`${port} is not a port`)
    bytes[offset] = encoded.length
    bytes.set(encoded, offset + 1)
    offset += 1 + encoded.length
    bytes[offset] = port >> 8
    bytes[offset + 1] = port & 0xff
    offset += 2
  })
  return toBase64Url(bytes)
}

function encodeRelayOrigin(url: string): Uint8Array {
  if (relayOrigin(url) !== url) throw new RangeError(`"${url}" is not a relay origin`)
  const encoded = new TextEncoder().encode(url)
  if (encoded.length === 0 || encoded.length > MAX_RELAY_BYTES) {
    throw new RangeError(`"${url}" is too long`)
  }
  return encoded
}

/** The relay's part of a version 2, 3, 4, or 5 code. */
function relayPart(relay: PairingRelay, multi: boolean, dual: boolean): Uint8Array {
  const id = relayIdBytes(relay.id)
  if (!id) throw new RangeError(`"${relay.id}" is not a relay id`)
  const urls = relay.urls.slice(0, MAX_PAIRING_RELAYS).map(encodeRelayOrigin)
  if (multi) {
    const owns = pairingOwnsOf(relay).map((entry) => {
      const encodedUrl = encodeRelayOrigin(entry.url)
      const decodedPin = entry.pin === undefined ? null : decodeRelayBytes(entry.pin)
      if (decodedPin !== null && decodedPin?.length !== PIN_BYTES) {
        throw new RangeError('A pin is 32 bytes')
      }
      if (decodedPin && !entry.url.startsWith('https:')) {
        throw new RangeError('Only an https relay is pinned')
      }
      return { url: entry.url, encodedUrl, pin: decodedPin }
    })
    const groups = relay.groups ?? (urls.length > 0 ? ['community'] : [])
    let flags = 0
    if ((relay.policy?.mode ?? 'priority') === 'priority') flags |= V5_FLAG_PRIORITY
    if (groups.includes('official')) flags |= V5_FLAG_OFFICIAL
    if (groups.includes('community')) flags |= V5_FLAG_COMMUNITY

    const orderTokens: number[] = []
    for (const slot of relay.policy?.order ?? []) {
      if (orderTokens.length >= MAX_PAIRING_ORDER) break
      let token: number | null = null
      if (slot === 'official') token = V5_SLOT_OFFICIAL
      else if (slot === 'community') token = V5_SLOT_COMMUNITY
      else if (slot.startsWith('own:')) {
        const origin = slot.slice('own:'.length)
        const idx = owns.findIndex((entry) => entry.url === origin)
        if (idx >= 0) token = V5_SLOT_OWN_BASE + idx
      }
      if (token !== null && !orderTokens.includes(token)) orderTokens.push(token)
    }

    const totalLen =
      RELAY_ID_BYTES +
      1 + // flags
      1 + // officialCount
      urls.reduce((sum, url) => sum + 1 + url.length, 0) +
      1 + // ownCount
      owns.reduce(
        (sum, entry) => sum + 1 + entry.encodedUrl.length + 1 + (entry.pin?.length ?? 0),
        0,
      ) +
      1 + // orderCount
      orderTokens.length

    const bytes = new Uint8Array(totalLen)
    bytes.set(id, 0)
    let offset = RELAY_ID_BYTES
    bytes[offset++] = flags
    bytes[offset++] = urls.length
    for (const url of urls) {
      bytes[offset] = url.length
      bytes.set(url, offset + 1)
      offset += 1 + url.length
    }
    bytes[offset++] = owns.length
    for (const entry of owns) {
      bytes[offset] = entry.encodedUrl.length
      bytes.set(entry.encodedUrl, offset + 1)
      offset += 1 + entry.encodedUrl.length
      bytes[offset++] = entry.pin ? 1 : 0
      if (entry.pin) {
        bytes.set(entry.pin, offset)
        offset += PIN_BYTES
      }
    }
    bytes[offset++] = orderTokens.length
    for (const token of orderTokens) bytes[offset++] = token
    return bytes
  }
  if (dual) {
    const own = (relay.own ?? relay.owns?.[0])!
    const ownUrl = encodeRelayOrigin(own.url)
    const ownPin = own.pin === undefined ? null : decodeRelayBytes(own.pin)
    if (ownPin !== null && ownPin?.length !== PIN_BYTES) throw new RangeError('A pin is 32 bytes')
    if (ownPin && !own.url.startsWith('https:')) {
      throw new RangeError('Only an https relay is pinned')
    }
    const bytes = new Uint8Array(
      RELAY_ID_BYTES +
        1 +
        urls.reduce((sum, url) => sum + 1 + url.length, 0) +
        1 +
        ownUrl.length +
        1 +
        (ownPin?.length ?? 0),
    )
    bytes.set(id, 0)
    bytes[RELAY_ID_BYTES] = urls.length
    let offset = RELAY_ID_BYTES + 1
    for (const url of urls) {
      bytes[offset] = url.length
      bytes.set(url, offset + 1)
      offset += 1 + url.length
    }
    bytes[offset] = ownUrl.length
    bytes.set(ownUrl, offset + 1)
    offset += 1 + ownUrl.length
    bytes[offset] = ownPin ? 1 : 0
    offset += 1
    if (ownPin) bytes.set(ownPin, offset)
    return bytes
  }
  const effectivePin = relay.pin ?? relay.own?.pin ?? relay.owns?.[0]?.pin
  const pin = effectivePin === undefined ? null : decodeRelayBytes(effectivePin)
  if (pin !== null && pin?.length !== PIN_BYTES) throw new RangeError('A pin is 32 bytes')
  if (pin && !relay.urls[0]?.startsWith('https:')) {
    throw new RangeError('Only an https relay is pinned')
  }
  const bytes = new Uint8Array(
    RELAY_ID_BYTES + 1 + urls.reduce((sum, url) => sum + 1 + url.length, 0) + (pin?.length ?? 0),
  )
  bytes.set(id, 0)
  bytes[RELAY_ID_BYTES] = urls.length
  let offset = RELAY_ID_BYTES + 1
  for (const url of urls) {
    bytes[offset] = url.length
    bytes.set(url, offset + 1)
    offset += 1 + url.length
  }
  if (pin) bytes.set(pin, offset)
  return bytes
}

/** The payload, or null when the text is not a code of a version this side reads. */
export function decodePairing(text: string): PairingPayload | null {
  const bytes = fromBase64Url(text)
  if (!bytes || bytes.length < HEADER_BYTES) return null
  const version = bytes[0]
  if (
    version !== DIRECT_PAIRING_VERSION &&
    version !== PAIRING_VERSION &&
    version !== PINNED_PAIRING_VERSION &&
    version !== DUAL_RELAY_PAIRING_VERSION &&
    version !== MULTI_RELAY_PAIRING_VERSION
  ) {
    return null
  }
  let offset = HEADER_BYTES
  let relay: PairingRelay | undefined
  if (version === MULTI_RELAY_PAIRING_VERSION) {
    if (offset + RELAY_ID_BYTES + 2 > bytes.length) return null
    const id = base32(bytes.subarray(offset, offset + RELAY_ID_BYTES))
    offset += RELAY_ID_BYTES
    const flags = bytes[offset++]!
    if ((flags & ~(V5_FLAG_PRIORITY | V5_FLAG_OFFICIAL | V5_FLAG_COMMUNITY)) !== 0) return null
    const officialCount = bytes[offset++]!
    if (officialCount > MAX_PAIRING_RELAYS) return null
    const urls: string[] = []
    for (let i = 0; i < officialCount; i++) {
      const length = bytes[offset]
      if (!length || offset + 1 + length > bytes.length) return null
      const url = String.fromCharCode(...bytes.subarray(offset + 1, offset + 1 + length))
      offset += 1 + length
      if (relayOrigin(url) !== url) return null
      urls.push(url)
    }
    if (offset >= bytes.length) return null
    const ownCount = bytes[offset++]!
    if (ownCount > MAX_PAIRING_OWN_RELAYS) return null
    const owns: { url: string; pin?: string }[] = []
    for (let i = 0; i < ownCount; i++) {
      const ownLength = bytes[offset]
      if (!ownLength || offset + 1 + ownLength + 1 > bytes.length) return null
      const ownUrl = String.fromCharCode(...bytes.subarray(offset + 1, offset + 1 + ownLength))
      offset += 1 + ownLength
      if (relayOrigin(ownUrl) !== ownUrl) return null
      const hasPin = bytes[offset++]!
      if (hasPin !== 0 && hasPin !== 1) return null
      if (hasPin === 1) {
        if (offset + PIN_BYTES > bytes.length || !ownUrl.startsWith('https:')) return null
        const ownPin = encodeRelayBytes(bytes.subarray(offset, offset + PIN_BYTES))
        offset += PIN_BYTES
        owns.push({ url: ownUrl, pin: ownPin })
      } else {
        owns.push({ url: ownUrl })
      }
    }
    if (offset >= bytes.length) return null
    const orderCount = bytes[offset++]!
    if (orderCount > MAX_PAIRING_ORDER || offset + orderCount > bytes.length) return null
    const order: string[] = []
    for (let i = 0; i < orderCount; i++) {
      const token = bytes[offset++]!
      let slot: string | null = null
      if (token === V5_SLOT_OFFICIAL) slot = 'official'
      else if (token === V5_SLOT_COMMUNITY) slot = 'community'
      else if (token >= V5_SLOT_OWN_BASE && token < V5_SLOT_OWN_BASE + ownCount) {
        slot = `own:${owns[token - V5_SLOT_OWN_BASE]!.url}`
      }
      if (slot === null || order.includes(slot)) return null
      order.push(slot)
    }
    const groups: RelayGroup[] = []
    if ((flags & V5_FLAG_OFFICIAL) !== 0) groups.push('official')
    if ((flags & V5_FLAG_COMMUNITY) !== 0) groups.push('community')
    const policy: RelayPolicy = {
      mode: (flags & V5_FLAG_PRIORITY) !== 0 ? 'priority' : 'auto',
      order,
    }
    relay = {
      id,
      urls,
      ...(owns[0] ? { own: owns[0] } : {}),
      ...(owns.length > 0 ? { owns } : {}),
      groups,
      policy,
    }
  } else if (version !== DIRECT_PAIRING_VERSION) {
    if (offset + RELAY_ID_BYTES + 1 > bytes.length) return null
    const id = base32(bytes.subarray(offset, offset + RELAY_ID_BYTES))
    offset += RELAY_ID_BYTES
    const count = bytes[offset]!
    offset += 1
    if (count > MAX_PAIRING_RELAYS) return null
    const urls: string[] = []
    for (let i = 0; i < count; i++) {
      const length = bytes[offset]
      if (!length || offset + 1 + length > bytes.length) return null
      const url = String.fromCharCode(...bytes.subarray(offset + 1, offset + 1 + length))
      offset += 1 + length
      if (relayOrigin(url) !== url) return null
      urls.push(url)
    }
    relay = { id, urls }
    if (version === PINNED_PAIRING_VERSION) {
      if (offset + PIN_BYTES > bytes.length || !urls[0]?.startsWith('https:')) return null
      relay.pin = encodeRelayBytes(bytes.subarray(offset, offset + PIN_BYTES))
      offset += PIN_BYTES
    } else if (version === DUAL_RELAY_PAIRING_VERSION) {
      const ownLength = bytes[offset]
      if (!ownLength || offset + 1 + ownLength + 1 > bytes.length) return null
      const ownUrl = String.fromCharCode(...bytes.subarray(offset + 1, offset + 1 + ownLength))
      offset += 1 + ownLength
      if (relayOrigin(ownUrl) !== ownUrl) return null
      const hasOwnPin = bytes[offset]!
      offset += 1
      if (hasOwnPin !== 0 && hasOwnPin !== 1) return null
      if (hasOwnPin === 1) {
        if (offset + PIN_BYTES > bytes.length || !ownUrl.startsWith('https:')) return null
        const ownPin = encodeRelayBytes(bytes.subarray(offset, offset + PIN_BYTES))
        offset += PIN_BYTES
        relay.own = { url: ownUrl, pin: ownPin }
      } else {
        relay.own = { url: ownUrl }
      }
    }
  }
  const addresses: DirectAddress[] = []
  while (offset < bytes.length) {
    const length = bytes[offset]!
    if (length === 0 || offset + 1 + length + 2 > bytes.length) return null
    const host = String.fromCharCode(...bytes.subarray(offset + 1, offset + 1 + length))
    offset += 1 + length
    const port = (bytes[offset]! << 8) | bytes[offset + 1]!
    offset += 2
    if (!HOST_CHARS.test(host) || !isPort(port)) return null
    if (addresses.length === MAX_PAIRING_ADDRESSES) return null
    addresses.push({ host, port })
  }
  return {
    version,
    hostKey: bytes.slice(1, 1 + KEY_BYTES),
    secret: bytes.slice(1 + KEY_BYTES, HEADER_BYTES),
    addresses,
    ...(relay ? { relay } : {}),
  }
}

/** The link a code is shown as, its payload all in the fragment. */
export function pairingLink(payload: PairingPayload): string {
  return `${PAIRING_URL}#${encodePairing(payload)}`
}

/** The payload of a pairing link, or null when the text is not one. */
export function parsePairingLink(link: string): PairingPayload | null {
  const at = link.indexOf('#')
  if (at < 0 || link.slice(0, at) !== PAIRING_URL) return null
  return decodePairing(link.slice(at + 1))
}

/** The path of the web client's pairing page on a host, the code in its fragment. */
export const BROWSER_PAIRING_PATH = '/pair'

/** The hosted web client, which reaches hosts through the Kettu relay from any network. */
export const HOSTED_WEB_URL = 'https://app.kettu.sh'

/** The link a browser opens a code with on any network: the hosted web client, for a relay code. */
export function hostedPairingLink(payload: PairingPayload): string | null {
  if (!payload.relay) return null
  return `${HOSTED_WEB_URL}${BROWSER_PAIRING_PATH}#${encodePairing(payload)}`
}

/**
 * The link a browser opens a code on a relay the owner runs with: the web client that relay
 * serves at `origin`. Null when no relay is present or when the relay is certificate-pinned.
 */
export function ownRelayPairingLink(payload: PairingPayload, origin: string): string | null {
  if (!payload.relay) return null
  const matchingOwn = pairingOwnsOf(payload.relay).find((entry) => entry.url === origin)
  if (matchingOwn?.pin) return null
  if (!matchingOwn && (payload.relay.pin || payload.relay.own?.pin)) return null
  if (
    !needsMultiRelayVersion(payload.relay) &&
    !payload.relay.own &&
    payload.relay.urls[0] === origin
  ) {
    return `${origin}${BROWSER_PAIRING_PATH}#${encodePairing(payload)}`
  }
  const ownOnly: PairingPayload = {
    ...payload,
    version: PAIRING_VERSION,
    relay: { id: payload.relay.id, urls: [origin] },
  }
  return `${origin}${BROWSER_PAIRING_PATH}#${encodePairing(ownOnly)}`
}

/**
 * The link a browser opens a code with: the web client the host serves at one of its addresses.
 * Null for an address a browser cannot open, such as an IPv6 one with a zone.
 */
export function browserPairingLink(address: DirectAddress, payload: PairingPayload): string | null {
  if (address.host.includes('%')) return null
  const host = address.host.includes(':') ? `[${address.host}]` : address.host
  return `http://${host}:${address.port}${BROWSER_PAIRING_PATH}#${encodePairing(payload)}`
}

/**
 * The payload of a link a browser was given: a browser link to any host's web client, or the
 * app's link, which carries the same code.
 */
export function parseBrowserPairingLink(link: string): PairingPayload | null {
  const text = link.trim()
  const app = parsePairingLink(text)
  if (app) return app
  const url = URL.parse(text)
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return null
  if (url.pathname !== BROWSER_PAIRING_PATH || url.hash.length < 2) return null
  return decodePairing(url.hash.slice(1))
}

/**
 * Why a code no longer takes devices: its five minutes ran out, five handshakes failed, the owner
 * rejected the device, Add device closed, another Add device opened, or remote access stopped.
 */
export type PairingEnd = 'expired' | 'attempts' | 'rejected' | 'closed' | 'replaced' | 'stopped'

/** The device whose secret checked out, as its hello describes it. */
export interface PairingDevice {
  name: string
  model: string
  kind: string
  platform: string
  /** Its key is a paired device's already, which adding replaces. */
  known: boolean
}

/** Domain separation label for out-of-band link/QR pairing verification codes. */
export const PAIRING_CODE_CONTEXT = new TextEncoder().encode('kettu-link-pair-code/1')

const HANDSHAKE_HASH_BYTES = 32

/**
 * Derives a deterministic 6-digit out-of-band verification code from a completed Noise IKpsk1
 * handshake hash (32 bytes), matching the formatting of discovery verification codes:
 *   digest = SHA-256(UTF8("kettu-link-pair-code/1") || handshakeHash)
 *   code   = String(uint32_be(digest[0..4]) % 1_000_000).padStart(6, "0")
 */
export async function pairingCode(handshakeHash: Uint8Array): Promise<string> {
  if (handshakeHash.length !== HANDSHAKE_HASH_BYTES) {
    throw new RangeError('A Noise handshake hash must be 32 bytes')
  }
  const input = new Uint8Array(PAIRING_CODE_CONTEXT.length + handshakeHash.length)
  input.set(PAIRING_CODE_CONTEXT, 0)
  input.set(handshakeHash, PAIRING_CODE_CONTEXT.length)
  const digest = await currentPrimitives().sha256(input)
  const number = new DataView(digest.buffer, digest.byteOffset, 4).getUint32(0)
  return String(number % 1_000_000).padStart(6, '0')
}

const PAIRING_ATTEMPT = /^[A-Za-z0-9_-]{1,64}$/

/** Whether `value` is a valid per-attempt pairing confirmation nonce/id. */
export function isPairingAttempt(value: unknown): value is string {
  return typeof value === 'string' && PAIRING_ATTEMPT.test(value)
}

/** A code's progress, for whoever opened Add device. */
export type PairingState =
  | { state: 'waiting'; link: string; expiresAt: number }
  | { state: 'confirm'; device: PairingDevice; code?: string; attempt?: string }
  | { state: 'added'; device: PairedDevice }
  | { state: 'void'; reason: PairingEnd }

const PAIRING_ENDS: readonly string[] = [
  'expired',
  'attempts',
  'rejected',
  'closed',
  'replaced',
  'stopped',
]

/** A pairing state as a host reports it, checked where it crosses a process. */
export function isPairingState(value: unknown): value is PairingState {
  if (typeof value !== 'object' || value === null) return false
  const pairing = value as Record<string, unknown>
  switch (pairing.state) {
    case 'waiting':
      return typeof pairing.link === 'string' && typeof pairing.expiresAt === 'number'
    case 'confirm': {
      const device = pairing.device as Record<string, unknown> | null
      const codeValid =
        pairing.code === undefined ||
        (typeof pairing.code === 'string' && /^\d{6}$/.test(pairing.code))
      const attemptValid = pairing.attempt === undefined || isPairingAttempt(pairing.attempt)
      return (
        codeValid &&
        attemptValid &&
        typeof device === 'object' &&
        device !== null &&
        ['name', 'model', 'kind', 'platform'].every((key) => typeof device[key] === 'string') &&
        typeof device.known === 'boolean'
      )
    }
    case 'added':
      return typeof (pairing.device as { id?: unknown } | null)?.id === 'string'
    case 'void':
      return PAIRING_ENDS.includes(pairing.reason as string)
    default:
      return false
  }
}
