// Live-squeeze Pointer Events drag-and-drop with Web Animations FLIP for the 4-column widget grid.
// Keeps React state as source of truth while animating sibling slots in real time as the user drags.

import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import {
  widgetMetaOf,
  type TrayWidgetItem,
  type TrayWidgetKind,
  type TrayWidgetSize,
} from '@shared/tray'
import MinusSignIcon from '@hugeicons/core-free-icons/MinusSignIcon'
import { Glyph } from '@renderer/features/shell/glyph'
import { t } from './i18n'

const SPRING_EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'

interface StaticRect {
  left: number
  right: number
  top: number
  bottom: number
  width: number
  height: number
}

interface AvoidGuard {
  kind: TrayWidgetKind
  axis: 'x' | 'y'
  dir: -1 | 1
  x: number
  y: number
}

type AnimatedSlot = HTMLDivElement & { _flipAnim?: Animation | null }

function spanClassOf(size: TrayWidgetSize): string {
  return size === '4x2-bars' ? 'tray-span-4x2' : `tray-span-${size}`
}

function sizeBadgeText(size: TrayWidgetSize): string {
  if (size === '4x2-bars') return t('widgets.sizeBars')
  return size.replace('x', '×')
}

function captureVisualRects(grid: HTMLElement | null): Map<TrayWidgetKind, DOMRect> {
  const map = new Map<TrayWidgetKind, DOMRect>()
  if (!grid) return map
  grid.querySelectorAll<HTMLElement>('[data-widget-kind]').forEach((el) => {
    const kind = el.dataset.widgetKind as TrayWidgetKind | undefined
    if (kind) map.set(kind, el.getBoundingClientRect())
  })
  return map
}

function cancelFlipAnims(grid: HTMLElement | null, excludeKind?: TrayWidgetKind | null): void {
  if (!grid) return
  grid.querySelectorAll<AnimatedSlot>('[data-widget-kind]').forEach((el) => {
    if (excludeKind && el.dataset.widgetKind === excludeKind) return
    if (el._flipAnim) {
      el._flipAnim.cancel()
      el._flipAnim = null
    }
  })
}

function reducedMotion(): boolean {
  return (
    document.documentElement.dataset.reduceMotion === 'always' ||
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  )
}

function playFlipAnims(
  grid: HTMLElement | null,
  beforeRects: ReadonlyMap<TrayWidgetKind, DOMRect>,
  excludeKind?: TrayWidgetKind | null,
): void {
  if (!grid || reducedMotion()) return
  grid.querySelectorAll<AnimatedSlot>('[data-widget-kind]').forEach((el) => {
    const kind = el.dataset.widgetKind as TrayWidgetKind | undefined
    if (!kind || kind === excludeKind) return
    const next = el.getBoundingClientRect()
    const prev = beforeRects.get(kind)
    if (!prev) {
      const anim = el.animate(
        [
          { opacity: 0, transform: 'scale(0.92)' },
          { opacity: 1, transform: 'scale(1)' },
        ],
        { duration: 200, easing: SPRING_EASE },
      )
      el._flipAnim = anim
      anim.onfinish = () => {
        if (el._flipAnim === anim) el._flipAnim = null
      }
      return
    }
    const dx = prev.left - next.left
    const dy = prev.top - next.top
    if (Math.abs(dx) <= 0.5 && Math.abs(dy) <= 0.5) return
    const anim = el.animate(
      [
        { transform: `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)` },
        { transform: 'translate3d(0, 0, 0)' },
      ],
      { duration: 220, easing: SPRING_EASE },
    )
    el._flipAnim = anim
    anim.onfinish = () => {
      if (el._flipAnim === anim) el._flipAnim = null
    }
  })
}

function rectDist(r: StaticRect, x: number, y: number): number {
  const cx = Math.max(r.left, Math.min(x, r.right))
  const cy = Math.max(r.top, Math.min(y, r.bottom))
  return Math.hypot(x - cx, y - cy)
}

function ResizeCornerIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" aria-hidden className="block">
      <path
        d="M19 13V19H13"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="2"
      />
    </svg>
  )
}

export interface WidgetGridProps {
  items: readonly TrayWidgetItem[]
  editing: boolean
  onChange(next: TrayWidgetItem[]): void
  renderWidget(item: TrayWidgetItem): ReactNode
}

