import type { AtLimitRule, AtLimitSettings } from './at-limit'
import type { BrowserEngineMode, BrowserIdleDetachMode } from './browser'
import type { ComputerUseSettings } from './computer-use'
import {
  DEFAULT_REMOTE_DESKTOP_SETTINGS,
  REMOTE_DESKTOP_QUALITIES,
  type RemoteDesktopQuality,
  type RemoteDesktopSettings,
} from './remote-desktop'
import { DEFAULT_CLI_SETTINGS, type CliAgentsSettings, type CliSettings } from './cli-agents'
import { DEFAULT_EXTERNAL_MCP_SETTINGS, type ExternalMcpSettings } from './external-mcp'
import { AUTOFIX_MAX_FAILURES } from './autofix'
import {
  AGY_AUTO_COMPACT_DEFAULT_PERCENT,
  AGY_AUTO_COMPACT_SPEC,
  inCompactRange,
} from './auto-compact'
import { DEFAULT_BOT_GLOBAL_SETTINGS, type BotGlobalSettings } from './bots'
import type { IdleArchiveDays } from './idle-archive'
import {
  DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
  DEFAULT_IDLE_COMPACT_MIN_PERCENT,
  type IdleSessionsSettings,
} from './idle-release'
import type { KettuBuiltinGroup } from './kettu-builtin'
import type { ToolLoopAbortCap } from './tool-loop-guard'
import type { LanguageSetting, Locale } from './locale'
import type { MarketServer, MarketSkill } from './marketplace'
import { DEFAULT_MODEL_LINE, type ModelLine } from './model-line'
import type { ProjectSortMode } from './project-sort'
import {
  DEFAULT_IN_APP_TOAST_DURATION,
  IN_APP_TOAST_DURATIONS,
  inAppToastDurationMs,
  isInAppToastDuration,
  type InAppToastDuration,
} from './attention-toast'
import {
  DEFAULT_NOTIFICATION_SOUND_TIMING,
  DEFAULT_NOTIFICATION_SOUNDS,
  type NotificationSoundMap,
  type NotificationSoundTiming,
} from './notification-sounds'
import type { DirectListen } from './remote/listen'
import type { DirectAddress } from './remote/protocol'
import {
  isOwnRelayId,
  isRelayRoutingMode,
  MAX_ENABLED_OWN_RELAYS,
  MAX_SAVED_OWN_RELAYS,
  type RelayRoutingMode,
} from './remote/relay'
import type { ReplyCardMode } from './reply-cards/types'
import {
  DEFAULT_STOP_SESSION_SHORTCUT,
  type CustomShortcutOverrides,
  type StopSessionShortcut,
} from './shortcuts'
import type { HostWorkspace } from './host-workspaces'

export { MAX_ENABLED_OWN_RELAYS, MAX_SAVED_OWN_RELAYS, type RelayRoutingMode }
export type { HostWorkspace }
import { SIDEBAR_PAGES, type SidebarPage } from './sidebar-pages'
import { DEFAULT_STARTED_LIMITS, type StartedSessionLimits } from './started-sessions'
import { BUILTIN_THEME_ID, THEME_MIX_PARTS, type ThemeMix, type ThemeMixPart } from './themes'
import {
  DEFAULT_SIDEBAR_STYLE,
  isSidebarStyle,
  readSidebarStyle,
  SIDEBAR_STYLES,
  type SidebarStyle,
} from './sidebar-style'
import type { AgentId, HarnessId } from './thread'
import type { PluginNoticeChoices } from './plugin-notice-choices'
import type { PluginSlotChoices } from './plugin-slot-key'
import {
  DEFAULT_TOOLBAR_HIDDEN,
  DEFAULT_TOOLBAR_LEFT,
  DEFAULT_TOOLBAR_RIGHT,
  type ToolbarHideableItem,
  type ToolbarItem,
} from './toolbar'
import {
  DEFAULT_TRAY_ICON_COLOR,
  defaultTrayIconStyle,
  isTrayIconColor,
  isTrayIconStyle,
  normalizeTrayIconColor,
  normalizeTrayIconStyle,
  resolveTrayIconStyle,
  TRAY_ICON_STYLES,
  type TrayIconStyle,
} from './tray-icon'
import { cloneTrayWidgets, DEFAULT_TRAY_WIDGETS, type TrayWidgetItem } from './tray-widgets'
import { UPDATE_CHANNELS, type UpdateChannel } from './updates'
import type { UserFonts } from './user-fonts'
import {
  DEFAULT_WORKING_STEPS,
  DEFAULT_WORKFLOW_STEP_AGENT,
  type CustomModelTier,
  type WorkingStepLimit,
  type WorkflowDefaultStepAgent,
} from './workflow'
import {
  DEFAULT_NEW_SESSION_WORKSPACE,
  isNewSessionWorkspace,
  NEW_SESSION_WORKSPACES,
  normalizeNewSessionWorkspace,
  type NewSessionWorkspace,
} from './worktree-workspace'

export {
  DEFAULT_TOOLBAR_HIDDEN,
  DEFAULT_TOOLBAR_LEFT,
  DEFAULT_TOOLBAR_RIGHT,
  isDefaultToolbar,
  isKettuToolbarItem,
  isToolbarHideableItem,
  isToolbarHiddenList,
  isToolbarItem,
  isToolbarItemList,
  isToolbarPartition,
  normalizeToolbarSettings,
  TOOLBAR_HIDEABLE_ITEMS,
  TOOLBAR_ITEMS,
  type KettuToolbarItem,
  type ToolbarHideableItem,
  type ToolbarItem,
  type ToolbarLayout,
  type ToolbarSide,
} from './toolbar'
export {
  DEFAULT_TRAY_ICON_COLOR,
  defaultTrayIconStyle,
  isTrayIconColor,
  isTrayIconStyle,
  normalizeTrayIconColor,
  normalizeTrayIconStyle,
  resolveTrayIconStyle,
  TRAY_ICON_STYLES,
  type TrayIconStyle,
}
export {
  DEFAULT_IN_APP_TOAST_DURATION,
  IN_APP_TOAST_DURATIONS,
  inAppToastDurationMs,
  isInAppToastDuration,
  type InAppToastDuration,
}
export {
  DEFAULT_REMOTE_DESKTOP_SETTINGS,
  REMOTE_DESKTOP_QUALITIES,
  type RemoteDesktopQuality,
  type RemoteDesktopSettings,
}
export { UPDATE_CHANNELS, type UpdateChannel }
export { DEFAULT_WORKFLOW_STEP_AGENT, type WorkflowDefaultStepAgent }
export { THEME_MIX_PARTS, type ThemeMix, type ThemeMixPart }
export {
  DEFAULT_SIDEBAR_STYLE,
  isSidebarStyle,
  readSidebarStyle,
  SIDEBAR_STYLES,
  type SidebarStyle,
}
export {
  DEFAULT_NEW_SESSION_WORKSPACE,
  isNewSessionWorkspace,
  NEW_SESSION_WORKSPACES,
  normalizeNewSessionWorkspace,
  type NewSessionWorkspace,
}
export {
  cjkFontKey,
  isFontFamilyName,
  MAX_FONT_FAMILY_CHARS,
  USER_FONT_KEYS,
  USER_FONT_ROLES,
  type UserCjkFontKey,
  type UserFontKey,
  type UserFontRole,
  type UserFonts,
} from './user-fonts'

/** Whether a host's first start has run, so it runs once. */
export interface InitialSetup {
  done: boolean
}

/** The first-run onboarding's steps, in order; Sign in only follows the Kettu account choice. */
export const ONBOARDING_STEPS = ['welcome', 'choose', 'sign-in', 'agents'] as const
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

/** Where the first-run onboarding stands: a fresh install starts it, an upgraded one skips it. */
export interface OnboardingState {
  done: boolean
  step: OnboardingStep // where an unfinished onboarding resumes
}

/** What New session lists under the input: recent sessions, the latest artifacts, or nothing. */
export const NEW_SESSION_LISTS = ['sessions', 'artifacts', 'off'] as const
export type NewSessionList = (typeof NEW_SESSION_LISTS)[number]

/** What sending while a turn runs does by default: queue it, steer now, or quick-reply first. */
export const RUNNING_SENDS = ['queue', 'steer', 'quickReply'] as const
export type RunningSend = (typeof RUNNING_SENDS)[number]

/** Which tool calls and runs open by default in a session's thread. */
export const AUTO_EXPAND_TOOLS = ['none', 'failed', 'all'] as const
export type AutoExpandTools = (typeof AUTO_EXPAND_TOOLS)[number]

/** How far auto-expanded work in a thread opens: step list, card details, or full content. */
export const AUTO_EXPAND_DEPTHS = ['groups', 'details', 'full'] as const
export type AutoExpandDepth = (typeof AUTO_EXPAND_DEPTHS)[number]

/** Whether thinking blocks in a thread start collapsed or expanded. */
export const THOUGHT_EXPAND_MODES = ['collapsed', 'expanded'] as const
export type ThoughtExpandMode = (typeof THOUGHT_EXPAND_MODES)[number]

/**
 * The model the requests Kettu makes itself ask: session titles, branch names, outline titles,
 * commit messages and problem report drafts. `small`: a small model of the task's agent, else the
 * session's; `session`: the session's agent and model; `pinned`: one agent and model for all.
 */
export type LightModel =
  { mode: 'small' } | { mode: 'session' } | { mode: 'pinned'; agentId: AgentId; model: string }

/**
 * The model Kettu asks when translating thinking summaries. `follow`: use the general lightweight
 * task model setting; `pinned`: override thinking translation with one dedicated agent and model.
 */
export type ThinkingTranslationModel =
  { mode: 'follow' } | { mode: 'pinned'; agentId: AgentId; model: string }

/** A pinned model's id at most, in characters. */
export const LIGHT_MODEL_CHARS = 200

/** Max characters for optional custom session title naming constraints. */
export const MAX_SESSION_TITLE_CONSTRAINTS_CHARS = 500

/** Date placeholders the naming constraints' hint shows; any combination of the parts works. */
export const SESSION_TITLE_DATE_PLACEHOLDERS = [
  '{{YYYY}}',
  '{{MM}}',
  '{{DD}}',
  '{{YYYY-MM-DD}}',
  '{{YYYYMMDD}}',
  '{{MMDD}}',
] as const

/**
 * Normalizes custom session title naming constraints for storage and prompt building: converts
 * line breaks and tabs to spaces, strips control characters, collapses repeated whitespace, trims,
 * and caps length at `MAX_SESSION_TITLE_CONSTRAINTS_CHARS` on Unicode code-point boundaries.
 */
export function normalizeSessionTitleConstraints(value: string): string {
  const singleLine = value
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/\p{Cc}+/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (singleLine.length <= MAX_SESSION_TITLE_CONSTRAINTS_CHARS) return singleLine
  let out = ''
  for (const ch of singleLine) {
    if (out.length + ch.length > MAX_SESSION_TITLE_CONSTRAINTS_CHARS) break
    out += ch
  }
  return out.trim()
}

