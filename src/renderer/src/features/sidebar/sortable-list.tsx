import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import {
  DragDropProvider,
  type DragEndEvent,
  type DragMoveEvent,
  type DragOverEvent,
  type DragStartEvent,
} from '@dnd-kit/react'
import { isSortable, useSortable, type UseSortableInput } from '@dnd-kit/react/sortable'
import {
  isPointWithinSortableDropBounds,
  isSortableGroupLifted,
  resolveVerticalSortableCollision,
} from '@shared/sidebar-sortable'
import { tabSensors } from '@renderer/components/tab-sensors'
import { cn } from '@renderer/lib/utils'
import { finishPinDrag, startProjectOrBotPinDrag, updatePinDragPointer } from './pin-drag-drop'

// How far a pointer may travel during a held press that still counts as a click on the heading.
const PRESS_TRAVEL = 10

type SortableCollisionDetector = NonNullable<UseSortableInput['collisionDetector']>
type SortableCollision = NonNullable<ReturnType<SortableCollisionDetector>>

// Numeric enum values from @dnd-kit/abstract: PointerIntersection (2), High priority (3).
const POINTER_INTERSECTION_COLLISION_TYPE = 2 as SortableCollision['type']
const HIGH_COLLISION_PRIORITY = 3

function sortableIndex(value: unknown): number | null {
  if (typeof value !== 'object' || value === null || !('index' in value)) return null
  const { index } = value as { index: unknown }
  return typeof index === 'number' && Number.isInteger(index) ? index : null
}

const verticalSortableCollisionDetector: SortableCollisionDetector = ({
  dragOperation,
  droppable,
}) => {
  const activator = dragOperation.activatorEvent
  if (activator && activator.type.startsWith('key')) return null
  const source = dragOperation.source
  const sourceIndex = sortableIndex(source)
  const targetIndex = sortableIndex(droppable)
  if (!source || sourceIndex === null || targetIndex === null) return null
  const pointer = dragOperation.position.current
  const rect = droppable.shape?.boundingRectangle
  if (!pointer || !rect) return null
  const match = resolveVerticalSortableCollision({
    sourceId: source.id,
    sourceIndex,
    targetId: droppable.id,
    targetIndex,
    pointerY: pointer.y,
    targetRect: rect,
  })
  if (!match) return null
  return {
    id: droppable.id,
    value: match.score,
    type: POINTER_INTERSECTION_COLLISION_TYPE,
    priority: HIGH_COLLISION_PRIORITY,
  }
}

export type SortableDisabled = boolean | { draggable?: boolean; droppable?: boolean }

function sameDisabled(a: SortableDisabled, b: SortableDisabled): boolean {
  if (a === b) return true
  if (typeof a === 'boolean' || typeof b === 'boolean') return false
  return a.draggable === b.draggable && a.droppable === b.droppable
}

interface SortableEntryProps {
  id: string
  index: number
  disabled: SortableDisabled
}

let nextEntryToken = 0

class SortableEntry {
  readonly token: string
  private props: SortableEntryProps
  private element: Element | null = null
  private handle: Element | null = null
  private bindElement: ((element: Element | null) => void) | null = null
  private bindHandle: ((element: Element | null) => void) | null = null
  private onDraggingChange: (dragging: boolean) => void
  private listeners = new Set<() => void>()

  constructor(
    token: string,
    props: SortableEntryProps,
    onDraggingChange: (dragging: boolean) => void,
  ) {
    this.token = token
    this.props = props
    this.onDraggingChange = onDraggingChange
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getProps = (): SortableEntryProps => this.props

  updateProps(id: string, index: number, disabled: SortableDisabled): void {
    if (
      this.props.id === id &&
      this.props.index === index &&
      sameDisabled(this.props.disabled, disabled)
    ) {
      return
    }
    this.props = { id, index, disabled }
    for (const listener of this.listeners) listener()
  }

  setElement = (element: Element | null): void => {
    this.element = element
    this.bindElement?.(element)
  }

  setHandle = (element: Element | null): void => {
    this.handle = element
    this.bindHandle?.(element)
  }

  bind(
    ref: (element: Element | null) => void,
    handleRef: (element: Element | null) => void,
  ): () => void {
    this.bindElement = ref
    this.bindHandle = handleRef
    ref(this.element)
    handleRef(this.handle)
    return () => {
      if (this.bindElement === ref) this.bindElement = null
      if (this.bindHandle === handleRef) this.bindHandle = null
      ref(null)
      handleRef(null)
    }
  }

  setDragging(dragging: boolean): void {
    this.onDraggingChange(dragging)
  }
}

class SortableRegistry {
  private entries = new Map<string, SortableEntry>()
  private snapshot: readonly SortableEntry[] = []
  private listeners = new Set<() => void>()

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  getSnapshot = (): readonly SortableEntry[] => this.snapshot

