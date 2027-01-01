// Built-in Desktop & Web Remote Desktop Viewer:
// Thin UI layer backed by the global keep-alive session store (`remote-desktop-sessions.ts`), so
// navigating back to the Remote Desktop hub (`< Remote Desktop`) or switching to a chat session
// suspends video streaming (`video.pause: true`, zero bandwidth) with a 5-minute keep-alive window
// and resumes instantaneously on return. Explicit Disconnect tears down the connection cleanly.

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CompositionEvent,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type WheelEvent,
} from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  CommandIcon,
  ComputerIcon,
  EyeIcon,
  FullScreenIcon,
  InformationCircleIcon,
  MinimizeScreenIcon,
  MoreHorizontalIcon,
  SquareLock02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  fitRemoteDesktopViewport,
  normalizeRemoteDesktopCoords,
  type RemoteDesktopCursorShape,
  type RemoteDesktopModifier,
  type RemoteDesktopMouseButton,
  type RemoteDesktopNoticeCode,
  type RemoteDesktopQuality,
  type RemoteDesktopRouteKind,
  type RemoteDesktopSize,
} from '@shared/remote-desktop'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { ProtectedPortalContext } from '@renderer/components/ui/protected-surface'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { SHEET_HEAD, sheetHeadRef } from '@renderer/features/shell/sheet'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import {
  attachRemoteDesktopViewer,
  changeRemoteDesktopQuality,
  detachRemoteDesktopViewer,
  disconnectRemoteDesktopSession,
  offerRemoteDesktopClipboard,
  pasteIntoRemoteDesktop,
  reconcileRemoteDesktopModifiers,
  reconnectRemoteDesktopSession,
  releaseRemoteDesktopInputs,
  remoteDesktopRouteCopyKey,
  remoteDesktopSessionKey,
  selectRemoteDesktopDisplay,
  sendRemoteDesktopInput,
  sendRemoteDesktopKeyEvent,
  setRemoteDesktopDocumentHidden,
  takeOverRemoteDesktopSession,
  toggleRemoteDesktopReadOnly,
  useRemoteDesktopSessionsStore,
  type RemoteDesktopAttachOptions,
} from '@renderer/stores/remote-desktop-sessions'
import { ClipboardBanner } from './clipboard-banner'
import { useViewerBarFold } from './viewer-bar-fold'
import { useViewerFullscreen } from './viewer-fullscreen'
import './remote-desktop-viewer.css'

export interface RemoteDesktopViewerProps {
  hostId: string | null
  /** The computer's name, in the bar and the messages. */
  name: string
  /** How the computer is reached, until the connection says. */
  routeKind: RemoteDesktopRouteKind
  /** What the bar holds before the name and at its end: the way back, room for the window's own. */
  barStart?: ReactNode
  barEnd?: ReactNode
  /** Whether the bar starts in the window's top left corner. */
  cornered?: boolean
  /** Moves the screen to a window of its own, or back from it. */
  move?: {
    icon: IconSvgElement
    label: string
    disabled?: boolean
    busy?: boolean
    run: () => void
  }
  /** How to connect, when this viewer is the one that does. */
  attach?: RemoteDesktopAttachOptions
  /** Hides the Disconnect button in a standalone screen window where closing the window disconnects. */
  hideDisconnect?: boolean
  /** Called with the last captured JPEG frame before disconnect/unload (used by standalone windows). */
  onThumbnail?: (dataUrl: string) => void
}

const THUMBNAIL_MAX_WIDTH = 960

/** Why the host's screen saver keeps the picture away. */
const SCREEN_SAVER_COPY = {
  screen_saver_view_only: 'viewer.screenSaver.viewOnly',
  screen_saver_protected: 'viewer.screenSaver.protected',
  screen_saver_active: 'viewer.screenSaver.active',
} as const satisfies Partial<Record<RemoteDesktopNoticeCode, string>>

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

