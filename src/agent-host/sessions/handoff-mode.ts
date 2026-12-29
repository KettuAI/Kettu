// Permission mode preservation and fail-closed clamping across session handoffs and takeovers.

import { modelHasNoLevels } from '@shared/effort'
import { harnessOf, isFullAccessMode } from '@shared/agents'
import { isSpeedOption, modelHasNoSpeeds } from '@shared/speed-option'
import {
  botModeAllowedByCeiling,
  CODEX_COLLABORATION_OPTION_ID,
  FULL_ACCESS_RANK,
  modeOptionIdFor,
  type ModeRank,
} from '@shared/permission-modes'
import { piPermissionModesEnabled, type HostSettings } from '@shared/settings'
import type { AgentId, ConfigOption, SessionProviderView } from '@shared/thread'
import { isValueOf, resolveStartOption, type AgentOptionsStore } from '../agent-options'
import { agentError } from '../agent-manager/errors'
import type { AgentConnection } from '../connection'
import { mergeConfig, SYNTHETIC_MODE_ID } from '../session-updates'
import {
  inheritedMode,
  isRanked,
  isSafeUnrankedMode,
  modeLabel,
  modeRank,
  normalizeModeAlias,
  safeUnrankedModeFrom,
  startedMode,
  unrankedModeAllowed,
} from '../started-mode'
import type { Live } from './live'

export interface HandoffModeDeps {
  options: AgentOptionsStore | undefined
  settings: () => HostSettings
  botChatCeiling?: (botId: string, sessionId: string) => 'read' | 'write' | 'commands' | 'full'
  isRankedTarget: (harness: ReturnType<typeof harnessOf>) => boolean
  allowsAgentFullAccess: (agentId: AgentId) => boolean
  modeOptionIdsOf: (agentId: AgentId, config?: readonly ConfigOption[]) => Set<string>
  knownOptionsOf: (agentId: AgentId) => ConfigOption[]
  onWarn: (message: string) => void
}

/**
 * Extracts compatible `mode` and `thought_level` values from the previous session when switching
 * between accounts of the same harness, used only as lowest-precedence fallbacks when the incoming
 * account has no remembered value, startMode, or explicit choice for that slot.
 */
export function sameHarnessTakeoverFallback(
  deps: Pick<
    HandoffModeDeps,
    'settings' | 'botChatCeiling' | 'allowsAgentFullAccess' | 'modeOptionIdsOf' | 'knownOptionsOf'
  >,
  live: Live,
  from: AgentId,
  agentId: AgentId,
  prevConfig: readonly ConfigOption[],
  prevRecordConfig: Readonly<Record<string, string | boolean>> | undefined,
): Record<string, string | boolean> {
  if (from === agentId || harnessOf(from) !== harnessOf(agentId)) return {}
  const fallback: Record<string, string | boolean> = {}

  const prevThoughtOpt = prevConfig.find(
    (option) => option.category === 'thought_level' && typeof option.value === 'string',
  )
  if (prevThoughtOpt && typeof prevThoughtOpt.value === 'string') {
    fallback[prevThoughtOpt.id] = prevThoughtOpt.value
  } else if (prevRecordConfig) {
    const thoughtIds = new Set<string>(['thought_level', 'effort', 'reasoning_effort'])
    for (const option of deps.knownOptionsOf(from)) {
      if (option.category === 'thought_level') thoughtIds.add(option.id)
    }
    for (const id of thoughtIds) {
      const raw = prevRecordConfig[id]
      if (typeof raw === 'string') {
        fallback[id] = raw
        break
      }
    }
  }

  const piModeAllowed =
    harnessOf(agentId) !== 'pi' ||
    live.record.origin === 'routine' ||
    live.record.origin === 'task' ||
    live.record.origin === 'bot_work' ||
    piPermissionModesEnabled(deps.settings())
  if (live.routineScope === null && live.routineMode === null && piModeAllowed) {
    const prevModeOpt = prevConfig.find(
      (option) => option.category === 'mode' && typeof option.value === 'string',
    )
    let prevModeId: string | undefined = prevModeOpt?.id
    let prevModeVal: string | undefined =
      typeof prevModeOpt?.value === 'string' ? prevModeOpt.value : undefined
    if (prevModeVal === undefined && prevRecordConfig) {
      for (const id of deps.modeOptionIdsOf(from)) {
        const raw = prevRecordConfig[id]
        if (typeof raw === 'string') {
          prevModeId = id
          prevModeVal = raw
          break
        }
      }
    }
    if (prevModeVal !== undefined) {
      const allowFull =
        !isFullAccessMode(prevModeVal, agentId) || deps.allowsAgentFullAccess(agentId)
      const allowChannel =
        live.record.origin !== 'bot_main' ||
        live.record.bot?.sourceKind !== 'channel' ||
        botModeAllowedByCeiling(
          agentId,
          prevModeVal,
          deps.botChatCeiling?.(live.record.bot.botId, live.id) ?? 'read',
        )
      if (allowFull && allowChannel) {
        fallback[prevModeId ?? modeOptionIdFor(agentId) ?? 'mode'] = prevModeVal
      }
    }
  }

  return fallback
}

