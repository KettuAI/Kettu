/**
 * The methods that managed Claude Code's and Codex's plugins, which Kettu no longer does. A host
 * answers them with an error that says so.
 */
export const REMOVED_PLUGIN_METHODS = [
  'market.plugins',
  'market.pluginDetails',
  'market.pluginLogo',
  'market.installPlugin',
  'market.uninstallPlugin',
  'market.setPluginEnabled',
  'market.addMarketplace',
  'market.removeMarketplace',
  'market.installCommunityPlugin',
] as const
