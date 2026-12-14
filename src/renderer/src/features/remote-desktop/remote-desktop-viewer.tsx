// Built-in Desktop & Web Remote Desktop Viewer:
// - 40px minimalist header (Back, host name, live route/latency/fps chip, multi-display switcher,
//   4-tier quality Segmented, Capture shortcuts toggle, Read-only toggle, Disconnect danger button)
// - Hardware-accelerated WebCodecs H.264 decoding (`avcC` config + AVCC key/delta chunks) with
//   immediate `remoteDesktop.ack` flow control, plus automatic plain-HTTP JPEG fallback
// - Normalized [0..1] pointer/wheel, `KeyboardEvent.code` capture, paste/IME text forwarding,
//   and zero-lag local cursor rendering when `cursorIncluded === false`.

import {
  useCallback,
  useEffect,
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
  RemoteDesktopOpenEventBuffer,
  type RemoteDesktopCloseReason,
  type RemoteDesktopCodec,
  type RemoteDesktopControllerInfo,
  type RemoteDesktopCursorShape,
  type RemoteDesktopDisplay,
  type RemoteDesktopEvent,
  type RemoteDesktopInputEvent,
  type RemoteDesktopMode,
  type RemoteDesktopModifier,
  type RemoteDesktopMouseButton,
  type RemoteDesktopNoticeCode,
  type RemoteDesktopQuality,
} from '@shared/remote-desktop'
import { canShow } from '@renderer/app/history'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { LoadingDots, Segmented } from '@renderer/features/settings/controls'
import { useCornered } from '@renderer/features/shell/corner'
import { CornerControlsSpace } from '@renderer/features/shell/top-bar'
import { errorMessage } from '@renderer/lib/host'
import { useHostsStore } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import { goBack } from '@renderer/stores/view'
import { requestRemoteDesktop, subscribeRemoteDesktop } from './remote-desktop-client'
import './remote-desktop-viewer.css'

export interface RemoteDesktopViewerProps {
  hostId: string | null
  hostName?: string
}

type ViewerPhase = 'connecting' | 'live' | 'closed' | 'error'

interface CursorOverlayState {
  x: number
  y: number
  visible: boolean
  shape: RemoteDesktopCursorShape
}

