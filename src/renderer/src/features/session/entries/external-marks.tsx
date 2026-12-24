// What a thread with an external account says of a message: that the user wrote it in the service's
// own app, that the assistant sent it on its own, that it is a job someone handed over, and that
// something can only be answered over there.

import type { ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  Notification01Icon,
  SmartPhone01Icon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  EXTERNAL_LINKS,
  EXTERNAL_NAMES,
  externalProvider,
  type ExternalProvider,
  type FromExternalJob,
} from '@shared/external-bots'
import type { ThreadEntry } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Alert, AlertAction, AlertTitle } from '@renderer/components/ui/alert'
import { buttonVariants } from '@renderer/components/ui/button'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { cn } from '@renderer/lib/utils'
import { useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import './bot-cards.css'

function Line({
  mark,
  at,
  mine,
  children,
}: {
  mark: ReactNode
  at: number | undefined
  /** Over a bubble, on the user's side. */
  mine?: boolean
  children: ReactNode
}) {
  return (
    <div className="ks-botevent ks-botevent--ext" data-mine={mine ? '' : undefined}>
      {mark}
      <b className="min-w-0 truncate">{children}</b>
      {at !== undefined && <time>{daysBefore(at) === 0 ? clockTime(at) : monthDayTime(at)}</time>}
    </div>
  )
}

/** Over a message of the user's: written in the service's own app, or a job handed over. */
export function ExternalSaid({ entry }: { entry: Extract<ThreadEntry, { kind: 'user' }> }) {
  const { t } = useTranslation('session')
  const job = entry.from?.job
  if (job && !job.own) return <JobLine job={job} at={entry.at} />
  if (!entry.external) return null
  return (
    <Line
      mine
      at={entry.at}
      mark={
        <HugeiconsIcon icon={SmartPhone01Icon} strokeWidth={1.9} aria-hidden className="size-3.5" />
      }
    >
      {t('external.said', { name: EXTERNAL_NAMES[entry.external.provider] })}
    </Line>
  )
}

function JobLine({ job, at }: { job: FromExternalJob; at: number | undefined }) {
  const { t } = useTranslation('session')
  const giver = useBotsStore((s) => (job.botId ? s.byId[job.botId] : undefined))
  const name = giver?.name ?? job.name
  const avatar = giver?.avatar ?? job.avatar
  return (
    <Line
      mine
      at={at}
      mark={
        avatar ? (
          <BotAvatar avatar={avatar} name={name} botId={job.botId ?? undefined} size={16} />
        ) : job.agentId ? (
          <AgentMark agent={job.agentId} size={14} />
        ) : null
      }
    >
      {job.botId ? t('external.handed', { name }) : t('external.handedSession', { title: name })}
    </Line>
  )
}

function useProvider(sessionId: string): ExternalProvider | null {
  return useSessionsStore((s) => {
    const agentId = s.byId[sessionId]?.agentId
    return agentId ? externalProvider(agentId) : null
  })
}

/** Over what the assistant sent while nobody asked, once for several in a row. */
export function ExternalProactive({
  sessionId,
  entryId,
  at,
}: {
  sessionId: string
  entryId: string
  at: number | undefined
}) {
  const { t } = useTranslation('session')
  const provider = useProvider(sessionId)
  const goesOn = useThreadsStore((s) => {
    const thread = s.replicas[sessionId]?.state
    const before = thread?.order[thread.order.lastIndexOf(entryId) - 1]
    const entry = before ? thread?.byId[before] : undefined
    return entry?.kind === 'agent' && entry.proactive === true
  })
  if (!provider || goesOn) return null
  return (
    <Line
      at={at}
      mark={
        <HugeiconsIcon
          icon={Notification01Icon}
          strokeWidth={1.9}
          aria-hidden
          className="size-3.5"
        />
      }
    >
      {t('external.proactive', { name: EXTERNAL_NAMES[provider] })}
    </Line>
  )
}

/** What the assistant asks for that only the service's own app takes an answer to. */
export function ExternalAnswerThere({
  title,
  provider,
  className,
}: {
  title: string
  provider: ExternalProvider
  className?: string
}) {
  const { t } = useTranslation('session')
  return (
    <Alert variant="warning" className={cn('ks-notice', className)}>
      <HugeiconsIcon icon={Alert02Icon} strokeWidth={1.9} aria-hidden />
      <AlertTitle>{title || t('external.asks', { name: EXTERNAL_NAMES[provider] })}</AlertTitle>
      <AlertAction>
        <a
          href={EXTERNAL_LINKS[provider]}
          target="_blank"
          rel="noreferrer"
          className={buttonVariants({ variant: 'outline', size: 'sm' })}
        >
          {t(`external.answerThere.${provider}`)}
          <HugeiconsIcon
            icon={ArrowUpRight01Icon}
            strokeWidth={1.9}
            aria-hidden
            data-icon="inline-end"
          />
        </a>
      </AlertAction>
    </Alert>
  )
}
