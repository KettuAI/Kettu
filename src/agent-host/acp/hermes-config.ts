// Hermes Agent model discovery and ACP session model reconciliation.
//
// Hermes stores user-configured models and custom OpenAI/Anthropic-compatible endpoints in
// `config.yaml` under `$HERMES_HOME`, `$HERMES_CONFIG_DIR`, `$HERMES_CONFIG`, or the default
// `~/.hermes/config.yaml` (and `%LOCALAPPDATA%\hermes\config.yaml` on Windows).
// Reading `config.yaml` directly lets Kettu populate the New session model picker and `agents.list`
// without spawning an unprompted `hermes acp` session, while reconciling cleanly with live ACP
// `SessionModelState` (`models`) / `configOptions` when a session opens.

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseYaml } from 'yaml'
import { isKettuManagedModelChoice, isKettuManagedModelValue } from '@shared/agent-providers'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import { getEnv, type Env } from '../find-command'

/** Internal `_meta` key used to carry legacy ACP `result.models` past SDK Zod parsing. */
export const SESSION_MODELS_META = 'sh.kettu/session-models'

/** Options for locating Hermes Agent's `config.yaml` across platforms. */
export interface HermesConfigLocateOptions {
  env?: Env
  getEnv?: (name: string) => string | undefined
  home?: string
  platform?: Platform
  chosen?: string | null
}

/** A single model discovered from Hermes's `config.yaml`. */
export interface HermesConfigModel {
  id: string
  name: string
  group?: string
  description?: string
  default?: boolean
}

/** Parsed result of Hermes's `config.yaml`. */
export interface ParsedHermesConfig {
  defaultModel: string | null
  models: HermesConfigModel[]
  /** The keys of `providers`, by the lowercase name the provider is shown by, where they differ. */
  providerKeys?: ReadonlyMap<string, string>
}

/** Legacy/unstable ACP `SessionModelState` returned by `hermes acp` on session setup. */
export interface HermesSessionModelState {
  currentModelId: string
  availableModels: {
    modelId: string
    name: string
    description?: string
  }[]
}

/** Result of reading Hermes's `config.yaml` from disk. */
export interface HermesConfigReadResult {
  option: ConfigOption | null
  path: string | null
  fingerprint: string
  providerKeys?: ReadonlyMap<string, string>
}

type ConfigChoice = NonNullable<ConfigOption['choices']>[number]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function lookupEnv(
  options: HermesConfigLocateOptions,
  name: string,
  platform: Platform,
): string | null {
  const raw = options.getEnv
    ? options.getEnv(name)
    : options.env
      ? getEnv(options.env, name, platform)
      : getEnv(process.env, name, platform)
  return nonEmptyString(raw)
}

function resolveUserPath(
  raw: string,
  home: string,
  pathApi: typeof path.posix | typeof path.win32,
): string {
  const trimmed = raw.trim()
  if (trimmed === '~') return home
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return pathApi.resolve(home, trimmed.slice(2))
  }
  return pathApi.resolve(home, trimmed)
}

function pushUnique(target: string[], candidate: string): void {
  if (!target.includes(candidate)) target.push(candidate)
}

/**
 * Returns candidate paths for Hermes Agent's `config.yaml` in priority order.
 *
 * Honors `chosen` (if provided), `HERMES_CONFIG` (explicit file path), `HERMES_HOME`, and
 * `HERMES_CONFIG_DIR` before falling back to `~/.hermes/config.yaml` (plus
 * `%LOCALAPPDATA%\hermes\config.yaml` on Windows). Safely handles non-ASCII paths such as
 * `D:\编程AI\hermes-config`.
 */
