// The settings of the Dynamic Island plugin, which are Kettu's own notification settings.

import { useState } from 'react'
import {
  Alert02Icon,
  ComputerIcon,
  LaptopIcon,
  Notification01Icon,
  RefreshIcon,
  Timer01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { IslandStyle } from '@shared/settings'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'
import { MarketStatus } from './market-ui'
import { Line, LinesShelf } from './plugin-lines'

type Field = 'islandStyle' | 'updates' | 'planLimits'

export function IslandSettings({ installed }: { installed: boolean }) {
  const { t } = useTranslation('marketplace')
  const style = useSettingsStore((s) => s.settings.notifications.islandStyle)
  const updates = useSettingsStore((s) => s.settings.notifications.updates)
  const planLimits = useSettingsStore((s) => s.settings.notifications.planLimits)
  const [saving, setSaving] = useState<Field | null>(null)

  const change = async (field: Field, value: IslandStyle | boolean): Promise<void> => {
    setSaving(field)
    try {
      await window.kettu.settings.update({ notifications: { [field]: value } })
    } catch (error) {
      toast(t('nativePlugins.toast.failed', { error: errorMessage(error) }), undefined, {
        tone: 'warning',
      })
    } finally {
      setSaving(null)
    }
  }
  const alerts = (field: 'updates' | 'planLimits', key: 'updateAlerts' | 'quotaAlerts') => (
    <SettingSwitch
      label={t(`nativePlugins.islandSettings.${key}`)}
      checked={field === 'updates' ? updates : planLimits}
      disabled={!installed || saving === field}
      onChange={(next) => void change(field, next)}
    />
  )
  return (
    <LinesShelf title={t('nativePlugins.sections.settings')}>
      <Line
        icon={LaptopIcon}
        title={t('nativePlugins.islandSettings.cutoutStyle')}
        note={t('nativePlugins.islandSettings.cutoutStyleDesc')}
        end={
          <SegmentedControl
            variant="tray"
            size="sm"
            aria-label={t('nativePlugins.islandSettings.cutoutStyle')}
            value={style}
            onChange={(next: IslandStyle) => void change('islandStyle', next)}
            options={(['auto', 'notch', 'pill'] as const).map((value) => ({
              value,
              label: t(`nativePlugins.islandSettings.cutoutStyleOptions.${value}`),
              disabled: !installed || saving === 'islandStyle',
            }))}
          />
        }
      />
      <Line
        icon={Notification01Icon}
        title={t('nativePlugins.islandSettings.replaceNotifications')}
        note={t('nativePlugins.islandSettings.replaceNotificationsDesc')}
        end={
          <MarketStatus tone={installed ? 'ok' : 'off'}>
            {t('nativePlugins.badge.automatic')}
          </MarketStatus>
        }
      />
      <Line
        icon={ComputerIcon}
        title={t('nativePlugins.islandSettings.remoteHosts')}
        note={t('nativePlugins.islandSettings.remoteHostsDesc')}
        end={
          <MarketStatus tone={installed ? 'ok' : 'off'}>
            {t('nativePlugins.badge.builtin')}
          </MarketStatus>
        }
      />
      <Line
        icon={RefreshIcon}
        title={t('nativePlugins.islandSettings.updateAlerts')}
        note={t('nativePlugins.islandSettings.updateAlertsDesc')}
        end={alerts('updates', 'updateAlerts')}
      />
      <Line
        icon={Alert02Icon}
        title={t('nativePlugins.islandSettings.quotaAlerts')}
        note={t('nativePlugins.islandSettings.quotaAlertsDesc')}
        end={alerts('planLimits', 'quotaAlerts')}
      />
      <Line
        icon={Timer01Icon}
        title={t('nativePlugins.islandSettings.stuckThreshold')}
        note={t('nativePlugins.islandSettings.stuckThresholdDesc')}
        end={t('nativePlugins.islandSettings.stuckMinutes', { minutes: 5 })}
      />
    </LinesShelf>
  )
}