/**
 * Extracts the current session's permission mode (and Codex collaboration plan mode) when handing
 * off the same agent across providers so the displayed mode is never silently dropped.
 */
export function sameAgentProviderHandoffModeValues(
  deps: Pick<HandoffModeDeps, 'settings' | 'botChatCeiling' | 'modeOptionIdsOf'>,
  live: Live,
  agentId: AgentId,
  prevConfig: readonly ConfigOption[],
  prevRecordConfig: Readonly<Record<string, string | boolean>> | undefined,
): Record<string, string | boolean> {
  const preserved: Record<string, string | boolean> = {}
  const harness = harnessOf(agentId)
  const piModeAllowed =
    harness !== 'pi' ||
    live.record.origin === 'routine' ||
    live.record.origin === 'task' ||
    live.record.origin === 'bot_work' ||
    piPermissionModesEnabled(deps.settings())
  if (live.routineScope === null && live.routineMode === null && piModeAllowed) {
    const prevModeOpt = prevConfig.find(
      (option) => option.category === 'mode' && typeof option.value === 'string',
    )
    let prevModeId: string | undefined = prevModeOpt?.id
    let prevModeVal: string | undefined =
      prevModeOpt && typeof prevModeOpt.value === 'string'
        ? prevModeOpt.pending && typeof prevModeOpt.pending.value === 'string'
          ? prevModeOpt.pending.value
          : prevModeOpt.value
        : undefined
    if (prevModeVal === undefined && prevRecordConfig) {
      for (const id of deps.modeOptionIdsOf(agentId)) {
        const raw = prevRecordConfig[id]
        if (typeof raw === 'string') {
          prevModeId = id
          prevModeVal = raw
          break
        }
      }
    }
    if (prevModeVal !== undefined) {
      const allowChannel =
        live.record.origin !== 'bot_main' ||
        live.record.bot?.sourceKind !== 'channel' ||
        botModeAllowedByCeiling(
          agentId,
          prevModeVal,
          deps.botChatCeiling?.(live.record.bot.botId, live.id) ?? 'read',
        )
      if (allowChannel) {
        preserved[prevModeId ?? modeOptionIdFor(agentId) ?? 'mode'] = prevModeVal
      }
    }
  }
  if (harness === 'codex') {
    const prevCollabOpt = prevConfig.find(
      (option) => option.id === CODEX_COLLABORATION_OPTION_ID && typeof option.value === 'string',
    )
    const prevCollabVal =
      prevCollabOpt && typeof prevCollabOpt.value === 'string'
        ? prevCollabOpt.pending && typeof prevCollabOpt.pending.value === 'string'
          ? prevCollabOpt.pending.value
          : prevCollabOpt.value
        : typeof prevRecordConfig?.[CODEX_COLLABORATION_OPTION_ID] === 'string'
          ? (prevRecordConfig[CODEX_COLLABORATION_OPTION_ID] as string)
          : undefined
    if (prevCollabVal !== undefined) {
      preserved[CODEX_COLLABORATION_OPTION_ID] = prevCollabVal
    }
  }
  return preserved
}

/**
 * Merges carried-over session options with caller-provided handoff `values` on the host side and
 * returns the keys that represent unchanged carryover (so attaching the new native session will
 * keep the session's displayed mode without overwriting the agent's remembered default).
 */
