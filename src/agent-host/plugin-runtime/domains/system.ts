// Notifications, the clipboard, shortcuts and opening links and files.

import type { PluginDomain } from '../call'

export function systemDomain(): PluginDomain {
  return { calls: {} }
}
