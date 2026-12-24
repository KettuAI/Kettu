// What New session shows for each agent until its prepared session answers. ACP lists an agent's
// config options only in answer to `session/new` and the requests that open a session, so the host
// keeps the last list each agent gave, its own values in each folder, the reasoning levels each
// model offered, the values the user last chose, and the models the user pinned or last used.

import path from 'node:path'
import {
  MAX_PINNED_MODELS,
  mergePinnedModels,
  MAX_RECENT_MODELS,
  reorderPinnedModels,
  type AgentOptions,
} from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  isKettuManagedModelChoice,
  isKettuManagedModelValue,
  moveProviderRefs,
} from '@shared/agent-providers'
import { harnessOf, isStartMode } from '@shared/agents'
import { carriedLevel, modelHasNoLevels } from '@shared/effort'
import { modeOptionIdFor } from '@shared/permission-modes'
import { piPermissionModesEnabled, type HostSettings } from '@shared/settings'
import {
  findSpeedOption,
  isSpeedOption,
  isSpeedOptionId,
  speedValueForOption,
  translateSpeedValue,
} from '@shared/speed-option'
import {
  isAgentId,
  isConfigValue,
  type AgentId,
  type ConfigOption,
  type SlashCommand,
} from '@shared/thread'
import { hasEmptyAgyModelTable, isSuspiciousAgyModelShrink } from './acp/agy-model'
import { missingCursorModels } from './acp/cursor-models'
import { nameDevinModels } from './acp/devin-models'
import { afterProviderRun, hasAgentOptions } from './agent-manager/provider-run-options'
import { fallbackClaudeEffortOption, resolveClaudeModelChoiceValue } from './claude/config'
import { peerSpeedOptionId, resolveCrossSpeedOption } from './codex/config'
import { HostError, notFound } from './errors'
import { t } from './i18n'
import { SYNTHETIC_MODE_ID } from './session-updates'
import { JsonFile, type LogFn } from './storage'

export interface CachedAgentCommands {
  /** Last observed agent-native slash commands for this agent (fallback for new/scratch folders). */
  latest: SlashCommand[]
  /** Last observed agent-native slash commands by normalized folder key, newest last. */
  byFolder?: Record<string, SlashCommand[]>
}

export interface AgentOptionsFile {
  version: 1
  agents: Partial<Record<AgentId, AgentOptions>>
  /** Last observed external config fingerprint per agent (host-only, never broadcast). */
  configFingerprints?: Partial<Record<AgentId, string>>
  /** The program, by version and file, each agent's options were read from (host-only). */
  programs?: Partial<Record<AgentId, string>>
  /** Last observed agent-native slash commands per agent and folder (host-only, never broadcast). */
  commands?: Partial<Record<AgentId, CachedAgentCommands>>
}

/** The categories whose values carry over to the next session. */
export const REMEMBERED_CATEGORIES: ReadonlySet<ConfigOption['category']> = new Set([
  'mode',
  'model',
  'model_config',
  'thought_level',
])

// Categories tracked for per-folder external default changes and provisional resumed-session caches.
// Permission mode is excluded so launching with fullAccess does not look like an external folder change
// and provisional caches keep signaling that the agent's own mode list has not been read yet.
const FOLDER_DEFAULT_CATEGORIES: ReadonlySet<ConfigOption['category']> = new Set([
  'model',
  'model_config',
  'thought_level',
])

// Models whose levels are kept per agent; OpenCode lists dozens.
const MAX_LEVELS = 200
const MAX_NEW_MODELS = 100
// Folders whose own values are kept per agent, the latest first to stay.
const MAX_FOLDERS = 50
// Folders whose observed slash commands are kept per agent, newest last.
const MAX_COMMAND_FOLDERS = 8

/** Removes Kettu-injected `read_skill` tool skills so only agent-native commands are cached. */
export function stripKettuToolSkills(commands: readonly SlashCommand[]): SlashCommand[] {
  const out: SlashCommand[] = []
  for (const command of commands) {
    if (command.kind === 'skill' && command.source?.kind === 'kettu') continue
    out.push({
      name: command.name,
      description: command.description,
      ...(command.inputHint !== undefined ? { inputHint: command.inputHint } : {}),
      ...(command.kind !== undefined ? { kind: command.kind } : {}),
      ...(command.stackable ? { stackable: true } : {}),
      ...(command.source !== undefined ? { source: { ...command.source } } : {}),
    })
  }
  return out
}

/** Updates an agent's cached slash commands map in place; returns true when the entry changed. */
export function updateCachedCommandsEntry(
  cache: Map<AgentId, CachedAgentCommands>,
  agentId: AgentId,
  commands: readonly SlashCommand[],
  folderKey?: string,
  options?: { onlyIfMissing?: boolean },
): boolean {
  const native = stripKettuToolSkills(commands)
  if (native.length === 0) return false
  const existing = cache.get(agentId)
  if (options?.onlyIfMissing) {
    if (folderKey !== undefined && existing?.byFolder?.[folderKey]?.length) return false
    if (folderKey === undefined && existing && existing.latest.length > 0) return false
  }
  const beforeJson = existing ? JSON.stringify(existing) : null
  const nextByFolder: Record<string, SlashCommand[]> | undefined =
    folderKey !== undefined
      ? (() => {
          const map = { ...(existing?.byFolder ?? {}) }
          delete map[folderKey]
          map[folderKey] = native
          const keys = Object.keys(map)
          for (const key of keys.slice(0, Math.max(0, keys.length - MAX_COMMAND_FOLDERS))) {
            delete map[key]
          }
          return map
        })()
      : existing?.byFolder
  const next: CachedAgentCommands = {
    latest: options?.onlyIfMissing && existing?.latest.length ? existing.latest : native,
    ...(nextByFolder && Object.keys(nextByFolder).length > 0 ? { byFolder: nextByFolder } : {}),
  }
  if (beforeJson === JSON.stringify(next)) return false
  cache.set(agentId, next)
  return true
}

/** Reads cached agent-native slash commands for `(agentId, folderKey)`, falling back to `latest`. */
export function readCachedCommandsEntry(
  cache: ReadonlyMap<AgentId, CachedAgentCommands>,
  agentId: AgentId,
  folderKey?: string,
): SlashCommand[] | null {
  const entry = cache.get(agentId)
  if (!entry) return null
  const found =
    (folderKey !== undefined ? entry.byFolder?.[folderKey] : undefined) ?? entry.latest ?? null
  if (!found || found.length === 0) return null
  return stripKettuToolSkills(found)
}

/** The start mode the settings name for the agent, when it takes one. */
export function startModeIn(
  settings: Pick<HostSettings, 'startModes'> & Partial<Pick<HostSettings, 'agents'>>,
  agentId: AgentId,
): string | undefined {
  if (harnessOf(agentId) === 'pi' && !piPermissionModesEnabled(settings)) return undefined
  const mode = settings.startModes[agentId]
  return isStartMode(agentId, mode) ? mode : undefined
}

/** A remembered value dropped because the agent's own value changed outside Kettu since. */
export interface ReplacedValue {
  option: ConfigOption // as the session lists it, at the agent's own value
  wanted: string | boolean
  /** Original key in `remembered` when a peer option id (such as `service-tier` vs `fast-mode`) was dropped. */
  rememberedId?: string
}

/** The order in which start values are set: a level is checked against its model's levels. */
const START_ORDER: readonly ConfigOption['category'][] = [
  'model',
  'model_config',
  'thought_level',
  'mode',
  'other',
]

/** The ids of `wanted` in the order they should be set, by their option's category. */
export function startOrder(config: readonly ConfigOption[], wanted: readonly string[]): string[] {
  const rank = (id: string) => {
    const category =
      config.find((o) => o.id === id)?.category ??
      (id === 'model' || id === 'thought_level' ? id : undefined)
    const index = category ? START_ORDER.indexOf(category) : -1
    return index < 0 ? START_ORDER.length : index
  }
  return [...wanted].sort((a, b) => rank(a) - rank(b))
}

/** Whether `value` is one the option takes. */
export const isValueOf = isConfigValue

/**
 * Resolves a requested model string against a select model option's choices:
 * - exact (or case-insensitive) `choice.value` match wins immediately;
 * - otherwise falls back to a unique `choice.modelId` match (disambiguating `shownAs` aliases
 *   such as Claude Code's `default` -> `opus`, while returning `null` when multiple distinct
 *   routes/providers expose the same bare `modelId`);
 * - finally resolves Claude model aliases <-> canonical model ids (e.g. `fable` <->
 *   `claude-fable-5-2`) when unambiguously matched.
 */
export function resolveModelChoiceValue(
  option: Pick<ConfigOption, 'type' | 'choices'>,
  wanted: string,
): string | null {
  if (option.type !== 'select' || !option.choices?.length) return null
  if (option.choices.some((choice) => choice.value === wanted)) return wanted
  const lower = wanted.toLowerCase()
  const byCase = option.choices.filter((choice) => choice.value.toLowerCase() === lower)
  if (byCase.length === 1) return byCase[0]!.value
  const byModelId = option.choices.filter((choice) => choice.modelId === wanted)
  if (byModelId.length === 1) return byModelId[0]!.value
  if (byModelId.length > 1) {
    const canonical = byModelId.filter((choice) => !choice.shownAs)
    if (canonical.length === 1) return canonical[0]!.value
  }
  return resolveClaudeModelChoiceValue(option.choices, wanted)
}

