import {
  collectLocalPendingUpdates,
  resolveOpenUpdatesPlan,
  type OpenUpdatesPlan,
  type OpenUpdatesSidebarReveal,
} from '@shared/open-updates'
import {
  openFleetUpdatesSettings,
  openHostSettingsItem,
} from '@renderer/features/settings/host-sections'
import { isNarrowWindow } from '@renderer/features/shell/narrow'
import { isWeb } from '@renderer/lib/platform'
import { usableAgents, useAgentsStore } from '@renderer/stores/agents'
import { useBrowserExtensionUpdatesStore } from '@renderer/stores/browser-extension-updates'
import { useHostsStore } from '@renderer/stores/hosts'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  askUpdateList,
  hasMountedUpdateListSurface,
  useUpdatesStore,
} from '@renderer/stores/updates'
import { guardSettingsNavigation } from '@renderer/stores/unsaved-guard'
import { useViewStore } from '@renderer/stores/view'

const DRAWER_REVEAL_FALLBACK_MS = 450

let openUpdatesSeq = 0
let cancelPendingReveal: (() => void) | null = null

function buildOpenUpdatesPlan(hasMountedListCard: boolean): OpenUpdatesPlan {
  const view = useViewStore.getState()
  const updates = useUpdatesStore.getState()
  const agents = useAgentsStore.getState()
  const hasRemoteHosts = !isWeb && (useHostsStore.getState().status?.hosts?.length ?? 0) > 0
  const local = collectLocalPendingUpdates({
    status: updates.status,
    statuses: usableAgents(agents.order, agents.byId),
    taskErrors: agents.taskErrors,
    waiting: updates.harnessWaiting,
    queued: updates.harnessQueued,
    installing: updates.harnessInstalling,
    browserExtension: useBrowserExtensionUpdatesStore.getState().status,
  })
  return resolveOpenUpdatesPlan({
    hasMountedListCard,
    narrowWindow: isNarrowWindow(),
    sidebarCollapsed: view.sidebarCollapsed,
    sidebarPeek: view.sidebarPeek,
    sidebarDrawer: view.sidebarDrawer,
    settingsOpen: view.settings.open,
    modalOpen: view.searchOpen || view.shortcutsOpen,
    hasRemoteHosts,
    local,
  })
}

function applySettingsPlan(plan: Extract<OpenUpdatesPlan, { kind: 'open-settings' }>): void {
  const apply = (): void => {
    cancelPendingReveal?.()
    cancelPendingReveal = null
    openUpdatesSeq += 1
    if (plan.closeModals) {
      useViewStore.setState({ searchOpen: false, searchInit: null, shortcutsOpen: false })
    }
    if (plan.section === 'updates') {
      openFleetUpdatesSettings(plan.row ? { focusRow: plan.row } : undefined)
      return
    }
    openHostSettingsItem(plan.hostId, 'harnesses', plan.item)
  }

  const current = useViewStore.getState().settings
  const leavesSettings =
    current.open && (current.section !== plan.section || current.item !== plan.item)
  if (leavesSettings) {
    guardSettingsNavigation(apply)
    return
  }
  apply()
}

function scheduleAfterSidebarReveal(
  reveal: OpenUpdatesSidebarReveal,
  closeSettings: boolean,
  onReady: () => void,
): () => void {
  if (reveal === 'none' && !closeSettings) {
    onReady()
    return () => {}
  }

  let settled = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  let sideEl: HTMLElement | null = null
  let onTransitionEnd: ((event: TransitionEvent) => void) | null = null

  const cleanup = (): void => {
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
    if (sideEl && onTransitionEnd) {
      sideEl.removeEventListener('transitionend', onTransitionEnd)
      sideEl = null
      onTransitionEnd = null
    }
  }

  const finish = (): void => {
    if (settled) return
    settled = true
    cleanup()
    onReady()
  }

  if (typeof requestAnimationFrame !== 'function') {
    finish()
    return () => {}
  }

  if (reveal === 'open-drawer' && !prefersReducedMotion() && typeof document !== 'undefined') {
    const side = document.querySelector<HTMLElement>('[data-kettu-region="sidebar"]')
    if (side) {
      sideEl = side
      onTransitionEnd = (event: TransitionEvent) => {
        if (event.target !== side) return
        if (event.propertyName === 'translate' || event.propertyName === 'transform') {
          finish()
        }
      }
      side.addEventListener('transitionend', onTransitionEnd)
      timerId = setTimeout(finish, DRAWER_REVEAL_FALLBACK_MS)
      return () => {
        settled = true
        cleanup()
      }
    }
  }

  rafId = requestAnimationFrame(() => {
    rafId = null
    finish()
  })

  return () => {
    settled = true
    cleanup()
  }
}

/**
 * Handles `command.open-updates` from main (Dynamic Island "View" action and OS update
 * notifications):
 * - When a sidebar update card with a list Popover is mounted, reveals the sidebar (or narrow
 *   drawer) and closes obscuring Settings/modals before opening its Popover.
 * - Otherwise falls back cleanly to the relevant Settings page so the click never silently no-ops.
 */
export function openUpdatesFromCommand(): void {
  const execute = (): void => {
    cancelPendingReveal?.()
    cancelPendingReveal = null
    const seq = ++openUpdatesSeq

    const plan = buildOpenUpdatesPlan(hasMountedUpdateListSurface())
    if (plan.kind === 'open-settings') {
      applySettingsPlan(plan)
      return
    }

    useViewStore.setState((s) => {
      const next: Partial<typeof s> = {}
      if (plan.closeSettings && s.settings.open) {
        next.settings = { ...s.settings, open: false }
      }
      if (plan.closeModals) {
        if (s.searchOpen) {
          next.searchOpen = false
          next.searchInit = null
        }
        if (s.shortcutsOpen) next.shortcutsOpen = false
      }
      if (plan.sidebarReveal === 'expand-sidebar') {
        if (s.sidebarCollapsed) next.sidebarCollapsed = false
        if (s.sidebarPeek !== null) next.sidebarPeek = null
      } else if (plan.sidebarReveal === 'open-drawer') {
        if (!s.sidebarDrawer) next.sidebarDrawer = true
      }
      return Object.keys(next).length > 0 ? next : s
    })

    cancelPendingReveal = scheduleAfterSidebarReveal(plan.sidebarReveal, plan.closeSettings, () => {
      cancelPendingReveal = null
      if (seq !== openUpdatesSeq) return
      const currentView = useViewStore.getState()
      if (currentView.settings.open) return
      if (plan.sidebarReveal === 'open-drawer' && !currentView.sidebarDrawer) return
      if (plan.sidebarReveal === 'expand-sidebar' && currentView.sidebarCollapsed) return
      if (!askUpdateList()) {
        const fallback = buildOpenUpdatesPlan(false)
        if (fallback.kind === 'open-settings') {
          applySettingsPlan(fallback)
        }
      }
    })
  }

  const initialPlan = buildOpenUpdatesPlan(hasMountedUpdateListSurface())
  if (initialPlan.kind === 'open-settings') {
    applySettingsPlan(initialPlan)
    return
  }
  if (initialPlan.closeSettings) {
    guardSettingsNavigation(execute)
    return
  }
  execute()
}
