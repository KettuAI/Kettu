// Kettu's plugins: one package in the Agent Plugins format, installed once on the host, whose
// items every agent can use. Kettu's own content sits under the format's client namespace
// `sh.kettu`: that entry of the manifest's `extensions`, and the top-level `sh.kettu/` folder.

import type { AgentId } from './agents'
import { pickLocalized } from './listing-locale'
import { LISTING_METADATA_LIMITS } from './listing-manifest'
import type { ArtifactTypeName } from './artifact-types'
import type { McpSpec } from './marketplace'
import type { PluginLinkDecl, PluginMentionDecl } from './plugin-refs'
import type { PluginChannelDecl, PluginNoticeKind } from './plugin-channels'
import type { PluginControls } from './plugin-controls'
import type { PluginBotChannelDecl } from './plugin-bot-channels'
import type { MemoryLayer } from './memory'
import type { PluginMemoryBackendDecl } from './plugin-memory'
import type { InstalledProgramStatus, PlannedProgram, PluginNative } from './plugin-native'
import type { PluginQuotaSourceDecl } from './external-quotas'
import type { PluginRecallNotice, PluginRecallState } from './plugin-recalls'
import type { PluginSyncBackendDecl } from './plugin-sync'
import type { PluginSlotDecl } from './plugin-slots'
import type { PluginActionDecl, PluginViewDecl } from './plugin-views'
import type { PluginBackgroundDecl, PluginBackgroundInfo } from './plugin-background'
import type { PluginProvide, PluginRequirement } from './plugin-names'
import type { FixedPermission } from './plugin-permissions'
import { allowanceKey, type PluginAllowance } from './plugin-allowances'
import {
  declaredSettings,
  emptyRequired,
  type DeclaredSettings,
  type PluginSetting,
  type PluginSettingReach,
  type PluginSettingValue,
} from './plugin-settings'
export {
  PLUGIN_SETTING_CHARS,
  checkSetting,
  declaredSettings,
  effectiveSetting,
  type PluginSetting,
  type PluginSettingValue,
} from './plugin-settings'
export {
  PERMISSION_TABLE,
  PLUGIN_PERMISSIONS,
  describePermission,
  domainCovers,
  isPluginPermission,
  networkDomain,
  permissionRisk,
  type PermissionRisk,
  type PluginPermissionInfo,
} from './plugin-permissions'
export {
  PLUGIN_LOG_BUFFER_LIMIT,
  type PluginLogEntry,
  type PluginLogLevel,
  type PluginLogSource,
} from './plugin-host'

export const PLUGIN_NAMESPACE = 'sh.kettu'
/** The only version of the `sh.kettu` entry this app reads. */
export const PLUGIN_FORMAT = 1
/** The plugin API versions a script may ask for. */
export const PLUGIN_API_VERSIONS: readonly number[] = [1]

