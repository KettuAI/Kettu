// Whole-canvas comment pin overlay: renders screen-space 7-state comment pins, proximity clusters
// at low zoom, area outlines, drag-to-repin across frames, and area-drag commenting on frames.
// Kept outside `canvas-editor.tsx` to preserve its size budget and minimize merge overlap.

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { gatherPins, type PlacedPin } from '@shared/artifact-comment-work'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import type { Box, CanvasPage } from '@shared/canvas-doc'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { clampZoom, type Camera } from './camera'
import { useCanvasState, type CanvasControls } from './canvas-controls'
import { contains } from './canvas-model'
import { ClusterPin, CommentPin } from './comment-pin'
import { useCommentSurface } from './comment-surface-context'
import { commentPinState, threadNumbers } from './comment-threads'
import type { EditorFrame } from './editor'
import { useShell } from './viewer-shell-context'

const PIN = 22
const AREA_DRAG_MIN_PX = 10

interface ScreenRect {
  left: number
  top: number
  width: number
  height: number
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function overlapArea(a: Box, b: Box): number {
  const x = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const y = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return x * y
}

export function CanvasCommentPins({
  pages,
  controls,
  stage,
  version,
  commentMode,
  editorFrames,
  onMove,
}: {
  pages: readonly CanvasPage[]
  controls: CanvasControls
  stage: React.RefObject<HTMLDivElement | null>
  version: number
  commentMode: boolean
  editorFrames: React.RefObject<Map<string, EditorFrame>>
  onMove: (target: Camera, fitted?: boolean) => void
}) {
  const surface = useCommentSurface()
  const { insets } = useShell()
  const canvasState = useCanvasState(controls)
  const camX = canvasState.x ?? 0
  const camY = canvasState.y ?? 0
  const camZ = canvasState.zoom || 1
  const [liveArea, setLiveArea] = useState<ScreenRect | null>(null)
  const [locatedBoxes, setLocatedBoxes] = useState<Record<string, Box | null>>({})

  const visibleThreads = useMemo(() => {
    const all = surface.threads ?? []
    if (!surface.pinsVisible) return []
    const numbers = threadNumbers(all)
    const byFile = new Map(pages.map((p, index) => [p.file, { page: p, number: index + 1 }]))
    return all
      .filter((thread) =>
        surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null,
      )
      .flatMap((thread) => {
        const match = byFile.get(thread.anchor.path)
        if (!match) return []
        return [{ thread, n: numbers.get(thread.id) ?? 0, page: match.page, number: match.number }]
      })
  }, [surface.threads, surface.pinsVisible, surface.showResolved, pages])

  // Best-effort locate for element-anchored threads inside live frames so overview pins sit over
  // their real element rather than only the frame corner.
  const locateKey = visibleThreads
    .filter(
      ({ thread }) => !thread.anchor.point && !thread.anchor.area && thread.anchor.offset !== null,
    )
    .map(({ thread, page }) => `${thread.id}:${page.id}:${thread.anchor.offset}`)
    .join('|')
  useEffect(() => {
    let alive = true
    for (const { thread, page } of visibleThreads) {
      if (thread.anchor.point || thread.anchor.area || thread.anchor.offset === null) continue
      const frame = editorFrames.current.get(page.id)
      if (!frame) continue
      void frame.locate(thread.anchor.offset).then((box) => {
        if (!alive) return
        setLocatedBoxes((prev) => {
          const prevBox = prev[thread.id]
          if (
            prevBox?.x === box?.x &&
            prevBox?.y === box?.y &&
            prevBox?.width === box?.width &&
            prevBox?.height === box?.height
          ) {
            return prev
          }
          return { ...prev, [thread.id]: box }
        })
      })
    }
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateKey, editorFrames])

  // Area-drag commenting on frames while in Comment mode: dragging >= 10px starting on a frame
  // draws a dashed box and opens a draft anchored to the frame it covers most; short clicks pass
  // straight through to CanvasEditor's element picker.
  const surfaceRef = useRef(surface)
  const pagesRef = useRef(pages)
  const camRef = useRef({ x: camX, y: camY, z: camZ })
  const versionRef = useRef(version)
  useEffect(() => {
    surfaceRef.current = surface
    pagesRef.current = pages
    camRef.current = { x: camX, y: camY, z: camZ }
    versionRef.current = version
  })

  useEffect(() => {
    const el = stage.current
    if (!el || !commentMode) return
    let active: {
      pointerId: number
      startX: number
      startY: number
      dragging: boolean
      rect: DOMRect
    } | null = null

    const onDown = (event: PointerEvent) => {
      if (event.button !== 0 || event.shiftKey) return
      const target = event.target as Element | null
      if (target?.closest('[data-over], .k-vt-pop, .k-ce-acts, .k-ce-fbar')) return
      const rect = el.getBoundingClientRect()
      const sx = event.clientX - rect.left
      const sy = event.clientY - rect.top
      const { x, y, z } = camRef.current
      const cx = (sx - x) / z
      const cy = (sy - y) / z
      if (!pagesRef.current.some((p) => contains(p, cx, cy))) return
      active = { pointerId: event.pointerId, startX: sx, startY: sy, dragging: false, rect }
    }

    const onMove = (event: PointerEvent) => {
      if (!active || event.pointerId !== active.pointerId) return
      const sx = event.clientX - active.rect.left
      const sy = event.clientY - active.rect.top
      if (!active.dragging) {
        if (Math.hypot(sx - active.startX, sy - active.startY) < AREA_DRAG_MIN_PX) return
        active.dragging = true
      }
      event.stopPropagation()
      setLiveArea({
        left: Math.min(active.startX, sx),
        top: Math.min(active.startY, sy),
        width: Math.abs(sx - active.startX),
        height: Math.abs(sy - active.startY),
      })
    }

    const onUp = (event: PointerEvent) => {
      if (!active || event.pointerId !== active.pointerId) return
      const current = active
      active = null
      setLiveArea(null)
      if (!current.dragging) return
      event.stopPropagation()
      const sx = event.clientX - current.rect.left
      const sy = event.clientY - current.rect.top
      const left = Math.min(current.startX, sx)
      const top = Math.min(current.startY, sy)
      const width = Math.abs(sx - current.startX)
      const height = Math.abs(sy - current.startY)
      const { x, y, z } = camRef.current
      const box: Box = {
        x: (left - x) / z,
        y: (top - y) / z,
        width: width / z,
        height: height / z,
      }
      let best: { page: CanvasPage; idx: number; area: number } | null = null
      pagesRef.current.forEach((p, idx) => {
        const hit = overlapArea(box, p)
        if (hit > 0 && (!best || hit > best.area)) best = { page: p, idx, area: hit }
      })
      if (!best) return
      const chosen = best as { page: CanvasPage; idx: number; area: number }
      const p = chosen.page
      const ax1 = clamp01((box.x - p.x) / p.width)
      const ay1 = clamp01((box.y - p.y) / p.height)
      const ax2 = clamp01((box.x + box.width - p.x) / p.width)
      const ay2 = clamp01((box.y + box.height - p.y) / p.height)
      const anchor: CommentAnchor = {
        version: versionRef.current,
        path: p.file,
        page: { number: chosen.idx + 1, name: p.name },
        offset: null,
        tag: null,
        text: '',
        missing: false,
        area: {
          x: Math.round(ax1 * 1000) / 1000,
          y: Math.round(ay1 * 1000) / 1000,
          w: Math.round(Math.max(0.01, ax2 - ax1) * 1000) / 1000,
          h: Math.round(Math.max(0.01, ay2 - ay1) * 1000) / 1000,
        },
      }
      surfaceRef.current.openDraft(anchor, {
        left: current.rect.left + left,
        top: current.rect.top + top,
        right: current.rect.left + left + width,
        bottom: current.rect.top + top + height,
      })
    }

    const onCancel = () => {
      active = null
      setLiveArea(null)
    }

    el.addEventListener('pointerdown', onDown, true)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('pointerup', onUp, true)
    window.addEventListener('pointercancel', onCancel, true)
    return () => {
      el.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('pointerup', onUp, true)
      window.removeEventListener('pointercancel', onCancel, true)
    }
  }, [stage, commentMode])

  if (!surface.pinsVisible && !liveArea) return null

  // Map each visible thread to canvas coordinates, then screen pixels for clustering.
  const fallbackCount = new Map<string, number>()
  const placed: PlacedPin<{
    thread: CommentThread
    n: number
    page: CanvasPage
    worldX: number
    worldY: number
  }>[] = visibleThreads.map(({ thread, n, page }) => {
    let worldX: number
    let worldY: number
    if (thread.anchor.point) {
      worldX = page.x + thread.anchor.point.x * page.width
      worldY = page.y + thread.anchor.point.y * page.height
    } else if (thread.anchor.area) {
      worldX = page.x + (thread.anchor.area.x + thread.anchor.area.w) * page.width
      worldY = page.y + thread.anchor.area.y * page.height
    } else {
      const box = locatedBoxes[thread.id]
      if (box) {
        worldX = page.x + box.x + box.width
        worldY = page.y + box.y
      } else {
        const idx = fallbackCount.get(page.id) ?? 0
        fallbackCount.set(page.id, idx + 1)
        worldX = page.x + page.width - 14 - idx * 28
        worldY = page.y + 14
      }
    }
    return {
      id: thread.id,
      x: worldX * camZ + camX,
      y: worldY * camZ + camY,
      pinned: surface.activeThreadId === thread.id,
      data: { thread, n, page, worldX, worldY },
    }
  })

  const gathered = gatherPins(placed, 19)

  // Highlight area outline for the currently active or hovered area-anchored thread.
  const focusId = surface.activeThreadId ?? surface.hoveredThreadId
  const focusEntry = focusId ? visibleThreads.find((item) => item.thread.id === focusId) : null
  const focusArea = focusEntry?.thread.anchor.area ?? null
  const focusAreaRect: ScreenRect | null =
    focusEntry && focusArea
      ? {
          left: (focusEntry.page.x + focusArea.x * focusEntry.page.width) * camZ + camX,
          top: (focusEntry.page.y + focusArea.y * focusEntry.page.height) * camZ + camY,
          width: focusArea.w * focusEntry.page.width * camZ,
          height: focusArea.h * focusEntry.page.height * camZ,
        }
      : null

  const dropOnCanvas = async (
    thread: CommentThread,
    clientX: number,
    clientY: number,
  ): Promise<boolean> => {
    const rect = stage.current?.getBoundingClientRect()
    if (!rect) return false
    const cx = (clientX - rect.left - camX) / camZ
    const cy = (clientY - rect.top - camY) / camZ
    const idx = pages.findLastIndex((p) => contains(p, cx, cy))
    if (idx < 0) {
      surface.warnNowhereToPin()
      return false
    }
    const target = pages[idx]!
    const point = {
      x: Math.round(clamp01((cx - target.x) / target.width) * 1000) / 1000,
      y: Math.round(clamp01((cy - target.y) / target.height) * 1000) / 1000,
    }
    return surface.repin(thread.id, {
      version,
      path: target.file,
      page: { number: idx + 1, name: target.name },
      offset: null,
      tag: null,
      text: '',
      missing: false,
      point,
    })
  }

  return (
    <>
      {focusAreaRect && <div aria-hidden className="k-carea" style={focusAreaRect} />}
      {liveArea && <div aria-hidden className="k-carea k-carea--live" style={liveArea} />}
      {gathered.map((item) => {
        if (item.kind === 'group') {
          return (
            <ClusterPin
              key={item.id}
              count={item.pins.length}
              style={{ left: item.x - PIN / 2, top: item.y - PIN / 2 }}
              onClick={() => {
                const xs = item.pins.map((p) => p.data.worldX)
                const ys = item.pins.map((p) => p.data.worldY)
                const minX = Math.min(...xs)
                const minY = Math.min(...ys)
                const maxX = Math.max(...xs)
                const maxY = Math.max(...ys)
                const bw = maxX - minX
                const bh = maxY - minY
                const rect = stage.current?.getBoundingClientRect()
                const vw = Math.max(240, (rect?.width ?? 800) - insets.left - insets.right - 88)
                const vh = Math.max(200, (rect?.height ?? 600) - 160)
                const z = clampZoom(Math.min(1.5, vw / (bw + 260), vh / (bh + 200)))
                if (Math.max(bw, bh) * z < 24) {
                  surface.focusThread(item.pins[0]!.data.thread)
                  return
                }
                const cx = (minX + maxX) / 2
                const cy = (minY + maxY) / 2
                const midX = insets.left + 44 + vw / 2
                const midY = 80 + vh / 2
                onMove({ z, x: midX - cx * z, y: midY - cy * z }, false)
              }}
            />
          )
        }
        const { thread, n } = item.pin.data
        const state = commentPinState(thread, surface.activeThreadIds)
        return (
          <CommentPin
            key={thread.id}
            thread={thread}
            n={n}
            state={state}
            held={surface.heldIds.has(thread.id)}
            active={surface.activeThreadId === thread.id}
            hovered={surface.hoveredThreadId === thread.id}
            draggable={surface.canRepin}
            style={{ left: item.pin.x - PIN / 2, top: item.pin.y - PIN / 2 }}
            onOpen={() => surface.focusThread(thread)}
            onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
            onDragDrop={(cx, cy) => dropOnCanvas(thread, cx, cy)}
          />
        )
      })}
    </>
  )
}

/**
 * The name flag of the agent writing a frame, on the frame's top right edge after its label's
 * marks: the turn's dots while its call writes the frame, its mark and name.
 */
export function FrameFlag({
  writer,
  live,
}: {
  writer: { name: string; mark: ReactNode }
  live: boolean
}) {
  return (
    <span className="k-agf-flag k-ce-label__flag" data-idle={live ? undefined : ''}>
      {live && <TurnDots phase="working" className="text-(--on-fill)" />}
      <span aria-hidden className="k-agf-mark">
        {writer.mark}
      </span>
      {writer.name}
    </span>
  )
}