export interface ResolvedStartOption {
  option: ConfigOption
  value: string | boolean
  /** True when option id or value was resolved via cross-option/category/modelId fallback. */
  mapped: boolean
}

/**
 * Resolves a requested start option `(id, asked)` against the session's live `config`:
 * - prefers exact option id;
 * - falls back to Codex cross-speed mapping, then unique category match for logical category keys
 *   `'model'` and `'thought_level'` (so harnesses using ids like `effort`, `reasoning_effort`, or
 *   `thinking` apply Bot/start picks cleanly);
 * - for `model` options, resolves legacy bare `modelId` values when uniquely matched;
 * - for `thought_level` options, carries down to the nearest offered lower level when needed.
 */
export function resolveStartOption(
  config: readonly ConfigOption[],
  id: string,
  asked: string | boolean,
  { carryThoughtLevel = true }: { carryThoughtLevel?: boolean } = {},
): ResolvedStartOption | null {
  const direct = config.find((o) => o.id === id)
  if (direct) {
    if (direct.category === 'model' && typeof asked === 'string' && !isValueOf(direct, asked)) {
      const resolvedModel = resolveModelChoiceValue(direct, asked)
      if (resolvedModel !== null) {
        return { option: direct, value: resolvedModel, mapped: true }
      }
    }
    if (
      carryThoughtLevel &&
      direct.category === 'thought_level' &&
      typeof asked === 'string' &&
      !isValueOf(direct, asked)
    ) {
      return { option: direct, value: carriedLevel(direct, asked) ?? asked, mapped: false }
    }
    return { option: direct, value: asked, mapped: false }
  }

  const speedMapped = resolveCrossSpeedOption(config, id, asked)
  if (speedMapped) {
    return { option: speedMapped.option, value: speedMapped.value, mapped: true }
  }

  if (id === 'model' || id === 'thought_level') {
    const matches = config.filter((o) => o.category === id)
    if (matches.length === 1) {
      const option = matches[0]!
      let value = asked
      if (option.category === 'model' && typeof asked === 'string' && !isValueOf(option, asked)) {
        value = resolveModelChoiceValue(option, asked) ?? asked
      } else if (
        carryThoughtLevel &&
        option.category === 'thought_level' &&
        typeof asked === 'string' &&
        !isValueOf(option, asked)
      ) {
        value = carriedLevel(option, asked) ?? asked
      }
      return { option, value, mapped: true }
    }
  }

  if (id === 'mode' || id === SYNTHETIC_MODE_ID) {
    const matches = config.filter((o) => o.category === 'mode')
    if (matches.length === 1) {
      return { option: matches[0]!, value: asked, mapped: true }
    }
  }

  return null
}

const THOUGHT_LEVEL_ALIASES: ReadonlySet<string> = new Set([
  'thought_level',
  'effort',
  'reasoning_effort',
])

const PRE_VALIDATE_NAMED_VALUES = 30

function startOptionConflictGroup(
  key: string,
  knownOptions: readonly ConfigOption[],
): string | null {
  const match = knownOptions.find((option) => option.id === key)
  if (match) {
    if (match.category === 'thought_level') return 'cat:thought_level'
    if (match.category === 'model') return 'cat:model'
    if (match.category === 'mode') return 'cat:mode'
    if (peerSpeedOptionId(key) !== null) return 'cat:codex_speed'
    return null
  }
  if (THOUGHT_LEVEL_ALIASES.has(key)) return 'cat:thought_level'
  if (key === 'model') return 'cat:model'
  if (key === 'mode' || key === SYNTHETIC_MODE_ID) return 'cat:mode'
  if (peerSpeedOptionId(key) !== null) return 'cat:codex_speed'
  return null
}

/**
 * Merges ordered start-option layers (lowest precedence first) while deduplicating aliases that
 * target the same option slot (such as `effort` / `reasoning_effort` vs `thought_level`, `model`,
 * `mode` vs `__mode`, or Codex peer speed options). Later entries always evict earlier conflicting
 * keys and retain their relative insertion order for `startOrder`.
 */
export function mergeStartValues(
  knownOptions: readonly ConfigOption[],
  ...layers: readonly (Readonly<Record<string, string | boolean>> | null | undefined)[]
): Record<string, string | boolean> {
  const merged: Record<string, string | boolean> = {}
  const keyByGroup = new Map<string, string>()
  for (const layer of layers) {
    if (!layer) continue
    for (const [key, value] of Object.entries(layer)) {
      if (value === undefined) continue
      const group = startOptionConflictGroup(key, knownOptions)
      if (group !== null) {
        const previousKey = keyByGroup.get(group)
        if (previousKey !== undefined && previousKey !== key) {
          delete merged[previousKey]
        }
        keyByGroup.set(group, key)
      }
      delete merged[key]
      merged[key] = value
    }
  }
  return merged
}

/**
 * Resolves `startValues` against `finalConfig` in `startOrder` and deduplicates by resolved option
 * id (last writer wins, matching `applyStartOptions`), so ghost aliases from lower-precedence
 * layers never trigger false `lostValues` mismatches.
 */
export function wantedStartOptions(
  startValues: Readonly<Record<string, string | boolean>>,
  finalConfig: readonly ConfigOption[],
  fallbackConfigs: readonly (readonly ConfigOption[])[],
  shouldSkip?: (id: string, value: string | boolean) => boolean,
): ConfigOption[] {
  const byId = new Map<string, ConfigOption>()
  for (const id of startOrder(finalConfig, Object.keys(startValues))) {
    const value = startValues[id]
    if (value === undefined || shouldSkip?.(id, value)) continue
    const resolved = resolveStartOption(finalConfig, id, value)
    if (resolved) {
      byId.delete(resolved.option.id)
      byId.set(resolved.option.id, { ...resolved.option, value: resolved.value })
      continue
    }
    let fallback: ConfigOption | undefined
    for (const list of fallbackConfigs) {
      fallback = list.find(
        (option) =>
          option.id === id &&
          option.category !== 'thought_level' &&
          option.category !== 'model_config',
      )
      if (fallback) break
    }
    if (fallback) {
      byId.delete(fallback.id)
      byId.set(fallback.id, { ...fallback, value })
    }
  }
  return [...byId.values()]
}

function cachedLevelForModel(
  agentId: AgentId,
  cached: AgentOptions,
  modelOpt: ConfigOption | undefined,
  modelValue: string | null,
): ConfigOption | undefined {
  const generic = cached.config.find(
    (option) => option.category === 'thought_level' && option.type === 'select',
  )
  if (!modelOpt) return generic
  if (modelValue === null || modelHasNoLevels(cached.noLevels, modelValue)) return undefined
  const direct = cached.levels[modelValue]
  if (direct) return direct
  if (modelValue === modelOpt.value && generic) return generic
  const choice = modelOpt.choices?.find((item) => item.value === modelValue)
  const peer =
    choice?.shownAs ?? modelOpt.choices?.find((item) => item.shownAs === modelValue)?.value
  if (peer && !modelHasNoLevels(cached.noLevels, peer)) {
    const peerLevel = cached.levels[peer] ?? (peer === modelOpt.value ? generic : undefined)
    if (peerLevel) return peerLevel
  }
  if (harnessOf(agentId) === 'claude-code') {
    return fallbackClaudeEffortOption(choice ?? { value: modelValue, name: modelValue })
  }
  return undefined
}

function formatPreValidateChoices(values: readonly string[], what: string): string {
  return values.length <= PRE_VALIDATE_NAMED_VALUES ? ` Its ${what}: ${values.join(', ')}.` : ''
}

/**
 * Pre-validates start option values against fresh cached options before launching an agent
 * process for a non-interactive start. Returns an error message only when a requested model or
 * thought_level value is guaranteed to fail post-start `lostValues` validation, avoiding wasted
 * SDK cold-starts and upstream auth bursts.
 */
export function preValidateStartValues(
  agentId: AgentId,
  agentName: string,
  startValues: Readonly<Record<string, string | boolean>>,
  cached: AgentOptions | null,
): string | null {
  if (!cached || cached.config.length === 0) return null
  const knownOptions: ConfigOption[] = [...cached.config, ...Object.values(cached.levels)]
  const modelOpt = cached.config.find(
    (option) => option.category === 'model' && option.type === 'select',
  )
  let requestedModel: [string, string | boolean] | null = null
  let requestedEffort: [string, string | boolean] | null = null
  for (const [key, value] of Object.entries(startValues)) {
    if (value === undefined) continue
    const group = startOptionConflictGroup(key, knownOptions)
    if (group === 'cat:model') requestedModel = [key, value]
    else if (group === 'cat:thought_level') requestedEffort = [key, value]
  }

  let effectiveModel: string | null = typeof modelOpt?.value === 'string' ? modelOpt.value : null
  if (requestedModel && modelOpt && (modelOpt.choices?.length ?? 0) > 0) {
    const [modelKey, modelVal] = requestedModel
    const resolved = resolveStartOption([modelOpt], modelKey, modelVal)
    if (!resolved || !isValueOf(modelOpt, resolved.value)) {
      const offered = modelOpt.choices!.map((choice) => choice.value)
      return `${agentName} has no model ${String(modelVal)}.${formatPreValidateChoices(offered, 'models')}`
    }
    effectiveModel = typeof resolved.value === 'string' ? resolved.value : effectiveModel
  }

  if (requestedEffort) {
    const [effortKey, effortVal] = requestedEffort
    const levelOpt = cachedLevelForModel(agentId, cached, modelOpt, effectiveModel)
    if (levelOpt && levelOpt.type === 'select' && (levelOpt.choices?.length ?? 0) > 0) {
      const resolved = resolveStartOption([levelOpt], effortKey, effortVal, {
        carryThoughtLevel: true,
      })
      if (!resolved || !isValueOf(levelOpt, resolved.value)) {
        const offered = levelOpt.choices!.map((choice) => choice.value)
        const whose = effectiveModel !== null ? `${agentName}'s model ${effectiveModel}` : agentName
        return `${whose} has no effort ${String(effortVal)}.${formatPreValidateChoices(offered, 'efforts')}`
      }
    }
  }

  return null
}

