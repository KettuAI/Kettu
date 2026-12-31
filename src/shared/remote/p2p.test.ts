// Unit tests for P2P signaling validation, anti-abuse guards, STUN-only selection (ZERO TURN),
// multi-STUN NAT diagnostics, per-device host rate limiting, single-PC dual-channel (`kettu` +
// `kettu-data`), backoff, and anonymous daily P2P failure telemetry schema.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DataChannelLike } from './datachannel-transport'
import {
  diagnoseNatFromCandidates,
  iceServersOf,
  isP2pMessage,
  isStunUrl,
  MAX_P2P_CANDIDATE,
  MAX_P2P_CANDIDATES,
  MAX_P2P_SDP,
  normalizeStunUrl,
  onlyDataSection,
  P2P_DATA_LABEL,
  P2P_LABEL,
  P2pBackoff,
  P2pPunchError,
  parseP2p,
  PeerAnswers,
  PeerOffer,
  selectStunServers,
  type P2pChannelLabel,
  type P2pMessage,
  type PeerSystem,
  type RtcConfig,
  type RtcIceCandidateInit,
  type RtcPeerConnection,
  type RtcSessionDescription,
} from './p2p'
import { parseRelayStats, RelayStats, type RelayStatsState } from './relay-report'
import type { Transport } from './transport'

const DATA_SDP = [
  'v=0',
  'o=- 1 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=mid:0',
].join('\r\n')

const MEDIA_SDP = [DATA_SDP, 'm=video 9 UDP/TLS/RTP/SAVPF 96', 'a=mid:1'].join('\r\n')

const CANDIDATE = 'candidate:1 1 udp 2122260223 192.168.1.5 54321 typ host'

class FakeChannel implements DataChannelLike {
  binaryType = 'blob'
  readyState = 'connecting'
  bufferedAmount = 0
  bufferedAmountLowThreshold = 0
  onopen: ((event: unknown) => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  onbufferedamountlow: ((event: unknown) => void) | null = null
  closed = false
  readonly sent: Uint8Array[] = []

  constructor(readonly label: string) {}

  send(data: Uint8Array): void {
    this.sent.push(data.slice())
  }

  open(): void {
    this.readyState = 'open'
    this.onopen?.(null)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.readyState = 'closed'
    this.onclose?.(null)
  }
}

class FakePeerConnection implements RtcPeerConnection {
  connectionState = 'new'
  iceConnectionState = 'new'
  localDescription: RtcSessionDescription | null = null
  onicecandidate: ((event: { candidate: RtcIceCandidateInit | null }) => void) | null = null
  ondatachannel: ((event: { channel: DataChannelLike }) => void) | null = null
  onconnectionstatechange: ((event: unknown) => void) | null = null
  oniceconnectionstatechange: ((event: unknown) => void) | null = null
  readonly channels: FakeChannel[] = []
  readonly added: RtcIceCandidateInit[] = []
  remote: RtcSessionDescription | null = null
  closed = false

  constructor(readonly config: RtcConfig) {}

  createDataChannel(label: string): DataChannelLike {
    const ch = new FakeChannel(label)
    this.channels.push(ch)
    return ch
  }

  async createOffer(): Promise<RtcSessionDescription> {
    return { type: 'offer', sdp: DATA_SDP }
  }

  async createAnswer(): Promise<RtcSessionDescription> {
    return { type: 'answer', sdp: DATA_SDP }
  }

  async setLocalDescription(description?: RtcSessionDescription): Promise<void> {
    this.localDescription = description ?? { type: 'offer', sdp: DATA_SDP }
  }

  async setRemoteDescription(description: RtcSessionDescription): Promise<void> {
    this.remote = description
  }

  async addIceCandidate(candidate: RtcIceCandidateInit): Promise<void> {
    this.added.push(candidate)
  }

  found(candidate: string, sdpMid = '0'): void {
    this.onicecandidate?.({ candidate: { candidate, sdpMid } })
  }

