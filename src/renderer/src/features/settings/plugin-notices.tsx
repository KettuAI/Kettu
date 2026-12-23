// Settings › Notifications' kinds from plugins: a group for each plugin that declares some.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { useInstalledPlugins } from '@renderer/features/marketplace/plugin-hooks'
import { pluginTitle } from '@renderer/features/marketplace/plugin-model'
import { languageText } from '@renderer/features/plugin-views/plugin-text'
import { currentLocale } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { Pill } from './controls'
import type { RowDef } from './model'
import { PluginNoticeControls } from './plugin-notice-controls'
import { group } from './section-group'
import { useSettings } from './use-settings'

/**
 * A row for each kind of the plugins that are on, by plugin; none while plugins' notifications are
 * off, as the sounds are not listed without sound. The section's channel rows read the plugins.
 */
export function usePluginNoticeRows(): RowDef[] {
  const { t } = useTranslation('settings')
  const plugins = useInstalledPlugins()
  const on = useSettings().notifications.plugins && !isWeb
  const locale = currentLocale()
  return useMemo(() => {
    if (!on) return []
    return (plugins ?? []).flatMap((plugin): RowDef[] => {
      if (!plugin.enabled) return []
      const title = pluginTitle(plugin.contents, locale)
      const own = group(`notices-${plugin.id}`, title, {
        badge: <Pill>{t('notifications.pluginKinds.badge')}</Pill>,
      })
      return (plugin.contents.slots ?? []).flatMap((decl): RowDef[] => {
        if (decl.slot !== 'notice.kind') return []
        const name = languageText(decl.title, locale)
        const entry = { decl, plugin: { pluginId: plugin.id }, offered: false }
        return [
          {
            id: `notice-${plugin.id}-${decl.id}`,
            setting: 'notifications.plugin-kinds',
            item: {
              name,
              ...(decl.description ? { description: languageText(decl.description, locale) } : {}),
              keywords: title,
            },
            group: own,
            render: () => <PluginNoticeControls entry={entry} name={name} />,
          },
        ]
      })
    })
  }, [plugins, on, locale, t])
}
