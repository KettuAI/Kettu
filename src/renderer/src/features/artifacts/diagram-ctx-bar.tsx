// Floating context bar above/below selected diagram nodes or edges, plus a lightweight anchored
// popup menu with gliding hover fill used for drop-on-empty shape picking and right-click menus.

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  AlignLeftIcon,
  ArrowDataTransferHorizontalIcon,
  ArrowDown01Icon,
  Comment02Icon,
  Copy01Icon,
  Delete02Icon,
  FlowConnectionIcon,
  MoreHorizontalIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  TextIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DIAGRAM_COLORS,
  type DiagramColor,
  type DiagramEdge,
  type DiagramNode,
  type EdgeArrow,
  type EdgeRoute,
  type NodeShape,
} from '@shared/diagram/format'
import type { AlignMode, EdgePatch } from '@shared/diagram/ops'
import { Dropdown, Icon, type MenuItem } from '@renderer/components/affect/app-shell'
import { attachGlideFill } from '@renderer/lib/glide-fill'
import { formatShortcut } from '@renderer/lib/platform'
import { SHAPE_ICONS } from './diagram-tools'

export interface ScreenRect {
  left: number
  top: number
  width: number
  height: number
}

export interface ScreenAnchor extends ScreenRect {
  below?: boolean
  pad?: number
  /** Edge selection placement data so the bar clears the line, both endpoints, and endpoint nodes. */
  edgeAvoid?: {
    midX: number
    midY: number
    endpoints: readonly ScreenRect[]
    segments: readonly { x1: number; y1: number; x2: number; y2: number }[]
    endNodes: readonly ScreenRect[]
    otherNodes: readonly ScreenRect[]
  }
}

function rectOverlapArea(a: ScreenRect, b: ScreenRect, pad = 0): number {
  const ox = Math.min(a.left + a.width, b.left + b.width + pad) - Math.max(a.left, b.left - pad)
  if (ox <= 0) return 0
  const oy = Math.min(a.top + a.height, b.top + b.height + pad) - Math.max(a.top, b.top - pad)
  return oy > 0 ? ox * oy : 0
}

function segmentHitsRect(
  seg: { x1: number; y1: number; x2: number; y2: number },
  r: ScreenRect,
  pad = 8,
): boolean {
  const minX = r.left - pad
  const maxX = r.left + r.width + pad
  const minY = r.top - pad
  const maxY = r.top + r.height + pad
  const sx0 = Math.min(seg.x1, seg.x2)
  const sx1 = Math.max(seg.x1, seg.x2)
  const sy0 = Math.min(seg.y1, seg.y2)
  const sy1 = Math.max(seg.y1, seg.y2)
  if (sx1 < minX || sx0 > maxX || sy1 < minY || sy0 > maxY) return false
  // Axis-aligned segments (elbow) are exact; sample diagonals/curves cleanly.
  if (Math.abs(seg.x1 - seg.x2) < 1 || Math.abs(seg.y1 - seg.y2) < 1) return true
  for (let i = 0; i <= 8; i++) {
    const t = i / 8
    const px = seg.x1 + (seg.x2 - seg.x1) * t
    const py = seg.y1 + (seg.y2 - seg.y1) * t
    if (px >= minX && px <= maxX && py >= minY && py <= maxY) return true
  }
  return false
}

/** Inline 16px SVG glyphs for elbow, curve, and straight line styles (1.9 stroke, currentColor). */
export function RouteGlyph({ route }: { route: EdgeRoute }) {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      {route === 'elbow' && <path d="M4 6h6a2 2 0 0 1 2 2v8a2 2 0 0 0 2 2h6" />}
      {route === 'curve' && <path d="M4 18c9 0 7-12 16-12" />}
      {route === 'line' && <path d="M5 19 19 5" />}
    </svg>
  )
}

export function ColorDot({ color }: { color: DiagramColor | undefined }) {
  return <span aria-hidden className="k-dgm-sw" data-color={color ?? 'default'} />
}

const CHANGEABLE_SHAPES: readonly Exclude<NodeShape, 'lane'>[] = [
  'step',
  'decision',
  'start-end',
  'data',
  'text',
  'note',
]

