// Factory Droid settings discovery, no-plan customModels option synthesis, and live ACP session
// model reconciliation.
//
// Factory Droid stores user custom models and session defaults in `.factory/settings.json` under
// `%USERPROFILE%\.factory\settings.json` on Windows and `~/.factory/settings.json` on POSIX.
// When no Factory subscription plan is active, reading `settings.json` directly populates Kettu's
// model picker and filters live ACP session model lists down to the user's `customModels`.

import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { isKettuManagedModelChoice, isKettuManagedModelValue } from '@shared/agent-providers'
import { addLogSecret } from '@shared/log/process-log'
import { DROID_MODE_OPTION_ID } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import type { ConfigOption } from '@shared/thread'
import type { SessionOptions } from '../connection'
import { getEnv, type Env } from '../find-command'
import { mergeConfig } from '../session-updates'
import { modeLabel } from '../started-mode'

const DROID_MODES = ['normal', 'auto-low', 'auto-medium', 'spec', 'auto-high'] as const
const DROID_MODE_SET: ReadonlySet<string> = new Set(DROID_MODES)

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: 'Off',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

const ANTHROPIC_DEFAULT_EFFORTS = ['off', 'low', 'medium', 'high', 'max'] as const
const OPENAI_DEFAULT_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const

type ConfigChoice = NonNullable<ConfigOption['choices']>[number]

export interface DroidConfigLocateOptions {
  env?: Env
  getEnv?: (name: string) => string | undefined
  home?: string
  platform?: Platform
  chosen?: string | null
}

export type DroidCustomProvider = 'anthropic' | 'openai' | 'generic-chat-completion-api'

export interface DroidCustomModel {
  id: string
  model: string
  displayName: string
  provider: DroidCustomProvider
  baseUrl: string | null
  hostLabel: string | null
  maxOutputTokens: number | null
  maxContextLimit: number | null
  noImageSupport: boolean
  reasoningEffort: string | null
  supportedReasoningEfforts: readonly string[] | null
}

export interface DroidDiscoveredModelEntry extends DroidCustomModel {
  index: number
  authMode: 'bearer' | 'x-api-key' | null
  apiKey: string | null
  apiKeyEnvVar: string | null
  headers: Record<string, string>
}

export interface ParsedDroidSettings {
  customModels: DroidCustomModel[]
  defaultModel: string | null
  defaultReasoningEffort: string | null
  defaultAutonomyMode: string | null
  modelFavorites: string[]
}

export interface DroidSettingsReadResult {
  settings: ParsedDroidSettings
  path: string | null
  fingerprint: string
  exists: boolean
  mtimeMs: number
}

export interface DroidSettingsSecretReadResult extends DroidSettingsReadResult {
  entries: DroidDiscoveredModelEntry[]
}

export interface DroidBuiltOptions {
  config: ConfigOption[]
  modelLevels: Record<string, ConfigOption | null>
  favoriteModels: string[]
}

export interface DroidSessionHooks {
  readonly env?: Env
  readonly home?: string
  readonly platform?: Platform
  hasDroidPlan?: () => boolean | null
  droidConfigOptions?: () => DroidConfigLocateOptions
  log: (level: 'info' | 'warn' | 'error', message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const num = Number(value.trim())
    return Number.isSafeInteger(num) && num > 0 ? num : null
  }
  return null
}

