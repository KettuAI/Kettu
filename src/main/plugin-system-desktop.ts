// The desktop app's side of what plugins ask of the system, over Electron.

import { clipboard, globalShortcut, Notification, shell } from 'electron'
import type { PluginSystemEvent } from '@shared/plugin-system'
import type { SettingsFile } from '@shared/settings'
import { stopAccelerator } from './computer-overlay'
import { isWaylandSession } from './global-shortcut'
import { notifyPlugin } from './notifications'
import { openLocalFile } from './open-file'
import { PluginSystem } from './plugin-system'

export function desktopPluginSystem(deps: {
  settings(): SettingsFile
  showKettu(): void
  tell(event: PluginSystemEvent): void
}): PluginSystem {
  const { platform } = process
  return new PluginSystem({
    platform,
    supports: {
      notify: () => Notification.isSupported(),
      shortcuts: () => !isWaylandSession(platform),
    },
    notify: (words, done) => notifyPlugin(words, deps.settings(), done),
    openUrl: (url) => shell.openExternal(url),
    openFile: (path, root) => openLocalFile(path, { withinRoot: root }),
    clipboard,
    registry: globalShortcut,
    ownShortcuts: () => {
      const { shortcuts, computerUse } = deps.settings()
      return {
        overrides: shortcuts.overrides,
        toggleWindow: shortcuts.toggleWindow,
        captureArea: shortcuts.captureArea,
        stop: stopAccelerator(computerUse.stopShortcut, platform),
      }
    },
    tell: deps.tell,
    showKettu: deps.showKettu,
  })
}
