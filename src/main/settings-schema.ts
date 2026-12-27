import {
  applyAtLimitPatch,
  checkAtLimit,
  readAtLimit,
  removeAgentFromAtLimit,
} from './settings-at-limit'
import { startingAgent } from '@shared/agent-availability'
import { join } from 'node:path'
import {
  isKettuBuiltinGroup,
  KETTU_BUILTIN_GROUPS,
  type KettuBuiltinGroup,
} from '@shared/kettu-builtin'
import type { McpConfigSource } from '@shared/mcp-discovery'
// Pure validation and merging of settings.json and of the renderer's patches.

import {
  isStartMode,
  START_MODE_CHARS,
  takesOptionalPermissionModes,
  takesStartMode,
} from '@shared/agents'
import {
  AGY_AUTO_COMPACT_DEFAULT_PERCENT,
  AGY_AUTO_COMPACT_SPEC,
  isAgyAutoCompactThreshold,
  takesKettuAutoCompact,
} from '@shared/auto-compact'
import {
  DEFAULT_CLI_AGENTS_SETTINGS,
  DEFAULT_CLI_SETTINGS,
  resolveCliAgentsSettings,
  resolveCliSettings,
  type CliAgentsSettings,
  type CliSettings,
} from '@shared/cli-agents'
import {
  DEFAULT_EXTERNAL_MCP_SETTINGS,
  EXTERNAL_MCP_PORT_MAX,
  EXTERNAL_MCP_PORT_MIN,
  isValidExternalMcpPort,
  resolveExternalMcpSettings,
  type ExternalMcpSettings,
} from '@shared/external-mcp'
import { IN_APP_TOAST_DURATIONS } from '@shared/attention-toast'
import { AUTOFIX_FAILURES_MAX, AUTOFIX_FAILURES_MIN } from '@shared/autofix'
import { BROWSER_ENGINE_MODES, BROWSER_IDLE_DETACH_MODES } from '@shared/browser'
import { checkModelLine, readModelLine } from '@shared/model-line'
import { PROJECT_SORT_MODES } from '@shared/project-sort'
import {
  isNotificationSoundPreset,
  isNotificationSoundScenario,
  normalizeNotificationSounds,
  NOTIFICATION_SOUND_PRESETS,
  NOTIFICATION_SOUND_TIMINGS,
} from '@shared/notification-sounds'
import {
  AGENT_NAME_CHARS,
  APP_ICONS,
  AUTO_EXPAND_DEPTHS,
  AUTO_EXPAND_TOOLS,
  applyListEdit,
  CODE_SIZE_MAX,
  CODE_SIZE_MIN,
  CONFIG_VARIABLES,
  CONVERSATION_WIDTHS,
  DEFAULT_SETTINGS,
  EFFORT_STYLES,
  ISLAND_DISPLAY_MODES,
  ISLAND_STYLES,
  INBOX_MIN_FREE_BYTES_MAX,
  INBOX_MIN_FREE_BYTES_MIN,
  AGENT_COLORS,
  isAgentColor,
  isTerminalFontSize,
  migrateCodeSize,
  nextAgentColor,
  DEFAULT_TRAY_ICON_COLOR,
  normalizeAppIcon,
  normalizeCodeSize,
  normalizeTextSize,
  normalizeUiSize,
  normalizeTrayIconColor,
  normalizeTrayIconStyle,
  normalizeZoom,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  TEXT_SIZE_MAX,
  TEXT_SIZE_MIN,
  UI_SIZE_MAX,
  UI_SIZE_MIN,
  TRAY_ICON_STYLES,
  isFontFamilyName,
  isLinkSite,
  isSessionTitleConstraints,
  isToolbarHiddenList,
  isToolbarItemList,
  isToolbarPartition,
  isUsageIndicator,
  normalizeToolbarSettings,
  TOOLBAR_HIDEABLE_ITEMS,
  TOOLBAR_ITEMS,
  type ToolbarItem,
  isValidInboxMinFreeBytes,
  readSidebarOrder,
  readSidebarPages,
  readSidebarStyle,
  readUsageIndicators,
  LIGHT_MODEL_CHARS,
  marketplaceCatalogEnabled,
  MAX_LINK_SITES,
  MAX_SESSION_TITLE_CONSTRAINTS_CHARS,
  NEW_SESSION_LISTS,
  NEW_SESSION_WORKSPACES,
  ONBOARDING_STEPS,
  RUNNING_SENDS,
  SIDEBAR_PAGES,
  SIDEBAR_ARRANGEMENTS,
  SIDEBAR_STYLES,
  THIS_COMPUTER_NAMES,
  THOUGHT_EXPAND_MODES,
  TOKEN_UNITS,
  TURN_USAGE_DISPLAYS,
  USAGE_INDICATORS,
  type AddedAgent,
  type AgentProxySettings,
  type BrowserProxySettings,
  type HostSettings,
  type ListEdit,
  type ProxySettings,
  type DirectSettings,
  type OwnRelayConfig,
  type OwnRelaySettings,
  MAX_ENABLED_OWN_RELAYS,
  MAX_OWN_RELAY_NAME_CHARS,
  MAX_SAVED_OWN_RELAYS,
  normalizeRelayOrder,
  orderedEnabledOwnRelays,
  RELAY_CHOICES,
  type RelayChoice,
  type RelayRoutingMode,
  REMOTE_PREVENT_SLEEP_MODES,
  type RemotePreventSleep,
  syncLegacyRelayFields,
  type SettingsFile,
  type SettingsPatch,
  type TerminalSettings,
  UPDATE_CHANNELS,
  USER_FONT_KEYS,
  ZOOM_PERCENT_MAX,
  ZOOM_PERCENT_MIN,
  DEFAULT_AGENT_UNSET,
} from '@shared/settings'
import { REPLY_CARD_MODES } from '@shared/reply-cards'
import { isSidebarOrder, isSidebarPageList } from '@shared/sidebar-pages'
import {
  checkAgentProxies,
  checkAgentProxy,
  checkBrowserProxy,
  checkProxy,
  normalizeAgentProxy,
  normalizeBrowserProxy,
  normalizeProxy,
} from './settings-proxy-schema'
import {
  isComputerApp,
  isStopShortcut,
  normalizeComputerAppId,
  sameComputerAppId,
  type ComputerApp,
} from '@shared/computer-use'
import { REMOTE_DESKTOP_QUALITIES } from '@shared/remote-desktop'
import { sanitizeHostWorkspaces, validateHostWorkspaces } from '@shared/host-workspaces'
import {
  CUSTOMIZABLE_SHORTCUT_MAP,
  isCustomizableShortcutId,
  sanitizeShortcutOverrides,
  sanitizeToggleWindowShortcut,
  validateCustomShortcut,
  validateGlobalShortcut,
  type CustomShortcutOverrides,
} from '@shared/shortcuts'
import { IDLE_SESSIONS_FIELDS } from './settings-schema-idle'
import { IDLE_ARCHIVE_DAYS, isIdleArchiveDays } from '@shared/idle-archive'
import { LANGUAGE_SETTINGS, resolveLocale, type Locale } from '@shared/locale'
import {
  catalogSkillId,
  MARKET_NAME,
  MAX_SKILL_DISPLAY_NAME,
  MCP_RUN_LIMITS,
  MCP_RUN_MODES,
  SKILL_COPY,
  type MarketServer,
  type MarketSkill,
  type McpRun,
  type McpRunMode,
  type McpSpec,
  type McpValue,
} from '@shared/marketplace'
import { MAX_TOOLS_OFF } from '@shared/mcp-insight'
import { PLUGIN_NAME, pluginItem } from '@shared/plugins'
import { withProjects } from '@shared/project-scope'
import { addressKey, isPort, MAX_OWN_ADDRESSES, parseDirectAddress } from '@shared/remote/address'
import { checkListen, readListen } from '@shared/remote/listen'
import type { DirectAddress } from '@shared/remote/protocol'
import { DEVICE_NAME_CHARS, isDeviceName } from '@shared/remote/device'
import { isRelayPin, ownRelayProblem } from '@shared/remote/own-relay'
import {
  BOT_GLOBAL_CONCURRENT_MAX,
  BOT_GLOBAL_CONCURRENT_MIN,
  DEFAULT_BOT_GLOBAL_SETTINGS,
} from '@shared/bots'
import { isOwnRelayId, isRelayRoutingMode, MAX_REGIONS, relayOrigin } from '@shared/remote/relay'
import { isPluginNoticeChoices, readPluginNoticeChoices } from '@shared/plugin-notice-choices'
import { isPluginSlotChoices, readPluginSlotChoices } from '@shared/plugin-slot-key'
import { isTrayWidgetList, readTrayWidgets } from '@shared/tray-widgets'
import {
  isRegionId,
  parseRelayPreference,
  serializeRelayPreference,
} from '@shared/remote/relay-regions'
import {
  isStartedLimitOrNull,
  STARTED_LIMIT_MAX,
  STARTED_LIMIT_MIN,
} from '@shared/started-sessions'
import { THEME_ID, THEME_MIX_PARTS } from '@shared/themes'
import {
  canRunWorkflowSteps,
  CUSTOM_MODEL_TIERS,
  DEFAULT_WORKFLOW_STEP_AGENT,
  WORKING_STEP_LIMITS,
} from '@shared/workflow'
import { isAbsolutePath } from '../agent-host/paths'
import {
  validateScratchRootOnDisk,
  validateScratchRootPath,
  type ScratchRootIssue,
} from '../agent-host/scratch'
import { parseProjectsFile } from '../agent-host/storage'
import { readJsonFile } from './json-file'
import { parseProjects } from './settings-projects-schema'
import { isRetiredHarness } from '@shared/agents'
import {
  AUTO_AGENT_HARNESSES,
  HARNESS_IDS,
  isAgentId,
  isDefaultAgent,
  isHarnessId,
  harnessOf,
  MULTI_AGENT_HARNESSES,
  type AgentId,
  type HarnessId,
} from '@shared/thread'
import { t } from './i18n'

export const SETTINGS_VERSION = 1

export class SettingsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsError'
  }
}

type Check = (value: unknown, path: string) => string | null

const oneOf =
  (...values: readonly unknown[]): Check =>
  (value, path) =>
    values.includes(value)
      ? null
      : `"${path}" must be one of ${values.map((v) => JSON.stringify(v)).join(', ')}`

const isBoolean: Check = (value, path) =>
  typeof value === 'boolean' ? null : `"${path}" must be a boolean`

const isStartedLimitValue: Check = (value, path) =>
  isStartedLimitOrNull(value)
    ? null
    : `"${path}" must be null or a whole number from ${STARTED_LIMIT_MIN} to ${STARTED_LIMIT_MAX}`

/** Detailed records may be turned on for a day at most; a time in the past means off. */
export const VERBOSE_FOR_MS = 24 * 60 * 60 * 1000
// Room for the renderer's clock to run ahead of main's.
const VERBOSE_SLACK_MS = 60 * 1000

const isVerboseUntil: Check = (value, path) =>
  value === null ||
  (typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Date.now() + VERBOSE_FOR_MS + VERBOSE_SLACK_MS)
    ? null
    : `"${path}" must be null or a time within a day`

const isAgentChoice: Check = (value, path) =>
  value === null || isAgentId(value) ? null : `"${path}" must be an agent id or null`

const isSessionTitleConstraintsValue: Check = (value, path) =>
  isSessionTitleConstraints(value)
    ? null
    : `"${path}" must be a single-line trimmed string of at most ${MAX_SESSION_TITLE_CONSTRAINTS_CHARS} characters without control characters`

/** One of the three choices, a pinned one with an agent id and a model id and nothing else. */
const isLightModel: Check = (value, path) => {
  const problem = `"${path}" must be {"mode":"small"}, {"mode":"session"} or a pinned agent and model`
  if (!isRecord(value)) return problem
  const keys = Object.keys(value)
  if (value.mode === 'small' || value.mode === 'session') return keys.length === 1 ? null : problem
  if (value.mode !== 'pinned' || keys.length !== 3 || !isAgentId(value.agentId)) return problem
  const { model } = value
  return typeof model === 'string' &&
    model.trim() !== '' &&
    model.length <= LIGHT_MODEL_CHARS &&
    !model.includes('\0')
    ? null
    : problem
}

/** Follow the lightweight task model, or a pinned agent and model and nothing else. */
const isThinkingTranslationModel: Check = (value, path) => {
  const problem = `"${path}" must be {"mode":"follow"} or a pinned agent and model`
  if (!isRecord(value)) return problem
  const keys = Object.keys(value)
  if (value.mode === 'follow') return keys.length === 1 ? null : problem
  if (value.mode !== 'pinned' || keys.length !== 3 || !isAgentId(value.agentId)) return problem
  const { model } = value
  return typeof model === 'string' &&
    model.trim() !== '' &&
    model.length <= LIGHT_MODEL_CHARS &&
    !model.includes('\0')
    ? null
    : problem
}

/** Auto, follow the originating session, or a pinned step-capable agent, model and optional effort. */
const isWorkflowDefaultStepAgent: Check = (value, path) => {
  const problem = `"${path}" must be {"mode":"auto"}, {"mode":"session"} or a pinned step-capable agent and model`
  if (!isRecord(value)) return problem
  const keys = Object.keys(value)
  if (value.mode === 'auto' || value.mode === 'session') return keys.length === 1 ? null : problem
  const allowedKeys = new Set(['mode', 'agentId', 'model', 'effort'])
  if (
    value.mode !== 'pinned' ||
    keys.length < 3 ||
    keys.length > 4 ||
    keys.some((k) => !allowedKeys.has(k)) ||
    !isAgentId(value.agentId) ||
    !canRunWorkflowSteps(value.agentId)
  ) {
    return problem
  }
  const { model, effort } = value
  if (
    typeof model !== 'string' ||
    model.trim() === '' ||
    model.length > LIGHT_MODEL_CHARS ||
    model.includes('\0')
  ) {
    return problem
  }
  if (
    effort !== undefined &&
    effort !== null &&
    (typeof effort !== 'string' ||
      effort.trim() === '' ||
      effort.length > 64 ||
      effort.includes('\0'))
  ) {
    return problem
  }
  return null
}

/** 校验各 Agent 持久化的自定义/中转模型 ID 列表。 */
const isWorkflowCustomModels: Check = (value, path) => {
  if (!isRecord(value)) return `"${path}" must be an object of custom model lists`
  for (const [agentId, list] of Object.entries(value)) {
    if (!isAgentId(agentId)) return `"${path}.${agentId}" is not a valid agent id`
    if (!Array.isArray(list) || list.length > 100) {
      return `"${path}.${agentId}" must be a list of at most 100 model ids`
    }
    for (const item of list) {
      if (
        typeof item !== 'string' ||
        item.trim() === '' ||
        item.length > LIGHT_MODEL_CHARS ||
        item.includes('\0')
      ) {
        return `"${path}.${agentId}" contains an invalid model id`
      }
    }
  }
  return null
}

/** 校验自定义模型的能力档位映射（fast / balanced / strong）。 */
const isWorkflowCustomModelTiers: Check = (value, path) => {
  if (!isRecord(value)) return `"${path}" must be an object of model tiers`
  for (const [key, tier] of Object.entries(value)) {
    if (key.trim() === '' || key.length > 260 || key.includes('\0')) {
      return `"${path}" contains an invalid model key`
    }
    if (typeof tier !== 'string' || !(CUSTOM_MODEL_TIERS as readonly string[]).includes(tier)) {
      return `"${path}.${key}" must be one of ${CUSTOM_MODEL_TIERS.join(', ')}`
    }
  }
  return null
}

const isHostName: Check = (value, path) =>
  value === null || isDeviceName(value)
    ? null
    : `"${path}" must be null or a trimmed name of 1 to ${DEVICE_NAME_CHARS} characters`

const isThemeId: Check = (value, path) =>
  typeof value === 'string' && THEME_ID.test(value) ? null : `"${path}" must be a theme id`

const THEME_MIX_FLAGS: ReadonlySet<string> = new Set(['appIcon', 'trayIcon'])

const isThemeMix: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  for (const [part, choice] of Object.entries(value)) {
    if (THEME_MIX_FLAGS.has(part)) {
      if (typeof choice !== 'boolean') return `"${path}.${part}" must be a boolean`
      continue
    }
    if (!(THEME_MIX_PARTS as readonly string[]).includes(part)) {
      return `"${path}" names an unknown mix part "${part}"`
    }
    if (choice === 'theme' || choice === 'builtin') continue
    const problem = isThemeId(choice, `${path}.${part}`)
    if (problem) return problem
  }
  return null
}

const isThemeComponents: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  // A part this version does not know stays, for the versions that do.
  for (const [part, choice] of Object.entries(value)) {
    const problem = isThemeId(choice, `${path}.${part}`)
    if (problem) return problem
  }
  return null
}

const isAppIconChoice: Check = (value, path) =>
  normalizeAppIcon(value) !== null
    ? null
    : `"${path}" must be one of ${APP_ICONS.map((v) => JSON.stringify(v)).join(', ')}`

const isTrayIconStyleChoice: Check = (value, path) =>
  value === null || normalizeTrayIconStyle(value) !== null
    ? null
    : `"${path}" must be null or one of ${TRAY_ICON_STYLES.map((v) => JSON.stringify(v)).join(', ')}`

const isTrayIconColorChoice: Check = (value, path) =>
  normalizeTrayIconColor(value) !== null
    ? null
    : `"${path}" must be a valid hex color (#RGB or #RRGGBB)`

const isUiSizeChoice: Check = (value, path) =>
  normalizeUiSize(value) !== null
    ? null
    : `"${path}" must be a whole number from ${UI_SIZE_MIN} to ${UI_SIZE_MAX}`

const isTextSizeChoice: Check = (value, path) =>
  normalizeTextSize(value) !== null
    ? null
    : `"${path}" must be a whole number from ${TEXT_SIZE_MIN} to ${TEXT_SIZE_MAX}`

const isCodeSizeChoice: Check = (value, path) =>
  normalizeCodeSize(value) !== null
    ? null
    : `"${path}" must be a whole number from ${CODE_SIZE_MIN} to ${CODE_SIZE_MAX}`

const isZoomChoice: Check = (value, path) =>
  normalizeZoom(value) !== null
    ? null
    : `"${path}" must be a zoom factor representing a whole percent from ${ZOOM_PERCENT_MIN}% to ${ZOOM_PERCENT_MAX}%`

const isTerminalFontSizeChoice: Check = (value, path) =>
  isTerminalFontSize(value)
    ? null
    : `"${path}" must be a whole number from ${TERMINAL_FONT_SIZE_MIN} to ${TERMINAL_FONT_SIZE_MAX}`

const isStopShortcutValue: Check = (value, path) =>
  isStopShortcut(value)
    ? null
    : `"${path}" must be empty or two or more modifiers and a key, such as Control+Alt+Command+.`

/** Validates an optional desktop global shortcut (empty = disabled). */
const isOptionalGlobalShortcut: Check = (value, path) => {
  if (value === '') return null
  const checked = validateGlobalShortcut(value)
  if (checked.ok) return null
  if (checked.reason === 'missing-modifier') {
    return `"${path}" must include at least one modifier key (Mod, Ctrl or Alt)`
  }
  if (checked.reason === 'reserved-system') {
    return `"${path}" uses a reserved system shortcut`
  }
  return `"${path}" must be empty or a valid shortcut such as Alt+Space`
}

/** 校验灵动岛显示屏幕配置（follow / cursor / fixed + 正整数 CGDirectDisplayID）。 */
const MAX_ISLAND_DISPLAY_NAME_CHARS = 120
const MAX_DISPLAY_ID = 0xffff_ffff
const isIslandDisplay: Check = (value, path) => {
  if (!isRecord(value)) return `"${path}" must be an object`
  const mode = value.mode
  if (typeof mode !== 'string' || !(ISLAND_DISPLAY_MODES as readonly string[]).includes(mode)) {
    return `"${path}.mode" must be one of ${ISLAND_DISPLAY_MODES.join(', ')}`
  }
  const allowedKeys = mode === 'fixed' ? new Set(['mode', 'displayId', 'name']) : new Set(['mode'])
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) return `"${path}" has unknown key "${key}"`
  }
  if (mode === 'fixed') {
    const id = value.displayId
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0 || id > MAX_DISPLAY_ID) {
      return `"${path}.displayId" must be a positive integer`
    }
    if (value.name !== undefined) {
      if (typeof value.name !== 'string' || value.name.length > MAX_ISLAND_DISPLAY_NAME_CHARS) {
        return `"${path}.name" must be a string up to ${MAX_ISLAND_DISPLAY_NAME_CHARS} characters`
      }
    }
  }
  return null
}

/** 校验用户自定义快捷键覆写表：仅接受已知动作 ID 及合法、非系统保留的快捷键字符串。 */
const isShortcutOverrides: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  for (const [id, shortcut] of Object.entries(value)) {
    if (!isCustomizableShortcutId(id)) {
      return `"${path}" names an unknown shortcut "${id}"`
    }
    const checked = validateCustomShortcut(shortcut)
    if (!checked.ok) {
      if (checked.reason === 'missing-modifier') {
        return `"${path}.${id}" must include Mod, Ctrl or Alt (or use F1-F12)`
      }
      if (checked.reason === 'reserved-system') {
        return `"${path}.${id}" uses a reserved system shortcut`
      }
      return `"${path}.${id}" must be a valid shortcut such as Mod+K`
    }
  }
  return null
}

