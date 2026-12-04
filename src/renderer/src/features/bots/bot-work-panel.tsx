import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import {
  Add01Icon,
  Archive01Icon,
  ArrowDataTransferHorizontalIcon,
  BulbIcon,
  Cancel01Icon,
  CircleIcon,
  Copy01Icon,
  Delete02Icon,
  MoreHorizontalIcon,
  PlayIcon,
  Search01Icon,
  StopIcon,
  Task01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { Trans, useTranslation } from 'react-i18next'
import {
  BOT_TERMINAL_STATUSES,
  DEFAULT_BOT_LIMITS,
  groupBotAttempts,
  type BotHostTarget,
  type BotRequest,
  type BotView,
} from '@shared/bots'
import type { MemoryEntry } from '@shared/memory'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Markdown } from '@renderer/features/session/markdown'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  PaneBody,
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PaneSpinner,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { requestsOfBot, useBotsStore } from '@renderer/stores/bots'
import { useMemoryChanges } from '@renderer/stores/memory'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useNamesHosts } from '@renderer/stores/window-host'
import { botOfPanel, openSession } from '@renderer/stores/view'
import { useChannelWaits } from './channel-view'
import { ChannelWaitRows } from './channel-waits'
import { CopyWorkSessionDialog } from './copy-work-session-dialog'

const GROUP_BOX =
  'overflow-hidden rounded-card border border-(--border-subtle) bg-(--bg-surface) divide-y divide-(--border-subtle)'

// A Bot's work waits a day for its computer before it expires.
const HOST_WAIT_MS = 24 * 60 * 60 * 1000

/** The Bot a side panel belongs to: a Bot page's own panel, or its main chat's. */
function usePanelBot(panel: string): BotView | undefined {
  const fromSession = useSessionsStore((s) => {
    const bot = s.byId[panel]?.bot
    return bot?.role === 'main' ? bot.botId : null
  })
  const botId = botOfPanel(panel) ?? fromSession
  return useBotsStore((s) => (botId ? s.byId[botId] : undefined))
}

/** The side panel's Work tab: what the Bot waits on you for, works on, waits for and finished. */
export function BotWorkPane({ panel }: { panel: string }) {
  const bot = usePanelBot(panel)
  const targets = useBotsStore((s) => s.targets)
  if (!bot) return <PaneBody />
  return <WorkTab bot={bot} targets={targets} />
}

/** The side panel's Memory tab: the Bot's own memory layer. */
export function BotMemoryPane({ panel }: { panel: string }) {
  const bot = usePanelBot(panel)
  if (!bot) return <PaneBody />
  return <MemoryTab key={bot.id} bot={bot} />
}

function SectionHead({ title, count, end }: { title: string; count: number; end?: ReactNode }) {
  return (
    <div className="flex h-6 items-center gap-1.5 px-1.5 text-caption font-medium text-tertiary">
      <h3>{title}</h3>
      <span className="font-normal text-(--text-disabled) tabular-nums">{count}</span>
      {end && <span className="ml-auto">{end}</span>}
    </div>
  )
}

function liveTargetHostName(
  request: BotRequest,
  home: string | null,
  targets: readonly BotHostTarget[],
): string {
  if (home === null) {
    return (
      targets.find((target) => target.hostId === request.targetHostId)?.name ??
      request.targetHostName
    )
  }
  if (request.targetHostId === home) {
    return targets.find((target) => target.hostId === null)?.name ?? request.targetHostName
  }
  return request.targetHostName
}

