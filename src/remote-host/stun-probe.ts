// Pre-flight UDP multi-STUN prober and NAT classifier for Desktop and Daemon processes.
// Measures real UDP RTT across candidate STUN servers on a shared local UDP socket so:
// 1. `node-datachannel` (`libjuice`, which queries ONLY `iceServers[0]`) always receives the
//    fastest verified reachable STUN server first;
// 2. Endpoint-Dependent Mapping (`symmetric_nat`) vs UDP egress block (`udp_blocked`) is
//    diagnosed accurately across 2+ STUN endpoints on the same local port.

import dgram from 'node:dgram'
import dns from 'node:dns/promises'
import net from 'node:net'
import { selectStunServers, type PeerSystem, type RtcFactory } from '@shared/remote/p2p'
import { parseRelayInfo, relayInfoPath } from '@shared/remote/relay'
import type { SignedRegionList } from '@shared/remote/relay-regions'
import type { P2pNodeDiagnostics, StunSourceKind } from '@shared/remote/sessions'
import {
  createStunBindingRequest,
  parseEnvStunUrls,
  parseStunBindingResponse,
  parseStunEndpoint,
  resolveRelayStunUrls,
  STUN_TX_ID_BYTES,
  type StunEndpoint,
  type StunMappedAddress,
} from '@shared/remote/stun'

/** Environment variable allowing users behind HTTP-only own-relay proxies to add STUN servers. */
export const KETTU_STUN_URLS_ENV = 'KETTU_STUN_URLS'

/** Default timeout for a pre-flight multi-STUN UDP probe batch. */
export const DEFAULT_STUN_PROBE_TIMEOUT_MS = 550

/** Retransmission delay for unanswered STUN Binding Requests within a probe batch. */
const STUN_RETRY_AFTER_MS = 160

/** Default cache TTL for measured STUN rankings and NAT classification (5 minutes). */
export const DEFAULT_STUN_CACHE_TTL_MS = 5 * 60_000

/** Maximum candidate STUN endpoints probed concurrently in one batch. */
const MAX_PROBED_ENDPOINTS = 6

export type ProbedNatKind = 'cone' | 'symmetric_nat' | 'udp_blocked' | 'unknown'

export interface StunProbeSample {
  url: string
  remoteIp: string
  remotePort: number
  family: 4 | 6
  rttMs: number
  mapped: StunMappedAddress
}

export interface StunProbeSnapshot {
  /** Candidate STUN URLs ordered fastest-reachable first, keeping unreached ones last. */
  ranked: string[]
  /** NAT behavior observed across responses on the shared UDP socket. */
  nat: ProbedNatKind
  /** Responsive STUN samples sorted by ascending RTT. */
  samples: StunProbeSample[]
}

export type StunDnsLookup = (
  hostname: string,
) => Promise<readonly { address: string; family: 4 | 6 }[]>

export interface StunProbeOptions {
  timeoutMs?: number
  retryAfterMs?: number
  lookup?: StunDnsLookup
  now?: () => number
}

interface ProbeTarget {
  endpoint: StunEndpoint
  address: string
  family: 4 | 6
  txId: Uint8Array
  packet: Uint8Array
  sentAt: number
  sample: StunProbeSample | null
}

function txKey(txId: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < txId.byteLength; i++) hex += txId[i]!.toString(16).padStart(2, '0')
  return hex
}

async function defaultLookup(
  hostname: string,
): Promise<readonly { address: string; family: 4 | 6 }[]> {
  if (net.isIPv4(hostname)) return [{ address: hostname, family: 4 }]
  if (net.isIPv6(hostname)) return [{ address: hostname, family: 6 }]
  const results = await dns.lookup(hostname, { all: true })
  return results.flatMap((entry) =>
    entry.family === 4 || entry.family === 6
      ? [{ address: entry.address, family: entry.family }]
      : [],
  )
}

/**
 * Probes candidate STUN servers concurrently over UDP (`node:dgram`), sharing one `udp4` socket
 * across all IPv4 targets (and one `udp6` socket across IPv6 targets) so external port mappings
 * reveal Symmetric NAT (`symmetric_nat`) vs Cone NAT (`cone`) or `udp_blocked`.
 */
