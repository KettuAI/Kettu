// Parsing, command-cache, and per-model remembered-effort helpers for AgentOptionsStore.

import { MAX_PINNED_MODELS, MAX_RECENT_MODELS, type AgentOptions } from '@shared/agent-host'
import {
  isAgentId,
  isConfigValue,
  type AgentId,
  type ConfigOption,
  type SlashCommand,
} from '@shared/thread'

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
  /** Agents whose initial pinned models have already been seeded or modified by the user (host-only). */
  pinsSeeded?: Partial<Record<AgentId, true>>
}

// Models whose levels and per-model remembered efforts are kept per agent; OpenCode lists dozens.
export const MAX_LEVELS = 200
export const MAX_NEW_MODELS = 100
// Folders whose observed slash commands are kept per agent, newest last.
const MAX_COMMAND_FOLDERS = 8

export const THOUGHT_LEVEL_ALIASES: ReadonlySet<string> = new Set([
  'thought_level',
  'effort',
  'reasoning_effort',
])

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
      ...(command.agentBuiltin ? { agentBuiltin: true } : {}),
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

/** Removes obsolete model keys from `rememberedEfforts`, reporting whether anything changed. */
export function sanitizeRememberedEfforts(
  efforts: Readonly<Record<string, string>> | undefined,
  isRemovedModel: (model: string) => boolean,
): { efforts: Record<string, string> | undefined; changed: boolean } {
  if (!efforts) return { efforts: undefined, changed: false }
  const kept: Record<string, string> = {}
  let changed = false
  for (const [model, effort] of Object.entries(efforts)) {
    if (isRemovedModel(model)) {
      changed = true
      continue
    }
    kept[model] = effort
  }
  return { efforts: Object.keys(kept).length > 0 ? kept : undefined, changed }
}

/**
 * Remembered start options for `entry`, omitting legacy flat `thought_level` values once per-model
 * `rememberedEfforts` is tracked so per-model effort resolution runs without leaking across models.
 */
export function rememberedForStartEntry(
  entry: AgentOptions | undefined,
): Record<string, string | boolean> {
  if (!entry) return {}
  const out = { ...entry.remembered }
  if (entry.rememberedEfforts !== undefined) {
    const thoughtIds = new Set<string>(THOUGHT_LEVEL_ALIASES)
    for (const option of [...entry.config, ...Object.values(entry.levels)]) {
      if (option.category === 'thought_level') thoughtIds.add(option.id)
    }
    for (const id of thoughtIds) delete out[id]
  }
  return out
}

/** Records `value` as the last manually chosen effort for `modelKey`, keeping LRU order bounded. */
export function recordRememberedEffort(
  current: Readonly<Record<string, string>> | undefined,
  modelKey: string,
  value: string,
): Record<string, string> {
  const next: Record<string, string> = { ...(current ?? {}) }
  delete next[modelKey]
  next[modelKey] = value
  const keys = Object.keys(next)
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_LEVELS))) {
    delete next[key]
  }
  return next
}

/**
 * Drops `rememberedEfforts[activeModel]` when an external folder config changed the folder's
 * default effort while the saved effort is still offered. Unsupported saved efforts are preserved.
 */
export function dropExternalDefaultEffort(params: {
  rememberedEfforts: Record<string, string> | undefined
  before: Readonly<Record<string, string | boolean>> | undefined
  config: readonly ConfigOption[]
  activeModel: string | null
}): { option: ConfigOption; wanted: string } | null {
  const { rememberedEfforts, before, config, activeModel } = params
  if (!before || !rememberedEfforts || !activeModel) return null
  const thoughtOpt = config.find((o) => o.category === 'thought_level' && o.type === 'select')
  if (!thoughtOpt || !(thoughtOpt.id in before) || before[thoughtOpt.id] === thoughtOpt.value) {
    return null
  }
  const saved = rememberedEfforts[activeModel]
  if (saved === undefined || !isConfigValue(thoughtOpt, saved)) return null
  delete rememberedEfforts[activeModel]
  return saved !== thoughtOpt.value ? { option: thoughtOpt, wanted: saved } : null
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
          ...(typeof c.contextWindow === 'number' ? { contextWindow: c.contextWindow } : {}),
          ...(c.isNew === true ? { isNew: true as const } : {}),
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
    ...(value.agentBuiltin === true ? { agentBuiltin: true } : {}),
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

function flagsByAgent(data: unknown): Partial<Record<AgentId, true>> {
  const found: Partial<Record<AgentId, true>> = {}
  if (!isRecord(data)) return found
  for (const agentId of Object.keys(data).filter(isAgentId)) {
    if (data[agentId] === true) found[agentId] = true
  }
  return found
}

// A cache of what the agents offered: an entry that does not parse is dropped, not the file.
export function parseAgentOptionsFileWith(
  data: Record<string, unknown>,
  finalize: (raw: AgentOptions) => AgentOptions | null,
): AgentOptionsFile | string {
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
    const rememberedEfforts: Record<string, string> = {}
    if (isRecord(entry.rememberedEfforts)) {
      for (const [model, effort] of Object.entries(entry.rememberedEfforts)) {
        if (model.length > 0 && typeof effort === 'string' && effort.length > 0) {
          rememberedEfforts[model] = effort
        }
      }
      const effortKeys = Object.keys(rememberedEfforts)
      for (const key of effortKeys.slice(0, Math.max(0, effortKeys.length - MAX_LEVELS))) {
        delete rememberedEfforts[key]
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
      ...(Object.keys(rememberedEfforts).length > 0 ? { rememberedEfforts } : {}),
      ...(Object.keys(defaults).length > 0 ? { defaults } : {}),
      observedAt,
      ...(entry.provisional === true || config.length === 0 ? { provisional: true } : {}),
      ...(pinned.length > 0 ? { pinned } : {}),
      ...(recent.length > 0 ? { recent } : {}),
      ...(newModels.length > 0 ? { newModels } : {}),
      ...(passedModels.length > 0 ? { passedModels } : {}),
    }
    const finalized = finalize(rawEntry)
    if (finalized) agents[agentId] = finalized
  }
  const configFingerprints = stringsByAgent(data.configFingerprints)
  const programs = stringsByAgent(data.programs)
  const pinsSeeded = flagsByAgent(data.pinsSeeded)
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
    ...(Object.keys(pinsSeeded).length > 0 ? { pinsSeeded } : {}),
  }
}
