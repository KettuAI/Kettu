// Peer-to-peer WebRTC DataChannel signaling, anti-abuse guards, multi-STUN NAT diagnostics,
// single-RTCPeerConnection dual-channel lifecycle (`kettu` + `kettu-data`), and backoff.
// Runs across desktop, daemon, and browsers with zero Node.js imports and ZERO TURN servers.

import { dataChannelTransport, type DataChannelLike } from './datachannel-transport'
import { parseSignedRegionList, type SignedRegionList } from './relay-regions'
import type { P2pLinkStatus } from './sessions'
import type { Transport } from './transport'

/** Welcome feature advertised by a host that answers P2P control-channel offers. */
export const P2P_FEATURE = 'p2p'

/** Welcome feature advertised by a host that accepts `kettu-data` DataChannels for Data Lanes. */
export const P2P_DATA_FEATURE = 'p2p-data'

/** Ordered DataChannel label for Control Lane traffic. */
export const P2P_LABEL = 'kettu' as const

/** Ordered DataChannel label for independent Data Lane (`role: 'data'`) traffic. */
export const P2P_DATA_LABEL = 'kettu-data' as const

export type P2pChannelLabel = typeof P2P_LABEL | typeof P2P_DATA_LABEL

/** Maximum SDP length accepted on signaling messages (16 KiB). */
export const MAX_P2P_SDP = 16 * 1024

/** Maximum ICE candidates accepted per peer attempt. */
export const MAX_P2P_CANDIDATES = 64

/** Outbound candidate slots reserved for server/peer-reflexive (`srflx` / `prflx`) candidates. */
export const RESERVED_REFLEXIVE_CANDIDATES = 8

/** Maximum byte/character length of a single ICE candidate string. */
export const MAX_P2P_CANDIDATE = 512

/** Timeout waiting for a DataChannel to open during a P2P punch (15 s). */
export const P2P_OPEN_TIMEOUT_MS = 15_000

/** Host per-device signaling rate limit: maximum offers accepted per rolling window. */
export const P2P_RATE_LIMIT_MAX = 6

/** Host per-device signaling rate-limit window (60 s). */
export const P2P_RATE_LIMIT_WINDOW_MS = 60_000

/** Default client backoff bounds after failed P2P punches. */
export const P2P_BACKOFF_BASE_MS = 2_000
export const P2P_BACKOFF_MAX_MS = 60_000

/** Maximum STUN servers selected for ICE gathering (top 2-3 distinct endpoints; ZERO TURN). */
export const MAX_P2P_STUN_SERVERS = 3

const MAX_ID = 64
const MAX_MID = 64
const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** Structured failure reason surfaced when a P2P punch fails or is rejected. */
export type P2pFailureReason =
  | 'symmetric_nat'
  | 'udp_blocked'
  | 'timeout'
  | 'ice_failed'
  | 'rate_limited'
  | 'unsupported'
  | 'closed'

const P2P_FAILURE_REASONS: ReadonlySet<string> = new Set<P2pFailureReason>([
  'symmetric_nat',
  'udp_blocked',
  'timeout',
  'ice_failed',
  'rate_limited',
  'unsupported',
  'closed',
])

export function isP2pFailureReason(value: unknown): value is P2pFailureReason {
  return typeof value === 'string' && P2P_FAILURE_REASONS.has(value)
}

/** Error thrown when a P2P punch fails, carrying its NAT diagnosis reason. */
export class P2pPunchError extends Error {
  constructor(
    readonly reason: P2pFailureReason,
    message?: string,
  ) {
    super(message ?? `Peer-to-peer connection failed (${reason})`)
    this.name = 'P2pPunchError'
  }
}

/** Minimal `RTCPeerConnection` surface shared by browsers and `node-datachannel/polyfill`. */
export interface RtcSessionDescription {
  type: 'offer' | 'answer'
  sdp: string
}

export interface RtcIceCandidateInit {
  candidate: string
  sdpMid?: string | null
}

export interface RtcIceServer {
  urls: string | string[]
}

export interface RtcConfig {
  iceServers: RtcIceServer[]
}

export interface RtcPeerConnection {
  readonly connectionState?: string
  readonly iceConnectionState?: string
  readonly localDescription: RtcSessionDescription | null
  onicecandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null
  ondatachannel: ((event: { channel: DataChannelLike }) => void) | null
  onconnectionstatechange: ((event: unknown) => void) | null
  oniceconnectionstatechange?: ((event: unknown) => void) | null
  createDataChannel(label: string, options?: { ordered?: boolean }): DataChannelLike
  createOffer(): Promise<RtcSessionDescription>
  createAnswer(): Promise<RtcSessionDescription>
  setLocalDescription(description?: RtcSessionDescription): Promise<void>
  setRemoteDescription(description: RtcSessionDescription): Promise<void>
  addIceCandidate(candidate: RtcIceCandidateInit): Promise<void>
  close(): void
}

export type RtcFactory = (config: RtcConfig) => RtcPeerConnection

export type PreProbedNatKind = 'cone' | 'symmetric_nat' | 'udp_blocked' | 'unknown'

export interface PreparedPeerStun {
  stun: readonly string[]
  nat?: PreProbedNatKind
}

export interface PeerSystem {
  create: RtcFactory
  /** Returns candidate STUN server URLs (NEVER TURN). */
  stun(): readonly string[]
  /** Optional pre-flight UDP STUN probe returning RTT-ranked STUN URLs and NAT classification. */
  prepare?(): Promise<PreparedPeerStun>
  /** Optional verified Ed25519-signed region list forwarded to unauthenticated peers on offer. */
  signedRegions?(): SignedRegionList | null
  /** Optional hook allowing a responder host to verify & ingest a peer-forwarded region list. */
  ingestSignedRegions?(regions: SignedRegionList): Promise<void>
}

/** Encrypted signaling messages exchanged on the Control Lane. */
export type P2pMessage =
  | { type: 'p2p.offer'; id: string; sdp: string; regions?: SignedRegionList }
  | { type: 'p2p.answer'; id: string; sdp: string }
  | { type: 'p2p.candidate'; id: string; candidate: string; mid: string }
  | { type: 'p2p.close'; id: string; reason?: P2pFailureReason }

