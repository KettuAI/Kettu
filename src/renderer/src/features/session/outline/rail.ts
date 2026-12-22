// The rail's geometry and the reading position, apart from React so they can be tested.

// .ks-outline spans 0..36px from the viewport's left edge in full mode (hovered dashes reach
// 34px), and 0..22px in compact mode (hovered dashes reach 20px). .ks-width-grip[data-side='left']
// sits at column.left + 20px with a 10px hit zone (15..25px).
export const RAIL_WIDTH_PX = 36
export const COMPACT_RAIL_WIDTH_PX = 22
export const RAIL_CLEARANCE_PX = 4
export const ROOM_PX = RAIL_WIDTH_PX + RAIL_CLEARANCE_PX
export const COMPACT_ROOM_PX = COMPACT_RAIL_WIDTH_PX + RAIL_CLEARANCE_PX
export const LEFT_GRIP_INSET_PX = 15

export type RailDensity = 'full' | 'compact'

/**
 * Whether the space left of the thread column fits the full outline rail alongside the left width
 * grip without crowding either the column's text or the grip's hit zone. When false, the outline
 * rail docks in compact mode at the viewport's left edge and the left width grip yields to it.
 */
export function hasRailRoom(columnLeft: number, inset: number): boolean {
  const safeInset = Number.isFinite(inset) ? Math.max(0, inset) : 0
  const nearest = columnLeft + Math.min(safeInset, LEFT_GRIP_INSET_PX)
  return nearest >= ROOM_PX
}

/**
 * Picks the outline rail's density for the measured left gutter: full when the outer margin fits
 * both the standard rail and the left width grip, and compact when the stage narrows so the rail
 * stays docked at the left edge instead of disappearing.
 */
export function railDensity(columnLeft: number, inset: number): RailDensity {
  return hasRailRoom(columnLeft, inset) ? 'full' : 'compact'
}

const DASH_HEIGHT = 2
// The dashes' pitch at rest, and while the pointer is on the rail, where each is a row to hover.
export const REST_PITCH = 5
export const OPEN_PITCH = 10
// The hover list's rows have a fixed height, so the pointed row can stay level with its dash.
/** A row's height at the default interface text size. */
export const LIST_ROW = 32
export const LIST_PAD = 5
// Vertical margin kept between the hover list and the thread viewport or window edge.
export const LIST_EDGE_INSET = 8

/** How many dashes the rail draws: one per message while the open rail fits in half the viewport. */
export function dashCount(messages: number, viewportHeight: number): number {
  const fit = Math.floor((viewportHeight / 2 + OPEN_PITCH - DASH_HEIGHT) / OPEN_PITCH)
  return Math.max(0, Math.min(messages, Math.max(1, fit)))
}

/**
 * A dash's center below the rail's middle: packed at rest, and spread around `anchor` while open,
 * so the dash the pointer came in on stays under it.
 */
export function dashOffset(index: number, dashes: number, anchor: number | null): number {
  const rest = (i: number): number => (i - (dashes - 1) / 2) * REST_PITCH
  return anchor === null ? rest(index) : rest(anchor) + (index - anchor) * OPEN_PITCH
}

const clamp = (value: number, max: number): number => Math.min(max, Math.max(0, value))

/** The dash nearest `y` below the rail's middle, at rest. */
export function restDashAt(y: number, dashes: number): number {
  return clamp(Math.round(y / REST_PITCH + (dashes - 1) / 2), dashes - 1)
}

/** The message at `y` below the rail's middle while it is open around `anchor`. */
export function messageAt(y: number, messages: number, dashes: number, anchor: number): number {
  const top = dashOffset(0, dashes, anchor) - OPEN_PITCH / 2
  return clamp(Math.floor(((y - top) / (dashes * OPEN_PITCH)) * messages), messages - 1)
}

/** The dash a message falls under when `dashes` dashes stand for `messages` messages evenly. */
export function dashOf(index: number, messages: number, dashes: number): number {
  return messages <= dashes ? index : Math.floor((index * dashes) / messages)
}

/**
 * The center of a message's band below the rail's middle while open around `anchor`.
 * Matches `dashOffset` when each message has its own dash, and subdivides the rail evenly
 * when messages outnumber dashes.
 */
export function messageOffset(
  index: number,
  messages: number,
  dashes: number,
  anchor: number,
): number {
  if (messages <= 0 || dashes <= 0) return 0
  const safe = clamp(index, messages - 1)
  if (messages <= dashes) return dashOffset(safe, dashes, anchor)
  const top = dashOffset(0, dashes, anchor) - OPEN_PITCH / 2
  return top + ((safe + 0.5) / messages) * (dashes * OPEN_PITCH)
}

