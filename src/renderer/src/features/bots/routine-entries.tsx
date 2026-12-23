// Bot-scoped Routines inside Bot Settings -> Who can reach it: list rows with quick toggle/run,
// an inline detail/edit page with recent run history, and a streamlined creation page that
// defaults to inheriting the Bot's agent, model, effort, workspace, grants, and guardrails.

import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUpRight01Icon,
  Clock01Icon,
  PauseIcon,
  PlayIcon,
  SparklesIcon,
  StopCircleIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { Project } from '@shared/agent-host'
import {
  botRoutinePermissionAllowed,
  capBotRoutinePermissionMode,
  workflowPermissionOfGrantLevel,
} from '@shared/bot-grants'
import {
  botRoutineGrantLevel,
  botRoutineRunSessionPath,
  botRoutineWorkspaceName,
  botRoutineWorkspaces,
  botRoutineWorkspaceValue,
} from '@shared/bot-routine-workspace'
import type { BotGrantLevel, BotView } from '@shared/bots'
import { WORKFLOW_PERMISSION_MODES, type WorkflowPermissionMode } from '@shared/permission-modes'
import { activeRoutineEditingError, displayedRoutineFields } from '@shared/routine-editing-draft'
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
import { validateSchedule, type ScheduleProblem } from '@shared/schedule'
import { Icon } from '@renderer/components/affect/app-shell'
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
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { SheetTextarea } from '@renderer/components/ui/themed-field'
import { RoutinePermissionEffect } from '@renderer/features/permissions/routine-permission-effect'
import { openActiveRun } from '@renderer/features/routines/actions'
import { DeleteRoutineDialog } from '@renderer/features/routines/delete-routine-dialog'
import { FailedRunDetails } from '@renderer/features/routines/failed-run'
import { useHoldText } from '@renderer/features/routines/hold-text'
import { Notice, SettingsStyles as RoutineSettingsStyles } from '@renderer/features/routines/kit'
import {
  cloneSchedule,
  isFailedWithoutSession,
  minutesLabel,
  pauseNotice,
  routineState,
  runDuration,
  runEntries,
  runStatus,
  runSummary,
  runTime,
  runTone,
  runTrigger,
  runWord,
  scheduleWords,
  stateText,
  type RunEntry,
} from '@renderer/features/routines/model'
import { RunMark } from '@renderer/features/routines/run-mark'
import { ScheduleField } from '@renderer/features/routines/schedule-field'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { TurnDots } from '@renderer/features/session/turn-dots'
import {
  DangerButton,
  Pill,
  SetButton,
  SetInput,
  SettingSelect,
  SettingSwitch,
} from '@renderer/features/settings/controls'
import {
  EmptyRow,
  GroupLabel,
  ItemLine,
  ItemPageHeader,
  ItemRow,
  RowGroup,
} from '@renderer/features/settings/rows'
import { errorMessage, routineHost } from '@renderer/lib/host'
import { platform } from '@renderer/lib/platform'
import { useNow } from '@renderer/lib/use-now'
import { optionsOn, useAgentOptionsStore } from '@renderer/stores/agent-options'
import { agentName } from '@renderer/stores/agents'
import { hostPlatformById, useHostPlatformsStore } from '@renderer/stores/host-platforms'
import { useProjectsStore } from '@renderer/stores/projects'
import {
  acquireRoutineDraftSaver,
  hostTimeZoneOf,
  useRoutinesStore,
} from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { Fact, PlainRow, Section } from './entry-rows'

const SCOPE_LEVELS: readonly PermissionScope['level'][] = ['read', 'edit', 'commands']

type PermissionModeSelectValue = '' | WorkflowPermissionMode

function permissionModeTextKey(mode: WorkflowPermissionMode) {
  switch (mode) {
    case 'ask':
      return { label: 'permission.mode.ask', desc: 'permission.mode.askDesc' } as const
    case 'accept-edits':
      return {
        label: 'permission.mode.acceptEdits',
        desc: 'permission.mode.acceptEditsDesc',
      } as const
    case 'auto':
      return { label: 'permission.mode.auto', desc: 'permission.mode.autoDesc' } as const
    case 'full-access':
      return {
        label: 'permission.mode.fullAccess',
        desc: 'permission.mode.fullAccessDesc',
      } as const
  }
}