/**
 * Validates that an SDP carries exactly one `m=application` data section and zero audio/video/other
 * media sections. Prevents signaling abuse or media-track injection.
 */
export function onlyDataSection(sdp: string): boolean {
  if (sdp.length === 0 || sdp.length > MAX_P2P_SDP) return false
  const lines = sdp.split(/\r?\n/)
  let mediaSections = 0
  let hasApplication = false
  for (const line of lines) {
    if (!line.startsWith('m=')) continue
    mediaSections++
    if (/^m=application\s+/i.test(line)) {
      hasApplication = true
    } else {
      return false
    }
  }
  return mediaSections === 1 && hasApplication
}

function isAllowedLabel(label: unknown): label is P2pChannelLabel {
  return label === P2P_LABEL || label === P2P_DATA_LABEL
}

/** True when `value` carries a `p2p.*` signaling type (valid or not, so hosts drop malformed ones). */
export function isP2pMessage(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const { type } = value as { type?: unknown }
  return typeof type === 'string' && type.startsWith('p2p.')
}

/** Parses and validates a `p2p.*` signaling message; returns null for non-P2P or malformed input. */
export function parseP2p(value: unknown): P2pMessage | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const { type, id } = record
  if (typeof type !== 'string' || !type.startsWith('p2p.')) return null
  if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID || !SAFE_ID_RE.test(id)) {
    return null
  }
  switch (type) {
    case 'p2p.offer': {
      const { sdp } = record
      if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_P2P_SDP) return null
      if (!onlyDataSection(sdp)) return null
      const regions =
        record.regions !== undefined ? parseSignedRegionList(record.regions) : undefined
      if (record.regions !== undefined && !regions) return null
      return regions ? { type, id, sdp, regions } : { type, id, sdp }
    }
    case 'p2p.answer': {
      const { sdp } = record
      if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_P2P_SDP) return null
      if (!onlyDataSection(sdp)) return null
      return { type, id, sdp }
    }
    case 'p2p.candidate': {
      const { candidate, mid } = record
      if (
        typeof candidate !== 'string' ||
        candidate.length > MAX_P2P_CANDIDATE ||
        typeof mid !== 'string' ||
        mid.length > MAX_MID
      ) {
        return null
      }
      return { type, id, candidate, mid }
    }
    case 'p2p.close': {
      const reason = isP2pFailureReason(record.reason) ? record.reason : undefined
      return reason ? { type, id, reason } : { type, id }
    }
    default:
      return null
  }
}

const BARE_STUN_RE = /^(?:[a-z0-9.-]{1,253}|\[[0-9a-fA-F:.]{2,45}\]):(\d{1,5})$/

/**
 * Normalizes a STUN server entry from either signed `RegionList.stun` (`host:port`) or a `stun:` /
 * `stuns:` URL into a valid WebRTC `stun(s):...` URL. Strictly rejects TURN and non-STUN schemes.
 */
export function normalizeStunUrl(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 256 || /\s/.test(trimmed) || trimmed.includes('@')) {
    return null
  }
  if (/^stuns?:/i.test(trimmed)) {
    const scheme = trimmed.slice(0, trimmed.indexOf(':') + 1).toLowerCase()
    const body = trimmed.slice(scheme.length).split(/[/?#]/, 1)[0] ?? ''
    if (body.length === 0) return null
    return `${scheme}${body}`
  }
  // Reject any other explicit URI scheme (e.g. `turn:`, `turns:`, `http:`, `ws:`).
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !BARE_STUN_RE.test(trimmed)) {
    return null
  }
  const match = BARE_STUN_RE.exec(trimmed)
  if (!match) return null
  const port = Number(match[1])
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null
  return `stun:${trimmed}`
}

/** True when `url` is a valid STUN server entry (`host:port` or `stun:` / `stuns:`). Strictly rejects TURN. */
export function isStunUrl(url: string): boolean {
  return normalizeStunUrl(url) !== null
}