export function DiagramContextBar({
  anchor,
  stageBounds,
  editMode,
  selectedNodes,
  selectedEdge,
  askLabel,
  onChangeShape,
  onRecolor,
  onEditText,
  onAlign,
  onDuplicate,
  onSelectConnected,
  onOpenProps,
  onComment,
  onAsk,
  onDelete,
  onEditEdgeLabel,
  onUpdateEdge,
  onReverseEdge,
}: {
  anchor: ScreenAnchor
  stageBounds: { width: number; height: number }
  editMode: boolean
  selectedNodes: readonly DiagramNode[]
  selectedEdge: DiagramEdge | null
  askLabel: string
  onChangeShape: (shape: Exclude<NodeShape, 'lane'>) => void
  onRecolor: (color: DiagramColor | undefined) => void
  onEditText: () => void
  onAlign: (mode: AlignMode) => void
  onDuplicate: () => void
  onSelectConnected: () => void
  onOpenProps: () => void
  onComment: () => void
  onAsk: () => void
  onDelete: () => void
  onEditEdgeLabel: () => void
  onUpdateEdge: (patch: EdgePatch) => void
  onReverseEdge: () => void
}) {
  const { t } = useTranslation('artifacts')
  const barRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    const el = barRef.current
    if (!el) return
    const width = el.offsetWidth
    const height = el.offsetHeight
    const pad = anchor.pad ?? 12
    const maxLeft = Math.max(8, stageBounds.width - width - 8)
    const maxTop = Math.max(8, stageBounds.height - height - 76)
    const clampX = (x: number) => Math.max(8, Math.min(x, maxLeft))
    const clampY = (y: number) => Math.max(8, Math.min(y, maxTop))

    if (anchor.edgeAvoid) {
      const avoid = anchor.edgeAvoid
      const edgeLeft = anchor.left
      const edgeRight = anchor.left + anchor.width
      const edgeTop = anchor.top
      const edgeBottom = anchor.top + anchor.height
      const endRight = Math.max(edgeRight, ...avoid.endNodes.map((n) => n.left + n.width))
      const endLeft = Math.min(edgeLeft, ...avoid.endNodes.map((n) => n.left))
      const endBottom = Math.max(edgeBottom, ...avoid.endNodes.map((n) => n.top + n.height))
      const endTop = Math.min(edgeTop, ...avoid.endNodes.map((n) => n.top))

      const candidates: { x: number; y: number; pref: number }[] = [
        // Below the edge (matches horizontal edges).
        { x: avoid.midX - width / 2, y: edgeBottom + 16, pref: 0 },
        // To the right of the edge and its endpoint nodes (clean for short vertical edges).
        { x: endRight + 14, y: avoid.midY - height / 2, pref: 3 },
        { x: edgeRight + 16, y: avoid.midY - height / 2, pref: 4 },
        // Above the edge.
        { x: avoid.midX - width / 2, y: edgeTop - height - 16, pref: 6 },
        // To the left of the edge and its endpoint nodes.
        { x: endLeft - width - 14, y: avoid.midY - height / 2, pref: 8 },
        { x: edgeLeft - width - 16, y: avoid.midY - height / 2, pref: 9 },
        // Below / above the combined endpoint nodes as fallbacks.
        { x: avoid.midX - width / 2, y: endBottom + 14, pref: 12 },
        { x: avoid.midX - width / 2, y: endTop - height - 14, pref: 14 },
      ]

      let best = { left: clampX(avoid.midX - width / 2), top: clampY(edgeBottom + 16) }
      let bestScore = Infinity

      for (const cand of candidates) {
        const left = clampX(cand.x)
        const top = clampY(cand.y)
        const rect: ScreenRect = { left, top, width, height }
        let score = cand.pref
        // Penalize clamping displacement (when the candidate did not naturally fit on screen).
        score += (Math.abs(left - cand.x) + Math.abs(top - cand.y)) * 8
        for (const ep of avoid.endpoints) {
          if (rectOverlapArea(rect, ep, 10) > 0) score += 25_000
        }
        for (const seg of avoid.segments) {
          if (segmentHitsRect(seg, rect, 8)) score += 12_000
        }
        for (const node of avoid.endNodes) {
          const area = rectOverlapArea(rect, node, 6)
          if (area > 0) score += 3_000 + area
        }
        for (const node of avoid.otherNodes) {
          const area = rectOverlapArea(rect, node, 4)
          if (area > 0) score += 200 + area * 0.25
        }
        if (score < bestScore) {
          bestScore = score
          best = { left: Math.round(left), top: Math.round(top) }
        }
      }
      setPos(best)
      return
    }

    const cx = anchor.left + anchor.width / 2
    const left = clampX(cx - width / 2)
    const aboveTop = anchor.top - height - pad
    const belowTop = anchor.top + anchor.height + pad
    const preferBelow = anchor.below || aboveTop < 8
    const top = preferBelow ? clampY(belowTop) : clampY(Math.max(8, aboveTop))
    setPos({ left: Math.round(left), top: Math.round(top) })
  }, [
    anchor.left,
    anchor.top,
    anchor.width,
    anchor.height,
    anchor.below,
    anchor.pad,
    anchor.edgeAvoid,
    stageBounds.width,
    stageBounds.height,
    selectedNodes.length,
    selectedEdge?.from,
    selectedEdge?.to,
    editMode,
  ])

  const style = pos
    ? { left: pos.left, top: pos.top }
    : { left: anchor.left, top: anchor.top, opacity: 0 }

  // Edge selection bar (Edit mode only).
  if (selectedEdge) {
    if (!editMode) return null
    const route = selectedEdge.route ?? 'elbow'
    const arrow = selectedEdge.arrow ?? 'end'
    const arrowItems: MenuItem[] = (['end', 'both', 'none'] as const).map((value: EdgeArrow) => ({
      label: t(`diagram.edit.edge.arrows.${value}`),
      checked: arrow === value,
      onSelect: () => onUpdateEdge({ arrow: value }),
    }))
    return (
      <div
        ref={barRef}
        data-over=""
        role="toolbar"
        aria-label={t('diagram.edit.edge.tools')}
        className="k-dgm-ctx"
        style={style}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button type="button" className="k-dgm-ctx__btn" data-text="" onClick={onEditEdgeLabel}>
          <Icon icon={TextIcon} size={16} stroke={1.9} />
          <span>
            {selectedEdge.text ? t('diagram.edit.edge.editLabel') : t('diagram.edit.edge.addLabel')}
          </span>
        </button>
        <span aria-hidden className="k-dgm-ctx__sep" />
        {(['elbow', 'curve', 'line'] as const).map((kind) => (
          <button
            key={kind}
            type="button"
            className="k-dgm-ctx__btn"
            aria-label={t(`diagram.edit.edge.routes.${kind}`)}
            title={t(`diagram.edit.edge.routes.${kind}`)}
            aria-pressed={route === kind}
            onClick={() => onUpdateEdge({ route: kind })}
          >
            <RouteGlyph route={kind} />
          </button>
        ))}
        <span aria-hidden className="k-dgm-ctx__sep" />
        <button
          type="button"
          className="k-dgm-ctx__btn"
          data-text=""
          aria-pressed={Boolean(selectedEdge.dashed)}
          onClick={() => onUpdateEdge({ dashed: !selectedEdge.dashed })}
        >
          {t('diagram.edit.edge.dashed')}
        </button>
        <Dropdown
          side="bottom"
          align="start"
          items={arrowItems}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="k-dgm-ctx__btn"
              data-text=""
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <span>{t(`diagram.edit.edge.arrows.${arrow}`)}</span>
              <Icon icon={ArrowDown01Icon} size={12} stroke={1.9} />
            </button>
          )}
        />
        <button
          type="button"
          className="k-dgm-ctx__btn"
          aria-label={t('diagram.edit.edge.reverse')}
          title={t('diagram.edit.edge.reverse')}
          onClick={onReverseEdge}
        >
          <Icon icon={ArrowDataTransferHorizontalIcon} size={16} stroke={1.9} />
        </button>
        <button
          type="button"
          className="k-dgm-ctx__btn"
          aria-label={t('diagram.edit.delete')}
          title={`${t('diagram.edit.delete')} ⌫`}
          onClick={onDelete}
        >
          <Icon icon={Delete02Icon} size={16} stroke={1.9} />
        </button>
      </div>
    )
  }

  if (selectedNodes.length === 0) return null

  // View mode selection bar: Comment + Ask.
  if (!editMode) {
    return (
      <div
        ref={barRef}
        data-over=""
        role="toolbar"
        aria-label={t('diagram.edit.selectionTools')}
        className="k-dgm-ctx"
        style={style}
        onPointerDown={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className="k-dgm-ctx__btn"
          aria-label={t('viewer.modes.comment')}
          title={t('viewer.modes.comment')}
          onClick={onComment}
        >
          <Icon icon={Comment02Icon} size={16} stroke={1.9} />
        </button>
        <button type="button" className="k-dgm-ctx__btn" data-text="" onClick={onAsk}>
          <Icon icon={SparklesIcon} size={16} stroke={1.9} />
          <span>{askLabel}</span>
        </button>
      </div>
    )
  }

  const single = selectedNodes.length === 1 ? selectedNodes[0]! : null
  const distinctColors = new Set(selectedNodes.map((n) => n.color))
  const currentColor = distinctColors.size === 1 ? [...distinctColors][0] : undefined
  const colorItems: MenuItem[] = [
    {
      label: t('diagram.edit.colors.default'),
      logo: <ColorDot color={undefined} />,
      checked: distinctColors.size === 1 && currentColor === undefined,
      onSelect: () => onRecolor(undefined),
    },
    ...DIAGRAM_COLORS.map((color) => ({
      label: t(`diagram.edit.colors.${color}`),
      logo: <ColorDot color={color} />,
      checked: distinctColors.size === 1 && currentColor === color,
      onSelect: () => onRecolor(color),
    })),
  ]

  const colorDropdown = (
    <Dropdown
      side="bottom"
      align="start"
      items={colorItems}
      trigger={({ open, toggle }) => (
        <button
          type="button"
          className="k-dgm-ctx__btn"
          data-text=""
          aria-label={t('diagram.edit.color')}
          title={t('diagram.edit.color')}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={toggle}
        >
          <ColorDot color={currentColor} />
          <Icon icon={ArrowDown01Icon} size={12} stroke={1.9} />
        </button>
      )}
    />
  )

  if (!single) {
    const canDistribute = selectedNodes.length >= 3
    const alignItems: MenuItem[] = [
      { label: t('diagram.edit.align.left'), onSelect: () => onAlign('left') },
      { label: t('diagram.edit.align.centerX'), onSelect: () => onAlign('center-x') },
      { label: t('diagram.edit.align.top'), onSelect: () => onAlign('top') },
      { label: t('diagram.edit.align.centerY'), onSelect: () => onAlign('center-y') },
      {
        label: t('diagram.edit.align.distributeX'),
        divider: true,
        disabled: !canDistribute,
        onSelect: () => onAlign('distribute-x'),
      },
      {
        label: t('diagram.edit.align.distributeY'),
        disabled: !canDistribute,
        onSelect: () => onAlign('distribute-y'),
      },
    ]
    return (
      <div
        ref={barRef}
        data-over=""
        role="toolbar"
        aria-label={t('diagram.edit.selectionTools')}
        className="k-dgm-ctx"
        style={style}
        onPointerDown={(e) => e.stopPropagation()}
      >
        {colorDropdown}
        <Dropdown
          side="bottom"
          align="start"
          items={alignItems}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="k-dgm-ctx__btn"
              data-text=""
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <Icon icon={AlignLeftIcon} size={16} stroke={1.9} />
              <span>{t('diagram.edit.align.label')}</span>
              <Icon icon={ArrowDown01Icon} size={12} stroke={1.9} />
            </button>
          )}
        />
        <span aria-hidden className="k-dgm-ctx__sep" />
        <button type="button" className="k-dgm-ctx__btn" data-text="" onClick={onAsk}>
          <Icon icon={SparklesIcon} size={16} stroke={1.9} />
          <span>{askLabel}</span>
        </button>
        <button
          type="button"
          className="k-dgm-ctx__btn"
          aria-label={t('diagram.edit.delete')}
          title={`${t('diagram.edit.delete')} ⌫`}
          onClick={onDelete}
        >
          <Icon icon={Delete02Icon} size={16} stroke={1.9} />
        </button>
      </div>
    )
  }

  const shapeItems: MenuItem[] = CHANGEABLE_SHAPES.map((shape) => ({
    label: t(`diagram.edit.shapes.${shape}`),
    icon: SHAPE_ICONS[shape],
    checked: single.shape === shape,
    onSelect: () => onChangeShape(shape),
  }))

  const moreItems: MenuItem[] = [
    {
      label: t('diagram.edit.duplicate'),
      icon: Copy01Icon,
      shortcut: formatShortcut('Mod+D'),
      onSelect: onDuplicate,
    },
    ...(single.shape !== 'lane'
      ? [
          {
            label: t('diagram.edit.selectConnected'),
            icon: FlowConnectionIcon,
            onSelect: onSelectConnected,
          },
        ]
      : []),
    {
      label: t('diagram.edit.props.title'),
      icon: SlidersHorizontalIcon,
      onSelect: onOpenProps,
    },
    {
      label: t('diagram.edit.delete'),
      icon: Delete02Icon,
      shortcut: '⌫',
      danger: true,
      divider: true,
      onSelect: onDelete,
    },
  ]

  return (
    <div
      ref={barRef}
      data-over=""
      role="toolbar"
      aria-label={t('diagram.edit.selectionTools')}
      className="k-dgm-ctx"
      style={style}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {single.shape !== 'lane' && (
        <Dropdown
          side="bottom"
          align="start"
          items={shapeItems}
          trigger={({ open, toggle }) => (
            <button
              type="button"
              className="k-dgm-ctx__btn"
              data-text=""
              title={t('diagram.edit.changeShape')}
              aria-haspopup="menu"
              aria-expanded={open}
              onClick={toggle}
            >
              <Icon icon={SHAPE_ICONS[single.shape]} size={16} stroke={1.9} />
              <span>{t(`diagram.edit.shapes.${single.shape}`)}</span>
              <Icon icon={ArrowDown01Icon} size={12} stroke={1.9} />
            </button>
          )}
        />
      )}
      {colorDropdown}
      <button
        type="button"
        className="k-dgm-ctx__btn"
        aria-label={t('diagram.edit.editText')}
        title={`${t('diagram.edit.editText')} ↵`}
        onClick={onEditText}
      >
        <Icon icon={TextIcon} size={16} stroke={1.9} />
      </button>
      <span aria-hidden className="k-dgm-ctx__sep" />
      <button
        type="button"
        className="k-dgm-ctx__btn"
        aria-label={t('viewer.modes.comment')}
        title={t('viewer.modes.comment')}
        onClick={onComment}
      >
        <Icon icon={Comment02Icon} size={16} stroke={1.9} />
      </button>
      <button type="button" className="k-dgm-ctx__btn" data-text="" onClick={onAsk}>
        <Icon icon={SparklesIcon} size={16} stroke={1.9} />
        <span>{askLabel}</span>
      </button>
      <Dropdown
        side="bottom"
        align="end"
        items={moreItems}
        trigger={({ open, toggle }) => (
          <button
            type="button"
            className="k-dgm-ctx__btn"
            aria-label={t('viewer.more')}
            title={t('viewer.more')}
            aria-haspopup="menu"
            aria-expanded={open}
            onClick={toggle}
          >
            <Icon icon={MoreHorizontalIcon} size={16} stroke={1.9} />
          </button>
        )}
      />
    </div>
  )
}