/** Whether `value` is a valid stored session title constraint string (empty or clean single line). */
export function isSessionTitleConstraints(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_SESSION_TITLE_CONSTRAINTS_CHARS &&
    value === value.trim() &&
    !/[\p{Cc}\u2028\u2029]/u.test(value)
  )
}

/** macOS Dynamic Island cutout style: auto-detect, top-attached notch, or floating pill. */
export const ISLAND_STYLES = ['auto', 'notch', 'pill'] as const
export type IslandStyle = (typeof ISLAND_STYLES)[number]

/**
 * macOS Dynamic Island target display mode:
 * - `follow`: follow the focused display (active window / clicks / drags)
 * - `cursor`: follow whichever display contains the mouse cursor
 * - `fixed`: pin to a specific macOS CGDirectDisplayID (falls back to `follow` when disconnected)
 */
export const ISLAND_DISPLAY_MODES = ['follow', 'cursor', 'fixed'] as const
export type IslandDisplayMode = (typeof ISLAND_DISPLAY_MODES)[number]

export type IslandDisplay =
  { mode: 'follow' } | { mode: 'cursor' } | { mode: 'fixed'; displayId: number; name?: string }

export const DEFAULT_ISLAND_DISPLAY: IslandDisplay = { mode: 'follow' }

/** Whether two Dynamic Island display preferences target the same behavior. */
export function sameIslandDisplay(a: IslandDisplay, b: IslandDisplay): boolean {
  if (a.mode !== b.mode) return false
  if (a.mode === 'fixed' && b.mode === 'fixed') return a.displayId === b.displayId
  return true
}

export type ReduceMotion = 'system' | 'always'

/** What Reduce motion comes to: power saving stops all motion, whatever the user chose there. */
export function shownReduceMotion(
  appearance: Pick<SettingsFile['appearance'], 'reduceMotion' | 'powerSaving'>,
): ReduceMotion {
  return appearance.powerSaving ? 'always' : appearance.reduceMotion
}

/** How the model picker presents adjustable thinking effort levels. */
export const EFFORT_STYLES = ['morph', 'vernier', 'spectrum', 'harmonic', 'classic'] as const
export type EffortStyle = (typeof EFFORT_STYLES)[number]

export function isEffortStyle(value: unknown): value is EffortStyle {
  return typeof value === 'string' && (EFFORT_STYLES as readonly string[]).includes(value)
}

export function normalizeEffortStyle(value: unknown): EffortStyle | null {
  return isEffortStyle(value) ? value : null
}

export const DEFAULT_AGENT_UNSET = ['last', 'ask'] as const
export type DefaultAgentUnset = (typeof DEFAULT_AGENT_UNSET)[number]

