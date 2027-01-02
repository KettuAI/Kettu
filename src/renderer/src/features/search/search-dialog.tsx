import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactElement,
  type ReactNode,
} from 'react'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import {
  Add01Icon,
  Archive03Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  BrowserIcon,
  Clock01Icon,
  ComputerIcon,
  Download04Icon,
  File01Icon,
  FlashIcon,
  FolderOpenIcon,
  GitBranchIcon,
  GitCommitIcon,
  InboxDownloadIcon,
  InboxIcon,
  KeyboardIcon,
  PaintBoardIcon,
  GridTableIcon,
  HierarchySquare02Icon,
  PencilEdit02Icon,
  PieChartIcon,
  Presentation01Icon,
  Settings02Icon,
  SidebarLeftIcon,
  StackStarIcon,
  StarIcon,
  Store01Icon,
  TickDouble02Icon,
  TimeScheduleIcon,
  Upload04Icon,
  UserStar01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { newSession, openProjectDialog } from '@renderer/app/actions'
import { restoreAndOpenProject } from '@renderer/features/sidebar/archive-project-actions'
import { markAllRead } from '@renderer/features/sidebar/use-activity-sessions'
import { starFromPalette } from '@renderer/features/github-star/palette'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  CommandMenu,
  type Command,
  type CommandGroup,
  type CommandWords,
} from '@renderer/components/affect/command-menu'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { WORKFLOW_ICON } from '@renderer/features/session/new-session/workflow-picks'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { PluginTile } from '@renderer/features/plugin-views/plugin-tile'
import { runPluginAction } from '@renderer/features/plugin-views/run-action'
import { pluginIcon } from '@renderer/features/slots/plugin-icon'
import { openPluginMain } from '@renderer/stores/plugin-page'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogPortal } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import type { ArtifactKind } from '@renderer/features/artifacts/model'
import { keyCaps } from '@renderer/features/shell/shortcuts'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { ThemedControl } from '@renderer/features/theme-components/themed-control'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { useBotsStore } from '@renderer/stores/bots'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { revealMessage } from '@renderer/stores/reveal'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useNamesHosts, useWindowHost, windowHost } from '@renderer/stores/window-host'
import { openSessionImportDialog } from '@renderer/stores/session-import'
import {
  openArtifact,
  openArtifacts,
  openBot,
  openBotEditor,
  openMarketplace,
  openOverview,
  openRemoteDesktopHub,
  openRoutine,
  openRoutines,
  openSession,
  openSettings,
  openSettingsItem,
  openTask,
  openUsage,
  openWorkflowEditor,
  showSearch,
  showShortcuts,
  toggleSidebar,
  useViewStore,
} from '@renderer/stores/view'
import {
  GLOBAL_SCOPE_KIND,
  isSearchEntryStale,
  isSearchGroupStale,
  parentThatMatched,
  resolveGroupMoreAction,
  resolveSearchFeedbackState,
  type HostSearchFailure,
  type SearchStaleness,
} from '@shared/global-search'
import { ROLE_EDITOR_ITEM_NEW } from '@renderer/features/settings/roles/role-templates'
import {
  markParts,
  runSearch,
  scopeExpandKey,
  SCOPES,
  scopeSupportsArchivedFilter,
  type SearchAction,
  type SearchEntry,
  type SearchKind,
  type SearchScope,
} from './search-model'
import { useConversationHits } from './use-conversation-hits'
import { usePluginResults } from './use-plugin-results'
import {
  useArchivedProjectMatchCount,
  useArchivedSessionMatchCount,
  useConversationEntries,
  useLazyArchivedSessions,
  useSearchEntries,
} from './use-search-entries'

/**
 * Search over the window, from the sidebar's field or Mod+K: sessions, artifacts, routines,
 * projects, settings sections and actions, in scopes, on affectUI's Command Menu over a soft scrim.
 */
