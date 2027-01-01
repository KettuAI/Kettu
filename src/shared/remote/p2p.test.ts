// Unit tests for P2P signaling validation, anti-abuse guards, STUN-only selection (ZERO TURN),
// multi-STUN NAT diagnostics, per-device host rate limiting, single-PC dual-channel (`kettu` +
// `kettu-data`), backoff, and anonymous daily P2P failure telemetry schema.

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Channel } from './channel'
import type { DataChannelLike } from './datachannel-transport'
import {
  ControlP2pUpgrader,
  filterComparedLinkRoutes,
  PeerConnector,
  pickComparedLinkRoute,
} from './link-p2p'
import { generateKeyPair, Handshake } from './noise'
import { PathTimes, SLOWER_P2P_RECHECK_MS, type PathRef } from './paths'
import {
  diagnoseNatFromCandidates,
  iceServersOf,
  isP2pMessage,
  isStunUrl,
  isUsableIceCandidate,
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
  RESERVED_REFLEXIVE_CANDIDATES,
  selectStunServers,
  type P2pChannelLabel,
  type P2pMessage,
  type PeerSystem,
  type RtcConfig,
  type RtcIceCandidateInit,
  type RtcPeerConnection,
  type RtcSessionDescription,
} from './p2p'
import type { SignedRegionList } from './relay-regions'
import { parseRelayStats, RelayStats, type RelayStatsState } from './relay-report'
import {
  createStunBindingRequest,
  parseEnvStunUrls,
  parseStunBindingResponse,
  parseStunEndpoint,
  resolveRelayStunUrls,
  STUN_BINDING_REQUEST,
  STUN_BINDING_RESPONSE,
  STUN_MAGIC_COOKIE,
} from './stun'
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

describe('RFC 5389 STUN wire codec and zero-third-party URL resolution', () => {
  it('encodes Binding Requests and authenticates IPv4/IPv6 XOR-MAPPED-ADDRESS responses', () => {
    const fixedTx = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
    const req = createStunBindingRequest(fixedTx)
    expect(req.packet.byteLength).toBe(20)
    const reqView = new DataView(req.packet.buffer)
    expect(reqView.getUint16(0, false)).toBe(STUN_BINDING_REQUEST)
    expect(reqView.getUint16(2, false)).toBe(0)
    expect(reqView.getUint32(4, false)).toBe(STUN_MAGIC_COOKIE)

    // Build an IPv4 XOR-MAPPED-ADDRESS (203.0.113.42:54321) + OTHER-ADDRESS (198.51.100.9:3479) reply.
    const v4Reply = new Uint8Array(20 + 12 + 12)
    const v4View = new DataView(v4Reply.buffer)
    v4View.setUint16(0, STUN_BINDING_RESPONSE, false)
    v4View.setUint16(2, 24, false)
    v4View.setUint32(4, STUN_MAGIC_COOKIE, false)
    v4Reply.set(fixedTx, 8)
    // XOR-MAPPED-ADDRESS (0x0020)
    v4View.setUint16(20, 0x0020, false)
    v4View.setUint16(22, 8, false)
    v4Reply[25] = 0x01
    v4View.setUint16(26, 54321 ^ (STUN_MAGIC_COOKIE >>> 16), false)
    const ip4 = [203, 0, 113, 42]
    for (let i = 0; i < 4; i++) v4Reply[28 + i] = ip4[i]! ^ v4Reply[4 + i]!
    // OTHER-ADDRESS (0x802c)
    v4View.setUint16(32, 0x802c, false)
    v4View.setUint16(34, 8, false)
    v4Reply[37] = 0x01
    v4View.setUint16(38, 3479, false)
    v4Reply.set([198, 51, 100, 9], 40)

    expect(parseStunBindingResponse(v4Reply, fixedTx)).toEqual({
      mapped: { family: 'ipv4', ip: '203.0.113.42', port: 54321 },
      other: { family: 'ipv4', ip: '198.51.100.9', port: 3479 },
    })

    // Spoofed transaction ID must be rejected.
    const wrongTx = fixedTx.slice()
    wrongTx[11] = 99
    expect(parseStunBindingResponse(v4Reply, wrongTx)).toBeNull()

    // IPv6 XOR-MAPPED-ADDRESS (2001:db8:0:0:0:0:0:1, port 49152).
    const v6Reply = new Uint8Array(20 + 24)
    const v6View = new DataView(v6Reply.buffer)
    v6View.setUint16(0, STUN_BINDING_RESPONSE, false)
    v6View.setUint16(2, 24, false)
    v6View.setUint32(4, STUN_MAGIC_COOKIE, false)
    v6Reply.set(fixedTx, 8)
    v6View.setUint16(20, 0x0020, false)
    v6View.setUint16(22, 20, false)
    v6Reply[25] = 0x02
    v6View.setUint16(26, 49152 ^ (STUN_MAGIC_COOKIE >>> 16), false)
    const rawIp6 = new Uint8Array([0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])
    for (let i = 0; i < 16; i++) v6Reply[28 + i] = rawIp6[i]! ^ v6Reply[4 + i]!
    expect(parseStunBindingResponse(v6Reply, fixedTx)).toEqual({
      mapped: { family: 'ipv6', ip: '2001:db8:0:0:0:0:0:1', port: 49152 },
    })
  })

  it('resolves own-relay :port shorthands, parses env overrides, and rejects TURN everywhere', () => {
    expect(
      resolveRelayStunUrls(
        [':3478', 'stun::3479', 'stun2.corp.internal:3478', 'turn:evil.example:3478'],
        'https://relay.corp.internal:8443',
      ),
    ).toEqual([
      'stun:relay.corp.internal:3478',
      'stun:relay.corp.internal:3479',
      'stun:stun2.corp.internal:3478',
    ])

    expect(resolveRelayStunUrls([':3478'], 'https://[2001:db8::9]:8443')).toEqual([
      'stun:[2001:db8::9]:3478',
    ])

    expect(parseEnvStunUrls('stun1.corp.internal:3478, turn:bad:3478  [2001:db8::2]:3479')).toEqual(
      ['stun:stun1.corp.internal:3478', 'stun:[2001:db8::2]:3479'],
    )

    expect(parseStunEndpoint('[2001:db8::2]:3479')).toEqual({
      url: 'stun:[2001:db8::2]:3479',
      scheme: 'stun',
      host: '2001:db8::2',
      port: 3479,
      ipv6Literal: true,
    })
  })
})

