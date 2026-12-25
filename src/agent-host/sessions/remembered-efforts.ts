// Per-(agent, model) remembered reasoning effort helpers for SessionManager.

import { encodeProviderModelChoice } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import {
  reconcileThoughtLevelForModelSwitch,
  rememberedEffortModelKey,
  supportedRememberedEffort,
} from '@shared/effort'
import { isConfigValue, type AgentId, type ConfigOption, type ThreadEntry } from '@shared/thread'
import { mergeStartValues, type AgentOptionsStore } from '../agent-options'
import { THOUGHT_LEVEL_ALIASES } from '../agent-options-codec'
import type { AgentConnection } from '../connection'
import { agentError } from '../agent-manager/errors'
import { t } from '../i18n'
import { mergeConfig } from '../session-updates'
import type { SessionRecord } from '../storage'
import type { Live } from './live'

/** Returns provider model-key override for `AgentOptionsStore.chose()`, or undefined for native models. */
export function rememberMetaFor(
  record: Pick<SessionRecord, 'provider'>,
): { modelKey?: string | null } | undefined {
  if (record.provider === undefined) return undefined
  return {
    modelKey: encodeProviderModelChoice(record.provider.providerId, record.provider.model),
  }
}

/** Active model key used to look up or persist per-model remembered reasoning effort. */
export function modelKeyForRemember(
  record: Pick<SessionRecord, 'provider'>,
  config: readonly ConfigOption[],
): string | null {
  if (record.provider !== undefined) {
    return encodeProviderModelChoice(record.provider.providerId, record.provider.model)
  }
  const modelOpt = config.find((o) => o.category === 'model' && o.type === 'select')
  if (!modelOpt || typeof modelOpt.value !== 'string') return null
  return rememberedEffortModelKey(modelOpt.value, modelOpt)
}

/** Whether `id` names a reasoning effort option in `knownOptions` or via a logical effort alias. */
export function isThoughtLevelOptionKey(
  id: string,
  knownOptions: readonly ConfigOption[],
): boolean {
  return (
    THOUGHT_LEVEL_ALIASES.has(id) ||
    knownOptions.some((o) => o.id === id && o.category === 'thought_level')
  )
}

/** Whether `options` already carries an explicit reasoning effort choice. */
export function hasExplicitThoughtLevelOption(
  options: Readonly<Record<string, string | boolean>>,
  knownOptions: readonly ConfigOption[],
): boolean {
  return Object.keys(options).some((id) => isThoughtLevelOptionKey(id, knownOptions))
}

/**
 * Returns start-value option ids matching a role's suggested effort so programmatic role choices
 * do not overwrite the user's manual per-model effort memory.
 */
export function collectRoleEffortSkipKeys(
  knownOptions: readonly ConfigOption[],
  startValues: Readonly<Record<string, string | boolean>>,
  roleEffort: string | undefined,
): string[] {
  const trimmed = roleEffort?.trim()
  if (!trimmed) return []
  const wanted = trimmed.toLowerCase()
  const skip: string[] = []
  for (const [id, value] of Object.entries(startValues)) {
    if (typeof value !== 'string' || !isThoughtLevelOptionKey(id, knownOptions)) continue
    const opt = knownOptions.find((o) => o.id === id && o.type === 'select')
    const matched = opt?.choices?.find(
      (c) => c.value.toLowerCase() === wanted || c.name.toLowerCase() === wanted,
    )
    if (
      value.trim().toLowerCase() === wanted ||
      (matched !== undefined && matched.value === value)
    ) {
      skip.push(id)
    }
  }
  return skip
}

/** Whether an unchanged explicit start option still needs `chose()` to update stored preferences. */
export function needsRememberUpdate(
  optionsStore: AgentOptionsStore | undefined,
  record: Pick<SessionRecord, 'agentId' | 'provider'>,
  config: readonly ConfigOption[],
  option: ConfigOption,
  value: string | boolean,
): boolean {
  if (!optionsStore) return false
  if (optionsStore.rememberedOf(record.agentId)[option.id] !== value) return true
  if (option.category !== 'thought_level' || typeof value !== 'string') return false
  const modelOpt = config.find((o) => o.category === 'model' && o.type === 'select')
  return (
    optionsStore.rememberedEffortOf(
      record.agentId,
      modelKeyForRemember(record, config),
      modelOpt,
    ) !== value
  )
}

