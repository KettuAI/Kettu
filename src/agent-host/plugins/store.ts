// The host's record of each installed plugin: where it came from, the version in place, what it
// holds, the ids its items are kept by, and an update that waits for the user.

import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { isArtifactTypeName } from '@shared/artifact-types'
import { gitPluginSource } from '@shared/plugin-git'
import { LISTING_ID, MARKET_ICON_LIMITS } from '@shared/market-publish'
import { isPluginNoticeKind, type PluginNoticeKind } from '@shared/plugin-channels'
import {
  parsePluginControls,
  PLUGIN_CONTROLS_DEFAULT,
  type PluginControls,
} from '@shared/plugin-controls'
import {
  PLUGIN_FOLDERS,
  PLUGIN_ID,
  PLUGIN_ITEM_NAME,
  PLUGIN_NAME,
  PLUGIN_TOOL_NAME,
  isPluginHookEvent,
  isPluginPermission,
  pluginItem,
  pluginStatusText,
  type PluginAvailableUpdate,
  type PluginContents,
  type PluginHeldServer,
  type PluginHeldUpdate,
  type PluginItem,
  type PluginSettingValue,
  type PluginSkippedSkill,
  type PluginSkippedUpdate,
  type PluginSource,
  type PluginTool,
} from '@shared/plugins'
import {
  modelChoice,
  PLUGIN_TEXT_SETTING_CHARS,
  type PluginSettingSection,
} from '@shared/plugin-settings'
import {
  MIN_WAKE_MS,
  PLUGIN_SCHEDULE_NAME,
  type PluginBackgroundDecl,
} from '@shared/plugin-background'
import { isAgentId, type AgentId } from '@shared/agents'
import { SKILL_NAME } from '@shared/marketplace'
import type { PluginAllowance } from '@shared/plugin-allowances'
import type { ProgramFirstStart } from '@shared/plugin-native'
import { isAbsolutePath } from '../paths'
import { JsonFile, type LogFn, type Migration } from '../storage'
import {
  parseActions,
  parseBotChannels,
  parseChannels,
  parseLinks,
  parseLocales,
  parseMemoryBackend,
  parseMentions,
  parseQuotaSource,
  parseSyncBackend,
  parseTags,
  parseViews,
} from './manifest'
import { addedOf, type AddedExtensions } from './added'
import {
  readRemovedSettings,
  type DynamicIds,
  type PendingAccess,
  type RemovedSettings,
} from './install-undo'
import { parsePrograms, type ProgramArchive } from './native-manifest'
import { parseSlots, type SlotContext } from './slots'
import { safePackagePath } from './package'
import { storedUpdateSends } from './update-channels'
import { parseRequires } from './manifest-background'
import { parseProvides } from './manifest-tools'
import { acceptedRecallsOf, heldRecallOf, type HeldRecall } from './recall-match'

export const PLUGINS_VERSION = 1
// No older formats exist yet; each future version adds its step here, with a test.
export const PLUGINS_MIGRATIONS: Readonly<Record<number, Migration>> = {}

/** A folder of a plugin's own folder that holds one version of the package. */
export const VERSION_DIR = /^v-[0-9a-f]{12}$/
/** A folder of a plugin's own folder that holds its program. */
export const PROGRAM_DIR = /^p-[0-9a-f]{12}$/
const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]{0,127}$/
const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_TEXT = 4_096
// Encoded data URL length for an icon up to MARKET_ICON_LIMITS.bytes (base64 expands 4/3 plus prefix).
const MAX_ICON = Math.ceil(MARKET_ICON_LIMITS.bytes / 3) * 4 + 64
const MAX_ITEMS = 500

/** Canonical SHA-256 digests of an installed package's MCP servers and native declaration/files. */
export interface PluginAccessDigests {
  version?: 2
  servers: Record<string, string>
  native: string | null
}

/** A plugin's program in its folder. */
export interface KeptProgram {
  dir: string
  /** The SHA-256 of the file it was downloaded as; null for one copied from a folder. */
  sha256: string | null
  archive: ProgramArchive | null
  /** `programHash` of what was unpacked from the checked file. */
  hash: string
  /** What macOS does the first time it is opened; null elsewhere and once it has run. */
  firstStart: ProgramFirstStart | null
}

