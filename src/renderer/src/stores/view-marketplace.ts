// Marketplace route types, legacy route resolution, and persistence sanitization for `view.ts`.

import type { BotTemplateGrantHint, BotTemplateToolRef } from '@shared/bot-templates'
import type { TemplateRoutine } from '@shared/template-view'
import type { SessionView } from './view'

/** Preparation metadata carried into New Bot when instantiating from a Marketplace Bot template. */
export interface BotTemplatePrefillMeta {
  templateName: string
  templateVersion?: string
  listingId?: string
  packRef?: string
  packAvatarId?: string
  grants: BotTemplateGrantHint[]
  skills: BotTemplateToolRef[]
  mcp: BotTemplateToolRef[]
  /** The suggested routines the new Bot gets, all off. */
  routines: TemplateRoutine[]
  /** The names of those the template gives without a usable time or instructions. */
  incompleteRoutines: string[]
}

/** The Marketplace section rail routes. */
export type MarketplaceTab =
  | 'all'
  | 'plugins'
  | 'skills'
  | 'mcp'
  | 'workflow'
  | 'templates'
  | 'themes'
  | 'installed'
  | 'published'

/** Routes of earlier versions that links may still name; each opens its new home. */
export type MarketplaceTabLink = MarketplaceTab | 'cards' | 'updates' | 'builtin'

/** What Installed can show: everything, or one kind of its filter row, in the order they stand. */
export const MARKETPLACE_INSTALLED_TABS = [
  'all',
  'mcp',
  'skills',
  'workflows',
  'templates',
  'plugins',
  'themes',
  'builtin',
] as const

/** Everything that is installed, or one kind of it. */
export type MarketplaceInstalledTab = (typeof MARKETPLACE_INSTALLED_TABS)[number]

/** Installed tabs of earlier versions that links may still name. */
export type MarketplaceInstalledTabLink =
  MarketplaceInstalledTab | 'overview' | 'commands' | 'avatars' | 'cards'

/** The `item` of the page Kettu's own tools had in earlier versions. */
export const MARKETPLACE_KETTU_TOOLS_ITEM = 'builtin:kettu'

/** Marketplace page state (active tab, Installed subtab, detail item, pinned host, source session). */
export interface MarketplaceRouteView {
  kind: 'marketplace'
  item?: string
  tab?: MarketplaceTab
  /** The kind tab of Installed; set whenever `tab` is `installed`. */
  subtab?: MarketplaceInstalledTab
  hostId?: string | null
  from?: SessionView
}

const MARKETPLACE_TABS: readonly MarketplaceTab[] = [
  'all',
  'plugins',
  'skills',
  'mcp',
  'workflow',
  'templates',
  'themes',
  'installed',
  'published',
]

function isMarketplaceTab(value: unknown): value is MarketplaceTab {
  return (MARKETPLACE_TABS as readonly unknown[]).includes(value)
}

function isInstalledTab(value: unknown): value is MarketplaceInstalledTab {
  return (MARKETPLACE_INSTALLED_TABS as readonly unknown[]).includes(value)
}

/** Reads a stored Installed tab, falling back to everything. */
export function readMarketplaceInstalledTab(value: unknown): MarketplaceInstalledTab {
  if (value === 'cards' || value === 'avatars') return 'themes'
  return isInstalledTab(value) ? value : 'all'
}

/** The tab of Installed a link names now; null for one that no longer exists. */
function installedTabOf(
  link: MarketplaceInstalledTabLink | undefined,
): MarketplaceInstalledTab | null {
  // Avatar packs and reply cards stand under Appearance, and overview is Installed with no filter lit.
  if (link === 'avatars' || link === 'cards') return 'themes'
  if (link === 'overview') return 'all'
  return isInstalledTab(link) ? link : null
}

/**
 * Maps a Marketplace route, old ones included, to the page it opens now: Cards opens Appearance,
 * Updates opens Installed, Built into Kettu opens its tab of Installed, and an Installed tab that
 * no longer exists opens the last tab the user looked at.
 */
export function resolveMarketplaceRoute(
  tab: MarketplaceTabLink | undefined,
  subtab: MarketplaceInstalledTabLink | undefined,
  lastInstalledTab: MarketplaceInstalledTab,
): { tab: MarketplaceTab | undefined; subtab?: MarketplaceInstalledTab } {
  if (tab === 'builtin' || subtab === 'builtin') {
    return { tab: 'installed', subtab: 'builtin' }
  }
  const next: MarketplaceTab | undefined =
    tab === 'updates' ? 'installed' : tab === 'cards' ? 'themes' : tab
  if (next !== 'installed') return { tab: next }
  return { tab: next, subtab: installedTabOf(subtab) ?? lastInstalledTab }
}

/** Builds a normalized Marketplace view snapshot. */
export function makeMarketplaceView(
  item: string | undefined,
  tab: MarketplaceTab | undefined,
  hostId?: string | null,
  subtab?: MarketplaceInstalledTab,
): MarketplaceRouteView {
  return {
    kind: 'marketplace',
    ...(item ? { item } : {}),
    ...(tab && tab !== 'all' ? { tab } : {}),
    ...(tab === 'installed' && subtab ? { subtab } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
  }
}

/** Reads a persisted Marketplace view snapshot, sanitizing legacy routes and dropping ephemeral fields. */
export function readLastMarketplaceView(
  value: unknown,
  fallbackInstalledTab: MarketplaceInstalledTab = 'all',
): MarketplaceRouteView | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (raw.kind !== 'marketplace') return null
  const rawTab =
    typeof raw.tab === 'string' &&
    (isMarketplaceTab(raw.tab) ||
      raw.tab === 'cards' ||
      raw.tab === 'updates' ||
      raw.tab === 'builtin')
      ? (raw.tab as MarketplaceTabLink)
      : undefined
  const rawSubtab =
    typeof raw.subtab === 'string' ? (raw.subtab as MarketplaceInstalledTabLink) : undefined
  const rawItem = typeof raw.item === 'string' && raw.item.trim().length > 0 ? raw.item : undefined
  const oldTools = rawItem === MARKETPLACE_KETTU_TOOLS_ITEM
  const route = resolveMarketplaceRoute(
    oldTools ? 'builtin' : rawTab,
    rawSubtab,
    fallbackInstalledTab,
  )
  const item = oldTools ? undefined : rawItem
  const hostId =
    raw.hostId === null || (typeof raw.hostId === 'string' && raw.hostId.length > 0)
      ? raw.hostId
      : undefined
  return makeMarketplaceView(item, route.tab, hostId, route.subtab)
}

/** Strips ephemeral session refs and transient publish drafts before persisting to storage. */
export function persistableMarketplaceView(
  view: MarketplaceRouteView | null,
): MarketplaceRouteView | null {
  if (!view) return null
  const item = view.item && !view.item.startsWith('draft:') ? view.item : undefined
  return makeMarketplaceView(item, view.tab, view.hostId, view.subtab)
}