export async function probeStunServers(
  urls: readonly string[],
  options: StunProbeOptions = {},
): Promise<StunProbeSnapshot> {
  const now = options.now ?? Date.now
  const lookup = options.lookup ?? defaultLookup
  const timeoutMs = Math.max(50, options.timeoutMs ?? DEFAULT_STUN_PROBE_TIMEOUT_MS)
  const retryAfterMs = Math.max(25, options.retryAfterMs ?? STUN_RETRY_AFTER_MS)

  const uniqueUrls: string[] = []
  const seenUrls = new Set<string>()
  const udpEndpoints: StunEndpoint[] = []
  const passthroughStuns: string[] = []

  for (const raw of urls) {
    if (typeof raw !== 'string') continue
    const parsed = parseStunEndpoint(raw)
    if (!parsed) continue
    const key = parsed.url.toLowerCase()
    if (seenUrls.has(key)) continue
    seenUrls.add(key)
    uniqueUrls.push(parsed.url)
    if (parsed.scheme === 'stun') {
      if (udpEndpoints.length < MAX_PROBED_ENDPOINTS) udpEndpoints.push(parsed)
    } else {
      passthroughStuns.push(parsed.url)
    }
  }

  if (udpEndpoints.length === 0) {
    return { ranked: uniqueUrls, nat: 'unknown', samples: [] }
  }

  const openSocket = (type: 'udp4' | 'udp6'): Promise<dgram.Socket | null> =>
    new Promise((resolve) => {
      const sock = dgram.createSocket(type)
      const onError = (): void => {
        try {
          sock.close()
        } catch {
          // Ignore close errors.
        }
        resolve(null)
      }
      sock.once('error', onError)
      sock.bind(0, () => {
        sock.off('error', onError)
        sock.on('error', () => {})
        sock.unref()
        resolve(sock)
      })
    })

  const needV4 = udpEndpoints.some((e) => !e.ipv6Literal)
  const needV6 = udpEndpoints.some((e) => e.ipv6Literal || !/^\d+\.\d+\.\d+\.\d+$/.test(e.host))
  const [sock4, sock6] = await Promise.all([
    needV4 ? openSocket('udp4') : Promise.resolve(null),
    needV6 ? openSocket('udp6') : Promise.resolve(null),
  ])

  if (!sock4 && !sock6) {
    return { ranked: uniqueUrls, nat: 'unknown', samples: [] }
  }

  const targets: ProbeTarget[] = []
  const byTx = new Map<string, ProbeTarget>()
  const seenRemote = new Set<string>()

  await new Promise<void>((resolve) => {
    let finished = false
    let pendingLookups = udpEndpoints.length
    let pendingReplies = 0
    let retryTimer: ReturnType<typeof setTimeout> | null = null

    const finish = (): void => {
      if (finished) return
      finished = true
      clearTimeout(overallTimer)
      if (retryTimer) clearTimeout(retryTimer)
      resolve()
    }

    const maybeDone = (): void => {
      if (pendingLookups <= 0 && pendingReplies <= 0) finish()
    }

    const onMessage = (msg: Buffer, rinfo: dgram.RemoteInfo): void => {
      if (finished || msg.byteLength < 20) return
      const key = txKey(msg.subarray(8, 8 + STUN_TX_ID_BYTES))
      const target = byTx.get(key)
      if (!target || target.sample !== null) return
      const parsed = parseStunBindingResponse(msg, target.txId)
      if (!parsed) return
      const rttMs = Math.max(0, now() - target.sentAt)
      target.sample = {
        url: target.endpoint.url,
        remoteIp: rinfo.address,
        remotePort: rinfo.port,
        family: target.family,
        rttMs,
        mapped: parsed.mapped,
      }
      pendingReplies--
      maybeDone()
    }

    sock4?.on('message', onMessage)
    sock6?.on('message', onMessage)

    const sendTarget = (target: ProbeTarget, initial: boolean): void => {
      if (finished) return
      if (initial) target.sentAt = now()
      const sock = target.family === 4 ? sock4 : sock6
      try {
        sock?.send(target.packet, target.endpoint.port, target.address)
      } catch {
        // Ignore per-destination send failures (e.g. ENETUNREACH on an offline family).
      }
    }

    const overallTimer = setTimeout(finish, timeoutMs)
    overallTimer.unref?.()
    if (retryAfterMs < timeoutMs) {
      retryTimer = setTimeout(() => {
        retryTimer = null
        if (finished) return
        for (const target of targets) {
          if (target.sample === null) sendTarget(target, false)
        }
      }, retryAfterMs)
      retryTimer.unref?.()
    }

    // Stream each hostname lookup independently under the shared probe deadline so a stalled DNS
    // lookup never delays or starves STUN Binding Requests to already-resolved endpoints.
    for (const endpoint of udpEndpoints) {
      void (async () => {
        let addrs: Awaited<ReturnType<typeof lookup>>
        try {
          addrs = await lookup(endpoint.host)
        } catch {
          addrs = []
        }
        if (finished) return
        const v4 = addrs.find((a) => a.family === 4)
        const v6 = addrs.find((a) => a.family === 6)
        for (const chosen of [v4, v6]) {
          if (!chosen) continue
          const sock = chosen.family === 4 ? sock4 : sock6
          if (!sock) continue
          const remoteKey = `${chosen.family}:${chosen.address}:${endpoint.port}`
          if (seenRemote.has(remoteKey)) continue
          seenRemote.add(remoteKey)
          const { packet, txId } = createStunBindingRequest()
          const target: ProbeTarget = {
            endpoint,
            address: chosen.address,
            family: chosen.family,
            txId,
            packet,
            sentAt: 0,
            sample: null,
          }
          targets.push(target)
          byTx.set(txKey(txId), target)
          pendingReplies++
          sendTarget(target, true)
        }
        pendingLookups--
        maybeDone()
      })()
    }
  })

  try {
    sock4?.close()
  } catch {
    // Ignore close errors.
  }
  try {
    sock6?.close()
  } catch {
    // Ignore close errors.
  }

  if (targets.length === 0) {
    return { ranked: uniqueUrls, nat: 'unknown', samples: [] }
  }

  const samples = targets
    .flatMap((t) => (t.sample ? [t.sample] : []))
    .sort((a, b) => a.rttMs - b.rttMs)

  // Classify NAT from shared-socket IPv4 responses (and zero-response UDP block).
  let nat: ProbedNatKind = 'unknown'
  if (samples.length === 0) {
    nat = 'udp_blocked'
  } else {
    const v4Samples = samples.filter((s) => s.family === 4)
    const distinctV4Servers = new Set(v4Samples.map((s) => `${s.remoteIp}:${s.remotePort}`))
    if (distinctV4Servers.size >= 2) {
      const mappedEndpoints = new Set(v4Samples.map((s) => `${s.mapped.ip}:${s.mapped.port}`))
      nat = mappedEndpoints.size >= 2 ? 'symmetric_nat' : 'cone'
    }
  }

  const bestRttByUrl = new Map<string, number>()
  for (const sample of samples) {
    const prev = bestRttByUrl.get(sample.url)
    if (prev === undefined || sample.rttMs < prev) {
      bestRttByUrl.set(sample.url, sample.rttMs)
    }
  }

  const reachable = [...bestRttByUrl.entries()].sort((a, b) => a[1] - b[1]).map(([url]) => url)
  const reachedSet = new Set(reachable)
  const unreached = uniqueUrls.filter(
    (url) => !reachedSet.has(url) && !passthroughStuns.includes(url),
  )

  return {
    ranked: [...reachable, ...passthroughStuns, ...unreached],
    nat,
    samples,
  }
}