function isSyntheticModelInConfig(model: ConfigOption | undefined, modelValue: string): boolean {
  if (isKettuManagedModelValue(modelValue)) return true
  const matches = model?.choices?.filter((item) => item.value === modelValue) ?? []
  return matches.length > 0 && matches.every(isKettuManagedModelChoice)
}

/**
 * Strips Kettu-managed synthetic provider models (`kettu_*`, `custom:kettu:*`, `group: "kettu"`,
 * etc.) from incoming session config and per-model option maps before writing to native cache.
 * When an incoming model option consists exclusively of synthetic provider models, returns
 * `onlySyntheticModels: true` so the caller refuses to overwrite or seed native options.
 */
function stripSyntheticModelsFromConfig(
  config: readonly ConfigOption[],
  modelLevels?: Readonly<Record<string, ConfigOption | null>>,
  modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
):
  | { onlySyntheticModels: true }
  | {
      onlySyntheticModels: false
      config: ConfigOption[]
      modelLevels?: Readonly<Record<string, ConfigOption | null>>
      modelSpeeds?: Readonly<Record<string, ConfigOption | null>>
    } {
  const removedModelValues = new Set<string>()
  const nextConfig: ConfigOption[] = []
  let configChanged = false

  for (const option of config) {
    if (option.category === 'model' && option.type === 'select') {
      const choices = option.choices ?? []
      const kept: NonNullable<ConfigOption['choices']> = []
      for (const choice of choices) {
        if (isKettuManagedModelChoice(choice)) {
          removedModelValues.add(choice.value)
          configChanged = true
        } else {
          kept.push(choice)
        }
      }
      // A native model can share its value with a synthetic one, and its cached data stays.
      for (const choice of kept) removedModelValues.delete(choice.value)
      const valueIsSynthetic =
        typeof option.value === 'string' &&
        (isKettuManagedModelValue(option.value) || removedModelValues.has(option.value))
      if ((choices.length > 0 && kept.length === 0) || (choices.length === 0 && valueIsSynthetic)) {
        return { onlySyntheticModels: true }
      }
      if (valueIsSynthetic) {
        configChanged = true
        nextConfig.push({
          ...option,
          value: kept[0]!.value,
          ...(option.choices !== undefined ? { choices: kept } : {}),
        })
      } else if (kept.length !== choices.length) {
        nextConfig.push({ ...option, choices: kept })
      } else {
        nextConfig.push(option)
      }
      continue
    }
    nextConfig.push(option)
  }

  const isRemoved = (key: string): boolean =>
    isKettuManagedModelValue(key) || removedModelValues.has(key)

  let nextModelLevels = modelLevels
  if (modelLevels && Object.keys(modelLevels).some(isRemoved)) {
    const cleaned: Record<string, ConfigOption | null> = {}
    for (const [key, value] of Object.entries(modelLevels)) {
      if (!isRemoved(key)) cleaned[key] = value
    }
    nextModelLevels = cleaned
  }

  let nextModelSpeeds = modelSpeeds
  if (modelSpeeds && Object.keys(modelSpeeds).some(isRemoved)) {
    const cleaned: Record<string, ConfigOption | null> = {}
    for (const [key, value] of Object.entries(modelSpeeds)) {
      if (!isRemoved(key)) cleaned[key] = value
    }
    nextModelSpeeds = cleaned
  }

  return {
    onlySyntheticModels: false,
    config: configChanged ? nextConfig : [...config],
    modelLevels: nextModelLevels,
    modelSpeeds: nextModelSpeeds,
  }
}

/**
 * Strips Kettu-managed synthetic provider models (`kettu_*`, `custom:kettu:*`, `group: "kettu"`,
 * etc.) from a cached native `AgentOptions` entry so temporary provider-run sessions never
 * pollute or remain stuck in `agent-options.json`.
 */
export function sanitizeAgentOptionsEntry(entry: AgentOptions): {
  entry: AgentOptions | null
  changed: boolean
} {
  let changed = false
  const removedModelValues = new Set<string>()
  const modelOptionIds = new Set<string>()
  let hadModelOption = false
  let droppedModelOption = false

  const nextConfig: ConfigOption[] = []
  for (const option of entry.config) {
    if (option.category === 'model' && option.type === 'select') {
      hadModelOption = true
      modelOptionIds.add(option.id)
      const choices = option.choices ?? []
      const kept: NonNullable<ConfigOption['choices']> = []
      for (const choice of choices) {
        if (isKettuManagedModelChoice(choice)) {
          removedModelValues.add(choice.value)
          changed = true
        } else {
          kept.push(choice)
        }
      }
      // A native model can share its value with a synthetic one, and its cached data stays.
      for (const choice of kept) removedModelValues.delete(choice.value)
      const valueIsSynthetic =
        typeof option.value === 'string' &&
        (isKettuManagedModelValue(option.value) || removedModelValues.has(option.value))
      if ((choices.length > 0 && kept.length === 0) || (choices.length === 0 && valueIsSynthetic)) {
        if (typeof option.value === 'string') removedModelValues.add(option.value)
        droppedModelOption = true
        changed = true
        continue
      }
      if (valueIsSynthetic) {
        changed = true
        nextConfig.push({
          ...option,
          value: kept[0]!.value,
          ...(option.choices !== undefined ? { choices: kept } : {}),
        })
      } else if (kept.length !== choices.length) {
        nextConfig.push({ ...option, choices: kept })
      } else {
        nextConfig.push(option)
      }
      continue
    }
    nextConfig.push(option)
  }

  // If the entire cached model list was synthetic, top-level thought_level / model_config options
  // from that temporary provider run do not represent native defaults either.
  const finalConfig = droppedModelOption
    ? nextConfig.filter((option) => {
        if (option.category === 'thought_level' || option.category === 'model_config') {
          changed = true
          return false
        }
        return true
      })
    : nextConfig

  const isRemovedModel = (value: string): boolean =>
    isKettuManagedModelValue(value) || removedModelValues.has(value)

  const nextLevels: Record<string, ConfigOption> = {}
  for (const [model, option] of Object.entries(entry.levels)) {
    if (isRemovedModel(model)) {
      changed = true
      continue
    }
    nextLevels[model] = option
  }

  const nextNoLevels = entry.noLevels?.filter((model) => {
    if (isRemovedModel(model)) {
      changed = true
      return false
    }
    return true
  })

  let nextSpeeds: Record<string, ConfigOption> | undefined
  if (entry.speeds) {
    const keptSpeeds: Record<string, ConfigOption> = {}
    for (const [model, option] of Object.entries(entry.speeds)) {
      if (isRemovedModel(model)) {
        changed = true
        continue
      }
      keptSpeeds[model] = option
    }
    if (Object.keys(keptSpeeds).length > 0) nextSpeeds = keptSpeeds
  }

  const nextNoSpeeds = entry.noSpeeds?.filter((model) => {
    if (isRemovedModel(model)) {
      changed = true
      return false
    }
    return true
  })

  const nextRemembered: Record<string, string | boolean> = {}
  for (const [id, value] of Object.entries(entry.remembered)) {
    if (
      typeof value === 'string' &&
      (modelOptionIds.has(id) || id === 'model') &&
      isRemovedModel(value)
    ) {
      changed = true
      continue
    }
    nextRemembered[id] = value
  }

  let nextDefaults: Record<string, Record<string, string | boolean>> | undefined
  if (entry.defaults) {
    const cleanedDefaults: Record<string, Record<string, string | boolean>> = {}
    for (const [folder, values] of Object.entries(entry.defaults)) {
      const cleanedValues: Record<string, string | boolean> = {}
      for (const [id, value] of Object.entries(values)) {
        if (
          typeof value === 'string' &&
          (modelOptionIds.has(id) || id === 'model') &&
          isRemovedModel(value)
        ) {
          changed = true
          continue
        }
        cleanedValues[id] = value
      }
      if (Object.keys(cleanedValues).length > 0) cleanedDefaults[folder] = cleanedValues
      else changed = true
    }
    if (Object.keys(cleanedDefaults).length > 0) nextDefaults = cleanedDefaults
  }

  const nextPinned = entry.pinned?.filter((model) => {
    if (isRemovedModel(model)) {
      changed = true
      return false
    }
    return true
  })

  const nextRecent = entry.recent?.filter((model) => {
    if (isRemovedModel(model)) {
      changed = true
      return false
    }
    return true
  })

  if (!changed) return { entry, changed: false }

  const provisional = entry.provisional === true || (hadModelOption && droppedModelOption)
  const next: AgentOptions = {
    agentId: entry.agentId,
    config: finalConfig,
    levels: nextLevels,
    ...(nextNoLevels && nextNoLevels.length > 0 ? { noLevels: nextNoLevels } : {}),
    ...(nextSpeeds ? { speeds: nextSpeeds } : {}),
    ...(nextNoSpeeds && nextNoSpeeds.length > 0 ? { noSpeeds: nextNoSpeeds } : {}),
    remembered: nextRemembered,
    ...(nextDefaults ? { defaults: nextDefaults } : {}),
    observedAt: entry.observedAt,
    ...(provisional ? { provisional: true } : {}),
    ...(nextPinned && nextPinned.length > 0 ? { pinned: nextPinned } : {}),
    ...(nextRecent && nextRecent.length > 0 ? { recent: nextRecent } : {}),
    ...(entry.newModels ? { newModels: entry.newModels } : {}),
    ...(entry.passedModels ? { passedModels: entry.passedModels } : {}),
    ...(entry.startMode !== undefined ? { startMode: entry.startMode } : {}),
  }
  return { entry: holdsNothing(next) ? null : next, changed: true }
}

