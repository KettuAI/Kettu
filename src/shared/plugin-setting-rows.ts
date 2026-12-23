// Which row of the settings catalog lists each type of a plugin's setting for agents.

import type { PluginSettingType } from './plugin-settings'

/** The row a plugin's setting has, by its type. An address widens what its plugin may reach. */
const PLUGIN_SETTING_ROWS = {
  boolean: 'plugins.switch',
  select: 'plugins.choice',
  secret: 'plugins.secret',
  folder: 'plugins.path',
  file: 'plugins.path',
  url: null,
  string: 'plugins.text',
  text: 'plugins.text',
  number: 'plugins.text',
  multiselect: 'plugins.text',
  model: 'plugins.text',
  agent: 'plugins.text',
  color: 'plugins.text',
  shortcut: 'plugins.text',
  date: 'plugins.text',
} as const satisfies Record<PluginSettingType, `plugins.${string}` | null>

export function pluginSettingRow(
  type: PluginSettingType,
): Exclude<(typeof PLUGIN_SETTING_ROWS)[PluginSettingType], null> | null {
  return PLUGIN_SETTING_ROWS[type]
}
