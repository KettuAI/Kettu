// Dragging cards and folders about the Artifacts page with the mouse. Where a card would land is
// read off the grid's own layout rather than off the page, so cards making room never move it.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import {
  GRID_COLUMN_GAP,
  GRID_ROW_GAP,
  type VirtualGridLayout,
} from '@renderer/lib/artifacts-virtual'
import { prefersReducedMotion } from '@renderer/stores/settings'
import './shelf.css'

/** What takes dragged cards besides a place among others: a folder, or one of the tray's. */
export type DropTarget = `folder:${string}` | 'pin' | 'unpin' | 'out' | 'new' | 'more'

/** Cards that may change places: those of one group on the page. */
export interface SlotGroup {
  key: string
  ids: readonly string[]
  /** How many of them, from the first, are pinned: a card stays on its side. */
  pinned: number
  /** Where its first row is in the list. */
  top: number
}

export interface CardDrag {
  kind: 'cards'
  /** The card held by the pointer. */
  lead: string
  /** What goes along with it, in the page's order. */
  ids: readonly string[]
  /** The group it has its place in; null where places are not the user's to give. */
  group: string | null
  from: number
  at: number
  over: DropTarget | null
}

export interface FolderDrag {
  kind: 'folder'
  id: string
  from: number
  at: number
}

export type ShelfDrag = CardDrag | FolderDrag

/** Where item `index` of a list lies while the one from `from` is held over `at`. */
export function shiftedIndex(index: number, from: number, at: number): number {
  if (index === from) return at
  if (from < at && index > from && index <= at) return index - 1
  if (at < from && index >= at && index < from) return index + 1
  return index
}

/** Where a card lies in the list, in columns and pixels, with the others making room for a drag. */
export function cardPlace<T extends { id: string }>(
  layout: VirtualGridLayout<T>,
  drag: ShelfDrag | null,
  id: string,
): { column: number; top: number; moved: { columns: number; rows: number } | null } | null {
  const at = layout.positions.get(id)
  if (!at) return null
  const row = layout.rows[at.virtualRowIndex]
  const home = { column: at.colIndex, top: at.top, moved: null }
  if (row?.kind !== 'card-row' || drag?.kind !== 'cards') return home
  if (drag.over !== null || drag.at === drag.from || drag.group !== row.groupKey) return home
  const index = row.offset + at.colIndex
  const to = shiftedIndex(index, drag.from, drag.at)
  if (to === index) return home
  const columns = (to % layout.cols) - at.colIndex
  const rows = Math.floor(to / layout.cols) - Math.floor(index / layout.cols)
  return {
    column: at.colIndex + columns,
    top: at.top + rows * (layout.cardHeight + GRID_ROW_GAP),
    moved: { columns, rows },
  }
}

/** The place nearest to a point in a grid of `count` from `low` on, in its own coordinates. */
export function slotAt(
  point: { x: number; y: number },
  cell: { width: number; height: number; columnGap: number; rowGap: number; columns: number },
  low: number,
  count: number,
): number {
  const column = Math.floor((point.x + cell.columnGap / 2) / (cell.width + cell.columnGap))
  const row = Math.floor((point.y + cell.rowGap / 2) / (cell.height + cell.rowGap))
  const at = Math.max(0, row) * cell.columns + Math.min(cell.columns - 1, Math.max(0, column))
  return Math.min(low + count - 1, Math.max(low, at))
}

interface Options {
  /** The page's scroller, which holds the cards. */
  scroller: RefObject<HTMLElement | null>
  box: RefObject<HTMLElement | null>
  columns: number
  cardHeight: number
  /** The groups that take places, each where the layout has it. */
  slots: readonly SlotGroup[]
  /** Where the pinned section ends and the unpinned one starts, where the page has both apart. */
  pinnedEnd: number | null
  restTop: number | null
  folders: readonly string[]
  /** What dragging this card takes along; null where it cannot be dragged. */
  take: (id: string) => readonly string[] | null
  isPinned: (id: string) => boolean
  canPlaceFolders: boolean
  /** Makes the change, in the same frame as the drag ends. */
  onDrop: (drag: ShelfDrag) => void
}

