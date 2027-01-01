import type { McpCheck, McpDiscovery } from '@shared/mcp-discovery'
import type { McpTerminalRow } from '@shared/mcp-terminal'
import type { SkillTerminalRow } from '@shared/skill-terminal'
import type { McpToolChanges } from '@shared/mcp-insight'
import { create, type StoreApi, type UseBoundStore } from 'zustand'
import type { KettuApi } from '@shared/ipc'
import type { HostEvent } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import type { InstalledKettuPlugin } from '@shared/plugins'
import {
  MARKET_KEPT_MS,
  type AgentOwnPlugins,
  type BuiltinSkillInfo,
  type CatalogServer,
  type CatalogSkill,
  type CommandsAndRolesResult,
  type ConnectStart,
  type MarketCatalog,
  type MarketConnection,
  type MarketConnections,
  type MarketKeyState,
  type MarketKeysPatch,
  type MarketSearch,
  type MarketServer,
  type LocalSkillSource,
  type MarketSkillRepository,
  type MarketSkills,
  type SkillRecentUpdate,
  type SkillUpdateInfo,
  type SkillUsageSnapshot,
} from '@shared/marketplace'
import { rememberCatalogServer } from '@shared/marketplace-discover'
import {
  COMMUNITY_TEXTS_MAX,
  lacksAuthorText,
  mergeCommunityLocales,
  type CommunityInstalled,
  type CommunityItem,
  type CommunityListing,
} from '@shared/market-community'
import type { MarketAuthor } from '@shared/market-people'
import type {
  MarketDirectorySort,
  MarketRuntimeTier,
  PublishableKind,
} from '@shared/market-publish'
import { errorMessage, host, type HostRequest } from '@renderer/lib/host'

/** How long the directory's Community and the installed items' standings are shown before a visit reads them again. */
const COMMUNITY_MS = 5 * 60_000

export type WorkflowTexts = Record<
  string,
  { version: string; locales: NonNullable<CommunityItem['locales']> }
>

/** The rows with what their own files call them; the same array when that changes none. */
export function withWorkflowTexts(items: CommunityItem[], texts: WorkflowTexts): CommunityItem[] {
  let changed = false
  const named = items.map((item) => {
    const read = texts[item.id]
    if (!read || read.version !== item.version || !lacksAuthorText(item.locales)) return item
    const merged = mergeCommunityLocales(item, read.locales)
    changed ||= merged !== item
    return merged
  })
  return changed ? named : items
}

/** What a part of the Kettu Marketplace's directory is read for: a kind, a search, or filters. */
export interface CommunityScope {
  kind?: PublishableKind
  q?: string
  category?: string
  publisher?: string
  sort?: MarketDirectorySort
  runtimeTier?: MarketRuntimeTier
}

export const communityScopeKey = (scope: CommunityScope): string =>
  [
    scope.kind ?? 'all',
    scope.category ?? '',
    scope.publisher ?? '',
    scope.sort ?? '',
    scope.runtimeTier ?? '',
    scope.q ?? '',
  ].join('\0')

/** The directory's pages read so far for one scope, appended in order. */
export interface CommunityPages {
  /** False while the host is not signed in to a Kettu account with Kettu's services on. */
  signedIn: boolean
  /** Public listings, most installed first, each once. */
  items: CommunityItem[]
  /** The account's own Only me listings, from the first page. */
  yours: CommunityItem[]
  /** Publishers a search found by their names. */
  authors?: MarketAuthor[]
  /** The cursor of the next page; null on the last. */
  next: string | null
  /** Total public listings matching this scope; null when not provided by the host/service. */
  total?: number | null
  /** The first page or a further one is on its way. */
  loading: boolean
  /** Why the first page, or the account's own listings, could not be read. */
  error: string | null
  /** Why the last further page could not be read; the rows already shown stay. */
  moreError: string | null
  /** True when auto-buffering hit the page safety cap or a non-advancing cursor. */
  capped?: boolean
  /** When the first page was read. */
  at: number
}

/** A listing's page of the Kettu Marketplace: what the host said of it, or why it could not. */
export interface CommunityListingState {
  listing: CommunityListing | null
  error: string | null
}

/** The registry's search shortest and longest query, as the host takes it. */
export const SEARCH_MIN = 3
const REPOSITORIES_AT_ONCE = 4
export const SEARCH_MAX = 100

/** Runtime filter value for Discover > Plugins. */
export type PluginRuntimeFilter = 'all' | 'native' | 'workspace' | 'content'

/** Sort order for Discover > Plugins. */
export type PluginSortOrder = 'official' | 'popular' | 'recent'

/** Active inner tab key on an installed MCP server page. */
export type McpServerTab = 'overview' | 'tools' | 'calls' | 'logs' | 'settings'

/** A search of the registry: the query it was for, then its answer or why there is none. */
export interface MarketSearchState {
  query: string
  result: MarketSearch | null
  /** Previous result kept visible during in-flight queries to prevent empty flashes. */
  previousResult?: MarketSearch | null
  loading?: boolean
  error: string | null
}

/** A Connect under way or failed, as its popover shows it, by server id. */
export interface ConnectFlow {
  serverId: string
  /** Added to the settings by this Connect, so removed again if it does not finish. */
  fresh: boolean
  /** Agents chosen when starting this Connect so Retry keeps the same selection. */
  agents?: MarketServer['agents']
  phase: 'starting' | 'waiting' | 'failed'
  start: ConnectStart | null
  error: string | null
}

export type ConnectionEvent = Extract<HostEvent, { type: 'market.connectionChanged' }>