/**
 * Applies the active model's remembered reasoning effort on session start when the effort is still
 * offered by `config` and differs from the agent's current value. Returns updated config or null.
 */
export async function applyRememberedEffortStart(params: {
  live: Live
  connection: AgentConnection
  config: ConfigOption[]
  optionsStore: AgentOptionsStore | undefined
  stop?: () => boolean
  onWarn: (message: string) => void
}): Promise<ConfigOption[] | null> {
  const { live, connection, config, optionsStore, stop, onWarn } = params
  if (stop?.()) return null
  const thoughtOpt = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  if (!thoughtOpt) return null
  const modelOpt = config.find((o) => o.category === 'model' && o.type === 'select')
  const saved = optionsStore?.rememberedEffortOf(
    live.record.agentId,
    modelKeyForRemember(live.record, config),
    modelOpt,
  )
  const restored = supportedRememberedEffort(thoughtOpt, saved)
  if (restored === null || thoughtOpt.value === restored) return null
  try {
    const next = mergeConfig(
      config,
      await connection.setConfigOption(live.record.acpSessionId, thoughtOpt.id, restored),
    )
    if (stop?.()) return null
    if (!live.record.provider) optionsStore?.seen(live.record.agentId, next)
    return next
  } catch (error) {
    onWarn(
      `${live.record.agentId} session ${live.id} refused remembered ${thoughtOpt.id} = ${restored}: ${agentError(error).message}`,
    )
    return null
  }
}

/** Looks up remembered reasoning effort for a manual model switch on an own non-provider session. */
export function rememberedEffortForModelSwitch(params: {
  optionsStore: AgentOptionsStore | undefined
  record: Pick<SessionRecord, 'agentId' | 'provider'>
  targetModel: string
  config: readonly ConfigOption[]
  eligible: boolean
}): string | undefined {
  if (!params.eligible || params.record.provider !== undefined) return undefined
  const modelOpt = params.config.find((o) => o.category === 'model' && o.type === 'select')
  return params.optionsStore?.rememberedEffortOf(
    params.record.agentId,
    params.targetModel,
    modelOpt,
  )
}

/**
 * Computes ordered start options for a pending agent takeover, layering the target model's
 * supported remembered reasoning effort above `rememberedForStart` and below explicit carries.
 */
export function buildMergedTakeoverValues(params: {
  optionsStore: AgentOptionsStore | undefined
  agentId: AgentId
  config: readonly ConfigOption[]
  carry: {
    fallbackValues?: Record<string, string | boolean>
    values?: Record<string, string | boolean>
  }
  startMode: Record<string, string | boolean>
  targetOverride: Record<string, string | boolean> | undefined
}): Record<string, string | boolean> {
  const { optionsStore, agentId, config, carry, startMode, targetOverride } = params
  const entry = optionsStore?.get(agentId)
  const knownOptions: ConfigOption[] = [
    ...config,
    ...(entry
      ? [...entry.config, ...Object.values(entry.levels), ...Object.values(entry.speeds ?? {})]
      : []),
  ]
  const rememberedBase = optionsStore?.rememberedForStart(agentId)
  const preMerged = mergeStartValues(
    knownOptions,
    carry.fallbackValues,
    rememberedBase,
    startMode,
    carry.values,
    targetOverride,
  )
  const modelOpt =
    config.find((o) => o.category === 'model' && o.type === 'select') ??
    entry?.config.find((o) => o.category === 'model' && o.type === 'select')
  const effectiveModel =
    (modelOpt && typeof preMerged[modelOpt.id] === 'string'
      ? (preMerged[modelOpt.id] as string)
      : typeof preMerged.model === 'string'
        ? preMerged.model
        : typeof modelOpt?.value === 'string'
          ? modelOpt.value
          : null) ?? null
  const savedEffort =
    effectiveModel !== null
      ? optionsStore?.rememberedEffortOf(agentId, effectiveModel, modelOpt)
      : undefined
  const targetEffortOpt =
    (effectiveModel !== null ? entry?.levels[effectiveModel] : undefined) ??
    config.find((o) => o.category === 'thought_level' && o.type === 'select') ??
    entry?.config.find((o) => o.category === 'thought_level' && o.type === 'select')
  const supportedEffort = supportedRememberedEffort(targetEffortOpt, savedEffort)
  const rememberedEffortLayer =
    supportedEffort !== null && targetEffortOpt
      ? { [targetEffortOpt.id]: supportedEffort }
      : undefined
  return mergeStartValues(
    knownOptions,
    carry.fallbackValues,
    rememberedBase,
    rememberedEffortLayer,
    startMode,
    carry.values,
    targetOverride,
  )
}

