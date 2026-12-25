// Right-side Properties card for diagrams: only shows controls when something is selected.
// Handles single nodes (shape, color, text, position/size), multi-node selections (color, align),
// edges (label, route, dashed, arrow, color, reverse), and agent-held node notices.

import { useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  Comment01Icon,
  Copy01Icon,
  Delete02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  DIAGRAM_COLORS,
  isPlaced,
  type DiagramColor,
  type DiagramEdge,
  type DiagramNode,
  type EdgeArrow,
  type EdgeRoute,
  type NodeShape,
} from '@shared/diagram/format'
import type { AlignMode, EdgePatch } from '@shared/diagram/ops'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Switch } from '@renderer/components/ui/switch'
import { SHAPE_ICONS } from './diagram-tools'
import { ColorDot, RouteGlyph } from './diagram-ctx-bar'
import { CardHead, Notice, UndoButton } from './tool-parts'

const CHANGEABLE_SHAPES: readonly Exclude<NodeShape, 'lane'>[] = [
  'step',
  'decision',
  'start-end',
  'data',
  'text',
  'note',
]

export interface DiagramHeldAgent {
  sessionId: string
  name: string
  agentId: Parameters<typeof AgentMark>[0]['agent']
  hostId: string | null
}

export function DiagramPropsCard({
  editMode,
  selectedNodes,
  selectedEdge,
  heldAgent,
  canUndo,
  onUndo,
  onChangeShape,
  onRecolor,
  onUpdateNodeText,
  onUpdateNodeBox,
  onAlign,
  onDuplicate,
  onDelete,
  onUpdateEdge,
  onReverseEdge,
  onComment,
  onAsk,
  onOpenSession,
}: {
  editMode: boolean
  selectedNodes: readonly DiagramNode[]
  selectedEdge: DiagramEdge | null
  /** Non-null when the selected node is currently locked by an agent's active turn. */
  heldAgent: DiagramHeldAgent | null
  canUndo: boolean
  onUndo: () => void
  onChangeShape: (shape: Exclude<NodeShape, 'lane'>) => void
  onRecolor: (color: DiagramColor | undefined) => void
  onUpdateNodeText: (nodeId: string, text: string) => void
  onUpdateNodeBox: (
    nodeId: string,
    patch: { x?: number; y?: number; w?: number; h?: number },
  ) => void
  onAlign: (mode: AlignMode) => void
  onDuplicate: () => void
  onDelete: () => void
  onUpdateEdge: (patch: EdgePatch) => void
  onReverseEdge: () => void
  onComment: () => void
  onAsk: () => void
  onOpenSession: (sessionId: string) => void
}) {
  const { t } = useTranslation('artifacts')
  const single = selectedNodes.length === 1 ? selectedNodes[0]! : null

  const subtitle = selectedEdge
    ? selectedEdge.text || t('diagram.edit.edge.label')
    : single
      ? t(`diagram.edit.shapes.${single.shape}`)
      : selectedNodes.length > 1
        ? t('diagram.edit.props.multiCount', { count: selectedNodes.length })
        : undefined

  let body: React.ReactNode
  if (!selectedEdge && selectedNodes.length === 0) {
    body = <Notice>{t('diagram.edit.props.none')}</Notice>
  } else if (heldAgent) {
    body = (
      <Notice
        head={
          <>
            <AgentMark agent={heldAgent.agentId} size={14} hostId={heldAgent.hostId} />
            <b>{t('diagram.edit.heldTitle', { agent: heldAgent.name })}</b>
          </>
        }
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              icon={<Icon icon={Comment01Icon} size={14} />}
              onClick={onComment}
            >
              {t('viewer.modes.comment')}
            </Button>
            <Button variant="secondary" size="sm" onClick={onAsk}>
              {t('edit.askShort')}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => onOpenSession(heldAgent.sessionId)}>
              {t('ask.openSession')}
            </Button>
          </>
        }
      >
        {t('diagram.edit.heldBody')}
      </Notice>
    )
  } else if (selectedEdge) {
    body = (
      <EdgePropertiesBody
        key={`${selectedEdge.from}->${selectedEdge.to}`}
        edge={selectedEdge}
        disabled={!editMode}
        onUpdateEdge={onUpdateEdge}
        onReverseEdge={onReverseEdge}
        onDelete={onDelete}
      />
    )
  } else if (single) {
    body = (
      <SingleNodePropertiesBody
        key={single.id}
        node={single}
        disabled={!editMode}
        onChangeShape={onChangeShape}
        onRecolor={onRecolor}
        onUpdateNodeText={onUpdateNodeText}
        onUpdateNodeBox={onUpdateNodeBox}
        onDuplicate={onDuplicate}
        onDelete={onDelete}
      />
    )
  } else {
    const distinctColors = new Set(selectedNodes.map((n) => n.color))
    const currentColor = distinctColors.size === 1 ? [...distinctColors][0] : 'mixed'
    const canDistribute = selectedNodes.length >= 3
    body = (
      <div className="k-dgm-props">
        <div className="k-dgm-props__sec">
          <span className="k-dgm-props__label">{t('diagram.edit.color')}</span>
          <ColorPalette value={currentColor} disabled={!editMode} onChange={onRecolor} />
        </div>
        <div className="k-dgm-props__sec">
          <span className="k-dgm-props__label">{t('diagram.edit.align.label')}</span>
          <div className="k-dgm-props__align">
            {(
              [
                ['left', 'diagram.edit.align.left'],
                ['center-x', 'diagram.edit.align.centerX'],
                ['top', 'diagram.edit.align.top'],
                ['center-y', 'diagram.edit.align.centerY'],
                ['distribute-x', 'diagram.edit.align.distributeX'],
                ['distribute-y', 'diagram.edit.align.distributeY'],
              ] as const
            ).map(([mode, key]) => (
              <Button
                key={mode}
                variant="secondary"
                size="sm"
                disabled={
                  !editMode ||
                  ((mode === 'distribute-x' || mode === 'distribute-y') && !canDistribute)
                }
                onClick={() => onAlign(mode)}
              >
                {t(key)}
              </Button>
            ))}
          </div>
        </div>
        {editMode && (
          <div className="k-dgm-props__actions">
            <Button
              variant="secondary"
              size="sm"
              icon={<Icon icon={Copy01Icon} size={14} />}
              onClick={onDuplicate}
            >
              {t('diagram.edit.duplicate')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              icon={<Icon icon={Delete02Icon} size={14} />}
              onClick={onDelete}
            >
              {t('diagram.edit.delete')}
            </Button>
          </div>
        )}
      </div>
    )
  }

  return (
    <aside aria-label={t('diagram.edit.props.title')} className="k-av-side k-vt-card">
      <CardHead title={t('diagram.edit.props.title')} line={subtitle}>
        <UndoButton onUndo={editMode && canUndo ? onUndo : null} />
      </CardHead>
      <div className="k-vt-body">{body}</div>
    </aside>
  )
}

