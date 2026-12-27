// The pages of the sidebar and the order the user gave them. Kettu's own have a fixed name; one a
// plugin adds is named by the plugin and its entry, the same on every computer it is installed on.
// The stored order keeps the name of a page that is not there now, so a plugin that is turned off,
// or removed and installed again, comes back where the user had put it.

import { isPluginSlotKey, type PluginSlotKey } from './plugin-slot-key'

/** The pages with a place of their own in the default order, top to bottom. */
export const SIDEBAR_PAGES = [
  'overview',
  'artifacts',
  'routines',
  'marketplace',
  'usage',
  'remoteDesktop',
] as const
export type OwnSidebarPage = (typeof SIDEBAR_PAGES)[number]
/** A page a plugin adds. */
export type PluginSidebarPage = PluginSlotKey
export type SidebarPage = OwnSidebarPage | PluginSidebarPage

export { isPluginSlotKey as isPluginSidebarPage }

export function isOwnSidebarPage(value: unknown): value is OwnSidebarPage {
  return (SIDEBAR_PAGES as readonly unknown[]).includes(value)
}

export function isSidebarPage(value: unknown): value is SidebarPage {
  return isOwnSidebarPage(value) || isPluginSlotKey(value)
}

/** The pages of a stored list, each once; anything else, such as a later version's, dropped. */
export function readSidebarPages(value: unknown): SidebarPage[] {
  return Array.isArray(value) ? [...new Set<unknown>(value)].filter(isSidebarPage) : []
}

/** A stored order, with each of Kettu's pages it lacks put back after the page it follows by default. */
export function readSidebarOrder(value: unknown): SidebarPage[] {
  const order = readSidebarPages(value)
  SIDEBAR_PAGES.forEach((page, i) => {
    if (order.includes(page)) return
    const before = i === 0 ? -1 : order.indexOf(SIDEBAR_PAGES[i - 1]!)
    order.splice(before + 1, 0, page)
  })
  return order
}

/** Whether a list is an order as it is stored: each of Kettu's pages once, and plugins' between. */
export function isSidebarOrder(value: unknown): value is SidebarPage[] {
  return (
    isSidebarPageList(value) && SIDEBAR_PAGES.every((page) => (value as unknown[]).includes(page))
  )
}

/** Whether a list holds only pages, each at most once. */
export function isSidebarPageList(value: unknown): value is SidebarPage[] {
  return Array.isArray(value) && value.every(isSidebarPage) && new Set(value).size === value.length
}

/** The user's order with the pages it does not name yet at its end, as plugins bring them. */
export function fullSidebarOrder(
  order: readonly SidebarPage[],
  there: readonly SidebarPage[],
): SidebarPage[] {
  return [...order, ...there.filter((page) => !order.includes(page))]
}

/** Whether the order and the hidden pages are as they first come; plugins' come after Kettu's. */
export function isDefaultSidebar(
  order: readonly SidebarPage[],
  hidden: readonly SidebarPage[],
): boolean {
  return hidden.length === 0 && order.every((page, i) => page === SIDEBAR_PAGES[i])
}

export interface SidebarPluginNameInput {
  label: string
  hostNames: readonly string[]
}

export interface SidebarPluginNameResult {
  /** Joined unique host computer names when another sidebar entry shares the same display name. */
  hostLabel?: string
  /** Disambiguated tooltip/title (`${label} (${hostLabel})`) when duplicate. */
  title?: string
}

/**
 * Appends host computer name(s) to sidebar plugin entries whenever multiple sidebar entries share
 * the same display name, keeping source-qualified cross-host plugin entries separate.
 */
export function disambiguateSidebarPluginEntries(
  entries: readonly SidebarPluginNameInput[],
  otherLabels: readonly string[] = [],
): SidebarPluginNameResult[] {
  const counts = new Map<string, number>()
  const norm = (text: string) => text.trim().toLowerCase()
  for (const label of otherLabels) {
    const key = norm(label)
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  for (const entry of entries) {
    const key = norm(entry.label)
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return entries.map((entry) => {
    const key = norm(entry.label)
    if (!key || (counts.get(key) ?? 0) < 2) return {}
    const uniqueHosts: string[] = []
    const seen = new Set<string>()
    for (const raw of entry.hostNames) {
      const name = raw.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      uniqueHosts.push(name)
    }
    if (uniqueHosts.length === 0) return {}
    const hostLabel = uniqueHosts.join(', ')
    return { hostLabel, title: `${entry.label} (${hostLabel})` }
  })
}