/** 宽容读取磁盘上的快捷键覆写表：跳过未知或无效条目，保留其余合法覆写。 */
function readShortcutOverrides(raw: unknown, problems: string[]): CustomShortcutOverrides {
  if (!isRecord(raw)) {
    problems.push('"shortcuts.overrides" must be an object')
    return {}
  }
  const result: CustomShortcutOverrides = {}
  for (const [id, value] of Object.entries(raw)) {
    if (!isCustomizableShortcutId(id)) {
      problems.push(`"shortcuts.overrides" names an unknown shortcut "${id}"`)
      continue
    }
    const checked = validateCustomShortcut(value)
    if (!checked.ok) {
      problems.push(`"shortcuts.overrides.${id}" is not a valid customizable shortcut`)
      continue
    }
    if (checked.normalized === CUSTOMIZABLE_SHORTCUT_MAP[id].defaultKeys) continue
    result[id] = checked.normalized
  }
  return result
}

/** The sites the "Always open" choice remembers, each a host mapped to where it opens. */
/** Apps the user always allows, each once, with an identity the host would make. */
const MAX_ALLOWED_APPS = 500
const isComputerApps: Check = (value, path) => {
  if (!Array.isArray(value) || value.length > MAX_ALLOWED_APPS) {
    return `"${path}" must list at most ${MAX_ALLOWED_APPS} apps`
  }
  const ids = new Set<string>()
  for (const app of value) {
    if (!isComputerApp(app) || Object.keys(app).length !== 2) {
      return `"${path}" must list apps as { id, name }, each id once`
    }
    const key = normalizeComputerAppId(app.id)
    if (!key || ids.has(key)) {
      return `"${path}" must list apps as { id, name }, each id once`
    }
    ids.add(key)
  }
  return null
}

/** Reads stored Computer use app entries leniently: drops malformed rows and merges case-only duplicates. */
function readComputerApps(value: unknown): ComputerApp[] {
  if (!Array.isArray(value)) return []
  const out: ComputerApp[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (!isComputerApp(entry)) continue
    const id = normalizeComputerAppId(entry.id)
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: entry.name.trim() || id })
    if (out.length >= MAX_ALLOWED_APPS) break
  }
  return out
}

const isLinkSites: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_LINK_SITES) return `"${path}" may hold at most ${MAX_LINK_SITES} sites`
  for (const [site, destination] of entries) {
    if (!isLinkSite(site)) {
      return `"${path}" names a site that is not a host`
    }
    if (destination !== 'browser' && destination !== 'session') {
      return `"${path}.${site}" must be one of "browser", "session"`
    }
  }
  return null
}

const isUserFonts: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  for (const [role, family] of Object.entries(value)) {
    if (!(USER_FONT_KEYS as readonly string[]).includes(role)) {
      return `"${path}" names an unknown text "${role}"`
    }
    const problem = checkFontFamily(family, `${path}.${role}`)
    if (problem) return problem
  }
  return null
}

const SOUND_PRESET_LIST = NOTIFICATION_SOUND_PRESETS.map((preset) => JSON.stringify(preset)).join(
  ', ',
)

