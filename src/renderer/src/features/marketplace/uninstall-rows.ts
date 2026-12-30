// What goes with a plugin when it is uninstalled, as the uninstall confirmation lists it.

import {
  BubbleChatIcon,
  ChartColumnIcon,
  Database01Icon,
  File02Icon,
  Key01Icon,
  PlugSocketIcon,
  Settings02Icon,
  WorkflowSquare01Icon,
  ZapIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { settingTitle, type InstalledKettuPlugin } from '@shared/plugins'
import { currentLocale } from '@renderer/lib/i18n'
import { filledSettings } from './plugin-model'
import type { RemovedRow } from './uninstall-parts'

/** What goes with a plugin: its secrets, settings, Bot channels, items, the memory it keeps and its files. */
export function usePluginRemovedRows(plugin: InstalledKettuPlugin): RemovedRow[] {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const rows: RemovedRow[] = []
  const { secrets, others } = filledSettings(plugin)
  if (secrets.length > 0) {
    rows.push({
      key: 'secrets',
      icon: Key01Icon,
      title: new Intl.ListFormat(locale, { type: 'conjunction' }).format(
        secrets.map((setting) => settingTitle(setting, locale)),
      ),
      note: t('get.uninstall.secretsNote'),
    })
  }
  if (others.length > 0) {
    rows.push({
      key: 'settings',
      icon: Settings02Icon,
      title: t('market.leave.settings'),
      note: t('market.leave.settingsLine'),
    })
  }
  if ((plugin.contents.botChannels?.length ?? 0) > 0) {
    rows.push({
      key: 'channels',
      icon: BubbleChatIcon,
      title: t('get.uninstall.channels'),
      note: t('get.uninstall.channelsNote'),
    })
  }
  if (plugin.kept.skills.length > 0) {
    rows.push({
      key: 'skills',
      icon: ZapIcon,
      title: t('get.uninstall.skills', { count: plugin.kept.skills.length }),
    })
  }
  if (plugin.kept.servers.length > 0) {
    rows.push({
      key: 'servers',
      icon: PlugSocketIcon,
      title: t('get.uninstall.servers', { count: plugin.kept.servers.length }),
    })
  }
  if (plugin.kept.workflows.length > 0) {
    rows.push({
      key: 'workflows',
      icon: WorkflowSquare01Icon,
      title: t('get.uninstall.workflows', { count: plugin.kept.workflows.length }),
    })
  }
  if (plugin.contents.cards?.length) {
    rows.push({
      key: 'cards',
      icon: ChartColumnIcon,
      title: t('get.uninstall.cards', { count: plugin.contents.cards.length }),
    })
  }
  if ((plugin.activeMemoryLayers?.length ?? 0) > 0) {
    rows.push({
      key: 'memory',
      icon: Database01Icon,
      title: t('get.uninstall.memory'),
      note: t('get.uninstall.memoryNote'),
    })
  }
  // A folder it is developed in stays where it is; Kettu only stops using it.
  if (!(plugin.source.kind === 'local' && plugin.development)) {
    rows.push({
      key: 'files',
      icon: File02Icon,
      title: t('market.leave.files'),
      note: t('market.leave.filesLine'),
    })
  }
  return rows
}