function lookupEnv(
  options: DroidConfigLocateOptions,
  name: string,
  platform: Platform,
): string | null {
  const hasExplicitEnv = options.getEnv !== undefined || options.env !== undefined
  const raw = options.getEnv
    ? options.getEnv(name)
    : options.env
      ? getEnv(options.env, name, platform)
      : !options.home && !hasExplicitEnv
        ? getEnv(process.env, name, platform)
        : undefined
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
 * Resolves candidate paths for Factory Droid's `.factory/settings.json` across platforms.
 * Honors `chosen` (if set), else `%USERPROFILE%\.factory\settings.json` on Windows and
 * `$HOME/.factory/settings.json` on POSIX.
 */
export function resolveDroidSettingsPaths(options: DroidConfigLocateOptions = {}): string[] {
  const platform: Platform = options.platform ?? (process.platform as Platform)
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const home =
    nonEmptyString(options.home) ??
    lookupEnv(options, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ??
    os.homedir()

  const candidates: string[] = []
  const chosen = nonEmptyString(options.chosen)
  if (chosen) {
    const resolved = resolveUserPath(chosen, home, pathApi)
    if (/\.jsonc?$/i.test(resolved)) {
      pushUnique(candidates, resolved)
    } else {
      pushUnique(candidates, pathApi.join(resolved, 'settings.json'))
    }
    return candidates
  }

  pushUnique(candidates, pathApi.join(home, '.factory', 'settings.json'))
  return candidates
}

/** Primary `.factory/settings.json` path for the given environment and platform. */
export function resolveDroidSettingsPath(options: DroidConfigLocateOptions = {}): string {
  return resolveDroidSettingsPaths(options)[0]!
}

/** Directory watch targets for external edits to Factory Droid's `.factory/settings.json`. */
export function droidConfigWatchTargets(
  options: DroidConfigLocateOptions = {},
): { dir: string; names: string[] }[] {
  const platform: Platform = options.platform ?? (process.platform as Platform)
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const grouped = new Map<string, string[]>()
  for (const file of resolveDroidSettingsPaths(options)) {
    const dir = pathApi.dirname(file)
    const name = pathApi.basename(file)
    const names = grouped.get(dir) ?? []
    if (!names.includes(name)) names.push(name)
    grouped.set(dir, names)
  }
  return [...grouped.entries()].map(([dir, names]) => ({ dir, names }))
}

/** True when `rawUrl` points directly at Factory's own official API service. */
export function isOfficialFactoryEndpoint(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl.trim()).hostname.toLowerCase()
    return host === 'factory.ai' || host.endsWith('.factory.ai')
  } catch {
    return false
  }
}

function extractHostLabel(rawUrl: string | null): string | null {
  if (!rawUrl) return null
  try {
    return new URL(rawUrl).host || null
  } catch {
    return null
  }
}

function normalizeDroidProvider(raw: unknown): DroidCustomProvider {
  const value = nonEmptyString(raw)?.toLowerCase()
  if (value === 'anthropic') return 'anthropic'
  if (value === 'openai' || value === 'responses') return 'openai'
  return 'generic-chat-completion-api'
}

function normalizeAutonomyMode(raw: unknown): string | null {
  const value = nonEmptyString(raw)?.toLowerCase()
  if (!value) return null
  if (value === 'default') return 'normal'
  return DROID_MODE_SET.has(value) ? value : null
}

function extractConfiguredReasoningEffort(entry: Record<string, unknown>): string | null {
  const direct = nonEmptyString(entry.reasoningEffort) ?? nonEmptyString(entry.reasoning_effort)
  if (direct) return direct.toLowerCase()
  const extraArgs = isRecord(entry.extraArgs) ? entry.extraArgs : null
  if (!extraArgs) return null
  const reasoning = isRecord(extraArgs.reasoning) ? extraArgs.reasoning : null
  const nested =
    nonEmptyString(reasoning?.effort) ??
    nonEmptyString(extraArgs.reasoning_effort) ??
    nonEmptyString(extraArgs.reasoningEffort)
  return nested ? nested.toLowerCase() : null
}

function extractSupportedEfforts(entry: Record<string, unknown>): readonly string[] | null {
  const raw = entry.supportedReasoningEfforts
  if (!Array.isArray(raw)) return null
  const seen = new Set<string>()
  const list: string[] = []
  for (const item of raw) {
    const value = nonEmptyString(item)?.toLowerCase()
    if (value && !seen.has(value)) {
      seen.add(value)
      list.push(value)
    }
  }
  return list
}

function readHeadersRecord(
  entry: Record<string, unknown>,
  options: DroidConfigLocateOptions,
  platform: Platform,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const field of [entry.extraHeaders, entry.headers, entry.customHeaders]) {
    if (!isRecord(field)) continue
    for (const [k, v] of Object.entries(field)) {
      const key = k.trim()
      const rawVal = nonEmptyString(v)
      if (!key || !rawVal) continue
      const { apiKey: resolved, apiKeyEnvVar } = resolveApiKeyValue(rawVal, options, platform)
      const val = apiKeyEnvVar ? resolved : rawVal
      if (val) {
        addLogSecret(val)
        out[key] = val
      }
    }
  }
  return out
}