function ColorPalette({
  value,
  disabled,
  onChange,
}: {
  value: DiagramColor | undefined | 'mixed'
  disabled: boolean
  onChange: (color: DiagramColor | undefined) => void
}) {
  const { t } = useTranslation('artifacts')
  const all: (DiagramColor | undefined)[] = [undefined, ...DIAGRAM_COLORS]
  return (
    <div className="k-dgm-props__swatches" role="radiogroup" aria-label={t('diagram.edit.color')}>
      {all.map((color) => {
        const key = color ?? 'default'
        const checked = value !== 'mixed' && value === color
        return (
          <button
            key={key}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={t(`diagram.edit.colors.${key}`)}
            title={t(`diagram.edit.colors.${key}`)}
            disabled={disabled}
            className="k-dgm-props__sw"
            data-selected={checked || undefined}
            onClick={() => onChange(color)}
          >
            <ColorDot color={color} />
          </button>
        )
      })}
    </div>
  )
}

function SingleNodePropertiesBody({
  node,
  disabled,
  onChangeShape,
  onRecolor,
  onUpdateNodeText,
  onUpdateNodeBox,
  onDuplicate,
  onDelete,
}: {
  node: DiagramNode
  disabled: boolean
  onChangeShape: (shape: Exclude<NodeShape, 'lane'>) => void
  onRecolor: (color: DiagramColor | undefined) => void
  onUpdateNodeText: (nodeId: string, text: string) => void
  onUpdateNodeBox: (
    nodeId: string,
    patch: { x?: number; y?: number; w?: number; h?: number },
  ) => void
  onDuplicate: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation('artifacts')
  const placed = isPlaced(node) ? node : null
  const [text, setText] = useState(node.text)
  const [x, setX] = useState(placed ? String(Math.round(placed.x)) : '')
  const [y, setY] = useState(placed ? String(Math.round(placed.y)) : '')
  const [w, setW] = useState(placed ? String(Math.round(placed.w)) : '')
  const [h, setH] = useState(placed ? String(Math.round(placed.h)) : '')
  const syncKey = `${node.id}:${node.text}:${placed ? `${Math.round(placed.x)}:${Math.round(placed.y)}:${Math.round(placed.w)}:${Math.round(placed.h)}` : ''}`
  const [shownKey, setShownKey] = useState(syncKey)
  if (shownKey !== syncKey) {
    setShownKey(syncKey)
    setText(node.text)
    if (placed) {
      setX(String(Math.round(placed.x)))
      setY(String(Math.round(placed.y)))
      setW(String(Math.round(placed.w)))
      setH(String(Math.round(placed.h)))
    }
  }

  const commitText = () => {
    if (text !== node.text) onUpdateNodeText(node.id, text)
  }
  const commitNum = (field: 'x' | 'y' | 'w' | 'h', raw: string, fallback: number) => {
    const parsed = Number(raw)
    if (!Number.isFinite(parsed)) {
      const reset = String(Math.round(fallback))
      if (field === 'x') setX(reset)
      else if (field === 'y') setY(reset)
      else if (field === 'w') setW(reset)
      else setH(reset)
      return
    }
    const rounded = Math.round(parsed)
    if (rounded !== Math.round(fallback)) onUpdateNodeBox(node.id, { [field]: rounded })
  }
  const onEnterBlur = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter') event.currentTarget.blur()
  }

  return (
    <div className="k-dgm-props">
      {node.shape !== 'lane' && (
        <div className="k-dgm-props__sec">
          <span className="k-dgm-props__label">{t('diagram.edit.shape')}</span>
          <div
            className="k-dgm-props__shapes"
            role="radiogroup"
            aria-label={t('diagram.edit.shape')}
          >
            {CHANGEABLE_SHAPES.map((shape) => {
              const active = node.shape === shape
              return (
                <button
                  key={shape}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={disabled}
                  className="k-dgm-props__shape"
                  data-selected={active || undefined}
                  onClick={() => onChangeShape(shape)}
                >
                  <Icon icon={SHAPE_ICONS[shape]} size={15} stroke={1.9} />
                  <span>{t(`diagram.edit.shapes.${shape}`)}</span>
                </button>
              )
            })}
          </div>
        </div>
      )}
      <div className="k-dgm-props__sec">
        <span className="k-dgm-props__label">{t('diagram.edit.color')}</span>
        <ColorPalette value={node.color} disabled={disabled} onChange={onRecolor} />
      </div>
      <div className="k-dgm-props__sec">
        <label className="k-dgm-props__label" htmlFor="k-dgm-prop-text">
          {t('edit.text')}
        </label>
        <textarea
          id="k-dgm-prop-text"
          rows={3}
          disabled={disabled}
          value={text}
          className="k-av-text k-vt-field"
          onChange={(event) => setText(event.target.value)}
          onBlur={commitText}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              event.currentTarget.blur()
            }
          }}
        />
      </div>
      {placed && (
        <div className="k-dgm-props__sec">
          <span className="k-dgm-props__label">{t('diagram.edit.props.position')}</span>
          <div className="k-dgm-props__grid">
            <label className="k-dgm-field">
              <span>X</span>
              <input
                type="number"
                aria-label="X"
                disabled={disabled}
                value={x}
                onChange={(event) => setX(event.target.value)}
                onBlur={() => commitNum('x', x, placed.x)}
                onKeyDown={onEnterBlur}
              />
            </label>
            <label className="k-dgm-field">
              <span>Y</span>
              <input
                type="number"
                aria-label="Y"
                disabled={disabled}
                value={y}
                onChange={(event) => setY(event.target.value)}
                onBlur={() => commitNum('y', y, placed.y)}
                onKeyDown={onEnterBlur}
              />
            </label>
            <label className="k-dgm-field">
              <span>{t('canvas.props.widthShort')}</span>
              <input
                type="number"
                aria-label={t('canvas.props.width')}
                disabled={disabled}
                min={node.shape === 'lane' ? 200 : 48}
                value={w}
                onChange={(event) => setW(event.target.value)}
                onBlur={() => commitNum('w', w, placed.w)}
                onKeyDown={onEnterBlur}
              />
            </label>
            <label className="k-dgm-field">
              <span>{t('canvas.props.heightShort')}</span>
              <input
                type="number"
                aria-label={t('canvas.props.height')}
                disabled={disabled}
                min={node.shape === 'lane' ? 80 : 24}
                value={h}
                onChange={(event) => setH(event.target.value)}
                onBlur={() => commitNum('h', h, placed.h)}
                onKeyDown={onEnterBlur}
              />
            </label>
          </div>
        </div>
      )}
      {!disabled && (
        <div className="k-dgm-props__actions">
          <Button
            variant="secondary"
            size="sm"
            icon={<Icon icon={Copy01Icon} size={14} />}
            onClick={onDuplicate}
          >
            {t('diagram.edit.duplicate')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<Icon icon={Delete02Icon} size={14} />}
            onClick={onDelete}
          >
            {t('diagram.edit.delete')}
          </Button>
        </div>
      )}
    </div>
  )
}