function BotRoutinePermissionModeRow({
  permissionMode,
  grantLevel,
  onChange,
}: {
  permissionMode: WorkflowPermissionMode | null
  grantLevel: BotGrantLevel | null
  onChange: (mode: WorkflowPermissionMode | null) => void
}) {
  const { t: tr } = useTranslation('routines')
  const effectivePermissionMode = capBotRoutinePermissionMode(permissionMode, grantLevel)
  const maxMode = grantLevel !== null ? workflowPermissionOfGrantLevel(grantLevel) : null
  const maxLabel = maxMode !== null ? tr(permissionModeTextKey(maxMode).label) : null
  const configuredLabel =
    permissionMode !== null ? tr(permissionModeTextKey(permissionMode).label) : null
  const effectiveLabel =
    effectivePermissionMode !== null
      ? tr(permissionModeTextKey(effectivePermissionMode).label)
      : null
  const modeCapped = permissionMode !== null && effectivePermissionMode !== permissionMode
  const modeDisabled = grantLevel === null && permissionMode === null
  const isFullAccess = effectivePermissionMode === 'full-access'
  const description =
    grantLevel === 'full'
      ? tr('permission.mode.botFullDescription')
      : grantLevel !== null && maxLabel
        ? tr('permission.mode.botCappedDescription', { max: maxLabel })
        : tr('permission.mode.botNoGrantDescription')
  const options: {
    value: PermissionModeSelectValue
    label: string
    hint: string
    divider?: boolean
    disabled?: boolean
    danger?: boolean
  }[] = [
    {
      value: '',
      label: tr('permission.mode.followScope'),
      hint: tr('permission.mode.followScopeDesc'),
    },
    ...WORKFLOW_PERMISSION_MODES.map((mode, index) => {
      const keys = permissionModeTextKey(mode)
      const disabled = !botRoutinePermissionAllowed(mode, grantLevel)
      return {
        value: mode,
        label: tr(keys.label),
        hint: disabled ? tr('permission.mode.botOptionExceedsGrant') : tr(keys.desc),
        ...(index === 0 ? { divider: true } : {}),
        ...(disabled ? { disabled: true } : {}),
        ...(mode === 'full-access' && !disabled ? { danger: true } : {}),
      }
    }),
  ]
  const selectValue: PermissionModeSelectValue = permissionMode ?? ''

  return (
    <>
      <PlainRow name={tr('permission.mode.name')} line={description}>
        <SettingSelect<PermissionModeSelectValue>
          label={tr('permission.mode.name')}
          value={selectValue}
          disabled={modeDisabled}
          className="kbm-select"
          options={options}
          onChange={(next) => onChange(next === '' ? null : next)}
        />
      </PlainRow>
      {modeCapped && configuredLabel && (
        <div className="k-perm-notice" role="note">
          <Icon icon={Alert02Icon} size={15} />
          <span>
            {effectiveLabel
              ? tr('permission.mode.botCappedNotice', {
                  configured: configuredLabel,
                  effective: effectiveLabel,
                })
              : tr('permission.mode.botNoGrantNotice', {
                  configured: configuredLabel,
                })}
          </span>
        </div>
      )}
      {isFullAccess && (
        <div className="k-perm-danger" role="note">
          <Icon icon={Alert02Icon} size={15} />
          <span>{tr('permission.mode.fullAccessWarning')}</span>
        </div>
      )}
    </>
  )
}

function warn(error: unknown): void {
  toast(errorMessage(error), undefined, { tone: 'warning' })
}

/** Whether a Bot-bound routine currently follows its Bot's agent/model/effort rather than an explicit override. */
function isFollowingBotAgent(bot: BotView, routine: RoutineView): boolean {
  return (
    routine.inheritBotAgent === true ||
    (routine.options.length === 0 && routine.agentId === bot.agentId)
  )
}

/** Human-readable Bot agent + model + effort summary for inheritance display. */
function useBotAgentSummary(bot: BotView, home: string | null): string {
  const levelName = useLevelName()
  const options = useAgentOptionsStore((s) => optionsOn(s, home)[bot.agentId])
  const modelName = useMemo(() => {
    if (!bot.model) return null
    const modelOpt = options?.config.find((o) => o.category === 'model')
    return modelOpt?.choices?.find((c) => c.value === bot.model)?.name ?? bot.model
  }, [options, bot.model])
  const effortName = useMemo(() => {
    if (!bot.effort) return null
    const levelOpt =
      (bot.model ? options?.levels[bot.model] : undefined) ??
      options?.config.find((o) => o.category === 'thought_level')
    return levelName(bot.effort, levelOpt?.choices?.find((c) => c.value === bot.effort)?.name)
  }, [options, bot.model, bot.effort, levelName])
  return [agentName(bot.agentId, home), modelName, effortName].filter(Boolean).join(' · ')
}

/** Human-readable routine override agent + model summary when a legacy routine overrides its Bot. */
function useRoutineAgentSummary(routine: RoutineView, home: string | null): string {
  const options = useAgentOptionsStore((s) => optionsOn(s, home)[routine.agentId])
  const modelValue =
    routine.options.find((o) => o.id === 'model')?.value ??
    options?.config
      .filter((o) => o.category === 'model')
      .map((o) => routine.options.find((item) => item.id === o.id)?.value)
      .find((v): v is string => typeof v === 'string')
  const modelName =
    typeof modelValue === 'string'
      ? (options?.config
          .find((o) => o.category === 'model')
          ?.choices?.find((c) => c.value === modelValue)?.name ?? modelValue)
      : null
  return [agentName(routine.agentId, home), modelName].filter(Boolean).join(' · ')
}

function RoutineStatePill({ routine }: { routine: RoutineView }) {
  const { t } = useTranslation('bots')
  const state = routineState(routine)
  switch (state.kind) {
    case 'running':
      return (
        <Pill tone="primary">
          <TurnDots phase="working" className="size-2.5 shrink-0" />
          {t('manage.routineStateRunning')}
        </Pill>
      )
    case 'waiting':
      return <Pill tone="warning">{t('manage.routineStateWaiting')}</Pill>
    case 'queued':
      return <Pill tone="neutral">{t('manage.routineStateQueued')}</Pill>
    case 'paused':
      return <Pill tone="warning">{t('manage.routineStatePaused')}</Pill>
    case 'done':
      return <Fact>{t('manage.routineStateDone')}</Fact>
    case 'off':
      return <Fact>{t('manage.routineStateOff')}</Fact>
    default:
      return <Pill tone="success">{t('manage.routineStateOn')}</Pill>
  }
}

function BotGuardrailsFacts({ bot }: { bot: BotView }) {
  const { t } = useTranslation('bots')
  const items: string[] = []
  if (bot.limits.maxDaily !== null) {
    items.push(t('manage.routineGuardrailDaily', { count: bot.limits.maxDaily }))
  }
  if (bot.limits.maxConcurrent !== null) {
    items.push(t('manage.routineGuardrailConcurrent', { count: bot.limits.maxConcurrent }))
  }
  if (bot.limits.timeLimitMinutes !== null) {
    items.push(
      t('manage.routineGuardrailTimeLimit', {
        limit: minutesLabel(bot.limits.timeLimitMinutes),
      }),
    )
  }
  if (items.length === 0) return null
  return (
    <span className="kbr-guardrails">
      {items.map((item) => (
        <Pill key={item} tone="neutral">
          {item}
        </Pill>
      ))}
    </span>
  )
}

