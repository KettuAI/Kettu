// Collects reply cards bundled by enabled plugins so ReplyCardStore reflects plugin lifecycle.

import path from 'node:path'
import type { PluginsService } from '../plugins/service'
import type { PluginCardSource } from './store'

export async function pluginCardsOf(
  plugins: Pick<PluginsService, 'load' | 'records' | 'packageDirOf'>,
): Promise<PluginCardSource[]> {
  await plugins.load()
  const records = [...plugins.records()].sort(
    (a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id),
  )
  const out: PluginCardSource[] = []
  for (const record of records) {
    if (!record.enabled || !record.contents.cards?.length) continue
    const root = plugins.packageDirOf(record.id)
    if (!root) continue
    for (const card of record.contents.cards) {
      out.push({
        pluginId: record.id,
        pluginName: record.contents.name,
        pluginTitle: record.contents.title,
        cardId: card.name,
        folder: path.join(root, ...card.path.split('/')),
        installedAt: record.updatedAt,
      })
    }
  }
  return out
}
