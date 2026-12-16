import { useTranslation } from 'react-i18next'
import type { BotRequestSourceKind } from '@shared/bots'
import { Badge } from '@renderer/components/ui/badge'

/** Compact provenance badge for Bot work sessions triggered by a channel plugin or Routine. */
export function SourceKindBadge({ kind, label }: { kind?: BotRequestSourceKind; label?: string }) {
  const { t } = useTranslation('bots')
  if (!kind || kind === 'main' || kind === 'mention' || kind === 'handoff') return null
  const text =
    kind === 'channel' ? label?.trim() || t('sourceShort.channel') : t(`sourceShort.${kind}`)
  return <Badge variant="neutral">{text}</Badge>
}
