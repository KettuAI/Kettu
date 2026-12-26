// Whole-canvas comment pin overlay: renders screen-space 7-state comment pins, proximity clusters
// at low zoom, area outlines, drag-to-repin across frames, and area-drag commenting on frames.
// Kept outside `canvas-editor.tsx` to preserve its size budget and minimize merge overlap.

import { useEffect, useMemo, useRef, useState } from 'react'
import { gatherPins, type PlacedPin } from '@shared/artifact-comment-work'
import type { CommentAnchor, CommentThread } from '@shared/artifact-comments'
import type { Box, CanvasPage } from '@shared/canvas-doc'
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
  docPages,
  controls,
  stage,
  version,
  commentMode,
  editorFrames,
  onMove,
  canvas,
  onShowCanvas,
}: {
  pages: readonly CanvasPage[]
  /** All pages of the canvas document in reading order, for consistent 1..N numbering. */
  docPages?: readonly CanvasPage[]
  controls: CanvasControls
  stage: React.RefObject<HTMLDivElement | null>
  version: number
  commentMode: boolean
  editorFrames: React.RefObject<Map<string, EditorFrame>>
  onMove: (target: Camera, fitted?: boolean) => void
  /** The canvas page on show, which a walk through comments can leave for another. */
  canvas: string
  /** Shows another canvas page with this camera. */
  onShowCanvas: (canvas: string, at: Camera, fitted: boolean) => void
}) {
  const surface = useCommentSurface()
  const { insets } = useShell()
  const canvasState = useCanvasState(controls)
  const camX = canvasState.x ?? 0
  const camY = canvasState.y ?? 0
  const camZ = canvasState.zoom || 1
  const [liveArea, setLiveArea] = useState<ScreenRect | null>(null)
  const [locatedBoxes, setLocatedBoxes] = useState<Record<string, { path: string; box: Box }>>({})
  const [frameLoadSeq, setFrameLoadSeq] = useState(0)

  const docNumberById = useMemo(() => {
    const all = docPages ?? pages
    return new Map(all.map((p, index) => [p.id, index + 1]))
  }, [docPages, pages])

  const visibleThreads = useMemo(() => {
    const all = surface.threads ?? []
    if (!surface.pinsVisible) return []
    const numbers = threadNumbers(all)
    const byFile = new Map(
      pages.map((p, index) => [p.file, { page: p, number: docNumberById.get(p.id) ?? index + 1 }]),
    )
    return all
      .filter((thread) =>
        surface.showResolved ? thread.resolvedAt !== null : thread.resolvedAt === null,
      )
      .flatMap((thread) => {
        const match = byFile.get(thread.anchor.path)
        if (!match) return []
        return [{ thread, n: numbers.get(thread.id) ?? 0, page: match.page, number: match.number }]
      })
  }, [surface.threads, surface.pinsVisible, surface.showResolved, pages, docNumberById])

  // Re-trigger element locate whenever any canvas iframe finishes reloading (e.g. after a new version).
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const onLoad = (event: Event) => {
      if ((event.target as Element | null)?.tagName === 'IFRAME') {
        setFrameLoadSeq((n) => n + 1)
      }
    }
    el.addEventListener('load', onLoad, true)
    return () => el.removeEventListener('load', onLoad, true)
  }, [stage])

  // Best-effort locate for element-anchored threads inside live frames so overview pins sit over
  // their real element rather than only the frame corner. Never overwrites a known box with null
  // while the iframe reloads for a newer version; retries briefly until the frame reports it.
  const locateKey =
    `${version}:${frameLoadSeq}:` +
    visibleThreads
      .filter(
        ({ thread }) =>
          !thread.anchor.point && !thread.anchor.area && thread.anchor.offset !== null,
      )
      .map(({ thread, page }) => `${thread.id}:${page.id}:${thread.anchor.offset}`)
      .join('|')
  useEffect(() => {
    let alive = true
    const timers: ReturnType<typeof setTimeout>[] = []
    const probe = (attempt: number) => {
      if (!alive) return
      let missingAny = false
      for (const { thread, page } of visibleThreads) {
        if (thread.anchor.point || thread.anchor.area || thread.anchor.offset === null) continue
        const frame = editorFrames.current.get(page.id)
        if (!frame) {
          missingAny = true
          continue
        }
        void frame.locate(thread.anchor.offset).then((box) => {
          if (!alive) return
          if (!box) {
            if (attempt < 2) {
              timers.push(setTimeout(() => probe(attempt + 1), attempt === 0 ? 300 : 800))
            }
            return
          }
          setLocatedBoxes((prev) => {
            const prevEntry = prev[thread.id]
            if (
              prevEntry?.path === page.file &&
              prevEntry.box.x === box.x &&
              prevEntry.box.y === box.y &&
              prevEntry.box.width === box.width &&
              prevEntry.box.height === box.height
            ) {
              return prev
            }
            return { ...prev, [thread.id]: { path: page.file, box } }
          })
        })
      }
      if (missingAny && attempt < 2) {
        timers.push(setTimeout(() => probe(attempt + 1), attempt === 0 ? 300 : 800))
      }
    }
    probe(0)
    return () => {
      alive = false
      for (const timer of timers) clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locateKey, editorFrames])

  // Area-drag commenting on frames while in Comment mode: dragging >= 10px starting on a frame
  // draws a dashed box and opens a draft anchored to the frame it covers most; short clicks pass
  // straight through to CanvasEditor's element picker.
  const surfaceRef = useRef(surface)
  const pagesRef = useRef(pages)
  const docNumberRef = useRef(docNumberById)
  const camRef = useRef({ x: camX, y: camY, z: camZ })
  const versionRef = useRef(version)
  const insetsRef = useRef(insets)
  const locatedBoxesRef = useRef(locatedBoxes)
  const canvasRef = useRef({ shown: canvas, show: onShowCanvas })
  useEffect(() => {
    surfaceRef.current = surface
    pagesRef.current = pages
    docNumberRef.current = docNumberById
    camRef.current = { x: camX, y: camY, z: camZ }
    versionRef.current = version
    insetsRef.current = insets
    locatedBoxesRef.current = locatedBoxes
    canvasRef.current = { shown: canvas, show: onShowCanvas }
  })

  // Register canvas reveal (pan/zoom without opening any frame) and walk-home camera restore.
  useEffect(() => {
    const surfaceNow = surfaceRef.current
    const reveal = async (
      thread: CommentThread,
    ): Promise<{
      left: number
      top: number
      right: number
      bottom: number
    } | null> => {
      const waitForPage = async (): Promise<CanvasPage | null> => {
        for (let i = 0; i < 20; i++) {
          const hit = pagesRef.current.find((p) => p.file === thread.anchor.path)
          if (hit) return hit
          await new Promise((r) => setTimeout(r, 25))
        }
        return null
      }
      const page = await waitForPage()
      if (!page) return null
      const el = stage.current
      if (!el) return null
      const rect = el.getBoundingClientRect()
      const viewW = rect.width
      const viewH = rect.height

      // Determine the world spot and target size for this thread.
      let worldX: number
      let worldY: number
      let targetW = 120
      let targetH = 80
      if (thread.anchor.area) {
        const a = thread.anchor.area
        targetW = Math.max(40, a.w * page.width)
        targetH = Math.max(40, a.h * page.height)
        worldX = page.x + a.x * page.width + targetW
        worldY = page.y + a.y * page.height
      } else if (thread.anchor.point) {
        worldX = page.x + thread.anchor.point.x * page.width
        worldY = page.y + thread.anchor.point.y * page.height
      } else {
        let box: Box | null = null
        if (thread.anchor.offset !== null) {
          const cached = locatedBoxesRef.current[thread.id]
          if (cached && cached.path === page.file) {
            box = cached.box
          } else {
            const frame = editorFrames.current.get(page.id)
            if (frame) {
              box = await frame.locate(thread.anchor.offset).catch(() => null)
              if (box) {
                const found = box
                setLocatedBoxes((prev) => ({
                  ...prev,
                  [thread.id]: { path: page.file, box: found },
                }))
              }
            }
          }
        }
        if (box) {
          targetW = Math.max(32, box.width)
          targetH = Math.max(24, box.height)
          worldX = page.x + box.x + targetW
          worldY = page.y + box.y
        } else {
          worldX = page.x + page.width - 14
          worldY = page.y + 14
          targetW = page.width
          targetH = page.height
        }
      }

      const { x: cx, y: cy, z: cz } = camRef.current
      const leftSafe = insetsRef.current.left + 24
      const rightSafe = Math.max(leftSafe + 120, viewW - insetsRef.current.right - 24)
      const topSafe = 68
      const bottomSafe = Math.max(topSafe + 120, viewH - 76)
      const clearW = rightSafe - leftSafe
      const clearH = bottomSafe - topSafe

      const pinScreenX = worldX * cz + cx
      const pinScreenY = worldY * cz + cy
      const popSpace = 328
      const legibleZoom = cz >= 0.48 && page.width * cz >= 240
      const pinInside =
        pinScreenX >= leftSafe + 24 &&
        pinScreenX <= rightSafe - 24 &&
        pinScreenY >= topSafe + 24 &&
        pinScreenY <= bottomSafe - 24
      const roomBeside =
        rightSafe - pinScreenX >= popSpace ||
        pinScreenX - leftSafe >= popSpace ||
        clearW < popSpace + 80

      if (!legibleZoom || !pinInside || !roomBeside) {
        const minReadingZoom = Math.min(0.85, Math.max(0.55, 320 / Math.max(240, page.width)))
        const fitZoom = Math.min(
          1,
          (clearW - Math.min(popSpace, clearW * 0.45)) /
            Math.max(220, Math.min(page.width, targetW + 120)),
          clearH / Math.max(180, Math.min(page.height, targetH + 120)),
        )
        const targetZ = clampZoom(legibleZoom ? cz : Math.max(minReadingZoom, Math.min(1, fitZoom)))
        const wantX =
          clearW >= popSpace + 180
            ? leftSafe + Math.min(clearW - popSpace - 24, Math.max(80, (clearW - popSpace) * 0.65))
            : leftSafe + clearW / 2
        const wantY = topSafe + Math.min(clearH * 0.42, Math.max(60, clearH - 220))
        const nx = wantX - worldX * targetZ
        const ny = wantY - worldY * targetZ
        onMove({ x: nx, y: ny, z: targetZ }, false)
        const sx = rect.left + wantX
        const sy = rect.top + wantY
        return { left: sx - 3, top: sy - PIN + 2, right: sx + PIN - 3, bottom: sy + 2 }
      }

      const pinEl = el.querySelector<HTMLElement>(`[data-pin="${CSS.escape(thread.id)}"]`)
      if (pinEl) {
        const r = pinEl.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) {
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }
        }
      }
      const sx = rect.left + pinScreenX
      const sy = rect.top + pinScreenY
      return { left: sx - 3, top: sy - PIN + 2, right: sx + PIN - 3, bottom: sy + 2 }
    }

    surfaceNow.registerCanvasReveal(reveal)
    surfaceNow.registerWalkHome({
      capture: () => ({
        x: camRef.current.x,
        y: camRef.current.y,
        z: camRef.current.z,
        fitted: controls.get().fitted,
        canvas: canvasRef.current.shown,
      }),
      restore: (snap) => {
        const saved = snap as {
          x: number
          y: number
          z: number
          fitted: boolean
          canvas: string
        } | null
        if (!saved) return
        // Each canvas page has a camera of its own, so the page the walk began on comes back first.
        if (saved.canvas !== canvasRef.current.shown) {
          canvasRef.current.show(saved.canvas, { x: saved.x, y: saved.y, z: saved.z }, saved.fitted)
          return
        }
        onMove({ x: saved.x, y: saved.y, z: saved.z }, saved.fitted)
      },
    })
    return () => {
      surfaceNow.registerCanvasReveal(null)
      surfaceNow.registerWalkHome(null)
    }
  }, [controls, editorFrames, onMove, stage])

  // Cancel walk-home restoration if the user manually pans or zooms the canvas during a walk.
  useEffect(() => {
    const el = stage.current
    if (!el) return
    const cancel = (event: Event) => {
      const target = event.target as Element | null
      if (
        target?.closest('[data-over], .k-vt-pop, .k-csend-pop, .avs-pill, .avs-dock, .avs-card')
      ) {
        return
      }
      surfaceRef.current.cancelWalkHome()
    }
    el.addEventListener('wheel', cancel, { passive: true })
    el.addEventListener('pointerdown', cancel, true)
    return () => {
      el.removeEventListener('wheel', cancel)
      el.removeEventListener('pointerdown', cancel, true)
    }
  }, [stage])

  useEffect(() => {
    const el = stage.current
    if (!el || !commentMode) return
    let active: {
      pointerId: number
      startX: number
      startY: number
      dragging: boolean
      rect: DOMRect
      page: CanvasPage
      px: number
      py: number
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
      const hitPage = pagesRef.current.findLast((p) => contains(p, cx, cy))
      if (!hitPage) return
      // Own frame clicks and area drags in Comment mode so CanvasEditor never starts a stale pan/pick gesture.
      event.stopPropagation()
      el.focus({ preventScroll: true })
      active = {
        pointerId: event.pointerId,
        startX: sx,
        startY: sy,
        dragging: false,
        rect,
        page: hitPage,
        px: cx - hitPage.x,
        py: cy - hitPage.y,
      }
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
      event.stopPropagation()
      if (!current.dragging) {
        editorFrames.current
          .get(current.page.id)
          ?.pick(current.px, current.py, { x: event.clientX, y: event.clientY })
        return
      }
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
        page: { number: docNumberRef.current.get(p.id) ?? chosen.idx + 1, name: p.name },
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
  }, [stage, commentMode, editorFrames])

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
      const entry = locatedBoxes[thread.id]
      const box = entry && entry.path === page.file ? entry.box : null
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

  // Highlight area outlines for threads currently being modified by an agent (orange border, no fill).
  const agentAreaRects = visibleThreads
    .filter(({ thread }) => surface.activeThreadIds.has(thread.id) && thread.anchor.area)
    .map(({ thread, page }) => {
      const a = thread.anchor.area!
      return {
        id: thread.id,
        left: (page.x + a.x * page.width) * camZ + camX,
        top: (page.y + a.y * page.height) * camZ + camY,
        width: a.w * page.width * camZ,
        height: a.h * page.height * camZ,
      }
    })

  // Highlight area outline for the currently active/hovered thread OR the active area draft.
  // Never paint the blue focus fill on top of an active agent orange outline.
  const focusId = surface.activeThreadId ?? surface.hoveredThreadId
  const focusEntry =
    focusId && !surface.activeThreadIds.has(focusId)
      ? visibleThreads.find((item) => item.thread.id === focusId)
      : null
  const draftAnchor = surface.draftAnchor
  const draftAreaPage = draftAnchor?.area
    ? (pages.find((p) => p.file === draftAnchor.path) ?? null)
    : null
  const focusArea = focusEntry?.thread.anchor.area ?? null
  const focusAreaRect: ScreenRect | null =
    focusEntry && focusArea
      ? {
          left: (focusEntry.page.x + focusArea.x * focusEntry.page.width) * camZ + camX,
          top: (focusEntry.page.y + focusArea.y * focusEntry.page.height) * camZ + camY,
          width: focusArea.w * focusEntry.page.width * camZ,
          height: focusArea.h * focusEntry.page.height * camZ,
        }
      : draftAreaPage && draftAnchor?.area
        ? {
            left: (draftAreaPage.x + draftAnchor.area.x * draftAreaPage.width) * camZ + camX,
            top: (draftAreaPage.y + draftAnchor.area.y * draftAreaPage.height) * camZ + camY,
            width: draftAnchor.area.w * draftAreaPage.width * camZ,
            height: draftAnchor.area.h * draftAreaPage.height * camZ,
          }
        : null
  const draftPinPos: { left: number; top: number } | null =
    draftAreaPage && draftAnchor?.area
      ? {
          left:
            (draftAreaPage.x + (draftAnchor.area.x + draftAnchor.area.w) * draftAreaPage.width) *
              camZ +
            camX,
          top: (draftAreaPage.y + draftAnchor.area.y * draftAreaPage.height) * camZ + camY,
        }
      : draftAnchor?.point
        ? (() => {
            const p = pages.find((item) => item.file === draftAnchor.path)
            if (!p) return null
            return {
              left: (p.x + draftAnchor.point.x * p.width) * camZ + camX,
              top: (p.y + draftAnchor.point.y * p.height) * camZ + camY,
            }
          })()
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
      page: { number: docNumberById.get(target.id) ?? idx + 1, name: target.name },
      offset: null,
      tag: null,
      text: '',
      missing: false,
      point,
    })
  }

  return (
    <>
      {agentAreaRects.map((rect) => (
        <div
          key={`ag-${rect.id}`}
          aria-hidden
          className="k-carea k-carea--agent"
          style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
        />
      ))}
      {focusAreaRect && (
        <div
          aria-hidden
          className={draftAreaPage ? 'k-carea k-carea--live' : 'k-carea'}
          style={focusAreaRect}
        />
      )}
      {liveArea && <div aria-hidden className="k-carea k-carea--live" style={liveArea} />}
      {draftPinPos && (
        <span
          aria-hidden
          className="k-cpin"
          data-active=""
          style={{ left: draftPinPos.left - 3, top: draftPinPos.top - PIN + 2 }}
        >
          {(surface.threads?.length ?? 0) + 1}
        </span>
      )}
      {gathered.map((item) => {
        if (item.kind === 'group') {
          return (
            <ClusterPin
              key={item.id}
              count={item.pins.length}
              style={{ left: item.x - 3, top: item.y - PIN + 2 }}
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
            style={{ left: item.pin.x - 3, top: item.pin.y - PIN + 2 }}
            onOpen={() => surface.focusThread(thread)}
            onHover={(on) => surface.onHoverThread(on ? thread.id : null)}
            onDragDrop={(cx, cy) => dropOnCanvas(thread, cx, cy)}
          />
        )
      })}
    </>
  )
}