/** Whether an entry has neither options of the agent nor anything the user chose, as its pins. */
function holdsNothing(entry: AgentOptions): boolean {
  return (
    entry.config.length === 0 &&
    [
      entry.levels,
      entry.noLevels,
      entry.speeds,
      entry.noSpeeds,
      entry.remembered,
      entry.defaults,
      entry.pinned,
      entry.recent,
    ].every((kept) => Object.keys(kept ?? {}).length === 0)
  )
}

/** 根据最新会话配置（及可选按模型预上报的思考等级映射）同步更新每个模型的思考等级缓存与无思考等级列表。 */
function updateModelLevels(
  levels: Record<string, ConfigOption>,
  noLevels: readonly string[] | undefined,
  config: readonly ConfigOption[],
  modelLevels?: Readonly<Record<string, ConfigOption | null>>,
): { levels: Record<string, ConfigOption>; noLevels: string[] } {
  const nextLevels = { ...levels }
  let nextNoLevels = noLevels ? [...noLevels] : []

  if (modelLevels) {
    for (const [modelValue, option] of Object.entries(modelLevels)) {
      if (isKettuManagedModelValue(modelValue)) continue
      if (option) {
        delete nextLevels[modelValue]
        nextLevels[modelValue] = option
        nextNoLevels = nextNoLevels.filter((m) => m !== modelValue)
      } else {
        delete nextLevels[modelValue]
        nextNoLevels = [...nextNoLevels.filter((m) => m !== modelValue), modelValue]
      }
    }
  }

  const model = config.find((o) => o.category === 'model' && o.type === 'select')
  if (model && typeof model.value === 'string' && !isSyntheticModelInConfig(model, model.value)) {
    const level = config.find((o) => o.category === 'thought_level' && o.type === 'select')
    if (level) {
      // 最近观测到的模型放至末尾，便于按最久未见顺序淘汰；同时从无思考等级列表中移除。
      delete nextLevels[model.value]
      nextLevels[model.value] = level
      nextNoLevels = nextNoLevels.filter((m) => m !== model.value)
    } else {
      // 当前模型明确不含思考等级：清理旧缓存并记录到 noLevels，防止回退展示默认模型的思考等级。
      delete nextLevels[model.value]
      nextNoLevels = [...nextNoLevels.filter((m) => m !== model.value), model.value]
    }
  }

  const keys = Object.keys(nextLevels)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_LEVELS))) delete nextLevels[key]
  return {
    levels: nextLevels,
    noLevels: nextNoLevels.slice(Math.max(0, nextNoLevels.length - MAX_LEVELS)),
  }
}

/** 将 `config` 的模型思考等级观测结果写入选项条目（无记录时删除 `noLevels` 字段）。 */
function withModelLevels<T extends Pick<AgentOptions, 'levels' | 'noLevels'>>(
  entry: T,
  config: readonly ConfigOption[],
  modelLevels?: Readonly<Record<string, ConfigOption | null>>,
): T {
  const { levels, noLevels } = updateModelLevels(entry.levels, entry.noLevels, config, modelLevels)
  const next = { ...entry, levels }
  if (noLevels.length > 0) next.noLevels = noLevels
  else delete next.noLevels
  return next
}

function preserveCachedSpeedValue(
  existing: ConfigOption | undefined,
  incoming: ConfigOption,
): ConfigOption {
  if (
    existing &&
    existing.id === incoming.id &&
    existing.type === incoming.type &&
    isValueOf(incoming, existing.value)
  ) {
    return { ...incoming, value: existing.value }
  }
  return incoming
}

/** Updates per-model speed options and no-speed lists from session config and optional catalog map. */
function updateModelSpeeds(
  speeds: Readonly<Record<string, ConfigOption>> | undefined,
  noSpeeds: readonly string[] | undefined,
  config: readonly ConfigOption[],
  modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
  trackAbsence = false,
  preserveExistingValues = false,
): { speeds: Record<string, ConfigOption>; noSpeeds: string[] } {
  const nextSpeeds: Record<string, ConfigOption> = speeds ? { ...speeds } : {}
  let nextNoSpeeds = noSpeeds ? [...noSpeeds] : []

  if (modelSpeeds) {
    for (const [modelValue, option] of Object.entries(modelSpeeds)) {
      if (isKettuManagedModelValue(modelValue)) continue
      if (option) {
        const existing = preserveExistingValues ? nextSpeeds[modelValue] : undefined
        delete nextSpeeds[modelValue]
        nextSpeeds[modelValue] = preserveExistingValues
          ? preserveCachedSpeedValue(existing, option)
          : option
        nextNoSpeeds = nextNoSpeeds.filter((m) => m !== modelValue)
      } else {
        delete nextSpeeds[modelValue]
        nextNoSpeeds = [...nextNoSpeeds.filter((m) => m !== modelValue), modelValue]
      }
    }
  }

  const model = config.find((o) => o.category === 'model' && o.type === 'select')
  if (model && typeof model.value === 'string' && !isSyntheticModelInConfig(model, model.value)) {
    const speed = findSpeedOption(config)
    if (speed) {
      const existing = preserveExistingValues ? nextSpeeds[model.value] : undefined
      delete nextSpeeds[model.value]
      nextSpeeds[model.value] = preserveExistingValues
        ? preserveCachedSpeedValue(existing, speed)
        : speed
      nextNoSpeeds = nextNoSpeeds.filter((m) => m !== model.value)
    } else if (Object.keys(nextSpeeds).length > 0 || trackAbsence) {
      delete nextSpeeds[model.value]
      nextNoSpeeds = [...nextNoSpeeds.filter((m) => m !== model.value), model.value]
    }
  }

  const keys = Object.keys(nextSpeeds)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_LEVELS))) delete nextSpeeds[key]
  return {
    speeds: nextSpeeds,
    noSpeeds: nextNoSpeeds.slice(Math.max(0, nextNoSpeeds.length - MAX_LEVELS)),
  }
}

/** Writes per-model speed observations onto an AgentOptions entry. */
function withModelSpeeds<T extends Pick<AgentOptions, 'speeds' | 'noSpeeds'>>(
  entry: T,
  config: readonly ConfigOption[],
  modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
  trackAbsence = false,
  preserveExistingValues = false,
): T {
  const { speeds, noSpeeds } = updateModelSpeeds(
    entry.speeds,
    entry.noSpeeds,
    config,
    modelSpeeds,
    trackAbsence,
    preserveExistingValues,
  )
  const next = { ...entry }
  if (Object.keys(speeds).length > 0) next.speeds = speeds
  else delete next.speeds
  if (noSpeeds.length > 0) next.noSpeeds = noSpeeds
  else delete next.noSpeeds
  return next
}

export class AgentOptionsStore {
  private readonly byAgent = new Map<AgentId, AgentOptions>()
  private readonly fingerprints = new Map<AgentId, string>()
  private readonly programs = new Map<AgentId, string>()
  private readonly commands = new Map<AgentId, CachedAgentCommands>()

  constructor(
    private readonly deps: {
      file: JsonFile<AgentOptionsFile>
      changed: (options: AgentOptions) => void
      now?: () => number
    },
  ) {}

  async load(): Promise<void> {
    const file = await this.deps.file.load()
    let sanitized = false
    for (const [agentId, entry] of Object.entries(file.agents) as [AgentId, AgentOptions][]) {
      const cleaned = sanitizeAgentOptionsEntry(entry)
      if (cleaned.changed) sanitized = true
      if (cleaned.entry) this.byAgent.set(agentId, cleaned.entry)
    }
    for (const [agentId, fingerprint] of Object.entries(file.configFingerprints ?? {}) as [
      AgentId,
      string,
    ][]) {
      if (typeof fingerprint === 'string' && fingerprint.length > 0) {
        this.fingerprints.set(agentId, fingerprint)
      }
    }
    for (const [agentId, program] of Object.entries(file.programs ?? {}) as [AgentId, string][]) {
      this.programs.set(agentId, program)
    }
    for (const [agentId, entry] of Object.entries(file.commands ?? {}) as [
      AgentId,
      CachedAgentCommands,
    ][]) {
      if (entry && entry.latest.length > 0) {
        this.commands.set(agentId, entry)
      }
    }
    if (sanitized) this.saveFile()
  }