const isNotificationSoundMap: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object`
  }
  for (const [scenario, preset] of Object.entries(value)) {
    if (!isNotificationSoundScenario(scenario)) {
      return `"${path}" names an unknown scenario "${scenario}"`
    }
    if (!isNotificationSoundPreset(preset)) {
      return `"${path}.${scenario}" must be one of ${SOUND_PRESET_LIST}`
    }
  }
  return null
}

const PAGES_LIST = SIDEBAR_PAGES.map((page) => JSON.stringify(page)).join(', ')

/** Pages of the sidebar, each at most once. */
const isSidebarPages: Check = (value, path) =>
  isSidebarPageList(value)
    ? null
    : `"${path}" must list pages of ${PAGES_LIST} or of plugins, each at most once`

/** The sidebar's order: every page of Kettu's once, and plugins' anywhere between them. */
const isOrder: Check = (value, path) =>
  isSidebarOrder(value) ? null : `"${path}" must list each of ${PAGES_LIST} once`

/** By entry of a plugin, whether the user has it shown. */
const isPluginSlots: Check = (value, path) =>
  isPluginSlotChoices(value)
    ? null
    : `"${path}" must say true or false for entries of plugins, by name`

/** By kind of a plugin's notifications, how it shows. */
const isPluginKinds: Check = (value, path) =>
  isPluginNoticeChoices(value) ? null : `"${path}" must hold a sound and when for kinds, by name`

/** Menu bar panel widgets: valid { kind, size } items, each kind at most once. */
const isTrayWidgets: Check = (value, path) =>
  isTrayWidgetList(value)
    ? null
    : `"${path}" must list valid tray widgets as { kind, size }, each kind at most once`

const TOOLBAR_LIST = TOOLBAR_ITEMS.map((item) => JSON.stringify(item)).join(', ')
const TOOLBAR_HIDEABLE_LIST = TOOLBAR_HIDEABLE_ITEMS.map((item) => JSON.stringify(item)).join(', ')

const isToolbarItems: Check = (value, path) =>
  isToolbarItemList(value)
    ? null
    : `"${path}" must list items of ${TOOLBAR_LIST} or of plugins, each at most once`

const isToolbarHidden: Check = (value, path) =>
  isToolbarHiddenList(value)
    ? null
    : `"${path}" must list items of ${TOOLBAR_HIDEABLE_LIST} or of plugins, each at most once`

const TOOLBAR_APPEARANCE_KEYS = new Set(['toolbarLeft', 'toolbarRight', 'toolbarHidden'])

const USAGE_INDICATORS_LIST = USAGE_INDICATORS.map((item) => JSON.stringify(item)).join(', ')

/** Live composer usage indicators, each at most once. */
const isUsageIndicators: Check = (value, path) =>
  Array.isArray(value) && value.every(isUsageIndicator) && new Set(value).size === value.length
    ? null
    : `"${path}" must list indicators of ${USAGE_INDICATORS_LIST}, each at most once`

const MAX_DISABLED_LOG_AGENTS = 64
const MAX_CUSTOM_LOG_PATH_AGENTS = 64
const MAX_CUSTOM_LOG_PATHS_PER_AGENT = 32
const MAX_CUSTOM_LOG_PATH_CHARS = 1024

const isAgentIdString = (value: unknown): value is AgentId =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 128

const isDisabledLogAgents: Check = (value, path) => {
  if (!Array.isArray(value) || value.length > MAX_DISABLED_LOG_AGENTS) {
    return `"${path}" must be an array of at most ${MAX_DISABLED_LOG_AGENTS} agent ids`
  }
  const seen = new Set<string>()
  for (const item of value) {
    if (!isAgentIdString(item)) return `"${path}" entries must be non-empty agent ids`
    if (seen.has(item)) return `"${path}" must not repeat "${item}"`
    seen.add(item)
  }
  return null
}

function readDisabledLogAgents(value: unknown): AgentId[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: AgentId[] = []
  const seen = new Set<string>()
  for (const item of value) {
    if (!isAgentIdString(item)) continue
    const trimmed = item.trim() as AgentId
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
    if (out.length >= MAX_DISABLED_LOG_AGENTS) break
  }
  return out
}

const isCustomLogPaths: Check = (value, path) => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return `"${path}" must be an object mapping agent ids to path arrays`
  }
  const entries = Object.entries(value)
  if (entries.length > MAX_CUSTOM_LOG_PATH_AGENTS) {
    return `"${path}" may configure at most ${MAX_CUSTOM_LOG_PATH_AGENTS} agents`
  }
  for (const [agentId, paths] of entries) {
    if (!isAgentIdString(agentId)) return `"${path}" contains an invalid agent id "${agentId}"`
    if (!Array.isArray(paths) || paths.length > MAX_CUSTOM_LOG_PATHS_PER_AGENT) {
      return `"${path}.${agentId}" must be an array of at most ${MAX_CUSTOM_LOG_PATHS_PER_AGENT} paths`
    }
    for (const p of paths) {
      if (typeof p !== 'string' || p.trim().length === 0 || p.length > MAX_CUSTOM_LOG_PATH_CHARS) {
        return `"${path}.${agentId}" entries must be non-empty path strings`
      }
    }
  }
  return null
}

function readCustomLogPaths(value: unknown): Partial<Record<AgentId, string[]>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Partial<Record<AgentId, string[]>> = {}
  let agentCount = 0
  for (const [agentId, rawPaths] of Object.entries(value)) {
    if (!isAgentIdString(agentId) || !Array.isArray(rawPaths)) continue
    const cleaned: string[] = []
    const seen = new Set<string>()
    for (const item of rawPaths) {
      if (typeof item !== 'string') continue
      const trimmed = item.trim()
      if (!trimmed || trimmed.length > MAX_CUSTOM_LOG_PATH_CHARS || seen.has(trimmed)) continue
      seen.add(trimmed)
      cleaned.push(trimmed)
      if (cleaned.length >= MAX_CUSTOM_LOG_PATHS_PER_AGENT) break
    }
    if (cleaned.length > 0) {
      out[agentId as AgentId] = cleaned
      agentCount++
      if (agentCount >= MAX_CUSTOM_LOG_PATH_AGENTS) break
    }
  }
  return out
}

// Stored values read leniently, so a file a later version wrote keeps what this one knows.
const LENIENT_FIELDS: Partial<Record<FieldSection, Record<string, (value: unknown) => unknown>>> = {
  appearance: {
    modelLine: readModelLine,
    sidebarStyle: readSidebarStyle,
    sidebarOrder: readSidebarOrder,
    sidebarHidden: readSidebarPages,
    pluginSlots: readPluginSlotChoices,
    trayWidgets: readTrayWidgets,
  },
  notifications: { pluginKinds: readPluginNoticeChoices },
  usage: {
    indicators: readUsageIndicators,
    disabledLogAgents: readDisabledLogAgents,
    customLogPaths: readCustomLogPaths,
  },
  computerUse: {
    blockedApps: readComputerApps,
  },
}

const LENIENT_RECORD_KEYS = new Set(['modelLine', 'pluginSlots', 'pluginKinds', 'customLogPaths'])
const LENIENT_STRING_KEYS = new Set(['sidebarStyle'])
const APPEARANCE_NORMALIZERS: Record<string, (value: unknown) => unknown> = {
  codeSize: migrateCodeSize,
  textSize: normalizeTextSize,
  zoom: normalizeZoom,
  appIcon: normalizeAppIcon,
}

/** Normalizes one setting field with the same lenient readers `parseSettingsFile` uses. */
export function normalizeLenientSettingField(
  section: string,
  key: string,
  value: unknown,
): { handled: true; value: unknown } | { handled: false } {
  if (section === 'appearance' && Object.hasOwn(APPEARANCE_NORMALIZERS, key)) {
    const normalized = APPEARANCE_NORMALIZERS[key]!(value)
    return normalized === null ? { handled: false } : { handled: true, value: normalized }
  }
  const lenient = LENIENT_FIELDS[section as FieldSection]?.[key]
  if (!lenient) return { handled: false }
  const holds = LENIENT_RECORD_KEYS.has(key)
    ? isRecord(value)
    : LENIENT_STRING_KEYS.has(key)
      ? typeof value === 'string'
      : Array.isArray(value)
  return holds ? { handled: true, value: lenient(value) } : { handled: false }
}

/** Converts a scratch root validation issue code into a localized user-facing error message. */
export function scratchRootErrorMessage(issue: ScratchRootIssue): string {
  switch (issue) {
    case 'system-root':
      return t('settings.scratchRoot.systemRoot')
    case 'drive-root':
      return t('settings.scratchRoot.driveRoot')
    case 'home-root':
      return t('settings.scratchRoot.homeRoot')
    case 'traversal':
      return t('settings.scratchRoot.traversal')
    case 'relative':
      return t('settings.scratchRoot.relative')
    case 'control':
      return t('settings.scratchRoot.control')
    case 'not-directory':
      return t('settings.scratchRoot.notDirectory')
    case 'empty':
      return t('settings.scratchRoot.empty')
    case 'registered-project':
      return t('settings.scratchRoot.registeredProject')
    case 'project-ancestor':
      return t('settings.scratchRoot.projectAncestor')
  }
}

/** Validates the custom no-project session root path (null for default, or a safe absolute path). */
function isScratchRoot(value: unknown): string | null {
  if (value === null) return null
  const issue = validateScratchRootPath(value)
  return issue ? scratchRootErrorMessage(issue) : null
}

export interface ScratchRootDiskCheckOptions {
  /** Direct mode (`scratchSessionSubdirs === false`) rejects registered projects and their ancestors. */
  directMode?: boolean
  /** Explicit registered project folders; falls back to `state/projects.json` under `userDataPath`. */
  registeredProjectPaths?: readonly string[]
  /** Host data folder used to read `state/projects.json` when `registeredProjectPaths` is omitted. */
  userDataPath?: string | null
}

/** Reads all registered project folders (primary + additional) from `state/projects.json`. */
export async function readRegisteredProjectPaths(userDataPath: string): Promise<string[]> {
  const file = join(userDataPath, 'state', 'projects.json')
  const read = await readJsonFile(file)
  if (read.kind !== 'ok' || !isRecord(read.value)) return []
  const parsed = parseProjectsFile(read.value)
  if (typeof parsed === 'string') return []
  const out: string[] = []
  for (const project of parsed.projects) {
    out.push(project.path)
    if (project.folders) out.push(...project.folders)
  }
  return out
}

/** Verifies scratch root safety on disk (symlinks, folder type, and direct-mode project conflicts). */
export async function assertSafeScratchRootOnDisk(
  dir: string | null,
  options: ScratchRootDiskCheckOptions = {},
): Promise<void> {
  if (dir === null) return
  const registeredProjectPaths = options.directMode
    ? (options.registeredProjectPaths ??
      (options.userDataPath ? await readRegisteredProjectPaths(options.userDataPath) : undefined))
    : undefined
  const checked = await validateScratchRootOnDisk(dir, {
    ...(registeredProjectPaths && registeredProjectPaths.length > 0
      ? { registeredProjectPaths }
      : {}),
  })
  if (!checked.ok) throw new SettingsError(scratchRootErrorMessage(checked.issue))
}

/** Validates scratch root and direct-mode boundaries whenever a patch changes either setting. */
export async function assertSafeScratchSettingsOnDisk(
  next: SettingsFile,
  validated: SettingsPatch,
  options: Omit<ScratchRootDiskCheckOptions, 'directMode'> = {},
): Promise<void> {
  const rootChanged = typeof validated.general?.scratchRoot === 'string'
  const directToggledOn =
    validated.general?.scratchSessionSubdirs === false && next.general.scratchRoot !== null
  if (!rootChanged && !directToggledOn) return
  await assertSafeScratchRootOnDisk(next.general.scratchRoot, {
    ...options,
    directMode: !next.general.scratchSessionSubdirs,
  })
}

/** Null, or an absolute path on this computer that has no NUL. */
function isWorktreeRoot(value: unknown, path: string): string | null {
  if (value === null) return null
  return (
    checkStoredPath(value, path) ??
    (isAbsolutePath(value as string, process.platform)
      ? null
      : `"${path}" must be an absolute path`)
  )
}

/** Null（使用默认 `~/Downloads/Kettu Drop`），或不含控制字符与 `..` 路径遍历段的绝对路径。 */
function isInboxDir(value: unknown, path: string): string | null {
  if (value === null) return null
  const storedProblem = checkStoredPath(value, path)
  if (storedProblem) return storedProblem
  const text = value as string
  if (hasControl(text)) return `"${path}" must not contain control characters`
  if (!isAbsolutePath(text, process.platform)) return `"${path}" must be an absolute path`
  if (text.split(/[\\/]/).includes('..')) {
    return `"${path}" must not contain ".." path traversal segments`
  }
  return null
}

function isInboxMinFreeBytes(value: unknown, path: string): string | null {
  return isValidInboxMinFreeBytes(value)
    ? null
    : `"${path}" must be an integer between ${INBOX_MIN_FREE_BYTES_MIN} and ${INBOX_MIN_FREE_BYTES_MAX}`
}

function isAutoFixMaxFailures(value: unknown, path: string): string | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= AUTOFIX_FAILURES_MIN &&
    value <= AUTOFIX_FAILURES_MAX
    ? null
    : `"${path}" must be an integer between ${AUTOFIX_FAILURES_MIN} and ${AUTOFIX_FAILURES_MAX}`
}

function isIdleArchiveChoice(value: unknown, path: string): string | null {
  return value === null || isIdleArchiveDays(value)
    ? null
    : `"${path}" must be null or one of ${IDLE_ARCHIVE_DAYS.join(', ')}`
}

const SECTION_FIELDS = {
  general: {
    language: oneOf(...LANGUAGE_SETTINGS),
    defaultAgent: isAgentChoice,
    defaultAgentUnset: oneOf(...DEFAULT_AGENT_UNSET),
    lastUsedAgent: isAgentChoice,
    sendKey: oneOf('enter', 'mod-enter'),
    runningSend: oneOf(...RUNNING_SENDS),
    restoreLastSession: isBoolean,
    newSessionList: oneOf(...NEW_SESSION_LISTS),
    confirmQuitWhileRunning: isBoolean,
    openAtLogin: isBoolean,
    background: isBoolean,
    minimizeOnClose: isBoolean,
    trayIcon: isBoolean,
    sessionTitles: isBoolean,
    promptSuggestions: isBoolean,
    continueAfterLimit: isBoolean,
    autoResumeAfterUpdate: isBoolean,
    autoSwitchAccountOnLimit: isBoolean,
    autoArchiveFinishedSessions: isBoolean,
    autoArchiveFinishedBotWork: isBoolean,
    archiveInactiveDays: isIdleArchiveChoice,
    archiveInactiveConfirmedDays: isIdleArchiveChoice,
    agentPasswords: isBoolean,
    strictPermissions: isBoolean,
    documentProjectFiles: isBoolean,
    replyCards: oneOf(...REPLY_CARD_MODES),
    lightModel: isLightModel,
    localizeUpstreamTitles: isBoolean,
    sessionTitleConstraints: isSessionTitleConstraintsValue,
    thinkingTranslationModel: isThinkingTranslationModel,
    scratchRoot: isScratchRoot,
    scratchSessionSubdirs: isBoolean,
  },
  thread: {
    outlineSummaries: isBoolean,
    autoTranslateThoughts: isBoolean,
    promptCacheExpiryNotice: isBoolean,
    promptCacheDropNotice: isBoolean,
    guidedQuestions: isBoolean,
    autoHideFloatingBoard: isBoolean,
    restorePromptOnCancel: isBoolean,
    restoreAttachmentsOnCancel: isBoolean,
    autoExpandTools: oneOf(...AUTO_EXPAND_TOOLS),
    autoExpandDepth: oneOf(...AUTO_EXPAND_DEPTHS),
    thoughtExpand: oneOf(...THOUGHT_EXPAND_MODES),
    autoCollapseAfterTurn: isBoolean,
    confirmLinks: isBoolean,
    openLinksIn: oneOf('browser', 'session', 'ask'),
    alwaysOpenIn: isLinkSites,
    webLinkPreviews: isBoolean,
  },
  browser: {
    defaultEngine: oneOf(...BROWSER_ENGINE_MODES),
    isolateTabs: isBoolean,
    autoCloseTabs: isBoolean,
    autoTakeOverOnInteract: isBoolean,
    idleDetach: oneOf(...BROWSER_IDLE_DETACH_MODES),
    proxy: (value, path) => checkBrowserProxy(value, path),
  },
  appearance: {
    theme: oneOf('system', 'light', 'dark'),
    colorTheme: isThemeId,
    themeMix: isThemeMix,
    themeComponents: isThemeComponents,
    trustInKettuLook: isBoolean,
    appIcon: isAppIconChoice,
    macSyncAppBundleIcon: isBoolean,
    trayIconStyle: isTrayIconStyleChoice,
    trayIconColor: isTrayIconColorChoice,
    effortStyle: oneOf(...EFFORT_STYLES),
    effortGlow: isBoolean,
    effortTranslated: isBoolean,
    modelLine: checkModelLine,
    uiSize: isUiSizeChoice,
    textSize: isTextSizeChoice,
    codeSize: isCodeSizeChoice,
    codeLigatures: isBoolean,
    conversationWidth: oneOf(...CONVERSATION_WIDTHS),
    codeBlockWrap: isBoolean,
    codeBlockExpand: isBoolean,
    reduceMotion: oneOf('system', 'always'),
    backgroundMotion: isBoolean,
    powerSaving: isBoolean,
    zoom: isZoomChoice,
    alwaysOnTop: isBoolean,
    sidebarStyle: oneOf(...SIDEBAR_STYLES),
    sidebarHover: isBoolean,
    sidebarAutoFollow: isBoolean,
    sidebarActivityTime: isBoolean,
    closeSidePanelWithLastTab: isBoolean,
    sidebarArrangement: oneOf(...SIDEBAR_ARRANGEMENTS),
    projectSort: oneOf(...PROJECT_SORT_MODES),
    thisComputerName: oneOf(...THIS_COMPUTER_NAMES),
    sidebarOrder: isOrder,
    sidebarHidden: isSidebarPages,
    pluginSlots: isPluginSlots,
    toolbarLeft: isToolbarItems,
    toolbarRight: isToolbarItems,
    toolbarHidden: isToolbarHidden,
    trayWidgets: isTrayWidgets,
    fonts: isUserFonts,
  },
  notifications: {
    permission: isBoolean,
    turnEnded: isBoolean,
    error: isBoolean,
    routines: isBoolean,
    subSessions: isBoolean,
    botWork: isBoolean,
    updates: isBoolean,
    planLimits: isBoolean,
    plugins: isBoolean,
    pluginKinds: isPluginKinds,
    sound: isBoolean,
    soundTiming: oneOf(...NOTIFICATION_SOUND_TIMINGS),
    sounds: isNotificationSoundMap,
    toastDuration: oneOf(...IN_APP_TOAST_DURATIONS),
    badge: isBoolean,
    island: isBoolean,
    islandStyle: oneOf(...ISLAND_STYLES),
    islandDisplay: isIslandDisplay,
  },
  git: {
    backgroundFetch: isBoolean,
    worktreeRoot: isWorktreeRoot,
    newSessionWorkspace: oneOf(...NEW_SESSION_WORKSPACES),
    autoFixMaxFailures: isAutoFixMaxFailures,
  },
  updates: {
    automatic: oneOf('download', 'restart', 'notify', 'off'),
    source: oneOf('auto', 'github'),
    channel: oneOf(...UPDATE_CHANNELS),
    autoUpdateSafeExtensions: isBoolean,
    checkAgents: isBoolean,
  },
  privacy: { hideAccount: isBoolean },
  diagnostics: { verboseUntil: isVerboseUntil },
  usage: {
    fromComputer: isBoolean,
    disabledLogAgents: isDisabledLogAgents,
    customLogPaths: isCustomLogPaths,
    sidebar: oneOf('today', 'cost', 'limit', 'off'),
    limits: oneOf('used', 'left'),
    tokenUnit: oneOf(...TOKEN_UNITS),
    turnDisplay: oneOf(...TURN_USAGE_DISPLAYS),
    indicators: isUsageIndicators,
  },
  idleSessions: IDLE_SESSIONS_FIELDS,
  workflow: {
    enabled: isBoolean,
    maxWorkingSteps: oneOf(...WORKING_STEP_LIMITS),
    defaultStepAgent: isWorkflowDefaultStepAgent,
    customModels: isWorkflowCustomModels,
    customModelTiers: isWorkflowCustomModelTiers,
  },
  startedSessions: {
    working: isStartedLimitValue,
    reports: isStartedLimitValue,
    unarchived: isStartedLimitValue,
  },
  bots: {
    maxConcurrent: (value: unknown, path: string): string | null =>
      value === null ||
      (typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= BOT_GLOBAL_CONCURRENT_MIN &&
        value <= BOT_GLOBAL_CONCURRENT_MAX)
        ? null
        : `${path} must be null or an integer between ${BOT_GLOBAL_CONCURRENT_MIN} and ${BOT_GLOBAL_CONCURRENT_MAX}`,
    allowAgentHandoff: isBoolean,
    excludeArchivedWorkFromSearch: isBoolean,
    // Does nothing. 0.1.96 and earlier still delete by it, and `bots` syncs with them whole, so it
    // is taken and passed on unchanged.
    archivedWorkRetentionDays: (value: unknown, path: string): string | null =>
      value === null ||
      (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 365)
        ? null
        : `${path} must be null or an integer between 1 and 365`,
  },
  computerUse: {
    enabled: isBoolean,
    allowRemoteAgentAutomation: isBoolean,
    allowedApps: isComputerApps,
    blockedApps: isComputerApps,
    pauseOnUse: isBoolean,
    stopShortcut: isStopShortcutValue,
  },
  remoteDesktop: {
    enabled: isBoolean,
    defaultQuality: oneOf(...REMOTE_DESKTOP_QUALITIES),
    autoLockOnDisconnect: isBoolean,
    smartModifierMap: isBoolean,
    shareClipboard: isBoolean,
  },
  shortcuts: {
    overrides: isShortcutOverrides,
    toggleWindow: isOptionalGlobalShortcut,
    captureArea: isOptionalGlobalShortcut,
    captureAreaGlobal: isBoolean,
  },
  cloud: { enabled: isBoolean, marketplaceCatalog: isBoolean },
  onboarding: { done: isBoolean, step: oneOf(...ONBOARDING_STEPS) },
} as const satisfies Record<string, Record<string, Check>>

type FieldSection = keyof typeof SECTION_FIELDS

const FIELD_SECTIONS = Object.keys(SECTION_FIELDS) as FieldSection[]

/** Every field a patch may set in a section, including those without a default. */
export function settingFields(section: string): string[] {
  return Object.keys((SECTION_FIELDS as Record<string, object>)[section] ?? {})
}

const MAX_PATH_LENGTH = 4096
const MAX_URL_LENGTH = 2048
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const AGENT_KEYS: readonly string[] = [
  'binaryPath',
  'configDir',
  'hidden',
  'enabled',
  'uninstalled',
  'autoUpdate',
  'permissionModes',
  'autoCompactThreshold',
]

/** A list of agents, as the MCP switches and the turned-off agents are: each an id, once. */
function checkAgentIds(value: unknown, path: string): string | null {
  if (!Array.isArray(value)) return `"${path}" must be an array`
  const seen = new Set<unknown>()
  for (const id of value) {
    if (!isAgentId(id)) return `"${path}" names an unknown agent`
    if (seen.has(id)) return `"${path}" names an agent twice`
    seen.add(id)
  }
  return null
}

function checkFontFamily(value: unknown, path: string): string | null {
  return typeof value === 'string' && isFontFamilyName(value)
    ? null
    : `"${path}" must be one font name without quotes, separators or brackets`
}

function checkStoredPath(value: unknown, path: string): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PATH_LENGTH) {
    return `"${path}" must be a non-empty path`
  }
  return value.includes('\0') ? `"${path}" must not contain NUL characters` : null
}

function checkExternalMcp(value: unknown, path: string): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  const extra = Object.keys(value).find(
    (key) => key !== 'enabled' && key !== 'httpEnabled' && key !== 'port',
  )
  if (extra) return `Unknown setting "${path}.${extra}"`
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    return `"${path}.enabled" must be a boolean`
  }
  if (value.httpEnabled !== undefined && typeof value.httpEnabled !== 'boolean') {
    return `"${path}.httpEnabled" must be a boolean`
  }
  if (value.port !== undefined && !isValidExternalMcpPort(value.port)) {
    return `"${path}.port" must be 0 (auto) or an integer from ${EXTERNAL_MCP_PORT_MIN} to ${EXTERNAL_MCP_PORT_MAX}`
  }
  return null
}

function parseDisabledGroups(raw: unknown, path: string): KettuBuiltinGroup[] | string {
  if (!Array.isArray(raw)) return `"${path}" must be an array`
  if (raw.length > KETTU_BUILTIN_GROUPS.length) {
    return `"${path}" must hold at most ${KETTU_BUILTIN_GROUPS.length} groups`
  }
  const seen = new Set<KettuBuiltinGroup>()
  const out: KettuBuiltinGroup[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    if (!isKettuBuiltinGroup(item)) {
      return `"${path}[${i}]" must be a known Kettu built-in group`
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

function checkCliAgents(value: unknown, path: string): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  const extra = Object.keys(value).find((key) => key !== 'enabled')
  if (extra) return `Unknown setting "${path}.${extra}"`
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') {
    return `"${path}.enabled" must be a boolean`
  }
  return null
}

function checkCli(value: unknown, path: string): NonNullable<SettingsPatch['cli']> | string {
  if (!isRecord(value)) return `"${path}" must be an object`
  const extra = Object.keys(value).find((key) => key !== 'agents')
  if (extra) return `Unknown setting "${path}.${extra}"`
  if (value.agents === undefined) return `"${path}" must include at least one setting`
  const agentsProblem = checkCliAgents(value.agents, `${path}.agents`)
  if (agentsProblem) return agentsProblem
  const agents = value.agents as Partial<CliAgentsSettings>
  if (agents.enabled === undefined) {
    return `"${path}.agents" must include at least one setting`
  }
  return { agents: { enabled: agents.enabled } }
}

function checkMcp(value: unknown, path: string): NonNullable<SettingsPatch['mcp']> | string {
  if (!isRecord(value)) return `"${path}" must be an object`
  const extra = Object.keys(value).find((key) => key !== 'kettu')
  if (extra) return `Unknown setting "${path}.${extra}"`
  if (value.kettu === undefined) return {}
  const kettu = value.kettu
  if (!isRecord(kettu)) return `"${path}.kettu" must be an object`
  const allowed = new Set(['off', 'external', 'disabledGroups', 'disabledTools'])
  const unknown = Object.keys(kettu).find((key) => !allowed.has(key))
  if (unknown) return `Unknown setting "${path}.kettu.${unknown}"`
  const checkedKettu: NonNullable<NonNullable<SettingsPatch['mcp']>['kettu']> = {}
  if (kettu.off !== undefined) {
    const offProblem = checkAgentIds(kettu.off, `${path}.kettu.off`)
    if (offProblem) return offProblem
    checkedKettu.off = [...(kettu.off as AgentId[])]
  }
  if (kettu.external !== undefined) {
    const extProblem = checkExternalMcp(kettu.external, `${path}.kettu.external`)
    if (extProblem) return extProblem
    checkedKettu.external = { ...(kettu.external as Partial<ExternalMcpSettings>) }
  }
  if (kettu.disabledGroups !== undefined) {
    const groups = parseDisabledGroups(kettu.disabledGroups, `${path}.kettu.disabledGroups`)
    if (typeof groups === 'string') return groups
    checkedKettu.disabledGroups = groups
  }
  if (kettu.disabledTools !== undefined) {
    const tools = parseToolsOff(kettu.disabledTools, `${path}.kettu.disabledTools`)
    if (typeof tools === 'string') return tools
    checkedKettu.disabledTools = tools
  }
  if (
    checkedKettu.off === undefined &&
    checkedKettu.external === undefined &&
    checkedKettu.disabledGroups === undefined &&
    checkedKettu.disabledTools === undefined
  ) {
    return `"${path}.kettu" must include at least one setting`
  }
  return { kettu: checkedKettu }
}

export const MAX_MARKET_SERVERS = 200
const MAX_MARKET_ID = 200
const MAX_MARKET_TITLE = 200
const MAX_MARKET_VERSION = 100
// The protocol caps a tool's name at 128 characters.
const MAX_TOOL_NAME = 128
const MAX_SPEC_TEXT = 4096
const MAX_SPEC_ARGS = 200
const MAX_SPEC_VALUES = 64
const MAX_VALUE_NAME = 128
const MAX_INPUT_DESCRIPTION = 1000
// The registry's own pattern for a server's name.
const REGISTRY_NAME = /^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/
const MANUAL_ID = /^manual:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
// A listing of the Kettu Marketplace, as a kept server's or skill's id.
const KETTU_ID = /^kettu:[a-z2-7]{10}$/
// Where a skill from it came from: `@<publisher>/<slug>`.
const KETTU_ORIGIN = /^@[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?\/[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/
// A token as RFC 9110 defines a field name.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Whether `text` holds a control character; with `lines`, tabs and line breaks are allowed. */
function hasControl(text: string, lines = false): boolean {
  return [...text].some((char) => {
    const code = char.charCodeAt(0)
    if (lines && (char === '\t' || char === '\n' || char === '\r')) return false
    return code < 0x20 || code === 0x7f
  })
}

function isText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !hasControl(value)
}

/** The first key of `value` outside `allowed`, as a problem; a file's unknown keys are ignored. */
function extraKey(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  strict: boolean,
): string | null {
  const extra = strict ? Object.keys(value).find((key) => !allowed.includes(key)) : undefined
  return extra === undefined ? null : `Unknown setting "${path}.${extra}"`
}

// What an input from an MCP bundle's manifest adds: its label, kind, default and bounds.
const BUNDLE_INPUT_KEYS = ['title', 'kind', 'default', 'min', 'max'] as const
const INPUT_KINDS = ['string', 'number', 'boolean', 'directory', 'file'] as const

function parseBundleInput(
  raw: Record<string, unknown>,
  path: string,
): Partial<Extract<McpValue, { input: true }>> | string {
  const out: Partial<Extract<McpValue, { input: true }>> = {}
  const { title, kind, min, max } = raw
  if (title !== undefined) {
    if (!isText(title, 200)) return `"${path}.title" must be a string of at most 200 characters`
    out.title = title
  }
  if (kind !== undefined) {
    const problem = oneOf(...INPUT_KINDS)(kind, `${path}.kind`)
    if (problem) return problem
    out.kind = kind as (typeof INPUT_KINDS)[number]
  }
  if (raw.default !== undefined) {
    const value = raw.default
    if (typeof value !== 'string' || value.length > MAX_SPEC_TEXT || value.includes('\0')) {
      return `"${path}.default" must be a string of at most ${MAX_SPEC_TEXT} characters`
    }
    out.default = value
  }
  for (const [key, value] of [
    ['min', min],
    ['max', max],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return `"${path}.${key}" must be a number`
    }
    out[key] = value
  }
  return out
}

/** A header or environment variable of a server's spec, or why it is not one. */
function parseMcpValue(
  raw: unknown,
  path: string,
  kind: 'header' | 'env',
  strict: boolean,
): McpValue | string {
  if (!isRecord(raw)) return `"${path}" must be an object`
  const { name } = raw
  const pattern = kind === 'header' ? HEADER_NAME : ENV_NAME
  if (typeof name !== 'string' || name.length > MAX_VALUE_NAME || !pattern.test(name)) {
    return `"${path}.name" must be ${kind === 'header' ? 'a header' : 'an environment variable'} name`
  }
  if ('input' in raw) {
    const extra = extraKey(
      raw,
      ['name', 'input', 'secret', 'required', 'description', 'prefix', ...BUNDLE_INPUT_KEYS],
      path,
      strict,
    )
    if (extra) return extra
    const { input, secret, required, description, prefix } = raw
    if (input !== true) return `"${path}.input" must be true`
    const problem = isBoolean(secret, `${path}.secret`) ?? isBoolean(required, `${path}.required`)
    if (problem) return problem
    const value: Extract<McpValue, { input: true }> = {
      name,
      input,
      secret: secret as boolean,
      required: required as boolean,
    }
    if (description !== undefined) {
      if (
        typeof description !== 'string' ||
        description.length > MAX_INPUT_DESCRIPTION ||
        description.includes('\0')
      ) {
        return `"${path}.description" must be a string of at most ${MAX_INPUT_DESCRIPTION} characters`
      }
      value.description = description
    }
    if (prefix !== undefined) {
      // Sent before the stored value, so it may not break a header line either.
      if (typeof prefix !== 'string' || prefix.length > 64 || /[\0\r\n]/.test(prefix)) {
        return `"${path}.prefix" must be a string of at most 64 characters on one line`
      }
      value.prefix = prefix
    }
    const bundled = parseBundleInput(raw, path)
    if (typeof bundled === 'string') return bundled
    return { ...value, ...bundled }
  }
  const extra = extraKey(raw, ['name', 'value'], path, strict)
  if (extra) return extra
  const { value } = raw
  // A header's value cannot hold a line break, which would start another header.
  const broken = typeof value === 'string' && kind === 'header' && /[\r\n]/.test(value)
  if (typeof value !== 'string' || value.length > MAX_SPEC_TEXT || value.includes('\0') || broken) {
    return `"${path}.value" must be a string of at most ${MAX_SPEC_TEXT} characters on one line`
  }
  return { name, value }
}

function parseMcpValues(
  raw: unknown,
  path: string,
  kind: 'header' | 'env',
  strict: boolean,
): McpValue[] | string {
  if (!Array.isArray(raw) || raw.length > MAX_SPEC_VALUES) {
    return `"${path}" must list at most ${MAX_SPEC_VALUES} values`
  }
  const values: McpValue[] = []
  const names = new Set<string>()
  for (const [index, entry] of raw.entries()) {
    const value = parseMcpValue(entry, `${path}[${index}]`, kind, strict)
    if (typeof value === 'string') return value
    // Header names are compared without case, as HTTP does.
    const key = kind === 'header' ? value.name.toLowerCase() : value.name
    if (names.has(key)) return `"${path}" names "${value.name}" twice`
    names.add(key)
    values.push(value)
  }
  return values
}

function parseMcpSpec(raw: unknown, path: string, strict: boolean): McpSpec | string {
  if (!isRecord(raw)) return `"${path}" must be an object`
  if (raw.type === 'http') {
    const extra = extraKey(raw, ['type', 'transport', 'url', 'headers', 'oauth'], path, strict)
    if (extra) return extra
    const { transport, url } = raw
    const problem = oneOf('streamable-http', 'sse')(transport, `${path}.transport`)
    if (problem) return problem
    const parsed = typeof url === 'string' && url.length <= MAX_URL_LENGTH ? URL.parse(url) : null
    if (
      !parsed ||
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      !parsed.hostname ||
      /\s/.test(url as string)
    ) {
      return `"${path}.url" must be an http or https URL of at most ${MAX_URL_LENGTH} characters`
    }
    const headers = parseMcpValues(raw.headers, `${path}.headers`, 'header', strict)
    if (typeof headers === 'string') return headers
    const spec: Extract<McpSpec, { type: 'http' }> = {
      type: 'http',
      transport: transport as 'streamable-http' | 'sse',
      url: url as string,
      headers,
    }
    if (raw.oauth === undefined) return spec
    const { oauth } = raw
    if (!isRecord(oauth)) return `"${path}.oauth" must be an object`
    const oauthExtra = extraKey(oauth, ['flow'], `${path}.oauth`, strict)
    if (oauthExtra) return oauthExtra
    const flowProblem = oneOf('browser', 'device')(oauth.flow, `${path}.oauth.flow`)
    if (flowProblem) return flowProblem
    return { ...spec, oauth: { flow: oauth.flow as 'browser' | 'device' } }
  }
  if (raw.type === 'stdio') {
    const extra = extraKey(raw, ['type', 'command', 'args', 'env', 'runtime'], path, strict)
    if (extra) return extra
    const { command, args } = raw
    if (
      typeof command !== 'string' ||
      command.trim().length === 0 ||
      command.length > MAX_SPEC_TEXT ||
      /[\0\r\n]/.test(command)
    ) {
      return `"${path}.command" must be a command of 1 to ${MAX_SPEC_TEXT} characters on one line`
    }
    if (
      !Array.isArray(args) ||
      args.length > MAX_SPEC_ARGS ||
      !args.every(
        (arg) => typeof arg === 'string' && arg.length <= MAX_SPEC_TEXT && !arg.includes('\0'),
      )
    ) {
      return `"${path}.args" must list at most ${MAX_SPEC_ARGS} strings of at most ${MAX_SPEC_TEXT} characters`
    }
    const env = parseMcpValues(raw.env, `${path}.env`, 'env', strict)
    if (typeof env === 'string') return env
    if (raw.runtime !== undefined && raw.runtime !== 'node') {
      return `"${path}.runtime" must be "node"`
    }
    return {
      type: 'stdio',
      command,
      args: [...(args as string[])],
      env,
      ...(raw.runtime === 'node' ? { runtime: 'node' as const } : {}),
    }
  }
  return `"${path}.type" must be one of "http", "stdio"`
}

function parseMcpOrigin(value: unknown, path: string, strict: boolean): McpConfigSource | string {
  if (!isRecord(value) || !isText(value.path, 4096)) return `"${path}" must name a source file`
  const extra = extraKey(value, ['path', 'agentId', 'app', 'project', 'entryName'], path, strict)
  if (extra) return extra
  if (value.agentId !== undefined && !isAgentId(value.agentId))
    return `"${path}.agentId" is invalid`
  if (value.app !== undefined && !isText(value.app, 100)) return `"${path}.app" is invalid`
  if (value.project !== undefined && !isText(value.project, 4096))
    return `"${path}.project" is invalid`
  if (value.entryName !== undefined && !isText(value.entryName, 256))
    return `"${path}.entryName" is invalid`
  return {
    path: value.path as string,
    ...(value.agentId === undefined ? {} : { agentId: value.agentId as AgentId }),
    ...(value.app === undefined ? {} : { app: value.app as string }),
    ...(value.project === undefined ? {} : { project: value.project as string }),
    ...(value.entryName === undefined ? {} : { entryName: value.entryName as string }),
  }
}

/** A server of the Marketplace as a patch or the file gives it, or why it is not one. */
function parseMarketServer(raw: unknown, path: string, strict: boolean): MarketServer | string {
  if (!isRecord(raw)) return `"${path}" must be an object`
  const allowed = [
    'id',
    'name',
    'title',
    'source',
    'version',
    'spec',
    'agents',
    'on',
    'importedFrom',
    'importedWith',
    'run',
    'toolsOff',
    'projects',
    'terminal',
  ]
  const extra = extraKey(raw, allowed, path, strict)
  if (extra) return extra
  const { id, name, title, source, version, agents, on } = raw
  const sourceProblem = oneOf('registry', 'manual', 'kettu', 'plugin')(source, `${path}.source`)
  if (sourceProblem) return sourceProblem
  if (typeof id !== 'string' || id.length > MAX_MARKET_ID) {
    return `"${path}.id" must be at most ${MAX_MARKET_ID} characters`
  }
  if (source === 'plugin') {
    if (pluginItem(id) === null) {
      return `"${path}.id" must be plugin:, a plugin's id and a server's name`
    }
  } else {
    const idPattern =
      source === 'manual' ? MANUAL_ID : source === 'kettu' ? KETTU_ID : REGISTRY_NAME
    if (!idPattern.test(id)) {
      return source === 'manual'
        ? `"${path}.id" must be manual: and a UUID`
        : source === 'kettu'
          ? `"${path}.id" must be kettu: and a listing id`
          : `"${path}.id" must be a registry name of at most ${MAX_MARKET_ID} characters`
    }
  }
  if (typeof name !== 'string' || !MARKET_NAME.test(name) || name === 'kettu') {
    return `"${path}.name" must be lowercase letters, digits, - and _, and not "kettu"`
  }
  if (!isText(title, MAX_MARKET_TITLE)) {
    return `"${path}.title" must be 1 to ${MAX_MARKET_TITLE} characters`
  }
  if (version !== null && !isText(version, MAX_MARKET_VERSION)) {
    return `"${path}.version" must be null or 1 to ${MAX_MARKET_VERSION} characters`
  }
  const spec = parseMcpSpec(raw.spec, `${path}.spec`, strict)
  if (typeof spec === 'string') return spec
  const served = parseServedAgents(agents, `${path}.agents`, strict)
  if (typeof served === 'string') return served
  const onProblem = isBoolean(on, `${path}.on`)
  if (onProblem) return onProblem
  const run = raw.run === undefined ? undefined : parseMcpRun(raw.run, `${path}.run`, strict)
  if (typeof run === 'string') return run
  let importedFrom: McpConfigSource[] | undefined
  if (raw.importedFrom !== undefined) {
    if (!Array.isArray(raw.importedFrom) || raw.importedFrom.length > 1000) {
      return `"${path}.importedFrom" must be a list of configuration files`
    }
    importedFrom = []
    for (const [index, item] of raw.importedFrom.entries()) {
      const origin = parseMcpOrigin(item, `${path}.importedFrom[${index}]`, strict)
      if (typeof origin === 'string') return origin
      importedFrom.push(origin)
    }
  }
  const importedWith =
    raw.importedWith === undefined
      ? undefined
      : parseMcpOrigin(raw.importedWith, `${path}.importedWith`, strict)
  if (typeof importedWith === 'string') return importedWith
  const toolsOff =
    raw.toolsOff === undefined ? undefined : parseToolsOff(raw.toolsOff, `${path}.toolsOff`)
  if (typeof toolsOff === 'string') return toolsOff
  const projects =
    raw.projects === undefined ? undefined : parseProjects(raw.projects, `${path}.projects`, strict)
  if (typeof projects === 'string') return projects
  const terminalProblem =
    raw.terminal === undefined ? null : isBoolean(raw.terminal, `${path}.terminal`)
  if (terminalProblem) return terminalProblem
  return {
    id,
    name,
    title,
    source: source as MarketServer['source'],
    ...(importedFrom === undefined ? {} : { importedFrom }),
    ...(importedWith === undefined ? {} : { importedWith }),
    version: version as string | null,
    spec,
    agents: served.agents,
    on: on as boolean,
    ...(run && Object.keys(run).length > 0 ? { run } : {}),
    ...(toolsOff && toolsOff.length > 0 ? { toolsOff } : {}),
    ...(projects ? { projects } : {}),
    ...(raw.terminal === undefined ? {} : { terminal: raw.terminal as boolean }),
  }
}

/** The names of a server's tools turned off, each once. */
function parseToolsOff(raw: unknown, path: string): string[] | string {
  if (!Array.isArray(raw) || raw.length > MAX_TOOLS_OFF) {
    return `"${path}" must be a list of at most ${MAX_TOOLS_OFF} tool names`
  }
  for (const name of raw) {
    if (!isText(name, MAX_TOOL_NAME)) {
      return `"${path}" must hold tool names of 1 to ${MAX_TOOL_NAME} characters`
    }
  }
  return [...new Set(raw as string[])]
}

/** How a server runs, or why it is not that; a file drops what it does not know. */
function parseMcpRun(raw: unknown, path: string, strict: boolean): McpRun | string {
  if (!isRecord(raw)) return `"${path}" must be an object`
  const extra = extraKey(raw, ['mode', 'idleMinutes', 'startSeconds'], path, strict)
  if (extra) return extra
  const run: McpRun = {}
  if (raw.mode !== undefined) {
    const problem = oneOf(...MCP_RUN_MODES)(raw.mode, `${path}.mode`)
    if (problem) return problem
    run.mode = raw.mode as McpRunMode
  }
  for (const key of ['idleMinutes', 'startSeconds'] as const) {
    const value = raw[key]
    if (value === undefined) continue
    const { min, max } = MCP_RUN_LIMITS[key]
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      return `"${path}.${key}" must be a whole number from ${min} to ${max}`
    }
    run[key] = value
  }
  return run
}

/** The agents a server or skill goes to: all, or a list, whose unknown ids a file loses. */
function parseServedAgents(
  agents: unknown,
  path: string,
  strict: boolean,
): { agents: MarketServer['agents'] } | string {
  if (agents === 'all') return { agents }
  if (strict) {
    const problem = checkAgentIds(agents, path)
    return problem ? `${problem}, or be "all"` : { agents: [...(agents as AgentId[])] }
  }
  if (!Array.isArray(agents)) return `"${path}" must be "all" or a list of agents`
  return { agents: readAgentIds(agents) }
}

export const MAX_MARKET_SKILLS = 500
const MAX_SKILL_ID = 512
const MAX_SKILL_DESCRIPTION = 1024
// A skill's name as the Agent Skills specification has it.
const SKILL_NAME = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/
const GITHUB_SKILL_PREFIX = 'github:'
const LOCAL_SKILL_ID = /^local:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const GITHUB_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/
const GITHUB_REPO = /^[A-Za-z0-9._-]{1,100}$/
const SKILL_IDS = {
  catalog: "owner/repo: and a skill's name",
  github: `${GITHUB_SKILL_PREFIX} and owner/repo, with a folder in it or not`,
  local: 'local: and a UUID',
  kettu: 'kettu: and a listing id',
  plugin: "plugin:, a plugin's id and a skill's name",
} as const

/** A folder's name in a skill's id: no `.` or `..`, which would leave the repository. */
function isIdSegment(part: string): boolean {
  return part.length > 0 && part !== '.' && part !== '..' && !part.includes('\\')
}

function isSkillId(id: string, source: MarketSkill['source']): boolean {
  if (id.length > MAX_SKILL_ID || hasControl(id)) return false
  if (source === 'local') return LOCAL_SKILL_ID.test(id)
  if (source === 'kettu') return KETTU_ID.test(id)
  if (source === 'plugin') return pluginItem(id) !== null
  if (source === 'catalog') return catalogSkillId(id) !== null
  if (!id.startsWith(GITHUB_SKILL_PREFIX)) return false
  const [owner = '', repo = '', ...folder] = id.slice(GITHUB_SKILL_PREFIX.length).split('/')
  return (
    GITHUB_OWNER.test(owner) &&
    GITHUB_REPO.test(repo) &&
    isIdSegment(repo) &&
    folder.every(isIdSegment)
  )
}

function isHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_URL_LENGTH || /\s/.test(value)) return false
  const url = URL.parse(value)
  return url !== null && url.protocol === 'https:' && url.hostname.length > 0
}

/** A skill of the Marketplace as a patch or the file gives it, or why it is not one. */
function parseMarketSkill(raw: unknown, path: string, strict: boolean): MarketSkill | string {
  if (!isRecord(raw)) return `"${path}" must be an object`
  const allowed = [
    'id',
    'name',
    'displayName',
    'description',
    'source',
    'origin',
    'version',
    'agents',
    'on',
    'projects',
    'copy',
  ]
  const extra = extraKey(raw, allowed, path, strict)
  if (extra) return extra
  const { id, name, displayName, description, source, origin, version, on, copy } = raw
  const sourceProblem = oneOf(
    'catalog',
    'github',
    'local',
    'kettu',
    'plugin',
  )(source, `${path}.source`)
  if (sourceProblem) return sourceProblem
  const from = source as MarketSkill['source']
  if (typeof id !== 'string' || !isSkillId(id, from))
    return `"${path}.id" must be ${SKILL_IDS[from]}`
  if (typeof name !== 'string' || !SKILL_NAME.test(name)) {
    return `"${path}.name" must be 1 to 64 lowercase letters, digits and -, not starting or ending with -`
  }
  const shown = isText(displayName, MAX_SKILL_DISPLAY_NAME * 2)
  if (displayName !== undefined && !shown && strict) {
    return `"${path}.displayName" must be 1 to ${MAX_SKILL_DISPLAY_NAME} characters`
  }
  if (
    typeof description !== 'string' ||
    description.length === 0 ||
    description.length > MAX_SKILL_DESCRIPTION ||
    hasControl(description, true)
  ) {
    return `"${path}.description" must be 1 to ${MAX_SKILL_DESCRIPTION} characters`
  }
  if (from === 'local') {
    const problem = checkStoredPath(origin, `${path}.origin`)
    if (problem) return problem
    if (!isAbsolutePath(origin as string, process.platform)) {
      return `"${path}.origin" must be an absolute path`
    }
  } else if (from === 'kettu') {
    if (typeof origin !== 'string' || !KETTU_ORIGIN.test(origin)) {
      return `"${path}.origin" must be @<publisher>/<slug>`
    }
  } else if (from === 'plugin') {
    if (typeof origin !== 'string' || !PLUGIN_NAME.test(origin)) {
      return `"${path}.origin" must be a plugin's name`
    }
  } else if (!isHttpsUrl(origin)) {
    return `"${path}.origin" must be an https URL of at most ${MAX_URL_LENGTH} characters`
  }
  if (version !== null && !isText(version, MAX_MARKET_VERSION)) {
    return `"${path}.version" must be null or 1 to ${MAX_MARKET_VERSION} characters`
  }
  const served = parseServedAgents(raw.agents, `${path}.agents`, strict)
  if (typeof served === 'string') return served
  const onProblem = isBoolean(on, `${path}.on`)
  if (onProblem) return onProblem
  const projects =
    raw.projects === undefined ? undefined : parseProjects(raw.projects, `${path}.projects`, strict)
  if (typeof projects === 'string') return projects
  // It names a folder on the host.
  const copied = from === 'local' && typeof copy === 'string' && SKILL_COPY.test(copy)
  if (copy !== undefined && !copied && strict) return `"${path}.copy" is not a skill's copy`
  return {
    id,
    name,
    ...(shown ? { displayName } : {}),
    description,
    source: from,
    origin: origin as string,
    version: version as string | null,
    agents: served.agents,
    on: on as boolean,
    ...(projects ? { projects } : {}),
    ...(copied ? { copy } : {}),
  }
}

