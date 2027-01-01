// One routine on the Routines page as a card: who runs it and where, its name, when it runs next,
// its latest runs as a strip you can point at, and what its last run said. The cards of a row
// share their rows through a subgrid, so each part lines up across the row.

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  Alert02Icon,
  ArrowUpRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  MinusSignCircleIcon,
  MoreHorizontalIcon,
  PauseCircleIcon,
  PlayIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { resolveRoutineBot, scopedRoutineBotId } from '@shared/routine-bot'
import {
  FAILED_RUN_STATUSES,
  runSessionOf,
  type RoutineView,
  type RunDigest,
} from '@shared/routines'
import { Dropdown, Icon, SectionHead } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  buttonAction,
  buttonData,
  known,
  type PartButton,
} from '@renderer/features/theme-components/data'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { basename, mediumAgo, shortDuration } from '@renderer/lib/format'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useProjectsStore } from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import { openRoutine } from '@renderer/stores/view'
import { useHostAway, useHostName } from '@renderer/stores/window-host'
import { duplicateRoutine, openActiveRun, openLastRun, openRoutineRun } from './actions'
import { Toggle } from './kit'
import {
  clockTime,
  dayWord,
  lastEnded,
  nextProgress,
  owedNotice,
  pauseNotice,
  routineProject,
  routineState,
  routineUnseenCount,
  routineUnseenKind,
  runAt,
  runDay,
  runLine,
  runningFor,
  runWord,
  scheduleWords,
  stripRuns,
  stripSpan,
  stripVerdict,
  untilTime,
  type RoutineState,
} from './model'
import { routineMenu } from './menu-items'
import { RoutineMenuItems } from './routine-menu'
import { RunStrip, type StripPoint, type StripSlot } from './run-strip'
import './routine-cards.css'

const EMPTY_BOTS: Readonly<Record<string, never>> = {}

/** A group's head with its count, then its grid of cards. */
export function RoutineCardGroup({
  label,
  count,
  children,
}: {
  label: string
  count: number
  children: ReactNode
}) {
  return (
    <section aria-label={label} className="k-rk-group">
      <SectionHead title={label} count={count} />
      <div role="list" aria-label={label} className="k-rk-grid">
        {children}
      </div>
    </section>
  )
}

/** Cards at the cards' sizes while the routines load. */
export function RoutineCardsLoading() {
  return (
    <div aria-hidden className="k-rk-group">
      <SectionHead title=" " />
      <div className="k-rk-grid">
        {[0, 1, 2].map((i) => (
          <div key={i} className="ui-sg-card k-rk" data-loading="">
            <span className="k-bone" style={{ width: '46%', height: 10 }} />
            <span className="k-bone" style={{ width: '78%', height: 12 }} />
            <span className="k-bone" style={{ width: '38%', height: 16 }} />
            <span className="k-bone" style={{ width: '100%', height: 20 }} />
            <span className="k-bone" style={{ width: '64%', height: 10 }} />
          </div>
        ))}
      </div>
    </div>
  )
}

/** The glyph of a run's outcome, with the unseen dot when it is new. */
function RunGlyph({ run, unseen }: { run: RunDigest; unseen?: 'unread' | 'error' }) {
  const failed = FAILED_RUN_STATUSES.includes(run.status)
  const icon =
    run.status === 'succeeded'
      ? CheckmarkCircle02Icon
      : failed
        ? Alert02Icon
        : run.status === 'cancelled' || run.status === 'interrupted'
          ? CancelCircleIcon
          : MinusSignCircleIcon
  return (
    <span
      className="k-rk-glyph"
      data-tone={run.status === 'succeeded' ? 'ok' : failed ? 'bad' : 'quiet'}
    >
      <Icon icon={icon} size={14} />
      {unseen && (
        <span
          aria-hidden
          data-kettu-slot="status-dot"
          data-status={unseen}
          className="k-rk-glyph__dot"
        />
      )}
    </span>
  )
}

