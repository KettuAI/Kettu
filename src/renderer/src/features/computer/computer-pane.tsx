import {
  useCallback,
  useEffect,
  useLayoutEffect,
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
  ComputerIcon,
  Cursor02Icon,
  DashboardSquare01Icon,
  LinkSquare02Icon,
  StopIcon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useBotWorkReadOnly } from '@renderer/stores/bots'
import { computerControl, type ComputerAct } from '@shared/computer-use'
import type { ActiveControl } from '@shared/control'
import {
  normalizeRemoteDesktopCoords,
  type RemoteDesktopMode,
  type RemoteDesktopModifier,
  type RemoteDesktopMouseButton,
} from '@shared/remote-desktop'
import type { ComputerUseView } from '@shared/thread'
import { ControlPointer } from '@renderer/components/control/control-pointer'
import { PillDock } from '@renderer/components/control/pill-dock'
import { SurfaceLight } from '@renderer/components/control/surface-light'
import { SurfacePill } from '@renderer/components/control/surface-pill'
import { useControlAgent } from '@renderer/components/control/use-control-agent'
import {
  PaneBody,
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PaneSpinner,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { useAppIcon } from '@renderer/features/session/app-icon'
import { useSessionView } from '@renderer/features/session/use-thread'
import { errorMessage, host } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { agentName } from '@renderer/stores/agents'
import {
  attachRemoteDesktopViewer,
  detachRemoteDesktopViewer,
  reconcileRemoteDesktopModifiers,
  reconnectRemoteDesktopSession,
  releaseRemoteDesktopInputs,
  remoteDesktopSessionKey,
  selectRemoteDesktopDisplay,
  sendRemoteDesktopInput,
  sendRemoteDesktopKeyEvent,
  setRemoteDesktopDocumentHidden,
  setRemoteDesktopMode,
  useRemoteDesktopSessionsStore,
} from '@renderer/stores/remote-desktop-sessions'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { openRemoteDesktop, panelSession } from '@renderer/stores/view'
import './computer-pane.css'

/** The real window's corner in points: macOS draws its windows rounder than the others. */
const WINDOW_RADIUS = isMac ? 14 : 8
const THUMBNAIL_MAX_WIDTH = 480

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
    return offscreen.toDataURL('image/jpeg', 0.72)
  } catch {
    return null
  }
}

type Capture =
  | { state: 'starting' }
  | { state: 'live'; stream: MediaStream }
  | { state: 'failed'; permission: boolean }

/**
 * The live picture of the window `windowId`, which main picks for the page: the window the
 * session holding the computer uses, and only it. It starts again when the agent moves to
 * another window, and stops when the pane closes.
 */
function useWindowCapture(windowId: number | null): { capture: Capture; retry: () => void } {
  const [capture, setCapture] = useState<Capture>({ state: 'starting' })
  const [attempt, setAttempt] = useState(0)
  const [shown, setShown] = useState({ windowId, attempt })
  if (shown.windowId !== windowId || shown.attempt !== attempt) {
    setShown({ windowId, attempt })
    setCapture({ state: 'starting' })
  }
  useEffect(() => {
    if (windowId === null) return
    let live = true
    let stream: MediaStream | null = null
    const fail = async () => {
      const status = await window.kettu.computer.status().catch(() => null)
      if (!live) return
      const recording = status?.screenRecording ?? null
      setCapture({ state: 'failed', permission: recording !== null && recording !== 'granted' })
    }
    navigator.mediaDevices
      .getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: false })
      .then((got) => {
        stream = got
        if (!live) {
          got.getTracks().forEach((track) => track.stop())
          return
        }
        // The window closed, or the app quit.
        got.getVideoTracks()[0]?.addEventListener('ended', () => void fail())
        setCapture({ state: 'live', stream: got })
      })
      .catch(() => void fail())
    return () => {
      live = false
      stream?.getTracks().forEach((track) => track.stop())
    }
  }, [windowId, attempt])
  return { capture, retry: () => setAttempt((n) => n + 1) }
}