type MarketParse<T> = (raw: unknown, path: string, strict: boolean) => T | string

/** A list of a patch, checked whole: each item valid, its id and name once. */
function checkMarketList<T extends { id: string; name: string }>(
  raw: unknown,
  path: string,
  max: number,
  parse: MarketParse<T>,
  kind: string,
): T[] | string {
  if (!Array.isArray(raw) || raw.length > max) return `"${path}" must list at most ${max} ${kind}s`
  const items: T[] = []
  for (const [index, entry] of raw.entries()) {
    const item = parse(entry, `${path}[${index}]`, true)
    if (typeof item === 'string') return item
    if (items.some((other) => other.id === item.id || other.name === item.name)) {
      return `"${path}[${index}]" repeats another ${kind}'s id or name`
    }
    items.push(item)
  }
  return items
}

/** A list of the file, dropping each item that is invalid or repeats an id or a name. */
function readMarketList<T extends { id: string; name: string }>(
  raw: unknown,
  path: string,
  max: number,
  parse: MarketParse<T>,
  kind: string,
  problems: string[],
): T[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) {
    problems.push(`"${path}" must be an array`)
    return []
  }
  const items: T[] = []
  for (const [index, entry] of raw.entries()) {
    const itemPath = `${path}[${index}]`
    const item = parse(entry, itemPath, false)
    if (typeof item === 'string') problems.push(item)
    else if (items.some((other) => other.id === item.id || other.name === item.name)) {
      problems.push(`"${itemPath}" repeats another ${kind}'s id or name`)
    } else if (items.length === max) {
      problems.push(`"${itemPath}" is beyond the ${max} ${kind}s kept`)
    } else items.push(item)
  }
  return items
}

/** An edit in a patch: each entry to put valid, its id and name once, and ids to remove. */
function checkMarketEdit<T extends { id: string; name: string }>(
  raw: unknown,
  path: string,
  max: number,
  parse: MarketParse<T>,
  kind: string,
): ListEdit<T> | string {
  if (!isRecord(raw)) return `"${path}" must be an object`
  const extra = extraKey(raw, ['put', 'remove'], path, true)
  if (extra) return extra
  const checked: ListEdit<T> = {}
  if (raw.put !== undefined) {
    const put = checkMarketList(raw.put, `${path}.put`, max, parse, kind)
    if (typeof put === 'string') return put
    checked.put = put
  }
  if (raw.remove !== undefined) {
    const { remove } = raw
    if (
      !Array.isArray(remove) ||
      remove.length > max ||
      remove.some((id) => typeof id !== 'string' || id.length > MAX_MARKET_ID)
    ) {
      return `"${path}.remove" must list at most ${max} ids of at most ${MAX_MARKET_ID} characters`
    }
    checked.remove = [...(remove as string[])]
  }
  return checked
}

function checkDisabledBuiltinSkills(value: unknown, path: string): string[] | string {
  if (!Array.isArray(value)) return `"${path}" must be an array`
  if (value.length > MAX_MARKET_SKILLS) {
    return `"${path}" must hold at most ${MAX_MARKET_SKILLS} entries`
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (typeof item !== 'string' || !SKILL_NAME.test(item)) {
      return `"${path}[${i}]" must be a valid skill name`
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

/**
 * `marketplace` in a patch: each list it holds replaces the stored one whole, then its edit
 * changes the list as it stands.
 */
function checkMarketplace(
  value: unknown,
  path: string,
): NonNullable<SettingsPatch['marketplace']> | string {
  if (!isRecord(value)) return `"${path}" must be an object`
  const extra = extraKey(
    value,
    ['mcp', 'skills', 'mcpEdit', 'skillsEdit', 'disabledBuiltinSkills'],
    path,
    true,
  )
  if (extra) return extra
  const checked: NonNullable<SettingsPatch['marketplace']> = {}
  if (value.mcp !== undefined) {
    const mcp = checkMarketList(
      value.mcp,
      `${path}.mcp`,
      MAX_MARKET_SERVERS,
      parseMarketServer,
      'server',
    )
    if (typeof mcp === 'string') return mcp
    checked.mcp = mcp
  }
  if (value.skills !== undefined) {
    const skills = checkMarketList(
      value.skills,
      `${path}.skills`,
      MAX_MARKET_SKILLS,
      parseMarketSkill,
      'skill',
    )
    if (typeof skills === 'string') return skills
    checked.skills = skills
  }
  if (value.mcpEdit !== undefined) {
    const edit = checkMarketEdit(
      value.mcpEdit,
      `${path}.mcpEdit`,
      MAX_MARKET_SERVERS,
      parseMarketServer,
      'server',
    )
    if (typeof edit === 'string') return edit
    checked.mcpEdit = edit
  }
  if (value.skillsEdit !== undefined) {
    const edit = checkMarketEdit(
      value.skillsEdit,
      `${path}.skillsEdit`,
      MAX_MARKET_SKILLS,
      parseMarketSkill,
      'skill',
    )
    if (typeof edit === 'string') return edit
    checked.skillsEdit = edit
  }
  if (value.disabledBuiltinSkills !== undefined) {
    const disabled = checkDisabledBuiltinSkills(
      value.disabledBuiltinSkills,
      `${path}.disabledBuiltinSkills`,
    )
    if (typeof disabled === 'string') return disabled
    checked.disabledBuiltinSkills = disabled
  }
  return checked
}

/** The start modes a patch sets: each for an agent that takes one, or null to clear it. */
function checkStartModes(value: unknown, path: string): string | null {
  if (!isRecord(value)) return `"${path}" must be an object`
  for (const [id, mode] of Object.entries(value)) {
    if (!isAgentId(id)) return `"${path}.${id}" is not an agent id`
    if (!takesStartMode(id)) return `"${path}.${id}" is an agent that takes no start mode`
    if (mode !== null && !isStartMode(id, mode)) {
      return `"${path}.${id}" must be a mode id of 1 to ${START_MODE_CHARS} characters, or null`
    }
  }
  return null
}

const ADDRESS_PROBLEM = 'must be a host name or IP address and a port from 1 to 65535'

/** The owner's own direct addresses as a patch sets them: each valid, once, and few enough. */
function checkOwnAddresses(value: unknown, path: string): string | null {
  if (!Array.isArray(value)) return `"${path}" must be an array`
  if (value.length > MAX_OWN_ADDRESSES) {
    return `"${path}" may hold at most ${MAX_OWN_ADDRESSES} addresses`
  }
  const seen = new Set<string>()
  for (const [index, entry] of value.entries()) {
    const address = parseDirectAddress(entry)
    if (!address) return `"${path}[${index}]" ${ADDRESS_PROBLEM}`
    const extra = Object.keys(entry as object).find((key) => key !== 'host' && key !== 'port')
    if (extra) return `Unknown setting "${path}[${index}].${extra}"`
    const key = addressKey(address)
    if (seen.has(key)) return `"${path}" names an address twice`
    seen.add(key)
  }
  return null
}

/** Where to listen as a patch sets it: null for every address, or what the owner picked. */
const isListen: Check = (value, path) => {
  const listen = checkListen(value)
  return typeof listen === 'string' ? `"${path}" ${listen}` : null
}

/** A port the owner picks; whether it is free shows only when the remote host listens on it. */
const isOwnPort: Check = (value, path) =>
  isPort(value) && value >= 1024 ? null : `"${path}" must be a port from 1024 to 65535`

/** The own relay as kept: an origin the own relay may be at, and a pin or null. */
const isOwnRelaySettings: Check = (value, path) => {
  if (value === null) return null
  if (!isRecord(value)) return `"${path}" must be an object or null`
  const { url, pin } = value
  if (typeof url !== 'string' || ownRelayProblem(url) !== null) {
    return `"${path}.url" must be the origin of a relay of the owner's`
  }
  if (pin !== null && !isRelayPin(pin)) return `"${path}.pin" must be a certificate pin or null`
  return Object.keys(value).every((key) => key === 'url' || key === 'pin')
    ? null
    : `"${path}" has unknown fields`
}

// eslint-disable-next-line no-control-regex
const OWN_RELAY_NAME_CONTROL = /[\u0000-\u001f\u007f-\u009f]/

export function normalizeOwnRelayName(value: unknown): string | null | 'invalid' {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string') return 'invalid'
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if ([...trimmed].length > MAX_OWN_RELAY_NAME_CHARS || OWN_RELAY_NAME_CONTROL.test(trimmed)) {
    return 'invalid'
  }
  return trimmed
}

/** Generates a unique valid `OwnRelayConfig.id` matching `/^[a-z0-9][a-z0-9_-]{0,31}$/`. */
export function generateOwnRelayId(
  url: string,
  existing: readonly Pick<OwnRelayConfig, 'id'>[],
  preferredId?: string,
): string {
  const used = new Set(existing.map((item) => item.id))
  if (preferredId && isOwnRelayId(preferredId) && !used.has(preferredId)) {
    return preferredId
  }
  const hostname =
    URL.parse(url)
      ?.hostname.toLowerCase()
      .replace(/^\[|\]$/g, '') ?? ''
  let base = hostname
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 26)
  if (!base || !isOwnRelayId(base)) base = 'relay'
  if (!used.has(base)) return base
  for (let n = 2; n < 1000; n++) {
    const suffix = `-${n}`
    const candidate = `${base.slice(0, 32 - suffix.length)}${suffix}`
    if (isOwnRelayId(candidate) && !used.has(candidate)) return candidate
  }
  return `relay-${Date.now().toString(36).slice(-8)}`
}

/** Inserts a newly added `own:<id>` slot cleanly into `relayOrder` (ahead of trailing `'community'`). */
function insertOwnRelaySlot(order: readonly string[], id: string): string[] {
  const slot = `own:${id}`
  const filtered = order.filter((item) => item !== slot)
  const communityIdx = filtered.indexOf('community')
  if (communityIdx >= 0) {
    filtered.splice(communityIdx, 0, slot)
    return filtered
  }
  return [...filtered, slot]
}

/** The own relay a check passed; saved and enabled without changing the cloud relay toggle. */
export function withOwnRelay(current: SettingsFile, own: OwnRelaySettings): SettingsFile {
  if (isOwnRelaySettings(own, 'ownRelay')) throw new SettingsError(t('settings.ownRelayUnset'))
  const next = structuredClone(current)
  const byUrl = next.remote.ownRelays.find((entry) => entry.url === own.url)
  if (byUrl) {
    byUrl.pin = own.pin
    if (!byUrl.enabled) {
      const enabledCount = next.remote.ownRelays.filter((e) => e.enabled).length
      if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
        throw new SettingsError(
          `At most ${MAX_ENABLED_OWN_RELAYS} self-hosted relays may be enabled at once`,
        )
      }
      byUrl.enabled = true
    }
  } else {
    const defaultEntry =
      next.remote.ownRelays.find((entry) => entry.id === 'default') ??
      (next.remote.ownRelays.length === 1 ? next.remote.ownRelays[0] : undefined)
    if (defaultEntry) {
      defaultEntry.url = own.url
      defaultEntry.pin = own.pin
      if (!defaultEntry.enabled) {
        const enabledCount = next.remote.ownRelays.filter((e) => e.enabled).length
        if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
          throw new SettingsError(
            `At most ${MAX_ENABLED_OWN_RELAYS} self-hosted relays may be enabled at once`,
          )
        }
        defaultEntry.enabled = true
      }
    } else {
      if (next.remote.ownRelays.length >= MAX_SAVED_OWN_RELAYS) {
        throw new SettingsError(`At most ${MAX_SAVED_OWN_RELAYS} self-hosted relays may be saved`)
      }
      const enabledCount = next.remote.ownRelays.filter((e) => e.enabled).length
      if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
        throw new SettingsError(
          `At most ${MAX_ENABLED_OWN_RELAYS} self-hosted relays may be enabled at once`,
        )
      }
      const id = generateOwnRelayId(own.url, next.remote.ownRelays, 'default')
      next.remote.ownRelays.push({ id, name: null, url: own.url, pin: own.pin, enabled: true })
      next.remote.relayOrder = insertOwnRelaySlot(next.remote.relayOrder, id)
    }
  }
  syncLegacyRelayFields(next.remote)
  holdForRemote(next)
  return next
}

