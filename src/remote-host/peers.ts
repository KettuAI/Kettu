// Node.js WebRTC backend via native `node-datachannel` for the remote-host / daemon process.
// Bypasses `node-datachannel/polyfill` to avoid its `sdpMid.length > 3` rejection (Firefox
// compatibility), duplicate `setLocalDescription('offer')` re-triggering, and `stuns:` crashes,
// while buffering early local ICE candidates so zero candidates are lost before handlers attach.

import type { DataChannelLike } from '@shared/remote/datachannel-transport'
import type {
  RtcConfig,
  RtcFactory,
  RtcIceCandidateInit,
  RtcPeerConnection,
  RtcSessionDescription,
} from '@shared/remote/p2p'
import { parseStunEndpoint } from '@shared/remote/stun'
import type { LogFn } from '../agent-host/storage'

interface NativeDataChannel {
  getLabel(): string
  close(): void
  sendMessageBinary(buffer: Uint8Array): boolean
  isOpen(): boolean
  bufferedAmount(): number
  setBufferedAmountLowThreshold(size: number): void
  onOpen(cb: () => void): void
  onClosed(cb: () => void): void
  onError(cb: (err: string) => void): void
  onBufferedAmountLow(cb: () => void): void
  onMessage(cb: (msg: string | Buffer | ArrayBuffer) => void): void
}

interface NativePeerConnection {
  close(): void
  setLocalDescription(type?: 'offer' | 'answer'): void
  setRemoteDescription(sdp: string, type: 'offer' | 'answer'): void
  localDescription(): { type: string; sdp: string } | null
  addRemoteCandidate(candidate: string, mid: string): void
  createDataChannel(label: string, config?: { unordered?: boolean }): NativeDataChannel
  state(): string
  iceState(): string
  onLocalDescription(cb: (sdp: string, type: string) => void): void
  onLocalCandidate(cb: (candidate: string, mid: string) => void): void
  onStateChange(cb: (state: string) => void): void
  onIceStateChange(cb: (state: string) => void): void
  onDataChannel(cb: (dc: NativeDataChannel) => void): void
}

interface NativeModule {
  PeerConnection?: new (
    peerName: string,
    config: { iceServers: Array<string | { hostname: string; port: number }> },
  ) => NativePeerConnection
  default?: {
    PeerConnection?: new (
      peerName: string,
      config: { iceServers: Array<string | { hostname: string; port: number }> },
    ) => NativePeerConnection
  }
}

let nextPeerSeq = 1
let loaded: Promise<RtcFactory | null> | null = null
let warned = false