function resolveApiKeyValue(
  rawApiKey: string | null,
  options: DroidConfigLocateOptions,
  platform: Platform,
): { apiKey: string | null; apiKeyEnvVar: string | null } {
  if (!rawApiKey) return { apiKey: null, apiKeyEnvVar: null }
  const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(rawApiKey)
  const plain = !braced ? /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(rawApiKey) : null
  const envVar = braced?.[1] ?? plain?.[1] ?? null
  if (envVar) {
    const resolved = lookupEnv(options, envVar, platform)
    if (resolved) addLogSecret(resolved)
    return { apiKey: resolved, apiKeyEnvVar: envVar }
  }
  addLogSecret(rawApiKey)
  return { apiKey: rawApiKey, apiKeyEnvVar: null }
}

function emptyParsedDroidSettings(): ParsedDroidSettings {
  return {
    customModels: [],
    defaultModel: null,
    defaultReasoningEffort: null,
    defaultAutonomyMode: null,
    modelFavorites: [],
  }
}

function parseDroidSettingsInternal(
  content: string,
  options: DroidConfigLocateOptions = {},
): { settings: ParsedDroidSettings; entries: DroidDiscoveredModelEntry[] } {
  const cleaned = content.replace(/^\uFEFF/, '')
  if (cleaned.trim() === '') {
    return { settings: emptyParsedDroidSettings(), entries: [] }
  }

  const errors: ParseError[] = []
  const parsed: unknown = parseJsonc(cleaned, errors, { allowTrailingComma: true })
  if (errors.length > 0 || !isRecord(parsed)) {
    return { settings: emptyParsedDroidSettings(), entries: [] }
  }

  const platform: Platform = options.platform ?? (process.platform as Platform)
  const sessionDefaults = isRecord(parsed.sessionDefaultSettings)
    ? parsed.sessionDefaultSettings
    : null

  const rawDefaultModel =
    nonEmptyString(sessionDefaults?.model) ?? nonEmptyString(parsed.model) ?? null
  const defaultModel =
    rawDefaultModel && !isKettuManagedModelValue(rawDefaultModel) ? rawDefaultModel : null

  const defaultReasoningEffort =
    (
      nonEmptyString(sessionDefaults?.reasoningEffort) ??
      nonEmptyString(sessionDefaults?.reasoning_effort) ??
      nonEmptyString(parsed.reasoningEffort)
    )?.toLowerCase() ?? null

  const defaultAutonomyMode =
    normalizeAutonomyMode(sessionDefaults?.autonomyMode) ??
    normalizeAutonomyMode(sessionDefaults?.autonomyLevel) ??
    normalizeAutonomyMode(parsed.autonomyMode) ??
    normalizeAutonomyMode(parsed.autonomyLevel)

  const modelFavorites: string[] = []
  if (Array.isArray(parsed.modelFavorites)) {
    for (const item of parsed.modelFavorites) {
      const fav = nonEmptyString(item)
      if (fav && !isKettuManagedModelValue(fav) && !modelFavorites.includes(fav)) {
        modelFavorites.push(fav)
      }
    }
  }

  const customModels: DroidCustomModel[] = []
  const entries: DroidDiscoveredModelEntry[] = []
  const seenIds = new Set<string>()
  const rawList = Array.isArray(parsed.customModels) ? parsed.customModels : []

  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i]
    if (!isRecord(item)) continue
    if (item.enabled === false || item.disabled === true) continue

    const rawId = nonEmptyString(item.id)
    const rawModel = nonEmptyString(item.model)
    if (!rawId && !rawModel) continue

    const model = rawModel ?? rawId!.replace(/^custom:/i, '')
    const id = rawId ?? (model.startsWith('custom:') ? model : `custom:${model}`)
    if (isKettuManagedModelValue(id) || isKettuManagedModelValue(model)) continue
    if (seenIds.has(id)) continue
    seenIds.add(id)

    const displayName =
      nonEmptyString(item.displayName) ??
      nonEmptyString(item.display_name) ??
      nonEmptyString(item.name) ??
      model
    const provider = normalizeDroidProvider(item.provider)
    const baseUrl = nonEmptyString(item.baseUrl) ?? nonEmptyString(item.base_url)
    const hostLabel = extractHostLabel(baseUrl)
    const maxOutputTokens = positiveInt(item.maxOutputTokens) ?? positiveInt(item.maxTokens)
    const maxContextLimit =
      positiveInt(item.maxContextLimit) ??
      positiveInt(item.contextWindow) ??
      positiveInt(item.maxInputTokens)
    const noImageSupport = item.noImageSupport === true
    const reasoningEffort = extractConfiguredReasoningEffort(item)
    const supportedReasoningEfforts = extractSupportedEfforts(item)

    const rawAuthMode = nonEmptyString(item.authMode)?.toLowerCase()
    const authMode: 'bearer' | 'x-api-key' | null =
      rawAuthMode === 'bearer' ? 'bearer' : rawAuthMode === 'x-api-key' ? 'x-api-key' : null
    const rawApiKey = nonEmptyString(item.apiKey) ?? nonEmptyString(item.api_key)
    const { apiKey, apiKeyEnvVar } = resolveApiKeyValue(rawApiKey, options, platform)
    const headers = readHeadersRecord(item, options, platform)

    const publicModel: DroidCustomModel = {
      id,
      model,
      displayName,
      provider,
      baseUrl,
      hostLabel,
      maxOutputTokens,
      maxContextLimit,
      noImageSupport,
      reasoningEffort,
      supportedReasoningEfforts,
    }
    customModels.push(publicModel)
    entries.push({
      ...publicModel,
      index: positiveInt(item.index) ?? i,
      authMode,
      apiKey,
      apiKeyEnvVar,
      headers,
    })
  }

  return {
    settings: {
      customModels,
      defaultModel,
      defaultReasoningEffort,
      defaultAutonomyMode,
      modelFavorites,
    },
    entries,
  }
}

