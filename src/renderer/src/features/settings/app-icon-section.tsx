import { useCallback, useEffect, useState } from 'react'
import { Toggle } from '@base-ui/react/toggle'
import { ToggleGroup } from '@base-ui/react/toggle-group'
import { Alert02Icon, RefreshIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AppIconBundleStatus, AppIconDockStatus } from '@shared/ipc'
import {
  CLASSIC_APP_ICONS,
  CURLED_APP_ICONS,
  normalizeAppIcon,
  ORIGAMI_APP_ICONS,
  type AppIcon,
} from '@shared/settings'
import { readThemeMix } from '@shared/theme-mix'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { useRefresh } from '@renderer/components/refresh'
import { appIconUrl, syncsBundleIcon } from '@renderer/lib/app-icons'
import { isWeb } from '@renderer/lib/platform'
import { useHostScope } from '@renderer/stores/host-scope'
import { ControlError, SetButton, SettingSwitch } from './controls'
import { systemHas } from './model'
import { RowGroup, RowLine, RowShell, RowText } from './rows'
import { useApply } from './use-apply'

const ICON_GROUPS: readonly { key: 'classic' | 'origami' | 'curled'; icons: readonly AppIcon[] }[] =
  [
    { key: 'classic', icons: CLASSIC_APP_ICONS },
    { key: 'origami', icons: ORIGAMI_APP_ICONS },
    { key: 'curled', icons: CURLED_APP_ICONS },
  ]

/** Selectable app icon tiles, by set, for Settings > Appearance; hidden on web. */
export function AppIconTiles() {
  const { t } = useTranslation('settings')
  const { hostId, useSettingsStore } = useHostScope()
  const appearance = useSettingsStore((s) => s.settings.appearance)
  const [apply, applyError] = useApply()
  const [dockStatus, setDockStatus] = useState<AppIconDockStatus>('unknown')
  const [bundleStatus, setBundleStatus] = useState<AppIconBundleStatus>('idle')
  const refresh = useRefresh()
  const canCheckMacDock = systemHas('appearance.mac-sync-app-bundle-icon') && !isWeb && !hostId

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

  const chosen: AppIcon = normalizeAppIcon(appearance.appIcon) ?? 'kettu'
  const macSyncAppBundleIcon = appearance.macSyncAppBundleIcon === true
  const themeAppIconOptIn =
    appearance.colorTheme !== BUILTIN_THEME_ID && readThemeMix(appearance).appIcon

  useEffect(() => {
    if (!canCheckMacDock) return
    let active = true
    const run = async () => {
      try {
        const next = await window.kettu.app.bundleIconStatus()
        if (active) setBundleStatus(next)
      } catch {
        if (active) setBundleStatus('idle')
      }
    }
    void run()
    return () => {
      active = false
    }
  }, [canCheckMacDock, chosen, macSyncAppBundleIcon, appearance.colorTheme, themeAppIconOptIn])

  if (isWeb) return null
  const showBundleError =
    canCheckMacDock && (bundleStatus === 'unwritable' || bundleStatus === 'failed')
  const showLegacyPinNotice =
    canCheckMacDock &&
    dockStatus === 'legacy-pin' &&
    (chosen !== 'kettu' || themeAppIconOptIn) &&
    !(macSyncAppBundleIcon && bundleStatus === 'applied')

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
            <div className="k-app-icons" data-group={key}>
              {icons.map((id) => {
                const selected = id === chosen
                const fullLabel = t(`appearance.appIcon.options.${id}`)
                const groupPrefix = `${t(`appearance.appIcon.groups.${key}`)} `
                const tileLabel =
                  key === 'origami' && fullLabel.startsWith(groupPrefix)
                    ? fullLabel.slice(groupPrefix.length)
                    : fullLabel
                return (
                  <Toggle
                    key={id}
                    value={id}
                    data-app-icon={id}
                    aria-label={fullLabel}
                    title={fullLabel}
                    className="k-app-icon"
                  >
                    <span className="k-app-icon__preview" aria-hidden>
                      <img src={appIconUrl(id)} alt="" width={40} height={40} draggable={false} />
                    </span>
                    <span className="k-app-icon__name">
                      {selected && (
                        <span className="k-app-icon__check" aria-hidden>
                          <Icon icon={Tick02Icon} size={11} />
                        </span>
                      )}
                      <b>{tileLabel}</b>
                    </span>
                  </Toggle>
                )
              })}
            </div>
          </div>
        ))}
      </ToggleGroup>
      {canCheckMacDock && syncsBundleIcon(chosen) && (
        <RowGroup label={t('appearance.groups.appIcon')}>
          <RowShell id="mac-sync-app-bundle-icon">
            <RowLine
              text={
                <RowText
                  name={t('appearance.appIcon.syncBundleTitle')}
                  description={t('appearance.appIcon.syncBundleDescription')}
                />
              }
            >
              <SettingSwitch
                label={t('appearance.appIcon.syncBundleTitle')}
                checked={macSyncAppBundleIcon}
                onChange={(checked) => apply({ appearance: { macSyncAppBundleIcon: checked } })}
              />
            </RowLine>
          </RowShell>
        </RowGroup>
      )}
      {showBundleError && (
        <div className="k-alert" data-tone="amber" role="status">
          <Icon icon={Alert02Icon} size={18} />
          <span className="k-alert__body">
            <b>
              {t(
                bundleStatus === 'unwritable'
                  ? 'appearance.appIcon.bundleUnwritableTitle'
                  : 'appearance.appIcon.bundleFailedTitle',
              )}
            </b>
            <small>
              {t(
                bundleStatus === 'unwritable'
                  ? 'appearance.appIcon.bundleUnwritableHint'
                  : 'appearance.appIcon.bundleFailedHint',
              )}
            </small>
          </span>
        </div>
      )}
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
