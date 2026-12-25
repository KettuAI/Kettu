import { resolveBotSettingsPage, type BotSettingsPageId } from '@shared/bot-settings-sections'
import { create } from 'zustand'
import type { Project } from '@shared/agent-host'
import {
  isArchivedSettingsPlace,
  normalizeArchivedProjectFilter,
  type ArchivedFilterNavigation,
} from '@shared/archived-filter'
import { DRAFT_BROWSER_PREFIX } from '@shared/browser'
import {
  canPanelFloatBoard,
  handoffDraftBoardState,
  readBoardPlacement,
  readNewSessionBoardMode,
  shouldAutoOpenNewSessionBoardPolicy,
  type BoardPlacement,
  type NewSessionBoardMode,
} from '@shared/board-placement'
import {
  applyManualFloatingBoardChange,
  applyNewSessionFloatingBoardDefault,
  clearAllFloatingBoardAutoHidden,
  clearPanelFloatingBoardAutoHidden,
  reconcileFloatingBoardSidePanelMapTransition,
  reconcileFloatingBoardSidePanelTransition,
} from '@shared/floating-board-auto-hide'
import { reconcileActiveWorkspaceFilter, type HostWorkspace } from '@shared/host-workspaces'
import {
  matchesSubmittedNewSessionDraft,
  resetNewSessionDraftOnDefaultAgentChange,
  resolveNewSessionDraftAgent,
  shouldClearNewSessionDraftOnCreate,
} from '@shared/new-session-draft'
import { PLUGIN_ID } from '@shared/plugins'
import { PLUGIN_VIEW_ID, type PluginViewParams } from '@shared/plugin-views'
import {
  isProjectSortMode,
  readProjectSortMode,
  reconcileProjectSortPreference,
  type ProjectSortMode,
} from '@shared/project-sort'
import { defaultAgentChoice, startingAgent } from '@shared/agent-availability'
import { DEFAULT_SETTINGS } from '@shared/settings'
import {
  readActivityViewCollapsed,
  readActivityViewHeights,
  type ActivityViewCollapsedMap,
  type ActivityViewHeightsMap,
  type ActivityViewId,
} from '@shared/sidebar-activity-layout'
import type { LastViewedSessionTarget } from '@shared/sidebar-activity-signals'
import {
  hasActiveSidebarViewOptions,
  readActiveSessionsFirst,
  readSidebarStatusFilters,
  sameSidebarStatusFilters,
  toggleSidebarStatusFilter,
  type SidebarStatusFilter,
} from '@shared/sidebar-view'
import { GLOBAL_BOTS_GROUP } from '@shared/sidebar-bots'
import type { AgentId, HarnessId } from '@shared/thread'
import { ARRANGEMENTS, type ArtifactArrange } from '@renderer/features/artifacts/model'
import {
  clearArtifactScrollForPanelArtifact,
  migrateArtifactScrollPanel,
} from '@renderer/stores/artifact-viewer'
import {
  allPanes,
  closePane as closePaneInLayout,
  createLayout,
  dropView as dropViewInLayout,
  findPane,
  focusPane as focusPaneInLayout,
  focusedPane,
  isSplit,
  mapPanes,
  newSessionPane,
  openBeside as openBesideInLayout,
  paneOrder,
  paneWithSession,
  readLayout,
  resizeSplit,
  saveLayout,
  setPaneView as setPaneViewInLayout,
  showView as showViewInLayout,
  type Layout,
  type Pane,
  type PaneView,
  type Place,
} from '@renderer/features/split/layout'
import {
  keptProjectOwner,
  newSessionFolder,
  newSessionPaneDraft,
  newSessionProject,
} from '@renderer/features/split/new-session-project'
import {
  readDraft,
  readDraftArtifacts,
  readDraftBrowserAnnotations,
  readDraftComments,
  readDraftMentions,
  readDraftQuotes,
} from '@renderer/features/session/composer/drafts'
import { draftAttachments } from '@renderer/stores/attachments'
import { isFolderMissing, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { getReenterableRemoteDesktopSession } from '@renderer/stores/remote-desktop-sessions'
import type { RoutineExampleId } from '@renderer/features/routines/examples'
import type { RoutineDuplicateDraft } from '@renderer/features/routines/model'
import type { BotAvatar, BotCreatedBy, BotExampleId, BotGrant, BotLimits } from '@shared/bots'
import type { ExternalProvider } from '@shared/external-bots'
import { isNarrowWindow, isPhoneWindow, NARROW_WINDOW } from '@renderer/features/shell/narrow'
import { armStopGuard } from '@renderer/features/session/composer/stop-guard'
import { hostOfPath } from '@renderer/lib/host-paths'
import { normalizeOpenSessionId } from '@renderer/lib/host-session-routing'
import { ensureSessionStorageMigrated } from '@renderer/lib/session-storage-migration'
import { readJson, writeRaw } from '@renderer/lib/storage'
import { dropFormDrafts, newBotDraftKey } from '@renderer/stores/form-drafts'
import { resetArtifactsListState, useArtifactsStore } from '@renderer/stores/artifacts'
import { detachPendingPane, reconcilePendingPanes } from '@renderer/stores/pending-sessions'
import { useSettingsStore } from '@renderer/stores/settings-store'
import { guardNavigation, guardSettingsNavigation } from '@renderer/stores/unsaved-guard'
import {
  defaultRowOfPart,
  settingsPlace,
  type SettingsPart,
  type SettingsSection,
} from '@shared/settings-places'
import type { UnsavedGuardScope } from '@shared/unsaved-guard'

/** Pre-filled New Bot draft opened from "Edit first" on a create_bot proposal card. */
export interface BotPrefillDraft {
  name: string
  handle: string
  avatar: BotAvatar
  agentId: AgentId
  model: string | null
  effort: string | null
  grants: BotGrant[]
  limits: BotLimits
  description?: string
  roleMarkdown: string
  createdBy?: BotCreatedBy
  /** Originating proposal card so Create on New Bot settles it and resumes the proposing turn. */
  proposal?: { sessionId: string; entryId: string; hostId: string | null }
}

type PageView =
  // At launch, until the last session or New session replaces it.
  | { kind: 'launch' }
  | { kind: 'session'; sessionId: string }
  // The New session screen; the session is created on the first send. With `noProject`, in a
  // scratch folder of its own rather than the selected project; with `hostId`, on the host chosen
  // before a project (null being this computer); with `projectOwner`, in a folder of that project,
  // which others may have too; with `scratchFolder`, in that existing scratch
  // folder instead of one of its own; with `parentId`, as a sub-session of that
  // session, in its project.
  | {
      kind: 'new'
      agentId: AgentId | null
      agentChosen?: boolean
      projectOwner?: string
      noProject: boolean
      scratchFolder?: string
      hostId?: string | null
      parentId?: string
      botId?: string | null
    }
  | { kind: 'usage' } // the usage page, opened from the sidebar
  // The Overview page, opened from the sidebar: every task and session that has something to say.
  | { kind: 'overview' }
  // The Routines page, opened from the sidebar; with a null routine id, New routine, which an
  // example on the empty Routines page or a duplicate draft fills in.
  | { kind: 'routines' }
  | {
      kind: 'routine'
      routineId: string | null
      example?: RoutineExampleId
      duplicate?: RoutineDuplicateDraft
      /** The Bot New routine starts named, when it opened from that Bot's settings. */
      botId?: string
      /** The project New routine pre-fills, when it opened from a project folder menu. */
      projectPath?: string
    }
  // Bot workbench and create/edit configuration screens.
  | { kind: 'bot'; botId: string }
  | {
      kind: 'bot-edit'
      botId: string | null
      example?: BotExampleId
      prefill?: BotPrefillDraft
      /** The host a new Bot is made on, null being this computer. */
      hostId?: string | null
      /** The name of the sidebar group the new Bot goes into. */
      groupName?: string
      /** Connecting an account at another service: which one to pick, or the one picked. */
      connect?: 'choose' | ExternalProvider
    }
  // The Artifacts page, opened from the sidebar; with `deleted`, its Recently deleted view.
  | { kind: 'artifacts'; deleted?: true }
  // The Marketplace, opened from the sidebar: its directory on a tab, or with `item`, the listing
  // of the server with that id, a step of the history of its own. `hostId`, when set, pins the
  // page to that host (null being this computer) instead of following the window's host. `from` is
  // the session whose side panel opened the listing, which its Back returns to.
  | {
      kind: 'marketplace'
      item?: string
      tab?: MarketplaceTab
      /** The kind tab of Installed; set whenever `tab` is `installed`. */
      subtab?: MarketplaceInstalledTab
      hostId?: string | null
      from?: SessionView
    }
  // A task's page, opened from its row in the sidebar: its flowchart (default) or timeline.
  | { kind: 'task'; taskId: string; flow?: true }
  // Hybrid dual-mode workflow editor (visual canvas <-> YAML <-> AI rewrite), opened on demand.
  | { kind: 'workflow-editor'; workflowId: string | null; hostId?: string | null }
  // Unified Remote Desktop hub listing active/paused connections, paired desktop hosts, and local status.
  | { kind: 'remote-desktop-hub' }
  // Built-in desktop & web Remote Desktop viewer targeting a paired host (or connected host on web).
  | { kind: 'remote-desktop'; hostId: string | null; hostName?: string }
  // A view of a plugin on a page of its own; `hostId` is the computer the plugin is on.
  | {
      kind: 'plugin-page'
      hostId: string | null
      pluginId: string
      viewId: string
      params?: PluginViewParams
    }

/** A session as a place to return to. */
export type SessionView = Extract<PaneView, { kind: 'session' }>

/** 市场页面的完整视图状态（空间页签、子页签、详情项、钉住主机与来源会话）。 */
export type MarketplaceView = Extract<PageView, { kind: 'marketplace' }>

/** 产出品板块可记忆的视图状态（列表页、最近删除页，或从产出品列表打开的查看器）。 */
export type ArtifactsSectionView =
  | Extract<PageView, { kind: 'artifacts' }>
  | {
      kind: 'artifact'
      id: string
      back: Extract<PageView, { kind: 'artifacts' }>
      history?: boolean
    }

/** 例程板块可记忆的视图状态（列表页、单个例程详情页或新建例程页）。 */
export type RoutinesSectionView = Extract<PageView, { kind: 'routines' | 'routine' }>

/** The Marketplace section rail routes. */
export type MarketplaceTab =
  'all' | 'plugins' | 'skills' | 'mcp' | 'workflow' | 'themes' | 'installed' | 'published'

/** Routes of earlier versions that links may still name; each opens its new home. */
export type MarketplaceTabLink = MarketplaceTab | 'updates' | 'builtin'

/** The kind tabs of Installed, in the order they show. */
export const MARKETPLACE_INSTALLED_TABS = [
  'plugins',
  'mcp',
  'skills',
  'workflows',
  'themes',
  'avatars',
  'builtin',
] as const

/** One kind tab of Installed. */
export type MarketplaceInstalledTab = (typeof MARKETPLACE_INSTALLED_TABS)[number]

/** Installed tabs of earlier versions that links may still name. */
export type MarketplaceInstalledTabLink = MarketplaceInstalledTab | 'overview' | 'commands'

/** The `item` of the page Kettu's own tools had in earlier versions. */
const MARKETPLACE_KETTU_TOOLS_ITEM = 'builtin:kettu'

function isInstalledTab(value: unknown): value is MarketplaceInstalledTab {
  return (MARKETPLACE_INSTALLED_TABS as readonly unknown[]).includes(value)
}

/** Reads a stored Installed tab, falling back to the first one. */
export function readMarketplaceInstalledTab(value: unknown): MarketplaceInstalledTab {
  return isInstalledTab(value) ? value : 'plugins'
}

/**
 * Maps a Marketplace route, old ones included, to the page it opens now: Updates opens Installed,
 * Built into Kettu opens its tab of Installed, and an Installed tab that no longer exists opens the
 * last tab the user looked at.
 */
export function resolveMarketplaceRoute(
  tab: MarketplaceTabLink | undefined,
  subtab: MarketplaceInstalledTabLink | undefined,
  lastInstalledTab: MarketplaceInstalledTab,
): { tab: MarketplaceTab | undefined; subtab?: MarketplaceInstalledTab } {
  if (tab === 'builtin' || subtab === 'builtin') {
    return { tab: 'installed', subtab: 'builtin' }
  }
  const next: MarketplaceTab | undefined = tab === 'updates' ? 'installed' : tab
  if (next !== 'installed') return { tab: next }
  return { tab: next, subtab: isInstalledTab(subtab) ? subtab : lastInstalledTab }
}

// An artifact in the viewer, which Back leaves for what the main area showed before; `history`
// opens it with its version history.
export type MainView =
  PageView | { kind: 'artifact'; id: string; back: PageView; history?: boolean }

/** A page that shows alone in the main area while the split waits. */
type Page = Exclude<MainView, { kind: 'launch' | 'session' | 'new' }>

/** What a step of the history shows. */
export type HistoryView = MainView | PaneView

/** A page of Settings as a place of the history: a section's, or one of its items'. */
export interface SettingsPlace {
  kind: 'settings'
  section: SettingsSection
  item: string | null
}

/** A page of a Bot's settings as a place of the history. */
export interface BotSettingsPlace {
  kind: 'bot-settings'
  botId: string
  page: BotSettingsPageId
}

/**
 * What the window showed: Settings' page while it was open, else a Bot's settings, else what the
 * main area showed.
 */
export type HistoryPlace = MainView | SettingsPlace | BotSettingsPlace

/**
 * A step of the history: what the window showed before a change, as much as the change replaced:
 * the page shown alone, the settings page a Bot showed on it, the views of the panes it changed,
 * the pane in focus, and Settings when the change opened, closed or moved it. `place` names what showed, for the history's lists, and
 * `at` is when it was left.
 */
export interface Step {
  page: Page | null
  panes: { id: string; view: PaneView }[]
  focus: string
  settings?: ViewStore['settings']
  botManage?: NonNullable<ViewStore['botManage']>
  place: HistoryPlace
  at: number
}

// The No project and Pinned groups' keys in `collapsedProjects`, which no folder's path can take.
export const NO_PROJECT_GROUP = 'no-project'
export const PINNED_GROUP = 'pinned'

/** This computer as the host the sidebar is narrowed to, which has no id of its own. */
export const THIS_COMPUTER = 'this-computer'
/** 仅展示当前在线的电脑（本机及 `connection.state === 'online'` 的远端主机，随上下线自动更新）。 */
export const ONLINE_HOSTS = 'online-hosts'

/**
 * What the side panel shows: the kind of its row's selected tab, or `surfaces`, the side panel's
 * list, while no tab is selected. A session has several terminals, browser pages and devices, and
 * one of each other kind.
 */
export type SidePane =
  | 'terminal'
  | 'files'
  | 'git'
  | 'browser'
  | 'devices'
  | 'surfaces'
  | 'computer'
  | 'requests'
  | 'artifacts'
  | 'file'
  | 'diff'
  | 'artifact'
  | 'plugin'
  | 'board'
  | 'sideChat'
  | 'swarm'

/**
 * The kinds opened from a list, each a tab of its own: files, their changes, artifacts and the
 * panes of plugins.
 */
export type DocKind = 'file' | 'diff' | 'artifact' | 'plugin'

/** The kinds a session has one tab of. */
export type SingleTab = Exclude<SidePane, 'terminal' | 'browser' | 'devices' | 'surfaces' | DocKind>

/** What a file, diff or artifact tab shows; `id` tells it from the others of its kind. */
export type DocTarget =
  | {
      kind: 'file'
      /** The file's path: relative to the project, encoded `root\0path` for another root, or absolute in the session agent's folder. */
      id: string
      /** Workspace root when opening a file from an added folder of a multi-folder project. */
      root?: string
      /** Path relative to `root` when `root` differs from the panel's primary projectPath. */
      filePath?: string
      /** For a file of that folder, the session it is read through. */
      agent?: { sessionId: string; agentId: AgentId }
    }
  | {
      kind: 'diff'
      id: string
      /** Relative to the repository root, as git names it. */
      path: string
      oldPath: string | null
      /** The commit, or null for the working tree against HEAD. */
      ref: string | null
      /** When true with a non-null `ref`, compares `ref` against the working tree. */
      toWorkingTree?: boolean
      /** Optional base commit when comparing two refs (e.g. a PR merge-base to head). */
      baseRef?: string | null
      /** Pull/merge request URL when this diff belongs to a PR's changed files list. */
      prUrl?: string
      /** Target branch name of the PR/MR shown on the left side of split diffs. */
      prBase?: string
      /** Source branch name of the PR/MR shown on the right side of split diffs. */
      prHead?: string
      /** The same file as the project names it, or null when it lies outside the project. */
      projectFile: string | null
      /** Repository root when viewing a diff from a sub-repository or added repository folder. */
      repoPath?: string
    }
  | { kind: 'artifact'; id: string }
  | {
      // A pane of a plugin, which draws one of its views; `id` joins the plugin's and the view's.
      kind: 'plugin'
      id: string
      pluginId: string
      viewId: string
      params?: PluginViewParams
    }

/** A tab of those kinds; the preview tab is the one the next single click replaces. */
export type DocTab = DocTarget & { preview: boolean }

const DOC_KINDS: readonly SidePane[] = ['file', 'diff', 'artifact', 'plugin']

export function isDocKind(pane: SidePane | null | undefined): pane is DocKind {
  return !!pane && DOC_KINDS.includes(pane)
}

/** A tab's key in the row: its kind, then its id within the kind. */
export function docKey(tab: Pick<DocTab, 'kind' | 'id'>): string {
  return `${tab.kind}:${tab.id}`
}

/** Retired side-pane ids dropped when reading older persisted state. */
const RETIRED_PANES: ReadonlySet<string> = new Set([
  'botWork',
  'botTasks',
  'botMemory',
  'botWorkspace',
  'gitGraph',
  'gitGraph:',
])

const SINGLE_TABS: readonly SidePane[] = [
  'files',
  'git',
  'board',
  'sideChat',
  'swarm',
  'requests',
  'artifacts',
  'computer',
]

export function isSingleTab(pane: SidePane | null | undefined): pane is SingleTab {
  return !!pane && SINGLE_TABS.includes(pane)
}

const SURFACE_PANES: readonly SidePane[] = ['terminal', 'browser', 'devices', 'surfaces']

function isSidePane(pane: SidePane): boolean {
  return isDocKind(pane) || isSingleTab(pane) || SURFACE_PANES.includes(pane)
}

// No session id takes these forms, so New session's and task pages' panels have keys of their own.
const NEW_SESSION_PANEL = DRAFT_BROWSER_PREFIX
const NEW_SESSION_NO_PROJECT_PANEL = `${NEW_SESSION_PANEL}no-project:`
const LOCAL_PANEL_HOST = 'local'
const TASK_PANEL = 'task:'
const BOT_PANEL = 'bot:'

/** How many sessions' open panes a restart brings back; the most recently used win. */
const REMEMBERED_PANELS = 200

/** Which list fills the sidebar body under the top menu. */
export type SidebarView = 'projects' | 'activity'

export type { SettingsPart, SettingsSection }

/** Where the terminal docks relative to the session main area. */
export type TerminalPlacement = 'side' | 'bottom'

/** Validates a persisted terminal placement, defaulting existing and invalid values to `'side'`. */
export function readTerminalPlacement(value: unknown): TerminalPlacement {
  return value === 'bottom' ? 'bottom' : 'side'
}

import {
  registerDefaultImportProjectReader,
  SESSION_IMPORT_OPEN_EVENT,
  closeSessionImportDialog,
  openSessionImportDialog,
  type OpenSessionImportOptions,
} from '@renderer/stores/session-import'

export {
  SESSION_IMPORT_OPEN_EVENT,
  closeSessionImportDialog,
  openSessionImportDialog,
  type OpenSessionImportOptions,
}

export {
  readBoardPlacement,
  readNewSessionBoardMode,
  type BoardPlacement,
  type NewSessionBoardMode,
}

/** Fallback tab when moving the terminal out of a side panel that may still hold other tabs. */
export type SidePanelFallback = SidePane | { docKey: string } | null

interface ViewStore {
  /** The regular New session draft's choices, kept while another view replaces its pane. */
  newSessionDraft: Extract<PaneView, { kind: 'new' }> | null
  /** 最近一次停留的市场视图状态；从其他页面或会话切回市场时用于恢复原位（非持久化）。 */
  lastMarketplaceView: MarketplaceView | null
  /** The Installed tab the user looked at last, which Installed opens on. */
  marketplaceInstalledTab: MarketplaceInstalledTab
  /** 最近一次停留的产出品板块视图状态；从其他页面或会话切回产出品时用于恢复原位（非持久化）。 */
  lastArtifactsView: ArtifactsSectionView | null
  /** 最近一次停留的例程板块视图状态；从其他页面或会话切回例程时用于恢复原位（非持久化）。 */
  lastRoutinesView: RoutinesSectionView | null
  /** 在当前已激活的侧边栏页面上再次点击入口时递增的复位计数，用于滚回顶部或清空临时筛选（非持久化）。 */
  sidebarResetSeq: {
    overview: number
    usage: number
    routines: number
    artifacts: number
  }
  projectPath: string | null
  main: MainView
  /** Most recently viewed regular session or Bot conversation for Activity bar Sessions return (not persisted). */
  lastViewedSession: LastViewedSessionTarget | null
  /** Columns of panes, and the pane in focus; the pane's view mirrors `main`. */
  layout: Layout
  /** The panes the split has room to show, as it measures its box. */
  visiblePanes: string[]
  /**
   * `section` is the page shown while open and the one to return to; null until one is chosen.
   * `item` is the page of one item of the section, such as an agent's or a server's, instead of
   * the list.
   */
  settings: {
    open: boolean
    section: SettingsSection | null
    item: string | null
    /** A row to scroll to and flash once its page shows, as an agent's open_settings asks. */
    row?: string | null
  }
  /**
   * One-shot host-scoped project filter navigation intent for Settings › Archived (not persisted).
   * Cleared whenever Settings closes, navigates away from Archived, or switches hosts.
   */
  archivedFilter: ArchivedFilterNavigation | null
  /** 当前展示的 Bot 配置中心标签页（非持久化）。 */
  botManage: { botId: string; page: BotSettingsPageId } | null
  /** The Bot whose settings open with its avatar picker open, until they do. Not persisted. */
  botAvatarPick: string | null
  /** The side panel the shown Bot page uses: its main chat's once it has one. */
  botPagePanel: { botId: string; panel: string } | null
  /** The shortcuts dialog, over whatever the window shows. Not persisted. */
  shortcutsOpen: boolean
  /** Search, over whatever the window shows. Not persisted. */
  searchOpen: boolean
  /** Initial scope, query and archived filter for the next Search open, cleared when it closes. */
  searchInit: { scope?: string; query?: string; includeArchived?: boolean } | null
  /** Whether the sidebar body shows the project list or the Activity view. Not persisted. */
  sidebarView: SidebarView
  /** Back and Forward through what the main area showed, nearest last. Not persisted. */
  history: { back: Step[]; forward: Step[] }
  sidebarCollapsed: boolean
  /** The sidebar as a drawer over a narrow window, apart from its collapsed state. Not persisted. */
  sidebarDrawer: boolean
  /**
   * The collapsed sidebar floating over a wide window while the pointer is on its toggle or on it;
   * `closing` while it fades out. Not persisted.
   */
  sidebarPeek: 'open' | 'closing' | null
  /** Groups the user collapsed, by path, `NO_PROJECT_GROUP` or `PINNED_GROUP`; open by default. */
  collapsedProjects: Record<string, true>
  /** Activity bar explorer view fold flags remembered per client. */
  activityViewCollapsed: ActivityViewCollapsedMap
  /** Activity bar explorer view custom sash heights remembered per client (px). */
  activityViewHeights: ActivityViewHeightsMap
  /** How the sidebar orders each host's non-pinned projects and No project group. */
  projectSort: ProjectSortMode
  /** Float waiting, running, and starting sessions above idle ones inside each project and No project. */
  activeSessionsFirst: boolean
  /** Multi-select OR status filter chips active in the sidebar (empty = show all). */
  sessionStatusFilters: SidebarStatusFilter[]
  /** 侧边栏主机筛选：远端 hostId、`THIS_COMPUTER`（本机）、`ONLINE_HOSTS`（仅在线电脑）或 `null`（全部电脑）。 */
  hostFilter: string | null
  /**
   * The order the user dragged the sidebar's hosts into, by id or `THIS_COMPUTER`; empty until
   * then. It is this window's, since each computer connects to hosts of its own.
   */
  hostOrder: string[]
  /**
   * The order the user dragged each host's Bots into, by the host's id or `THIS_COMPUTER`; kept on
   * this device, like the hosts' order.
   */
  botOrder: Record<string, string[]>
  /**
   * The cross-host order the user dragged Bots into in `global` placement mode; kept on this
   * device, separate from per-host `botOrder`.
   */
  globalBotOrder: string[]
  /** Where the user put the merged list's Bot groups, by the keys of their computers' groups. */
  globalBotGroupOrder: string[]
  /** Whether idle paused Bots are hidden in the Bot list and Bot pickers. */
  hidePausedBots: boolean
  /** 用户在侧边栏中手动展开子对话列表的 Bot ID 集合。 */
  expandedBots: Record<string, boolean>
  /** Parent sessions the user collapsed or expanded; others follow activity. */
  expandedParents: Record<string, boolean>
  /** Parent sessions whose Finished section in SessionFamilyMenu is expanded; collapsed by default. */
  familyFinishedExpanded: Record<string, boolean>
  /** Groups whose every row shows, past the first few; by the group's key. Not persisted. */
  allRowsShown: Record<string, true>
  /** Whether a session's sub-agents list and count the finished ones too, not only running ones. */
  showFinishedSubagents: boolean
  /**
   * The row being renamed and its group, whose end shows the rename keys. A row's own id, so one
   * still saving its name does not clear another's. Not persisted.
   */
  renamingIn: { scope: string; row: string } | null
  /**
   * What each open side panel shows, a session's by its id or New session's by `newSessionPanel`;
   * none when the panel is closed.
   */
  sidePane: Record<string, SidePane>
  /** What each closed panel showed last, which its button opens again. */
  sideLast: Record<string, SidePane>
  /** Per panel, the one-per-session tabs its row holds, in the order they opened. */
  sideTabs: Record<string, SingleTab[]>
  /** Per panel, the keys of its row's tabs as last shown: as they opened, then as dragged. */
  sideOrder: Record<string, string[]>
  /** Per panel, its file, diff and artifact tabs; at most one of them is the preview tab. */
  sideDocs: Record<string, DocTab[]>
  /** Per panel, the key of the non-file doc tab it shows, or showed last. */
  sideDoc: Record<string, string>
  /** Per panel, the key of the active file tab inside the unified Files workspace. */
  sideFile: Record<string, string>
  /** A canvas page asked to be shown in a panel's artifact pane, until it is. Not persisted. */
  sideArtifactPage: Record<string, ArtifactPageRequest>
  sidePaneMaximized: boolean
  /**
   * Unfocused split pane whose open side panel stays displayed after focus moves to a pane
   * without an open side panel; null when the side panel follows the focused pane directly.
   * Not persisted.
   */
  retainedSidePanel: RetainedSidePanel | null
  /** Where terminals dock: beside the session in the side panel, or below the session main area. */
  terminalPlacement: TerminalPlacement
  /** Panels whose bottom terminal dock is open while `terminalPlacement === 'bottom'`. */
  bottomTerminalOpen: Record<string, true>
  /** Where the board renders: floating cards beside the thread, or docked in the side panel. */
  boardPlacement: BoardPlacement
  /** Whether newly created sessions automatically open the right-hand board. */
  newSessionBoardMode: NewSessionBoardMode
  /** Most recent explicit user open/close state for the session board, used by `'last'` mode. */
  boardLastOpen: boolean
  /** Sessions whose floating board rail is open while `boardPlacement === 'floating'`. */
  floatingBoardOpen: Record<string, true>
  /**
   * Sessions whose floating board rail was temporarily collapsed when the right side panel opened
   * while `thread.autoHideFloatingBoard` is enabled (not persisted).
   */
  floatingBoardAutoHidden: Record<string, true>
  /** Explicit board open/close override recorded on a New session draft panel before handoff (not persisted). */
  boardDraftChoice: Record<string, boolean>
  /** Session panels currently too narrow to show floating board cards beside the thread (not persisted). */
  narrowBoardPanels: Record<string, true>
  /** How the Artifacts page groups and sorts, for the whole app. */
  artifactsView: { arrange: ArtifactArrange }
}

interface Persisted {
  projectPath: string | null
  lastSessionId: string | null
  sidebarCollapsed: boolean
  collapsedProjects: Record<string, true>
  activityViewCollapsed?: ActivityViewCollapsedMap
  activityViewHeights?: ActivityViewHeightsMap
  projectSort?: ProjectSortMode
  /** Whether `projectSort` has been reconciled with `settings.json` (`appearance.projectSort`). */
  projectSortSynced?: boolean
  activeSessionsFirst?: boolean
  sessionStatusFilters?: SidebarStatusFilter[]
  hostFilter?: string | null
  hostOrder?: string[]
  botOrder?: Record<string, string[]>
  globalBotOrder?: string[]
  globalBotGroupOrder?: string[]
  hidePausedBots?: boolean
  expandedBots?: Record<string, boolean>
  expandedParents: Record<string, boolean>
  familyFinishedExpanded?: Record<string, boolean>
  showFinishedSubagents?: boolean
  /** Per panel; the per-project `sidePane` of earlier versions is not read. */
  sidePanes?: Record<string, SidePane>
  sideLast?: Record<string, SidePane>
  sideTabs?: Record<string, SingleTab[]>
  sideOrder?: Record<string, string[]>
  sideDocs?: Record<string, DocTab[]>
  sideDoc?: Record<string, string>
  sideFile?: Record<string, string>
  /** Earlier versions had one artifact tab per panel, which showed this artifact. */
  sideArtifact?: Record<string, string>
  /** The panels the maps above hold, the most recently used last. */
  panelOrder?: string[]
  terminalPlacement?: TerminalPlacement
  bottomTerminals?: Record<string, true>
  boardPlacement?: BoardPlacement
  newSessionBoardMode?: NewSessionBoardMode
  boardLastOpen?: boolean
  floatingBoardOpen?: Record<string, true>
  /** One pane per column, the pane in focus; read back as the split a restart opens. */
  layout?: unknown
  /** Under a new name since the page went flat: every run saved the old grouping as it was. */
  artifactsDisplay?: { arrange?: string; group?: string; sort?: string }
  marketplaceInstalledTab?: MarketplaceInstalledTab
}

const KEY = 'view:v1'
ensureSessionStorageMigrated()
const saved = readJson<Partial<Persisted>>(KEY, {})

/** 从持久化存储读取 `hostFilter`，向后兼容旧版 `null`、`THIS_COMPUTER`、远端 ID 与新版 `ONLINE_HOSTS`。 */
export function readHostFilter(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** A layout stored by an earlier run, as it was written; `restoredLayout` reads it. */
export const savedLayout: unknown = saved.layout
/** The session an earlier run showed, for saves made before the split view. */
export let lastSessionId = saved.lastSessionId ?? null

/** Updates `lastSessionId` in place after Phase 2 migration resolves a bare remote-only session. */
export function updateMigratedLastSessionId(from: string, to: string): void {
  if (lastSessionId === from) lastSessionId = to
}

export const useViewStore = create<ViewStore>()(() => ({
  newSessionDraft: null,
  lastMarketplaceView: null,
  marketplaceInstalledTab: readMarketplaceInstalledTab(saved.marketplaceInstalledTab),
  lastArtifactsView: null,
  lastRoutinesView: null,
  sidebarResetSeq: { overview: 0, usage: 0, routines: 0, artifacts: 0 },
  projectPath: saved.projectPath ?? null,
  main: { kind: 'launch' },
  lastViewedSession: null,
  layout: readLayout(saved.layout) ?? createLayout(),
  visiblePanes: [],
  settings: { open: false, section: null, item: null },
  archivedFilter: null,
  botManage: null,
  botAvatarPick: null,
  botPagePanel: null,
  shortcutsOpen: false,
  searchOpen: false,
  searchInit: null,
  sidebarView: 'projects',
  history: { back: [], forward: [] },
  sidebarCollapsed: saved.sidebarCollapsed ?? false,
  sidebarDrawer: false,
  sidebarPeek: null,
  collapsedProjects: saved.collapsedProjects ?? {},
  activityViewCollapsed: readActivityViewCollapsed(saved.activityViewCollapsed),
  activityViewHeights: readActivityViewHeights(saved.activityViewHeights),
  projectSort: readProjectSortMode(saved.projectSort),
  activeSessionsFirst: readActiveSessionsFirst(saved.activeSessionsFirst),
  sessionStatusFilters: readSidebarStatusFilters(saved.sessionStatusFilters),
  hostFilter: readHostFilter(saved.hostFilter),
  hostOrder: Array.isArray(saved.hostOrder)
    ? saved.hostOrder.filter((id): id is string => typeof id === 'string')
    : [],
  botOrder: savedBotOrder(saved.botOrder),
  globalBotOrder: Array.isArray(saved.globalBotOrder)
    ? saved.globalBotOrder.filter((id): id is string => typeof id === 'string')
    : [],
  globalBotGroupOrder: Array.isArray(saved.globalBotGroupOrder)
    ? saved.globalBotGroupOrder.filter((id): id is string => typeof id === 'string')
    : [],
  hidePausedBots: saved.hidePausedBots === true,
  expandedBots: savedBooleanMap(saved.expandedBots),
  expandedParents: saved.expandedParents ?? {},
  familyFinishedExpanded: savedBooleanMap(saved.familyFinishedExpanded),
  allRowsShown: {},
  showFinishedSubagents: saved.showFinishedSubagents === true,
  renamingIn: null,
  ...savedPanels(saved),
  floatingBoardAutoHidden: {},
  newSessionBoardMode: readNewSessionBoardMode(saved.newSessionBoardMode),
  boardLastOpen: saved.boardLastOpen === true,
  boardDraftChoice: {},
  narrowBoardPanels: {},
  sideArtifactPage: {},
  sidePaneMaximized: false,
  retainedSidePanel: null,
  artifactsView: { arrange: savedArrange(saved.artifactsDisplay) },
}))

registerDefaultImportProjectReader(() => useViewStore.getState().projectPath)

type SidePanels = Pick<
  ViewStore,
  | 'sidePane'
  | 'sideLast'
  | 'sideTabs'
  | 'sideOrder'
  | 'sideDocs'
  | 'sideDoc'
  | 'sideFile'
  | 'terminalPlacement'
  | 'bottomTerminalOpen'
  | 'boardPlacement'
  | 'floatingBoardOpen'
>

/** Picks the nearest tab in `panel` other than `exclude`, or null when none remains. */
function defaultFallbackExcluding(
  s: Pick<ViewStore, 'sideOrder' | 'sideTabs' | 'sideDocs'>,
  panel: string,
  exclude: 'terminal' | 'board',
): SidePanelFallback {
  const order = s.sideOrder[panel] ?? []
  const lastExcluded = order.findLastIndex((key) => key.startsWith(`${exclude}:`))
  const singleTabs = new Set<string>(s.sideTabs[panel] ?? [])
  const docKeys = new Set((s.sideDocs[panel] ?? []).map(docKey))
  const others = order
    .map((key, index) => ({
      key,
      kind: key.slice(0, key.indexOf(':')) as SidePane,
      index,
    }))
    .filter((other) => {
      if (other.kind === exclude) return false
      if (isDocKind(other.kind)) return docKeys.has(other.key)
      if (other.kind === 'browser' || other.kind === 'devices') return true
      return singleTabs.has(other.kind)
    })
  const next = others.find((other) => other.index > lastExcluded) ?? others.at(-1)
  if (next) return isDocKind(next.kind) ? { docKey: next.key } : next.kind
  if (s.sideDocs[panel]?.[0]) return { docKey: docKey(s.sideDocs[panel][0]) }
  const firstTab = (s.sideTabs[panel] ?? []).find((tab) => tab !== exclude)
  if (firstTab) return firstTab
  return null
}

/** Moves any active `paneKind` tab in `sidePane`/`sideLast` out when undocking it from the side panel. */
function undockKindFromSaved(
  panels: {
    sidePane: Record<string, SidePane>
    sideLast: Record<string, SidePane>
    sideTabs: Record<string, SingleTab[]>
    sideOrder: Record<string, string[]>
    sideDocs: Record<string, DocTab[]>
    sideDoc: Record<string, string>
  },
  kind: 'terminal' | 'board',
  onShown?: (panel: string) => void,
  shouldUndock?: (panel: string) => boolean,
): void {
  for (const [panel, pane] of Object.entries(panels.sidePane)) {
    if (pane !== kind || (shouldUndock && !shouldUndock(panel))) continue
    onShown?.(panel)
    const fallback = defaultFallbackExcluding(panels, panel, kind)
    if (!fallback) {
      delete panels.sidePane[panel]
    } else if (typeof fallback === 'object') {
      const fallbackKind = fallback.docKey.slice(0, fallback.docKey.indexOf(':')) as SidePane
      panels.sidePane[panel] = fallbackKind
      panels.sideDoc[panel] = fallback.docKey
    } else {
      panels.sidePane[panel] = fallback
    }
  }
  for (const [panel, pane] of Object.entries(panels.sideLast)) {
    if (pane === kind && (!shouldUndock || shouldUndock(panel))) delete panels.sideLast[panel]
  }
}

/**
 * The side panels as saved. A save from before every pane was a tab has no row, so the pane it
 * showed becomes its row's tab; one from before a panel held several artifacts has its one
 * artifact tab as the first of them. Earlier saves that showed a `file` tab directly on the
 * surface row migrate into the unified `files` workspace. A pane whose tab is gone is dropped.
 */
function savedPanels(from: Partial<Persisted>): SidePanels {
  const sideDocs: Record<string, DocTab[]> = {}
  for (const [panel, docs] of Object.entries(from.sideDocs ?? {})) {
    if (!Array.isArray(docs)) continue
    const kept = docs.filter(validDocTab)
    if (kept.length > 0) sideDocs[panel] = kept
  }
  const sideDoc = savedStrings(from.sideDoc)
  const sideFile = savedStrings(from.sideFile)
  const sideOrder: Record<string, string[]> = {}
  for (const [panel, order] of Object.entries(from.sideOrder ?? {})) {
    if (!Array.isArray(order)) continue
    const kept = order.filter((key) => typeof key === 'string')
    if (kept.length > 0) sideOrder[panel] = kept
  }
  for (const [panel, id] of Object.entries(savedStrings(from.sideArtifact))) {
    if (sideDocs[panel] || !id) continue
    const tab: DocTab = { kind: 'artifact', id, preview: false }
    sideDocs[panel] = [tab]
    sideDoc[panel] = docKey(tab)
    // The one artifact tab had a key without an id.
    const order = sideOrder[panel]
    if (order) sideOrder[panel] = order.map((key) => (key === 'artifact:' ? docKey(tab) : key))
  }
  // Migrate active `file:` doc keys into `sideFile` so files stay inside the Files workspace.
  for (const [panel, key] of Object.entries(sideDoc)) {
    if (key.startsWith('file:')) {
      if (!sideFile[panel]) sideFile[panel] = key
      delete sideDoc[panel]
    }
  }
  for (const panel of Object.keys(sideDoc)) {
    if (!sideDocs[panel]?.some((tab) => docKey(tab) === sideDoc[panel])) delete sideDoc[panel]
  }
  for (const panel of Object.keys(sideFile)) {
    if (!sideDocs[panel]?.some((tab) => tab.kind === 'file' && docKey(tab) === sideFile[panel])) {
      delete sideFile[panel]
    }
  }
  const held = (panel: string, pane: SidePane) =>
    !isDocKind(pane) || sideDoc[panel]?.startsWith(`${pane}:`)
  const migratePane = (pane: SidePane): SidePane =>
    pane === 'file' ? 'files' : (pane as string) === 'gitGraph' ? 'git' : pane
  // A Bot's work and memory moved from side panel tabs to the Bot page's own panel.
  const retired = (pane: string) => RETIRED_PANES.has(pane)
  for (const [panel, order] of Object.entries(sideOrder)) {
    if (
      order.some((key) => retired(key) || (isNewSessionPanel(panel) && key.startsWith('browser:')))
    ) {
      const kept = order.filter(
        (key) => !retired(key) && !(isNewSessionPanel(panel) && key.startsWith('browser:')),
      )
      if (kept.length > 0) sideOrder[panel] = kept
      else delete sideOrder[panel]
    }
  }
  const panes = (given: Record<string, SidePane> | undefined) =>
    Object.fromEntries(
      Object.entries(given ?? {})
        .map(([panel, pane]) => [panel, migratePane(pane)] as const)
        .filter(
          ([panel, pane]) =>
            isSidePane(pane) &&
            !(isNewSessionPanel(panel) && pane === 'browser') &&
            held(panel, pane),
        ),
    )
  const sidePane = panes(from.sidePanes)
  const sideLast = panes(from.sideLast)
  const sideTabs: Record<string, SingleTab[]> = {}
  for (const [panel, tabs] of Object.entries(from.sideTabs ?? {})) {
    if (!Array.isArray(tabs)) continue
    const kept = tabs.filter((tab) => isSingleTab(tab))
    if (kept.length > 0) sideTabs[panel] = kept
  }
  for (const [panel, pane] of [...Object.entries(sideLast), ...Object.entries(sidePane)]) {
    if (isSingleTab(pane) && !sideTabs[panel]?.includes(pane)) {
      sideTabs[panel] = [...(sideTabs[panel] ?? []), pane]
    }
  }
  const terminalPlacement = readTerminalPlacement(from.terminalPlacement)
  const bottomTerminalOpen: Record<string, true> = {}
  if (from.bottomTerminals && typeof from.bottomTerminals === 'object') {
    for (const [panel, open] of Object.entries(from.bottomTerminals)) {
      if (open === true) bottomTerminalOpen[panel] = true
    }
  }
  const boardPlacement = readBoardPlacement(from.boardPlacement)
  const canSavedPanelFloat = (panel: string) =>
    !isBotBoardPanel({ sideTabs }, panel) &&
    !isTaskPanel(panel) &&
    !isNewSessionNoProjectPanel(panel)
  const floatingBoardOpen: Record<string, true> = {}
  // Legacy persisted `floatingBoardClosed` opt-out entries are ignored now that floating boards
  // start closed by default.
  if (from.floatingBoardOpen && typeof from.floatingBoardOpen === 'object') {
    for (const [panel, open] of Object.entries(from.floatingBoardOpen)) {
      if (open === true && canSavedPanelFloat(panel)) {
        floatingBoardOpen[panel] = true
      }
    }
  }
  const panels = { sidePane, sideLast, sideTabs, sideOrder, sideDocs, sideDoc }
  // Keep side and bottom terminal state consistent if persisted state mixed them.
  if (terminalPlacement === 'bottom') {
    undockKindFromSaved(panels, 'terminal', (panel) => {
      bottomTerminalOpen[panel] = true
    })
  } else {
    for (const panel of Object.keys(bottomTerminalOpen)) {
      if (botOfPanel(panel) === null) delete bottomTerminalOpen[panel]
    }
  }
  // Keep side and floating board state consistent if persisted state mixed them.
  if (boardPlacement === 'floating') {
    undockKindFromSaved(
      panels,
      'board',
      (panel) => {
        floatingBoardOpen[panel] = true
      },
      canSavedPanelFloat,
    )
  } else {
    for (const panel of Object.keys(floatingBoardOpen)) delete floatingBoardOpen[panel]
  }
  return {
    sidePane,
    sideLast,
    sideTabs,
    sideOrder,
    sideDocs,
    sideDoc,
    sideFile,
    terminalPlacement,
    bottomTerminalOpen,
    boardPlacement,
    floatingBoardOpen,
  }
}

/** The entries of a saved map whose value is a string. */
function savedStrings(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

/**
 * Whether a saved tab can be one: of a known kind with an id and the text fields its kind reads,
 * and for a plugin's, naming a plugin and its view.
 */
function validDocTab(value: unknown): value is DocTab {
  if (typeof value !== 'object' || value === null) return false
  const tab = value as DocTab
  if (!isDocKind(tab.kind) || typeof tab.id !== 'string') return false
  const optionalText = (text: unknown) => text == null || typeof text === 'string'
  if (tab.kind === 'file') {
    return (
      optionalText(tab.root) &&
      optionalText(tab.filePath) &&
      (tab.agent == null || typeof tab.agent.sessionId === 'string')
    )
  }
  if (tab.kind === 'diff') {
    return (
      typeof tab.path === 'string' &&
      [tab.oldPath, tab.ref, tab.projectFile, tab.repoPath].every(optionalText) &&
      (tab.toWorkingTree == null || typeof tab.toWorkingTree === 'boolean')
    )
  }
  if (tab.kind !== 'plugin') return true
  return (
    PLUGIN_ID.test(String(tab.pluginId)) &&
    PLUGIN_VIEW_ID.test(String(tab.viewId)) &&
    tab.id === pluginPaneId(tab.pluginId, tab.viewId)
  )
}

/** The arrangement saved, or the one an earlier run's grouping and sort come closest to. */
function savedArrange(saved: Persisted['artifactsDisplay']): ArtifactArrange {
  if (ARRANGEMENTS.includes(saved?.arrange as ArtifactArrange)) {
    return saved!.arrange as ArtifactArrange
  }
  if (saved?.group === 'project-session') return 'project'
  return saved?.sort === 'name' ? 'name' : 'recent'
}

function savedBotOrder(value: unknown): Record<string, string[]> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  return Object.fromEntries(
    Object.entries(value).map(([host, ids]) => [
      host,
      Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
    ]),
  )
}

function savedBooleanMap(value: unknown): Record<string, boolean> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const next: Record<string, boolean> = {}
  for (const [key, flag] of Object.entries(value)) {
    if (flag === true) next[key] = true
  }
  return next
}

function remembered<T>(entries: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(entries).slice(-REMEMBERED_PANELS))
}