export function resolveSameAgentHandoffValues(params: {
  deps: Pick<HandoffModeDeps, 'settings' | 'botChatCeiling' | 'modeOptionIdsOf'>
  live: Live
  from: AgentId
  agentId: AgentId
  provider: SessionProviderView | null | undefined
  prevConfig: readonly ConfigOption[]
  prevRecordConfig: Readonly<Record<string, string | boolean>> | undefined
  values: Readonly<Record<string, string | boolean>>
}): {
  effectiveValues: Record<string, string | boolean>
  skipRemember: string[]
} {
  const { deps, live, from, agentId, provider, prevConfig, prevRecordConfig, values } = params
  if (from !== agentId) {
    return { effectiveValues: { ...values }, skipRemember: [] }
  }
  const harness = harnessOf(agentId)
  const modeIds = deps.modeOptionIdsOf(from, prevConfig)
  const isModeKey = (key: string): boolean =>
    key === 'mode' || key === SYNTHETIC_MODE_ID || modeIds.has(key)
  const sameMode = (a: string, b: string): boolean =>
    a === b ||
    (isRanked(harness) && normalizeModeAlias(harness, a) === normalizeModeAlias(harness, b))

  const carriedModeValues = sameAgentProviderHandoffModeValues(
    deps,
    live,
    from,
    prevConfig,
    prevRecordConfig,
  )
  const prevConfigValues: Record<string, string | boolean> =
    provider === undefined
      ? prevConfig.length > 0
        ? Object.fromEntries(prevConfig.map((option) => [option.id, option.value]))
        : { ...(prevRecordConfig ?? {}) }
      : carriedModeValues

  const prevModeEntry = Object.entries(carriedModeValues).find(
    ([key, val]) => isModeKey(key) && typeof val === 'string',
  )
  const prevModeVal = typeof prevModeEntry?.[1] === 'string' ? prevModeEntry[1] : undefined
  const explicitModeEntries = Object.entries(values).filter(
    ([key, val]) => isModeKey(key) && typeof val === 'string',
  )
  const explicitModeVal =
    explicitModeEntries.length > 0
      ? (explicitModeEntries[explicitModeEntries.length - 1]![1] as string)
      : undefined

  const effectiveValues: Record<string, string | boolean> = { ...prevConfigValues }
  if (explicitModeEntries.length > 0) {
    for (const key of Object.keys(effectiveValues)) {
      if (isModeKey(key)) delete effectiveValues[key]
    }
  }
  Object.assign(effectiveValues, values)

  const skipSet = new Set<string>()
  if (
    prevModeVal !== undefined &&
    (explicitModeVal === undefined || sameMode(explicitModeVal, prevModeVal))
  ) {
    skipSet.add('mode')
    for (const key of Object.keys(effectiveValues)) {
      if (isModeKey(key)) skipSet.add(key)
    }
  }
  if (harness === 'codex') {
    const prevCollabVal =
      typeof carriedModeValues[CODEX_COLLABORATION_OPTION_ID] === 'string'
        ? (carriedModeValues[CODEX_COLLABORATION_OPTION_ID] as string)
        : undefined
    const explicitCollabVal =
      typeof values[CODEX_COLLABORATION_OPTION_ID] === 'string'
        ? (values[CODEX_COLLABORATION_OPTION_ID] as string)
        : undefined
    if (
      prevCollabVal !== undefined &&
      (explicitCollabVal === undefined || explicitCollabVal === prevCollabVal)
    ) {
      skipSet.add(CODEX_COLLABORATION_OPTION_ID)
    }
  }

  return { effectiveValues, skipRemember: [...skipSet] }
}

/**
 * Picks the widest offered mode in `modeOption` that is no wider than `wantedMode` (and within
 * `maxRank` / full-access capability). Fails closed to rank 1 / safe asking modes on unknown ids.
 */
export function clampModeNoWider(
  deps: Pick<HandoffModeDeps, 'isRankedTarget' | 'allowsAgentFullAccess'>,
  agentId: AgentId,
  wantedMode: string,
  modeOption: ConfigOption,
  options?: { maxRank?: ModeRank; exclude?: ReadonlySet<string> },
): string | null {
  const choices = modeOption.choices?.map((choice) => choice.value) ?? []
  const allowedChoices = options?.exclude
    ? choices.filter((value) => !options.exclude!.has(value))
    : choices
  if (allowedChoices.length === 0) return null
  const harness = harnessOf(agentId)
  if (deps.isRankedTarget(harness) && isRanked(harness)) {
    const wantedRank: ModeRank =
      wantedMode === 'plan' ? 1 : (modeRank(harness, normalizeModeAlias(harness, wantedMode)) ?? 1)
    const limit = Math.min(options?.maxRank ?? FULL_ACCESS_RANK, wantedRank) as ModeRank
    const allowFull = deps.allowsAgentFullAccess(agentId) && limit >= FULL_ACCESS_RANK
    let best: { value: string; rank: ModeRank } | null = null
    for (const candidate of allowedChoices) {
      if (candidate === 'plan') continue
      const rank = modeRank(harness, candidate)
      if (rank === null || rank > limit) continue
      if (!allowFull && rank === FULL_ACCESS_RANK) continue
      if (best === null || rank >= best.rank) best = { value: candidate, rank }
    }
    if (best === null && allowedChoices.includes('plan')) return 'plan'
    return best?.value ?? null
  }
  return safeUnrankedModeFrom(allowedChoices)
}

