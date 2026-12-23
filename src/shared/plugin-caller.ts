// Who a plugin is when its script calls Kettu's own tools: a caller of its own, beside sessions
// and external MCP connections. Only the agent host makes these ids, a new one each time a script
// is loaded, so cleaning up after one load never reaches what the next one opened.

import { isPluginStarter, pluginStarter } from './plugins'

const PLUGIN_CALLER = /^plugin-caller:\d+:(.+)$/

export function pluginCallerId(pluginId: string, load: number): string {
  return `plugin-caller:${load}:${pluginId}`
}

/** The plugin a tool's caller is; null for a session or an external connection. */
export function pluginOfCaller(callerId: string): string | null {
  return PLUGIN_CALLER.exec(callerId)?.[1] ?? null
}

/** Who what a caller makes is kept as: a plugin across its loads, any other caller as it is. */
export function authorOfCaller(callerId: string): string {
  const pluginId = pluginOfCaller(callerId)
  return pluginId === null ? callerId : pluginStarter(pluginId)
}

/** The plugin that started a session or wrote an artifact, by who that is kept as. */
export function pluginOfStarter(starter: string): string | null {
  return isPluginStarter(starter) ? starter.slice(pluginStarter('').length) : null
}
