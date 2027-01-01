import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { ArchivedSessionItem, ConversationHit, SessionSummary } from '@shared/agent-host'
import { runRestartOption, useRestartOption } from '@renderer/features/sidebar/restart-model'
import { focusedPane } from '@renderer/features/split/layout'
import { useViewStore } from '@renderer/stores/view'
import {
  botHandleTag,
  buildBotSearchHaystack,
  buildSessionSearchText,
  buildTaskSearchHaystack,
  HostSearchController,
  isProjectSearchable,
  isSessionSearchable,
  isTaskSearchable,
  matchesSearchWords,
  normalizeSearchSnippet,
  projectHostSearchSnapshot,
  type HostSearchFailure,
} from '@shared/global-search'
import { isBotWorkProjectVisible } from '@shared/bots'
import { foldBulk, queryWords } from '@shared/search-fold'
import { LEGACY_OFFICIAL } from '@shared/workflow'
import { artifactModifiedAt } from '@shared/artifacts'
import { artifactKind } from '@renderer/features/artifacts/model'
import { settingRow } from '@renderer/features/marketplace/plugin-model'
import { workflowDescription, workflowName } from '@renderer/features/marketplace/workflow-model'
import { languageText, surfaceTitle } from '@renderer/features/plugin-views/plugin-text'
import { scheduleWords } from '@renderer/features/routines/model'
import { projectNameHints } from '@renderer/features/session/project-names'
import { shortcutList, type ShortcutAction } from '@renderer/features/shell/shortcuts'
import { basename, dirname, shortAgo } from '@renderer/lib/format'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { i18n, useHasEnglish } from '@renderer/lib/i18n'
import { isWeb } from '@renderer/lib/platform'
import { useWindowArtifacts } from '@renderer/features/artifacts/window-artifacts'
import { useShownRoutines } from '@renderer/features/routines/window-routines'
import { artifactHost, errorMessage, hostAt, routineHost } from '@renderer/lib/host'
import { hostSupportsArchivedLazy, useArchivedStatsStore } from '@renderer/stores/archived-sessions'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostsStore, useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { useWebHostStore } from '@renderer/stores/web-host'
import {
  loadPluginSurfaces,
  usePluginSurfacesStore,
  type PluginSettingsSurface,
} from '@renderer/stores/plugin-surfaces'
import {
  findProjectForPath,
  findProjectForSession,
  isProjectArchived,
  isSessionInArchivedProject,
  projectFolders,
  useProjectsStore,
} from '@renderer/stores/projects'
import { isProjectRepository } from '@renderer/stores/project-repos'
import {
  hostOfSession,
  sessionArchived,
  sessionTitle,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { sidebarPageForSearchAction } from '@shared/sidebar-nav-hidden'
import { useMissingSearchActions } from '@renderer/features/slots/own-slots'
import { useSlotHosts } from '@renderer/features/slots/use-slot-hosts'
import { useGitHubStarStore } from '@renderer/stores/github-star'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  useHostName,
  useNamesHosts,
  useShowsHost,
  useWindowHost,
  useWindowHosts,
} from '@renderer/stores/window-host'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { SETTINGS_SECTIONS } from '@shared/settings-catalog'
import type { GitMenuAction, GitMenuState } from '@shared/git-menu'
import { runGitMenuAction, useFrontGitMenuSnapshot } from '@renderer/features/git/git-menu'
import { haystackOf, SEARCH_ACTIONS, type SearchAction, type SearchEntry } from './search-model'
import { isSettled } from '@shared/session-organization'
import { useStatusGrouping } from '@renderer/features/sidebar/status/status-prefs'

const ACTION_SHORTCUT: Partial<Record<SearchAction, ShortcutAction>> = {
  newSession: 'newSession',
  openProject: 'openProject',
  openSettings: 'settings',
  showShortcuts: 'showShortcuts',
  toggleSidebar: 'toggleSidebar',
  gitCommit: 'gitCommit',
  gitCommitAndPush: 'gitCommitAndPush',
  gitNextChange: 'gitNextChange',
  gitPreviousChange: 'gitPreviousChange',
}

const GIT_SEARCH_ACTION: Partial<Record<SearchAction, GitMenuAction>> = {
  gitCommit: 'commit',
  gitCommitAndPush: 'commitAndPush',
  gitFetch: 'fetch',
  gitPull: 'pull',
  gitPush: 'push',
  gitSwitchBranch: 'switchBranch',
  gitNewBranch: 'newBranch',
  gitNextChange: 'nextChange',
  gitPreviousChange: 'previousChange',
  gitInit: 'init',
}

function gitSearchActionTitle(
  action: GitMenuAction,
  state: GitMenuState,
  translate: (key: string, options?: Record<string, unknown>) => string,
): string {
  switch (action) {
    case 'commit':
      return translate('search.action.gitCommit')
    case 'commitAndPush':
      return translate('search.action.gitCommitAndPush')
    case 'fetch':
      return translate('search.action.gitFetch')
    case 'pull':
      return state.pullCount > 0
        ? translate('search.action.gitPullCount', { count: state.pullCount })
        : translate('search.action.gitPull')
    case 'push':
      if (state.pushKind === 'publishRepo') return translate('search.action.gitPublishRepo')
      if (state.pushKind === 'publishBranch') return translate('search.action.gitPublishBranch')
      return state.pushCount > 0
        ? translate('search.action.gitPushCount', { count: state.pushCount })
        : translate('search.action.gitPush')
    case 'switchBranch':
      return translate('search.action.gitSwitchBranch')
    case 'newBranch':
      return translate('search.action.gitNewBranch')
    case 'nextChange':
      return translate('search.action.gitNextChange')
    case 'previousChange':
      return translate('search.action.gitPreviousChange')
    case 'init':
      return translate('search.action.gitInit')
  }
}

