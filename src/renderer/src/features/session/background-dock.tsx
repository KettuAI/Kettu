import type { ReactNode } from 'react'
import {
  ArrowDown01Icon,
  ArrowRight01Icon,
  InformationCircleIcon,
  Message01Icon,
  StopIcon,
} from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { backgroundTaskStopCapability, type BackgroundTaskView } from '@shared/thread'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { taskIcon } from '@renderer/features/board/task-icon'
import { useStopAgent, useStopTask } from '@renderer/features/board/use-stop-task'
import { clock, countdown } from '@renderer/lib/format'
import { rowGlide } from '@renderer/lib/row-glide'
import { useSeconds } from '@renderer/lib/use-now'
import { hostOfSession, sessionTitle } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  formatBackgroundDisplay,
  LONG_RUNNING_MS,
  runningSince,
  soleBackgroundItem,
  type BackgroundItem,
  type BackgroundWork,
  type DockEntry,
  type ScheduleHint,
} from './live-dock-model'
import { useLoadSubagent } from './subagent/progress'
import { TurnDots } from './turn-dots'

const glideTasks = rowGlide('.ks-subitem')

type OpenBoard = (item?: BackgroundItem) => void

/** How long something has run, in the warning color once that is long; ticks on its own. */
function Elapsed({ since, prefix, note }: { since: number; prefix?: string; note?: boolean }) {
  const { t } = useTranslation('session')
  const ms = Math.max(0, useSeconds() - since)
  const long = ms > LONG_RUNNING_MS
  return (
    <span
      className="ks-task-time"
      data-long={long ? '' : undefined}
      title={long ? t('stillRunning.longRunning') : undefined}
    >
      {prefix && `${prefix} `}
      {clock(ms / 1000)}
      {long && note && <span className="ks-task-note"> · {t('stillRunning.longRunning')}</span>}
    </span>
  )
}

function TimeLeft({ until }: { until: number }) {
  return <span className="ks-task-time">{countdown(Math.max(0, until - useSeconds()))}</span>
}

function ItemTime({ item, note }: { item: BackgroundItem; note?: boolean }) {
  const since = runningSince(item)
  if (since !== null) return <Elapsed since={since} note={note} />
  const schedule = item.kind === 'task' ? item.task.schedule : undefined
  if (schedule?.fireAt !== undefined) return <TimeLeft until={schedule.fireAt} />
  return schedule?.cron ? <span className="ks-task-time">{schedule.cron}</span> : null
}

interface ItemProps {
  sessionId: string
  item: BackgroundItem
  /** A line of the open list rather than a row of the tray. */
  sub?: boolean
  /** A row of the tray's open list, which the gliding hover fill covers. */
  listed?: boolean
  more?: ReactNode
  onOpenBoard?: OpenBoard
}

function ItemView({
  item,
  icon,
  name,
  kind,
  stop,
  error,
  sub,
  listed,
  more,
  onOpenBoard,
}: Omit<ItemProps, 'sessionId'> & {
  icon: ReactNode
  name: string
  kind: string
  stop: ReactNode
  error: string | null
}) {
  const { t } = useTranslation('session')
  const words = error ? (
    <span role="alert" className="ks-row__error">
      {error}
    </span>
  ) : (
    <>
      <b dir="auto">{name}</b>
      <i aria-hidden>·</i>
      <span className="ks-row__sub">{kind}</span>
    </>
  )
  return (
    <div
      role={sub ? 'listitem' : undefined}
      className={sub ? 'ks-subitem ks-subitem--task' : 'ks-row'}
      data-entry-key={sub ? undefined : 'background'}
      data-tone={sub ? undefined : 'neutral'}
      data-item={listed ? '' : undefined}
      data-item-id={item.id}
    >
      <span className="ks-row__mark" aria-hidden>
        {icon}
      </span>
      {onOpenBoard ? (
        <button
          type="button"
          className="ks-row__text ks-row__open"
          title={error ?? name}
          aria-label={error ? undefined : t('stillRunning.openInBoard', { title: name })}
          onClick={() => onOpenBoard(item)}
        >
          {words}
        </button>
      ) : (
        <span className="ks-row__text" title={error ?? name}>
          {words}
        </span>
      )}
      <ItemTime item={item} note={!sub} />
      <div className="ks-row__end">
        {more}
        {stop}
      </div>
    </div>
  )
}

