// Git and pull requests, through the calls of the Git panel.

import type { PluginDomain } from '../call'

export function gitDomain(): PluginDomain {
  return { calls: {} }
}
