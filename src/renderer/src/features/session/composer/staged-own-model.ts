import type { AgentAccount, AgentOptions } from '@shared/agent-host'
import { harnessOf } from '@shared/agents'
import {
  resolveProviderRoute,
  routeUpstreamProtocol,
  type PendingProviderSwitch,
  type SessionProviderTarget,
} from '@shared/agent-providers'
import type { ModelProvider } from '@shared/providers'
import { peerSpeedOptionIds } from '@shared/speed-option'
import {
  isConfigValue,
  type AgentId,
  type ConfigOption,
  type SessionProviderView,
} from '@shared/thread'
import type { ProviderModelSelection } from '@renderer/features/agents/agent-model-picker'
import type { OptionValues } from '@renderer/stores/agent-options'
import {
  carryEffortPicks,
  carrySpeedPicks,
  preparedConfig,
  startConfig,
} from '../new-session/start-options'
import type { SelectOption } from './levels'
import { isSelect } from './options'

const isModelSelect = (option: ConfigOption): option is SelectOption =>
  option.category === 'model' && isSelect(option)

/**
 * Resolves the config option ID for an agent's own model select from the picker's chosen option,
 * falling back to the live session config and then the agent's cached options.
 */
export function ownModelOptionId(params: {
  pickedOptionId?: string | null
  sessionConfig: readonly ConfigOption[]
  ownOptions: AgentOptions | undefined
}): string | undefined {
  if (params.pickedOptionId) return params.pickedOptionId
  return (
    params.sessionConfig.find(isModelSelect)?.id ??
    params.ownOptions?.config.find(isModelSelect)?.id
  )
}

/**
 * Finds the live session model option only when the host's current `session.config` accepts
 * `modelValue`, avoiding a `sessions.setConfigOption` call that the host would reject on a
 * closed session with empty config or provider-only choices.
 */
export function liveModelOptionForPick(
  sessionConfig: readonly ConfigOption[],
  modelValue: string,
  preferredOptionId?: string | null,
): SelectOption | undefined {
  if (!modelValue) return undefined
  const preferred = preferredOptionId
    ? sessionConfig.find(
        (option): option is SelectOption =>
          option.id === preferredOptionId && isModelSelect(option),
      )
    : undefined
  const option = preferred ?? sessionConfig.find(isModelSelect)
  return option && isConfigValue(option, modelValue) ? option : undefined
}

/** Whether a handoff back to the agent's own account with a chosen model is currently staged. */
export function isStagedOwnHandoff(
  providerSwitch: PendingProviderSwitch | null,
  effectiveProvider: SessionProviderView | null,
): providerSwitch is PendingProviderSwitch & { targetModelValue: string } {
  return Boolean(
    effectiveProvider === null &&
    providerSwitch?.mode === 'handoff' &&
    providerSwitch.target.kind === 'official' &&
    providerSwitch.targetModelValue,
  )
}

/**
 * Builds the effective config preview while a handoff to the agent's own account is staged so
 * the model trigger, marked row, effort levels, speed switch, source/upstream words, and context
 * size all match the model the next message will run on.
 */
export function buildStagedOwnConfig(params: {
  providerSwitch: PendingProviderSwitch | null
  effectiveProvider: SessionProviderView | null
  sessionConfig: readonly ConfigOption[]
  ownOptions: AgentOptions | undefined
}): ConfigOption[] | null {
  const { providerSwitch, effectiveProvider, sessionConfig, ownOptions } = params
  if (!isStagedOwnHandoff(providerSwitch, effectiveProvider)) return null
  const modelId = ownModelOptionId({
    pickedOptionId: providerSwitch.targetModelOptionId,
    sessionConfig,
    ownOptions,
  })
  const picks: OptionValues = {
    ...(providerSwitch.targetOptions ?? {}),
    ...(modelId ? { [modelId]: providerSwitch.targetModelValue } : {}),
  }
  if (ownOptions?.config.some(isModelSelect)) {
    const built = startConfig(ownOptions, picks, { startMode: false })
    const sessionMode = sessionConfig.find((option) => option.category === 'mode')
    const withoutMode = built.filter((option) => option.category !== 'mode')
    return sessionMode ? [sessionMode, ...withoutMode] : withoutMode
  }
  if (sessionConfig.length > 0) {
    return preparedConfig(
      sessionConfig,
      ownOptions?.levels ?? {},
      picks,
      ownOptions?.noLevels,
      ownOptions?.speeds,
      ownOptions?.noSpeeds,
    )
  }
  return null
}