/**
 * The one rule for which sessions Search shows, whether found by title or by what was said, and in
 * every count: no subagents, no private Bot work, no prepared or missing sessions, and nothing
 * archived unless `includeArchived` is on. Null for a session it leaves out. `knownArchived` is for
 * one its host lists as archived.
 */
function useSessionRule(): (
  summary: SessionSummary,
  includeArchived: boolean,
  knownArchived?: boolean,
) => { archived: boolean } | null {
  const byId = useSessionsStore((s) => s.byId)
  const botsById = useBotsStore((s) => s.byId)
  const projects = useProjectsStore(useShallow((s) => s.projects))
  const shows = useShowsHost()
  return useCallback(
    (summary, includeArchived, knownArchived = false) => {
      if (summary.side || !shows(hostOfSession(summary))) return null
      const archived =
        knownArchived ||
        sessionArchived(byId, summary.id) ||
        isSessionInArchivedProject(summary, projects)
      const searchable = isSessionSearchable({
        origin: summary.origin,
        bot: summary.bot,
        botConfig: summary.bot?.botId ? botsById[summary.bot.botId] : undefined,
        prepared: summary.prepared,
        missing: summary.missing,
        empty: summary.empty,
        archived,
        includeArchived,
      })
      return searchable ? { archived } : null
    },
    [byId, botsById, projects, shows],
  )
}

/** Everything Search can find, across the window's stores. */
export function useSearchEntries(options?: {
  includeArchived?: boolean
  lazyArchived?: readonly ArchivedSessionItem[]
}): SearchEntry[] {
  const includeArchived = options?.includeArchived === true
  const lazyArchived = options?.lazyArchived ?? NO_ITEMS
  const sessions = useSessionEntries(includeArchived ? 'all' : 'active', lazyArchived)
  const bots = useBotEntries()
  const tasks = useTaskEntries()
  const workflows = useWorkflowEntries()
  const artifacts = useArtifactEntries()
  const routines = useRoutineEntries()
  const projects = useProjectEntries(includeArchived)
  const actions = useActionEntries()
  const pluginActions = usePluginActionEntries()
  const sections = useSectionEntries()
  const pluginSettings = usePluginSettingEntries()
  return useMemo(
    () => [
      ...sessions,
      ...bots,
      ...tasks,
      ...workflows,
      ...artifacts,
      ...routines,
      ...projects,
      ...actions,
      ...pluginActions,
      ...sections,
      ...pluginSettings,
    ],
    [
      sessions,
      bots,
      tasks,
      workflows,
      artifacts,
      routines,
      projects,
      actions,
      pluginActions,
      sections,
      pluginSettings,
    ],
  )
}

/**
 * A project's name by its path, with the parent folders that tell it from another of the same name
 * in brackets, and "No project" for the scratch folders.
 */
function useProjectName(): (path: string | null, owner?: string) => string {
  const { t } = useTranslation('sidebar')
  const projects = useProjectsStore(useShallow((s) => s.projects))
  const noProject = t('project.noProject')
  return useMemo(() => {
    const hints = projectNameHints(projects)
    return (path, owner) => {
      if (path === null) return noProject
      const project =
        findProjectForPath(projects, path) ??
        (owner ? projects.find((item) => item.path === owner) : undefined)
      const name = project?.name ?? basename(hostPath(path))
      const hint = project ? hints.get(project.path) : undefined
      return hint ? `${name} (${hint})` : name
    }
  }, [projects, noProject])
}

/** A session's project, host and branch as a row names them, the host only when hosts are mixed. */
function useSessionLine(): (summary: SessionSummary) => {
  title: string
  project: string
  host: string | null
  meta: string
} {
  const { t } = useTranslation('sidebar')
  const projectName = useProjectName()
  const others = useOtherHosts()
  const thisComputer = useLocalHostLabel(t('hosts.thisComputer'))
  const unknown = t('hosts.unknown')
  const only = useOnlyHost()
  return useMemo(() => {
    const hostName = (id: string | null) =>
      id === null ? thisComputer : (others.find((host) => host.id === id)?.name ?? unknown)
    return (summary) => {
      const project = projectName(
        summary.scratch ? null : summary.projectPath,
        summary.projectOwner,
      )
      const host = others.length > 0 && only === undefined ? hostName(hostOfSession(summary)) : null
      const meta = [project, host, summary.branch].filter(Boolean).join(' · ')
      return { title: sessionTitle(summary), project, host, meta }
    }
  }, [projectName, others, thisComputer, unknown, only])
}

const ARCHIVED_SEARCH_DEBOUNCE_MS = 120
const ARCHIVED_SEARCH_SLOW_MS = 150
const ARCHIVED_SEARCH_WAITING_MS = 1_500
const ARCHIVED_SEARCH_LIMIT = 100
const NO_ITEMS: readonly ArchivedSessionItem[] = []
const NO_ENTRIES: SearchEntry[] = []

export interface LazyArchivedSessions {
  items: readonly ArchivedSessionItem[]
  loading: boolean
  slow: boolean
  waiting: (string | null)[]
  failures: HostSearchFailure[]
  retry: () => void
}

/** Reachable shown hosts that support capability-gated lazy archived session RPCs. */
function useArchivedLazyHostIds(): (string | null)[] {
  const windowHostIds = useWindowHosts()
  const remoteHosts = useHostsStore((s) => s.status?.hosts)
  const webConn = useWebHostStore((s) => s.host?.connection)
  return useMemo(() => {
    void remoteHosts
    void webConn
    return windowHostIds.filter((hostId) => hostSupportsArchivedLazy(hostId))
  }, [windowHostIds, remoteHosts, webConn])
}

