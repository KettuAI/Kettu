// Global Remote Desktop viewer session pool & keep-alive store.
// Decouples Data Lane / P2P connection and WebCodecs decoding lifecycle from React view mounting
// so navigating back to the Remote Desktop hub or switching to a chat session suspends streaming
// (`video.pause: true`, zero bandwidth) with a 5-minute idle keep-alive timeout instead of tearing
// down the connection. Explicit disconnect (or idle expiry / window unload) closes cleanly.

import { create } from 'zustand'
import type { HostConnection } from '@shared/remote/hosts'
import {
  avcCodecFromConfig,
  REMOTE_DESKTOP_IDLE_SUSPEND_MS,
  REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
  RemoteDesktopKeyTracker,
  RemoteDesktopOpenEventBuffer,
  remoteDesktopNoticeAfter,
  type RemoteDesktopBinaryViewerHandle,
  type RemoteDesktopCloseReason,
  type RemoteDesktopCodec,
  type RemoteDesktopEvent,
  type RemoteDesktopHostToViewerControl,
  type RemoteDesktopInputEvent,
  type RemoteDesktopKeyboardInputLike,
  type RemoteDesktopMode,
  type RemoteDesktopModifierFlagsLike,
  type RemoteDesktopNoticeCode,
  type RemoteDesktopQuality,
  type RemoteDesktopRouteKind,
  type RemoteDesktopVideoPacket,
  type RemoteDesktopViewerError,
} from '@shared/remote-desktop'
import { writesElsewhere, type RemoteDesktopOwnClipboard } from '@shared/remote-desktop-clipboard'
import { ViewerClipboard } from '@shared/remote-desktop-viewer-clipboard'
import { errorMessage } from '@renderer/lib/host'
import {
  openRemoteDesktopBinaryViewer,
  requestRemoteDesktop,
  subscribeRemoteDesktop,
} from '@renderer/features/remote-desktop/remote-desktop-client'
import {
  createEmptyRemoteDesktopSnapshot,
  isLostRemoteDesktopHost,
  isRemoteDesktopSessionAlive,
  remoteDesktopRouteCopyKey,
  remoteDesktopSessionKey,
  type RemoteDesktopAttachOptions,
  type RemoteDesktopCanvasSink,
  type RemoteDesktopCursorState,
  type RemoteDesktopLastConnection,
  type RemoteDesktopRouteCopyKey,
  type RemoteDesktopSessionPhase,
  type RemoteDesktopSessionSnapshot,
  type RemoteDesktopSessionsState,
  type RemoteDesktopTransportAdapter,
} from './remote-desktop-session-model'

export {
  isRemoteDesktopSessionAlive,
  remoteDesktopRouteCopyKey,
  remoteDesktopSessionKey,
  type RemoteDesktopAttachOptions,
  type RemoteDesktopCanvasSink,
  type RemoteDesktopCursorState,
  type RemoteDesktopLastConnection,
  type RemoteDesktopRouteCopyKey,
  type RemoteDesktopSessionPhase,
  type RemoteDesktopSessionSnapshot,
  type RemoteDesktopSessionsState,
  type RemoteDesktopTransportAdapter,
}

interface DeferredVideoAck {
  seq: number
  recvAtUs: number
  bytes: number
}

/** A `display_asleep` notice on screen, until a picture captured after it is drawn. */
interface DisplayAsleep {
  atUs: number
  /** The notice's time on the host's capture clock, or null when no picture came before it. */
  captureUs: number | null
}

interface ManagedSession {
  key: string
  hostId: string | null
  hostName: string
  connectEpoch: number
  pendingIntent: 'page' | 'window' | null
  intentGuardTimer: ReturnType<typeof setTimeout> | null
  sink: RemoteDesktopCanvasSink | null
  binary: RemoteDesktopBinaryViewerHandle | null
  binaryUnsub: (() => void) | null
  rpcUnsub: (() => void) | null
  openBuffer: RemoteDesktopOpenEventBuffer | null
  decoder: VideoDecoder | null
  decoderNeedsKey: boolean
  /** Whether decoding in hardware failed, as it does without a decoder for it. */
  hardwareDecodingFailed: boolean
  decodeStartByTs: Map<number, { seq: number; startedAt: number; wakes: DisplayAsleep | null }>
  deferredAcks: DeferredVideoAck[]
  frameTimestamps: number[]
  byteSamples: { at: number; bytes: number }[]
  idrTimestamps: number[]
  droppedFrames: number
  jpegBusy: boolean
  lastKeyframeReqAt: number
  asleep: DisplayAsleep | null
  /** When the notice that the computer is locked came. */
  lockedAt: number
  /** The smallest gap seen between a picture's capture and its arrival, each on its own clock. */
  captureOffsetUs: number | null
  lastCaptureUs: number
  pingSeq: number
  pingTimer: ReturnType<typeof setInterval> | null
  connectTimer: ReturnType<typeof setTimeout> | null
  watchdogTimers: ReturnType<typeof setTimeout>[]
  p2pRetryCount: number
  p2pRetryTimer: ReturnType<typeof setTimeout> | null
  idleTimer: ReturnType<typeof setTimeout> | null
  documentHidden: boolean
  keyTracker: RemoteDesktopKeyTracker
  clipboard: ViewerClipboard
  snapshot: RemoteDesktopSessionSnapshot
}

const KEYFRAME_REQUEST_THROTTLE_MS = 300
/** By then, pictures sent before a `display_asleep` notice have arrived. */
const ASLEEP_STALE_PICTURE_US = 3_000_000
/** By then, pictures sent before the computer was locked have arrived and are drawn. */
const LOCKED_STALE_PICTURE_MS = 3_000
const RTT_PING_INTERVAL_MS = 2_000
const CONNECT_TIMEOUT_MS = 30_000
/** Fallback pause delay if a hub-initiated connect goes live after the caller navigated away. */
const INTENT_LIVE_GRACE_MS = 2_000
const P2P_AUTO_RECONNECT_DELAYS_MS = [1_500, 3_000, 6_000] as const

function defaultSupportsWebCodecs(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function'
}

const DEFAULT_TRANSPORT: RemoteDesktopTransportAdapter = {
  openBinaryViewer: openRemoteDesktopBinaryViewer,
  request: requestRemoteDesktop,
  subscribe: subscribeRemoteDesktop,
  supportsWebCodecs: defaultSupportsWebCodecs,
  now: () => Date.now(),
  monotonicMs: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  idleSuspendMs: REMOTE_DESKTOP_IDLE_SUSPEND_MS,
}

let transport: RemoteDesktopTransportAdapter = DEFAULT_TRANSPORT
const managed = new Map<string, ManagedSession>()

export const useRemoteDesktopSessionsStore = create<RemoteDesktopSessionsState>()(() => ({
  byKey: {},
  lastActiveKey: null,
}))

function commitSnapshot(
  entry: ManagedSession,
  patch: Partial<RemoteDesktopSessionSnapshot>,
  options?: { setLastActive?: boolean },
): void {
  entry.snapshot = { ...entry.snapshot, ...patch }
  useRemoteDesktopSessionsStore.setState((state) => ({
    byKey: { ...state.byKey, [entry.key]: entry.snapshot },
    ...(options?.setLastActive ? { lastActiveKey: entry.key } : {}),
  }))
}

function clearIntentGuard(entry: ManagedSession): void {
  if (entry.intentGuardTimer !== null) {
    clearTimeout(entry.intentGuardTimer)
    entry.intentGuardTimer = null
  }
}

function captureThumbnailPatch(
  entry: ManagedSession,
  provided?: string | null,
): Partial<Pick<RemoteDesktopSessionSnapshot, 'lastFrameDataUrl'>> {
  const thumb = provided || entry.sink?.captureThumbnail?.() || null
  return thumb ? { lastFrameDataUrl: thumb } : {}
}

/** Records the finished session as the host's last connection when it actually went live. */
function lastConnectionPatch(
  entry: ManagedSession,
  closeReason?: RemoteDesktopCloseReason,
): Partial<Pick<RemoteDesktopSessionSnapshot, 'lastConnection'>> {
  const startedAt = entry.snapshot.connectedAt
  if (startedAt === null) return {}
  return {
    lastConnection: {
      startedAt,
      endedAt: transport.now(),
      routeKind: entry.snapshot.routeKind,
      ...(closeReason ? { closeReason } : {}),
    },
  }
}