export interface MarketplaceStore {
  discovery: McpDiscovery | null
  discoveryError: boolean
  discoveryLoading: boolean
  mcpChecks: Record<string, McpCheck>
  /** How each server's tools differ from those the user accepted, for those that do. */
  mcpToolChanges: Record<string, McpToolChanges>
  loadDiscovery(): Promise<void>
  /** Each agent's terminal and whether it uses Kettu's servers; null until the host answered. */
  terminal: McpTerminalRow[] | null
  terminalError: boolean
  loadTerminal(): Promise<void>
  /** Managed symlink sync status for external agent skill folders, or null until loaded. */
  skillTerminal: SkillTerminalRow[] | null
  skillTerminalError: boolean
  loadSkillTerminal(): Promise<void>
  setSkillTerminal(agentId: AgentId, on: boolean): Promise<SkillTerminalRow[]>
  loadMcpChecks(): Promise<void>
  mcpCheckChanged(serverId: string, check: McpCheck): void
  loadMcpToolChanges(): Promise<void>
  mcpToolsChanged(serverId: string, changes: McpToolChanges | null): void
  /** The MCP catalog the host last answered with; null until it has. */
  catalog: MarketCatalog | null
  /** Why the host could not be asked for the catalog; the last one it gave stays. */
  catalogError: string | null
  catalogLoading: boolean
  search: MarketSearchState | null
  /** Opened or acted-on MCP server snapshots kept by id across query edits. */
  rememberedServers: Record<string, CatalogServer>
  /** Which inputs of the servers Kettu keeps have a value; null until read. */
  keys: MarketKeyState | null
  keysError: string | null
  /** Where each OAuth server Kettu keeps stands with its sign-in; null until read or pushed. */
  connections: MarketConnections | null
  /** True once a full `market.connections` snapshot has loaded from the host. */
  connectionsLoaded: boolean
  connectionsError: string | null
  /** By server id. */
  connecting: Record<string, ConnectFlow>
  /** The Kettu plugins installed on the host; null until it answers. */
  plugins: InstalledKettuPlugin[] | null
  pluginsError: string | null
  /** The plugins the agents have of their own; null until the host answers. */
  ownPlugins: AgentOwnPlugins | null
  ownPluginsError: string | null
  ownPluginsLoading: boolean
  /** The skills catalog and the agents' own skills; null until the host answers. */
  skills: MarketSkills | null
  skillsError: string | null
  skillsLoading: boolean
  /** Upstream update check results for managed skills, indexed by skill ID. */
  skillUpdates: Record<string, SkillUpdateInfo>
  skillUpdatesLoading: boolean
  /**
   * How the skills added from local folders compare with them, by skill id. One without such a
   * folder is absent, and so is every one of a host too old to compare.
   */
  localSkillSources: Record<string, LocalSkillSource>
  /** Host-tracked Skill last-used timestamps; null until loaded or on older hosts. */
  skillUsage: SkillUsageSnapshot | null
  /** Recent 7-day Skill updates that can be rolled back on the host. */
  recentSkillUpdates: SkillRecentUpdate[]
  /** Timestamp (epoch ms) of the last completed Marketplace-wide update check, or null. */
  lastCheckedAt: number | null
  /** True while a manual or combined Marketplace update check is running. */
  checkingUpdates: boolean
  /** Custom commands and roles discovered on the current host. */
  commandsAndRoles: CommandsAndRolesResult | null
  commandsAndRolesLoading: boolean
  /** Full metadata and content for built-in `kettu-*` skills. */
  builtinSkills: BuiltinSkillInfo[] | null
  /** The Kettu Marketplace's directory, by `communityScopeKey`; a scope is absent until read. */
  communityPages: Record<string, CommunityPages>
  /** By listing id. */
  communityListings: Record<string, CommunityListingState>
  /** What a person at Kettu picked for Discover's Featured, in order; null before it is read. */
  featuredPicks: CommunityItem[] | null
  /** What workflow listings are called in their own files, by listing id. */
  workflowTexts: WorkflowTexts
  /** What was installed from the Kettu Marketplace and where each stands; null until read. */
  communityInstalled: CommunityInstalled | null
  /** What is being installed or changed, by `busyKey`. */
  busy: string[]
  /** How many files of a skill being installed are read, by its `busyKey`, once the host says. */
  skillProgress: Record<string, { done: number; total: number }>
  /** Files read so far for a Kettu plugin listing being inspected, by busy key. */
  pluginProgress: Record<string, { done: number; total: number }>
  /** What the directory's search field holds, kept while a listing shows. */
  query: string
  /** Active publisher filter for Discover > Skills (defaults to `all`), preserved across navigation. */
  skillPublisher: string
  /** Active runtime filter for Discover > Plugins (defaults to `all`), preserved across navigation. */
  pluginRuntime: PluginRuntimeFilter
  /** Active sort order for Discover > Plugins (defaults to `official`), preserved across navigation. */
  pluginSort: PluginSortOrder
  /** Active inner tab per installed MCP server detail page, indexed by server ID. */
  mcpServerTab: Record<string, McpServerTab>
  /** How many rows each section shows past its first six, by tab and section. */
  more: Record<string, number>
  /**
   * The page came into view: each list shows the host's copy at once, however old, and is read
   * again behind it when that copy, or the last read in this run, is past the host's keeping time.
   */
  visit(): void
  /**
   * Loads auxiliary marketplace state on demand for the active view, reusing short-TTL cache and deduplicating in-flight requests.
   */
  visitAuxiliary(options?: { installed?: boolean; item?: boolean }): void
  /** `cached` takes the host's copy, however old, and reads it again behind it if it is. */
  loadCatalog(refresh?: boolean, cached?: boolean): Promise<void>
  find(query: string): Promise<void>
  clearSearch(): void
  /** Snapshots an MCP server by id so its detail page survives subsequent search edits. */
  rememberServer(server: CatalogServer): void
  loadKeys(): Promise<void>
  setKeys(patch: MarketKeysPatch): Promise<void>
  loadConnections(): Promise<void>
  /** Applies one server's sign-in change without marking the full connections snapshot loaded. */
  putConnection(serverId: string, connection: MarketConnection): void
  loadOwnPlugins(refresh?: boolean): Promise<void>
  loadPlugins(): Promise<void>
  /** A plugin as the host just changed it, in place of the one shown. */
  putPlugin(plugin: InstalledKettuPlugin): void
  removePlugin(pluginId: string): void
  /** A `cached` answer that lacks a repository, or holds an old one, has each read on its own. */
  loadSkills(refresh?: boolean, cached?: boolean): Promise<void>
  /** Reads one repository of the skills catalog into the skills shown, such as on Retry. */
  loadSkillRepository(id: string, refresh?: boolean): Promise<void>
  /** Reads a scope's first page again, dropping the later ones. */
  loadCommunity(scope: CommunityScope, refresh?: boolean): Promise<void>
  /** Reads a scope's first page unless a fresh one is shown or on its way. */
  ensureCommunity(scope: CommunityScope): void
  /** Reads the page after the last one read, if there is one. */
  loadMoreCommunity(scope: CommunityScope): Promise<void>
  /** Loads additional pages sequentially until at least `minItems` public items are buffered (or the list ends). */
  ensureCommunityCount(scope: CommunityScope, minItems: number): Promise<void>
  /** Forgets every search's pages. */
  clearCommunitySearch(): void
  loadCommunityListing(id: string, refresh?: boolean): Promise<void>
  /** Reads Featured's picks; a failed read leaves none, which hides the section. */
  loadFeatured(refresh?: boolean): Promise<void>
  /** Reads what the workflows among them are called in their own files, for rows already shown. */
  readWorkflowTexts(items: readonly CommunityItem[]): Promise<void>
  loadCommunityInstalled(refresh?: boolean): Promise<void>
  /** Checks upstream updates for managed skills in batch. */
  checkSkillUpdates(ids?: string[]): Promise<void>
  /** Compares the skills added from local folders with them, on the host; all without `ids`. */
  loadLocalSkillSources(ids?: string[]): Promise<void>
  /** Notes that skills match their folders, over any comparison still on its way. */
  markLocalSkillsSynced(ids: readonly string[]): void
  /** Clears a skill's cached update entry and supersedes any earlier in-flight check for it. */
  clearSkillUpdate(skillId: string): void
  /** Loads per-skill usage timestamps and recent 7-day rollbackable updates from the host. */
  loadSkillUsage(): Promise<void>
  /** Runs a combined update check across plugins, skills, community listings, and optional local native plugins. */
  checkAllUpdates(options?: {
    checkNative?: () => Promise<unknown>
    hasSkills?: boolean
  }): Promise<void>
  /** Loads custom commands and roles installed on the active host. */
  loadCommandsAndRoles(): Promise<void>
  /** Loads built-in Kettu skill details. */
  loadBuiltinSkills(): Promise<void>
}

