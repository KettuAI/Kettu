// The notice of a recall on an installed plugin's page, with the ways on from it.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { NativePluginRecord } from '@shared/native-plugins'
import type { PluginRecallState } from '@shared/plugin-recalls'
import { describePermission, settingTitle, type InstalledKettuPlugin } from '@shared/plugins'
import { Button } from '@renderer/components/affect/button'
import { currentLocale } from '@renderer/lib/i18n'
import { useBusy } from './hooks'
import { pluginBusy } from './plugin-actions'
import { showPluginActivity } from './plugin-activity-read'
import { RecallNotice } from './plugin-recall'
import {
  mayLeavePrograms,
  usePluginSwitch,
  useRecallAccess,
  useRecallAdvice,
} from './plugin-recall-hooks'
import { PluginUninstallDialog } from './plugin-ui'

export function PluginRecallPanel({
  plugin,
  recall,
  onRemoved,
}: {
  plugin: InstalledKettuPlugin
  recall: PluginRecallState
  onRemoved: () => void
}) {
  const { t } = useTranslation('marketplace')
  const [removing, setRemoving] = useState(false)
  const busy = useBusy(pluginBusy(plugin.id))
  const { setOn, dialog } = usePluginSwitch(plugin)
  const locale = currentLocale()
  const keys = plugin.contents.settings
    .filter((setting) => plugin.secretsSet?.includes(setting.key))
    .map((setting) => settingTitle(setting, locale))
  return (
    <RecallNotice
      recall={recall}
      access={useRecallAccess(plugin.contents)}
      advice={useRecallAdvice(recall, keys)}
      leftover={mayLeavePrograms(plugin.contents)}
    >
      <Button size="md" variant="destructive" onClick={() => setRemoving(true)}>
        {t('get.uninstall.confirm')}
      </Button>
      {plugin.contents.script && (
        <Button size="md" variant="secondary" onClick={showPluginActivity}>
          {t('recall.seeActivity')}
        </Button>
      )}
      {recall.stopped && (
        <Button size="md" variant="ghost" loading={busy} onClick={() => setOn(true)}>
          {t('recall.turnOn')}
        </Button>
      )}
      {dialog}
      <PluginUninstallDialog
        plugin={plugin}
        open={removing}
        onOpenChange={setRemoving}
        onRemoved={onRemoved}
      />
    </RecallNotice>
  )
}

export function NativeRecallPanel({
  plugin,
  recall,
  busy,
  onUninstall,
  onTurnOn,
}: {
  plugin: NativePluginRecord
  recall: PluginRecallState
  busy: boolean
  onUninstall: () => void
  onTurnOn: () => void
}) {
  const { t } = useTranslation('marketplace')
  const locale = currentLocale()
  const { permissions, manifest } = plugin
  const text = permissions.locales?.[locale] ?? permissions.locales?.en
  const names = (manifest.permissions ?? []).flatMap((permission) => {
    const info = describePermission(permission)
    return info ? [t(info.nameKey as 'plugin.permission.tools.name', info.params)] : []
  })
  return (
    <RecallNotice
      recall={recall}
      access={[text?.description ?? permissions.summary, ...names].join(' · ')}
      advice={useRecallAdvice(recall)}
      leftover
    >
      <Button size="md" variant="destructive" disabled={busy} onClick={onUninstall}>
        {t('get.uninstall.confirm')}
      </Button>
      {recall.stopped && (
        <Button size="md" variant="ghost" disabled={busy} onClick={onTurnOn}>
          {t('recall.turnOn')}
        </Button>
      )}
    </RecallNotice>
  )
}