/**
 * Safely parses Factory Droid `.factory/settings.json` text into non-secret model and session
 * default metadata. Registers any encountered credentials with `addLogSecret` and never throws.
 */
export function parseDroidSettingsContent(
  content: string,
  options: DroidConfigLocateOptions = {},
): ParsedDroidSettings {
  return parseDroidSettingsInternal(content, options).settings
}

function isMissingFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR'
}

/** Lightweight mtime/size state of Factory Droid's `.factory/settings.json`. */
export async function droidSettingsState(
  options: DroidConfigLocateOptions = {},
): Promise<{ fingerprint: string; mtimeMs: number; exists: boolean; path: string | null }> {
  const candidates = resolveDroidSettingsPaths(options)
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      return {
        fingerprint: `droid:${candidate}:${info.mtimeMs}:${info.size}`,
        mtimeMs: info.mtimeMs,
        exists: true,
        path: candidate,
      }
    } catch {
      continue
    }
  }
  return {
    fingerprint: `droid:missing:${candidates[0] ?? ''}`,
    mtimeMs: 0,
    exists: false,
    path: null,
  }
}

/** Lightweight mtime/size fingerprint of Factory Droid's `.factory/settings.json`. */
export async function fingerprintDroidSettings(
  options: DroidConfigLocateOptions = {},
): Promise<string> {
  return (await droidSettingsState(options)).fingerprint
}

/** Reads Factory Droid's `.factory/settings.json` from disk without exposing raw credentials. */
export async function readDroidSettings(
  options: DroidConfigLocateOptions = {},
): Promise<DroidSettingsReadResult> {
  const full = await readDroidSettingsWithSecrets(options)
  return {
    settings: full.settings,
    path: full.path,
    fingerprint: full.fingerprint,
    exists: full.exists,
    mtimeMs: full.mtimeMs,
  }
}

/**
 * Reads Factory Droid's `.factory/settings.json` including resolved credentials exclusively for
 * host-side provider discovery and encrypted library import. Never throws on missing/invalid files.
 */
export async function readDroidSettingsWithSecrets(
  options: DroidConfigLocateOptions = {},
): Promise<DroidSettingsSecretReadResult> {
  const candidates = resolveDroidSettingsPaths(options)
  for (const candidate of candidates) {
    try {
      const info = await stat(candidate)
      if (!info.isFile()) continue
      const content = await readFile(candidate, 'utf8')
      const { settings, entries } = parseDroidSettingsInternal(content, options)
      return {
        settings,
        entries,
        path: candidate,
        fingerprint: `droid:${candidate}:${info.mtimeMs}:${info.size}`,
        exists: true,
        mtimeMs: info.mtimeMs,
      }
    } catch (error) {
      if (isMissingFsError(error)) continue
      return {
        settings: emptyParsedDroidSettings(),
        entries: [],
        path: candidate,
        fingerprint: `droid:error:${candidate}`,
        exists: false,
        mtimeMs: 0,
      }
    }
  }
  return {
    settings: emptyParsedDroidSettings(),
    entries: [],
    path: null,
    fingerprint: `droid:missing:${candidates[0] ?? ''}`,
    exists: false,
    mtimeMs: 0,
  }
}