export function resolveHermesConfigPaths(options: HermesConfigLocateOptions = {}): string[] {
  const platform: Platform = options.platform ?? (process.platform as Platform)
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const home =
    nonEmptyString(options.home) ??
    lookupEnv(options, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ??
    os.homedir()

  const candidates: string[] = []
  const addDir = (dir: string): void => {
    pushUnique(candidates, pathApi.join(dir, 'config.yaml'))
    pushUnique(candidates, pathApi.join(dir, 'config.yml'))
  }

  const chosen = nonEmptyString(options.chosen)
  if (chosen) {
    const resolved = resolveUserPath(chosen, home, pathApi)
    if (/\.ya?ml$/i.test(resolved)) pushUnique(candidates, resolved)
    else addDir(resolved)
    return candidates
  }

  const explicitFile = lookupEnv(options, 'HERMES_CONFIG', platform)
  if (explicitFile) {
    pushUnique(candidates, resolveUserPath(explicitFile, home, pathApi))
    return candidates
  }

  const hermesHome = lookupEnv(options, 'HERMES_HOME', platform)
  if (hermesHome) {
    addDir(resolveUserPath(hermesHome, home, pathApi))
    return candidates
  }

  const hermesConfigDir = lookupEnv(options, 'HERMES_CONFIG_DIR', platform)
  if (hermesConfigDir) {
    addDir(resolveUserPath(hermesConfigDir, home, pathApi))
    return candidates
  }

  addDir(pathApi.join(home, '.hermes'))
  if (platform === 'win32') {
    const localAppData = lookupEnv(options, 'LOCALAPPDATA', platform)
    const winDir = pathApi.join(localAppData ?? pathApi.join(home, 'AppData', 'Local'), 'hermes')
    addDir(winDir)
  }
  return candidates
}

/** Directories and filenames watched for external Hermes `config.yaml` / `config.yml` edits. */
export function hermesConfigWatchTargets(
  options: HermesConfigLocateOptions = {},
): { dir: string; names: string[] }[] {
  const platform: Platform = options.platform ?? (process.platform as Platform)
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const grouped = new Map<string, string[]>()
  for (const file of resolveHermesConfigPaths(options)) {
    const dir = pathApi.dirname(file)
    const name = pathApi.basename(file)
    const names = grouped.get(dir) ?? []
    if (!names.includes(name)) names.push(name)
    grouped.set(dir, names)
  }
  return [...grouped.entries()].map(([dir, names]) => ({ dir, names }))
}

function addModelEntry(
  byId: Map<string, HermesConfigModel>,
  entry: {
    id: string
    name?: string | null
    group?: string | null
    description?: string | null
    isDefault?: boolean
  },
): void {
  const id = entry.id.trim()
  if (!id) return
  const name = nonEmptyString(entry.name) ?? id
  const group = nonEmptyString(entry.group) ?? undefined
  const description = nonEmptyString(entry.description) ?? undefined
  const existing = byId.get(id)
  if (existing) {
    if (existing.name === existing.id && name !== id) existing.name = name
    if (!existing.group && group) existing.group = group
    if (!existing.description && description) existing.description = description
    if (entry.isDefault) existing.default = true
    return
  }
  byId.set(id, {
    id,
    name,
    ...(group ? { group } : {}),
    ...(description ? { description } : {}),
    ...(entry.isDefault ? { default: true } : {}),
  })
}

function collectModelCollection(
  rawModels: unknown,
  byId: Map<string, HermesConfigModel>,
  providerGroup: string | null,
): void {
  if (Array.isArray(rawModels)) {
    for (const item of rawModels) {
      const asString = nonEmptyString(item)
      if (asString) {
        addModelEntry(byId, { id: asString, group: providerGroup })
        continue
      }
      if (!isRecord(item)) continue
      const id =
        nonEmptyString(item.id) ??
        nonEmptyString(item.model) ??
        nonEmptyString(item.model_id) ??
        nonEmptyString(item.modelId) ??
        nonEmptyString(item.value)
      if (!id) continue
      const group =
        providerGroup ?? nonEmptyString(item.provider) ?? nonEmptyString(item.group) ?? null
      const name =
        nonEmptyString(item.display_name) ??
        nonEmptyString(item.displayName) ??
        nonEmptyString(item.name) ??
        nonEmptyString(item.label)
      const description = nonEmptyString(item.description)
      addModelEntry(byId, { id, name, group, description })
    }
    return
  }

  if (isRecord(rawModels)) {
    for (const [rawKey, rawValue] of Object.entries(rawModels)) {
      const key = rawKey.trim()
      if (!key) continue
      if (typeof rawValue === 'string') {
        addModelEntry(byId, { id: key, name: nonEmptyString(rawValue), group: providerGroup })
        continue
      }
      if (isRecord(rawValue)) {
        const id = nonEmptyString(rawValue.id) ?? nonEmptyString(rawValue.model) ?? key
        const group =
          providerGroup ?? nonEmptyString(rawValue.provider) ?? nonEmptyString(rawValue.group)
        const name =
          nonEmptyString(rawValue.display_name) ??
          nonEmptyString(rawValue.displayName) ??
          nonEmptyString(rawValue.name) ??
          nonEmptyString(rawValue.label)
        const description = nonEmptyString(rawValue.description)
        addModelEntry(byId, { id, name, group, description })
        continue
      }
      if (rawValue === null || rawValue === true || rawValue === undefined) {
        addModelEntry(byId, { id: key, group: providerGroup })
      }
    }
  }
}

function collectProviderEntry(
  rawProvider: unknown,
  fallbackName: string | null,
  byId: Map<string, HermesConfigModel>,
  keys: Map<string, string>,
): void {
  if (!isRecord(rawProvider)) return
  if (rawProvider.enabled === false || rawProvider.disabled === true) return

  // Only read non-secret metadata fields; never touch api_key / token / headers / base_url.
  const providerName =
    nonEmptyString(rawProvider.name) ??
    nonEmptyString(rawProvider.display_name) ??
    nonEmptyString(rawProvider.displayName) ??
    nonEmptyString(rawProvider.id) ??
    fallbackName

  // Ignore Kettu's temporary mirrored `providers.kettu` entry so reading a provider-run
  // `HERMES_HOME/config.yaml` never injects bare `group: "kettu"` duplicates.
  if (fallbackName?.toLowerCase() === 'kettu' || providerName?.toLowerCase() === 'kettu') {
    return
  }

  const shown = providerName?.toLowerCase()
  const key = fallbackName?.toLowerCase()
  if (shown && key && shown !== key) keys.set(shown, key)

  collectModelCollection(rawProvider.models, byId, providerName)

  const providerDefault =
    nonEmptyString(rawProvider.default_model) ??
    nonEmptyString(rawProvider.defaultModel) ??
    nonEmptyString(rawProvider.model)
  if (providerDefault) {
    addModelEntry(byId, { id: providerDefault, group: providerName })
  }
}

function collectProviders(
  rawProviders: unknown,
  byId: Map<string, HermesConfigModel>,
  keys: Map<string, string>,
): void {
  if (Array.isArray(rawProviders)) {
    for (const item of rawProviders) {
      collectProviderEntry(item, null, byId, keys)
    }
    return
  }
  if (isRecord(rawProviders)) {
    for (const [key, value] of Object.entries(rawProviders)) {
      collectProviderEntry(value, nonEmptyString(key), byId, keys)
    }
  }
}

function normalizeActiveProvider(raw: unknown): string | null {
  const provider = nonEmptyString(raw)
  if (!provider) return null
  if (provider.toLowerCase() === 'custom' || provider.toLowerCase() === 'auto') return null
  return provider.startsWith('custom:')
    ? nonEmptyString(provider.slice('custom:'.length))
    : provider
}

/**
 * Safely parses Hermes `config.yaml` content and extracts the active default model plus all
 * models declared under `custom_providers`, `providers`, and top-level `models`.
 * Never throws and never extracts credentials (`api_key`, tokens, headers, endpoints).
 */
export function parseHermesConfigYaml(content: string): ParsedHermesConfig {
  const cleaned = content.replace(/^\uFEFF/, '')
  if (cleaned.trim() === '') return { defaultModel: null, models: [] }

  let parsed: unknown
  try {
    parsed = parseYaml(cleaned)
  } catch {
    return { defaultModel: null, models: [] }
  }
  if (!isRecord(parsed)) return { defaultModel: null, models: [] }

  const byId = new Map<string, HermesConfigModel>()
  const keys = new Map<string, string>()

  let defaultModel: string | null = null
  let defaultName: string | null = null
  let defaultGroup: string | null = null
  let defaultDescription: string | null = null

  const rawModel = parsed.model
  if (typeof rawModel === 'string') {
    defaultModel = nonEmptyString(rawModel)
  } else if (isRecord(rawModel)) {
    defaultModel =
      nonEmptyString(rawModel.default) ??
      nonEmptyString(rawModel.id) ??
      nonEmptyString(rawModel.model)
    defaultName =
      nonEmptyString(rawModel.display_name) ??
      nonEmptyString(rawModel.displayName) ??
      nonEmptyString(rawModel.name)
    defaultGroup = normalizeActiveProvider(rawModel.provider)
    defaultDescription = nonEmptyString(rawModel.description)
  }
  if (!defaultModel) {
    defaultModel =
      nonEmptyString(parsed.default_model) ?? nonEmptyString(parsed.defaultModel) ?? null
  }
  if (!defaultGroup) {
    defaultGroup = normalizeActiveProvider(parsed.provider)
  }

  // Skip synthetic Kettu provider defaults written to temporary mirrored `config.yaml` files.
  if (
    defaultGroup?.toLowerCase() === 'kettu' ||
    (defaultModel !== null && isKettuManagedModelValue(defaultModel))
  ) {
    defaultModel = null
    defaultName = null
    defaultGroup = null
    defaultDescription = null
  }

  collectProviders(parsed.custom_providers, byId, keys)
  collectProviders(parsed.providers, byId, keys)
  collectModelCollection(parsed.models, byId, null)

  const providerKeys = keys.size > 0 ? { providerKeys: keys } : {}
  let resolvedDefault = defaultModel
  if (defaultModel) {
    if (byId.has(defaultModel)) {
      addModelEntry(byId, {
        id: defaultModel,
        name: defaultName,
        group: defaultGroup,
        description: defaultDescription,
        isDefault: true,
      })
    } else {
      const prefixedMatch = defaultGroup
        ? [
            `custom:${defaultGroup}:${defaultModel}`,
            `${defaultGroup}/${defaultModel}`,
            `${defaultGroup}:${defaultModel}`,
          ].find((candidate) => byId.has(candidate))
        : undefined
      if (prefixedMatch) {
        resolvedDefault = prefixedMatch
        addModelEntry(byId, { id: prefixedMatch, isDefault: true })
      } else {
        // Place the active configured default first when it is not declared under a provider list.
        const activeEntry: HermesConfigModel = {
          id: defaultModel,
          name: defaultName ?? defaultModel,
          ...(defaultGroup ? { group: defaultGroup } : {}),
          ...(defaultDescription ? { description: defaultDescription } : {}),
          default: true,
        }
        const reordered = new Map<string, HermesConfigModel>([[defaultModel, activeEntry]])
        for (const [id, model] of byId) reordered.set(id, model)
        return { defaultModel: resolvedDefault, models: [...reordered.values()], ...providerKeys }
      }
    }
  }

  return { defaultModel: resolvedDefault, models: [...byId.values()], ...providerKeys }
}

/** Converts parsed Hermes `config.yaml` models into Kettu's standard `model` `ConfigOption`. */
export function hermesModelsConfigOption(parsed: ParsedHermesConfig): ConfigOption | null {
  if (parsed.models.length === 0) return null
  const value =
    (parsed.defaultModel && parsed.models.some((m) => m.id === parsed.defaultModel)
      ? parsed.defaultModel
      : null) ??
    parsed.models.find((m) => m.default)?.id ??
    parsed.models[0]!.id

  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value,
    choices: parsed.models.map((model) => ({
      value: model.id,
      name: model.name,
      ...(model.description ? { description: model.description } : {}),
      ...(model.group ? { group: model.group } : {}),
    })),
  }
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}

