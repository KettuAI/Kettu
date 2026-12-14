import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { decodeProviderModelChoice, providerEffortOptionId } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  isWorkflowPermissionMode,
  WORKFLOW_PERMISSION_MODES,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import { isLocalHostAlias, type StepPick, type TaskView } from '@shared/workflow'
import type { AgentId, ConfigOption } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { AgentMenu } from '@renderer/features/session/new-session/agent-menu'
import { applyMenuModelChoice } from '@renderer/features/session/new-session/start-options'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import {
  optionsOn,
  picksOf,
  useAgentOptionsStore,
  type OptionValues,
} from '@renderer/stores/agent-options'
import type { AgentOptions } from '@shared/agent-host'
import { modelHasNoLevels } from '@shared/effort'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTasksStore } from '@renderer/stores/tasks'
import { agentName } from '@renderer/stores/agents'
import { canDoSteps } from './model'
import { runsSteps } from '@renderer/features/session/new-session/workflow-picks'

function modelOption(entry: AgentOptions | undefined): ConfigOption | undefined {
  return entry?.config.find((o) => o.category === 'model' && o.type === 'select')
}

function levelOption(entry: AgentOptions | undefined, model: string | null) {
  if (modelHasNoLevels(entry?.noLevels, model)) return undefined
  return (
    (model === null ? undefined : entry?.levels[model]) ??
    entry?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
  )
}

/** The agent's options as a pick: its model and effort among `values`, or its own. */
function pickOf(entry: AgentOptions | undefined, agentId: AgentId, values: OptionValues): StepPick {
  const model = modelOption(entry)
  const modelId = model?.id ?? 'model'
  const chosen = values[modelId] ?? (modelId !== 'model' ? values.model : undefined)
  const modelValue =
    typeof chosen === 'string' ? chosen : typeof model?.value === 'string' ? model.value : null
  const isProviderModel = Boolean(modelValue && decodeProviderModelChoice(modelValue))
  const level = isProviderModel ? undefined : levelOption(entry, modelValue)
  const effortId =
    (isProviderModel ? providerEffortOptionId(harnessOf(agentId)) : null) ??
    level?.id ??
    providerEffortOptionId(harnessOf(agentId))
  const effort = effortId ? values[effortId] : undefined
  return {
    agentId,
    model: modelValue,
    effort:
      typeof effort === 'string' ? effort : typeof level?.value === 'string' ? level.value : null,
  }
}

/** A pick as the option values the agent menu shows. */
function valuesOf(entry: AgentOptions | undefined, pick: StepPick): OptionValues {
  const values: OptionValues = {}
  const model = modelOption(entry)
  const modelId = model?.id ?? 'model'
  if (pick.model !== null) values[modelId] = pick.model
  const isProviderModel = Boolean(pick.model && decodeProviderModelChoice(pick.model))
  const effortId =
    (isProviderModel ? providerEffortOptionId(harnessOf(pick.agentId)) : null) ??
    levelOption(entry, pick.model)?.id ??
    providerEffortOptionId(harnessOf(pick.agentId))
  if (effortId && pick.effort !== null) values[effortId] = pick.effort
  return values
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
      const next = await host('tasks.pin', { taskId: view.id, stepId, pick: withHost })
      useTasksStore.getState().receive(next, useTasksStore.getState().hosts[view.id] ?? null)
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
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {showHostPicker && (
          <select
            aria-label={t('pin.host')}
            value={targetHost}
            onChange={(event) => {
              setTargetHost(event.target.value)
              setError(null)
              setNotYet(null)
            }}
            className="h-7 max-w-44 truncate rounded-lg bg-(--thread-chip) px-2 text-hint text-(--thread-ink) outline-none focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
          >
            <option value="">{localHostLabel}</option>
            {otherHosts.map((other) => (
              <option key={other.id} value={other.id}>
                {other.name}
              </option>
            ))}
            {targetHost !== '' && !otherHosts.some((h) => h.id === targetHost) && (
              <option value={targetHost}>{targetHost}</option>
            )}
          </select>
        )}
        <select
          aria-label={t('pin.permission')}
          value={permissionMode}
          onChange={(event) => {
            const raw = event.target.value
            setPermissionMode(isWorkflowPermissionMode(raw) ? raw : '')
            setError(null)
            setNotYet(null)
          }}
          className="h-7 max-w-44 truncate rounded-lg bg-(--thread-chip) px-2 text-hint text-(--thread-ink) outline-none focus-visible:ring-[1.5px] focus-visible:ring-(--focus)"
        >
          <option value="">{t('pin.permissionFollow')}</option>
          {WORKFLOW_PERMISSION_MODES.map((level) => (
            <option key={level} value={level}>
              {t(`session:workflow.permission.modes.${level}.name`)}
            </option>
          ))}
        </select>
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
              const seed = {
                ...(picksOf(useAgentOptionsStore.getState(), effectiveHostId, id) ?? {}),
              }
              setValues(applyMenuModelChoice(entry, id, seed, model))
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