export type MarketplaceStoreHook = UseBoundStore<StoreApi<MarketplaceStore>>

/** The skills shown with one repository's as just read, in the catalog's order. */
function withRepository(skills: MarketSkills, read: MarketSkillRepository): MarketSkills {
  const repositories = (skills.repositories ?? []).map((r) =>
    r.id === read.repository.id ? read.repository : r,
  )
  const byRepository = new Map<string, CatalogSkill[]>()
  for (const skill of skills.catalog) {
    const id = skill.id.slice(0, skill.id.indexOf(':'))
    const listed = byRepository.get(id)
    if (listed) listed.push(skill)
    else byRepository.set(id, [skill])
  }
  const failed = repositories.filter((r) => r.error !== null)
  return {
    ...skills,
    repositories,
    catalog: repositories.flatMap((r) =>
      r.id === read.repository.id ? read.skills : (byRepository.get(r.id) ?? []),
    ),
    error: failed.length === 0 ? null : failed.map((r) => `${r.id}: ${r.error ?? ''}`).join('; '),
  }
}

/** The least wait before repositories GitHub's limit refused are read again. */
const RETRY_AT_LEAST_MS = 60_000

/** The key of an install or change under way: an MCP server's, a skill's or a plugin's. */
export const busyKey = (kind: 'mcp' | 'skill' | 'community' | 'plugin', id: string): string =>
  `${kind}:${id}`

