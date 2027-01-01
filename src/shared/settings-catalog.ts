// Every row of the Settings page as data: where it is, the catalog keys of its words, how its value
// reads and changes, and what agents may do with it. The page draws its rows' words from here, and
// Kettu's settings tools read the same entries, so a row added to the page is one agents see.

import { defaultAgentChoice, defaultAgentPatch } from './agent-availability'
import { isFullAccessMode, isUnrestrictedSandboxMode, takesOptionalPermissionModes } from './agents'
import { atLimitEntries } from './settings-catalog-at-limit'
import { compactEntries } from './settings-catalog-compact'
import { guardrailEntries } from './settings-catalog-guardrail'
import { ROLE_SETTINGS_CATALOG } from './settings-catalog-roles'
import { IN_APP_TOAST_DURATIONS } from './attention-toast'
import { AUTOFIX_FAILURES_MAX, AUTOFIX_FAILURES_MIN } from './autofix'
import {
  CLOSE_BEHAVIORS,
  chooseCloseBehavior,
  closeBehavior,
  type CloseBehavior,
} from './close-behavior'
import { IDLE_ARCHIVE_DAYS } from './idle-archive'
import { IDLE_RELEASE_MODES } from './idle-release'
import { LOCALE_NAMES, LOCALES } from './locale'
import type { MemoryLayer } from './memory'
import {
  NOTIFICATION_SOUND_PRESETS,
  NOTIFICATION_SOUND_TIMINGS,
  type NotificationSoundPreset,
  type NotificationSoundScenario,
} from './notification-sounds'
import type { Platform } from './platform'
import type { PluginSetting } from './plugin-settings'
import { modelLineEntries } from './settings-catalog-model-line'
import { pluginSettingEntries } from './settings-catalog-plugins'
import { questionSettingEntries } from './settings-catalog-questions'
import { remoteDesktopEntries } from './settings-catalog-remote-desktop'
import { replyCardEntries } from './settings-catalog-reply-cards'
import {
  hasCredentials,
  normalizeBrowserProxyCatalogValue,
  redactProxyCredentials,
} from './proxy-text'
import {
  APP_ICONS,
  AUTO_EXPAND_DEPTHS,
  AUTO_EXPAND_TOOLS,
  checkCustomProxyUrl,
  cjkFontKey,
  CODE_SIZE_MAX,
  CODE_SIZE_MIN,
  CONVERSATION_WIDTHS,
  DEFAULT_TRAY_ICON_COLOR,
  EFFORT_STYLES,
  isFontFamilyName,
  isSessionTitleConstraints,
  isTrayIconColor,
  MAX_FONT_FAMILY_CHARS,
  MAX_SESSION_TITLE_CONSTRAINTS_CHARS,
  normalizeCustomProxyUrl,
  normalizeTrayIconColor,
  type UserFontRole,
  NEW_SESSION_LISTS,
  NEW_SESSION_WORKSPACES,
  REMOTE_PREVENT_SLEEP_MODES,
  RUNNING_SENDS,
  SIDEBAR_ARRANGEMENTS,
  SIDEBAR_STYLES,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TEXT_SIZE_MAX,
  TEXT_SIZE_MIN,
  UI_SIZE_MAX,
  UI_SIZE_MIN,
  THIS_COMPUTER_NAMES,
  THOUGHT_EXPAND_MODES,
  TOKEN_UNITS,
  TRAY_ICON_STYLES,
  TURN_USAGE_DISPLAYS,
  ZOOM_PERCENT_MAX,
  ZOOM_PERCENT_MIN,
  type AgentProxySettings,
  type OwnSidebarPage,
  type KettuToolbarItem,
  type SettingsFile,
  type SettingsPatch,
  type DefaultAgentUnset,
} from './settings'
import type { SettingsPart } from './settings-places'
import { onSystem, type SettingSystem } from './settings-systems'
import { NO_WIDER_THAN_AUTO, type PluginAccess } from './settings-plugins'
import {
  CUSTOMIZABLE_SHORTCUT_MAP,
  DEFAULT_STOP_SESSION_SHORTCUT,
  resolveShortcut,
  type CustomizableShortcutId,
} from './shortcuts'
import { SIDEBAR_GROUPINGS } from './sidebar-grouping'
import { STARTED_LIMIT_MAX, STARTED_LIMIT_MIN, type StartedLimitKey } from './started-sessions'
import type { AgentId, HarnessId } from './thread'
import { WORKING_STEP_LIMITS, type WorkingStepLimit } from './workflow'

export * from './settings-places'

/**
 * Where a row is: a section of Settings, or `marketplace` for a plugin's settings, which are on the
 * plugin's own page there.
 */
export type CatalogSection = SettingsPart | 'marketplace'

/**
 * What a row's value is: one the tools may change (a switch, a choice, a number, a text), one they
 * only read (a path, an account's facts), a secret they read only as set or not, a list they count,
 * or an action the user takes on the page.
 */
export type SettingKind =
  'switch' | 'choice' | 'number' | 'text' | 'path' | 'secret' | 'list' | 'info' | 'action'

/**
 * `read`: agents never change it. `change`: as the session's mode allows. `ask`: asks below Auto.
 * `raise`: a number that asks below Auto when raised, and is lowered as the session's mode allows.
 */
export type SettingAccess = 'read' | 'change' | 'ask' | 'raise'

/** `host`: on every host. `desktop`: the desktop app's own, its window's or its computer's. */
export type SettingPart = 'host' | 'desktop'

export type SettingScalar = string | number | boolean | null

/** A key of the settings catalog, or of another namespace as `usage:key`. */
export type TextKey = string

/** A text that differs by system, as Dock and taskbar do; `other` for the rest. */
export type PlatformText = { mac?: TextKey; windows?: TextKey; linux?: TextKey; other: TextKey }

export type EntryText = TextKey | PlatformText

/** How a choice reads: a catalog key, words as they are, or words that differ by system. */
export type OptionLabel =
  | { key: TextKey; params?: Record<string, string> }
  | { text: string }
  | { platform: Partial<Record<'mac' | 'windows' | 'linux', string>> & { other: string } }

export interface SettingOption {
  value: SettingScalar
  label: OptionLabel
}

/** A setting a plugin declares, as the catalog lists it: its words are the plugin's own. */
export type CatalogPluginSetting = PluginSetting

export interface CatalogPlugin {
  id: string
  /** In the interface language. */
  title: string
  settings: readonly CatalogPluginSetting[]
}

export interface CatalogMemoryBackend {
  id: string
  /** Localized display name. */
  name: string
  layers: readonly MemoryLayer[]
}

/** What the host knows when it lists its entries: its system, whether it draws a window. */
export interface CatalogContext {
  platform: Platform
  /** The settings' owner is the desktop app, so its window's and computer's rows apply. */
  desktop: boolean
  /** Kettu's cloud services are on. */
  cloud: boolean
  /** The agents of the host, for the rows of each agent's page and the default agent's choice. */
  agents: readonly { id: AgentId; name: string; harnessId: HarnessId }[]
  /** The harnesses of the host, for the rows of each harness's page. */
  harnesses: readonly { id: HarnessId; name: string }[]
  /** The modes each agent's new sessions may start in, by agent; absent before it was used. */
  modes: Readonly<Partial<Record<AgentId, readonly { value: string; name: string }[]>>>
  /** The plugins that are installed, with the settings each declares. */
  plugins: readonly CatalogPlugin[]
  /** Installed pluggable memory backend plugins available for routing selection. */
  memoryBackends?: readonly CatalogMemoryBackend[]
}

export interface CatalogEntry {
  section: CatalogSection
  /** The row's id on its page, which a search result scrolls to and flashes. */
  row: string
  /** The label of the group the row shows under, when it has one. */
  group?: EntryText
  name: EntryText
  description?: EntryText
  keywords?: TextKey | readonly TextKey[]
  part: SettingPart
  kind: SettingKind
  access?: SettingAccess
  /**
   * What a plugin that may change settings may do with it, which asks the user nothing. A row with
   * `access` `ask` or `raise` has to say, and is closed until it does; any other is open.
   */
  plugins?: PluginAccess
  /** Its value names who gets the user's data, so what a plugin did names the new one. */
  sendsData?: true
  /** For a row that always asks, or asks when raised: what changing it opens up, on the card. */
  warning?: TextKey
  /** Values for its words' placeholders, such as a shortcut's keys, on the host's system. */
  params?(platform: Platform): Record<string, string>
  /**
   * A row of each agent's, harness's or plugin's own page, named by its id. A plugin's row is
   * named `pluginId:key`, one per setting the plugin declares.
   */
  item?: 'agent' | 'harness' | 'plugin'
  /**
   * For a row whose words are the plugin's own: its name and description as they are, in place of
   * the catalog's keys.
   */
  literal?(ctx: CatalogContext, item: string | null): { name: string; description?: string }
  /** Where the page shows the row, when it is not `row` on the section's page. */
  target?(item: string | null): { item: string | null; row: string }
  /** The value lives in a plugin's own record or in MemoryService's settings, not in the settings file. */
  store?: 'plugin' | 'memory'
  /** The only systems that have the row; `on` never asks for the system itself. */
  systems?: readonly SettingSystem[]
  /** Whether the host has the row; always when absent. */
  on?(ctx: CatalogContext, item: string | null): boolean
  options?:
    readonly SettingOption[] | ((ctx: CatalogContext, item: string | null) => SettingOption[])
  /** A number's bounds and the unit it reads in. */
  min?: number
  max?: number
  /** 对数值型设置项，允许设为 null 表示无限制。 */
  nullable?: true
  /** A text's length at most. */
  chars?: number
  /** 对文本类设置值在校验前执行规范化（如去空白、别名归一化），确保与 `get` 读回值一致。 */
  normalize?(value: string): string
  check?(value: string): boolean
  /** 可选：将文本或特殊值映射为本地化文案键（如内置浏览器代理的 `follow` / `direct`）。 */
  valueLabel?(value: SettingScalar): TextKey | null
  /** For a row whose item says what it takes: that in words, and a given value as it takes it. */
  own?(
    ctx: CatalogContext,
    item: string | null,
  ): { takes: string; coerce(value: unknown): { value: SettingScalar } | { error: string } } | null
  /** The value in the settings file; absent for what the host reads elsewhere, as a fact. */
  get?(file: SettingsFile, item: string | null): SettingScalar
  /** The patch that sets the value, for the kinds agents may change. */
  patch?(value: SettingScalar, file: SettingsFile, item: string | null): SettingsPatch
}

const ON_OFF: readonly SettingOption[] = [
  { value: true, label: { key: 'agentSettings.on' } },
  { value: false, label: { key: 'agentSettings.off' } },
]

function choices(
  values: readonly SettingScalar[],
  key: (value: string) => TextKey,
): SettingOption[] {
  return values.map((value) => ({ value, label: { key: key(String(value)) } }))
}

// The sidebar's groupings, by project or by status.
const GROUPINGS = choices(SIDEBAR_GROUPINGS, (mode) => `appearance.sidebarGrouping.${mode}.name`)

const isAgent = (ctx: CatalogContext, item: string | null): boolean =>
  ctx.agents.some((agent) => agent.id === item)
const isHarness = (ctx: CatalogContext, item: string | null): boolean =>
  ctx.harnesses.some((harness) => harness.id === item)

/** A switch of the file's own: true while the value is. */
function flag<S extends keyof SettingsPatch>(
  section: S,
  key: string,
  read: (file: SettingsFile) => boolean,
): Pick<CatalogEntry, 'kind' | 'options' | 'get' | 'patch'> {
  return {
    kind: 'switch',
    options: ON_OFF,
    get: (file) => read(file),
    patch: (value) => ({ [section]: { [key]: value === true } }) as SettingsPatch,
  }
}

/** A face of the user's own for one kind of text; empty goes back to the theme's. */
function userFont(role: UserFontRole): CatalogEntry {
  return {
    section: 'appearance',
    row: `font-${role}`,
    group: 'appearance.groups.text',
    name: `appearance.fonts.${role}.name`,
    description: `appearance.fonts.${role}.description`,
    keywords: 'appearance.fonts.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'text',
    chars: MAX_FONT_FAMILY_CHARS,
    check: (value) => value === '' || isFontFamilyName(value),
    get: (file) => file.appearance.fonts[role] ?? null,
    patch: (value, file) => {
      const fonts = { ...file.appearance.fonts }
      if (value === '' || value === null) delete fonts[role]
      else fonts[role] = String(value)
      return { appearance: { fonts } }
    },
  }
}

/** An optional Chinese face for one kind of text; empty falls back to the system Chinese face. */
function userCjkFont(role: UserFontRole): CatalogEntry {
  const key = cjkFontKey(role)
  return {
    section: 'appearance',
    row: `font-${role}-cjk`,
    group: 'appearance.groups.text',
    name: `appearance.fonts.${role}.cjkName`,
    description: `appearance.fonts.${role}.cjkDescription`,
    keywords: 'appearance.fonts.cjkKeywords',
    part: 'desktop',
    access: 'change',
    kind: 'text',
    chars: MAX_FONT_FAMILY_CHARS,
    check: (value) => value === '' || isFontFamilyName(value),
    get: (file) => file.appearance.fonts[key] ?? null,
    patch: (value, file) => {
      const fonts = { ...file.appearance.fonts }
      if (value === '' || value === null) delete fonts[key]
      else fonts[key] = String(value)
      return { appearance: { fonts } }
    },
  }
}

/** Whether the sidebar lists a page; its place among the others is set in the list only. */
function sidebarPage(page: OwnSidebarPage): CatalogEntry {
  return {
    section: 'layout',
    row: `sidebar-${page}`,
    group: 'appearance.groups.sidebar',
    name: `appearance.sidebarPages.${page}`,
    description: 'appearance.sidebarPages.description',
    keywords: 'appearance.sidebarPages.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'switch',
    options: ON_OFF,
    get: (file) => !file.appearance.sidebarHidden.includes(page),
    patch: (value, file) => {
      const others = file.appearance.sidebarHidden.filter((hidden) => hidden !== page)
      return { appearance: { sidebarHidden: value === true ? others : [...others, page] } }
    },
  }
}

/** 单项可自定义快捷键在设置目录中的元数据，支持设置搜索检索与高亮跳转。 */
function customShortcut(id: CustomizableShortcutId): CatalogEntry {
  const def = CUSTOMIZABLE_SHORTCUT_MAP[id]
  return {
    section: 'shortcuts',
    row: `shortcut-${id}`,
    group: `shortcuts.groups.${def.group}`,
    name: `shortcuts.items.${id}.name`,
    description: `shortcuts.items.${id}.description`,
    keywords: 'shortcuts.keywords',
    part: 'desktop',
    kind: 'info',
    ...(def.desktopOnly ? { on: (ctx) => ctx.desktop } : {}),
    get: (file) => resolveShortcut(id, file.shortcuts?.overrides),
  }
}

/** Whether the title bar toolbar shows a button; order and side are changed in Settings. */
function toolbarButton(item: KettuToolbarItem | 'history'): CatalogEntry {
  return {
    section: 'layout',
    row: `toolbar-${item}`,
    group: 'appearance.groups.toolbar',
    name: `appearance.toolbar.items.${item}`,
    description: 'appearance.toolbar.rowDescription',
    keywords: 'appearance.toolbar.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'switch',
    options: ON_OFF,
    get: (file) => !file.appearance.toolbarHidden.includes(item),
    patch: (value, file) => {
      const others = file.appearance.toolbarHidden.filter((hidden) => hidden !== item)
      return { appearance: { toolbarHidden: value === true ? others : [...others, item] } }
    },
  }
}

function pick<S extends keyof SettingsPatch>(
  section: S,
  key: string,
  read: (file: SettingsFile) => SettingScalar,
  options: readonly SettingOption[],
): Pick<CatalogEntry, 'kind' | 'options' | 'get' | 'patch'> {
  return {
    kind: 'choice',
    options,
    get: (file) => read(file),
    patch: (value) => ({ [section]: { [key]: value } }) as SettingsPatch,
  }
}

const SOUND_PRESET_OPTIONS: readonly SettingOption[] = NOTIFICATION_SOUND_PRESETS.map((value) => ({
  value,
  label: { key: `notifications.sound.presets.${value}` },
}))

/** One scenario's built-in notification sound choice inside Settings › Notifications › How. */
function notificationSoundScenario(scenario: NotificationSoundScenario): CatalogEntry {
  return {
    section: 'notifications',
    row: 'sound',
    group: 'notifications.groups.how',
    name: `notifications.sound.scenarios.${scenario}`,
    description: `notifications.sound.scenarioDescriptions.${scenario}`,
    keywords: 'notifications.sound.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'choice',
    options: SOUND_PRESET_OPTIONS,
    get: (file) => file.notifications.sounds[scenario],
    patch: (value) => ({
      notifications: { sounds: { [scenario]: value as NotificationSoundPreset } },
    }),
  }
}

/** An optional guardrail limit on the sessions agents start (null = unlimited). */
function startedLimit(
  key: StartedLimitKey,
): Pick<CatalogEntry, 'access' | 'kind' | 'min' | 'max' | 'nullable' | 'get' | 'patch'> {
  return {
    access: 'change',
    kind: 'number',
    min: STARTED_LIMIT_MIN,
    max: STARTED_LIMIT_MAX,
    nullable: true,
    get: (file) => file.startedSessions[key],
    patch: (value) => ({ startedSessions: { [key]: value === null ? null : Number(value) } }),
  }
}

