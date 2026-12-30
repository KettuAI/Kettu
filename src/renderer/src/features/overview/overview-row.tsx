// One work-item row in the Overview list:
// - Single-line row for sessions, Bot work, and routines
// - Two-line row with horizontal flowchart strip for workflows
// - Expandable subsessions list underneath parent session rows
// - Hover / focus-within actions + More dropdown wired to real app actions & confirmations

import { memo, useEffect, useRef, useState } from 'react'
import {
  Alert02Icon,
  Archive03Icon,
  ArrowDown01Icon,
  CheckmarkCircle02Icon,
  Delete02Icon,
  FlowIcon,
  LinkSquare02Icon,
  MessageAdd01Icon,
  MoreHorizontalIcon,
  PauseCircleIcon,
  PencilEdit02Icon,
  PlayIcon,
  StopCircleIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { resolveInlineRenameValue } from '@shared/inline-rename'
import { sessionPinScope } from '@shared/session-pin'
import { planPinMenu } from '@shared/sidebar-pin-model'
import type { SessionSummary } from '@shared/agent-host'
import type { TaskSummary } from '@shared/workflow'
import { markSessionUnread, renameSession } from '@renderer/app/actions'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { formatInboxTime } from '@renderer/features/inbox/time-format'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { quickArchiveSession } from '@renderer/features/sidebar/archive-with-undo'
import { useHostLabel } from '@renderer/features/sidebar/host-label'
import { runPinSession, runPinTask, useHasHostLayer } from '@renderer/features/sidebar/pin-actions'
import { PinMenuEntry } from '@renderer/features/sidebar/pin-menu'
import { UnreadMenuItem } from '@renderer/features/sidebar/unread-menu-item'
import { useRenaming } from '@renderer/features/sidebar/use-renaming'
import { archiveTask, updateTask } from '@renderer/features/tasks/actions'
import { TaskTitleField } from '@renderer/features/tasks/task-menu'
import { errorMessage, host, taskHost } from '@renderer/lib/host'
import { useRenameSelection } from '@renderer/lib/rename-selection'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { hostSupportsSidebarPins, useProjectsStore } from '@renderer/stores/projects'
import { isMarkedUnread, resumeInterruptedSession, sessionTitle } from '@renderer/stores/sessions'
import { openNewSubSession, openRoutine, openSession, openTask } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { OverviewFlowGraph, ProgressPie, SegmentedFlowRing } from './overview-flow-graph'
import { overviewRowStatusLine, type OverviewWorkItem } from './overview-model'

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

function formatOverviewRowTime(
  at: number,
  locale: string,
  now: number,
  preferClock: boolean,
  labels: {
    justNow: string
    minutes: (count: number) => string
    hours: (count: number) => string
  },
): string {
  if (!Number.isFinite(at) || at <= 0) return ''
  const diff = now - at
  if (preferClock || diff < 0 || diff >= DAY_MS) {
    return formatInboxTime(at, locale, now)
  }
  if (diff < MINUTE_MS) return labels.justNow
  if (diff < HOUR_MS) {
    return labels.minutes(Math.max(1, Math.round(diff / MINUTE_MS)))
  }
  return labels.hours(Math.max(1, Math.round(diff / HOUR_MS)))
}

function SessionInlineRename({
  summary,
  onDone,
}: {
  summary: SessionSummary
  onDone: (restoreFocus: boolean) => void
}) {
  const { t } = useTranslation('sidebar')
  const [openedWith] = useState(() => sessionTitle(summary))
  const field = useRef<HTMLInputElement>(null)
  useRenameSelection(field)
  const settled = useRef(false)

  const finish = async (raw: string | null, restoreFocus: boolean) => {
    if (settled.current) return
    settled.current = true
    const resolved = resolveInlineRenameValue({
      value: raw,
      openedWith,
      current: sessionTitle(summary),
      allowEmpty: true,
    })
    if (!resolved.commit) {
      onDone(restoreFocus)
      return
    }
    try {
      await renameSession(summary.id, resolved.value)
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      onDone(restoreFocus)
    }
  }

  return (
    <input
      ref={field}
      autoFocus
      aria-label={t('row.rename')}
      defaultValue={openedWith}
      maxLength={120}
      autoComplete="off"
      spellCheck={false}
      className="k-ov-rename"
      onClick={(e) => e.stopPropagation()}
      onBlur={(e) => void finish(e.currentTarget.value, false)}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter') {
          e.preventDefault()
          void finish(e.currentTarget.value, true)
        } else if (e.key === 'Escape') {
          e.preventDefault()
          void finish(null, true)
        }
      }}
    />
  )
}