export interface SettingsFile {
  version: 1
  /** Never in the file: it is there but could not be read, and these stand in for its settings. */
  unread?: true
  agentRegistrationVersion?: 1
  /** Set once direct connections were turned on for a host that already had remote access on. */
  remoteDirectVersion?: 1
  /** Set once legacy default startedSessions limits (working: 3, reports: 10) were migrated to unlimited. */
  startedSessionsLimitsVersion?: 1
  /** Set once Usage on this computer was turned on for a file from when it defaulted to off. */
  usageLogsVersion?: 1
  /** The changes of a project's folder the settings have followed, by id. */
  projectMoves?: string[]
  initialSetup: InitialSetup
  general: {
    language: LanguageSetting
    defaultAgent: AgentId | null // the agent chosen for new sessions; null: see defaultAgentUnset
    /**
     * What New session starts with while no default agent is chosen: the agent the user last used on
     * this computer, or none, so they pick one each time. Absent from older hosts, which ask.
     */
    defaultAgentUnset?: DefaultAgentUnset
    /**
     * The agent of the session the user last started or switched on this computer, which the agent
     * host reports. It is never synced; absent from older hosts.
     */
    lastUsedAgent?: AgentId | null
    sendKey: 'enter' | 'mod-enter' // Shift+Enter adds a new line for 'enter'; Enter does for 'mod-enter'
    runningSend: RunningSend // what sending while a turn runs does; the other shortcut flips it
    restoreLastSession: boolean
    newSessionList: NewSessionList // what New session lists under the input
    confirmQuitWhileRunning: boolean
    openAtLogin: boolean // start at login, so routines keep their schedule
    background: boolean // keep running after the last window closes
    minimizeOnClose: boolean // with `background`, minimize that window instead of hiding it; see close-behavior.ts
    trayIcon: boolean // show the icon in the menu bar, notification area or system tray
    sessionTitles: boolean // a small model titles a session its agent leaves untitled
    promptSuggestions: boolean // the agent guesses the next message after a turn, filled with Tab
    continueAfterLimit: boolean // a session carries on when the window that stopped it resets
    /** Automatically resume interrupted sessions after an app update restart (on by default). */
    autoResumeAfterUpdate: boolean
    /** 遇限额时自动切换至同 Harness 同模型就绪备用账号（默认关闭）。 */
    autoSwitchAccountOnLimit: boolean
    /** 允许智能体按需归档普通顶层会话（默认开启，授予归档权限而非做完直接归档）。 */
    autoArchiveFinishedSessions: boolean
    /** 允许自动归档已完成的 Bot 工作会话（默认关闭；关闭后保留在侧栏并由用户手动归档）。 */
    autoArchiveFinishedBotWork: boolean
    /** Archive sessions without activity for this many days; null leaves them in the list. */
    archiveInactiveDays: IdleArchiveDays | null
    /** The shortest such time the user agreed to on this computer, which archives nothing before. */
    archiveInactiveConfirmedDays: IdleArchiveDays | null
    agentPasswords: boolean // agents type passwords and codes the user gave them or the project holds
    strictPermissions: boolean // require confirmation cards for non-dangerous actions (off by default)
    toolLoopAbortCap: ToolLoopAbortCap | null // opt-in hard abort cap for consecutive identical tool calls (off by default)
    documentProjectFiles: boolean // a document an agent makes in a project is saved there and kept in sync
    replyCards: ReplyCardMode // whether agents draw cards in their replies by themselves
    lightModel: LightModel // replaced whole
    localizeUpstreamTitles: boolean // localize upstream English session titles for non-English UI
    sessionTitleConstraints: string // optional custom naming constraints appended to session title prompts
    thinkingTranslationModel: ThinkingTranslationModel // replaced whole
    /** Custom default root directory for no-project (scratch) sessions; null uses Kettu's data folder. */
    scratchRoot: string | null
    /** Whether new no-project sessions under a custom scratch root create isolated `scratch-*` subfolders (default true). */
    scratchSessionSubdirs: boolean
  }
  thread: {
    outlineSummaries: boolean // a small model titles the outline's messages
    promptCacheExpiryNotice: boolean // warn above the composer when starting a message on an expired prompt cache
    promptCacheDropNotice: boolean // warn after a turn when measured prompt cache hits drop sharply
    guidedQuestions: boolean // single-select advances questions and multi-question cards open a review step
    autoHideFloatingBoard: boolean // temporarily collapse the floating board rail while the right side panel is open
    restorePromptOnCancel: boolean // restore the last sent prompt into the composer when stopping a turn
    restoreAttachmentsOnCancel: boolean // also restore the last sent attachments when restoring on cancel
    autoExpandTools: AutoExpandTools // which tool steps and runs open by default
    autoExpandDepth: AutoExpandDepth // how far auto-expanded steps open
    thoughtExpand: ThoughtExpandMode // whether thinking blocks start collapsed or expanded
    autoCollapseAfterTurn: boolean // collapse intermediate steps into one summary row once a turn finishes
    confirmLinks: boolean // ask before opening a site that has no `alwaysOpenIn` entry
    openLinksIn: OpenLinksIn // where a click on a link in a reply opens it
    // By site: its registrable domain, or the whole host when that is the domain. Replaced whole.
    alwaysOpenIn: Record<string, LinkDestination>
    autoTranslateThoughts: boolean // translate each finished thought that is not in the app's language
    webLinkPreviews: boolean // automatically fetch Open Graph previews for public web links in replies
  }
  browser: {
    defaultEngine: BrowserEngineMode // built-in by default; sessions may switch on demand
    isolateTabs: boolean // only expose Kettu-created and user-shared external tabs to agents
    autoCloseTabs: boolean // automatically close temporary agent-opened external tabs when a turn ends
    autoTakeOverOnInteract: boolean // 历史兼容字段（外部浏览器已统一为严格锁屏 + 显式接管，不再自动穿透接管）
    idleDetach: BrowserIdleDetachMode // when to detach external CDP after a turn goes idle
    /** 内置浏览器独立代理配置（默认跟随全局代理，仅作用于内置浏览器会话分区）。 */
    proxy: BrowserProxySettings
  }
  appearance: {
    theme: 'system' | 'light' | 'dark' // the color mode, which picks a theme's variant
    colorTheme: string // an installed theme's id, or BUILTIN_THEME_ID
    themeMix: ThemeMix // replaced whole; absent part follows the chosen theme
    // By part of the interface: the installed theme it is drawn by, or BUILTIN_THEME_ID. Replaced whole.
    themeComponents: Record<string, string>
    /** Draws approvals, sign-in and the like in Kettu's own look, out of the reach of themes. */
    trustInKettuLook: boolean
    appIcon: AppIcon // the app's icon in the Dock, taskbar, windows and in-app brand marks
    /** macOS opt-in: also write custom app icon metadata to the signed .app bundle (off by default). */
    macSyncAppBundleIcon: boolean
    trayIconStyle: TrayIconStyle | null // null resolves per platform: brand on Windows, auto on macOS/Linux
    trayIconColor: string // #RRGGBB hex tint used when trayIconStyle is 'color'
    effortStyle: EffortStyle // how the model picker draws adjustable effort levels
    effortGlow: boolean // ambient depth glow at the bottom of the model picker card
    effortTranslated: boolean // effort levels in the interface's language, not as the agent names them
    modelLine: ModelLine // how a model reads in one line; replaced whole
    uiSize: UiSize // interface text in px (12-16, default 13); every step and row follows it
    textSize: TextSize // the composer in px (12-22, default 15); thread prose a pixel less
    codeSize: CodeSize // code blocks, inline code, editor and diffs in px (10-20, default 12)
    codeLigatures: boolean // draw the code font's ligatures in code, the editor and diffs
    conversationWidth: ConversationWidth // default column width preset for the thread and composer
    codeBlockWrap: boolean // wrap long lines in markdown code blocks by default
    codeBlockExpand: boolean // show long markdown code blocks expanded instead of auto-collapsing
    newSessionGlow: boolean // the soft light around New session's composer
    reduceMotion: ReduceMotion
    backgroundMotion: boolean // keep animations playing in a visible window without the focus
    // Nothing moves, whatever the two above say, and what an agent writes is drawn in larger steps.
    powerSaving: boolean
    zoom: ZoomLevel // Chromium's page zoom of the whole window
    alwaysOnTop: boolean // 主窗口是否始终置顶于其他应用窗口之上
    sidebarStyle: SidebarStyle // classic list or Activity bar icon column + explorer panel
    sidebarHover: boolean // pointing at the toggle of a collapsed sidebar shows it over the page
    sidebarAutoFollow: boolean // reveal and scroll to the active session in the sidebar on navigation
    sidebarActivityTime: boolean // show compact last-activity time on idle session rows
    closeSidePanelWithLastTab: boolean // closing the last tab in the side panel collapses it instead of showing the panel list
    sidebarArrangement: SidebarArrangement // how the sidebar lays out several computers: by computer or flat
    projectSort: ProjectSortMode // how each host orders its non-pinned projects in the sidebar
    thisComputerName: ThisComputerName // this computer's label without a custom name: "This computer" or its system name
    // Every page of Kettu's once and any of plugins', as the sidebar lists them; replaced whole.
    sidebarOrder: SidebarPage[]
    sidebarHidden: SidebarPage[] // pages the sidebar leaves out; replaced whole
    pluginSlots: PluginSlotChoices // plugins' entries the user turned on or off, by entry; replaced whole
    toolbarLeft: ToolbarItem[] // optional title bar buttons in the left group, in order; replaced whole
    toolbarRight: ToolbarItem[] // optional title bar buttons in the right group, in order; replaced whole
    toolbarHidden: ToolbarHideableItem[] // toolbar entries the user turned off (history allowed); replaced whole
    trayWidgets: TrayWidgetItem[] // menu bar panel widgets in order with sizes; replaced whole
    fonts: UserFonts // replaced whole; a role left out keeps the theme's face
  }
  notifications: {
    permission: boolean
    turnEnded: boolean
    error: boolean
    routines: boolean // a routine's run ended, or its routines paused at a plan limit
    subSessions: boolean // a session another session's agent started finished a turn or failed
    botWork: boolean // a Bot's background work session finished a turn or failed
    updates: boolean // Kettu's new version downloaded, or waiting for a step of the user's
    planLimits: boolean // a plan limit window at 90%, used up, or reset after it was used up
    plugins: boolean // what plugins say with the system.notify permission
    pluginKinds: PluginNoticeChoices // how the kinds of notices plugins declare show, by entry; replaced whole
    sound: boolean
    soundTiming: NotificationSoundTiming // play only in background or always
    sounds: NotificationSoundMap // per-scenario preset; merged by scenario on update
    toastDuration: InAppToastDuration // how long in-window attention notices stay before auto-dismissing
    badge: boolean // the Dock icon on macOS, the taskbar button on Windows
    // macOS: the notch island shows what needs the user, in place of the notifications of the
    // kinds it shows, while it runs
    island: boolean
    // macOS: cutout presentation style — auto-detect, top-attached notch, or floating pill
    islandStyle: IslandStyle
    // macOS: target display — follow window focus, follow mouse cursor, or pin to a monitor
    islandDisplay: IslandDisplay
  }
  // 按 Harness 存储：所选可执行文件、默认 Agent 的自定义名称/目录与可见性。
  // name: 默认 Agent 的自定义展示名，缺省时回退为 Harness 原名。
  // configDir: 历史遗留的默认 Agent 自定义配置目录。
  // autoUpdate: 设为 false 时不再自动跟随 Registry 更新内置安装。
  // permissionModes: when true, inject Kettu-managed permission modes into interactive Pi sessions (off by default).
  // autoCompactThreshold: Antigravity only — context share (%) at which Kettu sends `/compact` while idle, or false to disable (defaults to 85 when omitted).
  agents: Partial<
    Record<
      HarnessId,
      {
        name?: string
        binaryPath?: string
        configDir?: string
        hidden?: true
        enabled?: boolean
        uninstalled?: true
        autoUpdate?: false
        permissionModes?: true
        autoCompactThreshold?: number | false
      }
    >
  >
  addedAgents: AddedAgent[] // in the order they were added
  disabledAgents: AgentId[] // turned off: never started, kept with everything they have
  agentOrder: AgentId[] // user-defined display order; absent agents follow in default catalog order
  proxy: ProxySettings
  // Per-agent proxy overrides; absent or 'follow' inherits the global proxy setting.
  agentProxies: Partial<Record<AgentId, AgentProxySettings>>
  terminal: {
    shellPath?: string // picked in a native dialog; the platform default when absent
    fontSize: TerminalFontSize
    fontFamily?: string // an installed face tried before the theme's code font
    ctrlCopyPaste: boolean // Windows and Linux: Ctrl+C copies a selection and Ctrl+V pastes
  }
  // worktreeRoot: where sessions' worktrees go; null puts them beside each project.
  // newSessionWorkspace: default workspace policy for new project sessions.
  // autoFixMaxFailures: default consecutive AutoFix failure threshold before circuit-breaking.
  git: {
    backgroundFetch: boolean
    worktreeRoot: string | null
    newSessionWorkspace: NewSessionWorkspace
    autoFixMaxFailures: number
  }
  // Kettu 内置 MCP 的主机全局开关：off 按 Agent 整服关闭，disabledGroups / disabledTools 按组或单工具精细裁剪，external 控制本机对外开放。
  mcp: {
    kettu: {
      off: AgentId[]
      /** 对外开放 Kettu 内置 MCP 给本机其他 Agent 的配置（旧版主机/测试缺省时按默认关闭处理）。 */
      external?: ExternalMcpSettings
      disabledGroups?: KettuBuiltinGroup[]
      disabledTools?: string[]
    }
  }
  /** Local CLI opt-in settings (independent of external MCP; off by default). */
  cli: CliSettings
  // What the Marketplace installed that Kettu keeps and hands to agents; keys live apart.
  // disabledBuiltinSkills 记录用户主动关闭的内置 kettu-* 技能名，关闭后不注入 Agent。
  marketplace: { mcp: MarketServer[]; skills: MarketSkill[]; disabledBuiltinSkills?: string[] }
  // The permission mode each agent's new sessions start in; an agent with none starts as its own.
  startModes: Partial<Record<AgentId, string>>
  // What each agent's sessions do when its quota runs out; absent agents fall back to legacy flags.
  atLimit: AtLimitSettings
  // When idle Claude Code sessions let their agent go; outOfView and inView in minutes.
  idleSessions: IdleSessionsSettings
  // 宿主级 Workflow 总开关、并发上限、默认选模型策略与用户自定义模型目录。
  workflow: {
    /** 总开关：关闭后对普通会话隐藏 Workflow 入口与工具（#2853）。 */
    enabled: boolean
    maxWorkingSteps: WorkingStepLimit
    defaultStepAgent: WorkflowDefaultStepAgent // replaced whole
    /** 用户手填并保存的各 Agent 自定义/中转模型 ID 列表。 */
    customModels: Partial<Record<AgentId, string[]>>
    /** 用户为自定义模型标注的能力档位（键格式：`${agentId}:${model}`），供 Auto 模式参考。 */
    customModelTiers: Record<string, CustomModelTier>
  }
  // How far a session's agent may go starting sessions through Kettu's session tools.
  startedSessions: StartedSessionLimits
  // Host-wide Bot concurrency cap and agent handoff toggle.
  bots: BotGlobalSettings
  // source: where updates come from; GitHub only never reaches Kettu's download service.
  // channel: machine-local release channel; excluded from cross-device config sync.
  updates: {
    automatic: 'download' | 'restart' | 'notify' | 'off'
    source: 'auto' | 'github'
    channel: UpdateChannel
    /** Automatically update low-risk Marketplace extensions (content plugins, unchanged-permission sandbox plugins, skills, themes) with rollback preserved. */
    autoUpdateSafeExtensions: boolean
    /** Look for the agents' newer versions and offer them; off leaves only a check by hand. */
    checkAgents: boolean
  }
  privacy: { hideAccount: boolean } // kept so older files still parse; loading turns it off
  // Detailed records are on until this time (ms since the epoch); null when off.
  diagnostics: { verboseUntil: number | null }
  usage: {
    fromComputer: boolean // read the agents' own logs
    disabledLogAgents?: AgentId[] // agents whose local log scanning is turned off
    customLogPaths?: Partial<Record<AgentId, string[]>> // extra local log folders/files per agent
    sidebar: 'today' | 'cost' | 'limit' | 'off' // what the sidebar's Usage row shows at its end
    limits: 'used' | 'left' // plan limits as the share used or the share left
    tokenUnit: TokenUnit // how compact token and usage counts are abbreviated
    turnDisplay: TurnUsageDisplay // what the per-turn usage button under a reply shows
    indicators: UsageIndicator[] // live usage indicators shown on the session composer bar; replaced whole
  }
  remote: {
    enabled: boolean // paired devices may connect to this computer; keeps Kettu in the background
    name: string | null // the name devices show for this computer; null for the system's
    // Held on while remote access is on and no relay can carry connections, when devices have no
    // other way.
    direct: DirectSettings
    // 保留旧字段以兼容既有配置文件与旧版客户端握手，已配对设备默认始终允许使用终端
    terminal: boolean
    // Whether any cloud relay pool (official or community) is enabled while signed in.
    // Kept synchronized with `officialRelay || communityRelay` for backward compatibility.
    relay: boolean
    // Host-level routing mode across configured relays (`'priority'` or `'auto'`).
    relayMode: RelayRoutingMode
    // Whether the paid official relay pool is enabled in the host chain (default false).
    officialRelay: boolean
    // Whether the free community relay pool is enabled in the host chain (default true).
    communityRelay: boolean
    // Saved self-hosted relays (up to MAX_SAVED_OWN_RELAYS, up to MAX_ENABLED_OWN_RELAYS enabled).
    // Access keys are stored separately per entry ID and never in this file.
    ownRelays: OwnRelayConfig[]
    // Ordered routing slots (`'official'`, `'community'`, `'own:<id>'`), normalized without duplicates.
    relayOrder: string[]
    // Optional explicit self-hosted relay ID bound for Bot webhooks (null = auto first with `webhooks`).
    webhookRelayId: string | null
    // Host-selected official relay region ids; null picks automatically by measured latency.
    relayRegions: string[] | null
    // Client-side preferred relay node for connecting to remote hosts ('auto', 'official:<id>', or 'own:<origin>').
    relayPreference: string
    // Client-side toggle: automatically update connected SSH host daemons when Kettu Desktop updates.
    autoUpdateSshDaemons: boolean
    // Whether at least one saved self-hosted relay is enabled (synced with `ownRelays`).
    ownRelayEnabled: boolean
    // Primary saved self-hosted relay (first enabled in priority order, or first saved; synced with `ownRelays`).
    ownRelay: OwnRelaySettings | null
    // Devices of the same Kettu account find this computer on the official relay and ask to be added.
    discoverable: boolean
    // Explicit opt-in on headless daemons: lets authenticated web clients manage this host's
    // relays, discoverability, and device pairing from Settings > Remote access. Ignored on desktop.
    webRemoteAdmin: boolean
    // Whether this desktop computer blocks idle system sleep while remote access is on.
    preventSleep: RemotePreventSleep
    // 默认开启：允许已配对设备经独立数据面转发本机回环端口与探测回环监听端口。
    allowUserForwards: boolean
    // 默认关闭：开启后允许已配对设备通过主机转发局域网内其他地址（如内网数据库/开发机）。
    allowLanForwards: boolean
    // 主机内置流式文件收件箱设置（独立于聊天附件上传大小限制）。
    inbox: RemoteInboxSettings
  }
  // 本机桌面应用控制设置；本机窗口与已配对主人设备均可读写（系统级权限授权仍在本机完成）
  computerUse: ComputerUseSettings
  // Local host settings for optional remote desktop access (enabling is restricted to the local host).
  remoteDesktop: RemoteDesktopSettings
  // Local/client customizable shortcut overrides and the desktop's own shortcuts, empty for off.
  shortcuts: {
    overrides: CustomShortcutOverrides
    toggleWindow: string
    // Captures an area of the screen into the composer; macOS only.
    captureArea: string
    // Whether it works while Kettu is in the background too.
    captureAreaGlobal: boolean
    // Keyboard trigger for stopping a running session ('esc', 'double-esc', 'off', or custom shortcut).
    stopSession: StopSessionShortcut
  }
  // Client-local saved multi-host workspaces for sidebar switching (not synced across devices).
  hostWorkspaces: HostWorkspace[]
  // Kettu's own services: the account, relay, push, sharing to Kettu and problem reports. Off is
  // the self-hosted mode, in which no process of this computer reaches them unless
  // `marketplaceCatalog` opts in to anonymous read-only reads of the public Marketplace catalog.
  cloud: { enabled: boolean; marketplaceCatalog: boolean }
  onboarding: OnboardingState
}

