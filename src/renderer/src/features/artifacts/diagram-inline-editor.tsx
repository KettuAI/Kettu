// Inline text editor overlay placed directly over a diagram node or edge label in screen space.
// Auto-grows node height live while typing or pasting multi-line text, respects IME composition,
// commits on Enter / blur, supports Shift+Enter newlines, and chains the next step on Tab.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DrawnEdge } from '@shared/diagram/drawing'
import { DIAGRAM_LIMITS, type Box, type PlacedNode } from '@shared/diagram/format'
import { nodeSize } from '@shared/diagram/measure'
import { isFlowShape, SHAPE_DEFAULTS } from '@shared/diagram/ops'
import type { Camera } from './camera'

export type InlineTarget =
  | { kind: 'node'; node: PlacedNode; isNew: boolean; strip?: Box }
  | { kind: 'edge'; edge: DrawnEdge }

export function DiagramInlineEditor({
  target,
  camera,
  onLiveHeight,
  onCommit,
}: {
  target: InlineTarget
  camera: Camera
  /** Optional live box height update while typing so the underlying shape grows smoothly. */
  onLiveHeight?: (nodeId: string, w: number, h: number) => void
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
  const measured = isLane
    ? { w: strip?.w ?? node.w, h: strip?.h ?? 32 }
    : nodeSize({
        ...node,
        text: value || ' ',
        w: node.shape === 'text' ? undefined : node.w,
        h: undefined,
      })
  const boxW = isLane
    ? (strip?.w ?? node.w)
    : node.shape === 'text'
      ? Math.max(node.w, measured.w)
      : node.w
  const boxH = isLane
    ? (strip?.h ?? 32)
    : Math.max(node.h, SHAPE_DEFAULTS[node.shape].h, measured.h)
  const boxX = isLane ? (strip?.x ?? node.x) : node.x
  const boxY = isLane ? (strip?.y ?? node.y) : node.y
  const left = boxX * camera.z + camera.x
  const top = boxY * camera.z + camera.y
  const align = node.shape === 'note' || node.shape === 'text' ? 'left' : 'center'

  return (
    <div
      data-over=""
      className="k-dgm-inline k-dgm-inline--node"
      data-shape={node.shape}
      style={{
        left,
        top,
        width: boxW,
        minHeight: boxH,
        transform: `scale(${camera.z})`,
      }}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <textarea
        ref={areaRef}
        value={value}
        maxLength={max}
        aria-label={t('edit.text')}
        className="k-dgm-inline__area"
        data-align={align}
        style={{ minHeight: boxH }}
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
          if (!isLane && onLiveHeight) {
            const m = nodeSize({
              ...node,
              text: next || ' ',
              w: node.shape === 'text' ? undefined : node.w,
              h: undefined,
            })
            const nextW = node.shape === 'text' ? Math.max(48, m.w) : node.w
            const nextH = Math.max(SHAPE_DEFAULTS[node.shape].h, m.h)
            if (nextH !== node.h || nextW !== node.w) onLiveHeight(node.id, nextW, nextH)
          }
        }}
        onBlur={() => finish('stay')}
        onKeyDown={(event) => {
          if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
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
