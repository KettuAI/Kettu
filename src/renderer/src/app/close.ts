import { isSplit } from '@renderer/features/split/layout'
import { hasVisibleOverlay } from '@renderer/lib/overlay-layers'
import { isMainWindow, ownTab } from '@renderer/lib/window-role'
import { closeBotMemoryDoc, useBotPanelStore } from '@renderer/stores/bot-panel'
import { useSessionsStore } from '@renderer/stores/sessions'
import { closeSettings, closeSplitPane, goBack, useViewStore } from '@renderer/stores/view'
import { leaveSession } from './actions'
import { emitAppEvent } from './events'
import { canShow, historyPlaces } from './history'
import { dialogOpen, popupOpen } from './shortcuts'
import { bottomTerminalUsed, sidePanelUsed } from './used-pane'

/**
 * Mod+W: closes the part the user used last, the bottom terminal's or side panel's selected tab,
 * else leaves the shown session without archiving it. Returns false when nothing is left to close,
 * which the window's own close takes. A dialog keeps the key, so a second press cannot close the
 * window under it.
 */
export function closeCurrent(browserFocused = false): boolean {
  if (hasVisibleOverlay('[role=alertdialog]')) return true
  if (hasVisibleOverlay('[data-host-file-browser]')) {
    emitAppEvent({ kind: 'close-host-file-browser' })
    return true
  }
  if (dialogOpen()) return true
  const { settings, main, layout, history } = useViewStore.getState()
  if (settings.open) {
    closeSettings()
    return true
  }
  if (main.kind === 'bot' && useBotPanelStore.getState().memoryDoc?.botId === main.botId) {
    closeBotMemoryDoc()
    return true
  }
  if (main.kind === 'workflow-editor' && historyPlaces(history, 'back').length > 0) {
    goBack(canShow)
    return true
  }
  // Closing the window of a tab leaves the tab to its panel, and ends nothing.
  if (ownTab()) return false
  if (bottomTerminalUsed(browserFocused)) {
    emitAppEvent({ kind: 'close-bottom-terminal-tab' })
    return true
  }
  if (sidePanelUsed(browserFocused)) {
    emitAppEvent({ kind: 'close-side-tab' })
    return true
  }
  if (popupOpen()) return false
  // The session goes on without its window, which is what closes next.
  if (!isMainWindow()) return false
  if (main.kind !== 'session' && main.kind !== 'new') return false
  if (isSplit(layout)) {
    closeSplitPane(layout.focus, true)
    return true
  }
  if (main.kind !== 'session') return false
  leaveSession(useSessionsStore.getState().byId[main.sessionId])
  return true
}