/**
 * The video of the window, fitted to the stage and never past its own size, its corners rounded
 * as the real window's are. While the agent has the app, its light runs around the window and its
 * pointer goes where each action lands.
 */
function WindowVideo({
  stream,
  label,
  agent,
  act,
  pointer,
}: {
  stream: MediaStream
  label: string
  /** The agent has the app: its light and pointer show. */
  agent: boolean
  act: ComputerAct | null
  pointer: { id: string; name: string }
}) {
  const stage = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const [box, setBox] = useState<{ width: number; height: number; radius: number } | null>(null)

  useLayoutEffect(() => {
    const element = video.current
    const frame = stage.current
    if (!element || !frame) return
    element.srcObject = stream
    // The picture is the window's pixels: its size and its corner scale with it.
    const measure = () => {
      const { videoWidth, videoHeight } = element
      if (!videoWidth || !videoHeight) return
      const natural = videoWidth / devicePixelRatio
      const scale = Math.min(
        frame.clientWidth / natural,
        frame.clientHeight / (videoHeight / devicePixelRatio),
        1,
      )
      const width = Math.floor(natural * scale)
      const height = Math.floor((videoHeight / devicePixelRatio) * scale)
      const radius = Math.max(4, Math.round(WINDOW_RADIUS * scale * 10) / 10)
      setBox((last) =>
        last?.width === width && last.height === height && last.radius === radius
          ? last
          : { width, height, radius },
      )
    }
    const resizeDefer = createShellResizeDeferrer(frame, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(frame)
    element.addEventListener('loadedmetadata', measure)
    element.addEventListener('resize', measure)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
      element.removeEventListener('loadedmetadata', measure)
      element.removeEventListener('resize', measure)
      element.srcObject = null
    }
  }, [stream])

  const at =
    box && act && act.x !== null && act.y !== null
      ? { x: act.x * box.width, y: act.y * box.height }
      : null
  return (
    <div ref={stage} className="kp-cframe">
      <div
        className="kp-cwin-box"
        style={box ? { width: box.width, height: box.height, borderRadius: box.radius } : undefined}
      >
        <video
          ref={video}
          autoPlay
          muted
          playsInline
          aria-label={label}
          className="kp-cwin"
          style={{ borderRadius: box?.radius ?? WINDOW_RADIUS }}
        />
        <AnimatePresence>
          {agent && box && (
            <SurfaceLight
              key="light"
              placement="outside"
              act={act?.seq ?? 0}
              at={at}
              radius={box.radius}
            />
          )}
        </AnimatePresence>
        {agent && at && (
          <ControlPointer
            id={pointer.id}
            name={pointer.name}
            at={at}
            click={act?.kind === 'click' ? act.seq : 0}
          />
        )}
      </div>
    </div>
  )
}

/**
 * Embedded live watch and direct-takeover canvas for a paired remote computer.
 * Attaches to the global keep-alive `remote-desktop-sessions` pool in read-only `'view'` mode
 * while the agent operates, unlocks interactive `'control'` directly on the canvas on Take over
 * or `asks`, and hands off seamlessly to the full `RemoteDesktopViewer` without reconnecting.
 */
