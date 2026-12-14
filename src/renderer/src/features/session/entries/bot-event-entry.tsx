// Kettu's muted line in a Bot's chat for something the user did to the Bot: pausing or resuming it.

import { memo } from 'react'
import { PauseIcon, PlayIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { Icon } from '@renderer/components/affect/app-shell'
import { clockTime } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'
import './bot-cards.css'

export const BotEventEntry = memo(function BotEventEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('bots')
  const entry = useEntry(sessionId, entryId, 'bot_event')
  const animation = useEntryAnimation(sessionId, entryId)
  if (!entry) return null
  return (
    <div data-entry-id={entry.id} className={cn('ks-botevent', animation)}>
      <Icon icon={entry.event === 'resumed' ? PlayIcon : PauseIcon} size={14} />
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