function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1)
}

function buildEffortOptionForCustomModel(
  model: DroidCustomModel,
  sessionDefaultEffort: string | null,
): ConfigOption | null {
  if (model.supportedReasoningEfforts && model.supportedReasoningEfforts.length === 0) {
    return null
  }
  const baseLevels: string[] = model.supportedReasoningEfforts
    ? [...model.supportedReasoningEfforts]
    : model.provider === 'anthropic'
      ? [...ANTHROPIC_DEFAULT_EFFORTS]
      : [...OPENAI_DEFAULT_EFFORTS]

  const preferred = model.reasoningEffort ?? sessionDefaultEffort
  if (preferred && !baseLevels.includes(preferred) && !model.supportedReasoningEfforts) {
    baseLevels.push(preferred)
  }
  if (baseLevels.length === 0) return null

  const value =
    (model.reasoningEffort && baseLevels.includes(model.reasoningEffort)
      ? model.reasoningEffort
      : null) ??
    (sessionDefaultEffort && baseLevels.includes(sessionDefaultEffort)
      ? sessionDefaultEffort
      : null) ??
    (baseLevels.includes('high') ? 'high' : baseLevels[0]!)

  return {
    id: 'reasoning_effort',
    name: 'Reasoning Effort',
    category: 'thought_level',
    type: 'select',
    value,
    choices: baseLevels.map((level) => ({
      value: level,
      name: effortLabel(level),
    })),
  }
}

function toCustomModelChoice(model: DroidCustomModel): ConfigChoice {
  const description =
    model.hostLabel && model.model !== model.displayName
      ? `${model.model} \u00b7 ${model.hostLabel}`
      : (model.hostLabel ?? (model.model !== model.displayName ? model.model : undefined))
  return {
    value: model.id,
    name: model.displayName,
    modelId: model.model,
    ...(description ? { description } : {}),
  }
}

function resolvePreferredCustomModelId(
  customModels: readonly DroidCustomModel[],
  defaultModel: string | null,
): string {
  if (defaultModel) {
    const exact = customModels.find((m) => m.id === defaultModel)
    if (exact) return exact.id
    const byModel = customModels.find((m) => m.model === defaultModel)
    if (byModel) return byModel.id
  }
  return customModels[0]!.id
}

/**
 * Synthesizes Kettu's `ConfigOption[]` (`autonomy_level`, `model`, and active `reasoning_effort`),
 * per-model `modelLevels`, and `favoriteModels` from Droid's `customModels` when no plan is active.
 */
export function buildDroidCustomModelsOptions(
  settings: ParsedDroidSettings,
): DroidBuiltOptions | null {
  const { customModels } = settings
  if (customModels.length === 0) return null

  const activeModelId = resolvePreferredCustomModelId(customModels, settings.defaultModel)
  const modelLevels: Record<string, ConfigOption | null> = {}
  for (const model of customModels) {
    modelLevels[model.id] = buildEffortOptionForCustomModel(model, settings.defaultReasoningEffort)
  }

  const autonomyValue = settings.defaultAutonomyMode ?? 'normal'
  const modeOption: ConfigOption = {
    id: DROID_MODE_OPTION_ID,
    name: 'Autonomy Level',
    category: 'mode',
    type: 'select',
    value: DROID_MODE_SET.has(autonomyValue) ? autonomyValue : 'normal',
    choices: DROID_MODES.map((mode) => {
      const label = modeLabel('droid', mode)
      return {
        value: mode,
        name: label.name,
        ...(label.description ? { description: label.description } : {}),
      }
    }),
  }

  const modelOption: ConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    value: activeModelId,
    choices: customModels.map(toCustomModelChoice),
  }

  const activeEffort = modelLevels[activeModelId] ?? null
  const config: ConfigOption[] = activeEffort
    ? [modeOption, modelOption, activeEffort]
    : [modeOption, modelOption]

  const customIdSet = new Set(customModels.map((m) => m.id))
  const favoriteModels = settings.modelFavorites.filter((id) => customIdSet.has(id))

  return { config, modelLevels, favoriteModels }
}

/**
 * Extracts per-model `reasoning_effort` `ConfigOption | null` entries from raw ACP `configOptions`
 * `_meta.factory.supportedReasoningEfforts` metadata when Droid advertises them.
 */