export interface StunProberOptions extends StunProbeOptions {
  cacheTtlMs?: number
}

/**
 * Caching, single-flight wrapper around `probeStunServers` for `startRemoteHost`.
 * Re-probes at most once per `cacheTtlMs` (default 5 min) unless `invalidate()` is called on a
 * network change or wake event.
 */
export class StunProber {
  private cached: { key: string; at: number; snapshot: StunProbeSnapshot } | null = null
  private inflight: { key: string; promise: Promise<StunProbeSnapshot> } | null = null
  private readonly now: () => number
  private readonly ttlMs: number

  constructor(private readonly options: StunProberOptions = {}) {
    this.now = options.now ?? Date.now
    this.ttlMs = options.cacheTtlMs ?? DEFAULT_STUN_CACHE_TTL_MS
  }

  /** Clears the cached probe snapshot (e.g. when local network interfaces change). */
  invalidate(): void {
    this.cached = null
  }

  /** Latest NAT classification measured by UDP multi-STUN probing (`unknown` before first probe). */
  get lastNat(): ProbedNatKind {
    return this.cached?.snapshot.nat ?? 'unknown'
  }

  /** Returns the cached ranked STUN URLs when fresh for `urls`, or `urls` as-is while cold. */
  peekRanked(urls: readonly string[]): readonly string[] {
    const key = urls.join('\0')
    if (this.cached && this.cached.key === key && this.now() - this.cached.at < this.ttlMs) {
      return this.cached.snapshot.ranked
    }
    return urls
  }

