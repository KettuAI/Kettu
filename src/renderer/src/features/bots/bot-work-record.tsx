// A Bot's work record, in place of its chat: every job it took by day, where it came from, where
// it ran and how it went, with search, filters by source and result, and single/bulk deletion for
// finished records.

import '@renderer/styles/affect/settings-archived.css'
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  ArrowLeft01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  GitMergeIcon,
  Search01Icon,
  WebhookIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { useRequestAgent } from './request-worker'
import { Trans } from '@renderer/components/trans'
import { useShallow } from 'zustand/react/shallow'
import type { SessionSummary } from '@shared/agent-host'
import {
  DEFAULT_BOT_LIMITS,
  canDeleteBotRequest,
  groupBotAttempts,
  isBotRequestWaitingLimit,
  isWorkingSessionStatus,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import { sessionRemoved } from '@renderer/app/actions'
import { popupOpen } from '@renderer/app/shortcuts'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@renderer/components/ui/alert-dialog'
import { Badge } from '@renderer/components/ui/badge'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Empty, EmptyDescription, EmptyHeader } from '@renderer/components/ui/empty'
import { toast } from '@renderer/components/ui/toast'
import { IconAction, SelectFace, SetButton } from '@renderer/features/settings/controls'
import { Group, ItemLine, PageHeader } from '@renderer/features/settings/rows'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, monthDay } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { agentName } from '@renderer/stores/agents'
import { openBotTask, setBotRecord } from '@renderer/stores/bot-panel'
import { loadOlderBotRequests } from '@renderer/stores/bot-pages'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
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
import { LoadOlder } from './load-older'
import { useBotRequestSource } from './use-bot-request-source'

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
/** Maximum rows shown inside the bulk delete list before it scrolls. */