/** Whether `actualMode` grants wider permissions than `wantedMode` on `agentId` (fail-closed). */
export function modeIsWiderThan(
  deps: Pick<HandoffModeDeps, 'isRankedTarget'>,
  agentId: AgentId,
  actualMode: string,
  wantedMode: string,
): boolean {
  if (actualMode === wantedMode) return false
  const harness = harnessOf(agentId)
  if (deps.isRankedTarget(harness) && isRanked(harness)) {
    const wantedRank: ModeRank =
      wantedMode === 'plan' ? 1 : (modeRank(harness, normalizeModeAlias(harness, wantedMode)) ?? 1)
    const actualRank = actualMode === 'plan' ? 1 : modeRank(harness, actualMode)
    return actualRank === null || actualRank > wantedRank
  }
  return !isSafeUnrankedMode(actualMode)
}

/** Builds a `ConfigOption` snapshot for an unsatisfied wanted mode so `lostValues` names it cleanly. */
function wantedModeOptionForNotice(
  optionsStore: AgentOptionsStore | undefined,
  agentId: AgentId,
  targetOption: ConfigOption | undefined,
  wantedMode: string,
  own: readonly ConfigOption[],
): ConfigOption {
  const known = optionsStore?.get(agentId)?.config ?? []
  const existingChoice =
    targetOption?.choices?.find((choice) => choice.value === wantedMode) ??
    own
      .find((option) => option.category === 'mode')
      ?.choices?.find((choice) => choice.value === wantedMode) ??
    known
      .find((option) => option.category === 'mode')
      ?.choices?.find((choice) => choice.value === wantedMode)
  const harness = harnessOf(agentId)
  const fallbackName =
    existingChoice?.name ??
    (wantedMode === 'plan'
      ? 'Plan'
      : isRanked(harness)
        ? modeLabel(harness, wantedMode).name
        : wantedMode)
  if (targetOption) {
    const choices = targetOption.choices ?? []
    const hasChoice = choices.some((choice) => choice.value === wantedMode)
    return {
      ...targetOption,
      value: wantedMode,
      choices: hasChoice ? choices : [...choices, { value: wantedMode, name: fallbackName }],
    }
  }
  return {
    id: modeOptionIdFor(agentId) ?? 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    value: wantedMode,
    choices: [{ value: wantedMode, name: fallbackName }],
  }
}

export interface TakeoverModeGuardState {
  wantedMode: string | undefined
  wantedCodexPlan: boolean
  unsatisfied: ConfigOption[]
}

/**
 * Clamps any unsupported permission mode (or Codex collaboration plan) in `values` fail-closed to
 * a no-wider offered mode before `applyStartOptions` runs, recording the unsatisfied mode for notice.
 */
export function prepareTakeoverModeGuard(params: {
  deps: Pick<
    HandoffModeDeps,
    'options' | 'isRankedTarget' | 'allowsAgentFullAccess' | 'modeOptionIdsOf'
  >
  agentId: AgentId
  config: readonly ConfigOption[]
  own: readonly ConfigOption[]
  values: Record<string, string | boolean>
  skipRemember: Set<string>
  maxRank: ModeRank | undefined
}): TakeoverModeGuardState {
  const { deps, agentId, config, own, values, skipRemember, maxRank } = params
  const harness = harnessOf(agentId)
  const modeIds = deps.modeOptionIdsOf(agentId, config)
  if (maxRank !== undefined) {
    const ranked = deps.isRankedTarget(harness) && isRanked(harness)
    const allowFull = maxRank >= FULL_ACCESS_RANK && deps.allowsAgentFullAccess(agentId)
    for (const option of config) {
      if (option.category !== 'mode' || option.type !== 'select') continue
      let raw: string | undefined
      for (const [k, v] of Object.entries(values)) {
        if (
          typeof v === 'string' &&
          (k === option.id || k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k))
        ) {
          raw = v
        }
      }
      const current = raw ?? String(option.value)
      let clamped: string | null = null
      if (ranked) {
        const candidate = startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
        if (isValueOf(option, candidate)) clamped = candidate
      } else if (maxRank < FULL_ACCESS_RANK && !unrankedModeAllowed(current, maxRank, agentId)) {
        for (const k of Object.keys(values)) {
          if (k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k)) delete values[k]
        }
        const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
        if (safe !== null && isValueOf(option, safe)) clamped = safe
      }
      if (clamped !== null) {
        for (const k of Object.keys(values)) {
          if (k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k)) delete values[k]
        }
        values[option.id] = clamped
        skipRemember.add(option.id)
      }
    }
  }
  const modeOpt = config.find((o) => o.category === 'mode' && o.type === 'select')
  const unsatisfied: ConfigOption[] = []
  let wantedMode: string | undefined
  for (const [k, v] of Object.entries(values)) {
    if (
      typeof v === 'string' &&
      (k === modeOpt?.id || k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k))
    ) {
      wantedMode = v
    }
  }
  if (wantedMode !== undefined) {
    const fullBlocked =
      isFullAccessMode(wantedMode, agentId) && !deps.allowsAgentFullAccess(agentId)
    const supported = modeOpt !== undefined && isValueOf(modeOpt, wantedMode) && !fullBlocked
    if (!supported) {
      unsatisfied.push(wantedModeOptionForNotice(deps.options, agentId, modeOpt, wantedMode, own))
      for (const k of Object.keys(values)) {
        if (k === modeOpt?.id || k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k)) {
          delete values[k]
        }
      }
      if (modeOpt) {
        const clamped = clampModeNoWider(deps, agentId, wantedMode, modeOpt, { maxRank })
        if (clamped !== null) {
          values[modeOpt.id] = clamped
          skipRemember.add(modeOpt.id)
        }
      }
    }
  }
  let wantedCodexPlan = false
  if (harness === 'codex' && values[CODEX_COLLABORATION_OPTION_ID] === 'plan') {
    wantedCodexPlan = true
    const collabOpt = config.find(
      (o) => o.id === CODEX_COLLABORATION_OPTION_ID && o.type === 'select',
    )
    if (!collabOpt || !isValueOf(collabOpt, 'plan')) {
      unsatisfied.push({
        ...(collabOpt ?? {
          id: CODEX_COLLABORATION_OPTION_ID,
          name: 'Collaboration',
          category: 'other' as const,
          type: 'select' as const,
          choices: [{ value: 'plan', name: 'Plan' }],
        }),
        value: 'plan',
      })
      delete values[CODEX_COLLABORATION_OPTION_ID]
      if (modeOpt) {
        const clamped = clampModeNoWider(deps, agentId, 'read-only', modeOpt, { maxRank })
        if (clamped !== null) {
          for (const k of Object.keys(values)) {
            if (k === modeOpt.id || k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k)) {
              delete values[k]
            }
          }
          values[modeOpt.id] = clamped
          skipRemember.add(modeOpt.id)
        }
      }
    }
  }
  return { wantedMode, wantedCodexPlan, unsatisfied }
}

