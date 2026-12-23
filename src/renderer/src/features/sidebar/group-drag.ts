// The drag of a sidebar list with groups. The list's rows register here and the draggables are made
// beside the list, so the rows' own session drags stay with the provider outside it.

import { createContext, useCallback, useContext, useLayoutEffect, useState } from 'react'
import { PointerSensor } from '@dnd-kit/react'
import { pressesInside } from '@renderer/components/tab-sensors'

export interface GroupItem {
  path: string
  name: string
  groupId?: string | null
}

/** What a list with dragging tells each of its groups. */
export interface GroupSectionDrag {
  canDragGroup: boolean
  canDragItems: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  isDraggingGroup: boolean
  groupDropPos: 'before' | 'after' | null
  isDropInto: boolean
  draggedPath: string | null
  dropSlot: { path: string; position: 'before' | 'after' } | null
  onMoveUp: () => void
  onMoveDown: () => void
}

const NOOP = () => {}

/** A group in a list whose order is not the user's. */
export const NO_SECTION_DRAG: GroupSectionDrag = {
  canDragGroup: false,
  canDragItems: false,
  canMoveUp: false,
  canMoveDown: false,
  isDraggingGroup: false,
  groupDropPos: null,
  isDropInto: false,
  draggedPath: null,
  dropSlot: null,
  onMoveUp: NOOP,
  onMoveDown: NOOP,
}

const pointerDefaults = PointerSensor.defaults.activationConstraints
export const groupSensors = [
  PointerSensor.configure({
    preventActivation: pressesInside,
    activationConstraints: (event, source) => {
      const constraints =
        typeof pointerDefaults === 'function' ? pointerDefaults(event, source) : pointerDefaults
      // Mouse defaults are [Delay, Distance]; keep Distance only so clicking/holding never fights expand/collapse.
      return event.pointerType === 'mouse' ? constraints?.slice(1) : constraints
    },
  }),
]

/** What a drag carries: a row, named by the `path` its list knows it by, or a group. */
export type DragSourceData =
  | { kind: 'item'; path: string; name: string; groupId: string | null }
  | { kind: 'group'; groupId: string; name: string }

interface DragEntryProps {
  id: string
  data: DragSourceData
  disabled: boolean
}

let nextDragToken = 0

export class DragEntry {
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
        : prev.data.kind === 'item' &&
          data.kind === 'item' &&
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

export class DragRegistry {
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

export const DragRegistryContext = createContext<DragRegistry | null>(null)

export function useGroupDragHandle(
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