  /**
   * Purges any synthetic Kettu provider models (`kettu_*`, `custom:kettu:*`, `group: "kettu"`)
   * from `agentId`'s cached options and broadcasts the cleaned state when changed.
   */
  purgeSyntheticModels(agentId: AgentId): boolean {
    const current = this.byAgent.get(agentId)
    if (!current) return false
    const cleaned = sanitizeAgentOptionsEntry(current)
    if (!cleaned.changed) return false
    if (cleaned.entry === null) {
      this.byAgent.delete(agentId)
      this.saveFile()
      this.deps.changed({
        agentId,
        config: [],
        levels: {},
        remembered: {},
        observedAt: this.now(),
        provisional: true,
      })
      return true
    }
    this.put(cleaned.entry)
    return true
  }

  /**
   * The agent's program names the models `ids`, while the options kept are a session's, which stay.
   * The base models they lack are noted, but for those a session was opened without since.
   */
  modelsNamed(agentId: AgentId, ids: readonly string[]): void {
    const current = this.byAgent.get(agentId)
    if (!current || !hasModelOption(current.config)) return
    const passed = (current.passedModels ?? []).map((id) => ({ value: id, name: id }))
    const missing = missingCursorModels(ids, [...modelChoicesOf(current.config), ...passed])
    this.put({
      ...withoutNewModels(current),
      ...(missing.length > 0 ? { newModels: missing.slice(0, MAX_NEW_MODELS) } : {}),
    })
  }

  /** The levels a session on a model provider's model has, by the model's encoded choice. */
  providerLevelsSeen(agentId: AgentId, choice: string, level: ConfigOption | null): void {
    const current = this.byAgent.get(agentId) ?? {
      agentId,
      config: [],
      levels: {},
      remembered: {},
      observedAt: this.now(),
      // The agent's own options are still to be read.
      provisional: true,
    }
    this.put(withModelLevels(current, [], { [choice]: level }))
  }

  /** Forgets the levels kept for the model providers' models that `gone` names. */
  dropProviderLevels(gone: (model: { providerId: string; modelId: string }) => boolean): void {
    const stays = (choice: string): boolean => {
      const model = decodeProviderModelChoice(choice)
      return model === null || !gone(model)
    }
    for (const entry of [...this.byAgent.values()]) {
      const levels = Object.entries(entry.levels).filter(([choice]) => stays(choice))
      const noLevels = entry.noLevels?.filter(stays)
      if (
        levels.length === Object.keys(entry.levels).length &&
        noLevels?.length === entry.noLevels?.length
      ) {
        continue
      }
      this.put({
        ...entry,
        levels: Object.fromEntries(levels),
        ...(noLevels ? { noLevels } : {}),
      })
    }
  }

  /** Points remembered model choices at a provider's new id. */
  moveProvider(fromId: string, toId: string): void {
    for (const entry of [...this.byAgent.values()]) {
      const next = moveProviderRefs(entry, fromId, toId)
      if (next !== entry) this.put(next)
    }
  }

  flush(): Promise<void> {
    return this.deps.file.flush()
  }

  list(): AgentOptions[] {
    return [...this.byAgent.values()]
  }

  get(agentId: AgentId): AgentOptions | null {
    return this.byAgent.get(agentId) ?? null
  }

  /** The agent's entry when it has options the agent gave, not only what the user chose. */
  withConfig(agentId: AgentId): AgentOptions | null {
    const entry = this.get(agentId)
    return entry && hasAgentOptions(entry) ? entry : null
  }

  /** Last persisted external config fingerprint for `agentId`, or null when none was recorded. */
  configFingerprint(agentId: AgentId): string | null {
    return this.fingerprints.get(agentId) ?? null
  }

  /** Persists the external config fingerprint reflected in `agentId`'s cached options. */
  setConfigFingerprint(agentId: AgentId, fingerprint: string | null): void {
    const before = this.fingerprints.get(agentId) ?? null
    if (before === fingerprint) return
    if (fingerprint === null) this.fingerprints.delete(agentId)
    else this.fingerprints.set(agentId, fingerprint)
    this.saveFile()
  }

  /** The program `agentId`'s cached options were read from, or null when it was not noted. */
  programOf(agentId: AgentId): string | null {
    return this.programs.get(agentId) ?? null
  }

  setProgram(agentId: AgentId, program: string): void {
    if (this.programs.get(agentId) === program) return
    this.programs.set(agentId, program)
    this.saveFile()
  }

  /** Returns cached agent-native slash commands for `(agentId, folderKey)` with per-agent fallback. */
  commandsOf(agentId: AgentId, folderKey?: string): SlashCommand[] | null {
    return readCachedCommandsEntry(this.commands, agentId, folderKey)
  }

  /** Records non-empty agent-native slash commands for `(agentId, folderKey)` without broadcasting. */
  commandsSeen(
    agentId: AgentId,
    commands: readonly SlashCommand[],
    folderKey?: string,
    options?: { onlyIfMissing?: boolean },
  ): void {
    if (updateCachedCommandsEntry(this.commands, agentId, commands, folderKey, options)) {
      this.saveFile()
    }
  }

  /**
   * The options of a new session in the folder `folderKey`, at the agent's own values, before any
   * start value is set. A remembered value whose option's own value in that folder changed since
   * it was last seen there is dropped and returned: the change outside Kettu came after the
   * user's choice, so it wins. With `keepChoices` none is dropped: the list was only read again.
   * With `onProvider` the session runs on a model provider of Kettu's, whose models stay out.
   */
  started(
    agentId: AgentId,
    config: readonly ConfigOption[],
    folderKey?: string,
    modelLevels?: Readonly<Record<string, ConfigOption | null>>,
    modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
    options?: {
      allowAgyShrink?: boolean
      externalConfigChanged?: boolean
      keepChoices?: boolean
      onProvider?: boolean
    },
  ): ReplacedValue[] {
    if (config.length === 0) return []
    if (options?.onProvider) {
      const next = afterProviderRun(agentId, this.byAgent.get(agentId), config)
      if (next) this.put(next)
      return []
    }
    const stripped = stripSyntheticModelsFromConfig(config, modelLevels, modelSpeeds)
    if (stripped.onlySyntheticModels) return []
    config = stripped.config
    modelLevels = stripped.modelLevels
    modelSpeeds = stripped.modelSpeeds
    const current = this.byAgent.get(agentId)
    // Transient network or upstream model-table errors can cause Antigravity `session/new` to
    // return a degraded mode-only config or a single-model fallback (e.g. Hydrogen-only); never
    // let it wipe an existing cached multi-model catalog unless a switch or downgrade allows it.
    if (
      harnessOf(agentId) === 'antigravity' &&
      current &&
      hasModelOption(current.config) &&
      (hasEmptyAgyModelTable(config, { requireModelOption: true }) ||
        !hasModelOption(config) ||
        (!options?.allowAgyShrink && isSuspiciousAgyModelShrink(current.config, config)))
    ) {
      return []
    }
    if (
      (harnessOf(agentId) === 'codebuddy' || harnessOf(agentId) === 'devin') &&
      current &&
      hasModelOption(current.config) &&
      !hasModelOption(config)
    ) {
      return []
    }
    const remembered = { ...current?.remembered }
    const replaced: ReplacedValue[] = []
    const before = folderKey === undefined ? undefined : current?.defaults?.[folderKey]
    const checkExternalSpeed = before !== undefined || options?.externalConfigChanged === true
    for (const [id, wanted] of options?.keepChoices ? [] : Object.entries(remembered)) {
      if (isSpeedOptionId(id)) {
        if (!checkExternalSpeed) continue
        const option = representativeSpeedOption(config, modelSpeeds, id)
        if (!option) continue
        const previous =
          (before ? speedValueForOption(option, before) : null) ??
          cachedSpeedDefaultFor(option, current)
        if (previous === null || previous === option.value) continue
        delete remembered[id]
        const translatedWanted = translateSpeedValue(option, id, wanted) ?? wanted
        if (translatedWanted !== option.value) {
          replaced.push({
            option,
            wanted: translatedWanted,
            ...(id !== option.id ? { rememberedId: id } : {}),
          })
        }
        continue
      }
      const option = config.find((o) => o.id === id)
      if (option?.category === 'mode') {
        if (options?.externalConfigChanged !== true) continue
        const previous = current?.config.find((o) => o.id === id)?.value
        if (previous === undefined || previous === option.value) continue
        delete remembered[id]
        if (wanted !== option.value) replaced.push({ option, wanted })
        continue
      }
      if (!before) continue
      if (!option || !(id in before) || before[id] === option.value) continue
      delete remembered[id]
      if (wanted !== option.value) replaced.push({ option, wanted })
    }
    const defaults =
      folderKey === undefined
        ? current?.defaults
        : withDefaults(current?.defaults ?? {}, folderKey, config, modelSpeeds)
    const hadSpeed = Boolean(findSpeedOption(current?.config))
    this.put(
      withModelSpeeds(
        withModelLevels(
          {
            agentId,
            config: [...config],
            levels: current?.levels ?? {},
            ...(current?.noLevels ? { noLevels: current.noLevels } : {}),
            ...(current?.speeds ? { speeds: current.speeds } : {}),
            ...(current?.noSpeeds ? { noSpeeds: current.noSpeeds } : {}),
            remembered,
            ...(defaults ? { defaults } : {}),
            ...passedModelsAfter(current, config),
            ...(current?.pinned ? { pinned: current.pinned } : {}),
            ...(current?.recent ? { recent: current.recent } : {}),
            observedAt: this.now(),
          },
          config,
          modelLevels,
        ),
        config,
        modelSpeeds,
        hadSpeed,
      ),
    )
    return replaced
  }

