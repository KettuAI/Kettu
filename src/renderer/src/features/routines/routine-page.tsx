// A routine's page, and New routine, which uses the same fields before the routine exists: a bar
// like the screens' heads, the settings cards on the left and its runs on the right.

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Calendar03Icon,
  Copy01Icon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import { sortBotsByPriority } from '@shared/bot-sidebar-dedupe'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import {
  activeRoutineEditingError,
  displayedRoutineFields,
  type RoutineSaveOutcome,
} from '@shared/routine-editing-draft'
import {
  DEFAULT_KEPT_RUN_SESSIONS,
  DEFAULT_SCHEDULE,
  DEFAULT_SCOPE,
  DEFAULT_TIME_LIMIT,
  KEPT_RUN_SESSIONS,
  ROUTINE_NAME_CHARS,
  TIME_LIMITS,
  type KeptRunSessions,
  type PermissionScope,
  type RoutineChanges,
  type RoutineView,
  type Schedule,
  type TimeLimitMinutes,
} from '@shared/routines'
import type { ScheduleProblem } from '@shared/schedule'
import type { AgentId } from '@shared/thread'
import { backTo } from '@renderer/app/history'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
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
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { isEditable } from '@renderer/features/artifacts/keys'
import { AgentMenu } from '@renderer/features/session/new-session/agent-menu'
import { ProjectMenu } from '@renderer/features/session/new-session/project-menu'
import { useCornered } from '@renderer/features/shell/corner'
import { CornerControlsSpace } from '@renderer/features/shell/top-bar'
import {
  readHostDefaultAgent,
  resolveHostDefaultAgent,
} from '@renderer/features/session/new-session/default-agent'
import {
  applyMenuModelChoice,
  startValues,
} from '@renderer/features/session/new-session/start-options'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { basename } from '@renderer/lib/format'
import { botHost, botKey, errorMessage, hostOfBotKey, routineHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { agentName, useAgentsStore } from '@renderer/stores/agents'
import { botsOn, useBotsStore } from '@renderer/stores/bots'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  acquireRoutineDraftSaver,
  clearNewRoutineDraft,
  disposeRoutineDraftSaver,
  hostTimeZoneOf,
  loadRoutinePage,
  routinesRead,
  setNewRoutineDraft,
  useRoutinesStore,
} from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import {
  openRoutine,
  openRoutines,
  returnedTo,
  useViewStore,
  type RoutinesSectionView,
} from '@renderer/stores/view'
import { useWindowHost, useWindowHostAway } from '@renderer/stores/window-host'
import { duplicateRoutine, openActiveRun } from './actions'
import { DeleteRoutineDialog } from './delete-routine-dialog'
import { routineExample, type RoutineExampleId } from './examples'
import { Head, Notice, Row, Select, SettingsStyles, Toggle } from './kit'
import {
  cloneSchedule,
  firstRunHint,
  minutesLabel,
  optionValues,
  pauseNotice,
  routineOptions,
  routineState,
  stateText,
  type RoutineDuplicateDraft,
} from './model'
import { PermissionField } from './permission-field'
import { PromptField } from './prompt-field'
import { routineMenu } from './menu-items'
import { RunAnnouncements, RunHistory, RunsCard, RunsEmpty } from './run-history'
import { RunningBadge } from './run-mark'
import { ScheduleField } from './schedule-field'

/** 最多记住多少个例程详情/新建页的滚动位置。 */
const REMEMBERED_SCROLL = 30
const routineScroll = new Map<string, number>()

function rememberRoutineScroll(key: string, top: number): void {
  routineScroll.delete(key)
  routineScroll.set(key, top)
  if (routineScroll.size > REMEMBERED_SCROLL) {
    routineScroll.delete(routineScroll.keys().next().value!)
  }
}

export default function RoutinePage({
  routineId,
  example,
  duplicate = null,
  botId = null,
}: {
  routineId: string | null
  /** New routine's example to start from, when it opened from one. */
  example: RoutineExampleId | null
  /** Prefilled draft when duplicating an existing routine. */
  duplicate?: RoutineDuplicateDraft | null
  /** The Bot New routine starts named, when it opened from that Bot's settings. */
  botId?: string | null
}) {
  return routineId === null ? (
    <NewRoutine example={example} duplicate={duplicate} bot={botId} />
  ) : (
    <ExistingRoutine routineId={routineId} />
  )
}

