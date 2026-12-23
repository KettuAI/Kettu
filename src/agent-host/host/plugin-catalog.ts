// The settings of installed plugins as the settings catalog lists them for agents, and what each
// holds now.

import { pluginSettingRow } from '@shared/plugin-setting-rows'
import { settingScalar } from '@shared/plugin-settings'
import { declaredSettings, pluginText, type InstalledKettuPlugin } from '@shared/plugins'
import type { SettingFacts } from '@shared/host-control'
import { toolId, type CatalogPlugin } from '@shared/settings-catalog'

/** The plugins that have settings; what each setting holds goes into `facts`, by its tool id. */
export function pluginCatalog(
  installed: readonly InstalledKettuPlugin[],
  locale: string,
  facts: SettingFacts,
): CatalogPlugin[] {
  return installed.flatMap(({ id, contents, secretsSet = [], values = {} }) => {
    const settings = declaredSettings(contents)
    if (settings.length === 0) return []
    for (const setting of settings) {
      const row = pluginSettingRow(setting.type)
      if (!row) continue
      // A secret only as whether it is set.
      facts[toolId(row, `${id}:${setting.key}`)] =
        setting.type === 'secret'
          ? secretsSet.includes(setting.key)
          : settingScalar(values[setting.key] ?? null)
    }
    return [{ id, title: pluginText(contents.titles, contents.title, locale), settings }]
  })
}
