import type { SidebarPage } from './settings'

export interface PartitionedSidebarPages {
  /** Pages displayed directly in the sidebar navigation list, in user order. */
  visible: SidebarPage[]
  /** Pages hidden via `appearance.sidebarHidden`, in user order (for temporary access via "More"). */
  hidden: SidebarPage[]
}

/**
 * Splits `order` into directly visible sidebar pages and hidden pages reachable via the restrained
 * "More" trigger, preserving `order`, avoiding duplicates, and omitting conditionally unavailable
 * pages (such as Remote Desktop when no local or paired host has installed the plugin).
 */
export function partitionSidebarPages(
  order: readonly SidebarPage[],
  hidden: readonly SidebarPage[],
  unavailable: readonly SidebarPage[] = [],
): PartitionedSidebarPages {
  const hiddenSet = new Set(hidden)
  const unavailableSet = new Set(unavailable)
  const seen = new Set<SidebarPage>()
  const visible: SidebarPage[] = []
  const hiddenOrdered: SidebarPage[] = []
  for (const page of order) {
    if (seen.has(page) || unavailableSet.has(page)) continue
    seen.add(page)
    if (hiddenSet.has(page)) hiddenOrdered.push(page)
    else visible.push(page)
  }
  return { visible, hidden: hiddenOrdered }
}

/**
 * Whether the "More" overflow trigger should carry the active indicator because the currently open
 * main view is one of the hidden sidebar pages.
 */
export function isHiddenSidebarPageActive(
  activePage: SidebarPage | null,
  hiddenPages: readonly SidebarPage[],
): boolean {
  return activePage !== null && hiddenPages.includes(activePage)
}

const ACTION_TO_SIDEBAR_PAGE: Readonly<Record<string, SidebarPage>> = {
  openOverview: 'overview',
  openUsage: 'usage',
  openArtifacts: 'artifacts',
  openRoutines: 'routines',
  openMarketplace: 'marketplace',
  openRemoteDesktop: 'remoteDesktop',
}

/** Maps a Command Palette (`Cmd/Ctrl+K`) navigation action to its corresponding `SidebarPage`, if any. */
export function sidebarPageForSearchAction(action: string): SidebarPage | null {
  return ACTION_TO_SIDEBAR_PAGE[action] ?? null
}
