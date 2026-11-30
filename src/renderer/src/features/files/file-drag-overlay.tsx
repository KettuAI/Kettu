import { useEffect, useLayoutEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { EditorView } from '@codemirror/view'
import { useTranslation } from 'react-i18next'
import '@renderer/features/board/drag-overlay.css'
import {
  clearFileSettlingDrop,
  findFileComposerElement,
  findFileComposerRect,
  prefersFileDragReducedMotion,
  readFileDragPointer,
  reportFileGhostPose,
  useFileDragStore,
  type FileDragSession,
  type FileSettlingDrop,
} from './file-drag'
import { FileTypeIcon } from './file-type-icon'
import { nameOf } from './paths'

const SETTLE_DURATION_MS = 230

function FileGhostContents({ drag }: { drag: FileDragSession }) {
  const first = drag.entries[0]
  if (!first) return null
  const extra = drag.entries.length - 1
  return (
    <>
      <FileTypeIcon path={first.path} folder={first.folder} className="size-3.5 shrink-0" />
      <span className="kp-file-drag-ghost__name">{nameOf(first.path)}</span>
      {extra > 0 && <span className="kp-file-drag-ghost__count">+{extra}</span>}
    </>
  )
}

/**
 * Compact floating file/tab pill driven by the same 60/120Hz damped spring-pendulum physics loop
 * as `BoardDragOverlay`: natural velocity tilt and subtle sway without React re-renders, smoothly
 * scaling toward composer chip proportions when hovering over the composer drop ring.
 */
function FloatingFileSwayGhost({
  drag,
  overComposer,
}: {
  drag: FileDragSession
  overComposer: boolean
}) {
  const ghostRef = useRef<HTMLDivElement>(null)
  const overComposerRef = useRef(overComposer)

  useEffect(() => {
    overComposerRef.current = overComposer
  }, [overComposer])

  useEffect(() => {
    const el = ghostRef.current
    if (!el) return

    const initial = readFileDragPointer()
    let posX = initial.x || drag.x
    let posY = initial.y || drag.y
    let prevTargetX = posX
    let smoothVx = 0
    let angle = 0
    let angularVel = 0
    let scale = 0.96
    let lastTime = performance.now()
    const startTime = lastTime
    const reduced = prefersFileDragReducedMotion()
    const halfW = (el.offsetWidth || 120) / 2
    const anchorY = (el.offsetHeight || 28) * 0.36

    const report = (pose: { x: number; y: number; angle: number; scale: number }) => {
      const r = el.getBoundingClientRect()
      reportFileGhostPose(
        pose,
        r.width > 0 ? { left: r.left, top: r.top, width: r.width, height: r.height } : null,
      )
    }

    el.style.transform = `translate3d(${(posX - halfW).toFixed(2)}px, ${(posY - anchorY).toFixed(2)}px, 0) scale(1)`
    report({ x: posX, y: posY, angle: 0, scale: 1 })

    let raf = 0
    const tick = (now: number) => {
      const dt = Math.min(Math.max((now - lastTime) / 1000, 0.001), 0.04)
      lastTime = now
      const target = readFileDragPointer()

      if (reduced) {
        posX = target.x
        posY = target.y
        const staticScale = overComposerRef.current ? 0.86 : 1
        el.style.transform = `translate3d(${(posX - halfW).toFixed(2)}px, ${(posY - anchorY).toFixed(2)}px, 0) scale(${staticScale})`
        report({ x: posX, y: posY, angle: 0, scale: staticScale })
        raf = requestAnimationFrame(tick)
        return
      }

      const follow = 1 - Math.exp(-32 * dt)
      posX += (target.x - posX) * follow
      posY += (target.y - posY) * follow

      const rawVx = (target.x - prevTargetX) / dt
      prevTargetX = target.x
      smoothVx += (rawVx - smoothVx) * (1 - Math.exp(-16 * dt))

      const swayScale = overComposerRef.current ? 0.4 : 1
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

      const targetScale = overComposerRef.current ? 0.86 : 1.03
      scale += (targetScale - scale) * (1 - Math.exp(-20 * dt))

      el.style.transform = `translate3d(${(posX - halfW).toFixed(2)}px, ${(posY - anchorY).toFixed(2)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${scale.toFixed(3)})`
      report({ x: posX, y: posY, angle, scale })
      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [drag.x, drag.y])

  return (
    <div
      ref={ghostRef}
      data-overlay-layer=""
      className="kp-file-drag-ghost"
      data-over-composer={overComposer || undefined}
      aria-hidden
    >
      <FileGhostContents drag={drag} />
    </div>
  )
}

function findInsertedChip(
  composer: HTMLElement | null,
  beforeChips: Set<Element>,
): HTMLElement | null {
  if (!composer) return null
  const chips = Array.from(composer.querySelectorAll<HTMLElement>('[data-chip]'))
  const added = chips.find((chip) => !beforeChips.has(chip))
  if (!added) return null
  const rect = added.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? added : null
}

function resolveComposerLandingPoint(
  composer: HTMLElement | null,
  fallbackX: number,
  fallbackY: number,
): { x: number; y: number; height: number } {
  if (!composer) return { x: fallbackX, y: fallbackY, height: 22 }
  const editorDom = composer.querySelector<HTMLElement>('.cm-editor')
  const view = editorDom ? EditorView.findFromDOM(editorDom) : null
  if (view) {
    // Target the newly inserted @mention right before the trailing space at the caret.
    const head = Math.max(0, view.state.selection.main.head - 2)
    const coords = view.coordsAtPos(head) ?? view.coordsAtPos(view.state.selection.main.head)
    if (coords && (coords.bottom > coords.top || coords.left > 0)) {
      const h = Math.max(18, coords.bottom - coords.top)
      return { x: coords.left, y: coords.top + h / 2, height: h }
    }
  }
  const content = composer.querySelector<HTMLElement>('.cm-content') ?? composer
  const rect = content.getBoundingClientRect()
  if (rect.width > 0 && rect.height > 0) {
    return {
      x: rect.left + Math.min(72, rect.width / 2),
      y: rect.top + Math.min(20, rect.height / 2),
      height: 22,
    }
  }
  return { x: fallbackX, y: fallbackY, height: 22 }
}

/**
 * Post-drop flight animation reusing `BoardDragOverlay`'s settling motion: glides the compact
 * dragged file pill straight to the newly inserted composer chip (or exact CodeMirror caret
 * coordinates while the chip's React root mounts) and cross-fades cleanly into place.
 */
function SettlingFileChipGhost({
  settling,
  onDone,
}: {
  settling: FileSettlingDrop
  onDone: (id: number) => void
}) {
  const ref = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return

    const halfW = (el.offsetWidth || 120) / 2
    const halfH = (el.offsetHeight || 28) / 2
    const pillH = el.offsetHeight || 28

    // Place synchronously at the exact release center on frame 0 so there is zero flash at (0, 0).
    el.style.opacity = '1'
    el.style.transform = `translate3d(${(settling.fromCenterX - halfW).toFixed(2)}px, ${(settling.fromCenterY - halfH).toFixed(2)}px, 0) rotate(${settling.fromAngle.toFixed(2)}deg) scale(${settling.fromScale.toFixed(3)})`

    let softTarget: HTMLElement | null = null
    let raf = 0

    const restoreSoftTarget = () => {
      if (softTarget) {
        softTarget.style.opacity = ''
        softTarget.style.transition = ''
        softTarget = null
      }
    }

    const composer = findFileComposerElement(settling.drag.sessionId)
    const initialLanding = resolveComposerLandingPoint(
      composer,
      settling.fromCenterX,
      settling.fromCenterY,
    )
    let targetX = initialLanding.x
    let targetY = initialLanding.y
    let targetScale = Math.max(0.62, Math.min(0.84, initialLanding.height / pillH || 0.72))
    let chipLocked = false

    const lockChipIfMounted = () => {
      if (chipLocked) return
      const liveComposer = findFileComposerElement(settling.drag.sessionId)
      const inserted = findInsertedChip(liveComposer, settling.beforeChips)
      if (!inserted) return
      chipLocked = true
      const rect = inserted.getBoundingClientRect()
      targetX = rect.left + rect.width / 2
      targetY = rect.top + rect.height / 2
      targetScale = Math.max(0.62, Math.min(0.84, rect.height / pillH || 0.72))
      softTarget = inserted
      softTarget.style.opacity = '0.18'
      softTarget.style.transition = `opacity ${SETTLE_DURATION_MS}ms ease`
      requestAnimationFrame(() => {
        if (softTarget) softTarget.style.opacity = '1'
      })
    }

    lockChipIfMounted()
    const startTime = performance.now()
    const step = (now: number) => {
      // ChipWidget mounts via an async createRoot render; lock onto it as soon as it lands in the DOM.
      if (!chipLocked) lockChipIfMounted()
      const rawT = Math.min(1, (now - startTime) / SETTLE_DURATION_MS)
      const eased = 1 - Math.pow(1 - rawT, 3.5)

      const x = settling.fromCenterX + (targetX - settling.fromCenterX) * eased
      const y = settling.fromCenterY + (targetY - settling.fromCenterY) * eased
      const angle = settling.fromAngle * (1 - eased)
      const scale = settling.fromScale + (targetScale - settling.fromScale) * eased
      const fade = Math.pow(Math.max(0, 1 - rawT), 1.35)

      el.style.opacity = fade.toFixed(3)
      el.style.transform = `translate3d(${(x - halfW).toFixed(2)}px, ${(y - halfH).toFixed(2)}px, 0) rotate(${angle.toFixed(2)}deg) scale(${scale.toFixed(3)})`

      if (rawT < 1) {
        raf = requestAnimationFrame(step)
      } else {
        restoreSoftTarget()
        onDone(settling.id)
      }
    }

    raf = requestAnimationFrame(step)

    return () => {
      cancelAnimationFrame(raf)
      restoreSoftTarget()
    }
  }, [settling, onDone])

  return (
    <div
      ref={ref}
      data-overlay-layer=""
      className="kp-file-drag-ghost kp-file-drag-ghost--settling"
      data-over-composer
      aria-hidden
    >
      <FileGhostContents drag={settling.drag} />
    </div>
  )
}

/**
 * Global portal overlay for Files pane drags (tree rows, filtered files, and open file tabs):
 * uses a compact file pill UI while reusing `BoardDragOverlay`'s composer drop ring, damped
 * spring-pendulum physics motion, and post-drop chip settling glide.
 */
export function FileDragOverlay() {
  const { t } = useTranslation('files')
  const dragging = useFileDragStore((s) => s.dragging)
  const overComposer = useFileDragStore((s) => s.overComposer)
  const settling = useFileDragStore((s) => s.settling)

  useEffect(() => {
    if (!dragging) return
    document.body.classList.add('kb-drag-active')
    return () => document.body.classList.remove('kb-drag-active')
  }, [dragging])

  if (typeof document === 'undefined') return null
  if (!dragging && !settling) return null

  const composerRect = dragging ? findFileComposerRect(dragging.sessionId) : null

  return createPortal(
    <>
      {dragging && composerRect && (
        <div
          data-overlay-layer=""
          className="kb-mobile-composer-ring kb-desktop-composer-ring"
          data-over={overComposer || undefined}
          style={{
            left: composerRect.left,
            top: composerRect.top,
            width: composerRect.width,
            height: composerRect.height,
          }}
        >
          <span className="kb-mobile-composer-ring__badge">
            {dragging.entries.length === 1
              ? t('drag.overlaySingle', { name: nameOf(dragging.entries[0]!.path) })
              : t('drag.overlayMany', { count: dragging.entries.length })}
          </span>
        </div>
      )}
      {dragging && <FloatingFileSwayGhost drag={dragging} overComposer={overComposer} />}
      {settling && (
        <SettlingFileChipGhost
          key={settling.id}
          settling={settling}
          onDone={clearFileSettlingDrop}
        />
      )}
    </>,
    document.body,
  )
}