/** What the store keeps per panel, the map whose own order says most about recent use last. */
const PANEL_MAPS = [
  'bottomTerminalOpen',
  'floatingBoardOpen',
  'sideOrder',
  'sideTabs',
  'sideDocs',
  'sideDoc',
  'sideFile',
  'sideLast',
  'sidePane',
] as const

/** The panels used, the most recently used last. A save without the order has the maps' own. */
const usedPanels = new Set<string>()
for (const map of PANEL_MAPS) {
  for (const panel of Object.keys(useViewStore.getState()[map])) notePanelUse(panel)
}
if (Array.isArray(saved.panelOrder)) {
  for (const panel of saved.panelOrder) if (typeof panel === 'string') notePanelUse(panel)
}

function notePanelUse(panel: string): void {
  usedPanels.delete(panel)
  usedPanels.add(panel)
}

/** The panels of the split's panes and of a Bot's page, the one in focus last. */
function panelsInView(state: ViewStore): string[] {
  const { projects } = useProjectsStore.getState()
  const focused = focusedPane(state.layout)
  const panels = [...allPanes(state.layout).filter((pane) => pane.id !== focused.id), focused].map(
    (pane) => panelOf(pane.view, state.projectPath, projects),
  )
  if (state.main.kind === 'bot') panels.push(shownPanel(state))
  return panels.filter((panel) => panel !== null)
}

/** The panels a save keeps, the same for every map so that no panel comes back in part. */
function rememberedPanels(state: ViewStore): string[] {
  const order = new Set(usedPanels)
  for (const panel of panelsInView(state)) {
    order.delete(panel)
    order.add(panel)
  }
  return [...order]
    .filter((panel) => PANEL_MAPS.some((map) => state[map][panel] !== undefined))
    .slice(-REMEMBERED_PANELS)
}

useViewStore.subscribe((state, previous) => {
  // Docking a pane elsewhere changes every panel at once, which says nothing about their use.
  if (
    state.terminalPlacement === previous.terminalPlacement &&
    state.boardPlacement === previous.boardPlacement
  ) {
    for (const map of PANEL_MAPS) {
      if (state[map] === previous[map]) continue
      for (const [panel, value] of Object.entries(state[map])) {
        if (value !== previous[map][panel]) notePanelUse(panel)
      }
    }
  }
  if (
    state.main !== previous.main ||
    state.layout !== previous.layout ||
    state.projectPath !== previous.projectPath ||
    state.botPagePanel !== previous.botPagePanel
  ) {
    for (const panel of panelsInView(state)) notePanelUse(panel)
  }
})

let saveTimer: ReturnType<typeof setTimeout> | undefined
let lastSavedViewJson = ''
let projectSortSynced = saved.projectSortSynced === true
let projectSortChangedLocally = false
const initialSavedProjectSort = isProjectSortMode(saved.projectSort) ? saved.projectSort : undefined

function serializePersistedView(state: ViewStore): string {
  const panelOrder = rememberedPanels(state)
  const kept = new Set(panelOrder)
  const ofKept = <T>(panels: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(panels).filter(([panel]) => kept.has(panel)))
  const persisted: Persisted = {
    projectPath: state.projectPath,
    lastSessionId: state.main.kind === 'session' ? state.main.sessionId : null,
    sidebarCollapsed: state.sidebarCollapsed,
    collapsedProjects: state.collapsedProjects,
    activityViewCollapsed: state.activityViewCollapsed,
    activityViewHeights: state.activityViewHeights,
    projectSort: state.projectSort,
    ...(projectSortSynced ? { projectSortSynced: true } : {}),
    activeSessionsFirst: state.activeSessionsFirst,
    sessionStatusFilters: state.sessionStatusFilters,
    hostFilter: state.hostFilter,
    hostOrder: state.hostOrder,
    botOrder: state.botOrder,
    globalBotOrder: state.globalBotOrder,
    globalBotGroupOrder: state.globalBotGroupOrder,
    hidePausedBots: state.hidePausedBots,
    expandedBots: state.expandedBots,
    // Limit persisted expanded parents so 500+ parent sessions do not bloat localStorage.
    expandedParents: remembered(state.expandedParents),
    familyFinishedExpanded: remembered(state.familyFinishedExpanded),
    showFinishedSubagents: state.showFinishedSubagents,
    sidePanes: ofKept(state.sidePane),
    sideLast: ofKept(state.sideLast),
    sideTabs: ofKept(state.sideTabs),
    sideOrder: ofKept(state.sideOrder),
    sideDocs: ofKept(state.sideDocs),
    sideDoc: ofKept(state.sideDoc),
    sideFile: ofKept(state.sideFile),
    panelOrder,
    terminalPlacement: state.terminalPlacement,
    bottomTerminals: ofKept(state.bottomTerminalOpen),
    boardPlacement: state.boardPlacement,
    newSessionBoardMode: state.newSessionBoardMode,
    boardLastOpen: state.boardLastOpen,
    floatingBoardOpen: ofKept(state.floatingBoardOpen),
    layout: saveLayout(state.layout),
    artifactsDisplay: state.artifactsView,
    marketplaceInstalledTab: state.marketplaceInstalledTab,
  }
  return JSON.stringify(persisted)
}

/** Flushes any pending debounced view persistence to localStorage immediately. */
export function flushPersistedView(): void {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer)
    saveTimer = undefined
  }
  const text = serializePersistedView(useViewStore.getState())
  if (text === lastSavedViewJson) return
  if (writeRaw(KEY, text)) lastSavedViewJson = text
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('pagehide', flushPersistedView)
  window.addEventListener('beforeunload', flushPersistedView)
}
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPersistedView()
  })
}

useViewStore.subscribe((state, previous) => {
  // Schedule a 300ms debounced serialization only when a persisted field changed.
  if (
    state.projectPath === previous.projectPath &&
    state.main === previous.main &&
    state.sidebarCollapsed === previous.sidebarCollapsed &&
    state.collapsedProjects === previous.collapsedProjects &&
    state.activityViewCollapsed === previous.activityViewCollapsed &&
    state.activityViewHeights === previous.activityViewHeights &&
    state.projectSort === previous.projectSort &&
    state.activeSessionsFirst === previous.activeSessionsFirst &&
    state.sessionStatusFilters === previous.sessionStatusFilters &&
    state.hostFilter === previous.hostFilter &&
    state.hostOrder === previous.hostOrder &&
    state.botOrder === previous.botOrder &&
    state.globalBotOrder === previous.globalBotOrder &&
    state.globalBotGroupOrder === previous.globalBotGroupOrder &&
    state.hidePausedBots === previous.hidePausedBots &&
    state.expandedBots === previous.expandedBots &&
    state.expandedParents === previous.expandedParents &&
    state.familyFinishedExpanded === previous.familyFinishedExpanded &&
    state.showFinishedSubagents === previous.showFinishedSubagents &&
    state.sidePane === previous.sidePane &&
    state.sideLast === previous.sideLast &&
    state.sideTabs === previous.sideTabs &&
    state.sideOrder === previous.sideOrder &&
    state.sideDocs === previous.sideDocs &&
    state.sideDoc === previous.sideDoc &&
    state.sideFile === previous.sideFile &&
    state.terminalPlacement === previous.terminalPlacement &&
    state.bottomTerminalOpen === previous.bottomTerminalOpen &&
    state.boardPlacement === previous.boardPlacement &&
    state.newSessionBoardMode === previous.newSessionBoardMode &&
    state.boardLastOpen === previous.boardLastOpen &&
    state.floatingBoardOpen === previous.floatingBoardOpen &&
    state.layout === previous.layout &&
    state.artifactsView === previous.artifactsView &&
    state.marketplaceInstalledTab === previous.marketplaceInstalledTab
  ) {
    return
  }
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    saveTimer = undefined
    const text = serializePersistedView(useViewStore.getState())
    if (text === lastSavedViewJson) return
    if (writeRaw(KEY, text)) lastSavedViewJson = text
  }, 300)
})

useViewStore.subscribe((state, previous) => {
  if (!state.sidebarDrawer && previous.sidebarDrawer) armStopGuard()
})

useViewStore.subscribe((state, previous) => {
  if (state.main === previous.main) return
  let next: LastViewedSessionTarget | null = null
  if (state.main.kind === 'bot') {
    next = { kind: 'bot', botId: state.main.botId }
  } else if (state.main.kind === 'bot-edit' && state.main.botId !== null) {
    next = { kind: 'bot', botId: state.main.botId }
  } else if (state.main.kind === 'session') {
    const summary = useSessionsStore.getState().byId[state.main.sessionId]
    if (summary?.origin === 'routine') return
    if (summary?.origin === 'bot_main' && summary.archivedAt === null && summary.bot?.botId) {
      next = { kind: 'bot', botId: summary.bot.botId }
    } else {
      const focused = focusedPane(state.layout).view
      const projectPath =
        summary?.projectPath ??
        (focused.kind === 'session' && focused.sessionId === state.main.sessionId
          ? focused.projectPath
          : (state.projectPath ?? ''))
      next = { kind: 'session', sessionId: state.main.sessionId, projectPath }
    }
  }
  if (!next) return
  const current = state.lastViewedSession
  if (
    current &&
    current.kind === next.kind &&
    (current.kind === 'bot'
      ? current.botId === (next as Extract<LastViewedSessionTarget, { kind: 'bot' }>).botId
      : current.sessionId ===
          (next as Extract<LastViewedSessionTarget, { kind: 'session' }>).sessionId &&
        current.projectPath ===
          (next as Extract<LastViewedSessionTarget, { kind: 'session' }>).projectPath)
  ) {
    return
  }
  useViewStore.setState({ lastViewedSession: next })
})

useViewStore.subscribe((state, previous) => {
  if (
    explicitTerminalOpenRequests.size > 0 &&
    (state.sidePane !== previous.sidePane ||
      state.bottomTerminalOpen !== previous.bottomTerminalOpen)
  ) {
    for (const panel of explicitTerminalOpenRequests) {
      if (state.sidePane[panel] !== 'terminal' && state.bottomTerminalOpen[panel] !== true) {
        explicitTerminalOpenRequests.delete(panel)
      }
    }
  }
  if (agentOpenedPanels.size > 0) {
    if (
      state.sidePane !== previous.sidePane ||
      state.bottomTerminalOpen !== previous.bottomTerminalOpen
    ) {
      for (const panel of agentOpenedPanels.keys()) {
        if (state.sidePane[panel] === 'terminal') continue
        if (state.bottomTerminalOpen[panel]) keepSidePanelOpen(panel)
        else agentOpenedPanels.delete(panel)
      }
    }
    if (state.sidePaneMaximized && !previous.sidePaneMaximized) {
      const panel = shownPanel(state)
      if (panel) keepSidePanelOpen(panel)
    }
  }
  if (state.retainedSidePanel === null) return
  if (
    state.sidePane === previous.sidePane &&
    state.layout === previous.layout &&
    state.terminalPlacement === previous.terminalPlacement &&
    state.boardPlacement === previous.boardPlacement
  ) {
    return
  }
  const next = reconcileRetainedSidePanel(state)
  if (next !== state.retainedSidePanel) {
    useViewStore.setState({ retainedSidePanel: next })
  }
})

function reconcileActiveHostWorkspaceFilter(
  workspaces: readonly HostWorkspace[],
  loaded: boolean,
): void {
  const currentFilter = useViewStore.getState().hostFilter
  const nextFilter = reconcileActiveWorkspaceFilter(currentFilter, workspaces, loaded)
  if (nextFilter !== currentFilter) {
    useViewStore.setState({ hostFilter: nextFilter })
  }
}

