import { Fragment, useState, type ReactNode } from 'react'
import { Link01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { decodeProviderModelChoice } from '@shared/agent-providers'
import {
  isWorkflowPermissionMode,
  WORKFLOW_PERMISSION_MODES,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import { isLocalHostAlias, type StepPick, type TaskView } from '@shared/workflow'
import type { AgentId, ConfigOption } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@renderer/components/ui/select'
import { pinOf, pinValues } from '@renderer/features/marketplace/workflow-model'
import { MODE_GLYPH, modeLook } from '@renderer/features/session/composer/modes'
import { AgentMenu } from '@renderer/features/session/new-session/agent-menu'
import { applyMenuModelChoice } from '@renderer/features/session/new-session/start-options'
import { StepSpeedNote } from '@renderer/features/session/new-session/step-speed-note'
import { Glyph } from '@renderer/features/shell/glyph'
import { errorMessage, host, taskHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import type { AgentOptions } from '@shared/agent-host'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTasksStore } from '@renderer/stores/tasks'
import { agentName } from '@renderer/stores/agents'
import { canDoSteps } from './model'
import { runsSteps } from '@renderer/features/session/new-session/workflow-picks'

function modelOption(entry: AgentOptions | undefined): ConfigOption | undefined {
  return entry?.config.find((o) => o.category === 'model' && o.type === 'select')
}

/** The agent's options as a pick: its model, effort and fast mode among `values`, or its own. */
function pickOf(entry: AgentOptions | undefined, agentId: AgentId, values: OptionValues): StepPick {
  return pinOf(entry, agentId, values)
}

/** A pick as the option values the agent menu shows. */
function valuesOf(entry: AgentOptions | undefined, pick: StepPick): OptionValues {
  return pinValues(entry, pick)
}

/** A picker beside the agent menu, at its size; the empty value is a choice of its own. */
function PinSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: string
  options: {
    value: string
    label: string
    icon?: ReactNode
    danger?: boolean
    divider?: boolean
  }[]
  onChange: (value: string) => void
}) {
  const chosen = options.find((option) => option.value === value)
  const shown = chosen?.label ?? value
  return (
    <span className="flex max-w-44 min-w-0 items-center rounded-lg bg-(--thread-chip)">
      <Select
        value={value}
        items={options}
        onValueChange={(next) => {
          if (next !== null && next !== value) onChange(next)
        }}
      >
        <SelectTrigger
          aria-label={label}
          title={shown}
          variant="quiet"
          className="min-w-0 gap-1 rounded-(--button-radius) px-2.25 text-foreground data-placeholder:text-foreground data-[size=default]:h-(--control-height)"
        >
          <SelectValue className="min-w-0">
            {chosen?.icon}
            <span className={cn('truncate', chosen?.danger && 'text-danger')}>{shown}</span>
          </SelectValue>
        </SelectTrigger>
        <SelectContent className="max-w-88">
          <SelectGroup>
            {options.map((option) => (
              <Fragment key={option.value}>
                {option.divider && <SelectSeparator />}
                <SelectItem
                  value={option.value}
                  data-variant={option.danger ? 'destructive' : undefined}
                  className={option.danger ? 'text-danger focus:text-danger' : undefined}
                >
                  {option.icon}
                  <span className="truncate">{option.label}</span>
                </SelectItem>
              </Fragment>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </span>
  )
}

/**
 * Who does a step for this task alone: an agent with its model and effort from the agent menu,
 * kept here rather than in New session's picks; Back to Auto drops a pin made before.
 */
export function PinEditor({
  view,
  stepId,
  onDone,
}: {
  view: TaskView
  stepId: string
  onDone: () => void
}) {
  const { t } = useTranslation(['tasks', 'session', 'common'])
  const taskHostId = hostOfPath(view.projectPath)
  const otherHosts = useOtherHosts()
  const localHostLabel = useLocalHostLabel(t('pin.thisComputer'))
  const step = view.workflow.steps.find((s) => s.id === stepId)
  const pinned = view.pins[stepId] ?? null
  const initialHostSpec = pinned?.host ?? step?.host ?? null
  const matchedInitialHost =
    initialHostSpec && !isLocalHostAlias(initialHostSpec)
      ? (otherHosts.find(
          (h) =>
            h.id === initialHostSpec ||
            h.name.toLowerCase() === initialHostSpec.trim().toLowerCase(),
        )?.id ?? initialHostSpec)
      : ''
  const [targetHost, setTargetHost] = useState<string>(matchedInitialHost)
  const [permissionMode, setPermissionMode] = useState<WorkflowPermissionMode | ''>(
    pinned?.permissionMode ?? '',
  )
  const effectiveHostId =
    targetHost === ''
      ? taskHostId
      : otherHosts.some((h) => h.id === targetHost)
        ? targetHost
        : taskHostId
  const [agentId, setAgentId] = useState<AgentId | null>(pinned?.agentId ?? null)
  const [values, setValues] = useState<OptionValues>(() =>
    pinned
      ? valuesOf(
          optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[pinned.agentId],
          pinned,
        )
      : {},
  )
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notYet, setNotYet] = useState<string | null>(null)
  // 若当前 Pin 的模型不在静态目录中，默认回填进自定义模型输入框方便用户核对与修改。
  const [customModel, setCustomModel] = useState<string>(() => {
    if (!pinned?.model) return ''
    if (decodeProviderModelChoice(pinned.model) !== null) return ''
    const entry = optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[pinned.agentId]
    const listed = modelOption(entry)?.choices?.some((c) => c.value === pinned.model)
    return listed ? '' : pinned.model
  })
  const [saveCustom, setSaveCustom] = useState(true)

  const showHostPicker =
    taskHostId === null &&
    (otherHosts.length > 0 || Boolean(step?.host && !isLocalHostAlias(step.host)))

  const hostOptions = [
    { value: '', label: localHostLabel },
    ...otherHosts.map((other) => ({ value: other.id, label: other.name })),
    // A host no longer paired keeps its place, so the pin made for it still shows.
    ...(targetHost !== '' && !otherHosts.some((h) => h.id === targetHost)
      ? [{ value: targetHost, label: targetHost }]
      : []),
  ]

  const send = async (pick: StepPick | null) => {
    if (pick && !canDoSteps(pick.agentId)) {
      setError(t('pin.onlySteps'))
      return
    }
    const trimmedCustom = customModel.trim()
    const effectivePick: StepPick | null = pick
      ? {
          ...pick,
          ...(trimmedCustom ? { model: trimmedCustom } : {}),
        }
      : null
    const withHost: StepPick | null = effectivePick
      ? {
          ...effectivePick,
          ...(targetHost !== ''
            ? { host: targetHost }
            : step?.host && !isLocalHostAlias(step.host)
              ? { host: 'local' }
              : {}),
          ...(permissionMode !== ''
            ? { permissionMode }
            : pinned?.permissionMode
              ? { permissionMode: null }
              : {}),
        }
      : null
    setBusy(true)
    setError(null)
    setNotYet(null)
    try {
      // 用户勾选保存自定义模型且输入了新 ID 时，顺手写入该 Agent 的自定义模型目录。
      if (withHost && trimmedCustom && saveCustom && effectiveHostId === null) {
        const currentCustom = useSettingsStore.getState().settings.workflow.customModels ?? {}
        const existing = currentCustom[withHost.agentId] ?? []
        if (!existing.includes(trimmedCustom)) {
          void useSettingsStore
            .getState()
            .update({
              workflow: {
                customModels: {
                  ...currentCustom,
                  [withHost.agentId]: [...existing, trimmedCustom],
                },
              },
            })
            .catch(() => {})
        }
      }
      const next = await useTasksStore
        .getState()
        .request(taskHost(view.id), () =>
          host('tasks.pin', { taskId: view.id, stepId, pick: withHost }),
        )
      // A pin kept for someone who cannot take the step yet stays open here, under the card's why.
      if (
        withHost &&
        next.needs.some((need) => need.kind === 'blocked' && need.stepId === stepId)
      ) {
        setNotYet(t('pin.notYet', { agent: agentName(withHost.agentId, effectiveHostId) }))
        return
      }
      onDone()
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const entryOf = (id: AgentId) => optionsOn(useAgentOptionsStore.getState(), effectiveHostId)[id]
  const chosen = agentId === null ? null : pickOf(entryOf(agentId), agentId, values)
  // The menu cannot hold a speed its model does not offer, so the pin itself says it was asked for.
  const asked =
    !chosen?.serviceTier && pinned?.agentId === agentId && pinned?.model === chosen?.model
      ? pinned
      : chosen
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {showHostPicker && (
          <PinSelect
            label={t('pin.host')}
            value={targetHost}
            options={hostOptions}
            onChange={(next) => {
              setTargetHost(next)
              setError(null)
              setNotYet(null)
            }}
          />
        )}
        <PinSelect
          label={t('pin.permission')}
          value={permissionMode}
          options={[
            {
              value: '',
              label: t('pin.permissionFollow'),
              icon: <Glyph icon={Link01Icon} size={14} className="shrink-0 text-icon" />,
            },
            ...WORKFLOW_PERMISSION_MODES.map((level, index) => {
              const danger = level === 'full-access'
              return {
                value: level,
                label: t(`session:workflow.permission.modes.${level}.name`),
                icon: (
                  <Glyph
                    icon={MODE_GLYPH[modeLook(level)]}
                    size={14}
                    className={cn('shrink-0', danger ? 'text-danger' : 'text-icon')}
                  />
                ),
                ...(index === 0 || danger ? { divider: true } : {}),
                ...(danger ? { danger: true } : {}),
              }
            }),
          ]}
          onChange={(next) => {
            setPermissionMode(isWorkflowPermissionMode(next) ? next : '')
            setError(null)
            setNotYet(null)
          }}
        />
        <span className="flex min-w-0 items-center rounded-lg bg-(--thread-chip)">
          <AgentMenu
            only={runsSteps}
            agentId={agentId}
            values={values}
            hostId={effectiveHostId}
            onChoose={(id, model) => {
              setAgentId(id)
              setCustomModel('')
              setError(null)
              setNotYet(null)
              const entry = entryOf(id)
              const seed =
                id === agentId
                  ? { ...values }
                  : { ...(picksOf(useAgentOptionsStore.getState(), effectiveHostId, id) ?? {}) }
              const settled = applyMenuModelChoice(entry, id, seed, model)
              setValues(valuesOf(entry, pinOf(entry, id, settled, model)))
            }}
            onValues={(optionId, value) =>
              setValues((current) => ({ ...current, [optionId]: value }))
            }
          />
        </span>
        <span className="flex-1" />
        {pinned && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send(null)}>
            {t('pin.auto')}
          </Button>
        )}
        <Button size="sm" variant="ghost" disabled={busy} onClick={onDone}>
          {t('common:actions.cancel')}
        </Button>
        <Button
          size="sm"
          disabled={busy || agentId === null}
          onClick={() => agentId && void send(pickOf(entryOf(agentId), agentId, values))}
        >
          {t('pin.confirm')}
        </Button>
      </div>
      <StepSpeedNote pick={asked} taskHostId={taskHostId} hostId={effectiveHostId} />
      {agentId !== null && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type="text"
            value={customModel}
            onChange={(event) => setCustomModel(event.target.value)}
            placeholder={t('pin.customModelPlaceholder')}
            spellCheck={false}
            className="h-7 min-w-52 flex-1 rounded-lg bg-(--bg-surface) px-2.5 font-mono text-code text-(--thread-ink) shadow-[inset_0_0_0_0.5px_var(--border-strong)] outline-none placeholder:font-sans placeholder:text-(--thread-faint) focus-visible:shadow-[inset_0_0_0_1px_var(--focus)]"
          />
          {customModel.trim() !== '' && effectiveHostId === null && (
            <label className="flex items-center gap-1.5 text-hint text-(--thread-muted)">
              <input
                type="checkbox"
                checked={saveCustom}
                onChange={(event) => setSaveCustom(event.target.checked)}
                className="size-3.5 rounded accent-(--focus)"
              />
              {t('pin.saveCustom')}
            </label>
          )}
        </div>
      )}
      {notYet && (
        <p role="status" className="text-hint text-warning">
          {notYet}
        </p>
      )}
      {error && (
        <p role="alert" className="text-hint text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
