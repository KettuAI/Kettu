// The pages of the sidebar and the order the user gave them. Kettu's own have a fixed name; one a
// plugin adds is named by the plugin and its entry, the same on every computer it is installed on.
// The stored order keeps the name of a page that is not there now, so a plugin that is turned off,
// or removed and installed again, comes back where the user had put it.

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
/** A page a plugin adds: the plugin's id and its entry's. */
export type PluginSidebarPage = `${string}/${string}`
export type SidebarPage = OwnSidebarPage | PluginSidebarPage

export function pluginSidebarPage(pluginId: string, entryId: string): PluginSidebarPage {
  return `${pluginId}/${entryId}`
}

// `PLUGIN_ID` and `PLUGIN_SLOT_ENTRY_ID`, joined: the settings read this before those modules load.
const PLUGIN_PAGE = /^p[0-9a-f]{12}\/[a-z][a-z0-9-]{0,39}$/

export function isPluginSidebarPage(value: unknown): value is PluginSidebarPage {
  return typeof value === 'string' && PLUGIN_PAGE.test(value)
}

export function isOwnSidebarPage(value: unknown): value is OwnSidebarPage {
  return (SIDEBAR_PAGES as readonly unknown[]).includes(value)
}

export function isSidebarPage(value: unknown): value is SidebarPage {
  return isOwnSidebarPage(value) || isPluginSidebarPage(value)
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