  /** Probes `urls` over UDP (or returns a fresh cached / in-flight result). */
  probe(
    urls: readonly string[],
    runOptions?: { shouldCache?: () => boolean; timeoutMs?: number; retryAfterMs?: number },
  ): Promise<StunProbeSnapshot> {
    if (urls.length === 0) {
      return Promise.resolve({ ranked: [], nat: 'unknown', samples: [] })
    }
    const key = urls.join('\0')
    if (this.cached && this.cached.key === key && this.now() - this.cached.at < this.ttlMs) {
      return Promise.resolve(this.cached.snapshot)
    }
    if (
      this.inflight &&
      this.inflight.key === key &&
      !runOptions?.shouldCache &&
      runOptions?.timeoutMs === undefined
    ) {
      return this.inflight.promise
    }
    const probeOptions: StunProbeOptions = {
      ...this.options,
      ...(runOptions?.timeoutMs !== undefined ? { timeoutMs: runOptions.timeoutMs } : {}),
      ...(runOptions?.retryAfterMs !== undefined ? { retryAfterMs: runOptions.retryAfterMs } : {}),
    }
    const promise = probeStunServers(urls, probeOptions).then((snapshot) => {
      if (!runOptions?.shouldCache || runOptions.shouldCache()) {
        this.cached = { key, at: this.now(), snapshot }
      }
      if (this.inflight?.promise === promise) this.inflight = null
      return snapshot
    })
    if (!this.inflight || this.inflight.key !== key) {
      this.inflight = { key, promise }
    }
    return promise
  }
}

const OWN_RELAY_STUN_TTL_MS = 30 * 60_000
/** Maximum time `prepare()` waits on uncached own-relay `/v1` discovery before starting ICE. */
const OWN_RELAY_WARM_BUDGET_MS = 1_500

export interface OwnRelayEndpointRef {
  url: string
  pin?: string | null
}

export interface StunPoolOptions {
  factory(): RtcFactory | null
  /** True when Kettu cloud services are allowed (false in Local mode). */
  cloudAllowed(): boolean
  /** Immediate STUN URLs already read from local own-relay `/v1` info. */
  localOwnStun?(): readonly string[]
  /** Self-hosted relays (local or paired hosts') whose `/v1` STUN list can be read on demand. */
  ownRelays?(): readonly OwnRelayEndpointRef[]
  /** Fetches JSON from `<url>/v1` honoring optional certificate pin. */
  fetchOwnInfo?(url: string, pin?: string): Promise<unknown>
  /** Verified official STUN servers from `RemoteRegions` (empty in Local mode). */
  signedStun(): readonly string[]
  /** Verified Ed25519-signed region list to forward on outbound offers when cloud is allowed. */
  signedList?(): SignedRegionList | null
  /** Offline-verifies and ingests a peer-forwarded region list when cloud is allowed. */
  ingestSignedList?(list: SignedRegionList): Promise<boolean>
  /** Optional override for environment STUN URLs (defaults to `process.env.KETTU_STUN_URLS`). */
  envStun?(): readonly string[]
  /** Notifies when a fresh UDP STUN probe updates NAT or reachability diagnostics. */
  onChanged?(): void
  probeOptions?: StunProberOptions
}

