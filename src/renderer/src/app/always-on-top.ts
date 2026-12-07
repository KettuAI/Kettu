import { recordAction } from '@renderer/lib/action-log'
import { errorMessage } from '@renderer/lib/host'
import { isWeb } from '@renderer/lib/platform'
import { useSettingsStore } from '@renderer/stores/settings'

/** 桌面端主窗口置顶切换快捷键（macOS 为 ⇧⌘P，Windows/Linux 为 Ctrl+Shift+P）。 */
export const ALWAYS_ON_TOP_SHORTCUT = 'Mod+Shift+P'

/** 切换桌面端主窗口的置顶状态，并同步持久化到外观设置。 */
export function toggleAlwaysOnTop(): void {
  if (isWeb) return
  const { settings, update } = useSettingsStore.getState()
  const next = !settings.appearance.alwaysOnTop
  recordAction('window.alwaysOnTop', { on: next })
  update({ appearance: { alwaysOnTop: next } }).catch((error: unknown) =>
    console.warn(`无法切换窗口置顶状态: ${errorMessage(error)}`),
  )
}
