// Which of the kept MCP servers run on this computer because their plugin says so.

import type { MarketServer } from '@shared/marketplace'
import { pluginItem } from '@shared/plugins'
import { loopback } from './mcp'
import type { PluginRecord } from './store'

/**
 * Whether a kept server is a plugin's own at an address on this computer. The address has to be
 * the one the plugin's package or script declares, so a changed setting opens no other.
 */
export function declaresLocalServer(
  server: Pick<MarketServer, 'id' | 'source' | 'spec'>,
  plugins: Readonly<Record<string, PluginRecord>>,
): boolean {
  const item = server.source === 'plugin' ? pluginItem(server.id) : null
  if (!item || server.spec.type !== 'http' || !Object.hasOwn(plugins, item.pluginId)) return false
  const { url } = server.spec
  if (!loopback(URL.parse(url)?.hostname ?? '')) return false
  const { contents, added } = plugins[item.pluginId]!
  const named = ({ name }: { name: string }): boolean => name === item.name
  const packaged = contents.servers.find(named)
  if (packaged) return packaged.type !== 'stdio' && packaged.runs === url
  return added?.servers.find(named)?.entry.url === url
}