function stunHostKey(url: string): { host: string; key: string; ipv6: boolean } {
  const body = url
    .trim()
    .replace(/^stuns?:/i, '')
    .split(/[/?#]/, 1)[0]!
    .toLowerCase()
  if (body.startsWith('[')) {
    const close = body.indexOf(']')
    const host = close > 0 ? body.slice(1, close) : body
    return { host, key: body, ipv6: true }
  }
  const colon = body.lastIndexOf(':')
  const host = colon > 0 ? body.slice(0, colon) : body
  return { host, key: body, ipv6: false }
}

/**
 * Selects up to `max` (default 3) distinct STUN servers from a signed region list.
 * Strictly strips any non-STUN (e.g., TURN) URLs, normalizes bare `host:port` entries to
 * `stun:host:port`, ranks by optional RTT, and favors distinct hosts (mixing IPv4/hostname and
 * IPv6 endpoints when available) to enable multi-STUN NAT diagnostics.
 */
export function selectStunServers(
  urls: readonly string[],
  options?: { max?: number; rtt?: (url: string) => number | null },
): string[] {
  const max = Math.max(1, Math.min(options?.max ?? MAX_P2P_STUN_SERVERS, 4))
  const seenKeys = new Set<string>()
  const candidates: {
    url: string
    host: string
    ipv6: boolean
    rtt: number | null
    order: number
  }[] = []

  for (let i = 0; i < urls.length; i++) {
    const raw = urls[i]
    if (typeof raw !== 'string') continue
    const normalized = normalizeStunUrl(raw)
    if (!normalized) continue
    const parsed = stunHostKey(normalized)
    if (seenKeys.has(parsed.key)) continue
    seenKeys.add(parsed.key)
    const rtt = options?.rtt?.(normalized) ?? options?.rtt?.(raw) ?? null
    candidates.push({
      url: normalized,
      host: parsed.host,
      ipv6: parsed.ipv6,
      rtt: typeof rtt === 'number' && Number.isFinite(rtt) && rtt >= 0 ? rtt : null,
      order: i,
    })
  }

  if (candidates.length <= max) {
    return candidates
      .sort((a, b) => {
        if (a.rtt !== null && b.rtt !== null && a.rtt !== b.rtt) return a.rtt - b.rtt
        if (a.rtt !== null && b.rtt === null) return -1
        if (a.rtt === null && b.rtt !== null) return 1
        return a.order - b.order
      })
      .map((c) => c.url)
  }

  candidates.sort((a, b) => {
    if (a.rtt !== null && b.rtt !== null && a.rtt !== b.rtt) return a.rtt - b.rtt
    if (a.rtt !== null && b.rtt === null) return -1
    if (a.rtt === null && b.rtt !== null) return 1
    return a.order - b.order
  })

  const picked: typeof candidates = []
  const usedHosts = new Set<string>()
  // First pass: prefer distinct hosts, reserving a slot for IPv6 if present and IPv4 already picked.
  const firstIpv6 = candidates.find((c) => c.ipv6)
  for (const item of candidates) {
    if (picked.length >= max) break
    if (usedHosts.has(item.host)) continue
    if (
      picked.length === max - 1 &&
      firstIpv6 &&
      !picked.some((p) => p.ipv6) &&
      !item.ipv6 &&
      !usedHosts.has(firstIpv6.host)
    ) {
      picked.push(firstIpv6)
      usedHosts.add(firstIpv6.host)
      break
    }
    picked.push(item)
    usedHosts.add(item.host)
  }
  // Second pass: fill any remaining slots if distinct hosts were fewer than `max`.
  for (const item of candidates) {
    if (picked.length >= max) break
    if (picked.includes(item)) continue
    picked.push(item)
  }
  return picked.map((c) => c.url)
}

/** Builds RTCPeerConnection `iceServers` with STUN-only entries (ZERO TURN). */
export function iceServersOf(stunUrls: readonly string[]): RtcIceServer[] {
  const selected = selectStunServers(stunUrls)
  return selected.map((url) => ({ urls: url }))
}

interface ParsedSrflxCandidate {
  ip: string
  port: number
  raddr: string
  rport: number
}

const CANDIDATE_RE =
  /(?:^|\s)(?:a=)?candidate:\S+\s+\d+\s+(udp|tcp)\s+\d+\s+(\S+)\s+(\d+)\s+typ\s+(\S+)(.*)$/i
// A UDP candidate can still show that STUN worked even if its mapping is unreadable.
const UDP_CANDIDATE_TYPE = /\bcandidate:\S+\s+\S+\s+udp\s+(?:\S+\s+)*?typ\s+(\S+)/i

/** Strips any SDP `a=` attribute prefix so trickle ICE candidates conform to W3C WebRTC. */
export function normalizeIceCandidateLine(line: string): string {
  return line.trim().replace(/^a=/i, '')
}

function parseIceCandidateHeader(
  line: string,
): { proto: string; address: string; port: number; type: string; tail: string } | null {
  const match = CANDIDATE_RE.exec(normalizeIceCandidateLine(line))
  if (!match) return null
  const port = Number(match[3])
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
  return {
    proto: match[1]!.toLowerCase(),
    address: match[2]!.toLowerCase(),
    port,
    type: match[4]!.toLowerCase(),
    tail: match[5] ?? '',
  }
}

/** True when a candidate line is server-reflexive or peer-reflexive (`srflx` / `prflx`). */
export function isReflexiveIceCandidate(line: string): boolean {
  const parsed = parseIceCandidateHeader(line)
  return parsed !== null && (parsed.type === 'srflx' || parsed.type === 'prflx')
}

/**
 * Filters out unusable local ICE candidate addresses (unspecified, link-local, multicast, and
 * transparent-proxy Fake-IP ranges `198.18.0.0/15` / `fdfe:dcba:9876::/48`) while preserving
 * mDNS `.local` hostnames, loopback, private LAN, VPN, and public IPv4/IPv6 addresses.
 */
export function isUsableIceCandidate(line: string): boolean {
  if (!line || line.length > MAX_P2P_CANDIDATE) return false
  const parsed = parseIceCandidateHeader(line)
  if (!parsed) return false
  const addr = parsed.address.replace(/^\[|\]$/g, '').split('%', 1)[0]!
  if (!addr) return false
  if (addr.endsWith('.local')) return true

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(addr)) {
    const parts = addr.split('.').map(Number)
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
    const a = parts[0]!
    const b = parts[1]!
    if (a === 0 || a >= 224) return false
    if (a === 169 && b === 254) return false
    if (a === 198 && (b === 18 || b === 19)) return false
    return true
  }

  if (addr.includes(':')) {
    if (addr === '::') return false
    if (addr.startsWith('fdfe:dcba:9876:')) return false
    const firstGroup = addr.startsWith('::') ? 0 : parseInt(addr.split(':', 1)[0] || '0', 16)
    if (Number.isNaN(firstGroup)) return false
    if ((firstGroup & 0xffc0) === 0xfe80) return false
    if ((firstGroup & 0xff00) === 0xff00) return false
    return true
  }

  return true
}

function canEmitLocalCandidate(
  candidateLine: string,
  totalEmitted: number,
  hostEmitted: number,
): { allow: boolean; reflexive: boolean } {
  if (!isUsableIceCandidate(candidateLine)) return { allow: false, reflexive: false }
  if (totalEmitted >= MAX_P2P_CANDIDATES) return { allow: false, reflexive: false }
  const reflexive = isReflexiveIceCandidate(candidateLine)
  if (!reflexive && hostEmitted >= MAX_P2P_CANDIDATES - RESERVED_REFLEXIVE_CANDIDATES) {
    return { allow: false, reflexive: false }
  }
  return { allow: true, reflexive }
}

function parseSrflxCandidate(line: string): ParsedSrflxCandidate | null {
  const parsed = parseIceCandidateHeader(line)
  if (!parsed || parsed.proto !== 'udp' || parsed.type !== 'srflx') return null
  const raddrMatch = /\braddr\s+(\S+)/i.exec(parsed.tail)
  const rportMatch = /\brport\s+(\d+)/i.exec(parsed.tail)
  const raddr = (raddrMatch?.[1] ?? '').toLowerCase()
  const rport = rportMatch ? Number(rportMatch[1]) : 0
  return { ip: parsed.address, port: parsed.port, raddr, rport }
}

/**
 * Classifies a failed P2P attempt from local ICE candidates gathered across multiple STUN
 * servers and optional pre-flight UDP multi-STUN NAT diagnostics (`probedNat`):
 * - Multiple distinct external `(ip, port)` mappings for the same local `(raddr, rport)` base
 *   (or `probedNat === 'symmetric_nat'`) indicate Endpoint-Dependent Mapping (`'symmetric_nat'`).
 * - Zero UDP `srflx` candidates when STUN servers were configured (or `probedNat === 'udp_blocked'`)
 *   indicates UDP egress is blocked (`'udp_blocked'`).
 * - Otherwise returns the caller's transport fallback (`'timeout'` or `'ice_failed'`).
 */
export function diagnoseNatFromCandidates(
  localCandidates: readonly string[],
  hadStunServers: boolean,
  fallback: 'timeout' | 'ice_failed',
  probedNat?: PreProbedNatKind,
): P2pFailureReason {
  if (probedNat === 'symmetric_nat') return 'symmetric_nat'

  const srflx: ParsedSrflxCandidate[] = []
  for (const line of localCandidates) {
    const parsed = parseSrflxCandidate(line)
    if (parsed) srflx.push(parsed)
  }

  if (srflx.length === 0) {
    const sawUdpSrflx = localCandidates.some(
      (line) => UDP_CANDIDATE_TYPE.exec(line)?.[1]?.toLowerCase() === 'srflx',
    )
    return !sawUdpSrflx && (probedNat === 'udp_blocked' || hadStunServers)
      ? 'udp_blocked'
      : fallback
  }

  const mappedByBase = new Map<string, Set<string>>()
  for (const cand of srflx) {
    // A missing or redacted base still proves STUN worked, but cannot identify a shared socket.
    if (!cand.raddr || !cand.rport) continue
    const baseKey = `${cand.raddr}:${cand.rport}`
    let endpoints = mappedByBase.get(baseKey)
    if (!endpoints) {
      endpoints = new Set()
      mappedByBase.set(baseKey, endpoints)
    }
    endpoints.add(`${cand.ip}:${cand.port}`)
    if (endpoints.size >= 2) {
      return 'symmetric_nat'
    }
  }

  return fallback
}

function randomAttemptId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let hex = ''
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0')
  return hex
}

