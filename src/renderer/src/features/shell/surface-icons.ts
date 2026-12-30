// Leaf icon map and focus helpers shared by the header bar, side panel, and blank-tab launcher
// without pulling surface-row hooks or stores into the startup bundle.

import type { IconSvgElement } from '@hugeicons/react'
import {
  BrowserIcon,
  Chatting01Icon,
  ComputerIcon,
  ComputerPhoneSyncIcon,
  ComputerTerminal01Icon,
  DashboardSquare02Icon,
  GitBranchIcon,
  StackStarIcon,
} from '@hugeicons/core-free-icons'
import { FILES_ICON } from '@renderer/features/files/files-icon'
import { REQUESTS_ICON } from '@renderer/features/requests/icon'
import { SWARM_ICON } from '@renderer/features/swarm/swarm-icon'
import type { SingleTab } from '@renderer/stores/view-side-tabs'

export type SurfaceRowId =
  | 'terminal'
  | 'browser'
  | 'side'
  | 'devices'
  | 'files'
  | 'git'
  | 'board'
  | 'swarm'
  | 'artifacts'
  | 'requests'
  | 'computer'

/** The icon of each kind, on its tab, in the list and on the bar. */
export const SURFACE_ICON: Record<SurfaceRowId | SingleTab, IconSvgElement> = {
  terminal: ComputerTerminal01Icon,
  browser: BrowserIcon,
  side: Chatting01Icon,
  devices: ComputerPhoneSyncIcon,
  files: FILES_ICON,
  git: GitBranchIcon,
  board: DashboardSquare02Icon,
  swarm: SWARM_ICON,
  artifacts: StackStarIcon,
  requests: REQUESTS_ICON,
  computer: ComputerIcon,
}

/** The list's rows that can be picked. */
export const MENU_ITEM = '[role="menuitem"]:not([aria-disabled="true"])'

/** Puts the keyboard's focus on the list's first row that can be picked. */
export function focusSurfaceList(panel: string): boolean {
  const list = document.querySelector<HTMLElement>(`[data-surface-list="${CSS.escape(panel)}"]`)
  const row = list?.querySelector<HTMLElement>(MENU_ITEM)
  row?.focus()
  return !!row
}

// The bar opens the panel before the list is drawn, so its request waits here for a moment.
let pendingFocus: { panel: string; at: number } | null = null
const PENDING_MS = 1000

/** Asks the list of this panel to take the keyboard's focus as soon as it shows. */
export function requestSurfaceListFocus(panel: string): void {
  if (!focusSurfaceList(panel)) pendingFocus = { panel, at: Date.now() }
}

/** Takes a waiting request to focus this panel's list, if it is still fresh. */
export function takePendingSurfaceListFocus(panel: string): void {
  if (pendingFocus?.panel !== panel || Date.now() - pendingFocus.at > PENDING_MS) return
  pendingFocus = null
  focusSurfaceList(panel)
}