function pauseUnattachedLiveEntry(entry: ManagedSession): void {
  clearPing(entry)
  clearWatchdogs(entry)
  clearIntentGuard(entry)
  sendPause(entry, true)
  const now = transport.now()
  commitSnapshot(entry, {
    attached: false,
    phase: 'paused',
    pausedAt: now,
    pauseExpiresAt: now + transport.idleSuspendMs,
    fps: 0,
    bitrateKbps: 0,
  })
  clearIdleTimer(entry)
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null
    disconnectRemoteDesktopSession(entry.hostId, 'idle_timeout')
  }, transport.idleSuspendMs)
}

function clearPing(entry: ManagedSession): void {
  if (entry.pingTimer !== null) {
    clearInterval(entry.pingTimer)
    entry.pingTimer = null
  }
}

function clearConnectTimer(entry: ManagedSession): void {
  if (entry.connectTimer !== null) {
    clearTimeout(entry.connectTimer)
    entry.connectTimer = null
  }
}

function clearWatchdogs(entry: ManagedSession): void {
  for (const timer of entry.watchdogTimers) clearTimeout(timer)
  entry.watchdogTimers = []
}

function clearIdleTimer(entry: ManagedSession): void {
  if (entry.idleTimer !== null) {
    clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }
}

function clearP2pRetryTimer(entry: ManagedSession): void {
  if (entry.p2pRetryTimer !== null) {
    clearTimeout(entry.p2pRetryTimer)
    entry.p2pRetryTimer = null
  }
}

function closeDecoder(entry: ManagedSession): void {
  const decoder = entry.decoder
  entry.decoder = null
  entry.decoderNeedsKey = true
  entry.decodeStartByTs.clear()
  entry.deferredAcks.length = 0
  if (decoder && decoder.state !== 'closed') {
    try {
      decoder.close()
    } catch {
      // Ignore already-closed decoder errors.
    }
  }
}

function nowMonotonicUs(): number {
  return Math.round(transport.monotonicMs() * 1000)
}

function sendAck(
  entry: ManagedSession,
  ack: { seq: number; recvAtUs?: number; bytes?: number; decodeMs?: number },
): void {
  if (entry.binary) {
    entry.binary.send({
      type: 'video.ack',
      seq: ack.seq,
      ...(ack.recvAtUs !== undefined ? { recvAtUs: ack.recvAtUs } : {}),
      ...(ack.bytes !== undefined ? { bytes: ack.bytes } : {}),
      ...(ack.decodeMs !== undefined ? { decodeMs: Math.round(ack.decodeMs * 10) / 10 } : {}),
    })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  void transport
    .request(entry.hostId, 'remoteDesktop.ack', {
      viewerId: id,
      seq: ack.seq,
      ...(ack.recvAtUs !== undefined ? { recvAtUs: ack.recvAtUs } : {}),
      ...(ack.bytes !== undefined ? { bytes: ack.bytes } : {}),
      ...(ack.decodeMs !== undefined ? { decodeMs: Math.round(ack.decodeMs * 10) / 10 } : {}),
    })
    .catch(() => {})
}

function flushDeferredAcks(entry: ManagedSession): void {
  if (entry.decoder && entry.decoder.decodeQueueSize > 2) return
  const queued = entry.deferredAcks.splice(0)
  for (const ack of queued) sendAck(entry, ack)
}

function requestFreshKeyframe(entry: ManagedSession, force = false): void {
  const now = transport.monotonicMs()
  if (!force && now - entry.lastKeyframeReqAt < KEYFRAME_REQUEST_THROTTLE_MS) return
  entry.lastKeyframeReqAt = now

  if (entry.binary) {
    entry.binary.send({ type: 'video.requestKeyframe' })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  const epoch = entry.connectEpoch
  void transport
    .request(entry.hostId, 'remoteDesktop.requestKeyframe', { viewerId: id })
    .catch(async () => {
      if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== id) return
      try {
        await transport.request(entry.hostId, 'remoteDesktop.pause', { viewerId: id, paused: true })
        if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== id) return
        await transport.request(entry.hostId, 'remoteDesktop.pause', {
          viewerId: id,
          paused: false,
        })
      } catch {
        // Ignore transient recovery failures; subsequent frames or watchdog will retry.
      }
    })
}

