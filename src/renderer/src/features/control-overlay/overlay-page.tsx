import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { AnimatePresence, MotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  OVERLAY_PILL_ROOM,
  type ControlOverlayApi,
  type ControlOverlayState,
  type ControlPoint,
} from '@shared/control'
import { shownReduceMotion } from '@shared/settings'
import { ControlPointer } from '@renderer/components/control/control-pointer'
import { HeldBubble } from '@renderer/components/control/held-bubble'
import { PillDock } from '@renderer/components/control/pill-dock'
import { SurfaceLight } from '@renderer/components/control/surface-light'
import { SurfacePill } from '@renderer/components/control/surface-pill'
import { useHeldBubble } from '@renderer/components/control/use-held-bubble'
import { useOverlaySettings } from '@renderer/components/control/overlay-runtime'
import { setBackgroundMotion, setWindowBlurred } from '@renderer/lib/page-visibility'
import { useSurfacePill } from '@renderer/stores/surface-pill'

const overlay = (window.kettu as unknown as ControlOverlayApi).overlay

/** 点击涟漪同时保留的最大数量。 */
const KEPT_CLICKS = 4
/** 滚动或触摸滑动被拦截时触发胶囊提示的节流间隔（毫秒）。 */
const HELD_SCROLL_THROTTLE_MS = 700

/** 判断事件目标是否位于胶囊或接管提示气泡内部（允许点击接管或拖动胶囊）。 */
function isControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.ctl-dock, .ctl-bubble'))
}

/** The page over a surface an agent uses, in the overlay main stacks on it. */
export function OverlayRoot() {
  const reduceMotion = useOverlaySettings((s) => shownReduceMotion(s.appearance))
  return (
    <MotionConfig reducedMotion={reduceMotion === 'always' ? 'always' : 'user'}>
      <OverlayPage />
    </MotionConfig>
  )
}

/**
 * Agent 接管页面时遮罩覆盖整个区域：展示边缘光、Agent 模拟光标、控制胶囊与拦截提示气泡，
 * 并彻底拦截用户的点击、滚动、触控与按键输入；用户接管后主进程将遮罩收缩为仅覆盖胶囊本身。
 */
