// Inline text editor overlay placed directly over a diagram node or edge label in screen space.
// Matches the node's exact box size, theme fill (transparent over the SVG shape), single outer
// focus ring, and SVG text baseline/centering so text does not shift when opening or closing.
// Auto-grows node height live while typing or pasting multi-line text, respects IME composition,
// commits on Enter / blur, supports Shift+Enter newlines, and chains the next step on Tab.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DrawnEdge } from '@shared/diagram/drawing'
import { DIAGRAM_LIMITS, type Box, type NodeShape, type PlacedNode } from '@shared/diagram/format'
import { LINE_HEIGHT, nodeSize } from '@shared/diagram/measure'
import { isFlowShape, SHAPE_DEFAULTS } from '@shared/diagram/ops'
import type { Camera } from './camera'

export type InlineTarget =
  | { kind: 'node'; node: PlacedNode; isNew: boolean; strip?: Box }
  | { kind: 'edge'; edge: DrawnEdge }

function boxHeightForContent(shape: NodeShape, contentHeight: number): number {
  if (shape === 'decision') return Math.ceil(contentHeight / 0.52 / 2) * 2
  const padV = shape === 'data' ? 28 : shape === 'start-end' ? 8 : shape === 'text' ? 4 : 14
  return Math.ceil((contentHeight + padV) / 2) * 2
}