/** Legacy single relay selector preserved for patch/file migration from older hosts or clients. */
export type RelayChoice = 'kettu' | 'own' | 'off'

export const RELAY_CHOICES: readonly RelayChoice[] = ['kettu', 'own', 'off']

/** When this desktop computer prevents idle system sleep while remote access is enabled. */
export const REMOTE_PREVENT_SLEEP_MODES = ['off', 'ac', 'always'] as const
export type RemotePreventSleep = (typeof REMOTE_PREVENT_SLEEP_MODES)[number]

export function isRemotePreventSleep(value: unknown): value is RemotePreventSleep {
  return (REMOTE_PREVENT_SLEEP_MODES as readonly unknown[]).includes(value)
}

/** 主机收件箱默认子目录名（位于用户 Downloads 目录下）。 */
export const DEFAULT_INBOX_DIR_NAME = 'Kettu Drop'

/** 主机收件箱默认磁盘最小可用空间预留（512 MiB）。 */
export const DEFAULT_INBOX_MIN_FREE_BYTES = 512 * 1024 * 1024

/** 收件箱磁盘最小预留空间的合法区间（0 字节至 1 TiB）。 */
export const INBOX_MIN_FREE_BYTES_MIN = 0
export const INBOX_MIN_FREE_BYTES_MAX = 1024 * 1024 * 1024 * 1024

/** 主机内置流式文件收件箱配置。 */
export interface RemoteInboxSettings {
  /** 自定义收件箱绝对路径；null 表示默认 `~/Downloads/Kettu Drop`。 */
  dir: string | null
  /** 接收远端投递前是否需要本机显式确认；默认关闭。 */
  requireConfirm: boolean
  /** 写入前要求目标磁盘至少保留的可用空间（字节）；默认 512 MiB。 */
  minFreeBytes: number
}

export const DEFAULT_REMOTE_INBOX_SETTINGS: RemoteInboxSettings = {
  dir: null,
  requireConfirm: false,
  minFreeBytes: DEFAULT_INBOX_MIN_FREE_BYTES,
}

/** 校验收件箱磁盘最小预留空间字节数是否在合法整数范围内。 */
export function isValidInboxMinFreeBytes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= INBOX_MIN_FREE_BYTES_MIN &&
    value <= INBOX_MIN_FREE_BYTES_MAX
  )
}

/** A relay the owner runs: its origin, and the pin of its certificate when it is at an address. */
export interface OwnRelaySettings {
  url: string
  pin: string | null
}

/** Maximum character length for a self-hosted relay display name. */
export const MAX_OWN_RELAY_NAME_CHARS = 64

/** Default slot ordering across cloud relay tiers. */
export const DEFAULT_RELAY_ORDER: readonly string[] = ['official', 'community']

/** One saved self-hosted relay entry in `settings.remote.ownRelays` (access keys live in secure storage). */
export interface OwnRelayConfig {
  id: string
  name: string | null
  url: string
  pin: string | null
  enabled: boolean
}

/**
 * Normalizes a host's `relayOrder` so every present slot (`'official'`, `'community'`, and
 * `'own:<id>'` for each saved own relay) appears exactly once without duplicates.
 */
export function normalizeRelayOrder(
  order: readonly string[],
  ownRelays: readonly Pick<OwnRelayConfig, 'id'>[],
): string[] {
  const valid = new Set<string>(['official', 'community'])
  for (const entry of ownRelays) {
    if (isOwnRelayId(entry.id)) valid.add(`own:${entry.id}`)
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const slot of order) {
    if (typeof slot !== 'string' || !valid.has(slot) || seen.has(slot)) continue
    seen.add(slot)
    out.push(slot)
  }
  for (const slot of ['official', 'community']) {
    if (!seen.has(slot)) {
      seen.add(slot)
      out.push(slot)
    }
  }
  for (const entry of ownRelays) {
    const slot = `own:${entry.id}`
    if (valid.has(slot) && !seen.has(slot)) {
      seen.add(slot)
      out.push(slot)
    }
  }
  return out
}

/** Returns enabled self-hosted relays ordered by their slot position in `remote.relayOrder`. */
export function orderedEnabledOwnRelays(
  remote: Pick<SettingsFile['remote'], 'ownRelays' | 'relayOrder'> &
    Partial<Pick<SettingsFile['remote'], 'ownRelayEnabled' | 'ownRelay'>>,
): OwnRelayConfig[] {
  if (remote.ownRelays.length === 0 && remote.ownRelayEnabled && remote.ownRelay?.url) {
    return [
      {
        id: 'default',
        name: null,
        url: remote.ownRelay.url,
        pin: remote.ownRelay.pin,
        enabled: true,
      },
    ]
  }
  const byId = new Map<string, OwnRelayConfig>()
  for (const entry of remote.ownRelays) {
    if (entry.enabled) byId.set(entry.id, entry)
  }
  const ordered: OwnRelayConfig[] = []
  for (const slot of remote.relayOrder) {
    if (!slot.startsWith('own:')) continue
    const id = slot.slice('own:'.length)
    const found = byId.get(id)
    if (found) {
      ordered.push(found)
      byId.delete(id)
    }
  }
  for (const remaining of byId.values()) ordered.push(remaining)
  return ordered
}

/** A relay switched on for devices to reach the host through: a cloud pool, or one of the owner's. */
export type RelayTurnedOn = 'official' | 'community' | { name: string | null; url: string }

/**
 * The relays whose switches are on, in the order they stand. Local mode uses no cloud relay
 * whatever its switches say. None left means devices only connect directly.
 */
export function relaysTurnedOn(
  remote: Pick<
    SettingsFile['remote'],
    'officialRelay' | 'communityRelay' | 'ownRelays' | 'relayOrder' | 'ownRelayEnabled' | 'ownRelay'
  >,
  cloud: boolean,
): RelayTurnedOn[] {
  return [
    ...(cloud && remote.officialRelay ? (['official'] as const) : []),
    ...(cloud && remote.communityRelay ? (['community'] as const) : []),
    ...orderedEnabledOwnRelays(remote).map(({ name, url }) => ({ name, url })),
  ]
}

/** Keeps legacy single-relay fields (`relay`, `ownRelayEnabled`, `ownRelay`) synchronized with multi-relay fields. */
export function syncLegacyRelayFields(remote: SettingsFile['remote']): void {
  if (!isRelayRoutingMode(remote.relayMode)) remote.relayMode = 'priority'
  remote.relayOrder = normalizeRelayOrder(remote.relayOrder, remote.ownRelays)
  remote.relay = remote.officialRelay || remote.communityRelay
  const enabledOwn = orderedEnabledOwnRelays(remote)
  const primary = enabledOwn[0] ?? remote.ownRelays[0] ?? null
  remote.ownRelayEnabled = enabledOwn.length > 0
  remote.ownRelay = primary ? { url: primary.url, pin: primary.pin } : null
  if (
    remote.webhookRelayId !== null &&
    !remote.ownRelays.some((entry) => entry.id === remote.webhookRelayId)
  ) {
    remote.webhookRelayId = null
  }
}

/** Devices connecting over TCP on the same network or a VPN, without the relay. */
export interface DirectSettings {
  enabled: boolean
  /** Serve the web client over cleartext HTTP on the direct port (opt-in; off by default). */
  web: boolean
  // Picked at random the first time direct connections turn on, then kept, so firewall rules and
  // forwarded ports stay valid.
  port: number | null
  addresses: DirectAddress[] // the owner's own, such as a forwarded port, listed before the found
  // The interfaces and addresses to listen on; null, or absent in an older file, for every one.
  listen?: DirectListen
}

/** Where a link opens: the system's default browser, or the session's page in Kettu's browser. */
export type LinkDestination = 'browser' | 'session'
export type OpenLinksIn = LinkDestination | 'ask'

export {
  isOwnSidebarPage,
  isSidebarPage,
  readSidebarOrder,
  readSidebarPages,
  SIDEBAR_PAGES,
  type OwnSidebarPage,
  type SidebarPage,
} from './sidebar-pages'

/** The most sites the "Always open" choice remembers. */
export const MAX_LINK_SITES = 500

// Lowercase labels of letters, digits and hyphens, or an IPv6 address in brackets.
const LINK_SITE = /^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])$/

/** Whether a host can be remembered for "Always open", as the URL parser writes hosts. */
export function isLinkSite(site: string): boolean {
  return site.length <= 253 && LINK_SITE.test(site)
}

/** An agent added beside a harness's default one, with a configuration folder of its own. */
export interface AddedAgent {
  id: AgentId // `<harness>~<slug>`, see `addedAgentId`
  name: string
  configDir: string // Kettu's own new folder, or one picked in a native dialog
  created: boolean // Kettu made the folder, so removing the agent offers to move it to the trash
  color?: AgentColor // the dot on its mark; absent in files from before it, see `agentColor`
  /**
   * Google Antigravity only: link `<configDir>/.gemini/config` to `~/.gemini/config` so global
   * rules, skills and MCP config stay shared while sign-in and sessions remain isolated.
   * Defaults to false (full environment isolation).
   */
  sharedConfig?: boolean
}

/** The colors of the dot that sets an added agent's mark apart from its harness's default. */
export const AGENT_COLORS = ['teal', 'violet', 'amber', 'rose', 'green', 'slate'] as const
export type AgentColor = (typeof AGENT_COLORS)[number]

export function isAgentColor(value: unknown): value is AgentColor {
  return (AGENT_COLORS as readonly unknown[]).includes(value)
}

/** An added agent's dot: its own color, else one by its place in the list; null for a default agent. */
export function agentColor(agents: readonly AddedAgent[], id: AgentId): AgentColor | null {
  const index = agents.findIndex((agent) => agent.id === id)
  if (index < 0) return null
  return agents[index]!.color ?? AGENT_COLORS[index % AGENT_COLORS.length]!
}