function OverlayPage() {
  const { t } = useTranslation('control')
  const [state, setState] = useState<ControlOverlayState | null>(null)
  const [hostFocused, setHostFocused] = useState(true)
  const backgroundMotion = useOverlaySettings((s) => s.appearance.backgroundMotion)
  const [act, setAct] = useState<{ count: number; at: ControlPoint | null }>({
    count: 0,
    at: null,
  })
  const [pointer, setPointer] = useState<{ at: ControlPoint; clicks: number } | null>(null)
  const { bubble, nudge, held: showHeldBubble, dismiss, clear } = useHeldBubble()
  const [clicks, setClicks] = useState<{ id: number; at: ControlPoint }[]>([])
  const [still, setStill] = useState<{ id: number; image: string } | null>(null)
  const current = useRef<ControlOverlayState | null>(null)
  const clickSequence = useRef(0)
  const lastScrollHeldAt = useRef(0)
  const pillSize = useRef<{ width: number; height: number } | null>(null)
  const pillAt = useSurfacePill((s) => s.browser)

  /** 拦截到用户点击、滚动或按键输入时抖动胶囊；带坐标的点击同步显示波纹和接管气泡。 */
  const held = useCallback(
    (at: ControlPoint | null) => {
      if (current.current?.control.kind !== 'agent') return
      showHeldBubble(at)
      if (!at) return
      const id = ++clickSequence.current
      setClicks((list) => [...list.slice(1 - KEPT_CLICKS), { id, at }])
    },
    [showHeldBubble],
  )

  /** 节流触发滚轮/触控拦截提示，避免触控板惯性滚动连续抖动胶囊。 */
  const heldScroll = useCallback(() => {
    const now = Date.now()
    if (now - lastScrollHeldAt.current < HELD_SCROLL_THROTTLE_MS) return
    lastScrollHeldAt.current = now
    held(null)
  }, [held])

  useEffect(() => setBackgroundMotion(backgroundMotion), [backgroundMotion])

  useEffect(() => {
    const off = overlay.onEvent((event) => {
      if (event.type === 'state') {
        current.current = event.state
        setState(event.state)
        if (typeof event.state.hostFocused === 'boolean') {
          setHostFocused(event.state.hostFocused)
          setWindowBlurred(!event.state.hostFocused)
        }
        if (event.state.control.kind !== 'agent') {
          lastScrollHeldAt.current = 0
          clear()
          setPointer(null)
          // Unmounted ripples never end their animation, so they would play again on hand back.
          setClicks([])
        }
        return
      }
      if (event.type === 'focus') {
        setHostFocused(event.focused)
        setWindowBlurred(!event.focused)
        return
      }
      if (event.type === 'act') {
        const { at, click } = event
        setAct((last) => ({ count: last.count + 1, at }))
        if (at) setPointer((last) => ({ at, clicks: (last?.clicks ?? 0) + (click ? 1 : 0) }))
        return
      }
      if (event.type === 'still') {
        const { id, image } = event
        setStill(image === null ? null : { id, image })
        return
      }
      if (event.type === 'dismiss') {
        dismiss()
        return
      }
      held(event.at)
    })
    overlay.request({ type: 'ready' })
    return off
  }, [clear, dismiss, held])

  // Agent 接管期间拦截全页滚轮、触控滑动与键盘输入（含方向键/空格/翻页及捏合缩放），
  // 仅保留 Tab 焦点导航、Escape 关闭提示气泡，以及已聚焦控制按钮的回车/空格操作。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const snapshot = current.current
      if (!snapshot || snapshot.layout !== 'full' || snapshot.control.kind !== 'agent') return
      if (event.key === 'Tab') return
      if (event.key === 'Escape') {
        if (!event.repeat) dismiss()
        return
      }
      const button = event.target instanceof HTMLButtonElement
      if (button && (event.key === 'Enter' || event.key === ' ')) return
      event.preventDefault()
      if (!event.repeat) held(null)
    }
    const onWheel = (event: globalThis.WheelEvent) => {
      const snapshot = current.current
      if (!snapshot || snapshot.layout !== 'full') return
      // 阻止一切滚动、回弹及触控板捏合（ctrl+wheel）缩放，不再向底层网页透传。
      event.preventDefault()
      if (snapshot.control.kind === 'agent' && (event.deltaX !== 0 || event.deltaY !== 0)) {
        heldScroll()
      }
    }
    const onTouchMove = (event: globalThis.TouchEvent) => {
      const snapshot = current.current
      if (!snapshot || snapshot.layout !== 'full') return
      if (isControlTarget(event.target)) return
      event.preventDefault()
      if (snapshot.control.kind === 'agent') heldScroll()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('wheel', onWheel, { passive: false })
    window.addEventListener('touchmove', onTouchMove, { passive: false })
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('wheel', onWheel)
      window.removeEventListener('touchmove', onTouchMove)
    }
  }, [dismiss, held, heldScroll])

  // Main sizes the overlay to the pill while the user has the surface, and puts it where they
  // dragged it.
  const reportPill = useCallback(() => {
    const size = pillSize.current
    if (!size) return
    overlay.request({
      type: 'pill',
      width: size.width + 2 * OVERLAY_PILL_ROOM,
      height: size.height + 2 * OVERLAY_PILL_ROOM,
      ...(pillAt && { at: pillAt }),
    })
  }, [pillAt])
  useEffect(reportPill, [reportPill])
  const measurePill = useCallback(
    (width: number, height: number) => {
      if (width === 0 || height === 0) return
      pillSize.current = { width, height }
      reportPill()
    },
    [reportPill],
  )

  if (!state) return null
  const { control, layout } = state
  const full = layout === 'full'
  const agentState = control.kind === 'agent' && full
  const active = control.kind === 'idle' ? null : control
  const agentName = state.agent?.name ?? t('agent')
  const scope = t(`scope.${state.scope}`)
  const readOnly = state.readOnly === true
  const takeOver = () => {
    if (!readOnly) overlay.request({ type: 'take-over' })
  }

  return (
    <div
      className={
        full
          ? 'fixed inset-0 overflow-hidden touch-none select-none'
          : 'fixed inset-0 overflow-hidden select-none'
      }
      style={{ '--surface-width': `${state.width}px` } as CSSProperties}
      onPointerDown={(event) => {
        if (!agentState) return
        if (isControlTarget(event.target)) return
        if (event.button === 0) {
          held({ x: event.clientX, y: event.clientY })
          return
        }
        event.preventDefault()
        held(null)
      }}
      onMouseDown={(event) => {
        if (!agentState || event.button === 0) return
        if (isControlTarget(event.target)) return
        // 阻止中键自动滚动与非左键默认交互。
        event.preventDefault()
      }}
      onAuxClick={(event) => {
        if (!agentState) return
        if (isControlTarget(event.target)) return
        event.preventDefault()
      }}
      onDragStart={(event) => {
        if (!agentState) return
        if (isControlTarget(event.target)) return
        event.preventDefault()
      }}
      onDragOver={(event) => {
        if (!agentState) return
        event.preventDefault()
      }}
      onDrop={(event) => {
        if (!agentState) return
        event.preventDefault()
      }}
      onContextMenu={(event) => event.preventDefault()}
    >
      {/* The surface as it was, while a capture changes how it draws under the overlay. */}
      {full && still && (
        <img
          key={still.id}
          src={still.image}
          alt=""
          aria-hidden
          draggable={false}
          className="pointer-events-none absolute inset-0 size-full"
          onLoad={() => {
            const { id } = still
            // Two frames on, the still is on screen.
            requestAnimationFrame(() =>
              requestAnimationFrame(() => overlay.request({ type: 'still-shown', id })),
            )
          }}
        />
      )}
      <AnimatePresence>
        {agentState && (
          <SurfaceLight
            key="light"
            act={act.count}
            at={act.at}
            radius={state.radius > 0 ? `0 0 ${state.radius}px ${state.radius}px` : 0}
            paused={!hostFocused && !backgroundMotion}
            resizing={state.resizing}
          />
        )}
      </AnimatePresence>
      {agentState && pointer && (
        <ControlPointer id="agent" name={agentName} at={pointer.at} click={pointer.clicks} />
      )}
      {agentState &&
        clicks.map((click) => (
          <span
            key={click.id}
            aria-hidden
            className="ctl-click"
            style={{ left: click.at.x, top: click.at.y }}
            onAnimationEnd={() => setClicks((list) => list.filter((c) => c.id !== click.id))}
          />
        ))}
      {agentState && bubble && (
        <HeldBubble
          key={bubble.id}
          at={bubble.at}
          agentName={agentName}
          scope={scope}
          leaving={bubble.leaving}
          readOnly={readOnly}
          onTakeOver={takeOver}
          onDismiss={dismiss}
        />
      )}
      <PillDock kind="browser" still={!full} className="ctl-overlay-field" onSize={measurePill}>
        <AnimatePresence>
          {active && (
            <SurfacePill
              key="pill"
              control={active}
              agent={state.agent}
              agentName={agentName}
              scope={scope}
              nudge={nudge}
              readOnly={readOnly}
              onTakeOver={takeOver}
              onHandBack={() => {
                if (!readOnly) overlay.request({ type: 'hand-back' })
              }}
              onDone={() => {
                if (!readOnly) overlay.request({ type: 'answer', outcome: 'done' })
              }}
            />
          )}
        </AnimatePresence>
      </PillDock>
    </div>
  )
}
