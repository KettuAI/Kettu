import { useTranslation } from 'react-i18next'
import type { BotRequest } from '@shared/bots'

/** What the Bot has of its own that the computer a job went to lacks, or null. */
export function useNotCarried(request: BotRequest | undefined, host: string): string | null {
  const { t, i18n } = useTranslation('bots')
  const missing = request?.missingTools
  if (!missing?.length) return null
  const names = new Intl.ListFormat(i18n.language, { type: 'conjunction' }).format(missing)
  return t('tools.notCarried', { host, names, count: missing.length })
}
