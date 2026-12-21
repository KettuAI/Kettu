// The Routines page: the routines that are on and those that are off, each group a card of rows
// with their schedule, agent, live running actions, duplicate and status; with none yet, examples
// to start from.

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Calendar03Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  Copy01Icon,
  MoreHorizontalIcon,
  PlayIcon,
  PlusSignIcon,
  StopCircleIcon,
  Tick02Icon,
  TickDouble02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import { newRoutineDraftKey } from '@shared/routine-new-draft'
import { resolveRoutineBot, routineBotHostsToLoad, scopedRoutineBotId } from '@shared/routine-bot'
import {
  countRoutinesByOwnership,
  filterRoutinesByOwnership,
  type RoutineOwnershipFilter,
  type RoutineView,
} from '@shared/routines'
import { Dropdown, Icon, SectionHead } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { basename, mediumAgo } from '@renderer/lib/format'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { isMac } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, useOtherHosts } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { clearNewRoutineDraft, useRoutinesStore } from '@renderer/stores/routines'
import { ONLINE_HOSTS, openRoutine, returnedTo, useViewStore } from '@renderer/stores/view'
import {
  useActiveHostWorkspace,
  useHostAway,
  useHostName,
  useNamesHosts,
} from '@renderer/stores/window-host'
import { duplicateRoutine, openActiveRun, openLastRun } from './actions'
import { DeleteRoutineDialog } from './delete-routine-dialog'
import { ROUTINE_EXAMPLES, routineExample, type RoutineExampleId } from './examples'
import { Notice, SettingsStyles, Toggle } from './kit'
import {
  lastRunCell,
  offRoutines,
  onRoutines,
  pauseNotice,
  routineProject,
  routineUnseenCount,
  routineUnseenKind,
  rowDescription,
  runDay,
  runStatus,
  scheduleWords,
  sinceTime,
  untilTime,
  type LastRunCell,
  type RoutineUnseenKind,
} from './model'
import { routineMenu } from './menu-items'
import { RoutineMenuItems } from './routine-menu'
import { RunAnnouncements } from './run-history'
import { RunningBadge } from './run-mark'
import { useWindowRoutines } from './window-routines'

/** 记忆例程列表页的滚动位置，供详情页返回或从其他会话切回时恢复。 */
let listScrollTop = 0
const EMPTY_BOTS: Readonly<Record<string, never>> = {}