/**
 * Verifies that `applyStartOptions` did not leave the target connection on a wider mode after
 * refusing a wanted permission mode (or Codex collaboration plan); narrows the live connection
 * fail-closed when needed.
 */
export async function enforceTakeoverModeAfterApply(params: {
  deps: Pick<HandoffModeDeps, 'options' | 'isRankedTarget' | 'allowsAgentFullAccess' | 'onWarn'>
  live: Live
  connection: AgentConnection
  config: ConfigOption[]
  own: readonly ConfigOption[]
  guard: TakeoverModeGuardState
  maxRank: ModeRank | undefined
  gone: () => boolean
}): Promise<ConfigOption[]> {
  const { deps, live, connection, own, guard, maxRank, gone } = params
  let config = params.config
  if (gone() || connection.isClosed) return config
  const { agentId, acpSessionId } = live.record

  const applyFallbackMode = async (modeOpt: ConfigOption, fallbackValue: string): Promise<void> => {
    try {
      if (modeOpt.id === SYNTHETIC_MODE_ID) {
        await connection.setMode(acpSessionId, fallbackValue)
        config = config.map((o): ConfigOption =>
          o.id === modeOpt.id ? { ...o, value: fallbackValue } : o,
        )
      } else {
        const updated = await connection.setConfigOption(acpSessionId, modeOpt.id, fallbackValue)
        config = mergeConfig(config, updated)
      }
    } catch (error) {
      deps.onWarn(
        `${agentId} session ${live.id} refused fallback mode ${fallbackValue}: ${agentError(error).message}`,
      )
    }
  }

  if (guard.wantedMode !== undefined) {
    const currentModeOpt = config.find((o) => o.category === 'mode' && o.type === 'select')
    if (!currentModeOpt || currentModeOpt.value !== guard.wantedMode) {
      if (!guard.unsatisfied.some((o) => o.category === 'mode')) {
        guard.unsatisfied.push(
          wantedModeOptionForNotice(deps.options, agentId, currentModeOpt, guard.wantedMode, own),
        )
      }
      if (
        currentModeOpt &&
        typeof currentModeOpt.value === 'string' &&
        modeIsWiderThan(deps, agentId, currentModeOpt.value, guard.wantedMode)
      ) {
        const clamped = clampModeNoWider(deps, agentId, guard.wantedMode, currentModeOpt, {
          maxRank,
          exclude: new Set([guard.wantedMode]),
        })
        if (clamped !== null && clamped !== currentModeOpt.value) {
          await applyFallbackMode(currentModeOpt, clamped)
        }
      }
    }
  }

  if (guard.wantedCodexPlan && !gone() && !connection.isClosed) {
    const currentCollab = config.find((o) => o.id === CODEX_COLLABORATION_OPTION_ID)
    if (currentCollab?.value !== 'plan') {
      if (!guard.unsatisfied.some((o) => o.id === CODEX_COLLABORATION_OPTION_ID)) {
        guard.unsatisfied.push({
          ...(currentCollab ?? {
            id: CODEX_COLLABORATION_OPTION_ID,
            name: 'Collaboration',
            category: 'other' as const,
            type: 'select' as const,
            choices: [{ value: 'plan', name: 'Plan' }],
          }),
          value: 'plan',
        })
      }
      const currentModeOpt = config.find((o) => o.category === 'mode' && o.type === 'select')
      if (
        currentModeOpt &&
        typeof currentModeOpt.value === 'string' &&
        modeIsWiderThan(deps, agentId, currentModeOpt.value, 'read-only')
      ) {
        const clamped = clampModeNoWider(deps, agentId, 'read-only', currentModeOpt, { maxRank })
        if (clamped !== null && clamped !== currentModeOpt.value) {
          await applyFallbackMode(currentModeOpt, clamped)
        }
      }
    }
  }

  return config
}

