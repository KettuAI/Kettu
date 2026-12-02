import { useTranslation } from 'react-i18next'
import type { BotRequestSourceKind } from '@shared/bots'
import { cn } from '@renderer/lib/utils'

/** Compact provenance badge for Bot work sessions triggered by a channel plugin or Routine. */
export function SourceKindBadge({ kind, label }: { kind?: BotRequestSourceKind; label?: string }) {
  const { t } = useTranslation('bots')
  if (!kind || kind === 'main' || kind === 'mention' || kind === 'handoff') return null
  const tone =
    kind === 'routine'
      ? 'bg-(--bot-avatar-amber-bg) text-(--bot-avatar-amber-fg)'
      : 'bg-(--bot-avatar-indigo-bg) text-(--bot-avatar-indigo-fg)'
  const text =
    kind === 'channel' ? label?.trim() || t('sourceShort.channel') : t(`sourceShort.${kind}`)
  return (
    <span
      className={cn(
        'inline-flex h-[17px] shrink-0 items-center rounded px-1 text-[10px] leading-none font-semibold tracking-tight',
        tone,
      )}
    >
      {text}
    </span>
  )
}