const ENTRIES = {
  // ---- General
  'general.language': {
    section: 'general',
    row: 'language',
    group: 'general.groups.language',
    name: 'general.language.name',
    description: 'general.language.description',
    keywords: 'general.language.keywords',
    part: 'desktop',
    access: 'change',
    ...pick('general', 'language', (file) => file.general.language, [
      { value: 'system', label: { key: 'agentSettings.system' } },
      ...LOCALES.map((locale) => ({ value: locale, label: { text: LOCALE_NAMES[locale] } })),
    ]),
  },
  'general.send-key': {
    section: 'conversation',
    row: 'send-key',
    group: 'conversation.groups.composer',
    name: 'general.sendKey.name',
    description: 'general.sendKey.description',
    keywords: 'general.sendKey.keywords',
    part: 'desktop',
    access: 'change',
    ...pick('general', 'sendKey', (file) => file.general.sendKey, [
      { value: 'enter', label: { text: 'Enter' } },
      {
        value: 'mod-enter',
        label: { platform: { mac: '⌘ Enter', other: 'Ctrl+Enter' } },
      },
    ]),
  },
  'general.running-send': {
    section: 'conversation',
    row: 'running-send',
    group: 'conversation.groups.composer',
    name: 'general.runningSend.name',
    description: 'general.runningSend.description',
    keywords: 'general.runningSend.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'general',
      'runningSend',
      (file) => file.general.runningSend,
      choices(RUNNING_SENDS, (mode) => `general.runningSend.${mode}`),
    ),
  },
  'general.default-agent': {
    section: 'agents',
    row: 'default-agent',
    group: 'agents.groups.default',
    name: 'general.defaultAgent.name',
    description: 'general.defaultAgent.description',
    part: 'host',
    access: 'change',
    kind: 'choice',
    options: (ctx) => [
      { value: 'last', label: { key: 'general.defaultAgent.lastUsed' } },
      { value: null, label: { key: 'general.defaultAgent.askEachTime' } },
      ...ctx.agents
        .filter((agent) => agent.id !== 'fake-agent')
        .map((agent) => ({ value: agent.id, label: { text: agent.name } })),
    ],
    get: (file) => {
      const choice = defaultAgentChoice(file.general)
      return choice === 'ask' ? null : choice
    },
    patch: (value, file) => ({
      general: defaultAgentPatch((value ?? 'ask') as AgentId | DefaultAgentUnset, file.general),
    }),
  },
  'general.new-session-list': {
    section: 'conversation',
    row: 'new-session-list',
    group: 'conversation.groups.composer',
    name: 'general.newSessionList.name',
    description: 'general.newSessionList.description',
    keywords: 'general.newSessionList.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'general',
      'newSessionList',
      (file) => file.general.newSessionList,
      choices(NEW_SESSION_LISTS, (list) => `general.newSessionList.${list}`),
    ),
  },
  'general.restore': {
    section: 'general',
    row: 'restore',
    group: 'general.groups.startup',
    name: 'general.restore.name',
    description: 'general.restore.description',
    part: 'desktop',
    access: 'change',
    ...flag('general', 'restoreLastSession', (file) => file.general.restoreLastSession),
  },
  'general.auto-resume-after-update': {
    section: 'general',
    row: 'auto-resume-after-update',
    group: 'general.groups.startup',
    name: 'general.autoResumeAfterUpdate.name',
    description: 'general.autoResumeAfterUpdate.description',
    keywords: 'general.autoResumeAfterUpdate.keywords',
    part: 'host',
    access: 'change',
    ...flag('general', 'autoResumeAfterUpdate', (file) => file.general.autoResumeAfterUpdate),
  },
  'general.confirm-quit': {
    section: 'general',
    row: 'confirm-quit',
    group: 'general.groups.window',
    name: 'general.confirmQuit.name',
    description: 'general.confirmQuit.description',
    keywords: 'general.confirmQuit.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...flag('general', 'confirmQuitWhileRunning', (file) => file.general.confirmQuitWhileRunning),
  },
  'general.web-lock': {
    section: 'general',
    row: 'web-lock',
    group: 'general.groups.security',
    name: 'general.webLock.name',
    description: 'general.webLock.description',
    keywords: 'general.webLock.keywords',
    part: 'desktop',
    kind: 'info',
    on: () => false,
  },
  'general.web-lock-timeout': {
    section: 'general',
    row: 'web-lock-timeout',
    group: 'general.groups.security',
    name: 'general.webLockTimeout.name',
    description: 'general.webLockTimeout.description',
    keywords: 'general.webLockTimeout.keywords',
    part: 'desktop',
    kind: 'info',
    on: () => false,
  },
  'general.session-titles': {
    section: 'conversation',
    row: 'session-titles',
    group: 'conversation.groups.sessionTitles',
    name: 'general.sessionTitles.name',
    description: 'general.sessionTitles.description',
    keywords: 'general.sessionTitles.keywords',
    part: 'host',
    access: 'change',
    ...flag('general', 'sessionTitles', (file) => file.general.sessionTitles),
  },
  'general.prompt-suggestions': {
    section: 'conversation',
    row: 'prompt-suggestions',
    group: 'conversation.groups.composer',
    name: 'general.promptSuggestions.name',
    description: 'general.promptSuggestions.description',
    keywords: 'general.promptSuggestions.keywords',
    part: 'host',
    access: 'change',
    ...flag('general', 'promptSuggestions', (file) => file.general.promptSuggestions),
  },
  'general.strict-permissions': {
    section: 'permissions',
    row: 'strict-permissions',
    name: 'general.strictPermissions.name',
    description: 'general.strictPermissions.description',
    keywords: 'general.strictPermissions.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.strictPermissions',
    ...flag('general', 'strictPermissions', (file) => file.general.strictPermissions),
  },
  'general.agent-passwords': {
    section: 'permissions',
    row: 'agent-passwords',
    group: 'permissions.groups.agents',
    name: 'general.agentPasswords.name',
    description: 'general.agentPasswords.description',
    keywords: 'general.agentPasswords.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.passwords',
    ...flag('general', 'agentPasswords', (file) => file.general.agentPasswords),
  },
  'general.light-model': {
    section: 'agents',
    row: 'light-model',
    group: 'agents.groups.default',
    name: 'general.lightModel.name',
    description: 'general.lightModel.description',
    keywords: 'general.lightModel.keywords',
    part: 'host',
    kind: 'info',
  },
  ...guardrailEntries,
  'general.localize-upstream-titles': {
    section: 'conversation',
    row: 'localize-upstream-titles',
    group: 'conversation.groups.sessionTitles',
    name: 'general.localizeUpstreamTitles.name',
    description: 'general.localizeUpstreamTitles.description',
    keywords: 'general.localizeUpstreamTitles.keywords',
    part: 'host',
    access: 'change',
    ...flag('general', 'localizeUpstreamTitles', (file) => file.general.localizeUpstreamTitles),
  },
  'general.session-title-constraints': {
    section: 'conversation',
    row: 'session-title-constraints',
    group: 'conversation.groups.sessionTitles',
    name: 'general.sessionTitleConstraints.name',
    description: 'general.sessionTitleConstraints.description',
    keywords: 'general.sessionTitleConstraints.keywords',
    part: 'host',
    access: 'change',
    kind: 'text',
    chars: MAX_SESSION_TITLE_CONSTRAINTS_CHARS,
    check: (value) => isSessionTitleConstraints(value),
    get: (file) => file.general.sessionTitleConstraints,
    patch: (value) => ({
      general: {
        sessionTitleConstraints: value === null ? '' : String(value),
      },
    }),
  },
  'general.thinking-translation-model': {
    section: 'conversation',
    row: 'thinking-translation-model',
    group: 'conversation.groups.display',
    name: 'general.thinkingTranslationModel.name',
    description: 'general.thinkingTranslationModel.description',
    keywords: 'general.thinkingTranslationModel.keywords',
    part: 'host',
    kind: 'info',
  },
  'conversation.auto-translate-thoughts': {
    section: 'conversation',
    row: 'auto-translate-thoughts',
    group: 'conversation.groups.display',
    name: 'conversation.autoTranslateThoughts.name',
    description: 'conversation.autoTranslateThoughts.description',
    keywords: 'conversation.autoTranslateThoughts.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'autoTranslateThoughts', (file) => file.thread.autoTranslateThoughts),
  },
  'general.background': {
    section: 'general',
    row: 'background',
    group: 'general.groups.window',
    name: 'general.background.name',
    description: 'general.background.description',
    keywords: 'general.background.keywords',
    part: 'desktop',
    access: 'change',
    systems: ['darwin'],
    ...flag('general', 'background', (file) => file.general.background),
  },
  'general.close-window': {
    section: 'general',
    row: 'close-window',
    group: 'general.groups.window',
    name: 'general.closeWindow.name',
    description: 'general.closeWindow.description',
    keywords: 'general.closeWindow.keywords',
    part: 'desktop',
    access: 'change',
    systems: ['win32', 'linux'],
    kind: 'choice',
    options: (ctx) =>
      choices(CLOSE_BEHAVIORS, (value) =>
        value === 'hide' && ctx.platform !== 'win32'
          ? 'general.closeWindow.hideLinux'
          : `general.closeWindow.${value}`,
      ),
    get: (file) => closeBehavior(file),
    patch: (value, file) => chooseCloseBehavior(value as CloseBehavior, file),
  },
  'general.outline-summaries': {
    section: 'conversation',
    row: 'outline-summaries',
    group: 'conversation.groups.display',
    name: 'general.outlineSummaries.name',
    description: 'general.outlineSummaries.description',
    keywords: 'general.outlineSummaries.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'outlineSummaries', (file) => file.thread.outlineSummaries),
  },
  'general.prompt-cache-drop-notice': {
    section: 'notifications',
    row: 'prompt-cache-drop-notice',
    group: 'notifications.groups.inSession',
    name: 'general.promptCacheDropNotice.name',
    description: 'general.promptCacheDropNotice.description',
    keywords: 'general.promptCacheDropNotice.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'promptCacheDropNotice', (file) => file.thread.promptCacheDropNotice),
  },
  'general.thought-expand': {
    section: 'conversation',
    row: 'thought-expand',
    group: 'conversation.groups.display',
    name: 'general.thoughtExpand.name',
    description: 'general.thoughtExpand.description',
    keywords: 'general.thoughtExpand.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'thread',
      'thoughtExpand',
      (file) => file.thread.thoughtExpand,
      choices(THOUGHT_EXPAND_MODES, (mode) => `general.thoughtExpand.${mode}`),
    ),
  },
  'general.auto-expand-tools': {
    section: 'conversation',
    row: 'auto-expand-tools',
    group: 'conversation.groups.display',
    name: 'general.autoExpandTools.name',
    description: 'general.autoExpandTools.description',
    keywords: 'general.autoExpandTools.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'thread',
      'autoExpandTools',
      (file) => file.thread.autoExpandTools,
      choices(AUTO_EXPAND_TOOLS, (mode) => `general.autoExpandTools.${mode}`),
    ),
  },
  'general.auto-expand-depth': {
    section: 'conversation',
    row: 'auto-expand-depth',
    group: 'conversation.groups.display',
    name: 'general.autoExpandDepth.name',
    description: 'general.autoExpandDepth.description',
    keywords: 'general.autoExpandDepth.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'thread',
      'autoExpandDepth',
      (file) => file.thread.autoExpandDepth,
      choices(AUTO_EXPAND_DEPTHS, (depth) => `general.autoExpandDepth.${depth}`),
    ),
  },
  'general.auto-collapse-after-turn': {
    section: 'conversation',
    row: 'auto-collapse-after-turn',
    group: 'conversation.groups.display',
    name: 'general.autoCollapseAfterTurn.name',
    description: 'general.autoCollapseAfterTurn.description',
    keywords: 'general.autoCollapseAfterTurn.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'autoCollapseAfterTurn', (file) => file.thread.autoCollapseAfterTurn),
  },
  'general.web-link-previews': {
    section: 'conversation',
    row: 'web-link-previews',
    group: 'conversation.groups.display',
    name: 'general.webLinkPreviews.name',
    description: 'general.webLinkPreviews.description',
    keywords: 'general.webLinkPreviews.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'webLinkPreviews', (file) => file.thread.webLinkPreviews),
  },
  ...replyCardEntries,
  ...modelLineEntries,
  'general.open-at-login': {
    section: 'general',
    row: 'open-at-login',
    group: 'general.groups.startup',
    name: 'general.openAtLogin.name',
    description: 'general.openAtLogin.description',
    keywords: 'general.openAtLogin.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('general', 'openAtLogin', (file) => file.general.openAtLogin),
  },
  'general.tray-icon': {
    section: 'appearance',
    row: 'tray-icon',
    group: {
      mac: 'general.groups.menuBar',
      windows: 'general.groups.notificationArea',
      other: 'general.groups.systemTray',
    },
    name: {
      mac: 'general.trayIcon.nameMac',
      windows: 'general.trayIcon.nameWindows',
      other: 'general.trayIcon.nameLinux',
    },
    description: {
      mac: 'general.trayIcon.descriptionMac',
      windows: 'general.trayIcon.descriptionWindows',
      other: 'general.trayIcon.descriptionLinux',
    },
    keywords: 'general.trayIcon.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('general', 'trayIcon', (file) => file.general.trayIcon),
  },
  'general.cloud': {
    section: 'account',
    row: 'cloud',
    group: 'general.groups.cloud',
    name: 'general.cloud.name',
    description: 'general.cloud.note',
    keywords: 'general.cloud.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...flag('cloud', 'enabled', (file) => file.cloud.enabled),
  },
  'general.marketplace-catalog': {
    section: 'account',
    row: 'marketplace-catalog',
    group: 'general.groups.cloud',
    name: 'general.marketplaceCatalog.name',
    description: 'general.marketplaceCatalog.description',
    keywords: 'general.marketplaceCatalog.keywords',
    part: 'desktop',
    access: 'change',
    // The list of recalled plugins comes with the catalog.
    plugins: 'closed',
    on: (ctx) => ctx.desktop && !ctx.cloud,
    ...flag('cloud', 'marketplaceCatalog', (file) => file.cloud.marketplaceCatalog),
  },
  'general.other-connections': {
    section: 'account',
    row: 'other-connections',
    group: 'general.groups.cloud',
    name: 'general.others.name',
    description: 'general.others.description',
    keywords: 'general.others.keywords',
    part: 'desktop',
    kind: 'info',
  },

  // ---- Conversation
  'conversation.board-placement': {
    section: 'conversation',
    row: 'board-placement',
    group: 'conversation.groups.board',
    name: 'conversation.boardPlacement.name',
    description: 'conversation.boardPlacement.description',
    keywords: 'conversation.boardPlacement.keywords',
    part: 'desktop',
    kind: 'info',
  },
  'conversation.auto-hide-floating-board': {
    section: 'conversation',
    row: 'auto-hide-floating-board',
    group: 'conversation.groups.board',
    name: 'conversation.autoHideFloatingBoard.name',
    description: 'conversation.autoHideFloatingBoard.description',
    keywords: 'conversation.autoHideFloatingBoard.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'autoHideFloatingBoard', (file) => file.thread.autoHideFloatingBoard),
  },
  'conversation.new-session-board': {
    section: 'conversation',
    row: 'new-session-board',
    group: 'conversation.groups.board',
    name: 'conversation.newSessionBoard.name',
    description: 'conversation.newSessionBoard.description',
    keywords: 'conversation.newSessionBoard.keywords',
    part: 'desktop',
    kind: 'info',
  },
  ...questionSettingEntries,
  'conversation.restore-prompt-on-cancel': {
    section: 'conversation',
    row: 'restore-prompt-on-cancel',
    group: 'conversation.groups.composer',
    name: 'conversation.restorePromptOnCancel.name',
    description: 'conversation.restorePromptOnCancel.description',
    keywords: 'conversation.restorePromptOnCancel.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'restorePromptOnCancel', (file) => file.thread.restorePromptOnCancel),
  },
  'conversation.restore-attachments-on-cancel': {
    section: 'conversation',
    row: 'restore-attachments-on-cancel',
    group: 'conversation.groups.composer',
    name: 'conversation.restoreAttachmentsOnCancel.name',
    description: 'conversation.restoreAttachmentsOnCancel.description',
    keywords: 'conversation.restoreAttachmentsOnCancel.keywords',
    part: 'desktop',
    access: 'change',
    ...flag(
      'thread',
      'restoreAttachmentsOnCancel',
      (file) => file.thread.restoreAttachmentsOnCancel,
    ),
  },
  'conversation.prompt-cache-expiry-notice': {
    section: 'notifications',
    row: 'prompt-cache-expiry-notice',
    group: 'notifications.groups.inSession',
    name: 'conversation.promptCacheExpiryNotice.name',
    description: 'conversation.promptCacheExpiryNotice.description',
    keywords: 'conversation.promptCacheExpiryNotice.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('thread', 'promptCacheExpiryNotice', (file) => file.thread.promptCacheExpiryNotice),
  },
  'conversation.auto-archive-finished-bot-work': {
    section: 'bots',
    row: 'auto-archive-finished-bot-work',
    group: 'bots.groups.work',
    name: 'conversation.autoArchiveFinishedBotWork.name',
    description: 'conversation.autoArchiveFinishedBotWork.description',
    keywords: 'conversation.autoArchiveFinishedBotWork.keywords',
    part: 'host',
    access: 'change',
    ...flag(
      'general',
      'autoArchiveFinishedBotWork',
      (file) => file.general.autoArchiveFinishedBotWork,
    ),
  },
  'conversation.auto-archive-finished-sessions': {
    section: 'agents',
    row: 'auto-archive-finished-sessions',
    group: 'agents.started.group',
    name: 'conversation.autoArchiveFinishedSessions.name',
    description: 'conversation.autoArchiveFinishedSessions.description',
    keywords: 'conversation.autoArchiveFinishedSessions.keywords',
    part: 'host',
    access: 'change',
    plugins: 'closed',
    ...flag(
      'general',
      'autoArchiveFinishedSessions',
      (file) => file.general.autoArchiveFinishedSessions,
    ),
  },
  'conversation.archive-inactive': {
    section: 'conversation',
    row: 'archive-inactive',
    group: 'conversation.groups.archive',
    name: 'conversation.archiveInactive.name',
    description: 'conversation.archiveInactive.description',
    keywords: 'conversation.archiveInactive.keywords',
    part: 'host',
    kind: 'choice',
    // Only the user turns it on, once the page told them how many sessions go.
    access: 'read',
    options: [
      { value: null, label: { key: 'conversation.archiveInactive.off' } },
      ...IDLE_ARCHIVE_DAYS.map((days) => ({
        value: days,
        label: { key: 'conversation.archiveInactive.days', params: { days: String(days) } },
      })),
    ],
    get: (file) => file.general.archiveInactiveDays,
  },

  // ---- Appearance
  'appearance.theme': {
    section: 'appearance',
    row: 'theme',
    group: 'appearance.groups.theme',
    name: 'appearance.theme.name',
    keywords: 'appearance.theme.keywords',
    part: 'desktop',
    kind: 'info',
  },
  'appearance.color-mode': {
    section: 'appearance',
    row: 'color-mode',
    group: 'appearance.groups.theme',
    name: 'appearance.colorMode.name',
    keywords: 'appearance.colorMode.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'theme',
      (file) => file.appearance.theme,
      choices(['system', 'light', 'dark'], (mode) => `appearance.colorMode.${mode}`),
    ),
  },
  'appearance.app-icon': {
    section: 'appearance',
    row: 'app-icon',
    group: 'appearance.groups.appIcon',
    name: 'appearance.appIcon.name',
    description: {
      mac: 'appearance.appIcon.description',
      windows: 'appearance.appIcon.descriptionWindows',
      linux: 'appearance.appIcon.descriptionLinux',
      other: 'appearance.appIcon.descriptionWindows',
    },
    keywords: 'appearance.appIcon.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'appIcon',
      (file) => file.appearance.appIcon,
      choices(APP_ICONS, (icon) => `appearance.appIcon.options.${icon}`),
    ),
  },
  'appearance.mac-sync-app-bundle-icon': {
    section: 'appearance',
    row: 'app-icon',
    group: 'appearance.groups.appIcon',
    name: 'appearance.appIcon.syncBundleTitle',
    description: 'appearance.appIcon.syncBundleDescription',
    keywords: 'appearance.appIcon.syncBundleKeywords',
    part: 'desktop',
    access: 'change',
    systems: ['darwin'],
    ...flag('appearance', 'macSyncAppBundleIcon', (file) => file.appearance.macSyncAppBundleIcon),
  },
  'appearance.tray-icon-style': {
    section: 'appearance',
    row: 'tray-icon-style',
    group: {
      mac: 'appearance.groups.trayIconMac',
      windows: 'appearance.groups.trayIconWindows',
      other: 'appearance.groups.trayIconLinux',
    },
    name: {
      mac: 'appearance.trayIcon.nameMac',
      windows: 'appearance.trayIcon.nameWindows',
      other: 'appearance.trayIcon.nameLinux',
    },
    description: {
      mac: 'appearance.trayIcon.descriptionMac',
      windows: 'appearance.trayIcon.descriptionWindows',
      other: 'appearance.trayIcon.descriptionLinux',
    },
    keywords: 'appearance.trayIcon.keywords',
    part: 'desktop',
    access: 'change',
    ...pick('appearance', 'trayIconStyle', (file) => file.appearance.trayIconStyle, [
      { value: null, label: { key: 'appearance.trayIcon.options.default' } },
      ...choices(TRAY_ICON_STYLES, (style) => `appearance.trayIcon.options.${style}`),
    ]),
  },
  'appearance.tray-icon-color': {
    section: 'appearance',
    row: 'tray-icon-style',
    group: {
      mac: 'appearance.groups.trayIconMac',
      windows: 'appearance.groups.trayIconWindows',
      other: 'appearance.groups.trayIconLinux',
    },
    name: 'appearance.trayIcon.colorName',
    description: 'appearance.trayIcon.colorDescription',
    keywords: 'appearance.trayIcon.colorKeywords',
    part: 'desktop',
    access: 'change',
    kind: 'text',
    chars: 7,
    normalize: (value) => normalizeTrayIconColor(value) ?? value.trim(),
    check: (value) => isTrayIconColor(value),
    get: (file) => file.appearance.trayIconColor,
    patch: (value) => ({
      appearance: {
        trayIconColor: normalizeTrayIconColor(value) ?? DEFAULT_TRAY_ICON_COLOR,
      },
    }),
  },
  'appearance.effort-style': {
    section: 'appearance',
    row: 'effort-style',
    group: 'appearance.groups.modelPicker',
    name: 'appearance.effortStyle.name',
    description: 'appearance.effortStyle.description',
    keywords: 'appearance.effortStyle.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'effortStyle',
      (file) => file.appearance.effortStyle,
      choices(EFFORT_STYLES, (style) => `appearance.effortStyle.options.${style}`),
    ),
  },
  'appearance.effort-glow': {
    section: 'appearance',
    row: 'effort-glow',
    group: 'appearance.groups.modelPicker',
    name: 'appearance.effortGlow.name',
    description: 'appearance.effortGlow.description',
    keywords: 'appearance.effortGlow.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'effortGlow', (file) => file.appearance.effortGlow),
  },
  'appearance.effort-translated': {
    section: 'appearance',
    row: 'effort-translated',
    group: 'appearance.groups.modelPicker',
    name: 'appearance.effortTranslated.name',
    description: 'appearance.effortTranslated.description',
    keywords: 'appearance.effortTranslated.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'effortTranslated', (file) => file.appearance.effortTranslated),
  },
  'appearance.zoom': {
    section: 'appearance',
    row: 'zoom',
    group: 'appearance.groups.text',
    name: 'appearance.zoom.name',
    description: 'appearance.zoom.description',
    params: (platform) =>
      platform === 'darwin'
        ? { zoomIn: '⌘=', zoomOut: '⌘-', mod: '⌘' }
        : { zoomIn: 'Ctrl+=', zoomOut: 'Ctrl+-', mod: 'Ctrl' },
    keywords: 'appearance.zoom.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'number',
    min: ZOOM_PERCENT_MIN,
    max: ZOOM_PERCENT_MAX,
    get: (file) => Math.round(file.appearance.zoom * 100),
    patch: (value) => ({ appearance: { zoom: Number(value) / 100 } }),
  },
  'appearance.ui-size': {
    section: 'appearance',
    row: 'ui-size',
    group: 'appearance.groups.text',
    name: 'appearance.uiSize.name',
    description: 'appearance.uiSize.description',
    keywords: 'appearance.uiSize.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'number',
    min: UI_SIZE_MIN,
    max: UI_SIZE_MAX,
    get: (file) => file.appearance.uiSize,
    patch: (value) => ({ appearance: { uiSize: Number(value) } }),
  },
  'appearance.text-size': {
    section: 'appearance',
    row: 'text-size',
    group: 'appearance.groups.text',
    name: 'appearance.textSize.name',
    description: 'appearance.textSize.description',
    keywords: 'appearance.textSize.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'number',
    min: TEXT_SIZE_MIN,
    max: TEXT_SIZE_MAX,
    get: (file) => file.appearance.textSize,
    patch: (value) => ({ appearance: { textSize: Number(value) } }),
  },
  'appearance.code-size': {
    section: 'appearance',
    row: 'code-size',
    group: 'appearance.groups.text',
    name: 'appearance.codeSize.name',
    description: 'appearance.codeSize.description',
    keywords: 'appearance.codeSize.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'number',
    min: CODE_SIZE_MIN,
    max: CODE_SIZE_MAX,
    get: (file) => file.appearance.codeSize,
    patch: (value) => ({ appearance: { codeSize: Number(value) } }),
  },
  'appearance.code-ligatures': {
    section: 'appearance',
    row: 'code-ligatures',
    group: 'appearance.groups.text',
    name: 'appearance.codeLigatures.name',
    description: 'appearance.codeLigatures.description',
    keywords: 'appearance.codeLigatures.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'codeLigatures', (file) => file.appearance.codeLigatures),
  },
  'appearance.font-ui': userFont('ui'),
  'appearance.font-ui-cjk': userCjkFont('ui'),
  'appearance.font-prose': userFont('prose'),
  'appearance.font-prose-cjk': userCjkFont('prose'),
  'appearance.font-code': userFont('code'),
  'appearance.font-code-cjk': userCjkFont('code'),
  'appearance.conversation-width': {
    section: 'conversation',
    row: 'conversation-width',
    group: 'conversation.groups.display',
    name: 'appearance.conversationWidth.name',
    description: 'appearance.conversationWidth.description',
    keywords: 'appearance.conversationWidth.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'conversationWidth',
      (file) => file.appearance.conversationWidth,
      choices(CONVERSATION_WIDTHS, (width) => `appearance.conversationWidth.${width}`),
    ),
  },
  'appearance.code-block-wrap': {
    section: 'conversation',
    row: 'code-block-wrap',
    group: 'conversation.groups.display',
    name: 'appearance.codeBlockWrap.name',
    description: 'appearance.codeBlockWrap.description',
    keywords: 'appearance.codeBlockWrap.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'codeBlockWrap', (file) => file.appearance.codeBlockWrap),
  },
  'appearance.code-block-expand': {
    section: 'conversation',
    row: 'code-block-expand',
    group: 'conversation.groups.display',
    name: 'appearance.codeBlockExpand.name',
    description: 'appearance.codeBlockExpand.description',
    keywords: 'appearance.codeBlockExpand.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'codeBlockExpand', (file) => file.appearance.codeBlockExpand),
  },
  'appearance.always-on-top': {
    section: 'general',
    row: 'always-on-top',
    group: 'general.groups.window',
    name: 'appearance.alwaysOnTop.name',
    description: 'appearance.alwaysOnTop.description',
    params: (platform) => ({ shortcut: platform === 'darwin' ? '⇧⌘P' : 'Ctrl+Shift+P' }),
    keywords: 'appearance.alwaysOnTop.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'alwaysOnTop', (file) => file.appearance.alwaysOnTop),
  },
  'appearance.toolbar-toggle': {
    section: 'layout',
    row: 'toolbar-toggle',
    group: 'appearance.groups.toolbar',
    name: 'appearance.toolbar.items.toggle',
    description: 'appearance.toolbar.alwaysShownDescription',
    keywords: 'appearance.toolbar.keywords',
    part: 'desktop',
    kind: 'info',
  },
  'appearance.toolbar-history': toolbarButton('history'),
  'appearance.toolbar-pin': toolbarButton('pin'),
  'appearance.toolbar-search': toolbarButton('search'),
  'appearance.toolbar-activity': toolbarButton('activity'),
  'appearance.toolbar-new-session': toolbarButton('new-session'),
  'appearance.toolbar-overview': toolbarButton('overview'),
  'appearance.toolbar-all-history': toolbarButton('all-history'),
  'appearance.toolbar-terminal': toolbarButton('terminal'),
  'appearance.toolbar-settings': toolbarButton('settings'),
  // One row for each button a plugin offers; only the user puts one there.
  'appearance.toolbar-plugin-buttons': {
    section: 'layout',
    row: 'toolbar-plugin-buttons',
    group: 'appearance.groups.toolbar',
    name: 'appearance.toolbar.plugins',
    description: 'appearance.toolbar.rowDescription',
    keywords: 'appearance.toolbar.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'appearance.sidebar-style': {
    section: 'layout',
    row: 'sidebar-style',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarStyle.name',
    description: 'appearance.sidebarStyle.description',
    keywords: 'appearance.sidebarStyle.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'sidebarStyle',
      (file) => file.appearance.sidebarStyle,
      choices(SIDEBAR_STYLES, (style) => `appearance.sidebarStyle.${style}.name`),
    ),
  },
  'appearance.sidebar-hover': {
    section: 'layout',
    row: 'sidebar-hover',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarHover.name',
    description: 'appearance.sidebarHover.description',
    keywords: 'appearance.sidebarHover.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'sidebarHover', (file) => file.appearance.sidebarHover),
  },
  'appearance.sidebar-auto-follow': {
    section: 'layout',
    row: 'sidebar-auto-follow',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarAutoFollow.name',
    description: 'appearance.sidebarAutoFollow.description',
    keywords: 'appearance.sidebarAutoFollow.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'sidebarAutoFollow', (file) => file.appearance.sidebarAutoFollow),
  },
  'appearance.sidebar-activity-time': {
    section: 'layout',
    row: 'sidebar-activity-time',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarActivityTime.name',
    description: 'appearance.sidebarActivityTime.description',
    keywords: 'appearance.sidebarActivityTime.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'sidebarActivityTime', (file) => file.appearance.sidebarActivityTime),
  },
  'appearance.close-side-panel-with-last-tab': {
    section: 'layout',
    row: 'close-side-panel-with-last-tab',
    group: 'appearance.groups.sidebar',
    name: 'appearance.closeSidePanelWithLastTab.name',
    description: 'appearance.closeSidePanelWithLastTab.description',
    keywords: 'appearance.closeSidePanelWithLastTab.keywords',
    part: 'desktop',
    access: 'change',
    ...flag(
      'appearance',
      'closeSidePanelWithLastTab',
      (file) => file.appearance.closeSidePanelWithLastTab,
    ),
  },
  'appearance.sidebar-arrangement': {
    section: 'layout',
    row: 'sidebar-arrangement',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarArrangement.name',
    description: 'appearance.sidebarArrangement.description',
    keywords: 'appearance.sidebarArrangement.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'sidebarArrangement',
      (file) => file.appearance.sidebarArrangement,
      choices(SIDEBAR_ARRANGEMENTS, (mode) => `appearance.sidebarArrangement.${mode}.name`),
    ),
  },
  'appearance.sidebar-grouping': {
    section: 'layout',
    row: 'sidebar-grouping',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarGrouping.name',
    description: 'appearance.sidebarGrouping.description',
    keywords: 'appearance.sidebarGrouping.keywords',
    part: 'desktop',
    access: 'change',
    ...pick('appearance', 'sidebarGrouping', (file) => file.appearance.sidebarGrouping, GROUPINGS),
  },
  'appearance.sidebar-overview': sidebarPage('overview'),
  'appearance.sidebar-artifacts': sidebarPage('artifacts'),
  'appearance.sidebar-routines': sidebarPage('routines'),
  'appearance.sidebar-marketplace': sidebarPage('marketplace'),
  'appearance.sidebar-usage': sidebarPage('usage'),
  'appearance.sidebar-remoteDesktop': sidebarPage('remoteDesktop'),
  // One row for each page a plugin adds, which its script names; only the user shows or hides one.
  'appearance.sidebar-plugin-pages': {
    section: 'layout',
    row: 'sidebar-plugin-pages',
    group: 'appearance.groups.sidebar',
    name: 'appearance.sidebarPages.plugins',
    description: 'appearance.sidebarPages.description',
    keywords: 'appearance.sidebarPages.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'appearance.power-saving': {
    section: 'appearance',
    row: 'power-saving',
    group: 'appearance.groups.motion',
    name: 'appearance.powerSaving.name',
    description: 'appearance.powerSaving.description',
    keywords: 'appearance.powerSaving.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'powerSaving', (file) => file.appearance.powerSaving),
  },
  'appearance.reduce-motion': {
    section: 'appearance',
    row: 'reduce-motion',
    group: 'appearance.groups.motion',
    name: 'appearance.reduceMotion.name',
    description: {
      mac: 'appearance.reduceMotion.description',
      other: 'appearance.reduceMotion.descriptionOther',
    },
    keywords: 'appearance.reduceMotion.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'reduceMotion',
      (file) => file.appearance.reduceMotion,
      choices(['system', 'always'], (mode) => `appearance.reduceMotion.${mode}`),
    ),
  },
  'appearance.background-motion': {
    section: 'appearance',
    row: 'background-motion',
    group: 'appearance.groups.motion',
    name: 'appearance.backgroundMotion.name',
    description: 'appearance.backgroundMotion.description',
    keywords: 'appearance.backgroundMotion.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'backgroundMotion', (file) => file.appearance.backgroundMotion),
  },
  'appearance.new-session-glow': {
    section: 'appearance',
    row: 'new-session-glow',
    group: 'appearance.groups.motion',
    name: 'appearance.newSessionGlow.name',
    description: 'appearance.newSessionGlow.description',
    keywords: 'appearance.newSessionGlow.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('appearance', 'newSessionGlow', (file) => file.appearance.newSessionGlow),
  },
  'appearance.trust-in-kettu-look': {
    section: 'appearance',
    row: 'trust-in-kettu-look',
    group: 'appearance.groups.theme',
    name: 'appearance.trustInKettuLook.name',
    description: 'appearance.trustInKettuLook.description',
    keywords: 'appearance.trustInKettuLook.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...flag('appearance', 'trustInKettuLook', (file) => file.appearance.trustInKettuLook),
  },

  // ---- Notifications
  'notifications.preview': {
    section: 'notifications',
    row: 'preview',
    name: 'notifications.groups.preview',
    description: 'notifications.test',
    part: 'desktop',
    kind: 'action',
  },
  'notifications.island': {
    section: 'notifications',
    row: 'island',
    name: 'notifications.island.name',
    description: 'notifications.island.description',
    keywords: 'notifications.island.keywords',
    part: 'desktop',
    access: 'change',
    systems: ['darwin'],
    ...flag('notifications', 'island', (file) => file.notifications.island),
  },
  'notifications.permission': {
    section: 'notifications',
    row: 'permission',
    group: 'notifications.groups.when',
    name: 'notifications.permission.name',
    description: 'notifications.permission.description',
    keywords: 'notifications.permission.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('notifications', 'permission', (file) => file.notifications.permission),
  },
  'notifications.turn-ended': {
    section: 'notifications',
    row: 'turn-ended',
    group: 'notifications.groups.when',
    name: 'notifications.turnEnded.name',
    description: 'notifications.turnEnded.description',
    part: 'desktop',
    access: 'change',
    ...flag('notifications', 'turnEnded', (file) => file.notifications.turnEnded),
  },
  'notifications.routines': {
    section: 'notifications',
    row: 'routines',
    group: 'notifications.groups.when',
    name: 'notifications.routines.name',
    description: 'notifications.routines.description',
    keywords: 'notifications.routines.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('notifications', 'routines', (file) => file.notifications.routines),
  },
  'notifications.error': {
    section: 'notifications',
    row: 'error',
    group: 'notifications.groups.when',
    name: 'notifications.error.name',
    description: 'notifications.error.description',
    part: 'desktop',
    access: 'change',
    ...flag('notifications', 'error', (file) => file.notifications.error),
  },
  'notifications.sub-sessions': {
    section: 'notifications',
    row: 'sub-sessions',
    group: 'notifications.groups.when',
    name: 'notifications.subSessions.name',
    description: 'notifications.subSessions.description',
    keywords: 'notifications.subSessions.keywords',
    part: 'host',
    access: 'change',
    ...flag('notifications', 'subSessions', (file) => file.notifications.subSessions),
  },
  'notifications.bot-work': {
    section: 'notifications',
    row: 'bot-work',
    group: 'notifications.groups.when',
    name: 'notifications.botWork.name',
    description: 'notifications.botWork.description',
    keywords: 'notifications.botWork.keywords',
    part: 'host',
    access: 'change',
    ...flag('notifications', 'botWork', (file) => file.notifications.botWork),
  },
  'notifications.updates': {
    section: 'notifications',
    row: 'updates',
    group: 'notifications.groups.when',
    name: 'notifications.updates.name',
    description: 'notifications.updates.description',
    keywords: 'notifications.updates.keywords',
    part: 'desktop',
    access: 'change',
    on: (ctx) => ctx.desktop,
    ...flag('notifications', 'updates', (file) => file.notifications.updates),
  },
  'notifications.plan-limits': {
    section: 'notifications',
    row: 'plan-limits',
    group: 'notifications.groups.when',
    name: 'notifications.planLimits.name',
    description: 'notifications.planLimits.description',
    keywords: 'notifications.planLimits.keywords',
    part: 'desktop',
    access: 'change',
    on: (ctx) => ctx.desktop,
    ...flag('notifications', 'planLimits', (file) => file.notifications.planLimits),
  },
  'notifications.plugins': {
    section: 'notifications',
    row: 'plugins',
    group: 'notifications.groups.when',
    name: 'notifications.plugins.name',
    description: 'notifications.plugins.description',
    keywords: 'notifications.plugins.keywords',
    part: 'desktop',
    access: 'change',
    on: (ctx) => ctx.desktop,
    ...flag('notifications', 'plugins', (file) => file.notifications.plugins),
  },
  'notifications.toast-duration': {
    section: 'notifications',
    row: 'toast-duration',
    group: 'notifications.groups.how',
    name: 'notifications.toastDuration.name',
    description: 'notifications.toastDuration.description',
    keywords: 'notifications.toastDuration.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'notifications',
      'toastDuration',
      (file) => file.notifications.toastDuration,
      IN_APP_TOAST_DURATIONS.map((value) => ({
        value,
        label: { key: `notifications.toastDuration.${value}` },
      })),
    ),
  },
  'notifications.sound': {
    section: 'notifications',
    row: 'sound',
    group: 'notifications.groups.how',
    name: 'notifications.sound.name',
    description: 'notifications.sound.description',
    keywords: 'notifications.sound.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('notifications', 'sound', (file) => file.notifications.sound),
  },
  'notifications.sound-timing': {
    section: 'notifications',
    row: 'sound',
    group: 'notifications.groups.how',
    name: 'notifications.sound.timing.name',
    description: 'notifications.sound.timing.description',
    keywords: 'notifications.sound.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'notifications',
      'soundTiming',
      (file) => file.notifications.soundTiming,
      NOTIFICATION_SOUND_TIMINGS.map((value) => ({
        value,
        label: { key: `notifications.sound.timing.${value}` },
      })),
    ),
  },
  'notifications.sound.approval': notificationSoundScenario('approval'),
  'notifications.sound.turn-ended': notificationSoundScenario('turnEnded'),
  'notifications.sound.bot': notificationSoundScenario('bot'),
  'notifications.sound.subtask': notificationSoundScenario('subtask'),
  'notifications.sound.error': notificationSoundScenario('error'),
  'notifications.badge': {
    section: 'notifications',
    row: 'badge',
    group: 'notifications.groups.how',
    name: { mac: 'notifications.badge.nameDock', other: 'notifications.badge.nameTaskbar' },
    description: 'notifications.badge.description',
    keywords: 'notifications.badge.keywords',
    part: 'desktop',
    access: 'change',
    systems: ['darwin', 'win32'], // Linux desktops differ in how they show a count.
    ...flag('notifications', 'badge', (file) => file.notifications.badge),
  },
  'notifications.plugin-kinds': {
    section: 'notifications',
    row: 'plugin-kinds',
    group: 'notifications.groups.when',
    name: 'notifications.pluginKinds.name',
    description: 'notifications.pluginKinds.description',
    keywords: 'notifications.pluginKinds.keywords',
    part: 'desktop',
    kind: 'list',
    on: (ctx) => ctx.desktop && ctx.plugins.length > 0,
  },
  // Which notices a plugin's channel gets is set on the plugin's page, so the list only points there.
  'notifications.plugin-channels': {
    section: 'notifications',
    row: 'plugin-channels',
    group: 'notifications.groups.alsoSent',
    name: 'notifications.groups.alsoSent',
    description: 'notifications.alsoSent.description',
    keywords: 'notifications.alsoSent.keywords',
    part: 'host',
    kind: 'list',
    on: (ctx) => ctx.plugins.length > 0,
  },

  // ---- Account
  'account.account': {
    section: 'account',
    row: 'account',
    name: 'account.name',
    description: 'account.description',
    keywords: 'account.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'account.devices': {
    section: 'account',
    row: 'devices',
    name: 'account.devices.name',
    description: 'account.devices.description',
    keywords: 'account.devices.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'account.storage': {
    section: 'account',
    row: 'storage',
    group: 'account.groups.storage',
    name: 'account.storage.name',
    description: 'account.storage.description',
    keywords: 'account.storage.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'account.points': {
    section: 'account',
    row: 'points',
    name: 'account.points.name',
    description: 'account.points.description',
    keywords: 'account.points.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'account.subscription': {
    section: 'account',
    row: 'subscription',
    name: 'account.subscription.name',
    description: 'account.subscription.description',
    keywords: 'account.subscription.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'account.sync': {
    section: 'account',
    row: 'sync',
    name: 'sections.sync',
    description: 'pages.sync',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },

  // ---- Cloud Sync
  'sync.master': {
    section: 'sync',
    row: 'sync-master',
    group: 'sync.status.group',
    name: 'sync.status.masterName',
    description: 'pages.sync',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.quota': {
    section: 'sync',
    row: 'sync-quota',
    group: 'sync.status.group',
    name: 'sync.status.quotaName',
    description: 'sync.status.quotaCatalogDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop,
  },
  'sync.pending-gate': {
    section: 'sync',
    row: 'pending-gate',
    group: 'sync.pending.group',
    name: 'sync.pending.gateCatalogName',
    description: 'sync.pending.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.pending-conflicts': {
    section: 'sync',
    row: 'pending-conflicts',
    group: 'sync.pending.group',
    name: 'sync.pending.conflictCatalogName',
    description: 'sync.dialogs.conflict.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-settings': {
    section: 'sync',
    row: 'domain-settings',
    group: 'sync.core.group',
    name: 'sync.core.settings.name',
    description: 'sync.core.settings.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-themes': {
    section: 'sync',
    row: 'domain-themes',
    group: 'sync.core.group',
    name: 'sync.core.themes.name',
    description: 'sync.core.themes.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-skills': {
    section: 'sync',
    row: 'domain-skills',
    group: 'sync.core.group',
    name: 'sync.core.skills.name',
    description: 'sync.core.skills.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-mcp': {
    section: 'sync',
    row: 'domain-mcp',
    group: 'sync.core.group',
    name: 'sync.core.mcp.name',
    description: 'sync.core.mcp.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-workflows': {
    section: 'sync',
    row: 'domain-workflows',
    group: 'sync.core.group',
    name: 'sync.core.workflows.name',
    description: 'sync.core.workflows.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-commands-roles': {
    section: 'sync',
    row: 'domain-commands-roles',
    group: 'sync.core.group',
    name: 'sync.core.commandsRoles.name',
    description: 'sync.core.commandsRoles.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-plugins': {
    section: 'sync',
    row: 'domain-plugins',
    group: 'sync.core.group',
    name: 'sync.core.plugins.name',
    description: 'sync.core.plugins.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-memory': {
    section: 'sync',
    row: 'domain-memory',
    group: 'sync.core.group',
    name: 'sync.core.memory.name',
    description: 'sync.core.memory.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-secrets': {
    section: 'sync',
    row: 'domain-secrets',
    group: 'sync.core.group',
    name: 'sync.core.secrets.name',
    description: 'sync.core.secrets.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-hosts-network': {
    section: 'sync',
    row: 'domain-hosts-network',
    group: 'sync.core.group',
    name: 'sync.core.hostsNetwork.name',
    description: 'sync.core.hostsNetwork.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-tasks-board': {
    section: 'sync',
    row: 'domain-tasks-board',
    group: 'sync.core.group',
    name: 'sync.core.tasksBoard.name',
    description: 'sync.core.tasksBoard.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.domain-client-prefs': {
    section: 'sync',
    row: 'domain-client-prefs',
    group: 'sync.core.group',
    name: 'sync.core.clientPrefs.name',
    description: 'sync.core.clientPrefs.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.opt-bot-personas': {
    section: 'sync',
    row: 'opt-bot-personas',
    group: 'sync.optional.group',
    name: 'sync.optional.botPersonas.name',
    description: 'sync.optional.botPersonas.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.bot-personas-backup-only': {
    section: 'sync',
    row: 'bot-personas-backup-only',
    group: 'sync.optional.group',
    name: 'sync.optional.botPersonasBackupOnly.name',
    description: 'sync.optional.botPersonasBackupOnly.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.opt-routines': {
    section: 'sync',
    row: 'opt-routines',
    group: 'sync.optional.group',
    name: 'sync.optional.routines.name',
    description: 'sync.optional.routines.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.opt-ssh-bookmarks': {
    section: 'sync',
    row: 'opt-ssh-bookmarks',
    group: 'sync.optional.group',
    name: 'sync.optional.sshBookmarks.name',
    description: 'sync.optional.sshBookmarks.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.opt-model-providers': {
    section: 'sync',
    row: 'opt-model-providers',
    group: 'sync.optional.group',
    name: 'sync.optional.modelProviders.name',
    description: 'sync.optional.modelProviders.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.master-key': {
    section: 'sync',
    row: 'master-key',
    group: 'sync.crypto.group',
    name: 'sync.crypto.keyName',
    description: 'sync.crypto.description',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.auto-trust-handoff': {
    section: 'sync',
    row: 'auto-trust-handoff',
    group: 'sync.crypto.group',
    name: 'sync.crypto.autoTrustHandoffName',
    description: 'sync.crypto.autoTrustHandoffDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.require-executable-gate': {
    section: 'sync',
    row: 'require-executable-gate',
    group: 'sync.crypto.group',
    name: 'sync.crypto.executableGateName',
    description: 'sync.crypto.executableGateDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.recovery-key': {
    section: 'sync',
    row: 'recovery-key',
    group: 'sync.onboarding.howKeyGroup',
    name: 'sync.onboarding.way2Title',
    description: 'sync.onboarding.way2Desc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop,
  },
  'sync.snapshots': {
    section: 'sync',
    row: 'snapshots',
    group: 'sync.crypto.group',
    name: 'sync.crypto.snapshotsName',
    description: 'sync.crypto.snapshotsCatalogDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.backend': {
    section: 'sync',
    row: 'backend',
    group: 'sync.backend.group',
    name: 'sync.backend.storageName',
    description: 'sync.backend.storageDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.relay-push': {
    section: 'remote',
    row: 'relay-push',
    group: 'sections.sync',
    name: 'sync.backend.relayPushName',
    description: 'sync.backend.relayPushDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },
  'sync.reset-vault': {
    section: 'sync',
    row: 'reset-vault',
    group: 'sync.danger.group',
    name: 'sync.danger.resetName',
    description: 'sync.danger.resetDesc',
    keywords: 'sync.keywords',
    part: 'desktop',
    kind: 'action',
    on: (ctx) => ctx.desktop,
  },

  // ---- Hosts
  'hosts.hosts': {
    section: 'hosts',
    row: 'hosts',
    name: 'sections.hosts',
    description: 'pages.hosts',
    keywords: 'hosts.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'hosts.add-host': {
    section: 'hosts',
    row: 'add-host',
    name: 'hosts.add.button',
    keywords: 'hosts.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'hosts.this-computer': {
    section: 'hosts',
    row: 'this-computer',
    name: 'hosts.self.label',
    part: 'desktop',
    kind: 'info',
  },
  'hosts.workspaces': {
    section: 'hosts',
    row: 'workspaces',
    group: 'hosts.workspaces.group',
    name: 'hosts.workspaces.group',
    description: 'hosts.workspaces.description',
    keywords: 'hosts.workspaces.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'hosts.this-computer-name': {
    section: 'hosts',
    row: 'this-computer-name',
    group: 'hosts.naming.group',
    name: 'hosts.naming.name',
    description: 'hosts.naming.description',
    keywords: 'hosts.naming.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'appearance',
      'thisComputerName',
      (file) => file.appearance.thisComputerName,
      choices(THIS_COMPUTER_NAMES, (name) => `hosts.naming.${name}`),
    ),
  },
  'hosts.auto-update-ssh-daemons': {
    section: 'hosts',
    row: 'auto-update-ssh-daemons',
    group: 'hosts.sshUpdates.group',
    name: 'hosts.sshUpdates.autoUpdate.name',
    description: 'hosts.sshUpdates.autoUpdate.description',
    keywords: 'hosts.sshUpdates.autoUpdate.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('remote', 'autoUpdateSshDaemons', (file) => file.remote.autoUpdateSshDaemons),
  },
  'hosts.account-hosts': {
    section: 'hosts',
    row: 'account-hosts',
    group: 'hosts.account.group',
    name: 'hosts.account.group',
    description: 'hosts.account.description',
    keywords: 'hosts.account.keywords',
    part: 'desktop',
    kind: 'list',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'hosts.relay-nodes': {
    section: 'remote',
    row: 'relay-nodes',
    group: 'remote.relay.group',
    name: 'hosts.relayNodes.group',
    description: 'hosts.relayNodes.description',
    keywords: 'hosts.relayNodes.keywords',
    part: 'desktop',
    kind: 'info',
  },
  // The web client's own page: the host that served it, and this browser's name there.
  'hosts.web-host': {
    section: 'hosts',
    row: 'host',
    name: 'sections.hosts',
    description: 'pages.hostsWeb',
    keywords: 'hosts.keywords',
    part: 'desktop',
    kind: 'info',
    on: () => false,
  },
  'hosts.device-name': {
    section: 'hosts',
    row: 'device-name',
    name: 'hosts.page.name',
    part: 'desktop',
    kind: 'info',
    on: () => false,
  },
  'hosts.forget': {
    section: 'hosts',
    row: 'forget',
    name: 'hosts.web.forget.name',
    description: 'hosts.web.forget.description',
    keywords: 'hosts.web.forget.keywords',
    part: 'desktop',
    kind: 'action',
    on: () => false,
  },
  'hosts.others': {
    section: 'hosts',
    row: 'others',
    group: 'hosts.web.others.name',
    name: 'hosts.web.others.name',
    description: 'hosts.web.others.description',
    keywords: 'hosts.web.others.keywords',
    part: 'desktop',
    plugins: 'closed',
    kind: 'list',
    on: () => false,
  },

  // ---- Browser
  'browser.default-engine': {
    section: 'browser',
    row: 'default-engine',
    group: 'browser.groups.engine',
    name: 'browser.engine.defaultName',
    description: 'browser.engine.defaultDescription',
    keywords: 'browser.engine.keywords',
    part: 'desktop',
    access: 'ask',
    plugins: 'closed',
    warning: 'browser.engine.warning',
    ...pick('browser', 'defaultEngine', (file) => file.browser.defaultEngine, [
      { value: 'builtin', label: { key: 'browser.engine.modes.builtin' } },
      { value: 'autoconnect', label: { key: 'browser.engine.modes.autoconnect' } },
      { value: 'extension', label: { key: 'browser.engine.modes.extension' } },
    ]),
  },
  'browser.external-connection': {
    section: 'browser',
    row: 'external-connection',
    group: 'browser.groups.engine',
    name: 'browser.engine.connectionName',
    description: 'browser.engine.connectionDescription',
    keywords: 'browser.engine.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'browser.isolate-tabs': {
    section: 'browser',
    row: 'isolate-tabs',
    group: 'browser.groups.externalSafety',
    name: 'browser.externalSafety.isolateTabs.name',
    description: 'browser.externalSafety.isolateTabs.description',
    keywords: 'browser.externalSafety.isolateTabs.keywords',
    part: 'desktop',
    access: 'ask',
    plugins: 'closed',
    warning: 'browser.externalSafety.isolateTabs.warning',
    ...flag('browser', 'isolateTabs', (file) => file.browser.isolateTabs),
  },
  'browser.auto-close-tabs': {
    section: 'browser',
    row: 'auto-close-tabs',
    group: 'browser.groups.externalSafety',
    name: 'browser.externalSafety.autoCloseTabs.name',
    description: 'browser.externalSafety.autoCloseTabs.description',
    keywords: 'browser.externalSafety.autoCloseTabs.keywords',
    part: 'desktop',
    access: 'change',
    ...flag('browser', 'autoCloseTabs', (file) => file.browser.autoCloseTabs),
  },
  'browser.idle-detach': {
    section: 'browser',
    row: 'idle-detach',
    group: 'browser.groups.externalSafety',
    name: 'browser.externalSafety.idleDetach.name',
    description: 'browser.externalSafety.idleDetach.description',
    keywords: 'browser.externalSafety.idleDetach.keywords',
    part: 'desktop',
    access: 'change',
    ...pick('browser', 'idleDetach', (file) => file.browser.idleDetach, [
      { value: 'immediate', label: { key: 'browser.externalSafety.idleDetach.immediate' } },
      { value: '60s', label: { key: 'browser.externalSafety.idleDetach.60s' } },
      { value: '5m', label: { key: 'browser.externalSafety.idleDetach.5m' } },
      { value: 'manual', label: { key: 'browser.externalSafety.idleDetach.manual' } },
    ]),
  },
  'browser.proxy': {
    section: 'advanced',
    row: 'browser-proxy',
    group: 'advanced.groups.network',
    name: 'browser.proxy.name',
    description: 'browser.proxy.catalogDescription',
    keywords: 'browser.proxy.keywords',
    part: 'desktop',
    access: 'change',
    sendsData: true,
    kind: 'text',
    chars: 2048,
    normalize: normalizeBrowserProxyCatalogValue,
    // 与全局代理一致：带账号密码的代理仅允许用户在页面手动设置，同时提前拦截无效 URL 与带账密 SOCKS 代理。
    check: (value) =>
      value === 'follow' ||
      value === 'direct' ||
      (!hasCredentials(value) && checkCustomProxyUrl(value) === null),
    valueLabel: (value) =>
      value === 'follow'
        ? 'browser.proxy.follow'
        : value === 'direct'
          ? 'browser.proxy.direct'
          : null,
    get: (file) => {
      const proxy = file.browser.proxy
      if (proxy.mode === 'direct') return 'direct'
      if (proxy.mode === 'custom') return redactProxyCredentials(proxy.url)
      return 'follow'
    },
    patch: (value, file) => {
      const normalized = normalizeBrowserProxyCatalogValue(typeof value === 'string' ? value : '')
      if (normalized === 'follow') return { browser: { proxy: { mode: 'follow' } } }
      if (normalized === 'direct') return { browser: { proxy: { mode: 'direct' } } }
      const noProxy = file.browser.proxy.mode === 'custom' ? file.browser.proxy.noProxy : ''
      return {
        browser: {
          proxy: {
            mode: 'custom',
            url: normalizeCustomProxyUrl(normalized),
            noProxy,
          },
        },
      }
    },
  },
  'browser.bring-sign-ins': {
    section: 'browser',
    row: 'bring-sign-ins',
    group: 'browser.groups.signIns',
    name: 'browser.signIns.name',
    description: 'browser.signIns.description',
    keywords: 'browser.signIns.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'browser.brought-sites': {
    section: 'browser',
    row: 'bring-sign-ins',
    group: 'browser.groups.signIns',
    name: 'agentSettings.lists.broughtSites',
    keywords: 'browser.signIns.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'browser.open-links-in': {
    section: 'browser',
    row: 'open-links-in',
    group: 'browser.groups.links',
    name: 'browser.openLinksIn.name',
    description: 'browser.openLinksIn.description',
    params: (platform) => ({ mod: platform === 'darwin' ? '⌘' : 'Ctrl' }),
    keywords: 'browser.openLinksIn.keywords',
    part: 'desktop',
    access: 'change',
    ...pick('thread', 'openLinksIn', (file) => file.thread.openLinksIn, [
      { value: 'browser', label: { key: 'browser.openLinksIn.defaultBrowser' } },
      { value: 'session', label: { key: 'browser.openLinksIn.session' } },
      { value: 'ask', label: { key: 'browser.openLinksIn.ask' } },
    ]),
  },
  'browser.confirm-links': {
    section: 'browser',
    row: 'confirm-links',
    group: 'browser.groups.links',
    name: 'browser.confirmLinks.name',
    description: 'browser.confirmLinks.description',
    keywords: 'browser.confirmLinks.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...flag('thread', 'confirmLinks', (file) => file.thread.confirmLinks),
  },
  'browser.remembered-sites': {
    section: 'permissions',
    row: 'remembered-sites',
    group: 'permissions.groups.alwaysAllow',
    name: 'browser.rememberedSites.name',
    description: 'browser.rememberedSites.description',
    keywords: 'browser.rememberedSites.keywords',
    part: 'desktop',
    kind: 'list',
    get: (file) => Object.keys(file.thread.alwaysOpenIn).length,
  },
  // Without `access`, so an agent that was tricked cannot open the way out it is asked to use.
  'browser.risky-links': {
    section: 'permissions',
    row: 'risky-links',
    group: 'permissions.groups.alwaysAllow',
    name: 'browser.riskyLinks.name',
    description: 'browser.riskyLinks.description',
    keywords: 'browser.riskyLinks.keywords',
    part: 'desktop',
    plugins: 'closed',
    ...flag('thread', 'loadRiskyLinks', (file) => file.thread.loadRiskyLinks),
  },
  'browser.image-sites': {
    section: 'permissions',
    row: 'image-sites',
    group: 'permissions.groups.alwaysAllow',
    name: 'browser.imageSites.name',
    description: 'browser.imageSites.description',
    keywords: 'browser.imageSites.keywords',
    part: 'desktop',
    kind: 'list',
    get: (file) => file.thread.autoLoadImagesFrom.length,
  },
  'browser.clear-data': {
    section: 'browser',
    row: 'clear-data',
    group: 'browser.groups.siteData',
    name: 'browser.clearData.name',
    description: 'browser.clearData.description',
    keywords: 'browser.clearData.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'bots.mcp-tools': {
    section: 'permissions',
    row: 'bot-mcp-tools',
    group: 'botMcpTools.group',
    name: 'botMcpTools.name',
    description: 'botMcpTools.description',
    keywords: 'botMcpTools.keywords',
    part: 'host',
    kind: 'list',
  },
  'browser.allowed-sites': {
    section: 'permissions',
    row: 'allowed-sites',
    group: 'permissions.groups.alwaysAllow',
    name: 'browser.allowedSites.name',
    description: 'browser.allowedSites.description',
    keywords: 'browser.allowedSites.keywords',
    part: 'desktop',
    kind: 'list',
  },

  // ---- Mobile devices
  'devices.allowed-devices': {
    section: 'devices',
    row: 'allowed-devices',
    group: 'devices.groups.allowed',
    name: 'devices.allowed.name',
    description: 'devices.allowed.description',
    keywords: 'devices.allowed.keywords',
    part: 'desktop',
    kind: 'list',
  },

  // ---- Computer use
  'computer-use.enabled': {
    section: 'computer-use',
    row: 'enabled',
    group: 'sections.computer-use',
    name: 'computer.enabled.name',
    description: 'computer.enabled.description',
    keywords: 'computer.enabled.keywords',
    part: 'desktop',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.computer',
    ...flag('computerUse', 'enabled', (file) => file.computerUse.enabled),
  },
  'computer-use.allow-remote-agent-automation': {
    section: 'computer-use',
    row: 'allow-remote-agent-automation',
    group: 'sections.computer-use',
    name: 'computer.allowRemoteAgentAutomation.name',
    description: 'computer.allowRemoteAgentAutomation.description',
    keywords: 'computer.allowRemoteAgentAutomation.keywords',
    part: 'desktop',
    kind: 'info',
    get: (file) => file.computerUse.allowRemoteAgentAutomation,
  },
  'computer-use.pause-on-use': {
    section: 'computer-use',
    row: 'pause-on-use',
    group: 'sections.computer-use',
    name: 'computer.pauseOnUse.name',
    description: 'computer.pauseOnUse.description',
    keywords: 'computer.pauseOnUse.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...flag('computerUse', 'pauseOnUse', (file) => file.computerUse.pauseOnUse),
  },
  'computer-use.stop-shortcut': {
    section: 'computer-use',
    row: 'stop-shortcut',
    group: 'sections.computer-use',
    name: 'computer.stopShortcut.name',
    description: 'computer.stopShortcut.description',
    keywords: 'computer.stopShortcut.keywords',
    part: 'desktop',
    kind: 'info',
    get: (file) => file.computerUse.stopShortcut || null,
  },
  'computer-use.accessibility': {
    section: 'computer-use',
    row: 'accessibility',
    group: 'computer.groups.permissions',
    name: 'computer.accessibility.name',
    description: 'computer.accessibility.description',
    keywords: 'computer.enabled.keywords',
    part: 'desktop',
    kind: 'action',
    systems: ['darwin'],
  },
  'computer-use.screen-recording': {
    section: 'computer-use',
    row: 'screen-recording',
    group: 'computer.groups.permissions',
    name: 'computer.screenRecording.name',
    description: 'computer.screenRecording.description',
    keywords: 'computer.enabled.keywords',
    part: 'desktop',
    kind: 'action',
    systems: ['darwin'],
  },
  'computer-use.windows': {
    section: 'computer-use',
    row: 'windows',
    group: 'computer.groups.permissions',
    name: 'computer.windows.name',
    description: 'computer.windows.description',
    part: 'desktop',
    kind: 'info',
    systems: ['win32'],
  },
  'computer-use.desktop': {
    section: 'computer-use',
    row: 'desktop',
    group: 'computer.groups.permissions',
    name: 'computer.desktop.name',
    part: 'desktop',
    kind: 'info',
    systems: ['linux'],
  },
  'system-permissions.full-disk-access': {
    section: 'system-permissions',
    row: 'full-disk-access',
    group: 'sections.system-permissions',
    name: 'systemPermissions.fullDiskAccess.name',
    description: 'systemPermissions.fullDiskAccess.description',
    keywords: 'systemPermissions.fullDiskAccess.keywords',
    part: 'desktop',
    kind: 'action',
    systems: ['darwin'],
  },
  'system-permissions.accessibility': {
    section: 'system-permissions',
    row: 'accessibility',
    group: 'sections.system-permissions',
    name: 'systemPermissions.accessibility.name',
    description: 'systemPermissions.accessibility.description',
    keywords: 'computer.enabled.keywords',
    part: 'desktop',
    kind: 'action',
    systems: ['darwin'],
  },
  'system-permissions.screen-recording': {
    section: 'system-permissions',
    row: 'screen-recording',
    group: 'sections.system-permissions',
    name: 'systemPermissions.screenRecording.name',
    description: 'systemPermissions.screenRecording.description',
    keywords: 'computer.enabled.keywords',
    part: 'desktop',
    kind: 'action',
    systems: ['darwin'],
  },
  'computer-use.allowed-apps': {
    section: 'permissions',
    row: 'always-allow-apps',
    group: 'computer.groups.allowedApps',
    name: 'computer.groups.allowedApps',
    description: 'computer.allowedApps.description',
    keywords: 'computer.allowedApps.keywords',
    part: 'desktop',
    kind: 'list',
    get: (file) => file.computerUse.allowedApps.length,
  },
  'computer-use.blocked-apps': {
    section: 'permissions',
    row: 'blocked-apps',
    group: 'computer.groups.blockedApps',
    name: 'computer.groups.blockedApps',
    description: 'computer.blockedApps.description',
    keywords: 'computer.blockedApps.keywords',
    part: 'desktop',
    kind: 'list',
    get: (file) => file.computerUse.blockedApps.length,
  },

  // ---- Project config
  'project-config.permissions': {
    section: 'project-config',
    row: 'project-config-permissions',
    group: 'permissions.groups.agents',
    name: 'sections.project-config',
    description: 'pages.project-config',
    keywords: 'projectConfig.keywords',
    part: 'host',
    kind: 'list',
  },

  // ---- Agents
  'agents.agents': {
    section: 'agents',
    row: 'agents',
    group: 'agents.groups.list',
    name: 'sections.agents',
    description: 'pages.agents',
    keywords: 'agents.keywords',
    part: 'host',
    kind: 'list',
  },
  'agents.order': {
    section: 'agents',
    row: 'agent-order',
    group: 'agents.groups.list',
    name: 'agents.order.name',
    description: 'agents.order.caption',
    keywords: 'agents.order.keywords',
    part: 'host',
    kind: 'list',
    get: (file) => file.agentOrder.length,
  },
  'agents.add-agent': {
    section: 'agents',
    row: 'add-agent',
    group: 'agents.groups.list',
    name: 'agents.add.button',
    keywords: 'agents.add.keywords',
    part: 'host',
    kind: 'action',
  },
  'agents.user-commands': {
    section: 'agents',
    row: 'user-commands',
    group: 'agents.groups.commandsAndRoles',
    name: 'agents.commandsAndRoles.commandsName',
    description: 'agents.commandsAndRoles.commandsDescription',
    keywords: 'agents.commandsAndRoles.keywords',
    part: 'host',
    kind: 'info',
  },
  ...ROLE_SETTINGS_CATALOG,
  'agents.account': {
    section: 'agents',
    row: 'account',
    name: 'agentSettings.agent.account',
    keywords: 'agents.keywords',
    part: 'host',
    kind: 'info',
    item: 'agent',
    on: isAgent,
  },
  'agents.enabled': {
    section: 'agents',
    row: 'enabled',
    name: 'agents.enable.name',
    description: 'agents.enable.on',
    part: 'host',
    access: 'change',
    item: 'agent',
    on: isAgent,
    kind: 'switch',
    options: ON_OFF,
    get: (file, item) => !file.disabledAgents.includes(item as AgentId),
    patch: (value, file, item) => {
      const others = file.disabledAgents.filter((id) => id !== item)
      return { disabledAgents: value === true ? others : [...others, item as AgentId] }
    },
  },
  'agents.pi-permission-modes': {
    section: 'agents',
    row: 'pi-permission-modes',
    name: 'agents.piPermissionModes.name',
    description: 'agents.piPermissionModes.description',
    keywords: 'agents.piPermissionModes.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.piPermissionModes',
    item: 'agent',
    on: (ctx, item) => isAgent(ctx, item) && takesOptionalPermissionModes(item as AgentId),
    kind: 'switch',
    options: ON_OFF,
    get: (file) => file.agents.pi?.permissionModes === true,
    patch: (value) => ({ agents: { pi: { permissionModes: value === true } } }),
  },
  'agents.start-mode': {
    section: 'agents',
    row: 'start-mode',
    name: 'agents.startMode.name',
    description: 'agents.startMode.description',
    part: 'host',
    access: 'ask',
    plugins: NO_WIDER_THAN_AUTO,
    warning: 'agentSettings.warning.startMode',
    item: 'agent',
    on: (ctx, item) => isAgent(ctx, item) && ctx.modes[item as AgentId] !== undefined,
    kind: 'choice',
    options: (ctx, item) => [
      { value: null, label: { key: 'agentSettings.agent.followAgent' } },
      ...(ctx.modes[item as AgentId] ?? []).map((mode) => ({
        value: mode.value,
        label: { text: mode.name },
      })),
    ],
    get: (file, item) => file.startModes[item as AgentId] ?? null,
    patch: (value, _, item) => ({ startModes: { [item as AgentId]: value as string | null } }),
  },
  ...atLimitEntries,
  'agents.proxy': {
    section: 'agents',
    row: 'proxy',
    name: 'agents.proxy.name',
    description: 'agents.proxy.catalogDescription',
    keywords: 'agents.proxy.keywords',
    part: 'host',
    access: 'change',
    sendsData: true,
    item: 'agent',
    on: isAgent,
    kind: 'text',
    chars: 2048,
    normalize: normalizeBrowserProxyCatalogValue,
    check: (value) =>
      value === 'follow' ||
      value === 'direct' ||
      (!hasCredentials(value) && checkCustomProxyUrl(value) === null),
    valueLabel: (value) =>
      value === 'follow'
        ? 'agents.proxy.follow'
        : value === 'direct'
          ? 'agents.proxy.direct'
          : null,
    get: (file, item) => {
      const proxy = item ? file.agentProxies?.[item as AgentId] : undefined
      if (proxy?.mode === 'direct') return 'direct'
      if (proxy?.mode === 'custom') return redactProxyCredentials(proxy.url)
      return 'follow'
    },
    patch: (value, file, item): SettingsPatch => {
      const agentId = item as AgentId
      const normalized = normalizeBrowserProxyCatalogValue(typeof value === 'string' ? value : '')
      if (normalized === 'follow') {
        const next: AgentProxySettings = { mode: 'follow' }
        return { agentProxies: { [agentId]: next } }
      }
      if (normalized === 'direct') {
        const next: AgentProxySettings = { mode: 'direct' }
        return { agentProxies: { [agentId]: next } }
      }
      const existing = file.agentProxies?.[agentId]
      const noProxy = existing?.mode === 'custom' ? existing.noProxy : ''
      const next: AgentProxySettings = {
        mode: 'custom',
        url: normalizeCustomProxyUrl(normalized),
        noProxy,
      }
      return { agentProxies: { [agentId]: next } }
    },
  },
  'agents.kettu-mcp': {
    section: 'agents',
    row: 'mcp-servers',
    name: 'agentSettings.agent.kettuMcp',
    description: 'agents.mcpServers.description',
    part: 'host',
    access: 'change',
    item: 'agent',
    on: isAgent,
    kind: 'switch',
    options: ON_OFF,
    get: (file, item) => !file.mcp.kettu.off.includes(item as AgentId),
    patch: (value, file, item) => {
      const others = file.mcp.kettu.off.filter((id) => id !== item)
      return { mcp: { kettu: { off: value === true ? others : [...others, item as AgentId] } } }
    },
  },
  'agents.api-key': {
    section: 'agents',
    row: 'api-key',
    name: 'agents.key.row',
    part: 'host',
    kind: 'secret',
    item: 'agent',
    on: isAgent,
  },
  'agents.favorite-models': {
    section: 'agents',
    row: 'favorite-models',
    name: 'agents.favorites.name',
    description: 'agents.favorites.description',
    keywords: 'agents.favorites.keywords',
    part: 'host',
    kind: 'list',
    item: 'agent',
    on: isAgent,
  },
  ...compactEntries,
  'agents.prompt-cache': {
    section: 'agents',
    row: 'prompt-cache',
    name: 'agents.claudeSettings.cache.name',
    description: 'agents.claudeSettings.cache.description',
    part: 'host',
    kind: 'info',
    item: 'agent',
    on: (ctx, item) => ctx.agents.some((a) => a.id === item && a.harnessId === 'claude-code'),
  },
  'agents.config-folder': {
    section: 'agents',
    row: 'config',
    name: 'agents.config.folder',
    part: 'host',
    kind: 'path',
    item: 'agent',
    on: isAgent,
    get: (file, item) =>
      file.addedAgents.find((agent) => agent.id === item)?.configDir ??
      file.agents[item as HarnessId]?.configDir ??
      null,
  },
  'agents.remove': {
    section: 'agents',
    row: 'remove',
    name: 'agents.remove.name',
    description: 'agents.remove.description',
    part: 'host',
    kind: 'action',
    item: 'agent',
    on: isAgent,
  },
  'agents.idle-release': {
    section: 'agents',
    row: 'idle-release',
    group: 'agents.idle.group',
    name: 'agents.idle.release.name',
    description: 'agents.idle.release.description',
    keywords: 'agents.idle.keywords',
    part: 'host',
    access: 'change',
    ...pick(
      'idleSessions',
      'release',
      (file) => file.idleSessions.release,
      choices(IDLE_RELEASE_MODES, (mode) => `agents.idle.release.${mode}`),
    ),
  },
  'agents.idle-fallback': {
    section: 'agents',
    row: 'idle-release',
    group: 'agents.idle.group',
    name: 'agents.idle.fallback.title',
    keywords: 'agents.idle.keywords',
    part: 'host',
    kind: 'info',
    on: () => false,
  },
  'agents.started-working': {
    section: 'agents',
    row: 'started-working',
    group: 'agents.started.group',
    name: 'agents.started.working.name',
    description: 'agents.started.working.description',
    keywords: 'agents.started.keywords',
    part: 'host',
    ...startedLimit('working'),
  },
  'agents.started-reports': {
    section: 'agents',
    row: 'started-reports',
    group: 'agents.started.group',
    name: 'agents.started.reports.name',
    description: 'agents.started.reports.description',
    keywords: 'agents.started.keywords',
    part: 'host',
    ...startedLimit('reports'),
  },
  'agents.started-unarchived': {
    section: 'agents',
    row: 'started-unarchived',
    group: 'agents.started.group',
    name: 'agents.started.unarchived.name',
    description: 'agents.started.unarchived.description',
    keywords: 'agents.started.keywords',
    part: 'host',
    ...startedLimit('unarchived'),
  },
  'agents.workflow-auto': {
    section: 'workflows',
    row: 'workflow-auto',
    group: 'agents.workflow.auto.group',
    name: 'agents.workflow.auto.group',
    description: 'agents.workflow.auto.note',
    keywords: 'agents.workflow.keywords',
    part: 'host',
    kind: 'list',
  },
  'agents.workflow-enabled': {
    section: 'workflows',
    row: 'workflow-enabled',
    group: 'agents.workflow.group',
    name: 'agents.workflow.enabled.name',
    description: 'agents.workflow.enabled.description',
    keywords: 'agents.workflow.keywords',
    part: 'host',
    access: 'change',
    ...flag('workflow', 'enabled', (file) => file.workflow.enabled !== false),
  },
  'agents.workflow-suggest': {
    section: 'workflows',
    row: 'workflow-suggest',
    group: 'agents.workflow.group',
    name: 'agents.workflow.suggest.name',
    description: 'agents.workflow.suggest.description',
    keywords: 'agents.workflow.keywords',
    part: 'host',
    kind: 'info',
  },
  'agents.workflow-steps': {
    section: 'workflows',
    row: 'workflow-steps',
    group: 'agents.workflow.group',
    name: 'agents.workflow.steps.name',
    description: 'agents.workflow.steps.description',
    keywords: 'agents.workflow.keywords',
    part: 'host',
    access: 'change',
    kind: 'number',
    min: WORKING_STEP_LIMITS[0],
    max: WORKING_STEP_LIMITS[WORKING_STEP_LIMITS.length - 1],
    get: (file) => file.workflow.maxWorkingSteps,
    patch: (value) => ({ workflow: { maxWorkingSteps: Number(value) as WorkingStepLimit } }),
  },
  'agents.workflow-default-step-agent': {
    section: 'workflows',
    row: 'workflow-default-step-agent',
    group: 'agents.workflow.group',
    name: 'agents.workflow.defaultStepAgent.name',
    description: 'agents.workflow.defaultStepAgent.description',
    keywords: 'agents.workflow.defaultStepAgent.keywords',
    part: 'host',
    kind: 'info',
  },
  'agents.workflow-custom-models': {
    section: 'agents',
    row: 'workflow-custom-models',
    group: 'agents.models.group',
    name: 'agents.models.customIds.name',
    description: 'agents.models.customIds.description',
    keywords: 'agents.workflow.keywords',
    part: 'host',
    kind: 'info',
    item: 'agent',
    on: isAgent,
  },
  'agents.bots-manage': {
    section: 'bots',
    row: 'bots-manage',
    name: 'agents.bots.manage.name',
    description: 'agents.bots.manage.description',
    keywords: 'agents.bots.keywords',
    part: 'host',
    kind: 'list',
  },
  'agents.bots-max-concurrent': {
    section: 'bots',
    row: 'bots-max-concurrent',
    group: 'bots.groups.work',
    name: 'agents.bots.maxConcurrent.name',
    description: 'agents.bots.maxConcurrent.description',
    keywords: 'agents.bots.keywords',
    part: 'host',
    access: 'change',
    kind: 'number',
    min: 1,
    max: 50,
    nullable: true,
    get: (file) => file.bots.maxConcurrent,
    patch: (value) => ({ bots: { maxConcurrent: value === null ? null : Number(value) } }),
  },
  'agents.bots-allow-handoff': {
    section: 'bots',
    row: 'bots-allow-handoff',
    group: 'bots.groups.work',
    name: 'agents.bots.allowHandoff.name',
    description: 'agents.bots.allowHandoff.description',
    keywords: 'agents.bots.keywords',
    part: 'host',
    access: 'change',
    plugins: 'closed',
    ...flag('bots', 'allowAgentHandoff', (file) => file.bots.allowAgentHandoff),
  },

  // ---- Harnesses
  'harnesses.installed': {
    section: 'harnesses',
    row: 'installed',
    group: 'harnesses.groups.installed',
    name: 'sections.harnesses',
    description: 'pages.harnesses',
    keywords: 'harnesses.keywords',
    part: 'host',
    kind: 'list',
  },
  'harnesses.environment': {
    section: 'harnesses',
    row: 'environment',
    name: 'agents.environment.reload',
    keywords: 'agents.environment.keywords',
    part: 'host',
    kind: 'action',
  },
  'harnesses.program': {
    section: 'harnesses',
    row: 'program',
    name: 'agentSettings.harness.program',
    part: 'host',
    kind: 'path',
    item: 'harness',
    on: isHarness,
    get: (file, item) => file.agents[item as HarnessId]?.binaryPath ?? null,
  },
  'harnesses.auto-update': {
    section: 'harnesses',
    row: 'auto-update',
    name: 'harnesses.autoUpdate.name',
    description: 'harnesses.autoUpdate.on',
    part: 'host',
    access: 'change',
    item: 'harness',
    on: isHarness,
    kind: 'switch',
    options: ON_OFF,
    get: (file, item) => file.agents[item as HarnessId]?.autoUpdate !== false,
    patch: (value, _, item) => ({
      agents: { [item as HarnessId]: { autoUpdate: value === true } },
    }),
  },
  'harnesses.install': {
    section: 'harnesses',
    row: 'install',
    name: 'agentSettings.harness.install',
    part: 'host',
    kind: 'action',
    item: 'harness',
    on: isHarness,
  },

  // ---- Model providers
  'providers.list': {
    section: 'providers',
    row: 'providers-list',
    group: 'providers.list.group',
    name: 'sections.providers',
    description: 'pages.providers',
    keywords: 'providers.keywords',
    part: 'host',
    kind: 'list',
  },
  'providers.discovered': {
    section: 'providers',
    row: 'providers-discovered',
    group: 'providers.discovered.group',
    name: 'providers.discovered.group',
    description: 'providers.discovered.description',
    keywords: 'providers.discovered.keywords',
    part: 'host',
    kind: 'list',
  },

  // ---- Memory
  'memory.enabled': {
    section: 'memory',
    row: 'enabled',
    name: 'memory.switch.name',
    description: 'memory.switch.on',
    keywords: ['memory.keywords', 'memory.switch.keywords'],
    part: 'host',
    kind: 'info',
  },
  'memory.botEnabled': {
    section: 'memory',
    row: 'bot-enabled',
    name: 'memory.botSwitch.name',
    description: 'memory.botSwitch.on',
    keywords: ['memory.keywords', 'memory.botSwitch.keywords'],
    part: 'host',
    kind: 'info',
  },
  'memory.defaultBackend': {
    section: 'memory',
    row: 'providers',
    name: 'memory.providers.default.name',
    description: 'memory.providers.default.description',
    keywords: ['memory.keywords', 'memory.providers.keywords'],
    part: 'host',
    kind: 'choice',
    access: 'ask',
    plugins: 'open',
    sendsData: true,
    warning: 'memory.providers.warning',
    store: 'memory',
    options: (ctx) => [
      { value: 'builtin', label: { key: 'memory.providers.builtin' } },
      ...(ctx.memoryBackends ?? []).map((backend) => ({
        value: backend.id,
        label: { text: backend.name },
      })),
    ],
  },
  'memory.layerOverrides.global': {
    section: 'memory',
    row: 'providers',
    name: 'memory.providers.global.name',
    description: 'memory.providers.global.description',
    keywords: ['memory.keywords', 'memory.providers.keywords'],
    part: 'host',
    kind: 'choice',
    access: 'ask',
    plugins: 'open',
    sendsData: true,
    warning: 'memory.providers.warning',
    store: 'memory',
    options: (ctx) => [
      { value: null, label: { key: 'memory.providers.inherit' } },
      { value: 'builtin', label: { key: 'memory.providers.builtin' } },
      ...(ctx.memoryBackends ?? [])
        .filter((backend) => backend.layers.includes('global'))
        .map((backend) => ({ value: backend.id, label: { text: backend.name } })),
    ],
  },
  'memory.layerOverrides.project': {
    section: 'memory',
    row: 'providers',
    name: 'memory.providers.project.name',
    description: 'memory.providers.project.description',
    keywords: ['memory.keywords', 'memory.providers.keywords'],
    part: 'host',
    kind: 'choice',
    access: 'ask',
    plugins: 'open',
    sendsData: true,
    warning: 'memory.providers.warning',
    store: 'memory',
    options: (ctx) => [
      { value: null, label: { key: 'memory.providers.inherit' } },
      { value: 'builtin', label: { key: 'memory.providers.builtin' } },
      ...(ctx.memoryBackends ?? [])
        .filter((backend) => backend.layers.includes('project'))
        .map((backend) => ({ value: backend.id, label: { text: backend.name } })),
    ],
  },
  'memory.layerOverrides.bot': {
    section: 'memory',
    row: 'providers',
    name: 'memory.providers.bot.name',
    description: 'memory.providers.bot.description',
    keywords: ['memory.keywords', 'memory.providers.keywords'],
    part: 'host',
    kind: 'choice',
    access: 'ask',
    plugins: 'open',
    sendsData: true,
    warning: 'memory.providers.warning',
    store: 'memory',
    options: (ctx) => [
      { value: null, label: { key: 'memory.providers.inherit' } },
      { value: 'builtin', label: { key: 'memory.providers.builtin' } },
      ...(ctx.memoryBackends ?? [])
        .filter((backend) => backend.layers.includes('bot'))
        .map((backend) => ({ value: backend.id, label: { text: backend.name } })),
    ],
  },
  'memory.entries': {
    section: 'memory',
    row: 'search',
    name: 'agentSettings.lists.memory',
    keywords: 'memory.keywords',
    part: 'host',
    kind: 'list',
  },

  // ---- Usage
  'usage.from-computer': {
    section: 'storage',
    row: 'from-computer',
    group: 'storage.groups.usage',
    name: 'usage:settings.fromComputer.name',
    description: 'usage:settings.fromComputer.description',
    keywords: 'usage:settings.fromComputer.keywords',
    part: 'host',
    access: 'change',
    ...flag('usage', 'fromComputer', (file) => file.usage.fromComputer),
  },
  'usage.logs': {
    section: 'storage',
    row: 'from-computer',
    group: 'usage:settings.groups.logs',
    name: 'usage:settings.groups.logs',
    keywords: 'usage:settings.groups.logs',
    part: 'host',
    kind: 'list',
  },
  'usage.sidebar': {
    section: 'storage',
    row: 'sidebar',
    group: 'storage.groups.usage',
    name: 'usage:settings.sidebar.name',
    description: 'usage:settings.sidebar.description',
    part: 'desktop',
    access: 'change',
    ...pick(
      'usage',
      'sidebar',
      (file) => file.usage.sidebar,
      choices(['today', 'cost', 'limit', 'off'], (end) => `usage:settings.sidebar.${end}`),
    ),
  },
  'usage.indicators': {
    section: 'conversation',
    row: 'indicators',
    group: 'conversation.groups.composer',
    name: 'usage:settings.indicators.name',
    description: 'usage:settings.indicators.description',
    keywords: 'usage:settings.indicators.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'usage.token-unit': {
    section: 'storage',
    row: 'token-unit',
    group: 'storage.groups.usage',
    name: 'usage:settings.tokenUnit.name',
    description: 'usage:settings.tokenUnit.description',
    keywords: 'usage:settings.tokenUnit.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'usage',
      'tokenUnit',
      (file) => file.usage.tokenUnit,
      choices(TOKEN_UNITS, (unit) => `usage:settings.tokenUnit.${unit}`),
    ),
  },
  'usage.turn-display': {
    section: 'storage',
    row: 'turn-display',
    group: 'storage.groups.usage',
    name: 'usage:settings.turnDisplay.name',
    description: 'usage:settings.turnDisplay.description',
    keywords: 'usage:settings.turnDisplay.keywords',
    part: 'desktop',
    access: 'change',
    ...pick(
      'usage',
      'turnDisplay',
      (file) => file.usage.turnDisplay,
      choices(TURN_USAGE_DISPLAYS, (mode) => `usage:settings.turnDisplay.${mode}`),
    ),
  },
  'usage.clear-record': {
    section: 'storage',
    row: 'clear-record',
    group: 'advanced.groups.danger',
    name: 'usage:settings.clear.name',
    description: 'usage:settings.clear.description',
    part: 'host',
    kind: 'action',
  },

  // ---- Git
  'git.git': {
    section: 'git',
    row: 'git',
    group: 'git.groups.gitAndGithub',
    name: 'git.git.name',
    description: 'git.git.description',
    part: 'host',
    kind: 'info',
  },
  'git.gh': {
    section: 'git',
    row: 'gh',
    group: 'git.groups.gitAndGithub',
    name: 'git.gh.name',
    description: 'git.gh.description',
    keywords: 'git.gh.keywords',
    part: 'host',
    kind: 'info',
  },
  'git.fetch': {
    section: 'git',
    row: 'fetch',
    group: 'git.groups.gitAndGithub',
    name: 'git.fetch.name',
    description: 'git.fetch.description',
    part: 'host',
    access: 'change',
    ...flag('git', 'backgroundFetch', (file) => file.git.backgroundFetch),
  },
  'git.new-session-workspace': {
    section: 'git',
    row: 'new-session-workspace',
    group: 'git.groups.worktrees',
    name: 'git.newSessionWorkspace.name',
    description: 'git.newSessionWorkspace.description',
    keywords: 'git.newSessionWorkspace.keywords',
    part: 'host',
    access: 'change',
    ...pick(
      'git',
      'newSessionWorkspace',
      (file) => file.git.newSessionWorkspace,
      choices(NEW_SESSION_WORKSPACES, (mode) => `git.newSessionWorkspace.${mode}`),
    ),
  },
  'git.worktree-root': {
    section: 'git',
    row: 'worktree-root',
    group: 'git.groups.worktrees',
    name: 'git.worktreeRoot.name',
    description: 'git.worktreeRoot.description',
    keywords: 'git.worktreeRoot.keywords',
    part: 'host',
    kind: 'path',
    get: (file) => file.git.worktreeRoot,
  },
  'git.bots-on-current-branch': {
    section: 'git',
    row: 'bots-on-current-branch',
    group: 'git.groups.worktrees',
    name: 'git.botsOnCurrentBranch.name',
    description: 'git.botsOnCurrentBranch.description',
    keywords: 'git.botsOnCurrentBranch.keywords',
    part: 'host',
    kind: 'info',
  },
  'git.autofix-max-failures': {
    section: 'git',
    row: 'autofix-max-failures',
    group: 'git.groups.gitAndGithub',
    name: 'git.autoFixMaxFailures.name',
    description: 'git.autoFixMaxFailures.description',
    keywords: 'git.autoFixMaxFailures.keywords',
    part: 'host',
    access: 'change',
    kind: 'number',
    min: AUTOFIX_FAILURES_MIN,
    max: AUTOFIX_FAILURES_MAX,
    get: (file) => file.git.autoFixMaxFailures,
    patch: (value) => ({ git: { autoFixMaxFailures: Number(value) } }),
  },

  // ---- Archived
  'archived.sessions': {
    section: 'archived',
    row: 'archived',
    group: 'archived.group',
    name: 'sections.archived',
    description: 'pages.archived',
    keywords: 'archived.keywords',
    part: 'host',
    kind: 'list',
  },
  'storage.archived': {
    section: 'storage',
    row: 'archived-sessions',
    group: 'storage.groups.sessions',
    name: 'sections.archived',
    description: 'pages.archived',
    keywords: 'archived.keywords',
    part: 'host',
    kind: 'action',
  },

  // ---- Import & Migration
  'migration.orca': {
    section: 'storage',
    row: 'migration-orca',
    group: 'storage.groups.import',
    name: 'migration.sources.orca.name',
    description: 'migration.sources.orca.description',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },
  'migration.t3': {
    section: 'storage',
    row: 'migration-t3',
    group: 'storage.groups.import',
    name: 'migration.sources.t3.name',
    description: 'migration.sources.t3.description',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },
  'migration.paseo': {
    section: 'storage',
    row: 'migration-paseo',
    group: 'storage.groups.import',
    name: 'migration.sources.paseo.name',
    description: 'migration.sources.paseo.description',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },
  'migration.offline': {
    section: 'storage',
    row: 'migration-offline',
    group: 'storage.groups.import',
    name: 'migration.offline.name',
    description: 'migration.offline.description',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },
  'migration.cli-sessions': {
    section: 'storage',
    row: 'migration-cli-sessions',
    group: 'storage.groups.import',
    name: 'migration.cliSessions.name',
    description: 'migration.cliSessions.description',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },
  'migration.other-settings': {
    section: 'storage',
    row: 'migration-other-settings',
    group: 'storage.groups.import',
    name: 'migration.otherSettings.name',
    description: 'migration.otherSettings.description',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },
  'migration.cache': {
    section: 'storage',
    row: 'migration-cache',
    group: 'storage.groups.space',
    name: 'migration.cache.catalogName',
    description: 'migration.cache.emptyDescription',
    keywords: 'migration.keywords',
    part: 'host',
    kind: 'action',
  },

  // ---- Artifacts
  'artifacts.document-project-files': {
    section: 'artifacts',
    row: 'document-project-files',
    group: 'artifacts.documents.group',
    name: 'artifacts.documents.projectFiles.name',
    description: 'artifacts.documents.projectFiles.description',
    keywords: 'artifacts.documents.projectFiles.keywords',
    part: 'host',
    access: 'change',
    ...flag('general', 'documentProjectFiles', (file) => file.general.documentProjectFiles),
  },
  'artifacts.page-permissions': {
    section: 'permissions',
    row: 'always-allow-artifacts',
    group: 'artifacts.group',
    name: 'sections.artifacts',
    description: 'pages.artifacts',
    keywords: 'artifacts.keywords',
    part: 'host',
    kind: 'list',
  },

  // ---- Sharing
  'sharing.kettu': {
    section: 'sharing',
    row: 'kettu',
    group: 'sharing.groups.kettu',
    name: 'sharing.kettu.name',
    description: 'sharing.kettu.signedOut',
    keywords: 'sharing.kettu.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'sharing.auto': {
    section: 'sharing',
    row: 'auto',
    group: 'sharing.groups.kettu',
    name: 'sharing.auto.name',
    description: 'sharing.auto.description',
    keywords: 'sharing.auto.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'sharing.kettu-storage': {
    section: 'sharing',
    row: 'kettu-storage',
    group: 'sharing.groups.kettu',
    name: 'sharing.kettu.storage',
    keywords: 'sharing.kettu.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop && ctx.cloud,
  },
  'sharing.published': {
    section: 'sharing',
    row: 'published-empty',
    group: 'sharing.groups.published',
    name: 'sharing.groups.published',
    keywords: 'sharing.published.keywords',
    part: 'desktop',
    kind: 'list',
  },
  'sharing.cloudflare': {
    section: 'sharing',
    row: 'cloudflare',
    group: 'sharing.groups.account',
    name: 'sharing.account.name',
    description: 'sharing.account.description',
    keywords: 'sharing.account.keywords',
    part: 'desktop',
    kind: 'secret',
  },

  // ---- Terminal
  'terminal.shell': {
    section: 'terminal',
    row: 'shell',
    group: 'sections.terminal',
    name: 'terminal.shell.name',
    description: {
      windows: 'terminal.shell.descriptionWindows',
      other: 'terminal.shell.description',
    },
    part: 'host',
    kind: 'path',
    get: (file) => file.terminal.shellPath ?? null,
  },
  'terminal.font-family': {
    section: 'appearance',
    row: 'font-family',
    group: 'appearance.groups.text',
    name: 'terminal.fontFamily.name',
    description: 'terminal.fontFamily.description',
    keywords: 'terminal.fontFamily.keywords',
    part: 'desktop',
    access: 'change',
    kind: 'text',
    chars: MAX_FONT_FAMILY_CHARS,
    check: (value) => value === '' || isFontFamilyName(value),
    get: (file) => file.terminal.fontFamily ?? null,
    patch: (value) => ({
      terminal: { fontFamily: value === '' || value === null ? null : String(value) },
    }),
  },
  'terminal.font-size': {
    section: 'appearance',
    row: 'font-size',
    group: 'appearance.groups.text',
    name: 'terminal.fontSize.name',
    description: 'terminal.fontSize.description',
    part: 'desktop',
    access: 'change',
    kind: 'number',
    min: TERMINAL_FONT_SIZE_MIN,
    max: TERMINAL_FONT_SIZE_MAX,
    get: (file) => file.terminal.fontSize,
    patch: (value) => ({ terminal: { fontSize: Number(value) } }),
  },
  'terminal.ctrl-copy-paste': {
    section: 'terminal',
    row: 'ctrl-copy-paste',
    group: 'sections.terminal',
    name: 'terminal.ctrlCopyPaste.name',
    description: 'terminal.ctrlCopyPaste.description',
    keywords: 'terminal.ctrlCopyPaste.keywords',
    part: 'desktop',
    access: 'change',
    systems: ['win32', 'linux'],
    ...flag('terminal', 'ctrlCopyPaste', (file) => file.terminal.ctrlCopyPaste),
  },

  // ---- Remote access
  'remote.topology': {
    section: 'remote',
    row: 'topology',
    group: 'remote.topology.group',
    name: 'remote.topology.group',
    description: 'remote.topology.description',
    keywords: 'remote.topology.keywords',
    part: 'host',
    kind: 'info',
  },
  'remote.remote': {
    section: 'remote',
    row: 'remote',
    name: 'remote.switch',
    description: 'pages.remote',
    keywords: 'remote.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.remote',
    ...flag('remote', 'enabled', (file) => file.remote.enabled),
  },
  'remote.host-name': {
    section: 'remote',
    row: 'host-name',
    name: 'remote.hostName.name',
    description: 'remote.hostName.description',
    part: 'host',
    access: 'change',
    plugins: 'closed',
    kind: 'text',
    chars: 64,
    get: (file) => file.remote.name,
    patch: (value) => ({ remote: { name: value === '' || value === null ? null : String(value) } }),
  },
  'remote.prevent-sleep': {
    section: 'remote',
    row: 'prevent-sleep',
    name: 'remote.preventSleep.name',
    description: 'remote.preventSleep.description',
    keywords: 'remote.preventSleep.keywords',
    part: 'host',
    access: 'change',
    plugins: 'closed',
    ...pick(
      'remote',
      'preventSleep',
      (file) => file.remote.preventSleep,
      choices(REMOTE_PREVENT_SLEEP_MODES, (mode) => `remote.preventSleep.${mode}`),
    ),
  },
  ...remoteDesktopEntries(ON_OFF),
  'remote.devices': {
    section: 'remote',
    row: 'add-device',
    group: 'remote.devices.group',
    name: 'remote.devices.group',
    keywords: 'remote.keywords',
    part: 'host',
    kind: 'list',
  },
  'remote.add-device': {
    section: 'remote',
    row: 'add-device',
    group: 'remote.devices.group',
    name: 'remote.devices.add',
    keywords: 'remote.keywords',
    part: 'host',
    kind: 'action',
  },
  'remote.direct': {
    section: 'remote',
    row: 'direct',
    group: 'remote.direct.group',
    name: 'remote.direct.name',
    description: 'remote.direct.descriptionFree',
    keywords: 'remote.direct.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.direct',
    kind: 'switch',
    options: ON_OFF,
    get: (file) => file.remote.direct.enabled,
    patch: (value) => ({ remote: { direct: { enabled: value === true } } }),
  },
  'remote.direct-web': {
    section: 'remote',
    row: 'direct-web',
    group: 'remote.direct.group',
    name: 'remote.direct.web.name',
    description: 'remote.direct.web.description',
    keywords: 'remote.direct.web.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.directWeb',
    kind: 'switch',
    options: ON_OFF,
    get: (file) => file.remote.direct.web,
    patch: (value) => ({ remote: { direct: { web: value === true } } }),
  },
  'remote.direct-port': {
    section: 'remote',
    row: 'direct-port',
    group: 'remote.direct.group',
    name: 'remote.direct.port.name',
    description: 'remote.direct.port.description',
    keywords: 'remote.direct.keywords',
    part: 'host',
    access: 'change',
    plugins: 'closed',
    kind: 'number',
    min: 1024,
    max: 65535,
    get: (file) => file.remote.direct.port,
    patch: (value) => ({ remote: { direct: { port: Number(value) } } }),
  },
  'remote.direct-listen': {
    section: 'remote',
    row: 'direct-listen',
    group: 'remote.direct.group',
    name: 'remote.direct.listen.name',
    description: 'remote.direct.listen.description',
    keywords: 'remote.direct.listen.keywords',
    part: 'host',
    kind: 'list',
    get: (file) => file.remote.direct.listen?.length ?? 'all',
  },
  'remote.direct-found': {
    section: 'remote',
    row: 'direct-found',
    group: 'remote.direct.group',
    name: 'remote.direct.found.name',
    description: 'remote.direct.found.description',
    keywords: 'remote.direct.keywords',
    part: 'host',
    kind: 'list',
  },
  'remote.direct-own': {
    section: 'remote',
    row: 'direct-own',
    group: 'remote.direct.group',
    name: 'remote.direct.own.name',
    description: 'remote.direct.own.description',
    keywords: 'remote.direct.keywords',
    part: 'host',
    kind: 'list',
    get: (file) => file.remote.direct.addresses.length,
  },
  'remote.user-forwards': {
    section: 'remote',
    row: 'user-forwards',
    group: 'remote.tunnels.group',
    name: 'remote.tunnels.toggle.name',
    description: 'remote.tunnels.toggle.description',
    keywords: 'remote.tunnels.keywords',
    part: 'host',
    kind: 'switch',
    get: (file) => file.remote.allowUserForwards,
  },
  'remote.allow-lan-forwards': {
    section: 'remote',
    row: 'allow-lan-forwards',
    group: 'remote.tunnels.group',
    name: 'remote.tunnels.lan.name',
    description: 'remote.tunnels.lan.description',
    keywords: 'remote.tunnels.keywords',
    part: 'host',
    kind: 'switch',
    get: (file) => file.remote.allowLanForwards,
  },
  'remote.user-forwards-active': {
    section: 'remote',
    row: 'user-forwards-active',
    group: 'remote.tunnels.group',
    name: 'remote.tunnels.active.name',
    description: 'remote.tunnels.active.empty',
    keywords: 'remote.tunnels.keywords',
    part: 'host',
    kind: 'info',
  },
  'remote.user-forwards-discovery': {
    section: 'remote',
    row: 'user-forwards-discovery',
    group: 'remote.tunnels.group',
    name: 'remote.tunnels.discovery.name',
    description: 'remote.tunnels.discovery.description',
    keywords: 'remote.tunnels.keywords',
    part: 'host',
    kind: 'info',
  },
  'remote.inbox-dir': {
    section: 'remote',
    row: 'inbox-dir',
    group: 'remote.inbox.group',
    name: 'remote.inbox.dir.name',
    description: 'remote.inbox.description',
    keywords: 'remote.inbox.keywords',
    part: 'host',
    kind: 'path',
    get: (file) => file.remote.inbox.dir,
  },
  'remote.inbox-confirm': {
    section: 'remote',
    row: 'inbox-confirm',
    group: 'remote.inbox.group',
    name: 'remote.inbox.confirm.name',
    description: 'remote.inbox.confirm.description',
    keywords: 'remote.inbox.keywords',
    part: 'host',
    kind: 'switch',
    get: (file) => file.remote.inbox.requireConfirm,
  },
  'remote.inbox-min-free': {
    section: 'remote',
    row: 'inbox-min-free',
    group: 'remote.inbox.group',
    name: 'remote.inbox.minFree.name',
    description: 'remote.inbox.minFree.description',
    keywords: 'remote.inbox.keywords',
    part: 'host',
    kind: 'number',
    get: (file) => file.remote.inbox.minFreeBytes,
  },
  'remote.inbox-recent': {
    section: 'remote',
    row: 'inbox-recent',
    group: 'remote.inbox.group',
    name: 'remote.inbox.recent.name',
    description: 'remote.inbox.description',
    keywords: 'remote.inbox.keywords',
    part: 'host',
    kind: 'info',
  },
  'remote.discoverable': {
    section: 'remote',
    row: 'discoverable',
    group: 'remote.switch',
    name: 'remote.discoverable.name',
    description: 'remote.discoverable.description',
    keywords: 'remote.discoverable.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.discoverable',
    on: (ctx) => ctx.cloud,
    ...flag('remote', 'discoverable', (file) => file.remote.discoverable),
  },
  'remote.relay': {
    section: 'remote',
    row: 'relay',
    group: 'remote.groups.relay',
    name: 'remote.relay.official.name',
    description: 'remote.relay.official.description',
    keywords: 'remote.relay.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.relay',
    on: (ctx) => ctx.cloud,
    ...flag('remote', 'relay', (file) => file.remote.relay),
  },
  'remote.own-relay': {
    section: 'remote',
    row: 'own-relay',
    group: 'remote.groups.relay',
    name: 'remote.relay.own.toggleName',
    description: 'remote.relay.own.toggleDescription',
    keywords: 'remote.relay.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.relay',
    ...flag('remote', 'ownRelayEnabled', (file) => file.remote.ownRelayEnabled),
  },
  'remote.relay-regions': {
    section: 'remote',
    row: 'relay-regions',
    group: 'remote.groups.relay',
    name: 'remote.relay.regions',
    description: 'remote.relay.regionsDescription',
    keywords: 'remote.relay.keywords',
    part: 'host',
    kind: 'info',
    on: (ctx) => ctx.cloud,
  },
  'remote.reset': {
    section: 'remote',
    row: 'reset',
    group: 'remote.groups.danger',
    name: 'remote.reset.name',
    description: 'remote.reset.description',
    keywords: 'remote.reset.keywords',
    part: 'host',
    kind: 'action',
  },

  // ---- Plugins
  ...pluginSettingEntries(ON_OFF),

  // ---- Advanced
  'advanced.proxy': {
    section: 'advanced',
    row: 'proxy',
    group: 'advanced.groups.network',
    name: 'advanced.proxy.name',
    description: 'advanced.proxy.description',
    keywords: 'advanced.proxy.keywords',
    part: 'host',
    access: 'change',
    sendsData: true,
    kind: 'text',
    chars: 2048,
    // A proxy with a password is set on the page, so none goes through an agent or its thread.
    check: (value) =>
      value === '' || (!hasCredentials(value) && checkCustomProxyUrl(value) === null),
    get: (file) => (file.proxy.mode === 'custom' ? redactProxyCredentials(file.proxy.url) : ''),
    patch: (value, file) => {
      const url = typeof value === 'string' ? value.trim() : ''
      if (url === '') return { proxy: { mode: 'environment' } }
      const noProxy = file.proxy.mode === 'custom' ? file.proxy.noProxy : ''
      const applyToBrowser = file.proxy.mode === 'custom' && file.proxy.applyToBrowser === true
      return {
        proxy: {
          mode: 'custom',
          url: normalizeCustomProxyUrl(url),
          noProxy,
          ...(applyToBrowser ? { applyToBrowser: true } : {}),
        },
      }
    },
  },
  'advanced.report': {
    section: 'advanced',
    row: 'report',
    group: 'advanced.groups.data',
    name: 'advanced.report.name',
    description: 'advanced.report.description',
    keywords: 'advanced.report.keywords',
    part: 'host',
    kind: 'action',
  },
  'advanced.logs': {
    section: 'advanced',
    row: 'logs',
    group: 'advanced.groups.data',
    name: 'advanced.logs.name',
    description: 'advanced.logs.description',
    keywords: 'advanced.logs.keywords',
    part: 'host',
    kind: 'action',
  },
  'advanced.record-steps': {
    section: 'advanced',
    row: 'record-steps',
    group: 'advanced.groups.data',
    name: 'advanced.record.name',
    description: 'advanced.record.description',
    keywords: 'advanced.record.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'advanced.record-perf': {
    section: 'advanced',
    row: 'record-perf',
    group: 'advanced.groups.data',
    name: 'advanced.perfRecord.name',
    description: 'advanced.perfRecord.description',
    keywords: 'advanced.perfRecord.keywords',
    part: 'host',
    kind: 'action',
  },
  'advanced.detailed-records': {
    section: 'advanced',
    row: 'detailed-records',
    group: 'advanced.groups.data',
    name: 'advanced.detailedRecords.name',
    description: 'advanced.detailedRecords.description',
    keywords: 'advanced.detailedRecords.keywords',
    part: 'host',
    kind: 'info',
    get: (file) => file.diagnostics.verboseUntil !== null,
  },
  'advanced.hardware-acceleration': {
    section: 'advanced',
    row: 'hardware-acceleration',
    group: 'advanced.groups.graphics',
    name: 'advanced.hardwareAcceleration.name',
    description: 'advanced.hardwareAcceleration.description',
    keywords: 'advanced.hardwareAcceleration.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'advanced.debug-mode': {
    section: 'advanced',
    row: 'debug-mode',
    group: 'advanced.groups.data',
    name: 'advanced.debugMode.name',
    description: 'advanced.debugMode.description',
    keywords: 'advanced.debugMode.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'advanced.restart': {
    section: 'advanced',
    row: 'restart',
    group: 'advanced.groups.data',
    name: 'advanced.restart.name',
    description: 'advanced.restart.description',
    keywords: 'advanced.restart.keywords',
    part: 'desktop',
    kind: 'action',
  },
  'advanced.scratch-root': {
    section: 'storage',
    row: 'scratch-root',
    group: 'storage.groups.sessions',
    name: 'advanced.scratchRoot.name',
    description: 'advanced.scratchRoot.description',
    keywords: 'advanced.scratchRoot.keywords',
    part: 'host',
    kind: 'path',
    get: (file) => file.general.scratchRoot,
  },
  'advanced.scratch-session-subdirs': {
    section: 'storage',
    row: 'scratch-session-subdirs',
    group: 'storage.groups.sessions',
    name: 'advanced.scratchSessionSubdirs.name',
    description: 'advanced.scratchSessionSubdirs.description',
    keywords: 'advanced.scratchSessionSubdirs.keywords',
    part: 'host',
    access: 'ask',
    plugins: 'open',
    warning: 'advanced.scratchSessionSubdirs.directWarning',
    ...flag('general', 'scratchSessionSubdirs', (file) => file.general.scratchSessionSubdirs),
  },
  'advanced.data-folder': {
    section: 'storage',
    row: 'data-folder',
    group: 'storage.groups.space',
    name: 'advanced.dataFolder.name',
    description: 'advanced.dataFolder.description',
    part: 'host',
    kind: 'path',
  },
  'advanced.storage': {
    section: 'storage',
    row: 'storage',
    group: 'storage.groups.space',
    name: 'advanced.storage.name',
    description: 'advanced.storage.description',
    keywords: 'advanced.storage.keywords',
    part: 'host',
    kind: 'action',
  },
  'advanced.remove-sessions': {
    section: 'storage',
    row: 'remove-sessions',
    group: 'advanced.groups.danger',
    name: 'advanced.removeSessions.name',
    description: 'advanced.removeSessions.description',
    keywords: 'advanced.removeSessions.keywords',
    part: 'host',
    kind: 'action',
  },

  // ---- About
  // Browser-only action to pull fresh static web assets without clearing pairing or sign-in state.
  'about.web-cache': {
    section: 'about',
    row: 'web-cache',
    group: 'about.groups.web',
    name: 'about.webCache.name',
    description: 'about.webCache.description',
    keywords: 'about.webCache.keywords',
    part: 'desktop',
    kind: 'action',
    on: () => false,
  },
  'about.update': {
    section: 'updates',
    row: 'update',
    group: 'about.groups.updates',
    name: 'about.updates.name',
    keywords: 'about.updates.keywords',
    part: 'host',
    kind: 'info',
  },
  'about.channel': {
    section: 'updates',
    row: 'channel',
    group: 'about.groups.preferences',
    name: 'about.channel.name',
    description: 'about.channel.description',
    keywords: 'about.channel.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...pick(
      'updates',
      'channel',
      (file) => file.updates.channel,
      choices(['stable', 'beta'], (channel) => `about.channel.${channel}`),
    ),
  },
  'about.automatic': {
    section: 'updates',
    row: 'automatic',
    group: 'about.groups.updates',
    name: 'about.automatic.name',
    description: 'about.automatic.description',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...pick(
      'updates',
      'automatic',
      (file) => file.updates.automatic,
      choices(['download', 'restart', 'notify', 'off'], (mode) => `about.automatic.${mode}`),
    ),
  },
  'about.source': {
    section: 'updates',
    row: 'source',
    group: 'about.groups.updates',
    name: 'about.source.name',
    description: 'about.source.autoDetail',
    keywords: 'about.source.keywords',
    part: 'desktop',
    access: 'ask',
    plugins: 'closed',
    warning: 'agentSettings.warning.source',
    on: (ctx) => ctx.desktop && ctx.cloud,
    ...pick(
      'updates',
      'source',
      (file) => file.updates.source,
      choices(['auto', 'github'], (source) => `about.source.${source}`),
    ),
  },
  'harnesses.check-updates': {
    section: 'updates',
    row: 'check-updates',
    group: 'about.groups.preferences',
    name: 'harnesses.checkUpdates.name',
    description: 'harnesses.checkUpdates.description',
    keywords: 'harnesses.checkUpdates.keywords',
    part: 'host',
    access: 'change',
    ...flag('updates', 'checkAgents', (file) => file.updates.checkAgents !== false),
  },
  'about.auto-update-safe-extensions': {
    section: 'updates',
    row: 'auto-update-safe-extensions',
    group: 'about.groups.preferences',
    name: 'about.autoUpdateSafeExtensions.name',
    description: 'about.autoUpdateSafeExtensions.description',
    keywords: 'about.autoUpdateSafeExtensions.keywords',
    part: 'desktop',
    access: 'change',
    plugins: 'closed',
    ...flag(
      'updates',
      'autoUpdateSafeExtensions',
      (file) => file.updates.autoUpdateSafeExtensions !== false,
    ),
  },
  'about.issues': {
    section: 'about',
    row: 'issues',
    group: 'about.groups.contact',
    name: 'about.issues.name',
    description: 'about.issues.description',
    keywords: 'about.issues.keywords',
    part: 'host',
    kind: 'action',
  },
  'about.email': {
    section: 'about',
    row: 'email',
    group: 'about.groups.contact',
    name: 'about.email.name',
    description: 'about.email.description',
    keywords: 'about.email.keywords',
    part: 'host',
    kind: 'info',
  },
  'about.x': {
    section: 'about',
    row: 'x',
    group: 'about.groups.contact',
    name: 'about.x.name',
    description: 'about.x.description',
    keywords: 'about.x.keywords',
    part: 'host',
    kind: 'action',
  },
  'about.wechat': {
    section: 'about',
    row: 'wechat',
    group: 'about.groups.contact',
    name: 'about.wechat.name',
    description: 'about.wechat.description',
    keywords: 'about.wechat.keywords',
    part: 'host',
    kind: 'action',
  },
  'about.github': {
    section: 'about',
    row: 'github',
    name: 'about.github.name',
    keywords: 'about.github.keywords',
    part: 'host',
    kind: 'action',
  },
  'ssh-servers.enabled': {
    section: 'ssh-servers',
    row: 'enabled',
    group: 'sections.ssh-servers',
    name: 'sshServers.enabled.name',
    description: 'sshServers.enabled.description',
    keywords: 'sshServers.enabled.keywords',
    part: 'host',
    kind: 'switch',
    access: 'read',
  },
  'ssh-servers.servers': {
    section: 'ssh-servers',
    row: 'servers',
    group: 'sections.ssh-servers',
    name: 'sshServers.servers.name',
    description: 'sshServers.servers.description',
    keywords: 'sshServers.servers.keywords',
    part: 'host',
    kind: 'list',
    access: 'read',
  },
  'ssh-servers.audit': {
    section: 'ssh-servers',
    row: 'audit',
    group: 'sections.ssh-servers',
    name: 'sshServers.audit.name',
    description: 'sshServers.audit.description',
    keywords: 'sshServers.audit.keywords',
    part: 'host',
    kind: 'list',
    access: 'read',
  },
  'shortcuts.toggleWindow': {
    section: 'shortcuts',
    row: 'shortcut-toggleWindow',
    group: 'shortcuts.groups.global',
    name: 'shortcuts.items.toggleWindow.name',
    description: 'shortcuts.items.toggleWindow.description',
    keywords: 'shortcuts.items.toggleWindow.keywords',
    part: 'desktop',
    kind: 'info',
    on: (ctx) => ctx.desktop,
    get: (file) => file.shortcuts?.toggleWindow || null,
  },
  'shortcuts.captureArea': {
    section: 'shortcuts',
    row: 'shortcut-captureArea',
    group: 'shortcuts.groups.captureArea',
    name: 'shortcuts.items.captureArea.name',
    description: 'shortcuts.items.captureArea.description',
    keywords: 'shortcuts.items.captureArea.keywords',
    part: 'desktop',
    kind: 'info',
    systems: ['darwin'],
    get: (file) => file.shortcuts?.captureArea || null,
  },
  'shortcuts.captureAreaGlobal': {
    section: 'shortcuts',
    row: 'shortcut-captureAreaGlobal',
    group: 'shortcuts.groups.captureArea',
    name: 'shortcuts.items.captureAreaGlobal.name',
    description: 'shortcuts.items.captureAreaGlobal.description',
    keywords: 'shortcuts.items.captureArea.keywords',
    part: 'desktop',
    kind: 'switch',
    access: 'read',
    systems: ['darwin'],
    get: (file) => file.shortcuts?.captureAreaGlobal ?? false,
  },
  'shortcuts.stopSession': {
    section: 'shortcuts',
    row: 'shortcut-stopSession',
    group: 'shortcuts.groups.sessions',
    name: 'shortcuts.items.stopSession.name',
    description: 'shortcuts.items.stopSession.description',
    keywords: 'shortcuts.items.stopSession.keywords',
    part: 'desktop',
    kind: 'info',
    get: (file) => file.shortcuts?.stopSession ?? DEFAULT_STOP_SESSION_SHORTCUT,
  },
  'shortcuts.newSession': customShortcut('newSession'),
  'shortcuts.newSessionNoProject': customShortcut('newSessionNoProject'),
  'shortcuts.searchSessions': customShortcut('searchSessions'),
  'shortcuts.openProject': customShortcut('openProject'),
  'shortcuts.settings': customShortcut('settings'),
  'shortcuts.toggleSidebar': customShortcut('toggleSidebar'),
  'shortcuts.toggleSidePanel': customShortcut('toggleSidePanel'),
  'shortcuts.toggleAlwaysOnTop': customShortcut('toggleAlwaysOnTop'),
  'shortcuts.showShortcuts': customShortcut('showShortcuts'),
  'shortcuts.previousSession': customShortcut('previousSession'),
  'shortcuts.nextSession': customShortcut('nextSession'),
  'shortcuts.jumpToMessage': customShortcut('jumpToMessage'),
  'shortcuts.toggleSwarm': customShortcut('toggleSwarm'),
  'shortcuts.focusComposer': customShortcut('focusComposer'),
  'shortcuts.sideChat': customShortcut('sideChat'),
  'shortcuts.newSideChat': customShortcut('newSideChat'),
  'shortcuts.toggleTerminal': customShortcut('toggleTerminal'),
  'shortcuts.gitCommit': customShortcut('gitCommit'),
  'shortcuts.gitCommitAndPush': customShortcut('gitCommitAndPush'),
  'shortcuts.gitNextChange': customShortcut('gitNextChange'),
  'shortcuts.gitPreviousChange': customShortcut('gitPreviousChange'),
} as const satisfies Record<string, CatalogEntry>

export type SettingId = keyof typeof ENTRIES

export const CATALOG: Readonly<Record<SettingId, CatalogEntry>> = ENTRIES

export function isSettingId(value: unknown): value is SettingId {
  return typeof value === 'string' && Object.hasOwn(ENTRIES, value)
}

/** Whether agents may change a row at all, as the mode allows or always asking. */
export function changeable(entry: CatalogEntry): boolean {
  return (
    (entry.access === 'change' || entry.access === 'ask' || entry.access === 'raise') &&
    (entry.patch !== undefined || entry.store === 'plugin' || entry.store === 'memory') &&
    (entry.kind === 'switch' ||
      entry.kind === 'choice' ||
      entry.kind === 'number' ||
      entry.kind === 'text')
  )
}

/** Whether changing a row from one value to another asks the user in every mode below Auto. */
export function asksAlways(entry: CatalogEntry, from: SettingScalar, to: SettingScalar): boolean {
  if (entry.access === 'ask') return true
  if (entry.access !== 'raise') return false
  // 对支持 null 表示无限制的限额项：收紧（null -> 数字）不强弹窗，放宽或解除上限（数字 -> null）始终询问。
  if (entry.nullable) {
    if (to === null) return from !== null
    if (from === null) return false
  }
  return typeof to === 'number' && (typeof from !== 'number' || to > from)
}

/** A row's search words, as one key or several. */
export function keywordKeys(entry: CatalogEntry): readonly TextKey[] {
  return entry.keywords === undefined
    ? []
    : typeof entry.keywords === 'string'
      ? [entry.keywords]
      : entry.keywords
}

/** The text for the host's system: Dock on macOS, taskbar elsewhere. */
export function platformKey(text: EntryText, platform: Platform): TextKey {
  if (typeof text === 'string') return text
  if (platform === 'darwin') return text.mac ?? text.other
  if (platform === 'win32') return text.windows ?? text.other
  if (platform === 'linux') return text.linux ?? text.other
  return text.other
}

/** An option label's words for the host's system, when they are not a catalog key. */
export function optionWords(label: OptionLabel, platform: Platform): string | null {
  if ('text' in label) return label.text
  if ('platform' in label) {
    const key = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'linux'
    return label.platform[key] ?? label.platform.other
  }
  return null
}

/** The choices a row takes now, static or from the host's agents. */
export function optionsOf(
  entry: CatalogEntry,
  ctx: CatalogContext,
  item: string | null,
): SettingOption[] {
  if (!entry.options) return []
  return typeof entry.options === 'function' ? entry.options(ctx, item) : [...entry.options]
}

/** The words of a row whose plugin wrote them; undefined for a row that has the catalog's. */
export function literalWords(
  entry: CatalogEntry,
  ctx: CatalogContext,
  item: string | null,
): { name: string; description?: string } | undefined {
  return entry.literal?.(ctx, item)
}

/** Where the page shows a row: its section's page, or the item's page with the row on it. */
export function rowTarget(
  entry: CatalogEntry,
  item: string | null,
): { item: string | null; row: string } {
  return entry.target ? entry.target(item) : { item, row: entry.row }
}

/** A row's id as the tools name it: `section.row`, with `:item` for an agent's or a harness's. */
export function toolId(id: SettingId, item: string | null): string {
  return item === null ? id : `${id}:${item}`
}

export function parseToolId(value: string): { id: SettingId; item: string | null } | null {
  const at = value.indexOf(':')
  const id = at < 0 ? value : value.slice(0, at)
  const item = at < 0 ? null : value.slice(at + 1)
  if (!isSettingId(id)) return null
  const entry = CATALOG[id]
  if ((entry.item === undefined) !== (item === null)) return null
  if (item !== null && item.length === 0) return null
  return { id, item }
}

/** Whether the host has the row: its part applies there, and it is on for its system and item. */
export function present(entry: CatalogEntry, ctx: CatalogContext, item: string | null): boolean {
  if (entry.part === 'desktop' && !ctx.desktop) return false
  if (!onSystem(entry, ctx.platform)) return false
  return entry.on?.(ctx, item) ?? true
}

/** Every row the host has, each agent's and each harness's once per item. */
export function presentRows(ctx: CatalogContext): { id: SettingId; item: string | null }[] {
  const rows: { id: SettingId; item: string | null }[] = []
  for (const id of Object.keys(ENTRIES) as SettingId[]) {
    const entry = CATALOG[id]
    const items =
      entry.item === 'agent'
        ? ctx.agents.map((agent) => agent.id as string)
        : entry.item === 'harness'
          ? ctx.harnesses.map((harness) => harness.id as string)
          : entry.item === 'plugin'
            ? ctx.plugins.flatMap((plugin) =>
                plugin.settings.map((setting) => `${plugin.id}:${setting.key}`),
              )
            : [null]
    for (const item of items) if (present(entry, ctx, item)) rows.push({ id, item })
  }
  return rows
}

/** Whether a start mode is Full access, which a row that sets one names on its card. */
export function namesFullAccess(value: SettingScalar): boolean {
  return typeof value === 'string' && (isFullAccessMode(value) || isUnrestrictedSandboxMode(value))
}

/**
 * A value the agent gave, as the row takes it, or why not: a choice must be one of its values, a
 * switch true or false, a number whole and within bounds, a text within its length and check.
 */
export function coerce(
  entry: CatalogEntry,
  ctx: CatalogContext,
  item: string | null,
  value: unknown,
): { value: SettingScalar } | { error: string } {
  const own = entry.own?.(ctx, item)
  if (own) return own.coerce(value)
  switch (entry.kind) {
    case 'switch': {
      if (value === true || value === 'on' || value === 'true') return { value: true }
      if (value === false || value === 'off' || value === 'false') return { value: false }
      return { error: 'takes true or false' }
    }
    case 'choice': {
      const options = optionsOf(entry, ctx, item)
      const found = options.find(
        (option) =>
          option.value === value ||
          (value !== null && typeof option.value === 'number' && Number(value) === option.value) ||
          (option.value === null && (value === 'null' || value === undefined)),
      )
      if (found) return { value: found.value }
      return {
        error: `takes one of ${options.map((option) => JSON.stringify(option.value)).join(', ')}`,
      }
    }
    case 'number': {
      if (
        entry.nullable &&
        (value === null || value === '' || value === 'null' || value === 'unlimited')
      ) {
        return { value: null }
      }
      const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
      if (
        typeof number !== 'number' ||
        !Number.isInteger(number) ||
        (entry.min !== undefined && number < entry.min) ||
        (entry.max !== undefined && number > entry.max)
      ) {
        return {
          error: entry.nullable
            ? `takes a whole number from ${entry.min} to ${entry.max}, or null for unlimited`
            : `takes a whole number from ${entry.min} to ${entry.max}`,
        }
      }
      return { value: number }
    }
    case 'text': {
      if (value === null) {
        return { value: entry.normalize ? entry.normalize('') : '' }
      }
      if (typeof value !== 'string') return { error: 'takes a text' }
      const raw = value.trim()
      const text = entry.normalize ? entry.normalize(raw) : raw
      if (entry.chars !== undefined && text.length > entry.chars) {
        return { error: `takes at most ${entry.chars} characters` }
      }
      if (entry.check && !entry.check(text)) return { error: 'does not take that text' }
      return { value: text }
    }
    default:
      return { error: 'cannot be changed by agents' }
  }
}

/** Two values read the same, as a change that would leave a row as it is. */
export function sameValue(a: SettingScalar, b: SettingScalar): boolean {
  return a === b || ((a === null || a === '') && (b === null || b === ''))
}

/** Merges patches in order, the later winning key by key, lists, fonts and proxy configs replaced whole. */
export function mergePatches(patches: readonly SettingsPatch[]): SettingsPatch {
  const merged: Record<string, unknown> = {}
  for (const patch of patches) {
    for (const [section, value] of Object.entries(patch)) {
      const held = merged[section]
      merged[section] =
        isRecord(held) && isRecord(value) && section !== 'proxy'
          ? deepMerge(held, value, section)
          : value
    }
  }
  return merged as SettingsPatch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepMerge(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  parentKey?: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...a }
  for (const [key, value] of Object.entries(b)) {
    const held = out[key]
    // Discriminated union proxy configs must replace whole so switching modes leaves no stale fields.
    // The fonts too, or a font set back to the theme's would stay.
    const replaceWhole =
      (parentKey === 'browser' && key === 'proxy') ||
      (parentKey === 'appearance' && key === 'fonts') ||
      parentKey === 'agentProxies'
    out[key] =
      !replaceWhole && isRecord(held) && isRecord(value) ? deepMerge(held, value, key) : value
  }
  return out
}
