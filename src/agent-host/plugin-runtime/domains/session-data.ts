// What a plugin may read of sessions beyond `sessions.list` and `sessions.read`.

import type { PluginDomain } from '../call'

export function sessionDataDomain(): PluginDomain {
  return { calls: {} }
}