function WorkTab({ bot, targets }: { bot: BotView; targets: BotHostTarget[] }) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes?.[bot.id] ?? null)
  const requestsById = useBotsStore((s) => s.requestsById)
  const retryPending = useBotsStore((s) => s.retryPending)
  const cancelRequest = useBotsStore((s) => s.cancelRequest)
  const moveRequest = useBotsStore((s) => s.moveRequest)
  const archiveDone = useBotsStore((s) => s.archiveDone)
  const namesHosts = useNamesHosts()
  const [busyId, setBusyId] = useState<string | null>(null)
  const [archiving, setArchiving] = useState(false)
  const [copyRequest, setCopyRequest] = useState<BotRequest | null>(null)
  const now = useNow()

  // Retries of one task show as its latest attempt, with the attempts it superseded under it.
  const { rows, earlier } = useMemo(
    () =>
      groupBotAttempts(requestsOfBot(requestsById, bot.id).filter((r) => r.archivedAt === null)),
    [requestsById, bot.id],
  )
  const waitingYou = rows.filter((r) => r.status === 'waiting_user')
  const running = rows.filter((r) => r.status === 'running' || r.status === 'received')
  const waitingHost = rows.filter((r) => r.status === 'waiting_host')
  const queued = rows.filter((r) => r.status === 'queued')
  const done = rows.filter((r) => BOT_TERMINAL_STATUSES.has(r.status))
  const channelWaits = useChannelWaits(bot)
  const waitCount = channelWaits.replies.length + channelWaits.asking.length
  const empty = rows.length === 0 && waitCount === 0
  const mainWorking = empty && bot.status === 'running'
  const moveTargets = (request: BotRequest) =>
    targets.filter((target) => target.online && target.hostId !== request.targetHostId)

  const act = async (id: string, run: () => Promise<unknown>) => {
    setBusyId(id)
    try {
      await run()
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setBusyId(null)
    }
  }

  const archiveAll = async () => {
    setArchiving(true)
    try {
      const count = await archiveDone(bot.id)
      toast(t('work.archivedCount', { count }), undefined, { tone: 'success' })
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setArchiving(false)
    }
  }

  const row = (request: BotRequest) => (
    <WorkRow
      key={request.id}
      request={request}
      targetHostName={liveTargetHostName(request, home, targets)}
      showHost={namesHosts || request.targetHostId !== null}
      earlier={earlier.get(request.id)}
      now={now}
      busy={busyId === request.id}
      moveTargets={request.status === 'waiting_host' ? moveTargets(request) : undefined}
      onMove={(hostId) => void act(request.id, () => moveRequest(request.id, hostId))}
      onRetry={
        request.status === 'failed'
          ? () => void act(request.id, () => retryPending(request.id))
          : undefined
      }
      onStop={
        BOT_TERMINAL_STATUSES.has(request.status)
          ? undefined
          : () => void act(request.id, () => cancelRequest(request.id))
      }
      onCopy={request.sessionId ? () => setCopyRequest(request) : undefined}
    />
  )

  const sections: {
    key: string
    title: string
    items: BotRequest[]
    /** Rows that are not work, listed before it: what the Bot's channels wait on you for. */
    extra?: { count: number; rows: ReactNode }
    end?: ReactNode
  }[] = [
    {
      key: 'you',
      title: t('work.waitingYou'),
      items: waitingYou,
      extra: { count: waitCount, rows: <ChannelWaitRows bot={bot} waits={channelWaits} /> },
    },
    { key: 'running', title: t('work.running'), items: running },
    { key: 'host', title: t('work.pendingOffline'), items: waitingHost },
    { key: 'queued', title: t('work.queued'), items: queued },
    {
      key: 'done',
      title: t('work.done'),
      items: done,
      end: (
        <button
          type="button"
          disabled={archiving}
          onClick={() => void archiveAll()}
          className="inline-flex items-center gap-1 font-normal text-tertiary transition-colors hover:text-primary disabled:opacity-45"
        >
          <Glyph icon={Archive01Icon} size={12} />
          <span>{t('work.archiveDone')}</span>
        </button>
      ),
    },
  ]

  return (
    <PaneBody>
      <PaneContext>
        <div className="kp-ctx__place">
          <span>
            <Trans
              t={t}
              i18nKey="work.today"
              count={bot.todayCount}
              components={{ b: <b className="tabular-nums" /> }}
            />
          </span>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span className="truncate">
            {t('work.maxConcurrent', {
              count: bot.limits?.maxConcurrent ?? DEFAULT_BOT_LIMITS.maxConcurrent,
            })}
          </span>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span className="truncate">
            {t('work.maxDaily', { count: bot.limits?.maxDaily ?? DEFAULT_BOT_LIMITS.maxDaily })}
          </span>
        </div>
      </PaneContext>
      {empty ? (
        <PaneEmpty
          icon={
            <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
              {mainWorking ? <PaneSpinner /> : <PaneIcon icon={Task01Icon} size={17} />}
            </span>
          }
          title={mainWorking ? t('work.mainWorkingTitle') : t('work.emptyTitle')}
          text={
            mainWorking
              ? t('work.mainWorkingBody', { name: bot.name })
              : t('work.emptyBody', { name: bot.name })
          }
        />
      ) : (
        <div className="kp-body overflow-y-auto px-3 pt-3 pb-6">
          <div className="flex flex-col gap-3.5">
            {sections
              .filter((section) => section.items.length + (section.extra?.count ?? 0) > 0)
              .map((section) => (
                <section key={section.key} className="flex flex-col gap-px">
                  <SectionHead
                    title={section.title}
                    count={section.items.length + (section.extra?.count ?? 0)}
                    end={section.end}
                  />
                  {section.extra?.rows}
                  {section.items.map(row)}
                </section>
              ))}
          </div>
        </div>
      )}
      {copyRequest?.sessionId && (
        <CopyWorkSessionDialog
          open
          onOpenChange={(open) => !open && setCopyRequest(null)}
          sessionId={copyRequest.sessionId}
          botId={bot.id}
          botName={bot.name}
          projectName={copyRequest.projectName}
        />
      )}
    </PaneBody>
  )
}

