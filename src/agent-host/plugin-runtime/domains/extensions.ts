// MCP servers, skills and commands a plugin adds while it runs.

import type { PluginDomain } from '../call'

export function extensionsDomain(): PluginDomain {
  return { calls: {} }
}