/** The color a new agent gets: the first no other added agent has, else the first. */
export function nextAgentColor(agents: readonly AddedAgent[]): AgentColor {
  const taken = new Set(agents.map((agent) => agentColor(agents, agent.id)))
  return AGENT_COLORS.find((color) => !taken.has(color)) ?? AGENT_COLORS[0]
}

/** The longest name an added agent may have. */
export const AGENT_NAME_CHARS = 40

/** The variable that moves each harness's configuration folder, for those that carry agents. */
export const CONFIG_VARIABLES: Partial<Record<HarnessId, string>> = {
  'claude-code': 'CLAUDE_CONFIG_DIR',
  codex: 'CODEX_HOME',
  deepseek: 'DSH_HOME',
  codebuddy: 'CODEBUDDY_CONFIG_DIR',
  zcode: 'ZCODE_DATA_BASE_DIR',
  kiro: 'KIRO_HOME',
  trae: 'TRAE_HOME',
}

/** The six classic selectable desktop app icons, in picker order. */
export const CLASSIC_APP_ICONS = [
  'kettu',
  'ink',
  'paper',
  'orange-flat',
  'ink-sheets',
  'paper-sheets',
] as const

/** The nine origami selectable desktop app icons, in picker order. */
export const ORIGAMI_APP_ICONS = [
  'origami-kettu',
  'origami-warm',
  'origami-orange',
  'origami-ink',
  'origami-paper',
  'origami-night',
  'origami-sage',
  'origami-indigo',
  'origami-rose',
] as const

/** The four selectable desktop app icons of a fox curled into its tail, in picker order. */
export const CURLED_APP_ICONS = [
  'curled-warm',
  'curled-night',
  'curled-snow',
  'curled-ink',
] as const

/** All selectable desktop app icons, in picker order. */
export const APP_ICONS = [...CLASSIC_APP_ICONS, ...ORIGAMI_APP_ICONS, ...CURLED_APP_ICONS] as const
export type AppIcon = (typeof APP_ICONS)[number]

export function isAppIcon(value: unknown): value is AppIcon {
  return (APP_ICONS as readonly unknown[]).includes(value)
}

/** Accepts every selectable icon id and the legacy `'default'` alias; returns null otherwise. */
export function normalizeAppIcon(value: unknown): AppIcon | null {
  if (value === 'default') return 'kettu'
  return isAppIcon(value) ? value : null
}

/** Interface text size bounds, default and presets (in px); replies, code and the terminal keep theirs. */
export const UI_SIZE_MIN = 12
export const UI_SIZE_MAX = 16
export const DEFAULT_UI_SIZE = 13
export const UI_SIZE_PRESETS = [12, 13, 14, 15, 16] as const
export type UiSize = number

/** A whole number of pixels from 12 to 16; null otherwise. */
export function normalizeUiSize(value: unknown): UiSize | null {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= UI_SIZE_MIN &&
    value <= UI_SIZE_MAX
    ? value
    : null
}

/** Text size bounds, default and presets (composer in px; thread prose 1 px less). */
export const TEXT_SIZE_MIN = 12
export const TEXT_SIZE_MAX = 22
export const DEFAULT_TEXT_SIZE = 15
export const TEXT_SIZE_PRESETS = [12, 13, 14, 15, 16, 17, 18, 20, 22] as const
export type TextSize = number

const LEGACY_TEXT_SIZES: Readonly<Record<string, number>> = {
  small: 14,
  default: 15,
  large: 16,
}

export function isTextSize(value: unknown): value is TextSize {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TEXT_SIZE_MIN &&
    value <= TEXT_SIZE_MAX
  )
}

/** Accepts pixel values (12-22) and legacy named presets (`small`/`default`/`large`). */
export function normalizeTextSize(value: unknown): TextSize | null {
  if (isTextSize(value)) return value
  if (typeof value === 'string' && Object.hasOwn(LEGACY_TEXT_SIZES, value)) {
    return LEGACY_TEXT_SIZES[value]!
  }
  return null
}

/** Code font size bounds, default and presets (in px). */
export const CODE_SIZE_MIN = 10
export const CODE_SIZE_MAX = 20
export const DEFAULT_CODE_SIZE = 12
export const CODE_SIZE_PRESETS = [10, 11, 12, 13, 14, 15, 16, 18, 20] as const
export type CodeSize = number

const LEGACY_CODE_SIZES: Readonly<Record<string, number>> = {
  small: 11,
  default: 12,
  large: 13,
}

const LEGACY_CODE_SIZE_OFFSETS: Readonly<Record<number, number>> = {
  [-1]: 11,
  0: 12,
  1: 13,
}

export function isCodeSize(value: unknown): value is CodeSize {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= CODE_SIZE_MIN &&
    value <= CODE_SIZE_MAX
  )
}

/** Accepts pixel values (10-20) and legacy named presets (`small`/`default`/`large`). */
export function normalizeCodeSize(value: unknown): CodeSize | null {
  if (isCodeSize(value)) return value
  if (typeof value === 'string' && Object.hasOwn(LEGACY_CODE_SIZES, value)) {
    return LEGACY_CODE_SIZES[value]!
  }
  return null
}

/** Migrates persisted code sizes from pixel values, legacy named presets, or legacy (-1/0/+1) offsets. */
export function migrateCodeSize(value: unknown): CodeSize | null {
  const normalized = normalizeCodeSize(value)
  if (normalized !== null) return normalized
  if (typeof value === 'number' && Object.hasOwn(LEGACY_CODE_SIZE_OFFSETS, value)) {
    return LEGACY_CODE_SIZE_OFFSETS[value]!
  }
  return null
}

/** Terminal font size bounds, default and presets (in px). */
export const TERMINAL_FONT_SIZE_MIN = 9
export const TERMINAL_FONT_SIZE_MAX = 24
export const DEFAULT_TERMINAL_FONT_SIZE = 13
export const TERMINAL_FONT_SIZE_PRESETS = [10, 11, 12, 13, 14, 15, 16, 18, 20, 24] as const
export type TerminalFontSize = number

export function isTerminalFontSize(value: unknown): value is TerminalFontSize {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= TERMINAL_FONT_SIZE_MIN &&
    value <= TERMINAL_FONT_SIZE_MAX
  )
}

/** The default width presets for the conversation column (thread and composer). */
/**
 * How the sidebar lays out several computers: `byHost` puts each computer's Bots, pins and projects
 * under its heading; `flat` lists every computer's Bots in one section and their pins and projects
 * in another, with no computer headings. They look the same while one computer is shown.
 */
export const SIDEBAR_ARRANGEMENTS = ['byHost', 'flat'] as const
export type SidebarArrangement = (typeof SIDEBAR_ARRANGEMENTS)[number]

export function readSidebarArrangement(value: unknown): SidebarArrangement {
  return value === 'flat' ? 'flat' : 'byHost'
}

/** How this computer is labeled when it has no custom name. */
export const THIS_COMPUTER_NAMES = ['thisComputer', 'systemName'] as const
export type ThisComputerName = (typeof THIS_COMPUTER_NAMES)[number]

export const CONVERSATION_WIDTHS = ['standard', 'wide'] as const
export type ConversationWidth = (typeof CONVERSATION_WIDTHS)[number]

export function isConversationWidth(value: unknown): value is ConversationWidth {
  return (CONVERSATION_WIDTHS as readonly unknown[]).includes(value)
}

/** How compact token and usage counts are abbreviated: follow the interface language or always K / M / B. */
export const TOKEN_UNITS = ['locale', 'kmb'] as const
export type TokenUnit = (typeof TOKEN_UNITS)[number]

export function isTokenUnit(value: unknown): value is TokenUnit {
  return (TOKEN_UNITS as readonly unknown[]).includes(value)
}

/** What the per-turn usage button under an assistant reply displays when a price is known. */
export const TURN_USAGE_DISPLAYS = ['cost', 'tokens', 'both'] as const
export type TurnUsageDisplay = (typeof TURN_USAGE_DISPLAYS)[number]

export function isTurnUsageDisplay(value: unknown): value is TurnUsageDisplay {
  return (TURN_USAGE_DISPLAYS as readonly unknown[]).includes(value)
}

/** Live usage indicators that can appear on the session composer bar. */
export const USAGE_INDICATORS = ['context', 'quota', 'reset', 'cacheHit'] as const
export type UsageIndicator = (typeof USAGE_INDICATORS)[number]

export const DEFAULT_USAGE_INDICATORS: readonly UsageIndicator[] = ['context', 'quota', 'reset']

export function isUsageIndicator(value: unknown): value is UsageIndicator {
  return (USAGE_INDICATORS as readonly unknown[]).includes(value)
}

/** Reads stored composer usage indicators leniently: preserves canonical order and drops unknown entries. */
export function readUsageIndicators(value: unknown): UsageIndicator[] {
  if (!Array.isArray(value)) return [...DEFAULT_USAGE_INDICATORS]
  const kept = new Set<UsageIndicator>()
  for (const item of value) {
    if (isUsageIndicator(item)) kept.add(item)
  }
  return USAGE_INDICATORS.filter((item) => kept.has(item))
}

/** Interface zoom bounds (50%-200%), default (100%) and stepped presets. */
export const ZOOM_PERCENT_MIN = 50
export const ZOOM_PERCENT_MAX = 200
export const DEFAULT_ZOOM_PERCENT = 100
export const ZOOM_MIN = ZOOM_PERCENT_MIN / 100
export const ZOOM_MAX = ZOOM_PERCENT_MAX / 100
export const ZOOM_PRESET_PERCENTS = [80, 90, 100, 110, 125, 150, 175, 200] as const
export const ZOOM_LEVELS = [0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const
export type ZoomLevel = number
export type ZoomStep = -1 | 0 | 1

const ZOOM_EPSILON = 1e-6

/** Normalizes a zoom scale factor representing a whole percent from 50% to 200%; null otherwise. */
export function normalizeZoom(value: unknown): ZoomLevel | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const percent = Math.round(value * 100)
  if (percent < ZOOM_PERCENT_MIN || percent > ZOOM_PERCENT_MAX) return null
  if (Math.abs(value * 100 - percent) > ZOOM_EPSILON) return null
  return percent / 100
}

export function isZoomLevel(value: unknown): value is ZoomLevel {
  return normalizeZoom(value) !== null
}

export type ProxySettings =
  | { mode: 'environment' }
  | { mode: 'off' }
  | {
      mode: 'custom'
      url: string
      noProxy: string
      /** Opt-in: apply this custom proxy and its bypass list to Kettu's built-in browser. */
      applyToBrowser?: boolean
    }

/** 内置浏览器独立代理模式：跟随全局（默认）、不使用代理（直连）、自定义。 */
export const BROWSER_PROXY_MODES = ['follow', 'direct', 'custom'] as const
export type BrowserProxyMode = (typeof BROWSER_PROXY_MODES)[number]

/** 内置浏览器独立代理配置，仅作用于内置浏览器会话分区，不影响智能体、npx 与更新。 */
export type BrowserProxySettings =
  | { mode: 'follow' }
  | { mode: 'direct' }
  | {
      mode: 'custom'
      url: string
      noProxy: string
    }

