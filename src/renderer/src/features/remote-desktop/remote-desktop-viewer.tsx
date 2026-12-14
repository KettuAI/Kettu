// Built-in Desktop & Web Remote Desktop Viewer:
// - Zero-base64 binary Data Lane (`rd/control` + `rd/video`) across Desktop and Web (with legacy
//   RPC fallback ONLY on allowed non-official-relay paths for older hosts; strict fail-closed on
//   official relays and P2P drops).
// - Immediate receive-ack (`recvAtUs`, `bytes`, async `decodeMs`; deferred only when
//   `decodeQueueSize > 2`), fire-and-forget rAF-coalesced pointer (`getCoalescedEvents`) & wheel
//   input, zero-drop button/key events, `desynchronized` 2D canvas, stale-frame dropping, 300 ms
//   keyframe recovery throttle, zero-lag local cursor overlay, and expandable Diagnostics HUD.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react'
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ComputerIcon,
  EyeIcon,
  InformationCircleIcon,
  KeyboardIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  avcCodecFromConfig,
  fitRemoteDesktopViewport,
  normalizeRemoteDesktopCoords,
  planRemoteDesktopKeyEvent,
  REMOTE_DESKTOP_VIDEO_HEADER_BYTES,
  RemoteDesktopOpenEventBuffer,
  type RemoteDesktopBinaryViewerHandle,
  type RemoteDesktopCloseReason,
  type RemoteDesktopCodec,
  type RemoteDesktopControllerInfo,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDisplay,
  type RemoteDesktopEvent,
  type RemoteDesktopHostToViewerControl,
  type RemoteDesktopInputEvent,
  type RemoteDesktopMode,
  type RemoteDesktopModifier,
  type RemoteDesktopMouseButton,
  type RemoteDesktopNoticeCode,
  type RemoteDesktopQuality,
  type RemoteDesktopRouteKind,
  type RemoteDesktopSessionStats,
  type RemoteDesktopSize,
  type RemoteDesktopVideoPacket,
  type RemoteDesktopViewerError,
} from '@shared/remote-desktop'
import { isLocalHost } from '@shared/remote/address'
import { canShow } from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { LoadingDots, Segmented } from '@renderer/features/settings/controls'
import { useCornered } from '@renderer/features/shell/corner'
import { CornerControlsSpace } from '@renderer/features/shell/top-bar'
import { errorMessage } from '@renderer/lib/host'
import { useHostsStore } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import { closeRemoteDesktop } from '@renderer/stores/view'
import {
  openRemoteDesktopBinaryViewer,
  requestRemoteDesktop,
  subscribeRemoteDesktop,
} from './remote-desktop-client'
import './remote-desktop-viewer.css'

export interface RemoteDesktopViewerProps {
  hostId: string | null
  hostName?: string
}

type ViewerPhase = 'connecting' | 'p2p' | 'reconnecting-p2p' | 'live' | 'closed' | 'error'

interface CursorOverlayState {
  x: number
  y: number
  visible: boolean
  shape: RemoteDesktopCursorShape
}

interface DeferredVideoAck {
  seq: number
  recvAtUs: number
  bytes: number
}

/** Maximum decode-error keyframe request throttle interval (300 ms). */
const KEYFRAME_REQUEST_THROTTLE_MS = 300

/** Interval between E2E RTT `session.ping` probes over `rd/control`. */
const RTT_PING_INTERVAL_MS = 2_000

/** Automatic fail-closed P2P re-punch delays after a mid-session P2P drop. */
const P2P_AUTO_RECONNECT_DELAYS_MS = [1_500, 3_000, 6_000] as const

function supportsWebCodecs(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function'
}

function nowMonotonicUs(): number {
  return Math.round(performance.now() * 1000)
}

function mouseButtonOf(button: number): RemoteDesktopMouseButton {
  if (button === 2) return 'right'
  if (button === 1) return 'middle'
  return 'left'
}

function modifiersOf(event: {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}): RemoteDesktopModifier[] {
  const mods: RemoteDesktopModifier[] = []
  if (event.metaKey) mods.push('meta')
  if (event.ctrlKey) mods.push('ctrl')
  if (event.altKey) mods.push('alt')
  if (event.shiftKey) mods.push('shift')
  return mods
}

function normalizedCoords(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  return normalizeRemoteDesktopCoords(canvas.getBoundingClientRect(), clientX, clientY)
}