/** An installed plugin's id: `p` and 12 hex digits. */
export const PLUGIN_ID = /^p[0-9a-f]{12}$/
/** A key a plugin's setting is declared and addressed by. */
export const PLUGIN_SETTING_KEY = /^[a-z][a-zA-Z0-9_]{0,63}$/
/** A plugin's name as the format has it: lowercase letters, digits, `-` and `.`. */
export const PLUGIN_NAME = /^(?!.*(?:--|\.\.))[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/
/** The name of an item in a `sh.kettu/` subfolder, and of an MCP server in `mcp.json`. */
export const PLUGIN_ITEM_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/
/** What names a package held between inspect and install. */
export const PLUGIN_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** What a plugin's tool is called by its own script: letters, digits and `_`, 24 characters at most. */
export const PLUGIN_TOOL_NAME = /^[a-z][a-z0-9_]{0,23}$/
/** A tool as Kettu's MCP service lists it: the plugin's short name, `__`, then the tool's name. */
const PLUGIN_TOOL_LISTED = /^[a-z0-9_]{1,24}__[a-z][a-z0-9_]{0,23}$/
/** How long a tool's texts may be. How many tools and arguments there are is up to the plugin. */
export const PLUGIN_TOOL_LIMITS = {
  description: 4_000,
  enumValues: 256,
  enumChars: 200,
} as const
/** The most characters in a key of a plugin's own storage; what it holds has no limit. */
export const PLUGIN_STORAGE_KEY_CHARS = 128
/** Bounds for manifest catalog metadata (`tags` and `locales`/`i18n`), matching the Marketplace API. */
export const PLUGIN_METADATA_LIMITS = LISTING_METADATA_LIMITS
/** A secret's size in bytes at most. */
export const PLUGIN_SECRET_BYTES = 8_192
/** The one line of plain text a script may say about itself, such as who it is signed in as. */
export const PLUGIN_STATUS_CHARS = 120
/** Maximum raw byte length accepted by zero-permission plugin crypto and encoding primitives. */
export const PLUGIN_CRYPTO_MAX_BYTES = 1024 * 1024

export interface PluginCryptoSha256Input {
  data: string
  encoding?: 'utf8' | 'base64'
}

export interface PluginCryptoHmacSha256Input {
  key: string
  keyEncoding?: 'utf8' | 'base64' | 'hex'
  data: string
  dataEncoding?: 'utf8' | 'base64'
}

export interface PluginCryptoDigestResult {
  hex: string
  base64: string
}

export type PluginBase64EncodeInput =
  | { data: string; bytes?: undefined; urlSafe?: boolean }
  | { bytes: number[]; data?: undefined; urlSafe?: boolean }

export interface PluginBase64EncodeResult {
  base64: string
  byteLength: number
}

export interface PluginBase64DecodeInput {
  data: string
  output?: 'utf8' | 'bytes'
}

export interface PluginBase64DecodeResult {
  text?: string
  bytes?: number[]
  byteLength: number
}

import { isPluginStarter, PLUGIN_ITEM_PREFIX, pluginStarter } from './plugin-starter'

export { isPluginStarter, pluginStarter }

const ITEM_PREFIX = PLUGIN_ITEM_PREFIX

/** The id a plugin's skill or MCP server is kept by in the host's settings. */
export function pluginItemId(pluginId: string, name: string): string {
  return `${ITEM_PREFIX}${pluginId}:${name}`
}

/** The plugin and name a kept skill's or server's id names; null for any other source. */
export function pluginItem(id: string): { pluginId: string; name: string } | null {
  if (!id.startsWith(ITEM_PREFIX)) return null
  const rest = id.slice(ITEM_PREFIX.length)
  const colon = rest.indexOf(':')
  if (colon < 0) return null
  const pluginId = rest.slice(0, colon)
  const name = rest.slice(colon + 1)
  return PLUGIN_ID.test(pluginId) && PLUGIN_ITEM_NAME.test(name) ? { pluginId, name } : null
}

/**
 * Kettu's own events a manifest may name under `events`, each with the permission a plugin needs
 * to receive it, or the ones any of which will do. The `before` events and
 * `session.permissionRequested` are hooks that may act, each only as far as the permissions the
 * plugin holds; every other one is only told.
 */
export const PLUGIN_HOOK_EVENTS = {
  'session.created': 'sessions.summary',
  'session.started': 'sessions.summary',
  'session.renamed': 'sessions.summary',
  'session.archived': 'sessions.summary',
  'session.unarchived': 'sessions.summary',
  'session.activityChanged': 'sessions.summary',
  'session.output': 'sessions.content',
  'session.beforeSend': ['prompt.attach', 'prompt.rewrite'],
  'session.beforeRoute': 'routing.choose',
  'session.beforeTool': 'requests.check',
  'session.permissionRequested': ['requests.check', 'requests.decide'],
  'session.toolFinished': 'sessions.summary',
  'session.turnEnded': 'sessions.summary',
  'session.needsUser': 'sessions.summary',
  'session.pullRequestChanged': 'sessions.summary',
  'task.stepStarted': 'sessions.summary',
  'task.stepEnded': 'sessions.summary',
  'autofix.changed': 'sessions.summary',
  'workspace.changed': 'workspace.read',
} as const satisfies Record<string, FixedPermission | readonly FixedPermission[]>

export type PluginHookEvent = keyof typeof PLUGIN_HOOK_EVENTS

/** The permissions any of which lets a plugin receive the event. */
export function hookPermissions(event: PluginHookEvent): readonly FixedPermission[] {
  const needed: FixedPermission | readonly FixedPermission[] = PLUGIN_HOOK_EVENTS[event]
  return typeof needed === 'string' ? [needed] : needed
}

export function isPluginHookEvent(name: string): name is PluginHookEvent {
  return Object.hasOwn(PLUGIN_HOOK_EVENTS, name)
}

/** Where a plugin comes from. */
export type PluginSource =
  | {
      kind: 'local'
      /** A folder on the host with a plugin.json, in development; or the .zip it was added from. */
      path: string
      /** For one from a .zip: the plugin's name, by which a new .zip of it is its update. */
      zip?: string
    }
  | { kind: 'github'; url: string } // a repository or one folder in it, on github.com
  | { kind: 'kettu'; id: string } // a listing of the Kettu Marketplace, at its current version

/** The kinds of item the `sh.kettu/` folder holds, by its subfolder's name. */
export const PLUGIN_FOLDERS = ['commands', 'roles', 'workflows', 'themes', 'templates'] as const
export type PluginFolder = (typeof PLUGIN_FOLDERS)[number]

/** One item of a `sh.kettu/` subfolder: a file, or a folder with the kind's own file. */
export interface PluginItem {
  /** The file's or folder's name, which is what the item is known by. */
  name: string
  /** The name its own file gives it, when it gives one. */
  title?: string
  description: string
  /** For an artifact template: the built-in artifact type (`document`, `slides`, or `sheet`). */
  artifactType?: ArtifactTypeName
  /** The file that defines it, inside the package, with `/` between its parts. */
  path: string
}

export interface PluginSkill {
  name: string
  description: string
  /** Its folder inside the package. */
  path: string
}

/** A reply card bundled inside a plugin's `cards/` (or `sh.kettu/cards/`) folder. */
export interface PluginCard {
  /** The card's id from `card.json`. */
  name: string
  /** Display name from `card.json`, when given. */
  title?: string
  description: string
  locales?: Record<string, { name?: string; description?: string }>
  /** Its folder inside the package. */
  path: string
}

/** An MCP server of the package's `mcp.json`. */
export interface PluginServer {
  /** Its name in `mcp.json`. */
  name: string
  type: 'stdio' | 'streamable-http' | 'sse'
  /** The command line or URL it runs, as the package writes it. */
  runs: string
}

/** One argument of a plugin's tool: the part of JSON Schema Kettu checks a call against. */
export interface PluginToolArgument {
  type: 'string' | 'number' | 'integer' | 'boolean'
  description?: string
  /** For a string: the only values it takes. */
  enum?: string[]
  minimum?: number
  maximum?: number
}

/** What `tools/list` shows of a tool's arguments: an object that takes only the ones named. */
export interface PluginToolSchema {
  type: 'object'
  properties: Record<string, PluginToolArgument>
  required?: string[]
  additionalProperties: false
}

/**
 * A tool the plugin's script gives agents. The script exports a function of the same name, which
 * gets the arguments as one object and answers with the text the agent reads.
 */
export interface PluginTool {
  name: string
  description: string
  inputSchema: PluginToolSchema
}

/** The name a plugin's tool has on Kettu's MCP service: its plugin's short name, `__`, its own. */
export function pluginToolName(pluginName: string, tool: string): string {
  const short = pluginName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 24)
    .replace(/_+$/, '')
  return `${short || 'plugin'}__${tool}`
}