function sendPause(entry: ManagedSession, paused: boolean): void {
  if (entry.binary) {
    entry.binary.send({ type: 'video.pause', paused })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  void transport
    .request(entry.hostId, 'remoteDesktop.pause', { viewerId: id, paused })
    .catch(() => {})
}

/** Sends input in the order it was given, a paste that is not on its way yet included. */
function sendInputToEntry(entry: ManagedSession, event: RemoteDesktopInputEvent): void {
  const paste = entry.clipboard.pending
  if (paste) void paste.then(() => sendInputNow(entry, event))
  else sendInputNow(entry, event)
}

function sendInputNow(entry: ManagedSession, event: RemoteDesktopInputEvent): void {
  if (entry.binary) {
    entry.binary.send({ type: 'input', event })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  void transport
    .request(entry.hostId, 'remoteDesktop.input', { viewerId: id, event })
    .catch(() => {})
}

function sendReleaseAllToEntry(entry: ManagedSession): void {
  if (entry.binary) {
    entry.binary.send({ type: 'input.releaseAll' })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  void transport.request(entry.hostId, 'remoteDesktop.releaseAll', { viewerId: id }).catch(() => {})
}

/** A page in a browser may not look at the clipboard, and write only when the browser lets it. */
const PAGE_CLIPBOARD: RemoteDesktopOwnClipboard = {
  read: async () => ({ kind: 'none' }),
  write: async (text) => navigator.clipboard.writeText(text),
}

function deviceClipboard(): RemoteDesktopOwnClipboard {
  const own = window.kettu.remoteDesktop.clipboard
  return own ? { read: own.read, write: writesElsewhere(own.write) } : PAGE_CLIPBOARD
}

function clipboardOf(entry: () => ManagedSession): ViewerClipboard {
  return new ViewerClipboard({
    own: {
      read: async () => deviceClipboard().read(),
      write: async (text, signal) => deviceClipboard().write(text, signal),
    },
    send: (part) => entry().binary?.send(part),
    type: (event) => sendInputNow(entry(), event),
    say: (clipboardNotice) => {
      if (entry().snapshot.clipboardNotice !== clipboardNotice)
        commitSnapshot(entry(), { clipboardNotice })
    },
  })
}

function releaseEntryInputs(entry: ManagedSession): void {
  if (entry.snapshot.phase !== 'live' || entry.snapshot.mode !== 'control') {
    entry.keyTracker.clear()
    return
  }
  const keyUps = entry.keyTracker.releaseAll()
  for (const event of keyUps) {
    sendInputToEntry(entry, event)
  }
  sendReleaseAllToEntry(entry)
}

function startPingLoop(entry: ManagedSession): void {
  clearPing(entry)
  if (!entry.binary) return
  const binary = entry.binary
  const sendPing = (): void => {
    binary.send({
      type: 'session.ping',
      id: entry.pingSeq++,
      sentAtMs: transport.monotonicMs(),
    })
  }
  sendPing()
  entry.pingTimer = setInterval(sendPing, RTT_PING_INTERVAL_MS)
}

function scheduleConnectTimeout(entry: ManagedSession, epoch: number): void {
  clearConnectTimer(entry)
  const timeoutMs = transport.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
  entry.connectTimer = setTimeout(() => {
    entry.connectTimer = null
    if (entry.connectEpoch !== epoch) return
    const phase = entry.snapshot.phase
    if (phase !== 'connecting' && phase !== 'p2p' && phase !== 'reconnecting-p2p') return
    entry.connectEpoch += 1
    entry.pendingIntent = null
    clearIntentGuard(entry)
    const thumbPatch = captureThumbnailPatch(entry)
    const lastPatch = lastConnectionPatch(entry, 'host_disconnected')
    teardownTransport(entry, false)
    commitSnapshot(entry, {
      viewerId: null,
      viewerError: {
        code: 'timeout',
        message: 'Connection timed out',
      },
      phase: 'error',
      pausedAt: null,
      pauseExpiresAt: null,
      fps: 0,
      bitrateKbps: 0,
      ...thumbPatch,
      ...lastPatch,
    })
  }, timeoutMs)
}

function scheduleFirstFrameWatchdog(entry: ManagedSession, epoch: number): void {
  clearWatchdogs(entry)
  const trigger = (): void => {
    if (entry.connectEpoch !== epoch) return
    if (entry.snapshot.phase !== 'live' || entry.snapshot.hasFirstFrame) return
    if (!entry.documentHidden) requestFreshKeyframe(entry)
  }
  entry.watchdogTimers = [setTimeout(trigger, 1_500), setTimeout(trigger, 4_000)]
}

function recordPacketStats(entry: ManagedSession, bytes: number, isKey: boolean): void {
  const now = transport.monotonicMs()
  entry.byteSamples.push({ at: now, bytes })
  const cutoff = now - 1_000
  while (entry.byteSamples.length > 0 && entry.byteSamples[0]!.at < cutoff) {
    entry.byteSamples.shift()
  }
  let sumBytes = 0
  for (const s of entry.byteSamples) sumBytes += s.bytes
  const bitrateKbps = Math.round((sumBytes * 8) / 1_000)

  let idrPerMin = entry.snapshot.idrPerMin
  if (isKey) {
    entry.idrTimestamps.push(now)
    const idrCutoff = now - 60_000
    while (entry.idrTimestamps.length > 0 && entry.idrTimestamps[0]! < idrCutoff) {
      entry.idrTimestamps.shift()
    }
    idrPerMin = entry.idrTimestamps.length
  }

  if (bitrateKbps !== entry.snapshot.bitrateKbps || idrPerMin !== entry.snapshot.idrPerMin) {
    commitSnapshot(entry, { bitrateKbps, idrPerMin })
  }
}

function applyNotice(entry: ManagedSession, code: RemoteDesktopNoticeCode, message: string): void {
  // Apart from the other notices: a display can fall asleep, and wake, while the computer is locked.
  if (code === 'screen_locked' || code === 'screen_unlocked') {
    if (code === 'screen_locked') entry.lockedAt = transport.monotonicMs()
    commitSnapshot(entry, { locked: code === 'screen_locked' ? 'dark' : null })
    return
  }
  const shown = entry.snapshot.notice
  const notice = remoteDesktopNoticeAfter(shown, { code, message })
  if (notice === shown) return
  const atUs = nowMonotonicUs()
  entry.asleep =
    code === 'display_asleep'
      ? {
          atUs,
          captureUs: entry.captureOffsetUs === null ? null : atUs - entry.captureOffsetUs,
        }
      : null
  commitSnapshot(entry, { notice })
}

/**
 * The sleep that an arriving picture ends, if any. Notices and video come over separate lanes, so
 * a picture from before the sleep can still arrive, or finish decoding, after the notice.
 */
function sleepEndedBy(
  entry: ManagedSession,
  captureUs: number,
  recvAtUs: number,
): DisplayAsleep | null {
  const previousUs = entry.lastCaptureUs
  if (captureUs > 0) {
    entry.lastCaptureUs = captureUs
    const offset = recvAtUs - captureUs
    entry.captureOffsetUs = Math.min(entry.captureOffsetUs ?? offset, offset)
  }
  const { asleep } = entry
  if (!asleep) return null
  const fresh =
    asleep.captureUs === null ||
    captureUs > asleep.captureUs ||
    // Video arrives in order, so the clock only goes back when capture started anew.
    (captureUs > 0 && captureUs < previousUs) ||
    recvAtUs - asleep.atUs > ASLEEP_STALE_PICTURE_US
  return fresh ? asleep : null
}

function recordFrameMetrics(
  entry: ManagedSession,
  wakes: DisplayAsleep | null,
  nextDecodeMs?: number,
  width?: number,
  height?: number,
): void {
  const now = transport.monotonicMs()
  entry.frameTimestamps.push(now)
  const cutoff = now - 1_000
  while (entry.frameTimestamps.length > 0 && entry.frameTimestamps[0]! < cutoff) {
    entry.frameTimestamps.shift()
  }
  const fps = entry.frameTimestamps.length
  const decodeMs =
    nextDecodeMs !== undefined && Number.isFinite(nextDecodeMs)
      ? Math.max(1, Math.round(nextDecodeMs))
      : entry.snapshot.decodeMs
  const prevRes = entry.snapshot.resolution
  const resolution =
    width && height
      ? prevRes && prevRes.width === width && prevRes.height === height
        ? prevRes
        : { width, height }
      : prevRes

  const idrCutoff = now - 60_000
  while (entry.idrTimestamps.length > 0 && entry.idrTimestamps[0]! < idrCutoff) {
    entry.idrTimestamps.shift()
  }
  const idrPerMin = entry.idrTimestamps.length

  const awake = wakes !== null && wakes === entry.asleep
  if (awake) entry.asleep = null

  clearWatchdogs(entry)
  commitSnapshot(entry, {
    hasFirstFrame: true,
    ...(awake ? { notice: null } : {}),
    ...(entry.snapshot.locked === 'dark' && now - entry.lockedAt > LOCKED_STALE_PICTURE_MS
      ? { locked: 'pictured' as const }
      : {}),
    fps,
    decodeMs,
    resolution,
    idrPerMin,
  })
}

function processVideoPacket(entry: ManagedSession, packet: RemoteDesktopVideoPacket): void {
  if (entry.snapshot.cursorIncluded !== packet.cursorIncluded) {
    commitSnapshot(entry, { cursorIncluded: packet.cursorIncluded })
  }
  const bytes = packet.payload
  const packetBytes = bytes.byteLength + REMOTE_DESKTOP_VIDEO_HEADER_BYTES
  const recvAtUs = nowMonotonicUs()
  recordPacketStats(entry, packetBytes, packet.kind === 'key')
  const wakes = packet.kind === 'config' ? null : sleepEndedBy(entry, packet.timestampUs, recvAtUs)

  if (packet.kind === 'jpeg') {
    if (entry.jpegBusy) {
      entry.droppedFrames += 1
      commitSnapshot(entry, { droppedFrames: entry.droppedFrames })
      sendAck(entry, { seq: packet.seq, recvAtUs, bytes: packetBytes })
      return
    }
    sendAck(entry, { seq: packet.seq, recvAtUs, bytes: packetBytes })
    entry.jpegBusy = true
    const epoch = entry.connectEpoch
    const activeBinary = entry.binary
    const activeViewerId = entry.snapshot.viewerId
    const isStale = (): boolean =>
      entry.connectEpoch !== epoch ||
      entry.binary !== activeBinary ||
      (activeBinary === null && entry.snapshot.viewerId !== activeViewerId)
    const startedAt = transport.monotonicMs()
    const copy = new Uint8Array(bytes.byteLength)
    copy.set(bytes)
    const blob = new Blob([copy], { type: 'image/jpeg' })
    void createImageBitmap(blob)
      .then((bitmap) => {
        if (isStale()) {
          bitmap.close()
          return
        }
        const width = bitmap.width
        const height = bitmap.height
        try {
          entry.sink?.drawFrame(bitmap, width, height)
        } finally {
          bitmap.close()
        }
        const elapsed = transport.monotonicMs() - startedAt
        recordFrameMetrics(entry, wakes, elapsed, width, height)
        sendAck(entry, { seq: packet.seq, decodeMs: elapsed })
      })
      .catch(() => {})
      .finally(() => {
        if (!isStale()) entry.jpegBusy = false
      })
    return
  }

  if (!transport.supportsWebCodecs()) {
    sendAck(entry, { seq: packet.seq, recvAtUs, bytes: packetBytes })
    return
  }

  if (packet.kind === 'config') {
    closeDecoder(entry)
    const codecString = avcCodecFromConfig(bytes)
    const description = new Uint8Array(bytes.byteLength)
    description.set(bytes)
    let decoded = false
    try {
      const decoder = new VideoDecoder({
        output: (frame) => {
          decoded = true
          const meta = entry.decodeStartByTs.get(frame.timestamp)
          entry.decodeStartByTs.delete(frame.timestamp)
          const elapsed = meta ? transport.monotonicMs() - meta.startedAt : undefined
          if (entry.decoder === decoder && decoder.decodeQueueSize > 1) {
            frame.close()
            entry.droppedFrames += 1
            commitSnapshot(entry, { droppedFrames: entry.droppedFrames })
            if (meta && elapsed !== undefined) sendAck(entry, { seq: meta.seq, decodeMs: elapsed })
            flushDeferredAcks(entry)
            return
          }
          const width = frame.displayWidth || frame.codedWidth
          const height = frame.displayHeight || frame.codedHeight
          entry.sink?.drawFrame(frame, width, height)
          frame.close()
          recordFrameMetrics(entry, meta?.wakes ?? null, elapsed, width, height)
          if (meta && elapsed !== undefined) sendAck(entry, { seq: meta.seq, decodeMs: elapsed })
          flushDeferredAcks(entry)
        },
        error: () => {
          if (!decoded) entry.hardwareDecodingFailed = true
          closeDecoder(entry)
          requestFreshKeyframe(entry)
        },
      })
      decoder.configure({
        codec: codecString,
        description,
        // Chromium decodes only in hardware when asked to prefer it.
        hardwareAcceleration: entry.hardwareDecodingFailed ? 'no-preference' : 'prefer-hardware',
        optimizeForLatency: true,
      })
      entry.decoder = decoder
      entry.decoderNeedsKey = true
    } catch {
      closeDecoder(entry)
      requestFreshKeyframe(entry)
    }
    return
  }

  const decoder = entry.decoder
  if (!decoder || decoder.state !== 'configured') {
    sendAck(entry, { seq: packet.seq, recvAtUs, bytes: packetBytes })
    requestFreshKeyframe(entry)
    return
  }
  if (entry.decoderNeedsKey && packet.kind !== 'key') {
    sendAck(entry, { seq: packet.seq, recvAtUs, bytes: packetBytes })
    requestFreshKeyframe(entry)
    return
  }

  if (decoder.decodeQueueSize > 2) {
    entry.deferredAcks.push({ seq: packet.seq, recvAtUs, bytes: packetBytes })
    if (entry.deferredAcks.length > 32) entry.deferredAcks.shift()
  } else {
    sendAck(entry, { seq: packet.seq, recvAtUs, bytes: packetBytes })
  }

  try {
    const chunkData = new Uint8Array(bytes.byteLength)
    chunkData.set(bytes)
    const ts = packet.timestampUs || packet.seq * 16_667
    entry.decodeStartByTs.set(ts, {
      seq: packet.seq,
      startedAt: transport.monotonicMs(),
      wakes,
    })
    if (entry.decodeStartByTs.size > 24) {
      const oldestKey = entry.decodeStartByTs.keys().next().value
      if (oldestKey !== undefined) entry.decodeStartByTs.delete(oldestKey)
    }
    const chunk = new EncodedVideoChunk({
      type: packet.kind === 'key' ? 'key' : 'delta',
      timestamp: ts,
      data: chunkData,
    })
    decoder.decode(chunk)
    entry.decoderNeedsKey = false
  } catch {
    requestFreshKeyframe(entry)
  }
}

function teardownTransport(entry: ManagedSession, notifyRemoteClose: boolean): void {
  entry.keyTracker.clear()
  clearPing(entry)
  clearConnectTimer(entry)
  clearWatchdogs(entry)
  clearIdleTimer(entry)
  clearP2pRetryTimer(entry)
  clearIntentGuard(entry)
  entry.jpegBusy = false
  entry.openBuffer?.clear()
  entry.openBuffer = null
  entry.rpcUnsub?.()
  entry.rpcUnsub = null
  entry.binaryUnsub?.()
  entry.binaryUnsub = null
  const activeBinary = entry.binary
  entry.binary = null
  activeBinary?.close()
  closeDecoder(entry)
  const viewerId = entry.snapshot.viewerId
  if (notifyRemoteClose && !activeBinary && viewerId) {
    void transport.request(entry.hostId, 'remoteDesktop.close', { viewerId }).catch(() => {})
  }
}

/** Drops the no-display notice once the host has a display again. */
function noticeAfterDisplays(
  entry: ManagedSession,
  displayCount: number,
): Partial<Pick<ManagedSession['snapshot'], 'notice'>> {
  return displayCount > 0 && entry.snapshot.notice?.code === 'no_active_display'
    ? { notice: null }
    : {}
}

function startConnection(
  entry: ManagedSession,
  options?: {
    bypassP2pBackoff?: boolean
    initialMode?: RemoteDesktopMode
    /** Continues the dropped connection: its activity entry and start time stay. */
    automatic?: boolean
    takeOver?: boolean
  },
): void {
  // Reopening keeps the session's own mode, so a view-only session never regains input by itself.
  const requestedMode: RemoteDesktopMode = options?.initialMode ?? entry.snapshot.mode
  const prevThumbPatch = captureThumbnailPatch(entry)
  const prevLastPatch = !options?.automatic ? lastConnectionPatch(entry, 'host_disconnected') : {}
  teardownTransport(entry, true)
  const epoch = ++entry.connectEpoch
  entry.frameTimestamps = []
  entry.byteSamples = []
  entry.idrTimestamps = []
  entry.droppedFrames = 0
  entry.jpegBusy = false
  entry.lastKeyframeReqAt = 0
  entry.asleep = null
  entry.captureOffsetUs = null
  entry.lastCaptureUs = 0

  const requestedCodec: RemoteDesktopCodec = transport.supportsWebCodecs() ? 'h264' : 'jpeg'
  commitSnapshot(
    entry,
    {
      phase: 'connecting',
      mode: requestedMode,
      viewerId: null,
      codec: requestedCodec,
      hasFirstFrame: false,
      notice: null,
      locked: null,
      closedReason: null,
      viewerError: null,
      fps: 0,
      rttMs: null,
      decodeMs: null,
      bitrateKbps: 0,
      idrPerMin: 0,
      droppedFrames: 0,
      hostStats: null,
      ...(options?.automatic ? {} : { connectedAt: null }),
      pausedAt: null,
      pauseExpiresAt: null,
      ...prevThumbPatch,
      ...prevLastPatch,
    },
    { setLastActive: true },
  )
  scheduleConnectTimeout(entry, epoch)

  const startLegacyRpc = (fallbackRoute?: RemoteDesktopRouteKind): void => {
    if (entry.connectEpoch !== epoch) return
    entry.binary = null
    commitSnapshot(entry, {
      ownLane: false,
      ...(fallbackRoute ? { routeKind: fallbackRoute } : {}),
    })
    const openBuffer = new RemoteDesktopOpenEventBuffer()
    entry.openBuffer = openBuffer

    const applyEvent = (event: RemoteDesktopEvent): void => {
      if (entry.connectEpoch !== epoch) return
      switch (event.type) {
        case 'remoteDesktop.status':
          commitSnapshot(entry, {
            activeController: event.status.activeController,
            agentOperator: event.status.agentOperator,
            ...(event.status.displays.length > 0 ? { displays: event.status.displays } : {}),
          })
          break
        case 'remoteDesktop.frame':
          if (event.viewerId !== entry.snapshot.viewerId) return
          processVideoPacket(entry, {
            kind: event.kind,
            displayIndex: event.displayIndex,
            cursorIncluded: event.cursorIncluded,
            hardwareEncoded: event.hardwareEncoded,
            seq: event.seq,
            timestampUs: event.timestampUs,
            width: event.width,
            height: event.height,
            payload: event.data instanceof Uint8Array ? event.data : new Uint8Array(0),
          })
          break
        case 'remoteDesktop.cursor': {
          if (event.viewerId !== entry.snapshot.viewerId) return
          const prev = entry.snapshot.cursor
          const isControl = entry.snapshot.mode === 'control'
          commitSnapshot(entry, {
            cursor: {
              x: isControl ? prev.x : event.x,
              y: isControl ? prev.y : event.y,
              visible: isControl ? prev.visible || event.visible : event.visible,
              shape: event.shape,
            },
          })
          break
        }
        case 'remoteDesktop.displays':
          if (event.viewerId !== entry.snapshot.viewerId) return
          commitSnapshot(entry, {
            displays: event.displays,
            activeDisplayIndex: event.activeDisplayIndex,
            ...noticeAfterDisplays(entry, event.displays.length),
          })
          break
        case 'remoteDesktop.modeChanged':
          if (event.viewerId !== entry.snapshot.viewerId) return
          if (event.mode !== 'control') entry.keyTracker.clear()
          commitSnapshot(entry, {
            mode: event.mode,
            activeController: event.activeController,
          })
          break
        case 'remoteDesktop.notice':
          if (event.viewerId !== entry.snapshot.viewerId) return
          applyNotice(entry, event.code, event.message)
          break
        case 'remoteDesktop.stats':
          if (event.viewerId !== entry.snapshot.viewerId) return
          commitSnapshot(entry, { hostStats: event.stats })
          break
        case 'remoteDesktop.closed': {
          if (event.viewerId !== entry.snapshot.viewerId) return
          const thumbPatch = captureThumbnailPatch(entry)
          const lastPatch = lastConnectionPatch(entry, event.reason)
          entry.pendingIntent = null
          teardownTransport(entry, false)
          commitSnapshot(entry, {
            viewerId: null,
            phase: 'closed',
            closedReason: event.reason,
            pausedAt: null,
            pauseExpiresAt: null,
            fps: 0,
            bitrateKbps: 0,
            ...thumbPatch,
            ...lastPatch,
          })
          break
        }
      }
    }

    entry.rpcUnsub = transport.subscribe(entry.hostId, (event) => {
      if (entry.connectEpoch !== epoch || entry.openBuffer !== openBuffer) return
      openBuffer.push(event, applyEvent)
    })

    void transport
      .request(entry.hostId, 'remoteDesktop.open', {
        mode: requestedMode,
        quality: entry.snapshot.quality,
        codec: requestedCodec,
        localCursor: true,
        ...(options?.takeOver && requestedMode === 'control' ? { takeOver: true } : {}),
      })
      .then((res) => {
        if (entry.connectEpoch !== epoch) {
          openBuffer.clear()
          void transport
            .request(entry.hostId, 'remoteDesktop.close', { viewerId: res.viewerId })
            .catch(() => {})
          return
        }
        clearConnectTimer(entry)
        if (res.width > 0 && res.height > 0) {
          entry.sink?.resizeCanvas(res.width, res.height)
        }
        commitSnapshot(entry, {
          viewerId: res.viewerId,
          mode: res.mode,
          codec: res.codec,
          displays: res.displays,
          activeDisplayIndex: res.activeDisplayIndex,
          activeController: res.activeController,
          resolution:
            res.width > 0 && res.height > 0 ? { width: res.width, height: res.height } : null,
          phase: 'live',
          connectedAt: entry.snapshot.connectedAt ?? transport.now(),
        })
        scheduleFirstFrameWatchdog(entry, epoch)
        openBuffer.resolve(res.viewerId, applyEvent)
        if (!entry.snapshot.attached && entry.pendingIntent !== null) {
          clearIntentGuard(entry)
          entry.intentGuardTimer = setTimeout(() => {
            entry.intentGuardTimer = null
            if (entry.connectEpoch !== epoch || entry.snapshot.attached) return
            if (entry.snapshot.phase === 'live') {
              entry.pendingIntent = null
              pauseUnattachedLiveEntry(entry)
            }
          }, INTENT_LIVE_GRACE_MS)
        }
      })
      .catch((err) => {
        openBuffer.clear()
        if (entry.connectEpoch !== epoch) return
        if (entry.openBuffer === openBuffer) entry.openBuffer = null
        entry.rpcUnsub?.()
        entry.rpcUnsub = null
        entry.pendingIntent = null
        clearConnectTimer(entry)
        clearIntentGuard(entry)
        const msg = errorMessage(err)
        const rawData = (err as { data?: Record<string, unknown> } | null)?.data
        const lastPatch = lastConnectionPatch(entry, 'host_disconnected')
        commitSnapshot(entry, {
          viewerError: {
            code: (err as { code?: string } | null)?.code ?? 'unavailable',
            message: msg,
            ...(rawData?.officialRelayRestricted === true ? { officialRelayRestricted: true } : {}),
            ...(typeof rawData?.p2pReason === 'string' ? { p2pReason: rawData.p2pReason } : {}),
          },
          phase: 'error',
          ...lastPatch,
        })
      })
  }

  const applyBinaryControl = (msg: RemoteDesktopHostToViewerControl): void => {
    if (entry.connectEpoch !== epoch) return
    switch (msg.type) {
      case 'session.ready':
        if (msg.width > 0 && msg.height > 0) {
          entry.sink?.resizeCanvas(msg.width, msg.height)
        }
        commitSnapshot(entry, {
          viewerId: msg.viewerId,
          ...(msg.mode ? { mode: msg.mode } : {}),
          codec: msg.codec,
          ...(msg.displays.length > 0 ? { displays: msg.displays } : {}),
          activeDisplayIndex: msg.activeDisplayIndex,
          ...(msg.activeController !== undefined ? { activeController: msg.activeController } : {}),
          ...(msg.agentOperator !== undefined ? { agentOperator: msg.agentOperator } : {}),
          sharesClipboard: msg.clipboard === true,
          ...(msg.width > 0 && msg.height > 0
            ? { resolution: { width: msg.width, height: msg.height } }
            : {}),
        })
        break
      case 'displays.changed':
        commitSnapshot(entry, {
          displays: msg.displays,
          activeDisplayIndex: msg.activeDisplayIndex,
          ...noticeAfterDisplays(entry, msg.displays.length),
        })
        break
      case 'cursor.state': {
        const prev = entry.snapshot.cursor
        const isControl = entry.snapshot.mode === 'control'
        commitSnapshot(entry, {
          cursor: {
            x: isControl ? prev.x : msg.x,
            y: isControl ? prev.y : msg.y,
            visible: isControl ? prev.visible || msg.visible : msg.visible,
            shape: msg.shape,
          },
        })
        break
      }
      case 'mode.changed':
        if (msg.mode !== 'control') entry.keyTracker.clear()
        commitSnapshot(entry, {
          mode: msg.mode,
          activeController: msg.activeController,
        })
        break
      case 'notice':
        applyNotice(entry, msg.code, msg.message)
        break
      case 'session.stats':
        commitSnapshot(entry, {
          hostStats: {
            fps: msg.fps,
            bitrateBps: msg.bitrateBps,
            estimatedBandwidthBps: msg.estimatedBandwidthBps,
            width: msg.width,
            height: msg.height,
            rttMs: msg.rttMs,
            minRttMs: msg.minRttMs,
            queueDelayMs: msg.queueDelayMs,
            decodeMs: msg.decodeMs,
            inFlightFrames: msg.inFlightFrames,
            inFlightBytes: msg.inFlightBytes,
            droppedFrames: msg.droppedFrames,
            keyframesLastMinute: msg.keyframesLastMinute,
            idrReasons: msg.idrReasons,
            timing: msg.timing,
            hardware: msg.hardware,
            localCursor: msg.localCursor,
          },
        })
        break
      case 'session.closed': {
        const thumbPatch = captureThumbnailPatch(entry)
        const lastPatch = lastConnectionPatch(entry, msg.reason)
        entry.pendingIntent = null
        teardownTransport(entry, false)
        commitSnapshot(entry, {
          viewerId: null,
          phase: 'closed',
          closedReason: msg.reason,
          pausedAt: null,
          pauseExpiresAt: null,
          fps: 0,
          bitrateKbps: 0,
          ...thumbPatch,
          ...lastPatch,
        })
        break
      }
      case 'clipboard':
        void entry.clipboard.receive(msg)
        break
      case 'clipboard.long':
        commitSnapshot(entry, { clipboardNotice: { kind: 'long' } })
        break
      case 'session.pong': {
        const rtt = Math.max(1, Math.round(transport.monotonicMs() - msg.sentAtMs))
        commitSnapshot(entry, { rttMs: rtt })
        break
      }
    }
  }

  const binary = transport.openBinaryViewer(entry.hostId, {
    mode: requestedMode,
    quality: entry.snapshot.quality,
    codec: requestedCodec,
    localCursor: true,
    clipboard: true,
    ...(options?.takeOver && requestedMode === 'control' ? { takeOver: true } : {}),
    ...(options?.bypassP2pBackoff ? { bypassP2pBackoff: true } : {}),
  })

  if (binary) {
    entry.binary = binary
    entry.clipboard.reset()
    commitSnapshot(entry, { ownLane: true })
    entry.binaryUnsub = binary.onMessage((inbound) => {
      if (entry.connectEpoch !== epoch) return
      switch (inbound.type) {
        case 'phase':
          if (inbound.routeKind) commitSnapshot(entry, { routeKind: inbound.routeKind })
          if (inbound.phase === 'live') {
            clearConnectTimer(entry)
            entry.p2pRetryCount = 0
            const keepLive = entry.snapshot.attached || entry.pendingIntent !== null
            commitSnapshot(entry, {
              phase: keepLive ? 'live' : 'paused',
              connectedAt: entry.snapshot.connectedAt ?? transport.now(),
            })
            if (entry.snapshot.attached) {
              startPingLoop(entry)
              scheduleFirstFrameWatchdog(entry, epoch)
            } else if (entry.pendingIntent !== null) {
              clearIntentGuard(entry)
              entry.intentGuardTimer = setTimeout(() => {
                entry.intentGuardTimer = null
                if (entry.connectEpoch !== epoch || entry.snapshot.attached) return
                if (entry.snapshot.phase === 'live') {
                  entry.pendingIntent = null
                  pauseUnattachedLiveEntry(entry)
                }
              }, INTENT_LIVE_GRACE_MS)
            } else {
              pauseUnattachedLiveEntry(entry)
            }
          } else if (inbound.phase === 'p2p') {
            commitSnapshot(entry, {
              phase: entry.snapshot.phase === 'reconnecting-p2p' ? 'reconnecting-p2p' : 'p2p',
            })
          } else {
            commitSnapshot(entry, { phase: 'connecting' })
          }
          break
        case 'control':
          applyBinaryControl(inbound.message)
          break
        case 'video':
          processVideoPacket(entry, inbound.packet)
          break
        case 'fallback-rpc':
          clearPing(entry)
          entry.jpegBusy = false
          entry.binaryUnsub?.()
          entry.binaryUnsub = null
          binary.close()
          entry.binary = null
          startLegacyRpc(inbound.routeKind)
          break
        case 'error': {
          const thumbPatch = captureThumbnailPatch(entry)
          const lastPatch = lastConnectionPatch(entry, 'host_disconnected')
          entry.pendingIntent = null
          teardownTransport(entry, false)
          commitSnapshot(entry, {
            viewerError: inbound.error,
            phase: 'error',
            pausedAt: null,
            pauseExpiresAt: null,
            ...thumbPatch,
            ...lastPatch,
          })
          break
        }
        case 'closed': {
          const thumbPatch = captureThumbnailPatch(entry)
          entry.keyTracker.clear()
          clearPing(entry)
          clearConnectTimer(entry)
          clearWatchdogs(entry)
          clearIdleTimer(entry)
          clearIntentGuard(entry)
          entry.jpegBusy = false
          closeDecoder(entry)
          entry.binaryUnsub?.()
          entry.binaryUnsub = null
          entry.binary = null
          // Strict Fail-Closed: when a P2P Data Lane drops mid-session, NEVER fall back to
          // official relay — auto re-punch while attached; close cleanly if already suspended.
          if (inbound.transportDropped && inbound.routeKind === 'p2p' && entry.snapshot.attached) {
            const attempt = entry.p2pRetryCount
            if (attempt < P2P_AUTO_RECONNECT_DELAYS_MS.length) {
              entry.p2pRetryCount = attempt + 1
              commitSnapshot(entry, {
                viewerId: null,
                hasFirstFrame: false,
                fps: 0,
                rttMs: null,
                decodeMs: null,
                bitrateKbps: 0,
                idrPerMin: 0,
                droppedFrames: 0,
                hostStats: null,
                phase: 'reconnecting-p2p',
                ...thumbPatch,
              })
              const delay = P2P_AUTO_RECONNECT_DELAYS_MS[attempt]!
              entry.p2pRetryTimer = setTimeout(() => {
                entry.p2pRetryTimer = null
                if (entry.connectEpoch === epoch) {
                  startConnection(entry, { bypassP2pBackoff: true, automatic: true })
                }
              }, delay)
              return
            }
            const lastPatch = lastConnectionPatch(entry, 'host_disconnected')
            commitSnapshot(entry, {
              viewerId: null,
              viewerError: {
                code: 'restricted',
                message: 'ICE P2P failed',
                officialRelayRestricted: true,
                p2pReason: 'ice_failed',
              },
              phase: 'error',
              ...thumbPatch,
              ...lastPatch,
            })
            return
          }
          const reason = inbound.reason ?? 'host_disconnected'
          const lastPatch = lastConnectionPatch(entry, reason)
          entry.pendingIntent = null
          commitSnapshot(entry, {
            viewerId: null,
            closedReason: reason,
            phase: 'closed',
            pausedAt: null,
            pauseExpiresAt: null,
            fps: 0,
            bitrateKbps: 0,
            ...thumbPatch,
            ...lastPatch,
          })
          break
        }
      }
    })
  } else {
    startLegacyRpc('local')
  }

  // Probe status over Control Lane so agentOperator & displays sync immediately.
  void transport
    .request(entry.hostId, 'remoteDesktop.status', {})
    .then((st) => {
      if (entry.connectEpoch === epoch) {
        commitSnapshot(entry, { agentOperator: st.agentOperator })
      }
    })
    .catch(() => {})
}

function getOrCreateEntry(hostId: string | null, hostName: string): ManagedSession {
  const key = remoteDesktopSessionKey(hostId)
  const existing = managed.get(key)
  if (existing) {
    if (hostName && existing.hostName !== hostName) {
      existing.hostName = hostName
      commitSnapshot(existing, { hostName })
    }
    return existing
  }
  const codec: RemoteDesktopCodec = transport.supportsWebCodecs() ? 'h264' : 'jpeg'
  const entry: ManagedSession = {
    key,
    hostId,
    hostName,
    connectEpoch: 0,
    pendingIntent: null,
    intentGuardTimer: null,
    sink: null,
    binary: null,
    binaryUnsub: null,
    rpcUnsub: null,
    openBuffer: null,
    decoder: null,
    decoderNeedsKey: true,
    hardwareDecodingFailed: false,
    decodeStartByTs: new Map(),
    deferredAcks: [],
    frameTimestamps: [],
    byteSamples: [],
    idrTimestamps: [],
    droppedFrames: 0,
    jpegBusy: false,
    lastKeyframeReqAt: 0,
    asleep: null,
    lockedAt: 0,
    captureOffsetUs: null,
    lastCaptureUs: 0,
    pingSeq: 1,
    pingTimer: null,
    connectTimer: null,
    watchdogTimers: [],
    p2pRetryCount: 0,
    p2pRetryTimer: null,
    idleTimer: null,
    documentHidden: false,
    keyTracker: new RemoteDesktopKeyTracker(),
    clipboard: clipboardOf(() => entry),
    snapshot: createEmptyRemoteDesktopSnapshot(key, hostId, hostName, codec),
  }
  managed.set(key, entry)
  return entry
}

/**
 * Attaches a mounted `RemoteDesktopViewer` canvas sink to `hostId`.
 * Resumes an existing suspended keep-alive session instantly without re-establishing the transport,
 * or opens a new connection when none is active.
 */
export function attachRemoteDesktopViewer(
  hostId: string | null,
  hostName: string,
  sink: RemoteDesktopCanvasSink,
  options?: RemoteDesktopAttachOptions,
): void {
  const entry = getOrCreateEntry(hostId, hostName)
  entry.sink = sink
  entry.pendingIntent = null
  clearIntentGuard(entry)
  const phase = entry.snapshot.phase

  if (phase === 'paused') {
    clearIdleTimer(entry)
    commitSnapshot(
      entry,
      {
        attached: true,
        phase: 'live',
        pausedAt: null,
        pauseExpiresAt: null,
      },
      { setLastActive: true },
    )
    sendPause(entry, false)
    requestFreshKeyframe(entry, true)
    startPingLoop(entry)
    scheduleFirstFrameWatchdog(entry, entry.connectEpoch)
    return
  }

  if (
    phase === 'live' ||
    phase === 'connecting' ||
    phase === 'p2p' ||
    phase === 'reconnecting-p2p'
  ) {
    // Only reuse an already-initialized session (connectEpoch > 0); newly created entries start fresh.
    if (entry.connectEpoch > 0) {
      commitSnapshot(entry, { attached: true }, { setLastActive: true })
      if (phase === 'live') {
        startPingLoop(entry)
        requestFreshKeyframe(entry, true)
        scheduleFirstFrameWatchdog(entry, entry.connectEpoch)
      }
      return
    }
  }

  commitSnapshot(
    entry,
    { attached: true, ...(options?.quality ? { quality: options.quality } : {}) },
    { setLastActive: true },
  )
  startConnection(entry, { initialMode: options?.initialMode, takeOver: options?.takeOver })
}

/**
 * Initiates a connection from a hub card without mounting the viewer yet, so the card stays in its
 * connecting state (with Cancel) until the session goes live or fails.
 */
export function connectRemoteDesktopSession(
  hostId: string | null,
  hostName: string,
  options?: { intent?: 'page' | 'window'; bypassP2pBackoff?: boolean },
): void {
  const entry = getOrCreateEntry(hostId, hostName)
  const phase = entry.snapshot.phase
  if (
    entry.connectEpoch > 0 &&
    (phase === 'live' ||
      phase === 'paused' ||
      phase === 'connecting' ||
      phase === 'p2p' ||
      phase === 'reconnecting-p2p')
  ) {
    entry.pendingIntent = options?.intent ?? 'page'
    return
  }
  entry.pendingIntent = options?.intent ?? 'page'
  entry.p2pRetryCount = 0
  startConnection(entry, { bypassP2pBackoff: options?.bypassP2pBackoff })
}

/**
 * Detaches a `RemoteDesktopViewer` on unmount.
 * Live sessions transition into zero-bandwidth background keep-alive (`video.pause: true`) with an
 * automatic idle disconnect timeout; half-open connects are cleanly cancelled.
 * When `expectedSink` is supplied, detaching an older replaced view is a safe no-op.
 */
export function detachRemoteDesktopViewer(
  hostId: string | null,
  thumbnailDataUrl?: string | null,
  expectedSink?: RemoteDesktopCanvasSink,
): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  if (expectedSink && entry.sink !== expectedSink) return
  const thumbPatch = captureThumbnailPatch(entry, thumbnailDataUrl)
  entry.sink = null
  const phase = entry.snapshot.phase

  if (phase === 'live') {
    releaseEntryInputs(entry)
    clearPing(entry)
    clearWatchdogs(entry)
    clearIntentGuard(entry)
    sendPause(entry, true)
    const now = transport.now()
    const expiresAt = now + transport.idleSuspendMs
    commitSnapshot(entry, {
      attached: false,
      phase: 'paused',
      pausedAt: now,
      pauseExpiresAt: expiresAt,
      fps: 0,
      bitrateKbps: 0,
      ...thumbPatch,
    })
    clearIdleTimer(entry)
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = null
      disconnectRemoteDesktopSession(hostId, 'idle_timeout')
    }, transport.idleSuspendMs)
    return
  }

  if (phase === 'connecting' || phase === 'p2p' || phase === 'reconnecting-p2p') {
    // Cancel in-flight connections if the user navigated away before the stream became live.
    disconnectRemoteDesktopSession(hostId, 'user')
    return
  }

  commitSnapshot(entry, { attached: false, ...thumbPatch })
}

