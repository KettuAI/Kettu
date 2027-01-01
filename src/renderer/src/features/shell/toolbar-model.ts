import { create } from 'zustand'
import {
  Activity01Icon,
  Clock01Icon,
  ComputerTerminal01Icon,
  InboxIcon,
  PencilEdit02Icon,
  PinIcon,
  Search01Icon,
  Settings01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import {
  isKettuToolbarItem,
  type KettuToolbarItem,
  type SettingsFile,
  type SettingsPatch,
  type ToolbarHideableItem,
  type ToolbarItem,
  type ToolbarSide,
} from '@shared/settings'

import { resolveShortcut, type CustomShortcutOverrides } from '@shared/shortcuts'
import { newSession } from '@renderer/app/actions'
import { toggleAlwaysOnTop } from '@renderer/app/always-on-top'
import { HISTORY_SHORTCUTS, showHistory } from '@renderer/app/history'
import { toast } from '@renderer/components/ui/toast'
import type { PartName } from '@renderer/features/shell/parts'
import { focusedPane } from '@renderer/features/split/layout'
import type { ActivityBucket } from '@renderer/features/sidebar/activity-sessions'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { readJson } from '@renderer/lib/storage'
import { SIDEBAR_WIDTH_DEFAULT, clampSidebarWidth } from '@renderer/lib/toolbar-fold'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  hasPanelProject,
  openOverview,
  openSettings,
  openSettingsRow,
  panelOf,
  sessionsShown,
  shownPanel,
  showSearch,
  toggleSidebarActivity,
  toggleTerminal,
  useViewStore,
} from '@renderer/stores/view'

/** Storage key shared with Workbench for persisting the sidebar width. */
export const SIDEBAR_WIDTH_STORAGE_KEY = 'sidebar-width'

/** Whether Always on top belongs in the toolbar: a browser has no window to keep on top. */
export const canCustomizeToolbarPin = !isWeb

/** What `runToolbarItem` needs the code of. */
export const TOOLBAR_ITEM_PART: Partial<Record<KettuToolbarItem, PartName>> = {
  overview: 'overview',
  terminal: 'pane:terminal',
}

/** Each movable toolbar item's Hugeicon glyph, matching its action elsewhere in the app. */
export const TOOLBAR_ITEM_ICON: Record<KettuToolbarItem, IconSvgElement> = {
  pin: PinIcon,
  search: Search01Icon,
  activity: Activity01Icon,
  'new-session': PencilEdit02Icon,
  overview: InboxIcon,
  'all-history': Clock01Icon,
  terminal: ComputerTerminal01Icon,
  settings: Settings01Icon,
}

/** Platform shortcut token shown in tooltips and the More menu, or null when unbound. */
export function toolbarItemShortcut(
  item: ToolbarItem,
  overrides?: CustomShortcutOverrides | null,
): string | null {
  switch (item) {
    case 'pin':
      return resolveShortcut('toggleAlwaysOnTop', overrides)
    case 'search':
      return resolveShortcut('searchSessions', overrides)
    case 'activity':
      return null
    case 'new-session':
      return resolveShortcut('newSession', overrides)
    case 'overview':
      return null
    case 'all-history':
      return HISTORY_SHORTCUTS.all
    case 'terminal':
      return resolveShortcut('toggleTerminal', overrides)
    case 'settings':
      return resolveShortcut('settings', overrides)
    default:
      return null
  }
}

/** Settings row id for scrolling and flashing a toolbar entry in Settings > Appearance. */
export function toolbarRow(item: 'toggle' | ToolbarHideableItem): string {
  return `toolbar-${item}`
}

/** Resolves the panel key toggled by the Terminal toolbar button, matching Ctrl+`. */
export function resolveFocusedTerminalPanel(): string | null {
  const view = useViewStore.getState()
  if (view.settings.open) return null
  if (sessionsShown(view.main)) {
    const panel = panelOf(
      focusedPane(view.layout).view,
      view.projectPath,
      useProjectsStore.getState().projects,
    )
    return hasPanelProject(panel) ? panel : null
  }
  if (view.main.kind === 'bot') return shownPanel(view)
  return null
}

/** Whether the current view has a panel whose terminal can be toggled from the toolbar. */
export function useFocusedTerminalPanel(): string | null {
  const main = useViewStore((s) => s.main)
  const layout = useViewStore((s) => s.layout)
  const projectPath = useViewStore((s) => s.projectPath)
  const sidePane = useViewStore((s) => s.sidePane)
  const botPagePanel = useViewStore((s) => s.botPagePanel)
  const settingsOpen = useViewStore((s) => s.settings.open)
  const projects = useProjectsStore((s) => s.projects)
  if (settingsOpen) return null
  if (sessionsShown(main)) {
    const panel = panelOf(focusedPane(layout).view, projectPath, projects)
    return hasPanelProject(panel) ? panel : null
  }
  if (main.kind === 'bot') {
    return shownPanel({ main, layout, projectPath, sidePane, botPagePanel }, projects)
  }
  return null
}