function wrapDataChannel(dc: NativeDataChannel): DataChannelLike {
  let readyState = dc.isOpen() ? 'open' : 'connecting'
  let lowThreshold = 0
  let closeRequested = false

  const wrapper: DataChannelLike = {
    label: dc.getLabel(),
    binaryType: 'arraybuffer',
    get readyState() {
      return readyState
    },
    get bufferedAmount() {
      return readyState === 'closed' ? 0 : dc.bufferedAmount()
    },
    get bufferedAmountLowThreshold() {
      return lowThreshold
    },
    set bufferedAmountLowThreshold(value: number) {
      const normalized = Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
      lowThreshold = normalized
      try {
        dc.setBufferedAmountLowThreshold(normalized)
      } catch {
        // Ignore threshold errors on closed channels.
      }
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    onbufferedamountlow: null,
    send(data: Uint8Array): void {
      if (readyState !== 'open') {
        throw new Error('RTCDataChannel is not open')
      }
      dc.sendMessageBinary(data)
    },
    close(): void {
      if (closeRequested || readyState === 'closed') return
      closeRequested = true
      readyState = 'closing'
      setImmediate(() => {
        try {
          dc.close()
        } catch {
          // Ignore close errors on already-closed native channels.
        }
      })
    },
  }

  dc.onOpen(() => {
    if (closeRequested || readyState === 'closed') return
    readyState = 'open'
    wrapper.onopen?.(null)
  })

  dc.onClosed(() => {
    if (readyState === 'closed') return
    readyState = 'closed'
    setImmediate(() => {
      wrapper.onclose?.(null)
    })
  })

  dc.onError((err) => {
    wrapper.onerror?.(new Error(err))
  })

  dc.onBufferedAmountLow(() => {
    wrapper.onbufferedamountlow?.(null)
  })

  dc.onMessage((message) => {
    if (typeof message === 'string') return
    const bytes =
      message instanceof ArrayBuffer
        ? new Uint8Array(message)
        : new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
    wrapper.onmessage?.({ data: bytes })
  })

  return wrapper
}

function toNativeStunServers(config: RtcConfig): Array<{ hostname: string; port: number }> {
  for (const entry of config.iceServers ?? []) {
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls]
    for (const raw of urls) {
      const parsed = parseStunEndpoint(raw)
      // `libjuice` supports only a single UDP STUN endpoint (`juice_config_t.stun_server_host`),
      // and `libdatachannel` overwrites it across loop iterations (picking the last entry if given
      // multiple!). Return ONLY the #1 highest-ranked STUN server (`StunProber` puts the fastest
      // verified live server first) and ZERO TURN.
      if (parsed && parsed.scheme === 'stun') {
        return [{ hostname: parsed.host, port: parsed.port }]
      }
    }
  }
  return []
}

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: Error) => void
} {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  promise.catch(() => {})
  return { promise, resolve, reject }
}

