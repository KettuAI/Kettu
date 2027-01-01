// The six top-level content categories of the Marketplace, in the order they stand everywhere.

import {
  Flowchart01Icon,
  Layers01Icon,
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
  'templates',
  'plugins',
  'themes',
]

export const KIND_ICON: Record<SortableMarketCategory, IconSvgElement> = {
  mcp: PlugSocketIcon,
  skills: SparklesIcon,
  workflow: Flowchart01Icon,
  templates: Layers01Icon,
  plugins: PuzzleIcon,
  themes: PaintBoardIcon,
}

/** Community directory listing kinds aggregated under each top-level Marketplace category. */
export const CATEGORY_LISTING_KINDS: Record<SortableMarketCategory, readonly PublishableKind[]> = {
  mcp: ['mcp-server'],
  skills: ['skill'],
  workflow: ['workflow'],
  templates: ['bot-template', 'role'],
  plugins: ['agent-plugin'],
  themes: ['theme', 'avatar-pack', 'card'],
}

/** Primary directory listing kind for single-kind categories; null for multi-kind/empty ones. */
export const LISTED_AS: Record<SortableMarketCategory, PublishableKind | null> = {
  mcp: 'mcp-server',
  skills: 'skill',
  workflow: 'workflow',
  templates: null,
  plugins: 'agent-plugin',
  themes: 'theme',
}
