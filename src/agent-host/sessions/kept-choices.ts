// A model, effort or other option picked while the session's agent is not open: it is kept with the
// thread and given to the agent as the next message opens it, without opening it for the choice.

import { harnessOf } from '@shared/agents'
import { isConfigValue, type ConfigOption, type ThreadEntry } from '@shared/thread'
import { t } from '../i18n'
import type { SessionRecord } from '../storage'
import { isTakeoverCarry } from './fork'
import type { Live } from './live'

/**
 * Whether a choice of the user waits for the next message. A permission mode does not: it counts
 * only once the agent has taken it, so the session is opened for it.
 */
export function waitsForMessage(live: Live, option: ConfigOption): boolean {
  const { status } = live.thread.session
  return (
    option.category !== 'mode' &&
    !live.connection &&
    !live.attaching &&
    !live.turn &&
    (status === 'closed' || status === 'failed')
  )
}

/** Notes that the option's value is one its agent has not taken yet, also one just taking over. */
export function keepChoice(record: SessionRecord, optionId: string, value: string | boolean): void {
  if (isTakeoverCarry(record.carry)) {
    record.carry = { ...record.carry, values: { ...record.carry.values, [optionId]: value } }
  }
  record.keptChoices = [...new Set([...(record.keptChoices ?? []), optionId])]
}

/**
 * Resolves a cached `model` option for a detached session (or a busy session whose queued switch
 * returns to the agent's own account) when live config lacks `optionId` or does not list `value`.
 */
export function detachedModelOption(
  live: Live,
  cachedConfig: readonly ConfigOption[] | undefined,
  liveOption: ConfigOption | undefined,
  optionId: string,
  value: string | boolean,
  options?: { pendingOfficial?: boolean; danglingProvider?: boolean },
): ConfigOption | undefined {
  const pendingOfficial = options?.pendingOfficial === true
  const danglingProvider = options?.danglingProvider === true
  const connected = live.connection !== null && !live.connection.isClosed
  if ((connected && !pendingOfficial && !danglingProvider) || typeof value !== 'string') {
    return undefined
  }
  // While a live provider is bound its models count, not the account's (unless queueing a switch
  // back to the own account or recovering from a deleted provider). Codex leaves a deleted one here.
  if (
    live.record.provider &&
    !pendingOfficial &&
    !danglingProvider &&
    harnessOf(live.record.agentId) !== 'codex'
  ) {
    return undefined
  }
  if (
    !pendingOfficial &&
    liveOption &&
    (liveOption.category !== 'model' || isConfigValue(liveOption, value))
  ) {
    return undefined
  }
  return cachedConfig?.find(
    (option) =>
      option.id === optionId && option.category === 'model' && isConfigValue(option, value),
  )
}

/**
 * Applies `value` onto `previousConfig` for a detached session, inserting `option` when absent or
 * replacing an incompatible option (such as a provider-only model list) with `option`.
 */
export function applyLocalOption(
  previousConfig: readonly ConfigOption[],
  option: ConfigOption,
  value: string | boolean,
): ConfigOption[] {
  const nextOption = { ...option, value } as ConfigOption
  delete nextOption.pending
  let matched = false
  const mapped = previousConfig.map((item): ConfigOption => {
    if (item.id !== option.id) return item
    matched = true
    const base = isConfigValue(item, value) ? item : option
    const updated = { ...base, value } as ConfigOption
    delete updated.pending
    return updated
  })
  return matched ? mapped : [...mapped, nextOption]
}

/**
 * Fills `values` from `record.config` when the stored thread had no real options (full fallback),
 * or fills missing non-model options (such as a saved mode) when `effectiveOwn` only holds a
 * locally-staged option inserted onto an empty config.
 */
export function applyRecordConfigFallback(params: {
  record: SessionRecord
  offeredConfig: readonly ConfigOption[]
  effectiveOwn: readonly ConfigOption[]
  values: Record<string, string | boolean>
  useRecordFallback: boolean
  knownModeId: string | null
  syntheticModeId: string
  targetMode?: string
}): void {
  const {
    record,
    offeredConfig,
    effectiveOwn,
    values,
    useRecordFallback,
    knownModeId,
    syntheticModeId,
    targetMode,
  } = params
  if (!record.config) return
  if (!useRecordFallback && effectiveOwn.some((option) => option.category === 'mode')) return
  const offeredModes = offeredConfig.filter((option) => option.category === 'mode')
  const singleOfferedMode = offeredModes.length === 1 ? offeredModes[0] : undefined
  const hasOwnModel = effectiveOwn.some((option) => option.category === 'model')
  for (const [id, rawValue] of Object.entries(record.config)) {
    const mappedMode =
      !offeredConfig.some((option) => option.id === id) &&
      singleOfferedMode &&
      (id === syntheticModeId || id === knownModeId) &&
      isConfigValue(singleOfferedMode, rawValue)
    const targetId = mappedMode ? singleOfferedMode.id : id
    if (!useRecordFallback) {
      if (targetId in values) continue
      const offered = offeredConfig.find((option) => option.id === targetId)
      if (hasOwnModel && offered?.category === 'model') continue
      if (effectiveOwn.some((option) => option.id === targetId)) continue
    }
    values[targetId] = rawValue
  }
  if (targetMode !== undefined) {
    const modeOption = offeredConfig.find(
      (option) =>
        option.category === 'mode' && option.type === 'select' && isConfigValue(option, targetMode),
    )
    if (modeOption) values[modeOption.id] = targetMode
  }
}

/**
 * The notices for kept choices the opened agent did not take, with its reason in `refused`; they
 * count as settled from here on. `asked`: the values it was given, by option.
 */
export function refusedChoices(
  record: SessionRecord,
  asked: Readonly<Record<string, string | boolean>>,
  config: readonly ConfigOption[],
  refused: ReadonlyMap<string, string>,
): Omit<Extract<ThreadEntry, { kind: 'notice' }>, 'id'>[] {
  const kept = record.keptChoices ?? []
  delete record.keptChoices
  return kept.flatMap((id) => {
    const wanted = asked[id]
    const option = config.find((item) => item.id === id)
    if (wanted === undefined || !option || option.value === wanted) return []
    // A level the model lacks goes to the nearest one, which is no failure.
    if (option.category !== 'model' && !refused.has(id)) return []
    const nameOf = (value: string | boolean): string =>
      (option.type === 'select' && option.choices?.find((c) => c.value === value)?.name) ||
      String(value)
    return [
      {
        kind: 'notice' as const,
        severity: 'error' as const,
        title: t('notice.choiceRefused.title', { option: option.name, value: nameOf(wanted) }),
        description: t('notice.choiceRefused.description', {
          reason: refused.get(id) ?? t('notice.choiceRefused.notOffered'),
          current: nameOf(option.value),
        }),
      },
    ]
  })
}
