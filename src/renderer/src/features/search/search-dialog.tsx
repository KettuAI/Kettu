import { Fragment, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import {
  Add01Icon,
  Archive01Icon,
  ArrowRight01Icon,
  BrowserIcon,
  Clock01Icon,
  ComputerIcon,
  File01Icon,
  FlashIcon,
  FolderOpenIcon,
  KanbanIcon,
  KeyboardIcon,
  PaintBoardIcon,
  GridTableIcon,
  PencilEdit02Icon,
  PieChartIcon,
  Presentation01Icon,
  Settings02Icon,
  SidebarLeftIcon,
  StackStarIcon,
  StarIcon,
  Store01Icon,
  TimeScheduleIcon,
  UserStar01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { newSession, openProjectDialog } from '@renderer/app/actions'
import { starFromPalette } from '@renderer/features/github-star/palette'
import { Icon } from '@renderer/components/affect/app-shell'
import {
  CommandMenu,
  type Command,
  type CommandGroup,
} from '@renderer/components/affect/command-menu'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { WORKFLOW_ICON } from '@renderer/features/session/new-session/workflow-picks'
import { VIEW_ICONS } from '@renderer/features/plugin-views/icons'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { PluginTile } from '@renderer/features/plugin-views/plugin-tile'
import { runPluginAction } from '@renderer/features/plugin-views/run-action'
import { Button } from '@renderer/components/ui/button'
import { Dialog, DialogPortal } from '@renderer/components/ui/dialog'
import { Skeleton } from '@renderer/components/ui/skeleton'
import type { ArtifactKind } from '@renderer/features/artifacts/model'
import { keyCaps } from '@renderer/features/shell/shortcuts'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { hydrateSessionSummary } from '@renderer/stores/archived-sessions'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { useBotsStore } from '@renderer/stores/bots'
import { useLocalHostLabel, useOtherHosts } from '@renderer/stores/hosts'
import { revealMessage } from '@renderer/stores/reveal'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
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
import { ROLE_EDITOR_ITEM_NEW } from '@renderer/features/settings/roles/role-templates'
import {
  markParts,
  runSearch,
  SCOPES,
  scopeSupportsArchivedFilter,
  type ResultGroup,
  type SearchAction,
  type SearchEntry,
  type SearchKind,
  type SearchScope,
} from './search-model'
import { useConversationHits } from './use-conversation-hits'
import {
  useArchivedSessionMatchCount,
  useConversationEntries,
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
      newSession(entry.path)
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
      runAction(entry.action)
      break
    case 'pluginAction':
      void runPluginAction({
        hostId: entry.hostId,
        pluginId: entry.pluginId,
        actionId: entry.actionId,
        label: entry.title,
      })
      break
  }
}

const SCOPE_OF_KIND: Partial<Record<ResultGroup['key'], Exclude<SearchScope, 'all'>>> = {
  session: 'sessions',
  bot: 'bots',
  task: 'tasks',
  workflow: 'workflows',
  conversation: 'conversations',
  artifact: 'artifacts',
  routine: 'routines',
  project: 'projects',
  section: 'settings',
}

// A row that switches to its group's scope, "Show all 12".
const SHOW_ALL = 'scope:'
// A row that lists the rest of a plugin's actions in place, "Show all 12".
const EXPAND = 'expand:'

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
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set())
  const found = useSearchEntries({ includeArchived, query })
  const conversations = useConversationHits(query, includeArchived)
  const others = useOtherHosts()
  const said = useConversationEntries(conversations.hits, includeArchived)
  const entries = useMemo(() => [...found, ...said], [found, said])
  const results = useMemo(
    () => runSearch(entries, query, scope, expanded),
    [entries, query, scope, expanded],
  )
  const byKey = useMemo(() => new Map(entries.map((entry) => [entry.key, entry])), [entries])
  const trimmed = query.trim()
  const showArchivedToggle = scopeSupportsArchivedFilter(scope)
  const archivedSessionMatches = useArchivedSessionMatchCount(
    query,
    !includeArchived && showArchivedToggle && trimmed !== '' && results.groups.length === 0,
  )
  const { words } = results
  // Each word of the query is marked wherever it matches, as the matching reads them.
  const mark = useCallback(
    (text: string) =>
      markParts(text, words).map((part, i) =>
        part.match ? <mark key={i}>{part.text}</mark> : <Fragment key={i}>{part.text}</Fragment>,
      ),
    [words],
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

  const groups: CommandGroup[] = results.groups.map((group) => {
    const scopeOf = SCOPE_OF_KIND[group.key]
    const label = group.plugin
      ? group.plugin.title
      : scope === 'all'
        ? t(`search.group.${group.key as Exclude<SearchKind, 'pluginAction'> | 'recent'}`)
        : trimmed
          ? t('search.results', { count: group.total })
          : t(`search.latest.${scope}`)
    const rest = group.total > group.items.length
    const showAll = (id: string): Command[] => [
      {
        id,
        label: t('search.showAll', { count: group.total }),
        icon: <Icon icon={ArrowRight01Icon} size={16} />,
      },
    ]
    const more: Command[] =
      scope !== 'all' || !rest
        ? []
        : group.plugin
          ? showAll(`${EXPAND}${group.key}`)
          : scopeOf
            ? showAll(`${SHOW_ALL}${scopeOf}`)
            : []
    const logo = group.plugin && (
      <PluginTile name={group.plugin.name} icon={group.plugin.icon} size={14} />
    )
    return { id: group.key, label, logo, commands: [...group.items.map(commandOf), ...more] }
  })

  const scopes = SCOPES.map((id) => ({
    id,
    label: t(`search.scope.${id}`),
    count: id === 'all' ? undefined : results.counts[id],
  }))

  const asksConversations = scope === 'conversations' || scope === 'all'
  const percent = conversations.indexing
    ? Math.min(99, Math.floor((conversations.indexing.done / conversations.indexing.total) * 100))
    : null
  const indexingNote = percent === null ? null : t('search.indexing', { percent })
  const empty: ReactNode =
    (scope === 'artifacts' && !artifactsLoaded) ||
    (scope === 'bots' && !botsLoaded) ||
    (scope === 'tasks' && !tasksLoaded) ? (
      <div className="kettu-search-empty">
        <span>{t('search.loading')}</span>
      </div>
    ) : asksConversations && conversations.searching ? (
      // A quick answer shows nothing in between; a slow one shows rows where the results will be.
      <div className="kettu-search-empty" role="status">
        {conversations.slow &&
          (scope === 'conversations' ? (
            <ConversationSkeleton />
          ) : (
            <span>{t('search.searching')}</span>
          ))}
      </div>
    ) : asksConversations && conversations.failures.length > 0 ? (
      <div className="kettu-search-empty" role="alert">
        <b>{t('search.failed')}</b>
        <span title={conversations.failures[0]}>{conversations.failures[0]}</span>
        <Button size="xs" variant="outline" className="mx-auto" onClick={conversations.retry}>
          {t('common:actions.retry')}
        </Button>
      </div>
    ) : scope === 'conversations' && (!trimmed || conversations.short) ? (
      <div className="kettu-search-empty">
        <b>{t(trimmed ? 'search.minChars' : 'search.none.conversations')}</b>
      </div>
    ) : (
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
            scope === 'conversations' ||
            (scope === 'all' && !conversations.short)) && (
            <div className="kettu-search-empty__archived">
              {archivedSessionMatches > 0 && (
                <span>{t('search.archivedMatches', { count: archivedSessionMatches })}</span>
              )}
              <Button
                size="xs"
                variant="outline"
                className="mx-auto"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setIncludeArchived(true)}
              >
                {t('search.tryIncludeArchived')}
              </Button>
            </div>
          )}
        {indexingNote && asksConversations && <span>{indexingNote}</span>}
      </div>
    )

  const localHostName = useLocalHostLabel(t('hosts.thisComputer'))

  // What the conversation search could not reach or has not finished, under the results.
  const hostName = (hostId: string | null): string =>
    hostId === null
      ? localHostName
      : (others.find((host) => host.id === hostId)?.name ?? t('hosts.unknown'))
  const notes = [
    // The empty state says it already, in its own words.
    results.groups.length === 0 && asksConversations ? null : indexingNote,
    conversations.away.length > 0 &&
      t('search.hostsAway', { hosts: conversations.away.join(', ') }),
    conversations.waiting.length > 0 &&
      t('search.hostsSlow', { hosts: conversations.waiting.map(hostName).join(', ') }),
    conversations.failures.length > 0 &&
      conversations.hits.length > 0 &&
      t('search.hostsFailed', { count: conversations.failures.length }),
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
      <Icon icon={Archive01Icon} size={13} />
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
      labels={{ input: t('nav.search'), scopes: t('search.scopes'), list: t('nav.search') }}
      mark={mark}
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
        if (id.startsWith(SHOW_ALL)) return setScope(id.slice(SHOW_ALL.length) as SearchScope)
        if (id.startsWith(EXPAND)) {
          return setExpanded((open) => new Set(open).add(id.slice(EXPAND.length)))
        }
        const entry = byKey.get(id)
        if (!entry) return
        showSearch(false)
        openEntry(entry)
      }}
    />
  )
}