export interface PluginRecord {
  id: string
  source: PluginSource
  development: boolean
  enabled: boolean
  installedAt: number
  updatedAt: number
  /** The commit or listing version in place; null for a folder. */
  revision: string | null
  /** For a listing: `@<publisher>/<slug>`. */
  origin: string | null
  /** The folder under the plugin's own that holds the package in place. */
  dir: string
  contents: PluginContents
  /** The Kettu version that last parsed `contents` from the unpacked package; absent in older files. */
  parsedAppVersion?: string
  /** The program of the version in place that runs on this computer; absent when it has none. */
  program?: KeptProgram
  /** Persisted canonical digests of the installed package's MCP servers and native declarations. */
  accessDigests?: PluginAccessDigests
  /** `packageFingerprint` of the package in place; absent from older files until it is needed. */
  fingerprint?: string
  /** The recall that stopped it, and what it goes back to; absent while none does. */
  recall?: HeldRecall
  /** The recalls the user turned the plugin on in spite of, by id. */
  recallsAccepted?: string[]
  kept: { skills: string[]; servers: string[]; workflows: string[] }
  /** What its script added while it ran, whose ids are in `kept` too. */
  added?: AddedExtensions
  pendingAccess?: PendingAccess
  /** Its skills left out of `kept`, since a skill from elsewhere has the name. */
  skipped: PluginSkippedSkill[]
  /** The skills and servers that were on when the plugin was turned off, turned on again with it. */
  wasOn: string[]
  previous: {
    dir: string
    removed?: RemovedSettings
    dynamic?: DynamicIds
    version: string | null
    revision: string | null
    automatic?: boolean
    program?: KeptProgram
  } | null
  held: PluginHeldUpdate | null
  availableUpdate?: PluginAvailableUpdate | null
  /** The revision the user declined or rolled back from, which no check installs again. */
  declined: string | null
  /** The version the user skipped, kept so it can be restored; absent from older files. */
  skippedUpdate?: PluginSkippedUpdate | null
  updateError: string | null
  /** What the user set for the plugin's settings but a secret, by key. */
  values: Record<string, PluginSettingValue>
  /**
   * Where each folder and file the user chose in a setting really is, by the setting's key; null
   * for one that opens nothing to the plugin.
   */
  chosen?: Record<string, string | null>
  /** The notice kinds the user sends to each declared channel, by its id; none by default. */
  channelKinds: Record<string, PluginNoticeKind[]>
  /** The line its script last set about itself, kept so it shows before the script wakes again. */
  status: string | null
  /** The agents its tools go to; every agent by default. */
  toolAgents: 'all' | AgentId[]
  /**
   * What the user decided on its page. A plugin from before there was anything to decide has none,
   * and keeps what it was installed with: see `controlsOf`.
   */
  controls?: PluginControls
  /** The local network may reach what the plugin listens on; off while absent. */
  listenLan?: boolean
}

/** Whether the plugin is one its user develops, which Reload reads again from its folder. */
function inDevelopment(source: PluginSource): boolean {
  return source.kind === 'local' && source.zip === undefined
}

/** The record of a plugin that is installed now, before anything of its version is in place. */
export function newRecord(
  id: string,
  source: PluginSource,
  dir: string,
  contents: PluginContents,
  now: number,
): PluginRecord {
  return {
    id,
    source,
    development: inDevelopment(source),
    enabled: true,
    installedAt: now,
    updatedAt: now,
    revision: null,
    origin: null,
    dir,
    contents,
    kept: { skills: [], servers: [], workflows: [] },
    skipped: [],
    wasOn: [],
    previous: null,
    held: null,
    availableUpdate: null,
    declined: null,
    updateError: null,
    values: {},
    channelKinds: {},
    status: null,
    toolAgents: 'all',
    controls: { ...PLUGIN_CONTROLS_DEFAULT },
  }
}

export interface PluginsFile {
  version: 1
  plugins: Record<string, PluginRecord>
  /** Opaque IDs only: uninstall may outlive an unavailable key store. */
  removedLocalIds?: string[]
  /** IDs lost to a partial read, or true when the whole inventory needs restoring. */
  incomplete?: true | string[]
  /**
   * Uninstalled plugin ids (`<id>`) or stale version and program folders (`<id>/<dir>`) whose removal
   * failed (e.g. due to a file lock) and awaits retry cleanup.
   */
  pendingRemovals?: string[]
}

export type PendingRemovalTarget =
  { kind: 'plugin'; id: string } | { kind: 'version'; id: string; dir: string }

/** Parses a persisted pending-removal entry into either a plugin folder or a version subfolder. */
export function parsePendingRemoval(entry: string): PendingRemovalTarget | null {
  if (PLUGIN_ID.test(entry)) return { kind: 'plugin', id: entry }
  const slash = entry.indexOf('/')
  if (slash <= 0 || entry.indexOf('/', slash + 1) !== -1) return null
  const id = entry.slice(0, slash)
  const dir = entry.slice(slash + 1)
  if (!PLUGIN_ID.test(id) || !(VERSION_DIR.test(dir) || PROGRAM_DIR.test(dir))) return null
  return { kind: 'version', id, dir }
}

