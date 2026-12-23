// What a plugin may do with Kettu's settings. A plugin with the permission to change them asks
// nobody, so each row of the catalog that keeps the user safe says so itself, in `plugins`.

import { isRankedHarness, permissionModeRank, type ModeRank } from './permission-modes'
import type { ToolClosedReason } from './plugin-tools'
import type { CatalogContext, CatalogEntry, SettingScalar } from './settings-catalog'

/**
 * - `closed`: only the user changes it. That is whatever decides who reaches this computer, what
 *   Kettu asks the user about, how far an agent or a plugin goes without asking, where Kettu's own
 *   updates come from, and whether a plugin can be stopped.
 * - `open`: the plugin's permission is enough. A row that asks the user when an agent changes it
 *   says so only when the change is one the permission's own words cover.
 * - A limit: some of its values only.
 */
export type PluginAccess = 'open' | 'closed' | PluginLimit

export interface PluginLimit {
  /** The values a plugin may set, as the end of "a plugin may set only …". */
  only: string
  allows(value: SettingScalar, ctx: CatalogContext, item: string | null): boolean
}

/** What a plugin may do with a row; one that asks the user and says nothing here is closed. */
export function pluginAccess(entry: CatalogEntry): PluginAccess {
  return entry.plugins ?? (entry.access === 'ask' || entry.access === 'raise' ? 'closed' : 'open')
}

/** Why no plugin may change a row; null for one it may set to some value at least. */
export function closedSetting(entry: CatalogEntry): ToolClosedReason | null {
  if (pluginAccess(entry) !== 'closed') return null
  return entry.store === 'plugin' ? 'plugins' : 'trust'
}

/** The rank of Auto, the widest mode that still asks before what cannot be taken back. */
const AUTO_RANK = 3

/** How wide a mode is that an agent's sessions would start in; null where Kettu does not know. */
export function startModeRank(
  value: SettingScalar,
  ctx: CatalogContext,
  item: string | null,
): ModeRank | null {
  const harness = ctx.agents.find((agent) => agent.id === item)?.harnessId
  // Without a value the agent starts as its own settings say, which can be Full access.
  if (typeof value !== 'string' || !harness || !isRankedHarness(harness)) return null
  return permissionModeRank(harness, value)
}

/**
 * The modes a plugin may start an agent in: those Kettu knows to be no wider than Auto, since these
 * are the user's own sessions. The tool holds it to how far the user lets the plugin go as well.
 */
export const NO_WIDER_THAN_AUTO: PluginLimit = {
  only: 'a mode no wider than Auto, nor than the user lets the plugin itself go',
  allows: (value, ctx, item) => {
    const rank = startModeRank(value, ctx, item)
    return rank !== null && rank <= AUTO_RANK
  },
}