/** 内置浏览器默认代理配置：跟随全局设置（兼容历史行为，无需迁移）。 */
export const DEFAULT_BROWSER_PROXY: BrowserProxySettings = { mode: 'follow' }

/** Per-agent proxy mode: follow global (default), no proxy (direct), or custom proxy URL. */
export const AGENT_PROXY_MODES = ['follow', 'direct', 'custom'] as const
export type AgentProxyMode = (typeof AGENT_PROXY_MODES)[number]

/** Per-agent proxy override applied only to that agent instance's runtime environment. */
export type AgentProxySettings =
  | { mode: 'follow' }
  | { mode: 'direct' }
  | {
      mode: 'custom'
      url: string
      noProxy: string
    }

/** Default per-agent proxy setting: follow the global proxy configuration. */
export const DEFAULT_AGENT_PROXY: AgentProxySettings = { mode: 'follow' }

/** Effective proxy decision for a single agent instance after merging global and per-agent rules. */
export type EffectiveAgentProxy =
  | { kind: 'environment' }
  | { kind: 'direct' }
  | {
      kind: 'custom'
      /** Whether the custom proxy came from this agent's override or the global proxy setting. */
      source: 'agent' | 'global'
      url: string
      noProxy: string
    }

/** 内置浏览器经三态策略合并后的最终代理决策。 */
export type EffectiveBrowserProxy =
  | { kind: 'system' }
  | { kind: 'direct' }
  | {
      kind: 'custom'
      /** 代理来源：浏览器独立自定义，或跟随全局自定义代理。 */
      source: 'browser' | 'global'
      url: string
      noProxy: string
    }

/** 支持的自定义代理 URL 协议列表（Electron/Chromium 会话可解析的协议）。 */
export const CUSTOM_PROXY_PROTOCOLS = ['http:', 'https:', 'socks:', 'socks4:', 'socks5:'] as const

/** 包含 SOCKS 语义的代理协议（均不支持在 Chromium/Electron 中使用内联账密认证）。 */
export const SOCKS_PROXY_PROTOCOLS = [
  'socks:',
  'socks4:',
  'socks4a:',
  'socks5:',
  'socks5h:',
] as const

/**
 * Custom proxy URL validation issues:
 * - `invalid`: not a supported http/https/socks proxy URL with a host
 * - `socks-credentials`: SOCKS proxy URL includes an inline username or password
 * - `path-query-fragment`: proxy URL includes a path, query string, or fragment
 */
export type CustomProxyUrlIssue = 'invalid' | 'socks-credentials' | 'path-query-fragment'

/**
 * Whether a parsed proxy URL carries a path (beyond an optional single trailing `/`), query
 * string, fragment, or backslash separator.
 */
