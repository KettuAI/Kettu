// Board section layout, bounded status priority tiers and extension slot contracts shared by
// the renderer and plugin integrations.

/**
 * The flat sections of a session's board, in their default display order. A new one goes last, so
 * an order kept before it still reads as the default one.
 */
export const BOARD_SECTION_IDS = [
  'git',
  'agents',
  'terminals',
  'status',
  'artifacts',
  'routines',
] as const

export type BoardSectionId = (typeof BOARD_SECTION_IDS)[number]

/**
 * Closed 4-tier priority enum for the board's Status section so built-in GitHub states and
 * future plugins compete on a bounded scale rather than arbitrary scores.
 *
 * - 4 (`LIVE_ACTION`): live checks, review, ready to merge, in-progress/verifying issues, active plugins.
 * - 3 (`ATTENTION`): failing checks, changes requested, merge conflicts, blocked issues, alerts.
 * - 2 (`OPEN_BACKLOG`): open issues, draft pull requests, regular backlog items.
 * - 1 (`SETTLED`): merged, completed, closed, on-hold, duplicate items (always folded to `+N`).
 */
export const STATUS_PRIORITY_TIER = {
  LIVE_ACTION: 4,
  ATTENTION: 3,
  OPEN_BACKLOG: 2,
  SETTLED: 1,
} as const

export type StatusPriorityTier = (typeof STATUS_PRIORITY_TIER)[keyof typeof STATUS_PRIORITY_TIER]

export const BOARD_STATUS_DEFAULT_LIMIT = 8
export const BOARD_STATUS_MIN_LIMIT = 8
export const BOARD_STATUS_MAX_LIMIT = 10

export function isStatusPriorityTier(value: unknown): value is StatusPriorityTier {
  return value === 4 || value === 3 || value === 2 || value === 1
}

export function isBoardSectionId(value: unknown): value is BoardSectionId {
  return (BOARD_SECTION_IDS as readonly unknown[]).includes(value)
}

export function clampBoardStatusLimit(limit?: number): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return BOARD_STATUS_DEFAULT_LIMIT
  return Math.min(BOARD_STATUS_MAX_LIMIT, Math.max(BOARD_STATUS_MIN_LIMIT, Math.trunc(limit)))
}

/** Semantic tone for a status row's icon tile and right-aligned label. */
export type BoardStatusTone =
  'info' | 'success' | 'warn' | 'danger' | 'reject' | 'verify' | 'draft' | 'merged'

/** Icon-only quick trigger placed in Row 2's `trailing` slot (AutoFix or plugin actions). */
export interface BoardStatusTrailingAction {
  id: string
  label: string
  active?: boolean
  kind?: 'autofix' | 'plugin'
}

/** Optional extension contract for Row 2 `trailing` icons and Row 3 `subother` summary. */
export interface BoardStatusExtension {
  trailing?: readonly BoardStatusTrailingAction[]
  subother?: string | null
}

export interface RankedBoardStatusItem {
  priorityTier: StatusPriorityTier
  updatedAt: number
}

/** Orders status items by `(priorityTier DESC, updatedAt DESC)`. */
export function compareBoardStatusItems(
  a: RankedBoardStatusItem,
  b: RankedBoardStatusItem,
): number {
  if (a.priorityTier !== b.priorityTier) return b.priorityTier - a.priorityTier
  return b.updatedAt - a.updatedAt
}

/**
 * Splits status items into top-level visible rows and `+N` folded rows.
 * Non-settled items fill up to `limit` slots first; overflow items and all `SETTLED` items fold
 * into the `+N` drawer.
 */
export function partitionBoardStatusItems<T extends RankedBoardStatusItem>(
  items: readonly T[],
  limit = BOARD_STATUS_DEFAULT_LIMIT,
): { visible: T[]; folded: T[] } {
  const cap = clampBoardStatusLimit(limit)
  const ordered = [...items].sort(compareBoardStatusItems)
  const visible: T[] = []
  const folded: T[] = []
  for (const item of ordered) {
    if (item.priorityTier === STATUS_PRIORITY_TIER.SETTLED) {
      folded.push(item)
    } else if (visible.length < cap) {
      visible.push(item)
    } else {
      folded.push(item)
    }
  }
  return { visible, folded }
}

/** Normalizes a persisted section order to hold each valid section id once. */
export function normalizeBoardSectionOrder(order: unknown): BoardSectionId[] {
  const seen = new Set<BoardSectionId>()
  const out: BoardSectionId[] = []
  if (Array.isArray(order)) {
    for (const item of order) {
      if (isBoardSectionId(item) && !seen.has(item)) {
        seen.add(item)
        out.push(item)
      }
    }
  }
  for (const id of BOARD_SECTION_IDS) {
    if (!seen.has(id)) {
      if (id === 'git') out.unshift(id)
      else out.push(id)
    }
  }
  return out
}

export interface ProjectCardRowMetrics {
  rowWidth: number
  rowGap: number
  tagsGap: number
  markWidth: number
  nameNatural: number
  scopeWidth: number
  branchWidth: number
  endWidth: number
}

export interface ProjectCardRowLayout {
  wrapTags: boolean
  overflowPx: number
}

/**
 * Decides whether the Board project card keeps its scope and branch tags inline on Row 1 or wraps
 * them onto a dedicated full-width tag row so long branch names use available horizontal space
 * rather than truncating early behind a narrow fixed cap.
 */
export function computeProjectCardRowLayout(metrics: ProjectCardRowMetrics): ProjectCardRowLayout {
  const { rowWidth, rowGap, tagsGap, markWidth, nameNatural, scopeWidth, branchWidth, endWidth } =
    metrics
  const tagsWidth = branchWidth > 0 ? Math.ceil(scopeWidth + tagsGap + branchWidth) : scopeWidth
  // 4 inline items (mark, name, tags, end) take 3 flex gaps; wrapped Row 1 (3 items) takes 2 gaps.
  const inlineGapTotal = Math.ceil(rowGap * 3)
  const wrappedGapTotal = Math.ceil(rowGap * 2)
  const fitsInline = markWidth + nameNatural + tagsWidth + endWidth + inlineGapTotal <= rowWidth
  const wrapTags = !fitsInline
  const availableForName = wrapTags
    ? Math.max(0, rowWidth - markWidth - endWidth - wrappedGapTotal)
    : Math.max(0, rowWidth - markWidth - tagsWidth - endWidth - inlineGapTotal)
  const overflowPx = Math.max(0, Math.ceil(nameNatural - availableForName))
  return { wrapTags, overflowPx }
}
