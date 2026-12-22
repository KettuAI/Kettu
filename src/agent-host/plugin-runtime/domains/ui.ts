// What a script may ask of Kettu's interface.

import type { PluginDomain } from '../call'

export function uiDomain(): PluginDomain {
  return { calls: {} }
}