export default function RoutinesPage() {
  const { t } = useTranslation('routines')
  const { routines, read, hostId, away } = useWindowRoutines()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const activeWorkspace = useActiveHostWorkspace()
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const resetSeq = useViewStore((s) => s.sidebarResetSeq.routines)
  const scroller = useRef<HTMLDivElement>(null)
  const prevResetSeqRef = useRef(resetSeq)
  // An away host's list is what was last read; why its reads fail is the notice above it.
  const loaded = read.loaded || away
  const problem = away ? null : read.problem
  const loadError = away ? null : read.error
  const [error, setError] = useState<string | null>(null)
  const [active, setActive] = useState<string | null>(null)
  const [deleting, setDeleting] = useState<string | null>(null)
  const [markingAll, setMarkingAll] = useState(false)
  const [ownerFilter, setOwnerFilter] = useState<RoutineOwnershipFilter>('all')

  useEffect(() => {
    if (!useRoutinesStore.getState().loaded) void useRoutinesStore.getState().load()
  }, [])

  const otherHostsList = useOtherHosts()
  const botHostsDep = useMemo(() => {
    const offlineHosts = new Set(
      otherHostsList.filter((item) => isAway(item.connection)).map((item) => item.id),
    )
    const targets = routineBotHostsToLoad({
      windowHostId: hostId,
      windowHostAway: away,
      routines,
      hostOfRoutine: routineHost,
      isHostOffline: (id) => offlineHosts.has(id),
    })
    return targets.length === 0 ? null : targets.map((id) => id ?? '').join('\0')
  }, [hostId, away, routines, otherHostsList])

  useEffect(() => {
    if (botHostsDep === null) return
    const state = useBotsStore.getState()
    for (const key of botHostsDep.split('\0')) {
      if (key in state.loadedHosts || key in state.loadingHosts) continue
      void state.load(key === '' ? null : key)
    }
  }, [botHostsDep])

  // 从详情页返回或从其他会话切回例程列表时恢复滚动位置。
  useLayoutEffect(() => {
    const view = scroller.current
    if (!view || !loaded) return
    if (returnedTo({ kind: 'routines' })) {
      view.scrollTo({ top: listScrollTop })
    }
  }, [loaded])

  // 在列表页再次点击侧边栏「例程」入口时滚回顶部。
  useEffect(() => {
    if (resetSeq === prevResetSeqRef.current) return
    prevResetSeqRef.current = resetSeq
    listScrollTop = 0
    scroller.current?.scrollTo({ top: 0 })
  }, [resetSeq])

  const rowHost = (routine: RoutineView): string | null =>
    namesHosts && hostId === undefined ? hostName(routineHost(routine.id)) : null

  const ownerCounts = useMemo(() => countRoutinesByOwnership(routines), [routines])
  const filteredRoutines = useMemo(
    () => filterRoutinesByOwnership(routines, ownerFilter),
    [routines, ownerFilter],
  )

  // On first, those that need the user leading, then Off, which the rows' dimming tells apart.
  const on = useMemo(() => onRoutines(filteredRoutines), [filteredRoutines])
  const off = useMemo(() => offRoutines(filteredRoutines), [filteredRoutines])
  const all = useMemo(() => [...on, ...off], [on, off])
  const unreadIds = useMemo(
    () =>
      routines
        .filter((routine) => routineUnseenKind(routine) !== null)
        .map((routine) => routine.id),
    [routines],
  )
  const tabStop = active && all.some((routine) => routine.id === active) ? active : all[0]?.id
  // With nothing to list, the empty state holds the one New routine; with a notice, the header.
  const empty = loaded && routines.length === 0 && !problem && !loadError && !away
  const filterEmpty = loaded && routines.length > 0 && all.length === 0 && !away

  const target = useRoutinesStore((s) => (deleting ? s.byId[deleting] : undefined))

  const runNow = (routine: RoutineView) => {
    setError(null)
    useRoutinesStore
      .getState()
      .runNow(routine.id)
      .catch((failure: unknown) => setError(errorMessage(failure)))
  }

  const markAllRead = () => {
    if (markingAll || unreadIds.length === 0) return
    setError(null)
    setMarkingAll(true)
    useRoutinesStore
      .getState()
      .markAllSeen(unreadIds)
      .catch((failure: unknown) => setError(errorMessage(failure)))
      .finally(() => setMarkingAll(false))
  }

  const notices: ReactNode[] = []
  if (problem) {
    notices.push(
      <Notice
        key="problem"
        tone="red"
        mark={<Icon icon={Alert02Icon} size={16} />}
        title={t('page.unreadableTitle')}
      >
        {problem.backup
          ? t('page.unreadable', { backup: basename(problem.backup) })
          : t('page.unreadableGone')}
      </Notice>,
    )
  }
  if (loadError) {
    notices.push(
      <Notice
        key="load"
        tone="red"
        mark={<Icon icon={Alert02Icon} size={16} />}
        title={t('page.loadFailed')}
        action={
          <Button
            size="md"
            variant="secondary"
            onClick={() => void useRoutinesStore.getState().load(hostId ?? null)}
          >
            {t('page.retry')}
          </Button>
        }
      >
        {loadError}
      </Notice>,
    )
  }
  if (error) {
    notices.push(
      <Notice key="error" tone="red" mark={<Icon icon={Alert02Icon} size={16} />}>
        {error}
      </Notice>,
    )
  }

  const group = (label: string, list: RoutineView[]) => (
    <RoutineGroup label={label} count={list.length}>
      {list.map((routine) => (
        <RoutineRow
          key={routine.id}
          routine={routine}
          host={rowHost(routine)}
          tabbable={routine.id === tabStop}
          onFocus={() => setActive(routine.id)}
          onRunNow={() => runNow(routine)}
          onDelete={() => setDeleting(routine.id)}
          onError={setError}
        />
      ))}
    </RoutineGroup>
  )

  let body: ReactNode = null
  if (!loaded) {
    body = <LoadingGroup />
  } else if (empty) {
    body = <Examples hostId={hostId} />
  } else if (filterEmpty) {
    body = (
      <div className="ui-sg-card k-rpage__filter-empty">
        <b>
          {t(
            ownerFilter === 'bot' ? 'page.filterEmptyBotTitle' : 'page.filterEmptyStandaloneTitle',
          )}
        </b>
        <p>
          {t(ownerFilter === 'bot' ? 'page.filterEmptyBotHint' : 'page.filterEmptyStandaloneHint')}
        </p>
      </div>
    )
  } else if (all.length > 0) {
    body = (
      <div onKeyDown={moveRowFocus}>
        {on.length > 0 && group(t('state.on'), on)}
        {off.length > 0 && group(t('state.off'), off)}
      </div>
    )
  }

  return (
    <div
      ref={scroller}
      className="k-scroll"
      onScroll={(event) => {
        listScrollTop = event.currentTarget.scrollTop
      }}
    >
      <SettingsStyles />
      <div aria-hidden className="k-drag app-region-drag" />
      <div className="ui-as-page k-rpage">
        <RunAnnouncements />
        <header className="k-rpage__head">
          <span>
            <h1 className="ui-as-page-title">{t('page.title')}</h1>
            <p className="ui-as-page-sub">
              {!namesHosts
                ? t('page.description')
                : hostId === undefined
                  ? activeWorkspace
                    ? t('page.descriptionOn', { host: activeWorkspace.name })
                    : t(
                        hostFilter === ONLINE_HOSTS
                          ? 'page.descriptionOnline'
                          : 'page.descriptionAll',
                      )
                  : hostId === null
                    ? t(isMac ? 'page.descriptionThisMac' : 'page.descriptionThisComputer')
                    : t('page.descriptionOn', { host: hostName(hostId) })}
            </p>
          </span>
          {!empty && !away && (
            <span className="k-rpage__head-actions">
              {unreadIds.length > 0 && (
                <Button
                  size="md"
                  variant="secondary"
                  icon={<Icon icon={TickDouble02Icon} size={15} />}
                  disabled={markingAll}
                  onClick={markAllRead}
                >
                  {t('page.markAllRead')}
                </Button>
              )}
              <Button
                size="md"
                icon={<Icon icon={PlusSignIcon} size={15} />}
                onClick={() => {
                  clearNewRoutineDraft(newRoutineDraftKey({ fixedHost: hostId }))
                  openRoutine(null)
                }}
              >
                {t('page.new')}
              </Button>
            </span>
          )}
        </header>
        <WindowHostAway read={read.read} className="mt-4" />
        {notices.length > 0 && <div className="k-rpage__notices">{notices}</div>}
        <AwayContent away={away}>
          {loaded && routines.length > 0 && (
            <div className="k-rpage__filter">
              <SegmentedControl<RoutineOwnershipFilter>
                size="sm"
                variant="tray"
                aria-label={t('page.filterLabel')}
                value={ownerFilter}
                onChange={setOwnerFilter}
                options={[
                  { value: 'all', label: t('page.filterAll'), count: ownerCounts.all },
                  {
                    value: 'standalone',
                    label: t('page.filterStandalone'),
                    count: ownerCounts.standalone,
                  },
                  { value: 'bot', label: t('page.filterBot'), count: ownerCounts.bot },
                ]}
              />
            </div>
          )}
          {body}
          {loaded && routines.length > 0 && (
            <p className="ui-sg-hint k-rpage__foot">{t('page.footnote')}</p>
          )}
        </AwayContent>
      </div>
      {target && (
        <DeleteRoutineDialog
          routine={target}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null)
          }}
        />
      )}
    </div>
  )
}

