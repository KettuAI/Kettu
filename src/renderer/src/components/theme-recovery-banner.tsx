// Protected recovery banner shown when safe theme mode is active (flag, shortcut, or crash/hang).

import { useTranslation } from 'react-i18next'
import { Button } from '@renderer/components/ui/button'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { useThemesStore } from '@renderer/stores/themes'

export function ThemeRecoveryBanner() {
  const { t } = useTranslation('common')
  const safeMode = useThemesStore((s) => s.state.safeMode)
  if (!safeMode?.active) return null

  const themeLabel = safeMode.themeName ?? safeMode.themeId ?? ''
  const isFailure = safeMode.reason === 'crash' || safeMode.reason === 'hang'
  const message =
    safeMode.reason === 'hang'
      ? t('themeRecovery.hangMessage', { name: themeLabel })
      : safeMode.reason === 'crash'
        ? t('themeRecovery.crashMessage', { name: themeLabel })
        : safeMode.reason === 'shortcut'
          ? t('themeRecovery.shortcutMessage')
          : t('themeRecovery.flagMessage')

  const exit = (keepBuiltin: boolean): void => {
    void window.kettu.themes.exitSafeMode(keepBuiltin)
  }

  return (
    <ProtectedSurface surface="theme-recovery" elevated className="shrink-0">
      <div
        role="status"
        data-theme-recovery-banner=""
        className="flex flex-wrap items-center justify-between gap-2 border-b border-border-default bg-warning-tint px-4 py-2 text-small text-primary"
      >
        <div className="min-w-0 flex-1">
          <span className="font-medium">{t('themeRecovery.title')}</span>{' '}
          <span className="text-secondary">{message}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!isFailure && (
            <Button size="sm" variant="outline" onClick={() => exit(false)}>
              {t('themeRecovery.restoreTheme')}
            </Button>
          )}
          <Button size="sm" variant="default" onClick={() => exit(true)}>
            {isFailure ? t('actions.dismiss') : t('themeRecovery.keepBuiltin')}
          </Button>
        </div>
      </div>
    </ProtectedSurface>
  )
}
