// A routine's page, and New routine, which uses the same fields before the routine exists: a bar
// like the screens' heads, the settings cards on the left and its runs on the right.

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Calendar03Icon,
  Copy01Icon,
  Edit02Icon,
  MoreHorizontalIcon,
  PauseIcon,
  PlayIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project, SessionSummary } from '@shared/agent-host'
import { botRoutineGrantLevel } from '@shared/bot-routine-workspace'
import { sortBotsByPriority } from '@shared/bot-sidebar-dedupe'
import { resolveCreateCompletion } from '@shared/form-draft-match'
import { keptRunsFields, type KeptRuns } from '@shared/kept-runs'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import { runLevelOf } from '@shared/routine-hold'
import { resolveRoutineBot } from '@shared/routine-bot'
import { hostSendsRoutineResults, type RoutineDelivery } from '@shared/routine-delivery'
import {
  hostRunsRoutinesInSessions,
  takesRoutineRuns,
  type RoutineSendMode,
} from '@shared/routine-target'
import {
  activeRoutineEditingError,
  displayedRoutineFields,
  type RoutineSaveOutcome,
} from '@shared/routine-editing-draft'
import {
  applyNewRoutineProjectChange,
  cloneRoutineSchedule,
  newRoutineDraftKey,
  newRoutineHostScope,
  resolveInitialNewRoutineForm,
  resolveNewRoutineTargetHost,
  validateNewRoutineSubmission,
  type AgentAvailability,
  type NewRoutineFormDraft,
} from '@shared/routine-new-draft'
import {
  DEFAULT_SCHEDULE,
  DEFAULT_SCOPE,
  ROUTINE_NAME_CHARS,
  TIME_LIMITS,
  runSessionOf,
  type PermissionScope,
  type RoutineChanges,
  type RoutineView,
  type Schedule,
  type TimeLimitMinutes,
} from '@shared/routines'
import { schedulesEqual } from '@shared/routine-schedule-editor'
import { validateSchedule, type ScheduleProblem } from '@shared/schedule'
import type { AgentId } from '@shared/thread'
import { backTo } from '@renderer/app/history'
import { Dropdown, Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/affect/button'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { dismissToast, toast, undoToast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { isEditable } from '@renderer/features/artifacts/keys'
import { AgentMenu } from '@renderer/features/session/new-session/agent-menu'
import { useFilteredBotEntries } from '@renderer/features/bots/use-paused-bot-filter'
import { ProjectMenu } from '@renderer/features/session/new-session/project-menu'
import { useProjectHostVersion } from '@renderer/features/sidebar/project-menu-model'
import { TopBar } from '@renderer/features/shell/top-bar'
import {
  readHostDefaultAgent,
  resolveHostDefaultAgent,
} from '@renderer/features/session/new-session/default-agent'
import {
  applyMenuModelChoice,
  canStart,
  startValues,
} from '@renderer/features/session/new-session/start-options'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { AwayContent, WindowHostAway } from '@renderer/features/shell/window-host-away'
import { basename } from '@renderer/lib/format'
import { botHost, errorMessage, routineHost, sessionHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { platform } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { agentName, agentsOn, useAgentsStore, type AgentsStore } from '@renderer/stores/agents'
import { botsOn, useBotsStore } from '@renderer/stores/bots'
import { dropFormDraftIfMatching, readFormDraft } from '@renderer/stores/form-drafts'
import { hostPlatformById, useHostPlatformsStore } from '@renderer/stores/host-platforms'
import { useHostDefaultAgent } from '@renderer/stores/host-scope'
import { otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  acquireRoutineDraftSaver,
  clearNewRoutineDraft,
  disposeRoutineDraftSaver,
  getNewRoutineDraft,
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
  openSession,
  returnedTo,
  useViewStore,
  type RoutinesSectionView,
} from '@renderer/stores/view'
import {
  useHostAway,
  useWindowHost,
  useWindowHostAway,
  windowHost,
} from '@renderer/stores/window-host'
import { duplicateRoutine, openActiveRun } from './actions'
import { DeliveryField } from './delivery-field'
import { DeleteRoutineDialog } from './delete-routine-dialog'
import { NewRoutineExamples } from './example-cards'
import { matchingRoutineExampleId, routineExample, type RoutineExampleId } from './examples'
import { parseKeptRuns, useKeptRuns, useKeptRunsOptions, type KeptRunsOptions } from './kept-runs'
import { Head, Notice, Row, Select, SettingsStyles, Toggle } from './kit'
import { TargetSessionField } from './target-session-field'
import { boundDraft, savedTarget } from './bound-routine'
import { TargetLostNotice } from './target-lost-notice'
import {
  firstRunHint,
  minutesLabel,
  optionValues,
  pauseNotice,
  routineOptions,
  routineState,
  stateText,
  type RoutineDuplicateDraft,
} from './model'
import { useHoldText } from './hold-text'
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
  projectPath = null,
  targetSessionId = null,
}: {
  routineId: string | null
  /** New routine's example to start from, when it opened from one. */
  example: RoutineExampleId | null
  /** Prefilled draft when duplicating an existing routine. */
  duplicate?: RoutineDuplicateDraft | null
  /** The Bot New routine starts named, when it opened from that Bot's settings. */
  botId?: string | null
  /** The project New routine pre-fills, when it opened from a project folder menu. */
  projectPath?: string | null
  /** The session New routine binds its runs to, when it opened from that session. */
  targetSessionId?: string | null
}) {
  return routineId === null ? (
    <NewRoutine
      example={example}
      duplicate={duplicate}
      bot={botId}
      initialProjectPath={projectPath}
      initialTarget={targetSessionId}
    />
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
  const holdText = useHoldText(routine)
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
  const nameField = useRef<HTMLInputElement>(null)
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

  const keptRuns = useKeptRuns(routine, save, setNonDraftError)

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
    if (!runSessionOf(activeRun) || openingRun) return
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
  const canBind = hostRunsRoutinesInSessions(useProjectHostVersion(hostId))

  const notices: ReactNode[] = []
  if (routine.targetLost)
    notices.push(<TargetLostNotice key="target" routine={routine} save={save} />)
  if (state.kind === 'waiting') {
    notices.push(
      <Notice
        key="waiting"
        tone="amber"
        mark={<span data-kettu-slot="status-dot" className="k-rs__dot" />}
        title={t('routine.waitingTitle')}
        action={
          runSessionOf(routine.activeRun) && (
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
            <span className="k-routine__name-wrap">
              <input
                ref={nameField}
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
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    event.currentTarget.blur()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    nameCancelled.current = true
                    event.currentTarget.blur()
                  }
                }}
              />
              <button
                type="button"
                className="k-routine__rename"
                aria-label={t('routine.rename')}
                title={t('routine.rename')}
                onMouseDown={(event) => {
                  if (document.activeElement === nameField.current) event.preventDefault()
                }}
                onClick={() => {
                  const input = nameField.current
                  if (!input) return
                  input.focus()
                  input.select()
                }}
              >
                <Icon icon={Edit02Icon} size={13} />
              </button>
            </span>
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
                {(activeRun.status !== 'queued' || runSessionOf(activeRun)) && (
                  <Button
                    size="md"
                    variant="secondary"
                    iconRight={<Icon icon={ArrowUpRight01Icon} size={14} />}
                    disabled={!runSessionOf(activeRun) || openingRun}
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
            kept={keptRuns}
            holdText={holdText}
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
            deliverTo={routine.deliverTo ?? null}
            onDeliverTo={(to) => {
              setNonDraftError(null)
              useRoutinesStore
                .getState()
                .setDelivery(routine.id, to)
                .catch((failure: unknown) => setNonDraftError(errorMessage(failure)))
            }}
            schedule={routine.trigger.schedule}
            savedSchedule={routine.trigger.schedule}
            done={routine.state === 'done'}
            {...(hostTimeZone ? { timeZone: hostTimeZone } : {})}
            onSchedule={(schedule) => save({ trigger: { kind: 'schedule', schedule } })}
            target={savedTarget(routine, canBind, save)}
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
      {keptRuns.dialog}
    </RoutineShell>
  )
}

function NewRoutine({
  example,
  duplicate,
  bot,
  initialProjectPath,
  initialTarget,
}: {
  example: RoutineExampleId | null
  duplicate: RoutineDuplicateDraft | null
  bot: string | null
  initialProjectPath: string | null
  initialTarget: string | null
}) {
  const currentWindowHost = useWindowHost()
  // The host the window is narrowed to, whose projects and agents the routine takes; with every
  // host shown, the chosen project's.
  const fixedHost = currentWindowHost.kind === 'one' ? currentWindowHost.hostId : undefined
  const draftKey = newRoutineDraftKey({
    fixedHost,
    example,
    duplicateSourceId: duplicate?.sourceId ?? null,
    botId: bot,
    projectPath: initialProjectPath,
    targetSessionId: initialTarget,
  })
  return (
    <NewRoutineForm
      key={draftKey}
      initialTarget={initialTarget}
      fixedHost={fixedHost}
      draftKey={draftKey}
      example={example}
      duplicate={duplicate}
      bot={bot}
      initialProjectPath={initialProjectPath}
    />
  )
}

function NewRoutineForm({
  fixedHost,
  draftKey,
  example,
  duplicate,
  bot,
  initialProjectPath,
  initialTarget,
}: {
  fixedHost: string | null | undefined
  draftKey: string
  example: RoutineExampleId | null
  duplicate: RoutineDuplicateDraft | null
  bot: string | null
  initialProjectPath: string | null
  initialTarget: string | null
}) {
  const { t } = useTranslation('routines')
  const away = useWindowHostAway() !== null
  const hostScope = newRoutineHostScope(fixedHost)
  const [copy] = useState(() => duplicate)
  const [initial] = useState(() => {
    const seed = example ? routineExample(example) : null
    const view = useViewStore.getState()
    const shown =
      view.main.kind === 'session'
        ? useSessionsStore.getState().byId[view.main.sessionId]
        : undefined
    const knownProjectPaths = new Set(
      useProjectsStore.getState().projects.map((project) => project.path),
    )
    const agentsState = useAgentsStore.getState()
    return resolveInitialNewRoutineForm({
      fixedHost,
      savedDraft: getNewRoutineDraft(draftKey, fixedHost),
      seed,
      copy: duplicate,
      bot,
      projectPath: initialProjectPath,
      preferredProjectPaths: [shown && !shown.scratch ? shown.projectPath : null, view.projectPath],
      knownProjectPaths,
      resolveDefaultAgent: (targetHost) => readHostDefaultAgent(targetHost, agentsState),
      resolveInitialValues: initialValues,
      checkAgentAvailability: (candidateAgent, targetHost) =>
        checkHostAgentAvailability(agentsState, candidateAgent, targetHost),
      resolveBotHome,
      isHostKnown: isKnownRemoteHost,
      hostOfPath,
      targetHostOf,
    })
  })
  const [name, setName] = useState(initial.form.name)
  const [prompt, setPrompt] = useState(initial.form.prompt)
  const [creating, setCreating] = useState(false)
  const creatingRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const nameField = useRef<HTMLInputElement>(null)
  const nameBeforeEditRef = useRef(initial.form.name)
  const dirtyBeforeNameEditRef = useRef(initial.restored)
  const nameCancelledRef = useRef(false)
  const promptField = useRef<HTMLTextAreaElement>(null)
  const mountedRef = useRef(true)
  const discardingRef = useRef(false)
  const dirtyRef = useRef(initial.restored)
  const [userPickedAgent, setUserPickedAgent] = useState(initial.form.userPickedAgent)
  const [projectPath, setProjectPath] = useState<string | null>(initial.form.projectPath)
  const [projectChosen, setProjectChosen] = useState(initial.form.projectChosen)
  const defaultHostId =
    fixedHost !== undefined
      ? fixedHost
      : copy && (copy.hostId === null || isKnownRemoteHost(copy.hostId))
        ? copy.hostId
        : null
  const { hostId, projectHostMismatch } = resolveNewRoutineTargetHost({
    fixedHost,
    projectPath,
    defaultHostId,
    hostOfPath,
  })
  const hostKnown = useHostsStore(
    (s) => hostId === null || s.status === null || otherHosts(s).some((h) => h.id === hostId),
  )
  const hostDefault = useHostDefaultAgent(hostId)
  const resolvedDefaultAgent = useAgentsStore((s) =>
    resolveHostDefaultAgent(hostId, s, hostDefault),
  )
  const [agentId, setAgentId] = useState<AgentId | null>(initial.form.agentId)
  const [values, setValues] = useState<OptionValues>(initial.form.values)
  const agentAvailability = useAgentsStore((s) =>
    agentId === null ? true : checkHostAgentAvailability(s, agentId, hostId),
  )
  if (agentId !== null && agentAvailability === false) {
    const nextAgent = resolvedDefaultAgent === agentId ? null : resolvedDefaultAgent
    setUserPickedAgent(false)
    setAgentId(nextAgent)
    setValues(initialValues(nextAgent, hostId))
  } else if (!userPickedAgent && agentId === null && resolvedDefaultAgent !== null) {
    setAgentId(resolvedDefaultAgent)
    setValues(initialValues(resolvedDefaultAgent, hostId))
  }
  const [timeLimit, setTimeLimit] = useState<TimeLimitMinutes>(initial.form.timeLimit)
  const [kept, setKept] = useState<KeptRuns>(initial.form.kept)
  const keptOptions = useKeptRunsOptions(hostId, kept)
  const [scope, setScope] = useState<PermissionScope>(initial.form.scope)
  const [readRoots, setReadRoots] = useState<string[]>(initial.form.readRoots)
  const [permissionMode, setPermissionMode] = useState<WorkflowPermissionMode | null>(
    initial.form.permissionMode,
  )
  const [allowSubsessions, setAllowSubsessions] = useState(initial.form.allowSubsessions)
  const [botId, setBotId] = useState<string | null>(initial.form.botId)
  const [deliverTo, setDeliverTo] = useState<RoutineDelivery | null>(initial.form.deliverTo ?? null)
  const [schedule, setSchedule] = useState<Schedule>(initial.form.schedule)
  const [targetSessionId, setTargetSessionId] = useState<string | null>(
    initialTarget ?? initial.form.targetSessionId ?? null,
  )
  const [sendMode, setSendMode] = useState<RoutineSendMode>(initial.form.sendMode ?? 'queue')
  const target = useSessionsStore((s) => (targetSessionId ? s.byId[targetSessionId] : undefined))
  const canBind = hostRunsRoutinesInSessions(useProjectHostVersion(hostId))
  const [scheduleResetSeq, setScheduleResetSeq] = useState(0)
  const [scheduleProblem, setScheduleProblem] = useState<ScheduleProblem | null>(null)
  const [scheduleValidatedAt, setScheduleValidatedAt] = useState<number | undefined>(undefined)
  const now = useNow()
  const previewNow = scheduleValidatedAt !== undefined ? Math.max(now, scheduleValidatedAt) : now
  const activeExampleId = matchingRoutineExampleId({
    name,
    prompt,
    schedule,
    scope,
    permissionMode,
    allowSubsessions,
    readRoots,
  })
  const shownActiveExampleId = scheduleProblem ? null : activeExampleId
  const undoToastSeqRef = useRef(0)
  const undoSnapshotRef = useRef<{
    hostId: string | null
    name: string
    prompt: string
    scope: PermissionScope
    readRoots: string[]
    permissionMode: WorkflowPermissionMode | null
    allowSubsessions: boolean
    schedule: Schedule
    wasDirty: boolean
    nonTemplate: {
      projectPath: string | null
      projectChosen: boolean
      agentId: AgentId | null
      userPickedAgent: boolean
      valuesJson: string
      timeLimit: TimeLimitMinutes
      kept: KeptRuns
      botId: string | null
      deliverToJson: string
    }
  } | null>(null)

  const clearUndoToast = () => {
    undoToastSeqRef.current += 1
    undoSnapshotRef.current = null
    dismissToast('routine-example-undo')
  }

  const markDirty = () => {
    dirtyRef.current = true
  }

  const clearTemplateValidationError = () => {
    setError((current) =>
      current === t('routine.createMissingSchedule') || current === t('routine.createMissingPrompt')
        ? null
        : current,
    )
  }

  const applyExample = (id: RoutineExampleId) => {
    if (creating || creatingRef.current || id === shownActiveExampleId) return
    const chosen = routineExample(id)
    const hadCustomDraft =
      activeExampleId === null &&
      (name.trim().length > 0 ||
        prompt.trim().length > 0 ||
        readRoots.length > 0 ||
        permissionMode !== null ||
        allowSubsessions ||
        scope.level !== DEFAULT_SCOPE.level ||
        scope.web !== DEFAULT_SCOPE.web ||
        !schedulesEqual(schedule, DEFAULT_SCHEDULE) ||
        scheduleProblem !== null)
    const snapshot = hadCustomDraft
      ? {
          hostId,
          name,
          prompt,
          scope: { ...scope },
          readRoots: [...readRoots],
          permissionMode,
          allowSubsessions,
          schedule: cloneRoutineSchedule(schedule),
          wasDirty: dirtyRef.current,
          nonTemplate: {
            projectPath,
            projectChosen,
            agentId,
            userPickedAgent,
            valuesJson: JSON.stringify(values),
            timeLimit,
            kept,
            botId,
            deliverToJson: JSON.stringify(deliverTo ?? null),
          },
        }
      : undoSnapshotRef.current
    undoSnapshotRef.current = snapshot
    if (id !== activeExampleId || dirtyRef.current) {
      markDirty()
      dirtyBeforeNameEditRef.current = true
    }
    nameCancelledRef.current = false
    nameBeforeEditRef.current = chosen.name
    setName(chosen.name)
    setPrompt(chosen.prompt)
    setScope({ ...chosen.scope })
    setReadRoots([])
    setPermissionMode(null)
    setAllowSubsessions(false)
    setSchedule(cloneRoutineSchedule(chosen.schedule))
    setScheduleResetSeq((seq) => seq + 1)
    setScheduleProblem(null)
    setScheduleValidatedAt(undefined)
    clearTemplateValidationError()
    if (snapshot) {
      const toastSeq = ++undoToastSeqRef.current
      undoToast(
        { title: t('examples.appliedToast', { name: chosen.name }) },
        {
          label: t('examples.undo'),
          onClick: () => {
            if (
              !mountedRef.current ||
              creatingRef.current ||
              undoToastSeqRef.current !== toastSeq
            ) {
              return
            }
            undoToastSeqRef.current += 1
            undoSnapshotRef.current = null
            const latest = latestDraftRef.current
            const sameHost = latest.hostId === snapshot.hostId
            const nonTemplateChanged =
              !sameHost ||
              latest.projectPath !== snapshot.nonTemplate.projectPath ||
              latest.projectChosen !== snapshot.nonTemplate.projectChosen ||
              latest.agentId !== snapshot.nonTemplate.agentId ||
              latest.userPickedAgent !== snapshot.nonTemplate.userPickedAgent ||
              JSON.stringify(latest.values) !== snapshot.nonTemplate.valuesJson ||
              latest.timeLimit !== snapshot.nonTemplate.timeLimit ||
              latest.kept !== snapshot.nonTemplate.kept ||
              latest.botId !== snapshot.nonTemplate.botId ||
              JSON.stringify(latest.deliverTo ?? null) !== snapshot.nonTemplate.deliverToJson
            const nextDirty = snapshot.wasDirty || nonTemplateChanged
            const nextScope = { ...snapshot.scope }
            const nextReadRoots = sameHost ? [...snapshot.readRoots] : [...latest.readRoots]
            const nextSchedule = cloneRoutineSchedule(snapshot.schedule)

            dirtyRef.current = nextDirty
            dirtyBeforeNameEditRef.current = nextDirty
            nameCancelledRef.current = false
            nameBeforeEditRef.current = snapshot.name
            if (!nextDirty) {
              clearNewRoutineDraft(draftKey)
            } else {
              const { projectHostMismatch: liveMismatch } = resolveNewRoutineTargetHost({
                fixedHost,
                projectPath: latest.projectPath,
                defaultHostId,
                hostOfPath,
              })
              const liveHostKnown = latest.hostId === null || isKnownRemoteHost(latest.hostId)
              if (!discardingRef.current && !liveMismatch && liveHostKnown) {
                setNewRoutineDraft({
                  ...latest,
                  name: snapshot.name,
                  prompt: snapshot.prompt,
                  scope: nextScope,
                  readRoots: nextReadRoots,
                  permissionMode: snapshot.permissionMode,
                  allowSubsessions: snapshot.allowSubsessions,
                  schedule: nextSchedule,
                })
              }
            }
            setName(snapshot.name)
            setPrompt(snapshot.prompt)
            setScope(nextScope)
            if (sameHost) setReadRoots(nextReadRoots)
            setPermissionMode(snapshot.permissionMode)
            setAllowSubsessions(snapshot.allowSubsessions)
            setSchedule(nextSchedule)
            setScheduleResetSeq((seq) => seq + 1)
            setScheduleProblem(null)
            setScheduleValidatedAt(undefined)
            clearTemplateValidationError()
          },
        },
        {
          id: 'routine-example-undo',
          onDismiss: () => {
            if (undoToastSeqRef.current === toastSeq) {
              undoToastSeqRef.current += 1
              undoSnapshotRef.current = null
            }
          },
        },
      )
    }
  }

  const currentDraft: NewRoutineFormDraft = {
    key: draftKey,
    hostScope,
    hostId,
    name,
    prompt,
    projectPath,
    projectChosen,
    agentId,
    userPickedAgent,
    values,
    timeLimit,
    kept,
    scope,
    readRoots,
    permissionMode,
    allowSubsessions,
    botId,
    deliverTo,
    schedule,
    targetSessionId,
    sendMode,
  }
  const latestDraftRef = useRef(currentDraft)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearUndoToast()
    }
  }, [])
  useLayoutEffect(() => {
    latestDraftRef.current = currentDraft
  })

  // 持续同步未提交的新建例程表单草稿，按主机作用域隔离存储，切去其他会话或主机再返回时恢复。
  useEffect(() => {
    if (discardingRef.current || !dirtyRef.current || projectHostMismatch || !hostKnown) return
    setNewRoutineDraft({
      key: draftKey,
      hostScope,
      hostId,
      name,
      prompt,
      projectPath,
      projectChosen,
      agentId,
      userPickedAgent,
      values,
      timeLimit,
      kept,
      scope,
      readRoots,
      permissionMode,
      allowSubsessions,
      botId,
      deliverTo,
      schedule,
      targetSessionId,
      sendMode,
    })
  }, [
    draftKey,
    hostScope,
    hostId,
    projectHostMismatch,
    hostKnown,
    name,
    prompt,
    projectPath,
    projectChosen,
    agentId,
    userPickedAgent,
    values,
    timeLimit,
    kept,
    scope,
    readRoots,
    permissionMode,
    allowSubsessions,
    botId,
    deliverTo,
    schedule,
    targetSessionId,
    sendMode,
  ])

  useBackOnEscape()
  useEffect(() => {
    if (copy) {
      const input = nameField.current
      if (!input) return
      input.focus({ preventScroll: true })
      input.select()
      return
    }
    const field = promptField.current
    if (!field) return
    field.focus({ preventScroll: true })
    field.setSelectionRange(field.value.length, field.value.length)
  }, [copy])

  const missing = away
    ? t('routine.createHostAway')
    : !prompt.trim()
      ? t('routine.createMissingPrompt')
      : targetSessionId
        ? target
          ? scheduleProblem
            ? t('routine.createMissingSchedule')
            : null
          : t('target.missing')
        : !projectChosen || projectHostMismatch || !hostKnown
          ? t('routine.createMissingProject')
          : !agentId || agentAvailability === false
            ? t('routine.createMissingAgent')
            : scheduleProblem
              ? t('routine.createMissingSchedule')
              : null

  /** Opens the new Routine while the form still shows what was sent; a newer draft is kept. */
  const finishCreate = (routine: RoutineView, submittedDraft: NewRoutineFormDraft) => {
    const completion = resolveCreateCompletion({
      mounted: mountedRef.current,
      submitted: submittedDraft,
      current: latestDraftRef.current,
      storedDraft: readFormDraft<NewRoutineFormDraft>(draftKey),
    })
    if (completion.navigate) {
      discardingRef.current = true
      clearNewRoutineDraft(draftKey)
      openRoutine(routine.id, { replace: true })
      return
    }
    if (completion.clearStoredDraft) dropFormDraftIfMatching(draftKey, submittedDraft)
    toast(
      t('routine.createdToast', { name: routine.name.trim() || t('routine.untitled') }),
      { label: t('menu.open'), onClick: () => openRoutine(routine.id) },
      { tone: 'success' },
    )
  }

  const createBound = async (session: SessionSummary) => {
    if (validateSchedule(schedule, Date.now())) {
      setError(t('routine.createMissingSchedule'))
      return
    }
    const submittedDraft = currentDraft
    clearUndoToast()
    creatingRef.current = true
    setCreating(true)
    setError(null)
    try {
      const draft = boundDraft(session, sendMode, {
        name: name.trim(),
        prompt,
        trigger: { kind: 'schedule', schedule },
        scope,
        ...(permissionMode !== null ? { permissionMode } : {}),
        timeLimitMinutes: timeLimit,
        ...keptRunsFields(kept),
      })
      const routine = await useRoutinesStore.getState().create(draft, sessionHost(session.id))
      finishCreate(routine, submittedDraft)
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure))
      else toast(errorMessage(failure), undefined, { tone: 'warning' })
    } finally {
      creatingRef.current = false
      if (mountedRef.current) setCreating(false)
    }
  }

  const create = async () => {
    if (missing || creating) return
    if (target) return createBound(target)
    if (!agentId) return
    const liveWindowHost = windowHost()
    const liveFixedHost = liveWindowHost.kind === 'one' ? liveWindowHost.hostId : undefined
    const agentsState = useAgentsStore.getState()
    const submitNow = Date.now()
    const validation = validateNewRoutineSubmission({
      fixedHost,
      liveFixedHost,
      projectPath,
      projectChosen,
      agentId,
      botId,
      readRoots,
      defaultHostId,
      schedule,
      now: submitNow,
      checkAgentAvailability: (candidateAgent, targetHost) =>
        checkHostAgentAvailability(agentsState, candidateAgent, targetHost),
      resolveBotHome,
      isHostKnown: isKnownRemoteHost,
      hostOfPath,
    })
    if (!validation.ok) {
      if (validation.reason === 'invalid_schedule') {
        setScheduleProblem(validation.scheduleProblem)
        setScheduleValidatedAt(submitNow)
        setError(t('routine.createMissingSchedule'))
      } else if (
        validation.reason === 'project_host_mismatch' ||
        validation.reason === 'missing_project'
      ) {
        setError(t('routine.createMissingProject'))
      } else if (
        validation.reason === 'agent_not_on_host' ||
        validation.reason === 'missing_agent'
      ) {
        setError(t('routine.createMissingAgent'))
      }
      return
    }
    const targetHostId = validation.hostId
    const submittedDraft = currentDraft
    clearUndoToast()
    creatingRef.current = true
    setCreating(true)
    setError(null)
    try {
      const entry = optionsOn(useAgentOptionsStore.getState(), targetHostId)[agentId]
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
          ...keptRunsFields(kept),
        },
        targetHostId,
      )
      if (botId && deliverTo) {
        // The Routine is made by now: finish wiring delivery even if the user left the form.
        await useRoutinesStore
          .getState()
          .setDelivery(routine.id, deliverTo)
          .catch((failure: unknown) => toast(errorMessage(failure), undefined, { tone: 'warning' }))
      }
      finishCreate(routine, submittedDraft)
    } catch (failure) {
      if (mountedRef.current) setError(errorMessage(failure))
      else toast(errorMessage(failure), undefined, { tone: 'warning' })
    } finally {
      creatingRef.current = false
      if (mountedRef.current) setCreating(false)
    }
  }

  const cancelNew = () => {
    discardingRef.current = true
    clearNewRoutineDraft(draftKey)
    // One started from a session goes back to it, with its board as it was left.
    const from = initialTarget ? useSessionsStore.getState().byId[initialTarget] : undefined
    if (!from) return openRoutines({ toList: true, restoreScroll: true })
    backTo({ kind: 'session', sessionId: from.id }, () => openSession(from.id, from.projectPath))
    // The sidebar's Routines must open its list, not the page just cancelled.
    useViewStore.setState({ lastRoutinesView: { kind: 'routines' } })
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
        ...(initialProjectPath ? { projectPath: initialProjectPath } : {}),
      }}
      bar={
        <>
          <span className="k-routine__title">
            <RoutineMark agent={agentId} hostId={hostId} />
            <span className="k-routine__name-wrap">
              <input
                ref={nameField}
                className="k-routine__name"
                value={name}
                maxLength={ROUTINE_NAME_CHARS}
                placeholder={t('routine.untitled')}
                aria-label={t('routine.name')}
                title={t('routine.rename')}
                autoComplete="off"
                spellCheck={false}
                onFocus={() => {
                  nameBeforeEditRef.current = name
                  dirtyBeforeNameEditRef.current = dirtyRef.current
                  nameCancelledRef.current = false
                }}
                onChange={(event) => {
                  markDirty()
                  setName(event.target.value)
                }}
                onBlur={(event) => {
                  if (nameCancelledRef.current) {
                    nameCancelledRef.current = false
                    return
                  }
                  nameBeforeEditRef.current = event.currentTarget.value
                  dirtyBeforeNameEditRef.current = dirtyRef.current
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing || event.keyCode === 229) return
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    nameBeforeEditRef.current = event.currentTarget.value
                    dirtyBeforeNameEditRef.current = dirtyRef.current
                    event.currentTarget.blur()
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    nameCancelledRef.current = true
                    const previousName = nameBeforeEditRef.current
                    setName(previousName)
                    if (!dirtyBeforeNameEditRef.current) {
                      dirtyRef.current = false
                      clearNewRoutineDraft(draftKey)
                    }
                    event.currentTarget.blur()
                  }
                }}
              />
              <button
                type="button"
                className="k-routine__rename"
                aria-label={t('routine.rename')}
                title={t('routine.rename')}
                onMouseDown={(event) => {
                  if (document.activeElement === nameField.current) event.preventDefault()
                }}
                onClick={() => {
                  const input = nameField.current
                  if (!input) return
                  input.focus()
                  input.select()
                }}
              >
                <Icon icon={Edit02Icon} size={13} />
              </button>
            </span>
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
        <NewRoutineExamples
          activeId={shownActiveExampleId}
          isDuplicate={copy !== null}
          onSelect={applyExample}
        />
        <div className="k-routine__grid">
          <RoutineFields
            isNew
            hostId={hostId}
            projectHost={fixedHost}
            prompt={prompt}
            onPrompt={(nextPrompt) => {
              markDirty()
              setPrompt(nextPrompt)
            }}
            promptField={promptField}
            projectPath={projectPath}
            noProject={projectChosen && projectPath === null}
            onProject={(path) => {
              const next = applyNewRoutineProjectChange({
                current: {
                  hostId,
                  agentId,
                  userPickedAgent,
                  values,
                  readRoots,
                  botId,
                },
                fixedHost,
                defaultHostId,
                nextProjectPath: path,
                resolveDefaultAgent: (on) => readHostDefaultAgent(on, useAgentsStore.getState()),
                resolveInitialValues: initialValues,
                isHostKnown: isKnownRemoteHost,
                hostOfPath,
              })
              if (!next) return
              markDirty()
              setProjectPath(next.projectPath)
              setProjectChosen(next.projectChosen)
              if (next.hostId !== hostId) {
                setUserPickedAgent(next.userPickedAgent)
                setAgentId(next.agentId)
                setValues(next.values)
                setReadRoots(next.readRoots)
                setBotId(next.botId)
                setDeliverTo(null)
              }
            }}
            onProjectError={setError}
            agentId={agentId}
            values={values}
            onChoose={(id, model) => {
              markDirty()
              setUserPickedAgent(true)
              setAgentId(id)
              const entry = optionsOn(useAgentOptionsStore.getState(), hostId)[id]
              const seed =
                id === agentId
                  ? { ...values }
                  : { ...(picksOf(useAgentOptionsStore.getState(), hostId, id) ?? {}) }
              setValues(applyMenuModelChoice(entry, id, seed, model))
            }}
            onValues={(optionId, value) => {
              markDirty()
              setValues((current) => ({ ...current, [optionId]: value }))
            }}
            timeLimit={timeLimit}
            onTimeLimit={(nextTimeLimit) => {
              markDirty()
              setTimeLimit(nextTimeLimit)
            }}
            kept={{
              ...keptOptions,
              choose: (value) => {
                markDirty()
                setKept(parseKeptRuns(value))
              },
            }}
            scope={scope}
            onScope={(nextScope) => {
              markDirty()
              setScope(nextScope)
            }}
            readRoots={readRoots}
            onReadRoots={(nextReadRoots) => {
              markDirty()
              setReadRoots(nextReadRoots)
            }}
            onReadRootsError={setError}
            permissionMode={permissionMode}
            onPermissionMode={(nextPermissionMode) => {
              markDirty()
              setPermissionMode(nextPermissionMode)
            }}
            allowSubsessions={allowSubsessions}
            onAllowSubsessions={(nextAllowSubsessions) => {
              markDirty()
              setAllowSubsessions(nextAllowSubsessions)
            }}
            botId={botId}
            onBotId={(nextBotId) => {
              if (nextBotId !== null && resolveBotHome(nextBotId) !== hostId) return
              markDirty()
              setBotId(nextBotId)
              setDeliverTo(null)
            }}
            deliverTo={deliverTo}
            onDeliverTo={(to) => {
              markDirty()
              setDeliverTo(to)
            }}
            schedule={schedule}
            savedSchedule={null}
            scheduleResetKey={scheduleResetSeq}
            {...(scheduleValidatedAt !== undefined ? { scheduleValidatedAt } : {})}
            onSchedule={(nextSchedule) => {
              markDirty()
              setSchedule(nextSchedule)
            }}
            onScheduleProblem={(nextProblem) => {
              setScheduleProblem(nextProblem)
              if (nextProblem === null) {
                setError((current) =>
                  current === t('routine.createMissingSchedule') ? null : current,
                )
              }
            }}
            target={
              canBind
                ? {
                    value: targetSessionId,
                    sendMode,
                    onChange: (next) => {
                      markDirty()
                      setTargetSessionId(next)
                      setError(null)
                    },
                    onSendMode: (next) => {
                      markDirty()
                      setSendMode(next)
                    },
                  }
                : null
            }
          />
          <RunsCard>
            <RunsEmpty
              hint={scheduleProblem ? t('runsHint.new') : firstRunHint(schedule, previewNow)}
            />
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
    <div data-kettu-region="routines" className="flex h-full flex-col">
      <SettingsStyles />
      <TopBar className="k-routine__bar">
        <button type="button" className="k-back" onClick={leaveRoutine}>
          <Icon icon={ArrowLeft01Icon} size={15} />
          {t('routine.back')}
        </button>
        {bar}
      </TopBar>
      <div
        ref={scroller}
        className="k-scroll"
        onScroll={(event) => {
          if (scrollKey) rememberRoutineScroll(scrollKey, event.currentTarget.scrollTop)
        }}
      >
        <div className="k-routine">
          <div className="k-routine__body">{children}</div>
        </div>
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
  holdText = null,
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
  deliverTo,
  onDeliverTo,
  schedule,
  savedSchedule,
  scheduleResetKey,
  scheduleValidatedAt,
  done = false,
  timeZone,
  onSchedule,
  onScheduleProblem,
  target = null,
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
  kept: KeptRunsOptions & {
    choose: (value: `${KeptRuns}`) => void
    disabled?: boolean
    review?: ReactNode
  }
  /** Why its runs go no further than the turn that asked for it. */
  holdText?: string | null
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
  deliverTo: RoutineDelivery | null
  onDeliverTo: (to: RoutineDelivery | null) => void
  schedule: Schedule
  savedSchedule: Schedule | null
  scheduleResetKey?: number
  scheduleValidatedAt?: number
  /** A one-time routine that has run. */
  done?: boolean
  /** Host fallback IANA time zone for existing legacy schedules that store none. */
  timeZone?: string
  onSchedule: (schedule: Schedule) => void
  onScheduleProblem?: (problem: ScheduleProblem | null) => void
  /** The session its runs go into; null where the host runs none in the user's sessions. */
  target?: Omit<ComponentProps<typeof TargetSessionField>, 'hostId' | 'level'> | null
}) {
  const { t } = useTranslation('routines')
  const { t: tBots } = useTranslation('bots')
  // A run in the user's own session works with that session's project, agent and Bot.
  const bound = (target?.value ?? null) !== null
  const projects = useProjectsStore((s) => s.projects)
  const hostPlatform =
    useHostPlatformsStore((s) => hostPlatformById(s, hostId)) ??
    (hostId === null ? platform : 'linux')
  const hostOffline = useHostAway(hostId) !== null
  const delivers = hostSendsRoutineResults(useProjectHostVersion(hostId))
  const botsById = useBotsStore((s) => s.byId)
  const botHomes = useBotsStore((s) => s.homes)
  const botsLoaded = useBotsStore((s) => (hostId ?? '') in s.loadedHosts)
  const botsLoading = useBotsStore((s) => (hostId ?? '') in s.loadingHosts)
  const botsError = useBotsStore((s) =>
    hostId === null ? s.error !== null : hostId in s.remoteErrors,
  )
  useEffect(() => {
    if (hostOffline) return
    const state = useBotsStore.getState()
    const hostKey = hostId ?? ''
    if (hostKey in state.loadedHosts || hostKey in state.loadingHosts) return
    void state.load(hostId)
  }, [hostId, hostOffline])
  const allHostBots = useMemo(
    () =>
      sortBotsByPriority(botsOn(botsById, botHomes, hostId)).map((bot) => ({
        bot,
        away: hostOffline,
      })),
    [botsById, botHomes, hostId, hostOffline],
  )
  const resolvedBot = resolveRoutineBot({
    hostId,
    botId,
    byId: botsById,
    homes: botHomes,
    botsLoaded,
    botsLoading,
    botsError,
    hostOffline,
  })
  const hostBots = useFilteredBotEntries(allHostBots, {
    alwaysKeepId: resolvedBot.bot?.id ?? null,
  }).visible.map((entry) => entry.bot)
  const botGrantLevel =
    resolvedBot.bot !== null
      ? botRoutineGrantLevel(resolvedBot.bot, projects, hostId, projectPath, hostPlatform)
      : null
  const selectedBotValue = resolvedBot.scopedBotId ?? botId
  const hasSelectedBot =
    resolvedBot.bot !== null && hostBots.some((bot) => bot.id === resolvedBot.bot!.id)
  const botOptions = [
    { value: '', label: tBots('channels.routineAssignNone') },
    ...(selectedBotValue !== null && !hasSelectedBot
      ? [
          {
            value: selectedBotValue,
            label: resolvedBot.missingBot ? t('row.missingBot') : tBots('work.botFallback'),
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
        {target && (
          <TargetSessionField
            hostId={hostId}
            level={runLevelOf({ scope, permissionMode })}
            {...target}
          />
        )}
        {!bound && (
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
        )}
        {!bound && (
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
        )}
        {!bound && (hostBots.length > 0 || selectedBotValue !== null) && (
          <Row
            title={tBots('channels.routineAssignTitle')}
            note={tBots('channels.routineAssignHint')}
          >
            <Select
              label={tBots('channels.routineAssignTitle')}
              value={selectedBotValue ?? ''}
              options={botOptions}
              onChange={(value) => onBotId(value ? value : null)}
            />
          </Row>
        )}
        {!bound && botId !== null && delivers && (
          <DeliveryField hostId={hostId} botId={botId} value={deliverTo} onChange={onDeliverTo} />
        )}
      </div>
      <Head title={t('routine.schedule')} note={t('routine.scheduleHint')} />
      <ScheduleField
        key={scheduleResetKey}
        schedule={schedule}
        saved={savedSchedule}
        done={done}
        {...(timeZone ? { timeZone } : {})}
        {...(scheduleValidatedAt !== undefined ? { validatedAt: scheduleValidatedAt } : {})}
        onSchedule={onSchedule}
        {...(onScheduleProblem ? { onProblem: onScheduleProblem } : {})}
      />
      <Head title={t('routine.permissions')} note={t('routine.permissionsHint')} />
      {holdText && (
        <div className="ui-sg-card k-perm-extra">
          <div className="k-perm-notice" role="note">
            <Icon icon={Alert02Icon} size={15} />
            <span>{holdText}</span>
          </div>
        </div>
      )}
      <PermissionField
        scope={scope}
        agentId={agentId}
        onChange={onScope}
        readRoots={readRoots}
        {...(bound ? {} : { onReadRoots })}
        onReadRootsError={onReadRootsError}
        hostId={hostId}
        permissionMode={permissionMode}
        onPermissionMode={onPermissionMode}
        allowSubsessions={allowSubsessions}
        {...(bound ? {} : { onAllowSubsessions })}
        botBound={botId !== null}
        botGrantLevel={botGrantLevel}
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
        {!bound && (
          <Row title={t('routine.keptRuns')} note={kept.description}>
            {kept.review}
            <Select
              label={t('routine.keptRuns')}
              value={kept.value}
              options={kept.options}
              disabled={kept.disabled}
              onChange={kept.choose}
            />
          </Row>
        )}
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
      if (
        document.querySelector(
          '[data-open][data-slot$="-content"]:not([data-slot="collapsible-content"])',
        )
      ) {
        return
      }
      if (useViewStore.getState().settings.open) return
      event.preventDefault()
      leaveRoutine()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
}

function checkHostAgentAvailability(
  agentsState: Pick<AgentsStore, 'loaded' | 'order' | 'byId' | 'hosts' | 'hostsLoaded'>,
  agentId: AgentId,
  hostId: string | null,
): AgentAvailability {
  const candidate = agentsOn(agentsState, hostId).byId[agentId]
  if (candidate) return canStart(candidate) && !candidate.hidden
  const loaded = hostId === null ? agentsState.loaded : agentsState.hostsLoaded[hostId] === true
  return loaded ? false : 'unknown'
}

function resolveBotHome(botId: string): string | null {
  const { homes } = useBotsStore.getState()
  return Object.hasOwn(homes, botId) ? (homes[botId] ?? null) : botHost(botId)
}

/** The host of a listed session that takes a Routine's runs, for a draft bound to it. */
function targetHostOf(sessionId: string): string | null | undefined {
  const session = useSessionsStore.getState().byId[sessionId]
  return session && takesRoutineRuns(session) ? sessionHost(sessionId) : undefined
}

function isKnownRemoteHost(hostId: string): boolean {
  const state = useHostsStore.getState()
  if (state.status === null) return true
  return otherHosts(state).some((h) => h.id === hostId)
}

function initialValues(agentId: AgentId | null, hostId: string | null): OptionValues {
  if (!agentId) return {}
  const store = useAgentOptionsStore.getState()
  const entry = optionsOn(store, hostId)[agentId]
  return entry ? startValues(entry, picksOf(store, hostId, agentId)) : {}
}
