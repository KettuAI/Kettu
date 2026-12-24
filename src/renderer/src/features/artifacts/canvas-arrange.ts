// Pure helpers for arranging frames on a canvas page: presets, adding empty frames, moving,
// tidying rows, deleting, editing frame properties, and checking agent-held locks.

import {
  AspectRatioIcon,
  ComputerIcon,
  SmartPhone01Icon,
  Tablet01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import {
  canvasId,
  PAGE_MAX,
  PAGE_MIN,
  type CanvasDoc,
  type CanvasOp,
  type CanvasPage,
} from '@shared/canvas-doc'
import { nextFramePosition, tidyBoxes } from '@shared/space-geometry'

/** Snap tolerance on screen, in CSS pixels; divided by zoom for canvas coordinates. */
export const SNAP_SCREEN_PX = 7
/** Keyboard arrow nudge step in canvas pixels. */
export const NUDGE_PX = 8
/** Keyboard Shift+arrow nudge step in canvas pixels. */
export const NUDGE_SHIFT_PX = 80
/** Horizontal gap between frames when tidying or placing a new frame. */
export const FRAME_COL_GAP = 120
/** Vertical gap between rows when tidying. */
export const FRAME_ROW_GAP = 190
/** Vertical threshold for grouping frames into the same row when tidying. */
export const FRAME_ROW_THRESHOLD = 200

export type FramePresetId = 'desktop' | 'phone' | 'tablet' | 'wide'

export interface FramePreset {
  id: FramePresetId
  width: number
  height: number
  icon: IconSvgElement
}

/** Common frame sizes offered by Add frame. */
export const FRAME_PRESETS: readonly FramePreset[] = [
  { id: 'desktop', width: 1440, height: 900, icon: ComputerIcon },
  { id: 'phone', width: 402, height: 874, icon: SmartPhone01Icon },
  { id: 'tablet', width: 1024, height: 768, icon: Tablet01Icon },
  { id: 'wide', width: 1280, height: 720, icon: AspectRatioIcon },
]

export function formatPresetSize(preset: Pick<FramePreset, 'width' | 'height'>): string {
  return `${preset.width} × ${preset.height}`
}

/** A unique name on `pages` based on `baseName`: "Desktop", "Desktop 2", "Desktop 3", ... */
export function nextFrameName(pages: readonly CanvasPage[], baseName: string): string {
  const taken = new Set(pages.map((p) => p.name.trim().toLocaleLowerCase()))
  if (!taken.has(baseName.trim().toLocaleLowerCase())) return baseName
  let n = 2
  while (taken.has(`${baseName} ${n}`.trim().toLocaleLowerCase())) n++
  return `${baseName} ${n}`
}

/** Creates an `add` operation for a new empty frame placed beside the page's current frames. */
export function buildAddFrameOp(
  doc: CanvasDoc,
  canvasKey: string,
  preset: Pick<FramePreset, 'width' | 'height'>,
  baseName: string,
): { id: string; op: CanvasOp; page: CanvasPage } {
  const ids = new Set<string>([
    ...doc.canvases.map((c) => c.id),
    ...doc.pages.map((p) => p.id),
    ...doc.notes.map((n) => n.id),
  ])
  const files = new Set(doc.pages.map((p) => p.file.toLocaleLowerCase()))
  let id = canvasId('p')
  while (ids.has(id) || files.has(`${id}.html`)) id = canvasId('p')
  const file = `${id}.html`
  const onPage = doc.pages.filter((p) => p.canvas === canvasKey)
  const name = nextFrameName(onPage, baseName)
  const pos = nextFramePosition(onPage, FRAME_COL_GAP)
  const page: CanvasPage = {
    id,
    canvas: canvasKey,
    file,
    name,
    x: pos.x,
    y: pos.y,
    width: preset.width,
    height: preset.height,
    locked: false,
  }
  return {
    id,
    page,
    op: { op: 'add', object: { type: 'page', ...page } },
  }
}

/** Creates `set` operations moving each frame by `(dx, dy)`, skipping zero deltas. */
export function buildMoveOps(
  pages: readonly Pick<CanvasPage, 'id' | 'x' | 'y'>[],
  dx: number,
  dy: number,
): CanvasOp[] {
  const rx = Math.round(dx)
  const ry = Math.round(dy)
  if (rx === 0 && ry === 0) return []
  const ops: CanvasOp[] = []
  for (const page of pages) {
    if (rx !== 0) ops.push({ op: 'set', id: page.id, key: 'x', value: Math.round(page.x + rx) })
    if (ry !== 0) ops.push({ op: 'set', id: page.id, key: 'y', value: Math.round(page.y + ry) })
  }
  return ops
}

export interface TidyPlan {
  ops: CanvasOp[]
  /** Previous top-left of every frame that actually moves, for FLIP animation. */
  movedFrom: ReadonlyMap<string, { x: number; y: number }>
}

/** Arranges `targetPages` into even rows without changing their reading order. */
export function buildTidyOps(targetPages: readonly CanvasPage[], aspect: number): TidyPlan {
  if (targetPages.length < 2) return { ops: [], movedFrom: new Map() }
  const placed = new Map(
    tidyBoxes(targetPages, {
      columnGap: FRAME_COL_GAP,
      rowGap: FRAME_ROW_GAP,
      rowThreshold: FRAME_ROW_THRESHOLD,
      aspect,
    }).map((pos) => [pos.id, pos]),
  )
  const ops: CanvasOp[] = []
  const movedFrom = new Map<string, { x: number; y: number }>()
  for (const page of targetPages) {
    const next = placed.get(page.id)
    if (!next) continue
    const nx = Math.round(next.x)
    const ny = Math.round(next.y)
    if (nx === Math.round(page.x) && ny === Math.round(page.y)) continue
    movedFrom.set(page.id, { x: page.x, y: page.y })
    if (nx !== Math.round(page.x)) ops.push({ op: 'set', id: page.id, key: 'x', value: nx })
    if (ny !== Math.round(page.y)) ops.push({ op: 'set', id: page.id, key: 'y', value: ny })
  }
  return { ops, movedFrom }
}

/** Creates `remove` operations for the given frame ids. */
export function buildDeleteOps(ids: readonly string[]): CanvasOp[] {
  return ids.map((id) => ({ op: 'remove', id }))
}

export interface FramePropPatch {
  name?: string
  x?: number
  y?: number
  width?: number
  height?: number
}

/** Clamps and converts a frame property edit into `set` operations. */
export function buildFramePropOps(page: CanvasPage, patch: FramePropPatch): CanvasOp[] {
  const ops: CanvasOp[] = []
  if (patch.name !== undefined) {
    const trimmed = patch.name.trim()
    if (trimmed && trimmed !== page.name) {
      ops.push({ op: 'set', id: page.id, key: 'name', value: trimmed })
    }
  }
  if (patch.x !== undefined && Number.isFinite(patch.x)) {
    const next = Math.round(patch.x)
    if (next !== Math.round(page.x)) ops.push({ op: 'set', id: page.id, key: 'x', value: next })
  }
  if (patch.y !== undefined && Number.isFinite(patch.y)) {
    const next = Math.round(patch.y)
    if (next !== Math.round(page.y)) ops.push({ op: 'set', id: page.id, key: 'y', value: next })
  }
  if (patch.width !== undefined && Number.isFinite(patch.width)) {
    const next = Math.max(PAGE_MIN, Math.min(PAGE_MAX, Math.round(patch.width)))
    if (next !== page.width) ops.push({ op: 'set', id: page.id, key: 'width', value: next })
  }
  if (patch.height !== undefined && Number.isFinite(patch.height)) {
    const next = Math.max(PAGE_MIN, Math.min(PAGE_MAX, Math.round(patch.height)))
    if (next !== page.height) ops.push({ op: 'set', id: page.id, key: 'height', value: next })
  }
  return ops
}

/** Splits selected frames into those safe to delete and those currently held by a writing agent. */
export function splitDeletableFrames(
  ids: readonly string[],
  pages: readonly CanvasPage[],
  held: ReadonlyMap<string, { name: string }> | undefined,
): {
  deletable: CanvasPage[]
  blocked: Array<{ page: CanvasPage; agent: string }>
} {
  const byId = new Map(pages.map((p) => [p.id, p]))
  const deletable: CanvasPage[] = []
  const blocked: Array<{ page: CanvasPage; agent: string }> = []
  for (const id of ids) {
    const page = byId.get(id)
    if (!page) continue
    const writer = held?.get(id)
    if (writer) blocked.push({ page, agent: writer.name })
    else deletable.push(page)
  }
  return { deletable, blocked }
}