export function SearchDialog() {
  const { t } = useTranslation('sidebar')
  const open = useViewStore((s) => s.searchOpen)
  return (
    <Dialog open={open} onOpenChange={showSearch}>
      <DialogPortal>
        <DialogPrimitive.Backdrop className="kettu-search-scrim app-region-no-drag" />
        <DialogPrimitive.Popup
          data-kettu-region="search"
          data-overlay-layer=""
          aria-label={t('nav.search')}
          className="kettu-search-popup"
        >
          <DialogPrimitive.Title className="sr-only">{t('nav.search')}</DialogPrimitive.Title>
          {open && <SearchPalette />}
        </DialogPrimitive.Popup>
      </DialogPortal>
    </Dialog>
  )
}

function runAction(action: SearchAction): void {
  switch (action) {
    case 'newSession':
      newSession()
      break
    case 'markAllRead':
      markAllRead()
      break
    case 'newBot':
      openBotEditor(null)
      break
    case 'newWorkflow':
      openWorkflowEditor(null)
      break
    case 'manageRoles':
      openSettings('roles')
      break
    case 'newRole':
      openSettingsItem('roles', ROLE_EDITOR_ITEM_NEW)
      break
    case 'openProject':
      void openProjectDialog()
      break
    case 'importSessions': {
      const current = windowHost()
      openSessionImportDialog({
        scope: 'all',
        hostId: current.kind === 'one' ? current.hostId : null,
      })
      break
    }
    case 'openOverview':
      openOverview()
      break
    case 'openUsage':
      openUsage()
      break
    case 'openArtifacts':
      openArtifacts()
      break
    case 'openRoutines':
      openRoutines()
      break
    case 'openMarketplace':
      openMarketplace()
      break
    case 'openRemoteDesktop':
      openRemoteDesktopHub()
      break
    case 'openSettings':
      openSettings()
      break
    case 'showShortcuts':
      showShortcuts(true)
      break
    case 'toggleSidebar':
      toggleSidebar()
      break
    case 'starKettu':
      starFromPalette()
      break
    // Its entry runs it, for the session or repository it was listed for.
    case 'restartSession':
    case 'gitCommit':
    case 'gitCommitAndPush':
    case 'gitFetch':
    case 'gitPull':
    case 'gitPush':
    case 'gitSwitchBranch':
    case 'gitNewBranch':
    case 'gitNextChange':
    case 'gitPreviousChange':
    case 'gitInit':
      break
  }
}

function openEntry(entry: SearchEntry): void {
  switch (entry.kind) {
    case 'session':
      if (entry.summary && !useSessionsStore.getState().byId[entry.sessionId]) {
        useSessionsStore.getState().upsert(entry.summary, { hydrated: true })
      }
      openSession(entry.sessionId, entry.projectPath)
      if (entry.archived) {
        void hydrateSessionSummary(entry.sessionId, entry.hostId, {
          includeFamily: true,
          force: true,
        })
      }
      break
    case 'bot':
      openBot(entry.botId)
      break
    case 'task':
      openTask(entry.taskId, { flow: true })
      break
    case 'workflow':
      if (entry.editable) openWorkflowEditor(entry.workflowId, entry.hostId)
      else {
        openMarketplace({
          item: `workflow:${entry.workflowId}`,
          tab: 'workflow',
          hostId: entry.hostId,
        })
      }
      break
    case 'conversation':
      if (entry.summary && !useSessionsStore.getState().byId[entry.sessionId]) {
        useSessionsStore.getState().upsert(entry.summary, { hydrated: true })
      }
      revealMessage({ sessionId: entry.sessionId, entryId: entry.entryId, pos: entry.pos })
      openSession(entry.sessionId, entry.projectPath)
      if (entry.archived) {
        void hydrateSessionSummary(entry.sessionId, entry.hostId, {
          includeFamily: true,
          force: true,
        })
      }
      break
    case 'artifact':
      openArtifact(entry.artifactId)
      break
    case 'routine':
      openRoutine(entry.routineId)
      break
    case 'project':
      if (entry.archived) void restoreAndOpenProject(entry.path, entry.title)
      else newSession(entry.path)
      break
    case 'section':
      if ('pluginSetting' in entry) {
        openPluginPage(entry.pluginSetting.pluginId, {
          row: entry.pluginSetting.row,
          hostId: entry.pluginSetting.hostId,
        })
      } else openSettings(entry.section)
      break
    case 'action':
      if (entry.run) entry.run()
      else runAction(entry.action)
      break
    case 'pluginAction':
      if (entry.run) {
        entry.run()
        break
      }
      if (entry.viewId !== undefined) {
        openPluginMain({ hostId: entry.hostId, pluginId: entry.pluginId, viewId: entry.viewId })
        break
      }
      void runPluginAction({
        hostId: entry.hostId,
        pluginId: entry.pluginId,
        actionId: entry.actionId,
        label: entry.title,
      })
      break
  }
}

