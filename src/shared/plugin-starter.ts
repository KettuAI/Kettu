// Lightweight plugin-starter prefix helpers shared across host-qualification and tray bundles.

export const PLUGIN_ITEM_PREFIX = 'plugin:'

/** What a session's `startedBy` holds when a plugin started it: not the id of a session. */
export function pluginStarter(pluginId: string): string {
  return `${PLUGIN_ITEM_PREFIX}${pluginId}`
}

/** Whether a session's `startedBy` or artifact author names a plugin rather than a session id. */
export function isPluginStarter(value: string): boolean {
  return value.startsWith(PLUGIN_ITEM_PREFIX)
}
