import type { IconSvgElement } from '@hugeicons/react'
import {
  SIDEBAR_PAGES,
  type OwnSidebarPage,
  type SettingsPatch,
  type SidebarPage,
  type SidebarStyle,
} from '@shared/settings'
import { fullSidebarOrder, isDefaultSidebar } from '@shared/sidebar-pages'
import { arrange, type ThemeComponentLayout } from '@shared/theme-components/layout'
import { toast } from '@renderer/components/ui/toast'
import { OWN_SLOTS } from '@renderer/features/slots/own-slots'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'
import { openSettingsRow } from '@renderer/stores/view'

/** The icon of one of Kettu's pages, the same wherever the page is named. */
export function pageIcon(page: OwnSidebarPage): IconSvgElement {
  return OWN_SLOTS['sidebar.page'].find(({ key }) => key === page)!.icon
}

/** The page's row in Settings › Layout, as its catalog entry names it. */
export function pageRow(page: SidebarPage): string {
  return `sidebar-${page}`
}

/** The pages as the theme first arranges them: an order or a choice the user made wins. */
export function arrangePages(
  stored: readonly SidebarPage[],
  hidden: SidebarPage[],
  there: readonly SidebarPage[],
  layout: ThemeComponentLayout | undefined,
): { order: SidebarPage[]; hidden: SidebarPage[] } {
  const order = fullSidebarOrder(stored, there)
  if (!layout) return { order, hidden }
  return {
    order: isDefaultSidebar(stored, [])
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
