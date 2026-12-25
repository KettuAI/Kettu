// The kinds of the Marketplace, in the order they stand in everywhere.

import {
  ChartColumnIcon,
  Flowchart01Icon,
  PaintBoardIcon,
  PlugSocketIcon,
  PuzzleIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import type { PublishableKind } from '@shared/market-publish'
import type { SortableMarketCategory } from '@shared/marketplace-discover'

export const KIND_ORDER: readonly SortableMarketCategory[] = [
  'mcp',
  'skills',
  'workflow',
  'plugins',
  'themes',
  'cards',
]

export const KIND_ICON: Record<SortableMarketCategory, IconSvgElement> = {
  mcp: PlugSocketIcon,
  skills: SparklesIcon,
  workflow: Flowchart01Icon,
  plugins: PuzzleIcon,
  themes: PaintBoardIcon,
  cards: ChartColumnIcon,
}

/** What each kind is listed as; the packs of Bot avatars are listed apart from the themes. */
export const LISTED_AS: Record<SortableMarketCategory, PublishableKind> = {
  mcp: 'mcp-server',
  skills: 'skill',
  workflow: 'workflow',
  plugins: 'agent-plugin',
  themes: 'theme',
  cards: 'card',
}