/** Whether a tool name has the shape of a plugin's tool on Kettu's MCP service. */
export function isPluginToolName(name: string): boolean {
  return PLUGIN_TOOL_LISTED.test(name)
}

/** The token that wakes a plugin for a call of one of its tools, which its activation lists. */
export function toolTrigger(tool: string): string {
  return `tool:${tool}`
}

/** A text by language tag, such as `en` and `zh-CN`. */
export type PluginTexts = Record<string, string>

/** Localized metadata for one language tag in a plugin manifest (`locales` or `i18n`). */
export type PluginLocaleEntry = Record<string, string> & {
  name?: string
  title?: string
  description?: string
  summary?: string
  about?: string
}

/** Localized metadata entries keyed by BCP-47 language tag (such as `en` or `zh-CN`). */
export type PluginLocales = Record<string, PluginLocaleEntry>

/** Tier 3 native plugin declaration under `extensions["sh.kettu"].native`. */
export type PluginNativeDecl = boolean | Record<string, unknown>

/** Summary of a validated plugin artifact template exposed to the renderer. */
export interface PluginTemplateSummary {
  /** Template identifier (`<pluginName>:<templateName>`). */
  id: string
  pluginId: string
  /** Template folder or file name inside `sh.kettu/templates/`. */
  name: string
  title: string
  summary: string
  type: ArtifactTypeName
  /** Starter file paths included in the template folder. */
  files: string[]
}