function measureStageContentSize(stage: HTMLElement): RemoteDesktopSize {
  const style = window.getComputedStyle(stage)
  const padX =
    (Number.parseFloat(style.paddingLeft) || 0) + (Number.parseFloat(style.paddingRight) || 0)
  const padY =
    (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
  return {
    width: Math.max(0, stage.clientWidth - padX),
    height: Math.max(0, stage.clientHeight - padY),
  }
}

function CursorGlyph({ shape }: { shape: RemoteDesktopCursorShape }) {
  if (shape === 'ibeam') {
    return (
      <svg width="14" height="20" viewBox="0 0 14 20" fill="none" aria-hidden>
        <path
          d="M4 2H10M4 18H10M7 2V18"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (shape === 'crosshair') {
    return (
      <svg width="18" height="18" viewBox="0 0 18 18" fill="none" aria-hidden>
        <path d="M9 2V16M2 9H16" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    )
  }
  if (shape === 'resizeHorizontal') {
    return (
      <svg width="20" height="14" viewBox="0 0 20 14" fill="none" aria-hidden>
        <path
          d="M2 7H18M5 4L2 7L5 10M15 4L18 7L15 10"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (shape === 'resizeVertical') {
    return (
      <svg width="14" height="20" viewBox="0 0 14 20" fill="none" aria-hidden>
        <path
          d="M7 2V18M4 5L7 2L10 5M4 15L7 18L10 15"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  return (
    <svg width="18" height="22" viewBox="0 0 18 22" fill="none" aria-hidden>
      <path
        d="M2 2L15.5 11.4L9.2 12.6L6.4 18.6L2 2Z"
        fill="var(--bg-surface)"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    </svg>
  )
}

type P2pReasonCopyKey =
  | 'viewer.p2p.symmetricNat'
  | 'viewer.p2p.udpBlocked'
  | 'viewer.p2p.timeout'
  | 'viewer.p2p.rateLimited'
  | 'viewer.p2p.unsupported'
  | 'viewer.p2p.iceFailed'

function p2pReasonCopyKey(reason: string | undefined): P2pReasonCopyKey {
  switch (reason) {
    case 'symmetric_nat':
      return 'viewer.p2p.symmetricNat'
    case 'udp_blocked':
      return 'viewer.p2p.udpBlocked'
    case 'timeout':
      return 'viewer.p2p.timeout'
    case 'rate_limited':
      return 'viewer.p2p.rateLimited'
    case 'unsupported':
      return 'viewer.p2p.unsupported'
    default:
      return 'viewer.p2p.iceFailed'
  }
}

export function RemoteDesktopViewer({ hostId, hostName }: RemoteDesktopViewerProps) {
  const { t } = useTranslation('remoteDesktop')
  const cornered = useCornered()
  const desktopHost = useHostsStore((s) =>
    hostId ? (s.status?.hosts?.find((h) => h.id === hostId) ?? null) : null,
  )
  const webHost = useWebHostStore((s) => (hostId === null ? s.host : null))

  const displayName = hostName || desktopHost?.name || webHost?.name || t('title')
  const fallbackRouteKind: RemoteDesktopRouteKind = useMemo(() => {
    if (hostId !== null) {
      if (desktopHost?.ssh) return 'ssh'
      if (desktopHost?.connection.state === 'online') {
        if ('peer' in desktopHost.connection) return 'p2p'
        if ('address' in desktopHost.connection) {
          return isLocalHost(desktopHost.connection.address.host) ? 'lan-direct' : 'direct'
        }
        return desktopHost.connection.own ? 'own-relay' : 'relay'
      }
      return 'relay'
    }
    if (webHost?.connection.state === 'online') {
      if ('peer' in webHost.connection) return 'p2p'
      if ('address' in webHost.connection) {
        return isLocalHost(webHost.connection.address.host) ? 'lan-direct' : 'direct'
      }
      return webHost.connection.own ? 'own-relay' : 'relay'
    }
    return 'local'
  }, [hostId, desktopHost, webHost])

  const webCodecsAvailable = useMemo(() => supportsWebCodecs(), [])

  const [phase, setPhase] = useState<ViewerPhase>('connecting')
  const [activeRouteKind, setActiveRouteKind] = useState<RemoteDesktopRouteKind | null>(null)
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [mode, setMode] = useState<RemoteDesktopMode>('control')
  const [quality, setQuality] = useState<RemoteDesktopQuality>('auto')
  const [codec, setCodec] = useState<RemoteDesktopCodec>(webCodecsAvailable ? 'h264' : 'jpeg')
  const [displays, setDisplays] = useState<RemoteDesktopDisplay[]>([])
  const [activeDisplayIndex, setActiveDisplayIndex] = useState<number>(0)
  const [activeController, setActiveController] = useState<RemoteDesktopControllerInfo | null>(null)
  const [agentOperator, setAgentOperator] = useState<{
    sessionId: string
    agentName: string
  } | null>(null)
  const [captureShortcuts, setCaptureShortcuts] = useState<boolean>(false)
  const [hasFirstFrame, setHasFirstFrame] = useState<boolean>(false)
  const [cursorIncluded, setCursorIncluded] = useState<boolean>(true)
  const [cursor, setCursor] = useState<CursorOverlayState>({
    x: 0.5,
    y: 0.5,
    visible: false,
    shape: 'arrow',
  })
  const [notice, setNotice] = useState<{ code: RemoteDesktopNoticeCode; message: string } | null>(
    null,
  )
  const [closedReason, setClosedReason] = useState<RemoteDesktopCloseReason | null>(null)
  const [viewerError, setViewerError] = useState<RemoteDesktopViewerError | null>(null)
  const [fps, setFps] = useState<number>(0)
  const [rttMs, setRttMs] = useState<number | null>(null)
  const [decodeMs, setDecodeMs] = useState<number | null>(null)
  const [bitrateKbps, setBitrateKbps] = useState<number>(0)
  const [resolution, setResolution] = useState<RemoteDesktopSize | null>(null)
  const [stageSize, setStageSize] = useState<RemoteDesktopSize | null>(null)
  const [idrPerMin, setIdrPerMin] = useState<number>(0)
  const [droppedFrames, setDroppedFrames] = useState<number>(0)
  const [hostStats, setHostStats] = useState<RemoteDesktopSessionStats | null>(null)
  const [hudOpen, setHudOpen] = useState<boolean>(false)
  const [reconnectState, setReconnectState] = useState<{ token: number; bypassBackoff: boolean }>({
    token: 0,
    bypassBackoff: false,
  })
  const [switching, setSwitching] = useState<boolean>(false)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null)
  const cursorElRef = useRef<HTMLSpanElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const imeRef = useRef<HTMLTextAreaElement | null>(null)
  const hudWrapRef = useRef<HTMLDivElement | null>(null)

  const binaryHandleRef = useRef<RemoteDesktopBinaryViewerHandle | null>(null)
  const viewerIdRef = useRef<string | null>(null)
  const modeRef = useRef<RemoteDesktopMode>('control')
  const decoderRef = useRef<VideoDecoder | null>(null)
  const decoderNeedsKeyRef = useRef<boolean>(true)
  const decodeStartByTsRef = useRef<Map<number, { seq: number; startedAt: number }>>(new Map())
  const deferredAcksRef = useRef<DeferredVideoAck[]>([])
  const frameTimestampsRef = useRef<number[]>([])
  const byteSamplesRef = useRef<{ at: number; bytes: number }[]>([])
  const idrTimestampsRef = useRef<number[]>([])
  const droppedFramesRef = useRef<number>(0)
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const pendingWheelRef = useRef<{ deltaX: number; deltaY: number; x: number; y: number } | null>(
    null,
  )
  const wheelRafRef = useRef<number | null>(null)
  const jpegBusyRef = useRef<boolean>(false)
  const composingRef = useRef<boolean>(false)
  const lastKeyframeReqAtRef = useRef<number>(0)
  const pingSeqRef = useRef<number>(1)
  const p2pRetryCountRef = useRef<number>(0)
  const p2pRetryTimerRef = useRef<number | null>(null)
  const cancelConnectRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    viewerIdRef.current = viewerId
  }, [viewerId])

  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  // Track the available inner content box of `.k-rd-stage` so `.k-rd-viewport` always scales
  // proportionally (both down and up) to fill the stage at any quality tier or window size.
  useLayoutEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const updateSize = (width: number, height: number): void => {
      const nextWidth = Number.isFinite(width) && width > 0 ? width : 0
      const nextHeight = Number.isFinite(height) && height > 0 ? height : 0
      setStageSize((prev) =>
        prev && prev.width === nextWidth && prev.height === nextHeight
          ? prev
          : { width: nextWidth, height: nextHeight },
      )
    }
    const syncFromDom = (): void => {
      const measured = measureStageContentSize(stage)
      updateSize(measured.width, measured.height)
    }
    syncFromDom()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver((entries) => {
        const entry = entries[0]
        if (!entry) return
        const box = entry.contentBoxSize?.[0]
        const width = box ? box.inlineSize : entry.contentRect.width
        const height = box ? box.blockSize : entry.contentRect.height
        updateSize(width, height)
      })
      observer.observe(stage)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', syncFromDom)
    return () => window.removeEventListener('resize', syncFromDom)
  }, [])

  // Close diagnostics popover on outside pointerdown or Escape.
  useEffect(() => {
    if (!hudOpen) return
    const onPointerDown = (event: globalThis.PointerEvent): void => {
      if (hudWrapRef.current && !hudWrapRef.current.contains(event.target as Node)) {
        setHudOpen(false)
      }
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') setHudOpen(false)
    }
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [hudOpen])

  const closeDecoder = useCallback(() => {
    const decoder = decoderRef.current
    decoderRef.current = null
    decoderNeedsKeyRef.current = true
    decodeStartByTsRef.current.clear()
    deferredAcksRef.current.length = 0
    if (decoder && decoder.state !== 'closed') {
      try {
        decoder.close()
      } catch {
        // Ignore already-closed decoder errors.
      }
    }
  }, [])

  const recordPacketStats = useCallback((bytes: number, isKey: boolean) => {
    const now = performance.now()
    const samples = byteSamplesRef.current
    samples.push({ at: now, bytes })
    const cutoff = now - 1000
    while (samples.length > 0 && samples[0]!.at < cutoff) samples.shift()
    let sumBytes = 0
    for (const s of samples) sumBytes += s.bytes
    setBitrateKbps(Math.round((sumBytes * 8) / 1000))

    if (isKey) {
      const idrs = idrTimestampsRef.current
      idrs.push(now)
      const idrCutoff = now - 60_000
      while (idrs.length > 0 && idrs[0]! < idrCutoff) idrs.shift()
      setIdrPerMin(idrs.length)
    }
  }, [])

  const recordFrameMetrics = useCallback(
    (nextDecodeMs?: number, width?: number, height?: number) => {
      const now = performance.now()
      const list = frameTimestampsRef.current
      list.push(now)
      const cutoff = now - 1000
      while (list.length > 0 && list[0]! < cutoff) list.shift()
      setFps(list.length)
      if (nextDecodeMs !== undefined && Number.isFinite(nextDecodeMs)) {
        setDecodeMs(Math.max(1, Math.round(nextDecodeMs)))
      }
      if (width && height) {
        setResolution((prev) =>
          prev && prev.width === width && prev.height === height ? prev : { width, height },
        )
      }
      // Prune rolling IDR counter even when no new keyframe arrived recently.
      const idrs = idrTimestampsRef.current
      const idrCutoff = now - 60_000
      let pruned = false
      while (idrs.length > 0 && idrs[0]! < idrCutoff) {
        idrs.shift()
        pruned = true
      }
      if (pruned) setIdrPerMin(idrs.length)
    },
    [],
  )

  const drawFrameToCanvas = useCallback(
    (source: VideoFrame | ImageBitmap, width: number, height: number) => {
      const canvas = canvasRef.current
      if (!canvas) return
      if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width
        canvas.height = height
        canvasCtxRef.current = null
      }
      let ctx = canvasCtxRef.current
      if (!ctx) {
        ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
        canvasCtxRef.current = ctx
      }
      if (!ctx) return
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    },
    [],
  )

  const sendAck = useCallback(
    (ack: { seq: number; recvAtUs?: number; bytes?: number; decodeMs?: number }) => {
      const binary = binaryHandleRef.current
      if (binary) {
        binary.send({
          type: 'video.ack',
          seq: ack.seq,
          ...(ack.recvAtUs !== undefined ? { recvAtUs: ack.recvAtUs } : {}),
          ...(ack.bytes !== undefined ? { bytes: ack.bytes } : {}),
          ...(ack.decodeMs !== undefined ? { decodeMs: Math.round(ack.decodeMs * 10) / 10 } : {}),
        })
        return
      }
      const id = viewerIdRef.current
      if (!id) return
      void requestRemoteDesktop(hostId, 'remoteDesktop.ack', {
        viewerId: id,
        seq: ack.seq,
        ...(ack.recvAtUs !== undefined ? { recvAtUs: ack.recvAtUs } : {}),
        ...(ack.bytes !== undefined ? { bytes: ack.bytes } : {}),
        ...(ack.decodeMs !== undefined ? { decodeMs: Math.round(ack.decodeMs * 10) / 10 } : {}),
      }).catch(() => {})
    },
    [hostId],
  )

  const flushDeferredAcks = useCallback(() => {
    const decoder = decoderRef.current
    if (decoder && decoder.decodeQueueSize > 2) return
    const queued = deferredAcksRef.current.splice(0)
    for (const ack of queued) sendAck(ack)
  }, [sendAck])

  const requestFreshKeyframe = useCallback(() => {
    const now = performance.now()
    if (now - lastKeyframeReqAtRef.current < KEYFRAME_REQUEST_THROTTLE_MS) return
    lastKeyframeReqAtRef.current = now

    const binary = binaryHandleRef.current
    if (binary) {
      binary.send({ type: 'video.requestKeyframe' })
      return
    }
    const id = viewerIdRef.current
    if (!id) return
    void requestRemoteDesktop(hostId, 'remoteDesktop.requestKeyframe', { viewerId: id }).catch(
      async () => {
        if (viewerIdRef.current !== id) return
        try {
          await requestRemoteDesktop(hostId, 'remoteDesktop.pause', { viewerId: id, paused: true })
          if (viewerIdRef.current !== id) return
          await requestRemoteDesktop(hostId, 'remoteDesktop.pause', {
            viewerId: id,
            paused: false,
          })
        } catch {
          // Ignore transient recovery failures; subsequent frames or watchdog will retry.
        }
      },
    )
  }, [hostId])

  const processVideoPacket = useCallback(
    (packet: RemoteDesktopVideoPacket) => {
      setCursorIncluded(packet.cursorIncluded)
      const bytes = packet.payload
      const packetBytes = bytes.byteLength + REMOTE_DESKTOP_VIDEO_HEADER_BYTES
      const recvAtUs = nowMonotonicUs()
      recordPacketStats(packetBytes, packet.kind === 'key')

      if (packet.kind === 'jpeg') {
        if (jpegBusyRef.current) {
          droppedFramesRef.current += 1
          setDroppedFrames(droppedFramesRef.current)
          sendAck({ seq: packet.seq, recvAtUs, bytes: packetBytes })
          return
        }
        // Immediate receive-ack on complete frame receipt.
        sendAck({ seq: packet.seq, recvAtUs, bytes: packetBytes })
        jpegBusyRef.current = true
        const startedAt = performance.now()
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        const blob = new Blob([copy], { type: 'image/jpeg' })
        void createImageBitmap(blob)
          .then((bitmap) => {
            const width = bitmap.width
            const height = bitmap.height
            drawFrameToCanvas(bitmap, width, height)
            bitmap.close()
            const elapsed = performance.now() - startedAt
            setHasFirstFrame(true)
            recordFrameMetrics(elapsed, width, height)
            sendAck({ seq: packet.seq, decodeMs: elapsed })
          })
          .catch(() => {})
          .finally(() => {
            jpegBusyRef.current = false
          })
        return
      }

      if (!supportsWebCodecs()) {
        sendAck({ seq: packet.seq, recvAtUs, bytes: packetBytes })
        return
      }

      if (packet.kind === 'config') {
        closeDecoder()
        const codecString = avcCodecFromConfig(bytes)
        const description = new Uint8Array(bytes.byteLength)
        description.set(bytes)
        try {
          const decoder = new VideoDecoder({
            output: (frame) => {
              const meta = decodeStartByTsRef.current.get(frame.timestamp)
              decodeStartByTsRef.current.delete(frame.timestamp)
              const elapsed = meta ? performance.now() - meta.startedAt : undefined
              // Drop stale decoded frames when the decoder queue already has newer frames waiting.
              if (decoderRef.current === decoder && decoder.decodeQueueSize > 1) {
                frame.close()
                droppedFramesRef.current += 1
                setDroppedFrames(droppedFramesRef.current)
                if (meta && elapsed !== undefined) sendAck({ seq: meta.seq, decodeMs: elapsed })
                flushDeferredAcks()
                return
              }
              const width = frame.displayWidth || frame.codedWidth
              const height = frame.displayHeight || frame.codedHeight
              drawFrameToCanvas(frame, width, height)
              frame.close()
              setHasFirstFrame(true)
              recordFrameMetrics(elapsed, width, height)
              if (meta && elapsed !== undefined) sendAck({ seq: meta.seq, decodeMs: elapsed })
              flushDeferredAcks()
            },
            error: () => {
              closeDecoder()
              requestFreshKeyframe()
            },
          })
          decoder.configure({
            codec: codecString,
            description,
            hardwareAcceleration: 'prefer-hardware',
            optimizeForLatency: true,
          })
          decoderRef.current = decoder
          decoderNeedsKeyRef.current = true
        } catch {
          closeDecoder()
          requestFreshKeyframe()
        }
        return
      }

      const decoder = decoderRef.current
      if (!decoder || decoder.state !== 'configured') {
        sendAck({ seq: packet.seq, recvAtUs, bytes: packetBytes })
        requestFreshKeyframe()
        return
      }
      if (decoderNeedsKeyRef.current && packet.kind !== 'key') {
        sendAck({ seq: packet.seq, recvAtUs, bytes: packetBytes })
        requestFreshKeyframe()
        return
      }

      // Immediate receive-ack upon complete frame receipt; defer ONLY when decodeQueueSize > 2.
      if (decoder.decodeQueueSize > 2) {
        deferredAcksRef.current.push({ seq: packet.seq, recvAtUs, bytes: packetBytes })
        if (deferredAcksRef.current.length > 32) {
          deferredAcksRef.current.shift()
        }
      } else {
        sendAck({ seq: packet.seq, recvAtUs, bytes: packetBytes })
      }

      try {
        const chunkData = new Uint8Array(bytes.byteLength)
        chunkData.set(bytes)
        const ts = packet.timestampUs || packet.seq * 16_667
        decodeStartByTsRef.current.set(ts, { seq: packet.seq, startedAt: performance.now() })
        if (decodeStartByTsRef.current.size > 24) {
          const oldestKey = decodeStartByTsRef.current.keys().next().value
          if (oldestKey !== undefined) decodeStartByTsRef.current.delete(oldestKey)
        }
        const chunk = new EncodedVideoChunk({
          type: packet.kind === 'key' ? 'key' : 'delta',
          timestamp: ts,
          data: chunkData,
        })
        decoder.decode(chunk)
        decoderNeedsKeyRef.current = false
      } catch {
        requestFreshKeyframe()
      }
    },
    [
      closeDecoder,
      drawFrameToCanvas,
      flushDeferredAcks,
      recordFrameMetrics,
      recordPacketStats,
      requestFreshKeyframe,
      sendAck,
    ],
  )

  const handleVideoFrameEvent = useCallback(
    (event: Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }>) => {
      if (event.viewerId !== viewerIdRef.current) return
      processVideoPacket({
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
    },
    [processVideoPacket],
  )

  // Connect & open viewer session on mount or reconnect.
  useEffect(() => {
    let disposed = false
    let openedId: string | null = null
    let rpcUnsub: (() => void) | null = null
    let binaryUnsub: (() => void) | null = null
    let pingTimer: number | null = null
    const openBuffer = new RemoteDesktopOpenEventBuffer()

    frameTimestampsRef.current = []
    byteSamplesRef.current = []
    idrTimestampsRef.current = []
    droppedFramesRef.current = 0
    lastKeyframeReqAtRef.current = 0

    if (p2pRetryTimerRef.current !== null) {
      window.clearTimeout(p2pRetryTimerRef.current)
      p2pRetryTimerRef.current = null
    }

    const clearPing = (): void => {
      if (pingTimer !== null) {
        window.clearInterval(pingTimer)
        pingTimer = null
      }
    }

    const cancelConnect = (): void => {
      disposed = true
      openBuffer.clear()
      clearPing()
      if (p2pRetryTimerRef.current !== null) {
        window.clearTimeout(p2pRetryTimerRef.current)
        p2pRetryTimerRef.current = null
      }
    }
    cancelConnectRef.current = cancelConnect

    const requestedCodec: RemoteDesktopCodec = webCodecsAvailable ? 'h264' : 'jpeg'

    const startLegacyRpcSession = (fallbackRoute?: RemoteDesktopRouteKind): void => {
      if (disposed) return
      binaryHandleRef.current = null
      if (fallbackRoute) setActiveRouteKind(fallbackRoute)

      const applyEvent = (event: RemoteDesktopEvent): void => {
        if (disposed) return
        switch (event.type) {
          case 'remoteDesktop.status':
            setActiveController(event.status.activeController)
            setAgentOperator(event.status.agentOperator)
            if (event.status.displays.length > 0) setDisplays(event.status.displays)
            break
          case 'remoteDesktop.frame':
            handleVideoFrameEvent(event)
            break
          case 'remoteDesktop.cursor':
            if (event.viewerId !== viewerIdRef.current) return
            setCursor((prev) => ({
              x: modeRef.current === 'control' ? prev.x : event.x,
              y: modeRef.current === 'control' ? prev.y : event.y,
              visible:
                modeRef.current === 'control' ? prev.visible || event.visible : event.visible,
              shape: event.shape,
            }))
            break
          case 'remoteDesktop.displays':
            if (event.viewerId !== viewerIdRef.current) return
            setDisplays(event.displays)
            setActiveDisplayIndex(event.activeDisplayIndex)
            break
          case 'remoteDesktop.modeChanged':
            if (event.viewerId !== viewerIdRef.current) return
            setMode(event.mode)
            setActiveController(event.activeController)
            break
          case 'remoteDesktop.notice':
            if (event.viewerId !== viewerIdRef.current) return
            setNotice({ code: event.code, message: event.message })
            break
          case 'remoteDesktop.stats':
            if (event.viewerId !== viewerIdRef.current) return
            setHostStats(event.stats)
            break
          case 'remoteDesktop.closed':
            if (event.viewerId !== viewerIdRef.current) return
            openedId = null
            viewerIdRef.current = null
            openBuffer.clear()
            setViewerId(null)
            setClosedReason(event.reason)
            setPhase('closed')
            closeDecoder()
            break
        }
      }

      rpcUnsub = subscribeRemoteDesktop(hostId, (event) => {
        if (disposed) return
        openBuffer.push(event, applyEvent)
      })

      void requestRemoteDesktop(hostId, 'remoteDesktop.open', {
        mode: 'control',
        quality: 'auto',
        codec: requestedCodec,
        localCursor: true,
      })
        .then((res) => {
          if (disposed) {
            openBuffer.clear()
            void requestRemoteDesktop(hostId, 'remoteDesktop.close', {
              viewerId: res.viewerId,
            }).catch(() => {})
            return
          }
          openedId = res.viewerId
          viewerIdRef.current = res.viewerId
          if (canvasRef.current && res.width > 0 && res.height > 0) {
            canvasRef.current.width = res.width
            canvasRef.current.height = res.height
            canvasCtxRef.current = null
          }
          setViewerId(res.viewerId)
          setMode(res.mode)
          setCodec(res.codec)
          setDisplays(res.displays)
          setActiveDisplayIndex(res.activeDisplayIndex)
          setActiveController(res.activeController)
          setResolution(
            res.width > 0 && res.height > 0 ? { width: res.width, height: res.height } : null,
          )
          setPhase('live')
          openBuffer.resolve(res.viewerId, applyEvent)
        })
        .catch((err) => {
          openBuffer.clear()
          if (disposed) return
          const msg = errorMessage(err)
          const rawData = (err as { data?: Record<string, unknown> } | null)?.data
          setViewerError({
            code: (err as { code?: string } | null)?.code ?? 'unavailable',
            message: msg,
            ...(rawData?.officialRelayRestricted === true ? { officialRelayRestricted: true } : {}),
            ...(typeof rawData?.p2pReason === 'string' ? { p2pReason: rawData.p2pReason } : {}),
          })
          setPhase('error')
        })
    }

    const applyBinaryControl = (msg: RemoteDesktopHostToViewerControl): void => {
      if (disposed) return
      switch (msg.type) {
        case 'session.ready':
          viewerIdRef.current = msg.viewerId
          setViewerId(msg.viewerId)
          if (msg.mode) setMode(msg.mode)
          setCodec(msg.codec)
          if (msg.displays.length > 0) setDisplays(msg.displays)
          setActiveDisplayIndex(msg.activeDisplayIndex)
          if (msg.activeController !== undefined) setActiveController(msg.activeController)
          if (msg.agentOperator !== undefined) setAgentOperator(msg.agentOperator)
          if (msg.width > 0 && msg.height > 0) {
            setResolution({ width: msg.width, height: msg.height })
            if (canvasRef.current) {
              canvasRef.current.width = msg.width
              canvasRef.current.height = msg.height
              canvasCtxRef.current = null
            }
          }
          break
        case 'displays.changed':
          setDisplays(msg.displays)
          setActiveDisplayIndex(msg.activeDisplayIndex)
          break
        case 'cursor.state':
          setCursor((prev) => ({
            x: modeRef.current === 'control' ? prev.x : msg.x,
            y: modeRef.current === 'control' ? prev.y : msg.y,
            visible: modeRef.current === 'control' ? prev.visible || msg.visible : msg.visible,
            shape: msg.shape,
          }))
          break
        case 'mode.changed':
          setMode(msg.mode)
          setActiveController(msg.activeController)
          break
        case 'notice':
          setNotice({ code: msg.code, message: msg.message })
          break
        case 'session.stats':
          setHostStats({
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
          })
          break
        case 'session.closed':
          clearPing()
          viewerIdRef.current = null
          setViewerId(null)
          setClosedReason(msg.reason)
          setPhase('closed')
          closeDecoder()
          break
        case 'session.pong': {
          const rtt = Math.max(1, Math.round(performance.now() - msg.sentAtMs))
          setRttMs(rtt)
          break
        }
      }
    }

    const binary = openRemoteDesktopBinaryViewer(hostId, {
      mode: 'control',
      quality: 'auto',
      codec: requestedCodec,
      localCursor: true,
      ...(reconnectState.bypassBackoff ? { bypassP2pBackoff: true } : {}),
    })

    if (binary) {
      binaryHandleRef.current = binary
      binaryUnsub = binary.onMessage((inbound) => {
        if (disposed) return
        switch (inbound.type) {
          case 'phase':
            if (inbound.routeKind) setActiveRouteKind(inbound.routeKind)
            if (inbound.phase === 'live') {
              p2pRetryCountRef.current = 0
              setPhase('live')
              clearPing()
              const sendPing = (): void => {
                binary.send({
                  type: 'session.ping',
                  id: pingSeqRef.current++,
                  sentAtMs: performance.now(),
                })
              }
              sendPing()
              pingTimer = window.setInterval(sendPing, RTT_PING_INTERVAL_MS)
            } else if (inbound.phase === 'p2p') {
              setPhase((prev) => (prev === 'reconnecting-p2p' ? 'reconnecting-p2p' : 'p2p'))
            } else {
              setPhase('connecting')
            }
            break
          case 'control':
            applyBinaryControl(inbound.message)
            break
          case 'video':
            processVideoPacket(inbound.packet)
            break
          case 'fallback-rpc':
            clearPing()
            binaryUnsub?.()
            binaryUnsub = null
            binary.close()
            binaryHandleRef.current = null
            startLegacyRpcSession(inbound.routeKind)
            break
          case 'error':
            clearPing()
            closeDecoder()
            binaryHandleRef.current = null
            setViewerError(inbound.error)
            setPhase('error')
            break
          case 'closed':
            clearPing()
            closeDecoder()
            binaryHandleRef.current = null
            viewerIdRef.current = null
            setViewerId(null)
            // Strict Fail-Closed: when a P2P Data Lane drops mid-session, NEVER fall back to
            // official relay — immediately show "Reconnecting P2P…" and auto re-punch with backoff.
            if (inbound.transportDropped && inbound.routeKind === 'p2p') {
              const attempt = p2pRetryCountRef.current
              if (attempt < P2P_AUTO_RECONNECT_DELAYS_MS.length) {
                p2pRetryCountRef.current = attempt + 1
                setHasFirstFrame(false)
                setFps(0)
                setRttMs(null)
                setDecodeMs(null)
                setBitrateKbps(0)
                setIdrPerMin(0)
                setDroppedFrames(0)
                setHostStats(null)
                setPhase('reconnecting-p2p')
                const delay = P2P_AUTO_RECONNECT_DELAYS_MS[attempt]!
                p2pRetryTimerRef.current = window.setTimeout(() => {
                  p2pRetryTimerRef.current = null
                  if (!disposed) {
                    setReconnectState((prev) => ({
                      token: prev.token + 1,
                      bypassBackoff: true,
                    }))
                  }
                }, delay)
                return
              }
              setViewerError({
                code: 'restricted',
                message: t('viewer.p2p.iceFailed'),
                officialRelayRestricted: true,
                p2pReason: 'ice_failed',
              })
              setPhase('error')
              return
            }
            setClosedReason(inbound.reason ?? 'host_disconnected')
            setPhase('closed')
            break
        }
      })
    } else {
      startLegacyRpcSession('local')
    }

    // Status probe stays allowed over official relay Control Lane so agentOperator & displays sync.
    void requestRemoteDesktop(hostId, 'remoteDesktop.status', {})
      .then((st) => {
        if (!disposed) {
          setAgentOperator(st.agentOperator)
        }
      })
      .catch(() => {})

    return () => {
      disposed = true
      openBuffer.clear()
      clearPing()
      if (p2pRetryTimerRef.current !== null) {
        window.clearTimeout(p2pRetryTimerRef.current)
        p2pRetryTimerRef.current = null
      }
      if (cancelConnectRef.current === cancelConnect) {
        cancelConnectRef.current = null
      }
      rpcUnsub?.()
      binaryUnsub?.()
      const activeBinary = binaryHandleRef.current
      binaryHandleRef.current = null
      activeBinary?.close()
      closeDecoder()
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current)
        moveRafRef.current = null
      }
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current)
        wheelRafRef.current = null
      }
      const toClose = openedId ?? (activeBinary ? null : viewerIdRef.current)
      viewerIdRef.current = null
      if (toClose) {
        void requestRemoteDesktop(hostId, 'remoteDesktop.close', { viewerId: toClose }).catch(
          () => {},
        )
      }
    }
  }, [
    hostId,
    reconnectState,
    webCodecsAvailable,
    handleVideoFrameEvent,
    processVideoPacket,
    closeDecoder,
    t,
  ])

  // Watchdog: if live without a rendered first frame, ask the host for a fresh config + keyframe.
  useEffect(() => {
    if (phase !== 'live' || hasFirstFrame) return
    const firstTimer = window.setTimeout(() => {
      if (!document.hidden) requestFreshKeyframe()
    }, 1500)
    const retryTimer = window.setTimeout(() => {
      if (!document.hidden) requestFreshKeyframe()
    }, 4000)
    return () => {
      window.clearTimeout(firstTimer)
      window.clearTimeout(retryTimer)
    }
  }, [phase, hasFirstFrame, requestFreshKeyframe])

  // Pause capture when browser tab/window is hidden, resume with fresh keyframe when visible.
  useEffect(() => {
    const onVisibility = (): void => {
      const binary = binaryHandleRef.current
      if (binary) {
        binary.send({ type: 'video.pause', paused: document.hidden })
        return
      }
      const id = viewerIdRef.current
      if (!id) return
      void requestRemoteDesktop(hostId, 'remoteDesktop.pause', {
        viewerId: id,
        paused: document.hidden,
      }).catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [hostId])

  const sendInput = useCallback(
    (event: RemoteDesktopInputEvent) => {
      if (modeRef.current !== 'control') return
      const binary = binaryHandleRef.current
      if (binary) {
        // Fire-and-forget over `rd/control` with zero RPC round-trip wait.
        binary.send({ type: 'input', event })
        return
      }
      const id = viewerIdRef.current
      if (!id) return
      void requestRemoteDesktop(hostId, 'remoteDesktop.input', {
        viewerId: id,
        event,
      }).catch(() => {})
    },
    [hostId],
  )

  const flushPendingPointerMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current)
      moveRafRef.current = null
    }
    const pt = pendingMoveRef.current
    pendingMoveRef.current = null
    if (pt) sendInput({ kind: 'mouseMove', x: pt.x, y: pt.y })
  }, [sendInput])

  const focusInputSink = useCallback(() => {
    imeRef.current?.focus({ preventScroll: true })
  }, [])

  const updateLocalCursorPos = useCallback((x: number, y: number) => {
    const el = cursorElRef.current
    if (el) {
      el.style.left = `${x * 100}%`
      el.style.top = `${y * 100}%`
    }
  }, [])

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      // Use `getCoalescedEvents()` when available and take the freshest high-frequency pointer sample.
      const native = event.nativeEvent as globalThis.PointerEvent & {
        getCoalescedEvents?: () => globalThis.PointerEvent[]
      }
      const coalesced =
        typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : null
      const latest = coalesced && coalesced.length > 0 ? coalesced[coalesced.length - 1]! : event
      const coords = normalizedCoords(canvas, latest.clientX, latest.clientY)
      if (!cursorIncluded) {
        updateLocalCursorPos(coords.x, coords.y)
        setCursor((prev) =>
          prev.visible ? prev : { ...prev, x: coords.x, y: coords.y, visible: true },
        )
      }
      pendingMoveRef.current = coords
      if (moveRafRef.current === null) {
        moveRafRef.current = requestAnimationFrame(() => {
          moveRafRef.current = null
          const pt = pendingMoveRef.current
          pendingMoveRef.current = null
          if (pt) sendInput({ kind: 'mouseMove', x: pt.x, y: pt.y })
        })
      }
    },
    [cursorIncluded, sendInput, updateLocalCursorPos],
  )

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas) return
      focusInputSink()
      if (modeRef.current !== 'control') return
      event.preventDefault()
      flushPendingPointerMove()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      if (!cursorIncluded) updateLocalCursorPos(coords.x, coords.y)
      // Mouse button down/up events are NEVER dropped or coalesced.
      sendInput({
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'down',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [cursorIncluded, flushPendingPointerMove, focusInputSink, sendInput, updateLocalCursorPos],
  )

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      flushPendingPointerMove()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      if (!cursorIncluded) updateLocalCursorPos(coords.x, coords.y)
      sendInput({
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'up',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [cursorIncluded, flushPendingPointerMove, sendInput, updateLocalCursorPos],
  )

  const handleDoubleClick = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      flushPendingPointerMove()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      sendInput({
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'doubleClick',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [flushPendingPointerMove, sendInput],
  )

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      // Accumulate wheel deltas per rAF so scroll precision is preserved without flooding control.
      const prev = pendingWheelRef.current
      pendingWheelRef.current = prev
        ? {
            deltaX: prev.deltaX + event.deltaX,
            deltaY: prev.deltaY + event.deltaY,
            x: coords.x,
            y: coords.y,
          }
        : {
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            x: coords.x,
            y: coords.y,
          }
      if (wheelRafRef.current === null) {
        wheelRafRef.current = requestAnimationFrame(() => {
          wheelRafRef.current = null
          const accumulated = pendingWheelRef.current
          pendingWheelRef.current = null
          if (accumulated && (accumulated.deltaX !== 0 || accumulated.deltaY !== 0)) {
            sendInput({
              kind: 'wheel',
              deltaX: accumulated.deltaX,
              deltaY: accumulated.deltaY,
              x: accumulated.x,
              y: accumulated.y,
            })
          }
        })
      }
    },
    [sendInput],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const plan = planRemoteDesktopKeyEvent(
        'down',
        {
          code: event.code,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          isComposing: event.nativeEvent.isComposing,
          keyCode: event.keyCode,
        },
        { mode: modeRef.current, captureShortcuts },
      )
      if (plan.intercept) {
        event.preventDefault()
        event.stopPropagation()
      }
      // Key down/up events are NEVER dropped or coalesced.
      if (plan.event) {
        sendInput(plan.event)
      }
    },
    [captureShortcuts, sendInput],
  )

  const handleKeyUp = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const plan = planRemoteDesktopKeyEvent(
        'up',
        {
          code: event.code,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          isComposing: event.nativeEvent.isComposing,
          keyCode: event.keyCode,
        },
        { mode: modeRef.current },
      )
      if (plan.event) {
        sendInput(plan.event)
      }
    },
    [sendInput],
  )

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true
  }, [])

  const handleCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = false
      const text = event.data
      if (imeRef.current) imeRef.current.value = ''
      if (text && modeRef.current === 'control') {
        sendInput({ kind: 'text', text })
      }
    },
    [sendInput],
  )

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (modeRef.current !== 'control') return
      const text = event.clipboardData.getData('text/plain')
      if (!text) return
      event.preventDefault()
      sendInput({ kind: 'text', text })
    },
    [sendInput],
  )

  const handleDisconnect = useCallback(async () => {
    cancelConnectRef.current?.()
    const binary = binaryHandleRef.current
    binaryHandleRef.current = null
    const id = viewerIdRef.current
    viewerIdRef.current = null
    setViewerId(null)
    setPhase('closed')
    setClosedReason('host_disconnected')
    closeDecoder()
    if (binary) {
      binary.close()
      return
    }
    if (id) {
      await requestRemoteDesktop(hostId, 'remoteDesktop.close', { viewerId: id }).catch(() => {})
    }
  }, [hostId, closeDecoder])

  const handleBack = useCallback(() => {
    void handleDisconnect().finally(() => {
      closeRemoteDesktop(hostId, canShow)
    })
  }, [handleDisconnect, hostId])

  const handleTakeOver = useCallback(async () => {
    const binary = binaryHandleRef.current
    if (binary) {
      binary.send({ type: 'session.takeOver' })
      return
    }
    const id = viewerIdRef.current
    if (!id) return
    setSwitching(true)
    try {
      const res = await requestRemoteDesktop(hostId, 'remoteDesktop.takeOver', { viewerId: id })
      setMode(res.mode)
      setActiveController(res.activeController)
    } finally {
      setSwitching(false)
    }
  }, [hostId])

  const handleToggleReadOnly = useCallback(async () => {
    const binary = binaryHandleRef.current
    const id = viewerIdRef.current
    if (binary) {
      if (mode === 'control') {
        binary.send({ type: 'session.setMode', mode: 'view' })
      } else if (activeController && activeController.viewerId !== id) {
        binary.send({ type: 'session.takeOver' })
      } else {
        binary.send({ type: 'session.setMode', mode: 'control' })
      }
      return
    }
    if (!id) return
    setSwitching(true)
    try {
      if (mode === 'control') {
        const res = await requestRemoteDesktop(hostId, 'remoteDesktop.setMode', {
          viewerId: id,
          mode: 'view',
        })
        setMode(res.mode)
        setActiveController(res.activeController)
      } else if (activeController && activeController.viewerId !== id) {
        const res = await requestRemoteDesktop(hostId, 'remoteDesktop.takeOver', { viewerId: id })
        setMode(res.mode)
        setActiveController(res.activeController)
      } else {
        const res = await requestRemoteDesktop(hostId, 'remoteDesktop.setMode', {
          viewerId: id,
          mode: 'control',
        })
        setMode(res.mode)
        setActiveController(res.activeController)
      }
    } finally {
      setSwitching(false)
    }
  }, [hostId, mode, activeController])

  const handleSelectDisplay = useCallback(
    async (index: number) => {
      setActiveDisplayIndex(index)
      const binary = binaryHandleRef.current
      if (binary) {
        binary.send({ type: 'session.selectDisplay', displayIndex: index })
        return
      }
      const id = viewerIdRef.current
      if (!id) return
      try {
        const res = await requestRemoteDesktop(hostId, 'remoteDesktop.selectDisplay', {
          viewerId: id,
          displayIndex: index,
        })
        setActiveDisplayIndex(res.activeDisplayIndex)
      } catch {
        // Ignore transient display change failures.
      }
    },
    [hostId],
  )

  const handleChangeQuality = useCallback(
    async (next: RemoteDesktopQuality) => {
      setQuality(next)
      const binary = binaryHandleRef.current
      if (binary) {
        binary.send({ type: 'session.setQuality', quality: next })
        return
      }
      const id = viewerIdRef.current
      if (!id) return
      try {
        await requestRemoteDesktop(hostId, 'remoteDesktop.setQuality', {
          viewerId: id,
          quality: next,
        })
      } catch {
        // Ignore transient quality failures.
      }
    },
    [hostId],
  )

  const otherController =
    phase === 'live' &&
    mode === 'view' &&
    activeController &&
    activeController.viewerId !== viewerId
      ? activeController
      : null

  const effectiveRouteKind = activeRouteKind ?? fallbackRouteKind
  const routeLabel = t(`viewer.route.${effectiveRouteKind}`)
  const effectiveRttMs =
    rttMs ?? (hostStats && hostStats.rttMs > 0 ? Math.max(1, Math.round(hostStats.rttMs)) : null)
  const effectiveDecodeMs =
    decodeMs ??
    (hostStats && hostStats.decodeMs > 0 ? Math.max(1, Math.round(hostStats.decodeMs)) : null)
  const effectiveFps = fps > 0 ? fps : hostStats ? Math.round(hostStats.fps) : 0
  const headlineLatency = effectiveRttMs ?? effectiveDecodeMs
  const statsLabel =
    headlineLatency !== null
      ? t('viewer.statsLatency', {
          route: routeLabel,
          latency: headlineLatency,
          fps: effectiveFps,
        })
      : t('viewer.stats', { route: routeLabel, fps: effectiveFps })

  const formatRateKbps = (kbps: number): string =>
    kbps >= 1000
      ? t('viewer.hud.mbpsValue', { value: (kbps / 1000).toFixed(1) })
      : kbps > 0
        ? t('viewer.hud.kbpsValue', { value: Math.round(kbps) })
        : t('viewer.hud.na')

  const effectiveBitrateKbps =
    bitrateKbps > 0 ? bitrateKbps : hostStats ? Math.round(hostStats.bitrateBps / 1000) : 0
  const bitrateLabel = formatRateKbps(effectiveBitrateKbps)
  const bweLabel = hostStats
    ? formatRateKbps(Math.round(hostStats.estimatedBandwidthBps / 1000))
    : t('viewer.hud.na')
  const encodeLabel = hostStats
    ? `${t('viewer.hud.msValue', { value: (Math.round(hostStats.timing.encodeMs * 10) / 10).toFixed(1) })} · ${t(hostStats.hardware ? 'viewer.hud.hw' : 'viewer.hud.sw')}`
    : t('viewer.hud.na')
  const hostStatsWidth = hostStats?.width ?? 0
  const hostStatsHeight = hostStats?.height ?? 0
  const effectiveResolution = useMemo<RemoteDesktopSize | null>(
    () =>
      resolution ??
      (hostStatsWidth > 0 && hostStatsHeight > 0
        ? { width: hostStatsWidth, height: hostStatsHeight }
        : null),
    [resolution, hostStatsWidth, hostStatsHeight],
  )
  const viewportSize = useMemo(
    () => fitRemoteDesktopViewport(stageSize, effectiveResolution),
    [stageSize, effectiveResolution],
  )
  const viewportStyle = useMemo(
    () =>
      viewportSize
        ? { width: `${viewportSize.width}px`, height: `${viewportSize.height}px` }
        : undefined,
    [viewportSize],
  )
  const effectiveIdrPerMin = Math.max(idrPerMin, hostStats?.keyframesLastMinute ?? 0)
  const effectiveDroppedFrames = droppedFrames + (hostStats?.droppedFrames ?? 0)

  const showLocalCursor = phase === 'live' && hasFirstFrame && !cursorIncluded && cursor.visible
  const isRestrictedError =
    viewerError?.officialRelayRestricted === true || viewerError?.code === 'restricted'

  const connectingMessage =
    phase === 'reconnecting-p2p'
      ? t('viewer.reconnectingP2p')
      : phase === 'p2p'
        ? t('viewer.connectingP2p', { host: displayName })
        : phase === 'connecting'
          ? t('viewer.connecting', { host: displayName })
          : t('viewer.waitingFrame')

  return (
    <div className="k-rd-page">
      <header className="k-rd-header app-region-drag" data-cornered={cornered || undefined}>
        {cornered && <CornerControlsSpace />}
        <div className="k-rd-header__left app-region-no-drag">
          <button
            type="button"
            className="k-rd-back"
            aria-label={t('viewer.back')}
            title={t('viewer.back')}
            onClick={handleBack}
          >
            <Icon icon={ArrowLeft01Icon} size={15} />
          </button>
          <span className="k-rd-host-name">{displayName}</span>
          <div ref={hudWrapRef} className="k-rd-stats-wrap">
            <button
              type="button"
              className="k-rd-stats"
              aria-expanded={hudOpen}
              aria-haspopup="dialog"
              title={t('viewer.hud.buttonTitle')}
              onClick={() => setHudOpen((open) => !open)}
            >
              <span
                className="k-rd-stats__dot"
                data-live={phase === 'live'}
                data-reconnecting={phase === 'p2p' || phase === 'reconnecting-p2p'}
                aria-hidden
              />
              <span>{statsLabel}</span>
            </button>
            {hudOpen && (
              <div className="k-rd-hud-popover" role="dialog" aria-label={t('viewer.hud.title')}>
                <p className="k-rd-hud-popover__title">{t('viewer.hud.title')}</p>
                <dl className="k-rd-hud-grid">
                  <dt>{t('viewer.hud.transport')}</dt>
                  <dd>{routeLabel}</dd>
                  <dt>{t('viewer.hud.rtt')}</dt>
                  <dd>
                    {effectiveRttMs !== null
                      ? t('viewer.hud.msValue', { value: effectiveRttMs })
                      : t('viewer.hud.na')}
                  </dd>
                  <dt>{t('viewer.hud.decode')}</dt>
                  <dd>
                    {effectiveDecodeMs !== null
                      ? t('viewer.hud.msValue', { value: effectiveDecodeMs })
                      : t('viewer.hud.na')}
                  </dd>
                  {hostStats && (
                    <>
                      <dt>{t('viewer.hud.encode')}</dt>
                      <dd>{encodeLabel}</dd>
                    </>
                  )}
                  <dt>{t('viewer.hud.fps')}</dt>
                  <dd>{t('viewer.hud.fpsValue', { value: effectiveFps })}</dd>
                  <dt>{t('viewer.hud.bitrate')}</dt>
                  <dd>{bitrateLabel}</dd>
                  {hostStats && (
                    <>
                      <dt>{t('viewer.hud.bwe')}</dt>
                      <dd>{bweLabel}</dd>
                    </>
                  )}
                  <dt>{t('viewer.hud.resolution')}</dt>
                  <dd>
                    {effectiveResolution
                      ? `${effectiveResolution.width} × ${effectiveResolution.height}`
                      : t('viewer.hud.na')}
                  </dd>
                  <dt>{t('viewer.hud.idrRate')}</dt>
                  <dd>{effectiveIdrPerMin}</dd>
                  <dt>{t('viewer.hud.dropped')}</dt>
                  <dd>{effectiveDroppedFrames}</dd>
                </dl>
              </div>
            )}
          </div>
        </div>

        <div className="k-rd-header__right app-region-no-drag">
          {displays.length > 1 && (
            <Segmented<string>
              size="sm"
              label={t('viewer.display')}
              value={String(activeDisplayIndex)}
              disabled={phase !== 'live'}
              options={displays.map((d) => ({
                value: String(d.index),
                label: t('viewer.displayIndex', { index: d.index + 1 }),
              }))}
              onChange={(val) => void handleSelectDisplay(Number(val))}
            />
          )}

          <Segmented<RemoteDesktopQuality>
            size="sm"
            label={t('viewer.quality.label')}
            value={quality}
            disabled={phase !== 'live'}
            options={[
              { value: 'smooth', label: t('viewer.quality.smooth') },
              { value: 'auto', label: t('viewer.quality.auto') },
              { value: 'crisp', label: t('viewer.quality.crisp') },
              { value: 'native', label: t('viewer.quality.native') },
            ]}
            onChange={(next) => void handleChangeQuality(next)}
          />

          <button
            type="button"
            className="k-rd-toggle-btn"
            data-active={captureShortcuts}
            disabled={phase !== 'live' || mode !== 'control'}
            title={t('viewer.captureShortcutsHint')}
            onClick={() => setCaptureShortcuts((v) => !v)}
          >
            <Icon icon={KeyboardIcon} size={13} />
            <span>{t('viewer.captureShortcuts')}</span>
          </button>

          <button
            type="button"
            className="k-rd-toggle-btn"
            data-active={mode === 'view'}
            disabled={phase !== 'live' || switching}
            onClick={() => void handleToggleReadOnly()}
          >
            <Icon icon={EyeIcon} size={13} />
            <span>{t('viewer.readOnly')}</span>
          </button>

          <button
            type="button"
            className="k-rd-disconnect"
            disabled={phase === 'closed'}
            onClick={() => void handleDisconnect()}
          >
            <Icon icon={StopCircleIcon} size={13} />
            <span>{t('viewer.disconnect')}</span>
          </button>
        </div>
      </header>

      <div className="k-rd-banners">
        {otherController && (
          <div className="k-rd-banner" role="status">
            <span className="k-rd-banner__lead">
              <Icon icon={InformationCircleIcon} size={15} />
              <span>{t('viewer.takeOverBanner', { device: otherController.deviceName })}</span>
            </span>
            <Button
              size="sm"
              variant="primary"
              disabled={switching}
              onClick={() => void handleTakeOver()}
            >
              {t('viewer.takeOverAction')}
            </Button>
          </div>
        )}

        {phase === 'live' && agentOperator && (
          <div className="k-rd-banner" data-tone="warning" role="status">
            <span className="k-rd-banner__lead">
              <Icon icon={Alert02Icon} size={15} />
              <span>{t('viewer.agentBanner', { agent: agentOperator.agentName })}</span>
            </span>
          </div>
        )}

        {phase === 'live' && (!webCodecsAvailable || codec === 'jpeg') && (
          <div className="k-rd-banner" data-tone="warning" role="status">
            <span className="k-rd-banner__lead">
              <Icon icon={Alert02Icon} size={15} />
              <span>{t('viewer.jpegFallbackBanner')}</span>
            </span>
          </div>
        )}

        {phase === 'live' && notice?.code === 'uipi_blocked' && (
          <div className="k-rd-banner" data-tone="warning" role="status">
            <span className="k-rd-banner__lead">
              <Icon icon={Alert02Icon} size={15} />
              <span>{t('viewer.uipiBanner')}</span>
            </span>
          </div>
        )}

        {phase === 'live' && notice?.code === 'permission_lost' && (
          <div className="k-rd-banner" data-tone="danger" role="alert">
            <span className="k-rd-banner__lead">
              <Icon icon={Alert02Icon} size={15} />
              <span>{t('viewer.permissionLostBanner')}</span>
            </span>
          </div>
        )}
      </div>

      <div
        ref={stageRef}
        className="k-rd-stage"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
      >
        <textarea
          ref={imeRef}
          className="k-rd-ime-sink"
          aria-hidden
          tabIndex={-1}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          onChange={(e) => {
            // Non-IME text input is already sent via `KeyboardEvent.code`; clear buffer.
            if (!composingRef.current) e.target.value = ''
          }}
        />

        <div className="k-rd-viewport" style={viewportStyle}>
          <canvas
            ref={canvasRef}
            className="k-rd-canvas"
            aria-label={t('viewer.canvasLabel', { host: displayName })}
            data-readonly={mode === 'view'}
            data-hide-cursor={showLocalCursor && mode === 'control'}
            onPointerMove={handlePointerMove}
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            onWheel={handleWheel}
            onContextMenu={(e) => e.preventDefault()}
          />
          {showLocalCursor && (
            <span
              ref={cursorElRef}
              className="k-rd-cursor"
              style={{
                left: `${cursor.x * 100}%`,
                top: `${cursor.y * 100}%`,
              }}
            >
              <CursorGlyph shape={cursor.shape} />
            </span>
          )}
        </div>

        {(phase === 'connecting' ||
          phase === 'p2p' ||
          phase === 'reconnecting-p2p' ||
          (phase === 'live' && !hasFirstFrame)) && (
          <div className="k-rd-overlay" role="status" aria-live="polite">
            <div className="k-rd-empty">
              <LoadingDots decorative className="size-4 text-(--accent)" />
              <p>{connectingMessage}</p>
            </div>
          </div>
        )}

        {(phase === 'closed' || phase === 'error') && (
          <div className="k-rd-overlay" role="status">
            <div className="k-rd-empty">
              <span className="k-rd-empty__icon" aria-hidden>
                <Icon icon={phase === 'error' ? Alert02Icon : ComputerIcon} size={18} />
              </span>
              <h2>
                {phase === 'error'
                  ? isRestrictedError
                    ? t('viewer.p2p.restrictedTitle')
                    : t('viewer.errorTitle')
                  : t('viewer.disconnected')}
              </h2>
              <p>
                {phase === 'error'
                  ? isRestrictedError
                    ? viewerError?.p2pReason
                      ? t(p2pReasonCopyKey(viewerError.p2pReason))
                      : t('viewer.p2p.restrictedSummary')
                    : viewerError?.message
                  : closedReason
                    ? t(`viewer.closed.${closedReason}`)
                    : t('viewer.disconnected')}
              </p>
              {phase === 'error' && isRestrictedError && (
                <div className="k-rd-guidance">
                  <p className="k-rd-guidance__title">{t('viewer.p2p.guidanceTitle')}</p>
                  <ul>
                    <li>{t('viewer.p2p.guidanceLan')}</li>
                    <li>{t('viewer.p2p.guidanceIpv6')}</li>
                    <li>{t('viewer.p2p.guidanceOwnRelay')}</li>
                  </ul>
                </div>
              )}
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  p2pRetryCountRef.current = 0
                  setPhase('connecting')
                  setViewerError(null)
                  setClosedReason(null)
                  setNotice(null)
                  setHasFirstFrame(false)
                  setFps(0)
                  setRttMs(null)
                  setDecodeMs(null)
                  setBitrateKbps(0)
                  setIdrPerMin(0)
                  setDroppedFrames(0)
                  setResolution(null)
                  setHostStats(null)
                  setReconnectState((prev) => ({
                    token: prev.token + 1,
                    bypassBackoff: true,
                  }))
                }}
              >
                {t('viewer.reconnect')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

export default RemoteDesktopViewer
