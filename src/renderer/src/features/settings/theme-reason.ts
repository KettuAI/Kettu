import { useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import type { ThemeFileError, ThemeMarketplaceInstallError } from '@shared/themes'

type Failure =
  ThemeFileError | ThemeMarketplaceInstallError | { code: 'unreadable' } | { code: 'missing' }

/** Why a theme file, Marketplace package or chosen theme failed, as the end of a sentence. */
export function useReason(): (error: Failure) => string {
  const { t } = useTranslation('settings')
  return useCallback(
    (error: Failure) => {
      let message: string
      switch (error.code) {
        case 'invalid-field':
        case 'invalid-color':
          message = t(`appearance.theme.errors.${error.code}`, { path: error.path })
          break
        case 'missing-variant':
          message = t('appearance.theme.errors.missing-variant', { variant: error.variant })
          break
        case 'newer-kettu':
          message = t('appearance.theme.errors.newer-kettu', { version: error.version })
          break
        case 'missing-asset':
          message = t('appearance.theme.errors.missing-asset', { asset: error.asset })
          break
        case 'css-at-rule':
          message = t('appearance.theme.errors.css-at-rule', { rule: error.rule })
          break
        default:
          message = t(`appearance.theme.errors.${error.code}`)
          break
      }
      if ('file' in error && error.file) {
        const loc = error.line ? `${error.file}:${error.line}` : error.file
        return `${message} (${loc})`
      }
      return message
    },
    [t],
  )
}