// A row that switches to its group's scope and expands all of its matches, "Show all 12".
const SHOW_ALL = 'scope:'
// A row that expands the rest of a group's results in place, "Show all 12".
const EXPAND = 'expand:'
const EMPTY_EXPANDED: ReadonlySet<string> = new Set()

function SearchPalette() {
  const { t } = useTranslation(['sidebar', 'common'])
  const [init] = useState(() => useViewStore.getState().searchInit)
  const [query, setQuery] = useState(() => init?.query ?? '')
  const [scope, setScope] = useState<SearchScope>(() =>
    init?.scope && (SCOPES as readonly string[]).includes(init.scope)
      ? (init.scope as SearchScope)
      : 'all',
  )
  const [includeArchived, setIncludeArchived] = useState(() => init?.includeArchived === true)
  const trimmed = query.trim()
  const expansionContext = `${includeArchived ? '1' : '0'}:${trimmed}`
  const [expansion, setExpansion] = useState<{ context: string; keys: ReadonlySet<string> }>(
    () => ({ context: '', keys: EMPTY_EXPANDED }),
  )
  const expanded = expansion.context === expansionContext ? expansion.keys : EMPTY_EXPANDED
  const expandKey = useCallback(
    (key: string) => {
      setExpansion((prev) => {
        const next = new Set(prev.context === expansionContext ? prev.keys : undefined)
        next.add(key)
        return { context: expansionContext, keys: next }
      })
    },
    [expansionContext],
  )
  const archived = useLazyArchivedSessions(includeArchived, query)
  const found = useSearchEntries({ includeArchived, lazyArchived: archived.items })
  const conversations = useConversationHits(query, includeArchived)
  const others = useOtherHosts()
  const namesHosts = useNamesHosts()
  const windowHost = useWindowHost()
  const said = useConversationEntries(conversations.hits, includeArchived)
  const added = usePluginResults(query)
  const { rows } = added
  const entries = useMemo(() => [...found, ...said, ...rows], [found, said, rows])
  const results = useMemo(
    () => runSearch(entries, query, scope, expanded),
    [entries, query, scope, expanded],
  )
  const byKey = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries])
  const showArchivedToggle = scopeSupportsArchivedFilter(scope)
  const { words } = results
  // Each word of the query is marked wherever it matches, as the matching reads them.
  const mark = useCallback(
    (text: string) =>
      markParts(text, words).map((part, i) =>
        part.match ? <mark key={i}>{part.text}</mark> : <Fragment key={i}>{part.text}</Fragment>,
      ),
    [words],
  )
  const themed = useThemeComponent('search.result')
  const drawRow = useMemo(
    () =>
      themed
        ? (
            row: ReactElement<ComponentProps<'button'>>,
            command: Command,
            { icon, label, hint, detail, keys }: CommandWords,
          ) => (
            <ThemedControl
              of={themed}
              control={row}
              data={{
                kind: command.kind ?? 'action',
                title: command.label,
                about: command.hint,
                snippet: command.detail,
                when: command.trail,
                keys,
                selected: row.props['aria-selected'] === true,
                disabled: command.disabled === true,
              }}
              parts={{ icon, title: label, about: hint, snippet: detail }}
            />
          )
        : undefined,
    [themed],
  )

  // The artifact list is read while the palette shows; routines, bots and tasks load with the window.
  useEffect(() => {
    artifactListShown(true)
    const routines = useRoutinesStore.getState()
    if (!routines.loaded) void routines.load()
    const bots = useBotsStore.getState()
    if (!bots.loaded) void bots.load()
    const tasks = useTasksStore.getState()
    if (!tasks.loaded) void tasks.load()
    return () => artifactListShown(false)
  }, [])
  const artifactsLoaded = useArtifactsStore((s) => s.list !== null)
  const botsLoaded = useBotsStore((s) => s.loaded)
  const tasksLoaded = useTasksStore((s) => s.loaded)
  const scopeLoading =
    (scope === 'artifacts' && !artifactsLoaded) ||
    (scope === 'bots' && !botsLoaded) ||
    (scope === 'tasks' && !tasksLoaded)

  const pluginsSearching = scope === 'all' && added.searching
  const feedback = resolveSearchFeedbackState({
    scope,
    includeArchived,
    trimmedQuery: trimmed,
    hasResults: results.groups.length > 0,
    scopeLoading,
    conversations: {
      short: conversations.short,
      searching: conversations.searching || pluginsSearching,
      failures: conversations.failures,
    },
    archived: {
      loading: archived.loading,
      slow: archived.slow,
      failures: archived.failures,
    },
  })

  const archivedSessionMatches = useArchivedSessionMatchCount(
    query,
    !includeArchived &&
      showArchivedToggle &&
      scope !== 'projects' &&
      trimmed !== '' &&
      feedback.emptyMode === 'no-results',
  )
  const archivedProjectMatches = useArchivedProjectMatchCount(
    query,
    !includeArchived &&
      (scope === 'all' || scope === 'projects') &&
      trimmed !== '' &&
      feedback.emptyMode === 'no-results',
  )

  const stale = useMemo<SearchStaleness>(
    () => ({ conversations: conversations.stale }),
    [conversations.stale],
  )

  const groups: CommandGroup[] = results.groups.map((group) => {
    const groupStale = isSearchGroupStale(group.key, stale)
    const label = group.plugin
      ? group.plugin.title
      : scope === 'all'
        ? t(`search.group.${group.key as Exclude<SearchKind, 'pluginAction'> | 'recent'}`)
        : trimmed
          ? t('search.results', { count: group.total })
          : t(`search.latest.${scope}`)
    const moreAction = resolveGroupMoreAction({
      scope,
      groupKey: group.key,
      isPluginGroup: Boolean(group.plugin),
      shownCount: group.items.length,
      totalCount: group.total,
    })
    const more: Command[] = moreAction
      ? [
          {
            id:
              moreAction.kind === 'scope'
                ? `${SHOW_ALL}${moreAction.scope}`
                : `${EXPAND}${moreAction.expandKey}`,
            kind: 'more',
            label: t('search.showAll', { count: group.total }),
            icon: <Icon icon={ArrowRight01Icon} size={16} />,
            ...(groupStale ? { disabled: true } : {}),
          },
        ]
      : []
    const logo = group.plugin && (
      <PluginTile name={group.plugin.name} icon={group.plugin.icon} size={14} />
    )
    return {
      id: group.key,
      label,
      logo,
      commands: [
        ...group.items.map((entry) => {
          const disabled =
            isSearchEntryStale(entry, stale) || (entry.kind === 'action' && entry.disabled === true)
          const command = commandOf(entry, disabled)
          const parent = entry.kind === 'session' ? parentThatMatched(entry.parent, words) : null
          if (parent === null) return command
          const hint = [t('search.subSessionOf', { title: parent }), entry.meta]
          return { ...command, hint: hint.filter(Boolean).join(' \u00b7 ') }
        }),
        ...more,
      ],
    }
  })

  const scopes = SCOPES.map((id) => ({
    id,
    label: t(`search.scope.${id}`),
    count: id === 'all' ? undefined : results.counts[id],
  }))

  const localHostName = useLocalHostLabel(t('hosts.thisComputer'))
  const hostName = (hostId: string | null): string =>
    hostId === null
      ? localHostName
      : (others.find((host) => host.id === hostId)?.name ?? t('hosts.unknown'))
  const formatFailure = (
    kind: 'conversations' | 'archived',
    failures: readonly HostSearchFailure[],
  ): { title: string; detail: string } => {
    const showHosts =
      (namesHosts && windowHost.kind !== 'one') || failures.some((item) => item.hostId !== null)
    const hosts = failures.map((item) => hostName(item.hostId)).join(', ')
    const title = showHosts
      ? t(kind === 'conversations' ? 'search.failedOnHosts' : 'search.archivedFailedOnHosts', {
          hosts,
        })
      : t(kind === 'conversations' ? 'search.failed' : 'search.archivedFailed')
    const detail =
      failures.length === 1
        ? failures[0]!.message
        : failures.map((item) => `${hostName(item.hostId)}: ${item.message}`).join(' \u00b7 ')
    return { title, detail }
  }

  const percent = conversations.indexing
    ? Math.min(99, Math.floor((conversations.indexing.done / conversations.indexing.total) * 100))
    : null
  const indexingNote = percent === null ? null : t('search.indexing', { percent })

  let empty: ReactNode
  if (feedback.emptyMode === 'store-loading') {
    empty = (
      <div className="kettu-search-empty">
        <span>{t('search.loading')}</span>
      </div>
    )
  } else if (feedback.emptyMode === 'searching-conversations') {
    // A quick answer shows nothing in between; a slow one shows rows where the results will be.
    empty = (
      <div className="kettu-search-empty" role="status">
        {pluginsSearching ? (
          <span>{t('search.searchingPlugins')}</span>
        ) : (
          conversations.slow &&
          (scope === 'conversations' ? (
            <ConversationSkeleton />
          ) : (
            <span>{t('search.searching')}</span>
          ))
        )}
      </div>
    )
  } else if (feedback.emptyMode === 'loading-archived') {
    empty = (
      <div className="kettu-search-empty" role="status">
        {archived.slow && <span>{t('search.loadingArchived')}</span>}
      </div>
    )
  } else if (feedback.emptyMode === 'error') {
    const conversationFailure =
      feedback.conversationFailures.length > 0
        ? formatFailure('conversations', feedback.conversationFailures)
        : null
    const archivedFailure =
      feedback.archivedFailures.length > 0
        ? formatFailure('archived', feedback.archivedFailures)
        : null
    const retryFailed = () => {
      if (conversationFailure) conversations.retry()
      if (archivedFailure) archived.retry()
    }
    empty = (
      <div className="kettu-search-empty" role="alert">
        {conversationFailure && (
          <div className="kettu-search-empty__failure">
            <b>{conversationFailure.title}</b>
            <span title={conversationFailure.detail}>{conversationFailure.detail}</span>
          </div>
        )}
        {archivedFailure && (
          <div className="kettu-search-empty__failure">
            <b>{archivedFailure.title}</b>
            <span title={archivedFailure.detail}>{archivedFailure.detail}</span>
          </div>
        )}
        <Button
          size="xs"
          variant="outline"
          className="mx-auto"
          onMouseDown={(e) => e.preventDefault()}
          onClick={retryFailed}
        >
          {t('common:actions.retry')}
        </Button>
      </div>
    )
  } else if (feedback.emptyMode === 'min-chars') {
    empty = (
      <div className="kettu-search-empty">
        <b>{t(trimmed ? 'search.minChars' : 'search.none.conversations')}</b>
      </div>
    )
  } else {
    empty = (
      <div className="kettu-search-empty">
        <b>
          {trimmed
            ? t(scope === 'conversations' ? 'search.noConversation' : 'search.noMatch', {
                query: trimmed,
              })
            : t(`search.none.${scope}`)}
        </b>
        {trimmed && (
          <span>
            {scope === 'all'
              ? t('search.searchedAll')
              : t('search.searchedScope', { scope: t(`search.scope.${scope}`) })}
          </span>
        )}
        {!includeArchived &&
          showArchivedToggle &&
          trimmed &&
          (archivedSessionMatches > 0 ||
            archivedProjectMatches > 0 ||
            scope === 'conversations' ||
            (scope === 'all' && !conversations.short)) && (
            <div className="kettu-search-empty__archived">
              {archivedSessionMatches > 0 && archivedProjectMatches > 0 ? (
                <span>
                  {t('search.archivedAllMatches', {
                    count: archivedSessionMatches + archivedProjectMatches,
                  })}
                </span>
              ) : archivedProjectMatches > 0 ? (
                <span>{t('search.archivedProjectMatches', { count: archivedProjectMatches })}</span>
              ) : archivedSessionMatches > 0 ? (
                <span>{t('search.archivedMatches', { count: archivedSessionMatches })}</span>
              ) : null}
              <Button
                size="xs"
                variant="outline"
                className="mx-auto"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setIncludeArchived(true)}
              >
                {scope === 'projects' ||
                (archivedProjectMatches > 0 && archivedSessionMatches === 0)
                  ? t('search.tryIncludeArchivedProjects')
                  : archivedSessionMatches > 0 && archivedProjectMatches > 0
                    ? t('search.includeArchived')
                    : t('search.tryIncludeArchived')}
              </Button>
            </div>
          )}
        {indexingNote && feedback.asksConversations && <span>{indexingNote}</span>}
      </div>
    )
  }

  const status: ReactNode = feedback.showPartialAlerts ? (
    <div className="kettu-search-alerts" role="alert">
      {feedback.conversationFailures.length > 0 &&
        (() => {
          const failure = formatFailure('conversations', feedback.conversationFailures)
          return (
            <div className="kettu-search-alert">
              <span className="kettu-search-alert__text" title={failure.detail}>
                <b>{failure.title}</b>
                {failure.detail && (
                  <span className="kettu-search-alert__detail">{failure.detail}</span>
                )}
              </span>
              <Button
                size="xs"
                variant="outline"
                onMouseDown={(e) => e.preventDefault()}
                onClick={conversations.retry}
              >
                {t('common:actions.retry')}
              </Button>
            </div>
          )
        })()}
      {feedback.archivedFailures.length > 0 &&
        (() => {
          const failure = formatFailure('archived', feedback.archivedFailures)
          return (
            <div className="kettu-search-alert">
              <span className="kettu-search-alert__text" title={failure.detail}>
                <b>{failure.title}</b>
                {failure.detail && (
                  <span className="kettu-search-alert__detail">{failure.detail}</span>
                )}
              </span>
              <Button
                size="xs"
                variant="outline"
                onMouseDown={(e) => e.preventDefault()}
                onClick={archived.retry}
              >
                {t('common:actions.retry')}
              </Button>
            </div>
          )
        })()}
    </div>
  ) : undefined

  const waitingHosts = [
    ...(feedback.asksConversations ? conversations.waiting : []),
    ...(feedback.asksArchivedSessions ? archived.waiting : []),
  ]
  const uniqueWaitingHosts = waitingHosts.filter(
    (hostId, index) => waitingHosts.indexOf(hostId) === index,
  )
  // What search could not reach or has not finished, under the results.
  const notes = [
    // The empty state says it already, in its own words.
    results.groups.length === 0 || !feedback.asksConversations ? null : indexingNote,
    feedback.asksConversations &&
      conversations.away.length > 0 &&
      t('search.hostsAway', { hosts: conversations.away.join(', ') }),
    uniqueWaitingHosts.length > 0
      ? t('search.hostsSlow', { hosts: uniqueWaitingHosts.map(hostName).join(', ') })
      : feedback.showArchivedLoadingNote
        ? t('search.loadingArchived')
        : null,
    results.groups.length > 0 && pluginsSearching && t('search.searchingPlugins'),
  ].filter(Boolean)

  // The count of what was found, for those who cannot see the list change.
  const foundCount = results.counts.conversations
  const announcement =
    conversations.short || conversations.searching || !trimmed
      ? ''
      : t('search.announce', { count: foundCount })

  const scopesEnd = showArchivedToggle ? (
    <button
      type="button"
      tabIndex={-1}
      aria-pressed={includeArchived}
      className="kettu-search-archived-toggle"
      data-active={includeArchived || undefined}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => setIncludeArchived((on) => !on)}
    >
      <Icon icon={Archive03Icon} size={13} />
      <span>{t('search.includeArchived')}</span>
    </button>
  ) : undefined

  return (
    <CommandMenu
      className="kettu-search"
      groups={groups}
      autoFocus
      filter={false}
      ask={false}
      placeholder={t('search.placeholder')}
      scopes={scopes}
      scope={scope}
      scopesEnd={scopesEnd}
      initialQuery={init?.query ?? ''}
      onScopeChange={(id) => setScope(id as SearchScope)}
      onQueryChange={setQuery}
      empty={empty}
      status={status}
      labels={{ input: t('nav.search'), scopes: t('search.scopes'), list: t('nav.search') }}
      mark={mark}
      drawItem={drawRow}
      hints={
        <>
          <span className="sr-only" role="status">
            {announcement}
          </span>
          {notes.map((note) => (
            <span key={String(note)} className="kettu-search-note">
              {note}
            </span>
          ))}
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> {t('search.hint.navigate')}
          </span>
          <span>
            <kbd>↵</kbd> {t('search.hint.open')}
          </span>
          <span>
            <kbd>⇥</kbd> {t('search.hint.scope')}
          </span>
        </>
      }
      onClose={() => showSearch(false)}
      onRun={(id) => {
        if (id.startsWith(SHOW_ALL)) {
          const nextScope = id.slice(SHOW_ALL.length) as Exclude<SearchScope, 'all'>
          if (isSearchGroupStale(GLOBAL_SCOPE_KIND[nextScope], stale)) return
          setScope(nextScope)
          expandKey(scopeExpandKey(nextScope))
          return
        }
        if (id.startsWith(EXPAND)) {
          const key = id.slice(EXPAND.length)
          if (key === scopeExpandKey('conversations') && stale.conversations) return
          expandKey(key)
          return
        }
        const entry = byKey.get(id)
        if (
          !entry ||
          isSearchEntryStale(entry, stale) ||
          (entry.kind === 'action' && entry.disabled === true)
        ) {
          return
        }
        showSearch(false)
        openEntry(entry)
      }}
    />
  )
}