/** Lightweight mtime/size fingerprint of Hermes's config candidates for stale-cache detection. */
export async function fingerprintHermesConfig(
  options: HermesConfigLocateOptions = {},
): Promise<string> {
  return (await hermesConfigState(options)).fingerprint
}

/** The fingerprint with the time the file was last changed, 0 without one. */
export async function hermesConfigState(
  options: HermesConfigLocateOptions = {},
): Promise<{ fingerprint: string; mtimeMs: number }> {
  const candidates = resolveHermesConfigPaths(options)
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      return {
        fingerprint: `${candidate}:${info.mtimeMs}:${info.size}`,
        mtimeMs: info.mtimeMs,
      }
    } catch {
      continue
    }
  }
  return { fingerprint: `missing:${candidates[0] ?? ''}`, mtimeMs: 0 }
}

/**
 * Reads Hermes's `config.yaml` from disk and builds a `model` `ConfigOption`.
 * Never throws on missing, unreadable, or malformed configuration files.
 */
export async function readHermesConfigOption(
  options: HermesConfigLocateOptions = {},
): Promise<HermesConfigReadResult> {
  const candidates = resolveHermesConfigPaths(options)
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      const content = await readFile(candidate, 'utf8')
      const parsed = parseHermesConfigYaml(content)
      return {
        option: hermesModelsConfigOption(parsed),
        path: candidate,
        fingerprint: `${candidate}:${info.mtimeMs}:${info.size}`,
        ...(parsed.providerKeys ? { providerKeys: parsed.providerKeys } : {}),
      }
    } catch (error) {
      if (isMissingFsError(error)) continue
      return {
        option: null,
        path: candidate,
        fingerprint: `error:${candidate}`,
      }
    }
  }
  return {
    option: null,
    path: null,
    fingerprint: `missing:${candidates[0] ?? ''}`,
  }
}