function RowLeadIcon({
  item,
  pickMode,
  picked,
}: {
  item: OverviewWorkItem
  pickMode: boolean
  picked: boolean
}) {
  if (pickMode) {
    return (
      <span className="k-ov-box" data-on={picked ? '' : undefined} aria-hidden="true">
        {picked && <Icon icon={Tick02Icon} size={11} stroke={3.2} />}
      </span>
    )
  }
  if (item.kind === 'flow' && item.activityTask && item.state !== 'done') {
    return (
      <SegmentedFlowRing
        steps={item.activityTask.task.steps}
        taskStatus={item.activityTask.task.status}
      />
    )
  }
  if (item.state === 'done') {
    return <Icon icon={CheckmarkCircle02Icon} size={16} stroke={1.8} />
  }
  if (item.state === 'cut') {
    const failed =
      item.kind === 'time' ||
      Boolean(item.activitySession?.status.failed && !item.activitySession.node.summary.interrupted)
    return failed ? (
      <Icon icon={Alert02Icon} size={16} stroke={1.85} />
    ) : (
      <Icon icon={PauseCircleIcon} size={16} stroke={1.8} />
    )
  }
  if (item.state === 'idle') {
    return <span className="k-ov-idle-dot" aria-hidden="true" />
  }
  if (item.stepProgress && item.stepProgress.total > 0) {
    return (
      <ProgressPie
        done={item.stepProgress.done}
        total={item.stepProgress.total}
        tone={item.state === 'wait' ? 'wait' : 'run'}
      />
    )
  }
  if (item.state === 'wait') {
    return <Icon icon={Alert02Icon} size={16} stroke={1.85} />
  }
  return <TurnDots phase="working" />
}

