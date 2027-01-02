// What Search can find and how a query narrows it: entries, matching, groups and limits.

import type { ProjectIcon, SessionSummary } from '@shared/agent-host'
import type { BotAvatar, BotStatus } from '@shared/bots'
import {
  GLOBAL_ALL_GROUP_LIMIT,
  GLOBAL_RECENT_LIMIT,
  GLOBAL_SCOPE_EMPTY_LIMIT,
  GLOBAL_SCOPE_LIMIT,
  GLOBAL_SEARCH_SCOPES,
  haystackOf,
  markParts,
  runGlobalSearch,
  scopeExpandKey,
  scopeSupportsArchivedFilter,
  type GlobalGroupKey,
  type GlobalResultGroup,
  type GlobalSearchKind,
  type GlobalSearchResults,
  type GlobalSearchScope,
  type SearchParent,
} from '@shared/global-search'
import type { PluginIcon } from '@shared/plugin-slots'
import type { AgentId } from '@shared/thread'
import type { ArtifactKind } from '@renderer/features/artifacts/model'
import type { SettingsSection } from '@renderer/stores/view'

export { haystackOf, markParts, scopeExpandKey, scopeSupportsArchivedFilter }

export type SearchKind = GlobalSearchKind

export type SearchAction =
  | 'newSession'
  | 'restartSession'
  | 'markAllRead'
  | 'newBot'
  | 'newWorkflow'
  | 'manageRoles'
  | 'newRole'
  | 'openProject'
  | 'importSessions'
  | 'openOverview'
  | 'openUsage'
  | 'openArtifacts'
  | 'openRoutines'
  | 'openMarketplace'
  | 'openRemoteDesktop'
  | 'openSettings'
  | 'showShortcuts'
  | 'toggleSidebar'
  | 'starKettu'
  | 'gitCommit'
  | 'gitCommitAndPush'
  | 'gitFetch'
  | 'gitPull'
  | 'gitPush'
  | 'gitSwitchBranch'
  | 'gitNewBranch'
  | 'gitNextChange'
  | 'gitPreviousChange'
  | 'gitInit'

export const SEARCH_ACTIONS: readonly SearchAction[] = [
  'newSession',
  'restartSession',
  'markAllRead',
  'newBot',
  'newWorkflow',
  'manageRoles',
  'newRole',
  'openProject',
  'importSessions',
  'openOverview',
  'openUsage',
  'openArtifacts',
  'openRoutines',
  'openMarketplace',
  'openRemoteDesktop',
  'openSettings',
  'showShortcuts',
  'toggleSidebar',
  'starKettu',
  'gitCommit',
  'gitCommitAndPush',
  'gitFetch',
  'gitPull',
  'gitPush',
  'gitSwitchBranch',
  'gitNewBranch',
  'gitNextChange',
  'gitPreviousChange',
  'gitInit',
]

export type SearchScope = GlobalSearchScope

export const SCOPES: readonly SearchScope[] = GLOBAL_SEARCH_SCOPES

/** Rows of Recent, the empty All view. */
export const RECENT_LIMIT = GLOBAL_RECENT_LIMIT
/** Rows per group while All shows matches. */
export const ALL_GROUP_LIMIT = GLOBAL_ALL_GROUP_LIMIT
/** Rows of a scope while the field is empty, and while it holds a query. */
export const SCOPE_EMPTY_LIMIT = GLOBAL_SCOPE_EMPTY_LIMIT
export const SCOPE_LIMIT = GLOBAL_SCOPE_LIMIT

interface EntryBase {
  /** Unique across kinds. */
  key: string
  title: string
  /** Right of the title, such as a session's project and branch. */
  meta: string | null
  /** At the row's end, such as how long ago or how many. */
  trailing: string | null
  /** Folded text the query is matched against. */
  haystack: string
  /** Optional folded primary text (title, @handle) ranked above metadata-only matches. */
  primary?: string
  /** Optional folded exact keys (title, @handle, handle) ranked highest on exact query match. */
  exactTerms?: readonly string[]
  /** Recency for ranking; entries with none keep their given order. */
  at: number
}

