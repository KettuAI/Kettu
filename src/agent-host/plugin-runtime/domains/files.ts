// Files in the projects, and anywhere on the computer with the wider permission.

import type { PluginDomain } from '../call'

export function filesDomain(): PluginDomain {
  return { calls: {} }
}