/**
 * A text in the language shown, else another region of it, else English, else the package's own
 * field.
 */
export function pluginText(texts: PluginTexts, own: string, locale: string): string {
  return pickLocalized(texts, locale)?.value ?? own
}

/** A setting's (or a select option's) title in the language shown. */
export function settingTitle(
  setting: Pick<PluginSetting, 'title' | 'titles'>,
  locale: string,
): string {
  return setting.titles ? pluginText(setting.titles, setting.title, locale) : setting.title
}

/** A setting's description in the language shown; empty without one. */
export function settingDescription(
  setting: Pick<PluginSetting, 'description' | 'descriptions'>,
  locale: string,
): string {
  const own = setting.description ?? ''
  return setting.descriptions ? pluginText(setting.descriptions, own, locale) : own
}

/** What a package holds and would run, read without installing or running any of it. */
export interface PluginContents extends DeclaredSettings {
  name: string
  /** The manifest's `displayName`, or its name. */
  title: string
  description: string
  version: string | null
  author: string | null
  homepage: string | null
  repository: string | null
  license: string | null
  /** The `sh.kettu` entry's titles and descriptions by language; empty without any. */
  titles: PluginTexts
  descriptions: PluginTexts
  /** Optional Marketplace category declared in the manifest. */
  category?: string | null
  /** Optional keyword tags declared under `extensions["sh.kettu"].tags`. */
  tags?: string[]
  /** Localized metadata merged from top-level `i18n`/`locales` and `extensions["sh.kettu"].locales`. */
  locales?: PluginLocales
  /** Whether the package declares a Tier 3 native plugin (`sh.kettu.native` or `native.json`). */
  native?: boolean
  /** The programs of its own it brings, one for each system; absent without any. */
  programs?: PluginNative
  /** The Kettu versions the package says it supports, as a semver range; null when it says none. */
  kettu: string | null
  /** The icon as a data URL; null without one Kettu shows. */
  icon: string | null
  skills: PluginSkill[]
  servers: PluginServer[]
  commands: PluginItem[]
  roles: PluginItem[]
  workflows: PluginItem[]
  themes: PluginItem[]
  templates: PluginItem[]
  /** Reply cards bundled in the plugin's `cards/` (or `sh.kettu/cards/`) folder; absent without any. */
  cards?: PluginCard[]
  /** What its skills and commands let an agent do without asking; absent from older hosts. */
  allows?: PluginAllowance[]
  /** The script's file inside the package and the plugin API version it asks for; null without one. */
  script: { entry: string; api: number } | null
  /** What the script asks for, as declared. */
  permissions: string[]
  /** The events of `PLUGIN_HOOK_EVENTS` that wake the script, as declared. */
  events: string[]
  /** The tools the script gives agents; empty without the `tools` permission. */
  tools: PluginTool[]
  /** When its script runs by itself; absent when it does not, and from older hosts. */
  background?: PluginBackgroundDecl
  /** The functions its script offers other plugins; absent without any, and from older hosts. */
  provides?: PluginProvide[]
  /** The names of the plugins it needs; absent without any, and from older hosts. */
  requires?: string[]
  /** The views the package declares; its script gives their data. */
  views: PluginViewDecl[]
  /** The actions Search lists for it and its script runs; absent from a host older than them. */
  actions?: PluginActionDecl[]
  /** What the package puts into content slots; absent from a host older than them. */
  slots?: PluginSlotDecl[]
  /** The sources of the composer's `@` menu; empty without the `prompt.attach` permission. */
  mentions: PluginMentionDecl[]
  /** The kinds of link in replies the plugin draws as references. */
  links: PluginLinkDecl[]
  /** The notification channels it declares; absent from a host older than them. */
  channels?: PluginChannelDecl[]
  /** The bidirectional Bot channels it declares; absent from a host older than them. */
  botChannels?: PluginBotChannelDecl[]
  /** Pluggable E2EE cloud sync storage backend declaration; omitted or null when undeclared. */
  syncBackend?: PluginSyncBackendDecl | null
  /** Pluggable memory storage backend declaration; omitted or null when undeclared. */
  memoryBackend?: PluginMemoryBackendDecl | null
  /** Pluggable external quota source declaration; omitted or null when undeclared. */
  quotaSource?: PluginQuotaSourceDecl | null
  /** Portable hooks in the package, which never run in Kettu. */
  hooks: boolean
  /** What was reported and left out: unknown manifest fields, items that do not read. */
  warnings: string[]
}