function ExistingRoutine({ routineId }: { routineId: string }) {
  const { t } = useTranslation('routines')
  const routine = useRoutinesStore((s) => s.byId[routineId])
  // Until every host's routines are read, a routine of one not read yet is not known to be gone.
  const loaded = useRoutinesStore(
    (s) => s.loaded && Object.values(s.others).every((other) => other.loaded),
  )
  const loadError = useRoutinesStore((s) => s.error)
  const unseen = routine ? routine.unseen.ended + routine.unseen.failed : 0

  useBackOnEscape()
  useEffect(() => {
    loadRoutinePage(routineId)
  }, [routineId])
  // Showing the page counts its ended runs as seen, as new ones end while it shows.
  useEffect(() => {
    if (unseen === 0) return
    useRoutinesStore
      .getState()
      .markSeen(routineId)
      .catch((failure: unknown) => {
        console.warn(`Could not mark the routine's runs seen: ${errorMessage(failure)}`)
      })
  }, [routineId, unseen])

  if (!routine) {
    return (
      <RoutineShell bar={null}>
        {loaded ? (
          <div className="k-routine__missing">
            <span>{loadError ? t('page.loadFailed') : t('routine.deleted')}</span>
            <Button size="md" variant="secondary" onClick={leaveRoutine}>
              {t('routine.backToRoutines')}
            </Button>
          </div>
        ) : (
          <div aria-hidden className="k-routine__grid">
            <div className="k-routine__form">
              <Head title=" " />
              <div className="ui-sg-card" style={{ height: 240 }} />
            </div>
            <div className="ui-sg-card k-runs" style={{ height: 160 }} />
          </div>
        )}
      </RoutineShell>
    )
  }

  return <RoutineBody key={routine.id} routine={routine} />
}

