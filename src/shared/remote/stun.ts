// RFC 5389 STUN Binding wire codec, URL endpoint parser, and environment override parser.
// Pure cross-platform TypeScript (Uint8Array / DataView) with zero Node.js imports and ZERO TURN.

import { normalizeStunUrl } from './p2p'

export const STUN_BINDING_REQUEST = 0x0001
export const STUN_BINDING_RESPONSE = 0x0101
export const STUN_MAGIC_COOKIE = 0x2112a442
export const STUN_HEADER_BYTES = 20
export const STUN_TX_ID_BYTES = 12

const ATTR_MAPPED_ADDRESS = 0x0001
const ATTR_CHANGED_ADDRESS = 0x0005
const ATTR_XOR_MAPPED_ADDRESS = 0x0020
const ATTR_OTHER_ADDRESS = 0x802c

const FAMILY_IPV4 = 0x01
const FAMILY_IPV6 = 0x02

/** Maximum custom STUN endpoints parsed from `KETTU_STUN_URLS`. */
export const MAX_ENV_STUN_URLS = 8

export interface StunMappedAddress {
  family: 'ipv4' | 'ipv6'
  ip: string
  port: number
}

export interface StunBindingResult {
  mapped: StunMappedAddress
  /** Optional alternate server endpoint advertised via RFC 5780 OTHER-ADDRESS / CHANGED-ADDRESS. */
  other?: StunMappedAddress
}

export interface StunEndpoint {
  /** Canonical `stun:...` or `stuns:...` URL. */
  url: string
  scheme: 'stun' | 'stuns'
  /** Unbracketed hostname, IPv4 literal, or IPv6 literal. */
  host: string
  port: number
  ipv6Literal: boolean
}

/** Builds a 20-byte RFC 5389 STUN Binding Request with a 12-byte transaction ID. */
export function createStunBindingRequest(txId?: Uint8Array): {
  packet: Uint8Array
  txId: Uint8Array
} {
  const id =
    txId && txId.byteLength === STUN_TX_ID_BYTES
      ? txId.slice()
      : crypto.getRandomValues(new Uint8Array(STUN_TX_ID_BYTES))
  const packet = new Uint8Array(STUN_HEADER_BYTES)
  const view = new DataView(packet.buffer)
  view.setUint16(0, STUN_BINDING_REQUEST, false)
  view.setUint16(2, 0, false)
  view.setUint32(4, STUN_MAGIC_COOKIE, false)
  packet.set(id, 8)
  return { packet, txId: id }
}

function formatIpv4(bytes: Uint8Array): string {
  return `${bytes[0]!}.${bytes[1]!}.${bytes[2]!}.${bytes[3]!}`
}

function formatIpv6(bytes: Uint8Array): string {
  const groups: string[] = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  for (let i = 0; i < 16; i += 2) {
    groups.push(view.getUint16(i, false).toString(16))
  }
  return groups.join(':')
}

function parseAddressAttribute(
  value: Uint8Array,
  xor: boolean,
  header: Uint8Array,
): StunMappedAddress | null {
  if (value.byteLength < 4) return null
  const family = value[1]!
  const rawPort = (value[2]! << 8) | value[3]!
  const port = xor ? rawPort ^ (STUN_MAGIC_COOKIE >>> 16) : rawPort
  if (port <= 0 || port > 65535) return null

  if (family === FAMILY_IPV4) {
    if (value.byteLength < 8) return null
    const addr = value.slice(4, 8)
    if (xor) {
      for (let i = 0; i < 4; i++) addr[i] = addr[i]! ^ header[4 + i]!
    }
    return { family: 'ipv4', ip: formatIpv4(addr), port }
  }

  if (family === FAMILY_IPV6) {
    if (value.byteLength < 20) return null
    const addr = value.slice(4, 20)
    if (xor) {
      for (let i = 0; i < 16; i++) addr[i] = addr[i]! ^ header[4 + i]!
    }
    return { family: 'ipv6', ip: formatIpv6(addr), port }
  }

  return null
}

/**
 * Parses and authenticates an RFC 5389 STUN Binding Success Response against `expectedTxId`.
 * Returns null for non-STUN packets, error responses, truncated attributes, or mismatched txIds.
 */
