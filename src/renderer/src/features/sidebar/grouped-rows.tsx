// A sidebar list with groups: named folding sections above the rows in none, reordered and refiled
// by dragging. Projects and Bots are both listed with it.

import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  DragDropProvider,
  DragOverlay,
  useDraggable,
  type DragEndEvent,
  type DragMoveEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import { Layers01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  partitionProjectsByGroup,
  reorderProjectGroupIds,
  resolveProjectDropPlan,
  type ProjectDropPlan,
  type ProjectDropTarget,
  type ProjectGroup,
} from '@shared/project-groups'
import { SORTABLE_DROP_SLOP_Y_PX } from '@shared/sidebar-sortable'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  DragRegistry,
  DragRegistryContext,
  groupSensors,
  type DragEntry,
  type DragSourceData,
  type GroupItem,
  type GroupSectionDrag,
} from './group-drag'
import { DraggableSlot } from './group-section'
import { finishPinDrag, startProjectOrBotPinDrag, updatePinDragPointer } from './pin-drag-drop'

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
      kind: 'item-slot'
      targetPath: string
      position: 'before' | 'after'
      draggedPath: string
      plan: ProjectDropPlan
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
    case 'item-slot':
      return (
        b.kind === 'item-slot' &&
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
 * Lists `items` under their groups, then the ones in none, with sibling-bridge drag & drop for
 * reordering groups and dragging rows into, out of, and across groups without shadowing inner
 * session row draggables. Items name themselves by `path`, whatever kind of row they are.
 */
export function GroupedRows<T extends GroupItem, G extends ProjectGroup>({
  items,
  groups,
  hideEmpty = false,
  canDragItems,
  canDragGroups: groupsDraggable,
  dragPinKind,
  rowSelector,
  allowDrop,
  onMoveItem,
  onReorderGroups,
  renderSection,
  renderItem,
  renderMark,
}: {
  items: readonly T[]
  groups: readonly G[]
  /** Leaves out the groups without a row, as while a filter is on. */
  hideEmpty?: boolean
  canDragItems: boolean
  canDragGroups: boolean
  /** When set, dragging an item into Pinned pins it globally. */
  dragPinKind?: 'project' | 'bot'
  /** The row itself inside an item's slot, apart from what it unfolds below. */
  rowSelector: string
  /** Refuses a drop that the item cannot make. */
  allowDrop?: (path: string, plan: ProjectDropPlan) => boolean
  onMoveItem: (path: string, plan: ProjectDropPlan) => void
  onReorderGroups: (ids: string[]) => void
  renderSection: (group: G, items: T[], drag: GroupSectionDrag) => ReactNode
  renderItem: (item: T, handleRef: (element: Element | null) => void) => ReactNode
  /** The mark of a row beside its name while it is dragged. */
  renderMark: (item: T) => ReactNode
}) {
  const { t } = useTranslation('sidebar')
  const partitioned = useMemo(() => {
    const base = partitionProjectsByGroup(items, groups)
    if (!hideEmpty) return base
    return { ...base, grouped: base.grouped.filter((entry) => entry.projects.length > 0) }
  }, [items, groups, hideEmpty])
  const orderedGroupIds = useMemo(
    () => partitioned.grouped.map((entry) => entry.group.id),
    [partitioned.grouped],
  )
  const canDragGroups = groupsDraggable && orderedGroupIds.length > 1

  const planDrop = useCallback(
    (drop: { draggedPath: string; target: ProjectDropTarget }): ProjectDropPlan | null => {
      const plan = resolveProjectDropPlan({ projects: items, groups, ...drop })
      return plan && (allowDrop?.(drop.draggedPath, plan) ?? true) ? plan : null
    },
    [allowDrop, groups, items],
  )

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

      // source.kind === 'item'
      // 1. Direct drop onto a group header row (collapsed, expanded, or empty).
      const headerEls = Array.from(container.querySelectorAll<HTMLElement>('[data-pg-header-id]'))
      for (const el of headerEls) {
        const rect = el.getBoundingClientRect()
        if (point.y >= rect.top && point.y <= rect.bottom) {
          const groupId = el.dataset.pgHeaderId!
          const plan = planDrop({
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
          const plan = planDrop({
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
        const headerEl = el.querySelector<HTMLElement>(rowSelector) ?? el
        const headerRect = headerEl.getBoundingClientRect()
        const position: 'before' | 'after' =
          point.y < headerRect.top + headerRect.height / 2 ? 'before' : 'after'
        const targetPath = el.dataset.pgProjectPath!
        const targetGroupId = el.dataset.pgProjectGroup || null
        const plan = planDrop({
          draggedPath: source.path,
          target: { kind: 'project-slot', targetPath, targetGroupId, position },
        })
        return plan
          ? { kind: 'item-slot', targetPath, position, draggedPath: source.path, plan }
          : null
      }

      // 3b. Natural vertical overshoot below the last ungrouped project row.
      const ungroupedProjectEls = projectEls.filter((el) => !el.dataset.pgProjectGroup)
      const lastUngroupedEl = ungroupedProjectEls.at(-1)
      if (lastUngroupedEl) {
        const lastRect = lastUngroupedEl.getBoundingClientRect()
        if (point.y > lastRect.bottom && point.y <= lastRect.bottom + SORTABLE_DROP_SLOP_Y_PX) {
          const targetPath = lastUngroupedEl.dataset.pgProjectPath!
          const plan = planDrop({
            draggedPath: source.path,
            target: { kind: 'project-slot', targetPath, targetGroupId: null, position: 'after' },
          })
          return plan
            ? {
                kind: 'item-slot',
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
          const plan = planDrop({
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
        const plan = planDrop({
          draggedPath: source.path,
          target: { kind: 'to-ungrouped' },
        })
        return plan ? { kind: 'to-ungrouped', draggedPath: source.path, plan } : null
      }

      return null
    },
    [orderedGroupIds, planDrop, rowSelector],
  )

  const handleDragStart = useCallback(
    (event: DragStartEvent) => {
      const data = event.operation.source?.data as DragSourceData | undefined
      if (!data) return
      draggingRef.current = data
      setDragging(data)
      const pt = pointerOf(event)
      if (dragPinKind && data.kind === 'item') {
        startProjectOrBotPinDrag(dragPinKind, data.path)
        updatePinDragPointer(pt)
      }
      setDrop(resolveDropAt(data, pt))
    },
    [dragPinKind, resolveDropAt, setDrop],
  )

  const handleDragMove = useCallback(
    (event: DragMoveEvent) => {
      const source = draggingRef.current
      if (!source) return
      const pt = pointerOf(event)
      if (dragPinKind && source.kind === 'item') updatePinDragPointer(pt)
      setDrop(resolveDropAt(source, pt))
    },
    [dragPinKind, resolveDropAt, setDrop],
  )

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const target = dropTargetRef.current
      draggingRef.current = null
      dropTargetRef.current = null
      setDragging(null)
      setDropTarget(null)
      if (dragPinKind && finishPinDrag(event.canceled)) return
      if (event.canceled || !target) return
      if (target.kind === 'group-slot') onReorderGroups(target.nextIds)
      else onMoveItem(target.draggedPath, target.plan)
    },
    [dragPinKind, onMoveItem, onReorderGroups],
  )

  const moveGroupByDelta = (groupId: string, delta: -1 | 1) => {
    const index = orderedGroupIds.indexOf(groupId)
    const targetIndex = index + delta
    if (index < 0 || targetIndex < 0 || targetIndex >= orderedGroupIds.length) return
    const nextIds = [...orderedGroupIds]
    const [moved] = nextIds.splice(index, 1)
    nextIds.splice(targetIndex, 0, moved!)
    onReorderGroups(nextIds)
  }

  const draggedItem =
    dragging?.kind === 'item' ? (items.find((item) => item.path === dragging.path) ?? null) : null
  const showUngroupedDropZone =
    dragging?.kind === 'item' && dragging.groupId !== null && partitioned.ungrouped.length === 0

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
          {partitioned.grouped.map(({ group, projects: sectionItems }, index) => (
            <Fragment key={group.id}>
              {renderSection(group, sectionItems, {
                canDragGroup: canDragGroups,
                canDragItems,
                canMoveUp: index > 0,
                canMoveDown: index < partitioned.grouped.length - 1,
                isDraggingGroup: dragging?.kind === 'group' && dragging.groupId === group.id,
                groupDropPos:
                  dropTarget?.kind === 'group-slot' && dropTarget.targetGroupId === group.id
                    ? dropTarget.position
                    : null,
                isDropInto: dropTarget?.kind === 'into-group' && dropTarget.groupId === group.id,
                draggedPath: dragging?.kind === 'item' ? dragging.path : null,
                dropSlot:
                  dropTarget?.kind === 'item-slot'
                    ? { path: dropTarget.targetPath, position: dropTarget.position }
                    : null,
                onMoveUp: () => moveGroupByDelta(group.id, -1),
                onMoveDown: () => moveGroupByDelta(group.id, 1),
              })}
            </Fragment>
          ))}
          {partitioned.ungrouped.length > 0 && (
            <div className="kettu-pg-ungrouped" data-pg-ungrouped-zone="">
              {partitioned.ungrouped.map((item) => (
                <DraggableSlot
                  key={item.path}
                  item={item}
                  groupId={null}
                  disabled={!canDragItems}
                  isDragging={dragging?.kind === 'item' && dragging.path === item.path}
                  dropPosition={
                    dropTarget?.kind === 'item-slot' && dropTarget.targetPath === item.path
                      ? dropTarget.position
                      : null
                  }
                  renderItem={renderItem}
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
        sensors={groupSensors}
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
              ) : (
                draggedItem && renderMark(draggedItem)
              )}
              <span className="min-w-0 truncate">{dragging.name}</span>
            </div>
          )}
        </DragOverlay>
      </DragDropProvider>
    </>
  )
}