/** Parses an ACP `SessionModelState` (`models` field on `session/new` / `load` / `resume`). */
export function readHermesSessionModelState(raw: unknown): HermesSessionModelState | null {
  if (!isRecord(raw)) return null
  const currentModelId =
    nonEmptyString(raw.currentModelId) ?? nonEmptyString(raw.current_model_id) ?? ''
  const rawModels = Array.isArray(raw.availableModels)
    ? raw.availableModels
    : Array.isArray(raw.available_models)
      ? raw.available_models
      : []

  const seen = new Set<string>()
  const availableModels: HermesSessionModelState['availableModels'] = []
  for (const item of rawModels) {
    if (typeof item === 'string') {
      const modelId = nonEmptyString(item)
      if (!modelId || seen.has(modelId)) continue
      seen.add(modelId)
      availableModels.push({ modelId, name: modelId })
      continue
    }
    if (!isRecord(item)) continue
    const modelId =
      nonEmptyString(item.modelId) ?? nonEmptyString(item.model_id) ?? nonEmptyString(item.id)
    if (!modelId || seen.has(modelId)) continue
    seen.add(modelId)
    const name = nonEmptyString(item.name) ?? modelId
    const description = nonEmptyString(item.description)
    availableModels.push({
      modelId,
      name,
      ...(description ? { description } : {}),
    })
  }

  if (!currentModelId && availableModels.length === 0) return null
  return {
    currentModelId: currentModelId || availableModels[0]!.modelId,
    availableModels,
  }
}