/** Explicitly disconnects a live or suspended Remote Desktop session and releases host resources. */
export function disconnectRemoteDesktopSession(
  hostId: string | null,
  origin: 'user' | 'idle_timeout' | 'moved' = 'user',
  thumbnailDataUrl?: string | null,
): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  const thumbPatch = captureThumbnailPatch(entry, thumbnailDataUrl)
  releaseEntryInputs(entry)
  entry.connectEpoch += 1
  entry.pendingIntent = null
  const reason: RemoteDesktopCloseReason =
    origin === 'idle_timeout' ? 'idle_timeout' : 'host_disconnected'
  const lastPatch = origin === 'moved' ? {} : lastConnectionPatch(entry, reason)
  teardownTransport(entry, true)
  commitSnapshot(entry, {
    viewerId: null,
    phase: 'closed',
    closedReason: reason,
    pausedAt: null,
    pauseExpiresAt: null,
    fps: 0,
    bitrateKbps: 0,
    ...thumbPatch,
    ...lastPatch,
  })
}

/** Stores an in-memory last rendered frame (never persisted to disk) for a computer's hub card. */
export function setRemoteDesktopLastFrame(
  hostId: string | null,
  hostName: string,
  dataUrl: string,
): void {
  if (!dataUrl) return
  const entry = getOrCreateEntry(hostId, hostName)
  if (entry.snapshot.lastFrameDataUrl === dataUrl) return
  commitSnapshot(entry, { lastFrameDataUrl: dataUrl })
}