export type SearchEntry = EntryBase &
  (
    | {
        kind: 'session'
        sessionId: string
        projectPath: string
        agentId: AgentId
        hostId: string | null
        archived?: boolean
        /** The parent an archived sub-session is found by too. */
        parent?: SearchParent
        /** Summary preloaded from lazy archived search for instant hydration on open. */
        summary?: SessionSummary
      }
    | {
        kind: 'bot'
        botId: string
        handle: string
        avatar: BotAvatar
        status: BotStatus
        hostId: string | null
      }
    | {
        kind: 'task'
        taskId: string
        workflowName: string
        running: boolean
        needsYou: boolean
        hostId: string | null
      }
    | {
        kind: 'workflow'
        workflowId: string
        hostId: string | null
        editable: boolean
      }
    | {
        /** A session found by what was said in it; the host matched it, not the haystack. */
        kind: 'conversation'
        sessionId: string
        projectPath: string
        agentId: AgentId
        hostId: string | null
        entryId: string
        pos: number
        snippet: string
        archived?: boolean
        /** Summary preloaded from conversation search for instant hydration on open. */
        summary?: SessionSummary
      }
    | { kind: 'artifact'; artifactId: string; artifactKind: ArtifactKind }
    | { kind: 'routine'; routineId: string }
    | { kind: 'project'; path: string; icon?: ProjectIcon; repo?: boolean; archived?: boolean }
    | { kind: 'section'; section: SettingsSection }
    | {
        /** A plugin's setting, listed with Settings but on the plugin's page in the Marketplace. */
        kind: 'section'
        pluginSetting: {
          hostId: string | null
          pluginId: string
          row: string
          plugin: SearchPlugin
        }
      }
    | {
        kind: 'action'
        action: SearchAction
        shortcut: string | null
        /** Keeps the row visible while skipping it when the command cannot run right now. */
        disabled?: boolean
        /** What it does, for an action on what the window shows. */
        run?: () => void
      }
    | {
        /**
         * An action a plugin declares, which its script runs on the host that has it, or with
         * `viewId` one of its pages, which opens.
         */
        kind: 'pluginAction'
        hostId: string | null
        pluginId: string
        actionId: string
        viewId?: string
        /** What it does, for a row a plugin's source found. */
        run?: () => void
        icon: PluginIcon | null
        plugin: SearchPlugin
      }
  )

/** The plugin a group of its actions is named for. */
export interface SearchPlugin {
  /** The package's name, which picks its tile's color when it has no icon. */
  name: string
  title: string
  icon: string | null
}

/** A plugin's group is keyed by its host and its id: one plugin can be on several hosts. */
export type GroupKey = GlobalGroupKey

export type ResultGroup = GlobalResultGroup<SearchEntry, SearchPlugin>

export type SearchResults = GlobalSearchResults<SearchEntry, SearchPlugin>

const NO_GROUPS: ReadonlySet<string> = new Set()

function pluginGroupOf(
  entry: SearchEntry,
): { key: `plugin:${string}`; plugin: SearchPlugin } | null {
  if (entry.kind !== 'pluginAction') return null
  return {
    key: `plugin:${entry.hostId ?? ''}/${entry.pluginId}`,
    plugin: entry.plugin,
  }
}

/**
 * What Search shows for a query in a scope. Every word must match, ignoring case and accents,
 * except for conversations, which the host has matched already. Matches rank by relevance tier
 * first (exact title/handle, primary text, then metadata) and recency within a tier. An empty
 * query lists Recent and the actions in All, and the latest few of a scope; All groups a query's
 * matches by kind, a few each, and a scope lists more.
 */
export function runSearch(
  entries: readonly SearchEntry[],
  query: string,
  scope: SearchScope,
  expanded: ReadonlySet<string> = NO_GROUPS,
): SearchResults {
  return runGlobalSearch(entries, query, scope, expanded, pluginGroupOf)
}