function RowMoreMenu({
  item,
  onOpenFull,
  renameMenu,
  onRequestStop,
  onRequestDelete,
  onOpenChange,
}: {
  item: OverviewWorkItem
  onOpenFull: () => void
  renameMenu: ReturnType<typeof useRenaming>['menu']
  onRequestStop: (item: OverviewWorkItem) => void
  onRequestDelete: (item: OverviewWorkItem) => void
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation(['overview', 'sidebar', 'tasks', 'routines'])
  const hasHostLayer = useHasHostLayer()
  const hostId = item.hostId
  const hostLabel = useHostLabel(hostId)
  const away = isAway(useOtherHost(hostId)?.connection ?? null)
  const supportsSidebarPins = useProjectsStore((s) => hostSupportsSidebarPins(s.noProjects, hostId))

  const task: TaskSummary | null = item.activityTask?.task ?? null
  const session: SessionSummary | null =
    item.activitySession?.node.summary ?? item.idleNode?.summary ?? null

  const pinPlan =
    task !== null
      ? planPinMenu({
          kind: 'task',
          scope: sessionPinScope(task),
          hasHostLayer,
          hostSupportsSidebarPins: supportsSidebarPins,
          canProjectPin: true,
          away,
        })
      : session !== null && session.origin !== 'bot_main'
        ? planPinMenu({
            kind: 'session',
            scope: sessionPinScope(session),
            hasHostLayer,
            hostSupportsSidebarPins: supportsSidebarPins,
            canProjectPin: !session.scratch,
            away,
          })
        : null

  const handleStopDirect = async () => {
    if (item.kind === 'flow') {
      onRequestStop(item)
      return
    }
    if (!session) return
    try {
      await host('sessions.cancel', { sessionId: session.id })
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  const handleArchiveDirect = () => {
    if (task) {
      archiveTask(task)
    } else if (session) {
      quickArchiveSession(session)
    }
  }

  const handleContinue = async () => {
    if (!session) return
    try {
      await resumeInterruptedSession(session.id)
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  return (
    <DropdownMenu
      onOpenChange={onOpenChange}
      onOpenChangeComplete={renameMenu.onOpenChangeComplete}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            className="k-ov-act"
            data-ic=""
            aria-label={t('overview.actions.more')}
            onClick={(e) => e.stopPropagation()}
          />
        }
      >
        <Icon icon={MoreHorizontalIcon} size={17} stroke={2.4} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={4}
        finalFocus={renameMenu.finalFocus}
        onClick={(e) => e.stopPropagation()}
      >
        <DropdownMenuGroup>
          <DropdownMenuItem onClick={onOpenFull}>
            <MenuGlyph icon={LinkSquare02Icon} />
            {item.kind === 'flow'
              ? t('overview.menu.openFlow')
              : item.kind === 'time'
                ? t('overview.menu.openRoutine')
                : t('overview.menu.openSession')}
          </DropdownMenuItem>

          {pinPlan && task && (
            <PinMenuEntry
              plan={pinPlan}
              hostName={hostLabel}
              onChoose={(nextPlace) => void runPinTask(task, nextPlace, hasHostLayer)}
            />
          )}
          {pinPlan && session && (
            <PinMenuEntry
              plan={pinPlan}
              hostName={hostLabel}
              onChoose={(nextPlace) => void runPinSession(session, nextPlace, hasHostLayer)}
            />
          )}

          {task && (
            <UnreadMenuItem
              targets={[{ hostId: taskHost(task.id), shown: false }]}
              unread={!task.unread}
              onMark={() => void updateTask(task.id, { unread: !task.unread }).catch(() => {})}
            />
          )}
          {session && (
            <UnreadMenuItem
              targets={[{ hostId, shown: false }]}
              unread={!isMarkedUnread(session)}
              onMark={() =>
                void markSessionUnread(session.id, !isMarkedUnread(session)).catch(() => {})
              }
            />
          )}

          {(task ||
            (session && session.origin !== 'bot_main' && session.origin !== 'bot_work')) && (
            <DropdownMenuItem onClick={renameMenu.onRename}>
              <MenuGlyph icon={PencilEdit02Icon} />
              {t('sidebar:row.rename')}
            </DropdownMenuItem>
          )}

          {session && session.origin !== 'bot_main' && session.origin !== 'bot_work' && (
            <DropdownMenuItem onClick={() => openNewSubSession(session, session.agentId)}>
              <MenuGlyph icon={MessageAdd01Icon} />
              {t('overview.menu.newSubsession')}
            </DropdownMenuItem>
          )}
        </DropdownMenuGroup>

        {item.kind !== 'time' && (
          <DropdownMenuGroup>
            <DropdownMenuSeparator />
            {item.canContinue && (
              <DropdownMenuItem onClick={() => void handleContinue()}>
                <MenuGlyph icon={PlayIcon} />
                {t('overview.menu.continue')}
              </DropdownMenuItem>
            )}
            {item.canStop ? (
              <DropdownMenuItem variant="destructive" onClick={() => void handleStopDirect()}>
                <Glyph icon={StopCircleIcon} size={15} />
                {item.kind === 'flow' ? t('overview.menu.stopFlow') : t('overview.actions.stop')}
              </DropdownMenuItem>
            ) : (
              <>
                {item.canArchive && (
                  <DropdownMenuItem onClick={handleArchiveDirect}>
                    <MenuGlyph icon={Archive03Icon} />
                    {t('sidebar:row.archive')}
                  </DropdownMenuItem>
                )}
                {(task || (session && session.origin !== 'bot_main')) && (
                  <DropdownMenuItem variant="destructive" onClick={() => onRequestDelete(item)}>
                    <Glyph icon={Delete02Icon} size={15} />
                    {t('sidebar:row.deleteMenu')}
                  </DropdownMenuItem>
                )}
              </>
            )}
          </DropdownMenuGroup>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export const OverviewRow = memo(function OverviewRow({
  item,
  selected,
  selectedStepId,
  pickMode,
  picked,
  subsExpanded,
  paneOpen,
  narrow,
  showHost,
  expandedFlowMode,
  now,
  onSelect,
  onSelectStep,
  onTogglePick,
  onToggleSubs,
  onRequestStop,
  onRequestDelete,
}: {
  item: OverviewWorkItem
  selected: boolean
  selectedStepId: string | null
  pickMode: boolean
  picked: boolean
  subsExpanded: boolean
  paneOpen: boolean
  narrow: boolean
  showHost: boolean
  expandedFlowMode: boolean
  now: number
  onSelect: (item: OverviewWorkItem) => void
  onSelectStep: (item: OverviewWorkItem, stepId: string) => void
  onTogglePick: (key: string) => void
  onToggleSubs: (key: string) => void
  onRequestStop: (item: OverviewWorkItem) => void
  onRequestDelete: (item: OverviewWorkItem) => void
}) {
  const { t, i18n } = useTranslation('overview')
  const hostName = useHostName()
  const [menuOpen, setMenuOpen] = useState(false)
  const rowRef = useRef<HTMLDivElement>(null)
  const rename = useRenaming(() => rowRef.current)
  const [continuing, setContinuing] = useState(false)
  const stripRef = useRef<HTMLDivElement>(null)
  const [stripWidth, setStripWidth] = useState(() => (narrow ? 560 : paneOpen ? 488 : 850))

  useEffect(() => {
    const el = stripRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const update = () => {
      const w = Math.floor(el.clientWidth)
      if (w > 120) setStripWidth(w)
    }
    update()
    const obs = new ResizeObserver(update)
    obs.observe(el)
    return () => obs.disconnect()
  }, [item.kind])

  const openFullTarget = () => {
    if (item.kind === 'flow') {
      openTask(item.id)
      return
    }
    if (item.kind === 'time') {
      openRoutine(item.id)
      return
    }
    const summary = item.activitySession?.node.summary ?? item.idleNode?.summary
    if (!summary) return
    if (summary.origin === 'bot_main' && summary.bot?.botId) {
      openBotChat(summary.bot.botId, summary.id, null)
      return
    }
    openSession(summary.id, summary.projectPath)
  }

  const handleRowActivate = () => {
    if (rename.renaming) return
    if (pickMode) {
      onTogglePick(item.key)
      return
    }
    onSelect(item)
  }

  const handleQuickStop = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (item.kind === 'flow') {
      onRequestStop(item)
      return
    }
    try {
      await host('sessions.cancel', { sessionId: item.id })
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  const handleQuickArchive = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (item.activityTask) {
      archiveTask(item.activityTask.task)
      return
    }
    const summary = item.activitySession?.node.summary ?? item.idleNode?.summary
    if (summary) quickArchiveSession(summary)
  }

  const handleContinueBtn = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (continuing) return
    setContinuing(true)
    try {
      const res = await resumeInterruptedSession(item.id)
      if (!res.resumed) setContinuing(false)
    } catch (caught) {
      setContinuing(false)
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  const statusLine = overviewRowStatusLine(item, t)
  const timeText = formatOverviewRowTime(item.updatedAt, i18n.language, now, item.kind === 'time', {
    justNow: t('overview.time.justNow'),
    minutes: (count) => t('overview.time.minutes', { count }),
    hours: (count) => t('overview.time.hours', { count }),
  })
  const pcLabel = showHost ? hostName(item.hostId) : null
  const isFlow = item.kind === 'flow' && item.activityTask !== undefined
  const task = item.activityTask?.task
  const session = item.activitySession?.node.summary ?? item.idleNode?.summary

  const stepCountText =
    !isFlow && item.stepProgress ? `${item.stepProgress.done}/${item.stepProgress.total}` : ''

  const showQuickStop = !pickMode && item.canStop && item.state === 'run'
  const showQuickArchive =
    !pickMode && item.canArchive && (item.state === 'done' || item.state === 'idle' || item.ended)

  const lineContent = (
    <>
      <span className="k-ov-lead" data-s={item.state}>
        <RowLeadIcon item={item} pickMode={pickMode} picked={picked} />
      </span>

      {rename.renaming && task ? (
        <TaskTitleField task={task} onDone={rename.finish} className="k-ov-rename" />
      ) : rename.renaming && session ? (
        <SessionInlineRename summary={session} onDone={rename.finish} />
      ) : (
        <b className="k-ov-title" dir="auto">
          {item.title}
        </b>
      )}

      {isFlow && task && (
        <span className="k-ov-kind-badge">
          <Icon icon={FlowIcon} size={13} stroke={1.8} />
          <span>{task.workflowShortName || task.workflowName}</span>
        </span>
      )}

      {item.bot && (
        <span className="k-ov-by">
          <BotAvatar
            avatar={item.bot.avatar}
            name={item.bot.name}
            botId={item.bot.id}
            size={16}
            surface="sidebar"
          />
          <span>{item.botName}</span>
        </span>
      )}

      {item.subsessions.length > 0 && (
        <button
          type="button"
          className="k-ov-more"
          aria-expanded={subsExpanded}
          onClick={(e) => {
            e.stopPropagation()
            onToggleSubs(item.key)
          }}
        >
          <span>{t('overview.row.subsessions', { count: item.subsessions.length })}</span>
          <Icon icon={ArrowDown01Icon} size={12} stroke={2.1} />
        </button>
      )}

      <span className="k-ov-now" dir="auto">
        {statusLine}
      </span>

      <span className="k-ov-tag">
        {item.state === 'wait' ? (
          <em>{t('overview.tag.waiting')}</em>
        ) : item.ended ? (
          <small className="k-ov-end">{t('overview.tag.stopped')}</small>
        ) : item.canContinue ? (
          <button
            type="button"
            className="k-ov-go"
            disabled={continuing}
            onClick={(e) => void handleContinueBtn(e)}
          >
            {t('overview.actions.continue')}
          </button>
        ) : item.unread ? (
          <i className="k-ov-dot" aria-label={t('inbox.status.unread')} />
        ) : null}
      </span>

      {!paneOpen && !narrow && <span className="k-ov-n">{stepCountText}</span>}
      {!paneOpen && !narrow && showHost && <span className="k-ov-pc">{pcLabel}</span>}
      <time className="k-ov-time">{timeText}</time>

      {!pickMode && (
        <span className="k-ov-acts" data-on={menuOpen ? '' : undefined}>
          {showQuickStop && (
            <button type="button" className="k-ov-act" onClick={(e) => void handleQuickStop(e)}>
              {t('overview.actions.stop')}
            </button>
          )}
          {showQuickArchive && (
            <button type="button" className="k-ov-act" onClick={handleQuickArchive}>
              {t('overview.actions.archive')}
            </button>
          )}
          <RowMoreMenu
            item={item}
            onOpenFull={openFullTarget}
            renameMenu={rename.menu}
            onRequestStop={onRequestStop}
            onRequestDelete={onRequestDelete}
            onOpenChange={setMenuOpen}
          />
        </span>
      )}
    </>
  )

  return (
    <>
      <div
        ref={rowRef}
        role="button"
        tabIndex={0}
        className={isFlow ? 'k-ov-row k-ov-row--flow' : 'k-ov-row'}
        data-overview-row={item.key}
        data-flow={isFlow ? '' : undefined}
        data-menu={menuOpen ? '' : undefined}
        aria-current={selected || picked ? 'true' : undefined}
        onClick={handleRowActivate}
        onKeyDown={(e) => {
          if (rename.renaming) return
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleRowActivate()
          }
        }}
      >
        {isFlow && task ? (
          <>
            <div className="k-ov-l1">{lineContent}</div>
            <div ref={stripRef} className="k-ov-strip">
              <OverviewFlowGraph
                steps={task.steps}
                edges={task.edges}
                sendBackLimit={task.sendBackLimit}
                taskStatus={task.status}
                mode={expandedFlowMode && !paneOpen && !narrow ? 'expanded' : 'compact'}
                availableWidth={stripWidth}
                hostId={item.hostId}
                selectedStepId={selected ? selectedStepId : null}
                onSelectStep={(stepId) => onSelectStep(item, stepId)}
              />
            </div>
          </>
        ) : (
          lineContent
        )}
      </div>

      {subsExpanded && item.subsessions.length > 0 && (
        <div className="k-ov-kids" data-kettu-region="overview-subsessions">
          {item.subsessions.map((sub) => (
            <button
              key={sub.id}
              type="button"
              className="k-ov-kid"
              onClick={() => openSession(sub.id, sub.summary.projectPath)}
            >
              <i aria-hidden="true">
                <AgentMark agent={sub.agentId} size={15} hostId={sub.hostId} />
              </i>
              <span dir="auto">{sub.title}</span>
              <small data-s={sub.state}>
                {sub.state === 'wait'
                  ? t('overview.tag.waiting')
                  : sub.state === 'run'
                    ? t('overview.status.running')
                    : sub.state === 'cut'
                      ? t('overview.status.interrupted')
                      : t('overview.status.done')}
              </small>
            </button>
          ))}
        </div>
      )}
    </>
  )
})