/** An inspected package waiting for the user's answer; nothing of it is installed or has run. */
export interface PluginPlan {
  /** Names the held package for plugins.install or plugins.discard. */
  token: string
  source: PluginSource
  contents: PluginContents
  /** The installed plugin this would replace, when the source is installed already. */
  replaces: string | null
  /** Why Install stays off; null from hosts that skip a skill whose name is taken. */
  blocked: string | null
  /** Its skills left out, since another skill has the name; absent from older hosts. */
  skipped?: PluginSkippedSkill[]
  /** The recall that names the package: Install then takes the user's yes to it, by its id. */
  recall?: PluginRecallNotice | null
  /** The program of its own for that computer; absent for a package that brings none. */
  program?: PlannedProgram
  /** The plugins it needs, each with its own plan while it is missing; absent from older hosts. */
  requires?: PluginRequiredPlan[]
}

/** A plugin a package needs, as its consent shows it. */
export interface PluginRequiredPlan extends PluginRequirement {
  /** What would be installed with it; null unless `state` is `missing`. */
  plan: PluginPlan | null
}

/**
 * Whether two plans of the same source ask the person for the same consent: the same package
 * version, script and permissions, hooks, what its skills and commands allow, and the servers, tools
 * and channels it adds. One consent
 * given for a plan read on one computer only covers a plan read on another that matches it.
 */
export function sameConsent(a: PluginPlan, b: PluginPlan): boolean {
  return consentSignature(a.contents) === consentSignature(b.contents)
}

function consentSignature(contents: PluginContents): string {
  const sorted = (list: readonly string[]): string[] => [...list].sort()
  return JSON.stringify({
    version: contents.version,
    native: contents.native === true,
    programs: contents.programs ?? null,
    script: contents.script,
    permissions: sorted(contents.permissions),
    events: sorted(contents.events),
    servers: contents.servers.map((server) => [server.name, server.type, server.runs]),
    allows: sorted((contents.allows ?? []).map(allowanceKey)),
    tools: contents.tools,
    channels: contents.channels ?? [],
    botChannels: contents.botChannels ?? [],
    syncBackend: contents.syncBackend ?? null,
    memoryBackend: contents.memoryBackend ?? null,
    quotaSource: contents.quotaSource ?? null,
    hooks: contents.hooks,
    background: contents.background ?? null,
    provides: contents.provides ?? [],
    requires: contents.requires ?? [],
  })
}