/** Appends a new verified self-hosted relay entry and inserts its slot into `relayOrder`. */
export function withAddedOwnRelay(
  current: SettingsFile,
  entry: { id?: string; name?: string | null; url: string; pin: string | null; enabled?: boolean },
): { settings: SettingsFile; added: OwnRelayConfig } {
  const origin = relayOrigin(entry.url)
  if (!origin || ownRelayProblem(origin) !== null) {
    throw new SettingsError('Invalid self-hosted relay URL')
  }
  if (entry.pin !== null && (!isRelayPin(entry.pin) || !origin.startsWith('https:'))) {
    throw new SettingsError('Invalid self-hosted relay certificate pin')
  }
  const normalizedName = normalizeOwnRelayName(entry.name)
  if (normalizedName === 'invalid') {
    throw new SettingsError(
      `Self-hosted relay name must be at most ${MAX_OWN_RELAY_NAME_CHARS} characters`,
    )
  }
  if (current.remote.ownRelays.some((existing) => existing.url === origin)) {
    throw new SettingsError('A self-hosted relay with this URL is already configured')
  }
  if (current.remote.ownRelays.length >= MAX_SAVED_OWN_RELAYS) {
    throw new SettingsError(`At most ${MAX_SAVED_OWN_RELAYS} self-hosted relays may be saved`)
  }
  const enabled = entry.enabled !== false
  if (
    enabled &&
    current.remote.ownRelays.filter((existing) => existing.enabled).length >= MAX_ENABLED_OWN_RELAYS
  ) {
    throw new SettingsError(
      `At most ${MAX_ENABLED_OWN_RELAYS} self-hosted relays may be enabled at once`,
    )
  }
  const next = structuredClone(current)
  const id = generateOwnRelayId(origin, next.remote.ownRelays, entry.id)
  const added: OwnRelayConfig = {
    id,
    name: normalizedName,
    url: origin,
    pin: entry.pin,
    enabled,
  }
  next.remote.ownRelays.push(added)
  next.remote.relayOrder = insertOwnRelaySlot(next.remote.relayOrder, id)
  syncLegacyRelayFields(next.remote)
  holdForRemote(next)
  return { settings: next, added }
}

/** Updates an existing self-hosted relay entry by `id`, enforcing URL uniqueness and enabled caps. */
export function withUpdatedOwnRelay(
  current: SettingsFile,
  patch: {
    id: string
    name?: string | null
    url?: string
    pin?: string | null
    enabled?: boolean
  },
): { settings: SettingsFile; updated: OwnRelayConfig } {
  const index = current.remote.ownRelays.findIndex((entry) => entry.id === patch.id)
  if (index < 0) throw new SettingsError(`Unknown self-hosted relay "${patch.id}"`)
  const next = structuredClone(current)
  const target = next.remote.ownRelays[index]!
  if (patch.name !== undefined) {
    const normalizedName = normalizeOwnRelayName(patch.name)
    if (normalizedName === 'invalid') {
      throw new SettingsError(
        `Self-hosted relay name must be at most ${MAX_OWN_RELAY_NAME_CHARS} characters`,
      )
    }
    target.name = normalizedName
  }
  if (patch.url !== undefined) {
    const origin = relayOrigin(patch.url)
    if (!origin || ownRelayProblem(origin) !== null) {
      throw new SettingsError('Invalid self-hosted relay URL')
    }
    if (next.remote.ownRelays.some((other) => other.id !== target.id && other.url === origin)) {
      throw new SettingsError('A self-hosted relay with this URL is already configured')
    }
    target.url = origin
  }
  if (patch.pin !== undefined) {
    if (patch.pin !== null && (!isRelayPin(patch.pin) || !target.url.startsWith('https:'))) {
      throw new SettingsError('Invalid self-hosted relay certificate pin')
    }
    target.pin = patch.pin
  }
  if (patch.enabled !== undefined && patch.enabled !== target.enabled) {
    if (patch.enabled) {
      const enabledCount = next.remote.ownRelays.filter((e) => e.enabled).length
      if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
        throw new SettingsError(
          `At most ${MAX_ENABLED_OWN_RELAYS} self-hosted relays may be enabled at once`,
        )
      }
    }
    target.enabled = patch.enabled
  }
  syncLegacyRelayFields(next.remote)
  holdForRemote(next)
  return { settings: next, updated: { ...target } }
}

/** Removes a saved self-hosted relay entry by `id` and cleans up `relayOrder` and `webhookRelayId`. */
export function withoutOwnRelay(
  current: SettingsFile,
  id: string,
): { settings: SettingsFile; removed: OwnRelayConfig | null } {
  const index = current.remote.ownRelays.findIndex((entry) => entry.id === id)
  if (index < 0) return { settings: current, removed: null }
  const next = structuredClone(current)
  const [removed] = next.remote.ownRelays.splice(index, 1)
  next.remote.relayOrder = next.remote.relayOrder.filter((slot) => slot !== `own:${id}`)
  if (next.remote.webhookRelayId === id) next.remote.webhookRelayId = null
  syncLegacyRelayFields(next.remote)
  holdForRemote(next)
  return { settings: next, removed: removed ?? null }
}

/** Updates `remote.relayOrder`, normalizing so every present slot appears once. */
export function withRelayOrder(current: SettingsFile, order: readonly string[]): SettingsFile {
  if (!Array.isArray(order) || !order.every((slot) => typeof slot === 'string')) {
    throw new SettingsError('"remote.relayOrder" must be an array of relay slot identifiers')
  }
  const next = structuredClone(current)
  next.remote.relayOrder = normalizeRelayOrder(order, next.remote.ownRelays)
  syncLegacyRelayFields(next.remote)
  return next
}

/** Updates `remote.relayMode` (`'priority'` or `'auto'`). */
export function withRelayMode(current: SettingsFile, mode: RelayRoutingMode): SettingsFile {
  if (!isRelayRoutingMode(mode)) {
    throw new SettingsError('"remote.relayMode" must be "priority" or "auto"')
  }
  const next = structuredClone(current)
  next.remote.relayMode = mode
  syncLegacyRelayFields(next.remote)
  return next
}

/** Maximum number of explicit regional relays a host may select alongside the main relay. */
const MAX_SELECTED_RELAY_REGIONS = MAX_REGIONS - 1

/** Deduplicates explicit region ids, excludes `'main'`, and normalizes an empty list to `null`. */
function normalizeRelayRegions(ids: readonly string[]): string[] | null {
  const unique: string[] = []
  for (const id of ids) {
    if (id === 'main' || unique.includes(id)) continue
    unique.push(id)
  }
  return unique.length > 0 ? unique : null
}

/** Validates `remote.relayRegions`: `null` (automatic) or up to `MAX_REGIONS - 1` valid region ids. */
function checkRelayRegions(value: unknown, path: string): string | null {
  if (value === null) return null
  if (!Array.isArray(value)) return `"${path}" must be null or a list of relay region ids`
  if (value.length > MAX_REGIONS * 2) {
    return `"${path}" may hold at most ${MAX_SELECTED_RELAY_REGIONS} relay regions`
  }
  const unique = new Set<string>()
  for (const entry of value) {
    if (!isRegionId(entry)) return `"${path}" must hold valid relay region ids`
    if (entry !== 'main') unique.add(entry)
  }
  if (unique.size > MAX_SELECTED_RELAY_REGIONS) {
    return `"${path}" may hold at most ${MAX_SELECTED_RELAY_REGIONS} relay regions`
  }
  return null
}

/** Validates `remote.relayPreference`: `'auto'`, `'official:<id>'`, or `'own:<origin>'`. */
function checkRelayPreference(value: unknown, path: string): string | null {
  if (typeof value !== 'string') {
    return `"${path}" must be "auto", "official:<id>", or "own:<origin>"`
  }
  const trimmed = value.trim()
  if (trimmed === 'auto') return null
  return parseRelayPreference(trimmed).kind === 'automatic'
    ? `"${path}" must be "auto", "official:<id>", or "own:<origin>"`
    : null
}

/** `remote` in a patch. */
function checkRemote(value: unknown, problems: string[]): void {
  if (!isRecord(value)) {
    problems.push('"remote" must be an object')
    return
  }
  for (const [key, fieldValue] of Object.entries(value)) {
    if (key === 'relay') {
      if (typeof fieldValue !== 'boolean' && !RELAY_CHOICES.includes(fieldValue as RelayChoice)) {
        problems.push('"remote.relay" must be a boolean or "kettu", "own", "off"')
      }
    } else if (key === 'relayMode') {
      if (!isRelayRoutingMode(fieldValue)) {
        problems.push('"remote.relayMode" must be "priority" or "auto"')
      }
    } else if (key === 'officialRelay' || key === 'communityRelay') {
      const problem = isBoolean(fieldValue, `remote.${key}`)
      if (problem) problems.push(problem)
    } else if (key === 'relayOrder') {
      if (
        !Array.isArray(fieldValue) ||
        fieldValue.length > MAX_SAVED_OWN_RELAYS + 4 ||
        !fieldValue.every((slot) => typeof slot === 'string')
      ) {
        problems.push('"remote.relayOrder" must be an array of relay slot identifiers')
      }
    } else if (key === 'webhookRelayId') {
      if (fieldValue !== null && !isOwnRelayId(fieldValue)) {
        problems.push('"remote.webhookRelayId" must be a valid self-hosted relay id or null')
      }
    } else if (key === 'relayRegions') {
      const problem = checkRelayRegions(fieldValue, 'remote.relayRegions')
      if (problem) problems.push(problem)
    } else if (key === 'relayPreference') {
      const problem = checkRelayPreference(fieldValue, 'remote.relayPreference')
      if (problem) problems.push(problem)
    } else if (key === 'preventSleep') {
      const problem = oneOf(...REMOTE_PREVENT_SLEEP_MODES)(fieldValue, 'remote.preventSleep')
      if (problem) problems.push(problem)
    } else if (
      key === 'enabled' ||
      key === 'name' ||
      key === 'terminal' ||
      key === 'autoUpdateSshDaemons' ||
      key === 'ownRelayEnabled' ||
      key === 'discoverable' ||
      key === 'webRemoteAdmin' ||
      key === 'allowUserForwards' ||
      key === 'allowLanForwards'
    ) {
      const problem = (key === 'name' ? isHostName : isBoolean)(fieldValue, `remote.${key}`)
      if (problem) problems.push(problem)
    } else if (key === 'inbox') {
      if (!isRecord(fieldValue)) {
        problems.push('"remote.inbox" must be an object')
        continue
      }
      for (const [inboxKey, inboxValue] of Object.entries(fieldValue)) {
        const path = `remote.inbox.${inboxKey}`
        const problem =
          inboxKey === 'dir'
            ? isInboxDir(inboxValue, path)
            : inboxKey === 'requireConfirm'
              ? isBoolean(inboxValue, path)
              : inboxKey === 'minFreeBytes'
                ? isInboxMinFreeBytes(inboxValue, path)
                : `Unknown setting "${path}"`
        if (problem) problems.push(problem)
      }
    } else if (key === 'direct') {
      if (!isRecord(fieldValue)) {
        problems.push('"remote.direct" must be an object')
        continue
      }
      for (const [directKey, directValue] of Object.entries(fieldValue)) {
        const path = `remote.direct.${directKey}`
        const problem =
          directKey === 'enabled' || directKey === 'web'
            ? isBoolean(directValue, path)
            : directKey === 'port'
              ? isOwnPort(directValue, path)
              : directKey === 'addresses'
                ? checkOwnAddresses(directValue, path)
                : directKey === 'listen'
                  ? isListen(directValue, path)
                  : `Unknown setting "${path}"`
        if (problem) problems.push(problem)
      }
    } else {
      problems.push(`Unknown setting "remote.${key}"`)
    }
  }
}

/**
 * Validates a change from the renderer. Anything unknown or out of range rejects the whole
 * patch, so a call either applies completely or changes nothing.
 */
export function validateSettingsPatch(raw: unknown): SettingsPatch {
  if (!isRecord(raw)) throw new SettingsError('Settings patch must be an object')
  const problems: string[] = []
  // Sections kept as checked, without what a value may carry beyond its type.
  const checked: Partial<SettingsPatch> = {}
  for (const [section, value] of Object.entries(raw)) {
    if (FIELD_SECTIONS.includes(section as FieldSection)) {
      const fields: Record<string, Check> = SECTION_FIELDS[section as FieldSection]
      if (!isRecord(value)) {
        problems.push(`"${section}" must be an object`)
        continue
      }
      for (const [key, fieldValue] of Object.entries(value)) {
        const check = fields[key]
        const problem = check
          ? check(fieldValue, `${section}.${key}`)
          : `Unknown setting "${section}.${key}"`
        if (problem) problems.push(problem)
      }
      if (section === 'appearance' && ('toolbarLeft' in value || 'toolbarRight' in value)) {
        if (!('toolbarLeft' in value) || !('toolbarRight' in value)) {
          problems.push(
            '"appearance.toolbarLeft" and "appearance.toolbarRight" must be updated together',
          )
        } else if (
          isToolbarItemList(value.toolbarLeft) &&
          isToolbarItemList(value.toolbarRight) &&
          !isToolbarPartition(
            value.toolbarLeft as ToolbarItem[],
            value.toolbarRight as ToolbarItem[],
          )
        ) {
          problems.push(
            `"appearance.toolbarLeft" and "appearance.toolbarRight" must list each of ${TOOLBAR_LIST} once across both sides`,
          )
        }
      }
    } else if (section === 'agents') {
      if (!isRecord(value)) {
        problems.push('"agents" must be an object')
        continue
      }
      for (const [harnessId, entry] of Object.entries(value)) {
        if (!isHarnessId(harnessId)) {
          problems.push(`Unknown harness "agents.${harnessId}"`)
        } else if (
          !isRecord(entry) ||
          Object.keys(entry).some((key) => !AGENT_KEYS.includes(key))
        ) {
          problems.push(
            `"agents.${harnessId}" accepts only "binaryPath", "configDir", "hidden", "enabled", "uninstalled", "autoUpdate", "permissionModes" and "autoCompactThreshold"`,
          )
        } else {
          if ('binaryPath' in entry && entry.binaryPath !== null) {
            problems.push(
              `"agents.${harnessId}.binaryPath" can only be cleared with null; choose a program in the dialog`,
            )
          }
          if ('configDir' in entry && entry.configDir !== null) {
            problems.push(`"agents.${harnessId}.configDir" can only be cleared with null`)
          }
          if ('permissionModes' in entry && !takesOptionalPermissionModes(harnessId)) {
            problems.push(`"agents.${harnessId}" has no optional permission modes`)
          }
          if ('autoCompactThreshold' in entry) {
            if (!takesKettuAutoCompact(harnessId)) {
              problems.push(`"agents.${harnessId}" has no Kettu auto-compact threshold`)
            } else if (
              entry.autoCompactThreshold !== null &&
              !isAgyAutoCompactThreshold(entry.autoCompactThreshold)
            ) {
              problems.push(
                `"agents.${harnessId}.autoCompactThreshold" must be false, null, or a whole percent from ${AGY_AUTO_COMPACT_SPEC.min} to ${AGY_AUTO_COMPACT_SPEC.max}`,
              )
            }
          }
          for (const key of ['hidden', 'enabled', 'uninstalled', 'autoUpdate', 'permissionModes']) {
            if (key === 'permissionModes' && !takesOptionalPermissionModes(harnessId)) continue
            const problem =
              key in entry ? isBoolean(entry[key], `agents.${harnessId}.${key}`) : null
            if (problem) problems.push(problem)
          }
        }
      }
    } else if (section === 'proxy') {
      const problem = checkProxy(value, 'proxy')
      if (problem) problems.push(problem)
      else checked.proxy = normalizeProxy(value as ProxySettings)
    } else if (section === 'agentProxies') {
      const problem = checkAgentProxies(value, 'agentProxies')
      if (problem) problems.push(problem)
    } else if (section === 'mcp') {
      const mcp = checkMcp(value, 'mcp')
      if (typeof mcp === 'string') problems.push(mcp)
      else checked.mcp = mcp
    } else if (section === 'cli') {
      const cli = checkCli(value, 'cli')
      if (typeof cli === 'string') problems.push(cli)
      else checked.cli = cli
    } else if (section === 'marketplace') {
      const marketplace = checkMarketplace(value, 'marketplace')
      if (typeof marketplace === 'string') problems.push(marketplace)
      else checked.marketplace = marketplace
    } else if (section === 'disabledAgents') {
      const problem = checkAgentIds(value, 'disabledAgents')
      if (problem) problems.push(problem)
    } else if (section === 'agentOrder') {
      const problem = checkAgentIds(value, 'agentOrder')
      if (problem) problems.push(problem)
    } else if (section === 'hostWorkspaces') {
      const problem = validateHostWorkspaces(value, 'hostWorkspaces')
      if (problem) problems.push(problem)
    } else if (section === 'startModes') {
      const problem = checkStartModes(value, 'startModes')
      if (problem) problems.push(problem)
    } else if (section === 'atLimit') {
      const problem = checkAtLimit(value, 'atLimit')
      if (problem) problems.push(problem)
    } else if (section === 'remote') {
      checkRemote(value, problems)
    } else if (section === 'terminal') {
      if (!isRecord(value)) {
        problems.push('"terminal" must be an object')
        continue
      }
      for (const [key, fieldValue] of Object.entries(value)) {
        if (key === 'fontSize') {
          const problem = isTerminalFontSizeChoice(fieldValue, 'terminal.fontSize')
          if (problem) problems.push(problem)
        } else if (key === 'fontFamily') {
          const problem =
            fieldValue === null ? null : checkFontFamily(fieldValue, 'terminal.fontFamily')
          if (problem) problems.push(problem)
        } else if (key === 'shellPath') {
          if (fieldValue !== null) {
            problems.push(
              '"terminal.shellPath" can only be cleared with null; choose a program in the dialog',
            )
          }
        } else if (key === 'ctrlCopyPaste') {
          const problem = isBoolean(fieldValue, 'terminal.ctrlCopyPaste')
          if (problem) problems.push(problem)
        } else {
          problems.push(`Unknown setting "terminal.${key}"`)
        }
      }
    } else {
      problems.push(`Unknown setting "${section}"`)
    }
  }
  if (problems.length > 0) throw new SettingsError(problems.join('; '))
  return { ...(raw as SettingsPatch), ...checked }
}

/**
 * Devices reach the computer only while Kettu runs, so remote access keeps it in the background:
 * here on macOS, and in `closeBehavior` elsewhere, which leaves the user's own choice saved.
 * Without the relay they reach it only directly, so direct connections stay on then; with it they
 * keep the owner's choice, and the hosts hold them on while this computer is not signed in.
 */
function holdForRemote(
  settings: SettingsFile,
  edit?: <K extends keyof SettingsFile>(section: K) => SettingsFile[K],
): void {
  if (!settings.remote.enabled) return
  if (process.platform === 'darwin' && !settings.general.background) {
    ;(edit ? edit('general') : settings.general).background = true
  }
  const hasCloud =
    settings.remote.officialRelay || settings.remote.communityRelay || settings.remote.relay
  const hasOwn =
    settings.remote.ownRelays.some((entry) => entry.enabled) ||
    (settings.remote.ownRelayEnabled && settings.remote.ownRelay !== null)
  if (!hasCloud && !hasOwn && !settings.remote.direct.enabled) {
    ;(edit ? edit('remote') : settings.remote).direct.enabled = true
  }
}

/**
 * The direct connections as the remote host applies them: held on while no usable relay is active
 * (cloud relays require sign-in; self-hosted relays require at least one enabled entry with its key).
 */
