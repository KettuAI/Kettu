import { recordAction } from '@renderer/lib/action-log'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { ownSession, ownTab } from '@renderer/lib/window-role'
import { useSessionWindows } from '@renderer/stores/session-windows'
import { useSettingsStore } from '@renderer/stores/settings'
import { pinOwnTabWindow } from '@renderer/stores/tab-windows'

/** 桌面端主窗口置顶切换快捷键（macOS 为 ⇧⌘P，Windows/Linux 为 Ctrl+Shift+P）。 */
export const ALWAYS_ON_TOP_SHORTCUT = 'Mod+Shift+P'

/** 切换桌面端主窗口的置顶状态，并同步持久化到外观设置。 */
export function toggleAlwaysOnTop(): void {
  if (isWeb) return
  if (ownTab()) return pinOwnTabWindow()
  const own = ownSession()
  if (own) {
    pinOwnWindow(own.sessionId)
    return
  }
  const { settings, update } = useSettingsStore.getState()
  const next = !settings.appearance.alwaysOnTop
  recordAction('window.alwaysOnTop', { on: next })
  update({ appearance: { alwaysOnTop: next } }).catch((error: unknown) =>
    console.warn(`无法切换窗口置顶状态: ${errorMessage(error)}`),
  )
}

/** Turns the pin of a session's own window on or off, which it has apart from the main window's. */
export function pinOwnWindow(sessionId: string): void {
  const pinned = useSessionWindows.getState().byId[sessionId]?.pinned === true
  window.kettu.sessionWindows?.pin(sessionId, !pinned)
}