/** The folders a plugin needs: its version in place and the one before, each with its program. */
export function foldersOf(record: PluginRecord): string[] {
  const { previous } = record
  return [record.dir, record.program?.dir, previous?.dir, previous?.program?.dir].filter(
    (dir) => dir !== undefined,
  )
}

/**
 * Filters persisted or queued pending-removal entries: drops malformed entries, whole-plugin
 * removals for currently installed plugins, version removals subsumed by a whole-plugin removal,
 * and version removals matching a plugin's active or rollback folder.
 */
export function sanitizePendingRemovals(
  entries: readonly unknown[],
  plugins: Readonly<Record<string, PluginRecord>>,
): string[] {
  const wholePlugins = new Set<string>()
  for (const item of entries) {
    if (typeof item === 'string' && PLUGIN_ID.test(item) && !(item in plugins)) {
      wholePlugins.add(item)
    }
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of entries) {
    if (typeof item !== 'string' || seen.has(item)) continue
    const target = parsePendingRemoval(item)
    if (!target) continue
    if (target.kind === 'plugin') {
      if (target.id in plugins) continue
    } else {
      if (wholePlugins.has(target.id)) continue
      const record = plugins[target.id]
      if (record && foldersOf(record).includes(target.dir)) continue
    }
    seen.add(item)
    out.push(item)
    if (out.length >= MAX_ITEMS) break
  }
  return out
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const text = (value: unknown, max = MAX_TEXT): value is string =>
  typeof value === 'string' && value.length <= max

const nullableText = (value: unknown): string | null => (text(value) ? value : null)

function sourceOf(value: unknown): PluginSource | null {
  if (!isRecord(value)) return null
  if (value.kind === 'git') return gitPluginSource(value)
  if (value.kind === 'local' && text(value.path) && isAbsolutePath(value.path, process.platform)) {
    const zip = typeof value.zip === 'string' && PLUGIN_NAME.test(value.zip) ? value.zip : null
    return { kind: 'local', path: value.path, ...(zip === null ? {} : { zip }) }
  }
  if (value.kind === 'github' && text(value.url) && value.url.startsWith('https://github.com/')) {
    return { kind: 'github', url: value.url }
  }
  if (value.kind === 'kettu' && typeof value.id === 'string' && LISTING_ID.test(value.id)) {
    return { kind: 'kettu', id: value.id }
  }
  return null
}

function items(value: unknown, name: RegExp): PluginItem[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_ITEMS).flatMap((raw: unknown): PluginItem[] => {
    if (!isRecord(raw) || typeof raw.name !== 'string' || !name.test(raw.name)) return []
    // An item's path is joined to the package's folder, so one that could leave it is dropped.
    if (typeof raw.path !== 'string' || !safePackagePath(raw.path)) return []
    return [
      {
        name: raw.name,
        ...(text(raw.title, 200) ? { title: raw.title } : {}),
        description: text(raw.description) ? raw.description : '',
        ...(isArtifactTypeName(raw.artifactType) ? { artifactType: raw.artifactType } : {}),
        path: raw.path,
      },
    ]
  })
}

function texts(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([, item]) => text(item))) as Record<
    string,
    string
  >
}

/** The views a stored package declares; ones that no longer read as views are left out. */
function viewsOf(value: unknown): PluginContents['views'] {
  try {
    return parseViews(value ?? undefined, 'views', [])
  } catch {
    return []
  }
}

/** The Search actions a stored package declares; ones that no longer read are left out. */
function actionsOf(value: unknown): NonNullable<PluginContents['actions']> {
  try {
    return parseActions(value ?? undefined, 'actions', [])
  } catch {
    return []
  }
}

function toolsOf(value: unknown): PluginTool[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is PluginTool =>
          isRecord(item) &&
          typeof item.name === 'string' &&
          PLUGIN_TOOL_NAME.test(item.name) &&
          text(item.description) &&
          isRecord(item.inputSchema),
      )
    : []
}

/** The slot entries a stored package declares; ones that no longer read are left out. */
function slotsOf(value: unknown, own: SlotContext): NonNullable<PluginContents['slots']> {
  try {
    return parseSlots(value ?? undefined, 'slots', own, [], true)
  } catch {
    return []
  }
}

/** The mention sources and link kinds a stored package declares; ones that no longer read are left out. */
function refsOf(
  value: Record<string, unknown>,
  permissions: readonly string[],
): Pick<PluginContents, 'mentions' | 'links'> {
  const read = <T>(parse: () => T[]): T[] => {
    try {
      return parse()
    } catch {
      return []
    }
  }
  return {
    mentions: permissions.includes('prompt.attach')
      ? read(() => parseMentions(value.mentions ?? undefined, 'mentions', []))
      : [],
    links: read(() => parseLinks(value.links ?? undefined, 'links', permissions, [])),
  }
}