  mount(entry: SortableEntry): void {
    if (this.entries.get(entry.token) === entry) return
    this.entries.set(entry.token, entry)
    this.emit()
  }

  unmount(entry: SortableEntry): void {
    if (this.entries.get(entry.token) !== entry) return
    this.entries.delete(entry.token)
    this.emit()
  }

  private emit(): void {
    this.snapshot = Array.from(this.entries.values())
    for (const listener of this.listeners) listener()
  }
}

const SortableListContext = createContext<SortableRegistry | null>(null)

/**
 * Groups the user can drag into another order, each a `SortableGroup` inside, such as the
 * sidebar's folders. A group dropped outside the list goes back to its place.
 */
export function SortableList({
  onMove,
  onPress,
  onPreview,
  dragPinKind,
  columns = false,
  className,
  children,
}: {
  className?: string
  /** The groups stand in columns, so a place beside another counts as well as one under it. */
  columns?: boolean
  /** `id` is the group that moved, which `from` misses once the list changed during the drag. */
  onMove: (from: number, to: number, id: string) => void
  /** A press held long enough to pick a group up and let go where it began, as a click. */
  onPress?: (id: string) => void
  /** Live drag position while dragging over the list; cleared on drag end. */
  onPreview?: (preview: { from: number; to: number } | null) => void
  /** When set, dragging an item into the top Pinned section pins it globally. */
  dragPinKind?: 'project' | 'bot'
  children: ReactNode
}) {
  const [drawn, setDrawn] = useState(0)
  const reset = useCallback(() => setDrawn((count) => count + 1), [])
  return (
    <SortableListInner
      key={drawn}
      onMove={onMove}
      onPress={onPress}
      onPreview={onPreview}
      dragPinKind={dragPinKind}
      columns={columns}
      onReset={reset}
      className={className}
    >
      {children}
    </SortableListInner>
  )
}

function SortableListInner({
  onMove,
  onPress,
  onPreview,
  dragPinKind,
  columns,
  onReset,
  className,
  children,
}: {
  className?: string
  columns: boolean
  onMove: (from: number, to: number, id: string) => void
  onPress?: (id: string) => void
  onPreview?: (preview: { from: number; to: number } | null) => void
  dragPinKind?: 'project' | 'bot'
  onReset: () => void
  children: ReactNode
}) {
  const list = useRef<HTMLDivElement>(null)
  const [registry] = useState(() => new SortableRegistry())
  const dragStart = (event: DragStartEvent) => {
    if (!dragPinKind) return
    const source = event.operation.source ?? null
    if (!source) return
    startProjectOrBotPinDrag(dragPinKind, String(source.id))
    updatePinDragPointer(event.operation.position.current)
  }
  const dragMove = (event: DragMoveEvent) => {
    if (!dragPinKind) return
    updatePinDragPointer(event.to ?? event.operation.position.current)
  }
  const dragOver = (event: DragOverEvent) => {
    if (dragPinKind) updatePinDragPointer(event.operation.position.current)
    if (!onPreview) return
    const source = event.operation.source ?? null
    if (!isSortable(source)) return
    onPreview({ from: source.initialIndex, to: source.index })
  }
  const dragEnded = (event: DragEndEvent) => {
    onPreview?.(null)
    if (dragPinKind && finishPinDrag(event.canceled)) {
      onReset()
      return
    }
    const source = event.operation.source ?? null
    if (event.canceled || !isSortable(source)) return
    const { initial, current } = event.operation.position
    const eventType = event.nativeEvent?.type ?? ''
    const isPointerEvent = eventType.startsWith('pointer') || eventType.startsWith('mouse')
    if (source.index === source.initialIndex) {
      const travel = Math.hypot(current.x - initial.x, current.y - initial.y)
      if (isPointerEvent && travel < PRESS_TRAVEL) {
        onPress?.(String(source.id))
      }
      return
    }
    const listBox = list.current?.getBoundingClientRect() ?? null
    const sidebarBox = list.current?.closest('.ui-as-side')?.getBoundingClientRect() ?? null
    if (
      !isPointWithinSortableDropBounds({
        point: current,
        listRect: listBox,
        containerRect: sidebarBox,
        isPointerEvent,
      })
    ) {
      // Tear down both the list DOM and DragDropProvider together so active drop animations cannot
      // leave the fresh DOM out of sync with store order.
      onReset()
      return
    }
    onMove(source.initialIndex, source.index, String(source.id))
  }
  return (
    <>
      {/* Keep the list's DOM subtree outside this DragDropProvider so nested draggables (such as
          sidebar session rows) stay registered with an outer provider instead of being shadowed. */}
      <SortableListContext value={registry}>
        <div ref={list} className={cn('flex shrink-0 flex-col', className)}>
          {children}
        </div>
      </SortableListContext>
      <DragDropProvider
        sensors={tabSensors}
        onDragStart={dragStart}
        onDragMove={dragMove}
        onDragOver={dragOver}
        onDragEnd={dragEnded}
      >
        <SortableBridges registry={registry} columns={columns} />
      </DragDropProvider>
    </>
  )
}

function SortableBridges({ registry, columns }: { registry: SortableRegistry; columns: boolean }) {
  const entries = useSyncExternalStore(
    registry.subscribe,
    registry.getSnapshot,
    registry.getSnapshot,
  )
  return entries.map((entry) => (
    <SortableBridge key={entry.token} entry={entry} columns={columns} />
  ))
}

function SortableBridge({ entry, columns }: { entry: SortableEntry; columns: boolean }) {
  const { id, index, disabled } = useSyncExternalStore(
    entry.subscribe,
    entry.getProps,
    entry.getProps,
  )
  const { ref, handleRef, isDragging, isDropping } = useSortable({
    id,
    index,
    disabled,
    ...(!columns && { collisionDetector: verticalSortableCollisionDetector }),
  })
  const lifted = isSortableGroupLifted({ isDragging, isDropping })

  useLayoutEffect(() => entry.bind(ref, handleRef), [entry, ref, handleRef])

  useLayoutEffect(() => {
    entry.setDragging(lifted)
  }, [entry, lifted])

  useLayoutEffect(() => () => entry.setDragging(false), [entry])

  return null
}

/** One group of a `SortableList`, picked up by the element `children` gives `handleRef`. */
export function SortableGroup({
  id,
  index,
  disabled,
  as: Tag = 'div',
  label,
  className,
  host,
  children,
}: {
  id: string
  index: number
  disabled: SortableDisabled
  as?: 'div' | 'section'
  label?: string
  className?: string
  /** The computer the item lives on, which hovering a row in the Flat arrangement points out. */
  host?: string
  children: (handleRef: (element: Element | null) => void) => ReactNode
}) {
  const registry = useContext(SortableListContext)
  const [isDragging, setDragging] = useState(false)
  const [entry] = useState(
    () => new SortableEntry(String(++nextEntryToken), { id, index, disabled }, setDragging),
  )

  useLayoutEffect(() => {
    if (!registry) return
    registry.mount(entry)
    return () => registry.unmount(entry)
  }, [registry, entry])

  useLayoutEffect(() => {
    entry.updateProps(id, index, disabled)
  }, [entry, id, index, disabled])

  const ref = useCallback((element: Element | null) => entry.setElement(element), [entry])
  const handleRef = useCallback((element: Element | null) => entry.setHandle(element), [entry])

  return (
    <Tag
      ref={ref}
      aria-label={label}
      className={className ?? 'kettu-side-sortable'}
      data-row-host={host}
      data-dragging={isDragging || undefined}
    >
      {children(handleRef)}
    </Tag>
  )
}