function RemoteScreenWatch({
  hostId,
  hostName,
  control,
  readOnly,
  act,
  pointer,
  onNudge,
  onOpenFull,
}: {
  hostId: string
  hostName: string
  control: ActiveControl
  readOnly: boolean
  act: ComputerAct | null
  pointer: { id: string; name: string }
  onNudge: () => void
  onOpenFull: () => void
}) {
  const { t } = useTranslation('session')
  const sessionKey = remoteDesktopSessionKey(hostId)
  const session = useRemoteDesktopSessionsStore((s) => s.byKey[sessionKey] ?? null)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canvasCtxRef = useRef<CanvasRenderingContext2D | null>(null)
  const imeRef = useRef<HTMLTextAreaElement | null>(null)
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null)
  const moveRafRef = useRef<number | null>(null)
  const pendingWheelRef = useRef<{ deltaX: number; deltaY: number; x: number; y: number } | null>(
    null,
  )
  const wheelRafRef = useRef<number | null>(null)
  const hasDrawnLiveFrameRef = useRef(false)
  const [box, setBox] = useState<{ width: number; height: number; radius: number } | null>(null)
  const [intrinsicSize, setIntrinsicSize] = useState<{ width: number; height: number } | null>(null)

  const interactive =
    !readOnly &&
    (control.kind === 'you' || control.kind === 'asks') &&
    session?.phase === 'live' &&
    session.mode === 'control'
  const interactiveRef = useRef(interactive)
  useEffect(() => {
    interactiveRef.current = interactive
  }, [interactive])

  const controlKindRef = useRef(control.kind)
  useEffect(() => {
    controlKindRef.current = control.kind
  }, [control.kind])

  const initialModeRef = useRef<RemoteDesktopMode>(
    !readOnly && (control.kind === 'you' || control.kind === 'asks') ? 'control' : 'view',
  )
  useEffect(() => {
    initialModeRef.current =
      !readOnly && (control.kind === 'you' || control.kind === 'asks') ? 'control' : 'view'
  }, [control.kind, readOnly])

  const drawFrameToCanvas = useCallback(
    (source: VideoFrame | ImageBitmap, width: number, height: number) => {
      const canvas = canvasRef.current
      if (!canvas) return
      hasDrawnLiveFrameRef.current = true
      if (width > 0 && height > 0 && (canvas.width !== width || canvas.height !== height)) {
        canvas.width = width
        canvas.height = height
        canvasCtxRef.current = null
        setIntrinsicSize((prev) =>
          prev?.width === width && prev.height === height ? prev : { width, height },
        )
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

  const resizeCanvas = useCallback((width: number, height: number) => {
    const canvas = canvasRef.current
    if (!canvas || width <= 0 || height <= 0) return
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
      canvasCtxRef.current = null
      setIntrinsicSize((prev) =>
        prev?.width === width && prev.height === height ? prev : { width, height },
      )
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

  // Attach to (or start) the global keep-alive Remote Desktop session on mount.
  useEffect(() => {
    hasDrawnLiveFrameRef.current = false
    const canvas = canvasRef.current
    const sink = {
      drawFrame: drawFrameToCanvas,
      resizeCanvas,
    }
    attachRemoteDesktopViewer(hostId, hostName, sink, { initialMode: initialModeRef.current })
    return () => {
      if (moveRafRef.current !== null) {
        cancelAnimationFrame(moveRafRef.current)
        moveRafRef.current = null
      }
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current)
        wheelRafRef.current = null
      }
      const thumbnail = hasDrawnLiveFrameRef.current ? captureCanvasThumbnail(canvas) : null
      detachRemoteDesktopViewer(hostId, thumbnail, sink)
    }
  }, [hostId, hostName, drawFrameToCanvas, resizeCanvas])

  // Pause video delivery while the window is hidden.
  useEffect(() => {
    const onVisibilityChange = () => setRemoteDesktopDocumentHidden(hostId, document.hidden)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [hostId])

  // Release any held remote keys/modifiers if the local window loses focus.
  useEffect(() => {
    const onWindowBlur = () => {
      if (interactiveRef.current) releaseRemoteDesktopInputs(hostId)
    }
    window.addEventListener('blur', onWindowBlur)
    return () => window.removeEventListener('blur', onWindowBlur)
  }, [hostId])

  // Keep viewer mode aligned with take-over / asks / hand-back transitions (including composer dock Done).
  const prevControlKindRef = useRef<ActiveControl['kind']>(control.kind)
  useEffect(() => {
    const prev = prevControlKindRef.current
    prevControlKindRef.current = control.kind
    if (!session || session.phase !== 'live') return
    if (!readOnly && (control.kind === 'you' || control.kind === 'asks')) {
      if (session.mode !== 'control') {
        void setRemoteDesktopMode(hostId, 'control')
      }
    } else if (control.kind === 'agent' && prev !== 'agent' && session.mode === 'control') {
      void setRemoteDesktopMode(hostId, 'view')
    }
  }, [control.kind, hostId, readOnly, session])

  const resolutionWidth = session?.resolution?.width ?? intrinsicSize?.width ?? 1600
  const resolutionHeight = session?.resolution?.height ?? intrinsicSize?.height ?? 1000

  useLayoutEffect(() => {
    const frame = stageRef.current
    if (!frame) return
    const measure = () => {
      if (frame.clientWidth <= 0 || frame.clientHeight <= 0) return
      const scale = Math.min(
        frame.clientWidth / resolutionWidth,
        frame.clientHeight / resolutionHeight,
      )
      const width = Math.max(1, Math.floor(resolutionWidth * scale))
      const height = Math.max(1, Math.floor(resolutionHeight * scale))
      const radius = Math.max(
        4,
        Math.min(WINDOW_RADIUS, Math.round(WINDOW_RADIUS * Math.min(width / 520, 1) * 10) / 10),
      )
      setBox((last) =>
        last?.width === width && last.height === height && last.radius === radius
          ? last
          : { width, height, radius },
      )
    }
    measure()
    const resizeDefer = createShellResizeDeferrer(frame, measure)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      measure()
    })
    observer.observe(frame)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [resolutionWidth, resolutionHeight])

  const flushPendingMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current)
      moveRafRef.current = null
    }
    const pt = pendingMoveRef.current
    pendingMoveRef.current = null
    if (pt && interactiveRef.current) {
      sendRemoteDesktopInput(hostId, { kind: 'mouseMove', x: pt.x, y: pt.y })
    }
  }, [hostId])

  const handlePointerMove = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || !interactiveRef.current) return
      const coords = normalizeRemoteDesktopCoords(
        canvas.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      )
      pendingMoveRef.current = coords
      if (moveRafRef.current === null) {
        moveRafRef.current = requestAnimationFrame(() => {
          moveRafRef.current = null
          const pt = pendingMoveRef.current
          pendingMoveRef.current = null
          if (pt && interactiveRef.current) {
            sendRemoteDesktopInput(hostId, { kind: 'mouseMove', x: pt.x, y: pt.y })
          }
        })
      }
    },
    [hostId],
  )

  const handlePointerDown = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      if (controlKindRef.current === 'agent') {
        onNudge()
        return
      }
      const canvas = canvasRef.current
      if (!canvas || !interactiveRef.current) return
      imeRef.current?.focus({ preventScroll: true })
      event.preventDefault()
      flushPendingMove()
      reconcileRemoteDesktopModifiers(hostId, event)
      const coords = normalizeRemoteDesktopCoords(
        canvas.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      )
      sendRemoteDesktopInput(hostId, {
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'down',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [flushPendingMove, hostId, onNudge],
  )

  const handlePointerUp = useCallback(
    (event: PointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || !interactiveRef.current) return
      event.preventDefault()
      flushPendingMove()
      reconcileRemoteDesktopModifiers(hostId, event)
      const coords = normalizeRemoteDesktopCoords(
        canvas.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      )
      sendRemoteDesktopInput(hostId, {
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'up',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [flushPendingMove, hostId],
  )

  const handleDoubleClick = useCallback(
    (event: MouseEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || !interactiveRef.current) return
      event.preventDefault()
      flushPendingMove()
      reconcileRemoteDesktopModifiers(hostId, event)
      const coords = normalizeRemoteDesktopCoords(
        canvas.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      )
      sendRemoteDesktopInput(hostId, {
        kind: 'mouseButton',
        button: mouseButtonOf(event.button),
        action: 'doubleClick',
        x: coords.x,
        y: coords.y,
        modifiers: modifiersOf(event),
      })
    },
    [flushPendingMove, hostId],
  )

  const handleWheel = useCallback(
    (event: WheelEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current
      if (!canvas || !interactiveRef.current) return
      event.preventDefault()
      const coords = normalizeRemoteDesktopCoords(
        canvas.getBoundingClientRect(),
        event.clientX,
        event.clientY,
      )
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
          const acc = pendingWheelRef.current
          pendingWheelRef.current = null
          if (acc && interactiveRef.current && (acc.deltaX !== 0 || acc.deltaY !== 0)) {
            sendRemoteDesktopInput(hostId, {
              kind: 'wheel',
              deltaX: acc.deltaX,
              deltaY: acc.deltaY,
              x: acc.x,
              y: acc.y,
            })
          }
        })
      }
    },
    [hostId],
  )

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!interactiveRef.current) return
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
        { captureShortcuts: false },
      )
      if (intercept) {
        event.preventDefault()
        event.stopPropagation()
      }
    },
    [hostId],
  )

  const handleKeyUp = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!interactiveRef.current) return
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
        { captureShortcuts: false },
      )
    },
    [hostId],
  )

  const handleStageBlur = useCallback(
    (event: FocusEvent<HTMLDivElement>) => {
      if (
        interactiveRef.current &&
        !event.currentTarget.contains(event.relatedTarget as Node | null)
      ) {
        releaseRemoteDesktopInputs(hostId)
      }
    },
    [hostId],
  )

  const handleCompositionEnd = useCallback(
    (event: CompositionEvent<HTMLTextAreaElement>) => {
      const text = event.data
      if (imeRef.current) imeRef.current.value = ''
      if (text && interactiveRef.current) {
        sendRemoteDesktopInput(hostId, { kind: 'text', text })
      }
    },
    [hostId],
  )

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (!interactiveRef.current) return
      const text = event.clipboardData.getData('text/plain')
      if (!text) return
      event.preventDefault()
      sendRemoteDesktopInput(hostId, { kind: 'text', text })
    },
    [hostId],
  )

  const retryConnect = useCallback(() => {
    reconnectRemoteDesktopSession(hostId, hostName, { initialMode: initialModeRef.current })
  }, [hostId, hostName])

  const phase = session?.phase ?? 'connecting'
  const showErrorState = phase === 'error' || phase === 'closed'
  const showConnecting = !showErrorState && !session?.hasFirstFrame && !session?.lastFrameDataUrl
  const at =
    box && act && act.x !== null && act.y !== null
      ? { x: act.x * box.width, y: act.y * box.height }
      : null

  return (
    <div
      ref={stageRef}
      className="kp-cframe"
      onKeyDown={handleKeyDown}
      onKeyUp={handleKeyUp}
      onBlur={handleStageBlur}
    >
      <textarea
        ref={imeRef}
        className="kp-cwin-ime"
        aria-hidden
        tabIndex={-1}
        onCompositionEnd={handleCompositionEnd}
        onPaste={handlePaste}
      />
      {showErrorState ? (
        <PaneEmpty
          icon={<PaneIcon icon={ComputerIcon} size={20} />}
          title={
            phase === 'error'
              ? session?.viewerError?.officialRelayRestricted
                ? t('computerPane.remoteRelayBlocked', { host: hostName })
                : t('computerPane.failed')
              : t('computerPane.remoteTitle', { agent: pointer.name, host: hostName })
          }
          text={
            phase === 'error' && !session?.viewerError?.officialRelayRestricted
              ? (session?.viewerError?.message ?? t('computerPane.remoteHint', { host: hostName }))
              : t('computerPane.remoteHint', { host: hostName })
          }
        >
          <span className="flex gap-1.5">
            <button type="button" className="kp-btn" onClick={retryConnect}>
              {t('computerPane.retry')}
            </button>
            <button type="button" className="kp-btn" onClick={onOpenFull}>
              {t('computerPane.openRemoteDesktop')}
            </button>
          </span>
        </PaneEmpty>
      ) : (
        <div
          className="kp-cwin-box"
          style={
            box ? { width: box.width, height: box.height, borderRadius: box.radius } : undefined
          }
        >
          <canvas
            ref={canvasRef}
            aria-label={hostName}
            className={interactive ? 'kp-cwin kp-cwin--interactive' : 'kp-cwin'}
            style={{ borderRadius: box?.radius ?? WINDOW_RADIUS }}
            onPointerMove={handlePointerMove}
            onPointerDown={handlePointerDown}
            onPointerUp={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            onWheel={handleWheel}
            onContextMenu={(event) => {
              if (interactiveRef.current) event.preventDefault()
            }}
          />
          {showConnecting && (
            <div className="kp-cwin-overlay">
              <PaneEmpty
                icon={<PaneSpinner />}
                title={t('computerPane.remoteConnecting', { host: hostName })}
              />
            </div>
          )}
          <AnimatePresence>
            {control.kind === 'agent' && box && (
              <SurfaceLight
                key="light"
                placement="outside"
                act={act?.seq ?? 0}
                at={at}
                radius={box.radius}
              />
            )}
          </AnimatePresence>
          {!showConnecting && control.kind === 'agent' && at && (
            <ControlPointer
              id={pointer.id}
              name={pointer.name}
              at={at}
              click={act?.kind === 'click' ? act.seq : 0}
            />
          )}
        </div>
      )}
    </div>
  )
}