/** Records that a screen window session ended, updating the card's last-connection summary. */
export function recordRemoteDesktopWindowClosed(
  hostId: string,
  hostName: string,
  startedAt: number | null,
  routeKind: RemoteDesktopRouteKind | null,
): void {
  if (startedAt === null) return
  const entry = getOrCreateEntry(hostId, hostName)
  commitSnapshot(entry, {
    lastConnection: {
      startedAt,
      endedAt: transport.now(),
      routeKind: routeKind ?? entry.snapshot.routeKind,
      closeReason: 'host_disconnected',
    },
  })
}

/**
 * Surfaces a connection failure on a computer's hub card (e.g. when opening in its own window fails).
 * Refuses to overwrite a still-alive connection so active transports and pause timers are never orphaned.
 */
export function recordRemoteDesktopConnectError(
  hostId: string | null,
  hostName: string,
  error: RemoteDesktopViewerError,
): void {
  const existing = managed.get(remoteDesktopSessionKey(hostId))
  if (existing && isRemoteDesktopSessionAlive(existing.snapshot.phase)) return
  const entry = getOrCreateEntry(hostId, hostName)
  entry.pendingIntent = null
  clearIntentGuard(entry)
  commitSnapshot(entry, {
    phase: 'error',
    viewerError: error,
    pausedAt: null,
    pauseExpiresAt: null,
    fps: 0,
    bitrateKbps: 0,
  })
}