  /** The values last chosen for the agent, by option id. */
  rememberedOf(agentId: AgentId): Record<string, string | boolean> {
    return { ...this.byAgent.get(agentId)?.remembered }
  }

  /**
   * The options of a session the agent loaded or resumed, at that session's values. With none
   * known, its model, model options and level stand in, marked provisional, until a new session
   * reports the agent's defaults; a mode and the other options are left out until a real new
   * session reports the agent's own mode list. They also add the model's levels.
   */
  opened(
    agentId: AgentId,
    config: readonly ConfigOption[],
    modelLevels?: Readonly<Record<string, ConfigOption | null>>,
    modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
  ): void {
    const stripped = stripSyntheticModelsFromConfig(config, modelLevels, modelSpeeds)
    if (stripped.onlySyntheticModels) return
    config = stripped.config
    modelLevels = stripped.modelLevels
    modelSpeeds = stripped.modelSpeeds
    const current = this.byAgent.get(agentId)
    // What Cursor's CLI named gives way to a session's options, which hold more than models.
    const namesOnly =
      harnessOf(agentId) === 'cursor' &&
      current?.config.every(({ category }) => category === 'model') === true &&
      config.some(({ category }) => category !== 'model')
    if (current && hasAgentOptions(current) && !namesOnly) {
      // Do not let an old pre-upgrade session update or a transient degraded Antigravity response
      // clobber an existing cached model catalog with an empty or single-model fallback list.
      if (
        harnessOf(agentId) === 'antigravity' &&
        hasModelOption(current.config) &&
        (hasEmptyAgyModelTable(config, { requireModelOption: true }) ||
          !hasModelOption(config) ||
          isSuspiciousAgyModelShrink(current.config, config))
      ) {
        return
      }
      if (
        (harnessOf(agentId) === 'codebuddy' || harnessOf(agentId) === 'devin') &&
        hasModelOption(current.config) &&
        !hasModelOption(config)
      ) {
        return
      }
      // The models it lists are what the agent offers now; the values stay its own.
      const hadSpeed = Boolean(findSpeedOption(current.config))
      this.put(
        withModelSpeeds(
          withModelLevels(
            {
              ...withoutNewModels(current),
              ...passedModelsAfter(current, config),
              config: withModels(current.config, config),
              observedAt: this.now(),
            },
            config,
            modelLevels,
          ),
          config,
          modelSpeeds,
          hadSpeed,
          true,
        ),
      )
      return
    }
    const kept = config.filter((o) => FOLDER_DEFAULT_CATEGORIES.has(o.category))
    if (kept.length === 0) return
    const provisional: AgentOptions = {
      agentId,
      levels: {},
      remembered: {},
      // What the user chose before any options were kept.
      ...current,
      config: namesOnly ? kept : [...(current?.config ?? []), ...kept],
      observedAt: this.now(),
      provisional: true,
    }
    this.put(
      withModelSpeeds(withModelLevels(provisional, config, modelLevels), config, modelSpeeds),
    )
  }

  /** Whether the agent's own defaults are known, from a new session. */
  known(agentId: AgentId): boolean {
    const entry = this.byAgent.get(agentId)
    return !!entry && !entry.provisional
  }

  /**
   * The user set an option to `value`, in a session or as a start value; `config` is the session's
   * options after it, whose levels belong to the model now chosen.
   */
  chose(
    agentId: AgentId,
    option: ConfigOption,
    value: string | boolean,
    config: readonly ConfigOption[],
  ): void {
    const current = this.byAgent.get(agentId)
    if (!current) return
    const syntheticModelChoice =
      option.category === 'model' &&
      typeof value === 'string' &&
      isSyntheticModelInConfig(option, value)
    if (syntheticModelChoice) return
    const remembered = REMEMBERED_CATEGORIES.has(option.category)
      ? { ...current.remembered, [option.id]: value }
      : current.remembered
    if (REMEMBERED_CATEGORIES.has(option.category)) {
      const peer = peerSpeedOptionId(option.id)
      if (peer !== null) delete remembered[peer]
      // agy 1.5.31+ assigns each model family its own server-configured default reasoning effort
      // (and persists per-family user picks). Drop stale cross-model `thought_level` memory when
      // switching Antigravity models so the next session respects the new family's default unless
      // the user explicitly picks an effort afterwards.
      if (
        harnessOf(agentId) === 'antigravity' &&
        option.category === 'model' &&
        current.remembered[option.id] !== value
      ) {
        for (const candidate of [...current.config, ...config, ...Object.values(current.levels)]) {
          if (candidate.category === 'thought_level') delete remembered[candidate.id]
        }
        delete remembered.thought_level
      }
    }
    const hadSpeed = Boolean(findSpeedOption(current.config))
    const next = withModelSpeeds(
      withModelLevels({ ...current, remembered }, config),
      config,
      undefined,
      hadSpeed,
      true,
    )
    const modelOption = config.find((o) => o.category === 'model' && o.type === 'select')
    const model = option.category === 'model' ? modelInUse(config) : null
    this.put(
      model && !isSyntheticModelInConfig(modelOption, model) ? withRecent(next, model) : next,
    )
  }

  /**
   * Clears any remembered permission mode for `agentId`, e.g. when the user explicitly changes or
   * resets Settings > Agents > Mode for new sessions. Returns true when a remembered mode was removed.
   */
  forgetMode(agentId: AgentId): boolean {
    const current = this.byAgent.get(agentId)
    if (!current) return false
    const modeIds = new Set<string>([SYNTHETIC_MODE_ID])
    const canonical = modeOptionIdFor(agentId)
    if (canonical !== null) modeIds.add(canonical)
    for (const option of current.config) {
      if (option.category === 'mode') modeIds.add(option.id)
    }
    let changed = false
    const remembered = { ...current.remembered }
    for (const id of modeIds) {
      if (id in remembered) {
        delete remembered[id]
        changed = true
      }
    }
    if (!changed) return false
    this.put({ ...current, remembered })
    return true
  }

  /**
   * Removes any cached mode option and remembered mode value for `agentId`, e.g. when optional
   * Kettu-managed permission modes are turned off for Pi. Returns true when the entry changed.
   */
  dropModeOption(agentId: AgentId): boolean {
    const current = this.byAgent.get(agentId)
    if (!current) return false
    const modeIds = new Set<string>([SYNTHETIC_MODE_ID])
    const canonical = modeOptionIdFor(agentId)
    if (canonical !== null) modeIds.add(canonical)
    const config = current.config.filter((option) => {
      if (option.category === 'mode') {
        modeIds.add(option.id)
        return false
      }
      return true
    })
    let changed = config.length !== current.config.length
    const remembered = { ...current.remembered }
    for (const id of modeIds) {
      if (id in remembered) {
        delete remembered[id]
        changed = true
      }
    }
    if (!changed) return false
    this.put({ ...current, config, remembered })
    return true
  }

  /**
   * A value was set that is not the user's choice, as one an agent picked for a session it
   * started: only the levels `config` shows for its model are kept.
   */
  seen(agentId: AgentId, config: readonly ConfigOption[]): void {
    const current = this.byAgent.get(agentId)
    if (current) {
      const hadSpeed = Boolean(findSpeedOption(current.config))
      this.put(withModelSpeeds(withModelLevels(current, config), config, undefined, hadSpeed, true))
    }
  }

  /**
   * Pins `model` to the top of the agent's model menu, after the ones pinned before, or unpins it.
   * Throws when the agent has no options kept, or when it already has `MAX_PINNED_MODELS` pins.
   */
  pin(agentId: AgentId, model: string, pinned: boolean): void {
    const current = this.byAgent.get(agentId)
    if (!current) throw notFound(t('agent.noModelsKept', { agent: agentId }))
    const before = current.pinned ?? []
    const has = before.includes(model)
    if (pinned && !has && before.length >= MAX_PINNED_MODELS) {
      throw new HostError('conflict', t('agent.pinsFull', { count: MAX_PINNED_MODELS }))
    }
    const next = pinned ? (has ? before : [...before, model]) : before.filter((v) => v !== model)
    this.put(withList(current, 'pinned', next))
  }

  /**
   * Sets the agent's pins to `models`, in their order, or clears them with none. Throws when the
   * agent has no options kept, or when they are more than `MAX_PINNED_MODELS`. Pins an older client
   * does not show stay, as `mergePinnedModels` says.
   */
  setPinned(agentId: AgentId, models: readonly string[]): void {
    const current = this.byAgent.get(agentId)
    const unique = mergePinnedModels(current?.pinned ?? [], models)
    if (models.length > MAX_PINNED_MODELS || unique.length > MAX_PINNED_MODELS) {
      throw new HostError('conflict', t('agent.pinsFull', { count: MAX_PINNED_MODELS }))
    }
    if (!current) {
      if (unique.length === 0) return
      this.put({
        agentId,
        config: [],
        remembered: {},
        levels: {},
        pinned: unique,
        observedAt: this.now(),
        // The agent's own options are still to be read.
        provisional: true,
      })
      return
    }
    this.put(withList(current, 'pinned', unique))
  }

