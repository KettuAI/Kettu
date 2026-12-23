// Canonical IP and hostname classification shared across main, remote-host, and browser guards.
// Pure ES2025 with no Node.js or DOM globals so it runs identically in every runtime.

export type HostAddressKind =
  | 'loopback'
  | 'unspecified'
  | 'private-lan'
  | 'link-local'
  | 'cgnat'
  | 'special'
  | 'private-hostname'
  | 'public'
  | 'hostname'
  | 'invalid'

export interface ClassifiedHost {
  readonly kind: HostAddressKind
  /** Canonical IPv4 or IPv6 literal when the input parsed as an IP literal, else null. */
  readonly canonicalIp: string | null
  /** Address family of `canonicalIp`, or null for hostnames and invalid inputs. */
  readonly family: 4 | 6 | null
  /** True when an IPv6 literal included an RFC 4007 zone identifier (e.g. `%en0`). */
  readonly hasZone: boolean
  /** True when the input was wrapped in `[` and `]` brackets. */
  readonly bracketed: boolean
  /** True when an IPv6 literal used a deprecated/non-mapped IPv4 embedding prefix. */
  readonly nonStandardIpv4Embedding: boolean
}

const INVALID_HOST: ClassifiedHost = {
  kind: 'invalid',
  canonicalIp: null,
  family: null,
  hasZone: false,
  bracketed: false,
  nonStandardIpv4Embedding: false,
}

const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/
const HOST_LABEL_RE = /^[a-z0-9_-]{1,63}$/
const NUMERIC_OR_HEX_LABEL_RE = /^(?:\d+|0x[0-9a-f]*)$/
// ASCII control characters and whitespace are never valid in hostnames or IP literals.
// eslint-disable-next-line no-control-regex -- intentionally rejects control characters in host input
const CONTROL_OR_SPACE_RE = /[\u0000-\u0020\u007f]/
// Private, local, and non-delegated intranet DNS suffixes that never name a public internet host.
const PRIVATE_DNS_SUFFIXES: ReadonlySet<string> = new Set([
  'local',
  'internal',
  'localdomain',
  'lan',
  'home',
  'corp',
  'intranet',
  'private',
  'localnet',
  'test',
])
// Special-use non-public DNS suffixes (RFC 3172, RFC 6761, RFC 7686, RFC 9476).
// `home.arpa` (RFC 8375) is handled separately as a private residential LAN hostname.
const SPECIAL_USE_DNS_SUFFIXES: ReadonlySet<string> = new Set(['arpa', 'onion', 'invalid', 'alt'])

function parseIpv4Part(part: string): number | null {
  if (part.length === 0) return null
  if (part.startsWith('0x')) {
    const digits = part.slice(2)
    if (digits.length === 0 || !/^[0-9a-f]+$/.test(digits)) return null
    const trimmed = digits.replace(/^0+/, '') || '0'
    if (trimmed.length > 8) return null
    return Number.parseInt(trimmed, 16)
  }
  if (part.length > 1 && part.startsWith('0')) {
    if (!/^[0-7]+$/.test(part)) return null
    const trimmed = part.replace(/^0+/, '') || '0'
    if (trimmed.length > 11) return null
    const value = Number.parseInt(trimmed, 8)
    return value <= 0xffffffff ? value : null
  }
  if (!/^(?:0|[1-9][0-9]*)$/.test(part)) return null
  if (part.length > 10) return null
  const value = Number.parseInt(part, 10)
  return value <= 0xffffffff ? value : null
}

/**
 * Parses standard dotted-quad and legacy/shorthand IPv4 forms (`127.1`, `0177.0.0.1`,
 * `0x7f000001`, `2130706433`) matching WHATWG URL and `inet_aton` rules.
 */
