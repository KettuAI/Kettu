// One-time protected notice shown elsewhere in the app when the chosen theme fails to load.
// Wrapped in ProtectedSurface so recovery actions stay readable regardless of broken theme CSS.

import { useEffect, useState } from 'react'
import { Alert02Icon, Cancel01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { BUILTIN_THEME_ID } from '@shared/themes'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { Alert, AlertDescription, AlertTitle } from '@renderer/components/ui/alert'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { useReason } from '@renderer/features/settings/theme-reason'
import { useSettingsStore } from '@renderer/stores/settings'
import { useThemesStore } from '@renderer/stores/themes'
import { openMarketplace, useViewStore } from '@renderer/stores/view'
import { useMarketDrawerStore } from './market-rail-context'

export function ThemeFailureNotice() {
  const { t } = useTranslation(['marketplace', 'settings', 'common'])
  const reason = useReason()
  const failed = useThemesStore((s) => s.state.failed)
  const main = useViewStore((s) => s.main)
  const settingsOpen = useViewStore((s) => s.settings.open)
  // The drawer opens over the page and its notices; the notice is back once it closes.
  const drawerOpen = useMarketDrawerStore((s) => s.open)
  const [dismissedKeys, setDismissedKeys] = useState<string[]>([])

  const failureKey = failed ? `${failed.id}:${failed.failure.code}` : null
  const onInstalledThemes =
    !settingsOpen &&
    main.kind === 'marketplace' &&
    main.tab === 'installed' &&
    main.subtab === 'themes' &&
    !main.item

  useEffect(() => {
    return useViewStore.subscribe((state) => {
      const current = useThemesStore.getState().state.failed
      if (!current) return
      const key = `${current.id}:${current.failure.code}`
      const viewingThemes =
        !state.settings.open &&
        state.main.kind === 'marketplace' &&
        state.main.tab === 'installed' &&
        state.main.subtab === 'themes' &&
        !state.main.item
      if (viewingThemes) {
        setDismissedKeys((prev) => (prev.includes(key) ? prev : [...prev, key]))
      }
    })
  }, [])

  if (!failed || !failureKey || onInstalledThemes || dismissedKeys.includes(failureKey)) return null
  if (drawerOpen) return null

  const dismiss = () =>
    setDismissedKeys((prev) => (prev.includes(failureKey) ? prev : [...prev, failureKey]))

  return (
    <div className="mx-theme-float-notice">
      <ProtectedSurface surface="theme-recovery" scope="settings" elevated>
        <Alert variant="warning">
          <Icon icon={Alert02Icon} size={16} />
          <AlertTitle className="flex items-start justify-between gap-2">
            <span>{t('settings:appearance.theme.loadFailed', { id: failed.id })}</span>
            <button
              type="button"
              aria-label={t('common:actions.close')}
              onClick={dismiss}
              className="inline-flex size-6 -mt-0.5 -mr-1 shrink-0 cursor-pointer items-center justify-center rounded-md text-secondary hover:bg-hover hover:text-primary"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </button>
          </AlertTitle>
          <AlertDescription>
            <p>
              {t('settings:appearance.theme.loadFailedDescription', {
                reason: reason(
                  failed.failure.code === 'invalid' ? failed.failure.error : failed.failure,
                ),
              })}
            </p>
            <div className="mx-theme-alert__acts">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  dismiss()
                  openMarketplace({ tab: 'installed', subtab: 'themes', hostId: null })
                }}
              >
                {t('marketplace:themes.openThemes')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  dismiss()
                  void useSettingsStore
                    .getState()
                    .update({ appearance: { colorTheme: BUILTIN_THEME_ID } })
                }}
              >
                {t('settings:appearance.theme.useBuiltIn')}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      </ProtectedSurface>
    </div>
  )
}
