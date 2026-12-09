// A Bot's work record, in place of its chat: every job it took by day, where it came from, where
// it ran and how it went, with a search and filters by source and result.

import { useMemo, useState, type ReactNode } from 'react'
import {
  ArrowLeft01Icon,
  BubbleChatIcon,
  Clock01Icon,
  GitMergeIcon,
  Search01Icon,
  WebhookIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { Trans, useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import {
  DEFAULT_BOT_LIMITS,
  botChats,
  botRequestChatSession,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { SelectFace } from '@renderer/features/settings/controls'
import { Group, ItemLine, ItemRow, PageHeader } from '@renderer/features/settings/rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, monthDay } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { openBotTask, setBotRecord } from '@renderer/stores/bot-panel'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useSessionsStore } from '@renderer/stores/sessions'
import { BotAvatar } from './bot-avatar'
import { BotSettingsStyles } from './bot-settings-styles'
import {
  botDeliveryOutcome,
  botRecordSource,
  botWorkRecord,
  botWorkedMs,
  type BotRecordFilter,
  type BotRecordResult,
  type BotRecordSource,
} from './bot-tasks'
import { ChannelMark } from './channel-mark'
import { useChannelView } from './channel-view'

type T = TFunction<'bots'>

const SOURCES: readonly (BotRecordSource | 'all')[] = [
  'all',
  'chat',
  'channel',
  'routine',
  'webhook',
  'handoff',
]
const RESULTS: readonly (BotRecordResult | 'all')[] = [
  'all',
  'done',
  'needsYou',
  'notDone',
  'working',
]
/** Rows a day shows before the rest fold away. */
const DAY_ROWS = 8

export function BotWorkRecord({ bot, homeName }: { bot: BotView; homeName: string }) {
  const { t } = useTranslation('bots')
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const [filter, setFilter] = useState<BotRecordFilter>({ query: '', source: 'all', result: 'all' })
  const [opened, setOpened] = useState<Record<number, true>>({})
  const days = useMemo(() => botWorkRecord(requests, filter), [requests, filter])
  const max = bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily
  const filtered = filter.query.trim() !== '' || filter.source !== 'all' || filter.result !== 'all'
  const now = useNow()

  return (
    <div className="kbs-scroll">
      <BotSettingsStyles />
      <div className="kettu-settings kbs">
        <div className="ui-as-page ui-sg ui-ss ui-sm ui-spf kettu-settings__body kbm">
          <button type="button" className="kbs-back" onClick={() => setBotRecord(bot.id, false)}>
            <Icon icon={ArrowLeft01Icon} size={15} />
            {t('record.back')}
          </button>
          <PageHeader title={t('record.title')}>
            {t('record.sub', { name: bot.name, host: homeName })}
          </PageHeader>
          <div className="kbr-toolbar">
            <label className="kbp-search">
              <Glyph icon={Search01Icon} size={13} />
              <input
                type="search"
                value={filter.query}
                onChange={(event) => setFilter({ ...filter, query: event.target.value })}
                placeholder={t('record.search')}
              />
            </label>
            <FilterMenu
              label={t('record.source', {
                value:
                  filter.source === 'all' ? t('record.all') : t(`record.sources.${filter.source}`),
              })}
              value={filter.source}
              options={SOURCES.map((value) => ({
                value,
                label: value === 'all' ? t('record.all') : t(`record.sources.${value}`),
              }))}
              onChange={(source) => setFilter({ ...filter, source })}
            />
            <FilterMenu
              label={t('record.result', {
                value:
                  filter.result === 'all' ? t('record.all') : t(`record.results.${filter.result}`),
              })}
              value={filter.result}
              options={RESULTS.map((value) => ({
                value,
                label: value === 'all' ? t('record.all') : t(`record.results.${value}`),
              }))}
              onChange={(result) => setFilter({ ...filter, result })}
            />
          </div>
          {days.length === 0 ? (
            <p className="kbr-none">{filtered ? t('record.none') : t('record.empty')}</p>
          ) : (
            <div className="k-groups">
              {days.map(({ day, requests: list, minutes }) => {
                const shown = opened[day] ? list : list.slice(0, DAY_ROWS)
                const rest = list.length - shown.length
                return (
                  <Group
                    key={day}
                    label={dayTitle(day, now, t)}
                    count={list.length}
                    actions={
                      <span className="kbr-dayfacts">
                        {max !== null
                          ? t('record.dayFacts', { count: list.length, max, minutes })
                          : t('record.dayFactsUnlimited', { count: list.length, minutes })}
                      </span>
                    }
                    note={
                      rest > 0 ? (
                        <p className="kbr-more">
                          <Trans
                            t={t}
                            i18nKey="record.more"
                            values={{ count: rest }}
                            components={{
                              a: (
                                <button
                                  type="button"
                                  onClick={() => setOpened({ ...opened, [day]: true })}
                                />
                              ),
                            }}
                          />
                        </p>
                      ) : null
                    }
                  >
                    {shown.map((request) => (
                      <RecordRow key={request.id} bot={bot} request={request} />
                    ))}
                  </Group>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

function FilterMenu<V extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: V
  options: { value: V; label: string }[]
  onChange: (value: V) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger className="ui-ss-select k-select" aria-label={label}>
        <SelectFace value={label} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-44">
        <DropdownMenuRadioGroup value={value} onValueChange={(next: V) => onChange(next)}>
          {options.map((option) => (
            <DropdownMenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function startOfDay(at: number): number {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

function dayTitle(day: number, now: number, t: T): string {
  const today = startOfDay(now)
  if (day === today) return t('tasks.groups.today')
  if (day === startOfDay(today - 1)) return t('tasks.groups.yesterday')
  return t('tasks.groups.day', { date: monthDay(day) })
}

/** One job of the record: opens it in the Bot's Tasks beside its chat. */
function RecordRow({ bot, request }: { bot: BotView; request: BotRequest }) {
  const { t } = useTranslation('bots')
  const minutes = Math.round(botWorkedMs(request) / 60_000)
  const where = [
    request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName,
    agentName(request.agentId, request.targetHostId),
    minutes > 0 ? t('tasks.minutes', { count: minutes }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  return (
    <ItemRow
      item={request.id}
      label={request.title}
      tile={<SourceMark bot={bot} request={request} />}
      name={request.title}
      right={<ResultPill request={request} />}
      onOpen={() => openBotTask(bot.id, 'request', request.id)}
    >
      <ItemLine>
        {clockTime(request.createdAt)} · <SourceLabel bot={bot} request={request} /> · {where}
      </ItemLine>
    </ItemRow>
  )
}

/** The Bot another job came from, when another Bot handed it over. */
function useFromBot(request: BotRequest): BotView | undefined {
  const fromBot = useSessionsStore((s) =>
    request.source.kind === 'handoff' && request.source.sessionId
      ? s.byId[request.source.sessionId]?.bot?.botId
      : null,
  )
  return useBotsStore((s) => (fromBot ? s.byId[fromBot] : undefined))
}

function SourceMark({ bot, request }: { bot: BotView; request: BotRequest }) {
  const channel = useChannelView(bot.id, request.source.channelKey)
  const from = useFromBot(request)
  switch (botRecordSource(request)) {
    case 'channel':
      return <ChannelMark channel={channel} size={16} />
    case 'routine':
      return <Glyph icon={Clock01Icon} size={16} />
    case 'webhook':
      return <Glyph icon={WebhookIcon} size={16} />
    case 'handoff':
      return from ? (
        <BotAvatar avatar={from.avatar} name={from.name} botId={from.id} size={16} />
      ) : (
        <Glyph icon={BubbleChatIcon} size={16} />
      )
    default:
      return <Glyph icon={BubbleChatIcon} size={16} />
  }
}

function SourceLabel({ bot, request }: { bot: BotView; request: BotRequest }): ReactNode {
  const { t } = useTranslation('bots')
  const from = useFromBot(request)
  const source = request.source
  switch (botRecordSource(request)) {
    case 'channel':
      return (
        [source.channelTitle, source.senderLabel].filter(Boolean).join(' · ') ||
        t('record.sources.channel')
      )
    case 'routine':
      return t('record.sources.routine')
    case 'webhook':
      return t('record.sources.webhook')
    case 'handoff':
      return from ? t('tasks.from.handoff', { name: from.name }) : t('tasks.from.handoffAny')
    default: {
      const sessionId = botRequestChatSession(bot, request)
      const chat = botChats(bot).find((item) => item.sessionId === sessionId)
      if (!chat) return t('chats.main')
      return chat.title || (chat.kind === 'main' ? t('chats.main') : t('chats.untitled'))
    }
  }
}

function ResultPill({ request }: { request: BotRequest }) {
  const { t } = useTranslation('bots')
  const pill = (text: string, tone?: string, icon?: typeof GitMergeIcon) => (
    <span className="kbp-pill" data-tone={tone}>
      {icon && <Glyph icon={icon} size={12} />}
      {text}
    </span>
  )
  switch (request.status) {
    case 'delivered': {
      const outcome = botDeliveryOutcome(request.delivery)
      if (outcome?.kind === 'merged') {
        return pill(
          outcome.pr
            ? t('delivery.outcome.prMerged', { number: outcome.pr })
            : t('delivery.outcome.merged'),
          'merged',
          GitMergeIcon,
        )
      }
      if (outcome?.kind === 'waitsMerge') {
        return pill(
          outcome.pr
            ? t('delivery.outcome.prOpen', { number: outcome.pr })
            : t('delivery.outcome.waitsMerge'),
          'attn',
        )
      }
      if (outcome?.kind === 'choose') {
        return pill(
          outcome.stuck ? t('delivery.outcome.stuck') : t('delivery.outcome.choose'),
          'attn',
        )
      }
      if (outcome?.kind === 'discarded') return pill(t('delivery.outcome.discarded'), 'line')
      if (outcome?.kind === 'delivering') return pill(t('delivery.outcome.delivering'))
      if (request.source.repliedAt) return pill(t('record.replied'), 'ok')
      if (request.source.kind === 'handoff') return pill(t('record.handedBack'), 'ok')
      return pill(t('tasks.state.done'), 'ok')
    }
    case 'waiting_user':
      return pill(t('tasks.needsYou'), 'attn')
    case 'approval_timeout':
      return pill(t('tasks.timeout'), 'warn')
    case 'failed':
      return pill(t('tasks.failed'), 'bad')
    case 'expired':
      return pill(t('tasks.expired'), 'line')
    case 'cancelled':
      return pill(t('tasks.cancelled'), 'line')
    case 'queued':
      return pill(t('tasks.groups.queued'))
    case 'waiting_host':
      return pill(t('tasks.groups.host'), 'warn')
    default:
      return pill(t('record.working'))
  }
}