/**
 * Clamps initial `startValues` for a `sessions.create` pre-send switch so remembered, start-mode,
 * or default target values never widen beyond `maxRank` before `session/new` runs.
 */
export function clampCreateStartValues(params: {
  deps: Pick<HandoffModeDeps, 'isRankedTarget' | 'allowsAgentFullAccess' | 'modeOptionIdsOf'>
  agentId: AgentId
  knownOptions: readonly ConfigOption[]
  startValues: Record<string, string | boolean>
  skipRemember: Set<string>
  maxRank: ModeRank
}): void {
  const { deps, agentId, knownOptions, startValues, skipRemember, maxRank } = params
  const harness = harnessOf(agentId)
  const ranked = deps.isRankedTarget(harness) && isRanked(harness)
  const allowFull = maxRank >= FULL_ACCESS_RANK && deps.allowsAgentFullAccess(agentId)
  const modeIds = deps.modeOptionIdsOf(agentId, knownOptions)
  const isModeKey = (k: string): boolean =>
    k === 'mode' || k === SYNTHETIC_MODE_ID || modeIds.has(k)
  const modeOpt = knownOptions.find((o) => o.category === 'mode' && o.type === 'select')

  let raw: string | undefined
  for (const [k, v] of Object.entries(startValues)) {
    if (typeof v === 'string' && isModeKey(k)) raw = v
  }
  const current = raw ?? (typeof modeOpt?.value === 'string' ? modeOpt.value : undefined)

  if (ranked) {
    const optionId = modeOpt?.id ?? modeOptionIdFor(agentId) ?? 'mode'
    const clamped =
      current !== undefined
        ? startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
        : maxRank === 1
          ? inheritedMode(harness, 1, { allowFullAccess: false })
          : undefined
    if (clamped !== undefined && (clamped !== raw || raw === undefined)) {
      for (const k of Object.keys(startValues)) {
        if (isModeKey(k)) delete startValues[k]
      }
      startValues[optionId] = clamped
      skipRemember.add(optionId)
    }
    return
  }

  if (maxRank < FULL_ACCESS_RANK) {
    for (const [k, v] of Object.entries(startValues)) {
      if (isModeKey(k) && typeof v === 'string' && !unrankedModeAllowed(v, maxRank, agentId)) {
        delete startValues[k]
      }
    }
    if (modeOpt) {
      const stillHasMode = Object.keys(startValues).some(isModeKey)
      if (!stillHasMode) {
        const safe = safeUnrankedModeFrom(modeOpt.choices?.map((choice) => choice.value) ?? [])
        if (safe !== null && isValueOf(modeOpt, safe)) {
          startValues[modeOpt.id] = safe
          skipRemember.add(modeOpt.id)
        }
      }
    }
  }
}

/**
 * Resolves the effective permission mode a takeover requests on attach, clamped fail-closed to
 * `maxRank` when present.
 */