/** Routines belonging to this Bot inside Bot Settings -> Who can reach it. */
export function BotRoutineRows({
  bot,
  home,
  routines,
  onOpen,
  onNew,
}: {
  bot: BotView
  home: string | null
  routines: readonly RoutineView[]
  onOpen: (id: string) => void
  onNew: () => void
}) {
  const { t } = useTranslation('bots')
  const projects = useProjectsStore((s) => s.projects)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)

  const workspaceLabel = (routine: RoutineView): string => {
    if (routine.projectPath === null)
      return t('manage.routineWorkspaceOwnShort', { name: bot.name })
    return botRoutineWorkspaceName(routine.projectPath, projects, home, bot.grants)
  }

  return (
    <Section label={t('manage.routines')} count={routines.length || undefined}>
      {routines.map((routine) => {
        const activeRun = routine.activeRun
        const stopping = !!activeRun && stoppingRunId === activeRun.id
        return (
          <div
            key={routine.id}
            className="k-row"
            data-dim={!routine.enabled && !activeRun ? '' : undefined}
          >
            <ItemRow
              item={`routine:${routine.id}`}
              label={t('manage.routineOpen', { name: routine.name })}
              tile={<Icon icon={Clock01Icon} size={16} />}
              name={routine.name}
              right={
                <span className="kbm-pair">
                  <RoutineStatePill routine={routine} />
                  {activeRun ? (
                    <SetButton
                      variant="ghost"
                      icon={
                        stopping ? (
                          <Spinner className="size-3.5" />
                        ) : (
                          <Icon icon={StopCircleIcon} size={14} />
                        )
                      }
                      disabled={stopping}
                      aria-label={t('manage.routineStopRun')}
                      onClick={() => {
                        setStoppingRunId(activeRun.id)
                        void useRoutinesStore
                          .getState()
                          .cancelRun(routine.id, activeRun.id)
                          .catch((error: unknown) => {
                            setStoppingRunId(null)
                            warn(error)
                          })
                      }}
                    >
                      {t(stopping ? 'manage.routineStoppingRun' : 'manage.routineStopRun')}
                    </SetButton>
                  ) : (
                    <SetButton
                      variant="ghost"
                      icon={<Icon icon={PlayIcon} size={14} />}
                      aria-label={t('manage.routineRunNow')}
                      onClick={() => {
                        void useRoutinesStore
                          .getState()
                          .runNow(routine.id)
                          .catch((error: unknown) => warn(error))
                      }}
                    >
                      {t('manage.routineRunNow')}
                    </SetButton>
                  )}
                  <SettingSwitch
                    label={t(
                      routine.enabled
                        ? 'manage.routineDisableSwitch'
                        : 'manage.routineEnableSwitch',
                      {
                        name: routine.name,
                      },
                    )}
                    checked={routine.enabled}
                    onChange={(enabled) => {
                      void useRoutinesStore
                        .getState()
                        .update(routine.id, { enabled })
                        .catch((error: unknown) => warn(error))
                    }}
                  />
                </span>
              }
              onOpen={() => onOpen(routine.id)}
            >
              <ItemLine>
                {[scheduleWords(routine.trigger.schedule), workspaceLabel(routine)].join(' · ')}
              </ItemLine>
            </ItemRow>
          </div>
        )
      })}
      <div className="k-row kbg-add">
        <button type="button" className="kbg-add__row" onClick={onNew}>
          <span className="kbg-add__fill" aria-hidden />
          <Icon icon={Add01Icon} size={15} />
          {t('manage.routineAssign', { name: bot.name })}
        </button>
      </div>
    </Section>
  )
}