/**
 * Zero-third-party STUN pool combining:
 * 1. Self-hosted `kettu-relay` STUN endpoints (`GET /v1` `RelayInfo.stun`),
 * 2. Official Ed25519-verified `RegionList.stun` (only when `cloudAllowed()` is true),
 * 3. User-configured `KETTU_STUN_URLS` overrides,
 * ranked by real UDP RTT via `StunProber`.
 */
export class StunPool {
  readonly prober: StunProber
  private readonly ownCache = new Map<string, { at: number; stun: string[] }>()
  private readonly ownInflight = new Map<string, Promise<string[]>>()
  private readonly now: () => number
  private policyEpoch = 0

  constructor(private readonly options: StunPoolOptions) {
    this.now = options.probeOptions?.now ?? Date.now
    this.prober = new StunProber(options.probeOptions)
  }

  /** Clears cached UDP RTT rankings (e.g. on network change, Local mode toggle, or wake). */
  invalidate(): void {
    this.policyEpoch++
    this.prober.invalidate()
  }

  /** Records STUN endpoints already parsed from a self-hosted relay's `GET /v1`. */
  seedOwnRelay(
    url: string,
    pin: string | null | undefined,
    stun: readonly string[] | undefined,
  ): void {
    const key = `${url}\0${pin ?? ''}`
    const resolved = resolveRelayStunUrls(stun, url)
    this.ownCache.set(key, { at: this.now(), stun: resolved })
  }

  /** Collects candidate STUN URLs in priority order without waiting on network I/O. */
  candidates(): string[] {
    return this.collectCandidates().urls
  }

  /** Returns live zero-third-party STUN source & NAT diagnostics for Connection Topology. */
  diagnostics(): P2pNodeDiagnostics {
    const { urls, sources } = this.collectCandidates()
    return {
      available: this.options.factory() !== null,
      nat: this.prober.lastNat,
      stunSources: sources,
      stunCount: urls.length,
    }
  }

  /** Warms self-hosted `/v1` STUN info and runs a fresh UDP multi-STUN probe on demand. */
  async probeNow(): Promise<P2pNodeDiagnostics> {
    this.prober.invalidate()
    await this.warmOwnRelays(OWN_RELAY_WARM_BUDGET_MS)
    const epochBefore = this.policyEpoch
    const cloudBefore = this.options.cloudAllowed()
    const candidates = this.candidates()
    if (candidates.length > 0) {
      await this.prober.probe(candidates, {
        shouldCache: () =>
          this.policyEpoch === epochBefore && this.options.cloudAllowed() === cloudBefore,
      })
      if (this.policyEpoch !== epochBefore || this.options.cloudAllowed() !== cloudBefore) {
        this.prober.invalidate()
      }
      this.options.onChanged?.()
    }
    return this.diagnostics()
  }

  private collectCandidates(): { urls: string[]; sources: StunSourceKind[] } {
    const urls: string[] = []
    const sources: StunSourceKind[] = []
    const seen = new Set<string>()
    const push = (items: readonly string[], source: StunSourceKind): void => {
      let added = false
      for (const raw of items) {
        const parsed = parseStunEndpoint(raw)
        if (!parsed) continue
        added = true
        const key = parsed.url.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        urls.push(parsed.url)
      }
      if (added && !sources.includes(source)) sources.push(source)
    }

    push(this.options.localOwnStun?.() ?? [], 'own-relay')
    for (const own of this.options.ownRelays?.() ?? []) {
      const cached = this.ownCache.get(`${own.url}\0${own.pin ?? ''}`)
      if (cached) push(cached.stun, 'own-relay')
    }
    if (this.options.cloudAllowed()) {
      push(this.options.signedStun(), 'cloud')
    }
    const envUrls = this.options.envStun?.() ?? parseEnvStunUrls(process.env[KETTU_STUN_URLS_ENV])
    push(envUrls, 'custom')
    return { urls, sources }
  }

