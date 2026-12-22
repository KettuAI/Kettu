import {
  ComputerIcon,
  KanbanIcon,
  PieChartIcon,
  StackStarIcon,
  Store01Icon,
  TimeScheduleIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import {
  SIDEBAR_PAGES,
  type SettingsPatch,
  type SidebarPage,
  type SidebarStyle,
} from '@shared/settings'
import { arrange, type ThemeComponentLayout } from '@shared/theme-components/layout'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  openArtifacts,
  openMarketplace,
  openOverview,
  openRemoteDesktopHub,
  openRoutines,
  openSettingsRow,
  openUsage,
} from '@renderer/stores/view'

/** Each page's icon, the same wherever the page is named. */
export const PAGE_ICON: Record<SidebarPage, IconSvgElement> = {
  overview: KanbanIcon,
  artifacts: StackStarIcon,
  routines: TimeScheduleIcon,
  marketplace: Store01Icon,
  usage: PieChartIcon,
  remoteDesktop: ComputerIcon,
}

export const OPEN_PAGE: Record<SidebarPage, () => void> = {
  overview: openOverview,
  artifacts: openArtifacts,
  routines: openRoutines,
  marketplace: openMarketplace,
  usage: openUsage,
  remoteDesktop: () => openRemoteDesktopHub(),
}

/** The page's row in Settings › Appearance, as its catalog entry names it. */
export function pageRow(page: SidebarPage): string {
  return `sidebar-${page}`
}

/** Whether the order and hidden pages are as they first come. */
export function isDefaultPages(order: readonly SidebarPage[], hidden: readonly SidebarPage[]) {
  return hidden.length === 0 && order.every((page, i) => page === SIDEBAR_PAGES[i])
}

/** The pages as the theme first arranges them: an order or a choice the user made wins. */
export function arrangePages(
  order: SidebarPage[],
  hidden: SidebarPage[],
  layout: ThemeComponentLayout | undefined,
): { order: SidebarPage[]; hidden: SidebarPage[] } {
  if (!layout) return { order, hidden }
  return {
    order: isDefaultPages(order, [])
      ? [...arrange(order, (page) => page, { order: layout.order })]
      : order,
    hidden:
      hidden.length === 0 && layout.hide
        ? order.filter((page) => layout.hide!.includes(page))
        : hidden,
  }
}

function update(patch: SettingsPatch): void {
  useSettingsStore
    .getState()
    .update(patch)
    .catch((e: unknown) => toast(errorMessage(e)))
}

export function hidePage(page: SidebarPage): void {
  const { sidebarHidden } = useSettingsStore.getState().settings.appearance
  if (!sidebarHidden.includes(page))
    update({ appearance: { sidebarHidden: [...sidebarHidden, page] } })
}

export function togglePageVisibility(page: SidebarPage): void {
  const { sidebarHidden } = useSettingsStore.getState().settings.appearance
  const next = sidebarHidden.includes(page)
    ? sidebarHidden.filter((item) => item !== page)
    : [...sidebarHidden, page]
  update({ appearance: { sidebarHidden: next } })
}

export function setSidebarOrder(order: SidebarPage[]): void {
  update({ appearance: { sidebarOrder: order } })
}

export function setSidebarStyle(style: SidebarStyle): void {
  update({ appearance: { sidebarStyle: style } })
}

/** Opens the sidebar's group in Settings › Layout at a page's row, or at the first page's. */
export function customizeSidebar(page?: SidebarPage): void {
  const first = useSettingsStore.getState().settings.appearance.sidebarOrder[0]
  openSettingsRow('layout', null, pageRow(page ?? first ?? SIDEBAR_PAGES[0]))
}