function isPeerFailedState(pc: RtcPeerConnection): boolean {
  return (
    pc.connectionState === 'failed' ||
    pc.connectionState === 'closed' ||
    pc.iceConnectionState === 'failed' ||
    pc.iceConnectionState === 'closed'
  )
}

/** Exponential backoff tracker for client-side P2P punch attempts. */
export class P2pBackoff {
  private failures = 0
  private nextAllowedAt = 0

  constructor(
    private readonly baseMs = P2P_BACKOFF_BASE_MS,
    private readonly maxMs = P2P_BACKOFF_MAX_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Remaining wait milliseconds before the next automatic P2P punch is allowed (0 if ready). */
  retryAfterMs(): number {
    return Math.max(0, this.nextAllowedAt - this.now())
  }

  canAttempt(): boolean {
    return this.retryAfterMs() === 0
  }

  recordSuccess(): void {
    this.failures = 0
    this.nextAllowedAt = 0
  }

  recordFailure(reason?: P2pFailureReason): number {
    this.failures = Math.min(this.failures + 1, 10)
    const mult = reason === 'rate_limited' ? 2 : 1
    const delay = Math.min(this.maxMs, this.baseMs * 2 ** (this.failures - 1) * mult)
    this.nextAllowedAt = this.now() + delay
    return delay
  }

  reset(): void {
    this.failures = 0
    this.nextAllowedAt = 0
  }
}

/**
 * Ref-counted wrapper around an established `RTCPeerConnection` allowing both `kettu` and
 * `kettu-data` DataChannels to share one ICE/DTLS/SCTP association cleanly.
 */
class SharedPeerConnection {
  private readonly transports = new Set<Transport>()
  /** Channels still opening, which no transport stands for yet. */
  private opening = 0
  private closed = false

  constructor(
    readonly pc: RtcPeerConnection,
    private readonly onAllClosed?: () => void,
  ) {
    const checkState = (): void => {
      if (isPeerFailedState(this.pc)) this.closeAll()
    }
    this.pc.onconnectionstatechange = checkState
    if ('oniceconnectionstatechange' in this.pc) {
      this.pc.oniceconnectionstatechange = checkState
    }
  }

  get isClosed(): boolean {
    return this.closed
  }

  attach(channel: DataChannelLike): Transport {
    const transport = dataChannelTransport(channel, {
      onClose: () => {
        this.transports.delete(transport)
        this.closeIfUnused()
      },
    })
    if (this.closed) {
      transport.close()
      return transport
    }
    this.transports.add(transport)
    return transport
  }

  /**
   * Keeps the connection for a channel that is still opening, so another one closing meanwhile does
   * not take it along. Call the result once, after the channel is attached or given up.
   */
  hold(): () => void {
    this.opening++
    return () => {
      this.opening--
      this.closeIfUnused()
    }
  }

  private closeIfUnused(): void {
    if (this.closed || this.transports.size > 0 || this.opening > 0) return
    this.closePeer()
  }

  closeAll(): void {
    if (this.closed) return
    this.closed = true
    const current = [...this.transports]
    this.transports.clear()
    for (const transport of current) transport.close()
    this.closePeer()
  }

  private closePeer(): void {
    if (!this.closed) this.closed = true
    this.pc.onconnectionstatechange = null
    if ('oniceconnectionstatechange' in this.pc) {
      this.pc.oniceconnectionstatechange = null
    }
    this.pc.onicecandidate = null
    this.pc.ondatachannel = null
    try {
      this.pc.close()
    } catch {
      // Ignore already-closed peer connection errors.
    }
    this.onAllClosed?.()
  }
}

export interface PeerOfferOptions {
  system: PeerSystem
  send(message: P2pMessage): void
  /** Initial DataChannel label to create (defaults to `'kettu'`; use `'kettu-data'` for Data Lane). */
  label?: P2pChannelLabel
  /** Timeout waiting for the DataChannel to open (defaults to 15 s). */
  timeoutMs?: number
}

/**
 * Initiator side of a WebRTC DataChannel punch.
 * Creates one `RTCPeerConnection` with STUN-only ICE servers, negotiates via `p2p.*` signaling,
 * classifies NAT failures when the punch fails, and supports opening an additional dual channel
 * (`kettu` / `kettu-data`) over the established peer connection without re-running ICE.
 */
export class PeerOffer {
  readonly id: string
  readonly label: P2pChannelLabel
  readonly opened: Promise<Transport>