  private async warmOwnRelays(budgetMs?: number): Promise<void> {
    const fetchInfo = this.options.fetchOwnInfo
    const list = this.options.ownRelays?.() ?? []
    if (!fetchInfo || list.length === 0) return

    const tasks: Promise<unknown>[] = []
    const now = this.now()
    for (const own of list) {
      const key = `${own.url}\0${own.pin ?? ''}`
      const cached = this.ownCache.get(key)
      if (cached && now - cached.at < OWN_RELAY_STUN_TTL_MS) continue
      let pending = this.ownInflight.get(key)
      if (!pending) {
        pending = (async () => {
          try {
            const raw = await fetchInfo(`${own.url}${relayInfoPath()}`, own.pin ?? undefined)
            const info = parseRelayInfo(raw)
            const resolved = resolveRelayStunUrls(info?.stun, own.url)
            this.ownCache.set(key, { at: this.now(), stun: resolved })
            return resolved
          } catch {
            // Cache empty result briefly (60s) so offline own-relays are not hammered per punch.
            this.ownCache.set(key, {
              at: this.now() - (OWN_RELAY_STUN_TTL_MS - 60_000),
              stun: [],
            })
            return []
          } finally {
            this.ownInflight.delete(key)
          }
        })()
        this.ownInflight.set(key, pending)
      }
      tasks.push(pending)
    }
    if (tasks.length === 0) return
    const all = Promise.all(tasks)
    if (budgetMs === undefined || budgetMs <= 0) {
      await all
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        all,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, budgetMs)
          ;(timer as unknown as { unref?: () => void }).unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  peerSystem(): PeerSystem | null {
    const create = this.options.factory()
    if (!create) return null
    return {
      create,
      stun: () => selectStunServers(this.prober.peekRanked(this.candidates())),
      prepare: async () => {
        await this.warmOwnRelays(OWN_RELAY_WARM_BUDGET_MS)
        const epochBefore = this.policyEpoch
        const cloudBefore = this.options.cloudAllowed()
        const isPolicySame = (): boolean =>
          this.policyEpoch === epochBefore && this.options.cloudAllowed() === cloudBefore

        const candidates = this.candidates()
        if (candidates.length === 0) return { stun: [] }
        const prevNat = this.prober.lastNat
        let snapshot = await this.prober.probe(candidates, { shouldCache: isPolicySame })
        let currentCandidates = this.candidates()
        if (currentCandidates.length === 0) return { stun: [] }
        if (!isPolicySame()) {
          // Policy changed mid-probe (e.g. Local Mode enabled): discard stale cloud URLs and NAT
          // classification from the previous policy generation.
          this.prober.invalidate()
          return { stun: selectStunServers(currentCandidates) }
        }

        // If background own-relay discovery finished while the initial probe was running, probe
        // the expanded candidate set within a bounded follow-up budget so newly available live
        // own-relay STUN endpoints rank ahead of unreachable cloud endpoints.
        const probedSet = new Set(candidates.map((u) => u.toLowerCase()))
        if (currentCandidates.some((u) => !probedSet.has(u.toLowerCase()))) {
          this.prober.invalidate()
          snapshot = await this.prober.probe(currentCandidates, {
            shouldCache: isPolicySame,
            timeoutMs: Math.min(
              this.options.probeOptions?.timeoutMs ?? DEFAULT_STUN_PROBE_TIMEOUT_MS,
              500,
            ),
            retryAfterMs: 0,
          })
          currentCandidates = this.candidates()
          if (currentCandidates.length === 0) return { stun: [] }
          if (!isPolicySame()) {
            this.prober.invalidate()
            return { stun: selectStunServers(currentCandidates) }
          }
        }

        const allowed = new Set(currentCandidates.map((u) => u.toLowerCase()))
        const eligibleRanked = snapshot.ranked.filter((u) => allowed.has(u.toLowerCase()))
        if (snapshot.nat !== prevNat) this.options.onChanged?.()
        return { stun: selectStunServers(eligibleRanked), nat: snapshot.nat }
      },
      signedRegions: () =>
        this.options.cloudAllowed() ? (this.options.signedList?.() ?? null) : null,
      ingestSignedRegions: async (list) => {
        if (!this.options.cloudAllowed() || !this.options.ingestSignedList) return
        if (await this.options.ingestSignedList(list)) {
          this.prober.invalidate()
        }
      },
    }
  }
}
