// Collects reply cards bundled by enabled, non-recalled plugins so ReplyCardStore reflects plugin lifecycle.

import path from 'node:path'
import { isActiveRecall } from '@shared/plugin-recalls'
import type { PluginsService } from '../plugins/service'
import type { PluginCardSource } from './store'

export async function pluginCardsOf(
  plugins: Pick<PluginsService, 'list' | 'packageDirOf'>,
): Promise<PluginCardSource[]> {
  const records = [...(await plugins.list())].sort(
    (a, b) => a.installedAt - b.installedAt || a.id.localeCompare(b.id),
  )
  const out: PluginCardSource[] = []
  for (const record of records) {
    if (
      !record.enabled ||
      record.recall?.stopped ||
      isActiveRecall(record.recall) ||
      !record.contents.cards?.length
    ) {
      continue
    }
    const root = plugins.packageDirOf(record.id)
    if (!root) continue
    for (const card of record.contents.cards) {
      out.push({
        pluginId: record.id,
        pluginTitle: record.contents.title,
        cardId: card.name,
        folder: path.join(root, ...card.path.split('/')),
        installedAt: record.updatedAt,
      })
    }
  }
  return out
}
