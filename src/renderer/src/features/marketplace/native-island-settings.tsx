// The settings of the Dynamic Island plugin, which are Kettu's own notification settings.

import { useEffect, useState } from 'react'
import {
  Alert02Icon,
  ComputerIcon,
  Cursor01Icon,
  Cursor02Icon,
  LaptopIcon,
  Notification01Icon,
  RefreshIcon,
  Timer01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { IslandDisplayInfo } from '@shared/island'
import type { IslandDisplay, IslandStyle } from '@shared/settings'
import { DropdownMenuSeparator } from '@renderer/components/ui/dropdown-menu'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { SettingSwitch } from '@renderer/features/settings/controls'
import { errorMessage } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings'
import { MarketChoice, MarketPick, MarketStatus } from './market-ui'
import { Line, LinesShelf } from './plugin-lines'

type Field = 'islandDisplay' | 'islandStyle' | 'updates' | 'planLimits'

export function IslandSettings({ installed }: { installed: boolean }) {
  const { t } = useTranslation('marketplace')
  const display = useSettingsStore((s) => s.settings.notifications.islandDisplay)
  const style = useSettingsStore((s) => s.settings.notifications.islandStyle)
  const updates = useSettingsStore((s) => s.settings.notifications.updates)
  const planLimits = useSettingsStore((s) => s.settings.notifications.planLimits)
  const [saving, setSaving] = useState<Field | null>(null)
  const [displays, setDisplays] = useState<IslandDisplayInfo[]>([])

  useEffect(() => {
    let alive = true
    const api = window.kettu?.island
    if (typeof api?.displays !== 'function') return
    void api
      .displays()
      .then((list) => {
        if (alive) setDisplays(list)
      })
      .catch(() => undefined)
    const stop =
      typeof api.onDisplaysChanged === 'function'
        ? api.onDisplaysChanged((list) => {
            if (alive) setDisplays(list)
          })
        : () => {}
    return () => {
      alive = false
      stop()
    }
  }, [])

  const change = async (
    field: Field,
    value: IslandDisplay | IslandStyle | boolean,
  ): Promise<void> => {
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

  const displayName = (item: IslandDisplayInfo, externalIndex: number): string =>
    item.name ||
    (item.internal
      ? t('nativePlugins.islandSettings.displayBuiltinFallback')
      : t('nativePlugins.islandSettings.displayExternalFallback', { index: externalIndex }))

  const connectedMatch =
    display.mode === 'fixed' ? displays.find((item) => item.id === display.displayId) : undefined
  const disconnectedPinned = display.mode === 'fixed' && !connectedMatch
  const pinnedFallbackName =
    display.mode === 'fixed'
      ? display.name?.trim() ||
        t('nativePlugins.islandSettings.displayFixedFallback', { id: display.displayId })
      : ''

  let displayButtonLabel = t('nativePlugins.islandSettings.displayFollow')
  if (display.mode === 'cursor') {
    displayButtonLabel = t('nativePlugins.islandSettings.displayCursor')
  } else if (display.mode === 'fixed') {
    if (connectedMatch) {
      const extIdx =
        displays.filter((d) => !d.internal).findIndex((d) => d.id === connectedMatch.id) + 1
      displayButtonLabel = displayName(connectedMatch, Math.max(extIdx, 1))
    } else {
      displayButtonLabel = t('nativePlugins.islandSettings.displayDisconnectedButton', {
        name: pinnedFallbackName,
      })
    }
  }

  let externalOrdinal = 0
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
        icon={ComputerIcon}
        title={t('nativePlugins.islandSettings.display')}
        note={t('nativePlugins.islandSettings.displayDesc')}
        end={
          <MarketPick
            label={displayButtonLabel}
            menuLabel={t('nativePlugins.islandSettings.display')}
          >
            {(close) => (
              <>
                <small className="mkt-menu-head">
                  {t('nativePlugins.islandSettings.displayGroupFollow')}
                </small>
                <MarketChoice
                  icon={Cursor01Icon}
                  label={t('nativePlugins.islandSettings.displayFollow')}
                  line={t('nativePlugins.islandSettings.displayFollowDesc')}
                  badge={t('nativePlugins.islandSettings.displayTagDefault')}
                  on={display.mode === 'follow'}
                  disabled={!installed || saving === 'islandDisplay'}
                  onSelect={() => {
                    close()
                    void change('islandDisplay', { mode: 'follow' })
                  }}
                />
                <MarketChoice
                  icon={Cursor02Icon}
                  label={t('nativePlugins.islandSettings.displayCursor')}
                  line={t('nativePlugins.islandSettings.displayCursorDesc')}
                  on={display.mode === 'cursor'}
                  disabled={!installed || saving === 'islandDisplay'}
                  onSelect={() => {
                    close()
                    void change('islandDisplay', { mode: 'cursor' })
                  }}
                />
                {(displays.length > 0 || disconnectedPinned) && (
                  <>
                    <DropdownMenuSeparator />
                    <small className="mkt-menu-head">
                      {t('nativePlugins.islandSettings.displayGroupFixed')}
                    </small>
                    {displays.map((item) => {
                      const extIndex = item.internal ? 0 : ++externalOrdinal
                      const label = displayName(item, extIndex)
                      const meta = item.primary
                        ? t('nativePlugins.islandSettings.displayPrimaryMeta', {
                            width: item.width,
                            height: item.height,
                          })
                        : t('nativePlugins.islandSettings.displayMeta', {
                            width: item.width,
                            height: item.height,
                          })
                      const badge = item.internal
                        ? t('nativePlugins.islandSettings.displayTagBuiltin')
                        : item.primary
                          ? t('nativePlugins.islandSettings.displayTagPrimary')
                          : undefined
                      return (
                        <MarketChoice
                          key={item.id}
                          icon={item.internal ? LaptopIcon : ComputerIcon}
                          label={label}
                          line={meta}
                          badge={badge}
                          on={display.mode === 'fixed' && display.displayId === item.id}
                          disabled={!installed || saving === 'islandDisplay'}
                          onSelect={() => {
                            close()
                            void change('islandDisplay', {
                              mode: 'fixed',
                              displayId: item.id,
                              name: label,
                            })
                          }}
                        />
                      )
                    })}
                    {disconnectedPinned && display.mode === 'fixed' && (
                      <MarketChoice
                        icon={ComputerIcon}
                        label={pinnedFallbackName}
                        line={t('nativePlugins.islandSettings.displayDisconnectedDesc')}
                        badge={t('nativePlugins.islandSettings.displayTagDisconnected')}
                        on
                        disabled={!installed || saving === 'islandDisplay'}
                        onSelect={() => close()}
                      />
                    )}
                  </>
                )}
              </>
            )}
          </MarketPick>
        }
      />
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