/** What happened between the work and its computer, said after its place. */
function detailOf(
  t: TFunction<'bots'>,
  request: BotRequest,
  targetHostName: string,
  now: number,
): string {
  if (request.status === 'waiting_host') return t('work.startsOnline')
  if (request.cutAt !== undefined && request.status === 'running') {
    return t('work.unreachableShort', { host: targetHostName })
  }
  if ((request.interruptions ?? 0) > 1 && request.status === 'waiting_user') {
    return t('work.interruptedAgainShort', { host: targetHostName })
  }
  if (request.status === 'running' && request.startedAt !== null) {
    const minutes = Math.max(1, Math.round((now - request.startedAt) / 60_000))
    return minutes < 60
      ? t('work.minutes', { count: minutes })
      : t('work.hours', { count: Math.floor(minutes / 60) })
  }
  return t(`requestStatus.${request.status}`)
}

function WorkRow({
  request,
  targetHostName,
  showHost,
  earlier,
  now,
  busy,
  moveTargets,
  onMove,
  onRetry,
  onStop,
  onCopy,
}: {
  request: BotRequest
  targetHostName: string
  showHost: boolean
  /** Attempts of the same task this one superseded, newest first. */
  earlier?: BotRequest[]
  now: number
  busy: boolean
  moveTargets?: BotHostTarget[]
  onMove: (hostId: string | null) => void
  onRetry?: () => void
  onStop?: () => void
  onCopy?: () => void
}) {
  const { t } = useTranslation('bots')
  const place = onHost(request.targetHostId, request.projectPath)
  const open = (item: BotRequest) => {
    if (item.sessionId) openSession(item.sessionId, onHost(item.targetHostId, item.projectPath))
  }
  const waitsForHost = request.status === 'waiting_host' || request.status === 'queued'
  const hoursLeft =
    request.status === 'waiting_host' && request.waitingSince !== undefined
      ? Math.max(1, Math.ceil((request.waitingSince + HOST_WAIT_MS - now) / 3_600_000))
      : null
  const end =
    request.status === 'waiting_user' ? (
      <span
        role="img"
        aria-label={t('requestStatus.waiting_user')}
        className="size-2 rounded-full bg-attention-dot shadow-[0_0_0_3px_var(--attention-halo)]"
      />
    ) : request.status === 'running' || request.status === 'received' ? (
      <span role="img" aria-label={t('requestStatus.running')} className="grid">
        <TurnDots phase="working" className="text-(--thread-fox)" />
      </span>
    ) : hoursLeft !== null ? (
      <span className="text-[11.5px] whitespace-nowrap text-(--text-disabled)">
        {t('work.hoursLeft', { count: hoursLeft })}
      </span>
    ) : request.status === 'delivered' ? (
      <Glyph icon={Tick02Icon} size={14} className="text-(--success)" />
    ) : request.status === 'failed' ? (
      <Glyph icon={Cancel01Icon} size={13} className="text-danger" />
    ) : null
  const actions = !!(onRetry || onStop || onCopy || moveTargets)

  return (
    <div className="group/work flex flex-col">
      <div className="flex items-center rounded-[9px] transition-colors hover:bg-(--bg-hover)">
        <button
          type="button"
          disabled={!request.sessionId}
          onClick={() => open(request)}
          title={request.error ?? request.title}
          className="flex min-h-12 min-w-0 flex-1 items-center gap-2.5 py-1.5 pl-2 text-left outline-none focus-ring disabled:cursor-default"
        >
          <span className="grid w-4.5 shrink-0 place-items-center text-tertiary">
            {waitsForHost ? (
              <Glyph icon={CircleIcon} size={14} />
            ) : (
              <AgentMark agent={request.agentId} size={14} hostId={hostOfPath(place)} />
            )}
          </span>
          <span className="grid min-w-0 flex-1 gap-px">
            <span
              className={cn('truncate text-ui', waitsForHost ? 'text-secondary' : 'text-primary')}
            >
              {request.attempt ? `${t('work.attempt', { count: request.attempt })} · ` : ''}
              {request.title}
            </span>
            <span className="truncate text-caption text-tertiary">
              {showHost ? `${targetHostName} › ` : ''}
              {request.projectName} · {detailOf(t, request, targetHostName, now)}
            </span>
          </span>
          <span className="grid min-w-4 shrink-0 place-items-center">{end}</span>
        </button>
        {actions ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t('workbench.moreActions')}
                  disabled={busy}
                  className="mr-1 ml-0.5 grid size-6 shrink-0 place-items-center rounded-md text-tertiary opacity-0 transition-opacity group-hover/work:opacity-100 hover:bg-(--bg-hover) hover:text-primary focus-visible:opacity-100 aria-expanded:opacity-100"
                />
              }
            >
              <Glyph icon={MoreHorizontalIcon} size={14} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" sideOffset={4} className="w-52">
              <DropdownMenuGroup>
                {onRetry && (
                  <DropdownMenuItem onClick={onRetry}>
                    <Glyph icon={PlayIcon} size={14} />
                    <span>{t('work.dispatchNow')}</span>
                  </DropdownMenuItem>
                )}
                {moveTargets && (
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger disabled={moveTargets.length === 0}>
                      <Glyph icon={ArrowDataTransferHorizontalIcon} size={14} />
                      <span>{t('work.moveTo')}</span>
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="w-52">
                      <DropdownMenuGroup>
                        <DropdownMenuLabel>{t('work.moveTo')}</DropdownMenuLabel>
                        {moveTargets.map((target) => (
                          <DropdownMenuItem
                            key={target.hostId ?? 'self'}
                            onClick={() => onMove(target.hostId)}
                          >
                            <span className="truncate">{target.name}</span>
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuGroup>
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                )}
                {onCopy && (
                  <DropdownMenuItem onClick={onCopy}>
                    <Glyph icon={Copy01Icon} size={14} />
                    <span>{t('work.copyAsMySession')}</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuGroup>
              {onStop && (
                <>
                  {(onRetry || moveTargets || onCopy) && <DropdownMenuSeparator />}
                  <DropdownMenuItem variant="destructive" onClick={onStop}>
                    <Glyph icon={StopIcon} size={14} />
                    <span>{t('work.stop')}</span>
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <span className="mr-1 ml-0.5 size-6 shrink-0" />
        )}
      </div>
      {earlier && earlier.length > 0 && (
        <div className="mb-1 ml-6.5 flex flex-col border-l border-(--border-subtle) pl-2">
          {earlier.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={!item.sessionId}
              onClick={() => open(item)}
              className="flex min-w-0 items-center gap-1.5 rounded-sm px-1 py-0.5 text-left text-caption text-tertiary transition-colors hover:text-secondary disabled:cursor-default"
            >
              <span className="shrink-0 tabular-nums">
                {t('work.attempt', { count: item.attempt ?? 1 })}
              </span>
              <span aria-hidden>·</span>
              <span className="min-w-0 truncate">{item.title}</span>
              <span className="ml-auto shrink-0">{t('work.superseded')}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function MemoryTab({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const home = useBotsStore((s) => s.homes?.[bot.id] ?? null)
  const memoryChanges = useMemoryChanges(home)
  const [entries, setEntries] = useState<MemoryEntry[]>([])
  const [query, setQuery] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)

  const loadEntries = useCallback(async () => {
    try {
      const list = await host('memory.list', { scope: { layer: 'bot', botId: bot.id } })
      setEntries(list)
    } catch {
      setEntries([])
    }
  }, [bot.id])

  useEffect(() => {
    let cancelled = false
    host('memory.list', { scope: { layer: 'bot', botId: bot.id } })
      .then((list) => {
        if (!cancelled) setEntries(list)
      })
      .catch(() => {
        if (!cancelled) setEntries([])
      })
    return () => {
      cancelled = true
    }
  }, [bot.id, home, memoryChanges])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return entries
    return entries.filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.body.toLowerCase().includes(q),
    )
  }, [entries, query])

  const addEntry = async () => {
    if (!title.trim()) return
    setSaving(true)
    try {
      await host('memory.save', {
        scope: { layer: 'bot', botId: bot.id },
        id: null,
        draft: { title: title.trim(), description: description.trim(), body: body.trim() },
      })
      setTitle('')
      setDescription('')
      setBody('')
      setAdding(false)
      await loadEntries()
      await useBotsStore.getState().load(home)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setSaving(false)
    }
  }

  const removeEntry = async (id: string) => {
    try {
      await host('memory.remove', { scope: { layer: 'bot', botId: bot.id }, id })
      await loadEntries()
      await useBotsStore.getState().load(home)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    }
  }

  return (
    <PaneBody>
      <PaneContext
        tools={
          <>
            <PanelButton
              size="icon-xs"
              label={t('memory.search')}
              pressed={searchOpen}
              onClick={() => setSearchOpen((v) => !v)}
            >
              <PaneIcon icon={Search01Icon} size={13} />
            </PanelButton>
            <PanelButton
              size="icon-xs"
              label={t('memory.add')}
              pressed={adding}
              onClick={() => setAdding((v) => !v)}
            >
              <PaneIcon icon={Add01Icon} size={13} />
            </PanelButton>
          </>
        }
      >
        <div className="kp-ctx__place">
          <b className="tabular-nums">{t('memory.count', { count: entries.length })}</b>
          <span aria-hidden className="text-(--text-disabled)">
            ·
          </span>
          <span>{t('memory.layer')}</span>
        </div>
      </PaneContext>

      {filtered.length === 0 && !adding && !searchOpen && !query ? (
        <PaneEmpty
          icon={
            <span className="grid size-9 place-items-center rounded-[10px] bg-(--bg-hover) text-tertiary">
              <PaneIcon icon={BulbIcon} size={17} />
            </span>
          }
          title={t('memory.emptyTitle')}
          text={t('memory.empty')}
        >
          <div className="mt-3">
            <Button type="button" size="sm" variant="secondary" onClick={() => setAdding(true)}>
              {t('memory.add')}
            </Button>
          </div>
        </PaneEmpty>
      ) : (
        <div className="kp-body overflow-y-auto p-3.5">
          <div className="flex flex-col gap-3">
            {searchOpen && (
              <div className="relative">
                <Glyph
                  icon={Search01Icon}
                  size={13}
                  className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-tertiary"
                />
                <input
                  type="search"
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('memory.search')}
                  className="h-8 w-full rounded-lg border border-(--border-subtle) bg-(--bg-surface) pr-2.5 pl-8 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
              </div>
            )}

            {adding && (
              <div className="flex flex-col gap-2 rounded-card border border-(--border-default) bg-(--bg-surface) p-3">
                <input
                  type="text"
                  autoFocus
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t('memory.fieldTitle')}
                  className="h-8 rounded-md border border-(--border-default) bg-(--bg-app) px-2.5 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t('memory.fieldDescription')}
                  className="h-8 rounded-md border border-(--border-default) bg-(--bg-app) px-2.5 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
                <textarea
                  rows={3}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                  placeholder={t('memory.fieldBody')}
                  className="resize-y rounded-md border border-(--border-default) bg-(--bg-app) p-2 text-caption text-primary focus:border-(--focus) focus:outline-none"
                />
                <div className="flex justify-end gap-1.5">
                  <Button type="button" variant="ghost" size="xs" onClick={() => setAdding(false)}>
                    {t('work.cancel')}
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    disabled={!title.trim() || saving}
                    onClick={() => void addEntry()}
                  >
                    {t('memory.save')}
                  </Button>
                </div>
              </div>
            )}

            {filtered.length === 0 ? (
              <PaneEmpty
                className="py-10"
                title={t('memory.emptyTitle')}
                text={t('memory.empty')}
              />
            ) : (
              <div className={GROUP_BOX}>
                {filtered.map((entry) => {
                  const isOpen = expandedId === entry.id || filtered.length === 1
                  return (
                    <div key={entry.id}>
                      <div className="flex items-center gap-2 px-3 py-2.5 transition-colors hover:bg-(--bg-hover)/60">
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedId((cur) => (cur === entry.id ? null : entry.id))
                          }
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="truncate text-[13px] font-medium text-primary">
                            {entry.title}
                          </div>
                          {entry.description && (
                            <div className="mt-0.5 truncate text-[12px] text-tertiary">
                              {entry.description}
                            </div>
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={t('memory.delete')}
                          onClick={() => void removeEntry(entry.id)}
                          className="grid size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-(--danger-tint) hover:text-danger"
                        >
                          <Glyph icon={Delete02Icon} size={13} />
                        </button>
                      </div>
                      {isOpen && entry.body && (
                        <div
                          data-selectable=""
                          className="border-t border-(--border-subtle) bg-(--bg-hover)/45 px-3 py-2.5 text-[12px] text-secondary"
                        >
                          <Markdown
                            markdown={entry.body}
                            className="text-[12px] leading-relaxed [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_h1]:text-[13.5px] [&_h2]:text-[13px] [&_h3]:text-[12.5px]"
                          />
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </PaneBody>
  )
}