  private pc: RtcPeerConnection | null = null
  private initialChannel: DataChannelLike | null = null
  private hadStunServers = false
  private probedNat: PreProbedNatKind | undefined
  private readonly localCandidates: string[] = []
  private readonly pendingRemoteCandidates: RtcIceCandidateInit[] = []
  private readonly queuedLocalCandidates: P2pMessage[] = []
  private readonly timer: ReturnType<typeof setTimeout>
  private shared: SharedPeerConnection | null = null
  private pendingAnswerSdp: string | null = null
  private offerSent = false
  private remoteSet = false
  private remoteCandidateCount = 0
  private localCandidateCount = 0
  private localHostCandidateCount = 0
  private settled = false
  private resolveOpened!: (transport: Transport) => void
  private rejectOpened!: (error: Error) => void

  constructor(private readonly options: PeerOfferOptions) {
    this.id = randomAttemptId()
    this.label = options.label ?? P2P_LABEL
    this.opened = new Promise<Transport>((resolve, reject) => {
      this.resolveOpened = resolve
      this.rejectOpened = reject
    })
    // Prevent unhandled rejection when caller aborts or does not immediately await.
    this.opened.catch(() => {})

    const timeoutMs = options.timeoutMs ?? P2P_OPEN_TIMEOUT_MS
    this.timer = setTimeout(() => {
      const reason = diagnoseNatFromCandidates(
        this.localCandidates,
        this.hadStunServers,
        'timeout',
        this.probedNat,
      )
      this.fail(reason, true)
    }, timeoutMs)

    if (options.system.prepare) {
      void this.prepareAndStart()
    } else {
      this.initPeer(options.system.stun())
      void this.startOffer()
    }
  }

  private async prepareAndStart(): Promise<void> {
    try {
      const prepared = await this.options.system.prepare!()
      if (this.settled) return
      this.probedNat = prepared.nat
      this.initPeer(prepared.stun)
      if (this.settled) return
      await this.startOffer()
    } catch {
      this.fail('ice_failed', false)
    }
  }

  private initPeer(stunUrls: readonly string[]): void {
    const iceServers = iceServersOf(stunUrls)
    this.hadStunServers = iceServers.length > 0
    let pc: RtcPeerConnection
    try {
      pc = this.options.system.create({ iceServers })
    } catch {
      this.fail('unsupported', false)
      return
    }
    this.pc = pc

    // Attach ICE & state listeners BEFORE createDataChannel so native engines that begin
    // gathering on first channel creation never miss an early local candidate.
    pc.onicecandidate = (event) => {
      if (this.settled) return
      const candidate = event.candidate
      if (!candidate || typeof candidate.candidate !== 'string') return
      const line = normalizeIceCandidateLine(candidate.candidate)
      if (line.length === 0) return
      const check = canEmitLocalCandidate(
        line,
        this.localCandidateCount,
        this.localHostCandidateCount,
      )
      if (!check.allow) return
      this.localCandidateCount++
      if (!check.reflexive) this.localHostCandidateCount++
      this.localCandidates.push(line)
      const msg: P2pMessage = {
        type: 'p2p.candidate',
        id: this.id,
        candidate: line,
        mid:
          typeof candidate.sdpMid === 'string' &&
          candidate.sdpMid.length > 0 &&
          candidate.sdpMid.length <= MAX_MID
            ? candidate.sdpMid
            : '0',
      }
      if (this.offerSent) this.options.send(msg)
      else this.queuedLocalCandidates.push(msg)
    }

    const onStateChange = (): void => {
      if (this.settled || !this.pc) return
      if (isPeerFailedState(this.pc)) {
        const reason = diagnoseNatFromCandidates(
          this.localCandidates,
          this.hadStunServers,
          'ice_failed',
          this.probedNat,
        )
        this.fail(reason, true)
      }
    }
    pc.onconnectionstatechange = onStateChange
    if ('oniceconnectionstatechange' in pc) {
      pc.oniceconnectionstatechange = onStateChange
    }

    const channel = pc.createDataChannel(this.label, { ordered: true })
    channel.binaryType = 'arraybuffer'
    this.initialChannel = channel

    channel.onopen = () => {
      if (this.settled || !this.pc) return
      this.settled = true
      clearTimeout(this.timer)
      this.pc.onicecandidate = null
      channel.onopen = null
      channel.onclose = null
      channel.onerror = null
      this.shared = new SharedPeerConnection(this.pc)
      const transport = this.shared.attach(channel)
      this.resolveOpened(transport)
    }
    channel.onclose = () => {
      if (!this.settled) this.fail('closed', true)
    }
    channel.onerror = () => {
      if (!this.settled) {
        const reason = diagnoseNatFromCandidates(
          this.localCandidates,
          this.hadStunServers,
          'ice_failed',
          this.probedNat,
        )
        this.fail(reason, true)
      }
    }
  }

  /** True while an established RTCPeerConnection is open and ready to open secondary channels. */
  get isReusable(): boolean {
    return (
      this.pc !== null &&
      this.shared !== null &&
      !this.shared.isClosed &&
      !isPeerFailedState(this.pc)
    )
  }