export function effectiveDirect(
  settings: SettingsFile,
  signedIn: boolean,
  ownRelayKeys: boolean | Readonly<Record<string, string>> = false,
): DirectSettings {
  const { enabled, relay, ownRelays, ownRelayEnabled, ownRelay, direct } = settings.remote
  const hasCloud = relay && signedIn
  const hasOwn =
    typeof ownRelayKeys === 'boolean'
      ? (ownRelays.some((entry) => entry.enabled) || (ownRelayEnabled && ownRelay !== null)) &&
        ownRelayKeys
      : ownRelays.some((entry) => entry.enabled && Boolean(ownRelayKeys[entry.id])) ||
        (ownRelays.length === 0 &&
          ownRelayEnabled &&
          ownRelay !== null &&
          Boolean(ownRelayKeys.default))
  const held = enabled && !hasCloud && !hasOwn
  return held && !direct.enabled ? { ...direct, enabled: true } : direct
}

type MarketItem = Pick<MarketServer | MarketSkill, 'id' | 'name' | 'on' | 'agents' | 'projects'>

/**
 * The list a patch leaves, unless it is the plugin service's own: an item a plugin brought stays,
 * none is added, and only its switch, agents and projects take what the patch says.
 */
function settledPluginItems<T extends MarketItem>(list: readonly T[], next: readonly T[]): T[] {
  const dropped = list.find(
    (item) => pluginItem(item.id) !== null && !next.some((other) => other.id === item.id),
  )
  if (dropped) throw new SettingsError(t('settings.pluginItem', { name: dropped.name }))
  return next.map((item) => {
    if (pluginItem(item.id) === null) return item
    const before = list.find((other) => other.id === item.id)
    if (!before) throw new SettingsError(t('settings.pluginItemAdded', { name: item.name }))
    return withProjects({ ...before, on: item.on, agents: item.agents }, item.projects ?? null)
  })
}

/**
 * The skills a patch leaves, each kept one with the copy it had: a client may send an entry it read
 * before a sync, or leave out a field it does not know.
 */
function settledCopies(list: readonly MarketSkill[], next: readonly MarketSkill[]): MarketSkill[] {
  const before = new Map(list.map((skill) => [skill.id, skill]))
  return next.map((skill) => {
    const kept = before.get(skill.id)
    if (!kept || kept.copy === skill.copy) return skill
    const settled = { ...skill }
    if (kept.copy === undefined) delete settled.copy
    else settled.copy = kept.copy
    return settled
  })
}

/**
 * A kept list with an edit applied; throws when it would then repeat a name or run past `max`,
 * or, unless it is the plugin service's own, drop or add an item a plugin brought.
 */
function editedList<T extends MarketItem>(
  list: readonly T[],
  edit: ListEdit<T>,
  max: number,
  kind: 'server' | 'skill',
  own: boolean,
): T[] {
  const edited = applyListEdit(list, edit)
  const next = own ? edited : settledPluginItems(list, edited)
  if (next.length > max) {
    throw new SettingsError(
      kind === 'server'
        ? t('settings.tooManyServers', { max })
        : t('settings.tooManySkills', { max }),
    )
  }
  const names = new Set<string>()
  for (const item of next) {
    if (names.has(item.name)) {
      throw new SettingsError(
        kind === 'server'
          ? t('settings.repeatedServer', { name: item.name })
          : t('settings.repeatedSkill', { name: item.name }),
      )
    }
    names.add(item.name)
  }
  return next
}

/**
 * Applies a validated patch. Sections merge key by key; `proxy` is replaced whole. Run in the
 * background and direct connections stay on while remote access is. Throws a `SettingsError`
 * when an edit of the servers or skills would leave two with one name, or drop or add an item a
 * plugin brought, which only the plugin service's own patch (`plugins`) may do; any other patch
 * changes such an item's switch, agents and projects alone. Only the skill service's own patch
 * (`copies`) changes which copy a kept skill's files are in.
 */
export function mergeSettings(
  current: SettingsFile,
  patch: SettingsPatch,
  options: { plugins?: boolean; copies?: boolean } = {},
): SettingsFile {
  const own = options.plugins === true
  const next: SettingsFile = { ...current }
  const cloned = new Set<keyof SettingsFile>()
  const edit = <K extends keyof SettingsFile>(section: K): SettingsFile[K] => {
    if (!cloned.has(section)) {
      next[section] = structuredClone(current[section])
      cloned.add(section)
    }
    return next[section]
  }
  for (const section of FIELD_SECTIONS) {
    const changes = patch[section]
    if (changes) Object.assign(edit(section), structuredClone(changes))
  }
  if (patch.notifications?.sounds) {
    edit('notifications').sounds = {
      ...current.notifications.sounds,
      ...patch.notifications.sounds,
    }
  }
  const normalizedAppIcon = normalizeAppIcon(next.appearance.appIcon)
  if (normalizedAppIcon && normalizedAppIcon !== next.appearance.appIcon) {
    edit('appearance').appIcon = normalizedAppIcon
  }
  const normalizedTrayStyle =
    next.appearance.trayIconStyle === null
      ? null
      : (normalizeTrayIconStyle(next.appearance.trayIconStyle) ?? null)
  if (normalizedTrayStyle !== next.appearance.trayIconStyle) {
    edit('appearance').trayIconStyle = normalizedTrayStyle
  }
  const normalizedTrayColor =
    normalizeTrayIconColor(next.appearance.trayIconColor) ?? DEFAULT_TRAY_ICON_COLOR
  if (normalizedTrayColor !== next.appearance.trayIconColor) {
    edit('appearance').trayIconColor = normalizedTrayColor
  }
  const normalizedTextSize = normalizeTextSize(next.appearance.textSize)
  if (normalizedTextSize !== null && normalizedTextSize !== next.appearance.textSize) {
    edit('appearance').textSize = normalizedTextSize
  }
  const normalizedCodeSize = normalizeCodeSize(next.appearance.codeSize)
  if (normalizedCodeSize !== null && normalizedCodeSize !== next.appearance.codeSize) {
    edit('appearance').codeSize = normalizedCodeSize
  }
  const normalizedZoom = normalizeZoom(next.appearance.zoom)
  if (normalizedZoom !== null && normalizedZoom !== next.appearance.zoom) {
    edit('appearance').zoom = normalizedZoom
  }
  if (patch.computerUse !== undefined) {
    const cu = edit('computerUse')
    if (cu.blockedApps.length > 0 && cu.allowedApps.length > 0) {
      cu.allowedApps = cu.allowedApps.filter(
        (app) => !cu.blockedApps.some((blocked) => sameComputerAppId(blocked.id, app.id)),
      )
    }
  }
  if (patch.shortcuts?.overrides !== undefined) {
    edit('shortcuts').overrides = sanitizeShortcutOverrides(patch.shortcuts.overrides)
  }
  if (patch.shortcuts?.toggleWindow !== undefined) {
    edit('shortcuts').toggleWindow = sanitizeToggleWindowShortcut(patch.shortcuts.toggleWindow)
  }
  if (patch.shortcuts?.captureArea !== undefined) {
    edit('shortcuts').captureArea = sanitizeToggleWindowShortcut(patch.shortcuts.captureArea)
  }
  if (patch.proxy) {
    next.proxy = normalizeProxy(patch.proxy)
    cloned.add('proxy')
  }
  if (patch.agentProxies) {
    const agentProxies = edit('agentProxies')
    for (const [id, entry] of Object.entries(patch.agentProxies) as [
      AgentId,
      AgentProxySettings | null,
    ][]) {
      if (entry === null || entry.mode === 'follow') delete agentProxies[id]
      else agentProxies[id] = normalizeAgentProxy(entry)
    }
  }
  if (patch.browser?.proxy) edit('browser').proxy = normalizeBrowserProxy(patch.browser.proxy)
  if (patch.mcp?.kettu) {
    const baseExternal = resolveExternalMcpSettings(current.mcp.kettu.external)
    const kettu: SettingsFile['mcp']['kettu'] = {
      ...current.mcp.kettu,
      off:
        patch.mcp.kettu.off !== undefined ? [...patch.mcp.kettu.off] : [...current.mcp.kettu.off],
      external: patch.mcp.kettu.external
        ? {
            ...baseExternal,
            ...patch.mcp.kettu.external,
          }
        : baseExternal,
    }
    if (patch.mcp.kettu.disabledGroups !== undefined) {
      if (patch.mcp.kettu.disabledGroups.length > 0) {
        kettu.disabledGroups = [...patch.mcp.kettu.disabledGroups]
      } else {
        delete kettu.disabledGroups
      }
    }
    if (patch.mcp.kettu.disabledTools !== undefined) {
      if (patch.mcp.kettu.disabledTools.length > 0) {
        kettu.disabledTools = [...patch.mcp.kettu.disabledTools]
      } else {
        delete kettu.disabledTools
      }
    }
    next.mcp = { kettu }
    cloned.add('mcp')
  }
  if (patch.cli?.agents) {
    const baseCliAgents = resolveCliAgentsSettings(current.cli?.agents)
    next.cli = {
      agents: {
        ...baseCliAgents,
        ...patch.cli.agents,
      },
    }
    cloned.add('cli')
  }
  if (patch.marketplace?.mcp) {
    const marketplace = edit('marketplace')
    const whole = structuredClone(patch.marketplace.mcp)
    marketplace.mcp = own ? whole : settledPluginItems(marketplace.mcp, whole)
  }
  if (patch.marketplace?.skills) {
    const marketplace = edit('marketplace')
    const whole = structuredClone(patch.marketplace.skills)
    marketplace.skills = own ? whole : settledPluginItems(marketplace.skills, whole)
  }
  if (patch.marketplace?.mcpEdit) {
    const marketplace = edit('marketplace')
    marketplace.mcp = editedList(
      marketplace.mcp,
      structuredClone(patch.marketplace.mcpEdit),
      MAX_MARKET_SERVERS,
      'server',
      own,
    )
  }
  if (patch.marketplace?.skillsEdit) {
    const marketplace = edit('marketplace')
    marketplace.skills = editedList(
      marketplace.skills,
      structuredClone(patch.marketplace.skillsEdit),
      MAX_MARKET_SKILLS,
      'skill',
      own,
    )
  }
  if (options.copies !== true && (patch.marketplace?.skills || patch.marketplace?.skillsEdit)) {
    const marketplace = edit('marketplace')
    marketplace.skills = settledCopies(current.marketplace.skills, marketplace.skills)
  }
  if (patch.marketplace?.disabledBuiltinSkills !== undefined) {
    const marketplace = edit('marketplace')
    if (patch.marketplace.disabledBuiltinSkills.length > 0) {
      marketplace.disabledBuiltinSkills = [...patch.marketplace.disabledBuiltinSkills]
    } else {
      delete marketplace.disabledBuiltinSkills
    }
  }
  if (patch.disabledAgents) {
    next.disabledAgents = [...patch.disabledAgents]
    cloned.add('disabledAgents')
  }
  if (patch.agentOrder) {
    next.agentOrder = [...patch.agentOrder]
    cloned.add('agentOrder')
  }
  if (patch.hostWorkspaces !== undefined) {
    next.hostWorkspaces = sanitizeHostWorkspaces(patch.hostWorkspaces)
    cloned.add('hostWorkspaces')
  }
  if (patch.startModes) {
    const startModes = edit('startModes')
    for (const [id, mode] of Object.entries(patch.startModes) as [AgentId, string | null][]) {
      if (mode === null) delete startModes[id]
      else startModes[id] = mode
    }
  }
  if (patch.atLimit) applyAtLimitPatch(edit('atLimit'), patch.atLimit)
  if (patch.agents) {
    const agents = edit('agents')
    for (const harnessId of Object.keys(patch.agents) as HarnessId[]) {
      const change = patch.agents[harnessId]
      const entry = { ...agents[harnessId] }
      if (change?.enabled !== undefined) entry.enabled = change.enabled
      if (change?.uninstalled === true) entry.uninstalled = true
      if (change?.uninstalled === false) delete entry.uninstalled
      if (change?.binaryPath === null) delete entry.binaryPath
      if (change?.configDir === null) delete entry.configDir
      if (change?.hidden === true) entry.hidden = true
      if (change?.hidden === false) delete entry.hidden
      if (change?.autoUpdate === false) entry.autoUpdate = false
      if (change?.autoUpdate === true) delete entry.autoUpdate
      if (change?.permissionModes === true) entry.permissionModes = true
      if (change?.permissionModes === false) delete entry.permissionModes
      if (
        change?.autoCompactThreshold === null ||
        change?.autoCompactThreshold === AGY_AUTO_COMPACT_DEFAULT_PERCENT
      ) {
        delete entry.autoCompactThreshold
      } else if (change?.autoCompactThreshold === false) {
        entry.autoCompactThreshold = false
      } else if (typeof change?.autoCompactThreshold === 'number') {
        entry.autoCompactThreshold = change.autoCompactThreshold
      }
      if (Object.keys(entry).length > 0) agents[harnessId] = entry
      else delete agents[harnessId]
    }
  }
  if (patch.terminal) {
    const terminal = edit('terminal')
    if (patch.terminal.fontSize !== undefined) terminal.fontSize = patch.terminal.fontSize
    if (patch.terminal.fontFamily === null) delete terminal.fontFamily
    else if (patch.terminal.fontFamily !== undefined) {
      terminal.fontFamily = patch.terminal.fontFamily
    }
    if (patch.terminal.shellPath === null) delete terminal.shellPath
    if (patch.terminal.ctrlCopyPaste !== undefined) {
      terminal.ctrlCopyPaste = patch.terminal.ctrlCopyPaste
    }
  }
  if (patch.remote) {
    const remote = edit('remote')
    const {
      enabled,
      name,
      direct,
      terminal,
      relay,
      relayMode,
      officialRelay,
      communityRelay,
      relayOrder,
      webhookRelayId,
      relayRegions,
      relayPreference,
      autoUpdateSshDaemons,
      ownRelayEnabled,
      discoverable,
      webRemoteAdmin,
      preventSleep,
      allowUserForwards,
      allowLanForwards,
      inbox,
    } = patch.remote
    if (enabled !== undefined) remote.enabled = enabled
    if (name !== undefined) remote.name = name
    if (terminal !== undefined) remote.terminal = terminal
    if (autoUpdateSshDaemons !== undefined) {
      remote.autoUpdateSshDaemons = autoUpdateSshDaemons
    }
    if (relayMode !== undefined) remote.relayMode = relayMode
    if (officialRelay !== undefined) remote.officialRelay = officialRelay
    if (communityRelay !== undefined) remote.communityRelay = communityRelay
    if (relay !== undefined) {
      if (typeof relay === 'boolean') {
        if (officialRelay === undefined && communityRelay === undefined) {
          if (!relay) {
            remote.officialRelay = false
            remote.communityRelay = false
          } else if (!remote.officialRelay && !remote.communityRelay) {
            remote.communityRelay = true
          }
        }
      } else {
        // Legacy choice patches from older clients switch between the three modes.
        if (relay === 'own' && remote.ownRelays.length === 0) {
          throw new SettingsError(t('settings.ownRelayUnset'))
        }
        if (relay === 'kettu') {
          if (!remote.officialRelay) remote.communityRelay = true
          for (const entry of remote.ownRelays) entry.enabled = false
        } else if (relay === 'own') {
          remote.officialRelay = false
          remote.communityRelay = false
          if (!remote.ownRelays.some((entry) => entry.enabled) && remote.ownRelays[0]) {
            remote.ownRelays[0].enabled = true
          }
        } else {
          remote.officialRelay = false
          remote.communityRelay = false
          for (const entry of remote.ownRelays) entry.enabled = false
        }
      }
    }
    if (relayRegions !== undefined) {
      remote.relayRegions = relayRegions === null ? null : normalizeRelayRegions(relayRegions)
    }
    if (relayPreference !== undefined) {
      remote.relayPreference = serializeRelayPreference(parseRelayPreference(relayPreference))
    }
    if (ownRelayEnabled !== undefined) {
      // Only a saved self-hosted relay that passed its check has an address to turn on.
      if (ownRelayEnabled && remote.ownRelays.length === 0) {
        throw new SettingsError(t('settings.ownRelayUnset'))
      }
      if (ownRelayEnabled) {
        if (!remote.ownRelays.some((entry) => entry.enabled) && remote.ownRelays[0]) {
          remote.ownRelays[0].enabled = true
        }
      } else {
        for (const entry of remote.ownRelays) entry.enabled = false
      }
    }
    if (relayOrder !== undefined) {
      remote.relayOrder = normalizeRelayOrder(relayOrder, remote.ownRelays)
    }
    if (webhookRelayId !== undefined) {
      remote.webhookRelayId = webhookRelayId
    }
    if (discoverable !== undefined) remote.discoverable = discoverable
    if (webRemoteAdmin !== undefined) remote.webRemoteAdmin = webRemoteAdmin
    if (preventSleep !== undefined) remote.preventSleep = preventSleep
    if (allowUserForwards !== undefined) remote.allowUserForwards = allowUserForwards
    if (allowLanForwards !== undefined) remote.allowLanForwards = allowLanForwards
    if (inbox !== undefined) {
      if (inbox.dir !== undefined) remote.inbox.dir = inbox.dir
      if (inbox.requireConfirm !== undefined) {
        remote.inbox.requireConfirm = inbox.requireConfirm
      }
      if (inbox.minFreeBytes !== undefined) remote.inbox.minFreeBytes = inbox.minFreeBytes
    }
    if (direct?.enabled !== undefined) remote.direct.enabled = direct.enabled
    if (direct?.web !== undefined) remote.direct.web = direct.web
    if (direct?.port !== undefined) remote.direct.port = direct.port
    if (direct?.addresses) {
      remote.direct.addresses = direct.addresses.map(({ host, port }) => ({ host, port }))
    }
    if (direct?.listen !== undefined) remote.direct.listen = readListen(direct.listen)
    syncLegacyRelayFields(remote)
  }
  holdForRemote(next, edit)
  return next
}

/**
 * Gives direct connections their port the first time they or remote access are on, since a host
 * not signed in holds them on, from `pick`, and keeps it after; unchanged settings come back as
 * they are.
 */
export function withDirectPort(current: SettingsFile, pick: () => number): SettingsFile {
  const { direct, enabled } = current.remote
  if (!(direct.enabled || enabled) || direct.port !== null) return current
  const next = structuredClone(current)
  next.remote.direct.port = pick()
  return next
}

export function withAgentBinary(
  current: SettingsFile,
  harnessId: HarnessId,
  binaryPath: string,
): SettingsFile {
  const next = structuredClone(current)
  const entry = { ...next.agents[harnessId], binaryPath }
  if (entry.uninstalled) {
    delete entry.uninstalled
    entry.enabled = true
  }
  next.agents[harnessId] = entry
  return next
}

/** An agent's name as stored: trimmed, and within `AGENT_NAME_CHARS`. */
export function agentName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  const control = [...name].some((char) => char.charCodeAt(0) < 0x20)
  if (name.length === 0 || [...name].length > AGENT_NAME_CHARS || control) {
    throw new SettingsError(t('settings.agentName', { max: AGENT_NAME_CHARS }))
  }
  return name
}

/** Adds an agent. The caller checked that no other agent has the folder. */
export function withAddedAgent(current: SettingsFile, agent: AddedAgent): SettingsFile {
  if (isDefaultAgent(agent.id) || !MULTI_AGENT_HARNESSES.includes(harnessOf(agent.id))) {
    throw new SettingsError(`"${agent.id}" is not an agent that can be added`)
  }
  if (current.addedAgents.some((other) => other.id === agent.id)) {
    throw new SettingsError(`The agent "${agent.id}" exists already`)
  }
  const next = structuredClone(current)
  const sharedConfig = harnessOf(agent.id) === 'antigravity' && agent.sharedConfig === true
  next.addedAgents.push({
    id: agent.id,
    name: agentName(agent.name),
    configDir: agent.configDir,
    created: agent.created,
    color: agent.color ?? nextAgentColor(current.addedAgents),
    ...(sharedConfig ? { sharedConfig: true } : {}),
  })
  return next
}

/** Toggles whether an added Antigravity agent links `~/.gemini/config`. */
export function withAgentSharedConfig(
  current: SettingsFile,
  agentId: unknown,
  sharedConfig: unknown,
): SettingsFile {
  const index = current.addedAgents.findIndex((agent) => agent.id === agentId)
  if (index < 0) throw new SettingsError(`No added agent "${String(agentId)}"`)
  if (harnessOf(current.addedAgents[index]!.id) !== 'antigravity') {
    throw new SettingsError(`Agent "${String(agentId)}" does not support shared config`)
  }
  if (typeof sharedConfig !== 'boolean') {
    throw new SettingsError('"sharedConfig" must be a boolean')
  }
  const next = structuredClone(current)
  const entry = { ...next.addedAgents[index]! }
  if (sharedConfig) entry.sharedConfig = true
  else delete entry.sharedConfig
  next.addedAgents[index] = entry
  return next
}

/**
 * Adds the default agents of the harnesses whose own program a host's first start found, in
 * catalog order, which starts with Claude Code, Codex, OpenCode and Pi, and records the first
 * start as done; it does nothing once it is. A harness that was added or removed before is left as
 * it is. With no default agent chosen, the first one added stands in as the last used one, so New
 * session can start at once.
 */