/** The channels a stored package declares; ones that no longer read are left out. */
function channelsOf(value: unknown): NonNullable<PluginContents['channels']> {
  try {
    return parseChannels(value ?? undefined, 'channels', [])
  } catch {
    return []
  }
}

/** A stored text by language, in the one field a manifest writes it in. */
function manifestTexts(raw: Record<string, unknown>): Record<string, unknown> {
  const { titles, descriptions, units, ...rest } = raw
  return {
    ...rest,
    ...(titles === undefined ? {} : { title: titles }),
    ...(descriptions === undefined ? {} : { description: descriptions }),
    ...(units === undefined ? {} : { unit: units }),
    ...(Array.isArray(raw.options)
      ? {
          options: raw.options.map((option: unknown) =>
            isRecord(option) ? manifestTexts(option) : option,
          ),
        }
      : {}),
  }
}

/** A stored Bot channel as its manifest declared it, with every language of its fields. */
function manifestBotChannel(raw: unknown): unknown {
  if (!isRecord(raw) || !isRecord(raw.connection)) return raw
  const { fields } = raw.connection
  if (!Array.isArray(fields)) return raw
  const declared = fields.map((field: unknown) => (isRecord(field) ? manifestTexts(field) : field))
  return { ...raw, connection: { ...raw.connection, fields: declared } }
}

/** The Bot channels a stored package declares; ones that no longer read are left out. */
function botChannelsOf(
  value: unknown,
  permissions: readonly string[],
): NonNullable<PluginContents['botChannels']> {
  if (!permissions.includes('bots.bridge')) return []
  try {
    const channels = Array.isArray(value) ? value.map(manifestBotChannel) : (value ?? undefined)
    return parseBotChannels(channels, 'botChannels', [])
  } catch {
    return []
  }
}

/** Deserializes a stored sync backend declaration; falls back to null on invalid data. */
function syncBackendOf(value: unknown): PluginContents['syncBackend'] {
  if (value === undefined || value === null) return null
  try {
    return parseSyncBackend(value, 'syncBackend', [])
  } catch {
    return null
  }
}

/** Deserializes a stored memory backend declaration; falls back to null on invalid data. */
function memoryBackendOf(value: unknown): PluginContents['memoryBackend'] {
  if (value === undefined || value === null) return null
  try {
    return parseMemoryBackend(value, 'memoryBackend', [])
  } catch {
    return null
  }
}

/** Deserializes a stored external quota source declaration; falls back to null on invalid data. */
function quotaSourceOf(value: unknown): PluginContents['quotaSource'] {
  if (value === undefined || value === null) return null
  try {
    return parseQuotaSource(value, 'quotaSource', [])
  } catch {
    return null
  }
}

/** The programs a stored package declares; none when they no longer read. */
function programsOf(value: unknown): PluginContents['programs'] {
  if (!isRecord(value) || !Array.isArray(value.programs)) return undefined
  // Without a file inside an archive it is kept as null, which a manifest leaves out.
  const programs = value.programs.map((program: unknown) =>
    isRecord(program) && program.run === null ? { ...program, run: undefined } : program,
  )
  try {
    return parsePrograms({ ...value, programs }, 'native', []) ?? undefined
  } catch {
    return undefined
  }
}

function keptProgramOf(value: unknown): KeptProgram | null {
  if (!isRecord(value) || typeof value.dir !== 'string' || !PROGRAM_DIR.test(value.dir)) return null
  const { sha256, archive, hash, firstStart } = value
  if (typeof hash !== 'string' || !SHA256_HEX.test(hash)) return null
  if (sha256 !== null && (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256))) return null
  return {
    dir: value.dir,
    sha256,
    archive: archive === 'zip' || archive === 'tar.gz' ? archive : null,
    hash,
    firstStart: firstStart === 'asks' || firstStart === 'refuses' ? firstStart : null,
  }
}

function tagsOf(value: unknown): string[] {
  try {
    return parseTags(value ?? undefined, 'tags')
  } catch {
    return []
  }
}

function localesOf(value: unknown): PluginContents['locales'] {
  try {
    const parsed = parseLocales(value ?? undefined, 'locales')
    return Object.keys(parsed).length > 0 ? parsed : undefined
  } catch {
    return undefined
  }
}

function backgroundOf(value: unknown): PluginBackgroundDecl | null {
  if (!isRecord(value) || !Array.isArray(value.schedules)) return null
  const schedules = value.schedules.filter(
    (item): item is PluginBackgroundDecl['schedules'][number] =>
      isRecord(item) &&
      typeof item.name === 'string' &&
      PLUGIN_SCHEDULE_NAME.test(item.name) &&
      typeof item.every === 'number' &&
      item.every >= MIN_WAKE_MS,
  )
  return { start: value.start === true, schedules }
}