/** A skill of a plugin left out, since a skill Kettu keeps from elsewhere has its name. */
export interface PluginSkippedSkill {
  name: string
  /** Where the skill of that name came from, as the skills list shows it. */
  from: string
}

/** An MCP server added or modified by a held plugin update. */
export interface PluginHeldServer extends PluginServer {
  /** Whether this server is newly added or modifies an installed server. */
  change: 'added' | 'changed'
  /** Canonical SHA-256 digest of the server definition and bundled executable(s) for approval checks. */
  digest?: string
}

/**
 * A newer version that waits for the user, since it adds a script, permissions, MCP servers, native
 * access, or something an agent may do without asking.
 */
export interface PluginHeldUpdate {
  version: string | null
  /** The commit or listing version that names it. */
  revision: string
  /** True when held from re-parsing the installed local package after a Kettu version change. */
  local?: true
  script: boolean
  /** The permissions it asks for that the installed version does not have. */
  permissions: string[]
  /** Every permission it declares, the ones the installed version has too; absent from older hosts. */
  declared?: string[]
  /** MCP servers added or modified compared to the installed version; absent from older hosts. */
  servers?: PluginHeldServer[]
  /** Whether the update adds or changes a `native` declaration or bundled native binary; absent from older hosts. */
  native?: boolean
  /** Canonical SHA-256 digest of the update's `native` declaration/files for approval checks. */
  nativeDigest?: string
  /** What its skills and commands newly let an agent do without asking; absent without any. */
  allows?: PluginAllowance[]
  /** Its Bot channels that send messages of the Bot's own; absent without any and from older hosts. */
  sends?: string[]
  foundAt: number
}

/** A newer version with unchanged permissions, waiting for manual confirmation when auto-update is off. */
export interface PluginAvailableUpdate {
  version: string | null
  /** The commit or listing version that names it. */
  revision: string
  /** Its Bot channels that send messages of the Bot's own; absent without any and from older hosts. */
  sends?: string[]
  foundAt: number
}

/**
 * A version the user chose to skip: it is not offered again until the user restores it, and a
 * newer one is offered as usual.
 */
export interface PluginSkippedUpdate {
  version: string | null
  /** The commit or listing version that names it. */
  revision: string
  /** What it asked for beyond the installed version, when it waited for that; null otherwise. */
  held: PluginHeldUpdate | null
  skippedAt: number
}

/** What a plugin's script added beside its package, kept by ids of the plugin's own. */
export interface PluginAdded {
  servers: PluginServer[]
  skills: { name: string; description: string }[]
  commands: { name: string; description: string }[]
}

