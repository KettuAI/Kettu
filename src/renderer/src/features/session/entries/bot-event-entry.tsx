// Kettu's muted line in a Bot's chat for something the user did to the Bot: pausing or resuming it.

import { memo } from 'react'
import { PauseIcon, PlayIcon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { clockTime } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'

export const BotEventEntry = memo(function BotEventEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('bots')
  const entry = useEntry(sessionId, entryId, 'bot_event')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return (
    <div data-entry-id={entry.id} className={cn('ks-settings-line', animation)}>
      <HugeiconsIcon
        icon={entry.event === 'resumed' ? PlayIcon : PauseIcon}
        strokeWidth={1.9}
        aria-hidden
        className="size-3.5 shrink-0"
      />
      <span className="min-w-0 truncate">
        <Trans
          t={t}
          i18nKey={entry.event === 'resumed' ? 'event.resumed' : 'event.paused'}
          values={{ name: entry.botName, time: clockTime(entry.at) }}
          components={{ b: <b /> }}
        />
      </span>
    </div>
  )
})