export function resolveTakeoverTargetMode(params: {
  deps: Pick<HandoffModeDeps, 'isRankedTarget' | 'allowsAgentFullAccess' | 'modeOptionIdsOf'>
  agentId: AgentId
  knownConfig: readonly ConfigOption[]
  merged: Readonly<Record<string, string | boolean>>
  maxRank: ModeRank | undefined
}): string | undefined {
  const { deps, agentId, knownConfig, merged, maxRank } = params
  const modeIds = deps.modeOptionIdsOf(agentId, knownConfig)
  let mode: string | undefined
  for (const [key, value] of Object.entries(merged)) {
    if (typeof value !== 'string') continue
    if (key === 'mode' || key === SYNTHETIC_MODE_ID || modeIds.has(key)) {
      mode = value
    }
  }
  if (maxRank === undefined) return mode
  const harness = harnessOf(agentId)
  const ranked = deps.isRankedTarget(harness) && isRanked(harness)
  const allowFull = maxRank >= FULL_ACCESS_RANK && deps.allowsAgentFullAccess(agentId)
  const modeOpt = knownConfig.find(
    (option) => option.category === 'mode' && option.type === 'select',
  )
  const current = mode ?? (typeof modeOpt?.value === 'string' ? modeOpt.value : undefined)
  if (current === undefined) {
    return ranked && maxRank === 1
      ? inheritedMode(harness, 1, { allowFullAccess: false })
      : undefined
  }
  if (ranked) {
    return startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
  }
  if (maxRank < FULL_ACCESS_RANK && !unrankedModeAllowed(current, maxRank, agentId)) {
    return safeUnrankedModeFrom(modeOpt?.choices?.map((choice) => choice.value) ?? []) ?? undefined
  }
  return current
}

/**
 * Applies merged takeover values onto `config`, clamping any mode value fail-closed to `maxRank`.
 */
export function resolveTakeoverConfigValues(params: {
  deps: Pick<HandoffModeDeps, 'isRankedTarget' | 'allowsAgentFullAccess'>
  agentId: AgentId
  config: readonly ConfigOption[]
  merged: Readonly<Record<string, string | boolean>>
  maxRank: ModeRank | undefined
}): ConfigOption[] {
  const { deps, agentId, config, merged, maxRank } = params
  const byId = new Map<string, string | boolean>()
  for (const [id, raw] of Object.entries(merged)) {
    const resolved = resolveStartOption(config, id, raw)
    if (resolved && isValueOf(resolved.option, resolved.value)) {
      byId.set(resolved.option.id, resolved.value)
    }
  }
  const harness = harnessOf(agentId)
  const ranked = deps.isRankedTarget(harness) && isRanked(harness)
  const allowFull =
    maxRank !== undefined && maxRank >= FULL_ACCESS_RANK && deps.allowsAgentFullAccess(agentId)
  return config.map((option): ConfigOption => {
    let value: string | boolean | undefined = byId.get(option.id)
    if (maxRank !== undefined && option.category === 'mode' && option.type === 'select') {
      const current = typeof value === 'string' ? value : String(option.value)
      if (ranked) {
        const clamped = startedMode(harness, current, maxRank, { allowFullAccess: allowFull })
        if (isValueOf(option, clamped)) value = clamped
      } else if (maxRank < FULL_ACCESS_RANK && !unrankedModeAllowed(current, maxRank, agentId)) {
        const safe = safeUnrankedModeFrom(option.choices?.map((choice) => choice.value) ?? [])
        if (safe !== null && isValueOf(option, safe)) value = safe
      }
    }
    return value !== undefined && isValueOf(option, value) ? { ...option, value } : option
  })
}

/**
 * Prepares a fail-closed mode guard on `live.startValues` for a `sessions.create` pre-send switch
 * once `session/new` returns its real config options.
 */
export function prepareCreateMaxRankGuard(params: {
  deps: Pick<
    HandoffModeDeps,
    'options' | 'isRankedTarget' | 'allowsAgentFullAccess' | 'modeOptionIdsOf'
  >
  live: Live
  agentId: AgentId
  config: readonly ConfigOption[]
  own: readonly ConfigOption[]
}): TakeoverModeGuardState | undefined {
  const maxRank = params.live.createMaxRank
  if (maxRank == null) return undefined
  const skip = params.live.skipRememberKeys ?? new Set<string>()
  const guard = prepareTakeoverModeGuard({
    deps: params.deps,
    agentId: params.agentId,
    config: params.config,
    own: params.own,
    values: params.live.startValues,
    skipRemember: skip,
    maxRank,
  })
  if (skip.size > 0) params.live.skipRememberKeys = skip
  return guard
}

/** Clamps `live.startValues` in place before `session/new` when `live.createMaxRank` is set. */
export function clampLiveCreateMaxRank(
  deps: Pick<HandoffModeDeps, 'isRankedTarget' | 'allowsAgentFullAccess' | 'modeOptionIdsOf'>,
  live: Live,
  knownOptions: readonly ConfigOption[],
): void {
  if (live.createMaxRank == null) return
  const skip = live.skipRememberKeys ?? new Set<string>()
  clampCreateStartValues({
    deps,
    agentId: live.record.agentId,
    knownOptions,
    startValues: live.startValues,
    skipRemember: skip,
    maxRank: live.createMaxRank,
  })
  if (skip.size > 0) live.skipRememberKeys = skip
}

