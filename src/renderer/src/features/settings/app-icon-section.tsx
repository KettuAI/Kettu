import { useCallback, useEffect, useState } from 'react'
import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import { Alert02Icon, RefreshIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AppIconDockStatus } from '@shared/ipc'
import {
  CLASSIC_APP_ICONS,
  normalizeAppIcon,
  ORIGAMI_APP_ICONS,
  type AppIcon,
} from '@shared/settings'
import { readThemeMix } from '@shared/theme-mix'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { appIconUrl } from '@renderer/lib/app-icons'
import { isMac, isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton } from './controls'
import { useApply } from './use-apply'

const ICON_GROUPS: readonly { key: 'classic' | 'origami'; icons: readonly AppIcon[] }[] = [
  { key: 'classic', icons: CLASSIC_APP_ICONS },
  { key: 'origami', icons: ORIGAMI_APP_ICONS },
]

/** Selectable classic and origami app icon tiles for Settings > Appearance; hidden on web. */
export function AppIconTiles() {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore } = useHostScope()
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const [apply, applyError] = useApply()
  const [dockStatus, setDockStatus] = useState<AppIconDockStatus>('unknown')
  const refresh = useRefresh()
  const canCheckMacDock = isMac && !isWeb && !hostId

  const fetchDockStatus = useCallback(async () => {
    if (!canCheckMacDock) return
    try {
      const next = await window.kettu.app.dockIconStatus()
      setDockStatus(next)
    } catch {
      setDockStatus('unknown')
    }
  }, [canCheckMacDock])

  useEffect(() => {
    if (!canCheckMacDock) return
    let active = true
    const run = async () => {
      try {
        const next = await window.kettu.app.dockIconStatus()
        if (active) setDockStatus(next)
      } catch {
        if (active) setDockStatus('unknown')
      }
    }
    void run()
    const onFocus = () => {
      void run()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      active = false
      window.removeEventListener('focus', onFocus)
    }
  }, [canCheckMacDock])

  if (isWeb) return null
  const chosen: AppIcon = normalizeAppIcon(appearance.appIcon) ?? 'kettu'
  const themeAppIconOptIn =
    appearance.colorTheme !== BUILTIN_THEME_ID && readThemeMix(appearance).appIcon
  const showLegacyPinNotice =
    canCheckMacDock && dockStatus === 'legacy-pin' && (chosen !== 'kettu' || themeAppIconOptIn)

  return (
    <div className="k-app-icons-wrap">
      <ToggleGroup
        aria-label={t('appearance.appIcon.name')}
        value={[chosen]}
        onValueChange={(next) => {
          const picked = normalizeAppIcon(next[0])
          if (picked && picked !== chosen) apply({ appearance: { appIcon: picked } })
        }}
        className="k-app-icons-groups"
      >
        {ICON_GROUPS.map(({ key, icons }) => (
          <div key={key} className="k-app-icons-group">
            <span className="k-app-icons-group__label">
              {t(`appearance.appIcon.groups.${key}`)}
            </span>
            <div className="k-app-icons">
              {icons.map((id) => {
                const selected = id === chosen
                const label = t(`appearance.appIcon.options.${id}`)
                return (
                  <Toggle key={id} value={id} data-app-icon={id} className="k-app-icon">
                    <span className="k-app-icon__preview" aria-hidden>
                      <img src={appIconUrl(id)} alt="" width={56} height={56} draggable={false} />
                    </span>
                    <span className="k-app-icon__name">
                      {selected && (
                        <span className="k-app-icon__check" aria-hidden>
                          <Icon icon={Tick02Icon} size={13} />
                        </span>
                      )}
                      <b>{label}</b>
                    </span>
                  </Toggle>
                )
              })}
            </div>
          </div>
        ))}
      </ToggleGroup>
      {showLegacyPinNotice && (
        <div className="k-alert" data-tone="amber" role="status">
          <Icon icon={Alert02Icon} size={18} />
          <span className="k-alert__body">
            <b>{t('appearance.appIcon.legacyDockPinTitle')}</b>
            <small>{t('appearance.appIcon.legacyDockPinHint')}</small>
          </span>
          <SetButton
            variant="secondary"
            size="sm"
            className="shrink-0"
            loading={refresh.phase === 'turning'}
            icon={<Icon icon={refresh.phase === 'done' ? Tick02Icon : RefreshIcon} size={14} />}
            onClick={() => {
              void refresh.run(fetchDockStatus)
            }}
          >
            {t('appearance.appIcon.recheckDockPin')}
          </SetButton>
        </div>
      )}
      <ControlError error={applyError} />
    </div>
  )
}