/** Streamlined Bot-scoped routine creation page inside Bot Settings. */
export function NewBotRoutinePage({
  bot,
  home,
  onBack,
  onCreated,
}: {
  bot: BotView
  home: string | null
  onBack: () => void
  onCreated: (routineId: string) => void
}) {
  const { t } = useTranslation('bots')
  const { t: tr } = useTranslation('routines')
  const projects = useProjectsStore((s) => s.projects)
  const hostPlatform =
    useHostPlatformsStore((s) => hostPlatformById(s, home)) ?? (home === null ? platform : 'linux')
  const hostTimeZone = useRoutinesStore((s) => hostTimeZoneOf(s, home))
  const agentSummary = useBotAgentSummary(bot, home)
  const ids = { name: useId(), prompt: useId() }

  const defaultTimeLimit: TimeLimitMinutes =
    bot.limits.timeLimitMinutes !== null
      ? (Math.min(DEFAULT_TIME_LIMIT, bot.limits.timeLimitMinutes) as TimeLimitMinutes)
      : DEFAULT_TIME_LIMIT

  const [name, setName] = useState('')
  const [prompt, setPrompt] = useState('')
  const [schedule, setSchedule] = useState<Schedule>(() => cloneSchedule(DEFAULT_SCHEDULE))
  const [scheduleProblem, setScheduleProblem] = useState<ScheduleProblem | null>(null)
  const [scheduleValidatedAt, setScheduleValidatedAt] = useState<number | undefined>(undefined)
  const [projectPath, setProjectPath] = useState<string | null>(null)
  const [scope, setScope] = useState<PermissionScope>(() => ({ ...DEFAULT_SCOPE }))
  const [permissionMode, setPermissionMode] = useState<WorkflowPermissionMode | null>(null)
  const [allowSubsessions, setAllowSubsessions] = useState(false)
  const [timeLimit, setTimeLimit] = useState<TimeLimitMinutes>(defaultTimeLimit)
  const [kept, setKept] = useState<KeptRunSessions>(DEFAULT_KEPT_RUN_SESSIONS)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const workspaces = useMemo(
    () => botRoutineWorkspaces(bot, projects, home, projectPath),
    [bot, projects, home, projectPath],
  )
  const grantLevel = useMemo(
    () => botRoutineGrantLevel(bot, projects, home, projectPath, hostPlatform),
    [bot, projects, home, projectPath, hostPlatform],
  )
  const canCreate = prompt.trim().length > 0 && scheduleProblem === null && !busy
  const timeLimitCapped =
    bot.limits.timeLimitMinutes !== null && timeLimit > bot.limits.timeLimitMinutes

  const create = async () => {
    if (!canCreate) return
    const submitNow = Date.now()
    const liveProblem = validateSchedule(schedule, submitNow)
    if (liveProblem !== null) {
      setScheduleProblem(liveProblem)
      setScheduleValidatedAt(submitNow)
      setError(tr('routine.createMissingSchedule'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const created = await useRoutinesStore.getState().create(
        {
          name: name.trim(),
          prompt: prompt.trim(),
          agentId: bot.agentId,
          projectPath,
          botId: bot.id,
          inheritBotAgent: true,
          options: [],
          trigger: { kind: 'schedule', schedule },
          scope,
          ...(permissionMode !== null ? { permissionMode } : {}),
          ...(allowSubsessions ? { allowSubsessions: true } : {}),
          timeLimitMinutes: timeLimit,
          keptRunSessions: kept,
        },
        home,
      )
      onCreated(created.id)
    } catch (failure) {
      setError(errorMessage(failure))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <RoutineSettingsStyles />
      <ItemPageHeader
        back={t('manage.pages.routines')}
        onBack={onBack}
        item="routine:new"
        icon={<Icon icon={Clock01Icon} size={24} />}
        title={t('manage.routineNew')}
        subtitle={t('manage.routineNewSub', { name: bot.name })}
      />
      <div className="k-groups">
        {error && (
          <Notice tone="red" mark={<Icon icon={Alert02Icon} size={16} />}>
            {error}
          </Notice>
        )}

        <div className="kbr-inherit-banner">
          <span className="kbr-inherit-banner__ico" aria-hidden>
            <Icon icon={SparklesIcon} size={15} />
          </span>
          <div className="kbr-inherit-banner__body">
            <div className="kbr-inherit-banner__title">
              {t('manage.routineInheritSummary', { name: bot.name })}
            </div>
            <div className="kbr-inherit-banner__meta">
              <span>{agentSummary}</span>
              <BotGuardrailsFacts bot={bot} />
            </div>
          </div>
        </div>

        <section aria-label={t('manage.routineNew')} className="k-group">
          <RowGroup>
            <div className="k-row">
              <div className="kbh-form">
                <div className="kbh-field">
                  <label htmlFor={ids.name}>{t('manage.routineName')}</label>
                  <SetInput
                    id={ids.name}
                    className="k-input--full"
                    value={name}
                    maxLength={ROUTINE_NAME_CHARS}
                    placeholder={t('manage.routineNamePlaceholder')}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <div className="kbh-field">
                  <label htmlFor={ids.prompt}>{t('manage.routinePrompt')}</label>
                  <SheetTextarea
                    id={ids.prompt}
                    className="k-input k-input--full kbh-textarea"
                    value={prompt}
                    placeholder={t('manage.routinePromptPlaceholder', { name: bot.name })}
                    autoFocus
                    onChange={(e) => setPrompt(e.target.value)}
                  />
                  <span className="kbh-field__hint">
                    {t('manage.routinePromptHint', { name: bot.name })}
                  </span>
                </div>
              </div>
            </div>
          </RowGroup>
        </section>

        <section aria-label={t('manage.routineSchedule')} className="k-group kbr-schedule-group">
          <GroupLabel group={{ id: 'routine-schedule', label: t('manage.routineSchedule') }} />
          <ScheduleField
            schedule={schedule}
            saved={null}
            {...(hostTimeZone ? { timeZone: hostTimeZone } : {})}
            {...(scheduleValidatedAt !== undefined ? { validatedAt: scheduleValidatedAt } : {})}
            onSchedule={setSchedule}
            onProblem={(nextProblem) => {
              setScheduleProblem(nextProblem)
              if (nextProblem === null) {
                setError((current) =>
                  current === tr('routine.createMissingSchedule') ? null : current,
                )
              }
            }}
          />
        </section>

        <Section
          label={t('manage.routineOptional')}
          description={t('manage.routineOptionalHint', { name: bot.name })}
        >
          <PlainRow
            name={t('manage.routineWorkspace')}
            line={t('manage.routineWorkspaceHint', { name: bot.name })}
          >
            <SettingSelect
              label={t('manage.routineWorkspace')}
              value={botRoutineWorkspaceValue(projectPath)}
              className="kbm-select"
              options={[
                { value: '', label: t('manage.routineWorkspaceOwn', { name: bot.name }) },
                ...workspaces.map((item) => ({ value: item.path, label: item.name })),
              ]}
              onChange={(next) => {
                const nextPath = next === '' ? null : next
                setProjectPath(nextPath)
                if (permissionMode !== null) {
                  const nextGrant = botRoutineGrantLevel(
                    bot,
                    projects,
                    home,
                    nextPath,
                    hostPlatform,
                  )
                  setPermissionMode(capBotRoutinePermissionMode(permissionMode, nextGrant))
                }
              }}
            />
          </PlainRow>
          <PlainRow
            name={t('manage.routineScope')}
            line={t('manage.routineScopeHint', { name: bot.name })}
          >
            <SettingSelect
              label={t('manage.routineScope')}
              value={scope.level}
              className="kbm-select"
              options={SCOPE_LEVELS.map((level) => ({
                value: level,
                label: tr(`permission.level.${level}.name`),
              }))}
              onChange={(level) => setScope((prev) => ({ ...prev, level }))}
            />
          </PlainRow>
          <PlainRow name={t('manage.routineWeb')} line={t('manage.routineWebHint')}>
            <SettingSwitch
              label={t('manage.routineWeb')}
              checked={scope.web}
              onChange={(web) => setScope((prev) => ({ ...prev, web }))}
            />
          </PlainRow>
          <BotRoutinePermissionModeRow
            permissionMode={permissionMode}
            grantLevel={grantLevel}
            onChange={setPermissionMode}
          />
          <RoutinePermissionEffect
            hostId={home}
            agentId={bot.agentId}
            scope={scope}
            permissionMode={permissionMode}
            bot={{ grantLevel, workspace: projectPath === null }}
          />
          <PlainRow
            name={t('manage.routineAllowSubsessions')}
            line={t('manage.routineAllowSubsessionsHint', { name: bot.name })}
          >
            <SettingSwitch
              label={t('manage.routineAllowSubsessions')}
              checked={allowSubsessions}
              onChange={setAllowSubsessions}
            />
          </PlainRow>
          <PlainRow
            name={t('manage.routineTimeLimit')}
            line={
              timeLimitCapped && bot.limits.timeLimitMinutes !== null
                ? t('manage.routineTimeLimitCapped', {
                    name: bot.name,
                    limit: minutesLabel(bot.limits.timeLimitMinutes),
                  })
                : t('manage.routineTimeLimitHint')
            }
          >
            <SettingSelect
              label={t('manage.routineTimeLimit')}
              value={String(timeLimit) as `${TimeLimitMinutes}`}
              className="kbm-select"
              options={TIME_LIMITS.map((minutes) => ({
                value: String(minutes) as `${TimeLimitMinutes}`,
                label: minutesLabel(minutes),
              }))}
              onChange={(next) => setTimeLimit(Number(next) as TimeLimitMinutes)}
            />
          </PlainRow>
          <PlainRow name={t('manage.routineKeptRuns')} line={t('manage.routineKeptRunsHint')}>
            <SettingSelect
              label={t('manage.routineKeptRuns')}
              value={String(kept) as `${KeptRunSessions}`}
              className="kbm-select"
              options={KEPT_RUN_SESSIONS.map((count) => ({
                value: String(count) as `${KeptRunSessions}`,
                label: tr('routine.keptRunsOption', { count }),
              }))}
              onChange={(next) => setKept(Number(next) as KeptRunSessions)}
            />
          </PlainRow>
        </Section>

        <div className="kbr-form-actions">
          <SetButton variant="secondary" onClick={onBack}>
            {t('manage.routineCancel')}
          </SetButton>
          <SetButton variant="primary" disabled={!canCreate} onClick={() => void create()}>
            {t('manage.routineCreate')}
          </SetButton>
        </div>
      </div>
    </>
  )
}

/** Inline detail, edit, run, delete, and run-history subpage for one Bot-scoped Routine. */
export function BotRoutinePage({
  bot,
  home,
  routineId,
  onBack,
}: {
  bot: BotView
  home: string | null
  routineId: string
  onBack: () => void
}) {
  const { t } = useTranslation('bots')
  const { t: tr } = useTranslation('routines')
  const routine = useRoutinesStore((s) => s.byId[routineId])
  const runsState = useRoutinesStore((s) => s.runs[routineId])
  const hostTimeZone = useRoutinesStore((s) => hostTimeZoneOf(s, home))
  const projects = useProjectsStore((s) => s.projects)
  const botAgentSummary = useBotAgentSummary(bot, home)
  const now = useNow()

  const activeId = routine?.id ?? null
  const unseen = routine ? routine.unseen.ended + routine.unseen.failed : 0

  // Load recent runs and mark unseen runs seen while viewing inside Bot Settings.
  useEffect(() => {
    if (!activeId) return
    void useRoutinesStore.getState().loadRuns(activeId)
  }, [activeId])
  useEffect(() => {
    if (!activeId || unseen === 0) return
    void useRoutinesStore
      .getState()
      .markSeen(activeId)
      .catch(() => {})
  }, [activeId, unseen])

  if (!routine) {
    return (
      <>
        <button type="button" onClick={onBack} className="k-back">
          <Icon icon={ArrowLeft01Icon} size={14} />
          {t('manage.pages.routines')}
        </button>
        <Section label={t('manage.routines')}>
          <div className="k-row">
            <EmptyRow title={t('manage.routineGone')} />
          </div>
        </Section>
      </>
    )
  }

  return (
    <BotRoutineBody
      key={routine.id}
      bot={bot}
      home={home}
      routine={routine}
      runsState={runsState}
      hostTimeZone={hostTimeZone}
      projects={projects}
      botAgentSummary={botAgentSummary}
      now={now}
      tr={tr}
      onBack={onBack}
    />
  )
}

function BotRoutineBody({
  bot,
  home,
  routine,
  runsState,
  hostTimeZone,
  projects,
  botAgentSummary,
  now,
  tr,
  onBack,
}: {
  bot: BotView
  home: string | null
  routine: RoutineView
  runsState: ReturnType<typeof useRoutinesStore.getState>['runs'][string] | undefined
  hostTimeZone: string | undefined
  projects: readonly Project[]
  botAgentSummary: string
  now: number
  tr: ReturnType<typeof useTranslation<'routines'>>['t']
  onBack: () => void
}) {
  const { t } = useTranslation('bots')
  const [saver] = useState(() => acquireRoutineDraftSaver(routine.id))
  const draftState = useSyncExternalStore(saver.subscribe, saver.getState)
  const [stoppingRunId, setStoppingRunId] = useState<string | null>(null)
  const [openingRun, setOpeningRun] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [trimming, setTrimming] = useState<KeptRunSessions | null>(null)
  const [pageError, setPageError] = useState<string | null>(null)
  const nameCancelled = useRef(false)
  const { name, prompt } = displayedRoutineFields(draftState, routine)
  const error = activeRoutineEditingError(draftState) ?? pageError
  const routineAgentSummary = useRoutineAgentSummary(routine, home)
  const followingBot = isFollowingBotAgent(bot, routine)
  const holdText = useHoldText(routine)
  const workspaces = useMemo(
    () => botRoutineWorkspaces(bot, projects, home, routine.projectPath),
    [bot, projects, home, routine.projectPath],
  )
  const hostPlatform =
    useHostPlatformsStore((s) => hostPlatformById(s, home)) ?? (home === null ? platform : 'linux')
  const grantLevel = useMemo(
    () => botRoutineGrantLevel(bot, projects, home, routine.projectPath, hostPlatform),
    [bot, projects, home, routine.projectPath, hostPlatform],
  )
  const state = routineState(routine)
  const activeRun = routine.activeRun
  const stopping = !!activeRun && stoppingRunId === activeRun.id
  const promptDirty = prompt.trim() !== '' && prompt !== routine.prompt
  const hasGuardrails =
    bot.limits.maxDaily !== null ||
    bot.limits.maxConcurrent !== null ||
    bot.limits.timeLimitMinutes !== null
  const timeLimitCapped =
    bot.limits.timeLimitMinutes !== null && routine.timeLimitMinutes > bot.limits.timeLimitMinutes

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
    if (nameCancelled.current) {
      nameCancelled.current = false
      setPageError(null)
      void saver.cancelName()
      return
    }
    if (saver.getState().name.draft !== null) setPageError(null)
    void saver.commit('name')
  }

  const savePrompt = () => {
    if (saver.getState().prompt.draft !== null) setPageError(null)
    void saver.commit('prompt')
  }

  const runNow = () => {
    setNonDraftError(null)
    void useRoutinesStore
      .getState()
      .runNow(routine.id)
      .catch((failure: unknown) => setNonDraftError(errorMessage(failure)))
  }

  const openRun = () => {
    if (!activeRun?.sessionId || openingRun) return
    setNonDraftError(null)
    setOpeningRun(true)
    openActiveRun(routine)
      .catch((failure: unknown) => warn(failure))
      .finally(() => setOpeningRun(false))
  }

  const stopRun = () => {
    if (!activeRun || stopping) return
    setNonDraftError(null)
    setStoppingRunId(activeRun.id)
    void useRoutinesStore
      .getState()
      .cancelRun(routine.id, activeRun.id)
      .catch((failure: unknown) => {
        setStoppingRunId(null)
        setNonDraftError(errorMessage(failure))
      })
  }

  const saveKept = (keptRunSessions: KeptRunSessions) => {
    if (keptRunSessions < routine.sessions) setTrimming(keptRunSessions)
    else save({ keptRunSessions })
  }

  const entries = useMemo(() => runEntries(runsState?.items ?? []), [runsState?.items])

  return (
    <>
      <RoutineSettingsStyles />
      <ItemPageHeader
        back={t('manage.pages.routines')}
        onBack={onBack}
        item={`routine:${routine.id}`}
        icon={<Icon icon={Clock01Icon} size={24} />}
        title={
          <input
            className="kbh-name"
            value={name}
            maxLength={ROUTINE_NAME_CHARS}
            spellCheck={false}
            autoComplete="off"
            aria-label={t('manage.routineName')}
            onChange={(e) => saver.edit('name', e.target.value)}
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
        }
        actions={
          <span className="kbr-hero-actions">
            {activeRun ? (
              <>
                {(activeRun.status !== 'queued' || activeRun.sessionId) && (
                  <SetButton
                    icon={<Icon icon={ArrowUpRight01Icon} size={14} />}
                    disabled={!activeRun.sessionId || openingRun}
                    onClick={openRun}
                  >
                    {t('manage.routineViewSession')}
                  </SetButton>
                )}
                <SetButton
                  icon={
                    stopping ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Icon icon={StopCircleIcon} size={14} />
                    )
                  }
                  disabled={stopping}
                  onClick={stopRun}
                >
                  {t(stopping ? 'manage.routineStoppingRun' : 'manage.routineStopRun')}
                </SetButton>
              </>
            ) : (
              <SetButton icon={<Icon icon={PlayIcon} size={14} />} onClick={runNow}>
                {t('manage.routineRunNow')}
              </SetButton>
            )}
            <SettingSwitch
              label={t(
                routine.enabled ? 'manage.routineDisableSwitch' : 'manage.routineEnableSwitch',
                { name: routine.name },
              )}
              checked={routine.enabled}
              onChange={(enabled) => save({ enabled })}
            />
          </span>
        }
      >
        <RoutineStatePill routine={routine} />
        <span aria-hidden>·</span>
        <span>{scheduleWords(routine.trigger.schedule)}</span>
        <span aria-hidden>·</span>
        <span>{stateText(routine, now)}</span>
      </ItemPageHeader>

      <div className="k-groups">
        {state.kind === 'waiting' && (
          <Notice
            tone="amber"
            mark={<span data-kettu-slot="status-dot" className="k-rs__dot" />}
            title={tr('routine.waitingTitle')}
            action={
              routine.activeRun?.sessionId && (
                <SetButton onClick={openRun}>{tr('routine.openRun')}</SetButton>
              )
            }
          >
            {tr('routine.waitingDescription')}
          </Notice>
        )}
        {state.kind === 'paused' && state.pause && (
          <Notice
            tone="amber"
            mark={<Icon icon={PauseIcon} size={16} />}
            title={tr('pause.title', {
              agent: agentName(state.pause.agentId, routineHost(routine.id)),
            })}
          >
            {pauseNotice(state.pause, now, routineHost(routine.id))}
          </Notice>
        )}
        {error && (
          <Notice tone="red" mark={<Icon icon={Alert02Icon} size={16} />}>
            {error}
          </Notice>
        )}

        <Section label={t('manage.routinePrompt')}>
          <div className="kbn-role kbh-instr">
            <textarea
              className="kbn-role__text"
              value={prompt}
              aria-label={t('manage.routinePrompt')}
              onChange={(e) => saver.edit('prompt', e.target.value)}
              onBlur={savePrompt}
            />
            <div className="kbn-role__foot">
              <span>{t('manage.routinePromptHint', { name: bot.name })}</span>
              {promptDirty && (
                <SetButton variant="primary" onClick={savePrompt}>
                  {t('manage.routinePromptSave')}
                </SetButton>
              )}
            </div>
          </div>
        </Section>

        <section aria-label={t('manage.routineSchedule')} className="k-group kbr-schedule-group">
          <GroupLabel
            group={{ id: `routine-schedule-${routine.id}`, label: t('manage.routineSchedule') }}
          />
          <ScheduleField
            schedule={routine.trigger.schedule}
            saved={routine.trigger.schedule}
            done={routine.state === 'done'}
            {...(hostTimeZone ? { timeZone: hostTimeZone } : {})}
            onSchedule={(schedule) => save({ trigger: { kind: 'schedule', schedule } })}
          />
        </section>

        <Section
          label={t('manage.routineOptional')}
          description={t('manage.routineOptionalHint', { name: bot.name })}
        >
          <PlainRow
            name={t('manage.routineInheritAgent')}
            line={
              followingBot
                ? t('manage.routineInheritAgentHint', { name: bot.name })
                : t('manage.routineOverrideAgentHint', { name: bot.name })
            }
          >
            {followingBot ? (
              <span className="kbm-pair">
                <Pill tone="primary">{t('manage.routineFollowing', { name: bot.name })}</Pill>
                <Fact>{botAgentSummary}</Fact>
              </span>
            ) : (
              <span className="kbm-pair">
                <Fact>{routineAgentSummary}</Fact>
                <SetButton
                  onClick={() =>
                    save({
                      agentId: bot.agentId,
                      options: [],
                      inheritBotAgent: true,
                    })
                  }
                >
                  {t('manage.routineFollowBot', { name: bot.name })}
                </SetButton>
              </span>
            )}
          </PlainRow>
          {hasGuardrails && (
            <PlainRow name={t('manage.routineGuardrails')} line={t('manage.routineGuardrailsHint')}>
              <BotGuardrailsFacts bot={bot} />
            </PlainRow>
          )}
          {holdText && <PlainRow name={tr('routine.permissions')} line={holdText} />}
          <PlainRow
            name={t('manage.routineWorkspace')}
            line={t('manage.routineWorkspaceHint', { name: bot.name })}
          >
            <SettingSelect
              label={t('manage.routineWorkspace')}
              value={botRoutineWorkspaceValue(routine.projectPath)}
              className="kbm-select"
              options={[
                { value: '', label: t('manage.routineWorkspaceOwn', { name: bot.name }) },
                ...workspaces.map((item) => ({ value: item.path, label: item.name })),
              ]}
              onChange={(next) => save({ projectPath: next === '' ? null : next })}
            />
          </PlainRow>
          <PlainRow
            name={t('manage.routineScope')}
            line={t('manage.routineScopeHint', { name: bot.name })}
          >
            <SettingSelect
              label={t('manage.routineScope')}
              value={routine.scope.level}
              className="kbm-select"
              options={SCOPE_LEVELS.map((level) => ({
                value: level,
                label: tr(`permission.level.${level}.name`),
              }))}
              onChange={(level) => save({ scope: { ...routine.scope, level } })}
            />
          </PlainRow>
          <PlainRow name={t('manage.routineWeb')} line={t('manage.routineWebHint')}>
            <SettingSwitch
              label={t('manage.routineWeb')}
              checked={routine.scope.web}
              onChange={(web) => save({ scope: { ...routine.scope, web } })}
            />
          </PlainRow>
          <BotRoutinePermissionModeRow
            permissionMode={routine.permissionMode ?? null}
            grantLevel={grantLevel}
            onChange={(permissionMode) => save({ permissionMode })}
          />
          <RoutinePermissionEffect
            hostId={home}
            agentId={followingBot ? bot.agentId : routine.agentId}
            scope={routine.scope}
            permissionMode={routine.permissionMode ?? null}
            bot={{ grantLevel, workspace: routine.projectPath === null }}
          />
          <PlainRow
            name={t('manage.routineAllowSubsessions')}
            line={t('manage.routineAllowSubsessionsHint', { name: bot.name })}
          >
            <SettingSwitch
              label={t('manage.routineAllowSubsessions')}
              checked={routine.allowSubsessions === true}
              onChange={(allowSubsessions) => save({ allowSubsessions })}
            />
          </PlainRow>
          <PlainRow
            name={t('manage.routineTimeLimit')}
            line={
              timeLimitCapped && bot.limits.timeLimitMinutes !== null
                ? t('manage.routineTimeLimitCapped', {
                    name: bot.name,
                    limit: minutesLabel(bot.limits.timeLimitMinutes),
                  })
                : t('manage.routineTimeLimitHint')
            }
          >
            <SettingSelect
              label={t('manage.routineTimeLimit')}
              value={String(routine.timeLimitMinutes) as `${TimeLimitMinutes}`}
              className="kbm-select"
              options={TIME_LIMITS.map((minutes) => ({
                value: String(minutes) as `${TimeLimitMinutes}`,
                label: minutesLabel(minutes),
              }))}
              onChange={(next) => save({ timeLimitMinutes: Number(next) as TimeLimitMinutes })}
            />
          </PlainRow>
          <PlainRow name={t('manage.routineKeptRuns')} line={t('manage.routineKeptRunsHint')}>
            <SettingSelect
              label={t('manage.routineKeptRuns')}
              value={String(routine.keptRunSessions) as `${KeptRunSessions}`}
              className="kbm-select"
              options={KEPT_RUN_SESSIONS.map((count) => ({
                value: String(count) as `${KeptRunSessions}`,
                label: tr('routine.keptRunsOption', { count }),
              }))}
              onChange={(next) => saveKept(Number(next) as KeptRunSessions)}
            />
          </PlainRow>
        </Section>

        <Section label={t('manage.routineRuns')} count={routine.runs || undefined}>
          {runsState?.error ? (
            <div className="k-row">
              <EmptyRow
                title={tr('routine.runsFailed')}
                hint={runsState.error}
                action={
                  <SetButton onClick={() => void useRoutinesStore.getState().loadRuns(routine.id)}>
                    {tr('page.retry')}
                  </SetButton>
                }
              />
            </div>
          ) : entries.length === 0 ? (
            <div className="k-row">
              <EmptyRow title={t('manage.routineNoRuns')} hint={stateText(routine, now)} />
            </div>
          ) : (
            <>
              {entries.map((entry) => (
                <BotRoutineRunRow
                  key={entry.run.id}
                  routine={routine}
                  entry={entry}
                  home={home}
                  now={now}
                />
              ))}
              {runsState?.older !== null && runsState?.older !== undefined && (
                <div className="k-row kbr-runs-more">
                  <Fact>
                    {tr('routine.runsShown', {
                      shown: runsState.items.length,
                      total: routine.runs,
                    })}
                  </Fact>
                  <SetButton
                    variant="ghost"
                    disabled={runsState.loading}
                    onClick={() => void useRoutinesStore.getState().loadRuns(routine.id, true)}
                  >
                    {tr('routine.showMore')}
                  </SetButton>
                </div>
              )}
            </>
          )}
        </Section>

        <Section label={t('manage.routineDeleteTitle')}>
          <PlainRow name={t('manage.routineDeleteRow')} line={t('manage.routineDeleteHint')}>
            <DangerButton onClick={() => setDeleting(true)}>
              {t('manage.routineDeleteButton')}
            </DangerButton>
          </PlainRow>
        </Section>
      </div>

      {deleting && (
        <DeleteRoutineDialog
          routine={routine}
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(false)
          }}
          onDeleted={onBack}
        />
      )}

      <AlertDialog
        protected
        surface="confirm"
        open={trimming !== null}
        onOpenChange={(open) => {
          if (!open) setTrimming(null)
        }}
      >
        {trimming !== null && (
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {tr('routine.keptConfirmTitle', { count: routine.sessions - trimming })}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {tr('routine.keptConfirm', { count: trimming })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{tr('routine.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => {
                  save({ keptRunSessions: trimming })
                  setTrimming(null)
                }}
              >
                {tr('routine.keptConfirmAction')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        )}
      </AlertDialog>
    </>
  )
}

function BotRoutineRunRow({
  routine,
  entry,
  home,
  now,
}: {
  routine: RoutineView
  entry: RunEntry
  home: string | null
  now: number
}) {
  const { t } = useTranslation('bots')
  const { t: tr } = useTranslation('routines')
  const { run, skipped } = entry
  const live = useSessionsStore((s) => (run.sessionId ? s.byId[run.sessionId] : undefined))
  const session = run.session ?? live ?? null
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const when = runTime(run, now)
  const took = runDuration(run, now)
  const trigger = skipped > 1 ? tr('run.skippedTimes', { count: skipped }) : runTrigger(run)
  const summary = runSummary(run)
  const meta = [when, trigger, took].filter(Boolean).join(' · ')

  const mark = (
    <span className="kbr-run-mark" data-tone={runTone(run.status)}>
      <RunMark status={run.status} />
    </span>
  )
  const line = meta || runStatus(run)

  if (session) {
    return (
      <div className="k-row">
        <ItemRow
          item={`routine-run:${run.id}`}
          label={t('manage.routineOpenSession')}
          tile={mark}
          name={summary}
          onOpen={() => {
            const projectPath = botRoutineRunSessionPath(home, session.projectPath)
            useSessionsStore
              .getState()
              .upsert(projectPath === session.projectPath ? session : { ...session, projectPath })
            openSession(session.id, projectPath)
          }}
        >
          <ItemLine>{line}</ItemLine>
        </ItemRow>
      </div>
    )
  }

  if (isFailedWithoutSession(run, session)) {
    return (
      <div className="k-row">
        <div className="ui-sg-row k-item kbg-row">
          <button
            type="button"
            className="k-hit"
            aria-label={`${summary} · ${line}`}
            aria-expanded={expanded}
            aria-controls={expanded ? detailsId : undefined}
            onClick={() => setExpanded(!expanded)}
          />
          <span className="kbg-row__lead" aria-hidden>
            {mark}
          </span>
          <span className="ui-sg-label">
            <b>
              <span className="kbg-row__name">{expanded ? runWord(run) : summary}</span>
            </b>
            <small>{line}</small>
          </span>
          <span className="k-run__chev" data-open={expanded || undefined} aria-hidden>
            <Icon icon={ArrowDown01Icon} size={14} />
          </span>
        </div>
        {expanded && <FailedRunDetails id={detailsId} routine={routine} run={run} now={now} />}
      </div>
    )
  }

  return <PlainRow lead={mark} name={summary} line={line} />
}