/**
 * Strips query words that match a host's display name (when multiple hosts are shown) so
 * server-side `sessions.listArchived` does not reject matches solely on a host-name token.
 */
function hostScopedQuery(rawQuery: string, hostLabel: string | null): string | undefined {
  const words = queryWords(rawQuery)
  if (words.length === 0) return undefined
  if (!hostLabel) return words.join(' ')
  const hostTokens = queryWords(foldBulk(hostLabel))
  const remaining = words.filter(
    (word) =>
      !hostTokens.some((token) => token === word || (word.length >= 3 && token.startsWith(word))),
  )
  return remaining.length > 0 ? remaining.join(' ') : undefined
}

export function useLazyArchivedSessions(
  includeArchived: boolean,
  query: string,
): LazyArchivedSessions {
  const { t } = useTranslation('sidebar')
  const lazyHosts = useArchivedLazyHostIds()
  const others = useOtherHosts()
  const only = useOnlyHost()
  const statsVersion = useArchivedStatsStore((s) => s.version)
  const thisComputer = useLocalHostLabel(t('hosts.thisComputer'))
  const unknown = t('hosts.unknown')
  const [controller] = useState(
    () =>
      new HostSearchController<ArchivedSessionItem[]>({
        slowMs: ARCHIVED_SEARCH_SLOW_MS,
        waitingMs: ARCHIVED_SEARCH_WAITING_MS,
      }),
  )
  const prevRef = useRef({ active: false, trimmed: '' })
  const hostsKey = lazyHosts.map((id) => id ?? '').join('\0')
  const versionKey = lazyHosts.map((id) => statsVersion[id ?? ''] ?? 0).join(',')
  const trimmed = query.trim()
  const active = includeArchived && lazyHosts.length > 0
  const contextKey = `${hostsKey}\0${versionKey}\0${trimmed}`

  useEffect(() => {
    const prev = prevRef.current
    const debounceMs =
      !active || trimmed === '' || !prev.active || prev.trimmed === trimmed
        ? 0
        : ARCHIVED_SEARCH_DEBOUNCE_MS
    prevRef.current = { active, trimmed: active ? trimmed : '' }
    const mixedHosts = others.length > 0 && only === undefined
    const labelFor = (hostId: string | null): string | null => {
      if (!mixedHosts) return null
      return hostId === null
        ? thisComputer
        : (others.find((host) => host.id === hostId)?.name ?? unknown)
    }
    const hostsSnapshot = [...lazyHosts]
    controller.sync({
      active,
      contextKey,
      debounceMs,
      planHosts: () => ({ hosts: hostsSnapshot, away: [] }),
      fetchHost: (hostId) => {
        const scopedQuery = hostScopedQuery(trimmed, labelFor(hostId))
        return hostAt(hostId, 'sessions.listArchived', {
          limit: ARCHIVED_SEARCH_LIMIT,
          includeDescendants: true,
          ...(scopedQuery ? { query: scopedQuery } : {}),
        }).then((page) => ({ result: page.items }))
      },
      formatError: errorMessage,
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- hostsKey/versionKey track stable host lists and stats changes
  }, [
    controller,
    active,
    trimmed,
    hostsKey,
    versionKey,
    contextKey,
    others,
    only,
    thisComputer,
    unknown,
  ])

  useEffect(
    () => () => {
      prevRef.current = { active: false, trimmed: '' }
      controller.stop()
    },
    [controller],
  )

  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const view = projectHostSearchSnapshot(snapshot, { active, contextKey })
  const items = useMemo(() => view.results.flat(), [view.results])

  return {
    items: active ? items : NO_ITEMS,
    loading: view.searching,
    slow: view.slow,
    waiting: view.waiting,
    failures: view.failures,
    retry: controller.retry,
  }
}

/**
 * The title of a sub-session's parent, `fromHost` being what the host said it is. Private Bot work
 * is not named.
 */
function useParentTitle(): (summary: SessionSummary, fromHost: string | null) => string | null {
  const byId = useSessionsStore((s) => s.byId)
  const botsById = useBotsStore((s) => s.byId)
  return useCallback(
    (summary, fromHost) => {
      const parent = summary.parentId ? byId[summary.parentId] : undefined
      if (!parent) return fromHost
      const bot = parent.bot?.botId ? botsById[parent.bot.botId] : undefined
      if (parent.origin === 'bot_work' && !isBotWorkProjectVisible(parent, bot)) return null
      return sessionTitle(parent)
    },
    [byId, botsById],
  )
}

interface CachedSessionSearchEntry {
  lineOf: ReturnType<typeof useSessionLine>
  archived: boolean
  parentTitle: string | null
  trailing: string
  entry: SearchEntry
}

const sessionEntryCache = new WeakMap<SessionSummary, CachedSessionSearchEntry>()

/** The sessions of the window and those hosts sent on demand; `none` spares the work. */
function useSessionEntries(
  which: 'active' | 'archived' | 'all' | 'none',
  lazyArchived: readonly ArchivedSessionItem[],
): SearchEntry[] {
  const { t } = useTranslation('sidebar')
  const byId = useSessionsStore((s) => s.byId)
  const lineOf = useSessionLine()
  const ruleOf = useSessionRule()
  const parentTitleOf = useParentTitle()
  const byStatus = useStatusGrouping()

  return useMemo(() => {
    if (which === 'none') return NO_ENTRIES
    const includeArchived = which !== 'active'
    const archivedTag = t('search.archivedTag')
    const settledTag = t('status.tag')
    const out: SearchEntry[] = []
    const seen = new Set<string>()
    const hostParents = new Map(lazyArchived.map((item) => [item.summary.id, item.parentTitle]))
    const pushSummary = (summary: SessionSummary, knownArchived: boolean) => {
      if (seen.has(summary.id)) return
      const shown = ruleOf(summary, includeArchived, knownArchived)
      if (!shown) return
      seen.add(summary.id)
      const { archived } = shown
      if (which === 'archived' && !archived) return
      const parentTitle = archived
        ? parentTitleOf(summary, hostParents.get(summary.id) ?? null)
        : null
      const age = shortAgo(summary.updatedAt)
      const tag = archived ? archivedTag : byStatus && isSettled(summary) ? settledTag : null
      const trailing = tag ? `${tag} \u00b7 ${age}` : age
      const cached = sessionEntryCache.get(summary)
      if (
        cached &&
        cached.lineOf === lineOf &&
        cached.archived === archived &&
        cached.parentTitle === parentTitle
      ) {
        if (cached.trailing === trailing) {
          out.push(cached.entry)
          return
        }
        const refreshed: SearchEntry = { ...cached.entry, trailing }
        sessionEntryCache.set(summary, { ...cached, trailing, entry: refreshed })
        out.push(refreshed)
        return
      }
      const { title, project, host, meta } = lineOf(summary)
      const entry: SearchEntry = {
        kind: 'session',
        key: `session:${summary.id}`,
        title,
        meta,
        trailing,
        ...buildSessionSearchText({
          title,
          project,
          host,
          branch: summary.branch,
          description: summary.description,
          archived: archived ? { parentTitle, bot: summary.bot } : null,
        }),
        primary: haystackOf(title),
        at: summary.updatedAt,
        sessionId: summary.id,
        projectPath: summary.projectPath,
        agentId: summary.agentId,
        hostId: hostOfSession(summary),
        ...(archived ? { archived: true, summary } : {}),
      }
      sessionEntryCache.set(summary, { lineOf, archived, parentTitle, trailing, entry })
      out.push(entry)
    }
    for (const summary of Object.values(byId)) pushSummary(summary, false)
    if (includeArchived) {
      for (const { summary } of lazyArchived) pushSummary(summary, true)
    }
    return out
  }, [which, byId, lazyArchived, lineOf, ruleOf, parentTitleOf, t, byStatus])
}

/**
 * Counts archived sessions matching `query` while the archived filter is off, so an empty search
 * result can offer a direct one-click toggle into archived history. It reads the page of each host
 * that the list then shows, rather than the host's total, which holds private Bot work too.
 */
export function useArchivedSessionMatchCount(query: string, enabled: boolean): number {
  const { t } = useTranslation('sidebar')
  const lazyHosts = useArchivedLazyHostIds()
  const others = useOtherHosts()
  const only = useOnlyHost()
  const thisComputer = useLocalHostLabel(t('hosts.thisComputer'))
  const unknown = t('hosts.unknown')
  const [lazyState, setLazyState] = useState<{
    key: string
    items: readonly ArchivedSessionItem[]
  }>({ key: '', items: NO_ITEMS })
  const hostsKey = lazyHosts.map((id) => id ?? '').join('\0')
  const trimmed = query.trim()
  const countKey = `${hostsKey}\0${trimmed}`

  useEffect(() => {
    const words = queryWords(trimmed)
    if (!enabled || words.length === 0 || lazyHosts.length === 0) return
    let cancelled = false
    const timer = setTimeout(() => {
      const mixedHosts = others.length > 0 && only === undefined
      const labelFor = (hostId: string | null): string | null => {
        if (!mixedHosts) return null
        return hostId === null
          ? thisComputer
          : (others.find((host) => host.id === hostId)?.name ?? unknown)
      }
      void Promise.all(
        lazyHosts.map((hostId) => {
          const scopedQuery = hostScopedQuery(trimmed, labelFor(hostId))
          return hostAt(hostId, 'sessions.listArchived', {
            limit: ARCHIVED_SEARCH_LIMIT,
            includeDescendants: true,
            ...(scopedQuery ? { query: scopedQuery } : {}),
          })
            .then((page) => page.items)
            .catch(() => NO_ITEMS)
        }),
      ).then((pages) => {
        if (!cancelled) setLazyState({ key: countKey, items: pages.flat() })
      })
    }, ARCHIVED_SEARCH_DEBOUNCE_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- hostsKey tracks the stable host list
  }, [enabled, trimmed, hostsKey, countKey, others, only, thisComputer, unknown])

  const entries = useSessionEntries(
    enabled ? 'archived' : 'none',
    lazyState.key === countKey ? lazyState.items : NO_ITEMS,
  )
  return useMemo(() => {
    const words = queryWords(query)
    if (words.length === 0) return 0
    return entries.filter((entry) => matchesSearchWords(entry.haystack, words)).length
  }, [entries, query])
}

/** Created Bots across shown hosts, matched by name, @handle, bio/description and host. */
function useBotEntries(): SearchEntry[] {
  const { t } = useTranslation('bots')
  const byId = useBotsStore((s) => s.byId)
  const homes = useBotsStore((s) => s.homes)
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const only = useOnlyHost()
  const shows = useShowsHost()
  const named = namesHosts && only === undefined

  return useMemo(() => {
    return Object.values(byId)
      .filter((bot) => shows(homes[bot.id] ?? null))
      .map((bot): SearchEntry => {
        const hostId = homes[bot.id] ?? null
        const host = named ? hostName(hostId) : null
        const handleTag = botHandleTag(bot.handle)
        const rawHandle = handleTag ? handleTag.slice(1) : null
        const bio = normalizeSearchSnippet(bot.description)
        const title = bot.name.trim() || handleTag || bot.id
        const meta = [handleTag, host, bio].filter(Boolean).join(' · ') || null
        const trailing = bot.paused
          ? t('status.paused')
          : bot.needsYouCount > 0 || bot.status === 'needs_you'
            ? t('sidebar.line.needsYou')
            : bot.status === 'running' || bot.activeCount > 0
              ? t('status.running')
              : bot.lastActivityAt
                ? shortAgo(bot.lastActivityAt)
                : null
        const exactTerms = [title, handleTag, rawHandle]
          .filter((term): term is string => Boolean(term))
          .map((term) => haystackOf(term))
        return {
          kind: 'bot',
          key: `bot:${bot.id}`,
          title,
          meta,
          trailing,
          haystack: buildBotSearchHaystack({
            name: bot.name,
            handle: bot.handle,
            description: bio,
            host,
          }),
          primary: haystackOf(title, handleTag, rawHandle),
          exactTerms,
          at: bot.lastActivityAt ?? bot.updatedAt ?? bot.createdAt,
          botId: bot.id,
          handle: bot.handle,
          avatar: bot.avatar,
          status: bot.status,
          hostId,
        }
      })
  }, [byId, homes, shows, named, hostName, t])
}

/** The sessions the hosts found by what was said in them, as Search's rows. */
export function useConversationEntries(
  hits: readonly ConversationHit[],
  includeArchived = false,
): SearchEntry[] {
  const { t } = useTranslation('sidebar')
  const byId = useSessionsStore((s) => s.byId)
  const lineOf = useSessionLine()
  const ruleOf = useSessionRule()
  return useMemo(() => {
    const archivedTag = t('search.archivedTag')
    return hits.flatMap((hit): SearchEntry[] => {
      const summary = byId[hit.sessionId] ?? hit.summary
      const shown = summary && ruleOf(summary, includeArchived, hit.archived === true)
      if (!summary || !shown) return []
      const { archived } = shown
      const { title, meta } = lineOf(summary)
      const matches = hit.matches ?? 1
      const age = shortAgo(summary.updatedAt)
      return [
        {
          kind: 'conversation',
          key: `conversation:${hit.sessionId}`,
          title,
          // The number of messages is told only when it is more than the one shown.
          meta: matches > 1 ? `${meta} · ${t('search.matches', { count: matches })}` : meta,
          trailing: archived ? `${archivedTag} \u00b7 ${age}` : age,
          haystack: '',
          at: summary.updatedAt,
          sessionId: summary.id,
          projectPath: summary.projectPath,
          agentId: summary.agentId,
          hostId: hostOfSession(summary),
          entryId: hit.entryId,
          pos: hit.pos,
          snippet: hit.snippet,
          ...(archived ? { archived: true, summary } : {}),
        },
      ]
    })
  }, [hits, byId, lineOf, ruleOf, includeArchived, t])
}

function useTaskEntries(): SearchEntry[] {
  const { t } = useTranslation(['sidebar', 'tasks'])
  const summaries = useTasksStore((s) => s.summaries)
  const hosts = useTasksStore((s) => s.hosts)
  const projects = useProjectsStore(useShallow((s) => s.projects))
  const projectName = useProjectName()
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const only = useOnlyHost()
  const shows = useShowsHost()
  const named = namesHosts && only === undefined

  return useMemo(() => {
    const isArchivedProjectPath = (projectPath: string) => {
      const owner = findProjectForPath(projects, projectPath)
      return owner !== undefined && isProjectArchived(owner)
    }
    return Object.values(summaries)
      .filter(
        (task) => isTaskSearchable(task, isArchivedProjectPath) && shows(hosts[task.id] ?? null),
      )
      .map((task): SearchEntry => {
        const hostId = hosts[task.id] ?? null
        const project = projectName(task.projectPath)
        const host = named ? hostName(hostId) : null
        const title = task.title || task.workflowName
        const workflowLabel =
          task.title && task.title !== task.workflowName ? task.workflowName : null
        const state = task.needsYou
          ? t('tasks:state.needsYou')
          : task.running
            ? t('tasks:state.running')
            : task.status === 'done'
              ? t('tasks:ended.done')
              : shortAgo(task.updatedAt)
        const meta = [workflowLabel, project, host].filter(Boolean).join(' · ') || null
        return {
          kind: 'task',
          key: `task:${task.id}`,
          title,
          meta,
          trailing: state,
          haystack: buildTaskSearchHaystack({
            title,
            workflowName: task.workflowName,
            project,
            host,
            branch: task.branch,
          }),
          primary: haystackOf(title),
          at: task.updatedAt,
          taskId: task.id,
          workflowName: task.workflowName,
          running: task.running,
          needsYou: task.needsYou,
          hostId,
        }
      })
  }, [summaries, hosts, projects, shows, projectName, named, hostName, t])
}

function useWorkflowEntries(): SearchEntry[] {
  const { t, i18n: language } = useTranslation('sidebar')
  const only = useOnlyHost()
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const byHost = useWorkflowsStore((s) => s.byHost)
  const hostIds = useSlotHosts()
  const named = namesHosts && only === undefined

  useEffect(() => {
    for (const hostId of hostIds) {
      if (!byHost[workflowsKey(hostId)]) void useWorkflowsStore.getState().load(hostId)
    }
  }, [hostIds, byHost])

  return useMemo(
    () =>
      hostIds.flatMap((hostId) => {
        const host = named ? hostName(hostId) : null
        return (byHost[workflowsKey(hostId)]?.entries ?? []).map((entry): SearchEntry => {
          const title = workflowName(entry, language.language)
          const description = workflowDescription(entry, language.language)
          const steps = entry.workflow?.steps.length ?? 0
          const stepLabel = steps > 0 ? t('search.workflowSteps', { count: steps }) : null
          const meta = [stepLabel, host, description].filter(Boolean).join(' · ') || null
          const editable = entry.source !== LEGACY_OFFICIAL && entry.origin?.kind !== 'plugin'
          return {
            kind: 'workflow',
            key: `workflow:${hostId ?? ''}/${entry.id}`,
            title,
            meta,
            trailing: entry.approval === 'approved' ? null : t('search.workflowPending'),
            haystack: haystackOf(title, entry.id, description, host),
            at: entry.addedAt ?? 0,
            workflowId: entry.id,
            hostId,
            editable,
          }
        })
      }),
    [hostIds, byHost, language.language, named, hostName, t],
  )
}

function useArtifactEntries(): SearchEntry[] {
  const { t } = useTranslation('artifacts')
  // An away host's artifacts cannot be opened, so they are not offered.
  const { list, away } = useWindowArtifacts()
  const projectName = useProjectName()
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const only = useOnlyHost()
  const named = namesHosts && only === undefined

  return useMemo(
    () =>
      (away ? [] : (list ?? [])).map((artifact): SearchEntry => {
        const kind = artifactKind(artifact)
        const project = projectName(artifact.scratch ? null : artifact.project)
        const label = t(`page.kinds.${kind}`)
        const modifiedAt = artifactModifiedAt(artifact)
        const host = named ? hostName(artifactHost(artifact.id)) : null
        return {
          kind: 'artifact',
          key: `artifact:${artifact.id}`,
          title: artifact.title,
          meta: [project, host, label, `v${artifact.version}`].filter(Boolean).join(' · '),
          trailing: modifiedAt !== null ? shortAgo(modifiedAt) : null,
          haystack: haystackOf(artifact.title, project, label, host),
          at: modifiedAt ?? 0,
          artifactId: artifact.id,
          artifactKind: kind,
        }
      }),
    [list, away, projectName, named, hostName, t],
  )
}

function useRoutineEntries(): SearchEntry[] {
  const { t } = useTranslation('routines')
  const routines = useShownRoutines()
  const projectName = useProjectName()
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const only = useOnlyHost()
  const named = namesHosts && only === undefined

  return useMemo(
    () =>
      routines.map((routine): SearchEntry => {
        const schedule = scheduleWords(routine.trigger.schedule)
        const project = projectName(routine.projectPath)
        const host = named ? hostName(routineHost(routine.id)) : null
        return {
          kind: 'routine',
          key: `routine:${routine.id}`,
          title: routine.name,
          meta: host ? `${host} · ${schedule}` : schedule,
          trailing: t(`state.${routine.state}`),
          haystack: haystackOf(routine.name, schedule, project, host),
          at: routine.activeRun?.startedAt ?? routine.lastRun?.startedAt ?? routine.updatedAt,
          routineId: routine.id,
        }
      }),
    [routines, projectName, named, hostName, t],
  )
}

function useProjectEntries(includeArchived: boolean): SearchEntry[] {
  const { t } = useTranslation('sidebar')
  const projects = useProjectsStore(useShallow((s) => s.projects))
  const byId = useSessionsStore((s) => s.byId)
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const only = useOnlyHost()
  const shows = useShowsHost()
  const ruleOf = useSessionRule()
  const named = namesHosts && only === undefined

  return useMemo(() => {
    const counts = new Map<string, number>()
    for (const summary of Object.values(byId)) {
      if (!summary.scratch && ruleOf(summary, false)) {
        const owner = findProjectForSession(projects, summary)?.path ?? summary.projectPath
        counts.set(owner, (counts.get(owner) ?? 0) + 1)
      }
    }
    const archivedTag = t('search.archivedTag')
    const restoreLabel = t('search.restoreAndOpenProject')
    return projects
      .filter((project) => {
        const archived = isProjectArchived(project)
        return (
          isProjectSearchable({ missing: project.missing, archived, includeArchived }) &&
          shows(hostOfPath(project.path))
        )
      })
      .map((project): SearchEntry => {
        const hostId = hostOfPath(project.path)
        const folder = dirname(hostPath(project.path))
        const host = named ? hostName(hostId) : null
        const archived = isProjectArchived(project)
        const count = counts.get(project.path) ?? 0
        const allPaths = projectFolders(project).map(hostPath).join(' ')
        return {
          kind: 'project',
          key: `project:${project.path}`,
          title: project.name,
          meta: archived
            ? [restoreLabel, host, folder].filter(Boolean).join(' · ')
            : [host, folder].filter(Boolean).join(' · '),
          trailing: archived ? archivedTag : count > 0 ? t('search.sessionCount', { count }) : null,
          haystack: haystackOf(project.name, host, allPaths),
          primary: haystackOf(project.name),
          at: project.lastOpenedAt,
          path: project.path,
          ...(archived ? { archived: true } : {}),
          ...(project.icon ? { icon: project.icon } : {}),
          ...(isProjectRepository(project) ? { repo: true } : {}),
        }
      })
  }, [projects, byId, includeArchived, named, hostName, t, shows, ruleOf])
}

/** Counts archived projects matching `query` while the archived filter is off. */
export function useArchivedProjectMatchCount(query: string, enabled: boolean): number {
  const projects = useProjectsStore(useShallow((s) => s.projects))
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const only = useOnlyHost()
  const shows = useShowsHost()
  const named = namesHosts && only === undefined

  return useMemo(() => {
    if (!enabled) return 0
    const words = queryWords(query)
    if (words.length === 0) return 0
    let matches = 0
    for (const project of projects) {
      if (project.missing || !isProjectArchived(project)) continue
      const hostId = hostOfPath(project.path)
      if (!shows(hostId)) continue
      const host = named ? hostName(hostId) : null
      const allPaths = projectFolders(project).map(hostPath).join(' ')
      if (matchesSearchWords(haystackOf(project.name, host, allPaths), words)) matches += 1
    }
    return matches
  }, [enabled, query, projects, shows, named, hostName])
}

/** The one host the window is narrowed to, null being this computer; undefined for every host. */
function useOnlyHost(): string | null | undefined {
  const host = useWindowHost()
  return host.kind === 'one' ? host.hostId : undefined
}

/** The session in the focused pane, which the palette's session actions are for. */
function useFrontSession(): SessionSummary | null {
  const id = useViewStore((s) => {
    const { view } = focusedPane(s.layout)
    return !s.settings.open && view.kind === 'session' ? view.sessionId : null
  })
  return useSessionsStore((s) => (id === null ? null : (s.byId[id] ?? null)))
}

function useActionEntries(): SearchEntry[] {
  const front = useFrontSession()
  const restart = useRestartOption(front)
  const gitSnapshot = useFrontGitMenuSnapshot()
  const { t } = useTranslation('sidebar')
  const starred = useGitHubStarStore((s) => s.state?.starred ?? false)
  const overrides = useSettingsStore((s) => s.settings.shortcuts?.overrides)
  const sidebarHidden = useSettingsStore((s) => s.settings.appearance.sidebarHidden)
  const missing = useMissingSearchActions().join(' ')
  const hasEnglish = useHasEnglish()
  return useMemo(() => {
    const english = i18n.getFixedT('en', 'sidebar')
    const translate = t as unknown as (key: string, options?: Record<string, unknown>) => string
    const translateEn = english as unknown as (
      key: string,
      options?: Record<string, unknown>,
    ) => string
    const keys = new Map(
      shortcutList('enter', 'queue', !isWeb, overrides).map((shortcut) => [
        shortcut.action,
        shortcut.keys,
      ]),
    )
    const listed = (action: SearchAction): boolean =>
      !(isWeb && action === 'openProject') &&
      !(action === 'restartSession' && (!restart || restart.state === 'running')) &&
      !(starred && action === 'starKettu') &&
      !missing.split(' ').includes(action)
    const gitContext = gitSnapshot.branch ?? gitSnapshot.target?.projectName ?? null
    const gitMeta = gitContext ? `Git · ${gitContext}` : 'Git'
    return SEARCH_ACTIONS.filter(listed).map((action): SearchEntry => {
      const gitAction = GIT_SEARCH_ACTION[action]
      if (gitAction) {
        const title = gitSearchActionTitle(gitAction, gitSnapshot.state, translate)
        const englishTitle = hasEnglish
          ? gitSearchActionTitle(gitAction, gitSnapshot.state, translateEn)
          : null
        const shortcut = ACTION_SHORTCUT[action]
        const enabled = gitSnapshot.state[gitAction]
        return {
          kind: 'action',
          key: `action:${action}`,
          title,
          meta: gitMeta,
          trailing: null,
          haystack: haystackOf(
            'Git',
            title,
            englishTitle,
            hasEnglish ? translateEn(`search.action.${action}`) : null,
            gitSnapshot.branch,
            gitSnapshot.target?.projectName,
          ),
          primary: haystackOf(title, englishTitle),
          at: 0,
          action,
          shortcut: (shortcut && keys.get(shortcut)) || null,
          ...(enabled ? {} : { disabled: true }),
          run: () => runGitMenuAction(gitAction, { fromPalette: true }),
        }
      }
      const title =
        action === 'restartSession' && restart?.state === 'waiting'
          ? t('restart.cancelLong')
          : t(`search.action.${action}`)
      const shortcut = ACTION_SHORTCUT[action]
      const page = sidebarPageForSearchAction(action)
      const isHidden = page !== null && sidebarHidden.includes(page)
      const hiddenMeta = isHidden ? t('nav.hiddenMeta') : null
      return {
        kind: 'action',
        key: `action:${action}`,
        title,
        meta:
          action === 'restartSession' && restart?.state === 'refused' ? restart.reason : hiddenMeta,
        trailing: null,
        haystack: haystackOf(
          title,
          hasEnglish ? english(`search.action.${action}`) : null,
          hiddenMeta,
          isHidden && hasEnglish ? english('nav.hiddenMeta') : null,
        ),
        at: 0,
        action,
        shortcut: (shortcut && keys.get(shortcut)) || null,
        ...(action === 'restartSession' && front && restart
          ? { run: () => runRestartOption(front, restart) }
          : {}),
      }
    })
  }, [overrides, sidebarHidden, t, starred, missing, hasEnglish, front, restart, gitSnapshot])
}

/**
 * The pages and actions of the plugins that are on, on each host the window shows that is reachable.
 * The hosts are read when Search opens, and a plugin changing is told by the host.
 */
function usePluginActionEntries(): SearchEntry[] {
  const { t, i18n: language } = useTranslation('sidebar')
  const only = useOnlyHost()
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  const hostIds = useSlotHosts()
  useEffect(() => {
    for (const hostId of hostIds) {
      if (!byHost[hostId ?? '']) void loadPluginSurfaces(hostId)
    }
  }, [hostIds, byHost])

  return useMemo(
    () =>
      hostIds.flatMap((hostId) =>
        (byHost[hostId ?? '']?.plugins ?? []).flatMap((plugin) => {
          const pluginTitle = surfaceTitle(plugin, language.language)
          const group =
            namesHosts && only === undefined
              ? `${pluginTitle} \u00b7 ${hostName(hostId)}`
              : pluginTitle
          const own = {
            kind: 'pluginAction' as const,
            at: 0,
            hostId,
            pluginId: plugin.pluginId,
            plugin: { name: plugin.name, title: group, icon: plugin.icon },
          }
          const pages = (byHost[hostId ?? '']?.slots['sidebar.page'] ?? [])
            .filter((source) => source.plugin.pluginId === plugin.pluginId)
            .map(({ decl }): SearchEntry => {
              const title = languageText(decl.title, language.language)
              return {
                ...own,
                key: `pluginPage:${hostId ?? ''}/${plugin.pluginId}/${decl.id}`,
                title,
                meta: decl.description ? languageText(decl.description, language.language) : null,
                trailing: t('search.pluginPage'),
                haystack: haystackOf(title, pluginTitle),
                actionId: decl.id,
                viewId: decl.view!,
                icon:
                  decl.icon ?? plugin.views.find((view) => view.id === decl.view)?.icon ?? 'list',
              }
            })
          const actions = plugin.actions.map((action): SearchEntry => {
            const title = languageText(action.title, language.language) || action.id
            const description = action.description
              ? languageText(action.description, language.language)
              : null
            return {
              ...own,
              key: `pluginAction:${hostId ?? ''}/${plugin.pluginId}/${action.id}`,
              title,
              meta: description,
              trailing: t('search.pluginAction'),
              haystack: haystackOf(title, description, pluginTitle),
              actionId: action.id,
              icon: action.icon ?? null,
            }
          })
          return [...pages, ...actions]
        }),
      ),
    [hostIds, byHost, language.language, namesHosts, only, hostName, t],
  )
}

/** Builds Search entries for plugin settings across `hostIds`, tagging each with its host. */
export function buildPluginSettingEntries({
  hostIds,
  byHost,
  language,
  showHost,
  hostName,
  trailing,
}: {
  hostIds: readonly (string | null)[]
  byHost: Record<string, { settings: PluginSettingsSurface[] } | undefined>
  language: string
  showHost: boolean
  hostName: (hostId: string | null) => string
  trailing: (plugin: string) => string
}): SearchEntry[] {
  return hostIds.flatMap((hostId) => {
    const host = showHost ? hostName(hostId) : null
    return (byHost[hostId ?? '']?.settings ?? []).flatMap((plugin) => {
      const pluginTitle = surfaceTitle(plugin, language)
      const label = host ? `${pluginTitle} \u00b7 ${host}` : pluginTitle
      return plugin.settings.map((setting): SearchEntry => ({
        kind: 'section',
        key: `pluginSetting:${hostId ?? ''}/${plugin.pluginId}/${setting.key}`,
        title: setting.title,
        meta: setting.description ?? null,
        trailing: trailing(label),
        haystack: haystackOf(setting.title, setting.description, pluginTitle, host),
        at: 0,
        pluginSetting: {
          hostId,
          pluginId: plugin.pluginId,
          row: settingRow(setting.key),
          plugin: { name: plugin.name, title: pluginTitle, icon: plugin.icon },
        },
      }))
    })
  })
}

/**
 * The settings plugins declare, on each host the window shows that is reachable; each opens its
 * plugin's page on that host. A plugin that is off keeps its settings.
 */
function usePluginSettingEntries(): SearchEntry[] {
  const { t, i18n: language } = useTranslation('sidebar')
  const only = useOnlyHost()
  const hostName = useHostName()
  const namesHosts = useNamesHosts()
  const byHost = usePluginSurfacesStore((s) => s.byHost)
  const hostIds = useSlotHosts()
  useEffect(() => {
    for (const hostId of hostIds) {
      if (!byHost[hostId ?? '']) void loadPluginSurfaces(hostId)
    }
  }, [hostIds, byHost])
  return useMemo(
    () =>
      buildPluginSettingEntries({
        hostIds,
        byHost,
        language: language.language,
        showHost: namesHosts && only === undefined,
        hostName,
        trailing: (plugin) => t('search.pluginSetting', { plugin }),
      }),
    [hostIds, byHost, language.language, namesHosts, only, hostName, t],
  )
}

function useSectionEntries(): SearchEntry[] {
  const { t } = useTranslation(['settings', 'usage'])
  const hasEnglish = useHasEnglish()
  return useMemo(() => {
    const english = i18n.getFixedT('en', ['settings', 'usage'])
    return SETTINGS_SECTIONS.filter((id) => !(isWeb && id === 'account')).map((id): SearchEntry => {
      const title = t(`settings:sections.${id}`)
      const inEnglish = hasEnglish ? english(`settings:sections.${id}`) : null
      const description = t(
        id === 'artifacts' ? 'settings:pages.artifactsSection' : `settings:pages.${id}`,
      )
      const extra =
        id === 'providers'
          ? t('settings:providers.keywords')
          : id === 'bots'
            ? t('settings:agents.bots.keywords')
            : ''
      return {
        kind: 'section',
        key: `section:${id}`,
        title,
        meta: description,
        trailing: null,
        haystack: haystackOf(title, inEnglish, description, extra),
        at: 0,
        section: id,
      }
    })
  }, [t, hasEnglish])
}
