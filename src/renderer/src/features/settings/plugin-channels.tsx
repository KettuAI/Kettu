// Settings › Notifications' Also sent to: the channels plugins add, each saying which notices it
// gets and opening its plugin's page, the only place those are chosen.

import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { channelKindsDisabledInSystem, type PluginNoticeKind } from '@shared/plugin-channels'
import { useInstalledPlugins } from '@renderer/features/marketplace/plugin-hooks'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { channelText } from '@renderer/features/marketplace/plugin-model'
import { currentLocale } from '@renderer/lib/i18n'
import { useHostScope } from '@renderer/stores/host-scope'
import type { GroupDef, RowDef } from './model'
import { PluginChannelRow } from './plugin-channel-row'

/** The rows of Also sent to, one per channel of a plugin on the host; none when no plugin adds one. */
export function usePluginChannelRows(): RowDef[] {
  const { t } = useTranslation('settings')
  const { hostId, useMarketplaceStore, useSettingsStore } = useHostScope()
  const notifications = useSettingsStore((s) => s.settings.notifications)
  const plugins = useInstalledPlugins()
  const load = useMarketplaceStore((s) => s.loadPlugins)
  useEffect(() => {
    if (plugins === null) void load()
  }, [plugins, load])
  const formatKinds = useFormatKinds()
  const group: GroupDef = {
    id: 'also-sent',
    label: t('notifications.groups.alsoSent'),
    description: t('notifications.alsoSent.description'),
  }
  return (plugins ?? []).flatMap((plugin) =>
    (plugin.contents.channels ?? []).map((channel): RowDef => {
      const { title } = channelText(channel)
      const picked = plugin.channelKinds?.[channel.id] ?? []
      const kinds = picked.length === 0 ? t('notifications.alsoSent.none') : formatKinds(picked)
      const extraKinds = channelKindsDisabledInSystem(picked, notifications)
      const disabledInSystem = extraKinds.length > 0 ? formatKinds(extraKinds) : null
      return {
        id: `channel-${plugin.id}-${channel.id}`,
        setting: 'notifications.plugin-channels',
        item: { name: title, description: kinds },
        group,
        layout: 'custom',
        open: () => openPluginPage(plugin.id, { hostId }),
        render: () => (
          <PluginChannelRow
            plugin={plugin}
            title={title}
            kinds={kinds}
            disabledInSystem={disabledInSystem}
          />
        ),
      }
    }),
  )
}

/** Formats notice kinds as one localized list, e.g. "Needs approval and Errors". */
function useFormatKinds(): (kinds: readonly PluginNoticeKind[]) => string {
  const { t } = useTranslation('settings')
  const locale = currentLocale()
  return (kinds) =>
    new Intl.ListFormat(locale, { type: 'conjunction' }).format(
      kinds.map((kind) => t(`notifications.${kind}.name`)),
    )
}
