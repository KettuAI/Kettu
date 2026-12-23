// The jobs one turn of a Bot's chat handed out, one row each; a row opens the job in the Bot's
// Tasks, where its progress is. The work sessions' own reports never show here.

import { memo } from 'react'
import { Task01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useEntry, useEntryAnimation } from '../use-thread'
import type { EntryProps } from './basic'
import { JobRow } from './bot-job'
import { glideJobs } from './bot-row-glide'

export const BotReceiptEntry = memo(function BotReceiptEntry({ sessionId, entryId }: EntryProps) {
  const { t } = useTranslation('bots')
  const entry = useEntry(sessionId, entryId, 'bot_receipt')
  const animation = useEntryAnimation(sessionId, entryId)
  // Earlier versions also put work of other chats here when this one became the default. The thread
  // keeps those rows; only work whose request names another session is left out.
  const jobs = useBotsStore(
    useShallow((s) =>
      (entry?.jobs ?? []).filter((job) => {
        const from = s.requestsById[job.requestId]?.source.sessionId
        return !from || from === sessionId
      }),
    ),
  )
  if (!entry || jobs.length === 0) return null
  return (
    <div ref={glideJobs} data-entry-id={entry.id} className={cn('ks-botcard', animation)}>
      <div className="ks-botcard__head">
        <Glyph icon={Task01Icon} size={13} />
        {t('receipt.head', { count: jobs.length })}
      </div>
      {jobs.map((job) => (
        <JobRow key={job.requestId} botId={entry.botId} job={job} />
      ))}
    </div>
  )
})
