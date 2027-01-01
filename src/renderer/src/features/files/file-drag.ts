// Shared state and pointer bus for physics-driven dragging of files, folders, and open file tabs
// into a session composer, mirroring `stores/board.ts` + `features/board/drag-overlay.tsx`.

import { create } from 'zustand'
import { newSessionDraftId } from '@renderer/features/session/composer/drafts'
import { queryShown } from '@renderer/lib/covered'
import { useOverlayStore } from '@renderer/stores/overlays'

export interface FileDragEntry {
  path: string
  folder: boolean
  displayPath?: string
}

export interface FileDragSession {
  /** Target session id, or a scoped New session draft key for the New session screen. */
  sessionId: string
  projectPath: string
  entries: FileDragEntry[]
  x: number
  y: number
}

export interface FileGhostPose {
  x: number
  y: number
  angle: number
  scale: number
}

export interface FileSettlingDrop {
  id: number
  drag: FileDragSession
  fromCenterX: number
  fromCenterY: number
  fromAngle: number
  fromScale: number
  beforeChips: Set<Element>
}

const FILE_DRAG_LAYER = 'file-composer-drag'
const COMPOSER_HIT_PAD = 12

// Live cursor coordinates and latest physics pose shared with the 60/120Hz RAF loop without re-renders.
const dragPointer = { x: 0, y: 0 }
let lastPose: FileGhostPose = { x: 0, y: 0, angle: 0, scale: 1 }
let lastGhostRect: { left: number; top: number; width: number; height: number } | null = null
let settlingSeq = 0

export function setFileDragPointer(x: number, y: number): void {
  dragPointer.x = x
  dragPointer.y = y
}

export function readFileDragPointer(): Readonly<{ x: number; y: number }> {
  return dragPointer
}

export function reportFileGhostPose(
  pose: FileGhostPose,
  rect: { left: number; top: number; width: number; height: number } | null,
): void {
  lastPose = pose
  lastGhostRect = rect
}

export function findFileComposerElement(sessionId: string): HTMLElement | null {
  return (
    queryShown(`[data-composer-session="${CSS.escape(sessionId)}"]`) ??
    queryShown('[data-composer]')
  )
}

export function findFileComposerRect(sessionId: string): DOMRect | null {
  const node = findFileComposerElement(sessionId)
  if (!node) return null
  const rect = node.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? rect : null
}

function pointInRect(x: number, y: number, rect: DOMRect | null, pad = 0): boolean {
  if (!rect) return false
  return (
    x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad
  )
}

export function prefersFileDragReducedMotion(): boolean {
  if (typeof window === 'undefined') return true
  if (document.documentElement.dataset.reduceMotion === 'always') return true
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}

interface FileDragStore {
  dragging: FileDragSession | null
  overComposer: boolean
  settling: FileSettlingDrop | null
}

export const useFileDragStore = create<FileDragStore>()(() => ({
  dragging: null,
  overComposer: false,
  settling: null,
}))

export function startFileComposerDrag(
  data: { sessionId: string | null; projectPath: string; entries: FileDragEntry[] },
  point: { x: number; y: number },
): void {
  const sessionId = data.sessionId ?? newSessionDraftId({ projectPath: data.projectPath })
  setFileDragPointer(point.x, point.y)
  lastPose = { x: point.x, y: point.y, angle: 0, scale: 1 }
  lastGhostRect = null
  const rect = findFileComposerRect(sessionId)
  const overComposer = pointInRect(point.x, point.y, rect, COMPOSER_HIT_PAD)
  useFileDragStore.setState({
    dragging: {
      sessionId,
      projectPath: data.projectPath,
      entries: data.entries,
      x: point.x,
      y: point.y,
    },
    overComposer,
  })
  useOverlayStore.getState().set(FILE_DRAG_LAYER, true)
}

export function moveFileComposerDrag(point: { x: number; y: number }): boolean {
  setFileDragPointer(point.x, point.y)
  const { dragging, overComposer } = useFileDragStore.getState()
  if (!dragging) return false
  const rect = findFileComposerRect(dragging.sessionId)
  const next = pointInRect(point.x, point.y, rect, COMPOSER_HIT_PAD)
  if (next !== overComposer) useFileDragStore.setState({ overComposer: next })
  return next
}

/**
 * Finishes a file/tab drag. When dropped onto the session composer, captures pre-insertion chips
 * and ghost pose so `commitDrop` can run `mentionPaths` while `FileDragOverlay` glides the
 * shrunken card straight into the newly mounted `@file` chip.
 */
export function finishFileComposerDrag(
  canceled: boolean,
  point: { x: number; y: number } | undefined,
  onCommit: (sessionId: string, projectPath: string, entries: FileDragEntry[]) => void,
): boolean {
  const { dragging, overComposer } = useFileDragStore.getState()
  const finalX = point?.x ?? dragPointer.x
  const finalY = point?.y ?? dragPointer.y
  const pose = lastPose
  const ghostRect = lastGhostRect
  lastGhostRect = null
  useOverlayStore.getState().set(FILE_DRAG_LAYER, false)
  if (canceled || !dragging) {
    useFileDragStore.setState({ dragging: null, overComposer: false })
    return false
  }

  const composer = findFileComposerElement(dragging.sessionId)
  const composerRect = composer?.getBoundingClientRect() ?? null
  const hit =
    (composerRect &&
      composerRect.width > 0 &&
      pointInRect(finalX, finalY, composerRect, COMPOSER_HIT_PAD)) ||
    overComposer
  if (!hit) {
    useFileDragStore.setState({ dragging: null, overComposer: false })
    return false
  }

  const targetSessionId = composer?.dataset.composerSession || dragging.sessionId
  const beforeChips = new Set<Element>(composer ? composer.querySelectorAll('[data-chip]') : [])
  const fromCenterX = ghostRect ? ghostRect.left + ghostRect.width / 2 : finalX
  const fromCenterY = ghostRect ? ghostRect.top + ghostRect.height / 2 : finalY

  onCommit(targetSessionId, dragging.projectPath, dragging.entries)

  if (!prefersFileDragReducedMotion()) {
    settlingSeq += 1
    // Single atomic state transition hands off seamlessly from FloatingFileSwayGhost to SettlingFileChipGhost.
    useFileDragStore.setState({
      dragging: null,
      overComposer: false,
      settling: {
        id: settlingSeq,
        drag: { ...dragging, sessionId: targetSessionId },
        fromCenterX,
        fromCenterY,
        fromAngle: pose.angle,
        fromScale: pose.scale,
        beforeChips,
      },
    })
  } else {
    useFileDragStore.setState({ dragging: null, overComposer: false })
  }
  return true
}

export function clearFileSettlingDrop(id: number): void {
  useFileDragStore.setState((s) => (s.settling?.id === id ? { settling: null } : s))
}