function RoutineBody({ routine }: { routine: RoutineView }) {
  const { t } = useTranslation('routines')
  const hostId = routineHost(routine.id)
  const hostTimeZone = useRoutinesStore((s) => hostTimeZoneOf(s, hostId))
  const away = useWindowHostAway()?.id === hostId && hostId !== null
  const read = useRoutinesStore((s) => routinesRead(s, hostId).read)
  const [pageError, setPageError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)
  const [openingRun, setOpeningRun] = useState(false)
  const [saver] = useState(() => acquireRoutineDraftSaver(routine.id))
  const draftState = useSyncExternalStore(saver.subscribe, saver.getState)
  const [initialEditingPrompt] = useState(() => saver.getState().prompt.draft !== null)
  const { name, prompt } = displayedRoutineFields(draftState, routine)
  const error = activeRoutineEditingError(draftState) ?? pageError
  // A lower number of kept run sessions that would remove some, until it is confirmed.
  const [trimming, setTrimming] = useState<KeptRunSessions | null>(null)
  const nameCancelled = useRef(false)

  // Keep external editingDrafts reconciled with live saved routine fields when the host updates.
  useEffect(() => {
    saver.syncDraft()
  }, [saver, routine.name, routine.prompt])

  const setNonDraftError = (message: string | null) => {
    saver.clearErrors()
    setPageError(message)
  }

  const save = (changes: RoutineChanges) => {
    setNonDraftError(null)
    useRoutinesStore
      .getState()
      .update(routine.id, changes)
      .catch((failure: unknown) => setNonDraftError(errorMessage(failure)))
  }

  const saveName = () => {
    setPageError(null)
    if (nameCancelled.current) {
      nameCancelled.current = false
      void saver.cancelName()
      return
    }
    void saver.commit('name')
  }

  const savePrompt = (): Promise<RoutineSaveOutcome> => {
    setPageError(null)
    return saver.commit('prompt')
  }

  const revertPrompt = (previousValue: string) => {
    setPageError(null)
    void saver.revertPrompt(previousValue)
  }

  const saveKept = (keptRunSessions: KeptRunSessions) => {
    if (keptRunSessions < routine.sessions) setTrimming(keptRunSessions)
    else save({ keptRunSessions })
  }

  const activeRun = routine.activeRun
  const stopping = !!activeRun && stoppingRunId === activeRun.id

  const runNow = () => {
    setNonDraftError(null)
    useRoutinesStore
      .getState()
      .runNow(routine.id)
      .catch((failure: unknown) => setNonDraftError(errorMessage(failure)))
  }

  const openRun = () => {
    if (!activeRun?.sessionId || openingRun) return
    setNonDraftError(null)
    setOpeningRun(true)
    openActiveRun(routine)
      .catch((failure: unknown) => setNonDraftError(errorMessage(failure)))
      .finally(() => setOpeningRun(false))
  }

  const stopRun = () => {
    if (!activeRun || stopping) return
    setNonDraftError(null)
    setStoppingRunId(activeRun.id)
    useRoutinesStore
      .getState()
      .cancelRun(routine.id, activeRun.id)
      .catch((failure: unknown) => {
        setStoppingRunId(null)
        setNonDraftError(errorMessage(failure))
      })
  }

  const duplicate = () => {
    duplicateRoutine(routine)
  }

  const state = routineState(routine)
  const now = useNow()

  const notices: ReactNode[] = []
  if (state.kind === 'waiting') {
    notices.push(
      <Notice
        key="waiting"
        tone="amber"
        mark={<span data-kettu-slot="status-dot" className="k-rs__dot" />}
        title={t('routine.waitingTitle')}
        action={
          routine.activeRun?.sessionId && (
            <Button size="md" variant="secondary" onClick={openRun}>
              {t('routine.openRun')}
            </Button>
          )
        }
      >
        {t('routine.waitingDescription')}
      </Notice>,
    )
  }
  if (state.kind === 'paused' && state.pause) {
    notices.push(
      <Notice
        key="paused"
        tone="amber"
        mark={<Icon icon={PauseIcon} size={16} />}
        title={t('pause.title', { agent: agentName(state.pause.agentId, hostId) })}
      >
        {pauseNotice(state.pause, now, hostId)}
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

  return (
    <RoutineShell
      scrollKey={routine.id}
      currentView={{ kind: 'routine', routineId: routine.id }}
      bar={
        <>
          <span inert={away} className={cn('k-routine__title', away && 'opacity-50')}>
            <RoutineMark agent={routine.agentId} hostId={hostId} />
            <input
              className="k-routine__name"
              value={name}
              maxLength={ROUTINE_NAME_CHARS}
              aria-label={t('routine.name')}
              title={t('routine.rename')}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => saver.edit('name', event.target.value)}
              onBlur={saveName}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  event.currentTarget.blur()
                } else if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  nameCancelled.current = true
                  event.currentTarget.blur()
                }
              }}
            />
          </span>
          <span
            className="k-routine__state"
            data-tone={state.kind === 'waiting' ? 'amber' : undefined}
          >
            {state.kind === 'running' ? (
              <RunningBadge status={state.status} since={state.since} />
            ) : (
              <>
                {state.kind === 'waiting' && (
                  <span
                    aria-hidden
                    data-kettu-slot="status-dot"
                    data-status="waiting"
                    className="k-rs__dot"
                  />
                )}
                <span>{stateText(routine, now)}</span>
              </>
            )}
          </span>
          <span inert={away} className={cn('k-routine__acts', away && 'opacity-50')}>
            {activeRun ? (
              <>
                {(activeRun.status !== 'queued' || activeRun.sessionId) && (
                  <Button
                    size="md"
                    variant="secondary"
                    iconRight={<Icon icon={ArrowUpRight01Icon} size={14} />}
                    disabled={!activeRun.sessionId || openingRun}
                    onClick={openRun}
                  >
                    {t('routine.viewRunningSession')}
                  </Button>
                )}
                <Button
                  size="md"
                  variant="secondary"
                  className="k-routine-stop"
                  icon={
                    stopping ? (
                      <TurnDots phase="working" className="text-current" />
                    ) : (
                      <Icon icon={StopCircleIcon} size={14} />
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
                size="md"
                variant="secondary"
                icon={<Icon icon={PlayIcon} size={14} />}
                onClick={runNow}
              >
                {t('routine.runNow')}
              </Button>
            )}
            <Button
              size="md"
              variant="secondary"
              icon={<Icon icon={Copy01Icon} size={14} />}
              onClick={duplicate}
            >
              {t('routine.duplicate')}
            </Button>
            <Toggle
              on={routine.enabled}
              label={t(routine.enabled ? 'page.switchOff' : 'page.switchOn', {
                name: routine.name,
              })}
              onChange={(enabled) => save({ enabled })}
            />
            <Dropdown
              align="end"
              items={routineMenu(routine, t, {
                onDuplicate: duplicate,
                onDelete: () => setDeleting(true),
              })}
              trigger={({ open, toggle }) => (
                <button
                  type="button"
                  className="ui-as-icon-btn"
                  aria-label={t('routine.more')}
                  title={t('routine.more')}
                  aria-haspopup="menu"
                  aria-expanded={open}
                  onClick={toggle}
                >
                  <Icon icon={MoreHorizontalIcon} size={16} />
                </button>
              )}
            />
          </span>
        </>
      }
    >
      <RunAnnouncements />
      {away && <WindowHostAway read={read} />}
      {notices}
      <AwayContent away={away}>
        <div className="k-routine__grid">
          <RoutineFields
            isNew={false}
            hostId={hostId}
            projectHost={hostId}
            prompt={prompt}
            savedPrompt={routine.prompt}
            initialEditingPrompt={initialEditingPrompt}
            onPrompt={(value) => saver.edit('prompt', value)}
            onPromptBlur={savePrompt}
            onPromptRevert={revertPrompt}
            projectPath={routine.projectPath}
            noProject={routine.projectPath === null}
            onProject={(projectPath) => save({ projectPath })}
            onProjectError={setNonDraftError}
            agentId={routine.agentId}
            values={optionValues(routine.options)}
            onChoose={(agentId, model) => {
              const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
              const seed =
                agentId === routine.agentId
                  ? optionValues(routine.options)
                  : { ...(picksOf(useAgentOptionsStore.getState(), hostId, agentId) ?? {}) }
              const next = applyMenuModelChoice(entry, agentId, seed, model)
              save({
                agentId,
                options: routineOptions(entry, next, agentId),
                ...(routine.inheritBotAgent ? { inheritBotAgent: false } : {}),
              })
            }}
            onValues={(optionId, value) => {
              const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[routine.agentId]
              save({
                options: routineOptions(
                  entry,
                  {
                    ...optionValues(routine.options),
                    [optionId]: value,
                  },
                  routine.agentId,
                ),
                ...(routine.inheritBotAgent ? { inheritBotAgent: false } : {}),
              })
            }}
            timeLimit={routine.timeLimitMinutes}
            onTimeLimit={(timeLimitMinutes) => save({ timeLimitMinutes })}
            kept={routine.keptRunSessions}
            onKept={saveKept}
            scope={routine.scope}
            onScope={(scope) => save({ scope })}
            readRoots={routine.readRoots ?? []}
            onReadRoots={(readRoots) => save({ readRoots })}
            onReadRootsError={setNonDraftError}
            permissionMode={routine.permissionMode ?? null}
            onPermissionMode={(permissionMode) => save({ permissionMode })}
            allowSubsessions={routine.allowSubsessions === true}
            onAllowSubsessions={(allowSubsessions) => save({ allowSubsessions })}
            botId={routine.botId ?? null}
            onBotId={(botId) =>
              save({
                botId,
                ...(botId === null && routine.inheritBotAgent ? { inheritBotAgent: false } : {}),
              })
            }
            schedule={routine.trigger.schedule}
            savedSchedule={routine.trigger.schedule}
            done={routine.state === 'done'}
            {...(hostTimeZone ? { timeZone: hostTimeZone } : {})}
            onSchedule={(schedule) => save({ trigger: { kind: 'schedule', schedule } })}
          />
          <RunHistory routine={routine} />
        </div>
      </AwayContent>

      {deleting && (
        <DeleteRoutineDialog
          routine={routine}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(false)
          }}
          onDeleted={() => {
            disposeRoutineDraftSaver(routine.id)
            openRoutines({ toList: true, restoreScroll: true })
          }}
        />
      )}
      <AlertDialog
        open={trimming !== null}
        onOpenChange={(open) => {
          if (!open) setTrimming(null)
        }}
      >
        {trimming !== null && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {t('routine.keptConfirmTitle', { count: trimming })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {t('routine.keptConfirm', { count: routine.sessions - trimming })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('routine.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  save({ keptRunSessions: trimming })
                  setTrimming(null)
                }}
              >
                {t('routine.keptConfirmAction')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </RoutineShell>
  )
}

function NewRoutine({
  example,
  duplicate,
  bot,
}: {
  example: RoutineExampleId | null
  duplicate: RoutineDuplicateDraft | null
  bot: string | null
}) {
  const { t } = useTranslation('routines')
  const projects = useProjectsStore((s) => s.projects)
  const windowHost = useWindowHost()
  // The host the window is narrowed to, whose projects and agents the routine takes; with every
  // host shown, the chosen project's.
  const fixedHost = windowHost.kind === 'one' ? windowHost.hostId : undefined
  const away = useWindowHostAway() !== null
  const draftKey = `new:${example ?? ''}:${duplicate?.sourceId ?? ''}:${bot ?? ''}`
  const [restoredDraft] = useState(() => {
    const keptDraft = useRoutinesStore.getState().newDraft
    return keptDraft?.key === draftKey ? keptDraft : null
  })
  const [seed] = useState(() => (example ? routineExample(example) : null))
  const [copy] = useState(() => duplicate)
  const [name, setName] = useState(restoredDraft?.name ?? copy?.draft.name ?? seed?.name ?? '')
  const [prompt, setPrompt] = useState(
    restoredDraft?.prompt ?? copy?.draft.prompt ?? seed?.prompt ?? '',
  )
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nameField = useRef<HTMLInputElement>(null)
  const promptField = useRef<HTMLTextAreaElement>(null)
  const discardingRef = useRef(false)
  const userPickedAgentRef = useRef(restoredDraft ? restoredDraft.userPickedAgent : copy !== null)
  const [projectPath, setProjectPath] = useState<string | null>(() => {
    if (restoredDraft) return restoredDraft.projectPath
    if (copy) {
      const path = copy.draft.projectPath
      if (path === null) return null
      if (fixedHost !== undefined && hostOfPath(path) !== fixedHost) return null
      return path
    }
    const view = useViewStore.getState()
    const shown =
      view.main.kind === 'session'
        ? useSessionsStore.getState().byId[view.main.sessionId]
        : undefined
    const inProject = (path: string | null | undefined): path is string =>
      !!path &&
      (fixedHost === undefined || hostOfPath(path) === fixedHost) &&
      projects.some((project) => project.path === path)
    if (shown && !shown.scratch && inProject(shown.projectPath)) return shown.projectPath
    return inProject(view.projectPath) ? view.projectPath : null
  })
  const [projectChosen, setProjectChosen] = useState(
    restoredDraft ? restoredDraft.projectChosen : copy !== null || projectPath !== null,
  )
  const defaultHostId = fixedHost !== undefined ? fixedHost : (copy?.hostId ?? null)
  const hostOf = (path: string | null): string | null =>
    fixedHost !== undefined ? fixedHost : path === null ? defaultHostId : hostOfPath(path)
  const hostId = hostOf(projectPath)
  const hostDefault = useHostDefaultAgent(hostId)
  const resolvedDefaultAgent = useAgentsStore((s) =>
    resolveHostDefaultAgent(hostId, s, hostDefault),
  )
  const [agentId, setAgentId] = useState<AgentId | null>(() =>
    restoredDraft
      ? restoredDraft.agentId
      : copy
        ? copy.draft.agentId
        : readHostDefaultAgent(hostId, useAgentsStore.getState()),
  )
  const [values, setValues] = useState<OptionValues>(() =>
    restoredDraft
      ? restoredDraft.values
      : copy
        ? optionValues(copy.draft.options)
        : initialValues(agentId, hostId),
  )
  useEffect(() => {
    if (userPickedAgentRef.current || agentId !== null || resolvedDefaultAgent === null) return
    setAgentId(resolvedDefaultAgent)
    setValues(initialValues(resolvedDefaultAgent, hostId))
  }, [agentId, hostId, resolvedDefaultAgent])
  const [timeLimit, setTimeLimit] = useState<TimeLimitMinutes>(
    restoredDraft?.timeLimit ?? copy?.draft.timeLimitMinutes ?? DEFAULT_TIME_LIMIT,
  )
  const [kept, setKept] = useState<KeptRunSessions>(
    restoredDraft?.kept ?? copy?.draft.keptRunSessions ?? DEFAULT_KEPT_RUN_SESSIONS,
  )
  const [scope, setScope] = useState<PermissionScope>(() =>
    restoredDraft
      ? { ...restoredDraft.scope }
      : copy
        ? { ...copy.draft.scope }
        : (seed?.scope ?? DEFAULT_SCOPE),
  )
  const [readRoots, setReadRoots] = useState<string[]>(() =>
    restoredDraft
      ? [...restoredDraft.readRoots]
      : copy?.draft.readRoots
        ? [...copy.draft.readRoots]
        : [],
  )
  const [permissionMode, setPermissionMode] = useState<WorkflowPermissionMode | null>(
    restoredDraft ? restoredDraft.permissionMode : (copy?.draft.permissionMode ?? null),
  )
  const [allowSubsessions, setAllowSubsessions] = useState(
    restoredDraft ? restoredDraft.allowSubsessions : copy?.draft.allowSubsessions === true,
  )
  const [botId, setBotId] = useState<string | null>(() => {
    if (restoredDraft) return restoredDraft.botId
    if (copy) return copy.hostId === hostId ? (copy.draft.botId ?? null) : null
    if (!bot) return null
    const botHome = useBotsStore.getState().homes[bot] ?? botHost(bot)
    return botHome === hostId ? bot : null
  })
  const [schedule, setSchedule] = useState<Schedule>(() =>
    restoredDraft
      ? cloneSchedule(restoredDraft.schedule)
      : copy
        ? cloneSchedule(copy.draft.trigger.schedule)
        : (seed?.schedule ?? DEFAULT_SCHEDULE),
  )
  const [scheduleProblem, setScheduleProblem] = useState<ScheduleProblem | null>(null)
  const now = useNow()

  // 持续同步未提交的新建例程表单草稿，切去其他会话再返回时保留已填内容。
  useEffect(() => {
    if (discardingRef.current) return
    setNewRoutineDraft({
      key: draftKey,
      name,
      prompt,
      projectPath,
      projectChosen,
      agentId,
      userPickedAgent: userPickedAgentRef.current,
      values,
      timeLimit,
      kept,
      scope,
      readRoots,
      permissionMode,
      allowSubsessions,
      botId,
      schedule,
    })
  }, [
    draftKey,
    name,
    prompt,
    projectPath,
    projectChosen,
    agentId,
    values,
    timeLimit,
    kept,
    scope,
    readRoots,
    permissionMode,
    allowSubsessions,
    botId,
    schedule,
  ])

  useBackOnEscape()
  useEffect(() => {
    if (copy) {
      const input = nameField.current
      if (!input) return
      input.focus()
      input.select()
      return
    }
    const field = promptField.current
    if (!field) return
    field.focus()
    field.setSelectionRange(field.value.length, field.value.length)
  }, [copy])

  const missing = away
    ? t('routine.createHostAway')
    : !prompt.trim()
      ? t('routine.createMissingPrompt')
      : !projectChosen
        ? t('routine.createMissingProject')
        : !agentId
          ? t('routine.createMissingAgent')
          : scheduleProblem
            ? t('routine.createMissingSchedule')
            : null

  const create = async () => {
    if (missing || !agentId || creating) return
    setCreating(true)
    setError(null)
    try {
      const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[agentId]
      const routine = await useRoutinesStore.getState().create(
        {
          name: name.trim(),
          prompt,
          agentId,
          projectPath,
          ...(readRoots.length > 0 ? { readRoots } : {}),
          options: routineOptions(entry, values, agentId),
          trigger: { kind: 'schedule', schedule },
          scope,
          ...(permissionMode !== null ? { permissionMode } : {}),
          ...(allowSubsessions ? { allowSubsessions: true } : {}),
          ...(botId ? { botId } : {}),
          timeLimitMinutes: timeLimit,
          keptRunSessions: kept,
        },
        hostId,
      )
      discardingRef.current = true
      clearNewRoutineDraft()
      openRoutine(routine.id, { replace: true })
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setCreating(false)
    }
  }

  const cancelNew = () => {
    discardingRef.current = true
    clearNewRoutineDraft()
    openRoutines({ toList: true, restoreScroll: true })
  }

  return (
    <RoutineShell
      scrollKey={draftKey}
      currentView={{
        kind: 'routine',
        routineId: null,
        ...(example ? { example } : {}),
        ...(duplicate ? { duplicate } : {}),
        ...(bot ? { botId: bot } : {}),
      }}
      bar={
        <>
          <span className="k-routine__title">
            <RoutineMark agent={agentId} hostId={hostId} />
            <input
              ref={nameField}
              className="k-routine__name"
              value={name}
              maxLength={ROUTINE_NAME_CHARS}
              placeholder={t('routine.untitled')}
              aria-label={t('routine.name')}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => setName(event.target.value)}
            />
          </span>
          <span className="k-routine__state">
            <span>{t('routine.notSaved')}</span>
          </span>
          <span className="k-routine__acts">
            <Button size="md" variant="secondary" onClick={cancelNew}>
              {t('routine.cancel')}
            </Button>
            {/* Says what is missing; once nothing is, the button needs no words of its own. */}
            <Tooltip disabled={!missing}>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <Button
                  size="md"
                  disabled={!!missing || creating}
                  loading={creating}
                  onClick={() => void create()}
                >
                  {t('routine.create')}
                </Button>
              </TooltipTrigger>
              <TooltipContent side="bottom" align="end">
                {missing}
              </TooltipContent>
            </Tooltip>
          </span>
        </>
      }
    >
      {away && <WindowHostAway read />}
      {error && (
        <Notice tone="red" mark={<Icon icon={Alert02Icon} size={16} />}>
          {error}
        </Notice>
      )}
      <AwayContent away={away}>
        <div className="k-routine__grid">
          <RoutineFields
            isNew
            hostId={hostId}
            projectHost={fixedHost}
            prompt={prompt}
            onPrompt={setPrompt}
            promptField={promptField}
            projectPath={projectPath}
            noProject={projectChosen && projectPath === null}
            onProject={(path) => {
              setProjectPath(path)
              setProjectChosen(true)
              const on = hostOf(path)
              // Another host's agents are its own: the choice starts again from its default.
              if (on !== hostId) {
                userPickedAgentRef.current = false
                const start = readHostDefaultAgent(on, useAgentsStore.getState())
                setAgentId(start)
                setValues(initialValues(start, on))
                setReadRoots([])
                setBotId(null)
              }
            }}
            onProjectError={setError}
            agentId={agentId}
            values={values}
            onChoose={(id, model) => {
              userPickedAgentRef.current = true
              setAgentId(id)
              const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[id]
              const seed =
                id === agentId
                  ? { ...values }
                  : { ...(picksOf(useAgentOptionsStore.getState(), hostId, id) ?? {}) }
              setValues(applyMenuModelChoice(entry, id, seed, model))
            }}
            onValues={(optionId, value) =>
              setValues((current) => ({ ...current, [optionId]: value }))
            }
            timeLimit={timeLimit}
            onTimeLimit={setTimeLimit}
            kept={kept}
            onKept={setKept}
            scope={scope}
            onScope={setScope}
            readRoots={readRoots}
            onReadRoots={setReadRoots}
            onReadRootsError={setError}
            permissionMode={permissionMode}
            onPermissionMode={setPermissionMode}
            allowSubsessions={allowSubsessions}
            onAllowSubsessions={setAllowSubsessions}
            botId={botId}
            onBotId={setBotId}
            schedule={schedule}
            savedSchedule={null}
            onSchedule={setSchedule}
            onScheduleProblem={setScheduleProblem}
          />
          <RunsCard>
            <RunsEmpty hint={firstRunHint(schedule, now)} />
          </RunsCard>
        </div>
      </AwayContent>
    </RoutineShell>
  )
}