function EdgePropertiesBody({
  edge,
  disabled,
  onUpdateEdge,
  onReverseEdge,
  onDelete,
}: {
  edge: DiagramEdge
  disabled: boolean
  onUpdateEdge: (patch: EdgePatch) => void
  onReverseEdge: () => void
  onDelete: () => void
}) {
  const { t } = useTranslation('artifacts')
  const [label, setLabel] = useState(edge.text ?? '')
  const [shownText, setShownText] = useState(edge.text ?? '')
  if (shownText !== (edge.text ?? '')) {
    setShownText(edge.text ?? '')
    setLabel(edge.text ?? '')
  }

  const commitLabel = () => {
    if (label.trim() !== (edge.text ?? '')) onUpdateEdge({ text: label })
  }
  const route: EdgeRoute = edge.route ?? 'elbow'
  const arrow: EdgeArrow = edge.arrow ?? 'end'

  return (
    <div className="k-dgm-props">
      <div className="k-dgm-props__sec">
        <label className="k-dgm-props__label" htmlFor="k-dgm-edge-label">
          {t('diagram.edit.edge.label')}
        </label>
        <input
          id="k-dgm-edge-label"
          type="text"
          disabled={disabled}
          value={label}
          placeholder={t('diagram.edit.edge.labelPlaceholder')}
          className="k-vt-input"
          onChange={(event) => setLabel(event.target.value)}
          onBlur={commitLabel}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter') event.currentTarget.blur()
          }}
        />
      </div>
      <div className="k-dgm-props__sec">
        <span className="k-dgm-props__label">{t('diagram.edit.edge.route')}</span>
        <SegmentedControl<EdgeRoute>
          aria-label={t('diagram.edit.edge.route')}
          variant="tray"
          size="sm"
          fullWidth
          disabled={disabled}
          value={route}
          onChange={(next) => onUpdateEdge({ route: next })}
          options={(['elbow', 'curve', 'line'] as const).map((kind) => ({
            value: kind,
            icon: <RouteGlyph route={kind} />,
            ariaLabel: t(`diagram.edit.edge.routes.${kind}`),
          }))}
        />
      </div>
      <div className="k-dgm-props__row">
        <span className="k-dgm-props__label">{t('diagram.edit.edge.dashed')}</span>
        <Switch
          checked={Boolean(edge.dashed)}
          disabled={disabled}
          aria-label={t('diagram.edit.edge.dashed')}
          onCheckedChange={(dashed) => onUpdateEdge({ dashed })}
        />
      </div>
      <div className="k-dgm-props__sec">
        <span className="k-dgm-props__label">{t('diagram.edit.edge.arrow')}</span>
        <SegmentedControl<EdgeArrow>
          aria-label={t('diagram.edit.edge.arrow')}
          variant="tray"
          size="sm"
          fullWidth
          disabled={disabled}
          value={arrow}
          onChange={(next) => onUpdateEdge({ arrow: next })}
          options={(['end', 'both', 'none'] as const).map((kind) => ({
            value: kind,
            label: t(`diagram.edit.edge.arrows.${kind}`),
          }))}
        />
      </div>
      <div className="k-dgm-props__sec">
        <span className="k-dgm-props__label">{t('diagram.edit.color')}</span>
        <ColorPalette
          value={edge.color}
          disabled={disabled}
          onChange={(color) => onUpdateEdge({ color })}
        />
      </div>
      {!disabled && (
        <div className="k-dgm-props__actions">
          <Button
            variant="secondary"
            size="sm"
            icon={<Icon icon={ArrowDataTransferHorizontalIcon} size={14} />}
            onClick={onReverseEdge}
          >
            {t('diagram.edit.edge.reverse')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            icon={<Icon icon={Delete02Icon} size={14} />}
            onClick={onDelete}
          >
            {t('diagram.edit.delete')}
          </Button>
        </div>
      )}
    </div>
  )
}
