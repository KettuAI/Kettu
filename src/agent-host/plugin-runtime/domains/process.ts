// Programs a plugin runs, which end with it.

import type { PluginDomain } from '../call'

export function processDomain(): PluginDomain {
  return { calls: {} }
}