  /** Handles an incoming `p2p.*` signaling message from the remote host. */
  signal(message: P2pMessage): void {
    if (message.id !== this.id || this.settled) return
    switch (message.type) {
      case 'p2p.answer':
        if (this.pc) void this.applyAnswer(message.sdp)
        else this.pendingAnswerSdp = message.sdp
        break
      case 'p2p.candidate': {
        if (this.remoteCandidateCount >= MAX_P2P_CANDIDATES) return
        const line = normalizeIceCandidateLine(message.candidate)
        if (!isUsableIceCandidate(line)) return
        this.remoteCandidateCount++
        if (this.remoteSet && this.pc) {
          void this.pc
            .addIceCandidate({ candidate: line, sdpMid: message.mid || '0' })
            .catch(() => {})
        } else {
          this.pendingRemoteCandidates.push({
            candidate: line,
            sdpMid: message.mid || '0',
          })
        }
        break
      }
      case 'p2p.close':
        this.fail(message.reason ?? 'closed', false)
        break
      case 'p2p.offer':
        // Initiators never accept an offer on an outbound offer id.
        break
    }
  }

  /**
   * Opens an additional ordered DataChannel (`kettu` or `kettu-data`) over this already-connected
   * `RTCPeerConnection` without running ICE again.
   */
  openChannel(label: P2pChannelLabel, timeoutMs = P2P_OPEN_TIMEOUT_MS): Promise<Transport> {
    const shared = this.shared
    const pc = this.pc
    if (!pc || !shared || shared.isClosed || isPeerFailedState(pc)) {
      return Promise.reject(new P2pPunchError('closed', 'Peer connection is not open'))
    }
    return new Promise<Transport>((resolve, reject) => {
      let channel: DataChannelLike
      try {
        channel = pc.createDataChannel(label, { ordered: true })
        channel.binaryType = 'arraybuffer'
      } catch (error) {
        reject(
          new P2pPunchError(
            'ice_failed',
            error instanceof Error ? error.message : 'Failed to create secondary DataChannel',
          ),
        )
        return
      }
      if (channel.readyState === 'open') {
        resolve(shared.attach(channel))
        return
      }
      const release = shared.hold()
      let done = false
      const finish = (fn: () => void): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        channel.onopen = null
        channel.onclose = null
        channel.onerror = null
        fn()
        release()
      }
      const timer = setTimeout(() => {
        finish(() => {
          try {
            channel.close()
          } catch {
            // Ignore close errors.
          }
          reject(new P2pPunchError('timeout', `Timed out opening ${label} DataChannel`))
        })
      }, timeoutMs)
      channel.onopen = () => finish(() => resolve(shared.attach(channel)))
      channel.onclose = () =>
        finish(() => reject(new P2pPunchError('closed', `Secondary ${label} DataChannel closed`)))
      channel.onerror = () =>
        finish(() =>
          reject(new P2pPunchError('ice_failed', `Secondary ${label} DataChannel failed`)),
        )
    })
  }

  /** Cancels an in-flight offer, or closes the established peer connection and all its channels. */
  close(): void {
    if (!this.settled) {
      this.fail('closed', true)
      return
    }
    this.shared?.closeAll()
  }

  private async startOffer(): Promise<void> {
    const pc = this.pc
    if (!pc || this.settled) return
    try {
      const offer = await pc.createOffer()
      if (this.settled) return
      await pc.setLocalDescription(offer)
      if (this.settled) return
      const sdp = pc.localDescription?.sdp ?? offer.sdp
      if (!onlyDataSection(sdp)) {
        this.fail('ice_failed', false)
        return
      }
      this.offerSent = true
      const signed = this.options.system.signedRegions?.() ?? null
      this.options.send(
        signed
          ? { type: 'p2p.offer', id: this.id, sdp, regions: signed }
          : { type: 'p2p.offer', id: this.id, sdp },
      )
      for (const candidate of this.queuedLocalCandidates.splice(0)) {
        if (this.settled) break
        this.options.send(candidate)
      }
      if (this.pendingAnswerSdp !== null && !this.settled) {
        const answerSdp = this.pendingAnswerSdp
        this.pendingAnswerSdp = null
        await this.applyAnswer(answerSdp)
      }
    } catch {
      this.fail('ice_failed', false)
    }
  }

  private async applyAnswer(sdp: string): Promise<void> {
    const pc = this.pc
    if (!pc || this.settled || this.remoteSet) return
    if (!onlyDataSection(sdp)) {
      this.fail('closed', true)
      return
    }
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp })
      if (this.settled) return
      this.remoteSet = true
      for (const candidate of this.pendingRemoteCandidates.splice(0)) {
        if (this.settled) break
        await pc.addIceCandidate(candidate).catch(() => {})
      }
    } catch {
      this.fail('ice_failed', true)
    }
  }

  private fail(reason: P2pFailureReason, notifyPeer: boolean): void {
    if (this.settled) return
    this.settled = true
    clearTimeout(this.timer)
    if (this.pc) {
      this.pc.onicecandidate = null
      this.pc.onconnectionstatechange = null
      if ('oniceconnectionstatechange' in this.pc) {
        this.pc.oniceconnectionstatechange = null
      }
    }
    if (this.initialChannel) {
      this.initialChannel.onopen = null
      this.initialChannel.onclose = null
      this.initialChannel.onerror = null
    }
    if (notifyPeer && this.offerSent) {
      this.options.send({ type: 'p2p.close', id: this.id, reason })
    }
    try {
      this.initialChannel?.close()
    } catch {
      // Ignore already-closed channel.
    }
    try {
      this.pc?.close()
    } catch {
      // Ignore already-closed peer connection.
    }
    this.rejectOpened(new P2pPunchError(reason))
  }
}

export interface PeerAnswersOptions {
  system: PeerSystem
  send(message: P2pMessage): void
  /** Called for each opened `kettu` or `kettu-data` DataChannel transport. */
  accept(transport: Transport, label: P2pChannelLabel): void
  /** Timeout for each pending offer to open its first DataChannel (defaults to 15 s). */
  timeoutMs?: number
  /** Maximum offers accepted per rolling rate-limit window (defaults to 6). */
  maxOffersPerWindow?: number
  /** Rolling rate-limit window duration in ms (defaults to 60 s). */
  rateLimitWindowMs?: number
  /** Clock for rate limiting (defaults to `Date.now`). */
  now?: () => number
  /** Notifies when inbound P2P negotiation state changes (`punching`, `connected`, `failed`). */
  onStateChange?: () => void
}

