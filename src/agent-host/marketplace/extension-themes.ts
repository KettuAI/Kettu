// Theme installation planning for Kettu's built-in Marketplace extension tools.

import type { HostThemeSummary } from '@shared/host-control'
import type { CommunityListing } from '@shared/market-community'
import type { ThemeMarketplaceInstallResult } from '@shared/themes'
import type {
  ExtensionChangeEntry,
  ExtensionChangeOutcome,
  ExtensionInstallPreview,
  ExtensionRestore,
  ExtensionSwitchItem,
} from '@shared/thread'
import { formatThemeInstallError } from './extension-templates'
import { LIST_EXTENSIONS, SEARCH_MARKETPLACE, SWITCH_EXTENSION } from './extension-tool-schemas'

export interface ThemePlanContext {
  deps: {
    getListing(id: string): Promise<CommunityListing>
    listThemes(): Promise<{ chosen: string; themes: HostThemeSummary[] }>
    installMarketplaceTheme(
      listingId: string,
      use: boolean,
    ): Promise<{ result: ThemeMarketplaceInstallResult; chosen: string }>
    directAccess(sessionId: string): boolean
  }
  sessionId: string
  passes: boolean
  extractListingId(raw: string): string | null
  refuse(message: string): Error
}

export interface ThemeInstallPlan {
  ask: Pick<ExtensionChangeEntry, 'action' | 'install' | 'items' | 'bot'>
  what: string
  canDirect: boolean
  apply(asked: boolean): Promise<{
    text: string
    data: Record<string, unknown>
    outcome: ExtensionChangeOutcome
    restore: ExtensionRestore[]
    install?: ExtensionInstallPreview
  }>
}

/** Plans installing a Marketplace color theme (direct with inline Undo when permitted). */
export async function planInstallTheme(
  ctx: ThemePlanContext,
  id: string | undefined,
  source: string | undefined,
  activate: boolean,
): Promise<ThemeInstallPlan> {
  const { deps, sessionId, passes, extractListingId, refuse } = ctx
  if (source !== undefined) {
    throw refuse(
      'Themes can only be installed from the Kettu Marketplace by listing id (use id, not source).',
    )
  }
  const listingId = extractListingId(id!)
  if (!listingId) {
    throw refuse(
      `Not a Kettu Marketplace theme listing id: ${id}. Use ${SEARCH_MARKETPLACE} with kind "theme".`,
    )
  }
  const themeState = await deps.listThemes()
  const existing = themeState.themes.find((t) => t.listingId === listingId)
  if (existing) {
    throw refuse(
      `Nothing was done: theme "${existing.name}" is already installed (id ${existing.id}). ` +
        `Use ${SWITCH_EXTENSION} with { kind: "theme", id: "${existing.id}", use: true } to activate it.`,
    )
  }

  const found = await deps.getListing(listingId)
  if (found.state !== 'listed') {
    throw refuse(
      found.state === 'taken-down'
        ? `Theme listing ${listingId} has been taken down.`
        : `Theme listing ${listingId} was not found on the Kettu Marketplace.`,
    )
  }
  if (found.listing.kind !== 'theme') {
    throw refuse(
      `Listing ${listingId} is a ${found.listing.kind}, not a theme. Match kind to the listing.`,
    )
  }

  const preview: ExtensionInstallPreview = {
    kind: 'theme',
    installedId: null,
    listingId,
    name: found.listing.slug,
    title: found.listing.name,
    publisher: `@${found.listing.handle}`,
    trust:
      found.listing.visibility === 'private'
        ? 'private'
        : found.listing.official
          ? 'official'
          : 'community',
    sourceKind: 'kettu',
    sourceLabel: `@${found.listing.handle}/${found.listing.slug}`,
    risk: 'low',
    activate,
  }
  const canDirect = passes || deps.directAccess(sessionId)

  return {
    ask: { action: 'install', install: preview, items: [] },
    what: `install theme "${found.listing.name}"`,
    canDirect,
    apply: async (asked) => {
      const before = (await deps.listThemes()).chosen
      const installed = await deps.installMarketplaceTheme(listingId, activate)
      if (installed.result.status === 'conflict') {
        throw new Error(
          `Another theme named "${installed.result.installedName}" is already installed.`,
        )
      }
      if (installed.result.status === 'failed') {
        throw new Error(formatThemeInstallError(installed.result.error.code))
      }
      const themeId = installed.result.id
      const settledPreview: ExtensionInstallPreview = {
        ...preview,
        installedId: themeId,
      }
      const text = asked
        ? `Installed theme "${found.listing.name}" (id ${themeId})${activate ? ' and activated it' : ''}.`
        : `Installed theme "${found.listing.name}" (id ${themeId})${activate ? ' and activated it' : ''}; the user can undo this from the thread.`
      return {
        text,
        data: {
          kind: 'theme',
          id: themeId,
          title: found.listing.name,
          active: activate,
        },
        outcome: { kind: 'done' },
        restore: [
          {
            kind: 'uninstall_theme',
            themeId,
            previousThemeId: activate && before !== themeId ? before : null,
          },
        ],
        install: settledPreview,
      }
    },
  }
}

/** Validates and resolves one `{ kind: "theme", id, use: true }` change for `switch_extension`. */
export function resolveThemeSwitch(
  themeState: { chosen: string; themes: HostThemeSummary[] },
  id: string,
  change: Record<string, unknown>,
  alreadyHasThemeSwitch: boolean,
  extractListingId: (raw: string) => string | null,
  refuse: (message: string) => Error,
): {
  op: {
    kind: 'theme_active'
    from: HostThemeSummary | null
    fromId: string
    to: HostThemeSummary
  }
  item: ExtensionSwitchItem
} | null {
  if (change.enabled !== undefined || change.agents !== undefined) {
    throw refuse('Theme switches only accept { kind: "theme", id, use: true }.')
  }
  if (change.use !== true) throw refuse('Theme switches require use: true.')
  if (alreadyHasThemeSwitch) throw refuse('Only one theme switch is allowed per call.')
  const listingId = extractListingId(id)
  const target =
    themeState.themes.find((t) => t.id === id) ??
    (listingId ? themeState.themes.find((t) => t.listingId === listingId) : undefined)
  if (!target) {
    throw refuse(
      `There is no installed theme "${id}". Call ${LIST_EXTENSIONS} for installed themes.`,
    )
  }
  if (themeState.chosen === target.id) return null
  const current = themeState.themes.find((t) => t.id === themeState.chosen) ?? null
  return {
    op: { kind: 'theme_active', from: current, fromId: themeState.chosen, to: target },
    item: {
      kind: 'theme',
      id: target.id,
      title: target.name,
      field: 'theme',
      from: current?.name ?? themeState.chosen,
      to: target.name,
    },
  }
}