/** Converts a live ACP `SessionModelState` into a standard `model` `ConfigOption`. */
export function sessionModelStateConfigOption(
  state: HermesSessionModelState | null,
): ConfigOption | null {
  if (!state) return null
  const choices: ConfigChoice[] = state.availableModels.map((model) => ({
    value: model.modelId,
    name: model.name,
    ...(model.description ? { description: model.description } : {}),
  }))
  if (state.currentModelId && !choices.some((c) => c.value === state.currentModelId)) {
    choices.unshift({ value: state.currentModelId, name: state.currentModelId })
  }
  if (choices.length === 0) return null
  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: state.currentModelId || choices[0]!.value,
    choices,
  }
}

function customProviderModelParts(value: string): { group: string; id: string } | null {
  if (!value.toLowerCase().startsWith('custom:')) return null
  const rest = value.slice('custom:'.length)
  const colon = rest.indexOf(':')
  if (colon <= 0 || colon === rest.length - 1) return null
  const group = rest.slice(0, colon).trim().toLowerCase()
  const id = rest.slice(colon + 1).trim()
  return group && id ? { group, id } : null
}

/**
 * Merges a live ACP session's `ConfigOption[]` with Hermes's `config.yaml`-discovered `model`
 * option:
 * - Live ACP `currentValue` / `currentModelId` and live choice ordering remain authoritative.
 * - Live choices are enriched with provider `group` (and friendly display names when live only
 *   returned raw IDs) from `config.yaml`, matching both exact values and `custom:<group>:<id>`
 *   live entries so bare duplicates are never appended.
 * - Synthetic Kettu provider choices (`custom:kettu:*` / `group: "kettu"`) from a mirrored
 *   `config.yaml` are never merged into the model list.
 * - Configured models not already present in the live ACP list are appended without duplicates.
 * - If the live ACP session omitted a `model` option altogether, the `config.yaml` option is added.
 */