interface PendingHostAttempt {
  readonly id: string
  pc: RtcPeerConnection | null
  readonly timer: ReturnType<typeof setTimeout>
  readonly pendingCandidates: RtcIceCandidateInit[]
  readonly queuedLocalCandidates: P2pMessage[]
  readonly localCandidates: string[]
  hadStunServers: boolean
  probedNat: PreProbedNatKind | undefined
  remoteSet: boolean
  answerSent: boolean
  remoteCandidateCount: number
  localCandidateCount: number
  localHostCandidateCount: number
  opened: boolean
  closed: boolean
  shared: SharedPeerConnection | null
}

/**
 * Responder side of WebRTC DataChannel signaling on the host (one per `DeviceSession`).
 * Enforces SDP/candidate limits and per-device sliding-window rate limiting, and supports
 * multiple DataChannels (`kettu` and `kettu-data`) over a single established `RTCPeerConnection`.
 */
export class PeerAnswers {
  private pending: PendingHostAttempt | null = null
  private activeShared: SharedPeerConnection | null = null
  private lastFailure: P2pFailureReason | null = null
  private readonly offerTimestamps: number[] = []
  private readonly now: () => number
  private readonly maxOffersPerWindow: number
  private readonly rateLimitWindowMs: number
  private closed = false

  constructor(private readonly options: PeerAnswersOptions) {
    this.now = options.now ?? Date.now
    this.maxOffersPerWindow = options.maxOffersPerWindow ?? P2P_RATE_LIMIT_MAX
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? P2P_RATE_LIMIT_WINDOW_MS
  }

  /** Reports current inbound WebRTC P2P negotiation state for topology observability. */
  status(onPeerControl: boolean): P2pLinkStatus {
    if (onPeerControl || (this.activeShared !== null && !this.activeShared.isClosed)) {
      return { state: 'connected' }
    }
    if (this.pending !== null && !this.pending.closed) {
      return { state: 'punching' }
    }
    if (this.lastFailure !== null) {
      return { state: 'failed', reason: this.lastFailure }
    }
    return { state: 'idle' }
  }

  /** Processes an authenticated device's `p2p.*` signaling message. */
  signal(message: P2pMessage): void {
    if (this.closed) return
    switch (message.type) {
      case 'p2p.offer':
        this.handleOffer(message.id, message.sdp, message.regions)
        break
      case 'p2p.candidate': {
        const current = this.pending
        if (!current || current.id !== message.id || current.closed || current.opened) return
        if (current.remoteCandidateCount >= MAX_P2P_CANDIDATES) return
        const line = normalizeIceCandidateLine(message.candidate)
        if (!isUsableIceCandidate(line)) return
        current.remoteCandidateCount++
        if (current.remoteSet && current.pc) {
          void current.pc
            .addIceCandidate({ candidate: line, sdpMid: message.mid || '0' })
            .catch(() => {})
        } else {
          current.pendingCandidates.push({
            candidate: line,
            sdpMid: message.mid || '0',
          })
        }
        break
      }
      case 'p2p.close': {
        const current = this.pending
        if (!current || current.id !== message.id || current.opened) return
        this.dropPending(current, null)
        break
      }
      case 'p2p.answer':
        // Host responder ignores answers.
        break
    }
  }