/** Drops all in-memory session state (including last frame thumbnail) for an unpaired or lost host. */
export function forgetRemoteDesktopHost(hostId: string): void {
  const key = remoteDesktopSessionKey(hostId)
  const entry = managed.get(key)
  if (!entry) return
  if (isRemoteDesktopSessionAlive(entry.snapshot.phase)) {
    releaseEntryInputs(entry)
    entry.connectEpoch += 1
    teardownTransport(entry, true)
  } else {
    teardownTransport(entry, false)
  }
  managed.delete(key)
  useRemoteDesktopSessionsStore.setState((state) => {
    if (!(key in state.byKey) && state.lastActiveKey !== key) return state
    const byKey = { ...state.byKey }
    delete byKey[key]
    return {
      byKey,
      lastActiveKey: state.lastActiveKey === key ? null : state.lastActiveKey,
    }
  })
}

/** Purges in-memory sessions and cached last-frame thumbnails for removed or lost paired hosts. */
export function pruneRemoteDesktopSessions(
  hosts: readonly { id: string; connection: HostConnection }[],
): void {
  const kept = new Set(hosts.filter((h) => !isLostRemoteDesktopHost(h.connection)).map((h) => h.id))
  const selfKey = remoteDesktopSessionKey(null)
  for (const key of [...managed.keys()]) {
    if (key !== selfKey && !kept.has(key)) forgetRemoteDesktopHost(key)
  }
}