  /** Puts the agent's pins in the order `models` names them, adding and dropping none. */
  reorderPinned(agentId: AgentId, models: readonly string[]): void {
    const current = this.byAgent.get(agentId)
    if (!current?.pinned) return
    this.put(withList(current, 'pinned', reorderPinnedModels(current.pinned, models)))
  }

  /** A session of the agent with these options is used, so its model leads the recent ones. */
  used(agentId: AgentId, config: readonly ConfigOption[]): void {
    const current = this.byAgent.get(agentId)
    const modelOption = config.find((o) => o.category === 'model' && o.type === 'select')
    const model = modelInUse(config)
    if (current && model && !isSyntheticModelInConfig(modelOption, model)) {
      this.put(withRecent(current, model))
    }
  }

  private put(entry: AgentOptions): void {
    // The levels kept here also name the models a new session has not shown the effort of yet.
    const next =
      harnessOf(entry.agentId) === 'devin'
        ? {
            ...entry,
            config: nameDevinModels(entry.config, new Map(Object.entries(entry.levels))),
          }
        : entry
    const before = this.byAgent.get(next.agentId)
    this.byAgent.set(next.agentId, next)
    if (before && contentOf(before) === contentOf(next)) {
      if (next.observedAt - before.observedAt >= OBSERVED_AT_PERSIST_MS) {
        this.saveFile()
      }
      return
    }
    this.saveFile()
    this.deps.changed(next)
  }

  private saveFile(): void {
    this.deps.file.save({
      version: 1,
      agents: Object.fromEntries(this.byAgent),
      ...(this.fingerprints.size > 0
        ? { configFingerprints: Object.fromEntries(this.fingerprints) }
        : {}),
      ...(this.programs.size > 0 ? { programs: Object.fromEntries(this.programs) } : {}),
      ...(this.commands.size > 0 ? { commands: Object.fromEntries(this.commands) } : {}),
    })
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }
}

// Persist an unchanged entry's refreshed observedAt once it ages past an hour so restarts do not re-probe.
const OBSERVED_AT_PERSIST_MS = 60 * 60_000
// Everything but the time it was seen, which alone is no reason to write or send.
const contentOf = (o: AgentOptions): string =>
  JSON.stringify([
    o.config,
    o.levels,
    o.noLevels ?? [],
    o.speeds ?? {},
    o.noSpeeds ?? [],
    o.remembered,
    o.defaults ?? {},
    o.provisional === true,
    o.pinned ?? [],
    o.recent ?? [],
    o.newModels ?? [],
    o.passedModels ?? [],
  ])

const modelChoicesOf = (config: readonly ConfigOption[]): NonNullable<ConfigOption['choices']> =>
  config.find((o) => o.category === 'model' && o.type === 'select')?.choices ?? []

function withoutNewModels(entry: AgentOptions): AgentOptions {
  const next = { ...entry }
  delete next.newModels
  return next
}

/** The models still to be passed over once a session listed `config`: those it lacks as well. */
function passedModelsAfter(
  entry: AgentOptions | undefined,
  config: readonly ConfigOption[],
): Pick<AgentOptions, 'passedModels'> {
  const waiting = [...(entry?.passedModels ?? []), ...(entry?.newModels ?? [])]
  if (waiting.length === 0) return {}
  return {
    passedModels: missingCursorModels(waiting, modelChoicesOf(config)).slice(-MAX_NEW_MODELS),
  }
}

/** Whether `config` lists at least one selectable model choice. */
export function hasModelOption(config: readonly ConfigOption[]): boolean {
  return config.some(
    (option) =>
      option.category === 'model' && option.type === 'select' && (option.choices?.length ?? 0) > 0,
  )
}

/**
 * The model a session's options are on, as its model menu lists it: a choice shown as another
 * counts as that one, as Claude Code's Default does as the model it stands for.
 */
export function modelInUse(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && o.type === 'select')
  if (!option || typeof option.value !== 'string') return null
  return option.choices?.find((c) => c.value === option.value)?.shownAs ?? option.value
}

/** The entry with `model` first among its recent models. */
function withRecent(entry: AgentOptions, model: string): AgentOptions {
  if (entry.recent?.[0] === model) return entry
  const recent = [model, ...(entry.recent ?? []).filter((value) => value !== model)]
  return withList(entry, 'recent', recent.slice(0, MAX_RECENT_MODELS))
}

/** The entry with `list` set to `values`, or without it when they are none. */
function withList(entry: AgentOptions, list: 'pinned' | 'recent', values: string[]): AgentOptions {
  const next = { ...entry }
  if (values.length > 0) next[list] = values
  else delete next[list]
  return next
}

function representativeSpeedOption(
  config: readonly ConfigOption[],
  modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
  preferId?: string,
): ConfigOption | null {
  const fromConfig = findSpeedOption(config)
  if (fromConfig && (!preferId || fromConfig.id === preferId)) return fromConfig
  if (modelSpeeds) {
    let selectOpt: ConfigOption | null = null
    let first: ConfigOption | null = null
    for (const option of Object.values(modelSpeeds)) {
      if (!option || !isSpeedOption(option)) continue
      if (preferId && option.id === preferId) return option
      if (!selectOpt && option.type === 'select') selectOpt = option
      if (!first) first = option
    }
    if (fromConfig) return fromConfig
    return selectOpt ?? first
  }
  return fromConfig ?? null
}

function cachedSpeedDefaultFor(
  target: ConfigOption,
  current: AgentOptions | undefined,
): string | boolean | null {
  if (!current) return null
  const fromConfig = findSpeedOption(current.config)
  if (fromConfig) {
    const translated = translateSpeedValue(target, fromConfig.id, fromConfig.value)
    if (translated !== null) return translated
  }
  if (current.speeds) {
    let fallback: string | boolean | null = null
    for (const option of Object.values(current.speeds)) {
      if (!option || !isSpeedOption(option)) continue
      const translated = translateSpeedValue(target, option.id, option.value)
      if (translated === null) continue
      if (option.id === target.id) return translated
      fallback ??= translated
    }
    if (fallback !== null) return fallback
  }
  return null
}

function withDefaults(
  defaults: Record<string, Record<string, string | boolean>>,
  folderKey: string,
  config: readonly ConfigOption[],
  modelSpeeds?: Readonly<Record<string, ConfigOption | null>>,
): Record<string, Record<string, string | boolean>> {
  const next = { ...defaults }
  // The folder seen last goes to the end, so the oldest are dropped first.
  delete next[folderKey]
  const entry = Object.fromEntries(
    config.filter((o) => FOLDER_DEFAULT_CATEGORIES.has(o.category)).map((o) => [o.id, o.value]),
  )
  if (!findSpeedOption(config) && modelSpeeds) {
    const speed = representativeSpeedOption([], modelSpeeds)
    if (speed) entry[speed.id] = speed.value
  }
  next[folderKey] = entry
  const keys = Object.keys(next)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_FOLDERS))) delete next[key]
  return next
}

/** The cached options with the model lists of `seen`, keeping each cached value it still offers. */
function withModels(
  cached: readonly ConfigOption[],
  seen: readonly ConfigOption[],
): ConfigOption[] {
  const updated = cached.map((option) => {
    if (option.category !== 'model') return option
    const fresh = seen.find((o) => o.id === option.id && o.type === option.type)
    if (!fresh) return option
    return { ...fresh, value: isValueOf(fresh, option.value) ? option.value : fresh.value }
  })
  const added = seen.filter(
    (option) =>
      option.category === 'model' &&
      !cached.some((existing) => existing.id === option.id && existing.type === option.type),
  )
  return added.length > 0 ? [...updated, ...added] : updated
}

/**
 * `own` with the model lists `fresh` gives, each option keeping its value even when the agent no
 * longer lists it, and the models it newly lists. Null when no list changed.
 */