/** What a stored package runs by itself, offers and needs; a part that no longer reads is left out. */
function relationsOf(
  value: Record<string, unknown>,
  permissions: readonly string[],
): Pick<PluginContents, 'background' | 'provides' | 'requires' | 'settingSections'> {
  const read = <T>(parse: () => T): T | undefined => {
    try {
      return parse()
    } catch {
      return undefined
    }
  }
  const background = permissions.includes('background') ? backgroundOf(value.background) : null
  const provides = read(() => parseProvides(value.provides, 'provides')) ?? []
  const requires = read(() => parseRequires(value.requires, 'requires')) ?? []
  const sections = Array.isArray(value.settingSections)
    ? value.settingSections.filter(
        (item): item is PluginSettingSection =>
          isRecord(item) && text(item.before, 64) && text(item.title),
      )
    : []
  return {
    ...(background ? { background } : {}),
    ...(provides.length > 0 ? { provides } : {}),
    ...(requires.length > 0 ? { requires } : {}),
    ...(sections.length > 0 ? { settingSections: sections } : {}),
  }
}

function contentsOf(value: unknown): PluginContents | null {
  if (!isRecord(value) || typeof value.name !== 'string' || !PLUGIN_NAME.test(value.name)) {
    return null
  }
  const script =
    isRecord(value.script) &&
    typeof value.script.entry === 'string' &&
    safePackagePath(value.script.entry) &&
    typeof value.script.api === 'number'
      ? { entry: value.script.entry, api: value.script.api }
      : null
  const folders = Object.fromEntries(
    PLUGIN_FOLDERS.map((kind) => [kind, items(value[kind], PLUGIN_ITEM_NAME)]),
  ) as Pick<PluginContents, (typeof PLUGIN_FOLDERS)[number]>
  const permissions = Array.isArray(value.permissions)
    ? value.permissions.filter(
        (item): item is string => typeof item === 'string' && isPluginPermission(item),
      )
    : []
  const category =
    text(value.category, 200) && value.category.trim() !== '' ? value.category.trim() : null
  const tags = tagsOf(value.tags)
  const locales = localesOf(value.locales)
  const tools = toolsOf(value.tools)
  const views = viewsOf(value.views)
  const programs = programsOf(value.programs)
  const allows = allowsOf(value.allows)
  return {
    name: value.name,
    title: text(value.title, 200) && value.title !== '' ? value.title : value.name,
    description: text(value.description) ? value.description : '',
    version: nullableText(value.version),
    author: nullableText(value.author),
    homepage: nullableText(value.homepage),
    repository: nullableText(value.repository),
    license: nullableText(value.license),
    titles: texts(value.titles),
    descriptions: texts(value.descriptions),
    ...(category !== null ? { category } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    ...(locales ? { locales } : {}),
    ...(value.native === true ? { native: true } : {}),
    ...(programs ? { programs } : {}),
    kettu: nullableText(value.kettu),
    icon: text(value.icon, MAX_ICON) && value.icon.startsWith('data:image/') ? value.icon : null,
    skills: items(value.skills, SKILL_NAME).map(({ name, description, path: folder }) => ({
      name,
      description,
      path: folder,
    })),
    servers: Array.isArray(value.servers)
      ? value.servers
          .slice(0, MAX_ITEMS)
          .flatMap((raw: unknown) =>
            isRecord(raw) &&
            typeof raw.name === 'string' &&
            PLUGIN_ITEM_NAME.test(raw.name) &&
            (raw.type === 'stdio' || raw.type === 'streamable-http' || raw.type === 'sse') &&
            text(raw.runs, 1_000_000)
              ? [{ name: raw.name, type: raw.type, runs: raw.runs }]
              : [],
          )
      : [],
    ...folders,
    ...(allows ? { allows } : {}),
    script,
    permissions,
    events: Array.isArray(value.events)
      ? value.events.filter(
          (item): item is string => typeof item === 'string' && isPluginHookEvent(item),
        )
      : [],
    settings: Array.isArray(value.settings)
      ? (value.settings.filter(isRecord) as unknown as PluginContents['settings'])
      : [],
    tools,
    views,
    actions: actionsOf(value.actions),
    slots: slotsOf(value.slots, { views, tools: tools.map((tool) => tool.name), permissions }),
    ...refsOf(value, permissions),
    ...relationsOf(value, permissions),
    channels: channelsOf(value.channels),
    botChannels: botChannelsOf(value.botChannels, permissions),
    syncBackend: syncBackendOf(value.syncBackend),
    memoryBackend: memoryBackendOf(value.memoryBackend),
    quotaSource: quotaSourceOf(value.quotaSource),
    hooks: value.hooks === true,
    warnings: Array.isArray(value.warnings)
      ? value.warnings.filter((item): item is string => text(item)).slice(0, MAX_ITEMS)
      : [],
  }
}

function valuesOf(value: unknown): Record<string, PluginSettingValue> {
  if (!isRecord(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter((entry): entry is [string, PluginSettingValue] => {
      const held = entry[1]
      if (typeof held === 'string') return held.length <= PLUGIN_TEXT_SETTING_CHARS
      if (Array.isArray(held)) return held.every((item) => typeof item === 'string')
      return typeof held === 'boolean' || Number.isFinite(held) || modelChoice(held) !== null
    }),
  )
}

function chosenIn(value: Record<string, unknown>): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string | null] =>
        entry[1] === null || typeof entry[1] === 'string',
    ),
  )
}