export function DiagramInlineEditor({
  target,
  camera,
  onLiveHeight,
  onCommit,
}: {
  target: InlineTarget
  camera: Camera
  /** Optional live box resize while typing so the underlying shape grows cleanly around its center. */
  onLiveHeight?: (nodeId: string, w: number, h: number, y?: number) => void
  onCommit: (value: string, action: 'stay' | 'chain' | 'escape') => void
}) {
  const { t } = useTranslation('artifacts')
  const initial = target.kind === 'node' ? target.node.text : (target.edge.edge.text ?? '')
  const [value, setValue] = useState(initial)
  const valueRef = useRef(value)
  const composingRef = useRef(false)
  const doneRef = useRef(false)
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const originRef = useRef(
    target.kind === 'node'
      ? {
          id: target.node.id,
          centerY: target.node.y + target.node.h / 2,
          minH: Math.max(SHAPE_DEFAULTS[target.node.shape].h, target.node.h),
        }
      : null,
  )
  const liveHeightRef = useRef(onLiveHeight)
  useLayoutEffect(() => {
    liveHeightRef.current = onLiveHeight
  })

  useEffect(() => {
    valueRef.current = value
  }, [value])

  // Focus and select all text when the inline editor opens.
  useLayoutEffect(() => {
    const el = target.kind === 'node' ? areaRef.current : inputRef.current
    if (!el) return
    el.focus({ preventScroll: true })
    el.select()
  }, [target.kind])

  // Keep textarea height tightly fitted to its wrapped lines so flexbox centers it identically to
  // the SVG `<text>` lines, and grow the underlying node whenever multi-line text needs more room.
  const nodeTarget = target.kind === 'node' ? target.node : null
  const nodeId = nodeTarget?.id ?? null
  const nodeShape = nodeTarget?.shape ?? null
  const nodeW = nodeTarget?.w ?? 0
  const nodeH = nodeTarget?.h ?? 0
  const nodeY = nodeTarget?.y ?? 0
  const nodeTextColor = nodeTarget?.color
  useLayoutEffect(() => {
    const el = areaRef.current
    if (!el || !nodeId || !nodeShape || nodeShape === 'lane') return
    el.style.height = '0px'
    const contentH = Math.max(LINE_HEIGHT, el.scrollHeight)
    el.style.height = `${contentH}px`

    const grow = liveHeightRef.current
    if (!grow) return
    const measured = nodeSize({
      id: nodeId,
      shape: nodeShape,
      text: value || ' ',
      w: nodeShape === 'text' ? undefined : nodeW,
      h: undefined,
    })
    const origin = originRef.current
    const floorH = origin && origin.id === nodeId ? origin.minH : SHAPE_DEFAULTS[nodeShape].h
    const nextW = nodeShape === 'text' ? Math.max(48, measured.w) : nodeW
    const nextH = Math.max(floorH, measured.h, boxHeightForContent(nodeShape, contentH))
    if (nextH !== nodeH || nextW !== nodeW) {
      const centerY = origin && origin.id === nodeId ? origin.centerY : nodeY + nodeH / 2
      const nextY = Math.round(centerY - nextH / 2)
      grow(nodeId, nextW, nextH, nextY)
    }
  }, [value, nodeId, nodeShape, nodeW, nodeH, nodeY])

  const finish = (action: 'stay' | 'chain' | 'escape') => {
    if (doneRef.current) return
    doneRef.current = true
    onCommit(valueRef.current, action)
  }

  if (target.kind === 'edge') {
    const { edge } = target
    const mid = edge.label
      ? { x: edge.label.x + edge.label.w / 2, y: edge.label.y + edge.label.h / 2 }
      : edge.points.length > 0
        ? edge.points[Math.floor(edge.points.length / 2)]!
        : { x: 0, y: 0 }
    const left = mid.x * camera.z + camera.x
    const top = mid.y * camera.z + camera.y
    return (
      <div
        data-over=""
        className="k-dgm-inline k-dgm-inline--edge"
        style={{ left, top }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          type="text"
          maxLength={DIAGRAM_LIMITS.label}
          value={value}
          placeholder={t('diagram.edit.edge.labelPlaceholder')}
          aria-label={t('diagram.edit.edge.label')}
          className="k-dgm-inline__edge-input"
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onChange={(event) => {
            valueRef.current = event.target.value
            setValue(event.target.value)
          }}
          onBlur={() => finish('stay')}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === 'Escape') event.stopPropagation()
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              finish('stay')
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              finish('escape')
            }
          }}
        />
      </div>
    )
  }

  const { node, strip } = target
  const max = node.shape === 'note' ? DIAGRAM_LIMITS.note : DIAGRAM_LIMITS.text
  const isLane = node.shape === 'lane'

  if (isLane) {
    const sx = strip?.x ?? node.x
    const sy = strip?.y ?? node.y
    const sw = strip?.w ?? 36
    const sh = strip?.h ?? node.h
    const left = (sx + sw / 2) * camera.z + camera.x
    const top = (sy + sh / 2) * camera.z + camera.y
    return (
      <div
        data-over=""
        className="k-dgm-inline k-dgm-inline--edge"
        style={{ left, top }}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <input
          ref={inputRef}
          type="text"
          maxLength={max}
          value={value}
          aria-label={t('edit.text')}
          className="k-dgm-inline__edge-input"
          onCompositionStart={() => {
            composingRef.current = true
          }}
          onCompositionEnd={() => {
            composingRef.current = false
          }}
          onChange={(event) => {
            valueRef.current = event.target.value
            setValue(event.target.value)
          }}
          onBlur={() => finish('stay')}
          onKeyDown={(event) => {
            if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
              if (event.key === 'Escape') event.stopPropagation()
              return
            }
            if (event.key === 'Enter') {
              event.preventDefault()
              event.stopPropagation()
              finish('stay')
            } else if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              finish('escape')
            }
          }}
        />
      </div>
    )
  }

  const left = node.x * camera.z + camera.x
  const top = node.y * camera.z + camera.y
  const align = node.shape === 'note' || node.shape === 'text' ? 'left' : 'center'
  // Use pixel padding derived from the node's own width (CSS `%` padding on an absolutely
  // positioned element resolves against the stage width, not the node's width).
  const padX =
    node.shape === 'decision'
      ? Math.round(node.w * 0.2)
      : node.shape === 'start-end'
        ? 16
        : node.shape === 'text'
          ? 0
          : 12

  return (
    <div
      data-over=""
      className="k-dgm-inline k-dgm-inline--node"
      data-shape={node.shape}
      data-color={nodeTextColor}
      style={{
        left,
        top,
        width: node.w,
        height: node.h,
        paddingLeft: padX,
        paddingRight: padX,
        transform: `scale(${camera.z})`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <textarea
        ref={areaRef}
        rows={1}
        value={value}
        maxLength={max}
        aria-label={t('edit.text')}
        className="k-dgm-inline__area"
        data-align={align}
        onCompositionStart={() => {
          composingRef.current = true
        }}
        onCompositionEnd={() => {
          composingRef.current = false
        }}
        onChange={(event) => {
          const next = event.target.value
          valueRef.current = next
          setValue(next)
        }}
        onBlur={() => finish('stay')}
        onKeyDown={(event) => {
          if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
            if (event.key === 'Escape') event.stopPropagation()
            return
          }
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            event.stopPropagation()
            finish('stay')
          } else if (event.key === 'Tab' && !event.shiftKey && isFlowShape(node.shape)) {
            event.preventDefault()
            event.stopPropagation()
            finish('chain')
          } else if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            finish('escape')
          }
        }}
      />
    </div>
  )
}