const ACTION_ICON: Record<SearchAction, IconSvgElement> = {
  newSession: PencilEdit02Icon,
  newBot: Add01Icon,
  newWorkflow: WORKFLOW_ICON,
  manageRoles: UserStar01Icon,
  newRole: Add01Icon,
  openProject: FolderOpenIcon,
  openOverview: KanbanIcon,
  openUsage: PieChartIcon,
  openArtifacts: StackStarIcon,
  openRoutines: TimeScheduleIcon,
  openMarketplace: Store01Icon,
  openRemoteDesktop: ComputerIcon,
  openSettings: Settings02Icon,
  showShortcuts: KeyboardIcon,
  toggleSidebar: SidebarLeftIcon,
  starKettu: StarIcon,
}

const KIND_ICON: Record<ArtifactKind, IconSvgElement> = {
  document: File01Icon,
  slides: Presentation01Icon,
  web: BrowserIcon,
  canvas: PaintBoardIcon,
  sheet: GridTableIcon,
}

/** One result as the menu's row: its mark, its name, a line about it and when, and its keys. */
function commandOf(entry: SearchEntry): Command {
  const base = {
    id: entry.key,
    label: entry.title,
    hint: entry.meta ?? undefined,
    trail: entry.trailing ?? undefined,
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
        icon: <Icon icon={entry.icon ? VIEW_ICONS[entry.icon] : FlashIcon} size={16} />,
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
