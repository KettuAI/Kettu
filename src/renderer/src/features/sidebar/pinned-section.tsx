// The top cross-computer Pinned section shared by Classic (both By computer and Flat/one-computer)
// and Activity bar styles. Three blocks 8 px apart: Bots (groups first) -> Projects (groups first)
// -> Sessions and tasks. Hidden completely when empty unless a supported pinnable item is dragged.

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import {
  Add01Icon,
  ArrowRight01Icon,
  FolderAddIcon,
  MoreHorizontalIcon,
  PinIcon,
  SortingAZ02Icon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import {
  PINNED_PROJECT_SORT_MODES,
  PINNED_SESSION_SORT_MODES,
  type PinnedProjectSortMode,
  type PinnedSessionSortMode,
  type Project,
} from '@shared/agent-host'
import { botGroupKey, type BotGroupRow } from '@shared/bot-groups'
import { mergePinnedSessionOrder, reorderPinnedProjectOrder } from '@shared/session-pin'
import type { GlobalSidebarBotEntry } from '@shared/sidebar-bots'
import {
  mergePinnedOrder,
  seedPinnedBotIds,
  seedPinnedFolderKeys,
  seedPinnedRowIds,
} from '@shared/sidebar-pin-model'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { registerSidebarSortGroup } from '@renderer/features/split/sidebar-reorder'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { useBotGroupsStore } from '@renderer/stores/bot-groups'
import {
  canReorderPinnedProjects,
  canSortPinnedSessions,
  findProjectForPath,
  hostSupportsSidebarPins,
  isProjectArchived,
  isSessionInArchivedProject,
  noProjectKey,
  pinnedFolderKey,
  pinnedFolders,
  pinnedProjectSort,
  useProjectsStore,
} from '@renderer/stores/projects'
import {
  hostGroup,
  noProjectGroup,
  pinnedTree,
  reorderRowIds,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { pinnedTasks, useTasksStore } from '@renderer/stores/tasks'
import { openBot, PINNED_GROUP, useViewStore } from '@renderer/stores/view'
import type { BotFoldState } from './bot-group-hooks'
import { BotRow } from './bot-group'
import { dissolveBotGroup, renameBotGroup, setBotGroupCollapsed } from './bot-group-actions'
import { BotsFoldState } from './bot-head'
import { NO_SECTION_DRAG } from './group-drag'
import { GroupSection } from './group-section'
import { HostHoverContext } from './host-hover-context'
import { NewBotHostPickerButton } from './new-bot-button'
import { runPinBotGroup, runPinProjectGroup } from './pin-actions'
import { dissolveGroupAndCleanup, openProjectIntoGroup } from './project-group-actions'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { RowHostName } from './row-host-name'
import type { RowStatus } from './row-status'
import { RowEnd, SessionIndicator } from './session-indicator'
import { SessionRow } from './session-row'
import { SidebarFold } from './sidebar-fold'
import { toggleGroup } from './sidebar-group-actions'
import { MenuWhat } from './sidebar-menu-parts'
import { SortableGroup, SortableList } from './sortable-list'
import { useIsGroupTabStop } from './tab-stop-store'
import { TaskRow } from './task-row'
import {
  usePinnedSectionModel,
  type PinnedProjectGroupRow,
  type PinnedSectionModel,
} from './use-pinned-section-model'
import type { SidebarStatusMatches } from './use-sidebar-status-matches'

const QUIET_STATUS: RowStatus = {
  waiting: 0,
  failed: false,
  running: false,
  interrupted: false,
  background: null,
  starting: false,
  unread: false,
}

function FoldedPinIndicator({ state }: { state: BotFoldState | null }) {
  if (!state) return null
  const status: RowStatus = {
    ...QUIET_STATUS,
    waiting: state === 'waiting' ? 1 : 0,
    failed: state === 'failed',
    running: state === 'running',
    unread: state === 'unread',
  }
  return <SessionIndicator status={status} expiring={null} />
}

/**
 * The Pinned section's `...` and context menu:
 * Sort projects › (Manual, Recent activity, Name), Sort sessions › (5 modes), Collapse / Expand.
 */
export function PinnedSectionMenuItems({
  open,
  onToggle,
}: {
  open: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('sidebar')
  const projectSort = useProjectsStore((s) => pinnedProjectSort(s.noProjects))
  const sessionSort = useProjectsStore(
    (s) => s.noProjects[noProjectKey(null)]?.pinnedSessionSort ?? 'pin',
  )
  const canSortSessions = useProjectsStore((s) =>
    canSortPinnedSessions(s.noProjects[noProjectKey(null)]),
  )

  return (
    <>
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <MenuGlyph icon={SortingAZ02Icon} />
          {t('pinned.sortProjects')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <DropdownMenuGroup>
            <DropdownMenuRadioGroup
              value={projectSort}
              onValueChange={(next) =>
                useProjectsStore
                  .getState()
                  .setPinnedProjectSort(next as PinnedProjectSortMode)
                  .catch((error: unknown) =>
                    toast(errorMessage(error), undefined, { tone: 'warning' }),
                  )
              }
            >
              {PINNED_PROJECT_SORT_MODES.map((mode) => (
                <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
                  {t(`pinned.sortProjectsMode.${mode}`)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {canSortSessions && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <MenuGlyph icon={SortingAZ02Icon} />
            {t('pinned.sortSessions')}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuGroup>
              <DropdownMenuRadioGroup
                value={sessionSort}
                onValueChange={(next) =>
                  useProjectsStore
                    .getState()
                    .setPinnedSessionSort(next as PinnedSessionSortMode)
                    .catch((error: unknown) =>
                      toast(errorMessage(error), undefined, { tone: 'warning' }),
                    )
                }
              >
                {PINNED_SESSION_SORT_MODES.map((mode) => (
                  <DropdownMenuRadioItem key={mode} value={mode} closeOnClick>
                    {t(`sort.${mode}`)}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onClick={onToggle}>
        {t(open ? 'pinned.collapse' : 'pinned.expand')}
      </DropdownMenuItem>
    </>
  )
}

/** Dashed drop slot shown at the top while Pinned is empty and a supported item is dragged. */
export function PinnedDropSlot({ hot }: { hot: boolean }) {
  const { t } = useTranslation('sidebar')
  return (
    <div className="kettu-pin-slot" data-pin-slot="" data-hot={hot ? '' : undefined}>
      <Glyph icon={PinIcon} size={13} />
      <span>{t('pinned.dropSlot')}</span>
    </div>
  )
}

/** Shared three-block body rendered inside Classic `PinnedSection` and Activity bar's Pinned view. */
export const PinnedSectionBody = memo(function PinnedSectionBody({
  model,
  allProjects,
  away,
  renderProject,
}: {
  model: PinnedSectionModel
  allProjects: readonly Project[]
  away: readonly string[]
  renderProject: (
    project: Project | null,
    hostId: string | null,
    away: boolean,
    handleRef?: (element: Element | null) => void,
  ) => ReactNode
}) {
  const { t } = useTranslation(['sidebar', 'bots'])
  const awaySet = useMemo(() => new Set(away), [away])
  const sessionStatusFilters = useViewStore((s) => s.sessionStatusFilters)
  const hasStatusFilters = sessionStatusFilters.length > 0
  const noProjects = useProjectsStore((s) => s.noProjects)
  const localNoProject = noProjects[noProjectKey(null)]
  const sessSortMode: PinnedSessionSortMode = localNoProject?.pinnedSessionSort ?? 'pin'
  const sessCustomOrder = localNoProject?.pinnedSessionOrder
  const canSortSess = canSortPinnedSessions(localNoProject)

  // Reorder Bots inside Pinned.
  const handleBotMove = useCallback(
    (from: number, to: number) => {
      const shown = model.bots.map((entry) => entry.bot.id)
      const allPinnedBotIds = seedPinnedBotIds(useBotGroupsStore.getState().byHost)
      const next = mergePinnedOrder(
        localNoProject?.pinnedBotOrder,
        shown,
        from,
        to,
        allPinnedBotIds,
      )
      if (!next) return
      useProjectsStore
        .getState()
        .setPinnedBotOrder(next)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [model.bots, localNoProject?.pinnedBotOrder],
  )

  // Reorder pinned projects & No project inside Pinned (switches pinned project sort to Manual).
  const canReorderFolders =
    !hasStatusFilters && canReorderPinnedProjects(localNoProject) && model.folders.length > 1
  const handleFolderMove = useCallback(
    (from: number, to: number) => {
      const { projects: allHostProjects, noProjects: allNoProjects } = useProjectsStore.getState()
      const projSortMode = pinnedProjectSort(allNoProjects)
      const globalOrder = seedPinnedFolderKeys(
        pinnedFolders(allHostProjects, allNoProjects, null).map((folder) => ({
          key: pinnedFolderKey(folder),
          pinnedAt: folder.pinnedAt,
          pinScope: folder.pinScope,
        })),
      )
      const nextOrder = reorderPinnedProjectOrder(
        projSortMode === 'custom' ? localNoProject?.pinnedProjectOrder : undefined,
        model.folders.map(pinnedFolderKey),
        from,
        to,
        globalOrder,
      )
      if (!nextOrder) return
      useProjectsStore
        .getState()
        .setPinnedProjectSort('custom', nextOrder)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [model.folders, localNoProject?.pinnedProjectOrder],
  )

  // Reorder pinned sessions & tasks inside Pinned.
  const persistPinnedSort = useCallback(
    (nextSort: PinnedSessionSortMode, order?: readonly string[]) => {
      useProjectsStore
        .getState()
        .setPinnedSessionSort(nextSort, order)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [],
  )

  const readGlobalPinnedRowIds = useCallback(() => {
    const allSessions = pinnedTree(useSessionsStore.getState().byId)
      .filter((node) => !isSessionInArchivedProject(node.summary, allProjects))
      .map((node) => node.summary)
    const allTasks = pinnedTasks(useTasksStore.getState().summaries).filter((task) => {
      const owner = findProjectForPath(allProjects, task.projectPath)
      return !(owner && isProjectArchived(owner))
    })
    return seedPinnedRowIds(allSessions, allTasks)
  }, [allProjects])

  const handleRowReorder = useCallback(
    (rowId: string, targetId: string, position: 'before' | 'after') => {
      if (hasStatusFilters) return
      const currentIds = model.rows.map((r) => r.id)
      const reordered = reorderRowIds(currentIds, rowId, targetId, position)
      if (!reordered) return
      const nextOrder = mergePinnedSessionOrder({
        sortMode: sessSortMode,
        customOrder: sessCustomOrder,
        globalOrder: readGlobalPinnedRowIds(),
        reordered,
      })
      const prevSort = sessSortMode
      const prevOrder = sessCustomOrder
      persistPinnedSort('custom', nextOrder)
      if (prevSort !== 'custom') {
        toast(t('sort.switchedToCustom', { name: t('pinned.label') }), {
          label: t('sort.undo'),
          onClick: () => persistPinnedSort(prevSort, prevOrder ?? []),
        })
      }
    },
    [
      hasStatusFilters,
      model.rows,
      persistPinnedSort,
      readGlobalPinnedRowIds,
      sessCustomOrder,
      sessSortMode,
      t,
    ],
  )

  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    const element = listRef.current
    if (!canSortSess || hasStatusFilters || !element || model.rows.length < 2) {
      registerSidebarSortGroup(PINNED_GROUP, null)
      return
    }
    registerSidebarSortGroup(PINNED_GROUP, { element, onReorder: handleRowReorder })
    return () => registerSidebarSortGroup(PINNED_GROUP, null)
  }, [canSortSess, hasStatusFilters, model.rows.length, handleRowReorder])

  const parentHover = useContext(HostHoverContext)
  const pinsHover = useMemo(
    () => (parentHover ? { ...parentHover, inPins: true } : null),
    [parentHover],
  )
  const hasBotsBlock = model.botGroups.length > 0 || model.bots.length > 0
  const hasProjectsBlock = model.projectGroups.length > 0 || model.folders.length > 0
  const hasSessionsBlock = model.rows.length > 0

  const body = (
    <div className="kettu-host-body kettu-pins-body">
      {hasBotsBlock && (
        <div className="kettu-bot-list">
          <div className="kettu-bot-rows kettu-pg-list flex shrink-0 flex-col">
            {model.botGroups.map((row) => (
              <PinnedBotGroupRow
                key={row.id}
                row={row}
                entries={model.botGroupMembers.get(row.id) ?? []}
                away={row.parts.every((part) => part.hostId !== null && awaySet.has(part.hostId))}
              />
            ))}
            {model.bots.length > 0 && (
              <div className={cn(model.botGroups.length > 0 && 'kettu-pg-ungrouped')}>
                <SortableList
                  className="kettu-bot-rows"
                  onMove={handleBotMove}
                  onPress={(id) => openBot(id)}
                >
                  {model.bots.map((entry, index) => (
                    <SortableGroup
                      key={entry.bot.id}
                      id={entry.bot.id}
                      index={index}
                      disabled={model.bots.length < 2}
                      host={hostGroup(entry.hostId)}
                    >
                      {(handleRef) => (
                        <BotRow
                          bot={entry.bot}
                          hostId={entry.hostId}
                          away={entry.away}
                          handleRef={handleRef}
                        />
                      )}
                    </SortableGroup>
                  ))}
                </SortableList>
              </div>
            )}
          </div>
        </div>
      )}
      {hasProjectsBlock && (
        <div className="kettu-pins-block">
          {model.projectGroups.map((pg) => (
            <PinnedProjectGroupSection
              key={pg.key}
              row={pg}
              awaySet={awaySet}
              renderProject={renderProject}
            />
          ))}
          {model.folders.length > 0 && (
            <SortableList onMove={handleFolderMove} onPress={toggleGroup}>
              {model.folders.map(({ project, hostId: folderHost }, index) => {
                const folderKey = project?.path ?? noProjectGroup(folderHost)
                const folderAway = folderHost !== null && awaySet.has(folderHost)
                return (
                  <SortableGroup
                    key={folderKey}
                    id={folderKey}
                    index={index}
                    disabled={!canReorderFolders}
                    host={hostGroup(folderHost)}
                  >
                    {(handleRef) => renderProject(project, folderHost, folderAway, handleRef)}
                  </SortableGroup>
                )
              })}
            </SortableList>
          )}
        </div>
      )}
      {hasSessionsBlock && (
        <ul ref={listRef} data-pinned-rows="" className="kettu-pins-block">
          <RenameScope value={PINNED_GROUP}>
            <AnimatePresence initial={false}>
              {model.rows.map((row) =>
                row.kind === 'session' ? (
                  <SessionRow
                    key={row.id}
                    node={row.node}
                    stoppedTasks={row.stoppedTasks}
                    sortGroupKey={
                      canSortSess && !hasStatusFilters && model.rows.length > 1
                        ? PINNED_GROUP
                        : undefined
                    }
                  />
                ) : row.kind === 'task' ? (
                  <TaskRow
                    key={row.id}
                    task={row.task}
                    origin={row.origin}
                    sortGroupKey={
                      canSortSess && !hasStatusFilters && model.rows.length > 1
                        ? PINNED_GROUP
                        : undefined
                    }
                  />
                ) : null,
              )}
            </AnimatePresence>
          </RenameScope>
          <GroupRenameHints scope={PINNED_GROUP} />
        </ul>
      )}
    </div>
  )
  return pinsHover ? <HostHoverContext value={pinsHover}>{body}</HostHoverContext> : body
})

function PinnedBotGroupRow({
  row,
  entries,
  away,
}: {
  row: BotGroupRow
  entries: readonly GlobalSidebarBotEntry[]
  away: boolean
}) {
  const { t } = useTranslation('bots')
  const open = useViewStore(
    (s) => !row.parts.some((part) => s.collapsedProjects[botGroupKey(part)]),
  )
  const partHosts = useMemo(() => [...new Set(row.parts.map((part) => part.hostId))], [row.parts])
  const [adding, setAdding] = useState(false)
  const addLabel = t('sidebar.groups.newBot')
  const items = useMemo(
    () =>
      entries.map((entry) => ({
        path: entry.bot.id,
        name: entry.bot.name,
        groupId: row.id,
        entry,
      })),
    [entries, row.id],
  )
  return (
    <div
      data-pin-key={`bot-group:${row.id}`}
      data-row-host={partHosts.length === 1 ? hostGroup(partHosts[0] ?? null) : undefined}
    >
      <GroupSection
        group={row}
        items={items}
        collapseKey={row.id}
        open={open}
        away={away}
        busy={adding}
        drag={NO_SECTION_DRAG}
        pinned
        onTogglePin={() => void runPinBotGroup(row, false)}
        what={<MenuWhat name={row.name} hostId={partHosts[0] ?? null} hostIds={partHosts} />}
        hostName={partHosts.length === 1 ? <RowHostName hostId={partHosts[0] ?? null} /> : null}
        status={<BotsFoldState entries={entries} />}
        addItem={null}
        addButton={
          <NewBotHostPickerButton
            hosts={partHosts}
            label={addLabel}
            groupName={row.name}
            buttonClassName="ui-as-chat-row__tool"
            onOpenChange={setAdding}
          />
        }
        renameLabel={t('sidebar.groups.renameAria')}
        emptyText={(key) =>
          t(key === 'projectGroup.emptyHint' ? 'sidebar.groups.emptyHint' : 'sidebar.groups.empty')
        }
        onToggle={() => setBotGroupCollapsed(row.parts, open)}
        onRename={(name) => void renameBotGroup(row, name)}
        onDissolve={() => void dissolveBotGroup(row)}
        onCreateGroup={() => {}}
        renderItem={(item, handleRef) => (
          <BotRow
            bot={item.entry.bot}
            hostId={item.entry.hostId}
            away={item.entry.away}
            handleRef={handleRef}
          />
        )}
      />
    </div>
  )
}

function PinnedProjectGroupSection({
  row,
  awaySet,
  renderProject,
}: {
  row: PinnedProjectGroupRow
  awaySet: ReadonlySet<string>
  renderProject: (
    project: Project | null,
    hostId: string | null,
    away: boolean,
    handleRef?: (element: Element | null) => void,
  ) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const partHosts = useMemo(() => [...new Set(row.parts.map((part) => part.hostId))], [row.parts])
  const primary = row.parts[0]!
  const away = partHosts.every((h) => h !== null && awaySet.has(h))
  const open = useViewStore((s) => !s.collapsedProjects[row.key])
  const noProjects = useProjectsStore((s) => s.noProjects)
  const canUnpin = row.parts.some((part) => hostSupportsSidebarPins(noProjects, part.hostId))
  const openIntoLabel = t('projectGroup.menu.openProjectInto')
  const items = useMemo(
    () =>
      row.projects.map((project) => ({
        path: project.path,
        name: project.name,
        groupId: primary.group.id,
        project,
      })),
    [row.projects, primary.group.id],
  )
  return (
    <div
      data-pin-key={`project-group:${row.key}`}
      data-row-host={partHosts.length === 1 ? hostGroup(partHosts[0] ?? null) : undefined}
    >
      <GroupSection
        group={{ id: primary.group.id, name: row.name }}
        items={items}
        collapseKey={row.key}
        open={open}
        away={away}
        drag={NO_SECTION_DRAG}
        pinned
        pinDisabled={!canUnpin}
        onTogglePin={() => void runPinProjectGroup(row.parts, false)}
        what={<MenuWhat name={row.name} hostId={primary.hostId} hostIds={partHosts} />}
        hostName={partHosts.length === 1 ? <RowHostName hostId={primary.hostId} /> : null}
        status={null}
        addItem={
          <DropdownMenuItem
            disabled={away}
            onClick={() => openProjectIntoGroup(primary.hostId, primary.group)}
          >
            <MenuGlyph icon={FolderAddIcon} />
            {openIntoLabel}
          </DropdownMenuItem>
        }
        addButton={
          !away && (
            <button
              type="button"
              tabIndex={-1}
              aria-label={openIntoLabel}
              title={openIntoLabel}
              onClick={() => openProjectIntoGroup(primary.hostId, primary.group)}
              className="ui-as-chat-row__tool"
            >
              <Glyph icon={Add01Icon} size={14} />
            </button>
          )
        }
        renameLabel={t('projectGroup.renameAria')}
        emptyText={(key) => t(key)}
        onToggle={() => toggleGroup(row.key)}
        onRename={(name) => {
          for (const part of row.parts) {
            void useProjectsStore
              .getState()
              .renameGroup(part.hostId, part.group.id, name)
              .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
          }
        }}
        onDissolve={() => {
          for (const part of row.parts) void dissolveGroupAndCleanup(part.hostId, part.group)
        }}
        onCreateGroup={() => {}}
        renderItem={(item, handleRef) => {
          const h = hostOfPath(item.project.path)
          return renderProject(item.project, h, h !== null && awaySet.has(h), handleRef)
        }}
      />
    </div>
  )
}

/**
 * Top-of-sidebar `Pinned` section for the Classic sidebar (both By computer and Flat/single-host).
 */
export const PinnedSection = memo(function PinnedSection({
  hosts,
  away,
  projects,
  allProjects,
  statusMatches,
  hasHostLayer,
  renderProject,
}: {
  hosts: readonly (string | null)[]
  away: readonly string[]
  projects: readonly Project[]
  allProjects: readonly Project[]
  statusMatches?: SidebarStatusMatches | null
  hasHostLayer: boolean
  renderProject: (
    project: Project | null,
    hostId: string | null,
    away: boolean,
    handleRef?: (element: Element | null) => void,
  ) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const model = usePinnedSectionModel({
    hosts,
    away,
    projects,
    allProjects,
    statusMatches,
    hasHostLayer,
  })
  const open = useViewStore((s) => !s.collapsedProjects[PINNED_GROUP])
  const tabStop = useIsGroupTabStop(PINNED_GROUP)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  if (ctxOpen && !ctxMounted) setCtxMounted(true)

  const onToggle = useCallback(() => toggleGroup(PINNED_GROUP), [])
  const label = t('pinned.label')

  if (model.count === 0 && !model.showDropSlot) return null

  const menuItems =
    moreMounted || ctxMounted ? <PinnedSectionMenuItems open={open} onToggle={onToggle} /> : null

  const moreButton = (
    <DropdownMenu
      open={moreOpen}
      onOpenChange={(next) => {
        setMoreOpen(next)
        if (next) setMoreMounted(true)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMoreMounted(false)
      }}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            tabIndex={-1}
            aria-label={t('rowMenu.more')}
            title={t('rowMenu.more')}
            className="ui-as-chat-row__tool"
          />
        }
      >
        <Glyph icon={MoreHorizontalIcon} size={15} />
      </DropdownMenuTrigger>
      {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
    </DropdownMenu>
  )

  const header =
    model.count === 0 ? null : hasHostLayer ? (
      <div
        className="ui-as-chat-folder-row kettu-host-row"
        data-has-tools=""
        data-menu={moreOpen || ctxOpen || undefined}
      >
        <ContextMenu
          onOpenChange={(next) => {
            setCtxOpen(next)
            if (next) setCtxMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setCtxMounted(false)
          }}
        >
          <ContextMenuTrigger
            render={
              <button
                type="button"
                data-sidebar-row=""
                data-sidebar-group={PINNED_GROUP}
                tabIndex={tabStop ? 0 : -1}
                aria-expanded={open}
                onClick={onToggle}
                onKeyDown={(event) => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                    event.preventDefault()
                    setMoreOpen(true)
                  } else if (event.key === 'ArrowRight' && !open) onToggle()
                  else if (event.key === 'ArrowLeft' && open) onToggle()
                }}
                data-kettu-slot="sidebar-item"
                className="ui-as-side__item ui-as-chat-folder kettu-host-row__item"
              >
                <span className="kettu-host-row__logo" aria-hidden>
                  <Glyph icon={PinIcon} size={14} />
                </span>
                <span className="ui-as-side__text">
                  {label}
                  <span className="kettu-pins-count">{model.count}</span>
                </span>
                <span className="ui-as-chat-folder__arrow" aria-hidden>
                  <Glyph icon={ArrowRight01Icon} size={13} />
                </span>
                <RowEnd empty={open || model.foldedState === null}>
                  <span className="kettu-host-row__end">
                    {!open && <FoldedPinIndicator state={model.foldedState} />}
                  </span>
                </RowEnd>
              </button>
            }
          />
          {ctxMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>
        <span className="ui-as-chat-row__tools">{moreButton}</span>
      </div>
    ) : (
      <div
        className="kettu-host-head kettu-bots-head kettu-pins-label"
        data-folded={!open || undefined}
        data-menu={moreOpen || ctxOpen || undefined}
      >
        <ContextMenu
          onOpenChange={(next) => {
            setCtxOpen(next)
            if (next) setCtxMounted(true)
          }}
          onOpenChangeComplete={(next) => {
            if (!next) setCtxMounted(false)
          }}
        >
          <ContextMenuTrigger
            render={
              <button
                type="button"
                data-sidebar-row=""
                data-sidebar-group={PINNED_GROUP}
                tabIndex={tabStop ? 0 : -1}
                aria-expanded={open}
                onClick={onToggle}
                onKeyDown={(event) => {
                  if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                    event.preventDefault()
                    setMoreOpen(true)
                  } else if (event.key === 'ArrowRight' && !open) onToggle()
                  else if (event.key === 'ArrowLeft' && open) onToggle()
                }}
                className="ui-as-side__label kettu-host-label kettu-side-label"
              >
                <span className="kettu-host-label__name">{label}</span>
                <span className="kettu-bots-head__count">{model.count}</span>
                <span className="kettu-side-label__arrow" aria-hidden>
                  <Glyph icon={ArrowRight01Icon} size={12} />
                </span>
              </button>
            }
          />
          {ctxMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>
        {!open && model.foldedState && (
          <span className="kettu-pins-label__end">
            <FoldedPinIndicator state={model.foldedState} />
          </span>
        )}
        <span className="kettu-bots-head__tools">{moreButton}</span>
      </div>
    )

  return (
    <section
      className="ui-as-side__group kettu-pins-section"
      role="group"
      aria-label={label}
      data-pins=""
      data-drop-hot={model.count > 0 && model.dropHot ? '' : undefined}
    >
      {header}
      {model.showDropSlot && <PinnedDropSlot hot={model.dropHot} />}
      {model.count > 0 && (
        <SidebarFold open={open}>
          <PinnedSectionBody
            model={model}
            allProjects={allProjects}
            away={away}
            renderProject={renderProject}
          />
        </SidebarFold>
      )}
    </section>
  )
})
