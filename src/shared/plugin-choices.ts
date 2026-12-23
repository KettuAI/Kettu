// The host's calls for what the user sets about an installed plugin on its page. Only the user makes
// them: a plugin reads some of these choices and changes none.

import type { PluginNoticeKind } from './plugin-channels'
import type { PluginControls } from './plugin-controls'
import type { InstalledKettuPlugin, PluginSettingValue } from './plugins'
import type { AgentId } from './thread'

export interface PluginChoicesContract {
  // Sets a setting the plugin declares, other than a secret, to a value its declaration takes.
  'plugins.setSetting': {
    params: { pluginId: string; key: string; value: PluginSettingValue }
    result: InstalledKettuPlugin
  }
  // Sets a secret the plugin declares, or with null clears it. The host keeps it in the system's
  // key store and never gives it back: the plugin's `secretsSet` only says it is set.
  'plugins.setSecret': {
    params: { pluginId: string; key: string; value: string | null }
    result: InstalledKettuPlugin
  }
  // Picks which kinds of notice go to one of the plugin's declared channels, in place of what it
  // had; none turns the channel off.
  'plugins.setChannelKinds': {
    params: { pluginId: string; channel: string; kinds: PluginNoticeKind[] }
    result: InstalledKettuPlugin
  }
  // Picks the agents the plugin's tools go to on Kettu's MCP service, in place of what it had.
  'plugins.setToolAgents': {
    params: { pluginId: string; agents: 'all' | AgentId[] }
    result: InstalledKettuPlugin
  }
  // Changes what the user decides about the plugin on its page: the sessions it may start, how
  // freely they may work, and whether its rules approve for the user. Only the user calls this.
  'plugins.setControls': {
    params: { pluginId: string; controls: Partial<PluginControls> }
    result: InstalledKettuPlugin
  }
  // Lets the local network reach what the plugin listens on, or keeps it to this computer.
  'plugins.setListenLan': {
    params: { pluginId: string; open: boolean }
    result: InstalledKettuPlugin
  }
}