/** The Marketplace of the host `request` reaches, whose keys `storeKeys` fills or clears. */
export function createMarketplaceStore(
  request: HostRequest,
  storeKeys: KettuApi['marketplace']['setKeys'],
): MarketplaceStoreHook {
  // Each read answers only if no later one of its kind started meanwhile.
  let catalogRead = 0
  let searchRead = 0
  let keysRead = 0
  let discoveryRead = 0
  let terminalRead = 0
  let skillTerminalRead = 0
  let checkRevision = 0
  let checkPushVersion = 0
  // Tracks the latest push version per server so an in-flight loadMcpChecks() started earlier
  // never overwrites a newer market.mcpCheckChanged update, while fresh host snapshots still
  // overwrite stale cached entries and drop removed ones.
  const checkPushedAt = new Map<string, number>()
  let toolChangesRead = 0
  let toolChangesPushVersion = 0
  // Tracks the latest push version per server so an in-flight loadMcpToolChanges() started
  // earlier never overwrites newer market.mcpToolsChanged updates or resurrects cleared ones.
  const toolChangesPushedAt = new Map<string, number>()
  let connectionsRead = 0
  let connectionVersion = 0
  // Tracks the latest push version per server so an in-flight loadConnections() started earlier
  // never overwrites a newer market.connectionChanged or disconnect update.
  const connectionPushedAt = new Map<string, number>()
  let ownPluginsRead = 0
  let pluginsRead = 0
  let skillsRead = 0
  const skillRepoReads = new Map<string, number>()
  let skillsRetry: ReturnType<typeof setTimeout> | undefined
  /** Reads the repositories GitHub's limit refused again once it resets. */
  const retrySkillsLater = (get: () => MarketplaceStore) => {
    clearTimeout(skillsRetry)
    const limited = () => (get().skills?.repositories ?? []).filter((r) => r.retryAt !== undefined)
    const first = Math.min(...limited().map((r) => r.retryAt!))
    if (first === Infinity) return
    // A computer whose clock is behind refuses once more, so never ask in quick succession.
    skillsRetry = setTimeout(
      () => {
        void (async () => {
          for (const r of limited()) await get().loadSkillRepository(r.id)
          retrySkillsLater(get)
        })()
      },
      Math.max(first - Date.now(), RETRY_AT_LEAST_MS),
    )
  }
  const listingReads = new Map<string, number>()
  // By scope key; a first page read voids any read of the same scope still on its way.
  const communityReads = new Map<string, number>()
  const communityMoreInFlight = new Map<string, Promise<void>>()
  const textsInFlight = new Set<string>()
  // The search query asked for last; all scopes (`all` + category-scoped) for that query coexist
  // while answers to earlier queries are dropped and evicted.
  let activeSearchQuery: string | null = null
  let installedRead = 0
  let installedAt = 0
  let skillUpdatesRead = 0
  let fullSkillUpdatesRead = 0
  let skillUpdatesInFlight = 0
  // Tracks the latest read or clear version per skill so an older in-flight checkSkillUpdates()
  // never overwrites a newer targeted check or resurrects a cleared entry.
  const skillUpdateVersions = new Map<string, number>()
  let skillUpdatesAt = 0
  let localSourcesRead = 0
  // The latest comparison or sync of each skill, so an answer from before a sync is dropped.
  const localSourceVersions = new Map<string, number>()
  let skillUsageRead = 0
  let commandsAndRolesRead = 0
  let builtinSkillsRead = 0
  // When each list was last known to be within the host's keeping time.
  const readAt = { catalog: 0, skills: 0 }
  /** Short cache window (ms) for auxiliary state so view switches reuse recent reads without blocking refreshes. */
  const AUX_FRESH_MS = 30_000
  type AuxKind =
    | 'keys'
    | 'connections'
    | 'discovery'
    | 'terminal'
    | 'skillTerminal'
    | 'mcpChecks'
    | 'mcpToolChanges'
    | 'commandsAndRoles'
    | 'skillUsage'
  const auxReadAt: Record<AuxKind, number | null> = {
    keys: null,
    connections: null,
    discovery: null,
    terminal: null,
    skillTerminal: null,
    mcpChecks: null,
    mcpToolChanges: null,
    commandsAndRoles: null,
    skillUsage: null,
  }
  const auxInFlight = new Set<AuxKind>()
  const auxStale = (kind: AuxKind): boolean =>
    !auxInFlight.has(kind) &&
    (auxReadAt[kind] === null || Date.now() - auxReadAt[kind] >= AUX_FRESH_MS)
  const params = (refresh: boolean, cached: boolean) =>
    refresh ? { refresh } : cached ? { cached } : {}
  const old = (kind: keyof typeof readAt) => Date.now() - readAt[kind] >= MARKET_KEPT_MS[kind]
  return create<MarketplaceStore>()((set, get) => ({
    discovery: null,
    discoveryError: false,
    discoveryLoading: false,
    mcpChecks: {},
    mcpToolChanges: {},
    async loadDiscovery() {
      const read = ++discoveryRead
      auxInFlight.add('discovery')
      // Refresh silently in the background when cached data is already shown to avoid flicker.
      if (get().discovery === null || get().discoveryError) {
        set({ discoveryLoading: true, discoveryError: false })
      }
      try {
        const discovery = await request('market.discoverMcp', undefined)
        if (read === discoveryRead) {
          auxReadAt.discovery = Date.now()
          set({ discovery, discoveryLoading: false, discoveryError: false })
        }
      } catch {
        if (read === discoveryRead) set({ discoveryError: true, discoveryLoading: false })
      } finally {
        if (read === discoveryRead) auxInFlight.delete('discovery')
      }
    },
    terminal: null,
    terminalError: false,
    async loadTerminal() {
      const read = ++terminalRead
      auxInFlight.add('terminal')
      try {
        const terminal = await request('market.mcpTerminal', undefined)
        if (read === terminalRead) {
          auxReadAt.terminal = Date.now()
          set({ terminal, terminalError: false })
        }
      } catch {
        if (read === terminalRead) set({ terminalError: true })
      } finally {
        if (read === terminalRead) auxInFlight.delete('terminal')
      }
    },
    skillTerminal: null,
    skillTerminalError: false,
    async loadSkillTerminal() {
      const read = ++skillTerminalRead
      auxInFlight.add('skillTerminal')
      try {
        const skillTerminal = await request('market.skillTerminal', undefined)
        if (read === skillTerminalRead) {
          auxReadAt.skillTerminal = Date.now()
          set({ skillTerminal, skillTerminalError: false })
        }
      } catch {
        if (read === skillTerminalRead) set({ skillTerminalError: true })
      } finally {
        if (read === skillTerminalRead) auxInFlight.delete('skillTerminal')
      }
    },
    async setSkillTerminal(agentId, on) {
      const rows = await request('market.setSkillTerminal', { agentId, on })
      // A read under way would bring back what was there before this change.
      skillTerminalRead++
      auxInFlight.delete('skillTerminal')
      auxReadAt.skillTerminal = Date.now()
      set({ skillTerminal: rows, skillTerminalError: false })
      return rows
    },
    async loadMcpChecks() {
      const revision = ++checkRevision
      const startedAtVersion = checkPushVersion
      auxInFlight.add('mcpChecks')
      try {
        const checks = await request('market.mcpChecks', undefined)
        if (revision === checkRevision) {
          const settledVersion = checkPushVersion
          auxReadAt.mcpChecks = Date.now()
          set((state) => {
            const merged: Record<string, McpCheck> = { ...checks }
            for (const [serverId, ver] of checkPushedAt) {
              if (ver > startedAtVersion && Object.hasOwn(state.mcpChecks, serverId)) {
                merged[serverId] = state.mcpChecks[serverId]!
              }
            }
            if (Object.keys(merged).length === 0 && Object.keys(state.mcpChecks).length === 0) {
              return state
            }
            return { mcpChecks: merged }
          })
          for (const [serverId, ver] of checkPushedAt) {
            if (ver <= settledVersion) checkPushedAt.delete(serverId)
          }
        }
      } catch {
        // Hosts without connection checks still show their installed entries.
      } finally {
        if (revision === checkRevision) auxInFlight.delete('mcpChecks')
      }
    },
    mcpCheckChanged(serverId, check) {
      checkPushVersion++
      checkPushedAt.set(serverId, checkPushVersion)
      set((state) => ({
        mcpChecks: { ...state.mcpChecks, [serverId]: check },
      }))
    },
    async loadMcpToolChanges() {
      const revision = ++toolChangesRead
      const startedAtVersion = toolChangesPushVersion
      auxInFlight.add('mcpToolChanges')
      try {
        const list = await request('market.mcpToolChanges', undefined)
        if (revision === toolChangesRead) {
          const settledVersion = toolChangesPushVersion
          auxReadAt.mcpToolChanges = Date.now()
          set((state) => {
            const merged = Object.fromEntries(list.map((item) => [item.serverId, item]))
            for (const [serverId, ver] of toolChangesPushedAt) {
              if (ver > startedAtVersion) {
                if (Object.hasOwn(state.mcpToolChanges, serverId)) {
                  merged[serverId] = state.mcpToolChanges[serverId]!
                } else {
                  delete merged[serverId]
                }
              }
            }
            if (
              Object.keys(merged).length === 0 &&
              Object.keys(state.mcpToolChanges).length === 0
            ) {
              return state
            }
            return { mcpToolChanges: merged }
          })
          for (const [serverId, ver] of toolChangesPushedAt) {
            if (ver <= settledVersion) toolChangesPushedAt.delete(serverId)
          }
        }
      } catch {
        // A host from before tool changes were held has none to show.
      } finally {
        if (revision === toolChangesRead) auxInFlight.delete('mcpToolChanges')
      }
    },
    mcpToolsChanged(serverId, changes) {
      toolChangesPushVersion++
      toolChangesPushedAt.set(serverId, toolChangesPushVersion)
      set((state) => {
        if (!changes && !Object.hasOwn(state.mcpToolChanges, serverId)) return state
        const next = { ...state.mcpToolChanges }
        if (changes) next[serverId] = changes
        else delete next[serverId]
        return { mcpToolChanges: next }
      })
    },
    catalog: null,
    catalogError: null,
    catalogLoading: false,
    search: null,
    rememberedServers: {},
    keys: null,
    keysError: null,
    connections: null,
    connectionsLoaded: false,
    connectionsError: null,
    connecting: {},
    plugins: null,
    pluginsError: null,
    ownPlugins: null,
    ownPluginsError: null,
    ownPluginsLoading: false,
    skills: null,
    skillsError: null,
    skillsLoading: false,
    skillUpdates: {},
    skillUpdatesLoading: false,
    localSkillSources: {},
    skillUsage: null,
    recentSkillUpdates: [],
    lastCheckedAt: null,
    checkingUpdates: false,
    commandsAndRoles: null,
    commandsAndRolesLoading: false,
    builtinSkills: null,
    communityPages: {},
    communityListings: {},
    featuredPicks: null,
    workflowTexts: {},
    communityInstalled: null,
    busy: [],
    skillProgress: {},
    pluginProgress: {},
    query: '',
    skillPublisher: 'all',
    pluginRuntime: 'all',
    pluginSort: 'official',
    mcpServerTab: {},
    more: {},
    visit() {
      const s = get()
      // A read that failed is tried again on each visit.
      if (!s.catalogLoading) {
        if (!s.catalog) void s.loadCatalog(false, true)
        else if (s.catalog.error || old('catalog')) void s.loadCatalog()
      }
      if (!s.skillsLoading) {
        if (!s.skills) void s.loadSkills(false, true)
        else if (s.skills.error || old('skills')) void s.loadSkills(false, true)
      }
      if (s.plugins === null) void s.loadPlugins()
      s.ensureCommunity({})
      if (!s.communityInstalled || Date.now() - installedAt >= COMMUNITY_MS) {
        void s.loadCommunityInstalled()
      }
      if (!s.skillUpdatesLoading && Date.now() - skillUpdatesAt >= COMMUNITY_MS) {
        void s.checkSkillUpdates()
      }
    },
    visitAuxiliary({ installed = false, item = false } = {}) {
      const s = get()
      // Silently refresh the five badge-backing states when the 30s TTL expires.
      if (auxStale('connections') || s.connectionsError) void s.loadConnections()
      if (auxStale('mcpChecks')) void s.loadMcpChecks()
      if (auxStale('mcpToolChanges')) void s.loadMcpToolChanges()
      if (auxStale('discovery') || s.discoveryError) void s.loadDiscovery()
      if (auxStale('terminal') || s.terminalError) void s.loadTerminal()
      // Only fetch keys for detail/installed views, and skillTerminal/commandsAndRoles for installed views.
      if ((installed || item) && (auxStale('keys') || s.keysError)) void s.loadKeys()
      if (installed) {
        if (auxStale('skillTerminal') || s.skillTerminalError) void s.loadSkillTerminal()
        if (auxStale('commandsAndRoles')) void s.loadCommandsAndRoles()
        if (auxStale('skillUsage')) void s.loadSkillUsage()
      }
    },
    async loadCatalog(refresh = false, cached = false) {
      const id = ++catalogRead
      set({ catalogLoading: true, catalogError: null })
      try {
        const catalog = await request('market.catalog', params(refresh, cached))
        if (id !== catalogRead) return
        set({ catalog, catalogLoading: !!catalog.stale })
        if (catalog.stale) void get().loadCatalog()
        else readAt.catalog = catalog.fetchedAt ?? Date.now()
      } catch (e) {
        if (id === catalogRead) set({ catalogError: errorMessage(e), catalogLoading: false })
      }
    },
    async find(query) {
      const id = ++searchRead
      const prev = get().search?.result ?? get().search?.previousResult ?? null
      set({ search: { query, result: null, previousResult: prev, loading: true, error: null } })
      try {
        const result = await request('market.search', { query })
        if (id === searchRead) {
          set({ search: { query, result, previousResult: result, loading: false, error: null } })
        }
      } catch (e) {
        if (id === searchRead) {
          set({
            search: {
              query,
              result: null,
              previousResult: prev,
              loading: false,
              error: errorMessage(e),
            },
          })
        }
      }
    },
    clearSearch() {
      searchRead++
      if (get().search) set({ search: null })
    },
    rememberServer(server) {
      set((s) => {
        const next = rememberCatalogServer(s.rememberedServers, server)
        return next === s.rememberedServers ? s : { rememberedServers: next }
      })
    },
    async loadKeys() {
      const id = ++keysRead
      auxInFlight.add('keys')
      if (get().keysError !== null) set({ keysError: null })
      try {
        const keys = await request('market.keys', undefined)
        if (id === keysRead) {
          auxReadAt.keys = Date.now()
          set({ keys, keysError: null })
        }
      } catch (e) {
        if (id === keysRead) set({ keysError: errorMessage(e) })
      } finally {
        if (id === keysRead) auxInFlight.delete('keys')
      }
    },
    async setKeys(patch) {
      const keys = await storeKeys(patch)
      // A read under way would bring back what was there before this change.
      keysRead++
      auxInFlight.delete('keys')
      auxReadAt.keys = Date.now()
      set({ keys, keysError: null })
    },
    async loadConnections() {
      const id = ++connectionsRead
      const startedAtVersion = connectionVersion
      auxInFlight.add('connections')
      if (get().connectionsError !== null) set({ connectionsError: null })
      try {
        const fetched = await request('market.connections', undefined)
        if (id === connectionsRead) {
          const settledVersion = connectionVersion
          auxReadAt.connections = Date.now()
          set((s) => {
            const merged: MarketConnections = { ...fetched }
            if (s.connections) {
              for (const [serverId, ver] of connectionPushedAt) {
                if (ver > startedAtVersion && serverId in s.connections) {
                  merged[serverId] = s.connections[serverId]!
                }
              }
            }
            return {
              connections: merged,
              connectionsLoaded: true,
              connectionsError: null,
            }
          })
          for (const [serverId, ver] of connectionPushedAt) {
            if (ver <= settledVersion) connectionPushedAt.delete(serverId)
          }
        }
      } catch (e) {
        if (id === connectionsRead) set({ connectionsError: errorMessage(e) })
      } finally {
        if (id === connectionsRead) auxInFlight.delete('connections')
      }
    },
    putConnection(serverId, connection) {
      connectionVersion++
      connectionPushedAt.set(serverId, connectionVersion)
      set((s) => ({
        connections: { ...(s.connections ?? {}), [serverId]: connection },
      }))
    },
    async loadOwnPlugins(refresh = false) {
      const id = ++ownPluginsRead
      set({ ownPluginsLoading: true, ownPluginsError: null })
      try {
        const ownPlugins = await request('market.ownPlugins', refresh ? { refresh } : {})
        if (id === ownPluginsRead) set({ ownPlugins, ownPluginsLoading: false })
      } catch (e) {
        if (id === ownPluginsRead)
          set({ ownPluginsError: errorMessage(e), ownPluginsLoading: false })
      }
    },
    async loadPlugins() {
      const id = ++pluginsRead
      set({ pluginsError: null })
      try {
        const { plugins } = await request('plugins.list', undefined)
        if (id === pluginsRead) set({ plugins })
      } catch (e) {
        if (id === pluginsRead) set({ pluginsError: errorMessage(e) })
      }
    },
    putPlugin(plugin) {
      // A read under way would bring back what was there before this change.
      pluginsRead++
      set((s) => {
        const known = s.plugins ?? []
        const at = known.findIndex((item) => item.id === plugin.id)
        const plugins =
          at < 0 ? [...known, plugin] : known.map((item, i) => (i === at ? plugin : item))
        return {
          plugins: plugins.sort((a, b) => a.contents.title.localeCompare(b.contents.title)),
        }
      })
    },
    removePlugin(pluginId) {
      pluginsRead++
      set((s) => ({ plugins: s.plugins?.filter((item) => item.id !== pluginId) ?? s.plugins }))
    },
    async loadCommunity(scope, refresh = false) {
      const key = communityScopeKey(scope)
      const id = (communityReads.get(key) ?? 0) + 1
      communityReads.set(key, id)
      if (scope.q) activeSearchQuery = scope.q
      const put = (pages: CommunityPages) =>
        set((s) => {
          if (scope.q && activeSearchQuery !== scope.q) return {}
          const all = { ...s.communityPages, [key]: pages }
          // Keep scopes belonging to the active search query (e.g. unified + category-scoped),
          // and evict search pages from earlier queries.
          if (scope.q) {
            const suffix = `\0${scope.q}`
            for (const other of Object.keys(all)) {
              if (!other.endsWith('\0') && !other.endsWith(suffix)) delete all[other]
            }
          }
          return { communityPages: all }
        })
      const known = get().communityPages[key]
      put({
        signedIn: known?.signedIn ?? true,
        items: known?.items ?? [],
        yours: known?.yours ?? [],
        next: known?.next ?? null,
        total: known?.total ?? null,
        loading: true,
        error: null,
        moreError: null,
        capped: false,
        at: known?.at ?? 0,
      })
      try {
        const page = await request('market.community', {
          textOnly: true,
          ...(scope.kind ? { kind: scope.kind } : {}),
          ...(scope.q ? { q: scope.q } : {}),
          ...(scope.category ? { category: scope.category } : {}),
          ...(scope.publisher ? { publisher: scope.publisher } : {}),
          ...(scope.sort ? { sort: scope.sort } : {}),
          ...(scope.runtimeTier !== undefined ? { runtimeTier: scope.runtimeTier } : {}),
          ...(refresh ? { refresh } : {}),
        })
        if (communityReads.get(key) !== id || (scope.q && activeSearchQuery !== scope.q)) return
        const total =
          typeof page.total === 'number' && Number.isInteger(page.total) && page.total >= 0
            ? page.total
            : null
        put({
          signedIn: page.signedIn,
          items: withWorkflowTexts(page.items, get().workflowTexts),
          yours: page.yours,
          ...(page.authors ? { authors: page.authors } : {}),
          next: page.next,
          total,
          loading: false,
          error: page.error,
          moreError: null,
          capped: false,
          at: page.error ? 0 : Date.now(),
        })
        void get().readWorkflowTexts(page.items)
        // A first page read again starts the section over at its first rows.
        set((s) => ({
          more: Object.fromEntries(
            Object.entries(s.more).filter(([section]) => !section.endsWith('community')),
          ),
        }))
      } catch (e) {
        if (communityReads.get(key) !== id || (scope.q && activeSearchQuery !== scope.q)) return
        put({ ...get().communityPages[key]!, loading: false, error: errorMessage(e), at: 0 })
      }
    },
    ensureCommunity(scope) {
      const known = get().communityPages[communityScopeKey(scope)]
      if (known?.loading) return
      if (known && !known.error && Date.now() - known.at < COMMUNITY_MS) return
      void get().loadCommunity(scope)
    },
    async loadMoreCommunity(scope) {
      const key = communityScopeKey(scope)
      const pending = communityMoreInFlight.get(key)
      if (pending) return pending
      const known = get().communityPages[key]
      const nextCursor = known?.next
      if (!known || known.loading || !nextCursor) return
      const id = communityReads.get(key) ?? 0
      const update = (change: Partial<CommunityPages>) =>
        set((s) => {
          const pages = s.communityPages[key]
          return pages
            ? { communityPages: { ...s.communityPages, [key]: { ...pages, ...change } } }
            : {}
        })
      const run = (async () => {
        update({ loading: true, moreError: null, capped: false })
        try {
          const page = await request('market.community', {
            textOnly: true,
            ...(scope.kind ? { kind: scope.kind } : {}),
            ...(scope.q ? { q: scope.q } : {}),
            ...(scope.category ? { category: scope.category } : {}),
            ...(scope.publisher ? { publisher: scope.publisher } : {}),
            ...(scope.sort ? { sort: scope.sort } : {}),
            ...(scope.runtimeTier !== undefined ? { runtimeTier: scope.runtimeTier } : {}),
            cursor: nextCursor,
          })
          if (communityReads.get(key) !== id || (scope.q && activeSearchQuery !== scope.q)) return
          const current = get().communityPages[key]
          if (!current) return
          // Allow paginating the public directory while signed out; stop only on actual errors.
          if (page.error) {
            update({ loading: false, moreError: page.error })
            return
          }
          const seen = new Set(current.items.map((item) => item.id))
          const nextTotal =
            typeof page.total === 'number' && Number.isInteger(page.total) && page.total >= 0
              ? page.total
              : (current.total ?? null)
          // Stop cleanly if the server repeats the exact same cursor without advancing.
          const next = page.next !== null && page.next === nextCursor ? null : page.next
          update({
            items: [
              ...current.items,
              ...withWorkflowTexts(
                page.items.filter((item) => !seen.has(item.id)),
                get().workflowTexts,
              ),
            ],
            next,
            total: nextTotal,
            loading: false,
            capped: false,
          })
          void get().readWorkflowTexts(page.items)
        } catch (e) {
          if (communityReads.get(key) === id && (!scope.q || activeSearchQuery === scope.q)) {
            update({ loading: false, moreError: errorMessage(e) })
          }
        }
      })()
      const tracked = run.finally(() => {
        if (communityMoreInFlight.get(key) === run) communityMoreInFlight.delete(key)
      })
      communityMoreInFlight.set(key, run)
      return tracked
    },
    async ensureCommunityCount(scope, minItems) {
      const key = communityScopeKey(scope)
      const startId = communityReads.get(key) ?? 0
      const markCapped = () =>
        set((s) => {
          const pages = s.communityPages[key]
          return pages && !pages.capped
            ? { communityPages: { ...s.communityPages, [key]: { ...pages, capped: true } } }
            : {}
        })
      for (let step = 0; step < 20; step += 1) {
        const pending = communityMoreInFlight.get(key)
        if (pending) await pending
        if ((communityReads.get(key) ?? 0) !== startId) return
        const current = get().communityPages[key]
        if (!current || current.loading || current.error || current.moreError || current.capped) {
          return
        }
        if (current.items.length >= minItems || !current.next) return
        const before = current.items.length
        const cursorBefore = current.next
        await get().loadMoreCommunity(scope)
        const after = get().communityPages[key]
        if (
          !after ||
          (communityReads.get(key) ?? 0) !== startId ||
          after.moreError ||
          !after.next
        ) {
          return
        }
        if (after.items.length <= before && after.next === cursorBefore) {
          markCapped()
          return
        }
      }
      if ((communityReads.get(key) ?? 0) !== startId) return
      const final = get().communityPages[key]
      if (
        final &&
        !final.loading &&
        !final.error &&
        !final.moreError &&
        final.next &&
        final.items.length < minItems
      ) {
        markCapped()
      }
    },
    clearCommunitySearch() {
      activeSearchQuery = null
      // Counts only go up, so a read still on its way never matches one made after this.
      for (const [key, id] of communityReads) {
        if (!key.endsWith('\0')) communityReads.set(key, id + 1)
      }
      const pages = get().communityPages
      const kept = Object.fromEntries(Object.entries(pages).filter(([key]) => key.endsWith('\0')))
      if (Object.keys(kept).length === Object.keys(pages).length) return
      set({ communityPages: kept })
    },
    async loadFeatured(refresh = false) {
      if (get().featuredPicks !== null && !refresh) return
      try {
        const picks = await request('market.communityFeatured', {
          textOnly: true,
          ...(refresh ? { refresh } : {}),
        })
        set({ featuredPicks: withWorkflowTexts(picks, get().workflowTexts) })
        void get().readWorkflowTexts(picks)
      } catch {
        set({ featuredPicks: get().featuredPicks ?? [] })
      }
    },
    async readWorkflowTexts(items) {
      const known = get().workflowTexts
      const wanted = items.flatMap(({ id, kind, version, locales }) =>
        kind === 'workflow' &&
        version !== null &&
        lacksAuthorText(locales) &&
        known[id]?.version !== version &&
        !textsInFlight.has(id)
          ? [{ id, version }]
          : [],
      )
      for (let at = 0; at < wanted.length; at += COMMUNITY_TEXTS_MAX) {
        const asked = wanted.slice(at, at + COMMUNITY_TEXTS_MAX)
        for (const { id } of asked) textsInFlight.add(id)
        try {
          const found = await request('market.communityTexts', { items: asked })
          const read: WorkflowTexts = {}
          for (const { id, version } of asked) {
            if (found[id]) read[id] = { version, locales: found[id] }
          }
          if (Object.keys(read).length === 0) continue
          set((s) => ({
            workflowTexts: { ...s.workflowTexts, ...read },
            featuredPicks: s.featuredPicks && withWorkflowTexts(s.featuredPicks, read),
            communityPages: Object.fromEntries(
              Object.entries(s.communityPages).map(([key, pages]) => {
                const named = withWorkflowTexts(pages.items, read)
                return [key, named === pages.items ? pages : { ...pages, items: named }]
              }),
            ),
          }))
        } catch {
          // An older host has put these texts in the rows itself.
          return
        } finally {
          for (const { id } of asked) textsInFlight.delete(id)
        }
      }
    },

    async loadCommunityListing(id, refresh = false) {
      const known = get().communityListings[id]
      if (known && !refresh && (known.listing || !known.error)) return
      const read = (listingReads.get(id) ?? 0) + 1
      listingReads.set(id, read)
      const put = (state: CommunityListingState) =>
        set((s) => ({ communityListings: { ...s.communityListings, [id]: state } }))
      if (!known?.listing) put({ listing: null, error: null })
      try {
        const listing = await request('market.communityListing', { id, textOnly: true })
        if (listingReads.get(id) === read) put({ listing, error: null })
      } catch (e) {
        if (listingReads.get(id) === read) {
          put({
            listing: get().communityListings[id]?.listing ?? known?.listing ?? null,
            error: errorMessage(e),
          })
        }
      }
    },
    async loadCommunityInstalled(refresh = false) {
      const id = ++installedRead
      try {
        const installed = await request('market.communityInstalled', refresh ? { refresh } : {})
        if (id !== installedRead) return
        const now = Date.now()
        set((s) => ({
          communityInstalled: installed,
          lastCheckedAt: refresh || s.lastCheckedAt === null ? now : s.lastCheckedAt,
        }))
        installedAt = now
      } catch (e) {
        // The rows then show no update; the reason goes to the console.
        console.warn(`Could not read what came from the Kettu Marketplace: ${errorMessage(e)}`)
      }
    },
    async loadSkills(refresh = false, cached = false) {
      const id = ++skillsRead
      set({ skillsLoading: true, skillsError: null })
      try {
        let skills = await request('market.skills', params(false, cached || refresh))
        // A host that reads no repository on its own reads them all again.
        if (refresh && !skills.repositories)
          skills = await request('market.skills', params(true, false))
        if (id !== skillsRead) return
        const again = refresh && !!skills.repositories
        set({ skills, skillsLoading: again || !!skills.stale })
        retrySkillsLater(get)
        if (!again && !skills.stale) {
          readAt.skills = Date.now()
          return
        }
        // Each repository is listed as soon as it is read, instead of once the slowest is.
        const behind = skills.repositories?.filter((r) => again || !r.read || r.stale)
        if (!behind) {
          void get().loadSkills()
          return
        }
        // As many at once as the host reads, so none waits for its turn past the request's time.
        const queue = [...behind]
        const next = async (): Promise<void> => {
          for (let r = queue.shift(); r && id === skillsRead; r = queue.shift()) {
            await get().loadSkillRepository(r.id, again)
          }
        }
        await Promise.all(Array.from({ length: REPOSITORIES_AT_ONCE }, next))
        if (id !== skillsRead) return
        set({ skillsLoading: false })
        readAt.skills = Date.now()
      } catch (e) {
        if (id === skillsRead) set({ skillsError: errorMessage(e), skillsLoading: false })
      }
    },
    async loadSkillRepository(repositoryId, refresh = false) {
      const read = (skillRepoReads.get(repositoryId) ?? 0) + 1
      skillRepoReads.set(repositoryId, read)
      const skillsVersion = skillsRead
      let result: MarketSkillRepository
      try {
        result = await request('market.skillRepository', {
          id: repositoryId,
          ...(refresh && { refresh }),
        })
      } catch (e) {
        if (skillRepoReads.get(repositoryId) !== read || skillsVersion !== skillsRead) return
        const shown = get().skills?.repositories?.find((r) => r.id === repositoryId)
        if (!shown) return
        result = {
          repository: { ...shown, error: errorMessage(e) },
          skills: (get().skills?.catalog ?? []).filter((s) => s.id.startsWith(`${repositoryId}:`)),
        }
      }
      if (skillRepoReads.get(repositoryId) !== read || skillsVersion !== skillsRead) return
      const skills = get().skills
      if (!skills) return
      set({ skills: withRepository(skills, result) })
      if (result.repository.retryAt !== undefined) retrySkillsLater(get)
    },
    async checkSkillUpdates(ids) {
      const read = ++skillUpdatesRead
      const isFull = !ids?.length
      skillUpdatesInFlight++
      set({ skillUpdatesLoading: true })
      let settled = false
      try {
        const res = await request('market.checkSkillUpdates', isFull ? {} : { ids })
        skillUpdatesInFlight = Math.max(0, skillUpdatesInFlight - 1)
        settled = true
        const done = skillUpdatesInFlight === 0
        if (read < fullSkillUpdatesRead) {
          if (done) set({ skillUpdatesLoading: false })
          return
        }
        const now = Date.now()
        if (isFull) {
          fullSkillUpdatesRead = read
          skillUpdatesAt = now
        }
        set((s) => {
          let next: Record<string, SkillUpdateInfo> | null = null
          let hasFreshEntry = isFull
          const ensureNext = () => (next ??= { ...s.skillUpdates })
          for (const [skillId, info] of Object.entries(res.updates)) {
            if ((skillUpdateVersions.get(skillId) ?? 0) > read) continue
            skillUpdateVersions.set(skillId, read)
            hasFreshEntry = true
            ensureNext()[skillId] = info
          }
          if (isFull) {
            for (const skillId of Object.keys(s.skillUpdates)) {
              if (!(skillId in res.updates) && (skillUpdateVersions.get(skillId) ?? 0) <= read) {
                skillUpdateVersions.set(skillId, read)
                delete ensureNext()[skillId]
              }
            }
          } else {
            for (const skillId of ids) {
              if (!(skillId in res.updates) && (skillUpdateVersions.get(skillId) ?? 0) <= read) {
                skillUpdateVersions.set(skillId, read)
                hasFreshEntry = true
                if (skillId in s.skillUpdates) delete ensureNext()[skillId]
              }
            }
          }
          if (!next && !hasFreshEntry) {
            return done ? { skillUpdatesLoading: false } : s
          }
          return {
            ...(next ? { skillUpdates: next } : {}),
            ...(done ? { skillUpdatesLoading: false } : {}),
            ...(hasFreshEntry
              ? { lastCheckedAt: s.lastCheckedAt === null ? now : Math.max(s.lastCheckedAt, now) }
              : {}),
          }
        })
      } catch {
        // Leave existing update entries intact when the check fails.
      } finally {
        if (!settled) {
          skillUpdatesInFlight = Math.max(0, skillUpdatesInFlight - 1)
          if (skillUpdatesInFlight === 0) set({ skillUpdatesLoading: false })
        }
      }
    },
    async loadLocalSkillSources(ids) {
      const read = ++localSourcesRead
      try {
        const { sources } = await request('market.localSkillSources', ids ? { ids } : {})
        set((s) => {
          const next = { ...s.localSkillSources }
          for (const id of new Set(ids ?? [...Object.keys(next), ...Object.keys(sources)])) {
            if ((localSourceVersions.get(id) ?? 0) > read) continue
            localSourceVersions.set(id, read)
            const source = sources[id]
            if (source) next[id] = source
            else delete next[id]
          }
          return { localSkillSources: next }
        })
      } catch {
        // A host too old to compare shows nothing of it.
      }
    },
    markLocalSkillsSynced(ids) {
      if (ids.length === 0) return
      const version = ++localSourcesRead
      set((s) => {
        const next = { ...s.localSkillSources }
        for (const id of ids) {
          localSourceVersions.set(id, version)
          next[id] = { state: 'same' }
        }
        return { localSkillSources: next }
      })
    },
    clearSkillUpdate(skillId) {
      const version = ++skillUpdatesRead
      skillUpdateVersions.set(skillId, version)
      set((s) => {
        if (!(skillId in s.skillUpdates)) return s
        const next = { ...s.skillUpdates }
        delete next[skillId]
        return { skillUpdates: next }
      })
    },
    async loadSkillUsage() {
      const read = ++skillUsageRead
      auxInFlight.add('skillUsage')
      try {
        const res = await request('market.skillUsage', undefined)
        if (read === skillUsageRead) {
          auxReadAt.skillUsage = Date.now()
          set({
            skillUsage: { trackedSince: res.trackedSince, usage: res.usage },
            recentSkillUpdates: res.recentUpdates ?? [],
          })
        }
      } catch {
        // Older remote hosts may not expose `market.skillUsage`; fall back cleanly.
      } finally {
        if (read === skillUsageRead) auxInFlight.delete('skillUsage')
      }
    },
    async checkAllUpdates(options) {
      if (get().checkingUpdates) return
      set({ checkingUpdates: true })
      try {
        const pluginsId = ++pluginsRead
        const tasks: Promise<unknown>[] = [
          request('plugins.checkUpdates', {})
            .then(({ plugins }) => {
              if (pluginsId === pluginsRead) set({ plugins, pluginsError: null })
            })
            .catch(() => undefined),
          get().loadCommunityInstalled(true),
        ]
        if (options?.hasSkills !== false) {
          tasks.push(get().checkSkillUpdates(), get().loadLocalSkillSources())
        }
        tasks.push(get().loadSkillUsage())
        if (options?.checkNative) {
          tasks.push(options.checkNative().catch(() => undefined))
        }
        await Promise.allSettled(tasks)
        set({ lastCheckedAt: Date.now() })
      } finally {
        set({ checkingUpdates: false })
      }
    },
    async loadCommandsAndRoles() {
      const read = ++commandsAndRolesRead
      auxInFlight.add('commandsAndRoles')
      if (get().commandsAndRoles === null) set({ commandsAndRolesLoading: true })
      try {
        const commandsAndRoles = await request('market.commandsAndRoles', undefined)
        if (read === commandsAndRolesRead) {
          auxReadAt.commandsAndRoles = Date.now()
          set({ commandsAndRoles, commandsAndRolesLoading: false })
        }
      } catch {
        if (read === commandsAndRolesRead) set({ commandsAndRolesLoading: false })
      } finally {
        if (read === commandsAndRolesRead) auxInFlight.delete('commandsAndRoles')
      }
    },
    async loadBuiltinSkills() {
      const read = ++builtinSkillsRead
      try {
        const res = await request('market.builtinSkills', undefined)
        if (read === builtinSkillsRead) set({ builtinSkills: res.skills })
      } catch {
        // Fall back silently on older hosts where this method is unavailable.
      }
    },
  }))
}