/** Restores the pre-pending `thought_level` option on `config` before reconciling a queued switch. */
export function restoreBaseThoughtLevel(
  config: readonly ConfigOption[],
  baseThoughtLevel: ConfigOption | null | undefined,
): ConfigOption[] {
  if (baseThoughtLevel === undefined) return [...config]
  const idx = config.findIndex(
    (option) => option.category === 'thought_level' && option.type === 'select',
  )
  if (baseThoughtLevel === null) {
    return idx >= 0 ? config.filter((_, i) => i !== idx) : [...config]
  }
  if (idx >= 0) return config.map((option, i) => (i === idx ? baseThoughtLevel : option))
  const out = [...config]
  const modelIdx = out.findIndex((option) => option.category === 'model')
  out.splice(modelIdx >= 0 ? modelIdx + 1 : out.length, 0, baseThoughtLevel)
  return out
}

/** Reconciles `thought_level` options against cached model levels and remembered/picked effort. */
export function reconcileModelConfig(
  optionsStore: AgentOptionsStore | undefined,
  agentId: AgentId,
  config: readonly ConfigOption[],
  targetModel: string,
  options: {
    previousConfig?: readonly ConfigOption[]
    preferKnown?: boolean
    trustUpstreamChoices?: boolean
    pickedEffort?: string | null
    rememberedEffort?: string
  } = {},
): { config: ConfigOption[]; effortSync: { id: string; value: string } | null } {
  const cached = optionsStore?.get(agentId)
  return reconcileThoughtLevelForModelSwitch({
    config,
    targetModel,
    previousConfig: options.previousConfig,
    knownLevels: cached?.levels,
    noLevels: cached?.noLevels,
    preferKnown: options.preferKnown,
    trustUpstreamChoices: options.trustUpstreamChoices,
    pickedEffort: options.pickedEffort,
    rememberedEffort: options.rememberedEffort,
  })
}

/** Overlays an in-flight queued model switch (and its reconciled effort options) onto `config`. */
export function overlayPendingModelSwitch(params: {
  live: Live
  config: ConfigOption[]
  optionsStore: AgentOptionsStore | undefined
  isOwn: boolean
  preserveBase?: boolean
}): ConfigOption[] {
  const { live, config, optionsStore, isOwn, preserveBase } = params
  const pending = live.pendingModelSwitch
  if (!pending) return config
  const pendingOfficial =
    live.pendingProviderSwitch !== null && live.pendingProviderSwitch.provider === null
  const cachedOfficialModel = pendingOfficial
    ? optionsStore
        ?.get(live.record.agentId)
        ?.config.find(
          (option) =>
            option.id === pending.optionId &&
            option.category === 'model' &&
            isConfigValue(option, pending.value),
        )
    : undefined
  let matched = false
  let cleared = false
  const next = config.map((option) => {
    if (option.id !== pending.optionId) return option
    matched = true
    if (
      !cachedOfficialModel &&
      (String(option.value) === pending.value || !isConfigValue(option, pending.value))
    ) {
      cleared = true
      if (option.pending === undefined) return option
      const rest = { ...option }
      delete rest.pending
      return rest
    }
    if (option.pending?.value === pending.value && option.pending.wait === 'turn') return option
    return { ...option, pending: { value: pending.value, wait: 'turn' as const } }
  })
  if (cleared || (!matched && !cachedOfficialModel)) {
    live.pendingModelSwitch = null
    return next
  }
  if (!preserveBase) {
    pending.baseThoughtLevel =
      config.find((option) => option.category === 'thought_level' && option.type === 'select') ??
      null
  }
  const baseConfig = restoreBaseThoughtLevel(next, pending.baseThoughtLevel)
  const rememberedEffort = rememberedEffortForModelSwitch({
    optionsStore,
    record: cachedOfficialModel ? { agentId: live.record.agentId } : live.record,
    targetModel: pending.value,
    config: baseConfig,
    eligible: pending.remember && isOwn,
  })
  return reconcileModelConfig(optionsStore, live.record.agentId, baseConfig, pending.value, {
    previousConfig: baseConfig,
    preferKnown: true,
    pickedEffort: pending.effort?.value ?? null,
    rememberedEffort,
  }).config
}

