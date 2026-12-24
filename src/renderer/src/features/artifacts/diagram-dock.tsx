// Bottom toolbar for diagrams: Undo/Redo, Select/Hand, the seven shapes, Tidy and Mermaid in Edit
// mode; Mermaid alone in View mode; and Ask at the end. Narrow widths fold secondary tools into
// More automatically through ViewerDock.

import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  Cursor02Icon,
  FourFinger03Icon,
  Layout2RowIcon,
  LayoutGridIcon,
  Redo02Icon,
  SourceCodeIcon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { Direction } from '@shared/diagram/format'
import type { MenuItem } from '@renderer/components/affect/app-shell'
import { formatShortcut } from '@renderer/lib/platform'
import type { ViewerMode } from '@renderer/stores/artifact-viewer'
import { SHAPE_ICONS, TOOL_SHORTCUTS, type DiagramTool } from './diagram-tools'
import { DockButton, DockMenu, ViewerDock, type DockAsk, type DockTool } from './viewer-dock'
import { useShell } from './viewer-shell-context'

export function DiagramDock({
  mode,
  latest,
  tool,
  onTool,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  hasLanes,
  canTidy,
  onTidy,
  mermaidOpen,
  onToggleMermaid,
  ask,
}: {
  mode: ViewerMode
  latest: boolean
  tool: DiagramTool
  onTool: (next: DiagramTool) => void
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
  hasLanes: boolean
  canTidy: boolean
  onTidy: (direction?: Direction) => void
  mermaidOpen: boolean
  onToggleMermaid: () => void
  ask: DockAsk | null
}) {
  const { t } = useTranslation('artifacts')
  const { tier } = useShell()

  if (mode === 'comment') {
    return <ViewerDock tools={[]} ask={ask} />
  }

  if (mode !== 'edit' || !latest) {
    const mermaidTool: DockTool = {
      id: 'mermaid',
      group: 'source',
      node: (
        <DockButton
          label={t('diagram.edit.mermaid')}
          icon={SourceCodeIcon}
          pressed={mermaidOpen}
          onClick={onToggleMermaid}
        >
          {t('diagram.edit.mermaidShort')}
        </DockButton>
      ),
      compact: (
        <DockButton
          label={t('diagram.edit.mermaid')}
          icon={SourceCodeIcon}
          pressed={mermaidOpen}
          onClick={onToggleMermaid}
        />
      ),
      more: [
        {
          label: t('diagram.edit.mermaid'),
          icon: SourceCodeIcon,
          checked: mermaidOpen,
          onSelect: onToggleMermaid,
        },
      ],
    }
    return <ViewerDock tools={[mermaidTool]} ask={ask} />
  }

  const undoKey = formatShortcut('Mod+Z')
  const redoKey = formatShortcut('Mod+Shift+Z')
  const pickTool = (next: DiagramTool) =>
    onTool(tool === next && next !== 'select' ? 'select' : next)
  const makeTool = (
    id: DiagramTool,
    group: string,
    icon: IconSvgElement,
    label: string,
    foldable: boolean,
  ): DockTool => {
    const kbd = TOOL_SHORTCUTS[id]
    return {
      id,
      group,
      node: (
        <DockButton
          label={label}
          hint={`${label} ${kbd}`}
          icon={icon}
          pressed={tool === id}
          onClick={() => pickTool(id)}
        />
      ),
      ...(foldable && {
        more: [
          {
            label,
            icon,
            shortcut: kbd,
            checked: tool === id,
            onSelect: () => pickTool(id),
          },
        ],
      }),
    }
  }

  const tidyItems: MenuItem[] = hasLanes
    ? [
        {
          label: t('diagram.edit.tidyLanes'),
          icon: Layout2RowIcon,
          disabled: !canTidy,
          onSelect: () => onTidy(),
        },
      ]
    : [
        {
          label: t('diagram.edit.tidyDown'),
          icon: ArrowDown01Icon,
          disabled: !canTidy,
          onSelect: () => onTidy('down'),
        },
        {
          label: t('diagram.edit.tidyRight'),
          icon: ArrowRight01Icon,
          disabled: !canTidy,
          onSelect: () => onTidy('right'),
        },
      ]

  const tools: DockTool[] = [
    {
      id: 'undo',
      group: 'history',
      node: (
        <DockButton
          label={t('board.undo')}
          hint={`${t('board.undo')} ${undoKey}`}
          icon={Undo02Icon}
          disabled={!canUndo}
          onClick={onUndo}
        />
      ),
      more: [
        {
          label: t('board.undo'),
          icon: Undo02Icon,
          disabled: !canUndo,
          shortcut: undoKey,
          onSelect: onUndo,
        },
      ],
    },
    {
      id: 'redo',
      group: 'history',
      node: (
        <DockButton
          label={t('board.redo')}
          hint={`${t('board.redo')} ${redoKey}`}
          icon={Redo02Icon}
          disabled={!canRedo}
          onClick={onRedo}
        />
      ),
      more: [
        {
          label: t('board.redo'),
          icon: Redo02Icon,
          disabled: !canRedo,
          shortcut: redoKey,
          onSelect: onRedo,
        },
      ],
    },
    makeTool('select', 'nav', Cursor02Icon, t('diagram.edit.tools.select'), false),
    makeTool('hand', 'nav', FourFinger03Icon, t('diagram.edit.tools.hand'), true),
    makeTool('step', 'shapes', SHAPE_ICONS.step, t('diagram.edit.shapes.step'), false),
    makeTool('decision', 'shapes', SHAPE_ICONS.decision, t('diagram.edit.shapes.decision'), false),
    makeTool(
      'start-end',
      'shapes',
      SHAPE_ICONS['start-end'],
      t('diagram.edit.shapes.start-end'),
      false,
    ),
    makeTool('data', 'shapes', SHAPE_ICONS.data, t('diagram.edit.shapes.data'), true),
    makeTool('text', 'shapes', SHAPE_ICONS.text, t('diagram.edit.shapes.text'), true),
    makeTool('note', 'shapes', SHAPE_ICONS.note, t('diagram.edit.shapes.note'), true),
    makeTool('lane', 'shapes', SHAPE_ICONS.lane, t('diagram.edit.shapes.lane'), true),
    {
      id: 'tidy',
      group: 'actions',
      node: (
        <DockMenu
          label={t('diagram.edit.tidy')}
          icon={LayoutGridIcon}
          items={tidyItems}
          disabled={!canTidy}
        >
          {tier === 'wide' ? t('diagram.edit.tidy') : null}
        </DockMenu>
      ),
      compact: (
        <DockMenu
          label={t('diagram.edit.tidy')}
          icon={LayoutGridIcon}
          items={tidyItems}
          disabled={!canTidy}
        />
      ),
      more: tidyItems,
    },
    {
      id: 'mermaid',
      group: 'actions',
      node: (
        <DockButton
          label={t('diagram.edit.mermaid')}
          icon={SourceCodeIcon}
          pressed={mermaidOpen}
          onClick={onToggleMermaid}
        />
      ),
      more: [
        {
          label: t('diagram.edit.mermaid'),
          icon: SourceCodeIcon,
          checked: mermaidOpen,
          onSelect: onToggleMermaid,
        },
      ],
    },
  ]

  return <ViewerDock tools={tools} ask={ask} />
}