/** A plugin installed on the host. */
export interface InstalledKettuPlugin {
  id: string
  source: PluginSource
  /** Added from a folder: only on this host, changed by Reload. */
  development: boolean
  enabled: boolean
  installedAt: number
  updatedAt: number
  /** The commit or listing version installed; null for a folder. */
  revision: string | null
  /** For a listing: `@<publisher>/<slug>`. */
  origin: string | null
  contents: PluginContents
  /** The ids its skills and MCP servers are kept by, and its workflows' ids in the library. */
  kept: { skills: string[]; servers: string[]; workflows: string[] }
  /** What its script added while it ran; absent when it added nothing, and from older hosts. */
  added?: PluginAdded
  /** The version before the last update, which Roll back returns to; null without one. */
  previous: { version: string | null; revision: string | null; automatic?: boolean } | null
  held: PluginHeldUpdate | null
  /** Newer version with no added script or permissions, waiting for manual update when safe auto-update is off. */
  availableUpdate?: PluginAvailableUpdate | null
  /** The version the user skipped, which `plugins.restoreUpdate` offers again; absent from older hosts. */
  skippedUpdate?: PluginSkippedUpdate | null
  /** Why the last check for an update failed; null when it did not. */
  updateError: string | null
  /** Its skills left out, since another skill has the name; absent from older hosts. */
  skipped?: PluginSkippedSkill[]
  /** What each declared setting but a secret holds now; absent from older hosts. */
  values?: Record<string, PluginSettingValue>
  /** What each `folder` and `file` setting that holds something opens; absent from older hosts. */
  reach?: Record<string, PluginSettingReach>
  /** The secrets that are set, by key, never their values; absent from older hosts. */
  secretsSet?: string[]
  /** The notice kinds the user sends to each declared channel, by its id; absent from older hosts. */
  channelKinds?: Record<string, PluginNoticeKind[]>
  /**
   * What its script is doing: `active` while loaded, `idle` until something wakes it, `disabled`
   * after crashing too often; null without a script or while the plugin is off. Absent from older
   * hosts.
   */
  scriptState?: 'idle' | 'active' | 'disabled' | null
  /** The line of plain text its script last set about itself; absent from older hosts. */
  status?: string | null
  /** The agents its tools go to; absent from older hosts, which give them to every agent. */
  toolAgents?: 'all' | AgentId[]
  /** What the user decided about it on its page; absent from older hosts. */
  controls?: PluginControls
  /** Whether the user lets the local network reach what it listens on; absent from older hosts. */
  listenLan?: boolean
  /** What its script listens on now; absent from older hosts. */
  listeners?: PluginListenerInfo[]
  /** What other plugins call it by; null when nothing does, absent from older hosts. */
  address?: string | null
  /** The plugins it needs, as they stand; absent without any, and from older hosts. */
  requires?: PluginRequirement[]
  /** When its script last woke by itself and does next; absent when it does not. */
  background?: PluginBackgroundInfo
  /** The key combinations it holds in every app now; absent without any. */
  shortcuts?: string[]
  /** Memory layers currently routed to this plugin's `memoryBackend` (for uninstall impact previews). */
  activeMemoryLayers?: MemoryLayer[]
  /** The recall that names it, and whether it is off for it; null without one, absent from older hosts. */
  recall?: PluginRecallState | null
  /** The program of its own on this host; absent for one that brings none, and from older hosts. */
  program?: InstalledProgramStatus
  /** The fingerprint of its package, which names it in a report; absent from older hosts. */
  fingerprint?: string
}

/** An address of this computer a plugin's script answers requests at, with `network.listen`. */
export interface PluginListenerInfo {
  /** What the plugin calls it. */
  name: string
  address: string
  /** Where the local network reaches it; null while it is kept to this computer. */
  lanAddress: string | null
}

/**
 * How an installed plugin stands, as Kettu judges it: `recalled` while a recall keeps it off,
 * `needsSetup` while a required setting is empty, `error` once its script was stopped for crashing
 * too often. A script's own status line never changes it.
 */
export type PluginState = 'ready' | 'needsSetup' | 'off' | 'error' | 'recalled'

/** The required settings that show and are empty: nothing but spaces, a secret not set. */
export function missingSettings(
  plugin: Pick<InstalledKettuPlugin, 'contents' | 'values' | 'secretsSet'>,
): PluginSetting[] {
  return emptyRequired(
    declaredSettings(plugin.contents),
    plugin.values ?? {},
    plugin.secretsSet ?? [],
  )
}

export function pluginState(plugin: InstalledKettuPlugin): PluginState {
  if (plugin.recall?.stopped) return 'recalled'
  if (!plugin.enabled) return 'off'
  if (plugin.scriptState === 'disabled') return 'error'
  return missingSettings(plugin).length > 0 ? 'needsSetup' : 'ready'
}

/**
 * A fingerprint of an installed plugin's state for views that depend on its package or settings.
 * Covers `updatedAt`, enablement, setting values and which secrets are set so views refresh even
 * against an older host that did not bump `updatedAt` on setting changes.
 */
export function pluginViewRevision(
  plugin: Pick<InstalledKettuPlugin, 'updatedAt' | 'enabled' | 'values' | 'secretsSet'>,
): string {
  const values = Object.entries(plugin.values ?? {}).sort(([a], [b]) => a.localeCompare(b))
  const secrets = [...(plugin.secretsSet ?? [])].sort()
  return JSON.stringify([plugin.updatedAt, plugin.enabled, values, secrets])
}