const ACTION_ICON: Record<SearchAction, IconSvgElement> = {
  newSession: PencilEdit02Icon,
  markAllRead: TickDouble02Icon,
  restartSession: RefreshIcon,
  newBot: Add01Icon,
  newWorkflow: WORKFLOW_ICON,
  manageRoles: UserStar01Icon,
  newRole: Add01Icon,
  openProject: FolderOpenIcon,
  importSessions: InboxDownloadIcon,
  openOverview: InboxIcon,
  openUsage: PieChartIcon,
  openArtifacts: StackStarIcon,
  openRoutines: TimeScheduleIcon,
  openMarketplace: Store01Icon,
  openRemoteDesktop: ComputerIcon,
  openSettings: Settings02Icon,
  showShortcuts: KeyboardIcon,
  toggleSidebar: SidebarLeftIcon,
  starKettu: StarIcon,
  gitCommit: GitCommitIcon,
  gitCommitAndPush: Upload04Icon,
  gitFetch: RefreshIcon,
  gitPull: Download04Icon,
  gitPush: Upload04Icon,
  gitSwitchBranch: GitBranchIcon,
  gitNewBranch: Add01Icon,
  gitNextChange: ArrowDown01Icon,
  gitPreviousChange: ArrowUp01Icon,
  gitInit: GitBranchIcon,
}