export function BotWorkRecord({
  bot,
  homeName,
  offline = false,
}: {
  bot: BotView
  homeName: string
  offline?: boolean
}) {
  const { t } = useTranslation('bots')
  const requests = useBotsStore(useShallow((s) => requestsOfBot(s.requestsById, bot.id)))
  const hasOlder = useBotsStore((s) => Boolean(s.olderRequests[bot.id]))
  const loadOlder = useCallback(() => loadOlderBotRequests(bot.id), [bot.id])
  const deleteRequests = useBotsStore((s) => s.deleteRequests)
  const hasHandoff = useMemo(
    () => requests.some((req) => req.source.kind === 'handoff'),
    [requests],
  )
  const botsById = useBotsStore((s) => (hasHandoff ? s.byId : undefined))
  const handoffRequestsById = useBotsStore((s) => (hasHandoff ? s.requestsById : undefined))
  const sourceSessionIds = useMemo(() => {
    const ids = new Set<string>()
    for (const req of requests) {
      if (req.source.sessionId) ids.add(req.source.sessionId)
    }
    return [...ids]
  }, [requests])
  const sourceSessionsById = useSessionsStore(
    useShallow((s) => {
      const map: Record<string, SessionSummary | undefined> = {}
      for (const id of sourceSessionIds) {
        const summary = s.byId[id]
        if (summary) map[id] = summary
      }
      return map
    }),
  )
  const sourceRoutineIds = useMemo(() => {
    const ids = new Set<string>()
    for (const req of requests) {
      if (req.source.kind === 'routine' && req.source.routineId) ids.add(req.source.routineId)
    }
    return [...ids]
  }, [requests])
  const sourceRoutinesById = useRoutinesStore(
    useShallow((s) => {
      const map: Record<string, { name?: string | null } | undefined> = {}
      for (const id of sourceRoutineIds) {
        const routine = s.byId[id]
        if (routine) map[id] = routine
      }
      return map
    }),
  )
  const [filter, setFilter] = useState<BotRecordFilter>({ query: '', source: 'all', result: 'all' })
  const [opened, setOpened] = useState<Record<number, true>>({})
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set())
  const [deleteTargets, setDeleteTargets] = useState<BotRequest[] | null>(null)
  const [deleting, setDeleting] = useState(false)
  const { earlier } = useMemo(() => groupBotAttempts(requests), [requests])
  const days = useMemo(
    () =>
      botWorkRecord(requests, filter, {
        bot,
        botsById,
        sessionsById: sourceSessionsById,
        routinesById: sourceRoutinesById,
        requestsById: handoffRequestsById,
        t,
      }),
    [
      bot,
      botsById,
      filter,
      handoffRequestsById,
      requests,
      sourceRoutinesById,
      sourceSessionsById,
      t,
    ],
  )
  const max = bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily
  const filtered = filter.query.trim() !== '' || filter.source !== 'all' || filter.result !== 'all'
  const now = useNow()

  const relatedSessionIds = useMemo(() => {
    if (offline) return [] as string[]
    const ids = new Set<string>()
    for (const day of days) {
      for (const req of day.requests) {
        if (!canDeleteBotRequest(req)) continue
        if (req.sessionId) ids.add(req.sessionId)
        for (const item of earlier.get(req.id) ?? []) {
          if (item.sessionId) ids.add(item.sessionId)
        }
      }
    }
    return [...ids]
  }, [days, earlier, offline])

  const liveWorkingBySessionId = useSessionsStore(
    useShallow((s) => {
      const live: Record<string, boolean> = {}
      for (const id of relatedSessionIds) {
        const summary = s.byId[id]
        if (
          summary &&
          (isWorkingSessionStatus(summary.status) ||
            summary.workPending === true ||
            summary.permissionCount > 0)
        ) {
          live[id] = true
        }
      }
      return live
    }),
  )

  const deletableIds = useMemo(() => {
    const allowed = new Set<string>()
    if (offline) return allowed
    for (const day of days) {
      for (const req of day.requests) {
        if (!canDeleteBotRequest(req)) continue
        const attempts = [req, ...(earlier.get(req.id) ?? [])]
        const hasLiveWorkingSession = attempts.some((item) =>
          Boolean(item.sessionId && liveWorkingBySessionId[item.sessionId]),
        )
        if (!hasLiveWorkingSession) allowed.add(req.id)
      }
    }
    return allowed
  }, [days, earlier, offline, liveWorkingBySessionId])

  const deletableVisible = useMemo(() => {
    const out: BotRequest[] = []
    for (const day of days) {
      for (const req of day.requests) {
        if (deletableIds.has(req.id)) out.push(req)
      }
    }
    return out
  }, [days, deletableIds])

  const requestById = useMemo(() => {
    const map = new Map<string, BotRequest>()
    for (const day of days) {
      for (const req of day.requests) map.set(req.id, req)
    }
    return map
  }, [days])

  // Narrow selection to visible deletable entries so removed or filtered-out items never linger.
  const activeSelected = useMemo(() => {
    if (selected.size === 0) return selected
    const kept = new Set<string>()
    for (const id of selected) {
      if (deletableIds.has(id)) kept.add(id)
    }
    return kept
  }, [selected, deletableIds])

  const selecting = (selectMode && deletableVisible.length > 0) || activeSelected.size > 0
  const allDeletableSelected =
    deletableVisible.length > 0 && deletableVisible.every((req) => activeSelected.has(req.id))

  // Esc exits selection mode before leaving the page.
  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || popupOpen()) return
      const target = event.target as HTMLElement | null
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return
      event.preventDefault()
      event.stopImmediatePropagation()
      setSelectMode(false)
      setSelected(new Set())
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [selecting])

  const clearSelection = () => {
    setSelectMode(false)
    setSelected(new Set())
  }

  const deletableIdsRef = useRef(deletableIds)
  useLayoutEffect(() => {
    deletableIdsRef.current = deletableIds
  }, [deletableIds])

  const toggleSelect = useCallback((id: string) => {
    if (!deletableIdsRef.current.has(id)) return
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  const handleDeleteOne = useCallback((request: BotRequest) => {
    setDeleteTargets([request])
  }, [])

  const toggleDaySelection = (list: readonly BotRequest[]) => {
    const endedInDay = list.filter((req) => deletableIds.has(req.id))
    if (endedInDay.length === 0) return
    setSelected((prev) => {
      const next = new Set(prev)
      const allOn = endedInDay.every((req) => next.has(req.id))
      for (const req of endedInDay) {
        if (allOn) next.delete(req.id)
        else next.add(req.id)
      }
      return next
    })
  }

  const confirmDelete = async (targets: readonly BotRequest[]) => {
    if (targets.length === 0 || deleting) return
    setDeleting(true)
    try {
      const ids = targets.map((item) => item.id)
      const res = await deleteRequests(bot.id, ids)
      for (const sid of res.deletedSessionIds) sessionRemoved(sid)
      const removedSet = new Set(res.deletedRequestIds)
      setSelected((prev) => {
        if (prev.size === 0) return prev
        const next = new Set(prev)
        for (const id of removedSet) next.delete(id)
        if (next.size === 0) setSelectMode(false)
        return next
      })
      if (targets.length === 1) {
        toast(t('record.deletedOne'))
      } else {
        toast(t('record.deletedCount', { count: targets.length }))
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="kbs-scroll">
      <BotSettingsStyles />
      <div className="ui-as kettu-settings kbs">
        <div className="ui-as-page ui-sg ui-ss kettu-settings__body kbm kbr-page">
          <button type="button" className="k-back" onClick={() => setBotRecord(bot.id, false)}>
            <Glyph icon={ArrowLeft01Icon} size={14} />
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
            {deletableVisible.length > 0 && (
              <SetButton
                size="sm"
                variant={selecting ? 'secondary' : 'ghost'}
                onClick={() => {
                  if (selecting) clearSelection()
                  else setSelectMode(true)
                }}
              >
                {selecting ? t('record.cancelSelect') : t('record.select')}
              </SetButton>
            )}
          </div>
          {days.length === 0 ? (
            <Empty className="py-12">
              <EmptyHeader>
                <EmptyDescription>
                  {filtered ? t('record.none') : t('record.empty')}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <div className="k-groups">
              {days.map(({ day, requests: list, minutes }) => {
                const title = dayTitle(day, now, t)
                const shown = opened[day] ? list : list.slice(0, DAY_ROWS)
                const rest = list.length - shown.length
                const deletableInDay = list.filter((req) => deletableIds.has(req.id))
                const selectedInDay = deletableInDay.filter((req) =>
                  activeSelected.has(req.id),
                ).length
                const allInDay =
                  deletableInDay.length > 0 && selectedInDay === deletableInDay.length
                const someInDay = selectedInDay > 0 && selectedInDay < deletableInDay.length
                return (
                  <Group
                    key={day}
                    label={title}
                    count={list.length}
                    actions={
                      <span className="kbr-dayhead-end">
                        {selecting && deletableInDay.length > 0 && (
                          <Checkbox
                            checked={allInDay}
                            indeterminate={someInDay}
                            aria-label={t('record.selectDay', { day: title })}
                            onCheckedChange={() => toggleDaySelection(list)}
                          />
                        )}
                        <span className="kbr-dayfacts">
                          {max !== null
                            ? t('record.dayFacts', { count: list.length, max, minutes })
                            : t('record.dayFactsUnlimited', { count: list.length, minutes })}
                        </span>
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
                    {shown.map((request) => {
                      const deletable = deletableIds.has(request.id)
                      return (
                        <RecordRow
                          key={request.id}
                          bot={bot}
                          request={request}
                          deletable={deletable}
                          selecting={selecting}
                          checked={activeSelected.has(request.id)}
                          onToggle={toggleSelect}
                          onDelete={handleDeleteOne}
                        />
                      )
                    })}
                  </Group>
                )
              })}
            </div>
          )}
          {hasOlder && !offline && <LoadOlder load={loadOlder} scroller=".kbs-scroll" />}

          {activeSelected.size > 0 && (
            <div className="k-ar-selbar" role="region" aria-label={t('record.selectionBar')}>
              <span className="k-ar-selbar__n k-num">
                {t('record.selectedCount', { count: activeSelected.size })}
              </span>
              {!allDeletableSelected && deletableVisible.length > activeSelected.size && (
                <button
                  type="button"
                  className="k-ar-link k-ar-selbar__all"
                  onClick={() => setSelected(new Set(deletableVisible.map((req) => req.id)))}
                >
                  {t('record.selectAllEnded', { count: deletableVisible.length })}
                </button>
              )}
              <span className="k-ar-selbar__sep" aria-hidden="true" />
              <SetButton
                size="sm"
                variant="secondary"
                className="k-ar-selbar__del"
                loading={deleting}
                icon={<Glyph icon={Delete02Icon} size={14} />}
                onClick={() => {
                  const items = [...activeSelected]
                    .map((id) => requestById.get(id))
                    .filter((item): item is BotRequest => Boolean(item))
                  if (items.length > 0) setDeleteTargets(items)
                }}
              >
                {t('record.delete')}
              </SetButton>
              <IconAction
                label={t('record.clearSelection')}
                icon={Cancel01Icon}
                onClick={clearSelection}
              />
            </div>
          )}
        </div>
      </div>

      <DeleteWorkRecordsDialog
        bot={bot}
        targets={deleteTargets}
        onOpenChange={(open) => {
          if (!open) setDeleteTargets(null)
        }}
        onConfirm={confirmDelete}
      />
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
      <DropdownMenuContent
        align="end"
        className="min-w-[calc(160px*var(--ui-scale))] max-w-[calc(240px*var(--ui-scale))]"
      >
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

/** One job of the record: opens it in the Bot's Tasks beside its chat, or selects/deletes when ended. */
const RecordRow = memo(function RecordRow({
  bot,
  request,
  deletable,
  selecting,
  checked,
  onToggle,
  onDelete,
}: {
  bot: BotView
  request: BotRequest
  deletable: boolean
  selecting: boolean
  checked: boolean
  onToggle: (id: string) => void
  onDelete: (request: BotRequest) => void
}) {
  const { t } = useTranslation('bots')
  const agentId = useRequestAgent(request)
  const minutes = Math.round(botWorkedMs(request) / 60_000)
  const where = [
    request.workspace ? t('tasks.space', { name: bot.name }) : request.projectName,
    agentName(agentId, request.targetHostId),
    minutes > 0 ? t('tasks.minutes', { count: minutes }) : null,
  ]
    .filter(Boolean)
    .join(' · ')
  const open = () => openBotTask(bot.id, 'request', request.id)
  const handleToggle = () => onToggle(request.id)
  const handleDelete = () => onDelete(request)

  return (
    <div
      className={cn(
        'ui-sg-row k-item kbr-row',
        deletable && 'is-deletable',
        selecting && 'is-selecting',
        checked && 'is-sel',
      )}
      data-record-row={request.id}
      data-deletable={deletable ? 'true' : 'false'}
    >
      <button
        type="button"
        data-item-row={request.id}
        aria-label={
          selecting && deletable ? t('record.toggleRow', { title: request.title }) : request.title
        }
        onClick={selecting && deletable ? handleToggle : open}
        className="k-hit"
      />
      <span className="k-thing">
        <span className="k-mark kbr-lead">
          <span className="kbr-lead__mark" aria-hidden="true">
            <SourceMark bot={bot} request={request} />
          </span>
          {deletable && (
            <span className="kbr-lead__cbx">
              <Checkbox
                checked={checked}
                aria-label={t('record.selectRow', { title: request.title })}
                onCheckedChange={handleToggle}
              />
            </span>
          )}
        </span>
        <span className="ui-sg-label k-lines">
          <b className="k-row-title">{request.title}</b>
          <ItemLine>
            {clockTime(request.createdAt)} · <SourceLabel bot={bot} request={request} /> · {where}
          </ItemLine>
        </span>
      </span>
      <span className="k-end">
        <ResultPill request={request} />
        {!selecting && deletable && (
          <span className="kbr-row__del">
            <IconAction
              label={t('record.deleteRow', { title: request.title })}
              icon={Delete02Icon}
              danger
              onClick={handleDelete}
            />
          </span>
        )}
        <span className="k-chevron">
          <Glyph icon={ArrowRight01Icon} size={14} />
        </span>
      </span>
    </div>
  )
})

function DeleteWorkRecordsDialog({
  bot,
  targets,
  onOpenChange,
  onConfirm,
}: {
  bot: BotView
  targets: BotRequest[] | null
  onOpenChange: (open: boolean) => void
  onConfirm: (targets: readonly BotRequest[]) => Promise<void>
}) {
  const { t } = useTranslation(['bots', 'common'])
  const [shown, setShown] = useState<BotRequest[]>([])
  if (targets !== null && targets !== shown) setShown(targets)
  const open = targets !== null
  const several = shown.length > 1
  const first = shown[0]

  const handleConfirm = () => {
    const list = shown
    onOpenChange(false)
    void onConfirm(list)
  }

  return (
    <AlertDialog protected surface="confirm" open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {several
              ? t('bots:record.deleteManyTitle', { count: shown.length })
              : t('bots:record.deleteOneTitle', { title: first?.title ?? '' })}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {several
              ? t('bots:record.deleteManyBody', { count: shown.length })
              : t('bots:record.deleteOneBody')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {several && (
          <ul className="flex max-h-56 flex-col divide-y divide-border-soft overflow-y-auto rounded-[8px] border border-border-soft bg-(--dialog-well) text-ui">
            {shown.map((item) => {
              const targetLabel = item.workspace
                ? t('bots:tasks.space', { name: bot.name })
                : item.projectName
              return (
                <li
                  key={item.id}
                  className="flex min-h-8 shrink-0 items-center gap-2.5 px-3 py-1.5"
                >
                  <span className="shrink-0 text-icon">
                    <SourceMark bot={bot} request={item} />
                  </span>
                  <span className="min-w-0 flex-1 truncate text-primary" title={item.title}>
                    {item.title}
                  </span>
                  {targetLabel && (
                    <span
                      className="max-w-36 shrink-0 truncate text-small text-tertiary"
                      title={targetLabel}
                    >
                      {targetLabel}
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t('common:actions.cancel')}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={handleConfirm}>
            {several
              ? t('bots:record.deleteManyConfirm', { count: shown.length })
              : t('bots:record.deleteOneConfirm')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

function SourceMark({ bot, request }: { bot: BotView; request: BotRequest }) {
  const channel = useChannelView(bot.id, request.source.channelKey)
  const { fromBot } = useBotRequestSource(bot, request, 'record')
  switch (botRecordSource(request)) {
    case 'channel':
      return <ChannelMark channel={channel} size={16} />
    case 'routine':
      return <Glyph icon={Clock01Icon} size={16} />
    case 'webhook':
      return <Glyph icon={WebhookIcon} size={16} />
    case 'handoff':
      return fromBot ? (
        <BotAvatar avatar={fromBot.avatar} name={fromBot.name} botId={fromBot.id} size={16} />
      ) : (
        <Glyph icon={BubbleChatIcon} size={16} />
      )
    default:
      return <Glyph icon={BubbleChatIcon} size={16} />
  }
}

function SourceLabel({ bot, request }: { bot: BotView; request: BotRequest }): ReactNode {
  return useBotRequestSource(bot, request, 'record').label
}

function ResultPill({ request }: { request: BotRequest }) {
  const { t } = useTranslation('bots')
  const quietDone = (text: string) => (
    <span className="kbr-result-done">
      <span className="kbr-result-done__dot" aria-hidden />
      {text}
    </span>
  )
  switch (request.status) {
    case 'delivered': {
      const outcome = botDeliveryOutcome(request.delivery)
      if (outcome?.kind === 'merged') {
        return (
          <Badge
            variant="neutral"
            className="bg-[color-mix(in_srgb,var(--merged)_9%,var(--bg-surface))] font-medium text-merged shadow-none"
          >
            <Glyph icon={GitMergeIcon} size={12} />
            {outcome.pr
              ? t('delivery.outcome.prMerged', { number: outcome.pr })
              : t('delivery.outcome.merged')}
          </Badge>
        )
      }
      if (outcome?.kind === 'waitsMerge') {
        return (
          <Badge variant="attention">
            {outcome.pr
              ? t('delivery.outcome.prOpen', { number: outcome.pr })
              : t('delivery.outcome.waitsMerge')}
          </Badge>
        )
      }
      if (outcome?.kind === 'choose') {
        return (
          <Badge variant="attention">
            {outcome.stuck ? t('delivery.outcome.stuck') : t('delivery.outcome.choose')}
          </Badge>
        )
      }
      if (outcome?.kind === 'discarded') {
        return <Badge variant="neutral">{t('delivery.outcome.discarded')}</Badge>
      }
      if (outcome?.kind === 'delivering') {
        return <Badge variant="info">{t('delivery.outcome.delivering')}</Badge>
      }
      if (request.source.repliedAt) return quietDone(t('record.replied'))
      if (request.source.kind === 'handoff') return quietDone(t('record.handedBack'))
      return quietDone(t('tasks.state.done'))
    }
    case 'waiting_user':
      return <Badge variant="attention">{t('tasks.needsYou')}</Badge>
    case 'approval_timeout':
      return <Badge variant="warning">{t('tasks.timeout')}</Badge>
    case 'failed':
      return <Badge variant="error">{t('tasks.failed')}</Badge>
    case 'expired':
      return <Badge variant="neutral">{t('tasks.expired')}</Badge>
    case 'cancelled':
      return <Badge variant="neutral">{t('tasks.cancelled')}</Badge>
    case 'paused':
      return <Badge variant="neutral">{t('requestStatus.paused')}</Badge>
    case 'queued':
      return <Badge variant="neutral">{t('tasks.groups.queued')}</Badge>
    case 'waiting_host':
      return <Badge variant="warning">{t('tasks.groups.host')}</Badge>
    default:
      if (isBotRequestWaitingLimit(request)) {
        return <Badge variant="warning">{t('tasks.waitingLimit')}</Badge>
      }
      return <Badge variant="info">{t('record.working')}</Badge>
  }
}
