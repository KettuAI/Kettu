// Waking on a schedule and starting with Kettu.

import type { PluginDomain } from '../call'

export function backgroundDomain(): PluginDomain {
  return { calls: {} }
}
