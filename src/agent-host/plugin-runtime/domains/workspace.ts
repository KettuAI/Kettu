// Read-only lists of what Kettu holds, and its numbers of use.

import type { PluginDomain } from '../call'

export function workspaceDomain(): PluginDomain {
  return { calls: {} }
}