export function hasProxyUrlPathQueryOrFragment(raw: string, parsed?: URL | null): boolean {
  const trimmed = raw.trim()
  const url = parsed ?? URL.parse(trimmed)
  if (!url) return false
  if (url.pathname !== '' && url.pathname !== '/') return true
  if (url.search !== '' || url.hash !== '') return true
  const schemeEnd = trimmed.indexOf('://')
  if (schemeEnd < 0) return false
  const afterAuthority = trimmed.slice(schemeEnd + 3)
  const suffixStart = afterAuthority.search(/[\\/?#]/)
  if (suffixStart < 0) return false
  return afterAuthority.slice(suffixStart) !== '/'
}

/**
 * Whether a raw custom proxy URL with a supported scheme specifies an explicit numeric port
 * outside the valid TCP/UDP range (1 to 65535), such as `:0`, `:00`, or `:65536`.
 */
export function hasInvalidCustomProxyPort(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return false
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(trimmed)
  if (!schemeMatch) return false
  const protocol = `${schemeMatch[1]!.toLowerCase()}:`
  if (!(CUSTOM_PROXY_PROTOCOLS as readonly string[]).includes(protocol)) return false
  const afterScheme = trimmed.slice(schemeMatch[0].length)
  const authorityEnd = afterScheme.search(/[\\/?#]/)
  const authority = authorityEnd < 0 ? afterScheme : afterScheme.slice(0, authorityEnd)
  const at = authority.lastIndexOf('@')
  const hostPort = at < 0 ? authority : authority.slice(at + 1)
  const portMatch = hostPort.startsWith('[')
    ? /^\[[^\]]+\]:(\d+)$/.exec(hostPort)
    : /^[^:]+:(\d+)$/.exec(hostPort)
  if (!portMatch) return false
  const port = Number(portMatch[1])
  return !Number.isSafeInteger(port) || port < 1 || port > 65535
}

/**
 * Validates a custom proxy URL:
 * - rejects inline credentials on SOCKS URLs (unsupported by Chromium/Electron)
 * - requires an explicit supported scheme (`http:`, `https:`, `socks:`, `socks4:`, `socks5:`) with a host
 * - rejects port 0 (WHATWG URL accepts `:0`, which is not a usable proxy port)
 * - rejects paths, queries, and fragments (a single trailing `/` is allowed and stripped on save)
 */
export function checkCustomProxyUrl(raw: string): CustomProxyUrlIssue | null {
  const trimmed = raw.trim()
  if (!trimmed || /\s/.test(trimmed)) return 'invalid'
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return 'invalid'
  const parsed = URL.parse(trimmed)
  if (!parsed || !parsed.hostname) return 'invalid'
  if (parsed.port === '0') return 'invalid'
  if (
    (SOCKS_PROXY_PROTOCOLS as readonly string[]).includes(parsed.protocol) &&
    (parsed.username !== '' || parsed.password !== '')
  ) {
    return 'socks-credentials'
  }
  if (!(CUSTOM_PROXY_PROTOCOLS as readonly string[]).includes(parsed.protocol)) {
    return 'invalid'
  }
  if (hasProxyUrlPathQueryOrFragment(trimmed, parsed)) {
    return 'path-query-fragment'
  }
  return null
}

/**
 * Normalizes a custom proxy URL for storage by trimming whitespace and removing a single trailing
 * slash when the URL is otherwise valid.
 */
export function normalizeCustomProxyUrl(raw: string): string {
  const trimmed = raw.trim()
  if (checkCustomProxyUrl(trimmed) !== null) return trimmed
  return trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed
}

/**
 * Whether a saved custom proxy URL is unusable (malformed or includes a path, query, or fragment)
 * and must be ignored at runtime rather than exported or applied.
 */
export function isUnusableSavedCustomProxyUrl(raw: string): boolean {
  const issue = checkCustomProxyUrl(raw)
  return (
    issue === 'invalid' || issue === 'path-query-fragment' || hasProxyUrlPathQueryOrFragment(raw)
  )
}

/** 判断代理配置是否为带用户名或密码的自定义 SOCKS 代理。 */
export function hasUnsupportedSocksProxyCredentials(proxy: ProxySettings): boolean {
  return proxy.mode === 'custom' && checkCustomProxyUrl(proxy.url) === 'socks-credentials'
}

/** 判断内置浏览器独立代理配置是否为带用户名或密码的自定义 SOCKS 代理。 */
export function hasUnsupportedSocksBrowserProxyCredentials(
  browserProxy: BrowserProxySettings | undefined,
): boolean {
  return (
    browserProxy?.mode === 'custom' && checkCustomProxyUrl(browserProxy.url) === 'socks-credentials'
  )
}

/** Whether a per-agent custom proxy URL carries unsupported SOCKS credentials. */
export function hasUnsupportedSocksAgentProxyCredentials(
  agentProxy: AgentProxySettings | undefined,
): boolean {
  return (
    agentProxy?.mode === 'custom' && checkCustomProxyUrl(agentProxy.url) === 'socks-credentials'
  )
}

/**
 * Resolves the effective proxy policy for an agent instance:
 * - `direct`: strip all proxy variables and connect directly regardless of global/OS proxy;
 * - `custom`: use this agent's custom proxy URL and bypass list;
 * - `follow` (default): inherit the global proxy setting.
 */
export function resolveEffectiveAgentProxy(
  globalProxy: ProxySettings,
  agentProxy: AgentProxySettings = DEFAULT_AGENT_PROXY,
): EffectiveAgentProxy {
  if (agentProxy.mode === 'direct') return { kind: 'direct' }
  if (agentProxy.mode === 'custom') {
    return {
      kind: 'custom',
      source: 'agent',
      url: agentProxy.url,
      noProxy: agentProxy.noProxy,
    }
  }
  if (globalProxy.mode === 'off') return { kind: 'direct' }
  if (globalProxy.mode === 'custom') {
    return {
      kind: 'custom',
      source: 'global',
      url: globalProxy.url,
      noProxy: globalProxy.noProxy,
    }
  }
  return { kind: 'environment' }
}

/** Whether a proxy setting routes Kettu's built-in browser through the custom proxy. */
export function appliesCustomProxyToBrowser(
  proxy: ProxySettings,
): proxy is Extract<ProxySettings, { mode: 'custom' }> & { applyToBrowser: true } {
  return proxy.mode === 'custom' && proxy.applyToBrowser === true
}

/**
 * 解析内置浏览器当前实际生效的代理策略：
 * - `direct`：强制直连，忽略全局代理与操作系统代理；
 * - `custom`：使用浏览器独立自定义代理及绕过规则；
 * - `follow`（默认）：沿用既有逻辑，仅当全局为自定义代理且开启 `applyToBrowser` 时走全局代理，否则跟随系统代理。
 */
export function resolveEffectiveBrowserProxy(
  globalProxy: ProxySettings,
  browserProxy: BrowserProxySettings = DEFAULT_BROWSER_PROXY,
): EffectiveBrowserProxy {
  if (browserProxy.mode === 'direct') return { kind: 'direct' }
  if (browserProxy.mode === 'custom') {
    return {
      kind: 'custom',
      source: 'browser',
      url: browserProxy.url,
      noProxy: browserProxy.noProxy,
    }
  }
  if (globalProxy.mode === 'off') return { kind: 'direct' }
  if (appliesCustomProxyToBrowser(globalProxy)) {
    return {
      kind: 'custom',
      source: 'global',
      url: globalProxy.url,
      noProxy: globalProxy.noProxy,
    }
  }
  return { kind: 'system' }
}

export const DEFAULT_SETTINGS: SettingsFile = {
  version: 1,
  agentRegistrationVersion: 1,
  remoteDirectVersion: 1,
  startedSessionsLimitsVersion: 1,
  usageLogsVersion: 1,
  initialSetup: { done: false },
  general: {
    language: 'system',
    defaultAgent: null,
    defaultAgentUnset: 'last',
    lastUsedAgent: null,
    sendKey: 'enter',
    runningSend: 'queue',
    restoreLastSession: true,
    newSessionList: 'sessions',
    confirmQuitWhileRunning: true,
    openAtLogin: false,
    background: false,
    minimizeOnClose: false,
    trayIcon: true,
    sessionTitles: true,
    promptSuggestions: true,
    continueAfterLimit: true,
    autoResumeAfterUpdate: true,
    autoSwitchAccountOnLimit: false,
    autoArchiveFinishedSessions: true,
    autoArchiveFinishedBotWork: false,
    archiveInactiveDays: null,
    archiveInactiveConfirmedDays: null,
    agentPasswords: false,
    strictPermissions: false,
    toolLoopAbortCap: null,
    documentProjectFiles: false,
    replyCards: 'auto',
    lightModel: { mode: 'small' },
    localizeUpstreamTitles: true,
    sessionTitleConstraints: '',
    thinkingTranslationModel: { mode: 'follow' },
    scratchRoot: null,
    scratchSessionSubdirs: true,
  },
  thread: {
    outlineSummaries: true,
    promptCacheExpiryNotice: true,
    promptCacheDropNotice: false,
    guidedQuestions: false,
    autoHideFloatingBoard: true,
    restorePromptOnCancel: false,
    restoreAttachmentsOnCancel: false,
    autoExpandTools: 'none',
    autoExpandDepth: 'details',
    thoughtExpand: 'collapsed',
    autoCollapseAfterTurn: false,
    confirmLinks: true,
    openLinksIn: 'browser',
    alwaysOpenIn: {},
    autoTranslateThoughts: false,
    webLinkPreviews: true,
  },
  browser: {
    defaultEngine: 'builtin',
    isolateTabs: true,
    autoCloseTabs: true,
    autoTakeOverOnInteract: false,
    idleDetach: '60s',
    proxy: { ...DEFAULT_BROWSER_PROXY },
  },
  appearance: {
    theme: 'system',
    colorTheme: BUILTIN_THEME_ID,
    themeMix: {},
    themeComponents: {},
    trustInKettuLook: false,
    appIcon: 'kettu',
    macSyncAppBundleIcon: false,
    trayIconStyle: null,
    trayIconColor: DEFAULT_TRAY_ICON_COLOR,
    effortStyle: 'morph',
    effortGlow: false,
    effortTranslated: false,
    modelLine: DEFAULT_MODEL_LINE,
    uiSize: DEFAULT_UI_SIZE,
    textSize: DEFAULT_TEXT_SIZE,
    codeSize: DEFAULT_CODE_SIZE,
    codeLigatures: false,
    conversationWidth: 'standard',
    codeBlockWrap: false,
    codeBlockExpand: false,
    newSessionGlow: true,
    reduceMotion: 'system',
    backgroundMotion: false,
    powerSaving: false,
    // 默认 100% 原始缩放，重置（Cmd+0 / 设置页重置）也回到 100%；已保存的自定义缩放（含旧版 110%）保持不变。
    zoom: 1,
    alwaysOnTop: false,
    sidebarStyle: DEFAULT_SIDEBAR_STYLE,
    sidebarHover: true,
    sidebarAutoFollow: true,
    sidebarActivityTime: true,
    closeSidePanelWithLastTab: false,
    sidebarArrangement: 'byHost',
    projectSort: 'manual',
    thisComputerName: 'thisComputer',
    sidebarOrder: [...SIDEBAR_PAGES],
    sidebarHidden: [],
    pluginSlots: {},
    toolbarLeft: [...DEFAULT_TOOLBAR_LEFT],
    toolbarRight: [...DEFAULT_TOOLBAR_RIGHT],
    toolbarHidden: [...DEFAULT_TOOLBAR_HIDDEN],
    trayWidgets: cloneTrayWidgets(DEFAULT_TRAY_WIDGETS),
    fonts: {},
  },
  notifications: {
    permission: true,
    turnEnded: true,
    error: true,
    routines: true,
    subSessions: false,
    botWork: false,
    updates: true,
    planLimits: true,
    plugins: true,
    pluginKinds: {},
    sound: false,
    soundTiming: DEFAULT_NOTIFICATION_SOUND_TIMING,
    sounds: { ...DEFAULT_NOTIFICATION_SOUNDS },
    toastDuration: DEFAULT_IN_APP_TOAST_DURATION,
    badge: true,
    island: true,
    islandStyle: 'auto',
    islandDisplay: { mode: 'follow' },
  },
  agents: {},
  addedAgents: [],
  disabledAgents: [],
  agentOrder: [],
  proxy: { mode: 'environment' },
  agentProxies: {},
  terminal: { fontSize: DEFAULT_TERMINAL_FONT_SIZE, ctrlCopyPaste: false },
  git: {
    backgroundFetch: false,
    worktreeRoot: null,
    newSessionWorkspace: DEFAULT_NEW_SESSION_WORKSPACE,
    autoFixMaxFailures: AUTOFIX_MAX_FAILURES,
  },
  mcp: { kettu: { off: [], external: { ...DEFAULT_EXTERNAL_MCP_SETTINGS } } },
  cli: { agents: { ...DEFAULT_CLI_SETTINGS.agents } },
  marketplace: { mcp: [], skills: [] },
  startModes: {},
  atLimit: {},
  idleSessions: {
    release: 'auto',
    outOfView: 5,
    inView: 30,
    limit: null,
    compact: false,
    compactMinPercent: DEFAULT_IDLE_COMPACT_MIN_PERCENT,
    compactLeadMinutes: DEFAULT_IDLE_COMPACT_LEAD_MINUTES,
    compactShortCache: false,
  },
  workflow: {
    enabled: true,
    maxWorkingSteps: DEFAULT_WORKING_STEPS,
    defaultStepAgent: DEFAULT_WORKFLOW_STEP_AGENT,
    customModels: {},
    customModelTiers: {},
  },
  startedSessions: { ...DEFAULT_STARTED_LIMITS },
  bots: { ...DEFAULT_BOT_GLOBAL_SETTINGS },
  updates: {
    automatic: 'download',
    source: 'auto',
    channel: 'stable',
    autoUpdateSafeExtensions: true,
    checkAgents: true,
  },
  privacy: { hideAccount: false },
  diagnostics: { verboseUntil: null },
  usage: {
    fromComputer: true,
    sidebar: 'today',
    limits: 'used',
    tokenUnit: 'locale',
    turnDisplay: 'cost',
    indicators: [...DEFAULT_USAGE_INDICATORS],
  },
  remote: {
    enabled: false,
    name: null,
    direct: { enabled: true, web: false, port: null, addresses: [], listen: null },
    terminal: true,
    relay: true,
    relayMode: 'priority',
    officialRelay: false,
    communityRelay: true,
    ownRelays: [],
    relayOrder: [...DEFAULT_RELAY_ORDER],
    webhookRelayId: null,
    relayRegions: null,
    relayPreference: 'auto',
    autoUpdateSshDaemons: false,
    ownRelayEnabled: false,
    ownRelay: null,
    discoverable: true,
    webRemoteAdmin: false,
    preventSleep: 'off',
    allowUserForwards: true,
    allowLanForwards: false,
    inbox: { ...DEFAULT_REMOTE_INBOX_SETTINGS },
  },
  computerUse: {
    enabled: false,
    allowRemoteAgentAutomation: false,
    allowedApps: [],
    blockedApps: [],
    pauseOnUse: true,
    stopShortcut: '',
  },
  remoteDesktop: { ...DEFAULT_REMOTE_DESKTOP_SETTINGS },
  shortcuts: {
    overrides: {},
    toggleWindow: '',
    captureArea: '',
    captureAreaGlobal: false,
    stopSession: DEFAULT_STOP_SESSION_SHORTCUT,
  },
  hostWorkspaces: [],
  cloud: { enabled: true, marketplaceCatalog: false },
  onboarding: { done: false, step: 'welcome' },
}

/** The zoom one preset step in (1) or out (-1), held at the ends; 0 returns to 100%. */
export function stepZoom(zoom: ZoomLevel, step: ZoomStep): ZoomLevel {
  if (step === 0) return DEFAULT_SETTINGS.appearance.zoom
  if (step > 0) {
    const next = ZOOM_LEVELS.find((level) => level > zoom + ZOOM_EPSILON)
    return next ?? Math.max(zoom, ZOOM_LEVELS[ZOOM_LEVELS.length - 1]!)
  }
  for (let i = ZOOM_LEVELS.length - 1; i >= 0; i--) {
    if (ZOOM_LEVELS[i]! < zoom - ZOOM_EPSILON) return ZOOM_LEVELS[i]!
  }
  return Math.min(zoom, ZOOM_LEVELS[0]!)
}

/**
 * Changes to a kept list, applied to the list the settings owner holds when the patch arrives:
 * `put` adds an entry or replaces the one with its id, in place, and `remove` drops ids. Removes
 * apply first.
 */
export interface ListEdit<T> {
  put?: T[]
  remove?: string[]
}

export function applyListEdit<T extends { id: string }>(
  list: readonly T[],
  edit: ListEdit<T>,
): T[] {
  const removed = new Set(edit.remove)
  const next = list.filter((item) => !removed.has(item.id))
  for (const item of edit.put ?? []) {
    const at = next.findIndex((other) => other.id === item.id)
    if (at < 0) next.push(item)
    else next[at] = item
  }
  return next
}

/**
 * A change from the renderer. Sections merge key by key; `proxy` is replaced whole.
 * Executable paths and configuration folders can only be cleared here (`null`); setting one goes
 * through a native dialog in main, so the renderer never sends a path to a program or folder.
 */
export interface SettingsPatch {
  general?: Partial<SettingsFile['general']>
  thread?: Partial<SettingsFile['thread']>
  browser?: Partial<SettingsFile['browser']>
  appearance?: Partial<SettingsFile['appearance']>
  notifications?: Omit<Partial<SettingsFile['notifications']>, 'sounds'> & {
    sounds?: Partial<NotificationSoundMap>
  }
  agents?: Partial<
    Record<
      HarnessId,
      {
        binaryPath?: null
        configDir?: null
        hidden?: boolean
        enabled?: boolean
        uninstalled?: boolean
        autoUpdate?: boolean
        permissionModes?: boolean
        autoCompactThreshold?: number | false | null
      }
    >
  >
  proxy?: ProxySettings
  agentProxies?: Partial<Record<AgentId, AgentProxySettings | null>> // merged by agent; null or follow clears one
  terminal?: {
    shellPath?: null
    fontSize?: SettingsFile['terminal']['fontSize']
    fontFamily?: string | null // null goes back to the theme's code font
    ctrlCopyPaste?: boolean
  }
  git?: Partial<SettingsFile['git']>
  mcp?: {
    kettu?: {
      off?: AgentId[]
      external?: Partial<ExternalMcpSettings>
      disabledGroups?: KettuBuiltinGroup[]
      disabledTools?: string[]
    }
  } // off / disabledGroups / disabledTools 按需替换，external 按字段合并，未传入的字段保留现有值
  cli?: {
    agents?: Partial<CliAgentsSettings>
  }
  // Each list is replaced whole, then its edit is applied; an edit is for a client that must not
  // overwrite what another changed meanwhile.
  marketplace?: {
    mcp?: MarketServer[]
    skills?: MarketSkill[]
    mcpEdit?: ListEdit<MarketServer>
    skillsEdit?: ListEdit<MarketSkill>
    disabledBuiltinSkills?: string[]
  }
  disabledAgents?: AgentId[] // replaced whole
  agentOrder?: AgentId[] // replaced whole
  startModes?: Partial<Record<AgentId, string | null>> // merged by agent; null clears one
  atLimit?: Partial<Record<AgentId, AtLimitRule | null>> // merged by agent; null clears one
  idleSessions?: Partial<SettingsFile['idleSessions']>
  workflow?: Partial<SettingsFile['workflow']>
  startedSessions?: Partial<SettingsFile['startedSessions']>
  bots?: Partial<BotGlobalSettings>
  updates?: Partial<SettingsFile['updates']>
  privacy?: Partial<SettingsFile['privacy']>
  diagnostics?: Partial<SettingsFile['diagnostics']>
  computerUse?: Partial<SettingsFile['computerUse']> // allowedApps and blockedApps are replaced whole
  remoteDesktop?: Partial<SettingsFile['remoteDesktop']>
  shortcuts?: Partial<SettingsFile['shortcuts']> // overrides is replaced whole
  hostWorkspaces?: HostWorkspace[] // replaced whole; kept local to this client
  cloud?: Partial<SettingsFile['cloud']>
  onboarding?: Partial<OnboardingState>
  usage?: Partial<SettingsFile['usage']>
  remote?: {
    enabled?: boolean
    name?: string | null
    // `port` from 1024: below it a port may need privileges; the list is replaced whole.
    direct?: {
      enabled?: boolean
      web?: boolean
      port?: number
      addresses?: DirectAddress[]
      listen?: DirectListen
    }
    terminal?: boolean
    // Boolean switches cloud relay pools; legacy choice strings remain accepted.
    relay?: RelayChoice | boolean
    // Host-level routing mode across configured relays ('priority' | 'auto').
    relayMode?: RelayRoutingMode
    // Whether the paid official relay pool is enabled in the host chain.
    officialRelay?: boolean
    // Whether the free community relay pool is enabled in the host chain.
    communityRelay?: boolean
    // Ordered routing slots ('official', 'community', 'own:<id>').
    relayOrder?: string[]
    // Optional explicit self-hosted relay ID bound for Bot webhooks (null = auto).
    webhookRelayId?: string | null
    // Explicit official relay region ids for the host, or null for automatic selection.
    relayRegions?: string[] | null
    // Client-side preferred relay node ('auto', 'official:<id>', or 'own:<origin>').
    relayPreference?: string
    // Client-side toggle: automatically update connected SSH host daemons with Kettu Desktop.
    autoUpdateSshDaemons?: boolean
    // Enables or disables the saved own relay without touching the official relay toggle.
    ownRelayEnabled?: boolean
    discoverable?: boolean
    webRemoteAdmin?: boolean
    preventSleep?: RemotePreventSleep
    allowUserForwards?: boolean
    allowLanForwards?: boolean
    inbox?: Partial<RemoteInboxSettings>
  }
}

/** Non-secret Bot webhook ingress summary pushed from main/daemon to agent-host. */
export interface HostWebhookRouteInfo {
  mode: 'official' | 'own-relay' | 'none'
  baseUrl: string | null
  unavailable?: 'own_relay_upgrade_required' | null
}

/** The part of the settings the agent host receives. */
export interface HostSettings {
  /** The settings could not be read and these stand in, so nothing is cleaned up by them. */
  unread?: true
  locale: Locale // the language of the text the host writes for the user
  hostName?: string | null // custom name for this computer (`remote.name`); null falls back to OS hostname
  /** Resolved Bot webhook ingress summary (official connectors vs self-hosted relay). */
  webhookRoute?: HostWebhookRouteInfo
  initialSetupDone: boolean // the first start has run, so the host does not offer it again
  agents: SettingsFile['agents']
  addedAgents: AddedAgent[]
  disabledAgents: AgentId[]
  agentOrder?: AgentId[]
  proxy: ProxySettings
  /** Active primary self-hosted relay URL when enabled, kept for compatibility. */
  ownRelayUrl?: string | null
  /** All enabled self-hosted relay URLs in host priority order, auto-bypassed in NO_PROXY. */
  ownRelayUrls?: string[]
  /** Per-agent proxy overrides; absent from older hosts or test fixtures, which follow global. */
  agentProxies?: SettingsFile['agentProxies']
  git: SettingsFile['git']
  mcp: SettingsFile['mcp']
  cli?: CliSettings
  marketplace: SettingsFile['marketplace']
  startModes: SettingsFile['startModes']
  /** Per-agent quota-exhausted rules; absent from older hosts or test fixtures. */
  atLimit?: SettingsFile['atLimit']
  idleSessions: SettingsFile['idleSessions']
  workflow: SettingsFile['workflow']
  startedSessions: SettingsFile['startedSessions']
  bots?: BotGlobalSettings
  usage: {
    fromComputer: boolean
    limits?: SettingsFile['usage']['limits']
    disabledLogAgents?: AgentId[]
    customLogPaths?: Partial<Record<AgentId, string[]>>
  }
  sessionTitles: boolean // write a title for a session its agent leaves untitled
  promptSuggestions: boolean // ask the agent for a guess at the next message after each turn
  continueAfterLimit: boolean // carry a session on when the window that stopped it resets
  /** Automatically resume interrupted sessions after an app update restart; omitted/true means enabled. */
  autoResumeAfterUpdate?: boolean
  /** 遇限额时自动切换至同 Harness 同模型就绪备用账号；缺省或 false 表示不自动切换。 */
  autoSwitchAccountOnLimit?: boolean
  /** 允许智能体按需归档普通顶层会话；缺省或 true 表示授予归档权限，false 表示禁止。 */
  autoArchiveFinishedSessions?: boolean
  /** 允许自动归档已完成的 Bot 工作会话；缺省或 false 表示关闭。 */
  autoArchiveFinishedBotWork?: boolean
  /** Archive sessions without activity for this many days; omitted or null means never. */
  archiveInactiveDays?: IdleArchiveDays | null
  /** The shortest such time the user agreed to on this computer. */
  archiveInactiveConfirmedDays?: IdleArchiveDays | null
  /** Notify when a Bot's background work session (`bot_work`) finishes a turn or fails; off by default. */
  botWorkNotifications?: boolean
  /** Notify when a session another session's agent started finishes a turn or fails; off by default. */
  subSessionNotifications?: boolean
  /** Whether agents draw cards in their replies; omitted means `auto`. */
  replyCards?: ReplyCardMode
  agentPasswords: boolean // agents may type passwords and codes, at a terminal's password prompt too
  /** Require confirmation cards for non-dangerous guardrails; defaults to false when omitted. */
  strictPermissions?: boolean
  toolLoopAbortCap?: ToolLoopAbortCap | null
  documentProjectFiles?: boolean // a new document of an agent's is saved into its project and synced
  lightModel: LightModel // which model Kettu's own requests ask
  localizeUpstreamTitles?: boolean // localize upstream English session titles for non-English UI
  sessionTitleConstraints?: string // optional custom naming constraints appended to session title prompts
  thinkingTranslationModel?: ThinkingTranslationModel // optional dedicated model override for thinking translations
  /** Custom default root directory for no-project (scratch) sessions; omitted/null uses the default scratch root. */
  scratchRoot?: string | null
  /** Whether new no-project sessions under a custom scratch root create isolated `scratch-*` subfolders; omitted/true means enabled. */
  scratchSessionSubdirs?: boolean
  /** Configured side-panel terminal shell path (`terminal.shellPath`), or null for default. */
  terminalShellPath?: string | null
  defaultAgent: AgentId | null // the agent new sessions start with, which answers artifacts' questions
  computerUse: ComputerUseSettings
  // Kettu's download service may be asked, as for the harness compatibility manifest: off in
  // Local mode and with GitHub only as the download source.
  downloadService: boolean
  /**
   * Whether the public read-only Kettu Marketplace catalog may be queried from this host
   * (`cloud.enabled || cloud.marketplaceCatalog`). Defaults to true when omitted.
   */
  marketplaceCatalog?: boolean
  /** Automatically apply low-risk Marketplace extension updates; defaults to true when omitted. */
  autoUpdateSafeExtensions?: boolean
  /** Look for the agents' newer versions by itself; defaults to true when omitted. */
  checkAgentUpdates?: boolean
}

/**
 * Whether this computer may read the public Kettu Marketplace catalog: always when Kettu cloud
 * is on, or in Local mode when the user turned on the anonymous read-only catalog switch.
 */
export function marketplaceCatalogEnabled(
  cloud: Partial<SettingsFile['cloud']> | undefined,
): boolean {
  if (!cloud) return true
  return cloud.enabled !== false || cloud.marketplaceCatalog === true
}

/**
 * Whether the desktop user has chosen Local or Account mode during first-run onboarding (or
 * already completed onboarding). While false, the desktop app must not contact Kettu's servers
 * or check for updates.
 */
export function isOnboardingModeSelected(
  onboarding: Partial<OnboardingState> | undefined,
): boolean {
  if (!onboarding) return true
  return onboarding.done === true || onboarding.step === 'sign-in' || onboarding.step === 'agents'
}

/**
 * Effective Kettu cloud state for the desktop app: only active once a mode has been selected in
 * onboarding (or onboarding is done) and `cloud.enabled` is true.
 */
export function effectiveDesktopCloudEnabled(
  settings: Pick<SettingsFile, 'cloud' | 'onboarding'>,
): boolean {
  return isOnboardingModeSelected(settings.onboarding) && settings.cloud.enabled
}

/**
 * Effective public Marketplace catalog state for the desktop app: stays off until onboarding
 * selects a mode, then follows `marketplaceCatalogEnabled`.
 */
export function effectiveDesktopMarketplaceCatalogEnabled(
  settings: Pick<SettingsFile, 'cloud' | 'onboarding'>,
): boolean {
  return isOnboardingModeSelected(settings.onboarding) && marketplaceCatalogEnabled(settings.cloud)
}

/** Whether Kettu injects its managed permission modes into interactive Pi sessions (off by default). */
export function piPermissionModesEnabled(
  settings: Partial<Pick<SettingsFile, 'agents'>> | Partial<Pick<HostSettings, 'agents'>>,
): boolean {
  return settings.agents?.pi?.permissionModes === true
}

/**
 * Context-window share (%) at which Kettu automatically sends `/compact` after a completed
 * Antigravity turn. Returns `null` when explicitly disabled (`false`), or the default `85` when
 * omitted.
 */
export function antigravityAutoCompactThreshold(
  settings:
    Partial<Pick<SettingsFile, 'agents'>> | Partial<Pick<HostSettings, 'agents'>> | undefined,
): number | null {
  const raw = settings?.agents?.antigravity?.autoCompactThreshold
  if (raw === false) return null
  if (typeof raw === 'number' && inCompactRange(AGY_AUTO_COMPACT_SPEC, raw)) return raw
  return AGY_AUTO_COMPACT_DEFAULT_PERCENT
}

/** The part of the settings the terminal host receives. */
export interface TerminalSettings {
  shellPath: string | null
  fontSize: SettingsFile['terminal']['fontSize']
  allowDevices: boolean // `remote.terminal`: paired devices' ports may use the terminals
}
