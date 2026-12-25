// Viewer-scoped keyboard shortcuts and layered Escape handling for diagrams:
// - Strictly scoped via `isFocusWithinArtifactViewer` and respects `event.defaultPrevented` & IME
// - Space holds temporary Hand pan without hijacking focused buttons or inputs
// - Layered Escape peels: comment draft/thread -> landing flash -> selection -> tool -> (right card)
// - Full keyboard-only drawing & branching: V/H/R/D/O/B/T/N/L, Enter, Tab, Shift+Tab, Alt+Arrow,
//   Arrow/Shift+Arrow nudge, Mod+A/D/Z/Shift+Z, Backspace/Delete, Shift+1/2.

import { useEffect, useRef } from 'react'
import { isFocusWithinArtifactViewer } from '@shared/artifact-left-card-focus'
import type { PageDrawing } from '@shared/diagram/drawing'
import type { Box, DiagramPage, NodeShape, Side } from '@shared/diagram/format'
import { defaultChainSide, isFlowShape, moveNodes, SHAPE_DEFAULTS } from '@shared/diagram/ops'
import type { Point } from '@shared/diagram/ports'
import { readingOrder } from '@shared/space-geometry'
import { nodeTowards } from '@renderer/viewers/diagram/towards'
import type { DiagramCamera } from '@renderer/viewers/diagram/use-camera'
import type { Camera, Size } from './camera'
import type { DiagramTool } from './diagram-tools'

const NUDGE_PX = 4
const NUDGE_SHIFT_PX = 40

const SPACE_CONTROL_SELECTOR =
  'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="radio"], [role="checkbox"], [role="switch"], [role="tab"], [role="treeitem"]'

const ARROW_WIDGET_SELECTOR =
  '[role="tree"], [role="radiogroup"], [role="tablist"], [role="separator"]'

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return Boolean(
    target.closest(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [role="dialog"], [role="menu"], [role="listbox"]',
    ),
  )
}

function isUiButtonTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  if (target.closest('.kdg-node, .kdg-lane__head')) return false
  return Boolean(target.closest(SPACE_CONTROL_SELECTOR))
}

function isArrowWidgetTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(ARROW_WIDGET_SELECTOR))
}

function boxesTouch(a: Box, b: Box): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

export interface DiagramKeyConfig {
  stage: HTMLElement | null
  editMode: boolean
  tool: DiagramTool
  page: DiagramPage
  drawing: PageDrawing
  camera: Camera | null
  size: Size | null
  selectedIds: readonly string[]
  selectedEdge: string | null
  inlineOpen: boolean
  menuOpen: boolean
  hasDraft: boolean
  hasOpenThread: boolean
  spotSeq: number | null
  heldNodeIds: ReadonlySet<string>
  lastChainSide: Side | null
  setTool: (tool: DiagramTool) => void
  setSpacePan: (on: boolean) => void
  clearDraft: () => void
  clearOpenThread: () => void
  clearSpot: (seq: number) => void
  onUndo: () => void
  onRedo: () => void
  onDelete: () => void
  onDuplicate: () => void
  onAddNodeAt: (shape: NodeShape, placement: { center: Point }) => void
  onChainNode: (fromId: string, side: Side) => void
  onOpenInlineNode: (nodeId: string) => void
  onOpenInlineEdge: (edgeKey: string) => void
  onSelectNodes: (ids: string[]) => void
  onCommitPage: (nextPage: DiagramPage) => void
  onWarnHeld: () => void
  view: DiagramCamera
  boundsOfIds: (ids: readonly string[]) => Box | null
}

