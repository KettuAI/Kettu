// Steering any session: what `sessions.control` lets a plugin do.

import type { PluginDomain } from '../call'

export function sessionControlDomain(): PluginDomain {
  return { calls: {} }
}