if (useSettingsStore.getState().loaded) {
  reconcileActiveHostWorkspaceFilter(useSettingsStore.getState().settings.hostWorkspaces, true)
}

useSettingsStore.subscribe((state, previous) => {
  const prevEnabled =
    previous.settings.thread.autoHideFloatingBoard ?? DEFAULT_SETTINGS.thread.autoHideFloatingBoard
  const nextEnabled =
    state.settings.thread.autoHideFloatingBoard ?? DEFAULT_SETTINGS.thread.autoHideFloatingBoard
  if (nextEnabled !== prevEnabled) {
    useViewStore.setState((s) => {
      const floatingBoardAutoHidden = clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden)
      return floatingBoardAutoHidden === s.floatingBoardAutoHidden ? s : { floatingBoardAutoHidden }
    })
  }
  const starting = startingAgent(state.settings.general)
  if (
    previous.loaded &&
    // A session started elsewhere changes the last used agent, which leaves an open draft alone.
    (defaultAgentChoice(state.settings.general) !== defaultAgentChoice(previous.settings.general) ||
      (starting !== null &&
        state.settings.disabledAgents.includes(starting) !==
          previous.settings.disabledAgents.includes(starting)))
  ) {
    resetNewSessionDefaultAgent(null)
  }
  if (
    state.loaded &&
    (state.loaded !== previous.loaded ||
      state.settings.hostWorkspaces !== previous.settings.hostWorkspaces)
  ) {
    reconcileActiveHostWorkspaceFilter(state.settings.hostWorkspaces, state.loaded)
  }
})

/** Whether the main area shows sessions, New session or a session being created. */
export function sessionsShown(main: MainView): boolean {
  return main.kind === 'session' || main.kind === 'new'
}

/** The main view and selected project of the pane in focus. */
function mirror(s: ViewStore, layout: Layout): Pick<ViewStore, 'main' | 'projectPath'> {
  const view = focusedPane(layout).view
  if (view.kind === 'session') {
    return { main: { kind: 'session', sessionId: view.sessionId }, projectPath: view.projectPath }
  }
  return {
    main: {
      kind: 'new',
      agentId: view.agentId,
      ...(view.agentChosen ? { agentChosen: true } : {}),
      ...(view.projectOwner ? { projectOwner: view.projectOwner } : {}),
      noProject: view.noProject,
      ...(view.scratchFolder ? { scratchFolder: view.scratchFolder } : {}),
      ...(view.hostId !== undefined ? { hostId: view.hostId } : {}),
      ...(view.parentId ? { parentId: view.parentId } : {}),
      ...(view.botId ? { botId: view.botId } : {}),
    },
    projectPath: view.projectPath ?? s.projectPath,
  }
}

/**
 * A store update after the layout changed: the main view of the focus while sessions show or when
 * asked to. In split view, an open side panel stays displayed if focus moves to a pane without one.
 */
function withLayout(s: ViewStore, layout: Layout, show = false): Partial<ViewStore> {
  const mirroring = show || sessionsShown(s.main)
  const changes: Partial<ViewStore> = { layout }
  const draft = newSessionPane(layout)?.view
  if (draft?.kind === 'new' && !draft.parentId) changes.newSessionDraft = draft
  if (mirroring) Object.assign(changes, mirror(s, layout))
  const nextProjectPath = changes.projectPath !== undefined ? changes.projectPath : s.projectPath
  const retainedSidePanel = nextRetainedSidePanel(s, layout, nextProjectPath)
  if (retainedSidePanel !== s.retainedSidePanel) {
    changes.retainedSidePanel = retainedSidePanel
  }
  // Moving focus away from a maximized side panel to a pane without one reveals the split
  // alongside the retained side panel instead of keeping the newly focused pane hidden.
  if (layout.focus !== s.layout.focus && s.sidePaneMaximized && retainedSidePanel !== null) {
    changes.sidePaneMaximized = false
  }
  return changes
}

/** The key of New session's side panel in a project, which passes to the session it creates. */
export function newSessionPanel(projectPath: string): string {
  return `${NEW_SESSION_PANEL}${projectPath}`
}

/** The key of New session's side panel when no project is chosen on `hostId` (local by default). */
export function newSessionNoProjectPanel(hostId?: string | null): string {
  return `${NEW_SESSION_NO_PROJECT_PANEL}${hostId || LOCAL_PANEL_HOST}`
}

/** Whether `panel` belongs to a New session draft screen rather than an existing session. */
export function isNewSessionPanel(panel: string): boolean {
  return panel.startsWith(NEW_SESSION_PANEL)
}

/** Whether `panel` belongs to a New session draft screen without a selected project folder. */
export function isNewSessionNoProjectPanel(panel: string): boolean {
  return panel.startsWith(NEW_SESSION_NO_PROJECT_PANEL)
}

/** The project path encoded in a New session side panel key, or null for project-less or other panels. */
export function newSessionPanelPath(panel: string): string | null {
  if (!panel.startsWith(NEW_SESSION_PANEL) || isNewSessionNoProjectPanel(panel)) return null
  return panel.slice(NEW_SESSION_PANEL.length)
}

/** The host id encoded in a New session panel key (null for this computer), or null for other panels. */
export function newSessionPanelHost(panel: string): string | null {
  if (isNewSessionNoProjectPanel(panel)) {
    const host = panel.slice(NEW_SESSION_NO_PROJECT_PANEL.length)
    return !host || host === LOCAL_PANEL_HOST ? null : host
  }
  const path = newSessionPanelPath(panel)
  return path ? hostOfPath(path) : null
}

/** Whether `panel` is backed by a project folder (false for project-less New session drafts). */
export function hasPanelProject(panel: string | null | undefined): boolean {
  return !!panel && !isNewSessionNoProjectPanel(panel)
}

/** Whether `panel` belongs to a task page rather than a session or New session screen. */
export function isTaskPanel(panel: string): boolean {
  return panel.startsWith(TASK_PANEL)
}

/** The session a panel belongs to; null for New session's, task pages' and Bot pages' own. */
export function panelSession(panel: string): string | null {
  return panel.startsWith(NEW_SESSION_PANEL) ||
    panel.startsWith(TASK_PANEL) ||
    panel.startsWith(BOT_PANEL)
    ? null
    : panel
}

/**
 * The browser context key owned by `panel`: a session id for persisted sessions, the draft panel
 * key itself for a New session draft screen, or null for task/Bot pre-session panels.
 */
export function panelBrowserSession(panel: string | null): string | null {
  if (!panel) return null
  return panelSession(panel) ?? (isNewSessionPanel(panel) ? panel : null)
}

/** The side panel of a Bot's page before its main chat exists; after that it is the chat's own. */
export function botPanel(botId: string): string {
  return `${BOT_PANEL}${botId}`
}

/** The Bot a `botPanel` key belongs to, or null for any other panel. */
export function botOfPanel(panel: string): string | null {
  return panel.startsWith(BOT_PANEL) ? panel.slice(BOT_PANEL.length) : null
}

/**
 * The folder a pane's side panel works in: a session's project, a sub-session's parent project,
 * or New session's chosen project (falling back to the selected or first project on its host).
 * Null for New session with No project or without an existing project to work in.
 */
export function paneProjectPath(
  view: PaneView,
  selected: string | null = null,
  projects?: readonly Project[],
): string | null {
  if (view.kind === 'session') return view.projectPath
  if (view.noProject) return null
  if (view.parentId) return view.projectPath
  if (projects) {
    const project = newSessionProject(view, selected, projects)
    const folder = newSessionFolder(view, selected, project)
    return project && folder && !isFolderMissing(project, folder) ? folder : null
  }
  return view.projectPath
}

function newSessionViewHost(
  view: Extract<PaneView, { kind: 'new' }>,
  selected: string | null = null,
  projects?: readonly Project[],
): string | null {
  if (view.noProject) return view.hostId ?? null
  if (view.parentId) return view.projectPath ? hostOfPath(view.projectPath) : (view.hostId ?? null)
  if (projects) {
    const project = newSessionProject(view, selected, projects)
    const folder = newSessionFolder(view, selected, project)
    if (folder) return hostOfPath(folder)
    return view.hostId ?? null
  }
  return view.projectPath ? hostOfPath(view.projectPath) : (view.hostId ?? null)
}

/** Whose side panel a pane's view has: its session's, or New session's (with or without a project). */
export function panelOf(
  view: PaneView,
  selected: string | null = null,
  projects?: readonly Project[],
): string | null {
  if (view.kind === 'session') return view.sessionId
  const path = paneProjectPath(view, selected, projects)
  return path
    ? newSessionPanel(path)
    : newSessionNoProjectPanel(newSessionViewHost(view, selected, projects))
}

/** Unfocused split pane whose open side panel stays displayed while another pane is focused. */
export interface RetainedSidePanel {
  paneId: string
  panel: string
}

export interface VisibleSidePaneOptions {
  /** Whether the panel works in a folder on another host. */
  remote?: boolean
  /** Whether the panel's host allows terminals (defaults to true when unknown). */
  terminalAllowed?: boolean
  /** Override for phone viewport detection (defaults to `isPhoneWindow()`). */
  phone?: boolean
  /** 该面板是否为 Bot 主对话会话（禁用悬浮看板，看板始终停靠在侧边面板中）。 */
  botMain?: boolean
}

export type SidePanelVisibilityState = Pick<ViewStore, 'sidePane'> &
  Partial<Pick<ViewStore, 'terminalPlacement' | 'boardPlacement' | 'botPagePanel' | 'sideTabs'>>

/**
 * The side pane kind currently visible for `panel`, accounting for bottom-docked terminals,
 * floating boards, and remote-host capability restrictions; undefined when nothing renders.
 */
export function visibleSidePane(
  state: SidePanelVisibilityState,
  panel: string | null,
  options?: VisibleSidePaneOptions,
): SidePane | undefined {
  if (!panel) return undefined
  const shown = state.sidePane[panel]
  if (!shown) return undefined
  const phone = options?.phone ?? isPhoneViewport()
  const placement: TerminalPlacement = phone ? 'side' : (state.terminalPlacement ?? 'side')
  if (shown === 'terminal' && placement === 'bottom') return undefined
  if (
    shown === 'board' &&
    !options?.botMain &&
    isBoardFloatingNow(
      {
        boardPlacement: state.boardPlacement ?? 'side',
        botPagePanel: state.botPagePanel,
        sideTabs: state.sideTabs,
      },
      panel,
      phone,
    )
  ) {
    return undefined
  }
  if (!options?.remote) return shown
  if (shown === 'devices' || shown === 'computer') return undefined
  return shown === 'terminal' && options.terminalAllowed === false ? undefined : shown
}

interface PaneSidePanelInfo {
  panel: string | null
  projectPath: string | null
  open: boolean
  /** True when the open pane is a remote terminal whose visibility depends on host capability. */
  mayHideRemoteTerminal: boolean
}

function panePanelKey(
  state: Pick<ViewStore, 'projectPath' | 'sidePane'>,
  pane: Pane,
  projects?: readonly Project[],
): { panel: string | null; projectPath: string | null } {
  const projectPath = paneProjectPath(pane.view, state.projectPath, projects)
  if (pane.view.kind === 'session') {
    return { panel: pane.view.sessionId, projectPath }
  }
  if (projectPath) {
    return { panel: newSessionPanel(projectPath), projectPath }
  }
  if (!projects && !pane.view.noProject && !pane.view.parentId) {
    if (
      state.projectPath &&
      (pane.view.hostId === undefined || hostOfPath(state.projectPath) === pane.view.hostId)
    ) {
      return { panel: newSessionPanel(state.projectPath), projectPath: state.projectPath }
    }
    const openNewPanel = Object.keys(state.sidePane).find(isNewSessionPanel)
    if (openNewPanel) {
      return { panel: openNewPanel, projectPath: newSessionPanelPath(openNewPanel) }
    }
  }
  return {
    panel: newSessionNoProjectPanel(newSessionViewHost(pane.view, state.projectPath, projects)),
    projectPath: null,
  }
}

function paneSidePanelInfo(
  state: Pick<ViewStore, 'projectPath' | 'sidePane'> &
    Partial<Pick<ViewStore, 'terminalPlacement' | 'boardPlacement' | 'botPagePanel' | 'sideTabs'>>,
  pane: Pane,
  options?: {
    projects?: readonly Project[]
    terminalAllowed?: (projectPath: string) => boolean
    isBotMain?: (panel: string) => boolean
    phone?: boolean
    expectedPanel?: string
  },
): PaneSidePanelInfo {
  const { panel, projectPath } = panePanelKey(state, pane, options?.projects)
  if (!panel || (options?.expectedPanel !== undefined && panel !== options.expectedPanel)) {
    return { panel, projectPath, open: false, mayHideRemoteTerminal: false }
  }
  const remote =
    projectPath !== null
      ? hostOfPath(projectPath) !== null
      : isNewSessionPanel(panel) && newSessionPanelHost(panel) !== null
  const terminalAllowed =
    projectPath !== null && options?.terminalAllowed ? options.terminalAllowed(projectPath) : true
  const shown = visibleSidePane(state, panel, {
    remote,
    terminalAllowed,
    phone: options?.phone,
    botMain: options?.isBotMain?.(panel),
  })
  return {
    panel,
    projectPath,
    open: shown !== undefined,
    mayHideRemoteTerminal: remote && shown === 'terminal' && !options?.terminalAllowed,
  }
}

export interface ResolvedSplitSidePanel {
  /** The pane that owns the displayed side panel (focused pane, or retained unfocused split pane). */
  pane: Pane
  /** Panel key for the side panel (`sessionId` or `new-session:<path>`), or null when none applies. */
  panel: string | null
  /** Whether the resolved pane currently has a visible side pane open. */
  open: boolean
  /** Whether the side panel is kept open from an unfocused split pane. */
  retained: boolean
}

export type SplitSidePanelState = Pick<ViewStore, 'layout' | 'projectPath' | 'sidePane'> &
  Partial<
    Pick<
      ViewStore,
      'terminalPlacement' | 'boardPlacement' | 'retainedSidePanel' | 'botPagePanel' | 'sideTabs'
    >
  >

/**
 * Resolves which split pane's side panel should be displayed.
 * The focused pane always takes precedence when it has an open side panel; in split view on
 * non-compact viewports, focusing a pane without an open side panel retains the previously
 * displayed pane's side panel until it is closed or another open panel takes over.
 */
export function resolveSplitSidePanel(
  state: SplitSidePanelState,
  options?: {
    projects?: readonly Project[]
    terminalAllowed?: (projectPath: string) => boolean
    isBotMain?: (panel: string) => boolean
    compact?: boolean
    phone?: boolean
  },
): ResolvedSplitSidePanel {
  const focused = focusedPane(state.layout)
  const phone = options?.phone ?? isPhoneViewport()
  const compact = options?.compact ?? (phone || isNarrowViewport())
  const focusedInfo = paneSidePanelInfo(state, focused, {
    projects: options?.projects,
    terminalAllowed: options?.terminalAllowed,
    isBotMain: options?.isBotMain,
    phone,
  })
  if (focusedInfo.open) {
    return { pane: focused, panel: focusedInfo.panel, open: true, retained: false }
  }
  const retained = state.retainedSidePanel ?? null
  if (isSplit(state.layout) && !compact && retained) {
    const candidate = findPane(state.layout, retained.paneId)
    if (candidate && candidate.id !== focused.id) {
      const retainedInfo = paneSidePanelInfo(state, candidate, {
        projects: options?.projects,
        terminalAllowed: options?.terminalAllowed,
        isBotMain: options?.isBotMain,
        phone,
        expectedPanel: retained.panel,
      })
      if (retainedInfo.open) {
        return { pane: candidate, panel: retainedInfo.panel, open: true, retained: true }
      }
    }
  }
  return { pane: focused, panel: focusedInfo.panel, open: false, retained: false }
}

/**
 * Computes which unfocused split pane (if any) keeps its open side panel displayed after a
 * layout or focus transition. Single-pane layouts and compact viewports never retain a panel.
 */
function nextRetainedSidePanel(
  prev: Pick<
    ViewStore,
    | 'main'
    | 'layout'
    | 'projectPath'
    | 'sidePane'
    | 'terminalPlacement'
    | 'boardPlacement'
    | 'retainedSidePanel'
  >,
  nextLayout: Layout,
  nextProjectPath: string | null,
  nextSidePane: Record<string, SidePane> = prev.sidePane,
): RetainedSidePanel | null {
  if (!isSplit(nextLayout)) return null
  if (isNarrowViewport() || isPhoneViewport()) return null
  if (prev.main.kind === 'launch') return null

  const prevDisplayed = resolveSplitSidePanel(prev)
  const nextFocused = focusedPane(nextLayout)
  const nextState = {
    ...prev,
    layout: nextLayout,
    projectPath: nextProjectPath,
    sidePane: nextSidePane,
  }
  const nextFocusedInfo = paneSidePanelInfo(nextState, nextFocused)
  if (nextFocusedInfo.open && !nextFocusedInfo.mayHideRemoteTerminal) {
    return null
  }
  if (!prevDisplayed.open || !prevDisplayed.panel) return null
  const candidate = findPane(nextLayout, prevDisplayed.pane.id)
  if (!candidate || candidate.id === nextFocused.id) return null
  const candidateInfo = paneSidePanelInfo(nextState, candidate, {
    expectedPanel: prevDisplayed.panel,
  })
  if (!candidateInfo.open || candidateInfo.panel !== prevDisplayed.panel) return null
  return { paneId: candidate.id, panel: prevDisplayed.panel }
}

/** Reconciles `retainedSidePanel` after non-layout updates (e.g. `sidePane` or placement changes). */
function reconcileRetainedSidePanel(
  state: Pick<
    ViewStore,
    | 'layout'
    | 'projectPath'
    | 'sidePane'
    | 'terminalPlacement'
    | 'boardPlacement'
    | 'retainedSidePanel'
  >,
): RetainedSidePanel | null {
  const retained = state.retainedSidePanel
  if (!retained || !isSplit(state.layout)) return null
  const focused = focusedPane(state.layout)
  if (retained.paneId === focused.id) return null
  const focusedInfo = paneSidePanelInfo(state, focused)
  if (focusedInfo.open && !focusedInfo.mayHideRemoteTerminal) return null
  const candidate = findPane(state.layout, retained.paneId)
  if (!candidate) return null
  const retainedInfo = paneSidePanelInfo(state, candidate, { expectedPanel: retained.panel })
  return retainedInfo.open && retainedInfo.panel === retained.panel ? retained : null
}

/** Clears `retainedSidePanel` atomically when a panel closes or the focused pane opens one. */
function clearedRetained(
  s: ViewStore,
  panel: string,
  opening: boolean,
): Partial<Pick<ViewStore, 'retainedSidePanel'>> {
  if (!s.retainedSidePanel) return {}
  const focusedPanel = panePanelKey(s, focusedPane(s.layout)).panel
  if (opening) {
    return focusedPanel === panel ? { retainedSidePanel: null } : {}
  }
  return s.retainedSidePanel.panel === panel || focusedPanel === panel
    ? { retainedSidePanel: null }
    : {}
}

/**
 * The panel the side panel shows: a Bot page's, else the focused pane's (or in split view, the
 * retained open side panel when focus moved to a pane without one); null at New session with No
 * project.
 */
export function shownPanel(
  state: Pick<ViewStore, 'main' | 'layout' | 'projectPath' | 'sidePane'> &
    Partial<
      Pick<ViewStore, 'botPagePanel' | 'terminalPlacement' | 'boardPlacement' | 'retainedSidePanel'>
    >,
  projects?: readonly Project[],
): string | null {
  if (state.main.kind === 'bot') {
    const page = state.botPagePanel
    return page && page.botId === state.main.botId ? page.panel : botPanel(state.main.botId)
  }
  return resolveSplitSidePanel(state, { projects }).panel
}

export function shownSidePane(state: ViewStore, expectedPanel?: string): SidePane | undefined {
  const panel = shownPanel(state)
  if (!panel || (expectedPanel !== undefined && panel !== expectedPanel)) return undefined
  return state.sidePane[panel]
}

/** The file, diff or artifact tab the panel shows; none while it shows another kind. */
export function shownDoc(state: ViewStore, panel: string | null): DocTab | undefined {
  if (!panel || !isDocKind(state.sidePane[panel])) return undefined
  const key = state.sideDoc[panel]
  return state.sideDocs[panel]?.find((tab) => docKey(tab) === key)
}

export type FileDocTab = Extract<DocTab, { kind: 'file' }>

/** The open file tabs inside the panel's unified Files workspace, in tab-bar order. */
export function fileDocsOf(state: ViewStore, panel: string | null): FileDocTab[] {
  if (!panel) return []
  return (state.sideDocs[panel] ?? []).filter((tab): tab is FileDocTab => tab.kind === 'file')
}

/** The active file tab inside the panel's unified Files workspace. */
export function shownFileTab(state: ViewStore, panel: string | null): FileDocTab | undefined {
  if (!panel) return undefined
  const files = fileDocsOf(state, panel)
  if (files.length === 0) return undefined
  const key = state.sideFile[panel]
  return (key ? files.find((tab) => docKey(tab) === key) : undefined) ?? files[0]
}

/** Whether the panel shows this artifact's tab. */
export function artifactShown(state: ViewStore, panel: string, id: string): boolean {
  return state.sidePane[panel] === 'artifact' && state.sideDoc[panel] === `artifact:${id}`
}

/** The sessions the layout holds, folded panes included. */
export function layoutSessions(layout: Layout): string[] {
  return allPanes(layout).flatMap((pane) =>
    pane.view.kind === 'session' ? [pane.view.sessionId] : [],
  )
}

/**
 * The projects the panes in view work in, joined, for their git status: a New session pane's
 * included, which falls back to the selected or first project when it has none of its own.
 */
export function shownProjects(state: ViewStore, projects: readonly Project[]): string {
  const panes = new Set(state.visiblePanes.length ? state.visiblePanes : paneOrder(state.layout))
  const paths = allPanes(state.layout).flatMap((pane) => {
    if (!panes.has(pane.id)) return []
    const { view } = pane
    const fallback =
      view.kind === 'new'
        ? newSessionFolder(
            view,
            state.projectPath,
            newSessionProject(view, state.projectPath, projects),
          )
        : undefined
    return [view.projectPath, fallback].filter((path): path is string => !!path)
  })
  return [...new Set(paths)].join('\n')
}

/** The projects the layout's panes work in, folded ones included. */
export function layoutProjects(layout: Layout): string[] {
  const paths = allPanes(layout).flatMap((pane) => {
    const path = pane.view.projectPath
    return path ? [path] : []
  })
  return [...new Set(paths)]
}

/** The sessions the host counts as seen: those of the panes in view, while sessions show. */
export function shownLayoutSessions(state: ViewStore): string[] {
  if (state.settings.open || !sessionsShown(state.main)) return []
  // Before the split has measured its box, every pane counts, so a launch marks nothing unread.
  const panes = new Set(state.visiblePanes.length ? state.visiblePanes : paneOrder(state.layout))
  return allPanes(state.layout).flatMap((pane) =>
    panes.has(pane.id) && pane.view.kind === 'session' && pane.view.sessionId
      ? [pane.view.sessionId]
      : [],
  )
}

/** The Bot whose workbench is currently shown in front, or null when viewing another page. */
export function shownBotId(state: Pick<ViewStore, 'main' | 'settings'>): string | null {
  if (state.settings.open) return null
  if (state.main.kind === 'bot') return state.main.botId
  if (state.main.kind === 'bot-edit' && state.main.botId !== null) return state.main.botId
  return null
}

/** The workflow task currently shown in front, or null when viewing another page. */
export function shownTaskId(state: Pick<ViewStore, 'main' | 'settings'>): string | null {
  if (state.settings.open) return null
  return state.main.kind === 'task' ? state.main.taskId : null
}

type OpenSessionHydrator = (sessionId: string, projectPath: string) => void

let openSessionHydrator: OpenSessionHydrator | null = null

/** Registers on-demand summary hydration triggered whenever `openSession` targets an uncached session. */
export function registerOpenSessionHydrator(hydrator: OpenSessionHydrator): void {
  openSessionHydrator = hydrator
}

type OpenAgainListener = (view: { sessionId: string } | { taskId: string }) => void

let openAgainListener: OpenAgainListener | null = null

/** Registers what follows opening a session or task that is in view already, which changes no view. */
export function registerOpenAgainListener(listener: OpenAgainListener): void {
  openAgainListener = listener
}

export function guardViewChange(
  proceed: () => void,
  options?: { leavesSettings?: boolean; leavesMain?: boolean },
): boolean {
  const s = useViewStore.getState()
  const scopes: UnsavedGuardScope[] = []
  if ((options?.leavesSettings ?? true) && s.settings.open) scopes.push('settings')
  if (options?.leavesMain ?? true) scopes.push('main')
  if (scopes.length === 0) {
    proceed()
    return true
  }
  return guardNavigation(scopes, proceed)
}

export function openSession(
  rawId: string,
  projectPath: string,
  options?: { created?: boolean },
): void {
  const sessionId = normalizeOpenSessionId(rawId, projectPath)
  const before = useViewStore.getState()
  const leavesMain = before.main.kind !== 'session' || before.main.sessionId !== sessionId
  guardViewChange(
    () => {
      openSessionHydrator?.(sessionId, projectPath)
      const current = useViewStore.getState()
      if (shownLayoutSessions(current).includes(sessionId)) openAgainListener?.({ sessionId })
      if (
        current.sidebarDrawer ||
        current.main.kind !== 'session' ||
        current.main.sessionId !== sessionId
      ) {
        armStopGuard()
      }
      useViewStore.setState((s) => {
        const layoutChanges = withLayout(
          s,
          showViewInLayout(s.layout, { kind: 'session', sessionId, projectPath }),
          true,
        )
        const nextLayout = layoutChanges.layout ?? s.layout
        const nextFocusedPanel = panelOf(
          focusedPane(nextLayout).view,
          layoutChanges.projectPath ?? s.projectPath,
        )
        const autoBoard = options?.created
          ? withNewSessionBoardDefault(
              s,
              sessionId,
              {
                sidePane: s.sidePane,
                sideTabs: s.sideTabs,
                floatingBoardOpen: s.floatingBoardOpen,
                floatingBoardAutoHidden: s.floatingBoardAutoHidden,
                sidePaneMaximized: s.sidePaneMaximized,
                focusedPanel: nextFocusedPanel,
              },
              undefined,
            )
          : {}
        const openedFocusedSidePane =
          nextFocusedPanel === sessionId && autoBoard.sidePane?.[sessionId] !== undefined
        return {
          ...layoutChanges,
          ...autoBoard,
          ...(openedFocusedSidePane ? { retainedSidePanel: null } : {}),
          settings: { ...s.settings, open: false },
        }
      })
    },
    { leavesMain },
  )
}

/**
 * Shows the pane at that place in the split, counted in tree order; false past the last pane,
 * which the key leaves alone.
 */
export function focusPaneAt(index: number): boolean {
  const paneId = paneOrder(useViewStore.getState().layout)[index]
  if (!paneId) return false
  focusPane(paneId)
  return true
}

/** Puts a pane in focus, which the main view follows while sessions show. */
export function focusPane(paneId: string): void {
  useViewStore.setState((s) =>
    s.layout.focus === paneId ? s : withLayout(s, focusPaneInLayout(s.layout, paneId)),
  )
}

/** Closes a pane; the focus goes to the pane before it, then the keyboard focus to its composer. */
export function closeSplitPane(paneId: string, refocusComposer = false): void {
  const { layout } = useViewStore.getState()
  if (!isSplit(layout)) return
  useViewStore.setState((s) => withLayout(s, closePaneInLayout(s.layout, paneId)))
  if (refocusComposer) {
    requestAnimationFrame(() => {
      const focused = useViewStore.getState().layout.focus
      const pane = document.querySelector<HTMLElement>(`[data-split-pane="${CSS.escape(focused)}"]`)
      const composer = pane?.querySelector<HTMLElement>(
        '[data-split-pane] .cm-content, .cm-content',
      )
      ;(composer ?? pane)?.focus()
    })
  }
}

/** Records what the split has room to show, for the host's view of the sessions. */
export function setVisiblePanes(paneIds: string[]): void {
  useViewStore.setState((s) => {
    const before = s.visiblePanes
    if (before.length === paneIds.length && before.every((id, i) => id === paneIds[i])) return s
    return { visiblePanes: paneIds }
  })
}

/** Keeps the shares a resize of one of the split's groups left, in that split's own shares. */
export function setSplitShares(splitId: string, sizes: Record<string, number>): void {
  useViewStore.setState((s) => ({ layout: resizeSplit(s.layout, splitId, sizes) }))
}