function StopButton({
  label,
  title,
  name,
  icon,
  stops,
  busy,
  disabled,
  onClick,
}: {
  label: string
  title: string
  name?: string
  icon: typeof StopIcon
  /** Ends the work itself, in the red of every other stop; a request or a dead end stays gray. */
  stops?: boolean
  busy?: boolean
  disabled?: boolean
  onClick?: () => void
}) {
  const button = (
    <button
      type="button"
      className={`ks-tray-btn ks-tray-btn--${stops ? 'danger' : 'quiet'}`}
      title={title}
      aria-label={name}
      disabled={disabled || busy}
      onClick={onClick}
    >
      {busy ? (
        <TurnDots phase="working" className="size-3" />
      ) : (
        <HugeiconsIcon icon={icon} strokeWidth={1.9} className="size-3" aria-hidden />
      )}
      {label}
    </button>
  )
  // A disabled button takes no pointer here, so what holds it says why.
  return disabled ? <span title={title}>{button}</span> : button
}

function TaskItem({ task, ...props }: ItemProps & { task: BackgroundTaskView }) {
  const { t } = useTranslation('session')
  const { t: tBoard } = useTranslation('board')
  const { stop, stopping, requested, error } = useStopTask(props.sessionId, task.id)
  const capability = backgroundTaskStopCapability(task)
  const mode = task.schedule?.mode
  const kind =
    mode === 'timer' || mode === 'cron'
      ? mode
      : task.kind === 'monitor' || task.kind === 'workflow'
        ? task.kind
        : 'command'
  return (
    <ItemView
      {...props}
      icon={<HugeiconsIcon icon={taskIcon(task)} strokeWidth={1.9} className="size-3.75" />}
      name={task.title}
      kind={t(`stillRunning.kind.${kind}`)}
      error={error}
      stop={
        capability === 'none' ? (
          <StopButton
            label={tBoard('actions.cannotStop')}
            title={tBoard('actions.cannotStopHint')}
            icon={InformationCircleIcon}
            disabled
          />
        ) : capability === 'ask_agent' ? (
          <StopButton
            label={tBoard(
              stopping
                ? 'actions.requestingCancel'
                : requested
                  ? 'actions.cancelRequested'
                  : 'actions.requestCancel',
            )}
            title={tBoard('actions.requestCancelHint')}
            name={tBoard('actions.requestCancelTitle', { title: task.title })}
            icon={Message01Icon}
            busy={stopping}
            onClick={stop}
          />
        ) : (
          <StopButton
            label={tBoard(stopping ? 'actions.stopping' : 'actions.stop')}
            title={
              capability === 'process_tree'
                ? tBoard('actions.stopProcessTreeHint')
                : tBoard('actions.stopTitle', { title: task.title })
            }
            name={tBoard('actions.stopTitle', { title: task.title })}
            icon={StopIcon}
            stops
            busy={stopping}
            onClick={stop}
          />
        )
      }
    />
  )
}

function AgentItem({ child, ...props }: ItemProps & { child: SessionSummary }) {
  const { t } = useTranslation('session')
  const { t: tBoard } = useTranslation('board')
  // Its thread says whether it can be stopped from outside.
  useLoadSubagent(child, true)
  const canCancel = useThreadsStore((s) => s.replicas[child.id]?.state?.session.subagent?.canCancel)
  const { stop, stopping, error } = useStopAgent(child.id)
  const title = sessionTitle(child)
  return (
    <ItemView
      {...props}
      icon={<AgentMark agent={child.agentId} hostId={hostOfSession(child)} size={14} />}
      name={title}
      kind={t('stillRunning.kind.subagent')}
      error={error}
      stop={
        canCancel === false ? (
          <StopButton
            label={tBoard('actions.cannotStop')}
            title={tBoard('actions.cannotStopAgentHint')}
            icon={InformationCircleIcon}
            disabled
          />
        ) : (
          <StopButton
            label={tBoard(stopping ? 'actions.stopping' : 'actions.stop')}
            title={tBoard('actions.stopTitle', { title })}
            name={tBoard('actions.stopTitle', { title })}
            icon={StopIcon}
            stops
            busy={stopping}
            onClick={stop}
          />
        )
      }
    />
  )
}

function BackgroundItemRow(props: ItemProps) {
  return props.item.kind === 'agent' ? (
    <AgentItem {...props} child={props.item.child} />
  ) : (
    <TaskItem {...props} task={props.item.task} />
  )
}

/** Every running task and sub-agent under the background row, each with its own stop. */
export function BackgroundSubList({
  sessionId,
  items,
  onOpenBoard,
}: {
  sessionId: string
  items: readonly BackgroundItem[]
  onOpenBoard?: OpenBoard
}) {
  return (
    <div ref={glideTasks} className="ks-sublist" data-group-list="background" role="list">
      {items.map((item) => (
        <BackgroundItemRow
          key={item.id}
          sessionId={sessionId}
          item={item}
          sub
          onOpenBoard={onOpenBoard}
        />
      ))}
    </div>
  )
}

const NO_HINT: ScheduleHint = { fireAt: null, cron: null }