const CAPTURE_BYPASS_CODES = new Set([
  'Tab',
  'Escape',
  'F1',
  'F2',
  'F3',
  'F4',
  'F5',
  'F6',
  'F7',
  'F8',
  'F9',
  'F10',
  'F11',
  'F12',
  'Space',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

function supportsWebCodecs(): boolean {
  return typeof VideoDecoder === 'function' && typeof EncodedVideoChunk === 'function'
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

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function normalizedCoords(
  canvas: HTMLCanvasElement,
  clientX: number,
  clientY: number,
): { x: number; y: number } {
  const rect = canvas.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 }
  return {
    x: clamp01((clientX - rect.left) / rect.width),
    y: clamp01((clientY - rect.top) / rect.height),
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

export function RemoteDesktopViewer({ hostId, hostName }: RemoteDesktopViewerProps) {
  const { t } = useTranslation('remoteDesktop')
  const cornered = useCornered()
  const desktopHost = useHostsStore((s) =>
    hostId ? (s.status?.hosts?.find((h) => h.id === hostId) ?? null) : null,
  )
  const webHost = useWebHostStore((s) => (hostId === null ? s.host : null))

  const displayName = hostName || desktopHost?.name || webHost?.name || t('title')
  const routeKind: 'direct' | 'relay' | 'local' = useMemo(() => {
    if (hostId !== null) {
      if (desktopHost?.connection.state === 'online') {
        return 'address' in desktopHost.connection ? 'direct' : 'relay'
      }
      return 'relay'
    }
    if (webHost?.connection.state === 'online') {
      return 'address' in webHost.connection ? 'direct' : 'relay'
    }
    return 'local'
  }, [hostId, desktopHost, webHost])

  const webCodecsAvailable = useMemo(() => supportsWebCodecs(), [])

  const [phase, setPhase] = useState<ViewerPhase>('connecting')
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
  const [errorText, setErrorText] = useState<string | null>(null)
  const [fps, setFps] = useState<number>(0)
  const [latencyMs, setLatencyMs] = useState<number | null>(null)
  const [reconnectToken, setReconnectToken] = useState<number>(0)
  const [switching, setSwitching] = useState<boolean>(false)

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const imeRef = useRef<HTMLTextAreaElement | null>(null)

  const viewerIdRef = useRef<string | null>(null)
  const modeRef = useRef<RemoteDesktopMode>('control')
  const decoderRef = useRef<VideoDecoder | null>(null)
  const decoderNeedsKeyRef = useRef<boolean>(true)
  const decodeStartByTsRef = useRef<Map<number, { seq: number; startedAt: number }>>(new Map())
  const frameTimestampsRef = useRef<number[]>([])
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const jpegBusyRef = useRef<boolean>(false)
  const composingRef = useRef<boolean>(false)
  const lastKeyframeReqAtRef = useRef<number>(0)
  const cancelConnectRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    viewerIdRef.current = viewerId
  }, [viewerId])

  useEffect(() => {
    modeRef.current = mode
  }, [mode])

  const closeDecoder = useCallback(() => {
    const decoder = decoderRef.current
    decoderRef.current = null
    decoderNeedsKeyRef.current = true
    decodeStartByTsRef.current.clear()
    if (decoder && decoder.state !== 'closed') {
      try {
        decoder.close()
      } catch {
        // Ignore already-closed decoder errors.
      }
    }
  }, [])

  const recordFrameMetrics = useCallback((decodeMs?: number) => {
    const now = performance.now()
    const list = frameTimestampsRef.current
    list.push(now)
    const cutoff = now - 1000
    while (list.length > 0 && list[0]! < cutoff) list.shift()
    setFps(list.length)
    if (decodeMs !== undefined && Number.isFinite(decodeMs)) {
      setLatencyMs(Math.max(1, Math.round(decodeMs)))
    }
  }, [])

  const drawFrameToCanvas = useCallback(
    (source: VideoFrame | ImageBitmap, width: number, height: number) => {
      const canvas = canvasRef.current
      if (!canvas) return
      if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width
        canvas.height = height
      }
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) return
      ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
    },
    [],
  )

  const sendAck = useCallback(
    (seq: number, decodeMs?: number) => {
      const id = viewerIdRef.current
      if (!id) return
      void requestRemoteDesktop(hostId, 'remoteDesktop.ack', {
        viewerId: id,
        seq,
        ...(decodeMs !== undefined ? { decodeMs: Math.round(decodeMs * 10) / 10 } : {}),
      }).catch(() => {})
    },
    [hostId],
  )

  const requestFreshKeyframe = useCallback(() => {
    const id = viewerIdRef.current
    if (!id) return
    const now = performance.now()
    if (now - lastKeyframeReqAtRef.current < 1200) return
    lastKeyframeReqAtRef.current = now
    void requestRemoteDesktop(hostId, 'remoteDesktop.requestKeyframe', { viewerId: id }).catch(
      async () => {
        // Older hosts without `remoteDesktop.requestKeyframe` re-emit config + keyframe on resume.
        if (viewerIdRef.current !== id) return
        try {
          await requestRemoteDesktop(hostId, 'remoteDesktop.pause', { viewerId: id, paused: true })
          if (viewerIdRef.current !== id) return
          await requestRemoteDesktop(hostId, 'remoteDesktop.pause', {
            viewerId: id,
            paused: false,
          })
        } catch {
          // Ignore transient recovery failures; the watchdog or subsequent frames will retry.
        }
      },
    )
  }, [hostId])

  const handleVideoFrame = useCallback(
    (event: Extract<RemoteDesktopEvent, { type: 'remoteDesktop.frame' }>) => {
      if (event.viewerId !== viewerIdRef.current) return
      setCursorIncluded(event.cursorIncluded)

      const bytes = event.data instanceof Uint8Array ? event.data : new Uint8Array(0)

      if (event.kind === 'jpeg') {
        if (jpegBusyRef.current) {
          sendAck(event.seq)
          return
        }
        jpegBusyRef.current = true
        const startedAt = performance.now()
        const copy = new Uint8Array(bytes.byteLength)
        copy.set(bytes)
        const blob = new Blob([copy], { type: 'image/jpeg' })
        void createImageBitmap(blob)
          .then((bitmap) => {
            drawFrameToCanvas(bitmap, bitmap.width, bitmap.height)
            bitmap.close()
            const decodeMs = performance.now() - startedAt
            setHasFirstFrame(true)
            recordFrameMetrics(decodeMs)
            sendAck(event.seq, decodeMs)
          })
          .catch(() => {
            sendAck(event.seq)
          })
          .finally(() => {
            jpegBusyRef.current = false
          })
        return
      }

      if (!supportsWebCodecs()) {
        sendAck(event.seq)
        return
      }

      if (event.kind === 'config') {
        closeDecoder()
        const codecString = avcCodecFromConfig(bytes)
        const description = new Uint8Array(bytes.byteLength)
        description.set(bytes)
        try {
          const decoder = new VideoDecoder({
            output: (frame) => {
              const meta = decodeStartByTsRef.current.get(frame.timestamp)
              decodeStartByTsRef.current.delete(frame.timestamp)
              const width = frame.displayWidth || frame.codedWidth
              const height = frame.displayHeight || frame.codedHeight
              drawFrameToCanvas(frame, width, height)
              frame.close()
              const decodeMs = meta ? performance.now() - meta.startedAt : undefined
              setHasFirstFrame(true)
              recordFrameMetrics(decodeMs)
              if (meta) sendAck(meta.seq, decodeMs)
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
        sendAck(event.seq)
        requestFreshKeyframe()
        return
      }
      if (decoderNeedsKeyRef.current && event.kind !== 'key') {
        sendAck(event.seq)
        requestFreshKeyframe()
        return
      }

      try {
        const chunkData = new Uint8Array(bytes.byteLength)
        chunkData.set(bytes)
        const ts = event.timestampUs || event.seq * 16_667
        decodeStartByTsRef.current.set(ts, { seq: event.seq, startedAt: performance.now() })
        if (decodeStartByTsRef.current.size > 16) {
          const oldestKey = decodeStartByTsRef.current.keys().next().value
          if (oldestKey !== undefined) decodeStartByTsRef.current.delete(oldestKey)
        }
        const chunk = new EncodedVideoChunk({
          type: event.kind === 'key' ? 'key' : 'delta',
          timestamp: ts,
          data: chunkData,
        })
        decoder.decode(chunk)
        decoderNeedsKeyRef.current = false
      } catch {
        sendAck(event.seq)
        requestFreshKeyframe()
      }
    },
    [closeDecoder, drawFrameToCanvas, recordFrameMetrics, requestFreshKeyframe, sendAck],
  )

  // Connect & open viewer session on mount or reconnect.
  useEffect(() => {
    let disposed = false
    let openedId: string | null = null
    const openBuffer = new RemoteDesktopOpenEventBuffer()
    frameTimestampsRef.current = []
    lastKeyframeReqAtRef.current = 0

    const cancelConnect = (): void => {
      disposed = true
      openBuffer.clear()
    }
    cancelConnectRef.current = cancelConnect

    const applyEvent = (event: RemoteDesktopEvent): void => {
      if (disposed) return
      switch (event.type) {
        case 'remoteDesktop.status':
          setActiveController(event.status.activeController)
          setAgentOperator(event.status.agentOperator)
          if (event.status.displays.length > 0) setDisplays(event.status.displays)
          break
        case 'remoteDesktop.frame':
          handleVideoFrame(event)
          break
        case 'remoteDesktop.cursor':
          if (event.viewerId !== viewerIdRef.current) return
          setCursor({
            x: event.x,
            y: event.y,
            visible: event.visible,
            shape: event.shape,
          })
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

    const unsub = subscribeRemoteDesktop(hostId, (event) => {
      if (disposed) return
      openBuffer.push(event, applyEvent)
    })

    const requestedCodec: RemoteDesktopCodec = webCodecsAvailable ? 'h264' : 'jpeg'

    void requestRemoteDesktop(hostId, 'remoteDesktop.open', {
      mode: 'control',
      quality: 'auto',
      codec: requestedCodec,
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
        }
        setViewerId(res.viewerId)
        setMode(res.mode)
        setCodec(res.codec)
        setDisplays(res.displays)
        setActiveDisplayIndex(res.activeDisplayIndex)
        setActiveController(res.activeController)
        setPhase('live')
        openBuffer.resolve(res.viewerId, applyEvent)
      })
      .catch((err) => {
        openBuffer.clear()
        if (disposed) return
        setErrorText(errorMessage(err))
        setPhase('error')
      })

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
      if (cancelConnectRef.current === cancelConnect) {
        cancelConnectRef.current = null
      }
      unsub()
      closeDecoder()
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current)
        moveRafRef.current = null
      }
      const toClose = openedId ?? viewerIdRef.current
      viewerIdRef.current = null
      if (toClose) {
        void requestRemoteDesktop(hostId, 'remoteDesktop.close', { viewerId: toClose }).catch(
          () => {},
        )
      }
    }
  }, [hostId, reconnectToken, webCodecsAvailable, handleVideoFrame, closeDecoder])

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
      const id = viewerIdRef.current
      if (!id || modeRef.current !== 'control') return
      void requestRemoteDesktop(hostId, 'remoteDesktop.input', {
        viewerId: id,
        event,
      }).catch(() => {})
    },
    [hostId],
  )

  const focusInputSink = useCallback(() => {
    imeRef.current?.focus({ preventScroll: true })
  }, [])

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      if (!cursorIncluded) {
        setCursor((prev) => ({ ...prev, x: coords.x, y: coords.y, visible: true }))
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
    [cursorIncluded, sendInput],
  )

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas) return
      focusInputSink()
      if (modeRef.current !== 'control') return
      event.preventDefault()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      sendInput({
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'down',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [focusInputSink, sendInput],
  )

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      sendInput({
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'up',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [sendInput],
  )

  const handleDoubleClick = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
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
    [sendInput],
  )

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      sendInput({
        kind: 'wheel',
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        x: coords.x,
        y: coords.y,
      })
    },
    [sendInput],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement | HTMLDivElement>) => {
      if (modeRef.current !== 'control') return
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      const hasSystemMod = event.metaKey || event.ctrlKey || event.altKey
      if (!captureShortcuts && hasSystemMod && (event.code === 'KeyW' || event.code === 'KeyQ')) {
        return
      }
      // Allow native paste handler to forward full clipboard text on Cmd/Ctrl+V when not capturing all shortcuts.
      if (!captureShortcuts && (event.metaKey || event.ctrlKey) && event.code === 'KeyV') {
        return
      }
      if (captureShortcuts || CAPTURE_BYPASS_CODES.has(event.code) || hasSystemMod) {
        event.preventDefault()
        event.stopPropagation()
      }
      if (event.code) {
        sendInput({
          kind: 'key',
          code: event.code,
          action: 'down',
          modifiers: modifiersOf(event),
        })
      }
    },
    [captureShortcuts, sendInput],
  )

  const handleKeyUp = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement | HTMLDivElement>) => {
      if (modeRef.current !== 'control') return
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (event.code) {
        sendInput({
          kind: 'key',
          code: event.code,
          action: 'up',
          modifiers: modifiersOf(event),
        })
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
    const id = viewerIdRef.current
    viewerIdRef.current = null
    setViewerId(null)
    setPhase('closed')
    setClosedReason('host_disconnected')
    closeDecoder()
    if (id) {
      await requestRemoteDesktop(hostId, 'remoteDesktop.close', { viewerId: id }).catch(() => {})
    }
  }, [hostId, closeDecoder])

  const handleBack = useCallback(() => {
    void handleDisconnect().finally(() => {
      goBack(canShow)
    })
  }, [handleDisconnect])

  const handleTakeOver = useCallback(async () => {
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
    const id = viewerIdRef.current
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
      const id = viewerIdRef.current
      if (!id) return
      setActiveDisplayIndex(index)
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
      const id = viewerIdRef.current
      setQuality(next)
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

  const routeLabel = t(`viewer.route.${routeKind}`)
  const statsLabel =
    latencyMs !== null
      ? t('viewer.statsLatency', { route: routeLabel, latency: latencyMs, fps })
      : t('viewer.stats', { route: routeLabel, fps })

  const showLocalCursor = phase === 'live' && hasFirstFrame && !cursorIncluded && cursor.visible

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
          <span className="k-rd-stats" aria-live="off">
            <span className="k-rd-stats__dot" data-live={phase === 'live'} aria-hidden />
            <span>{statsLabel}</span>
          </span>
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
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onCompositionStart={handleCompositionStart}
          onCompositionEnd={handleCompositionEnd}
          onPaste={handlePaste}
          onChange={(e) => {
            // Non-IME text input is already sent via `KeyboardEvent.code`; clear buffer.
            if (!composingRef.current) e.target.value = ''
          }}
        />

        <div className="k-rd-viewport">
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

        {(phase === 'connecting' || (phase === 'live' && !hasFirstFrame)) && (
          <div className="k-rd-overlay" role="status" aria-live="polite">
            <div className="k-rd-empty">
              <LoadingDots decorative className="size-4 text-(--accent)" />
              <p>
                {phase === 'connecting'
                  ? t('viewer.connecting', { host: displayName })
                  : t('viewer.waitingFrame')}
              </p>
            </div>
          </div>
        )}

        {(phase === 'closed' || phase === 'error') && (
          <div className="k-rd-overlay" role="status">
            <div className="k-rd-empty">
              <span className="k-rd-empty__icon" aria-hidden>
                <Icon icon={phase === 'error' ? Alert02Icon : ComputerIcon} size={18} />
              </span>
              <h2>{phase === 'error' ? t('viewer.errorTitle') : t('viewer.disconnected')}</h2>
              <p>
                {phase === 'error'
                  ? errorText
                  : closedReason
                    ? t(`viewer.closed.${closedReason}`)
                    : t('viewer.disconnected')}
              </p>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setPhase('connecting')
                  setErrorText(null)
                  setClosedReason(null)
                  setNotice(null)
                  setHasFirstFrame(false)
                  setFps(0)
                  setLatencyMs(null)
                  setReconnectToken((n) => n + 1)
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