const KIND_ICON: Record<ArtifactKind, IconSvgElement> = {
  document: File01Icon,
  slides: Presentation01Icon,
  web: BrowserIcon,
  canvas: PaintBoardIcon,
  sheet: GridTableIcon,
  diagram: HierarchySquare02Icon,
}

/** One result as the menu's row: its mark, its name, a line about it and when, and its keys. */
function commandOf(entry: SearchEntry, disabled = false): Command {
  const base = {
    id: entry.key,
    kind: entry.kind,
    label: entry.title,
    hint: entry.meta ?? undefined,
    trail: entry.trailing ?? undefined,
    ...(disabled ? { disabled: true } : {}),
  }
  switch (entry.kind) {
    case 'session':
      return {
        ...base,
        logo: <AgentMark agent={entry.agentId} size={16} hostId={entry.hostId} />,
      }
    case 'bot':
      return {
        ...base,
        logo: (
          <BotAvatar
            avatar={entry.avatar}
            name={entry.title}
            botId={entry.botId}
            status={entry.status}
            size={20}
            surface="sidebar"
            className="kettu-search-bot-avatar"
          />
        ),
      }
    case 'task':
      return {
        ...base,
        icon: entry.running ? (
          <TurnDots phase="working" />
        ) : (
          <Icon icon={WORKFLOW_ICON} size={16} />
        ),
      }
    case 'workflow':
      return {
        ...base,
        icon: <Icon icon={WORKFLOW_ICON} size={16} />,
      }
    case 'conversation':
      return {
        ...base,
        logo: <AgentMark agent={entry.agentId} size={16} hostId={entry.hostId} />,
        detail: entry.snippet,
      }
    case 'project':
      return { ...base, logo: <ProjectMark icon={entry.icon} repo={entry.repo} folderSize={18} /> }
    case 'artifact':
      return { ...base, icon: <Icon icon={KIND_ICON[entry.artifactKind]} size={16} /> }
    case 'routine':
      return { ...base, icon: <Icon icon={Clock01Icon} size={16} /> }
    case 'section':
      if ('pluginSetting' in entry) {
        const { plugin } = entry.pluginSetting
        return { ...base, logo: <PluginTile name={plugin.name} icon={plugin.icon} size={16} /> }
      }
      return { ...base, icon: <Icon icon={Settings02Icon} size={16} /> }
    case 'action':
      return {
        ...base,
        icon: <Icon icon={ACTION_ICON[entry.action]} size={16} />,
        keys: entry.shortcut ? keyCaps(entry.shortcut) : undefined,
      }
    case 'pluginAction':
      return {
        ...base,
        icon: <Icon icon={entry.icon ? pluginIcon(entry.icon) : FlashIcon} size={16} />,
      }
  }
}

/** Rows where the sessions found by what was said will be, while the hosts search. */
function ConversationSkeleton() {
  return (
    <div className="kettu-search-skeleton" aria-hidden>
      {[0, 1, 2].map((row) => (
        <div key={row} className="kettu-search-skeleton__row">
          <Skeleton className="size-4 rounded-full" />
          <div className="grid min-w-0 flex-1 gap-1.5">
            <Skeleton className="h-3 w-2/5" />
            <Skeleton className="h-3 w-4/5" />
          </div>
        </div>
      ))}
    </div>
  )
}