export function parseStunBindingResponse(
  packet: Uint8Array,
  expectedTxId: Uint8Array,
): StunBindingResult | null {
  if (packet.byteLength < STUN_HEADER_BYTES || expectedTxId.byteLength !== STUN_TX_ID_BYTES) {
    return null
  }
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength)
  const msgType = view.getUint16(0, false)
  const msgLen = view.getUint16(2, false)
  const cookie = view.getUint32(4, false)
  if (msgType !== STUN_BINDING_RESPONSE || cookie !== STUN_MAGIC_COOKIE) return null
  if ((msgLen & 3) !== 0 || STUN_HEADER_BYTES + msgLen > packet.byteLength) return null

  let diff = 0
  for (let i = 0; i < STUN_TX_ID_BYTES; i++) {
    diff |= packet[8 + i]! ^ expectedTxId[i]!
  }
  if (diff !== 0) return null

  const header = packet.subarray(0, STUN_HEADER_BYTES)
  const end = STUN_HEADER_BYTES + msgLen
  let offset = STUN_HEADER_BYTES
  let xorMapped: StunMappedAddress | null = null
  let plainMapped: StunMappedAddress | null = null
  let otherAddr: StunMappedAddress | null = null
  let changedAddr: StunMappedAddress | null = null

  while (offset + 4 <= end) {
    const attrType = view.getUint16(offset, false)
    const attrLen = view.getUint16(offset + 2, false)
    const valueStart = offset + 4
    const valueEnd = valueStart + attrLen
    if (valueEnd > end) return null
    const attrValue = packet.subarray(valueStart, valueEnd)

    if (attrType === ATTR_XOR_MAPPED_ADDRESS && !xorMapped) {
      xorMapped = parseAddressAttribute(attrValue, true, header)
    } else if (attrType === ATTR_MAPPED_ADDRESS && !plainMapped) {
      plainMapped = parseAddressAttribute(attrValue, false, header)
    } else if (attrType === ATTR_OTHER_ADDRESS && !otherAddr) {
      otherAddr = parseAddressAttribute(attrValue, false, header)
    } else if (attrType === ATTR_CHANGED_ADDRESS && !changedAddr) {
      changedAddr = parseAddressAttribute(attrValue, false, header)
    }

    const paddedLen = (attrLen + 3) & ~3
    offset = valueStart + paddedLen
  }

  const mapped = xorMapped ?? plainMapped
  if (!mapped) return null
  const other = otherAddr ?? changedAddr ?? undefined
  return other ? { mapped, other } : { mapped }
}

/** Parses a STUN entry (`host:port` or `stun(s):host:port`) into host and port components. */
export function parseStunEndpoint(rawUrl: string): StunEndpoint | null {
  const normalized = normalizeStunUrl(rawUrl)
  if (!normalized) return null
  const colonIdx = normalized.indexOf(':')
  const scheme = normalized.slice(0, colonIdx).toLowerCase() === 'stuns' ? 'stuns' : 'stun'
  const body = normalized.slice(colonIdx + 1)

  if (body.startsWith('[')) {
    const close = body.indexOf(']')
    if (close <= 1) return null
    const host = body.slice(1, close)
    const portStr = body[close + 1] === ':' ? body.slice(close + 2) : '3478'
    const port = Number(portStr)
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      url: `stun${scheme === 'stuns' ? 's' : ''}:[${host}]:${port}`,
      scheme,
      host,
      port,
      ipv6Literal: true,
    }
  }

  const lastColon = body.lastIndexOf(':')
  const host = lastColon > 0 ? body.slice(0, lastColon) : body
  const port = lastColon > 0 ? Number(body.slice(lastColon + 1)) : 3478
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    url: `${scheme}:${host}:${port}`,
    scheme,
    host,
    port,
    ipv6Literal: false,
  }
}

/**
 * Resolves STUN entries advertised by a self-hosted relay's `GET /v1` (`RelayInfo.stun`),
 * supporting both full `host:port` / `stun:host:port` entries and port-only `:3478` shorthands
 * resolved against `relayOriginUrl`. Strictly strips any TURN or invalid entries.
 */
export function resolveRelayStunUrls(
  entries: readonly unknown[] | undefined,
  relayOriginUrl: string,
  max = MAX_ENV_STUN_URLS,
): string[] {
  if (!Array.isArray(entries) || entries.length === 0) return []
  const parsedOrigin = URL.parse(relayOriginUrl)
  const relayHostname = parsedOrigin?.hostname ?? ''
  const out: string[] = []
  const seen = new Set<string>()

  for (const item of entries) {
    if (out.length >= max) break
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    let candidate = trimmed
    const portOnly = /^(?:(stuns?):)?(:\d{1,5})$/i.exec(trimmed)
    if (portOnly) {
      if (!relayHostname) continue
      const hostPart =
        relayHostname.includes(':') && !relayHostname.startsWith('[')
          ? `[${relayHostname}]`
          : relayHostname
      const prefix = portOnly[1] ? `${portOnly[1].toLowerCase()}:` : ''
      candidate = `${prefix}${hostPart}${portOnly[2]!}`
    }
    const normalized = normalizeStunUrl(candidate)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}

/** Parses comma- or whitespace-separated STUN URLs (e.g. `KETTU_STUN_URLS`), rejecting TURN. */
export function parseEnvStunUrls(raw: string | undefined): string[] {
  if (!raw || typeof raw !== 'string') return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const part of raw.split(/[,\s]+/)) {
    if (out.length >= MAX_ENV_STUN_URLS) break
    if (!part) continue
    const normalized = normalizeStunUrl(part)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(normalized)
  }
  return out
}
