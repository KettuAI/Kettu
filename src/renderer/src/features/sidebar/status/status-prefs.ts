import { readSidebarGrouping, type SidebarGrouping } from '@shared/sidebar-grouping'
import { toast } from '@renderer/components/ui/toast'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'
import { useViewStore } from '@renderer/stores/view'

/** How the sidebar lists its sessions now, as Settings › Appearance holds it. */
export function sidebarGrouping(): SidebarGrouping {
  return readSidebarGrouping(useSettingsStore.getState().settings.appearance.sidebarGrouping)
}

export function isStatusGrouping(): boolean {
  return sidebarGrouping() === 'status'
}

/** Whether the sidebar lists its sessions by status. */
export function useStatusGrouping(): boolean {
  return useSettingsStore((s) => s.settings.appearance.sidebarGrouping === 'status')
}

export function useSidebarGrouping(): SidebarGrouping {
  return useSettingsStore((s) => readSidebarGrouping(s.settings.appearance.sidebarGrouping))
}

/** Lists the sidebar's sessions by project or by status; either way nothing of the other is lost. */
export function setSidebarGrouping(grouping: SidebarGrouping): void {
  if (sidebarGrouping() === grouping) return
  void useSettingsStore
    .getState()
    .update({ appearance: { sidebarGrouping: grouping } })
    .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
}

export function setSettledShelfOpen(open: boolean): void {
  if (useViewStore.getState().settledShelfOpen === open) return
  useViewStore.setState({ settledShelfOpen: open })
}
