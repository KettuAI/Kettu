import { useEffect } from 'react'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isWeb } from '@renderer/lib/platform'
import { useBackLayersStore } from '@renderer/stores/back-layers'
import { allowsTerminal, useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  closeBotManage,
  closeSettings,
  closeSidePanel,
  openSettings,
  openSettingsItem,
  useViewStore,
} from '@renderer/stores/view'
import { closeViewer, useViewerStore } from '@renderer/stores/viewer'
import {
  createMobileHistoryController,
  resolveMobileLayerStack,
  type MobileLayer,
} from './mobile-history'
import { isPhoneWindow, NARROW_WINDOW, PHONE_WINDOW } from './narrow'
import { resolveActiveSidePanel } from './use-mobile-swipe'

function readMobileLayers(): MobileLayer[] {
  const narrow = window.matchMedia(NARROW_WINDOW).matches
  const phone = isPhoneWindow()
  const view = useViewStore.getState()
  const side = narrow
    ? resolveActiveSidePanel({
        main: view.main,
        layout: view.layout,
        projectPath: view.projectPath,
        projects: useProjectsStore.getState().projects,
        sessions: useSessionsStore.getState().byId,
        tasks: useTasksStore.getState().summaries,
        sidePane: view.sidePane,
        terminalAllowed: (path) => allowsTerminal(hostOfPath(path)),
      })
    : null
  const viewer = useViewerStore.getState()
  const backLayers = useBackLayersStore.getState().layers

  return resolveMobileLayerStack({
    narrow,
    phone,
    botSettingsOpen: view.main.kind === 'bot' && view.main.botId === view.botManage?.botId,
    closeBotSettings: closeBotManage,
    sidePanelOpen: side?.open ?? false,
    closeSidePanel: () => {
      if (side) closeSidePanel(side.panel)
    },
    sidebarDrawer: view.sidebarDrawer,
    closeSidebarDrawer: () => useViewStore.setState({ sidebarDrawer: false }),
    settings: view.settings,
    dismissSettingsItem: () => openSettingsItem(view.settings.section ?? 'agents', null),
    dismissSettingsSection: () => openSettings(),
    closeSettings,
    mediaViewerOpen: viewer.request !== null && !viewer.closing,
    closeMediaViewer: closeViewer,
    backLayers,
  })
}

/**
 * Keeps mobile web UI overlays (modals, Settings drill-down, MediaViewer, sidebar drawer, and
 * narrow side panel) synchronized with `window.history` so system back gestures close the topmost
 * layer step-by-step instead of leaving the app immediately.
 */
export function useMobileHistory(): void {
  useEffect(() => {
    if (!isWeb) return

    const controller = createMobileHistoryController({
      history: window.history,
      events: window,
      getLayers: readMobileLayers,
    })

    const onChange = (): void => controller.notify()
    const narrowMedia = window.matchMedia(NARROW_WINDOW)
    const phoneMedia = window.matchMedia(PHONE_WINDOW)
    narrowMedia.addEventListener('change', onChange)
    phoneMedia.addEventListener('change', onChange)

    const unsubs = [
      useViewStore.subscribe(onChange),
      useProjectsStore.subscribe(onChange),
      useSessionsStore.subscribe(onChange),
      useTasksStore.subscribe(onChange),
      useHostsStore.subscribe(onChange),
      useViewerStore.subscribe(onChange),
      useBackLayersStore.subscribe(onChange),
    ]

    controller.start()

    return () => {
      controller.stop()
      narrowMedia.removeEventListener('change', onChange)
      phoneMedia.removeEventListener('change', onChange)
      for (const unsub of unsubs) unsub()
    }
  }, [])
}
