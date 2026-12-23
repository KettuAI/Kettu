// Which tool of a plugin a call in a thread ran. Only a call of Kettu's own service counts, by the
// name the service lists the tool under, so a call of anything else is never taken for a plugin's.

import { KETTU_SERVER, kettuGatewayCallOf, mcpCallOf, parseJsonToolInput } from './mcp-call'
import { isPluginToolName, pluginToolName } from './plugins'
import type { ToolEntry } from './thread'

/** What a plugin gives agents, as the host lists it: the plugin's name, and each tool's. */
export interface PluginToolOwner {
  pluginId: string
  pluginName: string
  name: string
}

export interface PluginToolCallOf {
  pluginId: string
  /** The tool's name in the plugin's manifest. */
  tool: string
  input: Record<string, unknown>
}

function listedCall(
  entry: Pick<ToolEntry, 'title' | 'rawInput'>,
): { listed: string; input: Record<string, unknown> } | null {
  const given = parseJsonToolInput(entry.rawInput)
  const gateway = kettuGatewayCallOf(entry.title, given)
  if (gateway) return { listed: gateway.tool, input: gateway.arguments }
  const call = mcpCallOf(entry.title)
  if (call?.server !== KETTU_SERVER || !call.direct) return null
  return { listed: call.tool, input: given ?? {} }
}

/**
 * The plugin's tool a call ran; null for a call of anything else. A name two plugins would share is
 * the first one's, as it is on the service.
 */
export function pluginToolCallOf(
  entry: Pick<ToolEntry, 'title' | 'rawInput' | 'toolKind'>,
  owners: readonly PluginToolOwner[],
): PluginToolCallOf | null {
  // A command whose text reads as a tool's name is still a command.
  if (entry.toolKind === 'execute') return null
  const call = listedCall(entry)
  if (!call || !isPluginToolName(call.listed)) return null
  const owner = owners.find((item) => pluginToolName(item.pluginName, item.name) === call.listed)
  return owner ? { pluginId: owner.pluginId, tool: owner.name, input: call.input } : null
}