function parseIpv4Octets(text: string): [number, number, number, number] | null {
  const body =
    text.length > 1 && text.endsWith('.') && !text.endsWith('..') ? text.slice(0, -1) : text
  const parts = body.split('.')
  if (parts.length < 1 || parts.length > 4) return null
  const nums: number[] = []
  for (const part of parts) {
    const parsed = parseIpv4Part(part)
    if (parsed === null) return null
    nums.push(parsed)
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i]! > 255) return null
  }
  const last = nums[nums.length - 1]!
  if (nums.length === 4) {
    if (last > 255) return null
    return [nums[0]!, nums[1]!, nums[2]!, last]
  }
  if (nums.length === 3) {
    if (last > 0xffff) return null
    return [nums[0]!, nums[1]!, (last >>> 8) & 0xff, last & 0xff]
  }
  if (nums.length === 2) {
    if (last > 0xffffff) return null
    return [nums[0]!, (last >>> 16) & 0xff, (last >>> 8) & 0xff, last & 0xff]
  }
  return [(last >>> 24) & 0xff, (last >>> 16) & 0xff, (last >>> 8) & 0xff, last & 0xff]
}

/** Strict 4-octet decimal dotted-quad parser used for IPv6 embedded IPv4 suffixes (RFC 4291). */
export function parseStrictDottedIpv4(text: string): [number, number, number, number] | null {
  const parts = text.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null
    const value = Number.parseInt(part, 10)
    if (value > 255) return null
    octets.push(value)
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

function parseHexGroups(part: string): number[] | null {
  if (part === '') return []
  const segments = part.split(':')
  const groups: number[] = []
  for (const seg of segments) {
    if (!HEX_GROUP_RE.test(seg)) return null
    groups.push(Number.parseInt(seg, 16))
  }
  return groups
}

export function parseIpv6(text: string): { groups: number[]; hasZone: boolean } | null {
  if (!text.includes(':')) return null
  let addr = text
  let hasZone = false
  const pct = text.indexOf('%')
  if (pct >= 0) {
    const zone = text.slice(pct + 1)
    if (zone.length === 0 || zone.includes('%')) return null
    addr = text.slice(0, pct)
    hasZone = true
  }

  let prefix = addr
  let v4Groups: number[] = []
  let expectedPrefixGroups = 8

  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':')
    if (lastColon < 0) return null
    const octets = parseStrictDottedIpv4(addr.slice(lastColon + 1))
    if (octets === null) return null
    v4Groups = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]]
    expectedPrefixGroups = 6
    const before = addr.slice(0, lastColon + 1)
    prefix = before.endsWith('::') ? before : addr.slice(0, lastColon)
  }

  const halves = prefix.split('::')
  if (halves.length > 2) return null

  if (halves.length === 1) {
    if (prefix === '') return null
    const parsed = parseHexGroups(halves[0]!)
    if (parsed === null || parsed.length !== expectedPrefixGroups) return null
    return { groups: [...parsed, ...v4Groups], hasZone }
  }

  const left = parseHexGroups(halves[0]!)
  const right = parseHexGroups(halves[1]!)
  if (left === null || right === null) return null
  const missing = expectedPrefixGroups - (left.length + right.length)
  if (missing < 1) return null
  return {
    groups: [...left, ...new Array<number>(missing).fill(0), ...right, ...v4Groups],
    hasZone,
  }
}

/** Formats 8 16-bit IPv6 groups in RFC 5952 canonical lowercase compressed form. */
function formatIpv6Canonical(groups: readonly number[]): string {
  let bestStart = -1
  let bestLen = 0
  let curStart = -1
  let curLen = 0

  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
      if (curStart < 0) curStart = i
      curLen++
      if (curLen > bestLen) {
        bestStart = curStart
        bestLen = curLen
      }
    } else {
      curStart = -1
      curLen = 0
    }
  }

  if (bestLen < 2) {
    return groups.map((g) => g.toString(16)).join(':')
  }

  const before = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(':')
  const after = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(':')
  return `${before}::${after}`
}

function classifyIpv4Octets(
  octets: readonly [number, number, number, number],
): Exclude<HostAddressKind, 'hostname' | 'private-hostname' | 'invalid'> {
  const [a, b, c] = octets
  if (a === 0) return 'unspecified'
  if (a === 127) return 'loopback'
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'private-lan'
  }
  if (a === 169 && b === 254) return 'link-local'
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat'
  if (a === 192 && b === 0 && c === 0) return 'special'
  if (a >= 224) return 'special'
  return 'public'
}