/**
 * Carries compatible non-model option edits (effort, speed, context) when re-picking another own
 * model while a handoff to the agent's own account is already staged.
 */
export function carryStagedOwnOptions(
  currentSwitch: PendingProviderSwitch | null,
  nextModelValue: string,
  ownOptions: AgentOptions | undefined,
): Record<string, string | boolean> | undefined {
  if (
    currentSwitch?.mode !== 'handoff' ||
    currentSwitch.target.kind !== 'official' ||
    !currentSwitch.targetOptions ||
    Object.keys(currentSwitch.targetOptions).length === 0
  ) {
    return undefined
  }
  if (!ownOptions) return { ...currentSwitch.targetOptions }
  const carriedEffort = carryEffortPicks(
    ownOptions.config,
    ownOptions.levels,
    currentSwitch.targetOptions,
    nextModelValue,
    ownOptions.noLevels,
  )
  const carried = carrySpeedPicks(
    ownOptions.config,
    ownOptions.speeds,
    carriedEffort,
    nextModelValue,
    ownOptions.noSpeeds,
  )
  return Object.keys(carried).length > 0 ? carried : undefined
}

/** Records a non-model option edit on a staged own-account handoff without mutating the live session. */
export function withStagedOwnOption(
  providerSwitch: PendingProviderSwitch,
  optionId: string,
  value: string | boolean,
): PendingProviderSwitch {
  const nextOptions: Record<string, string | boolean> = {
    ...(providerSwitch.targetOptions ?? {}),
    [optionId]: value,
  }
  for (const peerId of peerSpeedOptionIds(optionId)) delete nextOptions[peerId]
  return { ...providerSwitch, targetOptions: nextOptions }
}

/** Merges a picked provider or own model into a pending role switch's option map. */
export function mergePendingRoleProviderValues(params: {
  baseValues: OptionValues
  pendingOptions: Record<string, string | boolean>
  nextView: SessionProviderView | null
  modelId: string | undefined
  modelValue: string
}): OptionValues {
  const nextValues: OptionValues = { ...params.baseValues, ...params.pendingOptions }
  if (params.nextView === null) {
    if (params.modelId) nextValues[params.modelId] = params.modelValue
  } else {
    if (params.modelId) delete nextValues[params.modelId]
    delete nextValues.model
  }
  return nextValues
}

/** Derives previous/next provider targets and labels for `handleSelectProvider`. */
export function buildProviderSelectionTargets(params: {
  agentId: AgentId
  currentView: SessionProviderView | null
  currentModelValue: string
  hostProviders: readonly ModelProvider[]
  selection: ProviderModelSelection
  account: AgentAccount | null
  officialFallbackLabel: string
}): {
  previousTarget: SessionProviderTarget
  previousModelValue: string
  nextView: SessionProviderView | null
  target: SessionProviderTarget
  targetProviderName: string
  targetModel: string
} {
  const { currentView, hostProviders, selection, account, officialFallbackLabel } = params
  const currentProtocol =
    currentView?.protocol ??
    (() => {
      if (!currentView) return 'anthropic' as const
      const rec = hostProviders.find((p) => p.id === currentView.providerId)
      const protocol = rec
        ? routeUpstreamProtocol(resolveProviderRoute(harnessOf(params.agentId), rec))
        : null
      return protocol ?? ('anthropic' as const)
    })()
  const previousTarget: SessionProviderTarget = currentView
    ? {
        kind: 'provider',
        providerId: currentView.providerId,
        protocol: currentProtocol,
        model: currentView.model,
      }
    : { kind: 'official' }
  const nextView: SessionProviderView | null =
    selection.provider && selection.protocol
      ? {
          providerId: selection.provider.id,
          protocol: selection.protocol,
          model: selection.modelId,
        }
      : null
  const target: SessionProviderTarget = nextView
    ? {
        kind: 'provider',
        providerId: nextView.providerId,
        protocol: selection.protocol!,
        model: nextView.model,
      }
    : { kind: 'official' }
  const officialLabel =
    account && account.kind !== 'none' && account.label ? account.label : officialFallbackLabel
  return {
    previousTarget,
    previousModelValue: currentView ? currentView.model : params.currentModelValue,
    nextView,
    target,
    targetProviderName: selection.provider ? selection.provider.name : officialLabel,
    targetModel: nextView ? nextView.model : selection.modelName,
  }
}