export function extractDroidFactoryModelLevels(
  rawConfigOptions: unknown,
  allowedModelIds?: ReadonlySet<string>,
): Record<string, ConfigOption | null> | undefined {
  if (!Array.isArray(rawConfigOptions)) return undefined
  const levels: Record<string, ConfigOption | null> = {}

  const visitChoice = (item: unknown): void => {
    if (!isRecord(item)) return
    if (Array.isArray(item.options)) {
      for (const nested of item.options) visitChoice(nested)
      return
    }
    const value = nonEmptyString(item.value)
    if (!value || isKettuManagedModelValue(value)) return
    if (allowedModelIds && !allowedModelIds.has(value)) return
    const meta = isRecord(item._meta) ? item._meta : null
    const factory = isRecord(meta?.factory) ? meta.factory : null
    if (!factory || !Array.isArray(factory.supportedReasoningEfforts)) return

    const efforts: string[] = []
    for (const rawEffort of factory.supportedReasoningEfforts) {
      const effort = nonEmptyString(rawEffort)?.toLowerCase()
      if (effort && !efforts.includes(effort)) efforts.push(effort)
    }
    if (efforts.length === 0) {
      levels[value] = null
      return
    }
    const defaultEffort = nonEmptyString(factory.defaultReasoningEffort)?.toLowerCase()
    const selected = defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : efforts[0]!
    levels[value] = {
      id: 'reasoning_effort',
      name: 'Reasoning Effort',
      category: 'thought_level',
      type: 'select',
      value: selected,
      choices: efforts.map((effort) => ({
        value: effort,
        name: effortLabel(effort),
      })),
    }
  }

  for (const rawOption of rawConfigOptions) {
    if (!isRecord(rawOption)) continue
    const id = nonEmptyString(rawOption.id) ?? nonEmptyString(rawOption.configId)
    const category = nonEmptyString(rawOption.category)
    if (category !== 'model' && id !== 'model') continue
    if (Array.isArray(rawOption.options)) {
      for (const item of rawOption.options) visitChoice(item)
    }
  }

  return Object.keys(levels).length > 0 ? levels : undefined
}

/**
 * Filters a live ACP session's `ConfigOption[]` down to the user's configured `customModels` when
 * Factory Droid has no active subscription plan, returning `switchToModel` when the live session
 * started on an unusable Factory plan-only model.
 */
export function reconcileDroidNoPlanSessionConfig(
  liveConfig: readonly ConfigOption[],
  settings: ParsedDroidSettings,
  options?: { preserveUnmatchedValue?: boolean },
): { config: ConfigOption[]; switchToModel: string | null; modelOptionId: string } {
  if (settings.customModels.length === 0) {
    return { config: [...liveConfig], switchToModel: null, modelOptionId: 'model' }
  }

  const byId = new Map(settings.customModels.map((m) => [m.id, m]))
  const modelIndex = liveConfig.findIndex(
    (opt) => opt.type === 'select' && (opt.category === 'model' || opt.id === 'model'),
  )

  if (modelIndex < 0) {
    const built = buildDroidCustomModelsOptions(settings)
    if (!built) return { config: [...liveConfig], switchToModel: null, modelOptionId: 'model' }
    const modelOpt = built.config.find((opt) => opt.category === 'model')!
    const next = [...liveConfig, modelOpt]
    if (!next.some((opt) => opt.category === 'thought_level')) {
      const effort = built.modelLevels[String(modelOpt.value)]
      if (effort) next.push(effort)
    }
    return { config: next, switchToModel: null, modelOptionId: modelOpt.id }
  }

  const liveModel = liveConfig[modelIndex]!
  const seen = new Set<string>()
  const choices: ConfigChoice[] = []

  for (const choice of liveModel.choices ?? []) {
    if (isKettuManagedModelChoice(choice)) continue
    const configured = byId.get(choice.value)
    if (!configured) continue
    seen.add(choice.value)
    const enriched = toCustomModelChoice(configured)
    choices.push({
      ...choice,
      name: enriched.name,
      modelId: enriched.modelId,
      ...(enriched.description ? { description: enriched.description } : {}),
    })
  }

  for (const model of settings.customModels) {
    if (seen.has(model.id)) continue
    seen.add(model.id)
    choices.push(toCustomModelChoice(model))
  }

  const liveValue = typeof liveModel.value === 'string' ? liveModel.value : ''
  const keepsLive = choices.some((c) => c.value === liveValue)
  const preferredModel = resolvePreferredCustomModelId(settings.customModels, settings.defaultModel)
  const switchToModel = keepsLive ? null : preferredModel
  const effectiveValue =
    keepsLive || (options?.preserveUnmatchedValue === true && liveValue !== '')
      ? liveValue
      : preferredModel

  const next = liveConfig.map((opt, idx) =>
    idx === modelIndex ? { ...liveModel, value: effectiveValue, choices } : opt,
  )

  if (!next.some((opt) => opt.category === 'thought_level')) {
    const targetCustom = byId.get(keepsLive ? liveValue : preferredModel)
    const effort = targetCustom
      ? buildEffortOptionForCustomModel(targetCustom, settings.defaultReasoningEffort)
      : null
    if (effort) next.push(effort)
  }

  return { config: next, switchToModel, modelOptionId: liveModel.id }
}