export function RoutineCard({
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
  const hostAway = useHostAway(routineOn) !== null
  const hostName = useHostName()
  const projects = useProjectsStore((s) => s.projects)
  const id = useId()
  const more = useRef<HTMLSpanElement>(null)
  const [contextOpen, setContextOpen] = useState(false)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)
  const [openingRun, setOpeningRun] = useState(false)
  const [markingSeen, setMarkingSeen] = useState(false)
  const now = useNow()
  const project = routineProject(routine, projects)
  const name = routine.name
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
    hostOffline: hostAway,
  })
  const bot = resolvedBot.bot
  const effectiveAgentId = bot && routine.inheritBotAgent ? bot.agentId : routine.agentId
  const agent = agentName(effectiveAgentId, routineOn)
  const projectName =
    project?.name ?? (routine.projectPath === null ? null : basename(routine.projectPath))
  const who = routine.botId
    ? (bot?.name ?? (resolvedBot.missingBot ? t('row.missingBot') : tBots('work.botFallback')))
    : agent
  const state = routineState(routine)
  const runs = stripRuns(routine)
  const last = lastEnded(routine, runs)
  const activeRun = routine.activeRun
  const stopping = !!activeRun && stoppingRunId === activeRun.id
  const unseenKind = routineUnseenKind(routine)
  const unseenCount = routineUnseenCount(routine)
  const unseenLabel =
    unseenKind === 'failed'
      ? t('row.unseenFailed', { count: routine.unseen.failed })
      : unseenKind === 'ended'
        ? t('row.unseenResult', { count: unseenCount })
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
    if (!runSessionOf(activeRun) || openingRun) return
    onError(null)
    setOpeningRun(true)
    openActiveRun(routine)
      .catch((error: unknown) => onError(errorMessage(error)))
      .finally(() => setOpeningRun(false))
  }
  const viewLastRun = () => {
    onError(null)
    openLastRun(routine).catch((error: unknown) => onError(errorMessage(error)))
  }
  const viewRunOf = (run: RunDigest) => {
    if (!runSessionOf(run)) return
    if (activeRun && run.id === activeRun.id) {
      viewRun()
      return
    }
    onError(null)
    openRoutineRun(routine, run).catch((error: unknown) => onError(errorMessage(error)))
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

  const nextAt = routine.nextRunAt
  const slot: StripSlot | null =
    state.kind === 'queued'
      ? { kind: 'queued', progress: 1 }
      : state.kind === 'paused' || state.kind === 'owed'
        ? { kind: 'paused', progress: 1 }
        : state.kind === 'off'
          ? { kind: 'off', progress: 0 }
          : nextAt !== null && state.kind !== 'done'
            ? { kind: 'next', progress: nextProgress(routine, runs, nextAt, now) }
            : null
  const verdict = stripVerdict(runs)

  const renderTip = (point: StripPoint): ReactNode => {
    if (point === 'slot') {
      return (
        <SlotTip state={state} routine={routine} now={now} onRunNow={onRunNow} hostId={routineOn} />
      )
    }
    const run = runs[point]
    if (!run) return null
    return (
      <RunTip
        run={run}
        agent={agent}
        now={now}
        stopping={stopping}
        onOpen={() => viewRunOf(run)}
        onRunAgain={onRunNow}
        onStop={stopRun}
      />
    )
  }

  const where = [
    host ?? (hostAway ? hostName(routineOn) : null),
    routine.targetSessionId
      ? t('target.cardWhere', { title: routine.target?.title.trim() || t('target.untitled') })
      : routine.botId && routine.projectPath === null
        ? null
        : (projectName ?? t('routine.noProject')),
  ]

  const mark = bot ? (
    <BotAvatar avatar={bot.avatar} name={bot.name} botId={bot.id} size={22} />
  ) : (
    <span aria-hidden className="k-rk__mark">
      <AgentMark agent={effectiveAgentId} size={14} hostId={routineOn} />
    </span>
  )
  const menu = (
    <Dropdown
      align="end"
      items={routineMenu(routine, t, {
        onOpen: open,
        onMarkRead: unseenKind ? markRead : undefined,
        onViewRun: viewRun,
        onViewLastRun: runSessionOf(routine.lastRun) ? viewLastRun : undefined,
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
          <Icon icon={MoreHorizontalIcon} size={15} />
        </button>
      )}
    />
  )
  const onSwitch = (
    <Toggle
      on={routine.enabled}
      tabIndex={tabbable ? 0 : -1}
      label={t(routine.enabled ? 'page.switchOff' : 'page.switchOn', { name })}
      onChange={toggle}
    />
  )
  const strip = (
    <RunStrip
      runs={runs}
      slot={slot}
      label={t('card.strip')}
      tabbable={tabbable}
      renderTip={renderTip}
      onOpen={(index) => {
        const run = runs[index]
        if (run) viewRunOf(run)
      }}
    />
  )
  const press = opensOnPress(open)
  const onMenuKey = (event: KeyboardEvent): boolean => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return false
    event.preventDefault()
    more.current?.querySelector('button')?.click()
    return true
  }
  const runButton: PartButton = { id: 'run', label: t('card.runNow'), run: onRunNow }
  const viewButton: PartButton = {
    id: 'view',
    label: t('card.openRun'),
    run: viewRun,
    off: !runSessionOf(activeRun) || openingRun,
  }
  const buttons =
    state.kind === 'next' || state.kind === 'paused' || state.kind === 'owed' || state.kind === 'on'
      ? [runButton]
      : state.kind === 'running' || state.kind === 'waiting'
        ? [viewButton]
        : []

  return (
    <ContextMenu onOpenChange={setContextOpen}>
      <ThemePart
        id="routines.card"
        draw={() => ({
          data: {
            name,
            who,
            ...known({
              project: where[1],
              host: where[0],
              progress: slot?.kind === 'next' ? slot.progress : null,
              span: runs.length > 0 ? stripSpan(runs, routine.state !== 'off', now) : null,
              verdict: verdictText(verdict, t),
              news: unseenLabel,
              noRuns: last ? null : t('card.noRuns'),
              noRunsHint: last ? null : t('card.neverHint'),
              last: last && {
                status: runWord(last),
                bad: FAILED_RUN_STATUSES.includes(last.status),
                ...known({ when: lastFacts(last, now).join(' · ') }),
                said: runLine(last) ?? '',
              },
            }),
            ...nextFacts(routine, state, now, routineOn, t),
            away: hostAway,
            on: routine.enabled,
            state: state.kind,
            runs: runs.map((run) => {
              const at = runAt(run)
              return {
                id: run.id,
                status: run.status,
                label: at === null ? runWord(run) : `${runDay(at, now)} · ${runWord(run)}`,
              }
            }),
            verdictTone:
              verdict.streak || verdict.failed > 0
                ? 'bad'
                : verdict.total > 0 && verdict.succeeded === verdict.total
                  ? 'ok'
                  : '',
            newsBad: unseenKind === 'failed',
            buttons: buttons.map(buttonData),
          },
          actions: {
            last: last && runSessionOf(last) ? () => viewRunOf(last) : undefined,
            toggle: () => toggle(!routine.enabled),
          },
          actionOf: (id) => {
            const run = runs.find((one) => one.id === id)
            return run
              ? runSessionOf(run)
                ? () => viewRunOf(run)
                : null
              : buttonAction(buttons)(id)
          },
          roving: !tabbable,
          parts: { mark, switch: onSwitch, strip, menu: <span ref={more}>{menu}</span> },
          root: {
            render: (
              <ContextMenuTrigger
                render={
                  <div
                    {...press}
                    data-routine-row=""
                    data-held={contextOpen || undefined}
                    tabIndex={tabbable ? 0 : -1}
                    aria-label={t('page.open', { name })}
                    onFocus={onFocus}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget || !onMenuKey(event))
                        press.onKeyDown(event)
                    }}
                  />
                }
              />
            ),
          },
        })}
      >
        <div
          role="listitem"
          className="ui-sg-card k-rk"
          data-off={routine.state === 'off' || undefined}
          data-active={activeRun ? activeRun.status : undefined}
          data-unseen={unseenKind ?? undefined}
        >
          <ContextMenuTrigger
            render={
              <button
                type="button"
                className="k-rk__open"
                data-routine-row=""
                data-held={contextOpen || undefined}
                tabIndex={tabbable ? 0 : -1}
                aria-label={t('page.open', { name })}
                aria-describedby={`${id}-who ${id}-next ${id}-last`}
                onClick={open}
                onFocus={onFocus}
                onKeyDown={(event) => {
                  if (onMenuKey(event)) return
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    open()
                  }
                }}
              />
            }
          />
          <div className="k-rk__top">
            {mark}
            <span id={`${id}-who`} className="k-rk__who">
              <b>{who}</b>
              {where.map((part, i) =>
                part === null ? null : (
                  <span
                    key={i}
                    className="k-rk__where"
                    data-host={i === 0 || undefined}
                    title={i === 0 ? part : undefined}
                  >
                    <span aria-hidden className="k-rk__sep">
                      ·
                    </span>
                    {i === 0 && hostAway ? (
                      <span className="k-rk__away">{t('card.offline', { host: part })}</span>
                    ) : (
                      <span>{part}</span>
                    )}
                  </span>
                ),
              )}
            </span>
            <span ref={more} className="k-rk__more">
              {menu}
            </span>
            <span className="k-rk__switch">{onSwitch}</span>
          </div>
          <h3 className="k-rk__name">{name}</h3>
          <div id={`${id}-next`} className="k-rk__next">
            <NextLine
              routine={routine}
              state={state}
              now={now}
              tabbable={tabbable}
              hostId={routineOn}
              onRunNow={onRunNow}
              onViewRun={viewRun}
              openingRun={openingRun}
            />
          </div>
          <div className="k-rk__runs">
            {strip}
            <div className="k-rk__caption">
              <span>{stripSpan(runs, routine.state !== 'off', now)}</span>
              {verdict.total > 0 && <Verdict verdict={verdict} />}
            </div>
          </div>
          <div id={`${id}-last`} className="k-rk__last">
            {last ? (
              <button
                type="button"
                className="k-rk__last-open"
                tabIndex={-1}
                disabled={!runSessionOf(last)}
                onClick={() => viewRunOf(last)}
              >
                <span className="k-rk__last-head">
                  <RunGlyph
                    run={last}
                    unseen={
                      last.seen
                        ? undefined
                        : FAILED_RUN_STATUSES.includes(last.status)
                          ? 'error'
                          : 'unread'
                    }
                  />
                  <b data-tone={FAILED_RUN_STATUSES.includes(last.status) ? 'bad' : undefined}>
                    {runWord(last)}
                  </b>
                  <span className="k-rk__last-meta">
                    {lastFacts(last, now)
                      .map((part) => ` · ${part}`)
                      .join('')}
                  </span>
                  {unseenLabel && (
                    <span
                      className="k-rk__pill"
                      data-tone={unseenKind === 'failed' ? 'bad' : 'new'}
                    >
                      {unseenLabel}
                    </span>
                  )}
                </span>
                <span className="k-rk__last-text">{runLine(last)}</span>
              </button>
            ) : (
              <span className="k-rk__last-open" data-empty="">
                <span className="k-rk__last-head">
                  <span className="k-rk-glyph" data-tone="quiet">
                    <span aria-hidden className="k-rk-glyph__ring" />
                  </span>
                  <b>{t('card.noRuns')}</b>
                </span>
                <span className="k-rk__last-text">{t('card.neverHint')}</span>
              </span>
            )}
          </div>
        </div>
      </ThemePart>
      <ContextMenuContent side="bottom" align="start">
        <RoutineMenuItems
          routine={routine}
          onOpen={open}
          onMarkRead={unseenKind ? markRead : undefined}
          onViewRun={viewRun}
          onViewLastRun={runSessionOf(routine.lastRun) ? viewLastRun : undefined}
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