describe('ICE candidate filtering, srflx reservation, and signed region forwarding', () => {
  it('filters Fake-IP, link-local, unspecified, and multicast candidates while keeping valid ones', () => {
    const cand = (addr: string, typ = 'host'): string =>
      `candidate:1 1 udp 2122260223 ${addr} 54321 typ ${typ}`

    expect(isUsableIceCandidate(cand('198.18.0.15'))).toBe(false)
    expect(isUsableIceCandidate(cand('198.19.255.254'))).toBe(false)
    expect(isUsableIceCandidate(cand('fdfe:dcba:9876::1'))).toBe(false)
    expect(isUsableIceCandidate(cand('169.254.12.34'))).toBe(false)
    expect(isUsableIceCandidate(cand('fe80::1234'))).toBe(false)
    expect(isUsableIceCandidate(cand('0.0.0.0'))).toBe(false)
    expect(isUsableIceCandidate(cand('224.0.0.251'))).toBe(false)

    expect(isUsableIceCandidate(cand('192.168.1.25'))).toBe(true)
    expect(isUsableIceCandidate(cand('100.64.10.2'))).toBe(true)
    expect(isUsableIceCandidate(cand('127.0.0.1'))).toBe(true)
    expect(isUsableIceCandidate(cand('::1'))).toBe(true)
    expect(isUsableIceCandidate(cand('203.0.113.8', 'srflx'))).toBe(true)
    expect(isUsableIceCandidate(cand('a1b2c3d4.local'))).toBe(true)
    // libdatachannel / legacy polyfill `a=candidate:...` trickle lines must also be accepted.
    expect(
      isUsableIceCandidate(
        'a=candidate:2 1 UDP 1678769919 203.0.113.3 40054 typ srflx raddr 0.0.0.0 rport 0',
      ),
    ).toBe(true)
  })

  it('reserves reflexive candidate slots so virtual NIC host floods never starve srflx candidates', async () => {
    const sys = fakeSystem(['stun1.kettu.sh:3478'])
    const sent: P2pMessage[] = []
    const offer = new PeerOffer({
      system: sys,
      label: P2P_LABEL,
      send: (m) => sent.push(m),
    })
    await flush()
    const pc = sys.peers[0]!

    // Emit Fake-IP noise + 70 virtual NIC host candidates before 3 srflx candidates arrive.
    pc.found('candidate:0 1 udp 2122260223 198.18.0.2 50000 typ host')
    for (let i = 0; i < 70; i++) {
      pc.found(
        `candidate:${i + 1} 1 udp 2122260223 10.10.${i >> 8}.${(i & 0xff) + 1} 50000 typ host`,
      )
    }
    for (let s = 1; s <= 3; s++) {
      pc.found(
        `candidate:9${s} 1 udp 1686052607 203.0.113.${s} 4100${s} typ srflx raddr 10.10.0.1 rport 50000`,
      )
    }

    const candidates = sent.filter(
      (m): m is Extract<P2pMessage, { type: 'p2p.candidate' }> => m.type === 'p2p.candidate',
    )
    const hostSent = candidates.filter((c) => c.candidate.includes('typ host'))
    const srflxSent = candidates.filter((c) => c.candidate.includes('typ srflx'))

    expect(hostSent).toHaveLength(MAX_P2P_CANDIDATES - RESERVED_REFLEXIVE_CANDIDATES)
    expect(srflxSent).toHaveLength(3)
    expect(candidates.some((c) => c.candidate.includes('198.18.'))).toBe(false)
    offer.close()
  })

  it('forwards SignedRegionList on p2p.offer and ingests it before host STUN preparation', async () => {
    const sampleRegions: SignedRegionList = {
      key: 'k1',
      payload: 'eyJ2IjoxfQ',
      signature: 'A'.repeat(86),
    }
    const order: string[] = []
    let ingested: SignedRegionList | null = null

    const deviceSys = fakeSystem(['stun1.kettu.sh:3478'])
    deviceSys.signedRegions = () => sampleRegions

    const hostSys = fakeSystem()
    hostSys.ingestSignedRegions = async (list) => {
      order.push('ingest')
      ingested = list
    }
    hostSys.prepare = async () => {
      order.push('prepare')
      return { stun: ['stun:stun-from-offer.kettu.sh:3478'], nat: 'cone' }
    }

    const host = new PeerAnswers({
      system: hostSys,
      send: () => {},
      accept: () => {},
    })
    const outbound: P2pMessage[] = []
    const offer = new PeerOffer({
      system: deviceSys,
      label: P2P_LABEL,
      send: (m) => {
        const parsed = parseP2p(m)
        expect(parsed).not.toBeNull()
        outbound.push(parsed!)
        host.signal(parsed!)
      },
    })
    await flush()
    await flush()

    expect(outbound[0]).toMatchObject({
      type: 'p2p.offer',
      regions: sampleRegions,
    })
    expect(ingested).toEqual(sampleRegions)
    expect(order).toEqual(['ingest', 'prepare'])
    expect(hostSys.peers[0]!.config.iceServers).toEqual([
      { urls: 'stun:stun-from-offer.kettu.sh:3478' },
    ])
    expect(diagnoseNatFromCandidates([], true, 'timeout', 'symmetric_nat')).toBe('symmetric_nat')

    offer.close()
    host.close()
  })
})

