import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  DragDropProvider,
  DragOverlay,
  PointerSensor,
  useDraggable,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  ArrowUp01Icon,
  FolderAddIcon,
  FolderLibraryIcon,
  FolderRemoveIcon,
  Layers01Icon,
  MoreHorizontalIcon,
  PencilEdit01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { Project, ProjectGroup } from '@shared/agent-host'
import type { HostSidebarEntry } from '@shared/project-sort'
import { SORTABLE_DROP_SLOP_Y_PX } from '@shared/sidebar-sortable'
import {
  aggregateProjectGroupStatus,
  MAX_PROJECT_GROUP_NAME,
  partitionProjectsByGroup,
  projectGroupCollapseKey,
  reorderProjectGroupIds,
  resolveProjectDropPlan,
  resolveProjectGroupEmptyState,
  validateProjectGroupName,
  type ProjectDropPlan,
  type ProjectGroupStatusCounts,
} from '@shared/project-groups'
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
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { addProjectFromDialog, newSession } from '@renderer/app/actions'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { ProjectMark } from '@renderer/features/shell/project-icon'
import { errorMessage } from '@renderer/lib/host'
import { placeCaret } from '@renderer/lib/rename-caret'
import { isProjectRepository } from '@renderer/stores/project-repos'
import { ownedProjectFolders, useProjectsStore } from '@renderer/stores/projects'
import {
  groupSessionTree,
  projectGroupSummaries,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { listedTasks, useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import { folderStatusCounts, folderStatusText } from './folder-status'
import { dissolveGroupAndCleanup } from './project-group-actions'
import { SessionIndicator } from './session-indicator'
import { MenuWhat } from './sidebar-menu-parts'
import { useIsGroupTabStop } from './tab-stop-store'
import { useRenaming } from './use-renaming'
import { RowHostName } from './row-host-name'

const pointerDefaults = PointerSensor.defaults.activationConstraints
const projectGroupSensors = [
  PointerSensor.configure({
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function' ? pointerDefaults(event, source) : pointerDefaults
      // Mouse defaults are [Delay, Distance]; keep Distance only so clicking/holding never fights expand/collapse.
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
]

type DragSourceData =
  | { kind: 'project'; path: string; name: string; groupId: string | null }
  | { kind: 'group'; groupId: string; name: string }

type ResolvedDropTarget =
  | {
      kind: 'group-slot'
      targetGroupId: string
      position: 'before' | 'after'
      nextIds: string[]
    }
  | {
      kind: 'into-group'
      groupId: string
      draggedPath: string
      plan: ProjectDropPlan
    }
  | {
      kind: 'to-ungrouped'
      draggedPath: string
      plan: ProjectDropPlan
    }
  | {
      kind: 'project-slot'
      targetPath: string
      position: 'before' | 'after'
      draggedPath: string
      plan: ProjectDropPlan
    }

interface DragEntryProps {
  id: string
  data: DragSourceData
  disabled: boolean
}

let nextDragToken = 0

class DragEntry {
  readonly token: string
  private props: DragEntryProps
  private element: Element | null = null
  private bindRef: ((element: Element | null) => void) | null = null
  private listeners = new Set<() => void>()

  constructor(token: string, props: DragEntryProps) {
    this.token = token
    this.props = props
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getProps = (): DragEntryProps => this.props

  updateProps(id: string, data: DragSourceData, disabled: boolean): void {
    const prev = this.props
    const sameData =
      prev.data.kind === data.kind &&
      prev.data.name === data.name &&
      (prev.data.kind === 'group' && data.kind === 'group'
        ? prev.data.groupId === data.groupId
        : prev.data.kind === 'project' &&
          data.kind === 'project' &&
          prev.data.path === data.path &&
          prev.data.groupId === data.groupId)
    if (prev.id === id && prev.disabled === disabled && sameData) return
    this.props = { id, data, disabled }
    for (const listener of this.listeners) listener()
  }

  setElement = (element: Element | null): void => {
    this.element = element
    this.bindRef?.(element)
  }

  bind(ref: (element: Element | null) => void): () => void {
    this.bindRef = ref
    ref(this.element)
    return () => {
      if (this.bindRef === ref) this.bindRef = null
      ref(null)
    }
  }
}

class DragRegistry {
  private entries = new Map<string, DragEntry>()
  private snapshot: readonly DragEntry[] = []
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): readonly DragEntry[] => this.snapshot

  mount(entry: DragEntry): void {
    if (this.entries.get(entry.token) === entry) return
    this.entries.set(entry.token, entry)
    this.emit()
  }

  unmount(entry: DragEntry): void {
    if (this.entries.get(entry.token) !== entry) return
    this.entries.delete(entry.token)
    this.emit()
  }

  private emit(): void {
    this.snapshot = Array.from(this.entries.values())
    for (const listener of this.listeners) listener()
  }
}

const DragRegistryContext = createContext<DragRegistry | null>(null)

function useProjectGroupHandle(
  id: string,
  data: DragSourceData,
  disabled: boolean,
): (element: Element | null) => void {
  const registry = useContext(DragRegistryContext)
  const [entry] = useState(() => new DragEntry(String(++nextDragToken), { id, data, disabled }))

  useLayoutEffect(() => {
    if (!registry) return
    registry.mount(entry)
    return () => registry.unmount(entry)
  }, [registry, entry])

  useLayoutEffect(() => {
    entry.updateProps(id, data, disabled)
  }, [entry, id, data, disabled])

  return useCallback((element: Element | null) => entry.setElement(element), [entry])
}

function DragBridges({ registry }: { registry: DragRegistry }) {
  const entries = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  )
  return entries.map((entry) => <DragBridge key={entry.token} entry={entry} />)
}

function DragBridge({ entry }: { entry: DragEntry }) {
  const { id, data, disabled } = useSyncExternalStore(
    entry.subscribe,
    entry.getProps,
    entry.getProps,
  )
  const { ref } = useDraggable({ id, data, disabled })
  useLayoutEffect(() => entry.bind(ref), [entry, ref])
  return null
}

function sameDropTarget(a: ResolvedDropTarget | null, b: ResolvedDropTarget | null): boolean {
  if (a === b) return true
  if (!a || !b || a.kind !== b.kind) return false
  switch (a.kind) {
    case 'group-slot':
      return (
        b.kind === 'group-slot' && a.targetGroupId === b.targetGroupId && a.position === b.position
      )
    case 'into-group':
      return b.kind === 'into-group' && a.groupId === b.groupId && a.draggedPath === b.draggedPath
    case 'to-ungrouped':
      return b.kind === 'to-ungrouped' && a.draggedPath === b.draggedPath
    case 'project-slot':
      return (
        b.kind === 'project-slot' &&
        a.targetPath === b.targetPath &&
        a.position === b.position &&
        a.draggedPath === b.draggedPath
      )
  }
}

function pointerOf(event: DragStartEvent | DragMoveEvent | DragEndEvent): { x: number; y: number } {
  const point = 'to' in event && event.to ? event.to : event.operation.position.current
  return { x: point.x, y: point.y }
}

/**
 * Renders a host's non-pinned projects organized into named collapsible groups followed by
 * ungrouped projects, with sibling-bridge drag & drop for reordering groups and dragging projects
 * into, out of, and across groups without shadowing inner session row draggables.
 */
export const GroupedProjectList = memo(function GroupedProjectList({
  hostId,
  projects,
  groups,
  shownBotIds,
  away,
  filtered = false,
  onToggleCollapse,
  onCreateGroup,
  renderProject,
}: {
  hostId: string | null
  projects: readonly Project[]
  groups: readonly ProjectGroup[]
  shownBotIds: ReadonlySet<string> | undefined
  away: boolean
  /** True while sidebar status filters are active: hides empty groups and disables drag reorder. */
  filtered?: boolean
  onToggleCollapse: (key: string) => void
  onCreateGroup: (hostId: string | null) => void
  renderProject: (project: Project, handleRef: (element: Element | null) => void) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const allProjects = useProjectsStore((s) => s.projects)
  const shown = useMemo(() => projects.filter((project) => project.pinnedAt == null), [projects])
  const partitioned = useMemo(() => {
    const base = partitionProjectsByGroup(shown, groups)
    if (!filtered) return base
    return {
      grouped: base.grouped.filter((entry) => entry.projects.length > 0),
      ungrouped: base.ungrouped,
    }
  }, [shown, groups, filtered])
  const orderedGroupIds = useMemo(
    () => partitioned.grouped.map((entry) => entry.group.id),
    [partitioned.grouped],
  )
  const canDragProjects =
    !away && !filtered && shown.every((project) => project.order !== undefined)
  const canDragGroups = !away && !filtered && orderedGroupIds.length > 1

  const containerRef = useRef<HTMLDivElement>(null)
  const [registry] = useState(() => new DragRegistry())
  const [dragging, setDragging] = useState<DragSourceData | null>(null)
  const [dropTarget, setDropTarget] = useState<ResolvedDropTarget | null>(null)
  const draggingRef = useRef<DragSourceData | null>(null)
  const dropTargetRef = useRef<ResolvedDropTarget | null>(null)

  const setDrop = useCallback((next: ResolvedDropTarget | null) => {
    if (sameDropTarget(dropTargetRef.current, next)) return
    dropTargetRef.current = next
    setDropTarget(next)
  }, [])

  const resolveDropAt = useCallback(
    (source: DragSourceData, point: { x: number; y: number }): ResolvedDropTarget | null => {
      const container = containerRef.current
      if (!container) return null
      const sidebar = container.closest('.ui-as-side')
      const hBounds = sidebar ? sidebar.getBoundingClientRect() : container.getBoundingClientRect()
      if (point.x < hBounds.left - 12 || point.x > hBounds.right + 12) return null

      if (source.kind === 'group') {
        const groupEls = Array.from(container.querySelectorAll<HTMLElement>('[data-pg-group-id]'))
        if (groupEls.length < 2) return null
        let targetGroupId: string | null = null
        let position: 'before' | 'after' = 'after'
        for (const el of groupEls) {
          const rect = el.getBoundingClientRect()
          const midY = rect.top + rect.height / 2
          const id = el.dataset.pgGroupId!
          if (point.y < midY) {
            targetGroupId = id
            position = 'before'
            break
          }
          targetGroupId = id
          position = 'after'
        }
        if (!targetGroupId) return null
        const nextIds = reorderProjectGroupIds(
          orderedGroupIds,
          source.groupId,
          targetGroupId,
          position,
        )
        if (!nextIds) return null
        return { kind: 'group-slot', targetGroupId, position, nextIds }
      }

      // source.kind === 'project'
      // 1. Direct drop onto a group header row (collapsed, expanded, or empty).
      const headerEls = Array.from(container.querySelectorAll<HTMLElement>('[data-pg-header-id]'))
      for (const el of headerEls) {
        const rect = el.getBoundingClientRect()
        if (point.y >= rect.top && point.y <= rect.bottom) {
          const groupId = el.dataset.pgHeaderId!
          const plan = resolveProjectDropPlan({
            projects: shown,
            groups,
            draggedPath: source.path,
            target: { kind: 'into-group', groupId },
          })
          return plan ? { kind: 'into-group', groupId, draggedPath: source.path, plan } : null
        }
      }

      // 2. Direct drop onto an empty group's placeholder zone.
      const emptyEls = Array.from(container.querySelectorAll<HTMLElement>('[data-pg-empty-id]'))
      for (const el of emptyEls) {
        const rect = el.getBoundingClientRect()
        if (point.y >= rect.top && point.y <= rect.bottom) {
          const groupId = el.dataset.pgEmptyId!
          const plan = resolveProjectDropPlan({
            projects: shown,
            groups,
            draggedPath: source.path,
            target: { kind: 'into-group', groupId },
          })
          return plan ? { kind: 'into-group', groupId, draggedPath: source.path, plan } : null
        }
      }

      // 3. Before / after any visible project row (inside a group or ungrouped).
      const projectEls = Array.from(
        container.querySelectorAll<HTMLElement>('[data-pg-project-path]'),
      )
      for (const el of projectEls) {
        const wrapperRect = el.getBoundingClientRect()
        if (point.y < wrapperRect.top - 4 || point.y > wrapperRect.bottom + 4) continue
        const headerEl = el.querySelector<HTMLElement>(':scope > .ui-as-chat-folder-row') ?? el
        const headerRect = headerEl.getBoundingClientRect()
        const position: 'before' | 'after' =
          point.y < headerRect.top + headerRect.height / 2 ? 'before' : 'after'
        const targetPath = el.dataset.pgProjectPath!
        const targetGroupId = el.dataset.pgProjectGroup || null
        const plan = resolveProjectDropPlan({
          projects: shown,
          groups,
          draggedPath: source.path,
          target: { kind: 'project-slot', targetPath, targetGroupId, position },
        })
        return plan
          ? { kind: 'project-slot', targetPath, position, draggedPath: source.path, plan }
          : null
      }

      // 3b. Natural vertical overshoot below the last ungrouped project row.
      const ungroupedProjectEls = projectEls.filter((el) => !el.dataset.pgProjectGroup)
      const lastUngroupedEl = ungroupedProjectEls.at(-1)
      if (lastUngroupedEl) {
        const lastRect = lastUngroupedEl.getBoundingClientRect()
        if (point.y > lastRect.bottom && point.y <= lastRect.bottom + SORTABLE_DROP_SLOP_Y_PX) {
          const targetPath = lastUngroupedEl.dataset.pgProjectPath!
          const plan = resolveProjectDropPlan({
            projects: shown,
            groups,
            draggedPath: source.path,
            target: { kind: 'project-slot', targetPath, targetGroupId: null, position: 'after' },
          })
          return plan
            ? {
                kind: 'project-slot',
                targetPath,
                position: 'after',
                draggedPath: source.path,
                plan,
              }
            : null
        }
      }

      // 4. Ungrouped drop zone when dragging a grouped project out to top-level.
      const ungroupedEl = container.querySelector<HTMLElement>('[data-pg-ungrouped-zone]')
      if (ungroupedEl) {
        const rect = ungroupedEl.getBoundingClientRect()
        if (point.y >= rect.top - 4 && point.y <= rect.bottom + 16) {
          const plan = resolveProjectDropPlan({
            projects: shown,
            groups,
            draggedPath: source.path,
            target: { kind: 'to-ungrouped' },
          })
          return plan ? { kind: 'to-ungrouped', draggedPath: source.path, plan } : null
        }
      }

      const containerRect = container.getBoundingClientRect()
      if (
        source.groupId !== null &&
        point.y > containerRect.bottom - 12 &&
        point.y <= containerRect.bottom + 28
      ) {
        const plan = resolveProjectDropPlan({
          projects: shown,
          groups,
          draggedPath: source.path,
          target: { kind: 'to-ungrouped' },
        })
        return plan ? { kind: 'to-ungrouped', draggedPath: source.path, plan } : null
      }

      return null
    },
    [groups, orderedGroupIds, shown],
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const data = event.operation.source?.data as DragSourceData | undefined
      if (!data) return
      draggingRef.current = data
      setDragging(data)
      setDrop(resolveDropAt(data, pointerOf(event)))
    },
    [resolveDropAt, setDrop],
  )

  const handleDragMove = useCallback(
    (event: DragMoveEvent) => {
      const source = draggingRef.current
      if (!source) return
      setDrop(resolveDropAt(source, pointerOf(event)))
    },
    [resolveDropAt, setDrop],
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const target = dropTargetRef.current
      draggingRef.current = null
      dropTargetRef.current = null
      setDragging(null)
      setDropTarget(null)
      if (event.canceled || !target) return
      if (target.kind === 'group-slot') {
        useProjectsStore
          .getState()
          .reorderGroups(hostId, target.nextIds)
          .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
        return
      }
      useProjectsStore
        .getState()
        .move(target.draggedPath, target.plan.before, target.plan.groupId)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [hostId],
  )

  const moveGroupByDelta = useCallback(
    (groupId: string, delta: -1 | 1) => {
      const index = orderedGroupIds.indexOf(groupId)
      const targetIndex = index + delta
      if (index < 0 || targetIndex < 0 || targetIndex >= orderedGroupIds.length) return
      const nextIds = [...orderedGroupIds]
      const [moved] = nextIds.splice(index, 1)
      nextIds.splice(targetIndex, 0, moved!)
      useProjectsStore
        .getState()
        .reorderGroups(hostId, nextIds)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [hostId, orderedGroupIds],
  )

  const draggedProject =
    dragging?.kind === 'project'
      ? (shown.find((project) => project.path === dragging.path) ?? null)
      : null
  const showUngroupedDropZone =
    dragging?.kind === 'project' && dragging.groupId !== null && partitioned.ungrouped.length === 0

  return (
    <>
      {/* Keep the grouped list DOM outside DragDropProvider so nested session draggables stay
          registered with the outer SplitDragProvider without being shadowed. */}
      <DragRegistryContext value={registry}>
        <div
          ref={containerRef}
          className="kettu-pg-list"
          data-pg-dragging={dragging !== null || undefined}
        >
          {partitioned.grouped.map(({ group, projects: sectionProjects }, index) => (
            <ProjectGroupSection
              key={group.id}
              hostId={hostId}
              group={group}
              projects={sectionProjects}
              allProjects={allProjects}
              shownBotIds={shownBotIds}
              away={away}
              canDragGroup={canDragGroups}
              canDragProjects={canDragProjects}
              canMoveUp={index > 0}
              canMoveDown={index < partitioned.grouped.length - 1}
              isDraggingGroup={dragging?.kind === 'group' && dragging.groupId === group.id}
              groupDropPos={
                dropTarget?.kind === 'group-slot' && dropTarget.targetGroupId === group.id
                  ? dropTarget.position
                  : null
              }
              isDropInto={dropTarget?.kind === 'into-group' && dropTarget.groupId === group.id}
              draggedProjectPath={dragging?.kind === 'project' ? dragging.path : null}
              projectDropSlot={
                dropTarget?.kind === 'project-slot'
                  ? { path: dropTarget.targetPath, position: dropTarget.position }
                  : null
              }
              onToggleCollapse={onToggleCollapse}
              onMoveUp={() => moveGroupByDelta(group.id, -1)}
              onMoveDown={() => moveGroupByDelta(group.id, 1)}
              onCreateGroup={() => onCreateGroup(hostId)}
              renderProject={renderProject}
            />
          ))}
          {partitioned.ungrouped.length > 0 && (
            <div className="kettu-pg-ungrouped" data-pg-ungrouped-zone="">
              {partitioned.ungrouped.map((project) => (
                <DraggableProjectSlot
                  key={project.path}
                  project={project}
                  groupId={null}
                  disabled={!canDragProjects}
                  isDragging={dragging?.kind === 'project' && dragging.path === project.path}
                  dropPosition={
                    dropTarget?.kind === 'project-slot' && dropTarget.targetPath === project.path
                      ? dropTarget.position
                      : null
                  }
                  renderProject={renderProject}
                />
              ))}
            </div>
          )}
          {showUngroupedDropZone && (
            <div
              className="kettu-pg-ungroup-drop"
              data-pg-ungrouped-zone=""
              data-drop={dropTarget?.kind === 'to-ungrouped' ? 'into' : undefined}
            >
              {t('projectGroup.dropToUngroup')}
            </div>
          )}
        </div>
      </DragRegistryContext>
      <DragDropProvider
        sensors={projectGroupSensors}
        onDragStart={handleDragStart}
        onDragMove={handleDragMove}
        onDragEnd={handleDragEnd}
      >
        <DragBridges registry={registry} />
        <DragOverlay dropAnimation={null}>
          {dragging && (
            <div
              data-overlay-layer=""
              className="flex h-8 max-w-60 items-center gap-2 rounded-lg bg-surface py-1.5 pr-2.5 pl-2 text-ui text-primary shadow-menu"
            >
              {dragging.kind === 'group' ? (
                <Glyph icon={Layers01Icon} size={14} className="shrink-0 text-secondary" />
              ) : draggedProject ? (
                <ProjectMark
                  icon={draggedProject.icon}
                  open={false}
                  repo={isProjectRepository(draggedProject)}
                  folderSize={16}
                />
              ) : null}
              <span className="min-w-0 truncate">{dragging.name}</span>
            </div>
          )}
        </DragOverlay>
      </DragDropProvider>
    </>
  )
})

const NOOP = () => {}

/**
 * Renders a host's activity-sorted top-level entries (named project groups, ungrouped projects,
 * and optional No project group) in unified activity order with manual drag-reordering disabled
 * so switching back to manual mode preserves the user's saved project and group order.
 */
export const ActivityGroupedProjectList = memo(function ActivityGroupedProjectList({
  hostId,
  entries,
  shownBotIds,
  away,
  onToggleCollapse,
  onCreateGroup,
  renderProject,
  renderNoProject,
}: {
  hostId: string | null
  entries: readonly HostSidebarEntry<Project>[]
  shownBotIds: ReadonlySet<string> | undefined
  away: boolean
  onToggleCollapse: (key: string) => void
  onCreateGroup: (hostId: string | null) => void
  renderProject: (project: Project) => ReactNode
  renderNoProject: () => ReactNode
}) {
  const allProjects = useProjectsStore((s) => s.projects)
  return (
    <div className="kettu-pg-list" data-sort="activity">
      {entries.map((entry) => {
        if (entry.kind === 'no-project') {
          return (
            <div key={entry.key} className="kettu-pg-project-slot">
              {renderNoProject()}
            </div>
          )
        }
        if (entry.kind === 'project') {
          return (
            <div key={entry.key} className="kettu-pg-project-slot">
              {renderProject(entry.project)}
            </div>
          )
        }
        return (
          <ProjectGroupSection
            key={entry.group.id}
            hostId={hostId}
            group={entry.group}
            projects={entry.projects}
            allProjects={allProjects}
            shownBotIds={shownBotIds}
            away={away}
            canDragGroup={false}
            canDragProjects={false}
            canMoveUp={false}
            canMoveDown={false}
            isDraggingGroup={false}
            groupDropPos={null}
            isDropInto={false}
            draggedProjectPath={null}
            projectDropSlot={null}
            onToggleCollapse={onToggleCollapse}
            onMoveUp={NOOP}
            onMoveDown={NOOP}
            onCreateGroup={() => onCreateGroup(hostId)}
            renderProject={(project) => renderProject(project)}
          />
        )
      })}
    </div>
  )
})

function DraggableProjectSlot({
  project,
  groupId,
  disabled,
  isDragging,
  dropPosition,
  renderProject,
}: {
  project: Project
  groupId: string | null
  disabled: boolean
  isDragging: boolean
  dropPosition: 'before' | 'after' | null
  renderProject: (project: Project, handleRef: (element: Element | null) => void) => ReactNode
}) {
  const dragData = useMemo<DragSourceData>(
    () => ({
      kind: 'project',
      path: project.path,
      name: project.name,
      groupId,
    }),
    [project.path, project.name, groupId],
  )
  const handleRef = useProjectGroupHandle(`pg-proj:${project.path}`, dragData, disabled)
  return (
    <div
      className="kettu-pg-project-slot"
      data-pg-project-path={project.path}
      data-pg-project-group={groupId ?? ''}
      data-dragging={isDragging || undefined}
      data-drop={dropPosition || undefined}
    >
      {renderProject(project, handleRef)}
    </div>
  )
}

/**
 * Open project into a group: asks for a folder as Open project does (this computer's system
 * dialog, another host's folder browser), files the project under `groupId` and opens it in a new
 * session. `dialog` mounts where the opener lives.
 */
function useOpenProjectIntoGroup(
  hostId: string | null,
  groupId: string,
): { open: () => void; dialog: ReactNode } {
  // Null until the host's folders are first asked for, so the dialog mounts only then.
  const [browsing, setBrowsing] = useState<boolean | null>(null)
  const warn = (error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' })
  const opened = async (path: string) => {
    await useProjectsStore.getState().update(path, { groupId }).catch(warn)
    newSession(path)
  }
  return {
    open: () => {
      if (hostId !== null) {
        setBrowsing(true)
        return
      }
      void addProjectFromDialog().then((path) => (path ? opened(path) : undefined), warn)
    },
    dialog:
      hostId !== null && browsing !== null ? (
        <HostFolderDialog
          hostId={hostId}
          open={browsing}
          onOpenChange={setBrowsing}
          onOpened={(path) => {
            setBrowsing(false)
            return opened(path)
          }}
        />
      ) : null,
  }
}

const ProjectGroupSection = memo(function ProjectGroupSection({
  hostId,
  group,
  projects,
  allProjects,
  shownBotIds,
  away,
  canDragGroup,
  canDragProjects,
  canMoveUp,
  canMoveDown,
  isDraggingGroup,
  groupDropPos,
  isDropInto,
  draggedProjectPath,
  projectDropSlot,
  onToggleCollapse,
  onMoveUp,
  onMoveDown,
  onCreateGroup,
  renderProject,
}: {
  hostId: string | null
  group: ProjectGroup
  projects: readonly Project[]
  allProjects: readonly Project[]
  shownBotIds: ReadonlySet<string> | undefined
  away: boolean
  canDragGroup: boolean
  canDragProjects: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  isDraggingGroup: boolean
  groupDropPos: 'before' | 'after' | null
  isDropInto: boolean
  draggedProjectPath: string | null
  projectDropSlot: { path: string; position: 'before' | 'after' } | null
  onToggleCollapse: (key: string) => void
  onMoveUp: () => void
  onMoveDown: () => void
  onCreateGroup: () => void
  renderProject: (project: Project, handleRef: (element: Element | null) => void) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const collapseKey = projectGroupCollapseKey(hostId, group.id)
  const open = useViewStore((s) => !s.collapsedProjects[collapseKey])
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [ctxOpen, setCtxOpen] = useState(false)
  const [ctxMounted, setCtxMounted] = useState(false)
  if (ctxOpen && !ctxMounted) setCtxMounted(true)

  const headerButtonRef = useRef<HTMLButtonElement | null>(null)
  const rename = useRenaming(() => headerButtonRef.current)
  const [draftName, setDraftName] = useState(group.name)
  const [wasRenaming, setWasRenaming] = useState(false)
  if (rename.renaming !== wasRenaming) {
    setWasRenaming(rename.renaming)
    if (rename.renaming) setDraftName(group.name)
  }
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameCommittedRef = useRef(false)

  useEffect(() => {
    if (!rename.renaming) return
    renameCommittedRef.current = false
    const frame = requestAnimationFrame(() => {
      const input = renameInputRef.current
      if (!input) return
      input.focus()
      placeCaret(input)
    })
    return () => cancelAnimationFrame(frame)
  }, [rename.renaming])

  const commitRename = useCallback(
    (restoreFocus: boolean) => {
      if (renameCommittedRef.current) return
      renameCommittedRef.current = true
      const checked = validateProjectGroupName(draftName)
      rename.finish(restoreFocus)
      if (!checked.ok || checked.name === group.name) return
      useProjectsStore
        .getState()
        .renameGroup(hostId, group.id, checked.name)
        .catch((error: unknown) => toast(errorMessage(error), undefined, { tone: 'warning' }))
    },
    [draftName, group.id, group.name, hostId, rename],
  )

  const cancelRename = useCallback(
    (restoreFocus: boolean) => {
      renameCommittedRef.current = true
      rename.finish(restoreFocus)
    },
    [rename],
  )

  const dragData = useMemo<DragSourceData>(
    () => ({ kind: 'group', groupId: group.id, name: group.name }),
    [group.id, group.name],
  )
  const dragHandleRef = useProjectGroupHandle(
    `pg-grp:${group.id}`,
    dragData,
    !canDragGroup || rename.renaming,
  )
  const bindHeaderButton = useCallback(
    (element: HTMLButtonElement | null) => {
      headerButtonRef.current = element
      dragHandleRef(element)
    },
    [dragHandleRef],
  )

  const handleDissolve = () => {
    void dissolveGroupAndCleanup(hostId, group)
  }
  const openInto = useOpenProjectIntoGroup(hostId, group.id)
  // The group's + starts a session in its first project that is on disk, or, with none, opens one.
  const startIn = projects.find((project) => !project.missing) ?? null
  const startLabel = startIn
    ? t('project.newSessionIn', { name: startIn.name })
    : t('projectGroup.menu.openProjectInto')

  const toggle = () => onToggleCollapse(collapseKey)
  const isTabStop = useIsGroupTabStop(collapseKey)

  const handleHeaderKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.defaultPrevented) return
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      setMoreOpen(true)
    } else if (event.key === 'F2' && !away) {
      event.preventDefault()
      rename.start()
    } else if (event.key === 'ArrowRight' && !open) {
      toggle()
    } else if (event.key === 'ArrowLeft' && open) {
      toggle()
    }
  }

  const menuItems =
    ctxMounted || moreMounted ? (
      <>
        <MenuWhat name={group.name} hostId={hostId} />
        <DropdownMenuGroup>
          <DropdownMenuItem disabled={away} onClick={() => rename.menu.onRename()}>
            <MenuGlyph icon={PencilEdit01Icon} />
            {t('projectGroup.menu.rename')}
          </DropdownMenuItem>
          {(canMoveUp || canMoveDown) && (
            <>
              <DropdownMenuItem disabled={away || !canMoveUp} onClick={onMoveUp}>
                <MenuGlyph icon={ArrowUp01Icon} />
                {t('projectGroup.menu.moveUp')}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={away || !canMoveDown} onClick={onMoveDown}>
                <MenuGlyph icon={ArrowDown01Icon} />
                {t('projectGroup.menu.moveDown')}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem disabled={away} onClick={openInto.open}>
            <MenuGlyph icon={FolderAddIcon} />
            {t('projectGroup.menu.openProjectInto')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={away} onClick={onCreateGroup}>
            <MenuGlyph icon={FolderLibraryIcon} />
            {t('projectGroup.menu.newGroup')}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={away} onClick={handleDissolve}>
            <MenuGlyph icon={FolderRemoveIcon} />
            {t('projectGroup.menu.ungroup')}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </>
    ) : null

  const headerButton = (
    <button
      ref={bindHeaderButton}
      type="button"
      data-sidebar-row=""
      data-sidebar-group={collapseKey}
      tabIndex={isTabStop ? 0 : -1}
      aria-expanded={open}
      onClick={(event) => {
        if (!event.defaultPrevented) toggle()
      }}
      onKeyDown={handleHeaderKeyDown}
      className="kettu-pg-head"
    >
      <span className="kettu-pg-head__arrow" aria-hidden>
        <Glyph icon={ArrowRight01Icon} size={12} />
      </span>
      <span className="kettu-pg-head__name">{group.name}</span>
      <RowHostName hostId={hostId} />
      <span className="kettu-pg-head__count tabular-nums">{projects.length}</span>
      {!open && !away && projects.length > 0 && (
        <span className="kettu-pg-head__status">
          <CollapsedGroupStatus
            hostId={hostId}
            projects={projects}
            allProjects={allProjects}
            shownBotIds={shownBotIds}
          />
        </span>
      )}
    </button>
  )

  const emptyState = resolveProjectGroupEmptyState({
    groupId: group.id,
    canDragProjects,
    isDropInto,
    away,
  })
  const allowProjectDrop = emptyState.dropTargetId !== undefined
  const allowGroupDrag = canDragGroup && !away

  return (
    <section
      className="kettu-pg-section"
      data-pg-group-id={allowGroupDrag ? group.id : undefined}
      data-dragging={allowGroupDrag && isDraggingGroup ? true : undefined}
      data-drop={allowGroupDrag ? groupDropPos || undefined : undefined}
      aria-label={group.name}
    >
      <div
        className="kettu-pg-head-row"
        data-pg-header-id={allowProjectDrop ? group.id : undefined}
        data-menu={moreOpen || ctxOpen || undefined}
        data-drop={emptyState.dropState}
      >
        {rename.renaming ? (
          <div className="kettu-pg-rename" data-open={open || undefined}>
            <span className="kettu-pg-head__arrow" aria-hidden>
              <Glyph icon={ArrowRight01Icon} size={12} />
            </span>
            <input
              ref={renameInputRef}
              type="text"
              value={draftName}
              maxLength={MAX_PROJECT_GROUP_NAME}
              aria-label={t('projectGroup.renameAria')}
              className="kettu-pg-rename__input"
              onChange={(event) => setDraftName(event.target.value)}
              onBlur={() => commitRename(false)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitRename(true)
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  cancelRename(true)
                }
              }}
            />
          </div>
        ) : (
          <>
            <ContextMenu
              onOpenChange={setCtxOpen}
              onOpenChangeComplete={(next) => {
                rename.menu.onOpenChangeComplete(next)
                if (!next) setCtxMounted(false)
              }}
            >
              <ContextMenuTrigger render={headerButton} />
              {ctxMounted && (
                <ContextMenuContent finalFocus={rename.menu.finalFocus}>
                  {menuItems}
                </ContextMenuContent>
              )}
            </ContextMenu>
            <span className="ui-as-chat-row__tools kettu-pg-head__tools">
              <DropdownMenu
                open={moreOpen}
                onOpenChange={setMoreOpen}
                onOpenChangeComplete={(next) => {
                  rename.menu.onOpenChangeComplete(next)
                  if (!next) setMoreMounted(false)
                }}
              >
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={t('row.moreFor', { title: group.name })}
                      title={t('row.more')}
                      className="ui-as-chat-row__tool"
                    />
                  }
                >
                  <Glyph icon={MoreHorizontalIcon} size={15} />
                </DropdownMenuTrigger>
                {moreMounted && (
                  <DropdownMenuContent align="start" finalFocus={rename.menu.finalFocus}>
                    {menuItems}
                  </DropdownMenuContent>
                )}
              </DropdownMenu>
              {!away && (
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={startLabel}
                  title={startLabel}
                  onClick={() => (startIn ? newSession(startIn.path) : openInto.open())}
                  className="ui-as-chat-row__tool"
                >
                  <Glyph icon={Add01Icon} size={14} />
                </button>
              )}
            </span>
          </>
        )}
      </div>
      {open && (
        <div className="kettu-pg-body">
          {projects.length > 0 ? (
            projects.map((project) => (
              <DraggableProjectSlot
                key={project.path}
                project={project}
                groupId={group.id}
                disabled={!canDragProjects}
                isDragging={draggedProjectPath === project.path}
                dropPosition={
                  projectDropSlot?.path === project.path ? projectDropSlot.position : null
                }
                renderProject={renderProject}
              />
            ))
          ) : (
            <div
              className="kettu-pg-empty"
              data-pg-empty-id={emptyState.dropTargetId}
              data-drop={emptyState.dropState}
            >
              {t(emptyState.hintKey)}
            </div>
          )}
        </div>
      )}
      {openInto.dialog}
    </section>
  )
})

/**
 * The one state a collapsed project group header shows: waiting, then failed, then running work,
 * then unread. Only mounted while the group is collapsed and its host is online so expanded groups
 * pay zero subscription cost.
 */
function CollapsedGroupStatus({
  hostId,
  projects,
  allProjects,
  shownBotIds,
}: {
  hostId: string | null
  projects: readonly Project[]
  allProjects: readonly Project[]
  shownBotIds: ReadonlySet<string> | undefined
}) {
  const { t } = useTranslation('sidebar')
  const tasksById = useTasksStore((s) => s.summaries)
  const [waiting, failed, running, background, interrupted, starting, unread] = useSessionsStore(
    useShallow((s): [number, number, number, number, number, number, number] => {
      const perProject: (ProjectGroupStatusCounts | null)[] = projects.map((project) => {
        const summaries = projectGroupSummaries(s.byId, project, hostId, allProjects)
        const tree = groupSessionTree(summaries, project, hostId, allProjects, shownBotIds)
        const tasks = listedTasks(tasksById, ownedProjectFolders(project, allProjects))
        return folderStatusCounts(tree, { away: false, tasks })
      })
      const aggregated = aggregateProjectGroupStatus(perProject)
      if (!aggregated) return [0, 0, 0, 0, 0, 0, 0]
      const { counts } = aggregated
      return [
        counts.waiting,
        counts.failed,
        counts.running,
        counts.background,
        counts.interrupted,
        counts.starting,
        counts.unread,
      ]
    }),
  )

  const summary = useMemo(
    () =>
      aggregateProjectGroupStatus([
        { waiting, failed, running, background, interrupted, starting, unread },
      ]),
    [waiting, failed, running, background, interrupted, starting, unread],
  )
  if (!summary) return null

  const label = folderStatusText(t, summary.counts)

  const activeRunning = summary.counts.running > 0
  const startingOnly = !activeRunning && summary.counts.starting > 0
  const backgroundOnly = !activeRunning && !startingOnly && summary.counts.background > 0

  return (
    <SessionIndicator
      status={{
        waiting: summary.counts.waiting,
        failed: summary.counts.failed > 0,
        running: activeRunning,
        interrupted: !summary.hasRunning && summary.counts.interrupted > 0,
        background: backgroundOnly ? { commands: 0, subagents: 0, unnamed: true } : null,
        starting: startingOnly,
        unread: !summary.hasRunning && summary.counts.unread > 0,
      }}
      expiring={null}
      label={label}
      collapseEmpty
    />
  )
}
