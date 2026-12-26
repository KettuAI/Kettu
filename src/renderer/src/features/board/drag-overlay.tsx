import { useEffect, useRef, useState, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { Delete02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { emitAppEvent } from '@renderer/app/events'
import { PaneIcon } from '@renderer/features/shell/panel-button'
import { cn } from '@renderer/lib/utils'
import {
  dismissSessionReference,
  readBoardDragPointer,
  setBoardDesktopDrag,
  setBoardDragPointer,
  setBoardMobileDrag,
  updateBoardMobileDragPosition,
  useBoardStore,
  type BoardDraggedReference,
} from '@renderer/stores/board'
import './drag-overlay.css'

const TOP_TRASH_HEIGHT = 96
const SETTLE_DURATION_MS = 230
const DISCARD_DURATION_MS = 700

interface SparkSpec {
  x: number
  y: number
  delayMs: number
  sizePx: number
  tone: 'fox' | 'warn' | 'success' | 'focus' | 'merged' | 'danger'
}

const TRASH_FIREWORK_SPARKS: readonly SparkSpec[] = [
  { x: 0, y: -58, delayMs: 155, sizePx: 6, tone: 'fox' },
  { x: 38, y: -48, delayMs: 175, sizePx: 5, tone: 'warn' },
  { x: 60, y: -16, delayMs: 165, sizePx: 6, tone: 'focus' },
  { x: 54, y: 24, delayMs: 195, sizePx: 5, tone: 'success' },
  { x: 28, y: 48, delayMs: 175, sizePx: 5, tone: 'merged' },
  { x: -26, y: 50, delayMs: 190, sizePx: 5, tone: 'warn' },
  { x: -56, y: 22, delayMs: 170, sizePx: 6, tone: 'fox' },
  { x: -59, y: -20, delayMs: 195, sizePx: 5, tone: 'danger' },
  { x: -35, y: -49, delayMs: 170, sizePx: 6, tone: 'merged' },
  { x: 18, y: -44, delayMs: 215, sizePx: 4, tone: 'success' },
  { x: -18, y: -43, delayMs: 225, sizePx: 4, tone: 'focus' },
]

interface GhostPose {
  x: number
  y: number
  angle: number
  scale: number
}

interface SettlingDrop {
  id: number
  drag: BoardDraggedReference
  fromCenterX: number
  fromCenterY: number
  fromAngle: number
  fromScale: number
  beforeChips: Set<Element>
}

interface DiscardingDrop {
  id: number
  drag: BoardDraggedReference
  fromCenterX: number
  fromCenterY: number
  fromAngle: number
  fromScale: number
  fromOpacity: number
  fromTrashWidth?: number
  fromTrashHeight?: number
  toCenterX: number
  toCenterY: number
  desktopStyle?: { left: number; top: number; maxWidth: number }
  isMobile: boolean
}

function findComposerElement(sessionId: string): HTMLElement | null {
  return (
    document.querySelector<HTMLElement>(`[data-composer-session="${CSS.escape(sessionId)}"]`) ??
    document.querySelector<HTMLElement>('[data-composer]')
  )
}

function findComposerRect(sessionId: string): DOMRect | null {
  const node = findComposerElement(sessionId)
  return node ? node.getBoundingClientRect() : null
}

function findThreadBodyRect(sessionId: string): DOMRect | null {
  const exact = document.querySelector<HTMLElement>(`[data-thread-body="${CSS.escape(sessionId)}"]`)
  const node =
    exact ??
    [...document.querySelectorAll<HTMLElement>('[data-thread-body]')].find((body) =>
      body.checkVisibility(),
    ) ??
    document.querySelector<HTMLElement>('.kp-main-col')
  if (!node) return null
  const rect = node.getBoundingClientRect()
  const stage = node.closest<HTMLElement>(
    '.ks-session-stage[data-floating-board="true"]:not([data-board-overlay="true"])',
  )
  const rail = stage?.querySelector<HTMLElement>('.kb-floating-rail')
  const railWidth = rail && rail.offsetWidth > 0 ? rail.offsetWidth : 0
  if (railWidth <= 0 || rect.width <= railWidth) return rect
  return new DOMRect(rect.left, rect.top, rect.width - railWidth, rect.height)
}

function desktopTrashStyleFor(sessionId: string) {
  const threadRect = findThreadBodyRect(sessionId)
  return threadRect
    ? {
        left: threadRect.left + threadRect.width / 2,
        top: Math.max(16, threadRect.top + 16),
        maxWidth: Math.min(420, Math.max(260, threadRect.width - 32)),
      }
    : undefined
}

function pointInRect(x: number, y: number, rect: DOMRect | null, pad = 0): boolean {
  if (!rect) return false
  return (
    x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad
  )
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined') return true
  if (document.documentElement.dataset.reduceMotion === 'always') return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

function GhostContents({ drag }: { drag: BoardDraggedReference }) {
  return (
    <>
      <span className={cn('kb-mark', `kb-mark--${drag.markTone}`)}>
        <PaneIcon icon={drag.icon} size={13} />
      </span>
      <span className="kb-drag-ghost__main">
        <span className="kb-drag-ghost__title">{drag.title}</span>
        <span className="kb-drag-ghost__num">{drag.label}</span>
      </span>
      <span className={cn('kb-st-label', `kb-st-label--${drag.labelTone}`)}>
        {drag.statusLabel}
      </span>
    </>
  )
}

/**
 * Floating dragged reference card driven by a damped spring-pendulum physics loop so dragging
 * produces natural inertia tilt and gentle sway at 60/120Hz without React re-renders, while
 * smoothly shrinking toward chip proportions when hovering over the composer.
 */
function FloatingSwayGhost({
  drag,
  overTrash,
  overComposer,
  ghostRef,
  poseRef,
}: {
  drag: BoardDraggedReference
  overTrash: boolean
  overComposer: boolean
  ghostRef: RefObject<HTMLDivElement | null>
  poseRef: RefObject<GhostPose>
}) {
  const overTrashRef = useRef(overTrash)
  const overComposerRef = useRef(overComposer)

  useEffect(() => {
    overTrashRef.current = overTrash
  }, [overTrash])

  useEffect(() => {
    overComposerRef.current = overComposer
  }, [overComposer])

  useEffect(() => {
    const el = ghostRef.current
    if (!el) return

    const initial = readBoardDragPointer()
    let posX = initial.x || drag.x
    let posY = initial.y || drag.y
    let prevTargetX = posX
    let smoothVx = 0
    let angle = 0
    let angularVel = 0
    let scale = 0.96
    let lastTime = performance.now()
    const startTime = lastTime
    const reduced = prefersReducedMotion()

    poseRef.current = { x: posX, y: posY, angle: 0, scale: 1 }
    el.style.transform = `translate3d(${posX.toFixed(2)}px, ${posY.toFixed(2)}px, 0) scale(1)`

    let raf = 0
    const tick = (now: number) => {
      const dt = Math.min(Math.max((now - lastTime) / 1000, 0.001), 0.04)
      lastTime = now
      const target = readBoardDragPointer()

      if (reduced) {
        posX = target.x
        posY = target.y
        const staticScale = overTrashRef.current ? 0.52 : overComposerRef.current ? 0.62 : 1
        poseRef.current = { x: posX, y: posY, angle: 0, scale: staticScale }
        el.style.transform = `translate3d(${posX.toFixed(2)}px, ${posY.toFixed(2)}px, 0) scale(${staticScale})`
        raf = requestAnimationFrame(tick)
        return
      }

      const follow = 1 - Math.exp(-32 * dt)
      posX += (target.x - posX) * follow
      posY += (target.y - posY) * follow

      const rawVx = (target.x - prevTargetX) / dt
      prevTargetX = target.x
      smoothVx += (rawVx - smoothVx) * (1 - Math.exp(-16 * dt))

      const swayScale = overComposerRef.current ? 0.4 : overTrashRef.current ? 0.55 : 1
      const velocityTilt = Math.max(-14, Math.min(14, smoothVx * 0.015)) * swayScale
      const elapsed = (now - startTime) / 1000
      const idleWeight = Math.max(0.25, 1 - Math.abs(velocityTilt) / 10)
      const ambientSway = Math.sin(elapsed * 4.2) * 1.6 * idleWeight * swayScale
      const targetAngle = velocityTilt + ambientSway

      const stiffness = 190
      const damping = 11.5
      const angularAccel = (targetAngle - angle) * stiffness - angularVel * damping
      angularVel += angularAccel * dt
      angle += angularVel * dt

      const targetScale = overTrashRef.current ? 0.52 : overComposerRef.current ? 0.62 : 1.02
      scale += (targetScale - scale) * (1 - Math.exp(-20 * dt))

      poseRef.current = { x: posX, y: posY, angle, scale }
      el.style.transform = `translate3d(${posX.toFixed(2)}px, ${posY.toFixed(2)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${scale.toFixed(3)})`
      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [drag.x, drag.y, ghostRef, poseRef])

  return (
    <div
      ref={ghostRef}
      className="kb-drag-ghost"
      data-over-trash={overTrash || undefined}
      data-over-composer={overComposer || undefined}
      aria-hidden
    >
      <GhostContents drag={drag} />
    </div>
  )
}

/**
 * Post-drop flight animation that glides the shrunken dragged reference to the newly inserted
 * composer chip while cross-fading continuously to bridge card-to-chip styling differences.
 */
function SettlingChipGhost({
  settling,
  onDone,
}: {
  settling: SettlingDrop
  onDone: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = ref.current
    if (!el) return

    let softTarget: HTMLElement | null = null
    let raf = 0
    let startTime = 0
    let targetX = settling.fromCenterX
    let targetY = settling.fromCenterY
    let targetScale = 0.55

    const restoreSoftTarget = () => {
      if (softTarget) {
        softTarget.style.opacity = ''
        softTarget.style.transition = ''
        softTarget = null
      }
    }

    // Wait one animation frame for CodeMirror + React to mount the inserted chip element.
    raf = requestAnimationFrame(() => {
      const composer = findComposerElement(settling.drag.sessionId)
      const chips = composer
        ? Array.from(composer.querySelectorAll<HTMLElement>('[data-chip="link"]'))
        : []
      const inserted =
        chips.find((chip) => !settling.beforeChips.has(chip)) ?? chips[chips.length - 1] ?? null
      const caret = composer?.querySelector<HTMLElement>('.cm-cursor') ?? null
      const destination = inserted ?? caret
      if (!destination) {
        onDone(settling.id)
        return
      }

      const rect = destination.getBoundingClientRect()
      if (rect.width === 0 && rect.height === 0) {
        onDone(settling.id)
        return
      }

      targetX = rect.left + rect.width / 2
      targetY = rect.top + rect.height / 2
      targetScale = Math.max(0.5, Math.min(0.7, rect.height / 44 || 0.55))

      if (inserted) {
        softTarget = inserted
        softTarget.style.opacity = '0.18'
        softTarget.style.transition = `opacity ${SETTLE_DURATION_MS}ms ease`
        requestAnimationFrame(() => {
          if (softTarget) softTarget.style.opacity = '1'
        })
      }

      startTime = performance.now()
      const step = (now: number) => {
        const rawT = Math.min(1, (now - startTime) / SETTLE_DURATION_MS)
        const eased = 1 - Math.pow(1 - rawT, 3.5)

        const x = settling.fromCenterX + (targetX - settling.fromCenterX) * eased
        const y = settling.fromCenterY + (targetY - settling.fromCenterY) * eased
        const angle = settling.fromAngle * (1 - eased)
        const scale = settling.fromScale + (targetScale - settling.fromScale) * eased
        // Fade continuously throughout the glide so card styling dissolves smoothly into the chip.
        const fade = Math.pow(Math.max(0, 1 - rawT), 1.35)

        el.style.opacity = fade.toFixed(3)
        el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${scale.toFixed(3)})`

        if (rawT < 1) {
          raf = requestAnimationFrame(step)
        } else {
          restoreSoftTarget()
          onDone(settling.id)
        }
      }

      el.style.transform = `translate3d(${settling.fromCenterX.toFixed(2)}px, ${settling.fromCenterY.toFixed(2)}px, 0) rotate(${settling.fromAngle.toFixed(2)}deg) scale(${settling.fromScale.toFixed(3)})`
      raf = requestAnimationFrame(step)
    })

    return () => {
      cancelAnimationFrame(raf)
      restoreSoftTarget()
    }
  }, [settling, onDone])

  return (
    <div ref={ref} className="kb-drag-ghost kb-drag-ghost--settling" data-over-composer aria-hidden>
      <GhostContents drag={settling.drag} />
    </div>
  )
}

const INGEST_SUCK_MS = 160

/**
 * Post-drop delete animation: finishes dissolving any remaining dragged card silhouette while
 * morphing the drop banner into a compact circular trash can that gulps it down, pops a gentle
 * firework burst of sparks, and settles cleanly away.
 */
function DiscardingTrashGhost({
  discarding,
  trashTitle,
  trashSubtitle,
  mobileTitle,
  mobileHint,
  onDone,
}: {
  discarding: DiscardingDrop
  trashTitle: string
  trashSubtitle: string
  mobileTitle: string
  mobileHint: string
  onDone: (id: number) => void
}) {
  const ghostRef = useRef<HTMLDivElement>(null)
  const trashBoxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const trashEl = trashBoxRef.current
    if (
      trashEl &&
      typeof trashEl.animate === 'function' &&
      discarding.fromTrashWidth &&
      discarding.fromTrashHeight
    ) {
      const targetSize = discarding.isMobile ? 52 : 62
      trashEl.animate(
        [
          {
            width: `${discarding.fromTrashWidth}px`,
            height: `${discarding.fromTrashHeight}px`,
            borderRadius: discarding.isMobile ? '14px' : '20px',
            padding: discarding.isMobile ? '10px 14px' : '14px 22px',
          },
          {
            width: `${targetSize}px`,
            height: `${targetSize}px`,
            borderRadius: '999px',
            padding: discarding.isMobile ? '7px' : '11px',
          },
        ],
        {
          duration: 210,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'forwards',
        },
      )
    }

    const el = ghostRef.current
    let raf = 0
    if (el && discarding.fromOpacity > 0.02) {
      const startTime = performance.now()
      const step = (now: number) => {
        const rawT = Math.min(1, (now - startTime) / INGEST_SUCK_MS)
        const eased = 1 - Math.pow(1 - rawT, 3)

        const x = discarding.fromCenterX + (discarding.toCenterX - discarding.fromCenterX) * eased
        const y = discarding.fromCenterY + (discarding.toCenterY - discarding.fromCenterY) * eased
        const angle = discarding.fromAngle + (-12 - discarding.fromAngle) * eased
        const scale = discarding.fromScale + (0.14 - discarding.fromScale) * eased
        const fade = discarding.fromOpacity * Math.pow(Math.max(0, 1 - rawT), 1.6)

        el.style.opacity = fade.toFixed(3)
        el.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${scale.toFixed(3)})`

        if (rawT < 1) {
          raf = requestAnimationFrame(step)
        }
      }

      el.style.opacity = discarding.fromOpacity.toFixed(3)
      el.style.transform = `translate3d(${discarding.fromCenterX.toFixed(2)}px, ${discarding.fromCenterY.toFixed(2)}px, 0) rotate(${discarding.fromAngle.toFixed(2)}deg) scale(${discarding.fromScale.toFixed(3)})`
      raf = requestAnimationFrame(step)
    }

    const timer = setTimeout(() => onDone(discarding.id), DISCARD_DURATION_MS)
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [discarding, onDone])

  return (
    <>
      <div
        ref={trashBoxRef}
        className={discarding.isMobile ? 'kb-mobile-trash' : 'kb-desktop-trash'}
        data-dropped=""
        style={!discarding.isMobile ? discarding.desktopStyle : undefined}
        aria-hidden
      >
        <span className={cn('kb-trash__icon', !discarding.isMobile && 'kb-trash__icon--lg')}>
          <PaneIcon icon={Delete02Icon} size={discarding.isMobile ? 22 : 30} />
        </span>
        <span className="kb-trash__copy">
          <strong>{discarding.isMobile ? mobileTitle : trashTitle}</strong>
          <span>{discarding.isMobile ? mobileHint : trashSubtitle}</span>
        </span>
        <span className="kb-trash-firework" aria-hidden>
          <span className="kb-trash-burst-ring" />
          {TRASH_FIREWORK_SPARKS.map((spark, index) => (
            <span
              key={index}
              className={cn('kb-trash-spark', `kb-trash-spark--${spark.tone}`)}
              style={
                {
                  '--sx': `${spark.x}px`,
                  '--sy': `${spark.y}px`,
                  '--spark-delay': `${spark.delayMs}ms`,
                  '--spark-size': `${spark.sizePx}px`,
                } as React.CSSProperties
              }
            />
          ))}
        </span>
      </div>
      {discarding.fromOpacity > 0.02 && (
        <div
          ref={ghostRef}
          className="kb-drag-ghost kb-drag-ghost--settling"
          data-over-trash
          aria-hidden
        >
          <GhostContents drag={discarding.drag} />
        </div>
      )}
    </>
  )
}

/**
 * Global drop overlay for board status references:
 * - Desktop: pointer-driven drag (0ms instant release, zero browser native drag icon) showing a
 *   frosted-glass Trash zone above the thread, an inline Composer drop ring with shrink-to-chip
 *   preview, a cross-faded chip landing glide, and a delete confirmation animation on Trash drop.
 * - Mobile: after long-press collapses the full-screen board, draws the swaying dragged card, a
 *   top-centered Trash drop zone (anti-thumb-slip) and a bottom composer drop target, keeping the
 *   middle thread history area a safe no-op cancel zone.
 */
export function BoardDragOverlay() {
  const { t } = useTranslation('board')
  const desktopDrag = useBoardStore((s) => s.desktopDrag)
  const mobileDrag = useBoardStore((s) => s.mobileDrag)
  const hasDesktopDrag = desktopDrag !== null
  const hasMobileDrag = mobileDrag !== null
  const [desktopOver, setDesktopOver] = useState<{ trash: boolean; composer: boolean }>({
    trash: false,
    composer: false,
  })
  const [settling, setSettling] = useState<SettlingDrop | null>(null)
  const [discarding, setDiscarding] = useState<DiscardingDrop | null>(null)
  const trashRef = useRef<HTMLDivElement>(null)
  const trashIconRef = useRef<HTMLSpanElement>(null)
  const ghostRef = useRef<HTMLDivElement>(null)
  const poseRef = useRef<GhostPose>({ x: 0, y: 0, angle: 0, scale: 1 })
  const animSeqRef = useRef(0)

  const settleIntoComposer = (current: BoardDraggedReference, x: number, y: number) => {
    const composer = findComposerElement(current.sessionId)
    const beforeChips = new Set<Element>(
      composer ? composer.querySelectorAll('[data-chip="link"]') : [],
    )
    const ghostRect = ghostRef.current?.getBoundingClientRect() ?? null
    const fromCenterX = ghostRect ? ghostRect.left + ghostRect.width / 2 : x
    const fromCenterY = ghostRect ? ghostRect.top + ghostRect.height / 2 : y
    const { angle, scale } = poseRef.current

    emitAppEvent({ kind: 'insert-at-caret', sessionId: current.sessionId, text: current.url })

    if (!prefersReducedMotion()) {
      animSeqRef.current += 1
      setSettling({
        id: animSeqRef.current,
        drag: current,
        fromCenterX,
        fromCenterY,
        fromAngle: angle,
        fromScale: scale,
        beforeChips,
      })
    }
  }

  const discardToTrash = (
    current: BoardDraggedReference,
    x: number,
    y: number,
    isMobile: boolean,
  ) => {
    const ghostEl = ghostRef.current
    const ghostRect = ghostEl?.getBoundingClientRect() ?? null
    const rawOpacity = ghostEl ? Number.parseFloat(getComputedStyle(ghostEl).opacity) : 1
    const fromOpacity = Number.isFinite(rawOpacity) ? rawOpacity : 1
    const trashRect = trashRef.current?.getBoundingClientRect() ?? null
    const iconRect = trashIconRef.current?.getBoundingClientRect() ?? trashRect
    const fromCenterX = ghostRect ? ghostRect.left + ghostRect.width / 2 : x
    const fromCenterY = ghostRect ? ghostRect.top + ghostRect.height / 2 : y
    const toCenterX = iconRect ? iconRect.left + iconRect.width / 2 : x
    const toCenterY = iconRect ? iconRect.top + iconRect.height / 2 : 48
    const { angle, scale } = poseRef.current

    if (!prefersReducedMotion()) {
      animSeqRef.current += 1
      setDiscarding({
        id: animSeqRef.current,
        drag: current,
        fromCenterX,
        fromCenterY,
        fromAngle: angle,
        fromScale: scale,
        fromOpacity,
        fromTrashWidth: trashRect ? Math.round(trashRect.width) : undefined,
        fromTrashHeight: trashRect ? Math.round(trashRect.height) : undefined,
        toCenterX,
        toCenterY,
        desktopStyle: !isMobile ? desktopTrashStyleFor(current.sessionId) : undefined,
        isMobile,
      })
    }

    void dismissSessionReference(current.sessionId, current.url)
  }

  useEffect(() => {
    if (!hasDesktopDrag) return

    document.body.classList.add('kb-drag-active')

    const finish = (event: PointerEvent | null) => {
      const current = useBoardStore.getState().desktopDrag
      setDesktopOver({ trash: false, composer: false })
      setBoardDesktopDrag(null)
      if (!current) return

      // Swallow the synthetic click fired right after pointerup anywhere in the window (e.g. when
      // the user drags inside a status row and releases before leaving the link bounds).
      const blockDropClick = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault()
        clickEvent.stopPropagation()
      }
      window.addEventListener('click', blockDropClick, true)
      setTimeout(() => window.removeEventListener('click', blockDropClick, true), 0)

      if (!event) return

      const x = event.clientX
      const y = event.clientY
      const trashRect = trashRef.current?.getBoundingClientRect() ?? null
      if (pointInRect(x, y, trashRect, 8)) {
        discardToTrash(current, x, y, false)
        return
      }
      const composerRect = findComposerRect(current.sessionId)
      if (pointInRect(x, y, composerRect, 12)) {
        settleIntoComposer(current, x, y)
      }
    }

    const onMove = (event: PointerEvent) => {
      if ((event.buttons & 1) === 0) {
        finish(null)
        return
      }
      event.preventDefault()
      const x = event.clientX
      const y = event.clientY
      setBoardDragPointer(x, y)

      const current = useBoardStore.getState().desktopDrag
      if (!current) return
      const trashRect = trashRef.current?.getBoundingClientRect() ?? null
      const overTrash = pointInRect(x, y, trashRect, 8)
      const composerRect = !overTrash ? findComposerRect(current.sessionId) : null
      const overComposer = !overTrash && pointInRect(x, y, composerRect, 12)
      setDesktopOver((prev) =>
        prev.trash === overTrash && prev.composer === overComposer
          ? prev
          : { trash: overTrash, composer: overComposer },
      )
    }

    const onUp = (event: PointerEvent) => finish(event)
    const onCancel = () => finish(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') finish(null)
    }

    window.addEventListener('pointermove', onMove, { passive: false })
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    window.addEventListener('blur', onCancel)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.body.classList.remove('kb-drag-active')
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
      window.removeEventListener('blur', onCancel)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [hasDesktopDrag])

  useEffect(() => {
    if (!hasMobileDrag) return

    const onMove = (event: PointerEvent) => {
      event.preventDefault()
      setBoardDragPointer(event.clientX, event.clientY)
      updateBoardMobileDragPosition(event.clientX, event.clientY)
    }

    const finish = (event: PointerEvent | null) => {
      const current = useBoardStore.getState().mobileDrag
      setBoardMobileDrag(null)
      if (!current || !event) return
      const x = event.clientX
      const y = event.clientY
      const trashRect = trashRef.current?.getBoundingClientRect() ?? null
      const inTrash = trashRect ? pointInRect(x, y, trashRect, 8) : y <= TOP_TRASH_HEIGHT
      if (inTrash) {
        discardToTrash(current, x, y, true)
        return
      }
      const composerRect = findComposerRect(current.sessionId)
      if (pointInRect(x, y, composerRect, 12)) {
        settleIntoComposer(current, x, y)
      }
      // Middle thread history region intentionally cancels the drag without side effects.
    }

    const onUp = (event: PointerEvent) => finish(event)
    const onCancel = () => finish(null)
    const preventTouchScroll = (event: TouchEvent) => event.preventDefault()

    window.addEventListener('pointermove', onMove, { passive: false })
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('touchmove', preventTouchScroll, { passive: false })
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('touchmove', preventTouchScroll)
    }
  }, [hasMobileDrag])

  if (typeof document === 'undefined') return null
  if (!desktopDrag && !mobileDrag && !settling && !discarding) return null

  const settlingNode = settling ? (
    <SettlingChipGhost
      key={settling.id}
      settling={settling}
      onDone={(id) => setSettling((prev) => (prev?.id === id ? null : prev))}
    />
  ) : null

  const discardingNode = discarding ? (
    <DiscardingTrashGhost
      key={discarding.id}
      discarding={discarding}
      trashTitle={t('trash.title')}
      trashSubtitle={t('trash.subtitle')}
      mobileTitle={t('trash.mobileTitle')}
      mobileHint={t('trash.mobileHint')}
      onDone={(id) => setDiscarding((prev) => (prev?.id === id ? null : prev))}
    />
  ) : null

  if (mobileDrag) {
    const composerRect = findComposerRect(mobileDrag.sessionId)
    const overTrash = mobileDrag.y <= TOP_TRASH_HEIGHT
    const overComposer = !overTrash && pointInRect(mobileDrag.x, mobileDrag.y, composerRect, 12)
    return createPortal(
      <>
        <div className="kb-mobile-drag-layer" aria-live="polite">
          <div
            ref={trashRef}
            className="kb-mobile-trash"
            data-over={overTrash || undefined}
            role="region"
            aria-label={t('trash.mobileTitle')}
          >
            <span ref={trashIconRef} className="kb-trash__icon">
              <PaneIcon icon={Delete02Icon} size={22} />
            </span>
            <span className="kb-trash__copy">
              <strong>{t('trash.mobileTitle')}</strong>
              <span>{t('trash.mobileHint')}</span>
            </span>
          </div>

          {composerRect && (
            <div
              className="kb-mobile-composer-ring"
              data-over={overComposer || undefined}
              style={{
                left: composerRect.left,
                top: composerRect.top,
                width: composerRect.width,
                height: composerRect.height,
              }}
            >
              <span className="kb-mobile-composer-ring__badge">{t('trash.composerHint')}</span>
            </div>
          )}

          <FloatingSwayGhost
            drag={mobileDrag}
            overTrash={overTrash}
            overComposer={overComposer}
            ghostRef={ghostRef}
            poseRef={poseRef}
          />
        </div>
        {settlingNode}
        {discardingNode}
      </>,
      document.body,
    )
  }

  if (desktopDrag) {
    const composerRect = findComposerRect(desktopDrag.sessionId)
    const desktopStyle = desktopTrashStyleFor(desktopDrag.sessionId)

    return createPortal(
      <>
        <div
          ref={trashRef}
          className="kb-desktop-trash"
          data-over={desktopOver.trash || undefined}
          style={desktopStyle}
          role="region"
          aria-label={t('trash.title')}
        >
          <span ref={trashIconRef} className="kb-trash__icon kb-trash__icon--lg">
            <PaneIcon icon={Delete02Icon} size={30} />
          </span>
          <span className="kb-trash__copy">
            <strong>{t('trash.title')}</strong>
            <span>{t('trash.subtitle')}</span>
          </span>
        </div>

        {composerRect && (
          <div
            className="kb-mobile-composer-ring kb-desktop-composer-ring"
            data-over={desktopOver.composer || undefined}
            style={{
              left: composerRect.left,
              top: composerRect.top,
              width: composerRect.width,
              height: composerRect.height,
            }}
          >
            <span className="kb-mobile-composer-ring__badge">{t('trash.composerHint')}</span>
          </div>
        )}

        <FloatingSwayGhost
          drag={desktopDrag}
          overTrash={desktopOver.trash}
          overComposer={desktopOver.composer}
          ghostRef={ghostRef}
          poseRef={poseRef}
        />
        {settlingNode}
        {discardingNode}
      </>,
      document.body,
    )
  }

  return createPortal(
    <>
      {settlingNode}
      {discardingNode}
    </>,
    document.body,
  )
}