export function useDiagramKeys(config: DiagramKeyConfig): void {
  const ref = useRef(config)
  useEffect(() => {
    ref.current = config
  })

  const stage = config.stage
  useEffect(() => {
    const isFocusedHere = (): boolean => {
      const root = stage?.closest<HTMLElement>('.avs-main, .avs-pane') ?? stage
      if (!root) return false
      const active = document.activeElement
      return isFocusWithinArtifactViewer({
        where: root.classList.contains('avs-main') ? 'main' : 'panel',
        hasActive: active !== null,
        activeIsBody: active === document.body,
        activeInsideViewer: active !== null && root.contains(active),
      })
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      if (event.isComposing || event.keyCode === 229) return

      const s = ref.current

      // Space holds temporary Hand pan in Edit mode (never hijacking focused buttons or inputs).
      if (
        event.code === 'Space' &&
        s.editMode &&
        !s.inlineOpen &&
        !isEditableTarget(event.target) &&
        !isUiButtonTarget(event.target) &&
        isFocusedHere()
      ) {
        event.preventDefault()
        s.setSpacePan(true)
        return
      }

      // Layered Escape (bubble phase, after capture-phase gesture cancel and inline/menu Escape):
      // typing -> menu -> comment draft/thread -> flash -> selection -> non-select tool -> right card.
      if (event.key === 'Escape') {
        if (!isFocusedHere() && !s.hasDraft && !s.hasOpenThread) return
        if (s.inlineOpen || s.menuOpen) return
        if (s.hasDraft) {
          event.preventDefault()
          s.clearDraft()
          return
        }
        if (s.hasOpenThread) {
          event.preventDefault()
          s.clearOpenThread()
          return
        }
        if (s.spotSeq !== null) {
          event.preventDefault()
          s.clearSpot(s.spotSeq)
          return
        }
        if (s.selectedIds.length > 0 || s.selectedEdge !== null) {
          event.preventDefault()
          s.onSelectNodes([])
          return
        }
        if (s.editMode && s.tool !== 'select') {
          event.preventDefault()
          s.setTool('select')
          return
        }
        return
      }

      if (s.inlineOpen || s.menuOpen || isEditableTarget(event.target)) return
      if (!isFocusedHere()) return

      const mod = event.metaKey || event.ctrlKey
      const lower = event.key.toLowerCase()

      // Zoom shortcuts: Shift+1 (fit all), Shift+2 (fit selection).
      if (event.shiftKey && !mod && !event.altKey) {
        if (event.code === 'Digit1' || event.key === '!') {
          event.preventDefault()
          s.view.fit()
          return
        }
        if (event.code === 'Digit2' || event.key === '@') {
          const box = s.boundsOfIds(s.selectedIds)
          if (box) {
            event.preventDefault()
            s.view.show(box)
            return
          }
        }
      }

      if (!s.editMode) return

      // Undo / Redo.
      if (mod && !event.altKey && lower === 'z') {
        event.preventDefault()
        if (event.shiftKey) s.onRedo()
        else s.onUndo()
        return
      }
      if (event.ctrlKey && !event.metaKey && !event.altKey && lower === 'y') {
        event.preventDefault()
        s.onRedo()
        return
      }
      // Select all non-lane nodes.
      if (mod && !event.altKey && !event.shiftKey && lower === 'a') {
        event.preventDefault()
        s.onSelectNodes(s.drawing.nodes.map((d) => d.node.id))
        return
      }
      // Duplicate.
      if (mod && !event.altKey && !event.shiftKey && lower === 'd') {
        if (s.selectedIds.length > 0) {
          event.preventDefault()
          s.onDuplicate()
        }
        return
      }

      // Delete / Backspace.
      if (
        (event.key === 'Backspace' || event.key === 'Delete') &&
        !mod &&
        !event.altKey &&
        (s.selectedIds.length > 0 || s.selectedEdge !== null)
      ) {
        event.preventDefault()
        s.onDelete()
        return
      }

      // Single-letter tool shortcuts in Edit mode (V is Select, never switches to View mode).
      if (!mod && !event.altKey && !event.shiftKey) {
        const toolMap: Record<string, DiagramTool> = {
          v: 'select',
          h: 'hand',
          r: 'step',
          d: 'decision',
          o: 'start-end',
          b: 'data',
          t: 'text',
          n: 'note',
          l: 'lane',
        }
        const nextTool = toolMap[lower]
        if (nextTool) {
          event.preventDefault()
          s.setTool(nextTool)
          if (nextTool !== 'select' && nextTool !== 'hand') s.onSelectNodes([])
          return
        }
      }

      // Enter: never hijack a focused UI button.
      if (event.key === 'Enter' && !mod && !event.altKey && !event.shiftKey) {
        if (isUiButtonTarget(event.target)) return
        if (s.tool !== 'select' && s.tool !== 'hand' && s.camera && s.size) {
          event.preventDefault()
          let cx = (s.size.width / 2 - s.camera.x) / s.camera.z
          let cy = (s.size.height / 2 - s.camera.y) / s.camera.z
          const { w, h } = SHAPE_DEFAULTS[s.tool]
          const solids = s.drawing.nodes.map((d) => d.node)
          for (let tries = 0; tries < 12; tries++) {
            const box: Box = { x: cx - w / 2, y: cy - h / 2, w, h }
            if (!solids.some((other) => boxesTouch(box, other))) break
            cx += 36
            cy += 36
          }
          s.onAddNodeAt(s.tool, { center: { x: cx, y: cy } })
          return
        }
        if (s.selectedIds.length === 1) {
          event.preventDefault()
          s.onOpenInlineNode(s.selectedIds[0]!)
          return
        }
        if (s.selectedEdge) {
          event.preventDefault()
          s.onOpenInlineEdge(s.selectedEdge)
          return
        }
      }

      // Tab / Shift+Tab for keyboard-only step chaining and upstream branch backtracking.
      if (event.key === 'Tab' && !mod && !event.altKey && !isUiButtonTarget(event.target)) {
        if (!event.shiftKey) {
          if (s.selectedIds.length === 1) {
            const node = s.page.nodes.find((n) => n.id === s.selectedIds[0])
            if (node && isFlowShape(node.shape)) {
              event.preventDefault()
              const side = defaultChainSide(s.page, s.lastChainSide)
              s.onChainNode(node.id, side)
              return
            }
          } else if (s.selectedIds.length === 0 && s.selectedEdge === null) {
            const flow = s.drawing.nodes.map((d) => d.node).filter((n) => isFlowShape(n.shape))
            event.preventDefault()
            if (flow.length > 0) {
              const ordered = readingOrder(
                flow.map((n) => ({ id: n.id, x: n.x, y: n.y, width: n.w, height: n.h })),
              )
              const firstId = ordered[0]!.id
              s.onSelectNodes([firstId])
              const firstNode = flow.find((n) => n.id === firstId)
              if (firstNode) s.view.show(firstNode)
            } else if (s.camera && s.size) {
              s.onAddNodeAt('step', {
                center: {
                  x: (s.size.width / 2 - s.camera.x) / s.camera.z,
                  y: (s.size.height / 2 - s.camera.y) / s.camera.z,
                },
              })
            }
            return
          }
        } else if (s.selectedIds.length === 1) {
          const currentId = s.selectedIds[0]!
          const incoming = s.page.edges.find((e) => e.to === currentId)
          let targetId: string | null = incoming?.from ?? null
          if (!targetId) {
            const ordered = readingOrder(
              s.drawing.nodes.map((d) => ({
                id: d.node.id,
                x: d.node.x,
                y: d.node.y,
                width: d.node.w,
                height: d.node.h,
              })),
            )
            const idx = ordered.findIndex((item) => item.id === currentId)
            if (idx > 0) targetId = ordered[idx - 1]!.id
          }
          if (targetId) {
            event.preventDefault()
            s.onSelectNodes([targetId])
            const targetNode = s.drawing.nodes.find((d) => d.node.id === targetId)?.node
            if (targetNode) s.view.show(targetNode)
            return
          }
        }
      }

      // Alt+Arrow jumps spatially to the nearest node in that direction.
      if (event.altKey && !mod && event.key.startsWith('Arrow') && s.selectedIds.length === 1) {
        const next = nodeTowards(
          s.drawing.nodes.map((d) => d.node),
          s.selectedIds[0]!,
          event.key,
        )
        if (next) {
          event.preventDefault()
          s.onSelectNodes([next.id])
          s.view.show(next)
        }
        return
      }

      // Arrow / Shift+Arrow nudges selected nodes (4px / 40px).
      if (
        !mod &&
        !event.altKey &&
        event.key.startsWith('Arrow') &&
        s.selectedIds.length > 0 &&
        !isArrowWidgetTarget(event.target)
      ) {
        const step = event.shiftKey ? NUDGE_SHIFT_PX : NUDGE_PX
        const delta = {
          ArrowLeft: [-step, 0],
          ArrowRight: [step, 0],
          ArrowUp: [0, -step],
          ArrowDown: [0, step],
        }[event.key]
        if (delta) {
          event.preventDefault()
          const editableIds = s.selectedIds.filter((nodeId) => !s.heldNodeIds.has(nodeId))
          if (editableIds.length === 0) {
            s.onWarnHeld()
            return
          }
          s.onCommitPage(moveNodes(s.page, editableIds, delta[0]!, delta[1]!))
        }
      }
    }

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') ref.current.setSpacePan(false)
    }
    const onBlur = () => ref.current.setSpacePan(false)

    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [stage])
}