export function withFirstStart(current: SettingsFile, found: unknown): SettingsFile {
  if (current.initialSetup.done) return current
  const wanted = new Set<unknown>(Array.isArray(found) ? found : [])
  const next = structuredClone(current)
  const added = HARNESS_IDS.filter(
    (id) =>
      wanted.has(id) &&
      !AUTO_AGENT_HARNESSES.includes(id) &&
      !isRetiredHarness(id) &&
      next.agents[id]?.enabled === undefined,
  )
  for (const id of added) next.agents[id] = { ...next.agents[id], enabled: true }
  if (added.length > 0 && startingAgent(next.general) === null) {
    next.general.lastUsedAgent = added[0]!
  }
  next.initialSetup = { done: true }
  return next
}

/** Records the agent the user last started or switched a session to, from the agent host's word. */
export function withUsedAgent(current: SettingsFile, agentId: unknown): SettingsFile {
  if (!isAgentId(agentId) || current.general.lastUsedAgent === agentId) return current
  return { ...current, general: { ...current.general, lastUsedAgent: agentId } }
}

/** 重命名智能体：同时支持默认智能体（写入 agents[harnessId].name）与新增智能体（写入 addedAgents）。 */
export function withRenamedAgent(
  current: SettingsFile,
  agentId: AgentId,
  name: string,
): SettingsFile {
  const nextName = agentName(name)
  if (isDefaultAgent(agentId)) {
    const next = structuredClone(current)
    next.agents[agentId] = { ...next.agents[agentId], name: nextName }
    return next
  }
  const index = current.addedAgents.findIndex((agent) => agent.id === agentId)
  if (index < 0) throw new SettingsError(`No added agent "${agentId}"`)
  const next = structuredClone(current)
  next.addedAgents[index] = { ...next.addedAgents[index]!, name: nextName }
  return next
}

/** Sets an added agent's dot from untrusted arguments. */
export function withAgentColor(
  current: SettingsFile,
  agentId: unknown,
  color: unknown,
): SettingsFile {
  const index = current.addedAgents.findIndex((agent) => agent.id === agentId)
  if (index < 0) throw new SettingsError(`No added agent "${String(agentId)}"`)
  if (!isAgentColor(color)) throw new SettingsError(`Unknown agent color "${String(color)}"`)
  const next = structuredClone(current)
  next.addedAgents[index] = { ...next.addedAgents[index]!, color }
  return next
}

/** Points a created agent at the folder it was moved to. */
export function withMovedAgent(
  current: SettingsFile,
  agentId: AgentId,
  configDir: string,
): SettingsFile {
  const index = current.addedAgents.findIndex((agent) => agent.id === agentId)
  if (index < 0) throw new SettingsError(`No added agent "${agentId}"`)
  const next = structuredClone(current)
  next.addedAgents[index] = { ...next.addedAgents[index]!, configDir }
  return next
}

/** Unregisters an agent without changing its harness installation or external configuration. */ export function withoutAgent(
  current: SettingsFile,
  agentId: AgentId,
): SettingsFile {
  const defaultAgent = isHarnessId(agentId)
  const registered =
    defaultAgent &&
    (current.agents[agentId]?.enabled === true ||
      (AUTO_AGENT_HARNESSES.includes(agentId) && current.agents[agentId]?.enabled !== false))
  if (defaultAgent ? !registered : !current.addedAgents.some((agent) => agent.id === agentId)) {
    throw new SettingsError(`No ${defaultAgent ? 'registered' : 'added'} agent "${agentId}"`)
  }
  const next = structuredClone(current)
  if (defaultAgent) {
    // 移除默认智能体时清理自定义展示名，但保留可执行路径等 Harness 级配置。
    const entry = { ...next.agents[agentId], enabled: false }
    delete entry.name
    next.agents[agentId] = entry
  } else {
    next.addedAgents = next.addedAgents.filter((agent) => agent.id !== agentId)
  }
  next.mcp.kettu.off = next.mcp.kettu.off.filter((id) => id !== agentId)
  for (const item of [...next.marketplace.mcp, ...next.marketplace.skills]) {
    if (item.agents !== 'all') item.agents = item.agents.filter((id) => id !== agentId)
  }
  next.disabledAgents = next.disabledAgents.filter((id) => id !== agentId)
  next.agentOrder = next.agentOrder.filter((id) => id !== agentId)
  delete next.agentProxies[agentId]
  delete next.startModes[agentId]
  removeAgentFromAtLimit(next.atLimit, agentId)
  if (next.general.defaultAgent === agentId) next.general.defaultAgent = null
  if (
    next.general.thinkingTranslationModel.mode === 'pinned' &&
    next.general.thinkingTranslationModel.agentId === agentId
  ) {
    next.general.thinkingTranslationModel = { mode: 'follow' }
  }
  if (
    next.workflow.defaultStepAgent.mode === 'pinned' &&
    next.workflow.defaultStepAgent.agentId === agentId
  ) {
    next.workflow.defaultStepAgent = { ...DEFAULT_WORKFLOW_STEP_AGENT }
  }
  if (next.workflow.customModels && agentId in next.workflow.customModels) {
    delete next.workflow.customModels[agentId]
  }
  if (next.workflow.customModelTiers) {
    const prefix = `${agentId}:`
    for (const key of Object.keys(next.workflow.customModelTiers)) {
      if (key.startsWith(prefix)) delete next.workflow.customModelTiers[key]
    }
  }
  return next
}

export function withShellPath(current: SettingsFile, shellPath: string): SettingsFile {
  const next = structuredClone(current)
  next.terminal.shellPath = shellPath
  return next
}

/** 设置或清除主机流式文件收件箱自定义目录（null 表示回退默认 `~/Downloads/Kettu Drop`）。 */
export function withInboxDir(current: SettingsFile, dir: string | null): SettingsFile {
  const problem = isInboxDir(dir, 'remote.inbox.dir')
  if (problem) throw new SettingsError(problem)
  const next = structuredClone(current)
  next.remote.inbox.dir = dir
  return next
}

export interface LoadedSettings {
  settings: SettingsFile
  /** What was wrong with the file; any problem means it is quarantined before it is rewritten. */
  problems: string[]
  /** A file written by a newer version: used for this run but never overwritten. */
  readOnly: boolean
}

/**
 * Reads a parsed settings.json leniently: missing keys take their defaults, invalid values are
 * reported and replaced by defaults, unknown keys are ignored.
 */
export function parseSettingsFile(raw: unknown): LoadedSettings {
  const settings = structuredClone(DEFAULT_SETTINGS)
  if (!isRecord(raw))
    return { settings, problems: ['The file is not a JSON object'], readOnly: false }
  const version = raw.version
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { settings, problems: ['"version" is missing or invalid'], readOnly: false }
  }
  const problems: string[] = []
  if (raw.agentRegistrationVersion !== undefined && raw.agentRegistrationVersion !== 1) {
    problems.push('"agentRegistrationVersion" must be 1')
  }
  if (raw.remoteDirectVersion !== undefined && raw.remoteDirectVersion !== 1) {
    problems.push('"remoteDirectVersion" must be 1')
  }
  if (raw.startedSessionsLimitsVersion !== undefined && raw.startedSessionsLimitsVersion !== 1) {
    problems.push('"startedSessionsLimitsVersion" must be 1')
  }
  if (raw.usageLogsVersion !== undefined && raw.usageLogsVersion !== 1) {
    problems.push('"usageLogsVersion" must be 1')
  }
  if (Array.isArray(raw.projectMoves)) {
    settings.projectMoves = raw.projectMoves.filter((id) => typeof id === 'string')
  }
  for (const section of FIELD_SECTIONS) {
    const value = raw[section]
    if (value === undefined) continue
    if (!isRecord(value)) {
      problems.push(`"${section}" must be an object`)
      continue
    }
    const fields: Record<string, Check> = SECTION_FIELDS[section]
    const target = settings[section] as Record<string, unknown>
    for (const [key, check] of Object.entries(fields)) {
      if (!(key in value)) continue
      if (section === 'appearance' && TOOLBAR_APPEARANCE_KEYS.has(key)) continue
      if (section === 'shortcuts' && key === 'overrides') {
        target[key] = readShortcutOverrides(value[key], problems)
        continue
      }
      if (section === 'shortcuts' && (key === 'toggleWindow' || key === 'captureArea')) {
        const problem = isOptionalGlobalShortcut(value[key], `shortcuts.${key}`)
        if (problem) problems.push(problem)
        else target[key] = sanitizeToggleWindowShortcut(value[key])
        continue
      }
      if (section === 'browser' && key === 'proxy') {
        // Keep legacy on-disk SOCKS-with-credentials or path/query/fragment URLs so Settings can
        // surface an inline validation error instead of quarantining settings.json.
        const problem = checkBrowserProxy(value[key], 'browser.proxy', {
          rejectSocksCredentials: false,
          rejectPathQueryFragment: false,
        })
        if (problem) problems.push(problem)
        else target[key] = normalizeBrowserProxy(value[key] as BrowserProxySettings)
        continue
      }
      const lenient = normalizeLenientSettingField(section, key, value[key])
      if (lenient.handled) {
        target[key] = lenient.value
        continue
      }
      const problem = check(value[key], `${section}.${key}`)
      if (problem) problems.push(problem)
      else target[key] = value[key]
    }
    if (section === 'appearance') {
      const hasAnyToolbar =
        'toolbarLeft' in value || 'toolbarRight' in value || 'toolbarHidden' in value
      if (hasAnyToolbar) {
        if ('toolbarLeft' in value && !Array.isArray(value.toolbarLeft)) {
          problems.push('"appearance.toolbarLeft" must be an array')
        }
        if ('toolbarRight' in value && !Array.isArray(value.toolbarRight)) {
          problems.push('"appearance.toolbarRight" must be an array')
        }
        if ('toolbarHidden' in value && !Array.isArray(value.toolbarHidden)) {
          problems.push('"appearance.toolbarHidden" must be an array')
        }
        Object.assign(
          settings.appearance,
          normalizeToolbarSettings(value.toolbarLeft, value.toolbarRight, value.toolbarHidden),
        )
      }
    }
  }
  settings.appearance.trayIconStyle =
    settings.appearance.trayIconStyle === null
      ? null
      : (normalizeTrayIconStyle(settings.appearance.trayIconStyle) ?? null)
  settings.appearance.trayIconColor =
    normalizeTrayIconColor(settings.appearance.trayIconColor) ?? DEFAULT_TRAY_ICON_COLOR
  settings.notifications.sounds = normalizeNotificationSounds(settings.notifications.sounds)
  if (settings.computerUse.blockedApps.length > 0 && settings.computerUse.allowedApps.length > 0) {
    settings.computerUse.allowedApps = settings.computerUse.allowedApps.filter(
      (app) =>
        !settings.computerUse.blockedApps.some((blocked) => sameComputerAppId(blocked.id, app.id)),
    )
  }
  if (raw.agents !== undefined) {
    if (!isRecord(raw.agents)) problems.push('"agents" must be an object')
    else {
      for (const harnessId of HARNESS_IDS) {
        const entry = raw.agents[harnessId]
        if (entry === undefined) continue
        if (!isRecord(entry)) {
          problems.push(`"agents.${harnessId}" must be an object`)
          continue
        }
        // `cli`, the choice of a bundled CLI that no longer exists, is ignored like any unknown key.
        const stored: NonNullable<SettingsFile['agents'][HarnessId]> = {}
        if (entry.name !== undefined) {
          try {
            stored.name = agentName(entry.name)
          } catch (error) {
            problems.push(`"agents.${harnessId}.name": ${(error as Error).message}`)
          }
        }
        if (entry.binaryPath !== undefined) {
          const problem = checkStoredPath(entry.binaryPath, `agents.${harnessId}.binaryPath`)
          if (problem) problems.push(problem)
          else stored.binaryPath = entry.binaryPath as string
        }
        if (entry.configDir !== undefined) {
          const problem = !CONFIG_VARIABLES[harnessId]
            ? `"agents.${harnessId}" has no configuration folder of its own`
            : checkStoredPath(entry.configDir, `agents.${harnessId}.configDir`)
          if (problem) problems.push(problem)
          else stored.configDir = entry.configDir as string
        }
        if (entry.enabled !== undefined) {
          const problem = isBoolean(entry.enabled, `agents.${harnessId}.enabled`)
          if (problem) problems.push(problem)
          else stored.enabled = entry.enabled as boolean
        }
        if (entry.hidden !== undefined) {
          const problem = isBoolean(entry.hidden, `agents.${harnessId}.hidden`)
          if (problem) problems.push(problem)
          else if (entry.hidden) stored.hidden = true
        }
        if (entry.uninstalled !== undefined) {
          const problem = isBoolean(entry.uninstalled, `agents.${harnessId}.uninstalled`)
          if (problem) problems.push(problem)
          else if (entry.uninstalled) stored.uninstalled = true
        }
        if (entry.autoUpdate !== undefined) {
          const problem = isBoolean(entry.autoUpdate, `agents.${harnessId}.autoUpdate`)
          if (problem) problems.push(problem)
          else if (entry.autoUpdate === false) stored.autoUpdate = false
        }
        if (entry.permissionModes !== undefined) {
          const problem = !takesOptionalPermissionModes(harnessId)
            ? `"agents.${harnessId}" has no optional permission modes`
            : isBoolean(entry.permissionModes, `agents.${harnessId}.permissionModes`)
          if (problem) problems.push(problem)
          else if (entry.permissionModes === true) stored.permissionModes = true
        }
        if (entry.autoCompactThreshold !== undefined) {
          const problem = !takesKettuAutoCompact(harnessId)
            ? `"agents.${harnessId}" has no Kettu auto-compact threshold`
            : isAgyAutoCompactThreshold(entry.autoCompactThreshold)
              ? null
              : `"agents.${harnessId}.autoCompactThreshold" must be false or a whole percent from ${AGY_AUTO_COMPACT_SPEC.min} to ${AGY_AUTO_COMPACT_SPEC.max}`
          if (problem) problems.push(problem)
          else if (entry.autoCompactThreshold !== AGY_AUTO_COMPACT_DEFAULT_PERCENT) {
            stored.autoCompactThreshold = entry.autoCompactThreshold as number | false
          }
        }
        if (Object.keys(stored).length > 0) settings.agents[harnessId] = stored
      }
    }
  }
  if (raw.initialSetup !== undefined) {
    settings.initialSetup = readInitialSetup(raw.initialSetup, problems)
  }
  if (raw.addedAgents !== undefined) {
    if (!Array.isArray(raw.addedAgents)) problems.push('"addedAgents" must be an array')
    else settings.addedAgents = readAddedAgents(raw.addedAgents, problems)
  }
  if (raw.proxy !== undefined) {
    // Keep legacy on-disk SOCKS-with-credentials or path/query/fragment URLs so the daemon can
    // start directly with a clear warning and Settings can guide the user to fix or clear it.
    const problem = checkProxy(raw.proxy, 'proxy', {
      rejectSocksCredentials: false,
      rejectPathQueryFragment: false,
    })
    if (problem) problems.push(problem)
    else settings.proxy = normalizeProxy(raw.proxy as ProxySettings)
  }
  if (raw.agentProxies !== undefined) {
    settings.agentProxies = readAgentProxies(raw.agentProxies, problems)
  }
  if (raw.mcp !== undefined) {
    if (!isRecord(raw.mcp)) problems.push('"mcp" must be an object')
    else settings.mcp = readMcp(raw.mcp)
  }
  if (raw.cli !== undefined) {
    if (!isRecord(raw.cli)) problems.push('"cli" must be an object')
    else settings.cli = readCli(raw.cli)
  }
  if (raw.marketplace !== undefined) {
    settings.marketplace = readMarketplace(raw.marketplace, problems)
  }
  if (raw.disabledAgents !== undefined) {
    if (!Array.isArray(raw.disabledAgents)) problems.push('"disabledAgents" must be an array')
    else settings.disabledAgents = readAgentIds(raw.disabledAgents)
  }
  if (raw.agentOrder !== undefined) {
    if (!Array.isArray(raw.agentOrder)) problems.push('"agentOrder" must be an array')
    else settings.agentOrder = readAgentIds(raw.agentOrder)
  }
  if (raw.hostWorkspaces !== undefined) {
    if (!Array.isArray(raw.hostWorkspaces)) problems.push('"hostWorkspaces" must be an array')
    else settings.hostWorkspaces = sanitizeHostWorkspaces(raw.hostWorkspaces)
  }
  if (raw.startModes !== undefined) settings.startModes = readStartModes(raw.startModes, problems)
  if (raw.atLimit !== undefined) settings.atLimit = readAtLimit(raw.atLimit, problems)
  if (raw.remote !== undefined) {
    if (!isRecord(raw.remote)) problems.push('"remote" must be an object')
    else settings.remote = readRemote(raw.remote, problems)
  }
  if (raw.terminal !== undefined) {
    if (!isRecord(raw.terminal)) problems.push('"terminal" must be an object')
    else {
      const { fontSize, fontFamily, shellPath, ctrlCopyPaste } = raw.terminal
      if (fontSize !== undefined) {
        const problem = isTerminalFontSizeChoice(fontSize, 'terminal.fontSize')
        if (problem) problems.push(problem)
        else settings.terminal.fontSize = fontSize as SettingsFile['terminal']['fontSize']
      }
      if (fontFamily !== undefined) {
        const problem = checkFontFamily(fontFamily, 'terminal.fontFamily')
        if (problem) problems.push(problem)
        else settings.terminal.fontFamily = fontFamily as string
      }
      if (shellPath !== undefined) {
        const problem = checkStoredPath(shellPath, 'terminal.shellPath')
        if (problem) problems.push(problem)
        else settings.terminal.shellPath = shellPath as string
      }
      if (ctrlCopyPaste !== undefined) {
        const problem = isBoolean(ctrlCopyPaste, 'terminal.ctrlCopyPaste')
        if (problem) problems.push(problem)
        else settings.terminal.ctrlCopyPaste = ctrlCopyPaste as boolean
      }
    }
  }
  holdForRemote(settings)
  return { settings, problems, readOnly: version > SETTINGS_VERSION }
}

/** Reads the added agents, dropping each that is invalid or repeats an id or a folder. */
function readInitialSetup(raw: unknown, problems: string[]): SettingsFile['initialSetup'] {
  const setup: SettingsFile['initialSetup'] = { done: false }
  if (!isRecord(raw)) {
    problems.push('"initialSetup" must be an object')
    return setup
  }
  if (raw.done !== undefined) {
    const problem = isBoolean(raw.done, 'initialSetup.done')
    if (problem) problems.push(problem)
    else setup.done = raw.done as boolean
  }
  return setup
}

function readAddedAgents(list: unknown[], problems: string[]): AddedAgent[] {
  const agents: AddedAgent[] = []
  for (const [index, entry] of list.entries()) {
    const path = `addedAgents[${index}]`
    if (!isRecord(entry)) {
      problems.push(`"${path}" must be an object`)
      continue
    }
    const { id, name, configDir, created } = entry
    if (!isAgentId(id) || isDefaultAgent(id)) {
      problems.push(`"${path}.id" must be an added agent's id`)
      continue
    }
    let stored: string
    try {
      stored = agentName(name)
    } catch (error) {
      problems.push(`"${path}.name": ${(error as Error).message}`)
      continue
    }
    const problem =
      checkStoredPath(configDir, `${path}.configDir`) ?? isBoolean(created, `${path}.created`)
    if (problem) {
      problems.push(problem)
      continue
    }
    if (agents.some((other) => other.id === id || other.configDir === configDir)) {
      problems.push(`"${path}" repeats another agent's id or folder`)
      continue
    }
    // A file from before colors, or a color this version does not know, gets the color the
    // agent's place showed, kept from then on so removing an agent above it changes nothing.
    const color = isAgentColor(entry.color)
      ? entry.color
      : AGENT_COLORS[agents.length % AGENT_COLORS.length]!
    let sharedConfig = false
    if (entry.sharedConfig !== undefined) {
      if (typeof entry.sharedConfig !== 'boolean') {
        problems.push(`"${path}.sharedConfig" must be a boolean`)
      } else if (harnessOf(id) === 'antigravity') {
        sharedConfig = entry.sharedConfig
      }
    }
    agents.push({
      id,
      name: stored,
      configDir: configDir as string,
      created: created as boolean,
      color,
      ...(sharedConfig ? { sharedConfig: true } : {}),
    })
  }
  return agents
}

