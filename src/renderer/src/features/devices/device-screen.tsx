import {
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type WheelEvent,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { ActiveControl, ControlPoint } from '@shared/control'
import type {
  DeviceFrame as Frame,
  DeviceInfo,
  DeviceInput,
  DeviceOrientation,
  DeviceScreen as Screen,
} from '@shared/device-host'
import {
  StillScreenController,
  type DeviceStreamMode,
  type DeviceStreamSnapshot,
  type DeviceStreamState,
} from '@shared/device-pane-state'
import type { TabWindowShape } from '@shared/tab-window'
import { closeVideoDecoder, teardownVideoStream } from '@shared/video-decoder'
import { RefreshIcon } from '@hugeicons/core-free-icons'
import { Button } from '@renderer/components/affect/button'
import { AnimatePresence } from 'motion/react'
import { HeldBubble } from '@renderer/components/control/held-bubble'
import { SurfaceLight } from '@renderer/components/control/surface-light'
import { useHeldBubble } from '@renderer/components/control/use-held-bubble'
import { toast } from '@renderer/components/ui/toast'
import { PaneIcon, PaneSpinner } from '@renderer/features/shell/panel-button'
import { SHEET_INSIDE_RADIUS } from '@renderer/features/shell/sheet'
import { errorCode, errorMessage } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { setDeviceStream } from '@renderer/stores/devices'
import { shareCanvas } from './device-capture'
import { DeviceFrame, type DeviceAgentActs } from './device-frame'
import { shownSize } from './device-layout'

/** Keys that are not text: sent by their code, the rest arrives as text through the field. */
const KEY_CODES = new Set([
  'Enter',
  'NumpadEnter',
  'Backspace',
  'Delete',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
])

const FRAME_US = 16_667
/** Without hardware decoding, as on a page opened over plain http, a picture this often. */
const STILL_EVERY_MS = 1_000
const NO_ROOM = { width: 0, height: 0 }
/** The corners of a window's sheet over the hardware buttons, which the light follows. */
const OWN_RADIUS = `${SHEET_INSIDE_RADIUS} ${SHEET_INSIDE_RADIUS} 0 0`

function canDecodeVideo(): boolean {
  return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined'
}

function avcCodec(description: Uint8Array): string {
  const hex = (byte: number): string => byte.toString(16).padStart(2, '0')
  return `avc1.${hex(description[1] ?? 0x42)}${hex(description[2] ?? 0xe0)}${hex(description[3] ?? 0x1e)}`
}

/** Why the host refused a request, in the user's language when it is the session check. */
function refusal(reason: unknown): string {
  return errorCode(reason) === 'forbidden'
    ? i18n.t('devices:screen.forbidden')
    : errorMessage(reason)
}

function send(
  deviceId: string,
  sessionId: string,
  input: DeviceInput,
  failed: (reason: unknown) => void,
): void {
  void window.kettu.devices.request('devices.input', { deviceId, sessionId, input }).catch(failed)
}

/**
 * One device's live screen: the host's encoded frames decoded on the GPU and drawn to a canvas,
 * acknowledged as they are drawn, with the pointer as a finger and the keyboard as the device's.
 * While a turn uses the device, the user's taps and keys are held back, with the bubble at a tap,
 * and the agent's actions show around and on it.
 */
export function DeviceScreen({
  device,
  sessionId,
  control,
  agentName,
  readOnly = false,
  onHeld,
  onTakeOver,
  onShape,
}: {
  device: DeviceInfo
  /** The session whose pane shows the device; the host serves it to that session alone. */
  sessionId: string
  /** Who uses it in a turn now; null when no turn does. */
  control: ActiveControl | null
  agentName: string
  /** Watch-only Bot work session: keep the live screen stream but block all input. */
  readOnly?: boolean
  /** Input the turn held back, for the pill to bob. */
  onHeld: () => void
  onTakeOver: () => void
  /**
   * In a window of its own, whose edge an agent's light goes along: hears the proportions the
   * window keeps, once the device shows and each time it turns.
   */
  onShape?: (shape: TabWindowShape) => void
}) {
  const { t } = useTranslation('devices')
  const { t: tc } = useTranslation('control')
  const holds = control?.kind === 'agent'
  const blocksInput = holds || readOnly
  const bubble = useHeldBubble()
  const { clear: clearBubble } = bubble
  const lastWheelHeldAt = useRef(0)
  useEffect(() => {
    if (!blocksInput) {
      lastWheelHeldAt.current = 0
      clearBubble()
    }
  }, [blocksInput, clearBubble])
  const [acts, setActs] = useState<{ count: number; at: ControlPoint | null }>({
    count: 0,
    at: null,
  })
  const canvas = useRef<HTMLCanvasElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const videoCapable = canDecodeVideo()
  const streamMode: DeviceStreamMode = videoCapable ? 'video' : 'screenshot'
  const [stream, setStream] = useState<{ state: DeviceStreamState; error: string | null }>({
    state: 'starting',
    error: null,
  })
  // Counts Reconnect presses, each of which watches the device again.
  const [attempt, setAttempt] = useState(0)
  const [drawn, setDrawn] = useState(false)
  const drawnRef = useRef(false)
  const targetRef = useRef<{ id: string; sessionId: string }>({ id: device.id, sessionId })
  const [focused, setFocused] = useState(false)
  const pointer = useRef<{ id: number; pinch: boolean } | null>(null)
  const box = useRef<HTMLDivElement>(null)
  // Where the user's finger landed, each a ripple for a moment.
  const [taps, setTaps] = useState<{ id: number; x: number; y: number }[]>([])
  const tapId = useRef(0)
  const [picture, setPicture] = useState<{ width: number; height: number }>(() =>
    device.platform === 'ios' ? { width: 1179, height: 2556 } : { width: 1080, height: 2400 },
  )
  const [orientation, setOrientation] = useState<DeviceOrientation>('portrait')
  // Undefined until the host answers; a simulator's frame comes once its stream runs.
  const [frame, setFrame] = useState<Frame | null | undefined>(undefined)
  const [room, setRoom] = useState<{ width: number; height: number } | null>(null)
  const id = device.id
  const ownFrame = device.platform === 'ios' && device.kind === 'simulator'
  const ready = room !== null && (!ownFrame || frame !== undefined)

  // The pane's head and tab say how the stream is doing, and its Record takes this canvas.
  useEffect(() => {
    const switched = targetRef.current.id !== id || targetRef.current.sessionId !== sessionId
    setDeviceStream(
      id,
      switched
        ? { state: 'starting', error: null, drawn: false, mode: streamMode }
        : { ...stream, drawn, mode: streamMode },
    )
  }, [id, sessionId, stream, drawn, streamMode])
  useEffect(() => (canvas.current ? shareCanvas(id, canvas.current) : undefined), [id])

  // The device keeps its aspect ratio inside whatever room the pane gives it.
  useEffect(() => {
    const element = box.current
    if (!element) return
    const measure = (): void => {
      const { width, height } = element.getBoundingClientRect()
      if (width > 0 && height > 0) setRoom({ width, height })
    }
    measure()
    const observer = new ResizeObserver(() => {
      measure()
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (targetRef.current.id !== id || targetRef.current.sessionId !== sessionId) {
      targetRef.current = { id, sessionId }
      drawnRef.current = false
      setDrawn(false)
      setStream({ state: 'starting', error: null })
    }
    let decoder: VideoDecoder | null = null
    let screen: Screen | null = null
    let description: Uint8Array | null = null
    let waitingKey = true
    let timestamp = 0
    let drewFrame = false
    let ackSeq = 0
    let ackQueued = false
    let closed = false
    let framed = false

    const loadFrame = (): void => {
      if (framed) return
      framed = true
      window.kettu.devices
        .request('devices.frame', { deviceId: id, sessionId })
        .then((result) => {
          if (!closed) setFrame(result.frame)
        })
        .catch(() => {
          if (!closed) setFrame(null)
        })
    }

    const draw = (source: CanvasImageSource, width: number, height: number): boolean => {
      const element = canvas.current
      if (!element) return false
      if (element.width !== width || element.height !== height) {
        element.width = width
        element.height = height
        setPicture({ width, height })
      }
      element.getContext('2d')?.drawImage(source, 0, 0, width, height)
      return true
    }

    const ack = (seq: number): void => {
      ackSeq = Math.max(ackSeq, seq)
      if (ackQueued) return
      ackQueued = true
      // Not a frame callback: a window out of front paints nothing but still decodes.
      setTimeout(() => {
        ackQueued = false
        if (!closed) {
          void window.kettu.devices
            .request('devices.ack', { deviceId: id, sessionId, seq: ackSeq })
            .catch(() => undefined)
        }
      }, 0)
    }

    const closeDecoder = (): void => {
      const current = decoder
      decoder = null
      closeVideoDecoder(current)
    }

    const configure = (): void => {
      if (closed || !description || !videoCapable) return
      const codec = screen?.codec ?? avcCodec(description)
      closeDecoder()
      const next = new VideoDecoder({
        output: (frame) => {
          if (closed || decoder !== next) {
            frame.close()
            return
          }
          const painted = draw(frame, frame.displayWidth, frame.displayHeight)
          frame.close()
          if (painted && !drewFrame) {
            drewFrame = true
            drawnRef.current = true
            setDrawn(true)
          }
        },
        error: (reason) => {
          if (decoder !== next) return
          decoder = null
          if (closed) return
          setStream((now) => ({ ...now, error: reason.message }))
          waitingKey = true
          configure()
        },
      })
      decoder = next
      try {
        next.configure({
          codec,
          description,
          optimizeForLatency: true,
          hardwareAcceleration: 'prefer-hardware',
        })
      } catch (reason) {
        if (decoder === next) decoder = null
        closeVideoDecoder(next)
        setStream((now) => ({ ...now, error: errorMessage(reason) }))
      }
      waitingKey = true
    }

    const unsubscribe = window.kettu.devices.onEvent((event) => {
      if (closed || !('deviceId' in event) || event.deviceId !== id) return
      if (event.type === 'device.act') {
        setActs((last) => ({ count: last.count + 1, at: event.at }))
        return
      }
      if (event.type === 'device.screen') {
        const changed = event.screen.codec !== screen?.codec
        screen = event.screen
        setOrientation(event.screen.orientation)
        if (videoCapable && changed && description) configure()
        return
      }
      if (!videoCapable) return
      if (event.type === 'device.stream') {
        setStream({ state: event.state, error: event.error ?? null })
      } else if (event.type === 'device.frame') {
        const data = new Uint8Array(event.data)
        if (event.kind === 'seed') {
          if (!drewFrame) {
            void createImageBitmap(new Blob([data], { type: 'image/jpeg' }))
              .then((bitmap) => {
                try {
                  if (!closed && !drewFrame) draw(bitmap, bitmap.width, bitmap.height)
                } finally {
                  bitmap.close()
                }
              })
              .catch(() => undefined)
          }
          ack(event.seq)
          return
        }
        if (event.kind === 'description') {
          description = data
          configure()
          ack(event.seq)
          return
        }
        if (!decoder || decoder.state !== 'configured') return ack(event.seq)
        if (waitingKey && event.kind !== 'key') return ack(event.seq)
        waitingKey = false
        timestamp += FRAME_US
        try {
          decoder.decode(
            new EncodedVideoChunk({
              type: event.kind === 'key' ? 'key' : 'delta',
              timestamp,
              data,
            }),
          )
        } catch {
          waitingKey = true
        }
        setStream((now) => (now.state === 'live' ? now : { ...now, state: 'live' }))
        ack(event.seq)
      }
    })

    // The browser gives no decoder: screenshots instead, which take no stream at all.
    if (!videoCapable) {
      const controller = new StillScreenController({
        deviceId: id,
        sessionId,
        initialDrawn: drawnRef.current,
      })
      let stills: ReturnType<typeof setInterval> | null = null

      const stopPolling = (): void => {
        if (!stills) return
        clearInterval(stills)
        stills = null
      }

      const startPolling = (): void => {
        if (closed || stills) return
        stills = setInterval(still, STILL_EVERY_MS)
      }

      const applySnapshot = (snapshot: DeviceStreamSnapshot): void => {
        setStream((now) =>
          now.state === snapshot.state && now.error === snapshot.error
            ? now
            : { state: snapshot.state, error: snapshot.error },
        )
        if (snapshot.drawn && !drawnRef.current) {
          drawnRef.current = true
          setDrawn(true)
        }
      }

      const still = (): void => {
        const token = controller.beginRequest()
        if (!token) return
        void window.kettu.devices
          .request('devices.screenshot', { deviceId: token.deviceId, sessionId: token.sessionId })
          .then(async ({ png }) => {
            if (closed || !controller.canApplyFrame(token)) return
            const bitmap = await createImageBitmap(new Blob([png], { type: 'image/png' }))
            try {
              if (closed || !controller.canApplyFrame(token)) return
              if (!draw(bitmap, bitmap.width, bitmap.height)) return
              const outcome = controller.commitDrawn(token)
              if (!outcome.accepted) return
              loadFrame()
              applySnapshot(outcome.snapshot)
              if (outcome.resumePolling) startPolling()
            } finally {
              bitmap.close()
            }
          })
          .catch((reason: unknown) => {
            if (closed) return
            const terminal = errorCode(reason) === 'forbidden'
            const outcome = controller.recordFailure(token, refusal(reason), { terminal })
            if (!outcome.accepted) return
            if (outcome.stopPolling) stopPolling()
            applySnapshot(outcome.snapshot)
          })
      }

      still()
      startPolling()
      return () => {
        closed = true
        controller.dispose()
        try {
          unsubscribe()
        } finally {
          stopPolling()
        }
      }
    }

    const watch = (): void => {
      if (closed) return
      window.kettu.devices
        .request('devices.watch', { deviceId: id, sessionId })
        .then((result) => {
          if (closed) return
          if (result.screen) {
            screen = result.screen
            setOrientation(result.screen.orientation)
          }
          loadFrame()
        })
        .catch((reason: unknown) => {
          if (closed) return
          setStream({ state: 'error', error: refusal(reason) })
        })
    }
    watch()
    // A device host that restarted knows no watcher: watch again once its port is back.
    let lost = false
    const stopConnection = window.kettu.devices.onConnection((connection) => {
      if (closed) return
      if (connection !== 'connected') lost = true
      else if (lost) {
        lost = false
        waitingKey = true
        watch()
      }
    })
    const stopRestarted = window.kettu.devices.onEvent((event) => {
      if (closed) return
      if (event.type === 'devices.restarted') {
        waitingKey = true
        watch()
      }
    })

    return () => {
      closed = true
      const current = decoder
      decoder = null
      teardownVideoStream({
        unsubscribe,
        stopConnection,
        stopRestarted,
        decoder: current,
        unwatch: () => {
          void window.kettu.devices
            .request('devices.unwatch', { deviceId: id, sessionId })
            .catch(() => undefined)
        },
      })
    }
  }, [id, sessionId, attempt, videoCapable])

  // Input the host refuses means the stream is gone, unless a single text input failed.
  const inputFailed = (reason: unknown): void => {
    const detail = (reason as { data?: { reason?: unknown } } | null)?.data?.reason
    if (detail === 'text_input_failed') {
      toast(errorMessage(reason))
      return
    }
    if (detail === 'stopped') return
    setStream((now) =>
      now.state === 'live' || (now.state === 'ready' && errorCode(reason) === 'forbidden')
        ? { state: 'error', error: refusal(reason) }
        : now,
    )
  }

  const point = (event: PointerEvent<HTMLCanvasElement> | WheelEvent<HTMLCanvasElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const clamp = (value: number): number => Math.min(1, Math.max(0, value))
    return {
      x: clamp((event.clientX - rect.left) / rect.width),
      y: clamp((event.clientY - rect.top) / rect.height),
    }
  }

  const fingers = device.platform === 'android' || device.kind === 'physical'

  const touch = (event: PointerEvent<HTMLCanvasElement>, phase: 'begin' | 'move' | 'end'): void => {
    const { x, y } = point(event)
    send(id, sessionId, { type: 'touch', phase, x, y, finger: 0 }, inputFailed)
    // Option and a drag pinch: a second finger mirrored around the screen's center.
    if (pointer.current?.pinch) {
      send(id, sessionId, { type: 'touch', phase, x: 1 - x, y: 1 - y, finger: 1 }, inputFailed)
    }
  }

  /** Input the turn holds back: the pill bobs, and a tap gets the bubble where it landed. */
  const held = (at: ControlPoint | null): void => {
    bubble.held(at)
    onHeld()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.metaKey || event.ctrlKey) return
    if (KEY_CODES.has(event.code)) {
      event.preventDefault()
      if (blocksInput) {
        if (!event.repeat) held(null)
        return
      }
      send(id, sessionId, { type: 'key', phase: 'down', code: event.code }, inputFailed)
    }
  }

  const onKeyUp = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || event.metaKey || event.ctrlKey) return
    if (KEY_CODES.has(event.code) && !blocksInput)
      send(id, sessionId, { type: 'key', phase: 'up', code: event.code }, inputFailed)
  }

  const flushText = (): void => {
    const element = field.current
    if (!element || !element.value) return
    if (blocksInput) held(null)
    else send(id, sessionId, { type: 'text', text: element.value }, inputFailed)
    element.value = ''
  }

  const reconnect = (): void => {
    setStream({ state: 'starting', error: null })
    setAttempt((n) => n + 1)
  }
  const ended = stream.state === 'stopped' || stream.state === 'error'
  // A simulator's frame can take seconds the first time its model's pictures are drawn. A stream
  // that ended says so over its last picture, which stays; a reconnect waits over it too. One
  // that never showed a picture is the pane's to tell, in the screen's place.
  const status =
    ended && !drawn ? null : ended ? (
      <>
        {!videoCapable && stream.error && (
          <code className="kp-device-reason px-3">{stream.error}</code>
        )}
        <Button
          variant="secondary"
          size="sm"
          icon={<PaneIcon icon={RefreshIcon} size={14} />}
          title={stream.error ?? t('screen.stopped', { name: device.name })}
          onClick={reconnect}
        >
          {videoCapable ? t('actions.reconnect') : t('actions.retry')}
        </Button>
      </>
    ) : drawn && ready && !(attempt > 0 && stream.state === 'starting') ? null : (
      <>
        <PaneSpinner />
        <span>{t('screen.starting')}</span>
      </>
    )

  const inRoom = (event: PointerEvent<HTMLElement>): ControlPoint | null => {
    const room = box.current?.getBoundingClientRect()
    return room ? { x: event.clientX - room.left, y: event.clientY - room.top } : null
  }

  const ripple = (event: PointerEvent<HTMLCanvasElement>): void => {
    const at = inRoom(event)
    if (!at) return
    const id = ++tapId.current
    setTaps((all) => [...all, { id, ...at }])
    setTimeout(() => setTaps((all) => all.filter((tap) => tap.id !== id)), 700)
  }

  const own = onShape !== undefined
  const agent: DeviceAgentActs | null = control
    ? { light: control.kind === 'agent' && !own, act: acts.count, at: acts.at }
    : null

  const report = useEffectEvent((shape: TabWindowShape) => onShape?.(shape))
  const shown = shownSize(frame ?? null, picture, orientation)
  const shaped = own && ready && drawn
  const beside = shaped ? Math.round(window.innerWidth - room.width) : 0
  const above = shaped ? Math.round(window.innerHeight - room.height) : 0
  useEffect(() => {
    if (!shaped) return
    report({
      width: shown.width,
      height: shown.height,
      around: { width: beside, height: above },
    })
  }, [shaped, shown.width, shown.height, beside, above])

  return (
    <div className="kp-device-screen">
      <AnimatePresence>
        {own && room && control?.kind === 'agent' && (
          <SurfaceLight
            key="light"
            act={acts.count}
            at={acts.at && { x: acts.at.x * room.width, y: acts.at.y * room.height }}
            radius={OWN_RADIUS}
          />
        )}
      </AnimatePresence>
      <div ref={box} className="kp-device-screen__room">
        <DeviceFrame
          className={ready ? undefined : 'invisible'}
          frame={frame ?? null}
          picture={picture}
          orientation={orientation}
          room={room ?? NO_ROOM}
          focused={focused}
          agent={agent}
          onButton={(name, phase) => {
            if (!blocksInput) send(id, sessionId, { type: 'frameButton', name, phase }, inputFailed)
            else if (phase === 'down') held(null)
          }}
        >
          <canvas
            ref={canvas}
            width={device.platform === 'ios' ? 1179 : 1080}
            height={device.platform === 'ios' ? 2556 : 2400}
            aria-label={t('screen.label', { name: device.name })}
            className="block size-full touch-none select-none"
            onPointerDown={(event) => {
              // The mouse down that follows would move focus off the keyboard field.
              event.preventDefault()
              if (blocksInput) {
                if (event.button === 0) held(inRoom(event))
                return
              }
              event.currentTarget.setPointerCapture(event.pointerId)
              pointer.current = { id: event.pointerId, pinch: fingers && event.altKey }
              touch(event, 'begin')
              ripple(event)
              field.current?.focus()
            }}
            onPointerMove={(event) => {
              if (!blocksInput && pointer.current?.id === event.pointerId) touch(event, 'move')
            }}
            onPointerUp={(event) => {
              if (pointer.current?.id !== event.pointerId) return
              touch(event, 'end')
              pointer.current = null
            }}
            onPointerCancel={(event) => {
              if (pointer.current?.id !== event.pointerId) return
              touch(event, 'end')
              pointer.current = null
            }}
            onWheel={(event) => {
              if (blocksInput) {
                // Agent 接管或只读观看期间拦截滚轮并按节流周期抖动胶囊提示。
                if (event.deltaX !== 0 || event.deltaY !== 0) {
                  const now = Date.now()
                  if (now - lastWheelHeldAt.current >= 700) {
                    lastWheelHeldAt.current = now
                    held(null)
                  }
                }
                return
              }
              const { x, y } = point(event)
              send(
                id,
                sessionId,
                { type: 'scroll', x, y, dx: event.deltaX, dy: event.deltaY },
                inputFailed,
              )
            }}
          />
          {ready && status && (
            <div
              className="kp-device-screen__status"
              data-on-screen=""
              data-over-picture={drawn || undefined}
              data-lost={ended || undefined}
            >
              {status}
            </div>
          )}
        </DeviceFrame>
        {!ready && status && <div className="kp-device-screen__status">{status}</div>}
        {taps.map((tap) => (
          <span key={tap.id} aria-hidden className="kp-tap" style={{ left: tap.x, top: tap.y }} />
        ))}
        {blocksInput && bubble.bubble && (
          <HeldBubble
            key={bubble.bubble.id}
            at={bubble.bubble.at}
            agentName={agentName}
            scope={tc('scope.device')}
            leaving={bubble.bubble.leaving}
            readOnly={readOnly}
            onTakeOver={onTakeOver}
            onDismiss={bubble.dismiss}
          />
        )}
      </div>
      {!videoCapable && <p className="kp-device-screen__note">{t('screen.limited')}</p>}
      {/* The keyboard goes to the device through this field, so input methods compose as usual. */}
      <textarea
        ref={field}
        aria-label={t('screen.keyboard', { name: device.name })}
        className="pointer-events-none absolute size-px opacity-0"
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onKeyDown={onKeyDown}
        onKeyUp={onKeyUp}
        onInput={(event) => {
          if (!(event.nativeEvent as InputEvent).isComposing) flushText()
        }}
        onCompositionEnd={flushText}
        onPaste={(event) => {
          event.preventDefault()
          const text = event.clipboardData.getData('text/plain')
          if (text && blocksInput) held(null)
          else if (text) send(id, sessionId, { type: 'text', text }, inputFailed)
        }}
      />
    </div>
  )
}