function wrapPeerConnection(
  Ctor: NonNullable<NativeModule['PeerConnection']>,
  config: RtcConfig,
): RtcPeerConnection {
  const pc = new Ctor(`kettu-${nextPeerSeq++}`, {
    iceServers: toNativeStunServers(config),
  })

  const offerDeferred = createDeferred<RtcSessionDescription>()
  const answerDeferred = createDeferred<RtcSessionDescription>()
  let lastLocalDescription: RtcSessionDescription | null = null
  let offerGenerated = false
  let answerGenerated = false
  let closed = false

  let iceCandidateHandler: RtcPeerConnection['onicecandidate'] = null
  const bufferedCandidates: RtcIceCandidateInit[] = []

  const flushBufferedCandidates = (): void => {
    if (!iceCandidateHandler || bufferedCandidates.length === 0) return
    const pending = bufferedCandidates.splice(0)
    queueMicrotask(() => {
      if (closed || !iceCandidateHandler) return
      for (const candidate of pending) {
        if (closed || !iceCandidateHandler) break
        iceCandidateHandler({ candidate })
      }
    })
  }

  pc.onLocalDescription((sdp, type) => {
    if (closed) return
    if (type === 'offer') {
      offerGenerated = true
      const desc: RtcSessionDescription = { type: 'offer', sdp }
      lastLocalDescription = desc
      offerDeferred.resolve(desc)
    } else if (type === 'answer') {
      answerGenerated = true
      const desc: RtcSessionDescription = { type: 'answer', sdp }
      lastLocalDescription = desc
      answerDeferred.resolve(desc)
    }
  })

  pc.onLocalCandidate((rawCandidate, sdpMid) => {
    if (closed) return
    if (sdpMid === 'unspec') {
      answerDeferred.reject(new Error('Invalid SDP description type'))
      return
    }
    // libdatachannel prefixes trickle candidate lines with `a=`, whereas W3C WebRTC expects
    // bare `candidate:...` attribute values.
    const candidate = rawCandidate.trim().replace(/^a=/i, '')
    if (!candidate) return
    const item: RtcIceCandidateInit = { candidate, sdpMid: sdpMid || '0' }
    if (iceCandidateHandler) {
      iceCandidateHandler({ candidate: item })
    } else {
      bufferedCandidates.push(item)
    }
  })

  const wrapper: RtcPeerConnection = {
    get connectionState() {
      return closed ? 'closed' : pc.state()
    },
    get iceConnectionState() {
      if (closed) return 'closed'
      const state = pc.iceState()
      return state === 'completed' ? 'connected' : state
    },
    get localDescription(): RtcSessionDescription | null {
      if (closed) return lastLocalDescription
      const native = pc.localDescription()
      if (native && (native.type === 'offer' || native.type === 'answer')) {
        return { type: native.type, sdp: native.sdp }
      }
      return lastLocalDescription
    },
    get onicecandidate() {
      return iceCandidateHandler
    },
    set onicecandidate(handler) {
      iceCandidateHandler = handler
      if (handler) flushBufferedCandidates()
    },
    ondatachannel: null,
    onconnectionstatechange: null,
    oniceconnectionstatechange: null,
    createDataChannel(label: string, options?: { ordered?: boolean }): DataChannelLike {
      const dc = pc.createDataChannel(label, {
        unordered: options?.ordered === false,
      })
      return wrapDataChannel(dc)
    },
    createOffer(): Promise<RtcSessionDescription> {
      return offerDeferred.promise
    },
    createAnswer(): Promise<RtcSessionDescription> {
      return answerDeferred.promise
    },
    async setLocalDescription(description?: RtcSessionDescription): Promise<void> {
      if (closed) return
      const type = description?.type
      // Avoid double-triggering `setLocalDescription('offer')` when `createDataChannel` already
      // initiated offer generation in `libdatachannel`.
      if (type === 'offer' && !offerGenerated) {
        offerGenerated = true
        pc.setLocalDescription('offer')
      } else if (type === 'answer' && !answerGenerated) {
        answerGenerated = true
        pc.setLocalDescription('answer')
      }
    },
    async setRemoteDescription(description: RtcSessionDescription): Promise<void> {
      if (closed) return
      answerGenerated = true
      pc.setRemoteDescription(description.sdp, description.type)
    },
    async addIceCandidate(candidate: RtcIceCandidateInit): Promise<void> {
      const normalized = candidate.candidate?.trim().replace(/^a=/i, '')
      if (closed || !normalized) return
      pc.addRemoteCandidate(normalized, candidate.sdpMid || '0')
    },
    close(): void {
      if (closed) return
      closed = true
      bufferedCandidates.length = 0
      try {
        pc.close()
      } catch {
        // Ignore already-closed native peer connection errors.
      }
    },
  }

  pc.onStateChange(() => {
    wrapper.onconnectionstatechange?.(null)
  })
  pc.onIceStateChange(() => {
    wrapper.oniceconnectionstatechange?.(null)
  })
  pc.onDataChannel((dc) => {
    if (closed) return
    wrapper.ondatachannel?.({ channel: wrapDataChannel(dc) })
  })

  return wrapper
}

/**
 * Loads native `node-datachannel` once and returns an `RtcFactory`, or `null` when unavailable.
 * Logs a single warning on load failure so older Linux hosts degrade gracefully.
 */
export function loadPeers(log: LogFn): Promise<RtcFactory | null> {
  if (loaded) return loaded
  loaded = (async (): Promise<RtcFactory | null> => {
    try {
      const mod = (await import('node-datachannel')) as unknown as NativeModule
      const Ctor = mod.PeerConnection ?? mod.default?.PeerConnection
      if (typeof Ctor !== 'function') {
        if (!warned) {
          warned = true
          log('warn', 'Peer-to-peer WebRTC disabled: node-datachannel exported no PeerConnection')
        }
        return null
      }
      // Smoke-test instantiation once so missing native shared libraries (e.g. older glibc) are
      // caught cleanly at startup instead of throwing per punch attempt.
      const probe = new Ctor('kettu-probe', { iceServers: [] })
      probe.close()
      return (config: RtcConfig) => wrapPeerConnection(Ctor, config)
    } catch (error) {
      if (!warned) {
        warned = true
        const detail = error instanceof Error ? error.message : String(error)
        log('warn', `Peer-to-peer WebRTC disabled: ${detail}`)
      }
      return null
    }
  })()
  return loaded
}