/** Reads the remote section, keeping each valid value and each valid address of the owner's. */
function readRemote(raw: Record<string, unknown>, problems: string[]): SettingsFile['remote'] {
  const remote = structuredClone(DEFAULT_SETTINGS.remote)
  const read = (value: unknown, path: string, check: Check, keep: () => void): void => {
    if (value === undefined) return
    const problem = check(value, path)
    if (problem) problems.push(problem)
    else keep()
  }
  read(raw.enabled, 'remote.enabled', isBoolean, () => (remote.enabled = raw.enabled as boolean))
  read(raw.name, 'remote.name', isHostName, () => (remote.name = raw.name as string | null))
  read(raw.terminal, 'remote.terminal', isBoolean, () => {
    remote.terminal = raw.terminal as boolean
  })
  let legacyChoice: RelayChoice | null = null
  if (typeof raw.relay === 'boolean') remote.relay = raw.relay
  else
    read(raw.relay, 'remote.relay', oneOf(...RELAY_CHOICES), () => {
      legacyChoice = raw.relay as RelayChoice
      remote.relay = legacyChoice === 'kettu'
    })
  const hasExplicitPoolToggles = raw.officialRelay !== undefined || raw.communityRelay !== undefined
  if (hasExplicitPoolToggles) {
    read(raw.officialRelay, 'remote.officialRelay', isBoolean, () => {
      remote.officialRelay = raw.officialRelay as boolean
    })
    read(raw.communityRelay, 'remote.communityRelay', isBoolean, () => {
      remote.communityRelay = raw.communityRelay as boolean
    })
  } else {
    // Migrate legacy `relay` boolean/choice into `communityRelay` (`officialRelay` defaults off).
    remote.officialRelay = false
    remote.communityRelay = remote.relay
  }
  read(raw.relayRegions, 'remote.relayRegions', checkRelayRegions, () => {
    remote.relayRegions =
      raw.relayRegions === null ? null : normalizeRelayRegions(raw.relayRegions as string[])
  })
  read(raw.relayPreference, 'remote.relayPreference', checkRelayPreference, () => {
    remote.relayPreference = serializeRelayPreference(parseRelayPreference(raw.relayPreference))
  })
  read(raw.autoUpdateSshDaemons, 'remote.autoUpdateSshDaemons', isBoolean, () => {
    remote.autoUpdateSshDaemons = raw.autoUpdateSshDaemons as boolean
  })
  read(raw.ownRelay, 'remote.ownRelay', isOwnRelaySettings, () => {
    remote.ownRelay = raw.ownRelay as OwnRelaySettings | null
  })
  if (raw.ownRelayEnabled !== undefined) {
    read(raw.ownRelayEnabled, 'remote.ownRelayEnabled', isBoolean, () => {
      remote.ownRelayEnabled = raw.ownRelayEnabled as boolean
    })
  } else if (legacyChoice === 'own') {
    remote.ownRelayEnabled = true
  }
  // Without an address the own relay cannot be used.
  if (remote.ownRelayEnabled && !remote.ownRelay) remote.ownRelayEnabled = false
  if (raw.ownRelays !== undefined) {
    if (!Array.isArray(raw.ownRelays)) {
      problems.push('"remote.ownRelays" must be an array')
    } else {
      const parsedOwnRelays: OwnRelayConfig[] = []
      const seenIds = new Set<string>()
      const seenUrls = new Set<string>()
      let enabledCount = 0
      for (const [index, entry] of raw.ownRelays.entries()) {
        const entryPath = `remote.ownRelays[${index}]`
        if (!isRecord(entry)) {
          problems.push(`"${entryPath}" must be an object`)
          continue
        }
        const { id, name, url, pin, enabled } = entry
        if (!isOwnRelayId(id)) {
          problems.push(`"${entryPath}.id" must be a valid relay identifier`)
          continue
        }
        if (typeof url !== 'string' || ownRelayProblem(url) !== null) {
          problems.push(`"${entryPath}.url" must be a valid self-hosted relay origin`)
          continue
        }
        const normalizedName = normalizeOwnRelayName(name)
        if (normalizedName === 'invalid') {
          problems.push(`"${entryPath}.name" is invalid`)
          continue
        }
        if (pin !== null && pin !== undefined && (!isRelayPin(pin) || !url.startsWith('https:'))) {
          problems.push(`"${entryPath}.pin" must be a certificate pin or null`)
          continue
        }
        if (typeof enabled !== 'boolean') {
          problems.push(`"${entryPath}.enabled" must be a boolean`)
          continue
        }
        if (seenIds.has(id) || seenUrls.has(url)) {
          problems.push(`"${entryPath}" duplicates an existing self-hosted relay`)
          continue
        }
        if (parsedOwnRelays.length >= MAX_SAVED_OWN_RELAYS) {
          problems.push(
            `"${entryPath}" exceeds the maximum of ${MAX_SAVED_OWN_RELAYS} saved relays`,
          )
          continue
        }
        let effectiveEnabled = enabled
        if (effectiveEnabled) {
          if (enabledCount >= MAX_ENABLED_OWN_RELAYS) {
            problems.push(
              `"${entryPath}" exceeds the maximum of ${MAX_ENABLED_OWN_RELAYS} enabled relays`,
            )
            effectiveEnabled = false
          } else {
            enabledCount++
          }
        }
        seenIds.add(id)
        seenUrls.add(url)
        parsedOwnRelays.push({
          id,
          name: normalizedName,
          url,
          pin: (pin as string | null | undefined) ?? null,
          enabled: effectiveEnabled,
        })
      }
      remote.ownRelays = parsedOwnRelays
    }
  } else if (remote.ownRelay) {
    // Migrate legacy single `ownRelay` under id `'default'`.
    remote.ownRelays = [
      {
        id: 'default',
        name: null,
        url: remote.ownRelay.url,
        pin: remote.ownRelay.pin,
        enabled: remote.ownRelayEnabled,
      },
    ]
  }
  if (raw.relayMode !== undefined) {
    if (isRelayRoutingMode(raw.relayMode)) {
      remote.relayMode = raw.relayMode
    } else {
      problems.push('"remote.relayMode" must be "priority" or "auto"')
    }
  } else {
    // Legacy migrated dual-relay configs (both cloud + own active) default to `'auto'` to preserve behavior.
    const cloudActive = remote.officialRelay || remote.communityRelay
    const ownActive = remote.ownRelays.some((entry) => entry.enabled)
    remote.relayMode = cloudActive && ownActive ? 'auto' : 'priority'
  }
  if (raw.relayOrder !== undefined) {
    if (!Array.isArray(raw.relayOrder)) {
      problems.push('"remote.relayOrder" must be an array')
    } else {
      remote.relayOrder = normalizeRelayOrder(
        raw.relayOrder.filter((slot): slot is string => typeof slot === 'string'),
        remote.ownRelays,
      )
    }
  }
  if (raw.webhookRelayId !== undefined) {
    if (raw.webhookRelayId === null || isOwnRelayId(raw.webhookRelayId)) {
      remote.webhookRelayId = raw.webhookRelayId
    } else {
      problems.push('"remote.webhookRelayId" must be a valid self-hosted relay id or null')
    }
  }
  syncLegacyRelayFields(remote)
  read(
    raw.discoverable,
    'remote.discoverable',
    isBoolean,
    () => (remote.discoverable = raw.discoverable as boolean),
  )
  read(
    raw.webRemoteAdmin,
    'remote.webRemoteAdmin',
    isBoolean,
    () => (remote.webRemoteAdmin = raw.webRemoteAdmin as boolean),
  )
  read(
    raw.preventSleep,
    'remote.preventSleep',
    oneOf(...REMOTE_PREVENT_SLEEP_MODES),
    () => (remote.preventSleep = raw.preventSleep as RemotePreventSleep),
  )
  read(
    raw.allowUserForwards,
    'remote.allowUserForwards',
    isBoolean,
    () => (remote.allowUserForwards = raw.allowUserForwards as boolean),
  )
  read(
    raw.allowLanForwards,
    'remote.allowLanForwards',
    isBoolean,
    () => (remote.allowLanForwards = raw.allowLanForwards as boolean),
  )
  if (raw.inbox !== undefined) {
    if (!isRecord(raw.inbox)) {
      problems.push('"remote.inbox" must be an object')
    } else {
      const inbox = raw.inbox
      read(inbox.dir, 'remote.inbox.dir', isInboxDir, () => {
        remote.inbox.dir = inbox.dir as string | null
      })
      read(inbox.requireConfirm, 'remote.inbox.requireConfirm', isBoolean, () => {
        remote.inbox.requireConfirm = inbox.requireConfirm as boolean
      })
      read(inbox.minFreeBytes, 'remote.inbox.minFreeBytes', isInboxMinFreeBytes, () => {
        remote.inbox.minFreeBytes = inbox.minFreeBytes as number
      })
    }
  }
  const direct = raw.direct
  if (direct === undefined) return remote
  if (!isRecord(direct)) {
    problems.push('"remote.direct" must be an object')
    return remote
  }
  read(direct.enabled, 'remote.direct.enabled', isBoolean, () => {
    remote.direct.enabled = direct.enabled as boolean
  })
  read(direct.web, 'remote.direct.web', isBoolean, () => {
    remote.direct.web = direct.web as boolean
  })
  const isStoredPort: Check = (value, path) =>
    value === null || isPort(value) ? null : `"${path}" must be a port from 1 to 65535 or null`
  read(direct.port, 'remote.direct.port', isStoredPort, () => {
    remote.direct.port = direct.port as number | null
  })
  remote.direct.listen = readListen(direct.listen)
  if (direct.listen !== undefined && typeof checkListen(direct.listen) === 'string') {
    problems.push(`"remote.direct.listen" ${checkListen(direct.listen) as string}`)
  }
  if (direct.addresses === undefined) return remote
  if (!Array.isArray(direct.addresses)) {
    problems.push('"remote.direct.addresses" must be an array')
    return remote
  }
  const addresses: DirectAddress[] = []
  const seen = new Set<string>()
  for (const [index, entry] of direct.addresses.entries()) {
    const path = `remote.direct.addresses[${index}]`
    const address = parseDirectAddress(entry)
    if (!address) problems.push(`"${path}" ${ADDRESS_PROBLEM}`)
    else if (seen.has(addressKey(address))) problems.push(`"${path}" repeats another address`)
    else if (addresses.length === MAX_OWN_ADDRESSES) {
      problems.push(`"${path}" is beyond the ${MAX_OWN_ADDRESSES} addresses kept`)
    } else {
      seen.add(addressKey(address))
      addresses.push(address)
    }
  }
  remote.direct.addresses = addresses
  return remote
}

/** Reads a list of agents leniently: an unknown or repeated id is dropped and the rest kept. */
function readAgentIds(list: readonly unknown[]): AgentId[] {
  const ids: AgentId[] = []
  for (const id of list) {
    if (isAgentId(id) && !ids.includes(id)) ids.push(id)
  }
  return ids
}

function readExternalMcp(raw: unknown): ExternalMcpSettings {
  if (!isRecord(raw)) return { ...DEFAULT_EXTERNAL_MCP_SETTINGS }
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_EXTERNAL_MCP_SETTINGS.enabled,
    httpEnabled:
      typeof raw.httpEnabled === 'boolean'
        ? raw.httpEnabled
        : DEFAULT_EXTERNAL_MCP_SETTINGS.httpEnabled,
    port: isValidExternalMcpPort(raw.port) ? raw.port : DEFAULT_EXTERNAL_MCP_SETTINGS.port,
  }
}

function readCli(raw: Record<string, unknown>): CliSettings {
  const agents = isRecord(raw.agents) ? raw.agents : {}
  return {
    agents: {
      enabled:
        typeof agents.enabled === 'boolean' ? agents.enabled : DEFAULT_CLI_AGENTS_SETTINGS.enabled,
    },
  }
}

function readMcp(raw: Record<string, unknown>): SettingsFile['mcp'] {
  const kettu = isRecord(raw.kettu) ? raw.kettu : {}
  const off = readAgentIds(Array.isArray(kettu.off) ? kettu.off : [])
  const external = readExternalMcp(kettu.external)
  const disabledGroups = Array.isArray(kettu.disabledGroups)
    ? [...new Set(kettu.disabledGroups.filter(isKettuBuiltinGroup))]
    : []
  const disabledTools = Array.isArray(kettu.disabledTools)
    ? [
        ...new Set(
          kettu.disabledTools.filter((item): item is string => isText(item, MAX_TOOL_NAME)),
        ),
      ].slice(0, MAX_TOOLS_OFF)
    : []
  return {
    kettu: {
      off,
      external,
      ...(disabledGroups.length > 0 ? { disabledGroups } : {}),
      ...(disabledTools.length > 0 ? { disabledTools } : {}),
    },
  }
}

/** Reads the Marketplace's servers and skills, dropping each that is invalid or repeated. */
function readMarketplace(raw: unknown, problems: string[]): SettingsFile['marketplace'] {
  if (!isRecord(raw)) {
    problems.push('"marketplace" must be an object')
    return { mcp: [], skills: [] }
  }
  let disabledBuiltinSkills: string[] | undefined
  if (raw.disabledBuiltinSkills !== undefined) {
    if (!Array.isArray(raw.disabledBuiltinSkills)) {
      problems.push('"marketplace.disabledBuiltinSkills" must be an array')
    } else {
      const seen = new Set<string>()
      const valid: string[] = []
      for (const item of raw.disabledBuiltinSkills) {
        if (typeof item === 'string' && SKILL_NAME.test(item) && !seen.has(item)) {
          seen.add(item)
          valid.push(item)
        }
      }
      if (valid.length > 0) disabledBuiltinSkills = valid
    }
  }
  return {
    mcp: readMarketList(
      raw.mcp,
      'marketplace.mcp',
      MAX_MARKET_SERVERS,
      parseMarketServer,
      'server',
      problems,
    ),
    skills: readMarketList(
      raw.skills,
      'marketplace.skills',
      MAX_MARKET_SKILLS,
      parseMarketSkill,
      'skill',
      problems,
    ),
    ...(disabledBuiltinSkills ? { disabledBuiltinSkills } : {}),
  }
}

/** Reads per-agent proxy overrides leniently, dropping invalid entries and keeping valid ones. */
function readAgentProxies(raw: unknown, problems: string[]): SettingsFile['agentProxies'] {
  if (!isRecord(raw)) {
    problems.push('"agentProxies" must be an object')
    return {}
  }
  const proxies: SettingsFile['agentProxies'] = {}
  for (const [id, entry] of Object.entries(raw)) {
    if (!isAgentId(id)) {
      problems.push(`"agentProxies.${id}" is not an agent id`)
      continue
    }
    const problem = checkAgentProxy(entry, `agentProxies.${id}`, {
      rejectSocksCredentials: false,
      rejectPathQueryFragment: false,
    })
    if (problem) {
      problems.push(problem)
      continue
    }
    const normalized = normalizeAgentProxy(entry as AgentProxySettings)
    if (normalized.mode !== 'follow') proxies[id] = normalized
  }
  return proxies
}

/** Reads the start modes leniently: an entry that is no start mode of an agent is dropped. */
function readStartModes(raw: unknown, problems: string[]): SettingsFile['startModes'] {
  if (!isRecord(raw)) {
    problems.push('"startModes" must be an object')
    return {}
  }
  const modes: SettingsFile['startModes'] = {}
  for (const [id, mode] of Object.entries(raw)) {
    if (isAgentId(id) && isStartMode(id, mode)) modes[id] = mode
    else problems.push(`"startModes.${id}" is not a start mode of an agent that takes one`)
  }
  return modes
}

/** Desktop passes `onboardingPending: true` until first-run mode is chosen; daemon omits it. */
export function hostSettings(
  settings: SettingsFile,
  systemLocale: Locale,
  options?: { onboardingPending?: boolean },
): HostSettings {
  const pending = options?.onboardingPending === true
  const enabledOwnUrls = orderedEnabledOwnRelays(settings.remote).map((entry) => entry.url)
  return {
    ...(settings.unread ? { unread: true } : {}),
    locale: resolveLocale(settings.general.language, systemLocale),
    hostName: settings.remote.name?.trim() || null,
    initialSetupDone: settings.initialSetup.done,
    agents: structuredClone(settings.agents),
    addedAgents: structuredClone(settings.addedAgents),
    disabledAgents: [...settings.disabledAgents],
    agentOrder: [...settings.agentOrder],
    proxy: structuredClone(settings.proxy),
    ownRelayUrl: enabledOwnUrls[0] ?? null,
    ownRelayUrls: enabledOwnUrls,
    agentProxies: structuredClone(settings.agentProxies),
    git: { ...settings.git },
    mcp: structuredClone(settings.mcp),
    cli: resolveCliSettings(settings.cli ?? DEFAULT_CLI_SETTINGS),
    marketplace: structuredClone(settings.marketplace),
    startModes: { ...settings.startModes },
    atLimit: structuredClone(settings.atLimit),
    idleSessions: { ...settings.idleSessions },
    workflow: structuredClone(settings.workflow),
    startedSessions: { ...settings.startedSessions },
    bots: { ...(settings.bots ?? DEFAULT_BOT_GLOBAL_SETTINGS) },
    usage: {
      fromComputer: settings.usage.fromComputer,
      limits: settings.usage.limits,
      disabledLogAgents: [...(settings.usage.disabledLogAgents ?? [])],
      customLogPaths: structuredClone(settings.usage.customLogPaths ?? {}),
    },
    sessionTitles: settings.general.sessionTitles,
    promptSuggestions: settings.general.promptSuggestions,
    continueAfterLimit: settings.general.continueAfterLimit,
    autoResumeAfterUpdate: settings.general.autoResumeAfterUpdate,
    autoSwitchAccountOnLimit: settings.general.autoSwitchAccountOnLimit,
    autoArchiveFinishedSessions: settings.general.autoArchiveFinishedSessions,
    autoArchiveFinishedBotWork: settings.general.autoArchiveFinishedBotWork,
    archiveInactiveDays: settings.general.archiveInactiveDays,
    archiveInactiveConfirmedDays: settings.general.archiveInactiveConfirmedDays,
    botWorkNotifications: settings.notifications.botWork,
    subSessionNotifications: settings.notifications.subSessions,
    agentPasswords: settings.general.agentPasswords,
    strictPermissions: settings.general.strictPermissions,
    documentProjectFiles: settings.general.documentProjectFiles,
    replyCards: settings.general.replyCards,
    lightModel: structuredClone(settings.general.lightModel),
    localizeUpstreamTitles: settings.general.localizeUpstreamTitles,
    sessionTitleConstraints: settings.general.sessionTitleConstraints,
    thinkingTranslationModel: structuredClone(settings.general.thinkingTranslationModel),
    scratchRoot: settings.general.scratchRoot,
    scratchSessionSubdirs: settings.general.scratchSessionSubdirs,
    terminalShellPath: settings.terminal.shellPath ?? null,
    defaultAgent: startingAgent(settings.general),
    computerUse: structuredClone(settings.computerUse),
    downloadService: !pending && settings.cloud.enabled && settings.updates.source === 'auto',
    marketplaceCatalog: !pending && marketplaceCatalogEnabled(settings.cloud),
    autoUpdateSafeExtensions: settings.updates.autoUpdateSafeExtensions !== false,
    checkAgentUpdates: !pending && settings.updates.checkAgents !== false,
  }
}

/** Always allows an app that a session's card allowed, once, keeping the list's order. */
export function withAllowedComputerApp(current: SettingsFile, app: unknown): SettingsFile {
  if (!isComputerApp(app)) throw new SettingsError('An allowed app needs an id and a name')
  if (current.computerUse.blockedApps.some((blocked) => sameComputerAppId(blocked.id, app.id))) {
    return current
  }
  const allowed = current.computerUse.allowedApps
  if (
    allowed.some((known) => sameComputerAppId(known.id, app.id)) ||
    allowed.length >= MAX_ALLOWED_APPS
  ) {
    return current
  }
  const next = structuredClone(current)
  const id = normalizeComputerAppId(app.id)
  next.computerUse.allowedApps.push({ id, name: app.name.trim() || id })
  return next
}

// The sections `hostSettings` reads, besides the language.
const HOST_SECTIONS: ReadonlySet<SettingsSection> = new Set([
  'initialSetup',
  'agents',
  'addedAgents',
  'disabledAgents',
  'agentOrder',
  'proxy',
  'agentProxies',
  'git',
  'mcp',
  'cli',
  'marketplace',
  'startModes',
  'atLimit',
  'idleSessions',
  'workflow',
  'startedSessions',
  'bots',
  'notifications',
  'usage',
  'computerUse',
  'terminal',
  'cloud',
  'updates',
  'remote',
])

/** Whether a change touches what the agent host is sent; a language change is checked apart. */
export function reachesHost(changed: ReadonlySet<SettingsSection>): boolean {
  return [...changed].some((section) => HOST_SECTIONS.has(section))
}

export function terminalSettings(settings: SettingsFile): TerminalSettings {
  return {
    shellPath: settings.terminal.shellPath ?? null,
    fontSize: settings.terminal.fontSize,
    // 已配对设备默认始终允许使用主机终端
    allowDevices: true,
  }
}

/** The keys of the file that only mark it, which no section holds. */
const SETTINGS_MARKERS: ReadonlySet<string> = new Set([
  'version',
  'agentRegistrationVersion',
  'remoteDirectVersion',
  'startedSessionsLimitsVersion',
  'usageLogsVersion',
  'projectMoves',
])

function isSection(key: keyof SettingsFile): key is SettingsSection {
  return !SETTINGS_MARKERS.has(key)
}

export type SettingsSection = Exclude<
  keyof SettingsFile,
  | 'version'
  | 'agentRegistrationVersion'
  | 'remoteDirectVersion'
  | 'startedSessionsLimitsVersion'
  | 'usageLogsVersion'
  | 'projectMoves'
>

/** The sections whose values differ, so each consumer is told only about what it uses. */
export function changedSections(before: SettingsFile, after: SettingsFile): Set<SettingsSection> {
  const changed = new Set<SettingsSection>()
  for (const key of Object.keys(after) as (keyof SettingsFile)[]) {
    if (!isSection(key)) continue
    if (before[key] === after[key]) continue
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changed.add(key)
  }
  return changed
}
