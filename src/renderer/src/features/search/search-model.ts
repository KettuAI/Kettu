// What Search can find and how a query narrows it: entries, matching, groups and limits.

import type { ProjectIcon, SessionSummary } from '@shared/agent-host'
import type { BotAvatar, BotStatus } from '@shared/bots'
import {
  filterSearchEntries,
  GLOBAL_GROUP_ORDER,
  GLOBAL_RECENT_KINDS,
  GLOBAL_SCOPE_KIND,
  GLOBAL_SEARCH_SCOPES,
  haystackOf,
  markParts,
  scopeSupportsArchivedFilter,
  sortSearchEntries,
  type GlobalSearchKind,
  type GlobalSearchScope,
} from '@shared/global-search'
import type { PluginViewIcon } from '@shared/plugin-views'
import { queryWords } from '@shared/search-fold'
import type { AgentId } from '@shared/thread'
import type { ArtifactKind } from '@renderer/features/artifacts/model'
import type { SettingsSection } from '@renderer/stores/view'

export { haystackOf, markParts, scopeSupportsArchivedFilter }

export type SearchKind = GlobalSearchKind

export type SearchAction =
  | 'newSession'
  | 'newBot'
  | 'newWorkflow'
  | 'manageRoles'
  | 'newRole'
  | 'openProject'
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

export const SEARCH_ACTIONS: readonly SearchAction[] = [
  'newSession',
  'newBot',
  'newWorkflow',
  'manageRoles',
  'newRole',
  'openProject',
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
]

export type SearchScope = GlobalSearchScope

export const SCOPES: readonly SearchScope[] = GLOBAL_SEARCH_SCOPES

/** Rows of Recent, the empty All view. */
export const RECENT_LIMIT = 6
/** Rows per group while All shows matches. */
export const ALL_GROUP_LIMIT = 3
/** Rows of a scope while the field is empty, and while it holds a query. */
export const SCOPE_EMPTY_LIMIT = 20
export const SCOPE_LIMIT = 50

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
    | { kind: 'project'; path: string; icon?: ProjectIcon; repo?: boolean }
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
    | { kind: 'action'; action: SearchAction; shortcut: string | null }
    | {
        /** An action a plugin declares, which its script runs on the host that has it. */
        kind: 'pluginAction'
        hostId: string | null
        pluginId: string
        actionId: string
        icon: PluginViewIcon | null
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
export type GroupKey = SearchKind | 'recent' | `plugin:${string}`

export interface ResultGroup {
  key: GroupKey
  items: SearchEntry[]
  /** Every match of the group, past the rows shown. */
  total: number
  /** The plugin whose actions the group lists, which names it. */
  plugin?: SearchPlugin
}

/**
 * A group of one kind, or for plugin actions a group for each plugin that has some; a plugin's
 * group in `expanded` lists all its matches.
 */
function groupsOf(
  kind: SearchKind,
  found: readonly SearchEntry[],
  limit: number,
  expanded: ReadonlySet<string>,
): ResultGroup[] {
  if (found.length === 0) return []
  if (kind !== 'pluginAction') {
    return [{ key: kind, items: found.slice(0, limit), total: found.length }]
  }
  const byPlugin = new Map<GroupKey, SearchEntry[]>()
  for (const entry of found) {
    if (entry.kind !== 'pluginAction') continue
    const key: GroupKey = `plugin:${entry.hostId ?? ''}/${entry.pluginId}`
    byPlugin.set(key, [...(byPlugin.get(key) ?? []), entry])
  }
  return [...byPlugin].map(([key, items]) => ({
    key,
    items: expanded.has(key) ? items : items.slice(0, limit),
    total: items.length,
    ...(items[0]?.kind === 'pluginAction' && { plugin: items[0].plugin }),
  }))
}

export interface SearchResults {
  groups: ResultGroup[]
  /** Matches per scope; All counts every kind, actions included. */
  counts: Record<SearchScope, number>
  /** The folded words of the query, for marking. */
  words: string[]
}

const NO_GROUPS: ReadonlySet<string> = new Set()

function byRecency(a: SearchEntry, b: SearchEntry): number {
  return b.at - a.at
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
  const words = queryWords(query)
  const found = filterSearchEntries(entries, words)

  const byKind = new Map<SearchKind, SearchEntry[]>()
  for (const entry of found) {
    const list = byKind.get(entry.kind)
    if (list) list.push(entry)
    else byKind.set(entry.kind, [entry])
  }
  for (const list of byKind.values()) sortSearchEntries(list, query, words)

  const counts: Record<SearchScope, number> = {
    all: found.length,
    sessions: byKind.get('session')?.length ?? 0,
    bots: byKind.get('bot')?.length ?? 0,
    tasks: byKind.get('task')?.length ?? 0,
    workflows: byKind.get('workflow')?.length ?? 0,
    conversations: byKind.get('conversation')?.length ?? 0,
    artifacts: byKind.get('artifact')?.length ?? 0,
    routines: byKind.get('routine')?.length ?? 0,
    projects: byKind.get('project')?.length ?? 0,
    settings: byKind.get('section')?.length ?? 0,
  }

  const groups: ResultGroup[] = []
  if (scope !== 'all') {
    const kind = GLOBAL_SCOPE_KIND[scope]
    const items = byKind.get(kind) ?? []
    if (items.length > 0) {
      const limit = words.length === 0 ? SCOPE_EMPTY_LIMIT : SCOPE_LIMIT
      groups.push({ key: kind, items: items.slice(0, limit), total: items.length })
    }
  } else if (words.length === 0) {
    const recent = found.filter((entry) => GLOBAL_RECENT_KINDS.has(entry.kind)).sort(byRecency)
    if (recent.length > 0) {
      const items = recent.slice(0, RECENT_LIMIT)
      groups.push({ key: 'recent', items, total: items.length })
    }
    const actions = byKind.get('action') ?? []
    if (actions.length > 0) groups.push({ key: 'action', items: actions, total: actions.length })
    groups.push(
      ...groupsOf('pluginAction', byKind.get('pluginAction') ?? [], ALL_GROUP_LIMIT, expanded),
    )
  } else {
    for (const kind of GLOBAL_GROUP_ORDER) {
      groups.push(...groupsOf(kind, byKind.get(kind) ?? [], ALL_GROUP_LIMIT, expanded))
    }
  }
  return { groups, counts, words }
}