/** A view dropped at a place in the split. */
export function dropViewAt(
  view: PaneView,
  place: Place,
  size: { width: number; height: number },
): void {
  let dropped = false
  useViewStore.setState((s) => {
    const layout = dropViewInLayout(s.layout, view, place, size)
    if (!layout) return s
    dropped = true
    return withLayout(s, layout, true)
  })
  if (dropped && view.kind === 'new' && place.side === 'center') {
    detachPendingPane(place.paneId)
  }
}

/** Puts a session no pane shows to the right of, or below, the pane in focus. */
export function openInSplit(
  view: PaneView,
  side: 'right' | 'bottom',
  size: { width: number; height: number },
): void {
  useViewStore.setState((s) => {
    const layout = openBesideInLayout(s.layout, view, side, size)
    return layout ? withLayout(s, layout, true) : s
  })
}

/** Sets what a pane shows, from its own controls. */
export function setPaneView(paneId: string, view: PaneView): void {
  useViewStore.setState((s) => withLayout(s, setPaneViewInLayout(s.layout, paneId, view)))
}

/**
 * Closes the pane of a session that left the list, while the split holds others; in the only pane
 * the main view leaves for New session as it did before a split. Another page in the main area, such
 * as the workflow editor, stays there.
 */
export function closeLayoutSession(sessionId: string): void {
  useViewStore.setState((s) => {
    if (!isSplit(s.layout)) return s
    const pane = paneWithSession(s.layout, sessionId)
    return pane ? withLayout(s, closePaneInLayout(s.layout, pane.id)) : s
  })
}

/** The pane's view now, for its own controls. */
export function paneViewOf(paneId: string): PaneView | undefined {
  return findPane(useViewStore.getState().layout, paneId)?.view
}

/** New session's chosen agent in a pane, which its view keeps out of focus. */
export function paneAgent(layout: Layout, paneId: string): AgentId | null {
  const view = findPane(layout, paneId)?.view
  return view?.kind === 'new' ? view.agentId : null
}

/** Applies a resolved default agent to a New session pane without marking it as an explicit user pick. */
export function applyDefaultPaneAgent(paneId: string, agentId: AgentId | null): void {
  const view = findPane(useViewStore.getState().layout, paneId)?.view
  if (view?.kind !== 'new') return
  const next: Extract<PaneView, { kind: 'new' }> = { ...view, agentId }
  delete next.agentChosen
  setPaneView(paneId, next)
}

/** The agent New session in a pane starts with, from its own menu. */
export function choosePaneAgent(paneId: string, agentId: AgentId): void {
  const view = findPane(useViewStore.getState().layout, paneId)?.view
  if (view?.kind !== 'new') return
  setPaneView(paneId, { ...view, agentId, agentChosen: true })
}

function isNewSessionPaneDraftEmpty(
  view: Extract<PaneView, { kind: 'new' }>,
  selectedProject: string | null,
): boolean {
  const key = newSessionPaneDraft(view, selectedProject, useProjectsStore.getState().projects)
  return (
    !readDraft(key).trim() &&
    draftAttachments(key).length === 0 &&
    readDraftArtifacts(key).length === 0 &&
    readDraftBrowserAnnotations(key).length === 0 &&
    readDraftQuotes(key).length === 0 &&
    readDraftMentions(key).length === 0 &&
    readDraftComments(key).length === 0
  )
}

/**
 * Resets remembered New session default-agent state for `hostId` when `general.defaultAgent`
 * changes, so the updated default takes effect immediately without wiping unsent prompt text.
 */
export function resetNewSessionDefaultAgent(hostId: string | null): void {
  const projects = useProjectsStore.getState().projects
  useViewStore.setState((s) => {
    let nextLayout = s.layout
    for (const pane of allPanes(s.layout)) {
      if (pane.view.kind !== 'new' || pane.view.parentId) continue
      const paneHost = newSessionViewHost(pane.view, s.projectPath, projects)
      const nextView = resetNewSessionDraftOnDefaultAgentChange(pane.view, {
        hostId: paneHost,
        changedHostId: hostId,
        draftEmpty: isNewSessionPaneDraftEmpty(pane.view, s.projectPath),
        isCachedDraft: false,
      })
      if (nextView !== pane.view) {
        nextLayout = setPaneViewInLayout(nextLayout, pane.id, nextView)
      }
    }
    if (nextLayout !== s.layout) {
      return withLayout(s, nextLayout, false)
    }
    const openRegular = newSessionPane(s.layout)?.view
    if (openRegular?.kind === 'new' && !openRegular.parentId) {
      return s
    }
    const nextDraft = s.newSessionDraft
      ? resetNewSessionDraftOnDefaultAgentChange(s.newSessionDraft, {
          hostId: newSessionViewHost(s.newSessionDraft, s.projectPath, projects),
          changedHostId: hostId,
          draftEmpty: true,
          isCachedDraft: true,
        })
      : null
    if (nextDraft !== s.newSessionDraft) {
      return { newSessionDraft: nextDraft }
    }
    return s
  })
}

/**
 * Clears `newSessionDraft` after a background session creation succeeds when the user navigated
 * away from the pending New session pane before `showCreatedSession` ran.
 */
export function clearSubmittedNewSessionDraft(submitted: {
  projectPath: string | null
  noProject: boolean
  hostId: string | null
}): void {
  const projects = useProjectsStore.getState().projects
  useViewStore.setState((s) => {
    if (!s.newSessionDraft || newSessionPane(s.layout)) return s
    const draftHost = newSessionViewHost(s.newSessionDraft, s.projectPath, projects)
    if (!matchesSubmittedNewSessionDraft(s.newSessionDraft, draftHost, submitted)) return s
    return { newSessionDraft: null }
  })
}

/** The pane that shows New session, for the session its first message creates. */
export function newSessionAt(): string | null {
  return newSessionPane(useViewStore.getState().layout)?.id ?? null
}

/**
 * The session New session's first message created, in the pane that showed New session wherever
 * the focus went meanwhile. False when that pane closed or shows something else, so the session
 * only joins the sidebar.
 */
export function showCreatedSession(
  paneId: string,
  sessionId: string,
  projectPath: string,
  fromPanel?: string | null,
): boolean {
  const { layout } = useViewStore.getState()
  const pane = findPane(layout, paneId)
  if (!pane || pane.view.kind !== 'new') return false
  const createdView = pane.view
  const from =
    fromPanel ??
    (createdView.noProject
      ? newSessionNoProjectPanel(createdView.hostId ?? null)
      : newSessionPanel(createdView.projectPath ?? projectPath))
  inPlace(() =>
    useViewStore.setState((s) => {
      const layoutChanges = withLayout(
        s,
        setPaneViewInLayout(s.layout, paneId, { kind: 'session', sessionId, projectPath }),
        false,
      )
      const nextLayout = layoutChanges.layout ?? s.layout
      const nextFocusedPanel = panelOf(
        focusedPane(nextLayout).view,
        layoutChanges.projectPath ?? s.projectPath,
      )
      const handedPanels = from ? handPanel(s, from, sessionId, nextFocusedPanel) : null
      const finalSidePane = handedPanels?.sidePane ?? s.sidePane
      let retainedSidePanel =
        layoutChanges.retainedSidePanel !== undefined
          ? layoutChanges.retainedSidePanel
          : s.retainedSidePanel
      // If the New session pane creating this session was the retained unfocused split pane,
      // hand retention over to the created session's panel key as well.
      if (
        from &&
        s.retainedSidePanel?.paneId === paneId &&
        s.retainedSidePanel.panel === from &&
        isSplit(nextLayout) &&
        paneId !== nextLayout.focus &&
        visibleSidePane({ ...s, sidePane: finalSidePane }, sessionId, {
          remote: hostOfPath(projectPath) !== null,
        }) !== undefined
      ) {
        retainedSidePanel = { paneId, panel: sessionId }
      } else if (
        nextFocusedPanel === sessionId &&
        visibleSidePane({ ...s, sidePane: finalSidePane }, sessionId, {
          remote: hostOfPath(projectPath) !== null,
        }) !== undefined
      ) {
        retainedSidePanel = null
      }
      const clearDraft = shouldClearNewSessionDraftOnCreate(
        createdView,
        layoutChanges.newSessionDraft !== undefined,
      )
      return {
        ...layoutChanges,
        ...(clearDraft ? { newSessionDraft: null } : {}),
        ...(handedPanels ?? {}),
        retainedSidePanel,
      }
    }),
  )
  if (from) migrateArtifactScrollPanel(from, sessionId)
  return true
}

/** New session's side panel, given to the session it created and closed for the next one. */
function handPanel(
  s: ViewStore,
  from: string,
  to: string,
  focusedPanel: string | null,
): Omit<SidePanels, 'terminalPlacement' | 'boardPlacement'> &
  Pick<
    ViewStore,
    'floatingBoardAutoHidden' | 'narrowBoardPanels' | 'boardDraftChoice' | 'sidePaneMaximized'
  > {
  const sidePane = handed(s.sidePane, from, to)
  const sideLast = handed(s.sideLast, from, to)
  const sideTabs = handed(s.sideTabs, from, to)
  const sideOrder = handed(s.sideOrder, from, to)
  const sideDocs = handed(s.sideDocs, from, to)
  const sideDoc = handed(s.sideDoc, from, to)
  const sideFile = handed(s.sideFile, from, to)
  const bottomTerminalOpen = handed(s.bottomTerminalOpen, from, to)
  const phone = isPhoneViewport()
  const isTargetFloating = isBoardFloatingNow(s, to, phone)
  const wasDockedBoardShown = sidePane[to] === 'board'

  // If a draft carried a docked Board tab (e.g. from phone/side placement before switching to
  // desktop floating), undock it cleanly and keep any other open tabs tucked behind `sideLast`.
  if (isNewSessionPanel(from) && isTargetFloating) {
    if (wasDockedBoardShown) {
      const fallback = defaultFallbackExcluding({ sideOrder, sideTabs, sideDocs }, to, 'board')
      delete sidePane[to]
      if (fallback) {
        if (typeof fallback === 'object') {
          sideLast[to] = fallback.docKey.slice(0, fallback.docKey.indexOf(':')) as SidePane
          sideDoc[to] = fallback.docKey
        } else {
          sideLast[to] = fallback
        }
      } else if (sideLast[to] === 'board') {
        delete sideLast[to]
      }
    } else if (sideLast[to] === 'board') {
      delete sideLast[to]
    }
    const keptTabs = sideTabs[to]?.filter((tab) => tab !== 'board')
    if (keptTabs && keptTabs.length > 0) sideTabs[to] = keptTabs
    else delete sideTabs[to]
    const keptOrder = sideOrder[to]?.filter((key) => key !== 'board:')
    if (keptOrder && keptOrder.length > 0) sideOrder[to] = keptOrder
    else delete sideOrder[to]
  }

  const hasVisibleSidePanel =
    visibleSidePane(
      {
        sidePane,
        terminalPlacement: s.terminalPlacement,
        boardPlacement: s.boardPlacement,
        botPagePanel: s.botPagePanel,
        sideTabs,
      },
      to,
      { phone },
    ) !== undefined

  const boardHandoff = handoffDraftBoardState({
    from,
    to,
    floatingBoardOpen: s.floatingBoardOpen,
    floatingBoardAutoHidden: s.floatingBoardAutoHidden,
    narrowBoardPanels: s.narrowBoardPanels,
    boardDraftChoice: s.boardDraftChoice,
    isTargetFloating,
    wasDockedBoardShown: isNewSessionPanel(from) && wasDockedBoardShown,
    hasVisibleSidePanel,
    autoHideFloatingBoard: isAutoHideFloatingBoardEnabled(),
    newSessionBoardMode: s.newSessionBoardMode,
    boardLastOpen: s.boardLastOpen,
    wide: isWideBoardViewport(phone),
    phone,
  })

  let nextSidePane = sidePane
  let nextSideTabs = sideTabs
  let sidePaneMaximized = s.sidePaneMaximized
  if (boardHandoff.shouldOpenDockedBoard && !nextSidePane[to]) {
    nextSidePane = withPane(nextSidePane, to, 'board')
    nextSideTabs = withTab(nextSideTabs, to, 'board')
    if (focusedPanel === to) sidePaneMaximized = false
  }

  return {
    sidePane: nextSidePane,
    sideLast,
    sideTabs: nextSideTabs,
    sideOrder,
    sideDocs,
    sideDoc,
    sideFile,
    bottomTerminalOpen,
    floatingBoardOpen: boardHandoff.floatingBoardOpen,
    floatingBoardAutoHidden: boardHandoff.floatingBoardAutoHidden,
    narrowBoardPanels: boardHandoff.narrowBoardPanels,
    boardDraftChoice: boardHandoff.boardDraftChoice,
    sidePaneMaximized,
  }
}

/**
 * Hands a draft New session's floating board state and draft choice to a background-created
 * session when the user navigated away from the pending pane before `showCreatedSession` ran,
 * leaving any active New session pane still bound to `from` untouched.
 */
export function handDraftBoardPanel(from: string, to: string): void {
  if (!isNewSessionPanel(from)) return
  const projects = useProjectsStore.getState().projects
  useViewStore.setState((s) => {
    const activeDraft = newSessionPane(s.layout)
    if (activeDraft && panelOf(activeDraft.view, s.projectPath, projects) === from) {
      return s
    }
    const phone = isPhoneViewport()
    const isTargetFloating = isBoardFloatingNow(s, to, phone)
    const hasVisibleSidePanel = visibleSidePane(s, to, { phone }) !== undefined
    const boardHandoff = handoffDraftBoardState({
      from,
      to,
      floatingBoardOpen: s.floatingBoardOpen,
      floatingBoardAutoHidden: s.floatingBoardAutoHidden,
      narrowBoardPanels: s.narrowBoardPanels,
      boardDraftChoice: s.boardDraftChoice,
      isTargetFloating,
      wasDockedBoardShown: false,
      hasVisibleSidePanel,
      autoHideFloatingBoard: isAutoHideFloatingBoardEnabled(),
      newSessionBoardMode: s.newSessionBoardMode,
      boardLastOpen: s.boardLastOpen,
      wide: isWideBoardViewport(phone),
      phone,
    })
    const changes: Partial<ViewStore> = {}
    if (boardHandoff.floatingBoardOpen !== s.floatingBoardOpen) {
      changes.floatingBoardOpen = boardHandoff.floatingBoardOpen
    }
    if (boardHandoff.floatingBoardAutoHidden !== s.floatingBoardAutoHidden) {
      changes.floatingBoardAutoHidden = boardHandoff.floatingBoardAutoHidden
    }
    if (boardHandoff.narrowBoardPanels !== s.narrowBoardPanels) {
      changes.narrowBoardPanels = boardHandoff.narrowBoardPanels
    }
    if (boardHandoff.boardDraftChoice !== s.boardDraftChoice) {
      changes.boardDraftChoice = boardHandoff.boardDraftChoice
    }
    if (boardHandoff.shouldOpenDockedBoard && !s.sidePane[to]) {
      changes.sidePane = withPane(s.sidePane, to, 'board')
      changes.sideTabs = withTab(s.sideTabs, to, 'board')
    }
    return Object.keys(changes).length > 0 ? changes : s
  })
}

/** The panels with what `from` had under `to`; the last changed comes last. */
function handed<T>(panels: Record<string, T>, from: string, to: string): Record<string, T> {
  const next = { ...panels }
  const value = next[from]
  delete next[from]
  delete next[to]
  if (value !== undefined) next[to] = value
  return next
}

/** Removes ephemeral browser side-panel state from a discarded New session draft panel. */
export function clearDraftBrowserPanel(panel: string): void {
  if (!isNewSessionPanel(panel)) return
  useViewStore.setState((s) => {
    const hadPane = s.sidePane[panel] === 'browser'
    const hadLast = s.sideLast[panel] === 'browser'
    const order = s.sideOrder[panel]
    const nextOrder = order?.filter((key) => !key.startsWith('browser:'))
    const orderChanged =
      order !== undefined && nextOrder !== undefined && nextOrder.length !== order.length
    if (!hadPane && !hadLast && !orderChanged) return s
    const changes: Partial<ViewStore> = {}
    if (orderChanged) {
      const sideOrder = { ...s.sideOrder }
      if (nextOrder.length > 0) sideOrder[panel] = nextOrder
      else delete sideOrder[panel]
      changes.sideOrder = sideOrder
    }
    if (hadLast) {
      const sideLast = { ...s.sideLast }
      delete sideLast[panel]
      changes.sideLast = sideLast
    }
    if (hadPane) {
      const sidePane = { ...s.sidePane }
      delete sidePane[panel]
      changes.sidePane = sidePane
      const floatingBoardAutoHidden = clearPanelFloatingBoardAutoHidden(
        s.floatingBoardAutoHidden,
        panel,
      )
      if (floatingBoardAutoHidden !== s.floatingBoardAutoHidden) {
        changes.floatingBoardAutoHidden = floatingBoardAutoHidden
      }
      if (s.retainedSidePanel?.panel === panel) {
        changes.retainedSidePanel = null
      }
    }
    return changes
  })
}

/**
 * Hands a draft New session's browser side-panel state to a newly created session when the user
 * switched away while session creation was still in flight.
 */
export function handDraftBrowserPanel(from: string, to: string): void {
  if (!isNewSessionPanel(from)) return
  useViewStore.setState((s) => {
    const browserKeys = (s.sideOrder[from] ?? []).filter((key) => key.startsWith('browser:'))
    const wasBrowserPane = s.sidePane[from] === 'browser'
    const wasBrowserLast = s.sideLast[from] === 'browser'
    if (browserKeys.length === 0 && !wasBrowserPane && !wasBrowserLast) return s
    const changes: Partial<ViewStore> = {}
    if (browserKeys.length > 0) {
      const sideOrder = { ...s.sideOrder }
      const remainingFrom = (sideOrder[from] ?? []).filter((key) => !key.startsWith('browser:'))
      if (remainingFrom.length > 0) sideOrder[from] = remainingFrom
      else delete sideOrder[from]
      const existingTo = sideOrder[to] ?? []
      sideOrder[to] = [...existingTo, ...browserKeys.filter((k) => !existingTo.includes(k))]
      changes.sideOrder = sideOrder
    }
    if (wasBrowserPane) {
      const sidePane = { ...s.sidePane }
      delete sidePane[from]
      const openedTarget = !sidePane[to]
      if (openedTarget) sidePane[to] = 'browser'
      changes.sidePane = sidePane
      const cleanedAutoHidden = clearPanelFloatingBoardAutoHidden(s.floatingBoardAutoHidden, from)
      if (openedTarget) {
        const phone = isPhoneViewport()
        const nextState = { ...s, sidePane }
        const step = reconcileFloatingBoardSidePanelTransition(
          { open: s.floatingBoardOpen, autoHidden: cleanedAutoHidden },
          to,
          {
            wasSidePanelOpen: visibleSidePane(s, to, { phone }) !== undefined,
            isSidePanelOpen: visibleSidePane(nextState, to, { phone }) !== undefined,
            enabled: isAutoHideFloatingBoardEnabled(),
            floating: isBoardFloatingNow(nextState, to, phone),
          },
        )
        if (step.open !== s.floatingBoardOpen) changes.floatingBoardOpen = step.open
        if (step.autoHidden !== s.floatingBoardAutoHidden) {
          changes.floatingBoardAutoHidden = step.autoHidden
        }
      } else if (cleanedAutoHidden !== s.floatingBoardAutoHidden) {
        changes.floatingBoardAutoHidden = cleanedAutoHidden
      }
      if (s.retainedSidePanel?.panel === from) {
        changes.retainedSidePanel = null
      }
    }
    if (wasBrowserLast) {
      const sideLast = { ...s.sideLast }
      delete sideLast[from]
      if (!sideLast[to]) sideLast[to] = 'browser'
      changes.sideLast = sideLast
    }
    return changes
  })
}

/** 判断视图是否属于产出品板块（产出品列表、最近删除或由产出品列表打开的查看器）。 */
function isArtifactsSection(view: MainView): view is ArtifactsSectionView {
  return view.kind === 'artifacts' || (view.kind === 'artifact' && view.back.kind === 'artifacts')
}

/** 校验待恢复的产出品板块视图：若记忆中的产出品已被隐藏或永久删除，则回落回列表页。 */
function resolveRestorableArtifactsView(view: ArtifactsSectionView): ArtifactsSectionView {
  if (view.kind !== 'artifact') return view
  const { list, deleted, hidden } = useArtifactsStore.getState()
  if (hidden.has(view.id)) return view.back
  if (list !== null && deleted !== null) {
    const exists =
      list.some((artifact) => artifact.id === view.id) ||
      deleted.some((artifact) => artifact.id === view.id)
    if (!exists) return view.back
  }
  return view
}

/** 打开概览页：从其他页面切回时保留滚动与筛选状态；原地再点则重置临时筛选并回顶。 */
export function openOverview(): void {
  const before = useViewStore.getState()
  guardViewChange(
    () => {
      let restoreScroll = false
      useViewStore.setState((s) => {
        if (s.main.kind === 'overview' && !s.settings.open) {
          return {
            sidebarResetSeq: { ...s.sidebarResetSeq, overview: s.sidebarResetSeq.overview + 1 },
          }
        }
        if (s.main.kind === 'overview') {
          return { settings: { ...s.settings, open: false } }
        }
        restoreScroll = true
        return {
          main: { kind: 'overview' },
          settings: { ...s.settings, open: false },
        }
      })
      if (restoreScroll) returned.add(viewKey({ kind: 'overview' }))
    },
    { leavesMain: before.main.kind !== 'overview' },
  )
}

/** 打开用量页：从其他页面切回时保留筛选、分解卡片与滚动位置；原地再点则滚回顶部。 */
export function openUsage(): void {
  const before = useViewStore.getState()
  guardViewChange(
    () => {
      let restoreScroll = false
      useViewStore.setState((s) => {
        if (s.main.kind === 'usage' && !s.settings.open) {
          return {
            sidebarResetSeq: { ...s.sidebarResetSeq, usage: s.sidebarResetSeq.usage + 1 },
          }
        }
        if (s.main.kind === 'usage') {
          return { settings: { ...s.settings, open: false } }
        }
        restoreScroll = true
        return {
          main: { kind: 'usage' },
          settings: { ...s.settings, open: false },
        }
      })
      if (restoreScroll) returned.add(viewKey({ kind: 'usage' }))
    },
    { leavesMain: before.main.kind !== 'usage' },
  )
}

/**
 * 打开例程板块：
 * - 显式传入 `toList: true` 时（如详情页返回、取消新建或删除例程后），直接回到例程列表页；
 * - 无参调用（如点击侧边栏「例程」或命令面板）时：
 *   - 从其他会话/页面切回时恢复上次停留的例程详情页、新建页或列表页并保留滚动位置；
 *   - 若仅被设置浮层遮挡，关闭设置并保持底层例程页原样；
 *   - 若已在例程板块内再次点击入口，在详情/新建页时返回列表页，已在列表页时滚回顶部。
 */
export function openRoutines(options?: { toList?: boolean; restoreScroll?: boolean }): void {
  guardViewChange(() => {
    const toList = options?.toList === true
    const wantScrollRestore = options?.restoreScroll === true
    let scrollRestoreView: RoutinesSectionView | null = null

    useViewStore.setState((s) => {
      if (toList) {
        const home: RoutinesSectionView = { kind: 'routines' }
        if (wantScrollRestore) scrollRestoreView = home
        return {
          main: home,
          lastRoutinesView: home,
          settings: { ...s.settings, open: false },
        }
      }

      const inRoutines = s.main.kind === 'routines' || s.main.kind === 'routine'
      if (inRoutines && !s.settings.open) {
        if (s.main.kind === 'routines') {
          return {
            lastRoutinesView: s.main,
            sidebarResetSeq: { ...s.sidebarResetSeq, routines: s.sidebarResetSeq.routines + 1 },
          }
        }
        const home: RoutinesSectionView = { kind: 'routines' }
        return { main: home, lastRoutinesView: home }
      }

      if (inRoutines) {
        return {
          lastRoutinesView: s.main as RoutinesSectionView,
          settings: { ...s.settings, open: false },
        }
      }

      const target: RoutinesSectionView = s.lastRoutinesView ?? { kind: 'routines' }
      if (s.lastRoutinesView !== null) scrollRestoreView = target
      return {
        main: target,
        lastRoutinesView: target,
        settings: { ...s.settings, open: false },
      }
    })

    if (scrollRestoreView) returned.add(viewKey(scrollRestoreView))
  })
}

/**
 * A routine's page, or New routine with a null id, filled in from `example`, `duplicate`, `botId`,
 * or `projectPath` when given; with `replace`, in place of the page shown, as New routine is by
 * the routine it saved.
 */
export function openRoutine(
  routineId: string | null,
  {
    replace = false,
    example,
    duplicate,
    botId,
    projectPath,
  }: {
    replace?: boolean
    example?: RoutineExampleId
    duplicate?: RoutineDuplicateDraft
    botId?: string
    projectPath?: string
  } = {},
): void {
  guardViewChange(() => {
    const open = () =>
      useViewStore.setState((s) => {
        const next: RoutinesSectionView = {
          kind: 'routine',
          routineId,
          ...(example ? { example } : {}),
          ...(duplicate ? { duplicate } : {}),
          ...(botId ? { botId } : {}),
          ...(projectPath ? { projectPath } : {}),
        }
        return {
          main: next,
          lastRoutinesView: next,
          settings: { ...s.settings, open: false },
        }
      })
    if (replace) inPlace(open)
    else open()
  })
}

/** Sets how the sidebar orders each host's non-pinned projects and No project group. */
export function setProjectSort(projectSort: ProjectSortMode): void {
  const next = readProjectSortMode(projectSort)
  projectSortSynced = true
  projectSortChangedLocally = true
  useViewStore.setState({ projectSort: next })
  flushPersistedView()
  if (typeof window !== 'undefined' && typeof window.kettu?.settings?.update === 'function') {
    const settingsState = useSettingsStore.getState()
    if (!settingsState.loaded || settingsState.settings.appearance.projectSort !== next) {
      void settingsState.update({ appearance: { projectSort: next } }).catch(() => {})
    }
  }
}

/** Toggles whether active sessions float above idle ones inside every project and No project. */
export function setActiveSessionsFirst(enabled: boolean): void {
  const next = readActiveSessionsFirst(enabled)
  if (useViewStore.getState().activeSessionsFirst === next) return
  useViewStore.setState({ activeSessionsFirst: next })
  flushPersistedView()
}

/** Toggles one sidebar status filter chip (multi-select OR) in the per-device view store. */
export function toggleSessionStatusFilter(filter: SidebarStatusFilter): void {
  useViewStore.setState((s) => {
    const next = toggleSidebarStatusFilter(s.sessionStatusFilters, filter)
    if (sameSidebarStatusFilters(s.sessionStatusFilters, next)) return s
    return { sessionStatusFilters: next }
  })
  flushPersistedView()
}

/** Clears all active sidebar status filters. */
export function clearSessionStatusFilters(): void {
  if (useViewStore.getState().sessionStatusFilters.length === 0) return
  useViewStore.setState({ sessionStatusFilters: [] })
  flushPersistedView()
}

/** Sets whether idle paused Bots are hidden in the sidebar Bot list and Bot pickers. */
export function setHidePausedBots(hide: boolean): void {
  const next = Boolean(hide)
  if (useViewStore.getState().hidePausedBots === next) return
  useViewStore.setState({ hidePausedBots: next })
  flushPersistedView()
}

/** Selector helper returning true when any non-default View panel option is enabled. */
export function selectHasActiveSidebarViewOptions(
  s: Pick<ViewStore, 'projectSort' | 'activeSessionsFirst' | 'sessionStatusFilters'>,
): boolean {
  return hasActiveSidebarViewOptions(s)
}

/**
 * Reconciles initial `settings.json` `appearance.projectSort` with cached `view:v1` state.
 * Returns the mode to migrate to `settings.json` once for upgrades from pre-settings builds,
 * or `null` when no settings write is needed.
 */
export function reconcileProjectSortWithSettings(
  settingsSort: ProjectSortMode,
): ProjectSortMode | null {
  if (projectSortChangedLocally) {
    const localMode = useViewStore.getState().projectSort
    projectSortSynced = true
    flushPersistedView()
    return localMode !== settingsSort ? localMode : null
  }
  const decision = reconcileProjectSortPreference({
    settingsSort: readProjectSortMode(settingsSort),
    viewSort: initialSavedProjectSort,
    viewSynced: projectSortSynced,
  })
  projectSortSynced = true
  if (useViewStore.getState().projectSort !== decision.mode) {
    useViewStore.setState({ projectSort: decision.mode })
  }
  flushPersistedView()
  return decision.migrateToSettings ? decision.mode : null
}