function classifyIpv6Groups(
  groups: readonly number[],
  hasZone: boolean,
  bracketed: boolean,
): ClassifiedHost {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ]

  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0) {
    if (g7 === 0) {
      return {
        kind: 'unspecified',
        canonicalIp: '::',
        family: 6,
        hasZone,
        bracketed,
        nonStandardIpv4Embedding: false,
      }
    }
    if (g7 === 1) {
      return {
        kind: 'loopback',
        canonicalIp: '::1',
        family: 6,
        hasZone,
        bracketed,
        nonStandardIpv4Embedding: false,
      }
    }
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96): classify and canonicalize to the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const octets: [number, number, number, number] = [
      (g6 >>> 8) & 0xff,
      g6 & 0xff,
      (g7 >>> 8) & 0xff,
      g7 & 0xff,
    ]
    return {
      kind: classifyIpv4Octets(octets),
      canonicalIp: octets.join('.'),
      family: 4,
      hasZone,
      bracketed,
      nonStandardIpv4Embedding: false,
    }
  }

  // Deprecated IPv4-compatible (::/96), SIIT IPv4-translated (::ffff:0:0:0/96), and NAT64
  // well-known prefix (64:ff9b::/96): treat embedded loopback/unspecified accordingly and all
  // other targets as special so they cannot bypass private-network or LAN-only guards.
  const isIpv4Compatible = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0
  const isIpv4Translated = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0
  const isNat64 = g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0
  if (isIpv4Compatible || isIpv4Translated || isNat64) {
    const octets: [number, number, number, number] = [
      (g6 >>> 8) & 0xff,
      g6 & 0xff,
      (g7 >>> 8) & 0xff,
      g7 & 0xff,
    ]
    const embeddedKind = classifyIpv4Octets(octets)
    const kind: HostAddressKind =
      embeddedKind === 'loopback' || embeddedKind === 'unspecified' ? embeddedKind : 'special'
    return {
      kind,
      canonicalIp: formatIpv6Canonical(groups),
      family: 6,
      hasZone,
      bracketed,
      nonStandardIpv4Embedding: true,
    }
  }

  const canonicalIp = formatIpv6Canonical(groups)

  // RFC 4193 Unique Local Address (fc00::/7).
  if ((g0 & 0xfe00) === 0xfc00) {
    return {
      kind: 'private-lan',
      canonicalIp,
      family: 6,
      hasZone,
      bracketed,
      nonStandardIpv4Embedding: false,
    }
  }

  // RFC 4291 Link-Local unicast (fe80::/10).
  if ((g0 & 0xffc0) === 0xfe80) {
    return {
      kind: 'link-local',
      canonicalIp,
      family: 6,
      hasZone,
      bracketed,
      nonStandardIpv4Embedding: false,
    }
  }

  // Multicast (ff00::/8), deprecated site-local (fec0::/10), RFC 8215 local-use NAT64
  // (64:ff9b:1::/48), and RFC 6666 discard-only (100::/64).
  if (
    (g0 & 0xff00) === 0xff00 ||
    (g0 & 0xffc0) === 0xfec0 ||
    (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) ||
    (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0)
  ) {
    return {
      kind: 'special',
      canonicalIp,
      family: 6,
      hasZone,
      bracketed,
      nonStandardIpv4Embedding: false,
    }
  }

  return {
    kind: 'public',
    canonicalIp,
    family: 6,
    hasZone,
    bracketed,
    nonStandardIpv4Embedding: false,
  }
}

/** Lowercases a hostname and strips outer IPv6 brackets and a single trailing DNS root dot. */
export function normalizeHostName(raw: string): string {
  let host = raw.toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  if (host.length > 1 && host.endsWith('.') && !host.endsWith('..')) {
    host = host.slice(0, -1)
  }
  return host
}

/**
 * Classifies a raw hostname or IP literal (including shorthand IPv4, expanded IPv6, IPv4-mapped
 * IPv6, bracketed IPv6, zone IDs, and `localhost` / `*.localhost` with optional trailing dot).
 */