export interface ListAlignmentInput {
  /** Pointed message index. */
  index: number
  /** Total user message rows in the outline. */
  rowCount: number
  /** Maximum visible height of the hover list. */
  maxList: number
  /** Target viewport Y coordinate to align the pointed row's vertical center with. */
  targetY: number
  /** Top edge of the available vertical bounds in viewport coordinates. */
  boundTop: number
  /** Bottom edge of the available vertical bounds in viewport coordinates. */
  boundBottom: number
  /** Current popup top in viewport coordinates while already open, or null on initial open. */
  currentTop: number | null
  /** A row's height at the interface text size in use. */
  rowHeight?: number
}

export interface ListAlignment {
  /** Popup top edge in viewport coordinates. */
  top: number
  /** List scrollTop in pixels. */
  scroll: number
}

const clampRange = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value))

/**
 * Computes the hover list's vertical top and scrollTop so the pointed row stays level with
 * `targetY` and fully visible inside the list. On initial open it centers the row when possible
 * and absorbs viewport clamping with scrolling; while following along the rail (`currentTop !==
 * null`), it absorbs movement with scrolling first to keep the popup frame steady, moving the
 * frame once scroll hits either end or when the list cannot scroll.
 */
export function alignOutlineList({
  index,
  rowCount,
  maxList,
  targetY,
  boundTop,
  boundBottom,
  currentTop,
  rowHeight = LIST_ROW,
}: ListAlignmentInput): ListAlignment {
  if (rowCount <= 0) return { top: boundTop, scroll: 0 }
  const safeIndex = clamp(index, rowCount - 1)
  const total = 2 * LIST_PAD + rowCount * rowHeight
  const visible = Math.min(total, Math.max(0, maxList))
  const maxScroll = Math.max(0, total - visible)
  const rowTop = LIST_PAD + safeIndex * rowHeight
  const center = rowTop + rowHeight / 2
  const minTop = boundTop
  const maxTop = Math.max(minTop, boundBottom - visible)

  // Keep the pointed row fully inside the list's padded viewport whenever the list fits a row.
  const minVisibleScroll = rowTop + rowHeight + LIST_PAD - visible
  const maxVisibleScroll = rowTop - LIST_PAD
  let minRowScroll: number
  let maxRowScroll: number
  if (minVisibleScroll <= maxVisibleScroll) {
    minRowScroll = clampRange(minVisibleScroll, 0, maxScroll)
    maxRowScroll = clampRange(maxVisibleScroll, 0, maxScroll)
  } else {
    const fit = clampRange(center - visible / 2, 0, maxScroll)
    minRowScroll = fit
    maxRowScroll = fit
  }

  const wantedScroll =
    currentTop === null
      ? center - visible / 2
      : clampRange(currentTop, minTop, maxTop) + center - targetY
  const scrolled = clampRange(wantedScroll, minRowScroll, maxRowScroll)
  const top = clampRange(targetY - (center - scrolled), minTop, maxTop)
  const scroll = clampRange(top + center - targetY, minRowScroll, maxRowScroll)
  return { top, scroll }
}

/**
 * The message the reader is at: the last whose top has passed the line, else the first. A message
 * with no element lies above the rendered part of the thread (so it has passed too), except when
 * it sits inside an unloaded middle history gap, in which case it has passed only once the gap
 * itself has scrolled past the reading line.
 */
export function readingAt(
  ids: readonly string[],
  placed: { has(id: string): boolean },
  passed: { has(id: string): boolean },
  options?: {
    gap?: { from: number; before: number } | null
    gapPassed?: boolean
    posOf?: ReadonlyMap<string, number | null>
  },
): string | null {
  const gap = options?.gap ?? null
  const gapPassed = options?.gapPassed ?? false
  const posOf = options?.posOf
  for (let i = ids.length - 1; i >= 0; i--) {
    const id = ids[i]!
    if (gap !== null && posOf) {
      const pos = posOf.get(id)
      if (pos !== null && pos !== undefined && pos >= gap.from && pos < gap.before) {
        if (gapPassed) return id
        continue
      }
    }
    if (!placed.has(id) || passed.has(id)) return id
  }
  return ids[0] ?? null
}

// The observed box reaches far above the viewport and down to a third of it, so a message
// intersects it exactly while its top is above that line, however far it scrolled past.
const ABOVE_PX = 10_000_000
const READING_MARGIN = `${ABOVE_PX}px 0px -66.667% 0px`

/**
 * Follows the reading position with an IntersectionObserver on the user messages of the thread's
 * content, so scrolling notifies only those who subscribe, never the thread itself.
 */
export class ReadingTracker {
  private ids: readonly string[] = []
  private posOf = new Map<string, number | null>()
  private wanted = new Set<string>()
  private readonly placed = new Map<string, Element>()
  private readonly passed = new Set<string>()
  private gap: { from: number; before: number } | null = null
  private gapElement: Element | null = null
  private gapPassed = false
  private current: string | null = null
  private readonly listeners = new Set<() => void>()
  private intersections: IntersectionObserver | null = null
  private mutations: MutationObserver | null = null
  private content: Element | null = null