/** How far the pointer moves before a press is a drag. */
const START = 5
/** The edge of the page that scrolls it while something is held there, and its fastest step. */
const EDGE = 72
const STEP = 18
export const TILE_ROW_GAP = 10
const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)'
/** What keeps its own press: a button over the card, a field, a menu. */
const OWN =
  '.k-art__more, .k-art__restore, .k-af-tile__more, .ui-as-popover, input, textarea, select, [data-nodrag]'

interface Held {
  ghost: HTMLElement
  /** Where on it the pointer holds it. */
  grab: { x: number; y: number }
  scale: number
}

/** A copy of what is dragged, which follows the pointer over the whole window. */
function hold(of: HTMLElement, at: { x: number; y: number }, count: number, scale: number): Held {
  const rect = of.getBoundingClientRect()
  const ghost = document.createElement('div')
  ghost.className = 'k-af-ghost'
  ghost.setAttribute('aria-hidden', 'true')
  ghost.style.width = `${rect.width}px`
  const copy = of.cloneNode(true) as HTMLElement
  copy.removeAttribute('data-folder-tile')
  copy.querySelectorAll('[data-artifact-card]').forEach((node) => {
    node.removeAttribute('data-artifact-card')
  })
  ghost.append(copy)
  if (count > 1) {
    const badge = document.createElement('span')
    badge.className = 'k-af-ghost__n'
    badge.textContent = String(count)
    ghost.append(badge)
  }
  const grab = { x: at.x - rect.left, y: at.y - rect.top }
  ghost.style.transformOrigin = `${grab.x}px ${grab.y}px`
  // Inside the shell, whose variables the card's styles read.
  ;(of.closest('.ui-as') ?? document.body).append(ghost)
  ghost.style.translate = `${rect.left}px ${rect.top}px`
  // Shrinks from the card's own size once it has been drawn at it.
  void ghost.offsetWidth
  ghost.style.scale = String(scale)
  return { ghost, grab, scale }
}

/** How small it gets over what takes it, and how far over the pointer it is then. */
const AIMED = 0.36
const CLEAR = 18

/** Lifts it off a folder or button it is over, whose name it would hide. */
function aim({ ghost, grab, scale }: Held, at: Element | null): void {
  const below = ghost.offsetHeight - grab.y
  ghost.style.scale = String(at ? AIMED : scale)
  ghost.style.transform = at ? `translateY(${-(below + CLEAR / AIMED)}px)` : ''
}

/** Lets go of it: gliding into the place it takes, or shrinking into what it was dropped on. */
function release({ ghost, grab }: Held, place: HTMLElement | null, into?: DOMRect): void {
  // It may be on its way there from where it was; what counts is where that ends.
  if (!into) place?.getAnimations().forEach((animation) => animation.cancel())
  const rect = into ?? place?.getBoundingClientRect()
  if (!rect || rect.width === 0 || prefersReducedMotion()) {
    ghost.remove()
    return
  }
  const { scale, transform } = getComputedStyle(ghost)
  const from = { translate: ghost.style.translate, scale, transform, opacity: 1 }
  const end = into
    ? {
        translate: `${rect.left + rect.width / 2 - grab.x}px ${rect.top + rect.height / 2 - grab.y}px`,
        scale: '0.12',
        transform: 'none',
        opacity: 0,
      }
    : { translate: `${rect.left}px ${rect.top}px`, scale: '1', transform: 'none', opacity: 1 }
  if (!into) place?.setAttribute('data-landing', '')
  const done = (): void => {
    ghost.remove()
    place?.removeAttribute('data-landing')
  }
  const fly = ghost.animate([from, end], {
    duration: into ? 200 : 260,
    easing: EASE,
    fill: 'forwards',
  })
  fly.onfinish = done
  fly.oncancel = done
}

/** Keeps the click that comes with letting go from opening the card it is over. */
function swallowClick(): void {
  const swallow = (click: MouseEvent): void => {
    click.preventDefault()
    click.stopPropagation()
  }
  window.addEventListener('click', swallow, { capture: true, once: true })
  setTimeout(() => window.removeEventListener('click', swallow, { capture: true }), 0)
}