/** Restored effort context passed from same-provider in-place model switches. */
export interface ProviderSwitchEffort {
  /** Running connection's actual effort value before `applyProviderSwitch` updated local config. */
  previousLiveValue: string | null
  /** Target model's resolved effort option from `providerEfforts.switched()`, or null if none. */
  targetOption: ConfigOption | null
  /** Whether the target provider model explicitly disables reasoning (`reasoning === false`). */
  noEffort: boolean
  /** Remembered effort for `(agentId, encodeProviderModelChoice(providerId, model))`, if eligible. */
  remembered: string | undefined
}

function insertThoughtLevel(config: readonly ConfigOption[], option: ConfigOption): ConfigOption[] {
  const out = [...config]
  const modelIdx = out.findIndex((o) => o.category === 'model')
  out.splice(modelIdx >= 0 ? modelIdx + 1 : out.length, 0, option)
  return out
}

/** Reconciles effort after a live model switch and syncs the reconciled effort back to the agent. */
export async function reconcileLiveModelSwitch(params: {
  live: Live
  connection: AgentConnection
  optionsStore: AgentOptionsStore | undefined
  previousConfig: readonly ConfigOption[]
  mergedNext: ConfigOption[]
  modelBefore: string | null
  modelAfter: string
  eligible: boolean
  providerSwitchEffort?: ProviderSwitchEffort
  isCurrent: () => boolean
  onWarn?: (message: string) => void
  onNotice?: (notice: Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'>) => void
}): Promise<ConfigOption[]> {
  const {
    live,
    connection,
    optionsStore,
    previousConfig,
    modelBefore,
    modelAfter,
    eligible,
    providerSwitchEffort,
    isCurrent,
    onWarn,
    onNotice,
  } = params
  const upstreamAfterSwitch = params.mergedNext
  let mergedNext = params.mergedNext
  const trustUpstreamChoices = harnessOf(live.record.agentId) !== 'antigravity'

  let effortSync: { id: string; value: string } | null = null
  if (providerSwitchEffort) {
    if (providerSwitchEffort.noEffort) {
      return mergedNext.filter((o) => o.category !== 'thought_level')
    }
    const upstreamThought = mergedNext.find(
      (o) => o.category === 'thought_level' && o.type === 'select',
    )
    const targetOption = providerSwitchEffort.targetOption
    if (upstreamThought) {
      const rememberedSupported = supportedRememberedEffort(
        upstreamThought,
        providerSwitchEffort.remembered,
      )
      const targetVal =
        targetOption &&
        typeof targetOption.value === 'string' &&
        isConfigValue(upstreamThought, targetOption.value)
          ? targetOption.value
          : null
      const desiredValue = rememberedSupported ?? targetVal
      if (desiredValue !== null && desiredValue !== upstreamThought.value) {
        mergedNext = mergedNext.map((o) =>
          o === upstreamThought ? { ...o, value: desiredValue } : o,
        )
        effortSync = { id: upstreamThought.id, value: desiredValue }
      }
    } else if (
      targetOption &&
      targetOption.type === 'select' &&
      typeof targetOption.value === 'string'
    ) {
      mergedNext = insertThoughtLevel(mergedNext, targetOption)
      if (targetOption.value !== providerSwitchEffort.previousLiveValue) {
        effortSync = { id: targetOption.id, value: targetOption.value }
      }
    }
  } else {
    const rememberedEffort = rememberedEffortForModelSwitch({
      optionsStore,
      record: live.record,
      targetModel: modelAfter,
      config: mergedNext,
      eligible: modelBefore !== null && modelAfter !== modelBefore && eligible,
    })
    const reconciled = reconcileModelConfig(
      optionsStore,
      live.record.agentId,
      mergedNext,
      modelAfter,
      {
        previousConfig,
        trustUpstreamChoices,
        rememberedEffort,
      },
    )
    mergedNext = reconciled.config
    effortSync = reconciled.effortSync
  }

  if (effortSync !== null && live.connection === connection && !connection.isClosed) {
    try {
      const synced = await connection.setConfigOption(
        live.record.acpSessionId,
        effortSync.id,
        effortSync.value,
      )
      if (!live.closing && isCurrent()) {
        const afterSync = mergeConfig(mergedNext, synced)
        if (providerSwitchEffort) {
          const hasThought = afterSync.some(
            (o) => o.category === 'thought_level' && o.type === 'select',
          )
          mergedNext =
            !hasThought && providerSwitchEffort.targetOption
              ? insertThoughtLevel(afterSync, {
                  ...providerSwitchEffort.targetOption,
                  value: effortSync.value,
                })
              : afterSync
        } else {
          mergedNext = reconcileModelConfig(
            optionsStore,
            live.record.agentId,
            afterSync,
            modelAfter,
            { previousConfig, trustUpstreamChoices, pickedEffort: effortSync.value },
          ).config
        }
      }
    } catch (error) {
      const reason = agentError(error).message
      onWarn?.(
        `${live.record.agentId} session ${live.id} refused ${effortSync.id} = ${effortSync.value} after model switch: ${reason}`,
      )
      const upstreamThought = upstreamAfterSwitch.find(
        (o) => o.category === 'thought_level' && o.type === 'select',
      )
      const activeOpt = mergedNext.find((o) => o.id === effortSync!.id) ?? upstreamThought
      const knownThought = optionsStore?.get(live.record.agentId)?.levels[modelAfter]
      const prevThought = previousConfig.find(
        (o) => o.category === 'thought_level' && o.type === 'select',
      )
      const fallbackCandidates: (string | null)[] = [
        upstreamThought &&
        typeof upstreamThought.value === 'string' &&
        isConfigValue(upstreamThought, upstreamThought.value)
          ? upstreamThought.value
          : null,
        providerSwitchEffort?.previousLiveValue ?? null,
        knownThought && typeof knownThought.value === 'string' ? knownThought.value : null,
        prevThought && typeof prevThought.value === 'string' ? prevThought.value : null,
      ]
      const fallbackValue =
        upstreamThought &&
        typeof upstreamThought.value === 'string' &&
        isConfigValue(upstreamThought, upstreamThought.value)
          ? upstreamThought.value
          : (fallbackCandidates.find(
              (candidate): candidate is string =>
                candidate !== null &&
                candidate !== effortSync!.value &&
                activeOpt !== undefined &&
                isConfigValue(activeOpt, candidate),
            ) ?? null)
      if (activeOpt && fallbackValue !== null) {
        // Revert to the agent's active/default effort instead of displaying an unapplied value.
        mergedNext = mergedNext.map((o) =>
          o.id === activeOpt.id
            ? isConfigValue(o, fallbackValue)
              ? { ...o, value: fallbackValue }
              : (upstreamThought ?? o)
            : o,
        )
        const revertedOpt = mergedNext.find((o) => o.id === activeOpt.id) ?? activeOpt
        const nameOf = (value: string): string =>
          (revertedOpt.type === 'select' &&
            revertedOpt.choices?.find((c) => c.value === value)?.name) ||
          value
        onNotice?.({
          kind: 'notice',
          severity: 'error',
          title: t('notice.choiceRefused.title', {
            option: revertedOpt.name,
            value: nameOf(effortSync.value),
          }),
          description: t('notice.choiceRefused.description', {
            reason,
            current: nameOf(fallbackValue),
          }),
        })
      }
    }
  }
  return mergedNext
}