export function mergeHermesModelConfig(
  liveConfig: readonly ConfigOption[],
  configModelOption: ConfigOption | null,
  providerKeys?: ReadonlyMap<string, string>,
): ConfigOption[] {
  if (
    !configModelOption ||
    configModelOption.type !== 'select' ||
    !configModelOption.choices?.length
  ) {
    return [...liveConfig]
  }

  const configChoices = configModelOption.choices.filter(
    (choice) => !isKettuManagedModelChoice(choice),
  )
  if (configChoices.length === 0) {
    return [...liveConfig]
  }

  const modelIndex = liveConfig.findIndex(
    (option) => option.type === 'select' && (option.category === 'model' || option.id === 'model'),
  )
  if (modelIndex < 0) {
    const fallbackValue =
      typeof configModelOption.value === 'string' &&
      configChoices.some((choice) => choice.value === configModelOption.value)
        ? configModelOption.value
        : configChoices[0]!.value
    return [...liveConfig, { ...configModelOption, value: fallbackValue, choices: configChoices }]
  }

  const liveModel = liveConfig[modelIndex]!
  const configByValue = new Map<string, ConfigChoice>()
  const configByGroupAndId = new Map<string, ConfigChoice>()
  for (const choice of configChoices) {
    configByValue.set(choice.value, choice)
    if (choice.group) {
      const shown = choice.group.trim().toLowerCase()
      // Hermes names a provider in a model's id by its key, or by its name with dashes for spaces.
      for (const group of [shown, shown.replace(/\s+/g, '-'), providerKeys?.get(shown)]) {
        if (group) configByGroupAndId.set(`${group}\0${choice.value}`, choice)
      }
    }
  }

  const seen = new Set<string>()
  const matchedConfigChoices = new Set<ConfigChoice>()
  const mergedChoices: ConfigChoice[] = []
  for (const choice of liveModel.choices ?? []) {
    if (seen.has(choice.value)) continue
    seen.add(choice.value)
    const parts = customProviderModelParts(choice.value)
    const fromConfig =
      configByValue.get(choice.value) ??
      (parts ? configByGroupAndId.get(`${parts.group}\0${parts.id}`) : undefined)
    if (fromConfig) matchedConfigChoices.add(fromConfig)
    mergedChoices.push({
      ...choice,
      name:
        fromConfig && choice.name === choice.value && fromConfig.name !== fromConfig.value
          ? fromConfig.name
          : choice.name,
      ...(choice.group ? {} : fromConfig?.group ? { group: fromConfig.group } : {}),
      ...(choice.description
        ? {}
        : fromConfig?.description
          ? { description: fromConfig.description }
          : {}),
    })
  }
  for (const choice of configChoices) {
    if (seen.has(choice.value) || matchedConfigChoices.has(choice)) continue
    seen.add(choice.value)
    mergedChoices.push(choice)
  }

  const liveValue =
    typeof liveModel.value === 'string' && liveModel.value.trim() !== ''
      ? liveModel.value
      : typeof configModelOption.value === 'string' &&
          mergedChoices.some((choice) => choice.value === configModelOption.value)
        ? configModelOption.value
        : (mergedChoices[0]?.value ?? '')

  const mergedModel: ConfigOption = {
    ...liveModel,
    value: liveValue,
    choices: mergedChoices,
  }
  return liveConfig.map((option, index) => (index === modelIndex ? mergedModel : option))
}

/** Updates a session's model `ConfigOption` to reflect a successful `session/set_model` call. */
export function withModelChoiceValue(
  config: readonly ConfigOption[],
  optionId: string,
  modelId: string,
): ConfigOption[] {
  const index = config.findIndex(
    (option) =>
      option.type === 'select' &&
      (option.id === optionId || option.category === 'model' || option.id === 'model'),
  )
  if (index < 0) {
    return [
      ...config,
      {
        id: optionId || 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: modelId,
        choices: [{ value: modelId, name: modelId }],
      },
    ]
  }
  const target = config[index]!
  const choices = target.choices ?? []
  const nextChoices = choices.some((choice) => choice.value === modelId)
    ? choices
    : [...choices, { value: modelId, name: modelId }]
  const updated: ConfigOption = {
    ...target,
    value: modelId,
    choices: nextChoices,
  }
  return config.map((option, i) => (i === index ? updated : option))
}