/** The drag under way, and the press that starts one from anywhere in the list. */
export function useShelfDrag(options: Options): {
  drag: ShelfDrag | null
  onPointerDown: (event: React.PointerEvent<HTMLElement>) => void
} {
  const [drag, setDrag] = useState<ShelfDrag | null>(null)
  const latest = useRef(options)
  useLayoutEffect(() => {
    latest.current = options
  })
  const stop = useRef<(() => void) | null>(null)
  useEffect(() => () => stop.current?.(), [])

  const onPointerDown = useCallback((event: React.PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || !event.isPrimary || event.pointerType === 'touch') return
    if (event.ctrlKey || stop.current) return
    const target = event.target as HTMLElement
    if (target.closest(OWN)) return
    const tile = target.closest<HTMLElement>('[data-folder-tile]')
    const cell = target.closest<HTMLElement>('[data-cell]')
    const source = tile ?? cell
    if (!source) return
    const start = { x: event.clientX, y: event.clientY }
    let pointer = start
    let held: Held | null = null
    let current: ShelfDrag | null = null
    let frame = 0
    /** What of the page takes the cards where the pointer is; none for a place among others. */
    let taker: Element | null = null

    const show = (next: ShelfDrag): void => {
      if (JSON.stringify(next) === JSON.stringify(current)) return
      current = next
      setDrag(next)
    }

    const begin = (): boolean => {
      const { take, slots, folders, canPlaceFolders } = latest.current
      if (tile) {
        const id = tile.dataset.folderTile!
        const from = folders.indexOf(id)
        if (!canPlaceFolders || from < 0) return false
        held = hold(tile, start, 1, 1)
        current = { kind: 'folder', id, from, at: from }
      } else {
        const lead = cell!.dataset.cell!
        const ids = take(lead)
        const card = cell!.querySelector<HTMLElement>('[data-kettu-slot="artifact-card"]')
        if (!ids || !card) return false
        held = hold(card, start, ids.length, 0.62)
        const group = slots.find((slot) => slot.ids.includes(lead))
        const from = group ? group.ids.indexOf(lead) : 0
        current = {
          kind: 'cards',
          lead,
          ids,
          group: group?.key ?? null,
          from,
          at: from,
          over: null,
        }
      }
      document.documentElement.dataset.shelfDrag = ''
      window.getSelection()?.removeAllRanges()
      setDrag(current)
      return true
    }

    /** What the pointer is over now: the tray first, then a folder, then a place among cards. */
    const look = (): void => {
      const { box, columns, cardHeight, slots, pinnedEnd, restTop, folders, isPinned } =
        latest.current
      const list = box.current
      if (!current || !held || !list) return
      held.ghost.style.translate = `${pointer.x - held.grab.x}px ${pointer.y - held.grab.y}px`
      const under = document.elementFromPoint(pointer.x, pointer.y)
      const area = list.getBoundingClientRect()
      const width = (area.width - GRID_COLUMN_GAP * (columns - 1)) / columns
      if (current.kind === 'folder') {
        const grid = list.querySelector<HTMLElement>('[data-folder-tiles]')
        const first = grid?.querySelector<HTMLElement>('[data-folder-tile]')
        if (!grid || !first) return
        const rect = grid.getBoundingClientRect()
        const point = { x: pointer.x - rect.left, y: pointer.y - rect.top }
        const inside = point.y > -EDGE && point.y < rect.height + EDGE
        const at = inside
          ? slotAt(
              point,
              {
                width,
                height: first.offsetHeight,
                columnGap: GRID_COLUMN_GAP,
                rowGap: TILE_ROW_GAP,
                columns,
              },
              0,
              folders.length,
            )
          : current.from
        show({ ...current, at })
        return
      }
      const chip = under?.closest<HTMLElement>('[data-drop]') ?? null
      const folder = under?.closest<HTMLElement>('[data-folder-tile]') ?? null
      taker = chip ?? folder
      aim(held, taker)
      const back = { ...current, at: current.from }
      if (chip) return show({ ...back, over: chip.dataset.drop as DropTarget })
      if (folder) return show({ ...back, over: `folder:${folder.dataset.folderTile!}` })
      if (under?.closest('.k-af-tray')) return show({ ...back, over: null })
      const y = pointer.y - area.top
      const pinned = isPinned(current.lead)
      // In the page's other section: letting go there pins it, or takes its pin away.
      if (!pinned && pinnedEnd !== null && y >= 0 && y < pinnedEnd)
        return show({ ...back, over: 'pin' })
      if (pinned && restTop !== null && y >= restTop) return show({ ...back, over: 'unpin' })
      const group = slots.find((slot) => slot.key === (current as CardDrag).group)
      let { from: at } = current
      if (group) {
        const low = pinned ? 0 : group.pinned
        const count = pinned ? group.pinned || group.ids.length : group.ids.length - group.pinned
        const rows = Math.ceil(group.ids.length / columns)
        const height = rows * (cardHeight + GRID_ROW_GAP)
        const inGroup = y - group.top
        if (inGroup > -EDGE && inGroup < height + EDGE) {
          at = slotAt(
            { x: pointer.x - area.left, y: inGroup },
            {
              width,
              height: cardHeight,
              columnGap: GRID_COLUMN_GAP,
              rowGap: GRID_ROW_GAP,
              columns,
            },
            low,
            count,
          )
        }
      }
      show({ ...current, at, over: null })
    }

    /** Scrolls the page while the pointer rests near its edge, faster the nearer. */
    const scroll = (): void => {
      // eslint-disable-next-line kettu/one-beat -- keeps up with the pointer, then ends with the drag
      frame = requestAnimationFrame(scroll)
      const view = latest.current.scroller.current
      if (!view || !current) return
      const rect = view.getBoundingClientRect()
      const up = rect.top + EDGE - pointer.y
      const down = pointer.y - (rect.bottom - EDGE)
      if (up <= 0 && down <= 0) return
      if (document.elementFromPoint(pointer.x, pointer.y)?.closest('.k-af-tray')) return
      const share = Math.min(1, Math.max(up, down) / EDGE)
      const before = view.scrollTop
      view.scrollTop += Math.ceil(STEP * share * share) * (up > 0 ? -1 : 1)
      if (view.scrollTop !== before) look()
    }

    const end = (drop: boolean): void => {
      cancelAnimationFrame(frame)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('keydown', key, true)
      stop.current = null
      const last = current
      const ghost = held
      if (!last || !ghost) return
      current = null
      held = null
      delete document.documentElement.dataset.shelfDrag
      const into =
        drop && last.kind === 'cards' && last.over !== null
          ? taker?.getBoundingClientRect()
          : undefined
      // The cards already lie where the change puts them, so nothing moves as it is made.
      flushSync(() => {
        setDrag(null)
        if (drop) latest.current.onDrop(last)
      })
      const place = document.querySelector<HTMLElement>(
        last.kind === 'folder'
          ? `[data-folder-tile="${CSS.escape(last.id)}"]`
          : `[data-cell="${CSS.escape(last.lead)}"]`,
      )
      release(ghost, place, into)
    }

    const move = (moved: PointerEvent): void => {
      pointer = { x: moved.clientX, y: moved.clientY }
      if (!current) {
        if (Math.hypot(pointer.x - start.x, pointer.y - start.y) < START) return
        if (!begin()) return end(false)
        frame = requestAnimationFrame(scroll)
      }
      moved.preventDefault()
      look()
    }
    const up = (): void => {
      if (current) swallowClick()
      end(true)
    }
    const cancel = (): void => end(false)
    const key = (pressed: KeyboardEvent): void => {
      if (pressed.key !== 'Escape' || !current) return
      pressed.preventDefault()
      pressed.stopImmediatePropagation()
      // The button is still down; letting go of it later is no click either.
      window.addEventListener('pointerup', swallowClick, { capture: true, once: true })
      end(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('blur', cancel)
    window.addEventListener('keydown', key, true)
    stop.current = cancel
  }, [])

  return { drag, onPointerDown }
}