  /** Moves to `state` and says so, as the backend does when ICE, DTLS or SCTP settles. */
  become(state: string): void {
    this.connectionState = state
    this.onconnectionstatechange?.(null)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.connectionState = 'closed'
    // A closing connection takes its channels with it, also those not open yet.
    for (const channel of this.channels) channel.close()
  }
}

function fakeSystem(stunServers: readonly string[] = []): PeerSystem & {
  peers: FakePeerConnection[]
} {
  const peers: FakePeerConnection[] = []
  return {
    peers,
    stun: () => stunServers,
    create: (config) => {
      const pc = new FakePeerConnection(config)
      peers.push(pc)
      return pc
    },
  }
}

const flush = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('P2P signaling parsing and anti-abuse validation', () => {
  it('accepts valid single-data-section SDP and rejects audio/video/multi-section or oversized SDP', () => {
    expect(onlyDataSection(DATA_SDP)).toBe(true)
    expect(onlyDataSection(MEDIA_SDP)).toBe(false)
    expect(onlyDataSection('v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111')).toBe(false)
    expect(onlyDataSection(`${DATA_SDP}\r\n${DATA_SDP}`)).toBe(false)
    expect(onlyDataSection(`${DATA_SDP}\r\na=x:${'a'.repeat(MAX_P2P_SDP)}`)).toBe(false)

    expect(parseP2p({ type: 'p2p.offer', id: 'abc123', sdp: DATA_SDP })).toEqual({
      type: 'p2p.offer',
      id: 'abc123',
      sdp: DATA_SDP,
    })
    expect(parseP2p({ type: 'p2p.offer', id: 'abc123', sdp: MEDIA_SDP })).toBeNull()
    expect(
      parseP2p({ type: 'p2p.offer', id: 'abc123', sdp: 'x'.repeat(MAX_P2P_SDP + 1) }),
    ).toBeNull()
    expect(parseP2p({ type: 'p2p.offer', id: '../bad', sdp: DATA_SDP })).toBeNull()
    expect(
      parseP2p({
        type: 'p2p.candidate',
        id: 'abc123',
        candidate: 'a'.repeat(MAX_P2P_CANDIDATE + 1),
        mid: '0',
      }),
    ).toBeNull()
    expect(isP2pMessage({ type: 'p2p.offer', id: 'bad' })).toBe(true)
    expect(isP2pMessage({ type: 'request', id: 1 })).toBe(false)
  })
})

describe('STUN-only selection (ZERO TURN) and multi-STUN NAT diagnostics', () => {
  it('normalizes bare host:port STUN entries, selects top 3 distinct IPv4/IPv6 STUN servers, and strips all TURN URLs', () => {
    expect(normalizeStunUrl('stun1.kettu.sh:3478')).toBe('stun:stun1.kettu.sh:3478')
    expect(normalizeStunUrl('[2001:db8::1]:3478')).toBe('stun:[2001:db8::1]:3478')
    expect(normalizeStunUrl('stun:stun2.kettu.sh:3478')).toBe('stun:stun2.kettu.sh:3478')
    expect(normalizeStunUrl('turn:turn.example.com:3478')).toBeNull()
    expect(normalizeStunUrl('turns:user:pass@turn.example.com:5349')).toBeNull()
    expect(isStunUrl('turn:relay.example.com:3478')).toBe(false)

    const picked = selectStunServers([
      'turn:blocked.example.com:3478',
      'turns:blocked2.example.com:5349',
      'stun1.kettu.sh:3478',
      'stun1.kettu.sh:3478',
      'stun2.kettu.sh:3478',
      'stun3.kettu.sh:3478',
      '[2001:db8::1]:3478',
    ])
    expect(picked).toHaveLength(3)
    expect(picked.every((u) => /^stuns?:/.test(u))).toBe(true)
    expect(picked).toContain('stun:[2001:db8::1]:3478')
    expect(iceServersOf(picked)).toEqual(picked.map((urls) => ({ urls })))
  })

  it.each(['candidate:', 'a=candidate:'])('recognizes a UDP srflx candidate with %s', (prefix) => {
    const line = `${prefix}1 1 UDP 1686052607 203.0.113.10 41001 typ srflx raddr 192.168.1.5 rport 55000`
    expect(diagnoseNatFromCandidates([line], true, 'ice_failed')).toBe('ice_failed')
  })

  it('keeps the transport failure for a UDP srflx line with an unreadable port', () => {
    const line = 'a=candidate:2 1 UDP 1686052607 203.0.113.10 ? typ srflx'
    expect(diagnoseNatFromCandidates([CANDIDATE, line], true, 'timeout')).toBe('timeout')
    expect(diagnoseNatFromCandidates([line], true, 'ice_failed')).toBe('ice_failed')
  })

  it('requires UDP and srflx on the same candidate to rule out blocked UDP', () => {
    const tcp = 'candidate:2 1 tcp 1686052607 203.0.113.10 41001 typ srflx'
    expect(diagnoseNatFromCandidates([], true, 'timeout')).toBe('udp_blocked')
    expect(diagnoseNatFromCandidates([CANDIDATE, tcp], true, 'ice_failed')).toBe('udp_blocked')
  })

  it.each(['', ' raddr 0.0.0.0 rport 0'])(
    'avoids inferring symmetric NAT from an unknown local endpoint (%j)',
    (tail) => {
      const candidates = [
        `candidate:1 1 udp 1686052607 203.0.113.10 41001 typ srflx${tail}`,
        `candidate:2 1 udp 1686052607 203.0.113.10 41002 typ srflx${tail}`,
      ]
      expect(diagnoseNatFromCandidates(candidates, true, 'timeout')).toBe('timeout')
    },
  )

  it('diagnoses symmetric NAT, UDP blocked, and timeout/ICE failure from local candidates', () => {
    const symmetric = [
      'candidate:1 1 udp 1686052607 203.0.113.10 41001 typ srflx raddr 192.168.1.5 rport 55000',
      'candidate:2 1 udp 1686052607 203.0.113.10 41002 typ srflx raddr 192.168.1.5 rport 55000',
    ]
    expect(diagnoseNatFromCandidates(symmetric, true, 'timeout')).toBe('symmetric_nat')

    const coneNat = [
      'candidate:1 1 udp 1686052607 203.0.113.10 41001 typ srflx raddr 192.168.1.5 rport 55000',
      'candidate:2 1 udp 1686052607 203.0.113.10 41001 typ srflx raddr 192.168.1.5 rport 55000',
    ]
    expect(diagnoseNatFromCandidates(coneNat, true, 'timeout')).toBe('timeout')

    const hostOnly = ['candidate:1 1 udp 2122260223 192.168.1.5 55000 typ host']
    expect(diagnoseNatFromCandidates(hostOnly, true, 'timeout')).toBe('udp_blocked')
    expect(diagnoseNatFromCandidates(hostOnly, false, 'ice_failed')).toBe('ice_failed')
  })
})

describe('Host PeerAnswers rate limiting, candidate cap, and single-PC dual-channel', () => {
  it('enforces per-device rate limit (max 6 offers/min) and candidate cap (max 32)', async () => {
    let now = 1_000
    const sys = fakeSystem(['stun1.kettu.sh:3478'])
    const sent: P2pMessage[] = []
    const host = new PeerAnswers({
      system: sys,
      send: (m) => sent.push(m),
      accept: () => {},
      now: () => now,
    })

    for (let i = 1; i <= 6; i++) {
      host.signal({ type: 'p2p.offer', id: `offer_${i}`, sdp: DATA_SDP })
    }
    expect(sys.peers).toHaveLength(6)

    // 7th offer within 60s window is immediately rate-limited with `p2p.close { reason: 'rate_limited' }`.
    host.signal({ type: 'p2p.offer', id: 'offer_7', sdp: DATA_SDP })
    expect(sys.peers).toHaveLength(6)
    expect(sent.at(-1)).toEqual({
      type: 'p2p.close',
      id: 'offer_7',
      reason: 'rate_limited',
    })

    // Candidate cap on active offer_6: at most MAX_P2P_CANDIDATES (32) forwarded.
    await flush()
    for (let i = 0; i < MAX_P2P_CANDIDATES + 10; i++) {
      host.signal({ type: 'p2p.candidate', id: 'offer_6', candidate: CANDIDATE, mid: '0' })
    }
    expect(sys.peers[5]!.added).toHaveLength(MAX_P2P_CANDIDATES)

    // After 60s window passes, offers are accepted again.
    now += 61_000
    host.signal({ type: 'p2p.offer', id: 'offer_8', sdp: DATA_SDP })
    expect(sys.peers).toHaveLength(7)
    host.close()
  })

  it('supports single-RTCPeerConnection dual-channel (kettu + kettu-data) and closes PC only when all channels end', async () => {
    const sys = fakeSystem()
    const accepted: Array<{ transport: Transport; label: P2pChannelLabel }> = []
    const host = new PeerAnswers({
      system: sys,
      send: () => {},
      accept: (transport, label) => accepted.push({ transport, label }),
    })

    host.signal({ type: 'p2p.offer', id: 'dual_1', sdp: DATA_SDP })
    await flush()
    const pc = sys.peers[0]!

    const bogus = new FakeChannel('evil')
    pc.ondatachannel?.({ channel: bogus })
    expect(bogus.closed).toBe(true)

    const chControl = new FakeChannel(P2P_LABEL)
    pc.ondatachannel?.({ channel: chControl })
    chControl.open()

    const chData = new FakeChannel(P2P_DATA_LABEL)
    pc.ondatachannel?.({ channel: chData })
    chData.open()

    expect(accepted.map((a) => a.label)).toEqual([P2P_LABEL, P2P_DATA_LABEL])

    // Closing first channel keeps PC alive for the second channel!
    accepted[0]!.transport.close()
    expect(pc.closed).toBe(false)

    // Closing second channel releases and closes the shared PC cleanly.
    accepted[1]!.transport.close()
    expect(pc.closed).toBe(true)
    host.close()
  })
})

describe('Device PeerOffer NAT diagnosis and exponential backoff', () => {
  it('classifies timeout with symmetric STUN candidates as P2pPunchError(symmetric_nat)', async () => {
    vi.useFakeTimers()
    const sys = fakeSystem(['stun1.kettu.sh:3478', 'stun2.kettu.sh:3478'])
    const sent: P2pMessage[] = []
    const offer = new PeerOffer({
      system: sys,
      label: P2P_DATA_LABEL,
      send: (m) => sent.push(m),
      timeoutMs: 1_000,
    })
    await flush()
    const pc = sys.peers[0]!
    expect(pc.config.iceServers).toEqual([
      { urls: 'stun:stun1.kettu.sh:3478' },
      { urls: 'stun:stun2.kettu.sh:3478' },
    ])
    pc.found('candidate:1 1 udp 1686052607 198.51.100.5 31001 typ srflx raddr 10.0.0.2 rport 50000')
    pc.found(
      'a=candidate:2 1 udp 1686052607 198.51.100.5 31002 typ srflx raddr 10.0.0.2 rport 50000',
    )
    vi.advanceTimersByTime(1_000)

    await expect(offer.opened).rejects.toSatisfy(
      (err: unknown) => err instanceof P2pPunchError && err.reason === 'symmetric_nat',
    )
    expect(pc.closed).toBe(true)
  })

  it('backs off exponentially on failures and resets on success or manual reset', () => {
    let now = 10_000
    const backoff = new P2pBackoff(2_000, 16_000, () => now)
    expect(backoff.canAttempt()).toBe(true)
    expect(backoff.recordFailure('timeout')).toBe(2_000)
    expect(backoff.canAttempt()).toBe(false)
    expect(backoff.retryAfterMs()).toBe(2_000)
    now += 2_000
    expect(backoff.canAttempt()).toBe(true)
    expect(backoff.recordFailure('timeout')).toBe(4_000)
    expect(backoff.recordFailure('symmetric_nat')).toBe(8_000)
    backoff.reset()
    expect(backoff.canAttempt()).toBe(true)
  })
})

describe('Who closes a data channel that is still opening (#9218)', () => {
  /** An offer whose first channel is open. */
  async function openedOffer(): Promise<{
    offer: PeerOffer
    pc: FakePeerConnection
    first: Transport
  }> {
    const sys = fakeSystem()
    const offer = new PeerOffer({ system: sys, label: P2P_DATA_LABEL, send: () => {} })
    await flush()
    const pc = sys.peers[0]!
    pc.connectionState = 'connected'
    pc.channels[0]!.open()
    return { offer, pc, first: await offer.opened }
  }

  it('keeps the connection while a second channel opens and the only open one closes', async () => {
    const { offer, pc, first } = await openedOffer()
    const opening = offer.openChannel(P2P_DATA_LABEL)
    opening.catch(() => {})

    first.close()
    expect(pc.closed).toBe(false)

    pc.channels[1]!.open()
    const second = await opening
    expect(offer.isReusable).toBe(true)

    second.close()
    expect(pc.closed).toBe(true)
  })

  it('closes the connection when the channel it was kept for does not open', async () => {
    const { offer, pc, first } = await openedOffer()
    const opening = offer.openChannel(P2P_DATA_LABEL)

    first.close()
    pc.channels[1]!.close()

    await expect(opening).rejects.toMatchObject({ reason: 'closed' })
    expect(pc.closed).toBe(true)
  })

  it('refuses the dial with the reason the host gave up, not as closed', async () => {
    const hostSys = fakeSystem()
    const toDevice: P2pMessage[] = []
    const host = new PeerAnswers({
      system: hostSys,
      send: (message) => toDevice.push(message),
      accept: () => {},
    })
    const deviceSys = fakeSystem()
    const offer = new PeerOffer({
      system: deviceSys,
      label: P2P_DATA_LABEL,
      send: (message) => host.signal(message),
    })
    await flush()
    await flush()
    // The device's side is still connecting when the host's fails.
    hostSys.peers[0]!.become('failed')
    for (const message of toDevice) offer.signal(message)

    expect(toDevice.at(-1)).toEqual({ type: 'p2p.close', id: offer.id, reason: 'ice_failed' })
    await expect(offer.opened).rejects.toMatchObject({ reason: 'ice_failed' })
    host.close()
  })

  it('says a host attempt that never opened timed out', async () => {
    vi.useFakeTimers()
    const sent: P2pMessage[] = []
    const host = new PeerAnswers({
      system: fakeSystem(),
      send: (message) => sent.push(message),
      accept: () => {},
      timeoutMs: 1_000,
    })
    host.signal({ type: 'p2p.offer', id: 'slow_1', sdp: DATA_SDP })
    vi.advanceTimersByTime(1_000)
    expect(sent.at(-1)).toEqual({ type: 'p2p.close', id: 'slow_1', reason: 'timeout' })
    host.close()
  })
})

describe('Anonymous daily P2P telemetry schema in RelayStats', () => {
  it('emits canonical attempts/opened/failedTimeout/failedSymmetricNat/failedUdpBlocked schema with sum invariant', () => {
    let saved: RelayStatsState | null = null
    let now = new Date(2026, 11, 14, 10, 0, 0).getTime()
    const stats = new RelayStats({
      save: (state) => {
        saved = structuredClone(state)
      },
      now: () => now,
    })

    stats.punched(true)
    stats.punched(true)
    stats.punched(false, 'timeout')
    stats.punched(false, 'symmetric_nat')
    stats.punched(false, 'symmetric_nat')
    stats.punched(false, 'udp_blocked')

    // Roll to next local day -> report is due.
    now = new Date(2026, 11, 15, 9, 0, 0).getTime()
    const report = stats.due('desktop')
    expect(report).not.toBeNull()
    expect(report!.p2p).toEqual({
      attempts: 6,
      opened: 2,
      failedTimeout: 1,
      failedSymmetricNat: 2,
      failedUdpBlocked: 1,
    })

    // Round-trip persistence clamps counts and enforces opened + failures <= attempts.
    const restored = parseRelayStats({
      current: {
        day: '2026-12-15',
        regions: {},
        p2p: {
          attempts: 5,
          opened: 3,
          failedTimeout: 2,
          failedSymmetricNat: 9,
          failedUdpBlocked: 4,
        },
      },
      pending: null,
      sentOn: null,
    })
    expect(restored?.current?.p2p).toEqual({
      attempts: 5,
      opened: 3,
      failedTimeout: 2,
    })
    expect(saved).not.toBeNull()
  })
})
