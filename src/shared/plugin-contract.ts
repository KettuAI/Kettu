// The requests a client makes of the host about Kettu's plugins: packages in the Agent Plugins
// format, installed on the host. See plugins.

import type { PluginActivityEntry } from './plugin-activity'
import type { PluginChoicesContract } from './plugin-choices'
import type { PluginProgramContract } from './plugin-native'
import type { PluginReportInput } from './plugin-recalls'
import type { PluginLinkResult, PluginMentionResult, PluginRefSource } from './plugin-refs'
import { PLUGIN_CLICK_METHODS, type PluginClickContract } from './plugin-slot-content'
import { PLUGIN_VIEW_METHODS, type PluginAsker, type PluginViewContract } from './plugin-views'
import type {
  InstalledKettuPlugin,
  PluginInstallResult,
  PluginLogEntry,
  PluginPlan,
  PluginProjectAddAsk,
  PluginResource,
  PluginSource,
  PluginTemplateSummary,
} from './plugins'

export interface PluginContract
  extends PluginClickContract, PluginProgramContract, PluginViewContract, PluginChoicesContract {
  'plugins.list': { params: void; result: { plugins: InstalledKettuPlugin[] } }
  // Reads a package from its source and says what it holds and would run. Nothing is installed
  // and nothing of it runs; the answer's token names the package for plugins.install.
  'plugins.inspect': { params: { source: PluginSource }; result: PluginPlan }
  // Installs the package an inspection showed, once the user confirmed it: its skills and MCP
  // servers go into settings.marketplace marked with the plugin, its workflows into the library.
  // The user's yes to a plan's recall is its id; to the plugins it needs, their plans' tokens.
  'plugins.install': {
    params: { token: string; acceptRecall?: string; required?: string[] }
    result: PluginInstallResult
  }
  'plugins.discard': { params: { token: string }; result: void }
  // Removes the plugin with every item it brought. An undoable uninstall keeps its folder, data
  // and secrets for a while, so plugins.restore brings it back as it was.
  'plugins.uninstall': {
    params: { pluginId: string; undoable?: boolean; undoInstall?: string }
    result: void
  }
  'plugins.restore': { params: { pluginId: string }; result: InstalledKettuPlugin }
  // A plugin a recall stopped is turned on only with that recall's id as the user's yes to it.
  'plugins.setEnabled': {
    params: { pluginId: string; enabled: boolean; acceptRecall?: string }
    result: InstalledKettuPlugin
  }
  // Copies a development plugin's folder again, in place of the copy installed.
  'plugins.reload': { params: { pluginId: string }; result: InstalledKettuPlugin }
  // Looks for newer versions, of one plugin or all: a newer one is installed and the one before
  // kept, but one that adds a script or asks for more permissions waits as the plugin's `held`.
  'plugins.checkUpdates': {
    params: { pluginId?: string }
    result: { plugins: InstalledKettuPlugin[] }
  }
  // The user's answer to an update that waits: install it, or stay on the version in place.
  'plugins.applyUpdate': {
    params: { pluginId: string; revision?: string }
    result: InstalledKettuPlugin
  }
  // Skips the version that waits: it is not offered again until restoreUpdate, and a newer one
  // is offered as usual.
  'plugins.declineUpdate': { params: { pluginId: string }; result: InstalledKettuPlugin }
  'plugins.restoreUpdate': { params: { pluginId: string }; result: InstalledKettuPlugin }
  // Goes back to the version before the last update.
  'plugins.rollBack': {
    params: { pluginId: string; undoInstall?: string }
    result: InstalledKettuPlugin
  }
  // What the plugins that are on declare for the composer's `@` menu and for links in replies.
  'plugins.refs': { params: void; result: { plugins: PluginRefSource[] } }
  // The items a plugin's mention source offers for what was typed after the `@`. A script that
  // fails, hangs or answers badly gives `ok: false` with why, never an error.
  'plugins.mentionSearch': {
    params: { pluginId: string; source: string; query: string } & PluginAsker
    result: PluginMentionResult
  }
  // The card a plugin gives for a link in a reply, when it names the address.
  'plugins.linkCard': {
    params: { pluginId: string; link: string; url: string } & PluginAsker
    result: PluginLinkResult
  }
  // The commands, roles, themes or templates of the plugins that are on, with each one's file.
  'plugins.resources': {
    params: { kind: 'commands' | 'roles' | 'themes' | 'templates' }
    result: { items: PluginResource[] }
  }
  // Validated artifact templates provided by enabled plugins.
  'plugins.templates': { params: void; result: { templates: PluginTemplateSummary[] } }
  // Recent redacted runtime and lifecycle log entries buffered in memory for one plugin.
  'plugins.logs': {
    params: { pluginId: string }
    result: { logs: PluginLogEntry[]; limit: number }
  }
  // Clears the in-memory runtime log buffer for one plugin.
  'plugins.clearLogs': { params: { pluginId: string }; result: void }
  // What the plugin did on this host, the latest first: kept until the user clears it.
  'plugins.activity': { params: { pluginId: string }; result: { entries: PluginActivityEntry[] } }
  'plugins.clearActivity': { params: { pluginId: string }; result: void }
  // Reports an installed plugin, wherever it came from, to the Kettu Marketplace.
  'plugins.report': { params: { pluginId: string } & PluginReportInput; result: void }
  // Currently pending `projects.add` confirmation cards waiting for the user on this host.
  'plugins.pendingProjectAdds': { params: void; result: { asks: PluginProjectAddAsk[] } }
  // The user's answer to a `plugins.projectAddAsked` card; the first answer settles it everywhere.
  'plugins.answerProjectAdd': { params: { requestId: string; allow: boolean }; result: void }
}

export const PLUGIN_METHODS = [
  'plugins.list',
  'plugins.inspect',
  'plugins.install',
  'plugins.discard',
  'plugins.uninstall',
  'plugins.restore',
  'plugins.setEnabled',
  'plugins.setSetting',
  'plugins.setSecret',
  'plugins.setChannelKinds',
  'plugins.setToolAgents',
  'plugins.setControls',
  'plugins.setListenLan',
  'plugins.reload',
  'plugins.checkUpdates',
  'plugins.applyUpdate',
  'plugins.declineUpdate',
  'plugins.restoreUpdate',
  'plugins.rollBack',
  'plugins.startProgram',
  ...PLUGIN_VIEW_METHODS,
  ...PLUGIN_CLICK_METHODS,
  'plugins.refs',
  'plugins.mentionSearch',
  'plugins.linkCard',
  'plugins.resources',
  'plugins.templates',
  'plugins.logs',
  'plugins.clearLogs',
  'plugins.activity',
  'plugins.clearActivity',
  'plugins.report',
  'plugins.pendingProjectAdds',
  'plugins.answerProjectAdd',
] as const satisfies readonly (keyof PluginContract)[]