/** The picks of notice kinds by channel; a channel the package no longer declares keeps none. */
function channelKindsOf(
  value: unknown,
  contents: PluginContents,
): Record<string, PluginNoticeKind[]> {
  if (!isRecord(value)) return {}
  const out: Record<string, PluginNoticeKind[]> = {}
  for (const channel of contents.channels ?? []) {
    const picked = value[channel.id]
    if (!Array.isArray(picked)) continue
    const kinds = [...new Set(picked.filter(isPluginNoticeKind))]
    if (kinds.length > 0) out[channel.id] = kinds
  }
  return out
}

/** A status line as a script may set it; anything else is dropped. */
function statusOf(value: unknown): string | null {
  try {
    return pluginStatusText(value)
  } catch {
    return null
  }
}

/** The agents a plugin's tools go to: all, or a list, whose unknown ids a file loses. */
function toolAgentsOf(value: unknown): 'all' | AgentId[] {
  if (!Array.isArray(value)) return 'all'
  return [...new Set(value.filter(isAgentId))]
}

function ids(value: unknown, pluginId: string, gitSwitches = false): string[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (item): item is string =>
      typeof item === 'string' &&
      pluginItem(gitSwitches ? item.replace(/^mcp:/, '') : item)?.pluginId === pluginId,
  )
}

function heldServersOf(value: unknown): PluginHeldServer[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, MAX_ITEMS).flatMap((raw: unknown): PluginHeldServer[] => {
    if (
      !isRecord(raw) ||
      typeof raw.name !== 'string' ||
      !PLUGIN_ITEM_NAME.test(raw.name) ||
      (raw.type !== 'stdio' && raw.type !== 'streamable-http' && raw.type !== 'sse') ||
      !text(raw.runs, 1_000_000) ||
      (raw.change !== 'added' && raw.change !== 'changed')
    ) {
      return []
    }
    const digest =
      typeof raw.digest === 'string' && SHA256_HEX.test(raw.digest) ? raw.digest : undefined
    return [
      {
        name: raw.name,
        type: raw.type,
        runs: raw.runs,
        change: raw.change,
        ...(digest ? { digest } : {}),
      },
    ]
  })
}

/** What a stored package or update allows; undefined when any of it does not read. */
function allowsOf(value: unknown): PluginAllowance[] | undefined {
  if (!Array.isArray(value)) return undefined
  const allows = value.flatMap((raw: unknown): PluginAllowance[] => {
    if (!isRecord(raw)) return []
    const { item, name, kind, what, high, digest } = raw
    if ((item !== 'skill' && item !== 'command') || !text(name) || !text(what)) return []
    if (kind !== 'tool' && kind !== 'field' && kind !== 'runs' && kind !== 'unknown') return []
    if (digest !== undefined && !(text(digest) && SHA256_HEX.test(digest))) return []
    return [{ item, name, kind, what, high: high !== false, ...(digest ? { digest } : {}) }]
  })
  return allows.length === value.length ? allows : undefined
}

function accessDigestsOf(value: unknown): PluginAccessDigests | undefined {
  if (!isRecord(value) || !isRecord(value.servers)) return undefined
  const servers: Record<string, string> = {}
  for (const [name, digest] of Object.entries(value.servers).slice(0, MAX_ITEMS)) {
    if (!PLUGIN_ITEM_NAME.test(name) || typeof digest !== 'string' || !SHA256_HEX.test(digest)) {
      continue
    }
    servers[name] = digest
  }
  const native =
    typeof value.native === 'string' && SHA256_HEX.test(value.native) ? value.native : null
  return { ...(value.version === 2 ? { version: 2 as const } : {}), servers, native }
}