/** Applies a `settings:changed` update for `appearance.projectSort` into the view store. */
export function applyProjectSortFromSettings(settingsSort: ProjectSortMode): void {
  const next = readProjectSortMode(settingsSort)
  projectSortSynced = true
  if (useViewStore.getState().projectSort !== next) {
    useViewStore.setState({ projectSort: next })
  }
}

/** Expands the top-level Pinned section (Classic and Activity bar) if it is currently collapsed. */
export function expandPinnedGroup(): void {
  const { collapsedProjects, activityViewCollapsed } = useViewStore.getState()
  if (collapsedProjects[PINNED_GROUP]) {
    const next = { ...collapsedProjects }
    delete next[PINNED_GROUP]
    useViewStore.setState({ collapsedProjects: next })
  }
  if (activityViewCollapsed.pinned) {
    setActivityViewCollapsed('pinned', false)
  }
}

function syncLoadedSettings(settingsSort: ProjectSortMode): void {
  const migrated = reconcileProjectSortWithSettings(settingsSort)
  if (
    migrated !== null &&
    typeof window !== 'undefined' &&
    typeof window.kettu?.settings?.update === 'function'
  ) {
    void useSettingsStore
      .getState()
      .update({ appearance: { projectSort: migrated } })
      .catch(() => {})
  }
}

if (useSettingsStore.getState().loaded) {
  syncLoadedSettings(useSettingsStore.getState().settings.appearance.projectSort)
}

// Pins have no heading to fold them any more; one folded by an earlier version stays open.
expandPinnedGroup()

useSettingsStore.subscribe((state, previous) => {
  if (!previous.loaded && state.loaded) {
    syncLoadedSettings(state.settings.appearance.projectSort)
    return
  }
  if (!previous.loaded) return
  if (
    state.settings.appearance.sidebarArrangement === 'flat' &&
    previous.settings.appearance.sidebarArrangement !== 'flat'
  ) {
    expandGlobalBotsGroup()
  }
  if (state.settings.appearance.projectSort !== previous.settings.appearance.projectSort) {
    applyProjectSortFromSettings(state.settings.appearance.projectSort)
  }
})

export { GLOBAL_BOTS_GROUP }

/** Expands the global Bots group (and Activity bar Bots view) if currently collapsed. */
export function expandGlobalBotsGroup(): void {
  useViewStore.setState((s) => {
    const collapsedGlobal = Boolean(s.collapsedProjects[GLOBAL_BOTS_GROUP])
    const collapsedActivity = s.activityViewCollapsed.bots === true
    if (!collapsedGlobal && !collapsedActivity) return s
    const next: Partial<ViewStore> = {}
    if (collapsedGlobal) {
      const collapsedProjects = { ...s.collapsedProjects }
      delete collapsedProjects[GLOBAL_BOTS_GROUP]
      next.collapsedProjects = collapsedProjects
    }
    if (collapsedActivity) {
      next.activityViewCollapsed = { ...s.activityViewCollapsed, bots: false }
    }
    return next
  })
}

/** Whether the global top-of-sidebar Bots section is currently expanded (expanded by default). */
export function isGlobalBotsGroupOpen(collapsedProjects: Readonly<Record<string, true>>): boolean {
  return !collapsedProjects[GLOBAL_BOTS_GROUP]
}

/** Toggles the global top-of-sidebar Bots section and persists it in `collapsedProjects`. */
export function toggleGlobalBotsGroup(): void {
  useViewStore.setState((s) => {
    const collapsedProjects = { ...s.collapsedProjects }
    if (collapsedProjects[GLOBAL_BOTS_GROUP]) delete collapsedProjects[GLOBAL_BOTS_GROUP]
    else collapsedProjects[GLOBAL_BOTS_GROUP] = true
    return { collapsedProjects }
  })
}

/** Generates the `collapsedProjects` persistence key for a host's Bots section. */
export function botsGroupKey(hostId: string | null): string {
  return `bots:${hostId ?? THIS_COMPUTER}`
}

/** Whether a host's sidebar Bots section is currently expanded (expanded by default). */
export function isBotsGroupOpen(
  collapsedProjects: Readonly<Record<string, true>>,
  hostId: string | null,
): boolean {
  return !collapsedProjects[botsGroupKey(hostId)]
}

/** Toggles a host's sidebar Bots section and persists it in `collapsedProjects`. */
export function toggleBotsGroup(hostId: string | null): void {
  const key = botsGroupKey(hostId)
  useViewStore.setState((s) => {
    const collapsedProjects = { ...s.collapsedProjects }
    if (collapsedProjects[key]) delete collapsedProjects[key]
    else collapsedProjects[key] = true
    return { collapsedProjects }
  })
}

/** 切换侧边栏某个 Bot 卡片下的多对话子列表展开/收起状态。 */
export function toggleBotExpanded(botId: string): void {
  useViewStore.setState((s) => {
    const expandedBots = { ...s.expandedBots }
    if (expandedBots[botId]) delete expandedBots[botId]
    else expandedBots[botId] = true
    return { expandedBots }
  })
}

/** Opens the workbench view for a specific Bot. */
export function openBot(botId: string, { replace = false }: { replace?: boolean } = {}): void {
  const before = useViewStore.getState()
  const leavesMain = before.main.kind !== 'bot' || before.main.botId !== botId
  guardViewChange(
    () => {
      // A Bot opens on its chat, never on the settings it was left on.
      const open = () =>
        useViewStore.setState((s) => ({
          main: { kind: 'bot', botId },
          botManage: null,
          settings: { ...s.settings, open: false },
        }))
      if (replace) inPlace(open)
      else open()
    },
    { leavesMain },
  )
}

/** 记录当前展示的 Bot 页面所用面板键；botId 与 panel 均未变化时跳过写入，避免无谓订阅重渲。 */
export function setBotPagePanel(botId: string, panel: string): void {
  useViewStore.setState((s) =>
    s.botPagePanel?.botId === botId && s.botPagePanel.panel === panel
      ? s
      : { botPagePanel: { botId, panel } },
  )
}

/** A page of Bot settings, or an older key that still opens the page it became. */
export type BotManagePage =
  | BotSettingsPageId
  | 'brain'
  | 'model'
  | 'access'
  | 'resources'
  | 'triggers'
  | 'entries'
  | 'callers'
  | 'collab'
  | 'system'
  | 'advanced'

/** The Bot settings page a page key opens. */
export function normalizeBotManagePage(page?: BotManagePage): BotSettingsPageId {
  return resolveBotSettingsPage(page)
}

/** 打开指定 Bot 的配置中心并定位到对应标签（默认落入「角色与大脑」）。 */
export function openBotManage(botId: string, page: BotManagePage = 'role'): void {
  const before = useViewStore.getState()
  const leavesMain = before.main.kind !== 'bot' || before.main.botId !== botId
  guardViewChange(
    () => {
      // One change, so the history gets no step for the Bot's chat, which never showed.
      useViewStore.setState((s) => ({
        ...(s.main.kind === 'bot' && s.main.botId === botId
          ? {}
          : { main: { kind: 'bot', botId } }),
        ...(s.settings.open ? { settings: { ...s.settings, open: false } } : {}),
        botManage: { botId, page: normalizeBotManagePage(page) },
      }))
    },
    { leavesMain },
  )
}

/** Opens a Bot's settings with its avatar picker open, as after an avatar pack is installed. */
export function openBotAvatarPicker(botId: string): void {
  openBotManage(botId, 'role')
  useViewStore.setState({ botAvatarPick: botId })
}

export function clearBotAvatarPick(): void {
  useViewStore.setState((s) => (s.botAvatarPick === null ? s : { botAvatarPick: null }))
}

/**
 * Back to the Bot's chat from its settings. What opens another page from there leaves this out: the
 * page takes the settings' place in one step, and Back returns to them.
 */
export function closeBotManage(): void {
  useViewStore.setState({ botManage: null })
}

/** New Bot on `hostId` for a null botId, or the settings of an existing Bot. */
export function openBotEditor(
  botId: string | null,
  {
    replace = false,
    example,
    prefill,
    hostId = null,
    groupName,
    connect,
  }: {
    replace?: boolean
    example?: BotExampleId
    prefill?: BotPrefillDraft
    hostId?: string | null
    groupName?: string
    connect?: 'choose' | ExternalProvider
  } = {},
): void {
  if (botId !== null) {
    openBotManage(botId)
    return
  }
  guardViewChange(() => {
    // What an entry brings goes before what was left on the page it opened last time.
    if (!replace && (example || prefill))
      dropFormDrafts(newBotDraftKey(hostId, { example, prefill }))
    const open = () =>
      useViewStore.setState((s) => ({
        main: {
          kind: 'bot-edit',
          botId,
          ...(example ? { example } : {}),
          ...(prefill ? { prefill } : {}),
          ...(botId === null && hostId !== null ? { hostId } : {}),
          ...(groupName ? { groupName } : {}),
          ...(connect ? { connect } : {}),
        },
        settings: { ...s.settings, open: false },
      }))
    if (replace) inPlace(open)
    else open()
  })
}

/**
 * 打开市场页面：
 * - 显式传入目标参数（`item`、`tab`、`subtab`、`hostId`、`from`）时，直接导航到目标位置并记录为最近状态；
 * - 无参调用（如点击侧边栏「市场」或命令面板入口）时：
 *   - 若当前在其他会话/页面，恢复离开前最后停留的市场视图（并标记恢复滚动位置）；
 *   - 若当前仅被设置浮层遮挡，关闭设置并保持底层市场页面原样；
 *   - 若当前已停留在市场页内，再次点击则回到市场首页（保留当前显式选中的主机，已在首页则不变）。
 */
export function openMarketplace(options?: {
  item?: string
  tab?: MarketplaceTabLink
  subtab?: MarketplaceInstalledTabLink
  hostId?: string | null
  from?: SessionView
  /** 返回目录页时是否恢复离开前的滚动位置。 */
  restoreScroll?: boolean
}): void {
  const before = useViewStore.getState()
  guardViewChange(
    () => {
      const hasExplicitTarget =
        options !== undefined &&
        (options.item !== undefined ||
          options.tab !== undefined ||
          options.subtab !== undefined ||
          options.hostId !== undefined ||
          options.from !== undefined)

      let scrollRestoreView: MarketplaceView | null = null

      useViewStore.setState((s) => {
        if (!hasExplicitTarget) {
          // 当前已经在市场页且未被设置浮层遮挡时，再次点击市场入口回到市场首页。
          if (s.main.kind === 'marketplace' && !s.settings.open) {
            const alreadyHome =
              !s.main.item &&
              (!s.main.tab || s.main.tab === 'all') &&
              !s.main.subtab &&
              !s.main.from
            if (alreadyHome) {
              return s.lastMarketplaceView === s.main ? s : { lastMarketplaceView: s.main }
            }
            const home = marketplaceView(undefined, undefined, undefined, undefined)
            return { main: home, lastMarketplaceView: home }
          }

          // 从设置浮层切回底层市场页，或从其他会话/页面切回上次停留的市场位置。
          const target =
            s.main.kind === 'marketplace'
              ? s.main
              : (s.lastMarketplaceView ??
                marketplaceView(undefined, undefined, undefined, undefined))
          if (s.main.kind !== 'marketplace' && s.lastMarketplaceView !== null) {
            scrollRestoreView = target
          }
          return {
            main: target,
            lastMarketplaceView: target,
            settings: { ...s.settings, open: false },
          }
        }

        const { hostId, from, restoreScroll } = options
        // 在 Installed 某个页签下点进详情页时，自动继承当前页签，便于返回原分类。
        const inheritedSubtab =
          options.subtab === undefined &&
          options.item &&
          s.main.kind === 'marketplace' &&
          s.main.tab === 'installed' &&
          (options.tab ?? s.main.tab) === 'installed'
            ? s.main.subtab
            : options.subtab
        const oldTools = options.item === MARKETPLACE_KETTU_TOOLS_ITEM
        const route = resolveMarketplaceRoute(
          oldTools ? 'builtin' : options.tab,
          inheritedSubtab,
          s.marketplaceInstalledTab,
        )
        const item = oldTools ? undefined : options.item
        const keptHost =
          hostId !== undefined
            ? hostId
            : item && s.main.kind === 'marketplace'
              ? s.main.hostId
              : undefined
        const next: MarketplaceView = {
          ...marketplaceView(item, route.tab, keptHost, route.subtab),
          ...(item && from ? { from } : {}),
        }
        if (restoreScroll) scrollRestoreView = next
        return {
          main: next,
          lastMarketplaceView: next,
          settings: { ...s.settings, open: false },
          ...(route.subtab ? { marketplaceInstalledTab: route.subtab } : {}),
        }
      })

      // 在历史订阅执行完后登记恢复标记，让目录页与详情页能够恢复离开前的滚动位置并跳过入场动画。
      if (scrollRestoreView) {
        returned.add(viewKey(scrollRestoreView))
      }
    },
    { leavesMain: before.main.kind !== 'marketplace' },
  )
}

/** Shows another section of the Marketplace in place, clearing any open item page. */
export function setMarketplaceTab(tab: MarketplaceTabLink, subtab?: MarketplaceInstalledTab): void {
  const { main } = useViewStore.getState()
  const show = () =>
    useViewStore.setState((s) => {
      if (s.main.kind !== 'marketplace') return s
      const route = resolveMarketplaceRoute(tab, subtab, s.marketplaceInstalledTab)
      // Navigating between Marketplace sections releases any temporary deep-link host pin.
      const next = marketplaceView(undefined, route.tab, undefined, route.subtab)
      return {
        main: next,
        lastMarketplaceView: next,
        ...(route.subtab ? { marketplaceInstalledTab: route.subtab } : {}),
      }
    })
  // Moving between sections is no step of the history, from Built into Kettu either.
  const from = main.kind === 'marketplace' && main.hostId === undefined ? main.subtab : undefined
  if (from === 'builtin') inPlace(show)
  else show()
}

/** 在 Installed 空间内切换类型页签，保持历史栈不新增条目，并记住这一类供下次打开。 */
export function setMarketplaceSubtab(subtab: MarketplaceInstalledTab): void {
  inPlace(() =>
    useViewStore.setState((s) => {
      if (s.main.kind !== 'marketplace' || s.main.item) return s
      const next = marketplaceView(undefined, 'installed', s.main.hostId, subtab)
      return { main: next, lastMarketplaceView: next, marketplaceInstalledTab: subtab }
    }),
  )
}

/** Clears any deep-linked host pin on the Marketplace view so the global sidebar host switcher takes effect. */
export function unpinMarketplaceHost(): void {
  const { main, lastMarketplaceView } = useViewStore.getState()
  const pinMain = main.kind === 'marketplace' && main.hostId !== undefined
  const pinLast = lastMarketplaceView !== null && lastMarketplaceView.hostId !== undefined
  if (!pinMain && !pinLast) return
  inPlace(() =>
    useViewStore.setState((s) => {
      const nextMain =
        s.main.kind === 'marketplace' && s.main.hostId !== undefined
          ? {
              ...marketplaceView(s.main.item, s.main.tab, undefined, s.main.subtab),
              ...(s.main.from ? { from: s.main.from } : {}),
            }
          : s.main
      const nextLast =
        s.lastMarketplaceView !== null && s.lastMarketplaceView.hostId !== undefined
          ? {
              ...marketplaceView(
                s.lastMarketplaceView.item,
                s.lastMarketplaceView.tab,
                undefined,
                s.lastMarketplaceView.subtab,
              ),
              ...(s.lastMarketplaceView.from ? { from: s.lastMarketplaceView.from } : {}),
            }
          : s.lastMarketplaceView
      return {
        ...(nextMain !== s.main ? { main: nextMain } : {}),
        ...(nextLast !== s.lastMarketplaceView ? { lastMarketplaceView: nextLast } : {}),
      }
    }),
  )
}

/** Shows `next` in place of the listing `item`, as no step of the history; nothing once it was left. */
export function replaceMarketplaceItem(item: string, next: string): void {
  inPlace(() =>
    useViewStore.setState((s) => {
      const swap = <V extends { item?: string }>(view: V): V => ({ ...view, item: next })
      const main = s.main.kind === 'marketplace' && s.main.item === item ? swap(s.main) : s.main
      const last = s.lastMarketplaceView
      return { main, lastMarketplaceView: last?.item === item ? swap(last) : last }
    }),
  )
}