/** Point-anchored floating menu (for port drop on empty space and right-click context menus). */
export function DiagramPointMenu({
  at,
  heading,
  items,
  onClose,
}: {
  at: { x: number; y: number }
  heading?: string
  items: readonly MenuItem[]
  onClose: () => void
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useLayoutEffect(() => {
    const el = menuRef.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    const left = Math.max(8, Math.min(at.x, window.innerWidth - w - 8))
    const top = Math.max(8, Math.min(at.y, window.innerHeight - h - 8))
    setPos({ left, top })
    const first = el.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)')
    first?.focus({ preventScroll: true })
  }, [at.x, at.y])

  useEffect(() => {
    const el = menuRef.current
    if (!el) return
    return attachGlideFill(el, {
      resolve: (target) => target.closest('[role="menuitem"]:not(:disabled)'),
      followFocus: true,
    })
  }, [])

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={menuRef}
      role="menu"
      className="k-dgm-menu"
      style={pos ? { left: pos.left, top: pos.top } : { left: at.x, top: at.y, opacity: 0 }}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(event) => {
        const buttons = Array.from(
          event.currentTarget.querySelectorAll<HTMLButtonElement>(
            'button[role="menuitem"]:not(:disabled)',
          ),
        )
        const idx = buttons.indexOf(document.activeElement as HTMLButtonElement)
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          buttons[(idx + 1) % buttons.length]?.focus()
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          buttons[(idx - 1 + buttons.length) % buttons.length]?.focus()
        }
      }}
    >
      {heading && <div className="k-dgm-menu__head">{heading}</div>}
      {items.map((item, i) => (
        <div key={`${item.label}:${i}`}>
          {item.divider && i > 0 && <div className="k-dgm-menu__div" role="separator" />}
          <button
            type="button"
            role="menuitem"
            disabled={item.disabled}
            data-danger={item.danger || undefined}
            className="k-dgm-menu__item"
            onClick={() => {
              onClose()
              item.onSelect?.()
            }}
          >
            {item.logo ? (
              <span className="k-dgm-menu__ic">{item.logo}</span>
            ) : item.icon ? (
              <span className="k-dgm-menu__ic">
                <Icon icon={item.icon} size={16} stroke={1.9} />
              </span>
            ) : null}
            <span className="k-dgm-menu__label">{item.label}</span>
            {item.shortcut && <kbd className="k-dgm-menu__kbd">{item.shortcut}</kbd>}
            {item.checked && (
              <span className="k-dgm-menu__ck">
                <Icon icon={Tick02Icon} size={14} stroke={1.9} />
              </span>
            )}
          </button>
        </div>
      ))}
    </div>,
    document.body,
  )
}
