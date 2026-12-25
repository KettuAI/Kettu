import { useTranslation } from 'react-i18next'
import type { RefreshPhase } from '@renderer/components/refresh'
import { mediumAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'

const JUST_NOW_MS = 60_000

/** What the button that reads a list of models again says: when it was last read, null being never. */
export function useModelsReadLabel(readAt: number | null, phase: RefreshPhase): string {
  const { t } = useTranslation('settings')
  const now = useNow()
  if (phase === 'turning') return t('providers.models.updating')
  if (readAt === null) return t('providers.models.update')
  return now - readAt < JUST_NOW_MS
    ? t('providers.models.updatedNow')
    : t('providers.models.updatedAgo', { ago: mediumAgo(readAt, now) })
}