export const useMarketplaceStore = createMarketplaceStore(host, (patch) =>
  window.kettu.marketplace.setKeys(patch),
)

/** Marks an install or change as under way, or done. */
export function setBusy(store: MarketplaceStoreHook, key: string, busy: boolean): void {
  store.setState((s) => ({
    busy: busy ? [...s.busy.filter((x) => x !== key), key] : s.busy.filter((x) => x !== key),
    ...(key in s.skillProgress && {
      skillProgress: Object.fromEntries(
        Object.entries(s.skillProgress).filter(([item]) => item !== key),
      ),
    }),
    ...(key in s.pluginProgress && {
      pluginProgress: Object.fromEntries(
        Object.entries(s.pluginProgress).filter(([item]) => item !== key),
      ),
    }),
  }))
}

/** The host read more files of a skill, which shows while this window installs it. */
export function skillProgressed(
  { id, done, total }: { id: string; done: number; total: number },
  store: MarketplaceStoreHook = useMarketplaceStore,
): void {
  const key = busyKey('skill', id)
  if (!store.getState().busy.includes(key)) return
  store.setState((s) => ({ skillProgress: { ...s.skillProgress, [key]: { done, total } } }))
}

/** The host read more files of a Marketplace plugin, shown while this window inspects it. */
export function pluginProgressed(
  { id, done, total }: { id: string; done: number; total: number },
  store: MarketplaceStoreHook = useMarketplaceStore,
): void {
  const key = busyKey('plugin', `kettu:${id}`)
  if (!store.getState().busy.includes(key)) return
  store.setState((s) => ({ pluginProgress: { ...s.pluginProgress, [key]: { done, total } } }))
}