/**
 * The status line a script sets, as Kettu keeps it: one line of at most `PLUGIN_STATUS_CHARS`
 * characters with its spaces and control characters folded, or null to clear it. Throws for
 * anything else, so a script learns why.
 */
export function pluginStatusText(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') throw new Error('The status must be a text, or null to clear it')
  // eslint-disable-next-line no-control-regex
  const line = value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()
  if ([...line].length > PLUGIN_STATUS_CHARS) {
    throw new Error(`The status takes at most ${PLUGIN_STATUS_CHARS} characters`)
  }
  return line === '' ? null : line
}

/** A plugin's command, role, theme or template as its own feature reads it. */
export interface PluginResource extends PluginItem {
  pluginId: string
  /** The plugin's name, which qualifies its commands. */
  pluginName: string
  plugin: string
  /** The file on the host. */
  file: string
}

/** The spec an MCP server of a plugin is kept with, and what it could not carry over. */
export interface PluginServerSpec {
  name: string
  spec: McpSpec
}

/** Maximum custom project display name length accepted by `projects.add`. */
export const PLUGIN_PROJECT_NAME_MAX = 200
/** Maximum optional reason length accepted by `projects.add`. */
export const PLUGIN_PROJECT_REASON_MAX = 500
/** Maximum raw path length accepted by `projects.add`. */
export const PLUGIN_PROJECT_PATH_MAX = 4_096
/** How long a `projects.add` confirmation card waits for the user before expiring. */
export const PLUGIN_PROJECT_ADD_CONFIRM_MS = 90_000

/** Minimal project info returned to a plugin by `projects.add`. */
export interface PluginProjectInfo {
  /** Canonical local folder path of the project. */
  path: string
  /** Sidebar display name of the project. */
  name: string
}

/** Input passed by a plugin script to `kettu.call('projects.add', input)`. */
export interface PluginProjectAddInput {
  /** Absolute local folder path (or ~/... home-relative path) on this host. */
  path: string
  /** Optional custom sidebar display name (at most 200 characters). */
  name?: string
  /** Optional short explanation shown to the user in the confirmation card (at most 500 characters). */
  reason?: string
}

/** Result returned to a plugin script from `kettu.call('projects.add', input)`. */
export type PluginProjectAddResult =
  | { outcome: 'added'; added: true; project: PluginProjectInfo }
  | { outcome: 'already_registered'; added: false; project: PluginProjectInfo }
  | { outcome: 'declined'; added: false; project: null }
  | { outcome: 'expired'; added: false; project: null }

/** Confirmation card payload broadcast by the host when a plugin calls `projects.add`. */
export interface PluginProjectAddAsk {
  requestId: string
  pluginId: string
  /** Package name (`plugin.json` `name`), used as icon fallback color seed. */
  pluginName: string
  /** Human-readable plugin title shown on the confirmation card. */
  pluginTitle: string
  /** Optional validated data URL icon from the plugin package. */
  pluginIcon: string | null
  /** Canonical local folder path on the asking host. */
  path: string
  /** Folder basename derived from `path` on the asking host's platform. */
  folderName: string
  /** Display name that will appear in the sidebar (custom `name` if given, else `folderName`). */
  name: string
  /** True when the plugin requested a custom display name differing from `folderName`. */
  customName?: boolean
  /** Optional plugin-supplied reason displayed in the card's reason slot. */
  reason?: string
  /** Host display name as known by the asking host. */
  hostName: string
  /** Epoch milliseconds when this confirmation card expires. */
  expiresAt: number
}

/** What the host tells its clients of plugins. */
export type PluginEvent =
  | { type: 'plugins.changed' } // an installed plugin changed; a page showing them reads again
  | { type: 'plugins.projectAddAsked'; ask: PluginProjectAddAsk }
  | { type: 'plugins.projectAddSettled'; requestId: string }
  // A plugin removed a memory entry, which no session's thread could offer Undo for: `memory.undo`
  // with `undo` brings it back, while the entry is as that left it.
  | { type: 'memory.forgotten'; plugin: string; title: string; undo: string }