function captureCanvasThumbnail(canvas: HTMLCanvasElement | null): string | null {
  if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null
  try {
    const scale = Math.min(1, THUMBNAIL_MAX_WIDTH / canvas.width)
    const width = Math.max(1, Math.round(canvas.width * scale))
    const height = Math.max(1, Math.round(canvas.height * scale))
    const offscreen = document.createElement('canvas')
    offscreen.width = width
    offscreen.height = height
    const ctx = offscreen.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(canvas, 0, 0, width, height)
    return offscreen.toDataURL('image/jpeg', 0.85)
  } catch {
    return null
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

/**
 * A computer's screen with its bar, for the main window's page and for a window of its own. It asks
 * nothing of the app around it, which a window of its own does not load.
 */
export function RemoteDesktopViewer({
  hostId,
  name: displayName,
  routeKind: fallbackRouteKind,
  barStart,
  barEnd,
  cornered = false,
  move,
  attach,
  hideDisconnect = false,
  onThumbnail,
}: RemoteDesktopViewerProps) {
  const { t } = useTranslation('remoteDesktop')
  const sessionKey = remoteDesktopSessionKey(hostId)
  const session = useRemoteDesktopSessionsStore((s) => s.byKey[sessionKey] ?? null)

  const webCodecsAvailable = useMemo(() => supportsWebCodecs(), [])
  const [stageSize, setStageSize] = useState<RemoteDesktopSize | null>(null)
  const [captureShortcuts, setCaptureShortcuts] = useState(false)
  const [hudOpen, setHudOpen] = useState(false)
  const [displayMenuOpen, setDisplayMenuOpen] = useState(false)
  const [qualityMenuOpen, setQualityMenuOpen] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [localCursorVisible, setLocalCursorVisible] = useState(false)
  const [paintedSessionKey, setPaintedSessionKey] = useState<string | null>(null)
  const [pageNode, setPageNode] = useState<HTMLDivElement | null>(null)
  const pageRef = useRef<HTMLDivElement | null>(null)
  const fullscreen = useViewerFullscreen(pageRef)
  const attachRef = useRef(attach)
  const onThumbnailRef = useRef(onThumbnail)
  useEffect(() => {
    onThumbnailRef.current = onThumbnail
  }, [onThumbnail])

  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null)
  const cursorElRef = useRef<HTMLSpanElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const imeRef = useRef<HTMLTextAreaElement | null>(null)
  const hudWrapRef = useRef<HTMLDivElement | null>(null)
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const pendingWheelRef = useRef<{ deltaX: number; deltaY: number; x: number; y: number } | null>(
    null,
  )
  const wheelRafRef = useRef<number | null>(null)
  const composingRef = useRef(false)
  const hasDrawnLiveFrameRef = useRef(false)

  const phase = session?.phase ?? 'connecting'
  const mode = session?.mode ?? 'control'
  const quality = session?.quality ?? 'auto'
  const codec = session?.codec ?? (webCodecsAvailable ? 'h264' : 'jpeg')
  const displays = session?.displays ?? []
  const activeDisplayIndex = session?.activeDisplayIndex ?? 0
  const activeController = session?.activeController ?? null
  const agentOperator = session?.agentOperator ?? null
  const hasFirstFrame = session?.hasFirstFrame ?? false
  const cursorIncluded = session?.cursorIncluded ?? true
  const cursor = session?.cursor ?? { x: 0.5, y: 0.5, visible: false, shape: 'arrow' as const }
  const notice = session?.notice ?? null
  const noActiveDisplay = phase === 'live' && notice?.code === 'no_active_display'
  const displayAsleep = phase === 'live' && notice?.code === 'display_asleep'
  const locked = phase === 'live' ? (session?.locked ?? null) : null
  // A display that is asleep, or not there, is the nearer reason for having no picture.
  const lockedDark = locked === 'dark' && !displayAsleep && !noActiveDisplay
  const screenSaver =
    phase === 'live' && !locked && notice && notice.code in SCREEN_SAVER_COPY
      ? SCREEN_SAVER_COPY[notice.code as keyof typeof SCREEN_SAVER_COPY]
      : null
  const wakesOnInput = displayAsleep && mode === 'control'
  const closedReason = session?.closedReason ?? null
  const viewerError = session?.viewerError ?? null
  const viewerId = session?.viewerId ?? null
  const hostStats = session?.hostStats ?? null
  const clipboardNotice = phase === 'live' ? (session?.clipboardNotice ?? null) : null
  const sharing = phase === 'live' && mode === 'control' && session?.sharesClipboard === true
  const canCompose =
    phase === 'live' &&
    mode === 'control' &&
    hasFirstFrame &&
    !noActiveDisplay &&
    !displayAsleep &&
    !lockedDark &&
    screenSaver === null
  const modeRef = useRef(mode)
  const canComposeRef = useRef(canCompose)
  const resetImeSink = useCallback(() => {
    composingRef.current = false
    const el = imeRef.current
    if (!el) return
    el.value = ''
    el.removeAttribute('data-composing')
  }, [])
  useEffect(() => {
    modeRef.current = mode
  }, [mode])
  useEffect(() => {
    canComposeRef.current = canCompose
    if (!canCompose) resetImeSink()
  }, [canCompose, resetImeSink])
  useEffect(() => {
    resetImeSink()
  }, [hostId, resetImeSink])

  const drawFrameToCanvas = useCallback(
    (source: VideoFrame | ImageBitmap, width: number, height: number) => {
      const canvas = canvasRef.current
      if (!canvas) return
      const firstLive = !hasDrawnLiveFrameRef.current
      hasDrawnLiveFrameRef.current = true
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
      if (firstLive) {
        setPaintedSessionKey(sessionKey)
        if (onThumbnailRef.current) {
          const thumb = captureCanvasThumbnail(canvas)
          if (thumb) onThumbnailRef.current(thumb)
        }
      }
    },
    [sessionKey],
  )

  const resizeCanvas = useCallback((width: number, height: number) => {
    const canvas = canvasRef.current
    if (!canvas || width <= 0 || height <= 0) return
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
      canvasCtxRef.current = null
    }
  }, [])

  // Paint cached last frame immediately when resuming from a background keep-alive pause.
  useEffect(() => {
    const existing = useRemoteDesktopSessionsStore.getState().byKey[sessionKey]
    const dataUrl = existing?.lastFrameDataUrl
    if (!dataUrl) return
    let cancelled = false
    const img = new Image()
    img.onload = () => {
      if (cancelled || hasDrawnLiveFrameRef.current) return
      const canvas = canvasRef.current
      if (!canvas) return
      const width = existing.resolution?.width || img.naturalWidth
      const height = existing.resolution?.height || img.naturalHeight
      if (width > 0 && height > 0) {
        canvas.width = width
        canvas.height = height
        canvasCtxRef.current = null
        const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
        canvasCtxRef.current = ctx
        ctx?.drawImage(img, 0, 0, width, height)
      }
    }
    img.src = dataUrl
    return () => {
      cancelled = true
    }
  }, [sessionKey])

  // Attach to (or start) the global keep-alive session on mount; suspend on unmount.
  useEffect(() => {
    hasDrawnLiveFrameRef.current = false
    const canvas = canvasRef.current
    const captureCurrentThumbnail = (): string | null =>
      hasDrawnLiveFrameRef.current ? captureCanvasThumbnail(canvas) : null
    const sink = {
      drawFrame: drawFrameToCanvas,
      resizeCanvas,
      captureThumbnail: captureCurrentThumbnail,
    }
    attachRemoteDesktopViewer(hostId, displayName, sink, attachRef.current)

    const onBeforeUnload = (): void => {
      const thumb = captureCurrentThumbnail()
      if (thumb) onThumbnailRef.current?.(thumb)
    }
    window.addEventListener('beforeunload', onBeforeUnload)

    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current)
        moveRafRef.current = null
      }
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current)
        wheelRafRef.current = null
      }
      const thumbnail = captureCurrentThumbnail()
      if (thumbnail) onThumbnailRef.current?.(thumbnail)
      detachRemoteDesktopViewer(hostId, thumbnail, sink)
    }
  }, [hostId, displayName, drawFrameToCanvas, resizeCanvas])

  // Pause capture when browser tab/window is hidden, resume with fresh keyframe when visible.
  useEffect(() => {
    const onVisibility = (): void => {
      setRemoteDesktopDocumentHidden(hostId, document.hidden)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [hostId])

  // Release any held remote keys/modifiers if the local window loses focus.
  useEffect(() => {
    const onWindowBlur = (): void => {
      resetImeSink()
      releaseRemoteDesktopInputs(hostId)
    }
    window.addEventListener('blur', onWindowBlur)
    return () => window.removeEventListener('blur', onWindowBlur)
  }, [hostId, resetImeSink])

  // Track the available inner content box of `.k-rd-stage` so `.k-rd-viewport` always scales
  // proportionally (both down and up) to fill the stage at any quality tier or window size.
  useEffect(() => {
    if (!sharing) return
    const offer = (): void => offerRemoteDesktopClipboard(hostId)
    if (document.hasFocus()) offer()
    window.addEventListener('focus', offer)
    return () => window.removeEventListener('focus', offer)
  }, [hostId, sharing])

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

  const flushPendingPointerMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current)
      moveRafRef.current = null
    }
    const pt = pendingMoveRef.current
    pendingMoveRef.current = null
    if (pt) sendRemoteDesktopInput(hostId, { kind: 'mouseMove', x: pt.x, y: pt.y })
  }, [hostId])

  const focusInputSink = useCallback(() => {
    imeRef.current?.focus({ preventScroll: true })
  }, [])

  /** An input method shows its candidates by the input, so that goes where the user clicked. */
  const placeInputSink = useCallback((x: number, y: number) => {
    imeRef.current?.style.setProperty('--sink-x', `${x * 100}%`)
    imeRef.current?.style.setProperty('--sink-y', `${y * 100}%`)
  }, [])

  // Any key wakes the display, so keys go to the computer unless something else here has the focus.
  useEffect(() => {
    if (wakesOnInput && document.activeElement === document.body) focusInputSink()
  }, [wakesOnInput, focusInputSink])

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
      const native = event.nativeEvent as globalThis.PointerEvent & {
        getCoalescedEvents?: () => globalThis.PointerEvent[]
      }
      const coalesced =
        typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : null
      const latest = coalesced && coalesced.length > 0 ? coalesced[coalesced.length - 1]! : event
      const coords = normalizedCoords(canvas, latest.clientX, latest.clientY)
      if (!cursorIncluded) {
        updateLocalCursorPos(coords.x, coords.y)
        setLocalCursorVisible(true)
      }
      pendingMoveRef.current = coords
      if (moveRafRef.current === null) {
        moveRafRef.current = requestAnimationFrame(() => {
          moveRafRef.current = null
          const pt = pendingMoveRef.current
          pendingMoveRef.current = null
          if (pt) sendRemoteDesktopInput(hostId, { kind: 'mouseMove', x: pt.x, y: pt.y })
        })
      }
    },
    [cursorIncluded, hostId, updateLocalCursorPos],
  )

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas) return
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      placeInputSink(coords.x, coords.y)
      focusInputSink()
      if (modeRef.current !== 'control') return
      event.preventDefault()
      flushPendingPointerMove()
      reconcileRemoteDesktopModifiers(hostId, event)
      if (!cursorIncluded) updateLocalCursorPos(coords.x, coords.y)
      sendRemoteDesktopInput(hostId, {
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'down',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [
      cursorIncluded,
      flushPendingPointerMove,
      focusInputSink,
      hostId,
      placeInputSink,
      updateLocalCursorPos,
    ],
  )

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      flushPendingPointerMove()
      reconcileRemoteDesktopModifiers(hostId, event)
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      if (!cursorIncluded) updateLocalCursorPos(coords.x, coords.y)
      sendRemoteDesktopInput(hostId, {
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'up',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [cursorIncluded, flushPendingPointerMove, hostId, updateLocalCursorPos],
  )

  const handleDoubleClick = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      flushPendingPointerMove()
      reconcileRemoteDesktopModifiers(hostId, event)
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
      sendRemoteDesktopInput(hostId, {
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'doubleClick',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [flushPendingPointerMove, hostId],
  )

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || modeRef.current !== 'control') return
      event.preventDefault()
      const coords = normalizedCoords(canvas, event.clientX, event.clientY)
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
            sendRemoteDesktopInput(hostId, {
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
    [hostId],
  )

  // Full screen, there is nothing of this app's to use a shortcut on but the bar.
  const capturing = captureShortcuts || (fullscreen.active && mode === 'control')

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (
        composingRef.current &&
        event.key === 'Escape' &&
        !event.nativeEvent.isComposing &&
        event.keyCode !== 229
      ) {
        resetImeSink()
      }
      const intercept = sendRemoteDesktopKeyEvent(
        hostId,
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
        { captureShortcuts: capturing },
      )
      if (intercept) {
        event.preventDefault()
        event.stopPropagation()
      }
    },
    [capturing, hostId, resetImeSink],
  )

  const handleKeyUp = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      sendRemoteDesktopKeyEvent(
        hostId,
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
        { captureShortcuts: capturing },
      )
    },
    [capturing, hostId],
  )

  const handleStageBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        resetImeSink()
        releaseRemoteDesktopInputs(hostId)
      }
    },
    [hostId, resetImeSink],
  )

  // Something may have been copied in this window since.
  const handleStageFocus = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        offerRemoteDesktopClipboard(hostId)
      }
    },
    [hostId],
  )

  const handleToggleCaptureShortcuts = useCallback(() => {
    releaseRemoteDesktopInputs(hostId)
    setCaptureShortcuts((v) => !v)
  }, [hostId])

  const syncCompositionBox = useCallback((hasText: boolean) => {
    imeRef.current?.toggleAttribute(
      'data-composing',
      canComposeRef.current && composingRef.current && hasText,
    )
  }, [])

  const handleCompositionStart = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = true
      syncCompositionBox(event.data.length > 0 || (imeRef.current?.value.length ?? 0) > 0)
    },
    [syncCompositionBox],
  )

  const handleCompositionUpdate = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      composingRef.current = true
      syncCompositionBox(event.data.length > 0)
    },
    [syncCompositionBox],
  )

  const handleCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      const text = event.data
      resetImeSink()
      if (text && modeRef.current === 'control') {
        sendRemoteDesktopInput(hostId, { kind: 'text', text })
      }
    },
    [hostId, resetImeSink],
  )

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (modeRef.current !== 'control') return
      const text = event.clipboardData.getData('text/plain')
      if (!text) return
      event.preventDefault()
      pasteIntoRemoteDesktop(hostId, text)
    },
    [hostId],
  )

  const handleDisconnect = useCallback(() => {
    const thumb = hasDrawnLiveFrameRef.current ? captureCanvasThumbnail(canvasRef.current) : null
    if (thumb) onThumbnailRef.current?.(thumb)
    disconnectRemoteDesktopSession(hostId, 'user', thumb)
  }, [hostId])

  const handleTakeOver = useCallback(async () => {
    setSwitching(true)
    try {
      await takeOverRemoteDesktopSession(hostId)
    } finally {
      setSwitching(false)
    }
  }, [hostId])

  const handleToggleReadOnly = useCallback(async () => {
    setSwitching(true)
    try {
      await toggleRemoteDesktopReadOnly(hostId)
    } finally {
      setSwitching(false)
    }
  }, [hostId])

  const handleSelectDisplay = useCallback(
    async (index: number) => {
      await selectRemoteDesktopDisplay(hostId, index)
    },
    [hostId],
  )

  const handleChangeQuality = useCallback(
    async (next: RemoteDesktopQuality) => {
      await changeRemoteDesktopQuality(hostId, next)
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

  const effectiveRouteKind = session?.routeKind ?? fallbackRouteKind
  const confirmedVideoRelay =
    session?.routeKind === 'relay' && (phase === 'live' || phase === 'paused')
  const routeLabel = t(remoteDesktopRouteCopyKey(effectiveRouteKind, confirmedVideoRelay))
  const effectiveRttMs =
    session?.rttMs ??
    (hostStats && hostStats.rttMs > 0 ? Math.max(1, Math.round(hostStats.rttMs)) : null)
  const effectiveDecodeMs =
    session?.decodeMs ??
    (hostStats && hostStats.decodeMs > 0 ? Math.max(1, Math.round(hostStats.decodeMs)) : null)
  const effectiveFps =
    (session?.fps ?? 0) > 0 ? (session?.fps ?? 0) : hostStats ? Math.round(hostStats.fps) : 0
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
    (session?.bitrateKbps ?? 0) > 0
      ? (session?.bitrateKbps ?? 0)
      : hostStats
        ? Math.round(hostStats.bitrateBps / 1000)
        : 0
  const bitrateLabel = formatRateKbps(effectiveBitrateKbps)
  const bweLabel = hostStats
    ? formatRateKbps(Math.round(hostStats.estimatedBandwidthBps / 1000))
    : t('viewer.hud.na')
  const encodeLabel = hostStats
    ? t('viewer.hud.encodeValue', {
        ms: t('viewer.hud.msValue', {
          value: (Math.round(hostStats.timing.encodeMs * 10) / 10).toFixed(1),
        }),
        mode: t(hostStats.hardware ? 'viewer.hud.hw' : 'viewer.hud.sw'),
      })
    : t('viewer.hud.na')
  const sessionResolution = session?.resolution ?? null
  const hostStatsWidth = hostStats?.width ?? 0
  const hostStatsHeight = hostStats?.height ?? 0
  const effectiveResolution = useMemo<RemoteDesktopSize | null>(
    () =>
      sessionResolution ??
      (hostStatsWidth > 0 && hostStatsHeight > 0
        ? { width: hostStatsWidth, height: hostStatsHeight }
        : null),
    [sessionResolution, hostStatsWidth, hostStatsHeight],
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
  const effectiveIdrPerMin = Math.max(session?.idrPerMin ?? 0, hostStats?.keyframesLastMinute ?? 0)
  const effectiveDroppedFrames = (session?.droppedFrames ?? 0) + (hostStats?.droppedFrames ?? 0)

  const displayOptions = displays.map((d) => ({
    value: String(d.index),
    label: t('viewer.displayIndex', { index: d.index + 1 }),
  }))
  const qualityOptions: { value: RemoteDesktopQuality; label: string }[] = [
    { value: 'smooth', label: t('viewer.quality.smooth') },
    { value: 'auto', label: t('viewer.quality.auto') },
    { value: 'crisp', label: t('viewer.quality.crisp') },
    { value: 'native', label: t('viewer.quality.native') },
  ]
  const currentQualityLabel =
    qualityOptions.find((o) => o.value === quality)?.label ?? t('viewer.quality.auto')
  const currentDisplayLabel = t('viewer.displayIndex', { index: activeDisplayIndex + 1 })

  const anyMenuOpen = hudOpen || displayMenuOpen || qualityMenuOpen || moreOpen
  const barHidden = fullscreen.active && !fullscreen.barShown && !anyMenuOpen
  const { barRef, folded } = useViewerBarFold(
    [
      displayName,
      statsLabel,
      currentQualityLabel,
      currentDisplayLabel,
      displays.length,
      cornered,
      fullscreen.active,
      hideDisconnect,
    ].join('|'),
  )
  const headRef = useCallback(
    (head: HTMLElement | null) => {
      barRef.current = head
      const unmark = sheetHeadRef(head)
      return () => {
        unmark?.()
        barRef.current = null
      }
    },
    [barRef],
  )
  const hasMoreItems =
    folded.includes('quality') ||
    folded.includes('shortcuts') ||
    (folded.includes('display') && displays.length > 1) ||
    folded.includes('readOnly')
  const fullscreenLabel = t(fullscreen.active ? 'viewer.exitFullscreen' : 'viewer.fullscreen')
  const toggleFullscreen = (): void => {
    releaseRemoteDesktopInputs(hostId)
    setMoreOpen(false)
    setDisplayMenuOpen(false)
    setQualityMenuOpen(false)
    void fullscreen.toggle()
    focusInputSink()
  }
  const showLocalCursor =
    phase === 'live' && hasFirstFrame && !cursorIncluded && (cursor.visible || localCursorVisible)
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

  const showConnectingOverlay =
    phase === 'connecting' ||
    phase === 'p2p' ||
    phase === 'reconnecting-p2p' ||
    (phase === 'live' &&
      !hasFirstFrame &&
      !noActiveDisplay &&
      !displayAsleep &&
      !lockedDark &&
      !screenSaver)

  const showReadOnlyTag =
    mode === 'view' &&
    phase === 'live' &&
    hasFirstFrame &&
    !noActiveDisplay &&
    !displayAsleep &&
    !lockedDark &&
    !screenSaver

  const captureTooltip = fullscreen.active
    ? t('viewer.captureShortcutsFullscreen')
    : t(isMac ? 'viewer.captureShortcutsMac' : 'viewer.captureShortcutsOther')
  const readOnlyTooltip = t('viewer.readOnlyHint')
  const showMoveButton = Boolean(move && !fullscreen.active)
  const showRightDivider = showMoveButton || fullscreen.available || !hideDisconnect
  const hasBlankOverlay =
    noActiveDisplay ||
    displayAsleep ||
    lockedDark ||
    Boolean(screenSaver) ||
    phase === 'closed' ||
    phase === 'error'
  const posterUrl =
    !hasBlankOverlay && paintedSessionKey !== sessionKey
      ? (session?.lastFrameDataUrl ?? null)
      : null

  return (
    <div
      ref={(el) => {
        pageRef.current = el
        setPageNode(el)
      }}
      data-kettu-region="remote-desktop"
      data-fullscreen={fullscreen.active || undefined}
      className="k-rd-page"
    >
      <ProtectedPortalContext value={fullscreen.active ? pageNode : null}>
        {fullscreen.active && (
          <div className="k-rd-edge" aria-hidden {...fullscreen.edge}>
            <span />
          </div>
        )}
        <header
          ref={headRef}
          data-fold={folded.join(' ')}
          data-kettu-region="topbar"
          data-corner-head={fullscreen.active ? undefined : ''}
          className={cn('k-rd-header', !fullscreen.active && ['app-region-drag', SHEET_HEAD])}
          data-cornered={(cornered && !fullscreen.active) || undefined}
          data-hidden={barHidden || undefined}
          {...fullscreen.bar}
        >
          {!fullscreen.active && barStart}
          <div className="k-rd-header__left">
            <strong className="k-rd-host-name" title={displayName}>
              {displayName}
            </strong>
            <div ref={hudWrapRef} className="k-rd-stats-wrap app-region-no-drag">
              <button
                type="button"
                className="k-rd-stats"
                aria-expanded={hudOpen}
                aria-haspopup="dialog"
                aria-label={t('viewer.hud.buttonTitle')}
                title={t('viewer.hud.buttonTitle')}
                onClick={() => setHudOpen((open) => !open)}
              >
                <span
                  className="k-rd-stats__dot"
                  data-live={phase === 'live'}
                  data-reconnecting={phase === 'p2p' || phase === 'reconnecting-p2p'}
                  aria-hidden
                />
                <span className="k-rd-route">{routeLabel}</span>
                {headlineLatency !== null && (
                  <span>{t('viewer.hud.msValue', { value: headlineLatency })}</span>
                )}
                <span>{t('viewer.hud.fpsValue', { value: effectiveFps })}</span>
              </button>
              {hudOpen && (
                <div
                  className="k-rd-hud-popover app-region-no-drag"
                  role="dialog"
                  aria-label={t('viewer.hud.title')}
                >
                  <dl className="k-rd-hud-grid">
                    <dt>{t('viewer.hud.transport')}</dt>
                    <dd>{routeLabel}</dd>
                    <dt>{t('viewer.hud.rtt')}</dt>
                    <dd>
                      {effectiveRttMs !== null
                        ? t('viewer.hud.msValue', { value: effectiveRttMs })
                        : t('viewer.hud.na')}
                    </dd>
                    <dt>{t('viewer.hud.fps')}</dt>
                    <dd>{t('viewer.hud.fpsValue', { value: effectiveFps })}</dd>
                    <dt>{t('viewer.hud.resolution')}</dt>
                    <dd>
                      {effectiveResolution
                        ? `${effectiveResolution.width} × ${effectiveResolution.height}`
                        : t('viewer.hud.na')}
                    </dd>
                    <dt>{t('viewer.hud.bitrate')}</dt>
                    <dd>{bitrateLabel}</dd>
                    {hostStats && (
                      <>
                        <dt>{t('viewer.hud.bwe')}</dt>
                        <dd>{bweLabel}</dd>
                        <dt>{t('viewer.hud.encode')}</dt>
                        <dd>{encodeLabel}</dd>
                      </>
                    )}
                    <dt>{t('viewer.hud.decode')}</dt>
                    <dd>
                      {effectiveDecodeMs !== null
                        ? t('viewer.hud.msValue', { value: effectiveDecodeMs })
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
              <DropdownMenu open={displayMenuOpen} onOpenChange={setDisplayMenuOpen}>
                <DropdownMenuTrigger
                  className="k-rd-t k-rd-bar-display"
                  disabled={phase !== 'live'}
                  aria-label={t('viewer.display')}
                  title={t('viewer.display')}
                >
                  <span>{currentDisplayLabel}</span>
                  <Icon icon={ArrowDown01Icon} size={12} stroke={2.2} />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuRadioGroup
                    value={String(activeDisplayIndex)}
                    onValueChange={(val) => {
                      if (Number(val) !== activeDisplayIndex) void handleSelectDisplay(Number(val))
                    }}
                  >
                    {displayOptions.map((o) => (
                      <DropdownMenuRadioItem key={o.value} value={o.value}>
                        {o.label}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}

            <DropdownMenu open={qualityMenuOpen} onOpenChange={setQualityMenuOpen}>
              <DropdownMenuTrigger
                className="k-rd-t k-rd-bar-quality"
                disabled={phase !== 'live'}
                aria-label={t('viewer.quality.label')}
                title={t('viewer.quality.label')}
              >
                <span>{currentQualityLabel}</span>
                <Icon icon={ArrowDown01Icon} size={12} stroke={2.2} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuRadioGroup
                  value={quality}
                  onValueChange={(next) => {
                    if (next !== quality) void handleChangeQuality(next as RemoteDesktopQuality)
                  }}
                >
                  {qualityOptions.map((o) => (
                    <DropdownMenuRadioItem key={o.value} value={o.value}>
                      {o.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="k-rd-t k-rd-i k-rd-bar-shortcuts"
                    aria-pressed={capturing}
                    aria-label={captureTooltip}
                    disabled={phase !== 'live' || mode !== 'control'}
                    onClick={() => {
                      if (!fullscreen.active) handleToggleCaptureShortcuts()
                    }}
                  />
                }
              >
                <Icon icon={CommandIcon} size={17} stroke={1.7} />
              </TooltipTrigger>
              <TooltipContent side="bottom">{captureTooltip}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    className="k-rd-t k-rd-i k-rd-bar-readonly"
                    aria-pressed={mode === 'view'}
                    aria-label={readOnlyTooltip}
                    disabled={phase !== 'live' || switching}
                    onClick={() => void handleToggleReadOnly()}
                  />
                }
              >
                <Icon icon={EyeIcon} size={17} stroke={1.7} />
              </TooltipTrigger>
              <TooltipContent side="bottom">{readOnlyTooltip}</TooltipContent>
            </Tooltip>

            <DropdownMenu open={moreOpen && hasMoreItems} onOpenChange={setMoreOpen}>
              <DropdownMenuTrigger
                className="k-rd-t k-rd-i k-rd-bar-more"
                aria-label={t('viewer.more')}
                title={t('viewer.more')}
              >
                <Icon icon={MoreHorizontalIcon} size={17} stroke={1.7} />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {folded.includes('display') && displays.length > 1 && (
                  <>
                    <DropdownMenuGroup>
                      <DropdownMenuLabel>{t('viewer.display')}</DropdownMenuLabel>
                      <DropdownMenuRadioGroup
                        value={String(activeDisplayIndex)}
                        disabled={phase !== 'live'}
                        onValueChange={(val) => {
                          if (Number(val) !== activeDisplayIndex)
                            void handleSelectDisplay(Number(val))
                        }}
                      >
                        {displayOptions.map((o) => (
                          <DropdownMenuRadioItem key={o.value} value={o.value}>
                            {o.label}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuGroup>
                    <DropdownMenuSeparator />
                  </>
                )}
                {folded.includes('quality') && (
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>{t('viewer.quality.label')}</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={quality}
                      disabled={phase !== 'live'}
                      onValueChange={(next) => {
                        if (next !== quality) void handleChangeQuality(next as RemoteDesktopQuality)
                      }}
                    >
                      {qualityOptions.map((o) => (
                        <DropdownMenuRadioItem key={o.value} value={o.value}>
                          {o.label}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                )}
                {(folded.includes('shortcuts') || folded.includes('readOnly')) && (
                  <>
                    <DropdownMenuSeparator />
                    {folded.includes('shortcuts') && (
                      <DropdownMenuCheckboxItem
                        checked={capturing}
                        disabled={phase !== 'live' || mode !== 'control' || fullscreen.active}
                        title={captureTooltip}
                        onCheckedChange={handleToggleCaptureShortcuts}
                      >
                        <Icon icon={CommandIcon} size={15} />
                        {t('viewer.captureShortcuts')}
                      </DropdownMenuCheckboxItem>
                    )}
                    {folded.includes('readOnly') && (
                      <DropdownMenuCheckboxItem
                        checked={mode === 'view'}
                        disabled={phase !== 'live' || switching}
                        title={readOnlyTooltip}
                        onCheckedChange={() => void handleToggleReadOnly()}
                      >
                        <Icon icon={EyeIcon} size={15} />
                        {t('viewer.readOnly')}
                      </DropdownMenuCheckboxItem>
                    )}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>

            {showRightDivider && <i className="k-rd-div" aria-hidden />}

            {showMoveButton && move && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      className="k-rd-t k-rd-i"
                      aria-label={move.label}
                      aria-busy={move.busy || undefined}
                      data-busy={move.busy ? '' : undefined}
                      disabled={move.disabled || move.busy}
                      onClick={move.run}
                    />
                  }
                >
                  {move.busy ? (
                    <span className="k-rd-bar-spin" aria-hidden />
                  ) : (
                    <Icon icon={move.icon} size={17} stroke={1.7} />
                  )}
                </TooltipTrigger>
                <TooltipContent side="bottom">{move.label}</TooltipContent>
              </Tooltip>
            )}

            {fullscreen.available && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      className="k-rd-t k-rd-i"
                      aria-label={fullscreenLabel}
                      onClick={toggleFullscreen}
                    />
                  }
                >
                  <Icon
                    icon={fullscreen.active ? MinimizeScreenIcon : FullScreenIcon}
                    size={17}
                    stroke={1.7}
                  />
                </TooltipTrigger>
                <TooltipContent side="bottom">{fullscreenLabel}</TooltipContent>
              </Tooltip>
            )}

            {!hideDisconnect && (
              <button
                type="button"
                className="k-rd-btn k-rd-disconnect"
                data-v="danger"
                disabled={phase === 'closed'}
                onClick={handleDisconnect}
              >
                {t('viewer.disconnect')}
              </button>
            )}
          </div>
          {!fullscreen.active && barEnd}
        </header>

        <div className="k-rd-banners">
          {otherController && (
            <div className="k-rd-banner" role="status">
              <span className="k-rd-banner__lead">
                <Icon icon={InformationCircleIcon} size={15} />
                <span>{t('viewer.takeOverBanner', { device: otherController.deviceName })}</span>
              </span>
              <button
                type="button"
                className="k-rd-btn"
                data-v="primary"
                disabled={switching}
                onClick={() => void handleTakeOver()}
              >
                {t('viewer.takeOverAction')}
              </button>
            </div>
          )}

          {phase === 'live' && agentOperator && (
            <div className="k-rd-banner" data-tone="warning" role="status">
              <span className="k-rd-banner__lead">
                <TurnDots phase="working" />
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

          {locked === 'pictured' && (
            <div className="k-rd-banner" data-tone="warning" role="status">
              <span className="k-rd-banner__lead">
                <Icon icon={SquareLock02Icon} size={15} />
                <span>{t('viewer.locked.banner')}</span>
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

          {clipboardNotice && (
            <ClipboardBanner hostId={hostId} host={displayName} notice={clipboardNotice} />
          )}
        </div>

        <div
          ref={stageRef}
          className="k-rd-stage"
          tabIndex={-1}
          data-captures-keys={(phase === 'live' && mode === 'control' && capturing) || undefined}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onFocus={handleStageFocus}
          onBlur={handleStageBlur}
        >
          <div
            className="k-rd-viewport"
            data-rd-screen={sessionKey}
            data-waiting={showConnectingOverlay || undefined}
            style={viewportStyle}
          >
            {posterUrl && <img className="k-rd-poster" src={posterUrl} alt="" draggable={false} />}
            <canvas
              ref={canvasRef}
              className="k-rd-canvas"
              aria-label={t('viewer.canvasLabel', { host: displayName })}
              data-readonly={mode === 'view'}
              data-hide-cursor={showLocalCursor && mode === 'control'}
              data-poster={posterUrl ? 'true' : undefined}
              onPointerMove={handlePointerMove}
              onPointerDown={handlePointerDown}
              onPointerUp={handlePointerUp}
              onDoubleClick={handleDoubleClick}
              onWheel={handleWheel}
              onContextMenu={(e) => e.preventDefault()}
            />
            {showReadOnlyTag && <span className="k-rd-tag">{t('viewer.readOnly')}</span>}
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
              onCompositionUpdate={handleCompositionUpdate}
              onCompositionEnd={handleCompositionEnd}
              onBlur={resetImeSink}
              onPaste={handlePaste}
              onChange={(e) => {
                if (!composingRef.current) {
                  e.target.value = ''
                  e.target.removeAttribute('data-composing')
                  return
                }
                syncCompositionBox(e.target.value.length > 0)
              }}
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

          {showConnectingOverlay && (
            <div
              className="k-rd-overlay"
              data-soft={posterUrl ? '' : undefined}
              role="status"
              aria-live="polite"
            >
              {posterUrl ? (
                <div className="k-rd-wait">
                  <span className="k-rd-wait__knob">
                    <span className="k-rd-wait__spin" aria-hidden />
                  </span>
                  <span>{connectingMessage}</span>
                </div>
              ) : (
                <div className="k-rd-empty">
                  <span className="k-rd-empty__icon" aria-hidden>
                    <span className="k-rd-wait__spin k-rd-wait__spin--sm" />
                  </span>
                  <p>{connectingMessage}</p>
                </div>
              )}
            </div>
          )}

          {noActiveDisplay && (
            <div className="k-rd-overlay" role="status">
              <div className="k-rd-empty">
                <span className="k-rd-empty__icon" aria-hidden>
                  <Icon icon={ComputerIcon} size={18} />
                </span>
                <h2>{t('viewer.noActiveDisplay.title')}</h2>
                <p>{t('viewer.noActiveDisplay.summary')}</p>
              </div>
            </div>
          )}

          {displayAsleep && (
            <div
              className="k-rd-overlay"
              data-passthrough={wakesOnInput || undefined}
              role="status"
            >
              <div className="k-rd-empty">
                <span className="k-rd-empty__icon" aria-hidden>
                  <Icon icon={ComputerIcon} size={18} />
                </span>
                <h2>{t('viewer.displayAsleep.title')}</h2>
                {wakesOnInput && <p>{t('viewer.displayAsleep.wakeHint')}</p>}
              </div>
            </div>
          )}

          {lockedDark && (
            <div className="k-rd-overlay" role="status">
              <div className="k-rd-empty">
                <span className="k-rd-empty__icon" aria-hidden>
                  <Icon icon={SquareLock02Icon} size={18} />
                </span>
                <h2>{t('viewer.locked.title')}</h2>
                <p>{t('viewer.locked.summary')}</p>
              </div>
            </div>
          )}

          {screenSaver && (
            <div className="k-rd-overlay" role="status">
              <div className="k-rd-empty">
                <span className="k-rd-empty__icon" aria-hidden>
                  <Icon icon={ComputerIcon} size={18} />
                </span>
                <h2>{t('viewer.screenSaver.title')}</h2>
                <p>{t(screenSaver)}</p>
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
                <button
                  type="button"
                  className="k-rd-btn"
                  data-v="primary"
                  onClick={() => reconnectRemoteDesktopSession(hostId, displayName)}
                >
                  {t('viewer.reconnect')}
                </button>
              </div>
            </div>
          )}
        </div>
      </ProtectedPortalContext>
    </div>
  )
}

export default RemoteDesktopViewer