/** The page: its bar with Back, then the body under it. */
function RoutineShell({
  bar,
  children,
  scrollKey,
  currentView,
}: {
  bar: ReactNode
  children: ReactNode
  scrollKey?: string
  currentView?: RoutinesSectionView
}) {
  const { t } = useTranslation('routines')
  // The corner's controls sit where Back would.
  const cornered = useCornered()
  const scroller = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const view = scroller.current
    if (!view || !scrollKey || !currentView) return
    const saved = returnedTo(currentView) ? (routineScroll.get(scrollKey) ?? 0) : 0
    view.scrollTo({ top: saved })
    // 仅在切换例程或重新挂载时恢复滚动位置。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollKey])

  return (
    <div
      ref={scroller}
      className="k-scroll"
      onScroll={(event) => {
        if (scrollKey) rememberRoutineScroll(scrollKey, event.currentTarget.scrollTop)
      }}
    >
      <SettingsStyles />
      <div className="k-routine">
        <header className="k-routine__bar app-region-drag" data-cornered={cornered || undefined}>
          {cornered && <CornerControlsSpace />}
          <button type="button" className="k-back" onClick={leaveRoutine}>
            <Icon icon={ArrowLeft01Icon} size={15} />
            {t('routine.back')}
          </button>
          {bar}
        </header>
        <div className="k-routine__body">{children}</div>
      </div>
    </div>
  )
}

