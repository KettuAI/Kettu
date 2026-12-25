// What a thread keeps of what plugins did in it: a message one changed before it was sent, and a
// permission request one approved for the user.

/** A plugin as the thread names it: its id leads to its page, and its title is kept as it was. */
export interface PluginName {
  pluginId: string
  plugin: string
}

/** Plugins changed a message of the user's before it went to the agent, which got the new text. */
export interface PluginRewritten {
  /** The text as the user wrote it. */
  original: string
  /** The plugins that changed it, in order. */
  by: PluginName[]
}

/** What one plugin attached to a message before it was sent. */
export interface PluginAttached {
  pluginId: string
  /** The plugin's title. */
  plugin: string
  /**
   * `failed` says why a mentioned item could not be added (`text` is then empty): the plugin did
   * not answer in time, was unavailable, or answered with what was not content. `detail` is the
   * plugin's own message for it, untrusted text; entries stored before it have none.
   */
  items: { title?: string; text: string; failed?: string; detail?: string }[]
}

/**
 * A plugin approved a permission request by the rules the user turned on for it. `request` is the
 * command, or the tool's title for any other request; `after`: the agent's entry before it, for a
 * replay.
 */
export interface PluginApprovalEntry extends PluginName {
  kind: 'plugin_approval'
  id: string
  request: string
  after: string | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isPluginName = (value: unknown): value is PluginName =>
  isRecord(value) && typeof value.pluginId === 'string' && typeof value.plugin === 'string'

export function isPluginRewritten(value: unknown): value is PluginRewritten {
  return (
    isRecord(value) &&
    typeof value.original === 'string' &&
    Array.isArray(value.by) &&
    value.by.length > 0 &&
    value.by.every(isPluginName)
  )
}

/** Whether a record of that kind has the fields the thread reads. */
export function isPluginApproval(value: Record<string, unknown>): boolean {
  return (
    isPluginName(value) &&
    typeof (value as Record<string, unknown>).request === 'string' &&
    ((value as Record<string, unknown>).after === null ||
      typeof (value as Record<string, unknown>).after === 'string')
  )
}

export function isPluginAttached(value: unknown): value is PluginAttached {
  return (
    isRecord(value) &&
    typeof value.pluginId === 'string' &&
    typeof value.plugin === 'string' &&
    Array.isArray(value.items) &&
    value.items.every(
      (item: unknown) =>
        isRecord(item) &&
        typeof item.text === 'string' &&
        (item.title === undefined || typeof item.title === 'string') &&
        (item.failed === undefined || typeof item.failed === 'string') &&
        (item.detail === undefined || typeof item.detail === 'string'),
    )
  )
}