/** Forces a fresh reconnect for `hostId`, bypassing P2P failure backoff. */
export function reconnectRemoteDesktopSession(
  hostId: string | null,
  hostName?: string,
  options?: { initialMode?: RemoteDesktopMode },
): void {
  const entry = getOrCreateEntry(hostId, hostName ?? '')
  entry.p2pRetryCount = 0
  startConnection(entry, { bypassP2pBackoff: true, initialMode: options?.initialMode })
}

/** Explicitly switches an active viewer between read-only watch (`view`) and interactive (`control`). */
export async function setRemoteDesktopMode(
  hostId: string | null,
  targetMode: RemoteDesktopMode,
): Promise<void> {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry || entry.snapshot.phase !== 'live') return
  const { mode, activeController, viewerId } = entry.snapshot
  if (mode === targetMode) return
  if (mode === 'control' && targetMode === 'view') {
    releaseEntryInputs(entry)
  }
  if (entry.binary) {
    if (targetMode === 'view') {
      entry.binary.send({ type: 'session.setMode', mode: 'view' })
    } else if (activeController && activeController.viewerId !== viewerId) {
      entry.binary.send({ type: 'session.takeOver' })
    } else {
      entry.binary.send({ type: 'session.setMode', mode: 'control' })
    }
    return
  }
  if (!viewerId) return
  const epoch = entry.connectEpoch
  if (targetMode === 'view') {
    const res = await transport.request(entry.hostId, 'remoteDesktop.setMode', {
      viewerId,
      mode: 'view',
    })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== viewerId) return
    commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
  } else if (activeController && activeController.viewerId !== viewerId) {
    const res = await transport.request(entry.hostId, 'remoteDesktop.takeOver', { viewerId })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== viewerId) return
    commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
  } else {
    const res = await transport.request(entry.hostId, 'remoteDesktop.setMode', {
      viewerId,
      mode: 'control',
    })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== viewerId) return
    commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
  }
}