/** When the latest run ended, and how long it took when it went well. */
const lastFacts = (last: RunDigest, now: number): string[] =>
  [
    runAt(last) === null ? null : mediumAgo(last.endedAt ?? runAt(last)!, now),
    last.endedAt !== null && !FAILED_RUN_STATUSES.includes(last.status)
      ? shortDuration(last.workingMs)
      : null,
  ].filter((part): part is string => !!part)

/** The strip's verdict in words, for a theme that draws the card. */
function verdictText(
  verdict: ReturnType<typeof stripVerdict>,
  t: TFunction<'routines'>,
): string | null {
  if (verdict.total === 0) return null
  if (verdict.streak) {
    return t(verdict.streak.timedOut ? 'card.streakTimedOut' : 'card.streak', {
      count: verdict.streak.count,
    })
  }
  if (verdict.succeeded === verdict.total) return t('card.allSucceeded')
  return [
    t('card.succeeded', { count: verdict.succeeded }),
    verdict.failed > 0
      ? t('card.failed', { count: verdict.failed })
      : verdict.skipped > 0
        ? t('card.skipped', { count: verdict.skipped })
        : null,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** What the card's line says of the next run or the one under way, in words. */
function nextFacts(
  routine: RoutineView,
  state: RoutineState,
  now: number,
  hostId: string | null,
  t: TFunction<'routines'>,
): { status: string; detail?: string; wait?: string; hint?: string } {
  const schedule = scheduleWords(routine.trigger.schedule)
  switch (state.kind) {
    case 'next':
      return {
        status: clockTime(state.at),
        detail: t('card.dayAndSchedule', { day: dayWord(state.at, now), schedule }),
        ...known({ wait: untilTime(state.at, now) }),
      }
    case 'waiting':
      return {
        status: t('card.waiting'),
        ...known({ detail: state.since === null ? null : runningFor(state.since, now) }),
      }
    case 'running':
      return {
        status: t(state.status === 'starting' ? 'card.starting' : 'card.running'),
        ...known({
          detail: state.since === null ? null : runningFor(state.since, now),
          hint:
            routine.nextRunAt === null
              ? null
              : t('card.nextThen', { when: runDay(routine.nextRunAt, now) }),
        }),
      }
    case 'queued':
      return { status: t('card.queued'), hint: t('card.queuedHint') }
    case 'paused':
      return {
        status: t('card.paused'),
        detail: schedule,
        ...known({
          wait: state.pause?.resetsAt
            ? t('card.resumesAt', { time: clockTime(state.pause.resetsAt) })
            : null,
          hint: state.pause && pauseNotice(state.pause, now, hostId),
        }),
      }
    case 'owed':
      return {
        status: t(`owed.${state.for}.title`),
        detail: schedule,
        hint: owedNotice(state, now, hostId),
      }
    default:
      return { status: t(`card.${state.kind}`), detail: schedule }
  }
}

/** The strip's verdict: a streak of failures, else the counts that matter. */
function Verdict({ verdict }: { verdict: ReturnType<typeof stripVerdict> }) {
  const { t } = useTranslation('routines')
  if (verdict.streak) {
    return (
      <span data-tone="bad">
        {t(verdict.streak.timedOut ? 'card.streakTimedOut' : 'card.streak', {
          count: verdict.streak.count,
        })}
      </span>
    )
  }
  if (verdict.failed > 0) {
    return (
      <span>
        {t('card.succeeded', { count: verdict.succeeded })} ·{' '}
        <span data-tone="bad">{t('card.failed', { count: verdict.failed })}</span>
      </span>
    )
  }
  if (verdict.skipped > 0) {
    return (
      <span>
        {t('card.succeeded', { count: verdict.succeeded })} ·{' '}
        {t('card.skipped', { count: verdict.skipped })}
      </span>
    )
  }
  if (verdict.succeeded === verdict.total) {
    return <span data-tone="ok">{t('card.allSucceeded')}</span>
  }
  return <span>{t('card.succeeded', { count: verdict.succeeded })}</span>
}

/** When it runs next on one line, or what it is doing; a countdown that turns into Run now. */
function NextLine({
  routine,
  state,
  now,
  tabbable,
  hostId,
  onRunNow,
  onViewRun,
  openingRun,
}: {
  routine: RoutineView
  state: RoutineState
  now: number
  tabbable: boolean
  hostId: string | null
  onRunNow: () => void
  onViewRun: () => void
  openingRun: boolean
}) {
  const { t } = useTranslation('routines')
  const schedule = scheduleWords(routine.trigger.schedule)
  const tab = tabbable ? 0 : -1
  const runNow = (
    <Button
      size="sm"
      variant="secondary"
      className="k-rk__go"
      tabIndex={tab}
      icon={<Icon icon={PlayIcon} size={12} />}
      onClick={onRunNow}
    >
      {t('card.runNow')}
    </Button>
  )
  const openRun = (keep: boolean) => (
    <Button
      size="sm"
      variant="secondary"
      className={keep ? 'k-rk__keep' : 'k-rk__go'}
      tabIndex={tab}
      iconRight={<Icon icon={ArrowUpRight01Icon} size={12} />}
      disabled={!runSessionOf(routine.activeRun) || openingRun}
      onClick={onViewRun}
    >
      {t('card.openRun')}
    </Button>
  )
  const nextSub =
    routine.nextRunAt === null ? null : t('card.nextThen', { when: runDay(routine.nextRunAt, now) })

  switch (state.kind) {
    case 'next':
      return (
        <>
          <span className="k-rk__when">
            <b>{clockTime(state.at)}</b>
            <small>{t('card.dayAndSchedule', { day: dayWord(state.at, now), schedule })}</small>
          </span>
          <span className="k-rk__end" data-swap="">
            <span className="k-rk__cd">{untilTime(state.at, now)}</span>
            {runNow}
          </span>
        </>
      )
    case 'waiting':
      return (
        <>
          <span className="k-rk__when">
            <span className="k-rk__state" data-tone="fox">
              <span aria-hidden data-kettu-slot="status-dot" className="k-rk__state-dot" />
              {t('card.waiting')}
            </span>
            {state.since !== null && <small>{runningFor(state.since, now)}</small>}
          </span>
          <span className="k-rk__end">{openRun(true)}</span>
        </>
      )
    case 'running':
      return (
        <>
          <span className="k-rk__when">
            <span className="k-rk__state">
              <TurnDots phase="working" />
              {t(state.status === 'starting' ? 'card.starting' : 'card.running')}
            </span>
            {state.since !== null && <small>{runningFor(state.since, now)}</small>}
          </span>
          <span className="k-rk__end" data-swap="">
            <span className="k-rk__cd" data-tone="muted">
              {routine.activeRun?.trigger === 'manual' ? t('card.manualRun') : schedule}
            </span>
            {openRun(false)}
          </span>
          {nextSub && <small className="k-rk__sub">{nextSub}</small>}
        </>
      )
    case 'queued':
      return (
        <>
          <span className="k-rk__when">
            <span className="k-rk__state" data-tone="muted">
              <Icon icon={Clock01Icon} size={15} />
              {t('card.queued')}
            </span>
          </span>
          <small className="k-rk__sub">{t('card.queuedHint')}</small>
        </>
      )
    case 'paused': {
      const resets = state.pause?.resetsAt ?? null
      return (
        <>
          <span className="k-rk__when">
            <span className="k-rk__state" data-tone="amber">
              <Icon icon={PauseCircleIcon} size={15} />
              {t('card.paused')}
            </span>
            <small>{schedule}</small>
          </span>
          <span className="k-rk__end" data-swap="">
            {resets !== null && (
              <span className="k-rk__cd" data-tone="amber">
                {t('card.resumesAt', { time: clockTime(resets) })}
              </span>
            )}
            {runNow}
          </span>
          {state.pause && (
            <small className="k-rk__sub">{pauseNotice(state.pause, now, hostId)}</small>
          )}
        </>
      )
    }
    case 'owed':
      return (
        <>
          <span className="k-rk__when">
            <span className="k-rk__state" data-tone="amber">
              <Icon icon={Clock01Icon} size={15} />
              {t(`owed.${state.for}.title`)}
            </span>
          </span>
          <span className="k-rk__end">{runNow}</span>
          <small className="k-rk__sub">{owedNotice(state, now, hostId)}</small>
        </>
      )
    case 'done':
      return (
        <span className="k-rk__when">
          <span className="k-rk__state" data-tone="muted">
            <Icon icon={CheckmarkCircle02Icon} size={15} />
            {t('card.done')}
          </span>
          <small>{schedule}</small>
        </span>
      )
    case 'off':
      return (
        <span className="k-rk__when">
          <span className="k-rk__state" data-tone="muted">
            {t('card.off')}
          </span>
          <small>{schedule}</small>
        </span>
      )
    case 'on':
      return (
        <>
          <span className="k-rk__when">
            <span className="k-rk__state">{t('card.on')}</span>
            <small>{schedule}</small>
          </span>
          <span className="k-rk__end">{runNow}</span>
        </>
      )
  }
}

/** One run in the strip's popover: when, how it went, how long, what it said, what to do. */
function RunTip({
  run,
  agent,
  now,
  stopping,
  onOpen,
  onRunAgain,
  onStop,
}: {
  run: RunDigest
  agent: string
  now: number
  stopping: boolean
  onOpen: () => void
  onRunAgain: () => void
  onStop: () => void
}) {
  const { t } = useTranslation('routines')
  const at = runAt(run)
  const failed = FAILED_RUN_STATUSES.includes(run.status)
  const active = run.status === 'starting' || run.status === 'running'
  const waiting = run.status === 'waiting'
  const ended = run.endedAt !== null
  const duration =
    run.status === 'skipped'
      ? t('tip.notRun')
      : waiting && run.startedAt !== null
        ? t('tip.waited', { duration: runningFor(run.startedAt + run.workingMs, now) })
        : active && run.startedAt !== null
          ? t('tip.working', { duration: runningFor(run.startedAt, now) })
          : ended
            ? t('tip.took', { duration: shortDuration(run.workingMs) })
            : null
  const meta = [
    duration,
    run.trigger === 'manual'
      ? t('tip.manual')
      : run.trigger === 'catch-up'
        ? t('tip.catchUp')
        : null,
    run.status === 'skipped' ? null : agent,
  ].filter((part): part is string => !!part)
  const line = runLine(run)
  return (
    <>
      <div className="k-rstrip__tip-head">
        {active ? (
          <span className="k-rk-glyph">
            <TurnDots phase="working" />
          </span>
        ) : waiting ? (
          <span className="k-rk-glyph" data-tone="fox">
            <span aria-hidden data-kettu-slot="status-dot" className="k-rk__state-dot" />
          </span>
        ) : (
          <RunGlyph run={run} />
        )}
        <b>{at === null ? runWord(run) : runDay(at, now)}</b>
        {at !== null && (
          <span data-tone={failed ? 'bad' : waiting ? 'fox' : undefined}>{runWord(run)}</span>
        )}
        {!run.seen && ended && (
          <span className="k-rk__pill" data-tone="new">
            {t('tip.new')}
          </span>
        )}
      </div>
      {meta.length > 0 && <div className="k-rstrip__tip-meta">{meta.join(' · ')}</div>}
      {line && <p className="k-rstrip__tip-text">{line}</p>}
      {(runSessionOf(run) || failed || active) && (
        <div className="k-rstrip__tip-acts">
          {runSessionOf(run) && (
            <button type="button" className="k-rstrip__tip-link" onClick={onOpen}>
              {t(active || waiting ? 'card.openRun' : 'tip.openSession')}
              <Icon icon={ArrowUpRight01Icon} size={12} />
            </button>
          )}
          {failed && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={PlayIcon} size={12} />}
              onClick={onRunAgain}
            >
              {t('tip.runAgain')}
            </Button>
          )}
          {active && (
            <Button
              size="sm"
              variant="secondary"
              icon={<Icon icon={StopCircleIcon} size={12} />}
              disabled={stopping}
              onClick={onStop}
            >
              {t('tip.stop')}
            </Button>
          )}
        </div>
      )}
    </>
  )
}