function heldOf(value: unknown): PluginHeldUpdate | null {
  if (!isRecord(value) || !text(value.revision, 200) || typeof value.foundAt !== 'number') {
    return null
  }
  const servers = heldServersOf(value.servers)
  const native = value.native === true
  const allows = allowsOf(value.allows)
  const nativeDigest =
    typeof value.nativeDigest === 'string' && SHA256_HEX.test(value.nativeDigest)
      ? value.nativeDigest
      : undefined
  return {
    version: nullableText(value.version),
    revision: value.revision,
    ...(value.local === true ? { local: true as const } : {}),
    script: value.script === true,
    permissions: Array.isArray(value.permissions)
      ? value.permissions.filter(
          (item): item is string => typeof item === 'string' && isPluginPermission(item),
        )
      : [],
    ...(Array.isArray(value.declared)
      ? {
          declared: value.declared.filter(
            (item): item is string => typeof item === 'string' && isPluginPermission(item),
          ),
        }
      : {}),
    ...(servers.length > 0 ? { servers } : {}),
    ...(native ? { native: true } : {}),
    ...(native && nativeDigest ? { nativeDigest } : {}),
    ...(allows && allows.length > 0 ? { allows } : {}),
    ...storedUpdateSends(value.sends),
    foundAt: value.foundAt,
  }
}

function skippedUpdateOf(value: unknown): PluginSkippedUpdate | null {
  if (!isRecord(value) || !text(value.revision, 200) || typeof value.skippedAt !== 'number') {
    return null
  }
  return {
    version: nullableText(value.version),
    revision: value.revision,
    held: heldOf(value.held),
    skippedAt: value.skippedAt,
  }
}

function availableUpdateOf(value: unknown): PluginAvailableUpdate | null {
  if (!isRecord(value) || !text(value.revision, 200) || typeof value.foundAt !== 'number') {
    return null
  }
  return {
    version: nullableText(value.version),
    revision: value.revision,
    ...storedUpdateSends(value.sends),
    foundAt: value.foundAt,
  }
}

/** The skipped skills that are skills of the package in place, each once. */
function skippedOf(value: unknown, contents: PluginContents): PluginSkippedSkill[] {
  if (!Array.isArray(value)) return []
  const skipped: PluginSkippedSkill[] = []
  for (const raw of value.slice(0, MAX_ITEMS)) {
    if (!isRecord(raw) || typeof raw.name !== 'string' || !text(raw.from)) continue
    const { name } = raw
    if (!contents.skills.some((skill) => skill.name === name)) continue
    if (skipped.some((item) => item.name === name)) continue
    skipped.push({ name, from: raw.from })
  }
  return skipped
}