/** The routine's agent before its name, or a calendar before New routine has an agent. */
function RoutineMark({ agent, hostId }: { agent: AgentId | null; hostId: string | null }) {
  return agent ? (
    <AgentMark agent={agent} size={18} hostId={hostId} />
  ) : (
    <Icon icon={Calendar03Icon} size={16} />
  )
}

function RoutineFields({
  isNew,
  hostId,
  projectHost,
  prompt,
  savedPrompt,
  initialEditingPrompt = false,
  onPrompt,
  onPromptBlur,
  onPromptRevert,
  promptField,
  projectPath,
  noProject,
  onProject,
  onProjectError,
  agentId,
  values,
  onChoose,
  onValues,
  timeLimit,
  onTimeLimit,
  kept,
  onKept,
  scope,
  onScope,
  readRoots,
  onReadRoots,
  onReadRootsError,
  permissionMode,
  onPermissionMode,
  allowSubsessions,
  onAllowSubsessions,
  botId,
  onBotId,
  schedule,
  savedSchedule,
  done = false,
  timeZone,
  onSchedule,
  onScheduleProblem,
}: {
  /** Whether the form belongs to New routine (prompt starts in edit mode). */
  isNew: boolean
  /** The host the routine is on, whose agents it runs, null being this computer. */
  hostId: string | null
  /** The host whose projects the menu lists; undefined lists every host's. */
  projectHost: string | null | undefined
  prompt: string
  savedPrompt?: string
  initialEditingPrompt?: boolean
  onPrompt: (prompt: string) => void
  onPromptBlur?: () => void | RoutineSaveOutcome | Promise<RoutineSaveOutcome>
  onPromptRevert?: (previousValue: string) => void
  promptField?: RefObject<HTMLTextAreaElement | null>
  projectPath: string | null
  /** Whether the project row says No project now. */
  noProject: boolean
  onProject: (projectPath: string | null) => void
  onProjectError: (message: string | null) => void
  agentId: AgentId | null
  values: OptionValues
  onChoose: (agentId: AgentId, model: string | null) => void
  onValues: (optionId: string, value: string | boolean) => void
  timeLimit: TimeLimitMinutes
  onTimeLimit: (timeLimit: TimeLimitMinutes) => void
  kept: KeptRunSessions
  onKept: (kept: KeptRunSessions) => void
  scope: PermissionScope
  onScope: (scope: PermissionScope) => void
  readRoots: readonly string[]
  onReadRoots: (roots: string[]) => void
  onReadRootsError: (message: string | null) => void
  permissionMode: WorkflowPermissionMode | null
  onPermissionMode: (mode: WorkflowPermissionMode | null) => void
  allowSubsessions: boolean
  onAllowSubsessions: (allow: boolean) => void
  botId: string | null
  onBotId: (botId: string | null) => void
  schedule: Schedule
  savedSchedule: Schedule | null
  /** A one-time routine that has run. */
  done?: boolean
  /** Host fallback IANA time zone for existing legacy schedules that store none. */
  timeZone?: string
  onSchedule: (schedule: Schedule) => void
  onScheduleProblem?: (problem: ScheduleProblem | null) => void
}) {
  const { t } = useTranslation('routines')
  const { t: tBots } = useTranslation('bots')
  const projects = useProjectsStore((s) => s.projects)
  const botsById = useBotsStore((s) => s.byId)
  const botHomes = useBotsStore((s) => s.homes)
  const botsKnown = useBotsStore((s) => (hostId ?? '') in s.syncedAt)
  useEffect(() => {
    const state = useBotsStore.getState()
    if ((hostId ?? '') in state.syncedAt) return
    void state.load(hostId)
  }, [hostId])
  const hostBots = sortBotsByPriority(botsOn(botsById, botHomes, hostId))
  const scopedBotId =
    botId === null ? null : hostOfBotKey(botId) === null ? botKey(hostId, botId) : botId
  const hasSelectedBot = scopedBotId !== null && hostBots.some((bot) => bot.id === scopedBotId)
  const botOptions = [
    { value: '', label: tBots('channels.routineAssignNone') },
    ...(scopedBotId !== null && !hasSelectedBot
      ? [
          {
            value: scopedBotId,
            label: botsKnown ? t('row.missingBot') : tBots('work.botFallback'),
          },
        ]
      : []),
    ...hostBots.map((bot) => ({
      value: bot.id,
      label: `${bot.name} (@${bot.handle})`,
    })),
  ]
  const project: Project | null =
    projectPath === null
      ? null
      : (projects.find((shown) => shown.path === projectPath) ?? {
          path: projectPath,
          name: basename(projectPath),
          missing: false,
          lastOpenedAt: 0,
        })
  const limitOptions = TIME_LIMITS.map((minutes) => ({
    value: String(minutes) as `${TimeLimitMinutes}`,
    label: minutesLabel(minutes),
  }))
  const keptOptions = KEPT_RUN_SESSIONS.map((count) => ({
    value: String(count) as `${KeptRunSessions}`,
    label: t('routine.keptRunsOption', { count }),
  }))

  return (
    <div className="k-routine__form">
      <Head title={t('routine.task')} />
      <div className="ui-sg-card">
        <PromptField
          isNew={isNew}
          value={prompt}
          {...(savedPrompt !== undefined ? { savedValue: savedPrompt } : {})}
          initialEditing={initialEditingPrompt}
          {...(promptField !== undefined ? { textareaRef: promptField } : {})}
          onChange={onPrompt}
          {...(onPromptBlur !== undefined ? { onCommit: onPromptBlur } : {})}
          {...(onPromptRevert !== undefined ? { onRevert: onPromptRevert } : {})}
        />
        <Row title={t('routine.project')} note={t('routine.projectDescription')}>
          <span className="k-frame">
            <ProjectMenu
              project={project}
              noProject={noProject}
              onError={onProjectError}
              onChoose={onProject}
              {...(projectHost !== undefined ? { host: projectHost } : {})}
            />
          </span>
        </Row>
        <Row title={t('routine.agent')} note={t('routine.agentDescription')}>
          <span className="k-frame">
            <AgentMenu
              agentId={agentId}
              values={values}
              onChoose={onChoose}
              onValues={onValues}
              hostId={hostId}
            />
          </span>
        </Row>
        {(hostBots.length > 0 || scopedBotId !== null) && (
          <Row
            title={tBots('channels.routineAssignTitle')}
            note={tBots('channels.routineAssignHint')}
          >
            <Select
              label={tBots('channels.routineAssignTitle')}
              value={scopedBotId ?? ''}
              options={botOptions}
              onChange={(value) => onBotId(value ? value : null)}
            />
          </Row>
        )}
      </div>
      <Head title={t('routine.schedule')} note={t('routine.scheduleHint')} />
      <ScheduleField
        schedule={schedule}
        saved={savedSchedule}
        done={done}
        {...(timeZone ? { timeZone } : {})}
        onSchedule={onSchedule}
        {...(onScheduleProblem ? { onProblem: onScheduleProblem } : {})}
      />
      <Head title={t('routine.permissions')} note={t('routine.permissionsHint')} />
      <PermissionField
        scope={scope}
        agentId={agentId}
        onChange={onScope}
        readRoots={readRoots}
        onReadRoots={onReadRoots}
        onReadRootsError={onReadRootsError}
        hostId={hostId}
        permissionMode={permissionMode}
        onPermissionMode={onPermissionMode}
        allowSubsessions={allowSubsessions}
        onAllowSubsessions={onAllowSubsessions}
        botBound={botId !== null}
      />
      <Head title={t('routine.limits')} />
      <div className="ui-sg-card">
        <Row title={t('routine.timeLimit')} note={t('routine.timeLimitDescription')}>
          <Select
            label={t('routine.timeLimit')}
            value={String(timeLimit) as `${TimeLimitMinutes}`}
            options={limitOptions}
            onChange={(value) => onTimeLimit(Number(value) as TimeLimitMinutes)}
          />
        </Row>
        <Row title={t('routine.keptRuns')} note={t('routine.keptRunsDescription')}>
          <Select
            label={t('routine.keptRuns')}
            value={String(kept) as `${KeptRunSessions}`}
            options={keptOptions}
            onChange={(value) => onKept(Number(value) as KeptRunSessions)}
          />
        </Row>
      </div>
    </div>
  )
}

/** The page's Back: to the Routines list. */
function leaveRoutine(): void {
  backTo({ kind: 'routines' }, () => openRoutines({ toList: true, restoreScroll: true }))
}

/** Esc leaves the page for the Routines list, as the back link does. */
function useBackOnEscape(): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (isEditable(event.target)) return
      if (document.querySelector('[data-open][data-slot$="-content"]')) return
      if (useViewStore.getState().settings.open) return
      event.preventDefault()
      leaveRoutine()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}

function initialValues(agentId: AgentId | null, hostId: string | null): OptionValues {
  if (!agentId) return {}
  const store = useAgentOptionsStore.getState()
  const entry = optionsOn(store, hostId)[agentId]
  return entry ? startValues(entry, picksOf(store, hostId, agentId)) : {}
}