/** The host says the keys changed: a page that read them reads them again. */
export function marketKeysChanged(store: MarketplaceStoreHook = useMarketplaceStore): void {
  const state = store.getState()
  if (state.keys !== null) void state.loadKeys()
}

/** The host says a plugin changed: read them again so badges and rows stay current. */
export function marketPluginsChanged(store: MarketplaceStoreHook = useMarketplaceStore): void {
  void store.getState().loadPlugins()
}

/** Shows a Connect's progress; null ends it. */
export function setConnectFlow(
  store: MarketplaceStoreHook,
  serverId: string,
  flow: ConnectFlow | null,
): void {
  store.setState((s) => {
    const connecting = { ...s.connecting }
    if (flow) connecting[serverId] = flow
    else delete connecting[serverId]
    return { connecting }
  })
}

// The Connects waiting for how their sign-in ends, by login id, and the ends that came before
// their Connect learned its id. Login ids are random, so every host's share one map.
const loginWaiters = new Map<string, (event: ConnectionEvent) => void>()
const earlyEnds = new Map<string, ConnectionEvent>()
const EARLY_ENDS_KEPT = 20

/** How the sign-in `loginId` ends, or null after `timeoutMs`. */
export function waitForLogin(loginId: string, timeoutMs: number): Promise<ConnectionEvent | null> {
  const early = earlyEnds.get(loginId)
  if (early) {
    earlyEnds.delete(loginId)
    return Promise.resolve(early)
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      loginWaiters.delete(loginId)
      resolve(null)
    }, timeoutMs)
    loginWaiters.set(loginId, (event) => {
      clearTimeout(timer)
      loginWaiters.delete(loginId)
      resolve(event)
    })
  })
}

/** A server's sign-in changed: its state shows at once, and a Connect waiting for it ends. */
export function marketConnectionChanged(
  event: ConnectionEvent,
  store: MarketplaceStoreHook = useMarketplaceStore,
): void {
  store.getState().putConnection(event.serverId, event.connection)
  if (!event.loginId) return
  const waiter = loginWaiters.get(event.loginId)
  if (waiter) return waiter(event)
  earlyEnds.set(event.loginId, event)
  if (earlyEnds.size > EARLY_ENDS_KEPT) earlyEnds.delete(earlyEnds.keys().next().value!)
}