function marketplaceView(
  item: string | undefined,
  tab: MarketplaceTab | undefined,
  hostId?: string | null,
  subtab?: MarketplaceInstalledTab,
): MarketplaceView {
  return {
    kind: 'marketplace',
    ...(item ? { item } : {}),
    ...(tab && tab !== 'all' ? { tab } : {}),
    ...(tab === 'installed' && subtab ? { subtab } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
  }
}

/** A task's page, on its flowchart by default unless `flow: false` asks for its timeline. */
export function openTask(taskId: string, { flow = true }: { flow?: boolean } = {}): void {
  const before = useViewStore.getState()
  guardViewChange(
    () => {
      if (shownTaskId(useViewStore.getState()) === taskId) openAgainListener?.({ taskId })
      useViewStore.setState((s) => ({
        main: flow ? { kind: 'task', taskId, flow: true } : { kind: 'task', taskId },
        settings: { ...s.settings, open: false },
      }))
    },
    { leavesMain: before.main.kind !== 'task' || before.main.taskId !== taskId },
  )
}

/** Opens the dual-mode workflow editor (`workflowId === null` creates a new workflow). */
export function openWorkflowEditor(workflowId: string | null, hostId?: string | null): void {
  const before = useViewStore.getState()
  const sameEditor =
    before.main.kind === 'workflow-editor' &&
    before.main.workflowId === workflowId &&
    (before.main.hostId ?? null) === (hostId ?? null)
  guardViewChange(
    () => {
      useViewStore.setState((s) => ({
        main:
          hostId !== undefined
            ? { kind: 'workflow-editor', workflowId, hostId }
            : { kind: 'workflow-editor', workflowId },
        settings: { ...s.settings, open: false },
      }))
    },
    { leavesMain: !sameEditor },
  )
}

/** Opens the built-in Remote Desktop viewer targeting `hostId` (`null` on web client). */
export function openRemoteDesktop(hostId: string | null, hostName?: string): void {
  guardViewChange(() => {
    useViewStore.setState((s) => ({
      main:
        hostName !== undefined
          ? { kind: 'remote-desktop', hostId, hostName }
          : { kind: 'remote-desktop', hostId },
      settings: { ...s.settings, open: false },
    }))
  })
}

/**
 * Exits the built-in Remote Desktop viewer when it is currently showing `hostId`, returning to the
 * previous view in history or falling back to the waiting session layout when history cannot leave.
 */
export function closeRemoteDesktop(hostId: string | null, canShow: CanShow): void {
  const current = useViewStore.getState()
  if (current.main.kind !== 'remote-desktop' || current.main.hostId !== hostId) return
  goBack(canShow)
  const after = useViewStore.getState()
  if (after.main.kind === 'remote-desktop' && after.main.hostId === hostId) {
    useViewStore.setState((s) => {
      const focused = focusedPane(s.layout).view
      if (canShow(focused)) {
        return {
          ...withLayout(s, s.layout, true),
          settings: { ...s.settings, open: false },
        }
      }
      const nextLayout = showViewInLayout(s.layout, newSessionView(s, s.projectPath, null, false))
      return {
        ...withLayout(s, nextLayout, true),
        settings: { ...s.settings, open: false },
      }
    })
  }
}

/**
 * Opens the unified Remote Desktop hub, or smartly re-enters the last active/suspended viewer when
 * navigating from another page/session (unless `forceList` is set or already inside a viewer).
 */
export function openRemoteDesktopHub(options?: { forceList?: boolean }): void {
  const before = useViewStore.getState()
  guardViewChange(
    () => {
      const current = useViewStore.getState()
      const forceList = options?.forceList === true
      const inViewer = current.main.kind === 'remote-desktop' && !current.settings.open
      const inHub = current.main.kind === 'remote-desktop-hub' && !current.settings.open

      if (!forceList && !inViewer && !inHub) {
        const active = getReenterableRemoteDesktopSession()
        if (active) {
          openRemoteDesktop(active.hostId, active.hostName || undefined)
          return
        }
      }

      useViewStore.setState((s) => ({
        main: { kind: 'remote-desktop-hub' },
        settings: { ...s.settings, open: false },
      }))
    },
    {
      leavesMain:
        before.main.kind !== 'remote-desktop-hub' && before.main.kind !== 'remote-desktop',
    },
  )
}

/** Switches the task's page between its timeline and its flowchart, as the same step. */
export function setTaskFlow(taskId: string, flow: boolean): void {
  useViewStore.setState((s) =>
    s.main.kind === 'task' && s.main.taskId === taskId
      ? { main: flow ? { kind: 'task', taskId, flow: true } : { kind: 'task', taskId } }
      : s,
  )
}

/** The side panel of a task's page, where the documents its steps hand in open. */
export function taskPanel(taskId: string): string {
  return `${TASK_PANEL}${taskId}`
}

/**
 * 打开产出品板块：
 * - 显式传入 `reset: true`（如「查看全部产出品」入口）时，清空筛选并打开列表页首页；
 * - 无参调用（如点击侧边栏「产出品」或命令面板）时：
 *   - 从其他会话/页面切回时恢复上次停留的产出品查看器、最近删除页或列表页，并完整保留筛选、分组折叠与滚动位置；
 *   - 若仅被设置浮层遮挡，关闭设置并保持底层产出品页原样；
 *   - 若已在产出品板块内再次点击入口，清空全部筛选并回到列表页顶部。
 */
export function openArtifacts(options?: { reset?: boolean }): void {
  const before = useViewStore.getState()
  guardViewChange(
    () => {
      const forceReset = options?.reset === true
      const current = useViewStore.getState()
      const resetInPlace = !forceReset && isArtifactsSection(current.main) && !current.settings.open

      if (forceReset || resetInPlace) {
        resetArtifactsListState()
        const home: ArtifactsSectionView = { kind: 'artifacts' }
        useViewStore.setState((s) => ({
          main: home,
          lastArtifactsView: home,
          settings: { ...s.settings, open: false },
          sidebarResetSeq: { ...s.sidebarResetSeq, artifacts: s.sidebarResetSeq.artifacts + 1 },
        }))
        return
      }

      let scrollRestoreView: ArtifactsSectionView | null = null
      useViewStore.setState((s) => {
        if (isArtifactsSection(s.main)) {
          return {
            lastArtifactsView: s.main,
            settings: { ...s.settings, open: false },
          }
        }
        const target: ArtifactsSectionView = s.lastArtifactsView
          ? resolveRestorableArtifactsView(s.lastArtifactsView)
          : { kind: 'artifacts' }
        if (s.lastArtifactsView !== null) scrollRestoreView = target
        return {
          main: target,
          lastArtifactsView: target,
          settings: { ...s.settings, open: false },
        }
      })

      if (scrollRestoreView) returned.add(viewKey(scrollRestoreView))
    },
    { leavesMain: !isArtifactsSection(before.main) },
  )
}

/** The Artifacts page's Recently deleted view; Back returns to the list. */
export function openRecentlyDeleted(deleted: boolean): void {
  const next: ArtifactsSectionView = deleted
    ? { kind: 'artifacts', deleted: true }
    : { kind: 'artifacts' }
  useViewStore.setState({
    main: next,
    lastArtifactsView: next,
  })
}

export function setArtifactsView(patch: Partial<ViewStore['artifactsView']>): void {
  useViewStore.setState((s) => ({ artifactsView: { ...s.artifactsView, ...patch } }))
}

/** The page requests of the viewer in the main area, beside each panel's. */
export const MAIN_ARTIFACT_PANEL = 'main'

/**
 * Shows an artifact in the viewer, in place of what the main area shows; `page`, a canvas page's
 * id, or `slide`, a deck's slide from 1, is where it opens.
 */
export function openArtifact(
  id: string,
  { history = false, page, slide }: { history?: boolean; page?: string; slide?: number } = {},
): void {
  guardViewChange(() => {
    useViewStore.setState((s) => {
      const sideArtifactPage = { ...s.sideArtifactPage }
      if (page)
        sideArtifactPage[MAIN_ARTIFACT_PANEL] = {
          artifactId: id,
          pageId: page,
          seq: ++pageRequests,
        }
      else if (slide)
        sideArtifactPage[MAIN_ARTIFACT_PANEL] = {
          artifactId: id,
          pageId: '',
          slide,
          seq: ++pageRequests,
        }
      else delete sideArtifactPage[MAIN_ARTIFACT_PANEL]
      const back = s.main.kind === 'artifact' ? s.main.back : s.main
      const next: MainView = {
        kind: 'artifact',
        id,
        back,
        ...(history && { history }),
      }
      return {
        main: next,
        ...(isArtifactsSection(next) ? { lastArtifactsView: next } : {}),
        settings: { ...s.settings, open: false },
        sideArtifactPage,
      }
    })
  })
}

/** The viewer's Back: to what the main area showed before the artifact. */
export function closeArtifact(): void {
  let restoredBack: PageView | null = null
  useViewStore.setState((s) => {
    if (s.main.kind !== 'artifact') return s
    restoredBack = s.main.back
    if (isArtifactsSection(s.main.back)) {
      return { main: s.main.back, lastArtifactsView: s.main.back }
    }
    return { main: s.main.back }
  })
  if (restoredBack) returned.add(viewKey(restoredBack))
}

/**
 * Closes any open artifact viewer or side-panel artifact tab belonging to `hidden` (e.g. after
 * switching Kettu accounts or restoring persisted panels under another account).
 */
export function closeHiddenArtifacts(hidden: ReadonlySet<string>): void {
  if (hidden.size === 0) return
  const state = useViewStore.getState()
  if (
    (state.main.kind === 'artifact' && hidden.has(state.main.id)) ||
    (state.lastArtifactsView?.kind === 'artifact' && hidden.has(state.lastArtifactsView.id))
  ) {
    inPlace(() =>
      useViewStore.setState((s) => {
        const hideMain = s.main.kind === 'artifact' && hidden.has(s.main.id)
        const hideLast =
          s.lastArtifactsView?.kind === 'artifact' && hidden.has(s.lastArtifactsView.id)
        if (!hideMain && !hideLast) return s
        const sideArtifactPage = { ...s.sideArtifactPage }
        if (hideMain) delete sideArtifactPage[MAIN_ARTIFACT_PANEL]
        return {
          ...(hideMain && s.main.kind === 'artifact'
            ? { main: s.main.back, sideArtifactPage }
            : {}),
          ...(hideLast && s.lastArtifactsView?.kind === 'artifact'
            ? { lastArtifactsView: s.lastArtifactsView.back }
            : {}),
        }
      }),
    )
  }
  const toClose: { panel: string; key: string }[] = []
  for (const [panel, docs] of Object.entries(useViewStore.getState().sideDocs)) {
    for (const tab of docs) {
      if (tab.kind === 'artifact' && hidden.has(tab.id)) {
        toClose.push({ panel, key: docKey(tab) })
      }
    }
  }
  for (const { panel, key } of toClose) closeDoc(panel, key)
  useViewStore.setState((s) => {
    let changed = false
    const sideArtifactPage = { ...s.sideArtifactPage }
    for (const [panel, req] of Object.entries(sideArtifactPage)) {
      if (hidden.has(req.artifactId)) {
        delete sideArtifactPage[panel]
        changed = true
      }
    }
    return changed ? { sideArtifactPage } : s
  })
}

/**
 * The New session screen, in the given project, with No project, or in the selected project; a
 * shown one keeps its agent, and its No project unless given a project. `hostId` targets a host
 * when opening without a project (null for this computer). `target` opens it on a Bot, or with No
 * project in an existing scratch folder.
 */
export function openNewSession(
  projectPath: string | null,
  agentId: AgentId | null,
  noProject = false,
  hostId?: string | null,
  target: NewSessionTarget = {},
): void {
  guardViewChange(() => {
    let targetPaneId: string | null = null
    useViewStore.setState((s) => {
      const nextLayout = showViewInLayout(
        s.layout,
        newSessionView(s, projectPath, agentId, noProject, hostId, target),
      )
      targetPaneId = focusedPane(nextLayout).id
      return {
        ...withLayout(s, nextLayout, true),
        settings: { ...s.settings, open: false },
      }
    })
    // 显式进入新建会话页时，解绑该 pane 上正在启动的会话（转为后台完成），避免被 PendingSessionView 卡住。
    detachPendingPane(targetPaneId)
  })
}

/** New session for a sub-session of `parent`, in its project, with the agent the menu chose. */
export function openNewSubSession(
  parent: { id: string; projectPath: string; projectOwner?: string },
  agentId: AgentId,
): void {
  guardViewChange(() => {
    const view: PaneView = {
      kind: 'new',
      agentId,
      projectPath: parent.projectPath,
      ...(parent.projectOwner ? { projectOwner: parent.projectOwner } : {}),
      noProject: false,
      parentId: parent.id,
    }
    let targetPaneId: string | null = null
    useViewStore.setState((s) => {
      const nextLayout = showViewInLayout(s.layout, view)
      targetPaneId = focusedPane(nextLayout).id
      return {
        ...withLayout(s, nextLayout, true),
        settings: { ...s.settings, open: false },
      }
    })
    detachPendingPane(targetPaneId)
  })
}

/** Puts New session in the main area as `openNewSession` does, leaving Settings as it is. */
export function placeNewSession(
  projectPath: string | null,
  agentId: AgentId | null,
  noProject = false,
  hostId?: string | null,
): void {
  let targetPaneId: string | null = null
  useViewStore.setState((s) => {
    const nextLayout = showViewInLayout(
      s.layout,
      newSessionView(s, projectPath, agentId, noProject, hostId),
    )
    targetPaneId = focusedPane(nextLayout).id
    return withLayout(s, nextLayout, true)
  })
  detachPendingPane(targetPaneId)
}

interface NewSessionTarget {
  botId?: string
  scratchFolder?: string
}

/** The regular draft's choices, with an explicitly requested project taking precedence. */
function newSessionView(
  s: ViewStore,
  projectPath: string | null,
  agentId: AgentId | null,
  noProject: boolean,
  requestedHostId?: string | null,
  target: NewSessionTarget = {},
): PaneView {
  const draft =
    s.main.kind === 'new' ? { ...s.main, projectPath: s.projectPath } : s.newSessionDraft
  const kept = noProject || (projectPath === null && !!draft?.noProject)
  // An explicitly requested project decides the host; otherwise an explicit host or the draft's choice stays.
  const hostId =
    projectPath !== null
      ? undefined
      : requestedHostId !== undefined
        ? requestedHostId
        : draft?.hostId
  const candidateProject = projectPath ?? draft?.projectPath ?? s.projectPath
  const nextProjectPath =
    projectPath === null &&
    !kept &&
    requestedHostId !== undefined &&
    candidateProject !== null &&
    hostOfPath(candidateProject) !== requestedHostId
      ? null
      : candidateProject
  const draftHost = draft
    ? draft.noProject
      ? (draft.hostId ?? null)
      : draft.projectPath
        ? hostOfPath(draft.projectPath)
        : (draft.hostId ?? null)
    : undefined
  const nextHost = kept
    ? (hostId ?? null)
    : nextProjectPath !== null
      ? hostOfPath(nextProjectPath)
      : (hostId ?? null)
  const resolvedAgent = resolveNewSessionDraftAgent({
    draft,
    draftHost,
    nextHost,
    defaultAgentId: agentId,
  })
  const keepTarget = projectPath === null && !noProject && requestedHostId === undefined
  const botId = target.botId ?? (keepTarget ? draft?.botId : undefined)
  const scratchFolder = target.scratchFolder ?? (keepTarget ? draft?.scratchFolder : undefined)
  const projectOwner = projectPath === null && keptProjectOwner(draft, s.main, nextProjectPath)
  return {
    kind: 'new',
    ...resolvedAgent,
    noProject: kept,
    projectPath: nextProjectPath,
    ...(projectOwner ? { projectOwner } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
    ...(kept && scratchFolder ? { scratchFolder } : {}),
    ...(botId ? { botId } : {}),
  }
}

function chooseNewSession(change: {
  hostId: string | null
  noProject: boolean
  projectPath: string | null
  projectOwner?: string
}): void {
  useViewStore.setState((s) => {
    const pane = newSessionPane(s.layout)
    if (!pane || pane.view.kind !== 'new') return s
    const prevHost = pane.view.noProject
      ? (pane.view.hostId ?? null)
      : pane.view.projectPath !== null
        ? hostOfPath(pane.view.projectPath)
        : (pane.view.hostId ?? null)
    // Switching hosts resets the chosen agent so the new host's own default agent resolves cleanly.
    const view: Extract<PaneView, { kind: 'new' }> = {
      ...pane.view,
      ...change,
      ...(change.hostId !== prevHost ? { agentId: null } : {}),
    }
    if (change.hostId !== prevHost) delete view.agentChosen
    if (!change.projectOwner) delete view.projectOwner
    delete view.botId
    delete view.scratchFolder
    const focused = pane.id === s.layout.focus
    return {
      ...withLayout(s, setPaneViewInLayout(s.layout, pane.id, view)),
      // The image of the focused pane keeps the selected project, as the main view had it.
      ...(focused && sessionsShown(s.main) && s.main.kind === 'new'
        ? { projectPath: change.projectPath ?? s.projectPath }
        : {}),
    }
  })
}

/** Chooses where New session starts: a project, a folder of `projectOwner`, or null for No project. */
export function chooseNewSessionProject(
  projectPath: string | null,
  hostId?: string | null,
  projectOwner?: string,
): void {
  const pane = newSessionPane(useViewStore.getState().layout)
  chooseNewSession({
    hostId: projectPath === null ? (hostId ?? null) : hostOfPath(projectPath),
    noProject: projectPath === null,
    projectPath: projectPath ?? (pane?.view.kind === 'new' ? pane.view.projectPath : null),
    ...(projectPath !== null && projectOwner ? { projectOwner } : {}),
  })
}

/** Chooses the host New session starts on, with the project it starts in there, if it has one. */
export function chooseNewSessionHost(hostId: string | null, projectPath: string | null): void {
  chooseNewSession({ hostId, noProject: false, projectPath })
}

/**
 * Reconciles an open New session pane when switching into a workspace or removing its current
 * host from the active workspace, moving it to the workspace's default member host.
 */
export function reconcileNewSessionHostForWorkspace(
  allowedHostIds: readonly (string | null)[],
  defaultHostId: string | null,
  firstProjectOnDefault: string | null,
): void {
  const pane = newSessionPane(useViewStore.getState().layout)
  if (!pane || pane.view.kind !== 'new' || pane.view.parentId || pane.view.botId) return
  const currentHost = pane.view.noProject
    ? (pane.view.hostId ?? null)
    : pane.view.projectPath !== null
      ? hostOfPath(pane.view.projectPath)
      : (pane.view.hostId ?? null)
  if (allowedHostIds.includes(currentHost)) return
  if (pane.view.noProject) {
    chooseNewSession({
      hostId: defaultHostId,
      noProject: true,
      projectPath: firstProjectOnDefault,
    })
  } else {
    chooseNewSessionHost(defaultHostId, firstProjectOnDefault)
  }
}

/** Chooses a Bot target in New session, keeping the underlying project/host for switching back. */
export function chooseNewSessionBot(botId: string): void {
  useViewStore.setState((s) => {
    const pane = newSessionPane(s.layout)
    if (!pane || pane.view.kind !== 'new' || pane.view.parentId) return s
    if (pane.view.botId === botId) return s
    const view: Extract<PaneView, { kind: 'new' }> = { ...pane.view, botId }
    return withLayout(s, setPaneViewInLayout(s.layout, pane.id, view))
  })
}

/** Clears the selected Bot target on the New session pane/draft after a Bot chat is started. */
export function clearNewSessionBot(paneId?: string | null): void {
  useViewStore.setState((s) => {
    const pane = paneId ? findPane(s.layout, paneId) : newSessionPane(s.layout)
    const updates: Partial<ViewStore> = {}
    if (pane && pane.view.kind === 'new' && pane.view.botId) {
      const view: Extract<PaneView, { kind: 'new' }> = { ...pane.view }
      delete view.botId
      Object.assign(updates, withLayout(s, setPaneViewInLayout(s.layout, pane.id, view)))
    } else if (s.newSessionDraft?.botId) {
      const nextDraft = { ...s.newSessionDraft }
      delete nextDraft.botId
      updates.newSessionDraft = nextDraft
    }
    return Object.keys(updates).length > 0 ? updates : s
  })
}

let archivedFilterSeq = 0

function nextArchivedFilter(
  projectFilter: string | null,
  hostId?: string | null,
): ArchivedFilterNavigation {
  const seq = ++archivedFilterSeq
  return hostId === undefined
    ? { seq, projectFilter }
    : { seq, hostId, projectFilter: normalizeArchivedProjectFilter(hostId, projectFilter) }
}

/** Clears any pending one-shot Settings › Archived project filter navigation intent. */
export function clearArchivedFilter(): void {
  if (useViewStore.getState().archivedFilter !== null) {
    useViewStore.setState({ archivedFilter: null })
  }
}

export interface OpenSettingsItemOptions {
  /**
   * Optional host-scoped project filter when opening Settings › Archived (`storage/archived`).
   * Omit for direct entry points so Archived opens unfiltered (`projectFilter = null`).
   */
  archivedFilter?: {
    hostId: string | null
    projectFilter: string | null
  }
}

/**
 * Without a section, shows the one shown last; with one, switches to it even when already open. A
 * part gathered into another section opens there, at its own page when it has one.
 */
export function openSettings(section: SettingsPart | null = null): void {
  // A phone shows one screen at a time, so Settings opens at its list of sections there.
  const list = isPhoneWindow()
  const place = section ? settingsPlace(section, null) : null
  const defaultRow = section ? defaultRowOfPart(section) : null
  const current = useViewStore.getState().settings
  const next = place
    ? { open: true, ...place, ...(defaultRow ? { row: defaultRow } : {}) }
    : list
      ? { open: true, section: null, item: null }
      : { ...current, open: true }
  const apply = (): void => {
    useViewStore.setState((s) => {
      const settings = place
        ? { open: true, ...place, ...(defaultRow ? { row: defaultRow } : {}) }
        : list
          ? { open: true, section: null, item: null }
          : { ...s.settings, open: true }
      const archivedFilter = place
        ? isArchivedSettingsPlace(place)
          ? nextArchivedFilter(null)
          : null
        : list
          ? null
          : !s.settings.open
            ? isArchivedSettingsPlace(settings)
              ? nextArchivedFilter(null)
              : null
            : s.archivedFilter
      return { settings, archivedFilter }
    })
  }
  if (current.open && (current.section !== next.section || current.item !== next.item)) {
    guardSettingsNavigation(apply)
  } else {
    apply()
  }
}

/** Opens a section at one of its items' own pages, or at the list with null. */
export function openSettingsItem(
  section: SettingsPart,
  item: string | null,
  options?: OpenSettingsItemOptions,
): void {
  const place = settingsPlace(section, item)
  const current = useViewStore.getState().settings
  const apply = (): void => {
    const archivedFilter = isArchivedSettingsPlace(place)
      ? options?.archivedFilter
        ? nextArchivedFilter(options.archivedFilter.projectFilter, options.archivedFilter.hostId)
        : nextArchivedFilter(null)
      : null
    useViewStore.setState({ settings: { open: true, ...place }, archivedFilter })
  }
  if (current.open && (current.section !== place.section || current.item !== place.item)) {
    guardSettingsNavigation(apply)
  } else {
    apply()
  }
}

/** Opens a section, or one of its items' pages, at a row, which flashes as a search result does. */
export function openSettingsRow(section: SettingsPart, item: string | null, row: string): void {
  const place = settingsPlace(section, item)
  const current = useViewStore.getState().settings
  const apply = (): void => {
    const archivedFilter = isArchivedSettingsPlace(place) ? nextArchivedFilter(null) : null
    useViewStore.setState({ settings: { open: true, ...place, row }, archivedFilter })
  }
  if (current.open && (current.section !== place.section || current.item !== place.item)) {
    guardSettingsNavigation(apply)
  } else {
    apply()
  }
}

/** Opens Agents at one agent's page, or at the list with null. */
export function openAgentSettings(agent: AgentId | null): void {
  openSettingsItem('agents', agent)
}

/** Opens Harnesses at one harness's page, or at the list with null. */
export function openHarnessSettings(harness: HarnessId | null): void {
  openSettingsItem('harnesses', harness)
}

/** Opens Model providers at its list, or at one provider's page. */
export function openProviderSettings(providerId: string | null): void {
  openSettingsItem('providers', providerId)
}

/** What Esc does in Settings: from an item's page to its list, else out of Settings. */
export function settingsBack(): void {
  const { settings } = useViewStore.getState()
  if (!settings.open) return
  guardSettingsNavigation(() => {
    const current = useViewStore.getState().settings
    if (current.item) openSettingsItem(current.section ?? 'agents', null)
    else if (current.section && isPhoneWindow()) openSettings()
    else closeSettings()
  })
}

export function closeSettings(): void {
  if (!useViewStore.getState().settings.open) return
  guardSettingsNavigation(() => {
    useViewStore.setState((s) => ({
      settings: { ...s.settings, open: false },
      archivedFilter: null,
    }))
  })
}

/** Shows a group's every row, or its first few again. */
export function showAllRows(key: string, shown: boolean): void {
  useViewStore.setState((s) => {
    const allRowsShown = { ...s.allRowsShown }
    if (shown) allRowsShown[key] = true
    else delete allRowsShown[key]
    return { allRowsShown }
  })
}

export function setShowFinishedSubagents(shown: boolean): void {
  useViewStore.setState({ showFinishedSubagents: shown })
}

/** Remembers whether the Finished section in a session family's popover is expanded. */
export function setFamilyFinishedExpanded(parentId: string, expanded: boolean): void {
  useViewStore.setState((s) => {
    const current = s.familyFinishedExpanded[parentId] === true
    if (current === expanded) return s
    const next = { ...s.familyFinishedExpanded }
    if (expanded) next[parentId] = true
    else delete next[parentId]
    return { familyFinishedExpanded: next }
  })
}

export function toggleSidebar(): void {
  // A narrow window's sidebar is a drawer, which leaves the wide window's collapsed state alone.
  if (window.matchMedia(NARROW_WINDOW).matches)
    useViewStore.setState((s) => ({ sidebarDrawer: !s.sidebarDrawer }))
  else useViewStore.setState((s) => ({ sidebarCollapsed: !s.sidebarCollapsed }))
}

/** Explicitly opens or collapses the sidebar panel (or narrow drawer) to a target state. */
export function setSidebarPanelOpen(open: boolean): void {
  if (window.matchMedia(NARROW_WINDOW).matches) {
    useViewStore.setState((s) => (s.sidebarDrawer === open ? s : { sidebarDrawer: open }))
    return
  }
  const collapsed = !open
  useViewStore.setState((s) =>
    s.sidebarCollapsed === collapsed ? s : { sidebarCollapsed: collapsed },
  )
}

/** Shows the shortcuts dialog, or closes it. */
export function showShortcuts(open: boolean): void {
  useViewStore.setState({ shortcutsOpen: open })
}

/** Closes the shortcuts dialog when open, and otherwise opens it unless another layer is open. */
export function toggleShortcuts(layerOpen: boolean): void {
  useViewStore.setState((s) =>
    s.shortcutsOpen ? { shortcutsOpen: false } : layerOpen ? s : { shortcutsOpen: true },
  )
}

/** Shows Search, or closes it. */
export function showSearch(open: boolean): void {
  useViewStore.setState({ searchOpen: open, ...(open ? {} : { searchInit: null }) })
}

/** Closes Settings when open and opens Search pre-set to a scope, optional query and archived filter. */
export function openSearch(init?: {
  scope?: string
  query?: string
  includeArchived?: boolean
}): void {
  const apply = (): void => {
    useViewStore.setState((s) => ({
      searchOpen: true,
      searchInit: init ?? null,
      settings: { ...s.settings, open: false },
    }))
  }
  if (useViewStore.getState().settings.open) guardSettingsNavigation(apply)
  else apply()
}

/** Closes Search when open, and otherwise opens it unless another layer is open. */
export function toggleSearch(layerOpen: boolean): void {
  useViewStore.setState((s) =>
    s.searchOpen ? { searchOpen: false } : layerOpen ? s : { searchOpen: true },
  )
}

/** Switches the sidebar body between the project list and the Activity view. */
export function setSidebarView(sidebarView: SidebarView): void {
  useViewStore.setState({ sidebarView })
}

/** Toggles the sidebar body between the Activity view and the project list. */
export function toggleSidebarActivity(): void {
  // Out of sight, the sidebar opens on Activity whatever it showed before.
  if (!sidebarInView(useViewStore.getState(), isNarrowWindow())) {
    setSidebarView('activity')
    setSidebarPanelOpen(true)
    return
  }
  useViewStore.setState((s) => ({
    sidebarView: s.sidebarView === 'activity' ? 'projects' : 'activity',
  }))
}

/** Whether the sidebar's list is on screen: shown for good, floating, or as a narrow window's drawer. */
export function sidebarInView(
  s: Pick<ViewStore, 'sidebarCollapsed' | 'sidebarDrawer' | 'sidebarPeek'>,
  narrow: boolean,
): boolean {
  return narrow ? s.sidebarDrawer : !s.sidebarCollapsed || s.sidebarPeek !== null
}

/** The panes with `panel` set to `pane`, or closed when null; the last changed comes last. */
function withPane(
  panes: Record<string, SidePane>,
  panel: string,
  pane: SidePane | null,
): Record<string, SidePane> {
  const next = { ...panes }
  delete next[panel]
  if (pane) next[panel] = pane
  return next
}

/** The panel's one-per-session tabs with `tab` among them. */
function withTab(
  tabs: Record<string, SingleTab[]>,
  panel: string,
  pane: SidePane,
): Record<string, SingleTab[]> {
  if (!isSingleTab(pane) || tabs[panel]?.includes(pane)) return tabs
  return { ...tabs, [panel]: [...(tabs[panel] ?? []), pane] }
}

/** Whether opening the right side panel should automatically hide the floating board rail. */
function isAutoHideFloatingBoardEnabled(): boolean {
  return (
    useSettingsStore.getState().settings.thread.autoHideFloatingBoard ??
    DEFAULT_SETTINGS.thread.autoHideFloatingBoard
  )
}

/** Computes floating board auto-hide/restore updates atomically for a `sidePane` change. */
function withFloatingBoardAutoHide(
  s: ViewStore,
  nextSidePane: Record<string, SidePane>,
  options?: {
    nextTerminalPlacement?: TerminalPlacement
    panels?: Iterable<string>
  },
): Partial<Pick<ViewStore, 'floatingBoardOpen' | 'floatingBoardAutoHidden'>> {
  const nextTerminalPlacement = options?.nextTerminalPlacement ?? s.terminalPlacement
  const phone = isPhoneViewport()
  const enabled = isAutoHideFloatingBoardEnabled()
  const nextState = {
    sidePane: nextSidePane,
    terminalPlacement: nextTerminalPlacement,
    boardPlacement: s.boardPlacement,
    botPagePanel: s.botPagePanel,
    sideTabs: s.sideTabs,
  }
  const panels =
    options?.panels ??
    new Set([
      ...Object.keys(s.sidePane),
      ...Object.keys(nextSidePane),
      ...Object.keys(s.floatingBoardAutoHidden),
    ])
  const result = reconcileFloatingBoardSidePanelMapTransition(
    { open: s.floatingBoardOpen, autoHidden: s.floatingBoardAutoHidden },
    panels,
    (panel) => ({
      wasSidePanelOpen: visibleSidePane(s, panel, { phone }) !== undefined,
      isSidePanelOpen: visibleSidePane(nextState, panel, { phone }) !== undefined,
      enabled,
      floating: isBoardFloatingNow(nextState, panel, phone),
    }),
  )
  if (!result.changed) return {}
  return {
    ...(result.open !== s.floatingBoardOpen ? { floatingBoardOpen: result.open } : {}),
    ...(result.autoHidden !== s.floatingBoardAutoHidden
      ? { floatingBoardAutoHidden: result.autoHidden }
      : {}),
  }
}

/** Clears temporary floating board auto-hide state for one panel or all panels. */
export function clearFloatingBoardAutoHidden(panel?: string): void {
  useViewStore.setState((s) => {
    const floatingBoardAutoHidden =
      panel === undefined
        ? clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden)
        : clearPanelFloatingBoardAutoHidden(s.floatingBoardAutoHidden, panel)
    return floatingBoardAutoHidden === s.floatingBoardAutoHidden ? s : { floatingBoardAutoHidden }
  })
}

/** Shows `pane` in `panel`'s side panel without changing focus, tab lists, or retained split state. */
export function showPanelSidePane(panel: string, pane: SidePane): void {
  useViewStore.setState((s) => {
    if (s.sidePane[panel] === pane) return s
    const sidePane = { ...s.sidePane, [panel]: pane }
    return {
      sidePane,
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
  })
}

/** Clears the active side pane without running floating-board auto-hide reconciliation. */
function closedPanelWithoutBoardAutoHide(
  s: ViewStore,
  panel: string,
): Pick<ViewStore, 'sidePane' | 'sideLast' | 'sidePaneMaximized'> &
  Partial<Pick<ViewStore, 'retainedSidePanel'>> {
  const shown = s.sidePane[panel]
  return {
    sidePane: withPane(s.sidePane, panel, null),
    sideLast: shown ? withPane(s.sideLast, panel, shown) : s.sideLast,
    sidePaneMaximized: false,
    ...clearedRetained(s, panel, false),
  }
}

/** The state with the panel closed, remembering what it showed for its button. */
function closedPanel(
  s: ViewStore,
  panel: string,
): Pick<ViewStore, 'sidePane' | 'sideLast' | 'sidePaneMaximized'> &
  Partial<Pick<ViewStore, 'retainedSidePanel' | 'floatingBoardOpen' | 'floatingBoardAutoHidden'>> {
  const closed = closedPanelWithoutBoardAutoHide(s, panel)
  return {
    ...closed,
    ...withFloatingBoardAutoHide(s, closed.sidePane, { panels: [panel] }),
  }
}

/**
 * State update when a panel's last open tab closes: collapses the panel when
 * `appearance.closeSidePanelWithLastTab` is on, otherwise falls back to `'surfaces'`.
 */
function emptySidePanelState(
  s: ViewStore,
  panel: string,
): Pick<ViewStore, 'sidePane' | 'sideLast' | 'sidePaneMaximized'> &
  Partial<Pick<ViewStore, 'retainedSidePanel' | 'floatingBoardOpen' | 'floatingBoardAutoHidden'>> {
  if (useSettingsStore.getState().settings.appearance.closeSidePanelWithLastTab) {
    const sidePane = withPane(s.sidePane, panel, null)
    return {
      sidePane,
      sideLast: withPane(s.sideLast, panel, null),
      sidePaneMaximized: shownPanel(s) === panel ? false : s.sidePaneMaximized,
      ...clearedRetained(s, panel, false),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
  }
  return {
    sidePane: withPane(s.sidePane, panel, 'surfaces'),
    sideLast: s.sideLast,
    sidePaneMaximized: s.sidePaneMaximized,
  }
}

/**
 * Handles a side panel whose last tab closed: collapses the panel when
 * `appearance.closeSidePanelWithLastTab` is enabled, or shows `'surfaces'` otherwise.
 * Leaves a panel that is already closed untouched.
 */
export function leaveEmptySidePanel(panel: string): void {
  useViewStore.setState((s) => (s.sidePane[panel] ? emptySidePanelState(s, panel) : s))
}

/** Records a manual user board open/close transition (and draft override when applicable). */
function boardManualChange(
  s: Pick<ViewStore, 'boardDraftChoice'>,
  panel: string,
  open: boolean,
): Pick<ViewStore, 'boardLastOpen'> & Partial<Pick<ViewStore, 'boardDraftChoice'>> {
  return {
    boardLastOpen: open,
    ...(isNewSessionPanel(panel)
      ? { boardDraftChoice: { ...s.boardDraftChoice, [panel]: open } }
      : {}),
  }
}

/**
 * Shows a kind in a session's side panel, a one-per-session kind joining the row as its tab, or
 * closes the panel when it already shows that kind. The row and its tabs stay when it closes.
 */
export function toggleSidePane(panel: string, pane: SidePane, open?: boolean): void {
  useViewStore.setState((s) => {
    const shown = s.sidePane[panel] === pane
    const next = open ?? !shown
    const dockedBoard =
      pane === 'board' && !isBoardFloatingNow(s, panel) && !isBotBoardPanel(s, panel)
    if (next === shown) {
      if (dockedBoard && isNewSessionPanel(panel) && s.boardDraftChoice[panel] !== next) {
        return { boardDraftChoice: { ...s.boardDraftChoice, [panel]: next } }
      }
      return s
    }
    const boardPatch = dockedBoard ? boardManualChange(s, panel, next) : {}
    if (shown) return { ...closedPanel(s, panel), ...boardPatch }
    const sidePane = withPane(s.sidePane, panel, pane)
    return {
      sidePane,
      sideTabs: withTab(s.sideTabs, panel, pane),
      // Changing tabs keeps a maximized panel as it is; opening it starts beside the thread.
      sidePaneMaximized: s.sidePane[panel] ? s.sidePaneMaximized : false,
      ...clearedRetained(s, panel, true),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
      ...boardPatch,
    }
  })
}

/** Folds a session's side panel away; its button opens it again on what it showed. */
export function closeSidePanel(panel: string): void {
  useViewStore.setState((s) => {
    if (!s.sidePane[panel]) return s
    const closingBoard =
      s.sidePane[panel] === 'board' && !isBoardFloatingNow(s, panel) && !isBotBoardPanel(s, panel)
    return {
      ...closedPanel(s, panel),
      ...(closingBoard ? boardManualChange(s, panel, false) : {}),
    }
  })
}

/** Adds a one-per-session tab to a panel's row without showing it. */
export function addSideTab(panel: string, tab: SingleTab): void {
  useViewStore.setState((s) => {
    const sideTabs = withTab(s.sideTabs, panel, tab)
    return sideTabs === s.sideTabs ? s : { sideTabs }
  })
}

/**
 * Opens or focuses a one-per-session tab. When opened from inside the panel for the first time,
 * places it directly after the currently selected tab so related views stay grouped.
 */
export function openSingleTab(
  panel: string,
  tab: SingleTab,
  { fromPanel = false }: { fromPanel?: boolean } = {},
): void {
  useViewStore.setState((s) => {
    const alreadyOpen = !!s.sideTabs[panel]?.includes(tab)
    const key = `${tab}:`
    const order = s.sideOrder[panel] ?? []
    const after = !alreadyOpen && fromPanel ? order.indexOf(selectedKeys.get(panel) ?? '') : -1
    const dockedBoard =
      tab === 'board' && !isBoardFloatingNow(s, panel) && !isBotBoardPanel(s, panel)
    const sidePane = withPane(s.sidePane, panel, tab)
    return {
      sidePane,
      sideTabs: withTab(s.sideTabs, panel, tab),
      sidePaneMaximized: s.sidePane[panel] ? s.sidePaneMaximized : false,
      ...clearedRetained(s, panel, true),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
      ...(dockedBoard ? boardManualChange(s, panel, true) : {}),
      ...(after >= 0 &&
        !order.includes(key) && {
          sideOrder: { ...s.sideOrder, [panel]: order.toSpliced(after + 1, 0, key) },
        }),
    }
  })
}

/** Takes a one-per-session tab off a panel's row; what it showed stays as it is. */
export function removeSideTab(panel: string, tab: SingleTab): void {
  useViewStore.setState((s) => {
    const tabs = s.sideTabs[panel]
    if (!tabs?.includes(tab)) return s
    const sideTabs = { ...s.sideTabs }
    const kept = tabs.filter((other) => other !== tab)
    if (kept.length > 0) sideTabs[panel] = kept
    else delete sideTabs[panel]
    const closingBoard =
      tab === 'board' && !isBoardFloatingNow(s, panel) && !isBotBoardPanel(s, panel)
    return {
      sideTabs,
      ...(closingBoard ? boardManualChange(s, panel, false) : {}),
    }
  })
}

/** Selects a session's board tab or toggles its floating board rail when floating is active. */
export function toggleBoard(
  sessionId: string,
  open?: boolean,
  options?: { allowFloating?: boolean },
): void {
  const phone = isPhoneViewport()
  if (
    options?.allowFloating !== false &&
    isBoardFloatingNow(useViewStore.getState(), sessionId, phone)
  ) {
    const autoHideEnabled = isAutoHideFloatingBoardEnabled()
    useViewStore.setState((s) => {
      const sidePanelOpen = visibleSidePane(s, sessionId, { phone }) !== undefined
      const result = applyManualFloatingBoardChange(
        { open: s.floatingBoardOpen, autoHidden: s.floatingBoardAutoHidden },
        sessionId,
        open,
        { enabled: autoHideEnabled, sidePanelOpen },
      )
      if (!result.changed && !result.shouldCollapseSidePanel) {
        if (isNewSessionPanel(sessionId) && s.boardDraftChoice[sessionId] !== result.nextOpen) {
          return { boardDraftChoice: { ...s.boardDraftChoice, [sessionId]: result.nextOpen } }
        }
        return s
      }
      return {
        ...(result.shouldCollapseSidePanel ? closedPanelWithoutBoardAutoHide(s, sessionId) : {}),
        ...(result.open !== s.floatingBoardOpen ? { floatingBoardOpen: result.open } : {}),
        ...(result.autoHidden !== s.floatingBoardAutoHidden
          ? { floatingBoardAutoHidden: result.autoHidden }
          : {}),
        ...boardManualChange(s, sessionId, result.nextOpen),
      }
    })
    return
  }
  toggleSidePane(sessionId, 'board', open)
}

/** Selects a session's side chat tab, or closes the panel when it shows the side chat. */
export function toggleSideChat(sessionId: string, open?: boolean): void {
  toggleSidePane(sessionId, 'sideChat', open)
}

/** 切换或打开当前会话的右侧 Swarm 协作面板标签。 */
export function toggleSwarmPane(panel: string, open?: boolean): void {
  toggleSidePane(panel, 'swarm', open)
}

/** Shows the pane in the side panel in view, when the pane in focus works in `projectPath`. */
export function showSidePane(projectPath: string, pane: SidePane): void {
  const s = useViewStore.getState()
  const view = focusedPane(s.layout).view
  const panel = panelOf(view, s.projectPath)
  if (panel && paneProjectPath(view, s.projectPath) === projectPath) {
    toggleSidePane(panel, pane, true)
  }
}

/** A canvas page the artifact pane brings into view once it has laid it out. */
export interface ArtifactPageRequest {
  artifactId: string
  /** A canvas page's id; empty for a deck's slide. */
  pageId: string
  /** A deck's slide, from 1. */
  slide?: number
  /** Tells a repeated request for the same page from one already handled. */
  seq: number
}

let pageRequests = 0

// Per panel, the key of the tab its row shows as selected, which a tab opened from a list in the
// panel goes after. The row says, since a terminal, page or device is chosen in its own store.
const selectedKeys = new Map<string, string>()

/** The row's word on which of its tabs is selected. */
export function noteSelectedTab(panel: string, key: string | null): void {
  if (key) selectedKeys.set(panel, key)
  else selectedKeys.delete(panel)
}

export interface OpenDocOptions {
  /** In the preview tab, which the next such open replaces; an open tab stays as it is. */
  preview?: boolean
  /** Opened from a list in the panel, so it goes right after the selected tab instead of last. */
  fromPanel?: boolean
}

function withDocs(
  all: Record<string, DocTab[]>,
  panel: string,
  docs: DocTab[],
): Record<string, DocTab[]> {
  const next = { ...all }
  delete next[panel]
  if (docs.length > 0) next[panel] = docs
  return next
}

/**
 * Shows a file, a diff or an artifact in a tab of the panel's row: its own when it has one, the
 * preview tab's place for a preview, else a new tab. Returns the preview tab it replaced.
 */
export function openDoc(
  panel: string,
  target: DocTarget,
  { preview = false, fromPanel = false }: OpenDocOptions = {},
): DocTab | null {
  const key = docKey(target)
  let replaced: DocTab | null = null
  useViewStore.setState((s) => {
    const docs = s.sideDocs[panel] ?? []
    const order = s.sideOrder[panel] ?? []
    const sidePane = withPane(s.sidePane, panel, target.kind)
    const shown = {
      sidePane,
      sideDoc: { ...s.sideDoc, [panel]: key },
      // Changing tabs keeps a maximized panel as it is; opening it starts beside the thread.
      sidePaneMaximized: s.sidePane[panel] ? s.sidePaneMaximized : false,
      ...clearedRetained(s, panel, true),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
    const open = docs.find((tab) => docKey(tab) === key)
    if (open) {
      if (!open.preview || preview) return shown
      const kept = docs.map((tab) => (tab === open ? { ...tab, preview: false } : tab))
      return { ...shown, sideDocs: withDocs(s.sideDocs, panel, kept) }
    }
    const added: DocTab = { ...target, preview }
    const at = preview
      ? docs.findIndex(
          (tab) =>
            (target.kind === 'file' ? tab.kind === 'file' : tab.kind !== 'file') && tab.preview,
        )
      : -1
    if (at >= 0) {
      replaced = docs[at]!
      const from = docKey(replaced)
      return {
        ...shown,
        sideDocs: withDocs(s.sideDocs, panel, docs.with(at, added)),
        sideOrder: {
          ...s.sideOrder,
          [panel]: order.map((other) => (other === from ? key : other)),
        },
      }
    }
    const after = fromPanel ? order.indexOf(selectedKeys.get(panel) ?? '') : -1
    return {
      ...shown,
      sideDocs: withDocs(s.sideDocs, panel, [...docs, added]),
      // A key the row does not have yet goes last by itself.
      ...(after >= 0 && {
        sideOrder: { ...s.sideOrder, [panel]: order.toSpliced(after + 1, 0, key) },
      }),
    }
  })
  return replaced
}

/** Shows one of the panel's file, diff or artifact tabs. */
export function selectDoc(panel: string, key: string): void {
  useViewStore.setState((s) => {
    const tab = s.sideDocs[panel]?.find((other) => docKey(other) === key)
    if (!tab || (s.sidePane[panel] === tab.kind && s.sideDoc[panel] === key)) return s
    const sidePane = withPane(s.sidePane, panel, tab.kind)
    return {
      sidePane,
      sideDoc: { ...s.sideDoc, [panel]: key },
      sidePaneMaximized: s.sidePane[panel] ? s.sidePaneMaximized : false,
      ...clearedRetained(s, panel, true),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
  })
}

/** Changes the panel's file, diff and artifact tabs, such as a file's path once it moved. */
export function changeDocs(panel: string, change: (tab: DocTab) => DocTab): void {
  useViewStore.setState((s) => {
    const docs = s.sideDocs[panel]
    if (!docs) return s
    const next = docs.map(change)
    if (next.every((tab, index) => tab === docs[index])) return s
    const renamed = new Map(docs.map((tab, index) => [docKey(tab), docKey(next[index]!)]))
    const shown = s.sideDoc[panel]
    const activeFile = s.sideFile[panel]
    return {
      sideDocs: withDocs(s.sideDocs, panel, next),
      ...(s.sideOrder[panel] && {
        sideOrder: {
          ...s.sideOrder,
          [panel]: s.sideOrder[panel].map((key) => renamed.get(key) ?? key),
        },
      }),
      ...(shown && { sideDoc: { ...s.sideDoc, [panel]: renamed.get(shown) ?? shown } }),
      ...(activeFile && {
        sideFile: { ...s.sideFile, [panel]: renamed.get(activeFile) ?? activeFile },
      }),
    }
  })
}

/** Makes the preview tab a regular one, which the next single click leaves alone. */
export function keepDoc(panel: string, key: string): void {
  changeDocs(panel, (tab) =>
    tab.preview && docKey(tab) === key ? { ...tab, preview: false } : tab,
  )
}

/**
 * Opens a file tab inside the panel's unified Files workspace without adding a file tab to the
 * top-level surface bar. Replaces the Files preview slot when `preview` is set.
 */
export function openFileTab(
  panel: string,
  target: Extract<DocTarget, { kind: 'file' }>,
  { preview = false }: Pick<OpenDocOptions, 'preview'> = {},
): FileDocTab | null {
  const key = docKey(target)
  let replaced: FileDocTab | null = null
  useViewStore.setState((s) => {
    const docs = s.sideDocs[panel] ?? []
    const sidePane = withPane(s.sidePane, panel, 'files')
    const shown = {
      sidePane,
      sideTabs: withTab(s.sideTabs, panel, 'files'),
      sideFile: { ...s.sideFile, [panel]: key },
      sidePaneMaximized: s.sidePane[panel] ? s.sidePaneMaximized : false,
      ...clearedRetained(s, panel, true),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
    const open = docs.find((tab): tab is FileDocTab => tab.kind === 'file' && docKey(tab) === key)
    if (open) {
      if (!open.preview || preview) return shown
      const kept = docs.map((tab) => (tab === open ? { ...tab, preview: false } : tab))
      return { ...shown, sideDocs: withDocs(s.sideDocs, panel, kept) }
    }
    const added: FileDocTab = { ...target, preview }
    const at = preview ? docs.findIndex((tab) => tab.kind === 'file' && tab.preview) : -1
    if (at >= 0) {
      replaced = docs[at] as FileDocTab
      return {
        ...shown,
        sideDocs: withDocs(s.sideDocs, panel, docs.with(at, added)),
      }
    }
    return {
      ...shown,
      sideDocs: withDocs(s.sideDocs, panel, [...docs, added]),
    }
  })
  return replaced
}

/** Activates an open file tab inside the panel's Files workspace. */
export function selectFileTab(panel: string, key: string): void {
  useViewStore.setState((s) => {
    const exists = s.sideDocs[panel]?.some((tab) => tab.kind === 'file' && docKey(tab) === key)
    if (!exists) return s
    const sidePane = withPane(s.sidePane, panel, 'files')
    return {
      sidePane,
      sideTabs: withTab(s.sideTabs, panel, 'files'),
      sideFile: { ...s.sideFile, [panel]: key },
      sidePaneMaximized: s.sidePane[panel] ? s.sidePaneMaximized : false,
      ...clearedRetained(s, panel, true),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
  })
}

/** Moves an open file tab to index `to` among the panel's file tabs. */
export function moveFileTab(panel: string, key: string, to: number): void {
  useViewStore.setState((s) => {
    const docs = s.sideDocs[panel]
    if (!docs) return s
    const files = docs.filter((tab): tab is FileDocTab => tab.kind === 'file')
    const others = docs.filter((tab) => tab.kind !== 'file')
    const from = files.findIndex((tab) => docKey(tab) === key)
    if (from < 0) return s
    const next = [...files]
    const [moved] = next.splice(from, 1)
    next.splice(Math.min(Math.max(to, 0), next.length), 0, moved!)
    return { sideDocs: withDocs(s.sideDocs, panel, [...others, ...next]) }
  })
}

/**
 * Closes a file tab inside the panel's Files workspace, selecting the nearest remaining file tab
 * and keeping the Files workspace open even when no files remain.
 */
export function closeFileTabInView(panel: string, key: string): FileDocTab | null {
  let closed: FileDocTab | null = null
  useViewStore.setState((s) => {
    const docs = s.sideDocs[panel]
    const files = docs?.filter((tab): tab is FileDocTab => tab.kind === 'file') ?? []
    const index = files.findIndex((tab) => docKey(tab) === key)
    if (!docs || index < 0) return s
    closed = files[index]!
    const leftDocs = docs.filter((tab) => tab !== closed)
    const leftFiles = files.filter((tab) => tab !== closed)
    const sideDocs = withDocs(s.sideDocs, panel, leftDocs)
    if (s.sideFile[panel] !== key && s.sideFile[panel] !== undefined) return { sideDocs }
    const nextFile = leftFiles[index] ?? leftFiles[index - 1]
    const sideFile = { ...s.sideFile }
    if (nextFile) sideFile[panel] = docKey(nextFile)
    else delete sideFile[panel]
    return { sideDocs, sideFile }
  })
  return closed
}

/**
 * Takes a file, diff or artifact tab off the panel's row. A panel that still shows it shows the
 * tab after it in the row, else the one before, else the side panel's list.
 */
export function closeDoc(panel: string, key: string): void {
  let closedArtifactId: string | null = null
  useViewStore.setState((s) => {
    const docs = s.sideDocs[panel]
    const tab = docs?.find((other) => docKey(other) === key)
    if (!docs || !tab) return s
    if (tab.kind === 'artifact') closedArtifactId = tab.id
    const left = docs.filter((other) => other !== tab)
    const sideDocs = withDocs(s.sideDocs, panel, left)
    if (s.sideDoc[panel] !== key) return { sideDocs }
    const sideDoc = { ...s.sideDoc }
    delete sideDoc[panel]
    if (s.sidePane[panel] !== tab.kind) {
      const sideLast = { ...s.sideLast }
      if (sideLast[panel] === tab.kind) delete sideLast[panel]
      return { sideDocs, sideDoc, sideLast }
    }
    // The order may still name tabs closed a moment ago; those are no neighbour.
    const open = new Set(docs.map(docKey))
    const order = (s.sideOrder[panel] ?? []).filter(
      (other) =>
        other === key ||
        !isDocKind(other.slice(0, other.indexOf(':')) as SidePane) ||
        open.has(other),
    )
    const index = order.indexOf(key)
    const fallback =
      (left[0] ? docKey(left[0]) : undefined) ??
      (s.sideTabs[panel]?.[0] ? `${s.sideTabs[panel][0]}:` : undefined)
    const next = (index < 0 ? undefined : (order[index + 1] ?? order[index - 1])) ?? fallback
    if (!next) return { sideDocs, sideDoc, ...emptySidePanelState(s, panel) }
    const pane = next.slice(0, next.indexOf(':')) as SidePane
    if (isDocKind(pane)) sideDoc[panel] = next
    return { sideDocs, sideDoc, sidePane: withPane(s.sidePane, panel, pane) }
  })
  if (closedArtifactId) clearArtifactScrollForPanelArtifact(panel, closedArtifactId)
}

/** A plugin pane's id in the tab row: one tab per plugin and view. */
export function pluginPaneId(pluginId: string, viewId: string): string {
  return `${pluginId}/${viewId}`
}

/**
 * Shows a pane of a plugin in a tab of the panel's row: its own when it has one, else a new tab.
 * Opened with other `params` than the tab holds, the tab starts over with them.
 */
export function openPluginPane(
  panel: string,
  pane: { pluginId: string; viewId: string; params?: PluginViewParams },
  options?: Pick<OpenDocOptions, 'fromPanel'>,
): void {
  const id = pluginPaneId(pane.pluginId, pane.viewId)
  const params = pane.params && Object.keys(pane.params).length > 0 ? pane.params : undefined
  openDoc(
    panel,
    {
      kind: 'plugin',
      id,
      pluginId: pane.pluginId,
      viewId: pane.viewId,
      ...(params && { params }),
    },
    { ...options, preview: false },
  )
  changeDocs(panel, (tab) => {
    if (tab.kind !== 'plugin' || tab.id !== id) return tab
    if (JSON.stringify(tab.params ?? null) === JSON.stringify(params ?? null)) return tab
    return {
      kind: 'plugin',
      id,
      pluginId: tab.pluginId,
      viewId: tab.viewId,
      preview: false,
      ...(params && { params }),
    }
  })
}

/** Shows the artifact in a tab of a session's side panel. */
export function openArtifactTab(panel: string, id: string, options?: OpenDocOptions): void {
  openDoc(panel, { kind: 'artifact', id }, options)
}

/** Shows a canvas artifact beside a session's thread with one of its pages in view. */
export function showArtifactPage(
  panel: string,
  id: string,
  pageId: string,
  options: OpenDocOptions = { preview: true },
): void {
  openArtifactTab(panel, id, options)
  useViewStore.setState((s) => ({
    sideArtifactPage: {
      ...s.sideArtifactPage,
      [panel]: { artifactId: id, pageId, seq: ++pageRequests },
    },
  }))
}

/** The pane showed the page it was asked for. */
export function artifactPageShown(panel: string, seq: number): void {
  useViewStore.setState((s) => {
    if (s.sideArtifactPage[panel]?.seq !== seq) return s
    const sideArtifactPage = { ...s.sideArtifactPage }
    delete sideArtifactPage[panel]
    return { sideArtifactPage }
  })
}

/** The session, with the artifact beside its thread. */
export function openSessionWithArtifact(sessionId: string, projectPath: string, id: string): void {
  guardViewChange(() => {
    openSession(sessionId, projectPath)
    openArtifactTab(sessionId, id)
  })
}

function isPhoneViewport(): boolean {
  return isPhoneWindow()
}

function isNarrowViewport(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(NARROW_WINDOW).matches
    : false
}

/** Whether the bottom terminal dock is open for `panel`. */
export function isBottomTerminalOpen(
  state: Pick<ViewStore, 'terminalPlacement' | 'bottomTerminalOpen'>,
  panel: string | null,
): boolean {
  return state.terminalPlacement === 'bottom' && !!panel && state.bottomTerminalOpen[panel] === true
}

/** Sets whether `panel` has its bottom terminal dock open; the most recently changed comes last. */
function withBottomOpen(
  openMap: Record<string, true>,
  panel: string,
  open: boolean,
): Record<string, true> {
  const next = { ...openMap }
  delete next[panel]
  if (open) next[panel] = true
  return next
}

/** Collapses the bottom terminal dock for `panel` without closing any running PTYs. */
export function closeBottomTerminal(panel: string): void {
  useViewStore.setState((s) =>
    s.bottomTerminalOpen[panel]
      ? { bottomTerminalOpen: withBottomOpen(s.bottomTerminalOpen, panel, false) }
      : s,
  )
}

/** Moves any active `kind` tab out of `sidePane`/`sideLast` onto a fallback tab and reports those panels. */
function undockSidePaneKind(
  s: ViewStore,
  kind: 'terminal' | 'board',
  options?: {
    fallbackPane?: (panel: string) => SidePanelFallback
    shouldUndock?: (panel: string) => boolean
  },
): {
  sidePane: Record<string, SidePane>
  sideLast: Record<string, SidePane>
  sideDoc: Record<string, string>
  sidePaneMaximized: boolean
  undockedPanels: string[]
} {
  const focused = shownPanel(s)
  let sidePane = { ...s.sidePane }
  let sideLast = { ...s.sideLast }
  const sideDoc = { ...s.sideDoc }
  let sidePaneMaximized = s.sidePaneMaximized
  const undockedPanels: string[] = []

  for (const [panel, pane] of Object.entries(s.sidePane)) {
    if (pane !== kind || (options?.shouldUndock && !options.shouldUndock(panel))) continue
    undockedPanels.push(panel)
    const fallback = options?.fallbackPane
      ? options.fallbackPane(panel)
      : defaultFallbackExcluding(s, panel, kind)
    if (!fallback) {
      sidePane = withPane(sidePane, panel, null)
      if (sideLast[panel] === kind) sideLast = withPane(sideLast, panel, null)
    } else if (typeof fallback === 'object') {
      const fallbackKind = fallback.docKey.slice(0, fallback.docKey.indexOf(':')) as SidePane
      sidePane = withPane(sidePane, panel, fallbackKind)
      sideDoc[panel] = fallback.docKey
    } else {
      sidePane = withPane(sidePane, panel, fallback)
    }
    if (focused === panel) sidePaneMaximized = false
  }

  for (const [panel, last] of Object.entries(sideLast)) {
    if (last === kind && (!options?.shouldUndock || options.shouldUndock(panel))) {
      sideLast = withPane(sideLast, panel, null)
    }
  }

  return { sidePane, sideLast, sideDoc, sidePaneMaximized, undockedPanels }
}

/**
 * Rewrites `terminal:*` entries in a panel's `sideOrder` to match `terminalIds` while keeping all
 * non-terminal tabs in their existing relative positions.
 */
function mergeTerminalKeysIntoSideOrder(
  existing: readonly string[] | undefined,
  terminalIds: readonly string[],
): string[] {
  const terminalKeys = [...new Set(terminalIds)].map((id) => `terminal:${id}`)
  const base = existing ?? []
  if (base.length === 0) return terminalKeys
  if (!base.some((key) => key.startsWith('terminal:'))) {
    return [...base, ...terminalKeys]
  }
  const result: string[] = []
  let nextIndex = 0
  let lastTerminalResultIndex = -1
  for (const key of base) {
    if (!key.startsWith('terminal:')) {
      result.push(key)
      continue
    }
    if (nextIndex < terminalKeys.length) {
      result.push(terminalKeys[nextIndex]!)
      lastTerminalResultIndex = result.length - 1
      nextIndex += 1
    }
  }
  if (nextIndex < terminalKeys.length) {
    const remaining = terminalKeys.slice(nextIndex)
    if (lastTerminalResultIndex >= 0) {
      result.splice(lastTerminalResultIndex + 1, 0, ...remaining)
    } else {
      result.push(...remaining)
    }
  }
  return result
}

/** Finds the split pane currently owning `panel`, checking the retained side panel first. */
function paneOwningPanel(
  s: Pick<ViewStore, 'layout' | 'projectPath' | 'sidePane' | 'retainedSidePanel'>,
  panel: string,
): Pane | undefined {
  if (s.retainedSidePanel?.panel === panel) {
    const retained = findPane(s.layout, s.retainedSidePanel.paneId)
    if (retained) return retained
  }
  return allPanes(s.layout).find((pane) => panePanelKey(s, pane).panel === panel)
}

/**
 * Switches terminal placement between `'side'` and `'bottom'` and remembers the user's choice.
 * Moving to `'bottom'` opens the bottom dock while keeping any non-terminal tabs open in the side
 * panel (or closing the side panel gracefully when terminal was the only open tab); when initiated
 * from an unfocused retained split pane, focus moves to that pane so the bottom dock renders
 * immediately. Moving back to `'side'` re-docks open bottom terminals into the side panel, merges
 * synced terminal tab order into `sideOrder`, and clears the bottom dock.
 */
export function setTerminalPlacement(
  placement: TerminalPlacement,
  options?: {
    panel?: string | null
    fallbackPane?: (panel: string) => SidePanelFallback
    terminalOrderByPanel?: Record<string, readonly string[]>
  },
): void {
  useViewStore.setState((s) => {
    const activePanel = options?.panel ?? null
    const focusSplitPaneForPanel = (
      base: ViewStore,
      panel: string | null,
    ): Partial<ViewStore> | null => {
      if (!panel || !sessionsShown(base.main) || !isSplit(base.layout)) return null
      const targetPane = paneOwningPanel(base, panel)
      if (!targetPane || targetPane.id === base.layout.focus) return null
      return withLayout(base, focusPaneInLayout(base.layout, targetPane.id))
    }

    if (s.terminalPlacement === placement) {
      if (placement === 'bottom' && activePanel) {
        const bottomTerminalOpen = s.bottomTerminalOpen[activePanel]
          ? s.bottomTerminalOpen
          : withBottomOpen(s.bottomTerminalOpen, activePanel, true)
        const nextBase: ViewStore = { ...s, bottomTerminalOpen }
        const layoutPatch = focusSplitPaneForPanel(nextBase, activePanel)
        if (!layoutPatch && bottomTerminalOpen === s.bottomTerminalOpen) return s
        return {
          ...(bottomTerminalOpen !== s.bottomTerminalOpen ? { bottomTerminalOpen } : {}),
          ...layoutPatch,
          ...(layoutPatch && s.sidePaneMaximized ? { sidePaneMaximized: false } : {}),
        }
      }
      return s
    }

    const focused = shownPanel(s)
    const focusedPanePanel = panePanelKey(s, focusedPane(s.layout)).panel

    if (placement === 'bottom') {
      const undocked = undockSidePaneKind(s, 'terminal', options)
      let bottomTerminalOpen = { ...s.bottomTerminalOpen }
      let { sidePaneMaximized } = undocked
      for (const panel of undocked.undockedPanels) {
        bottomTerminalOpen = withBottomOpen(bottomTerminalOpen, panel, true)
      }
      if (activePanel) {
        bottomTerminalOpen = withBottomOpen(bottomTerminalOpen, activePanel, true)
        if (focused === activePanel || focusedPanePanel === activePanel) {
          sidePaneMaximized = false
        }
      }

      const nextBase: ViewStore = {
        ...s,
        terminalPlacement: 'bottom',
        sidePane: undocked.sidePane,
        sideLast: undocked.sideLast,
        sideDoc: undocked.sideDoc,
        bottomTerminalOpen,
        sidePaneMaximized,
      }
      const layoutPatch = focusSplitPaneForPanel(nextBase, activePanel)
      const retainedSidePanel =
        layoutPatch && layoutPatch.retainedSidePanel !== undefined
          ? layoutPatch.retainedSidePanel
          : reconcileRetainedSidePanel(nextBase)

      return {
        terminalPlacement: 'bottom',
        sidePane: undocked.sidePane,
        sideLast: undocked.sideLast,
        sideDoc: undocked.sideDoc,
        bottomTerminalOpen,
        ...layoutPatch,
        sidePaneMaximized: layoutPatch ? false : sidePaneMaximized,
        ...(retainedSidePanel !== s.retainedSidePanel ? { retainedSidePanel } : {}),
        ...withFloatingBoardAutoHide(s, undocked.sidePane, {
          nextTerminalPlacement: 'bottom',
          panels: undocked.undockedPanels,
        }),
      }
    }

    // Moving back to 'side': re-dock any open bottom terminals into the side panel.
    let sidePane = { ...s.sidePane }
    let sidePaneMaximized = s.sidePaneMaximized
    const panelsToDock = new Set(Object.keys(s.bottomTerminalOpen))
    if (activePanel && s.bottomTerminalOpen[activePanel]) panelsToDock.add(activePanel)

    for (const panel of panelsToDock) {
      const hadSidePane = !!sidePane[panel]
      sidePane = withPane(sidePane, panel, 'terminal')
      if ((focused === panel || focusedPanePanel === panel) && !hadSidePane) {
        sidePaneMaximized = false
      }
    }

    let sideOrder = s.sideOrder
    if (options?.terminalOrderByPanel) {
      let nextSideOrder: Record<string, string[]> | null = null
      for (const [panel, ids] of Object.entries(options.terminalOrderByPanel)) {
        const merged = mergeTerminalKeysIntoSideOrder(s.sideOrder[panel], ids)
        const before = s.sideOrder[panel] ?? []
        if (merged.length === before.length && merged.every((key, i) => key === before[i])) {
          continue
        }
        nextSideOrder ??= { ...s.sideOrder }
        if (merged.length > 0) nextSideOrder[panel] = merged
        else delete nextSideOrder[panel]
      }
      if (nextSideOrder) sideOrder = nextSideOrder
    }

    const nextBase: ViewStore = {
      ...s,
      terminalPlacement: 'side',
      sidePane,
      sideOrder,
      bottomTerminalOpen: {},
      sidePaneMaximized,
    }
    const retainedSidePanel = reconcileRetainedSidePanel(nextBase)

    return {
      terminalPlacement: 'side',
      sidePane,
      ...(sideOrder !== s.sideOrder ? { sideOrder } : {}),
      bottomTerminalOpen: {},
      sidePaneMaximized,
      ...(retainedSidePanel !== s.retainedSidePanel ? { retainedSidePanel } : {}),
      ...withFloatingBoardAutoHide(s, sidePane, {
        nextTerminalPlacement: 'side',
        panels: panelsToDock,
      }),
    }
  })
}

/** Minimum session stage width (px) required to place floating board cards beside the thread rather than overlaying it. */
export const MIN_FLOATING_BOARD_STAGE_PX = 720

/** Minimum viewport width (px) at which newly created sessions may auto-open the right-hand board. */
export const WIDE_BOARD_WINDOW_PX = 1100

/** Media query matching wide desktop viewports eligible for auto-opening the session board. */
export const WIDE_BOARD_WINDOW = `(min-width: ${WIDE_BOARD_WINDOW_PX}px)`

/**
 * Whether the current viewport is wide enough (`>= 1100 px`, non-phone) for newly created sessions
 * to auto-open the right-hand board without crowding the conversation.
 */
export function isWideBoardViewport(phone = isPhoneViewport()): boolean {
  if (phone || typeof window === 'undefined') return false
  if (
    typeof window.innerWidth === 'number' &&
    Number.isFinite(window.innerWidth) &&
    window.innerWidth > 0
  ) {
    return window.innerWidth >= WIDE_BOARD_WINDOW_PX
  }
  return typeof window.matchMedia === 'function'
    ? window.matchMedia(WIDE_BOARD_WINDOW).matches
    : false
}

/**
 * Resolves whether a newly created session should open the right-hand board by default under the
 * configured `newSessionBoardMode`, enforcing wide-viewport (`>= 1100 px`) and non-phone protection.
 */
export function shouldAutoOpenNewSessionBoard(
  state: Pick<ViewStore, 'newSessionBoardMode' | 'boardLastOpen'>,
  options?: { wide?: boolean; phone?: boolean },
): boolean {
  const phone = options?.phone ?? isPhoneViewport()
  const wide = options?.wide ?? isWideBoardViewport(phone)
  return shouldAutoOpenNewSessionBoardPolicy({
    newSessionBoardMode: state.newSessionBoardMode,
    boardLastOpen: state.boardLastOpen,
    wide,
    phone,
  })
}

/** Updates the setting controlling whether newly created sessions open the right-hand board. */
export function setNewSessionBoardMode(mode: NewSessionBoardMode): void {
  const normalized = readNewSessionBoardMode(mode)
  useViewStore.setState((s) =>
    s.newSessionBoardMode === normalized ? s : { newSessionBoardMode: normalized },
  )
}

function withNewSessionBoardDefault(
  s: Pick<
    ViewStore,
    | 'boardPlacement'
    | 'terminalPlacement'
    | 'newSessionBoardMode'
    | 'boardLastOpen'
    | 'floatingBoardOpen'
    | 'botPagePanel'
    | 'sideTabs'
  >,
  sessionId: string,
  base: {
    sidePane: Record<string, SidePane>
    sideTabs: Record<string, SingleTab[]>
    floatingBoardOpen: Record<string, true>
    floatingBoardAutoHidden: Record<string, true>
    sidePaneMaximized: boolean
    focusedPanel: string | null
  },
  explicitDraftChoice: boolean | undefined,
  options?: { wide?: boolean; phone?: boolean },
): Partial<ViewStore> {
  if (explicitDraftChoice !== undefined) return {}
  const phone = options?.phone ?? isPhoneViewport()
  if (!shouldAutoOpenNewSessionBoard(s, { wide: options?.wide, phone })) return {}
  if (isBoardFloatingNow(s, sessionId, phone)) {
    const sidePanelOpen =
      visibleSidePane(
        {
          sidePane: base.sidePane,
          terminalPlacement: s.terminalPlacement,
          boardPlacement: s.boardPlacement,
          botPagePanel: s.botPagePanel,
          sideTabs: base.sideTabs,
        },
        sessionId,
        { phone },
      ) !== undefined
    const result = applyNewSessionFloatingBoardDefault(
      { open: base.floatingBoardOpen, autoHidden: base.floatingBoardAutoHidden },
      sessionId,
      { sidePanelOpen, enabled: isAutoHideFloatingBoardEnabled() },
    )
    if (!result.changed) return {}
    return {
      ...(result.open !== base.floatingBoardOpen ? { floatingBoardOpen: result.open } : {}),
      ...(result.autoHidden !== base.floatingBoardAutoHidden
        ? { floatingBoardAutoHidden: result.autoHidden }
        : {}),
    }
  }
  // Docked ('side') mode: open board tab only when the panel is not already showing another side tab.
  if (base.sidePane[sessionId]) return {}
  return {
    sidePane: withPane(base.sidePane, sessionId, 'board'),
    sideTabs: withTab(base.sideTabs, sessionId, 'board'),
    ...(base.focusedPanel === sessionId ? { sidePaneMaximized: false } : {}),
  }
}

/** Applies the configured new-session board default to a freshly created session. */
export function applyNewSessionBoardDefault(
  sessionId: string,
  options?: { wide?: boolean; phone?: boolean },
): void {
  useViewStore.setState((s) => {
    const patch = withNewSessionBoardDefault(
      s,
      sessionId,
      {
        sidePane: s.sidePane,
        sideTabs: s.sideTabs,
        floatingBoardOpen: s.floatingBoardOpen,
        floatingBoardAutoHidden: s.floatingBoardAutoHidden,
        sidePaneMaximized: s.sidePaneMaximized,
        focusedPanel: shownPanel(s),
      },
      undefined,
      options,
    )
    return Object.keys(patch).length > 0 ? patch : s
  })
}

/** Whether `panel` belongs to a Bot page (no session side panel; terminals dock at the bottom). */
export function isBotBoardPanel(
  state: Partial<Pick<ViewStore, 'botPagePanel' | 'sideTabs'>>,
  panel: string | null | undefined,
): boolean {
  if (!panel) return false
  if (botOfPanel(panel) !== null) return true
  return state.botPagePanel?.panel === panel
}

/** Whether `panel` renders inside a session page that mounts SidePanelArea. */
export function hasSessionSidePanel(panel: string | null | undefined): boolean {
  const s = useViewStore.getState()
  if (s.main.kind === 'bot') return false
  return !isBotBoardPanel(s, panel)
}

/**
 * Whether `panel` currently uses floating board layout (`boardPlacement === 'floating'` and non-phone
 * viewport). Narrow desktop stages remain floating as a cropped overlay instead of falling back to `'side'`.
 */
export function isBoardFloatingNow(
  state: Pick<ViewStore, 'boardPlacement'> & Partial<Pick<ViewStore, 'botPagePanel' | 'sideTabs'>>,
  panel?: string | null,
  phone = isPhoneViewport(),
): boolean {
  return canPanelFloatBoard({
    boardPlacement: state.boardPlacement,
    phone,
    isBot: isBotBoardPanel(state, panel),
    isTask: panel ? isTaskPanel(panel) : false,
    isNoProjectDraft: panel ? isNewSessionNoProjectPanel(panel) : false,
  })
}

/** Sets whether `panel` has its floating board rail open; the most recently changed comes last. */
function withFloatingBoardOpen(
  openMap: Record<string, true>,
  panel: string,
  open: boolean,
): Record<string, true> {
  const next = { ...openMap }
  delete next[panel]
  if (open) next[panel] = true
  return next
}

/** Whether the floating board rail is currently open for `panel`. */
export function isFloatingBoardOpen(
  state: Pick<ViewStore, 'boardPlacement' | 'floatingBoardOpen'> &
    Partial<Pick<ViewStore, 'botPagePanel' | 'sideTabs'>>,
  panel: string | null | undefined,
  phone = isPhoneViewport(),
): boolean {
  return (
    isBoardFloatingNow(state, panel, phone) && !!panel && state.floatingBoardOpen[panel] === true
  )
}

/**
 * Whether `panel`'s floating board is currently overlaying the conversation history because the
 * stage is narrower than `MIN_FLOATING_BOARD_STAGE_PX`.
 */
export function isBoardOverlayNow(
  state: Pick<ViewStore, 'boardPlacement' | 'narrowBoardPanels'> &
    Partial<Pick<ViewStore, 'botPagePanel' | 'sideTabs'>>,
  panel: string | null | undefined,
  phone = isPhoneViewport(),
): boolean {
  return (
    isBoardFloatingNow(state, panel, phone) && !!panel && state.narrowBoardPanels[panel] === true
  )
}

/** Records whether `panel`'s session stage is narrower than `MIN_FLOATING_BOARD_STAGE_PX`. */
export function setPanelBoardNarrow(panel: string, narrow: boolean): void {
  useViewStore.setState((s) => {
    const wasNarrow = s.narrowBoardPanels[panel] === true
    if (narrow === wasNarrow) return s
    const narrowBoardPanels = { ...s.narrowBoardPanels }
    if (narrow) narrowBoardPanels[panel] = true
    else delete narrowBoardPanels[panel]
    return { narrowBoardPanels }
  })
}

/**
 * Switches board placement between `'floating'` (independent cards beside the thread) and `'side'`
 * (docked as a tab in the side panel), preserving per-panel open state and non-board tabs.
 */
export function setBoardPlacement(
  placement: BoardPlacement,
  options?: {
    panel?: string | null
    fallbackPane?: (panel: string) => SidePanelFallback
  },
): void {
  useViewStore.setState((s) => {
    if (s.boardPlacement === placement) return s

    if (placement === 'floating') {
      const undocked = undockSidePaneKind(s, 'board', {
        ...options,
        // Bot main chat, task pages, and project-less drafts keep Board docked in the side panel.
        shouldUndock: (panel) =>
          !isBotBoardPanel(s, panel) && !isTaskPanel(panel) && !isNewSessionNoProjectPanel(panel),
      })
      let floatingBoardOpen: Record<string, true> = {}
      for (const panel of undocked.undockedPanels) {
        floatingBoardOpen = withFloatingBoardOpen(floatingBoardOpen, panel, true)
      }
      return {
        boardPlacement: 'floating',
        sidePane: undocked.sidePane,
        sideLast: undocked.sideLast,
        sideDoc: undocked.sideDoc,
        floatingBoardOpen,
        floatingBoardAutoHidden: clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden),
        sidePaneMaximized: undocked.sidePaneMaximized,
      }
    }

    const focused = shownPanel(s)
    let sidePane = { ...s.sidePane }
    let sideTabs = { ...s.sideTabs }
    let sidePaneMaximized = s.sidePaneMaximized
    for (const [panel, open] of Object.entries(s.floatingBoardOpen)) {
      if (open !== true) continue
      sideTabs = withTab(sideTabs, panel, 'board')
      // A tab already in front stays there, with the board as another tab of its row.
      const shown = sidePane[panel]
      if (shown && shown !== 'surfaces') continue
      sidePane = withPane(sidePane, panel, 'board')
      if (!shown && focused === panel) sidePaneMaximized = false
    }

    return {
      boardPlacement: 'side',
      sidePane,
      sideTabs,
      floatingBoardOpen: {},
      floatingBoardAutoHidden: clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden),
      sidePaneMaximized,
    }
  })
}

// Panels whose terminal was explicitly opened by a user action, awaiting consumption by the
// panel's terminal-load effect even if the displayed panel key changed at the same time (such as
// switching off a retained split side panel).
const explicitTerminalOpenRequests = new Set<string>()

/** Records an explicit user request to open `panel`'s terminal. */
export function markTerminalOpenRequest(panel: string): void {
  if (panel) explicitTerminalOpenRequests.add(panel)
}

/** Consumes any pending explicit open request bound to `panel`. */
export function consumeTerminalOpenRequest(panel: string): boolean {
  return explicitTerminalOpenRequests.delete(panel)
}

/** Clears any pending explicit open request bound to `panel`. */
export function clearTerminalOpenRequest(panel: string): void {
  explicitTerminalOpenRequests.delete(panel)
}

// Panels whose terminals an agent's terminal opened, on the side or at the bottom, until they are
// hidden or the user opens them. True for a side panel that was closed and that the user has not
// touched since: it closes again with the last such terminal.
const agentOpenedPanels = new Map<string, boolean>()

/**
 * Opens `panel` on an agent's terminal, remembering that the user did not, and a closed side panel
 * to close it again.
 */
export function openAgentTerminal(panel: string): void {
  const before = useViewStore.getState()
  toggleTerminal(panel, true, { explicit: false })
  const after = useViewStore.getState()
  if (after.sidePane[panel] !== before.sidePane[panel]) {
    agentOpenedPanels.set(panel, !before.sidePane[panel])
  } else if (after.bottomTerminalOpen[panel] !== before.bottomTerminalOpen[panel]) {
    agentOpenedPanels.set(panel, false)
  }
}

/** Whether an agent, not the user, opened the terminals `panel` shows. */
export function agentOpenedTerminals(panel: string): boolean {
  return agentOpenedPanels.has(panel)
}

/** The user used `panel` or one of its tabs, so it stays open whoever opened it. */
export function keepSidePanelOpen(panel: string): void {
  if (agentOpenedPanels.has(panel)) agentOpenedPanels.set(panel, false)
}

/**
 * The last of an agent's terminals in `panel` closed: a panel open only for them closes again, its
 * other tabs and what its button shows as they were before. False when it is not such a panel.
 */
export function closeAgentOpenedPanel(panel: string): boolean {
  if (!agentOpenedPanels.get(panel)) return false
  useViewStore.setState((s) => {
    const sidePane = withPane(s.sidePane, panel, null)
    return {
      sidePane,
      ...clearedRetained(s, panel, false),
      ...withFloatingBoardAutoHide(s, sidePane, { panels: [panel] }),
    }
  })
  return true
}

export function toggleTerminal(
  panel: string,
  open?: boolean,
  options?: { explicit?: boolean },
): void {
  if (options?.explicit !== false) agentOpenedPanels.delete(panel)
  const state = useViewStore.getState()
  const botPanelActive = state.main.kind === 'bot' || isBotBoardPanel(state, panel)
  if ((state.terminalPlacement === 'bottom' && !isPhoneViewport()) || botPanelActive) {
    let opened = false
    let closed = false
    useViewStore.setState((s) => {
      const shown = s.bottomTerminalOpen[panel] === true
      const next = open ?? !shown
      if (next === shown) return s
      opened = next
      closed = !next
      return {
        bottomTerminalOpen: withBottomOpen(s.bottomTerminalOpen, panel, next),
        // Unmaximize the side panel if opening the bottom terminal for the focused or displayed
        // panel so the dock is immediately visible.
        ...(next &&
        s.sidePaneMaximized &&
        (shownPanel(s) === panel || panePanelKey(s, focusedPane(s.layout)).panel === panel)
          ? { sidePaneMaximized: false }
          : {}),
      }
    })
    if (opened && options?.explicit !== false) markTerminalOpenRequest(panel)
    else if (closed) clearTerminalOpenRequest(panel)
    return
  }
  const wasOpen = state.sidePane[panel] === 'terminal'
  const nextOpen = open ?? !wasOpen
  toggleSidePane(panel, 'terminal', open)
  if (nextOpen && !wasOpen && options?.explicit !== false) markTerminalOpenRequest(panel)
  else if (!nextOpen) clearTerminalOpenRequest(panel)
}

/**
 * Drops any pre-loaded split layout during crash recovery while keeping `main` on `'launch'`, and
 * flushes storage immediately so neither pre-launch watching nor a follow-up reload/restart can
 * re-open the session that crashed the renderer.
 */
export function clearLayoutForPageRecovery(): void {
  useViewStore.setState((s) => ({
    layout: createLayout({
      kind: 'new',
      agentId: null,
      projectPath: s.projectPath,
      noProject: false,
    }),
    retainedSidePanel: null,
    floatingBoardAutoHidden: clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden),
  }))
  flushPersistedView()
}

/** New session alone, which a launch opens with the setting off or nothing to restore. */
export function resetLayout(projectPath: string | null, agentId: AgentId | null): void {
  useViewStore.setState((s) => ({
    ...withLayout(s, createLayout({ kind: 'new', agentId, projectPath, noProject: false }), true),
    retainedSidePanel: null,
    floatingBoardAutoHidden: clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden),
    settings: { ...s.settings, open: false },
  }))
}

/** Puts a restored layout in the store, as the start of a split shows it. */
export function restoreLayout(layout: Layout): void {
  useViewStore.setState((s) => ({
    ...withLayout(s, layout, true),
    retainedSidePanel: null,
    floatingBoardAutoHidden: clearAllFloatingBoardAutoHidden(s.floatingBoardAutoHidden),
    settings: { ...s.settings, open: false },
  }))
}

const HISTORY_LIMIT = 50

/** Whether a view of the history can still show, or went with what it showed. */
export type CanShow = (view: HistoryView) => boolean

type Direction = 'back' | 'forward'

// Off while a change must not record a step: a step itself, or a view shown in place of another.
let recording = true

// The views the last Back or Forward showed again, by `viewKey`, until the history records a step.
let returned = new Set<string>()

/**
 * Whether the last Back or Forward showed this view again, rather than a change opening it, so it
 * can return to where the user was in it.
 */
export function returnedTo(view: HistoryView): boolean {
  return returned.has(viewKey(view))
}

/** A view's identity in the history: what it shows, not how. */
export function viewKey(view: HistoryView): string {
  switch (view.kind) {
    case 'session':
      return `session:${view.sessionId}`
    case 'new':
      return `new:${view.parentId ?? ''}`
    case 'routine':
      return `routine:${view.routineId ?? view.example ?? (view.duplicate ? `copy:${view.duplicate.sourceId}` : view.projectPath ? `project:${view.projectPath}` : '')}`
    case 'bot':
      return `bot:${view.botId}`
    case 'bot-edit':
      return `bot-edit:${view.botId ?? view.example ?? 'new'}${view.hostId ? `@${view.hostId}` : ''}${view.connect && view.connect !== 'choose' ? `+${view.connect}` : ''}`
    case 'artifacts':
      return view.deleted ? 'artifacts:deleted' : 'artifacts'
    case 'marketplace': {
      const host = view.hostId === undefined ? '' : `@${view.hostId ?? ''}`
      // Links open Built into Kettu from anywhere, so Back must return from it to the page before.
      const page = view.item ?? (view.subtab === 'builtin' ? 'installed-builtin' : null)
      return page ? `marketplace${host}:${page}` : `marketplace${host}`
    }
    case 'artifact':
      return `artifact:${view.id}`
    case 'task':
      return `task:${view.taskId}`
    case 'workflow-editor':
      return `workflow-editor:${view.hostId ?? ''}:${view.workflowId ?? 'new'}`
    case 'remote-desktop-hub':
      return 'remote-desktop-hub'
    case 'remote-desktop':
      return `remote-desktop:${view.hostId ?? 'self'}`
    case 'plugin-page':
      return `plugin-page:${view.hostId ?? ''}/${view.pluginId}/${view.viewId}`
    default:
      return view.kind
  }
}

function pageOf(main: MainView): Page | null {
  return main.kind === 'launch' || main.kind === 'session' || main.kind === 'new' ? null : main
}

const pageKey = (page: Page | null): string | null => (page ? viewKey(page) : null)

/** The page Settings shows, or null while it is closed; before a section is chosen, General. */
function settingsKey(settings: ViewStore['settings']): string | null {
  return settings.open ? `${settings.section ?? 'general'}/${settings.item ?? ''}` : null
}

/** The settings page the Bot in the main area shows; `botManage` outlasts leaving that Bot. */
function shownBotManage(s: Pick<ViewStore, 'main' | 'botManage'>): ViewStore['botManage'] {
  return s.main.kind === 'bot' && s.main.botId === s.botManage?.botId ? s.botManage : null
}

function botManageKey(s: Pick<ViewStore, 'main' | 'botManage'>): string | null {
  const shown = shownBotManage(s)
  return shown && `${shown.botId}/${shown.page}`
}

/** What the window shows now, as the history names it. */
export function placeOf(s: Pick<ViewStore, 'main' | 'settings' | 'botManage'>): HistoryPlace {
  const { open, section, item } = s.settings
  if (open) return { kind: 'settings', section: section ?? 'general', item }
  const manage = shownBotManage(s)
  return manage ? { kind: 'bot-settings', ...manage } : s.main
}

/** Shows a view in place of the one it replaces, which stays the same step. */
function inPlace(change: () => void): void {
  recording = false
  try {
    change()
  } finally {
    recording = true
  }
}

/**
 * The step back from `after` to `before`, left at `at`: the page and the views of the panes there
 * both times that changed, and Settings or a Bot's settings when their page changed. Null when nothing that shows
 * changed, as when only the focus moved.
 */
function stepBetween(before: ViewStore, after: ViewStore, at: number): Step | null {
  const page = pageOf(before.main)
  const panes = allPanes(before.layout).flatMap((pane) => {
    const now = findPane(after.layout, pane.id)
    return now && viewKey(now.view) !== viewKey(pane.view) ? [{ id: pane.id, view: pane.view }] : []
  })
  const settings = settingsKey(before.settings) !== settingsKey(after.settings)
  const botManage = shownBotManage(before)
  if (
    !panes.length &&
    !settings &&
    botManageKey(before) === botManageKey(after) &&
    pageKey(page) === pageKey(pageOf(after.main))
  ) {
    return null
  }
  return {
    page,
    panes,
    focus: before.layout.focus,
    ...(settings && { settings: before.settings }),
    ...(botManage && { botManage }),
    place: placeOf(before),
    at,
  }
}

useViewStore.subscribe((state, previous) => {
  if (state.layout !== previous.layout) {
    reconcilePendingPanes(state.layout)
  }
  if (!recording) return
  if (
    state.main === previous.main &&
    state.layout === previous.layout &&
    state.settings === previous.settings &&
    state.botManage === previous.botManage
  ) {
    return
  }
  if (state.main.kind === 'launch' || previous.main.kind === 'launch') return
  // Under the same Settings page the main area changes unseen, in place of what it showed.
  const settings = settingsKey(state.settings)
  if (settings !== null && settings === settingsKey(previous.settings)) return
  const step = stepBetween(previous, state, Date.now())
  if (!step) return
  returned = new Set()
  useViewStore.setState({
    history: { back: [...state.history.back, step].slice(-HISTORY_LIMIT), forward: [] },
  })
})

// Any transition that closes Settings or leaves Settings › Archived clears its one-shot filter.
useViewStore.subscribe((state) => {
  if (
    state.archivedFilter !== null &&
    (!state.settings.open || !isArchivedSettingsPlace(state.settings))
  ) {
    useViewStore.setState({ archivedFilter: null })
  }
})

/** Whether two pane views occupy the same unique split slot (same session, or both New session). */
function sameSlotView(a: PaneView, b: PaneView): boolean {
  return a.kind === 'new' ? b.kind === 'new' : viewKey(a) === viewKey(b)
}

/**
 * What showing a step again changes: panes updated together by the step (such as a split swap)
 * are restored from one snapshot so mutual swaps are not skipped as duplicates. A view that is
 * already shown in a pane outside the step's restoration set redirects focus there instead of
 * duplicating it; a closed pane falls back to the focused pane. Focus follows the recorded focus
 * pane (or its fallback/redirect). Settings and a Bot's settings show the page they showed then,
 * and close for a step taken with them closed.
 */
function applyStep(s: ViewStore, step: Step): Partial<ViewStore> {
  let layout = s.layout
  const existingPanes = allPanes(layout)
  const existingById = new Map(existingPanes.map((pane) => [pane.id, pane]))

  const targetForStepPane = new Map<string, string>()
  const pending = new Map<string, PaneView>()
  for (const { id, view } of step.panes) {
    if (existingById.has(id)) {
      targetForStepPane.set(id, id)
      pending.set(id, view)
    }
  }
  for (const { id, view } of step.panes) {
    if (existingById.has(id)) continue
    const fallbackId = layout.focus
    if (id === step.focus || (!pending.has(fallbackId) && fallbackId !== step.focus)) {
      targetForStepPane.set(id, fallbackId)
      pending.set(fallbackId, view)
    }
  }

  // Skip any write whose view is already shown in a pane outside `pending`, iterating until a
  // fixed point because a skipped pane keeps its existing view.
  const redirected = new Map<string, string>()
  let changed = true
  while (changed) {
    changed = false
    for (const [targetId, view] of pending) {
      const conflict = existingPanes.find(
        (pane) => pane.id !== targetId && !pending.has(pane.id) && sameSlotView(pane.view, view),
      )
      if (conflict) {
        pending.delete(targetId)
        redirected.set(targetId, conflict.id)
        changed = true
      }
    }
  }

  if (pending.size > 0) {
    layout = mapPanes(layout, (pane) => {
      const nextView = pending.get(pane.id)
      return nextView ? { ...pane, view: nextView } : pane
    })
  }

  const mappedFocus =
    targetForStepPane.get(step.focus) ?? (existingById.has(step.focus) ? step.focus : null)
  let focus = (mappedFocus ? (redirected.get(mappedFocus) ?? mappedFocus) : null) ?? layout.focus
  if (!findPane(layout, focus)) focus = layout.focus
  layout = focusPaneInLayout(layout, focus)
  const main = step.page
    ? {
        layout,
        main: step.page,
        retainedSidePanel: nextRetainedSidePanel(s, layout, s.projectPath),
        ...(step.page.kind === 'marketplace' ? { lastMarketplaceView: step.page } : {}),
        ...(isArtifactsSection(step.page) ? { lastArtifactsView: step.page } : {}),
        ...(step.page.kind === 'routines' || step.page.kind === 'routine'
          ? { lastRoutinesView: step.page }
          : {}),
      }
    : withLayout(s, layout, true)
  const settings = step.settings ?? (s.settings.open ? { ...s.settings, open: false } : s.settings)
  return {
    ...main,
    settings,
    botManage: step.botManage ?? null,
    ...(settings !== s.settings ? { archivedFilter: null } : {}),
  }
}

/** Whether a step can still show: its page and the views of its panes. */
export function stepShows(step: Step, canShow: CanShow): boolean {
  return (!step.page || canShow(step.page)) && step.panes.every((pane) => canShow(pane.view))
}

/**
 * The changes that show the nearest step of `direction` that can still show and move it to the
 * other list, inverted, with what showed until then left at `leftAt`; steps that can no longer
 * show are dropped on the way. Null when the list holds nothing to show or drop.
 */
function stepped(
  s: ViewStore,
  direction: Direction,
  canShow: CanShow,
  leftAt: number,
): { changes: Partial<ViewStore>; shown: Step | null } | null {
  const from = [...s.history[direction]]
  let step = from.pop()
  while (step && !stepShows(step, canShow)) step = from.pop()
  const other = s.history[direction === 'back' ? 'forward' : 'back']
  const history = (rest: Step[], others: Step[]) =>
    direction === 'back' ? { back: rest, forward: others } : { back: others, forward: rest }
  if (!step) {
    return from.length < s.history[direction].length
      ? { changes: { history: history(from, other) }, shown: null }
      : null
  }
  const changes = applyStep(s, step)
  const botManage = shownBotManage(s)
  const undo = stepBetween(s, { ...s, ...changes }, leftAt) ?? {
    page: pageOf(s.main),
    panes: [],
    focus: s.layout.focus,
    ...(botManage && { botManage }),
    place: placeOf(s),
    at: leftAt,
  }
  return {
    changes: { ...changes, history: history(from, [...other, undo].slice(-HISTORY_LIMIT)) },
    shown: step,
  }
}

function historyMoveScopes(s: ViewStore, changes: Partial<ViewStore>): UnsavedGuardScope[] {
  const scopes: UnsavedGuardScope[] = []
  if (
    s.settings.open &&
    changes.settings &&
    (!changes.settings.open ||
      changes.settings.section !== s.settings.section ||
      changes.settings.item !== s.settings.item)
  ) {
    scopes.push('settings')
  }
  const next = { ...s, ...changes }
  if (viewKey(next.main) !== viewKey(s.main) || botManageKey(next) !== botManageKey(s)) {
    scopes.push('main')
  }
  return scopes
}

function move(direction: Direction, canShow: CanShow): void {
  const s = useViewStore.getState()
  const preview = stepped(s, direction, canShow, Date.now())
  if (!preview) return
  if (preview.shown === null) {
    showAgain(s, preview.changes, false)
    return
  }
  const scopes = historyMoveScopes(s, preview.changes)
  const apply = (): void => {
    const current = useViewStore.getState()
    const next = stepped(current, direction, canShow, Date.now())
    if (next) showAgain(current, next.changes, next.shown !== null)
  }
  if (scopes.length > 0) guardNavigation(scopes, apply)
  else apply()
}

/** Applies the changes of Back or Forward; with `shown`, what they show counts as returned to. */
function showAgain(s: ViewStore, changes: Partial<ViewStore>, shown: boolean): void {
  if (shown) {
    const next = { ...s, ...changes }
    const page = pageOf(next.main)
    returned = new Set(page ? [viewKey(page)] : allPanes(next.layout).map((p) => viewKey(p.view)))
  }
  inPlace(() => useViewStore.setState(changes))
}

/**
 * Back to what the window showed before, a page of Settings, of a Bot's settings or what the main
 * area showed. Steps
 * whose view can no longer show are skipped.
 */
export function goBack(canShow: CanShow): void {
  move('back', canShow)
}

/** Forward again after going back. */
export function goForward(canShow: CanShow): void {
  move('forward', canShow)
}

/**
 * Goes back or forward to a step of that list in one change, as a browser's history does: the
 * places passed on the way move to the other list, each left when it was. False when the step is
 * no longer in the list or can no longer show.
 */
export function goTo(direction: Direction, target: Step, canShow: CanShow): boolean {
  const compute = (before: ViewStore): Partial<ViewStore> | null => {
    if (!before.history[direction].includes(target) || !stepShows(target, canShow)) return null
    let s = before
    let changes: Partial<ViewStore> = {}
    let leftAt = Date.now()
    for (;;) {
      const result = stepped(s, direction, canShow, leftAt)
      if (!result) break
      s = { ...s, ...result.changes }
      changes = { ...changes, ...result.changes }
      if (result.shown === target) break
      if (result.shown) leftAt = result.shown.at
    }
    return changes
  }
  const before = useViewStore.getState()
  const preview = compute(before)
  if (!preview) return false
  const scopes = historyMoveScopes(before, preview)
  const apply = (): void => {
    const current = useViewStore.getState()
    const changes = compute(current)
    if (changes) showAgain(current, changes, true)
  }
  if (scopes.length > 0) {
    guardNavigation(scopes, apply)
    return true
  }
  apply()
  return true
}

/**
 * A page's own Back to `view`: a step back when the step before shows that view, so Forward
 * returns. False otherwise, for the page to open the view itself.
 */
export function stepBackTo(view: HistoryView, canShow: CanShow): boolean {
  const s = useViewStore.getState()
  const step = s.history.back.at(-1)
  if (s.settings.open || !step || step.settings?.open || !stepShows(step, canShow)) return false
  // A Bot's settings are not the chat a page goes back to.
  if (step.botManage) return false
  if (viewKey(applyStep(s, step).main ?? s.main) !== viewKey(view)) return false
  move('back', canShow)
  return true
}

/** Updates the folded state of one Activity bar explorer view, remembered per client. */
export function setActivityViewCollapsed(id: ActivityViewId, collapsed: boolean): void {
  useViewStore.setState((s) => {
    if (Boolean(s.activityViewCollapsed[id]) === collapsed) return s
    return {
      activityViewCollapsed: { ...s.activityViewCollapsed, [id]: collapsed },
    }
  })
}

/** Updates custom sash heights for Activity bar explorer views, remembered per client. */
export function setActivityViewHeights(heights: ActivityViewHeightsMap): void {
  useViewStore.setState({ activityViewHeights: heights })
}