/**
 * The background work's row: its one task by name with its time and stop, or how many of each kind
 * run and for how long at most, which opens in place. Work the host counts but does not list keeps
 * the counts and the way to the board.
 */
export function BackgroundRow({
  sessionId,
  entry,
  scheduleHint,
  onOpenBoard,
  more,
  item: listed,
  expanded,
  onToggle,
}: {
  sessionId: string
  entry: Extract<DockEntry, { kind: 'background' }>
  scheduleHint: ScheduleHint
  onOpenBoard?: OpenBoard
  more?: ReactNode
  item?: boolean
  expanded?: boolean
  onToggle?: () => void
}) {
  const { t } = useTranslation('session')
  const { work, items } = entry
  const sole = soleBackgroundItem(entry)
  if (sole) {
    return (
      <BackgroundItemRow
        key={sole.id}
        sessionId={sessionId}
        item={sole}
        listed={listed}
        more={more}
        onOpenBoard={onOpenBoard}
      />
    )
  }
  if (items.length === 0 && work.scheduled === 1 && scheduleHint.fireAt !== null) {
    return (
      <CountdownRow
        work={work}
        hint={scheduleHint}
        onOpenBoard={onOpenBoard}
        more={more}
        listed={listed}
      />
    )
  }

  const { headline, hint } = formatBackgroundDisplay(
    t,
    work,
    items.length === 0 ? scheduleHint : NO_HINT,
  )
  const since = items.reduce<number | null>((first, item) => {
    const at = runningSince(item)
    return at === null ? first : Math.min(at, first ?? at)
  }, null)
  if (items.length === 0) {
    return (
      <CountsRow
        headline={headline}
        hint={hint}
        onOpenBoard={onOpenBoard}
        more={more}
        listed={listed}
      />
    )
  }
  const inner = (
    <>
      <span className="ks-row__mark" aria-hidden>
        <TurnDots phase="working" slower={1.5} className="ks-row__dots" />
      </span>
      <span className="ks-row__text" title={hint ? `${headline} · ${hint}` : headline}>
        <b>{headline}</b>
      </span>
      {since !== null && <Elapsed since={since} prefix={t('stillRunning.longest')} note />}
    </>
  )
  if (!onToggle) {
    return (
      <div className="ks-row" data-entry-key="background" data-tone="neutral">
        {inner}
        <div className="ks-row__end">{more}</div>
      </div>
    )
  }
  return (
    <button
      type="button"
      className="ks-row"
      data-entry-key="background"
      data-tone="neutral"
      data-group="background"
      data-item={listed ? '' : undefined}
      aria-expanded={expanded === true}
      onClick={onToggle}
    >
      {inner}
      <span className="ks-row__end" aria-hidden>
        <span className="ks-row__count">{items.length}</span>
        <HugeiconsIcon
          icon={ArrowDown01Icon}
          strokeWidth={2}
          className="ks-row__chev size-3.5"
          data-open={expanded ? '' : undefined}
        />
      </span>
    </button>
  )
}

/** Counts whose one timer counts down, on a second ticker of its own. */
function CountdownRow({
  work,
  hint,
  ...props
}: {
  work: BackgroundWork
  hint: ScheduleHint
  onOpenBoard?: OpenBoard
  more?: ReactNode
  listed?: boolean
}) {
  const { t } = useTranslation('session')
  const display = formatBackgroundDisplay(t, work, hint, useSeconds())
  return <CountsRow {...props} headline={display.headline} hint={display.hint} />
}

function CountsRow({
  headline,
  hint,
  onOpenBoard,
  more,
  listed,
}: {
  headline: string
  hint: string | null
  onOpenBoard?: OpenBoard
  more?: ReactNode
  listed?: boolean
}) {
  const { t } = useTranslation('session')
  return (
    <div
      className="ks-row"
      data-entry-key="background"
      data-tone="neutral"
      data-item={listed ? '' : undefined}
    >
      <span className="ks-row__mark" aria-hidden>
        <TurnDots phase="working" slower={1.5} className="ks-row__dots" />
      </span>
      <span
        className="ks-row__text"
        role="status"
        title={hint ? `${headline} · ${hint}` : headline}
      >
        <b>{headline}</b>
        {hint && (
          <>
            <i aria-hidden>·</i>
            <span className="ks-row__sub">{hint}</span>
          </>
        )}
      </span>
      {(more || onOpenBoard) && (
        <div className="ks-row__end">
          {more}
          {onOpenBoard && (
            <button
              type="button"
              className="ks-tray-btn ks-tray-btn--quiet"
              onClick={() => onOpenBoard()}
            >
              {t('stillRunning.openBoard')}
              <HugeiconsIcon
                icon={ArrowRight01Icon}
                strokeWidth={2}
                className="size-3"
                aria-hidden
              />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