export function withFreshModels(
  own: readonly ConfigOption[],
  fresh: readonly ConfigOption[],
): { config: ConfigOption[]; added: string[] } | null {
  const added: string[] = []
  let changed = false
  const config = own.map((option) => {
    if (option.category !== 'model' || option.type !== 'select' || !option.choices) return option
    const seen = fresh.find((o) => o.id === option.id && o.type === 'select')
    if (!seen?.choices || seen.choices.length === 0) return option
    let value = option.value
    let kept: NonNullable<ConfigOption['choices']> = []
    if (!seen.choices.some((c) => c.value === option.value)) {
      const currentChoice =
        typeof option.value === 'string'
          ? option.choices.find((c) => c.value === option.value)
          : undefined
      const mapped =
        typeof option.value === 'string' && option.value.toLowerCase() !== 'default'
          ? (resolveModelChoiceValue(seen, option.value) ??
            (currentChoice?.shownAs && currentChoice.shownAs.toLowerCase() !== 'default'
              ? resolveModelChoiceValue(seen, currentChoice.shownAs)
              : null) ??
            (currentChoice?.modelId ? resolveModelChoiceValue(seen, currentChoice.modelId) : null))
          : null
      if (mapped !== null) {
        value = mapped
      } else {
        kept = option.choices.filter((c) => c.value === option.value)
      }
    }
    const choices = [...seen.choices, ...kept]
    if (value === option.value && JSON.stringify(choices) === JSON.stringify(option.choices)) {
      return option
    }
    const before = new Set(option.choices.map((c) => c.value))
    added.push(...choices.filter((c) => !before.has(c.value)).map((c) => c.value))
    changed = true
    return { ...option, value, choices }
  })
  return changed ? { config, added } : null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const CATEGORIES: readonly string[] = ['mode', 'model', 'model_config', 'thought_level', 'other']

function optionOf(value: unknown): ConfigOption | null {
  if (!isRecord(value)) return null
  const { id, name, description, category, type, choices, idleOnly, defaultValue, indicator } =
    value
  const v = value.value
  if (typeof id !== 'string' || typeof name !== 'string') return null
  if (typeof category !== 'string' || !CATEGORIES.includes(category)) return null
  if (type !== 'select' && type !== 'boolean') return null
  const inherits = typeof defaultValue === 'boolean' || defaultValue === null
  if (
    type === 'select'
      ? typeof v !== 'string'
      : typeof v !== 'boolean' && !(v === 'default' && inherits)
  )
    return null
  const option: ConfigOption = {
    id,
    name,
    category: category as ConfigOption['category'],
    type,
    value: v as string | boolean,
  }
  if (typeof description === 'string') option.description = description
  if (idleOnly === true) option.idleOnly = true
  if (type === 'boolean' && inherits) option.defaultValue = defaultValue
  if (indicator === true) option.indicator = true
  if (Array.isArray(choices)) {
    option.choices = choices.flatMap((c) => {
      if (!isRecord(c) || typeof c.value !== 'string' || typeof c.name !== 'string') return []
      return [
        {
          value: c.value,
          name: c.name,
          ...(typeof c.description === 'string' ? { description: c.description } : {}),
          ...(typeof c.group === 'string' ? { group: c.group } : {}),
          ...(c.older === true ? { older: true as const } : {}),
          ...(c.featured === true ? { featured: true as const } : {}),
          ...(typeof c.shownAs === 'string' ? { shownAs: c.shownAs } : {}),
          ...(typeof c.modelId === 'string' ? { modelId: c.modelId } : {}),
        },
      ]
    })
  }
  return option
}

/** A kept list of model values: strings only, each once, at most `max` of them. */
function modelList(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return []
  const values = value.filter((v): v is string => typeof v === 'string' && v.length > 0)
  return [...new Set(values)].slice(0, max)
}

function slashCommandOf(value: unknown): SlashCommand | null {
  if (!isRecord(value)) return null
  if (typeof value.name !== 'string' || value.name.length === 0) return null
  if (typeof value.description !== 'string') return null
  const kind = value.kind === 'command' || value.kind === 'skill' ? value.kind : undefined
  let source: SlashCommand['source']
  if (isRecord(value.source)) {
    if (value.source.kind === 'user') {
      source = { kind: 'user' }
    } else if (
      value.source.kind === 'plugin' &&
      typeof value.source.id === 'string' &&
      typeof value.source.name === 'string' &&
      typeof value.source.title === 'string'
    ) {
      source = {
        kind: 'plugin',
        id: value.source.id,
        name: value.source.name,
        title: value.source.title,
      }
    } else if (value.source.kind === 'kettu') {
      if (kind === 'skill') return null
      source = { kind: 'kettu' }
    }
  }
  return {
    name: value.name,
    description: value.description,
    ...(typeof value.inputHint === 'string' ? { inputHint: value.inputHint } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(value.stackable === true ? { stackable: true } : {}),
    ...(source !== undefined ? { source } : {}),
  }
}

function slashCommandList(value: unknown): SlashCommand[] {
  if (!Array.isArray(value)) return []
  return value.map(slashCommandOf).filter((entry): entry is SlashCommand => entry !== null)
}

function stringsByAgent(data: unknown): Partial<Record<AgentId, string>> {
  const found: Partial<Record<AgentId, string>> = {}
  if (!isRecord(data)) return found
  for (const agentId of Object.keys(data).filter(isAgentId)) {
    const value = data[agentId]
    if (typeof value === 'string' && value.length > 0) found[agentId] = value
  }
  return found
}

// A cache of what the agents offered: an entry that does not parse is dropped, not the file.
export function parseAgentOptionsFile(data: Record<string, unknown>): AgentOptionsFile | string {
  if (!isRecord(data.agents)) return 'agents is not an object'
  const agents: AgentOptionsFile['agents'] = {}
  for (const agentId of Object.keys(data.agents).filter(isAgentId)) {
    const entry = data.agents[agentId]
    if (!isRecord(entry) || !Array.isArray(entry.config)) continue
    const config = entry.config.map(optionOf).filter((o): o is ConfigOption => o !== null)
    const levels: Record<string, ConfigOption> = {}
    if (isRecord(entry.levels)) {
      for (const [model, option] of Object.entries(entry.levels)) {
        const level = optionOf(option)
        if (level) levels[model] = level
      }
    }
    const speeds: Record<string, ConfigOption> = {}
    if (isRecord(entry.speeds)) {
      for (const [model, option] of Object.entries(entry.speeds)) {
        const speed = optionOf(option)
        if (speed) speeds[model] = speed
      }
    }
    const remembered: Record<string, string | boolean> = {}
    if (isRecord(entry.remembered)) {
      for (const [id, v] of Object.entries(entry.remembered)) {
        if (typeof v === 'string' || typeof v === 'boolean') remembered[id] = v
      }
    }
    const observedAt = typeof entry.observedAt === 'number' ? entry.observedAt : 0
    const defaults: Record<string, Record<string, string | boolean>> = {}
    if (isRecord(entry.defaults)) {
      for (const [folder, values] of Object.entries(entry.defaults)) {
        if (!isRecord(values)) continue
        const kept: Record<string, string | boolean> = {}
        for (const [id, v] of Object.entries(values)) {
          if (typeof v === 'string' || typeof v === 'boolean') kept[id] = v
        }
        defaults[folder] = kept
      }
    }
    const pinned = modelList(entry.pinned, MAX_PINNED_MODELS)
    const recent = modelList(entry.recent, MAX_RECENT_MODELS)
    const newModels = modelList(entry.newModels, MAX_NEW_MODELS)
    const passedModels = modelList(entry.passedModels, MAX_NEW_MODELS)
    // 剔除已出现在 levels / speeds 中的模型，保持持久化数据一致。
    const noLevels = modelList(entry.noLevels, MAX_LEVELS).filter((m) => !(m in levels))
    const noSpeeds = modelList(entry.noSpeeds, MAX_LEVELS).filter((m) => !(m in speeds))
    const rawEntry: AgentOptions = {
      agentId,
      config,
      levels,
      ...(noLevels.length > 0 ? { noLevels } : {}),
      ...(Object.keys(speeds).length > 0 ? { speeds } : {}),
      ...(noSpeeds.length > 0 ? { noSpeeds } : {}),
      remembered,
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
      observedAt,
      ...(entry.provisional === true || config.length === 0 ? { provisional: true } : {}),
      ...(pinned.length > 0 ? { pinned } : {}),
      ...(recent.length > 0 ? { recent } : {}),
      ...(newModels.length > 0 ? { newModels } : {}),
      ...(passedModels.length > 0 ? { passedModels } : {}),
    }
    const sanitized = sanitizeAgentOptionsEntry(rawEntry).entry
    if (sanitized && !holdsNothing(sanitized)) agents[agentId] = sanitized
  }
  const configFingerprints = stringsByAgent(data.configFingerprints)
  const programs = stringsByAgent(data.programs)
  const commands: Partial<Record<AgentId, CachedAgentCommands>> = {}
  if (isRecord(data.commands)) {
    for (const agentId of Object.keys(data.commands).filter(isAgentId)) {
      const entry = data.commands[agentId]
      if (!isRecord(entry)) continue
      const latest = slashCommandList(entry.latest)
      if (latest.length === 0) continue
      const byFolder: Record<string, SlashCommand[]> = {}
      if (isRecord(entry.byFolder)) {
        for (const [folder, rawList] of Object.entries(entry.byFolder)) {
          const parsed = slashCommandList(rawList)
          if (parsed.length > 0) byFolder[folder] = parsed
        }
      }
      const folderKeys = Object.keys(byFolder)
      for (const key of folderKeys.slice(0, Math.max(0, folderKeys.length - MAX_COMMAND_FOLDERS))) {
        delete byFolder[key]
      }
      commands[agentId] = {
        latest,
        ...(Object.keys(byFolder).length > 0 ? { byFolder } : {}),
      }
    }
  }
  return {
    version: 1,
    agents,
    ...(Object.keys(configFingerprints).length > 0 ? { configFingerprints } : {}),
    ...(Object.keys(programs).length > 0 ? { programs } : {}),
    ...(Object.keys(commands).length > 0 ? { commands } : {}),
  }
}

export function agentOptionsFile(userDataPath: string, log: LogFn): JsonFile<AgentOptionsFile> {
  return new JsonFile<AgentOptionsFile>({
    file: path.join(userDataPath, 'state', 'agent-options.json'),
    version: 1,
    migrations: {},
    parse: parseAgentOptionsFile,
    empty: () => ({ version: 1, agents: {} }),
    log,
  })
}