describe('PeerConnector, ControlP2pUpgrader, and manual preferred-relay vs P2P comparisons', () => {
  it('keeps an active RTCPeerConnection alive across noteSlowerThanRelay while kettu-data is open', async () => {
    const sys = fakeSystem()
    const connector = new PeerConnector()

    const ctrlPromise = connector.open({
      label: P2P_LABEL,
      features: ['p2p', 'p2p-data'],
      system: sys,
      send: () => {},
      isClosed: () => false,
    })
    await flush()
    const pc = sys.peers[0]!
    pc.connectionState = 'connected'
    pc.channels[0]!.open()
    const ctrlTransport = await ctrlPromise

    const dataPromise = connector.open({
      label: P2P_DATA_LABEL,
      features: ['p2p', 'p2p-data'],
      system: sys,
      send: () => {},
      isClosed: () => false,
    })
    await flush()
    pc.channels[1]!.open()
    const dataTransport = await dataPromise

    // Control Lane finds P2P slower than relay and closes its own channel + records slower_than_relay.
    ctrlTransport.close()
    connector.noteSlowerThanRelay(180, 25, SLOWER_P2P_RECHECK_MS, 'relay https://sg.relay.kettu.sh')
    expect(pc.closed).toBe(false)
    expect(connector.status(false)).toMatchObject({
      state: 'slower_than_relay',
      p2pRtt: 180,
      relayRtt: 25,
    })

    // Once the companion Data Lane transport finishes, the shared RTCPeerConnection closes cleanly.
    dataTransport.close()
    expect(pc.closed).toBe(true)
  })

  it('enforces per-caller timeoutMs on coalesced open() requests while preserving the shared punch', async () => {
    vi.useFakeTimers()
    const sys = fakeSystem()
    const connector = new PeerConnector()

    // Background Control Lane starts a 15s punch.
    const longCtrl = connector.open({
      label: P2P_LABEL,
      features: ['p2p', 'p2p-data'],
      system: sys,
      send: () => {},
      isClosed: () => false,
      timeoutMs: 15_000,
    })

    // Data Lane joins the same punch with a 4s timeout budget.
    const shortData = connector.open({
      label: P2P_DATA_LABEL,
      features: ['p2p', 'p2p-data'],
      system: sys,
      send: () => {},
      isClosed: () => false,
      timeoutMs: 4_000,
    })

    await flush()
    expect(sys.peers).toHaveLength(1)
    const pc = sys.peers[0]!

    // After 4s, ONLY the short Data Lane request times out; the shared PC & Control waiter survive!
    vi.advanceTimersByTime(4_000)
    await expect(shortData).rejects.toMatchObject({ reason: 'timeout' })
    expect(pc.closed).toBe(false)

    // At 6s, ICE completes and Control Lane resolves cleanly on the preserved punch!
    vi.advanceTimersByTime(2_000)
    pc.connectionState = 'connected'
    pc.channels[0]!.open()
    const ctrlTransport = await longCtrl
    expect(pc.closed).toBe(false)
    ctrlTransport.close()
    expect(pc.closed).toBe(true)

    // Reverse order: a shorter 4s Data Lane request starts the punch FIRST, and a 15s Control Lane
    // request coalesces onto it. Expiring the 4s request must NOT destroy the shared punch!
    const shortFirst = connector.open({
      label: P2P_DATA_LABEL,
      features: ['p2p', 'p2p-data'],
      system: sys,
      send: () => {},
      isClosed: () => false,
      timeoutMs: 4_000,
    })
    const longSecond = connector.open({
      label: P2P_LABEL,
      features: ['p2p', 'p2p-data'],
      system: sys,
      send: () => {},
      isClosed: () => false,
      timeoutMs: 15_000,
    })
    await flush()
    expect(sys.peers).toHaveLength(2)
    const pc2 = sys.peers[1]!

    vi.advanceTimersByTime(4_000)
    await expect(shortFirst).rejects.toMatchObject({ reason: 'timeout' })
    expect(pc2.closed).toBe(false)

    vi.advanceTimersByTime(2_000)
    pc2.connectionState = 'connected'
    pc2.channels[0]!.open()
    await flush()
    pc2.channels[1]!.open()
    const ctrlTransport2 = await longSecond
    await flush()
    expect(pc2.closed).toBe(false)
    ctrlTransport2.close()
    expect(pc2.closed).toBe(true)
  })

  it('arms the 5-minute SLOWER_P2P_RECHECK_MS timer after clearing controller when P2P measures slower', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const hostKey = await generateKeyPair()
    const deviceKey = await generateKeyPair()
    let p2pDelayMs = 200
    const sys = fakeSystem()

    const connector = new PeerConnector()
    const times = new PathTimes()
    const relayRef: PathRef = { key: 'relay https://sg.relay.kettu.sh', relay: true }
    times.sample(relayRef.key, 20)

    let movedCount = 0
    const session = { id: 'relay-session-1' }
    const waitIdle = async (): Promise<void> => {
      for (let i = 0; i < 200 && upgrader.isRunning; i++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
      }
    }
    const upgrader = new ControlP2pUpgrader(connector, {
      isStopped: () => false,
      currentSession: () => session,
      isRelaySession: () => true,
      currentPathRef: () => relayRef,
      isTaking: () => false,
      canResume: () => true,
      comparingPromise: () => null,
      hasDirectRoutes: () => false,
      sessionFeatures: () => ['p2p'],
      sendSignal: (_s, msg) => {
        if (msg.type !== 'p2p.offer') return
        const pc = sys.peers.at(-1)!
        pc.connectionState = 'connected'
        const ch = pc.channels[0]!
        void (async () => {
          const responder = await Handshake.create({
            role: 'responder',
            pattern: 'IK',
            staticKey: hostKey,
            accept: () => true,
          })
          let responderChannel: Channel | null = null
          const origSend = ch.send.bind(ch)
          ch.send = (frame: Uint8Array) => {
            origSend(frame)
            if (responderChannel) return void responderChannel.receive(frame)
            void (async () => {
              await responder.readMessage(frame)
              vi.advanceTimersByTime(p2pDelayMs)
              const reply = await responder.writeMessage()
              responderChannel = new Channel(await responder.split(), {
                write: (out) => ch.onmessage?.({ data: out }),
                message: () => {},
                end: () => {},
              })
              ch.onmessage?.({ data: reply })
            })()
          }
          ch.open()
        })()
      },
      peers: () => sys,
      hostKey: () => hostKey.publicKey,
      deviceKey: () => deviceKey,
      times: () => times,
      handshakeTimeoutMs: () => 5_000,
      defaultUpgradeDelayMs: () => 10,
      moveToPeer: ({ channel, transport }) => {
        movedCount++
        channel.close()
        transport.close()
      },
    })

    upgrader.schedule(10)
    vi.advanceTimersByTime(10)
    await waitIdle()

    expect(upgrader.isRunning).toBe(false)
    expect(movedCount).toBe(0)
    expect(connector.status(false)).toMatchObject({ state: 'slower_than_relay' })
    expect(sys.peers).toHaveLength(1)

    // Advance past the 5-minute recheck timer after P2P improves to 15ms: re-probe runs and upgrades!
    p2pDelayMs = 15
    vi.advanceTimersByTime(SLOWER_P2P_RECHECK_MS)
    await waitIdle()

    expect(sys.peers).toHaveLength(2)
    expect(movedCount).toBe(1)
    upgrader.closeAll()
  })

  it('allows a faster manual preferred relay to replace degraded P2P while keeping LAN-direct untouched', () => {
    const times = new PathTimes()
    const prefRelay: PathRef = { key: 'relay https://hk.relay.kettu.sh', relay: true }
    const otherRelay: PathRef = { key: 'relay https://us.relay.kettu.sh', relay: true }
    const lanDirect: PathRef = { key: 'direct 192.168.1.10', relay: false }
    const p2p: PathRef = { key: 'p2p', relay: false }

    times.sample(prefRelay.key, 25)
    times.sample(p2p.key, 210)
    times.sample(lanDirect.key, 190)

    // On P2P, candidates include LAN-direct + the manually preferred relay (excluding other relays).
    const filteredOnP2p = filterComparedLinkRoutes({
      allRoutes: [lanDirect, prefRelay, otherRelay],
      current: p2p,
      standbyRef: null,
      preferred: prefRelay.key,
      suspect: false,
      times,
    })
    expect(filteredOnP2p).toEqual([lanDirect, prefRelay])

    // Degraded P2P (210ms) moves to the faster preferred relay (25ms), or promotes warm standby.
    expect(
      pickComparedLinkRoute({
        current: p2p,
        opened: [prefRelay],
        standbyRef: null,
        preferred: prefRelay.key,
        effectiveFailing: false,
        times,
      }),
    ).toEqual({ target: prefRelay, promoteStandby: false })

    expect(
      pickComparedLinkRoute({
        current: p2p,
        opened: [],
        standbyRef: prefRelay,
        preferred: prefRelay.key,
        effectiveFailing: false,
        times,
      }),
    ).toEqual({ target: null, promoteStandby: true })

    // On LAN-direct, manual preferred relay never replaces direct LAN!
    const filteredOnLan = filterComparedLinkRoutes({
      allRoutes: [lanDirect, prefRelay, otherRelay],
      current: lanDirect,
      standbyRef: null,
      preferred: prefRelay.key,
      suspect: false,
      times,
    })
    expect(filteredOnLan).toEqual([])
    expect(
      pickComparedLinkRoute({
        current: lanDirect,
        opened: [prefRelay],
        standbyRef: null,
        preferred: prefRelay.key,
        effectiveFailing: false,
        times,
      }),
    ).toEqual({ target: null, promoteStandby: false })
  })
})
