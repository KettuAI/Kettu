// Builds context menu items for diagram nodes, edges, and empty ground in View and Edit modes.

import {
  ArrowDataTransferHorizontalIcon,
  Comment02Icon,
  Copy01Icon,
  Delete02Icon,
  FlowConnectionIcon,
  LayoutGridIcon,
  SlidersHorizontalIcon,
  SourceCodeIcon,
  SparklesIcon,
  TextIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import type { PageDrawing } from '@shared/diagram/drawing'
import type { DiagramPage, NodeShape } from '@shared/diagram/format'
import type { Point } from '@shared/diagram/ports'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { formatShortcut } from '@renderer/lib/platform'
import type { RightCard } from '@renderer/stores/artifact-viewer'
import type { StageContextHit } from './diagram-stage'
import { SHAPE_ICONS } from './diagram-tools'
import type { DockAsk } from './viewer-dock'

const MENU_ADD_SHAPES: readonly NodeShape[] = [
  'step',
  'decision',
  'start-end',
  'data',
  'note',
  'text',
  'lane',
]

export interface DiagramContextMenuInput {
  t: TFunction<'artifacts'>
  hit: StageContextHit
  pagePoint: Point
  page: DiagramPage
  drawing: PageDrawing
  editMode: boolean
  latest: boolean
  right: RightCard | null
  heldNodeIds: ReadonlySet<string>
  ask: DockAsk | null
  onEditNodeFromView: (nodeId: string) => void
  onCommentNode: (nodeId: string) => void
  onAskNode: (nodeId: string) => void
  onOpenInlineNode: (nodeId: string) => void
  onOpenInlineEdge: (edgeKey: string) => void
  onDuplicate: () => void
  onSelectConnected: () => void
  onOpenProps: () => void
  onCommentSelected: () => void
  onAskSelected: () => void
  onDelete: () => void
  onReverseEdge: () => void
  onAddNodeAt: (shape: NodeShape, center: Point) => void
  onTidy: () => void
  onToggleMermaid: () => void
  onFit: () => void
}

export function buildDiagramContextMenu(
  input: DiagramContextMenuInput,
): { heading?: string; items: MenuItem[] } | null {
  const { t, hit, pagePoint, page, drawing, editMode, latest, right, heldNodeIds, ask } = input
  const askItemLabel = ask?.agent ? t('sheet.ask', { agent: ask.agent }) : t('ask.label')

  if (hit.kind === 'node') {
    const node = page.nodes.find((n) => n.id === hit.id)
    if (!node) return null
    const isHeld = heldNodeIds.has(hit.id)
    if (!editMode) {
      return {
        items: [
          ...(latest
            ? [
                {
                  label: t('viewer.modes.edit'),
                  icon: TextIcon,
                  onSelect: () => input.onEditNodeFromView(hit.id),
                },
              ]
            : []),
          {
            label: t('viewer.modes.comment'),
            icon: Comment02Icon,
            onSelect: () => input.onCommentNode(hit.id),
          },
          ...(ask
            ? [
                {
                  label: askItemLabel,
                  icon: SparklesIcon,
                  onSelect: () => input.onAskNode(hit.id),
                },
              ]
            : []),
        ],
      }
    }
    return {
      items: [
        {
          label: t('diagram.edit.editText'),
          icon: TextIcon,
          shortcut: '↵',
          disabled: isHeld,
          onSelect: () => input.onOpenInlineNode(hit.id),
        },
        {
          label: t('diagram.edit.duplicate'),
          icon: Copy01Icon,
          shortcut: formatShortcut('Mod+D'),
          onSelect: input.onDuplicate,
        },
        ...(node.shape !== 'lane'
          ? [
              {
                label: t('diagram.edit.selectConnected'),
                icon: FlowConnectionIcon,
                onSelect: input.onSelectConnected,
              },
            ]
          : []),
        {
          label: t('diagram.edit.props.title'),
          icon: SlidersHorizontalIcon,
          onSelect: input.onOpenProps,
        },
        {
          label: t('viewer.modes.comment'),
          icon: Comment02Icon,
          divider: true,
          onSelect: input.onCommentSelected,
        },
        ...(ask
          ? [
              {
                label: askItemLabel,
                icon: SparklesIcon,
                onSelect: input.onAskSelected,
              },
            ]
          : []),
        {
          label: t('diagram.edit.delete'),
          icon: Delete02Icon,
          shortcut: '⌫',
          danger: true,
          divider: true,
          disabled: isHeld,
          onSelect: input.onDelete,
        },
      ],
    }
  }

  if (hit.kind === 'edge') {
    const edge = drawing.edges.find((e) => e.key === hit.key)?.edge
    if (!edge || !editMode) return null
    return {
      items: [
        {
          label: edge.text ? t('diagram.edit.edge.editLabel') : t('diagram.edit.edge.addLabel'),
          icon: TextIcon,
          shortcut: '↵',
          onSelect: () => input.onOpenInlineEdge(hit.key),
        },
        {
          label: t('diagram.edit.edge.reverse'),
          icon: ArrowDataTransferHorizontalIcon,
          onSelect: input.onReverseEdge,
        },
        {
          label: t('diagram.edit.props.title'),
          icon: SlidersHorizontalIcon,
          onSelect: input.onOpenProps,
        },
        {
          label: t('diagram.edit.delete'),
          icon: Delete02Icon,
          shortcut: '⌫',
          danger: true,
          divider: true,
          onSelect: input.onDelete,
        },
      ],
    }
  }

  if (!editMode) {
    return {
      items: [
        { label: t('canvas.fitAll'), onSelect: input.onFit },
        {
          label: t('diagram.edit.mermaid'),
          icon: SourceCodeIcon,
          checked: right === 'mermaid',
          onSelect: input.onToggleMermaid,
        },
      ],
    }
  }

  return {
    heading: t('diagram.edit.addHere'),
    items: [
      ...MENU_ADD_SHAPES.map((shape) => ({
        label: t(`diagram.edit.shapes.${shape}`),
        icon: SHAPE_ICONS[shape],
        onSelect: () => input.onAddNodeAt(shape, pagePoint),
      })),
      {
        label: t('diagram.edit.tidy'),
        icon: LayoutGridIcon,
        divider: true,
        disabled: page.nodes.length === 0,
        onSelect: input.onTidy,
      },
      {
        label: t('diagram.edit.mermaid'),
        icon: SourceCodeIcon,
        checked: right === 'mermaid',
        onSelect: input.onToggleMermaid,
      },
      {
        label: t('canvas.fitAll'),
        divider: true,
        onSelect: input.onFit,
      },
    ],
  }
}