export function WidgetGrid({ items, editing, onChange, renderWidget }: WidgetGridProps) {
  const gridRef = useRef<HTMLDivElement | null>(null)
  const itemsRef = useRef<readonly TrayWidgetItem[]>(items)
  const onChangeRef = useRef(onChange)
  useLayoutEffect(() => {
    itemsRef.current = items
    onChangeRef.current = onChange
  }, [items, onChange])

  // Tracks the pre-mutation rects for React-driven FLIP transitions (add, remove, resize, preset).
  const pendingFlipRef = useRef<{
    before: Map<TrayWidgetKind, DOMRect>
    excludeKind?: TrayWidgetKind | null
  } | null>(null)

  const activeDragRef = useRef<{
    cancel(): void
    flushSettle?(): void
    kind: TrayWidgetKind
  } | null>(null)

  const prevRectsRef = useRef<Map<TrayWidgetKind, DOMRect>>(new Map())
  const skipNextAutoFlipRef = useRef(false)

  const commitWithFlip = (next: TrayWidgetItem[], excludeKind?: TrayWidgetKind | null): void => {
    const grid = gridRef.current
    if (grid) {
      pendingFlipRef.current = { before: captureVisualRects(grid), excludeKind }
      cancelFlipAnims(grid, excludeKind)
    }
    onChangeRef.current(next)
  }

  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid) return
    if (skipNextAutoFlipRef.current) {
      skipNextAutoFlipRef.current = false
      pendingFlipRef.current = null
      prevRectsRef.current = captureVisualRects(grid)
      return
    }
    const pending = pendingFlipRef.current
    pendingFlipRef.current = null
    if (pending) {
      playFlipAnims(grid, pending.before, pending.excludeKind)
    } else if (editing && prevRectsRef.current.size > 0) {
      playFlipAnims(grid, prevRectsRef.current)
    }
    prevRectsRef.current = captureVisualRects(grid)
  }, [items, editing])

  // Cancel any in-flight drag when exiting edit mode or unmounting.
  useEffect(() => {
    if (!editing && activeDragRef.current) {
      activeDragRef.current.cancel()
      activeDragRef.current = null
    }
  }, [editing])

  useEffect(() => {
    return () => {
      activeDragRef.current?.cancel()
      activeDragRef.current = null
    }
  }, [])

  const handleRemove = (kind: TrayWidgetKind): void => {
    commitWithFlip(itemsRef.current.filter((item) => item.kind !== kind))
  }

  const handleResize = (kind: TrayWidgetKind): void => {
    const meta = widgetMetaOf(kind)
    if (meta.sizes.length <= 1) return
    commitWithFlip(
      itemsRef.current.map((item) => {
        if (item.kind !== kind) return item
        const nextSize = meta.sizes[(meta.sizes.indexOf(item.size) + 1) % meta.sizes.length]!
        return { ...item, size: nextSize }
      }),
    )
  }

  const handlePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
    kind: TrayWidgetKind,
  ): void => {
    if (!editing || event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('[data-edit-control]')) return

    if (activeDragRef.current) {
      if (activeDragRef.current.flushSettle) activeDragRef.current.flushSettle()
      else return
    }

    const grid = gridRef.current
    const slot = event.currentTarget
    if (!grid) return

    const startX = event.clientX
    const startY = event.clientY
    let started = false
    let settling = false
    let ghost: HTMLDivElement | null = null
    let ghostInner: HTMLDivElement | null = null
    let grabDx = 0
    let grabDy = 0
    let ghostX = 0
    let ghostY = 0
    let initialOrder: TrayWidgetItem[] = []
    let liveItems: TrayWidgetItem[] = []
    let staticRects = new Map<TrayWidgetKind, StaticRect>()
    let gridOrigin: { left: number; top: number } | null = null
    let avoidGuard: AvoidGuard | null = null

    const findSlot = (k: TrayWidgetKind): HTMLDivElement | null =>
      grid.querySelector<HTMLDivElement>(`[data-widget-kind="${k}"]`)

    const snapshotStatic = (): void => {
      const gR = grid.getBoundingClientRect()
      gridOrigin = { left: gR.left, top: gR.top }
      staticRects = new Map()
      grid.querySelectorAll<HTMLElement>('[data-widget-kind]').forEach((el) => {
        const k = el.dataset.widgetKind as TrayWidgetKind | undefined
        if (!k) return
        const r = el.getBoundingClientRect()
        staticRects.set(k, {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
        })
      })
    }

    const getRect = (k: TrayWidgetKind): StaticRect | null => {
      const raw = staticRects.get(k)
      if (!raw || !gridOrigin) return null
      const gR = grid.getBoundingClientRect()
      const sx = gR.left - gridOrigin.left
      const sy = gR.top - gridOrigin.top
      return {
        left: raw.left + sx,
        right: raw.right + sx,
        top: raw.top + sy,
        bottom: raw.bottom + sy,
        width: raw.width,
        height: raw.height,
      }
    }

    const commitMove = (
      fromIdx: number,
      toIdx: number,
      hitInfo: { kind: TrayWidgetKind; axis: 'x' | 'y'; dir: -1 | 1 } | null,
      px: number,
      py: number,
    ): void => {
      if (fromIdx === toIdx || toIdx < 0 || toIdx >= liveItems.length) return
      const before = captureVisualRects(grid)
      const next = [...liveItems]
      const [moved] = next.splice(fromIdx, 1)
      if (!moved) return
      next.splice(toIdx, 0, moved)
      liveItems = next

      // Reorder DOM directly during drag for 60fps squeeze; commit to React state on drop.
      const draggedSlot = findSlot(kind)
      if (draggedSlot) {
        const siblings = [...grid.children].filter((el) => el !== draggedSlot)
        grid.insertBefore(draggedSlot, siblings[toIdx] ?? null)
      }
      cancelFlipAnims(grid, kind)
      snapshotStatic()

      avoidGuard = null
      if (hitInfo) {
        const nr = getRect(hitInfo.kind)
        if (
          nr &&
          px >= nr.left - 4 &&
          px <= nr.right + 4 &&
          py >= nr.top - 4 &&
          py <= nr.bottom + 4
        ) {
          avoidGuard = {
            kind: hitInfo.kind,
            axis: hitInfo.axis,
            dir: hitInfo.dir,
            x: px,
            y: py,
          }
        }
      }
      playFlipAnims(grid, before, kind)
    }

    const evaluate = (pointerX: number, pointerY: number): void => {
      const curG = grid.getBoundingClientRect()
      const fromIdx = liveItems.findIndex((x) => x.kind === kind)
      if (fromIdx < 0) return

      const gW = ghost ? ghost.offsetWidth : 0
      const gH = ghost ? ghost.offsetHeight : 0
      const blend = gH > 80 ? 0.35 : 0.15
      const px = pointerX * (1 - blend) + (ghostX + gW / 2) * blend
      const py = pointerY * (1 - blend) + (ghostY + gH / 2) * blend

      if (py < curG.top + 8) {
        if (fromIdx !== 0) commitMove(fromIdx, 0, null, px, py)
        return
      }
      if (py > curG.bottom - 8) {
        const last = liveItems.length - 1
        if (fromIdx !== last) commitMove(fromIdx, last, null, px, py)
        return
      }

      let hitKind: TrayWidgetKind | null = null
      let hitRect: StaticRect | null = null
      let bestDist = Infinity
      for (const it of liveItems) {
        if (it.kind === kind) continue
        const r = getRect(it.kind)
        if (!r) continue
        if (px >= r.left && px <= r.right && py >= r.top && py <= r.bottom) {
          hitKind = it.kind
          hitRect = r
          break
        }
        const d = rectDist(r, px, py)
        if (d < bestDist && d <= 16) {
          bestDist = d
          hitKind = it.kind
          hitRect = r
        }
      }
      if (avoidGuard && avoidGuard.kind !== hitKind) avoidGuard = null
      if (!hitKind || !hitRect) return

      const hitIdx = liveItems.findIndex((x) => x.kind === hitKind)
      if (hitIdx < 0) return
      if (avoidGuard && avoidGuard.kind === hitKind) {
        const delta = avoidGuard.axis === 'y' ? py - avoidGuard.y : px - avoidGuard.x
        if (delta * -avoidGuard.dir < 22) return
        avoidGuard = null
      }

      const phRect = getRect(kind)
      if (!phRect) return
      const dragFull = phRect.width > 240
      const hitFull = hitRect.width > 240

      if (dragFull && !hitFull) {
        const midY = (hitRect.top + hitRect.bottom) / 2
        const rowIndices: number[] = []
        for (let i = 0; i < liveItems.length; i++) {
          const it = liveItems[i]!
          if (it.kind === kind) continue
          const r = getRect(it.kind)
          if (
            r &&
            (Math.min(hitRect.bottom, r.bottom) - Math.max(hitRect.top, r.top) > 10 ||
              Math.abs((r.top + r.bottom) / 2 - midY) < 22)
          ) {
            rowIndices.push(i)
          }
        }
        if (rowIndices.length > 0) {
          const ratioY = (py - hitRect.top) / Math.max(1, hitRect.height)
          if (hitIdx < fromIdx && ratioY < 0.78) {
            commitMove(
              fromIdx,
              Math.min(...rowIndices),
              { kind: hitKind, axis: 'y', dir: -1 },
              px,
              py,
            )
            return
          }
          if (hitIdx > fromIdx && ratioY > 0.22) {
            commitMove(
              fromIdx,
              Math.max(...rowIndices),
              { kind: hitKind, axis: 'y', dir: 1 },
              px,
              py,
            )
            return
          }
          return
        }
      }

      const overlapX = Math.max(
        0,
        Math.min(hitRect.right, phRect.right) - Math.max(hitRect.left, phRect.left),
      )
      const overlapY = Math.max(
        0,
        Math.min(hitRect.bottom, phRect.bottom) - Math.max(hitRect.top, phRect.top),
      )
      const axis: 'x' | 'y' =
        dragFull || hitFull
          ? 'y'
          : overlapY > Math.min(hitRect.height, phRect.height) * 0.45
            ? 'x'
            : overlapX > Math.min(hitRect.width, phRect.width) * 0.45
              ? 'y'
              : 'x'
      const ratio =
        axis === 'y'
          ? (py - hitRect.top) / Math.max(1, hitRect.height)
          : (px - hitRect.left) / Math.max(1, hitRect.width)

      let targetIdx = fromIdx
      const dir: -1 | 1 = hitIdx < fromIdx ? -1 : 1
      if (hitIdx < fromIdx) {
        if (hitIdx === fromIdx - 1) {
          if (ratio < 0.78) targetIdx = hitIdx
        } else {
          targetIdx = ratio < 0.52 ? hitIdx : hitIdx + 1
        }
      } else {
        if (hitIdx === fromIdx + 1) {
          if (ratio > 0.22) targetIdx = hitIdx
        } else {
          targetIdx = ratio > 0.48 ? hitIdx : hitIdx - 1
        }
      }
      if (targetIdx !== fromIdx)
        commitMove(fromIdx, targetIdx, { kind: hitKind, axis, dir }, px, py)
    }

    const startDrag = (ev: PointerEvent): void => {
      started = true
      initialOrder = itemsRef.current.map((x) => ({ ...x }))
      liveItems = initialOrder.map((x) => ({ ...x }))
      activeDragRef.current = { kind, cancel: () => finishDrag(true) }
      cancelFlipAnims(grid)

      const startRect = slot.getBoundingClientRect()
      grabDx = startX - startRect.left
      grabDy = startY - startRect.top
      ghostX = ev.clientX - grabDx
      ghostY = ev.clientY - grabDy

      ghost = document.createElement('div')
      ghost.className = 'tray-drag-ghost'
      ghost.style.width = `${startRect.width}px`
      ghost.style.height = `${startRect.height}px`
      ghost.style.transform = `translate3d(${ghostX}px, ${ghostY}px, 0)`

      ghostInner = document.createElement('div')
      ghostInner.className = 'tray-drag-ghost-inner'
      ghostInner.innerHTML = slot.innerHTML
      ghost.appendChild(ghostInner)
      document.body.appendChild(ghost)

      if (!reducedMotion()) {
        ghostInner.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.025)' }], {
          duration: 130,
          easing: SPRING_EASE,
          fill: 'forwards',
        })
      }
      slot.classList.add('is-placeholder')
      document.body.classList.add('is-tray-dragging')
      snapshotStatic()
    }

    const restoreDomOrder = (order: readonly TrayWidgetItem[]): void => {
      const byKind = new Map<string, Element>()
      grid.querySelectorAll('[data-widget-kind]').forEach((el) => {
        const k = (el as HTMLElement).dataset.widgetKind
        if (k) byKind.set(k, el)
      })
      for (const it of order) {
        const el = byKind.get(it.kind)
        if (el) grid.appendChild(el)
      }
    }

    const finishDrag = (cancelled: boolean): void => {
      if (settling) return
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      window.removeEventListener('keydown', onKey, true)
      if (!started) return
      settling = true
      document.body.classList.remove('is-tray-dragging')

      if (cancelled) {
        const before = captureVisualRects(grid)
        restoreDomOrder(initialOrder)
        cancelFlipAnims(grid, kind)
        playFlipAnims(grid, before, kind)
      }

      const endRect = slot.getBoundingClientRect()
      ghost?.classList.add('is-settling')

      let done = false
      let timer: ReturnType<typeof setTimeout> | null = null
      let fly: Animation | null = null
      let scl: Animation | null = null

      const cleanup = (): void => {
        if (done) return
        done = true
        if (timer) clearTimeout(timer)
        fly?.cancel()
        scl?.cancel()
        slot.classList.remove('is-placeholder')
        ghost?.remove()
        activeDragRef.current = null
        if (!cancelled) {
          const changed = liveItems.some((it, i) => it.kind !== initialOrder[i]?.kind)
          if (changed) {
            skipNextAutoFlipRef.current = true
            onChangeRef.current(liveItems)
          }
        }
      }

      activeDragRef.current = { kind, cancel: cleanup, flushSettle: cleanup }

      if (ghost && ghostInner && !reducedMotion()) {
        fly = ghost.animate(
          [
            { transform: `translate3d(${ghostX}px, ${ghostY}px, 0)` },
            { transform: `translate3d(${endRect.left}px, ${endRect.top}px, 0)` },
          ],
          { duration: 180, easing: SPRING_EASE, fill: 'forwards' },
        )
        scl = ghostInner.animate([{ transform: 'scale(1.025)' }, { transform: 'scale(1)' }], {
          duration: 180,
          easing: SPRING_EASE,
          fill: 'forwards',
        })
        timer = setTimeout(cleanup, 250)
        fly.onfinish = cleanup
        fly.oncancel = cleanup
      } else {
        cleanup()
      }
    }

    const onMove = (ev: PointerEvent): void => {
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 4) return
        startDrag(ev)
      }
      ev.preventDefault()
      ghostX = ev.clientX - grabDx
      ghostY = ev.clientY - grabDy
      if (ghost) ghost.style.transform = `translate3d(${ghostX}px, ${ghostY}px, 0)`
      evaluate(ev.clientX, ev.clientY)
    }

    const onUp = (): void => finishDrag(false)
    const onCancel = (): void => finishDrag(true)
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        ev.preventDefault()
        ev.stopPropagation()
        finishDrag(true)
      }
    }

    window.addEventListener('pointermove', onMove, { passive: false })
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    window.addEventListener('keydown', onKey, true)
  }

  return (
    <div ref={gridRef} className="tray-grid">
      {items.length === 0 ? (
        <div className="tray-empty-grid">{t('edit.emptyGrid')}</div>
      ) : (
        items.map((item) => {
          const meta = widgetMetaOf(item.kind)
          const canResize = meta.sizes.length > 1
          const nextSize = canResize
            ? meta.sizes[(meta.sizes.indexOf(item.size) + 1) % meta.sizes.length]!
            : null
          return (
            <div
              key={item.kind}
              data-widget-kind={item.kind}
              data-widget-size={item.size}
              className={`tray-slot ${spanClassOf(item.size)}`}
              onPointerDown={(e) => handlePointerDown(e, item.kind)}
            >
              {renderWidget(item)}
              {editing && (
                <>
                  <button
                    type="button"
                    data-edit-control
                    aria-label={t('edit.remove')}
                    title={t('edit.remove')}
                    className="tray-edit-remove"
                    onClick={(e) => {
                      e.stopPropagation()
                      handleRemove(item.kind)
                    }}
                  >
                    <Glyph icon={MinusSignIcon} size={10} />
                  </button>
                  {canResize && nextSize && (
                    <button
                      type="button"
                      data-edit-control
                      aria-label={t('edit.resize', { size: sizeBadgeText(nextSize) })}
                      title={t('edit.resize', { size: sizeBadgeText(nextSize) })}
                      className="tray-edit-resize"
                      onClick={(e) => {
                        e.stopPropagation()
                        handleResize(item.kind)
                      }}
                    >
                      <span className="tray-edit-resize-tag">{sizeBadgeText(nextSize)}</span>
                      <ResizeCornerIcon />
                    </button>
                  )}
                </>
              )}
            </div>
          )
        })
      )}
    </div>
  )
}
