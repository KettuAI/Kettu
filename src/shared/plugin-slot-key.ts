// The name of one entry a plugin puts into the interface: the plugin's id and the entry's, the same
// on every computer the plugin is installed on. What a user chooses for an entry, such as its place
// in a list, is kept by it, also while the plugin is off or gone, so one that comes back is where it
// was.

export type PluginSlotKey = `${string}/${string}`

export function pluginSlotKey(pluginId: string, entryId: string): PluginSlotKey {
  return `${pluginId}/${entryId}`
}

// `PLUGIN_ID` and `PLUGIN_SLOT_ENTRY_ID`, joined: the settings read this before those modules load.
const KEY = /^p[0-9a-f]{12}\/[a-z][a-z0-9-]{0,39}$/

export function isPluginSlotKey(value: unknown): value is PluginSlotKey {
  return typeof value === 'string' && KEY.test(value)
}

export function pluginSlotOf(key: PluginSlotKey): { pluginId: string; entryId: string } {
  const at = key.indexOf('/')
  return { pluginId: key.slice(0, at), entryId: key.slice(at + 1) }
}

/** By entry: whether the user has it shown, where that is not how it comes. */
export type PluginSlotChoices = Record<string, boolean>

/** The choices of a stored list; an entry whose name is not one, or no choice, is dropped. */
export function readPluginSlotChoices(value: unknown): PluginSlotChoices {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, shown]) => isPluginSlotKey(key) && typeof shown === 'boolean',
    ),
  )
}

export function isPluginSlotChoices(value: unknown): value is PluginSlotChoices {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value).every(
      ([key, shown]) => isPluginSlotKey(key) && typeof shown === 'boolean',
    )
  )
}