/**
 * Per-connection Droid no-plan config reconciler shared across ACP v1 and ACP v2 connections.
 * Inactive when `hasDroidPlan` is omitted, unknown (`null`), or returns `true`, or during Kettu
 * provider-run launches.
 */
export class DroidSessionConfig {
  private cachedSettings: ParsedDroidSettings | null = null
  private providerSessionIds = new Set<string>()

  constructor(private readonly getHooks: () => DroidSessionHooks) {}

  private get noPlanActive(): boolean {
    return this.getHooks().hasDroidPlan?.() === false
  }

  filter(mapped: ConfigOption[], sessionId?: string): ConfigOption[] {
    if (!this.noPlanActive || !this.cachedSettings) return mapped
    if (sessionId && this.providerSessionIds.has(sessionId)) return mapped
    return reconcileDroidNoPlanSessionConfig(mapped, this.cachedSettings, {
      preserveUnmatchedValue: true,
    }).config
  }

  modelLevels(rawConfigOptions: unknown): { modelLevels?: Record<string, ConfigOption | null> } {
    const allowed =
      this.noPlanActive && this.cachedSettings && this.cachedSettings.customModels.length > 0
        ? new Set(this.cachedSettings.customModels.map((m) => m.id))
        : undefined
    let extracted = extractDroidFactoryModelLevels(rawConfigOptions, allowed)
    if (this.noPlanActive && this.cachedSettings && this.cachedSettings.customModels.length > 0) {
      const built = buildDroidCustomModelsOptions(this.cachedSettings)
      if (built) {
        extracted = { ...built.modelLevels, ...(extracted ?? {}) }
      }
    }
    return extracted ? { modelLevels: extracted } : {}
  }

  async onSessionOpened(
    sessionId: string,
    config: ConfigOption[],
    options: SessionOptions,
    setModel: (
      optionId: string,
      model: string,
      currentConfig?: ConfigOption[],
    ) => Promise<ConfigOption[]>,
  ): Promise<ConfigOption[]> {
    if (options.providerLaunch) {
      this.providerSessionIds.add(sessionId)
      return config
    }
    this.providerSessionIds.delete(sessionId)
    if (!this.noPlanActive) {
      this.cachedSettings = null
      return config
    }
    const hooks = this.getHooks()
    const locate = hooks.droidConfigOptions?.() ?? {
      env: hooks.env,
      home: hooks.home,
      platform: hooks.platform,
    }
    const read = await readDroidSettings(locate)
    this.cachedSettings = read.settings
    if (read.settings.customModels.length === 0) return config

    if (options.hidden === 'options' || options.hidden === 'limits') {
      return reconcileDroidNoPlanSessionConfig(config, read.settings).config
    }

    const {
      config: preserved,
      switchToModel,
      modelOptionId,
    } = reconcileDroidNoPlanSessionConfig(config, read.settings, {
      preserveUnmatchedValue: true,
    })
    if (!switchToModel) return preserved

    try {
      const updated = await setModel(modelOptionId, switchToModel, preserved)
      const afterSwitch = reconcileDroidNoPlanSessionConfig(
        mergeConfig(preserved, updated),
        read.settings,
        { preserveUnmatchedValue: true },
      )
      if (afterSwitch.switchToModel !== null) {
        hooks.log(
          'warn',
          `Droid session ${sessionId} did not accept custom model ${switchToModel}; keeping remote selection`,
        )
      }
      return afterSwitch.config
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      hooks.log(
        'warn',
        `Droid session ${sessionId} could not switch default model to ${switchToModel}: ${detail}`,
      )
      return preserved
    }
  }
}