export function classifyHost(raw: string): ClassifiedHost {
  if (raw.length === 0 || raw.length > 255 || CONTROL_OR_SPACE_RE.test(raw)) {
    return INVALID_HOST
  }

  let lower = raw.toLowerCase()
  let bracketed = false
  if (lower.startsWith('[')) {
    if (!lower.endsWith(']')) return INVALID_HOST
    lower = lower.slice(1, -1)
    if (lower.includes('[') || lower.includes(']')) return INVALID_HOST
    bracketed = true
  } else if (lower.includes('[') || lower.includes(']')) {
    return INVALID_HOST
  }

  if (lower.includes(':')) {
    const parsedV6 = parseIpv6(lower)
    if (parsedV6 === null) return INVALID_HOST
    return classifyIpv6Groups(parsedV6.groups, parsedV6.hasZone, bracketed)
  }

  // Brackets are valid only around IPv6 literals.
  if (bracketed || lower.includes('%')) return INVALID_HOST

  const octets = parseIpv4Octets(lower)
  if (octets !== null) {
    return {
      kind: classifyIpv4Octets(octets),
      canonicalIp: octets.join('.'),
      family: 4,
      hasZone: false,
      bracketed: false,
      nonStandardIpv4Embedding: false,
    }
  }

  const host =
    lower.length > 1 && lower.endsWith('.') && !lower.endsWith('..') ? lower.slice(0, -1) : lower
  if (host.length === 0 || host.length > 253) return INVALID_HOST
  const labels = host.split('.')
  if (!labels.every((label) => HOST_LABEL_RE.test(label))) return INVALID_HOST

  // Any remaining input whose final label is purely numeric or hex is a malformed IPv4 literal.
  const lastLabel = labels[labels.length - 1]!
  if (NUMERIC_OR_HEX_LABEL_RE.test(lastLabel)) return INVALID_HOST

  if (host === 'localhost' || host.endsWith('.localhost')) {
    return {
      kind: 'loopback',
      canonicalIp: null,
      family: null,
      hasZone: false,
      bracketed: false,
      nonStandardIpv4Embedding: false,
    }
  }

  if (host === 'home.arpa' || host.endsWith('.home.arpa')) {
    return {
      kind: 'private-hostname',
      canonicalIp: null,
      family: null,
      hasZone: false,
      bracketed: false,
      nonStandardIpv4Embedding: false,
    }
  }

  if (SPECIAL_USE_DNS_SUFFIXES.has(lastLabel)) {
    return {
      kind: 'special',
      canonicalIp: null,
      family: null,
      hasZone: false,
      bracketed: false,
      nonStandardIpv4Embedding: false,
    }
  }

  if (labels.length === 1 || PRIVATE_DNS_SUFFIXES.has(lastLabel)) {
    return {
      kind: 'private-hostname',
      canonicalIp: null,
      family: null,
      hasZone: false,
      bracketed: false,
      nonStandardIpv4Embedding: false,
    }
  }

  return {
    kind: 'hostname',
    canonicalIp: null,
    family: null,
    hasZone: false,
    bracketed: false,
    nonStandardIpv4Embedding: false,
  }
}

/** True when `raw` denotes a loopback IP literal or `localhost` / `*.localhost` hostname. */
export function isLoopbackHostLike(raw: string): boolean {
  return classifyHost(raw).kind === 'loopback'
}

/** True when `raw` denotes a loopback or unspecified (`0.0.0.0/8`, `::`) local host. */
export function isLoopbackOrUnspecifiedHost(raw: string): boolean {
  const { kind } = classifyHost(raw)
  return kind === 'loopback' || kind === 'unspecified'
}

/**
 * True when `raw` parses as a public IPv4 or IPv6 literal (excluding loopback, unspecified,
 * private LAN, link-local, CGNAT, special-use, zone-scoped, and non-standard IPv4-embedded forms).
 */
export function isPublicIpAddress(raw: string): boolean {
  const classified = classifyHost(raw)
  return (
    classified.kind === 'public' &&
    classified.canonicalIp !== null &&
    !classified.hasZone &&
    !classified.nonStandardIpv4Embedding
  )
}

/**
 * True when `raw` is a private, loopback, unspecified, link-local, CGNAT, special-use, or
 * private/unqualified DNS host. Returns `false` for invalid hosts so malformed page origins are
 * never elevated to local trust.
 */
export function isPrivateNetworkHost(raw: string): boolean {
  const { kind } = classifyHost(raw)
  return (
    kind === 'loopback' ||
    kind === 'unspecified' ||
    kind === 'private-lan' ||
    kind === 'link-local' ||
    kind === 'cgnat' ||
    kind === 'special' ||
    kind === 'private-hostname'
  )
}
