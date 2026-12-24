// Shared diagram tool identifiers, shape icons, and keyboard shortcut labels.

import {
  CircleIcon,
  DatabaseIcon,
  Layout3RowIcon,
  RhombusIcon,
  SquareIcon,
  StickyNote03Icon,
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
  note: StickyNote03Icon,
  lane: Layout3RowIcon,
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
