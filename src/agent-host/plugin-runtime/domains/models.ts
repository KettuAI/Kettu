// Asking models, and the providers and agents a plugin adds.

import type { PluginDomain } from '../call'

export function modelsDomain(): PluginDomain {
  return { calls: {} }
}
