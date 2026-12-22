// An HTTP entry on this computer that the plugin answers.

import type { PluginDomain } from '../call'

export function listenDomain(): PluginDomain {
  return { calls: {} }
}