/** Parses the file; a record that does not read is dropped alone. */
export function parsePluginsFile(data: Record<string, unknown>): PluginsFile | string {
  if (!isRecord(data.plugins)) return 'plugins is not an object'
  const plugins: PluginsFile['plugins'] = {}
  for (const [id, raw] of Object.entries(data.plugins)) {
    if (!PLUGIN_ID.test(id) || !isRecord(raw)) continue
    const source = sourceOf(raw.source)
    const contents = contentsOf(raw.contents)
    if (!source || !contents || typeof raw.dir !== 'string' || !VERSION_DIR.test(raw.dir)) continue
    if (typeof raw.installedAt !== 'number' || typeof raw.updatedAt !== 'number') continue
    const kept = isRecord(raw.kept) ? raw.kept : {}
    const program = keptProgramOf(raw.program)
    const previousProgram = keptProgramOf(isRecord(raw.previous) ? raw.previous.program : null)
    const dynamicIds = (value: Record<string, unknown>): DynamicIds => ({
      skills: ids(value.skills, id),
      servers: ids(value.servers, id),
    })
    const previous =
      isRecord(raw.previous) &&
      typeof raw.previous.dir === 'string' &&
      VERSION_DIR.test(raw.previous.dir) &&
      raw.previous.dir !== raw.dir
        ? {
            dir: raw.previous.dir,
            version: nullableText(raw.previous.version),
            revision: nullableText(raw.previous.revision),
            ...(source.kind === 'git'
              ? {
                  removed: readRemovedSettings(raw.previous.removed, id),
                  ...(isRecord(raw.previous.dynamic)
                    ? { dynamic: dynamicIds(raw.previous.dynamic) }
                    : {}),
                }
              : {}),
            ...(raw.previous.automatic === true ? { automatic: true } : {}),
            ...(previousProgram ? { program: previousProgram } : {}),
          }
        : null
    const recall = heldRecallOf(raw.recall)
    const recallsAccepted = acceptedRecallsOf(raw.recallsAccepted)
    plugins[id] = {
      id,
      source,
      development: inDevelopment(source),
      enabled: raw.enabled !== false,
      installedAt: raw.installedAt,
      updatedAt: raw.updatedAt,
      revision: nullableText(raw.revision),
      origin: nullableText(raw.origin),
      dir: raw.dir,
      contents,
      ...(text(raw.parsedAppVersion, 100) && raw.parsedAppVersion !== ''
        ? { parsedAppVersion: raw.parsedAppVersion }
        : {}),
      ...(program ? { program } : {}),
      ...(accessDigestsOf(raw.accessDigests)
        ? { accessDigests: accessDigestsOf(raw.accessDigests) }
        : {}),
      ...(typeof raw.fingerprint === 'string' && SHA256_HEX.test(raw.fingerprint)
        ? { fingerprint: raw.fingerprint }
        : {}),
      ...(recall ? { recall } : {}),
      ...(recallsAccepted.length > 0 ? { recallsAccepted } : {}),
      kept: {
        ...dynamicIds(kept),
        workflows: Array.isArray(kept.workflows)
          ? kept.workflows.filter(
              (item): item is string => typeof item === 'string' && WORKFLOW_ID.test(item),
            )
          : [],
      },
      ...(addedOf(raw.added) ? { added: addedOf(raw.added) } : {}),
      ...(source.kind === 'git' && isRecord(raw.pendingAccess)
        ? {
            pendingAccess: {
              ...dynamicIds(raw.pendingAccess),
              choices: readRemovedSettings(raw.pendingAccess.choices, id),
            },
          }
        : {}),
      skipped: skippedOf(raw.skipped, contents),
      wasOn: ids(raw.wasOn, id, source.kind === 'git'),
      previous,
      held: heldOf(raw.held),
      availableUpdate: availableUpdateOf(raw.availableUpdate),
      declined: nullableText(raw.declined),
      skippedUpdate: skippedUpdateOf(raw.skippedUpdate),
      updateError: nullableText(raw.updateError),
      values: valuesOf(raw.values),
      ...(isRecord(raw.chosen) ? { chosen: chosenIn(raw.chosen) } : {}),
      channelKinds: channelKindsOf(raw.channelKinds, contents),
      status: statusOf(raw.status),
      toolAgents: toolAgentsOf(raw.toolAgents),
      ...(raw.controls === undefined ? {} : { controls: parsePluginControls(raw.controls) }),
      ...(raw.listenLan === true ? { listenLan: true } : {}),
    }
  }
  const pendingRemovals = Array.isArray(data.pendingRemovals)
    ? sanitizePendingRemovals(data.pendingRemovals, plugins)
    : []
  const removedLocalIds = Array.isArray(data.removedLocalIds)
    ? data.removedLocalIds.filter((id) => typeof id === 'string' && PLUGIN_ID.test(id))
    : []
  const missing = new Set<string>(Array.isArray(data.incomplete) ? data.incomplete : [])
  for (const id of Object.keys(data.plugins)) if (!plugins[id]) missing.add(id)
  for (const id of Object.keys(plugins)) missing.delete(id)
  const unknown =
    data.incomplete === true ||
    [...missing].some((id) => typeof id !== 'string' || !PLUGIN_ID.test(id)) ||
    (data.removedLocalIds !== undefined &&
      (!Array.isArray(data.removedLocalIds) ||
        removedLocalIds.length !== data.removedLocalIds.length))
  return {
    version: 1,
    plugins,
    ...(unknown ? { incomplete: true } : missing.size ? { incomplete: [...missing] } : {}),
    ...(pendingRemovals.length ? { pendingRemovals } : {}),
    ...(removedLocalIds.length ? { removedLocalIds } : {}),
  }
}

export function emptyPluginsFile(): PluginsFile {
  return { version: 1, plugins: {} }
}

class PluginInventory extends JsonFile<PluginsFile> {
  override async load(): Promise<PluginsFile> {
    const inventory = await super.load()
    if (this.status === 'corrupt' || this.readOnly) inventory.incomplete = true
    if (this.status === 'missing') {
      // Recovery renames the damaged file before returning. The backup survives a failed write.
      const entries = await readdir(path.dirname(this.file)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return []
          throw error
        },
      )
      const prefix = `${path.basename(this.file)}.corrupt-`
      if (entries.some((name) => name.startsWith(prefix) && name.endsWith('.json')))
        inventory.incomplete = true
    }
    return inventory
  }
}

export function pluginsFile(userDataPath: string, log: LogFn): JsonFile<PluginsFile> {
  return new PluginInventory({
    file: path.join(userDataPath, 'state', 'kettu-plugins.json'),
    version: PLUGINS_VERSION,
    migrations: PLUGINS_MIGRATIONS,
    parse: parsePluginsFile,
    empty: emptyPluginsFile,
    log,
  })
}