/** Enforces `live.createMaxRank` after `applyStartOptions` on `session/new`, returning updated config. */
export async function enforceLiveCreateMaxRank(
  deps: Pick<HandoffModeDeps, 'options' | 'isRankedTarget' | 'allowsAgentFullAccess' | 'onWarn'>,
  live: Live,
  connection: AgentConnection,
  config: ConfigOption[],
  own: readonly ConfigOption[],
  guard: TakeoverModeGuardState | undefined,
  gone: () => boolean,
): Promise<ConfigOption[]> {
  if (!guard || live.createMaxRank == null || gone()) return config
  return enforceTakeoverModeAfterApply({
    deps,
    live,
    connection,
    config,
    own,
    guard,
    maxRank: live.createMaxRank,
    gone,
  })
}

/** Computes whether attaching or resuming `live` may launch with `fullAccess: true`. */
export function resolveAttachFullAccess(params: {
  live: Live
  resumeMode: string | undefined
  takeover: boolean
  maxRank: ModeRank | undefined
  hasOutside: boolean
  settings: HostSettings
  allowsAgentFullAccess: (agentId: AgentId) => boolean
  sideAllowsFullAccess: boolean
}): boolean {
  const {
    live,
    resumeMode,
    takeover,
    maxRank,
    hasOutside,
    settings,
    allowsAgentFullAccess,
    sideAllowsFullAccess,
  } = params
  const { record } = live
  const piModeAllowed =
    harnessOf(record.agentId) !== 'pi' ||
    record.origin === 'routine' ||
    record.origin === 'task' ||
    record.origin === 'bot_work' ||
    piPermissionModesEnabled(settings)
  return (
    !hasOutside &&
    !live.startedMode &&
    live.routineMode === null &&
    live.routineScope === null &&
    sideAllowsFullAccess &&
    !(takeover && maxRank !== undefined && maxRank < FULL_ACCESS_RANK) &&
    piModeAllowed &&
    allowsAgentFullAccess(record.agentId) &&
    typeof resumeMode === 'string' &&
    isFullAccessMode(resumeMode, record.agentId)
  )
}

/**
 * Reconciles per-model cached `levels`/`speeds` for a takeover preview config before applying
 * takeover values.
 */
export function reconcileTakeoverPreviewConfig(
  options: AgentOptionsStore | undefined,
  agentId: AgentId,
  baseConfig: readonly ConfigOption[],
  merged: Readonly<Record<string, string | boolean>>,
): ConfigOption[] {
  const modelOpt = baseConfig.find(
    (option) => option.category === 'model' && option.type === 'select',
  )
  let targetModel: string | null =
    modelOpt && typeof modelOpt.value === 'string' ? modelOpt.value : null
  if (modelOpt) {
    for (const [id, raw] of Object.entries(merged)) {
      const resolved = resolveStartOption([modelOpt], id, raw)
      if (
        resolved &&
        typeof resolved.value === 'string' &&
        isValueOf(resolved.option, resolved.value)
      ) {
        targetModel = resolved.value
      }
    }
  }
  const entry = options?.get(agentId)
  let reconciled: ConfigOption[] = [...baseConfig]
  if (entry && targetModel !== null) {
    const noLevel = modelHasNoLevels(entry.noLevels, targetModel)
    const hasLevel = reconciled.some((option) => option.category === 'thought_level')
    const addedLevel = !hasLevel && !noLevel ? entry.levels[targetModel] : undefined
    const noSpeed = modelHasNoSpeeds(entry.noSpeeds, targetModel)
    const hasSpeed = reconciled.some(isSpeedOption)
    const addedSpeed = !hasSpeed && !noSpeed ? entry.speeds?.[targetModel] : undefined
    reconciled = reconciled.flatMap((option) => {
      if (option.category === 'thought_level') {
        if (noLevel) return []
        return [entry.levels[targetModel] ?? option]
      }
      if (isSpeedOption(option)) {
        if (noSpeed) return []
        return [entry.speeds?.[targetModel] ?? option]
      }
      return [option]
    })
    if (addedLevel) {
      const modelIndex = reconciled.findIndex((option) => option.category === 'model')
      const insertAt = modelIndex >= 0 ? modelIndex + 1 : reconciled.length
      reconciled.splice(insertAt, 0, addedLevel)
    }
    if (addedSpeed) {
      const levelIndex = reconciled.findIndex((option) => option.category === 'thought_level')
      const modelIndex = reconciled.findIndex((option) => option.category === 'model')
      const anchor = levelIndex >= 0 ? levelIndex : modelIndex
      const insertAt = anchor >= 0 ? anchor + 1 : reconciled.length
      reconciled.splice(insertAt, 0, addedSpeed)
    }
  }
  return reconciled
}