/**
 * The side panel's Computer pane: the one window the session's agent uses, live, and nothing else
 * of the screen — or an embedded live Remote Desktop watch/takeover view when the agent operates
 * a paired remote computer.
 */
export default function ComputerPane({ panel }: { panel: string }) {
  const { t } = useTranslation('session')
  const sessionId = panelSession(panel)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const session = useSessionView(sessionId ?? '')
  const hostId = summary ? hostOfSession(summary) : null
  const agent = summary ? agentName(summary.agentId, hostId) : ''
  const view: ComputerUseView | null = session?.computer ?? null
  const remoteHost = view?.remoteHost ?? null
  const windowId = hostId === null && !remoteHost && view?.window ? view.window.id : null
  const { capture, retry } = useWindowCapture(windowId)
  const [showError, setShowError] = useState<string | null>(null)
  const [nudge, setNudge] = useState(0)
  const icon = useAppIcon(!remoteHost ? (view?.appPath ?? null) : null)
  const app = view?.app ?? null
  const activeControl = view ? computerControl(view.control, view.ask) : null
  const paused = activeControl?.kind === 'you' || activeControl?.kind === 'asks'
  const readOnly = useBotWorkReadOnly(summary)
  const controlAgent = useControlAgent(summary?.agentId ?? null, hostId)
  const { t: tc } = useTranslation('control')
  const rdSession = useRemoteDesktopSessionsStore((s) =>
    remoteHost ? (s.byKey[remoteDesktopSessionKey(remoteHost.hostId)] ?? null) : null,
  )

  const control = (method: 'computer.takeOver' | 'computer.handBack') => {
    if (!sessionId || readOnly) return
    setShowError(null)
    host(method, { sessionId }).catch((error: unknown) => setShowError(errorMessage(error)))
  }

  const takeOver = () => {
    if (!sessionId || readOnly) return
    control('computer.takeOver')
    if (remoteHost) void setRemoteDesktopMode(remoteHost.hostId, 'control')
  }

  const handBack = () => {
    if (!sessionId || readOnly) return
    if (remoteHost) void setRemoteDesktopMode(remoteHost.hostId, 'view')
    control('computer.handBack')
  }

  const stop = () => {
    if (!sessionId || readOnly) return
    setShowError(null)
    host('computer.stop', { sessionId }).catch((error: unknown) =>
      setShowError(errorMessage(error)),
    )
  }

  const show = () => {
    if (!sessionId) return
    setShowError(null)
    host('computer.show', { sessionId }).catch((error: unknown) =>
      setShowError(errorMessage(error)),
    )
  }

  let body: ReactNode
  if (hostId !== null) {
    body = (
      <PaneEmpty
        icon={<PaneIcon icon={ComputerIcon} size={20} />}
        title={t('computerPane.elsewhere')}
      />
    )
  } else if (!view || !activeControl) {
    body = (
      <PaneEmpty
        icon={<PaneIcon icon={ComputerIcon} size={20} />}
        title={t('computerPane.idle', { agent })}
        text={t('computerPane.idleHint')}
      />
    )
  } else if (remoteHost) {
    body = (
      <RemoteScreenWatch
        hostId={remoteHost.hostId}
        hostName={remoteHost.hostName}
        control={activeControl}
        readOnly={readOnly}
        act={view.act ?? null}
        pointer={{ id: sessionId ?? '', name: agent }}
        onNudge={() => setNudge((n) => n + 1)}
        onOpenFull={() => openRemoteDesktop(remoteHost.hostId, remoteHost.hostName)}
      />
    )
  } else if (!view.window) {
    body =
      view.surface === 'screen' ? (
        <PaneEmpty
          icon={<PaneIcon icon={ComputerIcon} size={20} />}
          title={app ?? t('computerPane.title')}
          text={t('computerPane.note', { agent })}
        />
      ) : (
        <PaneEmpty
          icon={<PaneIcon icon={ComputerIcon} size={20} />}
          title={t('computerPane.noWindow', { agent })}
          text={t('computerPane.noWindowHint')}
        />
      )
  } else if (capture.state === 'starting') {
    body = <PaneEmpty icon={<PaneSpinner />} title={t('computerPane.starting')} />
  } else if (capture.state === 'failed') {
    body = capture.permission ? (
      <PaneEmpty
        icon={<PaneIcon icon={ComputerIcon} size={20} />}
        title={t('computerPane.noPermission')}
        text={t('computerPane.noPermissionHint')}
      >
        <button
          type="button"
          className="kp-btn"
          onClick={() => void window.kettu.computer.requestPermission('screen-recording')}
        >
          {t('computerPane.allow')}
        </button>
      </PaneEmpty>
    ) : (
      <PaneEmpty
        icon={<PaneIcon icon={ComputerIcon} size={20} />}
        title={t('computerPane.failed')}
        text={t('computerPane.hiddenHint')}
      >
        <span className="flex gap-1.5">
          <button type="button" className="kp-btn" onClick={show}>
            {app ? t('computerPane.show', { app }) : t('computerPane.showApp')}
          </button>
          <button type="button" className="kp-btn" onClick={retry}>
            {t('computerPane.retry')}
          </button>
        </span>
      </PaneEmpty>
    )
  } else {
    body = (
      <WindowVideo
        stream={capture.stream}
        label={view.window.title ?? app ?? ''}
        agent={!paused}
        act={view.act ?? null}
        pointer={{ id: sessionId ?? '', name: agent }}
      />
    )
  }

  return (
    <PaneBody data-computer-panel="">
      <PaneContext
        tools={
          view && hostId === null ? (
            <>
              {remoteHost && rdSession && rdSession.displays.length > 1 && (
                <span className="kp-cdisplays">
                  {rdSession.displays.map((display) => (
                    <button
                      key={display.index}
                      type="button"
                      className="kp-cdisplay-btn"
                      data-active={
                        display.index === rdSession.activeDisplayIndex ? 'true' : undefined
                      }
                      aria-label={t('computerPane.remoteDisplayLabel', {
                        index: display.index + 1,
                      })}
                      onClick={() =>
                        void selectRemoteDesktopDisplay(remoteHost.hostId, display.index)
                      }
                    >
                      {display.index + 1}
                    </button>
                  ))}
                </span>
              )}
              {!remoteHost && view.window && (
                <PanelButton
                  label={app ? t('computerPane.show', { app }) : t('computerPane.showApp')}
                  onClick={show}
                >
                  <PaneIcon icon={LinkSquare02Icon} />
                </PanelButton>
              )}
              {remoteHost && (
                <PanelButton
                  label={t('computerPane.openRemoteDesktop')}
                  onClick={() => openRemoteDesktop(remoteHost.hostId, remoteHost.hostName)}
                >
                  <PaneIcon icon={LinkSquare02Icon} />
                </PanelButton>
              )}
              {!readOnly && (
                <>
                  <PanelButton
                    label={
                      activeControl?.kind === 'asks'
                        ? tc('actions.done')
                        : paused
                          ? tc('actions.handBack')
                          : tc('actions.takeOver')
                    }
                    pressed={paused}
                    onClick={() => (paused ? handBack() : takeOver())}
                  >
                    <PaneIcon icon={Cursor02Icon} />
                  </PanelButton>
                  <PanelButton
                    label={t('computerBar.stopLabel')}
                    className="kp-tool--stop"
                    onClick={stop}
                  >
                    <PaneIcon icon={StopIcon} />
                  </PanelButton>
                </>
              )}
            </>
          ) : undefined
        }
      >
        {view && remoteHost ? (
          <span className="kp-cph">
            <PaneIcon icon={ComputerIcon} />
            <b>{remoteHost.hostName}</b>
            {app && <span>{app}</span>}
            {rdSession?.phase === 'live' && rdSession.hasFirstFrame && (
              <span className="kp-cph__live" data-paused={paused || undefined}>
                <i />
                {paused ? t('computerPane.paused') : t('computerPane.live')}
              </span>
            )}
          </span>
        ) : view && app ? (
          <span className="kp-cph">
            {icon ? (
              <img src={icon} alt="" className="kp-cph__icon" draggable={false} />
            ) : (
              <PaneIcon icon={DashboardSquare01Icon} />
            )}
            <b>{app}</b>
            {view.window?.title && view.window.title !== app && <span>{view.window.title}</span>}
            {view.window && capture.state === 'live' && (
              <span className="kp-cph__live" data-paused={paused || undefined}>
                <i />
                {paused ? t('computerPane.paused') : t('computerPane.live')}
              </span>
            )}
          </span>
        ) : (
          <span className="kp-ctx__place">
            <b>{t('computerPane.title')}</b>
          </span>
        )}
      </PaneContext>
      <div className="kp-body">
        {showError && (
          <p role="alert" className="kp-alert">
            {showError}
          </p>
        )}
        <div className="kp-cstage" data-control={activeControl?.kind ?? 'idle'}>
          {body}
          <PillDock kind="computer" className="kp-cpill">
            <AnimatePresence>
              {view && activeControl && hostId === null && (
                <SurfacePill
                  key="pill"
                  control={activeControl}
                  agent={controlAgent}
                  agentName={agent}
                  scope={remoteHost ? remoteHost.hostName : tc('scope.app')}
                  nudge={nudge}
                  readOnly={readOnly}
                  onTakeOver={takeOver}
                  onHandBack={handBack}
                  onDone={handBack}
                />
              )}
            </AnimatePresence>
          </PillDock>
        </div>
        {view && hostId === null && (
          <p className="kp-cnote">
            <PaneIcon icon={ViewIcon} size={13} />
            {remoteHost
              ? !readOnly && (activeControl?.kind === 'you' || activeControl?.kind === 'asks')
                ? t('computerPane.remoteInteractiveNote', { host: remoteHost.hostName })
                : t('computerPane.remoteWatchNote', { host: remoteHost.hostName })
              : t('computerPane.note', { agent })}
          </p>
        )}
      </div>
    </PaneBody>
  )
}
