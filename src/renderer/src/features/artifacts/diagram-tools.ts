// Shared diagram tool identifiers, shape icons, and keyboard shortcut labels.

import {
  CircleIcon,
  DatabaseIcon,
  Layout2RowIcon,
  RhombusIcon,
  SquareIcon,
  StickyNote02Icon,
  TextIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { NodeShape } from '@shared/diagram/format'

export type DiagramTool = 'select' | 'hand' | NodeShape

export const SHAPE_ICONS: Readonly<Record<NodeShape, IconSvgElement>> = {
  step: SquareIcon,
  decision: RhombusIcon,
  'start-end': CircleIcon,
  data: DatabaseIcon,
  text: TextIcon,
  note: StickyNote02Icon,
  lane: Layout2RowIcon,
}

export const TOOL_SHORTCUTS: Readonly<Record<DiagramTool, string>> = {
  select: 'V',
  hand: 'H',
  step: 'R',
  decision: 'D',
  'start-end': 'O',
  data: 'B',
  text: 'T',
  note: 'N',
  lane: 'L',
}
