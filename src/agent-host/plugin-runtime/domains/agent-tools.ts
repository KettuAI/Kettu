// The tools Kettu gives agents, called by a plugin.

import type { PluginDomain } from '../call'

export function agentToolsDomain(): PluginDomain {
  return { calls: {} }
}
