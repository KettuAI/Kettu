import { Fragment, useState } from 'react'
import {
  ArrowDataTransferHorizontalIcon,
  Cancel01Icon,
  ComputerIcon,
  Link01Icon,
  PinIcon,
  RotateLeft01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentOptions } from '@shared/agent-host'
import {
  isWorkflowPermissionMode,
  WORKFLOW_PERMISSION_MODES,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import type { AgentId } from '@shared/thread'
import { isLocalHostAlias, type StepPick, type WorkflowStep } from '@shared/workflow'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { ModelWords } from '@renderer/features/agents/model-words'
import { pinOf, pinValues } from '@renderer/features/marketplace/workflow-model'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import { useHostModelProviders } from '@renderer/stores/agent-providers'
import { agentName } from '@renderer/stores/agents'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { useLevelName } from '@renderer/features/session/composer/level-name'
import { AgentMenu } from './agent-menu'
import { applyMenuModelChoice } from './start-options'
import { StepSpeedNote } from './step-speed-note'
import { setDraftStepPin } from './workflow-choice'
import { pickNames, runsSteps } from './workflow-picks'

function pickFromOptions(
  entry: AgentOptions | undefined,
  agentId: AgentId,
  values: OptionValues,
  hostSpec: string | null,
  permissionMode: WorkflowPermissionMode | null | undefined,
): StepPick {
  const base = pinOf(entry, agentId, values)
  return {
    ...base,
    ...(hostSpec ? { host: hostSpec } : {}),
    ...(permissionMode !== undefined ? { permissionMode } : {}),
  }
}

function valuesFromPick(entry: AgentOptions | undefined, pick: StepPick): OptionValues {
  return pinValues(entry, pick)
}

/**
 * 真实可用的单步执行配置面板（同时用于蓝图点击浮层与大图审配右侧常驻检查栏）：
 * - 在「跟随当前任务模型」与「为此步固定独立 Agent / 模型 / 思考力度」之间切换；
 * - 复用原生 AgentMenu（完整支持多账号 Harness、Model、Thinking Effort 与自定义 Model ID）；
 * - 多主机配对环境下可直接指定该步运行的目标电脑（如 Mac Studio）。
 */
export function WorkflowStepInspector({
  step,
  stepIndex,
  stepTitle,
  hostId,
  draftScopeKey,
  sessionPick,
  workflowPin,
  draftPin,
  compact = false,
  onClose,
}: {
  step: WorkflowStep
  stepIndex: number
  stepTitle: string
  hostId: string | null
  draftScopeKey: string | null
  /** 当前输入框托盘选中的默认 Agent / Model / Effort。 */
  sessionPick: StepPick | null
  /** 工作流 YAML/本地库保存的固定 Pin（若有）。 */
  workflowPin: StepPick | null
  /** 本次发起页草稿临时设置的单步覆写（若有）。 */
  draftPin: StepPick | null
  /** 紧凑浮层模式会展示右上角关闭按钮；大图常驻侧栏模式省略关闭按钮。 */
  compact?: boolean
  onClose?: () => void
}) {
  const levelName = useLevelName()
  const { t } = useTranslation(['session', 'tasks', 'common'])
  const otherHosts = useOtherHosts()
  const localHostLabel = useLocalHostLabel(t('tasks:pin.thisComputer'))
  const currentPin = draftPin ?? workflowPin

  const initialHostSpec = currentPin?.host ?? step.host ?? null
  const matchedInitialHost =
    initialHostSpec && !isLocalHostAlias(initialHostSpec)
      ? (otherHosts.find(
          (h) =>
            h.id === initialHostSpec ||
            h.name.toLowerCase() === initialHostSpec.trim().toLowerCase(),
        )?.id ?? initialHostSpec)
      : ''

  const [mode, setMode] = useState<'follow' | 'pin'>(currentPin ? 'pin' : 'follow')
  const [targetHost, setTargetHost] = useState<string>(matchedInitialHost)
  const [stepPermission, setStepPermission] = useState<WorkflowPermissionMode | ''>(
    currentPin?.permissionMode ?? '',
  )
  const effectiveHostId =
    targetHost === '' ? hostId : otherHosts.some((h) => h.id === targetHost) ? targetHost : hostId

  const seedPick = currentPin ?? sessionPick
  const [agentId, setAgentId] = useState<AgentId | null>(seedPick?.agentId ?? null)
  const [values, setValues] = useState<OptionValues>(() =>
    seedPick
      ? valuesFromPick(
          optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[seedPick.agentId],
          seedPick,
        )
      : {},
  )

  const showHostPicker =
    hostId === null && (otherHosts.length > 0 || Boolean(step.host && !isLocalHostAlias(step.host)))

  const applyPin = (
    nextAgentId: AgentId | null,
    nextValues: OptionValues,
    nextHost: string,
    nextPermission: WorkflowPermissionMode | '' = stepPermission,
  ) => {
    if (!nextAgentId) return
    const resolvedHostId =
      nextHost === '' ? hostId : otherHosts.some((h) => h.id === nextHost) ? nextHost : hostId
    const entry = optionsOn(useAgentOptionsStore.getState(), resolvedHostId)[nextAgentId]
    const hostSpec =
      nextHost !== '' ? nextHost : step.host && !isLocalHostAlias(step.host) ? 'local' : null
    const permissionSpec =
      nextPermission !== '' ? nextPermission : workflowPin?.permissionMode ? null : undefined
    setDraftStepPin(
      draftScopeKey,
      step.id,
      pickFromOptions(entry, nextAgentId, nextValues, hostSpec, permissionSpec),
    )
  }

  const switchToPin = () => {
    setMode('pin')
    const fallbackAgent = agentId ?? sessionPick?.agentId ?? null
    if (fallbackAgent) {
      setAgentId(fallbackAgent)
      const entry = optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[fallbackAgent]
      const baseValues =
        Object.keys(values).length > 0
          ? values
          : sessionPick
            ? valuesFromPick(entry, sessionPick)
            : {}
      const nextValues = valuesFromPick(entry, pinOf(entry, fallbackAgent, baseValues))
      setValues(nextValues)
      applyPin(fallbackAgent, nextValues, targetHost, stepPermission)
    }
  }

  const switchToFollow = () => {
    setMode('follow')
    setTargetHost('')
    setStepPermission('')
    setDraftStepPin(draftScopeKey, step.id, null)
  }

  const { providers: hostProviders } = useHostModelProviders(hostId)
  const sessionEntry = sessionPick
    ? optionsOn(useAgentOptionsStore.getState(), hostId)[sessionPick.agentId]
    : undefined
  const sessionNames = sessionPick ? pickNames(sessionEntry, sessionPick, hostProviders) : null
  const sessionAgentLabel = sessionPick ? agentName(sessionPick.agentId, hostId) : null

  return (
    <div className="flex flex-col">
      {/* 面板顶栏：步骤编号、名称与交叉审查标识 */}
      <div className="flex items-center justify-between gap-2 border-b border-(--thread-line) px-3.5 py-2.5">
        <div className="min-w-0">
          <div className="truncate text-meta font-semibold text-primary">
            {t('newSession.workflow.inspectorStepTitle', {
              index: stepIndex + 1,
              title: stepTitle,
            })}
          </div>
          {step.reviewOf.length > 0 && (
            <div className="mt-0.5 inline-flex items-center gap-1 text-small text-(--agent-violet)">
              <Glyph icon={ArrowDataTransferHorizontalIcon} size={11} />
              <span>{t('newSession.workflow.freshReviewHint')}</span>
            </div>
          )}
        </div>
        {compact && onClose && (
          <button
            type="button"
            aria-label={t('common:actions.close')}
            onClick={onClose}
            className="grid size-6 shrink-0 place-items-center rounded-md text-tertiary transition-colors hover:bg-hover hover:text-primary"
          >
            <Glyph icon={Cancel01Icon} size={12} />
          </button>
        )}
      </div>

      <div className="flex flex-col gap-3 p-3.5">
        {/* 策略切换：跟随当前任务模型 vs 为此步固定独立模型 */}
        <div className="grid grid-cols-2 gap-1 rounded-[9px] bg-subtle p-0.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
          <button
            type="button"
            onClick={switchToFollow}
            className={cn(
              'inline-flex h-7 items-center justify-center gap-1.5 rounded-[7px] px-2 text-small font-medium transition-colors',
              mode === 'follow'
                ? 'bg-surface text-primary shadow-xs'
                : 'text-tertiary hover:text-primary',
            )}
          >
            <Glyph icon={RotateLeft01Icon} size={11} />
            <span className="truncate">{t('newSession.workflow.stepFollowOption')}</span>
          </button>
          <button
            type="button"
            onClick={switchToPin}
            className={cn(
              'inline-flex h-7 items-center justify-center gap-1.5 rounded-[7px] px-2 text-small font-medium transition-colors',
              mode === 'pin'
                ? 'bg-surface text-primary shadow-xs'
                : 'text-tertiary hover:text-primary',
            )}
          >
            <Glyph icon={PinIcon} size={11} />
            <span className="truncate">{t('newSession.workflow.stepPinOption')}</span>
          </button>
        </div>

        {/* 跟随态：清晰回显当前生效的默认执行模型 */}
        {mode === 'follow' ? (
          <div className="flex flex-col gap-1.5 rounded-xl bg-subtle/70 px-3 py-2.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
            <span className="text-small text-tertiary">
              {t('newSession.workflow.stepFollowCurrentLabel')}
            </span>
            {sessionPick ? (
              <div className="flex items-center gap-2 text-meta text-primary">
                <AgentMark agent={sessionPick.agentId} size={14} hostId={hostId} />
                <span className="truncate font-medium">{sessionAgentLabel}</span>
                {sessionNames?.model && (
                  <>
                    <span className="text-tertiary">·</span>
                    <ModelWords
                      origin={sessionNames.origin}
                      name={sessionNames.model}
                      effort={
                        sessionNames.effort &&
                        levelName(sessionPick.effort ?? sessionNames.effort, sessionNames.effort)
                      }
                      effortClass="text-tertiary"
                      className="text-secondary"
                    />
                  </>
                )}
              </div>
            ) : (
              <span className="text-small text-secondary">{t('newSession.chooseAgentFirst')}</span>
            )}
          </div>
        ) : (
          /* 固定态：复用原生 AgentMenu（支持全多账号、全部模型、Thinking 力度与自定义 Model ID） */
          <div className="flex flex-col gap-1.5">
            <span className="text-small font-medium text-tertiary">
              {t('newSession.workflow.stepFixedAgentLabel')}
            </span>
            <div className="rounded-xl bg-subtle/70 p-1 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
              <AgentMenu
                only={runsSteps}
                agentId={agentId}
                values={values}
                hostId={effectiveHostId}
                triggerClassName="w-full justify-between px-2"
                onChoose={(id, model) => {
                  setAgentId(id)
                  const entry = optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[id]
                  const seed =
                    id === agentId
                      ? { ...values }
                      : { ...(picksOf(useAgentOptionsStore.getState(), effectiveHostId, id) ?? {}) }
                  const settled = applyMenuModelChoice(entry, id, seed, model)
                  const nextValues = valuesFromPick(entry, pinOf(entry, id, settled, model))
                  setValues(nextValues)
                  applyPin(id, nextValues, targetHost)
                }}
                onValues={(optionId, value) => {
                  const next = { ...values, [optionId]: value }
                  setValues(next)
                  applyPin(agentId, next, targetHost)
                }}
              />
            </div>
            <StepSpeedNote pick={currentPin} taskHostId={hostId} hostId={effectiveHostId} />
          </div>
        )}

        {/* 跨主机运行目标（多机配对时展示） */}
        {showHostPicker && (
          <div className="flex flex-col gap-1.5">
            <span className="text-small font-medium text-tertiary">
              {t('newSession.workflow.runOnHostLabel')}
            </span>
            <div className="flex flex-wrap gap-1 rounded-[9px] bg-subtle p-0.5 shadow-[inset_0_0_0_0.5px_var(--border-subtle)]">
              <button
                type="button"
                onClick={() => {
                  setTargetHost('')
                  if (mode === 'pin' && agentId) applyPin(agentId, values, '')
                }}
                className={cn(
                  'inline-flex h-6.5 flex-1 items-center justify-center gap-1 rounded-[7px] px-2 text-small font-medium transition-colors',
                  targetHost === ''
                    ? 'bg-surface text-primary shadow-xs'
                    : 'text-tertiary hover:text-primary',
                )}
              >
                <span className="truncate">{localHostLabel}</span>
              </button>
              {otherHosts.map((other) => (
                <button
                  key={other.id}
                  type="button"
                  onClick={() => {
                    setTargetHost(other.id)
                    if (mode === 'follow') {
                      setMode('pin')
                      const nextAgent = agentId ?? sessionPick?.agentId ?? null
                      if (nextAgent) {
                        setAgentId(nextAgent)
                        applyPin(nextAgent, values, other.id)
                      }
                    } else if (agentId) {
                      applyPin(agentId, values, other.id)
                    }
                  }}
                  className={cn(
                    'inline-flex h-6.5 flex-1 items-center justify-center gap-1 rounded-[7px] px-2 text-small font-medium transition-colors',
                    targetHost === other.id
                      ? 'bg-surface text-primary shadow-xs'
                      : 'text-tertiary hover:text-primary',
                  )}
                >
                  <Glyph icon={ComputerIcon} size={11} className="shrink-0" />
                  <span className="truncate">{other.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Step-level permission override (inherits workflow policy when left on Follow) */}
        <div className="flex flex-col gap-1.5">
          <span className="text-small font-medium text-tertiary">
            {t('newSession.workflow.stepPermissionLabel')}
          </span>
          <Select
            value={stepPermission}
            onValueChange={(raw) => {
              const next: WorkflowPermissionMode | '' =
                raw !== null && isWorkflowPermissionMode(raw) ? raw : ''
              setStepPermission(next)
              if (next !== '' && mode === 'follow') {
                setMode('pin')
                const nextAgent = agentId ?? sessionPick?.agentId ?? null
                if (nextAgent) {
                  setAgentId(nextAgent)
                  applyPin(nextAgent, values, targetHost, next)
                }
              } else if (mode === 'pin' && agentId) {
                applyPin(agentId, values, targetHost, next)
              }
            }}
          >
            <SelectTrigger
              aria-label={t('newSession.workflow.stepPermissionLabel')}
              className="w-full rounded-lg bg-subtle px-2.5 text-small text-primary shadow-[inset_0_0_0_0.5px_var(--border-subtle)] data-[size=default]:h-7.5"
            >
              <SelectValue className="min-w-0">
                <Glyph
                  icon={stepPermission === '' ? Link01Icon : MODE_GLYPH[modeLook(stepPermission)]}
                  size={14}
                  className={cn(
                    'shrink-0',
                    stepPermission === 'full-access' ? 'text-danger' : 'text-icon',
                  )}
                />
                <span className={cn('truncate', stepPermission === 'full-access' && 'text-danger')}>
                  {stepPermission === ''
                    ? t('newSession.workflow.stepPermissionFollow')
                    : t(`workflow.permission.modes.${stepPermission}.name`)}
                </span>
              </SelectValue>
            </SelectTrigger>
            <SelectContent className="min-w-48">
              <SelectGroup>
                <SelectItem value="">
                  <Glyph icon={Link01Icon} size={14} className="shrink-0 text-icon" />
                  <span className="truncate">{t('newSession.workflow.stepPermissionFollow')}</span>
                </SelectItem>
                <SelectSeparator />
                {WORKFLOW_PERMISSION_MODES.map((level) => {
                  const danger = level === 'full-access'
                  return (
                    <Fragment key={level}>
                      {danger && <SelectSeparator />}
                      <SelectItem
                        value={level}
                        data-variant={danger ? 'destructive' : undefined}
                        className={danger ? 'text-danger focus:text-danger' : undefined}
                      >
                        <Glyph
                          icon={MODE_GLYPH[modeLook(level)]}
                          size={14}
                          className={cn('shrink-0', danger ? 'text-danger' : 'text-icon')}
                        />
                        <span className="truncate">
                          {t(`workflow.permission.modes.${level}.name`)}
                        </span>
                      </SelectItem>
                    </Fragment>
                  )
                })}
              </SelectGroup>
            </SelectContent>
          </Select>
        </div>

        {/* 步骤提示预览（如有） */}
        {step.hint && (
          <div className="rounded-xl bg-subtle/60 px-3 py-2 text-small leading-relaxed text-secondary">
            <div className="mb-0.5 font-medium text-primary">
              {t('newSession.workflow.stepHintHeading')}
            </div>
            <div>{step.hint}</div>
          </div>
        )}
      </div>
    </div>
  )
}