/** Runs the action for one of Kettu's movable toolbar items. */
export function runToolbarItem(item: KettuToolbarItem): void {
  switch (item) {
    case 'pin':
      toggleAlwaysOnTop()
      return
    case 'search':
      showSearch(true)
      return
    case 'activity':
      toggleSidebarActivity()
      return
    case 'new-session':
      newSession()
      return
    case 'overview':
      openOverview()
      return
    case 'all-history':
      showHistory(true)
      return
    case 'terminal': {
      const panel = resolveFocusedTerminalPanel()
      if (panel) toggleTerminal(panel)
      return
    }
    case 'settings':
      openSettings()
      return
  }
}

/** Whether a button can be in the toolbar: not one the platform lacks, nor of a plugin that is off. */
export function toolbarItemThere(
  item: ToolbarItem,
  plugins: ReadonlyMap<ToolbarItem, unknown>,
): boolean {
  if (!isKettuToolbarItem(item)) return plugins.has(item)
  return canCustomizeToolbarPin || item !== 'pin'
}

/** Visible optional buttons on each side, of those that are there and not hidden. */
export function visibleToolbarItems(
  appearance: Pick<SettingsFile['appearance'], 'toolbarLeft' | 'toolbarRight' | 'toolbarHidden'>,
  plugins: ReadonlyMap<ToolbarItem, unknown>,
): {
  left: ToolbarItem[]
  right: ToolbarItem[]
  showHistory: boolean
} {
  const hidden = new Set<ToolbarHideableItem>(appearance.toolbarHidden)
  const available = (item: ToolbarItem): boolean =>
    toolbarItemThere(item, plugins) && !hidden.has(item)
  return {
    left: appearance.toolbarLeft.filter(available),
    right: appearance.toolbarRight.filter(available),
    showHistory: !hidden.has('history'),
  }
}

export interface ToolbarRuntimeState {
  /** Optional buttons currently folded into the More button, in fold order. */
  folded: readonly ToolbarItem[]
  /**
   * Measured room the corner's row takes in a head that starts after it (with a gap), or null. Such
   * a head is there only with the sidebar hidden, so it is the closed-up row's, sidebar shown or not.
   */
  cornerControlsWidth: number | null
  /** How far the right group and a head's title move left when the sidebar hides (px). */
  cornerTravel: number
  /** Last measured or configured sidebar width, used for the live preview in Settings. */
  sidebarWidth: number
}

export const useToolbarStore = create<ToolbarRuntimeState>()(() => ({
  folded: [],
  cornerControlsWidth: null,
  cornerTravel: 0,
  sidebarWidth: clampSidebarWidth(readJson(SIDEBAR_WIDTH_STORAGE_KEY, 0)) ?? SIDEBAR_WIDTH_DEFAULT,
}))

function updateAppearance(patch: SettingsPatch): void {
  useSettingsStore
    .getState()
    .update(patch)
    .catch((error: unknown) => toast(errorMessage(error)))
}

/** Moves a toolbar button to the other side: end of left group or start of right group. */
export function moveToolbarItem(item: ToolbarItem, targetSide: ToolbarSide): void {
  const { toolbarLeft, toolbarRight } = useSettingsStore.getState().settings.appearance
  const strippedLeft = toolbarLeft.filter((entry) => entry !== item)
  const strippedRight = toolbarRight.filter((entry) => entry !== item)
  const nextLeft = targetSide === 'left' ? [...strippedLeft, item] : strippedLeft
  const nextRight = targetSide === 'right' ? [item, ...strippedRight] : strippedRight
  updateAppearance({ appearance: { toolbarLeft: nextLeft, toolbarRight: nextRight } })
}

/** Hides a toolbar entry from the title bar; it remains toggleable in Settings. */
export function hideToolbarItem(item: ToolbarHideableItem): void {
  const { toolbarHidden } = useSettingsStore.getState().settings.appearance
  if (toolbarHidden.includes(item)) return
  updateAppearance({ appearance: { toolbarHidden: [...toolbarHidden, item] } })
}

/** Background class for the Activity status dot, shared by Activity, More and the More menu. */
export function activityDotToneClass(tone: ActivityBucket): string {
  switch (tone) {
    case 'waiting':
      return 'bg-attention-dot'
    case 'interrupted':
      return 'bg-warning'
    case 'running':
      return 'bg-(--thread-fox)'
    case 'completed':
      return 'bg-(--shell-accent)'
    case 'background':
      return 'bg-(--muted)'
  }
}

/** Opens Settings > Layout scrolled to the Toolbar group (or a specific row inside it). */
export function customizeToolbar(item?: 'toggle' | ToolbarHideableItem): void {
  openSettingsRow('layout', null, toolbarRow(item ?? 'toggle'))
}