/** A group's head with its count, then its card of routine rows. */
function RoutineGroup({
  label,
  count,
  children,
}: {
  label: string
  count: number
  children: ReactNode
}) {
  return (
    <section aria-label={label}>
      <SectionHead title={label} count={count} />
      <div role="list" aria-label={label} className="ui-sg-card k-rcard">
        {children}
      </div>
    </section>
  )
}

function RoutineRow({
  routine,
  host,
  tabbable,
  onFocus,
  onRunNow,
  onDelete,
  onError,
}: {
  routine: RoutineView
  /** The routine's host by name, while the page lists every host's. */
  host: string | null
  tabbable: boolean
  onFocus: () => void
  onRunNow: () => void
  onDelete: () => void
  onError: (message: string | null) => void
}) {
  const { t } = useTranslation('routines')
  const { t: tBots } = useTranslation('bots')
  const routineOn = routineHost(routine.id)
  const routineHostOffline = useHostAway(routineOn) !== null
  const projects = useProjectsStore((s) => s.projects)
  const id = useId()
  const more = useRef<HTMLSpanElement>(null)
  const [contextOpen, setContextOpen] = useState(false)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)
  const [openingRun, setOpeningRun] = useState(false)
  const [openingLastRun, setOpeningLastRun] = useState(false)
  const [markingSeen, setMarkingSeen] = useState(false)
  const now = useNow()
  const project = routineProject(routine, projects)
  const name = routine.name
  const schedule = scheduleWords(routine.trigger.schedule)
  // Resolve the Bot strictly on the routine's own host; remote Bots are keyed by `kettu-host:<hostId>:<rawId>`.
  const scopedBotId = scopedRoutineBotId(routineOn, routine.botId)
  const botEntry = useBotsStore((s) => (scopedBotId ? s.byId[scopedBotId] : undefined))
  const botEntryHome = useBotsStore((s) =>
    scopedBotId && Object.hasOwn(s.homes, scopedBotId) ? s.homes[scopedBotId] : undefined,
  )
  const botsLoaded = useBotsStore((s) => (scopedBotId ? (routineOn ?? '') in s.loadedHosts : false))
  const botsLoading = useBotsStore((s) =>
    scopedBotId ? (routineOn ?? '') in s.loadingHosts : false,
  )
  const botsError = useBotsStore((s) =>
    scopedBotId ? (routineOn === null ? s.error !== null : routineOn in s.remoteErrors) : false,
  )
  const resolvedBot = resolveRoutineBot({
    hostId: routineOn,
    botId: routine.botId,
    byId: scopedBotId && botEntry ? { [scopedBotId]: botEntry } : EMPTY_BOTS,
    ...(scopedBotId && botEntryHome !== undefined
      ? { homes: { [scopedBotId]: botEntryHome } }
      : {}),
    botsLoaded,
    botsLoading,
    botsError,
    hostOffline: routineHostOffline,
  })
  const bot = resolvedBot.bot
  const effectiveAgentId = bot && routine.inheritBotAgent ? bot.agentId : routine.agentId
  const agent = agentName(effectiveAgentId, routineOn)
  const projectName =
    project?.name ??
    (routine.projectPath === null
      ? bot
        ? t('routine.botWorkspace', { name: bot.name })
        : t('routine.noProject')
      : basename(routine.projectPath))
  const cell = lastRunCell(routine)
  const activeRun = routine.activeRun
  const stopping = !!activeRun && stoppingRunId === activeRun.id
  const hasActiveBadge =
    cell.kind === 'running' || cell.kind === 'waiting' || cell.kind === 'queued'
  const unseenKind = routineUnseenKind(routine)
  const unseenCount = routineUnseenCount(routine)
  const unseenLabel =
    unseenKind === 'failed'
      ? t('row.unseenFailed', { count: routine.unseen.failed })
      : unseenKind === 'ended'
        ? t('row.unseenResult', { count: unseenCount })
        : null
  const nextAt =
    cell.kind === 'failed' || cell.kind === 'succeeded' || cell.kind === 'ended'
      ? cell.nextAt
      : null

  const toggle = (enabled: boolean) => {
    onError(null)
    useRoutinesStore
      .getState()
      .update(routine.id, { enabled })
      .catch((error: unknown) => onError(errorMessage(error)))
  }
  const open = () => openRoutine(routine.id)
  const duplicate = () => duplicateRoutine(routine)
  const markRead = () => {
    if (!unseenKind || markingSeen) return
    onError(null)
    setMarkingSeen(true)
    useRoutinesStore
      .getState()
      .markSeen(routine.id)
      .catch((error: unknown) => onError(errorMessage(error)))
      .finally(() => setMarkingSeen(false))
  }
  const viewRun = () => {
    if (!activeRun?.sessionId || openingRun) return
    onError(null)
    setOpeningRun(true)
    openActiveRun(routine)
      .catch((error: unknown) => onError(errorMessage(error)))
      .finally(() => setOpeningRun(false))
  }
  const viewLastRun = () => {
    if (!routine.lastRun?.sessionId || openingLastRun) return
    onError(null)
    setOpeningLastRun(true)
    openLastRun(routine)
      .catch((error: unknown) => onError(errorMessage(error)))
      .finally(() => setOpeningLastRun(false))
  }
  const stopRun = () => {
    if (!activeRun || stopping) return
    onError(null)
    setStoppingRunId(activeRun.id)
    useRoutinesStore
      .getState()
      .cancelRun(routine.id, activeRun.id)
      .catch((error: unknown) => {
        setStoppingRunId(null)
        onError(errorMessage(error))
      })
  }

  const describedBy =
    !hasActiveBadge && nextAt !== null
      ? `${id}-line ${id}-schedule ${id}-agent ${id}-status ${id}-next`
      : `${id}-line ${id}-schedule ${id}-agent ${id}-status`

  return (
    <ContextMenu onOpenChange={setContextOpen}>
      <div
        role="listitem"
        className="k-rrow"
        data-off={!routine.enabled || undefined}
        data-active={activeRun ? activeRun.status : undefined}
        data-unseen={unseenKind ?? undefined}
      >
        <ContextMenuTrigger
          render={
            <button
              type="button"
              className="k-rrow__open"
              data-routine-row=""
              data-held={contextOpen || undefined}
              tabIndex={tabbable ? 0 : -1}
              aria-label={t('page.open', { name })}
              aria-describedby={describedBy}
              onClick={open}
              onFocus={onFocus}
              onKeyDown={(event) => {
                // The context menu key opens the row's More menu, for the keyboard.
                if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                  event.preventDefault()
                  more.current?.querySelector('button')?.click()
                } else if (event.key === 'Enter' || event.key === ' ') {
                  // The trigger takes the key before the button activates itself.
                  event.preventDefault()
                  open()
                }
              }}
            />
          }
        />
        <div className="k-rrow__top">
          <span className="k-rrow__title">
            {unseenKind && unseenLabel && (
              <span
                role="img"
                data-kettu-slot="status-dot"
                data-status={unseenKind === 'failed' ? 'error' : 'unread'}
                className="k-rrow__unread-dot"
                aria-label={unseenLabel}
                title={unseenLabel}
              />
            )}
            <b>{name}</b>
            {cell.kind === 'running' && (
              <span id={`${id}-status`} className="k-rrow__badge-wrap">
                <RunningBadge status={cell.status} since={cell.since} />
              </span>
            )}
            {cell.kind === 'waiting' && (
              <span id={`${id}-status`} className="k-run-badge" data-tone="amber">
                <span aria-hidden data-kettu-slot="status-dot" className="k-rs__dot" />
                <span className="k-run-badge__text">
                  {cell.since === null
                    ? t('state.waiting')
                    : t('row.waitingSince', { time: sinceTime(cell.since, now) })}
                </span>
              </span>
            )}
            {cell.kind === 'queued' && (
              <span id={`${id}-status`} className="k-run-badge" data-tone="faint">
                <span className="k-run-badge__text">{t('state.queued')}</span>
              </span>
            )}
            {!hasActiveBadge && unseenKind && unseenLabel && (
              <span className="k-run-badge" data-tone={unseenKind === 'failed' ? 'red' : 'unread'}>
                <span className="k-run-badge__text">{unseenLabel}</span>
              </span>
            )}
          </span>
          <span className="k-rrow__actions">
            {unseenKind && (
              <Button
                size="sm"
                variant="secondary"
                tabIndex={tabbable ? 0 : -1}
                icon={<Icon icon={Tick02Icon} size={13} />}
                disabled={markingSeen}
                onClick={markRead}
              >
                {t('routine.markRead')}
              </Button>
            )}
            {activeRun ? (
              <>
                {(activeRun.status !== 'queued' || activeRun.sessionId) && (
                  <Button
                    size="sm"
                    variant="secondary"
                    tabIndex={tabbable ? 0 : -1}
                    iconRight={<Icon icon={ArrowUpRight01Icon} size={13} />}
                    disabled={!activeRun.sessionId || openingRun}
                    onClick={viewRun}
                  >
                    {t('routine.viewRunningSession')}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="secondary"
                  className="k-routine-stop"
                  tabIndex={tabbable ? 0 : -1}
                  icon={
                    stopping ? (
                      <TurnDots phase="working" className="text-current" />
                    ) : (
                      <Icon icon={StopCircleIcon} size={13} />
                    )
                  }
                  disabled={stopping}
                  onClick={stopRun}
                >
                  {t(stopping ? 'routine.stoppingRun' : 'routine.stopRun')}
                </Button>
              </>
            ) : (
              <Button
                size="sm"
                variant="secondary"
                tabIndex={tabbable ? 0 : -1}
                icon={<Icon icon={PlayIcon} size={13} />}
                onClick={onRunNow}
              >
                {t('routine.runNow')}
              </Button>
            )}
            <Button
              size="sm"
              variant="secondary"
              tabIndex={tabbable ? 0 : -1}
              icon={<Icon icon={Copy01Icon} size={13} />}
              onClick={duplicate}
            >
              {t('routine.duplicate')}
            </Button>
            <span ref={more} className="k-rrow__more">
              <Dropdown
                align="end"
                items={routineMenu(routine, t, {
                  onOpen: open,
                  onMarkRead: unseenKind ? markRead : undefined,
                  onViewRun: viewRun,
                  onViewLastRun: routine.lastRun?.sessionId ? viewLastRun : undefined,
                  onStopRun: stopRun,
                  onRunNow,
                  onDuplicate: duplicate,
                  onToggle: toggle,
                  onDelete,
                })}
                trigger={({ open: shown, toggle: flip }) => (
                  <button
                    type="button"
                    className="ui-as-icon-btn"
                    tabIndex={-1}
                    aria-label={t('routine.more')}
                    aria-haspopup="menu"
                    aria-expanded={shown}
                    onClick={flip}
                  >
                    <Icon icon={MoreHorizontalIcon} size={16} />
                  </button>
                )}
              />
            </span>
            <span className="k-rrow__switch">
              <Toggle
                on={routine.enabled}
                tabIndex={tabbable ? 0 : -1}
                label={t(routine.enabled ? 'page.switchOff' : 'page.switchOn', { name })}
                onChange={toggle}
              />
            </span>
          </span>
        </div>
        <div className="k-rrow__details">
          <small id={`${id}-line`} className="k-rrow__desc">
            {host === null
              ? rowDescription(routine, projectName)
              : t('row.onHost', { host, line: rowDescription(routine, projectName) })}
          </small>
          <div className="k-rrow__meta">
            <span id={`${id}-schedule`} className="k-rrow__meta-item">
              <Icon icon={Calendar03Icon} size={12} />
              <span>{schedule}</span>
            </span>
            {routine.botId && (
              <>
                <span aria-hidden className="k-rrow__sep">
                  ·
                </span>
                <span className="k-rrow__meta-item k-rrow__bot">
                  {bot ? (
                    <>
                      <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={14} />
                      <span className="k-rrow__bot-name">{bot.name}</span>
                      <span className="k-rrow__bot-handle">@{bot.handle}</span>
                    </>
                  ) : (
                    <span>
                      {resolvedBot.missingBot ? t('row.missingBot') : tBots('work.botFallback')}
                    </span>
                  )}
                </span>
              </>
            )}
            <span aria-hidden className="k-rrow__sep">
              ·
            </span>
            <span className="k-rrow__meta-item k-rrow__agent">
              <AgentMark agent={effectiveAgentId} size={13} hostId={routineOn} />
              <span id={`${id}-agent`}>{agent}</span>
            </span>
            {!hasActiveBadge && (
              <>
                <span aria-hidden className="k-rrow__sep">
                  ·
                </span>
                <span id={`${id}-status`} className="k-rrow__meta-status">
                  <StatusCell routine={routine} cell={cell} now={now} unseenKind={unseenKind} />
                </span>
                {nextAt !== null && (
                  <>
                    <span aria-hidden className="k-rrow__sep">
                      ·
                    </span>
                    <span id={`${id}-next`} className="k-rrow__meta-status">
                      <NextRunCell at={nextAt} now={now} />
                    </span>
                  </>
                )}
              </>
            )}
          </div>
        </div>
      </div>
      <ContextMenuContent side="bottom" align="start">
        <RoutineMenuItems
          routine={routine}
          onOpen={open}
          onMarkRead={unseenKind ? markRead : undefined}
          onViewRun={viewRun}
          onViewLastRun={routine.lastRun?.sessionId ? viewLastRun : undefined}
          onStopRun={stopRun}
          onRunNow={onRunNow}
          onDuplicate={duplicate}
          onToggle={toggle}
          onDelete={onDelete}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** Next scheduled run summary rendered in the row's metadata strip. */
function NextRunCell({ at, now }: { at: number; now: number }) {
  const { t } = useTranslation('routines')
  return (
    <span className="k-rs" data-tone="muted">
      <span className="k-rs__text">
        <Trans
          t={t}
          i18nKey="row.nextLabelRich"
          values={{ when: runDay(at, now), away: untilTime(at, now) }}
          components={{ away: <span className="k-rs__away" /> }}
        />
      </span>
    </span>
  )
}

/** The non-active status summary in the row's metadata strip: pause, failure, last or next run. */
function StatusCell({
  routine,
  cell,
  now,
  unseenKind,
}: {
  routine: RoutineView
  cell: Exclude<LastRunCell, { kind: 'running' | 'waiting' | 'queued' }>
  now: number
  unseenKind: RoutineUnseenKind | null
}) {
  const { t } = useTranslation('routines')
  switch (cell.kind) {
    case 'paused': {
      const text = t(cell.pause?.usedPercent === null ? 'row.pausedReached' : 'row.pausedNear')
      return (
        <Tooltip>
          <TooltipTrigger render={<span className="k-rs" data-tone="muted" data-tip="" />}>
            <Icon icon={Clock01Icon} size={13} />
            <span className="k-rs__text">{text}</span>
            {cell.pause && (
              <span className="sr-only">
                {pauseNotice(cell.pause, now, routineHost(routine.id))}
              </span>
            )}
          </TooltipTrigger>
          {cell.pause && (
            <TooltipContent className="max-w-80">
              {pauseNotice(cell.pause, now, routineHost(routine.id))}
            </TooltipContent>
          )}
        </Tooltip>
      )
    }
    case 'failed': {
      const timedOut = cell.run.status === 'timed_out'
      const text =
        cell.at === null
          ? t(timedOut ? 'row.lastTimedOut' : 'row.lastFailed')
          : t(timedOut ? 'row.lastTimedOutAt' : 'row.lastFailedAt', {
              ago: mediumAgo(cell.at, now),
            })
      return (
        <Tooltip>
          <TooltipTrigger render={<span className="k-rs" data-tone="red" data-tip="" />}>
            <Icon icon={Alert02Icon} size={13} />
            <span className="k-rs__text">{text}</span>
            <span className="sr-only">{runStatus(cell.run)}</span>
          </TooltipTrigger>
          <TooltipContent className="max-w-80">{runStatus(cell.run)}</TooltipContent>
        </Tooltip>
      )
    }
    case 'next':
      return <NextRunCell at={cell.at} now={now} />
    case 'succeeded':
      return (
        <span className="k-rs" data-tone={unseenKind === 'ended' ? 'green' : 'muted'}>
          <Icon icon={CheckmarkCircle02Icon} size={13} />
          <span className="k-rs__text">
            {cell.at === null
              ? t('row.lastSucceeded')
              : t('row.lastSucceededAt', { ago: mediumAgo(cell.at, now) })}
          </span>
        </span>
      )
    case 'ended': {
      const key =
        cell.status === 'cancelled'
          ? 'lastCancelled'
          : cell.status === 'interrupted'
            ? 'lastInterrupted'
            : 'lastSkipped'
      return (
        <span className="k-rs" data-tone={unseenKind ? undefined : 'faint'}>
          <span className="k-rs__text">
            {cell.at === null
              ? t(`row.${key}`)
              : t(`row.${key}At`, { ago: mediumAgo(cell.at, now) })}
          </span>
        </span>
      )
    }
    case 'done':
      return (
        <span className="k-rs" data-tone="muted">
          <Icon icon={CheckmarkCircle02Icon} size={13} />
          <span className="k-rs__text">{t('state.done')}</span>
        </span>
      )
    case 'never':
      return (
        <span className="k-rs" data-tone="faint">
          <span className="k-rs__text">{t('row.never')}</span>
        </span>
      )
  }
}

/** Rows at the rows' sizes, in a group's card, while the routines load. */
function LoadingGroup() {
  return (
    <div aria-hidden>
      <SectionHead title=" " />
      <div className="ui-sg-card k-rcard">
        {[0, 1, 2].map((i) => (
          <div key={i} className="k-rrow">
            <div className="k-rrow__top">
              <span className="k-bone" style={{ width: '32%', height: 12 }} />
              <span className="k-bone" style={{ width: 120, height: 22 }} />
            </div>
            <div className="k-rrow__details">
              <span className="k-bone" style={{ width: '58%', height: 9 }} />
              <span className="k-bone" style={{ width: '42%', height: 9 }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  )
}

/** A week of small dots, a few of them lit: the empty state's sketch of a schedule. */
function WeekDots() {
  return (
    <svg className="k-weekdots" viewBox="0 0 106 46" width="106" height="46" aria-hidden="true">
      {Array.from({ length: 7 }).flatMap((_, day) =>
        Array.from({ length: 3 }).map((__, hour) => {
          const lit = (hour === 0 && day < 5) || (hour === 2 && day === 4)
          return (
            <circle
              key={`${day}${hour}`}
              cx={8 + day * 15}
              cy={8 + hour * 15}
              r={lit ? 3.4 : 2.4}
              data-lit={lit || undefined}
            />
          )
        }),
      )}
    </svg>
  )
}

/** With no routines: what a routine is and New routine, then examples to start from. */
function Examples({ hostId }: { hostId: string | null | undefined }) {
  const { t } = useTranslation('routines')
  return (
    <>
      <div className="ui-sg-card k-rempty">
        <WeekDots />
        <b>{t('page.emptyTitle')}</b>
        <p>{t('page.emptyDescription')}</p>
        <Button
          size="md"
          icon={<Icon icon={PlusSignIcon} size={15} />}
          onClick={() => {
            clearNewRoutineDraft(newRoutineDraftKey({ fixedHost: hostId }))
            openRoutine(null)
          }}
        >
          {t('page.new')}
        </Button>
      </div>
      <SectionHead title={t('examples.heading')} />
      <p className="ui-sg-hint k-rex__hint">{t('examples.hint')}</p>
      <div className="k-rex">
        {ROUTINE_EXAMPLES.map((id, i) => (
          <ExampleCard key={id} id={id} index={i} />
        ))}
      </div>
    </>
  )
}

function ExampleCard({ id, index }: { id: RoutineExampleId; index: number }) {
  const { t } = useTranslation('routines')
  const example = routineExample(id)
  const level = t(`permission.level.${example.scope.level}.name`)
  return (
    <button
      type="button"
      aria-label={t('examples.open', { name: example.name })}
      onClick={() => openRoutine(null, { example: id })}
      className="ui-sg-card k-rex__card ui-as-rise"
      style={{ '--i': index } as CSSProperties}
    >
      <b>{example.name}</b>
      <p>{example.prompt}</p>
      <span className="k-rex__badges">
        <span className="ui-ss-badge">
          <Icon icon={Calendar03Icon} size={12} />
          {scheduleWords(example.schedule)}
        </span>
        <span className="ui-ss-badge">
          {example.scope.web ? t('examples.web', { level }) : level}
        </span>
      </span>
      <span aria-hidden className="k-rex__use">
        {t('examples.use')} <Icon icon={ArrowRight01Icon} size={13} />
      </span>
    </button>
  )
}

/** The page's rows are one Tab stop; the arrow keys move between them, across the groups. */
function moveRowFocus(event: KeyboardEvent<HTMLDivElement>): void {
  const target = event.target
  if (!(target instanceof HTMLElement) || !target.hasAttribute('data-routine-row')) return
  if (
    event.key !== 'ArrowDown' &&
    event.key !== 'ArrowUp' &&
    event.key !== 'Home' &&
    event.key !== 'End'
  )
    return
  const rows = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[data-routine-row]'))
  if (!rows.length) return
  const at = rows.indexOf(target)
  let next = at
  if (event.key === 'ArrowDown') next = at < 0 ? 0 : Math.min(rows.length - 1, at + 1)
  if (event.key === 'ArrowUp') next = at < 0 ? rows.length - 1 : Math.max(0, at - 1)
  if (event.key === 'Home') next = 0
  if (event.key === 'End') next = rows.length - 1
  event.preventDefault()
  rows[next]?.focus()
}