/** The strip's last slot in the popover: the next run, or why there is none for now. */
function SlotTip({
  state,
  routine,
  now,
  hostId,
  onRunNow,
}: {
  state: RoutineState
  routine: RoutineView
  now: number
  hostId: string | null
  onRunNow: () => void
}) {
  const { t } = useTranslation('routines')
  const schedule = scheduleWords(routine.trigger.schedule)
  const next = routine.nextRunAt
  const runNow = (label: string) => (
    <div className="k-rstrip__tip-acts">
      <Button size="sm" icon={<Icon icon={PlayIcon} size={12} />} onClick={onRunNow}>
        {label}
      </Button>
    </div>
  )
  if (state.kind === 'off') {
    return (
      <>
        <div className="k-rstrip__tip-head">
          <span className="k-rk-glyph" data-tone="quiet">
            <span aria-hidden className="k-rk-glyph__ring" />
          </span>
          <b>{t('card.off')}</b>
        </div>
        <div className="k-rstrip__tip-meta">{t('tip.offHint')}</div>
      </>
    )
  }
  if (state.kind === 'queued') {
    return (
      <>
        <div className="k-rstrip__tip-head">
          <span className="k-rk-glyph" data-tone="quiet">
            <Icon icon={Clock01Icon} size={14} />
          </span>
          <b>{t('card.queued')}</b>
        </div>
        <div className="k-rstrip__tip-meta">{t('card.queuedHint')}</div>
      </>
    )
  }
  if (state.kind === 'paused') {
    return (
      <>
        <div className="k-rstrip__tip-head">
          <span className="k-rk-glyph" data-tone="amber">
            <Icon icon={PauseCircleIcon} size={14} />
          </span>
          <b>{t('card.paused')}</b>
        </div>
        {state.pause && (
          <div className="k-rstrip__tip-meta">{pauseNotice(state.pause, now, hostId)}</div>
        )}
        {runNow(t('tip.runAnyway'))}
      </>
    )
  }
  if (state.kind === 'owed') {
    return (
      <>
        <div className="k-rstrip__tip-head">
          <span className="k-rk-glyph" data-tone="amber">
            <Icon icon={Clock01Icon} size={14} />
          </span>
          <b>{t(`owed.${state.for}.title`)}</b>
        </div>
        <div className="k-rstrip__tip-meta">{owedNotice(state, now, hostId)}</div>
        {runNow(t('tip.runAnyway'))}
      </>
    )
  }
  if (next === null) return null
  return (
    <>
      <div className="k-rstrip__tip-head">
        <span className="k-rk-glyph" data-tone="next">
          <span aria-hidden className="k-rk-glyph__ring" />
        </span>
        <b>{runDay(next, now)}</b>
        <span>{t('tip.next')}</span>
      </div>
      <div className="k-rstrip__tip-meta">
        {untilTime(next, now)} · {schedule}
      </div>
      {state.kind !== 'running' && state.kind !== 'waiting' && runNow(t('tip.runNow'))}
    </>
  )
}