  /** Aborts any pending un-opened attempt and refuses future offers. */
  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.pending && !this.pending.opened) {
      this.dropPending(this.pending, null)
    }
    this.pending = null
  }

  private allowOfferNow(): boolean {
    const now = this.now()
    const cutoff = now - this.rateLimitWindowMs
    while (this.offerTimestamps.length > 0 && this.offerTimestamps[0]! <= cutoff) {
      this.offerTimestamps.shift()
    }
    if (this.offerTimestamps.length >= this.maxOffersPerWindow) {
      return false
    }
    this.offerTimestamps.push(now)
    return true
  }

  private handleOffer(id: string, sdp: string, forwardedRegions?: SignedRegionList): void {
    if (!onlyDataSection(sdp)) {
      this.options.send({ type: 'p2p.close', id, reason: 'closed' })
      return
    }
    if (!this.allowOfferNow()) {
      this.lastFailure = 'rate_limited'
      this.options.send({ type: 'p2p.close', id, reason: 'rate_limited' })
      this.options.onStateChange?.()
      return
    }
    // Replace any earlier un-opened pending attempt (established peers stay independent).
    if (this.pending && !this.pending.opened) {
      this.dropPending(this.pending, null)
    }

    const timeoutMs = this.options.timeoutMs ?? P2P_OPEN_TIMEOUT_MS
    const attempt: PendingHostAttempt = {
      id,
      pc: null,
      timer: setTimeout(() => {
        if (!attempt.opened) {
          const reason = diagnoseNatFromCandidates(
            attempt.localCandidates,
            attempt.hadStunServers,
            'timeout',
            attempt.probedNat,
          )
          this.dropPending(attempt, reason)
        }
      }, timeoutMs),
      pendingCandidates: [],
      queuedLocalCandidates: [],
      localCandidates: [],
      hadStunServers: false,
      probedNat: undefined,
      remoteSet: false,
      answerSent: false,
      remoteCandidateCount: 0,
      localCandidateCount: 0,
      localHostCandidateCount: 0,
      opened: false,
      closed: false,
      shared: null,
    }
    this.pending = attempt
    this.options.onStateChange?.()

    const needsAsyncPrep =
      (forwardedRegions !== undefined && Boolean(this.options.system.ingestSignedRegions)) ||
      Boolean(this.options.system.prepare)

    if (needsAsyncPrep) {
      void this.prepareAndAnswer(attempt, sdp, forwardedRegions)
    } else {
      if (!this.attachHostPeer(attempt, this.options.system.stun())) return
      void this.answer(attempt, sdp)
    }
  }

  private async prepareAndAnswer(
    attempt: PendingHostAttempt,
    sdp: string,
    forwardedRegions?: SignedRegionList,
  ): Promise<void> {
    try {
      if (forwardedRegions && this.options.system.ingestSignedRegions) {
        await this.options.system.ingestSignedRegions(forwardedRegions).catch(() => {})
      }
      if (attempt.closed) return
      let stunUrls: readonly string[]
      if (this.options.system.prepare) {
        const prepared = await this.options.system.prepare()
        if (attempt.closed) return
        attempt.probedNat = prepared.nat
        stunUrls = prepared.stun
      } else {
        stunUrls = this.options.system.stun()
      }
      if (!this.attachHostPeer(attempt, stunUrls)) return
      await this.answer(attempt, sdp)
    } catch {
      this.dropPending(attempt, 'ice_failed')
    }
  }

  private attachHostPeer(attempt: PendingHostAttempt, stunUrls: readonly string[]): boolean {
    const iceServers = iceServersOf(stunUrls)
    attempt.hadStunServers = iceServers.length > 0
    let pc: RtcPeerConnection
    try {
      pc = this.options.system.create({ iceServers })
    } catch {
      this.dropPending(attempt, 'unsupported')
      return false
    }
    attempt.pc = pc

    pc.onicecandidate = (event) => {
      if (attempt.closed || attempt.opened) return
      const candidate = event.candidate
      if (!candidate || typeof candidate.candidate !== 'string') return
      const line = normalizeIceCandidateLine(candidate.candidate)
      if (line.length === 0) return
      const check = canEmitLocalCandidate(
        line,
        attempt.localCandidateCount,
        attempt.localHostCandidateCount,
      )
      if (!check.allow) return
      attempt.localCandidateCount++
      if (!check.reflexive) attempt.localHostCandidateCount++
      attempt.localCandidates.push(line)
      const msg: P2pMessage = {
        type: 'p2p.candidate',
        id: attempt.id,
        candidate: line,
        mid:
          typeof candidate.sdpMid === 'string' &&
          candidate.sdpMid.length > 0 &&
          candidate.sdpMid.length <= MAX_MID
            ? candidate.sdpMid
            : '0',
      }
      if (attempt.answerSent) this.options.send(msg)
      else attempt.queuedLocalCandidates.push(msg)
    }

    const onStateChange = (): void => {
      if (attempt.closed || attempt.opened) return
      if (isPeerFailedState(pc)) {
        const reason = diagnoseNatFromCandidates(
          attempt.localCandidates,
          attempt.hadStunServers,
          'ice_failed',
          attempt.probedNat,
        )
        this.dropPending(attempt, reason)
      }
    }
    pc.onconnectionstatechange = onStateChange
    if ('oniceconnectionstatechange' in pc) {
      pc.oniceconnectionstatechange = onStateChange
    }

    const acceptChannel = (channel: DataChannelLike, label: P2pChannelLabel): void => {
      if (attempt.closed) {
        try {
          channel.close()
        } catch {
          // Ignore close errors.
        }
        return
      }
      if (!attempt.opened) {
        attempt.opened = true
        clearTimeout(attempt.timer)
        pc.onicecandidate = null
        if (this.pending === attempt) this.pending = null
        attempt.shared = new SharedPeerConnection(pc, () => {
          if (this.activeShared === attempt.shared) {
            this.activeShared = null
            this.options.onStateChange?.()
          }
        })
        this.activeShared = attempt.shared
        this.lastFailure = null
        this.options.onStateChange?.()
      }
      if (!attempt.shared || attempt.shared.isClosed) {
        try {
          channel.close()
        } catch {
          // Ignore close errors.
        }
        return
      }
      const transport = attempt.shared.attach(channel)
      this.options.accept(transport, label)
    }

    pc.ondatachannel = ({ channel }) => {
      const label = channel.label
      if (!isAllowedLabel(label)) {
        try {
          channel.close()
        } catch {
          // Ignore close errors.
        }
        return
      }
      channel.binaryType = 'arraybuffer'
      if (channel.readyState === 'open') {
        acceptChannel(channel, label)
        return
      }
      channel.onopen = () => {
        channel.onopen = null
        channel.onclose = null
        channel.onerror = null
        acceptChannel(channel, label)
      }
      channel.onclose = () => {
        channel.onopen = null
        channel.onclose = null
        channel.onerror = null
      }
      channel.onerror = () => {
        channel.onopen = null
        channel.onclose = null
        channel.onerror = null
      }
    }
    return true
  }

  private async answer(attempt: PendingHostAttempt, sdp: string): Promise<void> {
    const pc = attempt.pc
    if (!pc || attempt.closed) return
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp })
      if (attempt.closed) return
      attempt.remoteSet = true
      for (const candidate of attempt.pendingCandidates.splice(0)) {
        if (attempt.closed) return
        await pc.addIceCandidate(candidate).catch(() => {})
      }
      const answer = await pc.createAnswer()
      if (attempt.closed) return
      await pc.setLocalDescription(answer)
      if (attempt.closed) return
      const localSdp = pc.localDescription?.sdp ?? answer.sdp
      if (!onlyDataSection(localSdp)) {
        this.dropPending(attempt, 'ice_failed')
        return
      }
      attempt.answerSent = true
      this.options.send({ type: 'p2p.answer', id: attempt.id, sdp: localSdp })
      for (const candidate of attempt.queuedLocalCandidates.splice(0)) {
        if (attempt.closed || attempt.opened) break
        this.options.send(candidate)
      }
    } catch {
      this.dropPending(attempt, 'ice_failed')
    }
  }

  /** Gives up an attempt; `reason` is what the device is told, null when it needs no word. */
  private dropPending(attempt: PendingHostAttempt, reason: P2pFailureReason | null): void {
    if (attempt.closed || attempt.opened) return
    attempt.closed = true
    clearTimeout(attempt.timer)
    if (this.pending === attempt) this.pending = null
    if (attempt.pc) {
      attempt.pc.onicecandidate = null
      attempt.pc.ondatachannel = null
      attempt.pc.onconnectionstatechange = null
      if ('oniceconnectionstatechange' in attempt.pc) {
        attempt.pc.oniceconnectionstatechange = null
      }
    }
    if (reason) {
      this.lastFailure = reason
      this.options.send({ type: 'p2p.close', id: attempt.id, reason })
    }
    this.options.onStateChange?.()
    try {
      attempt.pc?.close()
    } catch {
      // Ignore already-closed peer connection.
    }
  }
}