  /** Starts following the user messages among the content's children, as the viewport shows them. */
  attach(viewport: Element, content: Element): void {
    this.detach()
    this.content = content
    this.intersections = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          if (record.target === this.gapElement) {
            this.gapPassed = record.isIntersecting
            continue
          }
          const id = (record.target as HTMLElement).dataset.messageId
          if (!id) continue
          if (record.isIntersecting) this.passed.add(id)
          else this.passed.delete(id)
        }
        this.update()
      },
      { root: viewport, rootMargin: READING_MARGIN },
    )
    this.mutations = new MutationObserver((records) => {
      for (const record of records) {
        record.removedNodes.forEach((node) => this.unplace(node))
        record.addedNodes.forEach((node) => this.place(node))
      }
      this.update()
    })
    this.mutations.observe(content, { childList: true })
    for (const child of content.children) this.place(child)
    this.update()
  }

  detach(): void {
    this.intersections?.disconnect()
    this.mutations?.disconnect()
    this.intersections = null
    this.mutations = null
    this.content = null
    this.placed.clear()
    this.passed.clear()
    this.gapElement = null
    this.gapPassed = false
  }

  /** The user messages, oldest first, by the ids (and optional positions) their items carry. */
  setMessages(entries: readonly (string | { entryId: string; pos: number | null })[]): void {
    const ids: string[] = []
    const posOf = new Map<string, number | null>()
    for (const item of entries) {
      if (typeof item === 'string') {
        ids.push(item)
      } else {
        ids.push(item.entryId)
        posOf.set(item.entryId, item.pos)
      }
    }
    this.ids = ids
    this.posOf = posOf
    this.wanted = new Set(ids)
    for (const [id, element] of this.placed) {
      if (!this.wanted.has(id)) this.unplace(element)
    }
    for (const child of this.content?.children ?? []) this.place(child)
    this.update()
  }

  /** Unloaded middle history range, when a jumped prefix sits ahead of a gap before the live tail. */
  setGap(gap: { from: number; before: number } | null): void {
    if (this.gap?.from === gap?.from && this.gap?.before === gap?.before) return
    this.gap = gap
    if (gap === null) this.gapPassed = false
    this.update()
  }

  private place(node: Node): void {
    if (!(node instanceof HTMLElement) || !this.intersections) return
    if ('historyGap' in node.dataset) {
      if (this.gapElement === node) return
      if (this.gapElement) this.intersections.unobserve(this.gapElement)
      this.gapElement = node
      this.gapPassed = false
      this.intersections.observe(node)
      return
    }
    const id = node.dataset.messageId
    if (!id || !this.wanted.has(id) || this.placed.get(id) === node) return
    this.placed.set(id, node as Element)
    this.intersections.observe(node as Element)
  }

  private unplace(node: Node): void {
    if (!(node instanceof HTMLElement)) return
    if (node === this.gapElement) {
      this.intersections?.unobserve(node)
      this.gapElement = null
      this.gapPassed = false
      return
    }
    const id = node.dataset.messageId
    if (!id || this.placed.get(id) !== node) return
    this.placed.delete(id)
    this.passed.delete(id)
    this.intersections?.unobserve(node as Element)
  }

  private update(): void {
    const next = readingAt(this.ids, this.placed, this.passed, {
      gap: this.gap,
      gapPassed: this.gapPassed,
      posOf: this.posOf,
    })
    if (next === this.current) return
    this.current = next
    for (const listener of this.listeners) listener()
  }

  readonly get = (): string | null => this.current

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

/** A find's matches by outline row: how many each row's turn holds, the first of them, and the row of the current one. */
export interface RowFinds {
  counts: number[]
  first: (string | null)[]
  current: number
}

/**
 * Puts each match, oldest first, in the turn of the latest user message at or before it. A row the
 * host has not listed yet has no position, so only a match in that message itself goes to it.
 */
export function findsByRow(
  rows: readonly { entryId: string; pos: number | null }[],
  matches: readonly { entryId: string; pos: number; occurrences?: number }[],
  currentId: string | null,
): RowFinds {
  const counts = rows.map(() => 0)
  const first: (string | null)[] = rows.map(() => null)
  let current = -1
  const own = new Map(rows.map((row, i) => [row.entryId, i]))
  let row = -1
  for (const match of matches) {
    while (row + 1 < rows.length) {
      const next = rows[row + 1]!.pos
      if (next === null || next > match.pos) break
      row++
    }
    const index = own.get(match.entryId) ?? row
    if (index < 0) continue
    counts[index]! += Math.max(1, match.occurrences ?? 1)
    first[index] ??= match.entryId
    if (match.entryId === currentId) current = index
  }
  return { counts, first, current }
}