/** Pauses or resumes video delivery when the browser tab or Electron window hides/shows. */
export function setRemoteDesktopDocumentHidden(hostId: string | null, hidden: boolean): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  entry.documentHidden = hidden
  if (!entry.snapshot.attached || entry.snapshot.phase !== 'live') return
  if (hidden) releaseEntryInputs(entry)
  sendPause(entry, hidden)
  if (!hidden) requestFreshKeyframe(entry)
}

export function sendRemoteDesktopInput(
  hostId: string | null,
  event: RemoteDesktopInputEvent,
): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry || entry.snapshot.phase !== 'live' || entry.snapshot.mode !== 'control') return
  entry.keyTracker.recordEvent(event)
  sendInputToEntry(entry, event)
}

function controlled(hostId: string | null): ManagedSession | null {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  return entry?.snapshot.phase === 'live' && entry.snapshot.mode === 'control' ? entry : null
}

/** The user pasted `text` on the computer's screen. */
export function pasteIntoRemoteDesktop(hostId: string | null, text: string): void {
  const entry = controlled(hostId)
  void entry?.clipboard.paste(text, entry.binary !== null && entry.snapshot.sharesClipboard)
}

/** The user turned to the computer's screen, perhaps with something copied elsewhere before. */
export function offerRemoteDesktopClipboard(hostId: string | null): void {
  const entry = controlled(hostId)
  if (entry?.binary && entry.snapshot.sharesClipboard) void entry.clipboard.offer()
}

/** Puts a text of the computer's on this device's clipboard, now that the user clicked. */
export function copyRemoteDesktopText(hostId: string | null, text: string): void {
  void managed.get(remoteDesktopSessionKey(hostId))?.clipboard.write(text)
}

export function dismissRemoteDesktopClipboardNotice(hostId: string | null): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (entry) commitSnapshot(entry, { clipboardNotice: null })
}

/**
 * Plans and transmits a viewer keyboard event with per-session pressed-key tracking and stale
 * modifier reconciliation. Returns whether the DOM event should be prevented/stopped locally.
 */
export function sendRemoteDesktopKeyEvent(
  hostId: string | null,
  action: 'down' | 'up',
  key: RemoteDesktopKeyboardInputLike,
  options?: { captureShortcuts?: boolean },
): boolean {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry || entry.snapshot.phase !== 'live' || entry.snapshot.mode !== 'control') return false
  const plan = entry.keyTracker.plan(action, key, {
    mode: entry.snapshot.mode,
    captureShortcuts: options?.captureShortcuts,
  })
  for (const event of plan.events) {
    sendInputToEntry(entry, event)
  }
  return plan.intercept
}

/** Heals any tracked modifier whose flag is no longer active on a newer pointer/key event. */
export function reconcileRemoteDesktopModifiers(
  hostId: string | null,
  flags: RemoteDesktopModifierFlagsLike,
): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry || entry.snapshot.phase !== 'live' || entry.snapshot.mode !== 'control') return
  for (const event of entry.keyTracker.reconcileModifiers(flags)) {
    sendInputToEntry(entry, event)
  }
}

/**
 * Releases all viewer-tracked pressed keys (for backwards compatibility with older plugins)
 * and sends `input.releaseAll` so the remote host clears any held keys, modifiers, or buttons.
 */
export function releaseRemoteDesktopInputs(hostId: string | null): void {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  releaseEntryInputs(entry)
}

export async function takeOverRemoteDesktopSession(hostId: string | null): Promise<void> {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  if (entry.binary) {
    entry.binary.send({ type: 'session.takeOver' })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  const epoch = entry.connectEpoch
  const res = await transport.request(entry.hostId, 'remoteDesktop.takeOver', { viewerId: id })
  if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== id) return
  commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
}

export async function toggleRemoteDesktopReadOnly(hostId: string | null): Promise<void> {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  const { mode, activeController, viewerId } = entry.snapshot
  if (mode === 'control') {
    releaseEntryInputs(entry)
  }
  if (entry.binary) {
    if (mode === 'control') {
      entry.binary.send({ type: 'session.setMode', mode: 'view' })
    } else if (activeController && activeController.viewerId !== viewerId) {
      entry.binary.send({ type: 'session.takeOver' })
    } else {
      entry.binary.send({ type: 'session.setMode', mode: 'control' })
    }
    return
  }
  if (!viewerId) return
  const epoch = entry.connectEpoch
  if (mode === 'control') {
    const res = await transport.request(entry.hostId, 'remoteDesktop.setMode', {
      viewerId,
      mode: 'view',
    })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== viewerId) return
    commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
  } else if (activeController && activeController.viewerId !== viewerId) {
    const res = await transport.request(entry.hostId, 'remoteDesktop.takeOver', { viewerId })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== viewerId) return
    commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
  } else {
    const res = await transport.request(entry.hostId, 'remoteDesktop.setMode', {
      viewerId,
      mode: 'control',
    })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== viewerId) return
    commitSnapshot(entry, { mode: res.mode, activeController: res.activeController })
  }
}

export async function selectRemoteDesktopDisplay(
  hostId: string | null,
  index: number,
): Promise<void> {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  releaseEntryInputs(entry)
  commitSnapshot(entry, { activeDisplayIndex: index })
  if (entry.binary) {
    entry.binary.send({ type: 'session.selectDisplay', displayIndex: index })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  const epoch = entry.connectEpoch
  try {
    const res = await transport.request(entry.hostId, 'remoteDesktop.selectDisplay', {
      viewerId: id,
      displayIndex: index,
    })
    if (entry.connectEpoch !== epoch || entry.snapshot.viewerId !== id) return
    commitSnapshot(entry, { activeDisplayIndex: res.activeDisplayIndex })
  } catch {
    // Ignore transient display change failures.
  }
}

export async function changeRemoteDesktopQuality(
  hostId: string | null,
  quality: RemoteDesktopQuality,
): Promise<void> {
  const entry = managed.get(remoteDesktopSessionKey(hostId))
  if (!entry) return
  commitSnapshot(entry, { quality })
  if (entry.binary) {
    entry.binary.send({ type: 'session.setQuality', quality })
    return
  }
  const id = entry.snapshot.viewerId
  if (!id) return
  try {
    await transport.request(entry.hostId, 'remoteDesktop.setQuality', {
      viewerId: id,
      quality,
    })
  } catch {
    // Ignore transient quality failures.
  }
}

/** Returns the best live/paused session for smart re-entry when clicking the sidebar nav item. */
export function getReenterableRemoteDesktopSession(): RemoteDesktopSessionSnapshot | null {
  const state = useRemoteDesktopSessionsStore.getState()
  if (state.lastActiveKey) {
    const last = state.byKey[state.lastActiveKey]
    if (last && (last.phase === 'live' || last.phase === 'paused')) return last
  }
  for (const session of Object.values(state.byKey)) {
    if (session.phase === 'live' || session.phase === 'paused') return session
  }
  return null
}

/** Disconnects every live or suspended session (called on window unload). */
export function disconnectAllRemoteDesktopSessions(): void {
  for (const entry of managed.values()) {
    if (isRemoteDesktopSessionAlive(entry.snapshot.phase)) {
      disconnectRemoteDesktopSession(entry.hostId, 'user')
    }
  }
}

/** Test-only helper to swap transport adapter and reset store state cleanly between cases. */
export function resetRemoteDesktopSessionsForTest(
  nextTransport?: Partial<RemoteDesktopTransportAdapter>,
): void {
  for (const entry of managed.values()) {
    entry.connectEpoch += 1
    teardownTransport(entry, false)
  }
  managed.clear()
  transport = nextTransport ? { ...DEFAULT_TRANSPORT, ...nextTransport } : DEFAULT_TRANSPORT
  useRemoteDesktopSessionsStore.setState({
    byKey: {},
    lastActiveKey: null,
  })
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('beforeunload', disconnectAllRemoteDesktopSessions)
}
