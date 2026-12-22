// Functions plugins offer each other.

import type { PluginDomain } from '../call'

export function pluginCallsDomain(): PluginDomain {
  return { calls: {} }
}
