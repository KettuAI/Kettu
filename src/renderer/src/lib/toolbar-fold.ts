import type { ToolbarItem } from '@shared/toolbar'

/** Default sidebar width (px). */
export const SIDEBAR_WIDTH_DEFAULT = 272

/** Minimum sidebar width (px), matching App Shell's default lower bound. */
export const SIDEBAR_WIDTH_MIN = 220

/** Maximum sidebar width (px). */
export const SIDEBAR_WIDTH_MAX = 400

/** Minimum drag room kept between the toolbar's left and right button groups (px). */
export const TOOLBAR_DRAG_GAP = 6

/** Extra room needed before a folded toolbar button unfolds again (px). */
export const TOOLBAR_FOLD_HYSTERESIS = 4

/** Clamps a persisted sidebar width to its valid bounds; invalid values fall back to default. */
export function clampSidebarWidth(saved: unknown): number | undefined {
  if (typeof saved !== 'number' || !Number.isFinite(saved) || saved <= 0) return undefined
  return Math.min(SIDEBAR_WIDTH_MAX, Math.max(SIDEBAR_WIDTH_MIN, Math.round(saved)))
}

export interface ToolbarFoldItem {
  id: ToolbarItem
  /** Measured horizontal footprint in px (including margins for left-group items). */
  width: number
}

export interface ToolbarFoldInput {
  /** Measured room from the left group's start to the sidebar head's inner right edge (px). */
  availableWidth: number
  /** Measured width of never-folding left controls: toggle, Back/Forward, debug marker (px). */
  fixedLeftWidth: number
  /** Visible optional buttons in the left group, left to right. */
  leftItems: readonly ToolbarFoldItem[]
  /** Visible optional buttons in the right group, left to right. */
  rightItems: readonly ToolbarFoldItem[]
  /** Measured width of the More button (px). */
  moreWidth: number
  /** Gap between adjacent buttons in the right group (px). */
  rightGap: number
  /** Minimum drag room between the two groups (px). */
  dragGap?: number
  /** Extra slack required before unfolding back to fewer folded buttons (px). */
  hysteresis?: number
  /** Previously applied fold count, used to apply hysteresis only when unfolding. */
  previousFolded?: number | null
  /** False when the sidebar is collapsed so the left group never folds. */
  active: boolean
}

export interface ToolbarFoldResult {
  foldedCount: number
  folded: ToolbarItem[]
  visibleLeft: ToolbarItem[]
  visibleRight: ToolbarItem[]
  showMore: boolean
}

function sumWidths(items: readonly ToolbarFoldItem[]): number {
  let total = 0
  for (const item of items) total += item.width
  return total
}

function slackAt(input: ToolbarFoldInput, k: number, dragGap: number): number {
  const leftFolded = Math.min(k, input.leftItems.length)
  const rightFolded = Math.max(0, k - input.leftItems.length)
  const leftRemaining = input.leftItems.slice(leftFolded)
  const rightRemaining = input.rightItems.slice(rightFolded)

  const leftWidth = input.fixedLeftWidth + sumWidths(leftRemaining)
  const rightCount = rightRemaining.length
  let rightWidth = 0
  if (k === 0) {
    if (rightCount > 0) {
      rightWidth = sumWidths(rightRemaining) + input.rightGap * (rightCount - 1)
    }
  } else {
    rightWidth = input.moreWidth + sumWidths(rightRemaining) + input.rightGap * rightCount
  }

  return input.availableWidth - leftWidth - rightWidth - dragGap
}

/**
 * Computes which optional toolbar buttons fold into the More button so the row never wraps or
 * shrinks. Optional buttons fold in order: left group left to right, then right group left to
 * right. Folding applies immediately; unfolding waits until the target level has at least
 * `hysteresis` px to spare.
 */
export function computeToolbarFold(input: ToolbarFoldInput): ToolbarFoldResult {
  const total = input.leftItems.length + input.rightItems.length
  if (
    !input.active ||
    total === 0 ||
    !Number.isFinite(input.availableWidth) ||
    input.availableWidth <= 0
  ) {
    return {
      foldedCount: 0,
      folded: [],
      visibleLeft: input.leftItems.map((item) => item.id),
      visibleRight: input.rightItems.map((item) => item.id),
      showMore: false,
    }
  }

  const dragGap = input.dragGap ?? TOOLBAR_DRAG_GAP
  const hysteresis = input.hysteresis ?? TOOLBAR_FOLD_HYSTERESIS

  const room: number[] = []
  for (let k = 0; k <= total; k++) {
    room.push(slackAt(input, k, dragGap))
  }

  let target = room.findIndex((slack) => slack >= 0)
  if (target < 0) target = total

  if (input.previousFolded != null) {
    const current = Math.max(0, Math.min(input.previousFolded, total))
    if (target < current) {
      let next = current
      for (let k = current - 1; k >= target; k--) {
        if (room[k]! >= hysteresis) next = k
      }
      target = next
    }
  }

  const order: ToolbarItem[] = [
    ...input.leftItems.map((item) => item.id),
    ...input.rightItems.map((item) => item.id),
  ]
  const leftFolded = Math.min(target, input.leftItems.length)
  const rightFolded = Math.max(0, target - input.leftItems.length)

  return {
    foldedCount: target,
    folded: order.slice(0, target),
    visibleLeft: input.leftItems.slice(leftFolded).map((item) => item.id),
    visibleRight: input.rightItems.slice(rightFolded).map((item) => item.id),
    showMore: target > 0,
  }
}

/** Sentinel id placed between the left and right toolbar items in the sortable settings list. */
export const TOOLBAR_RIGHT_DIVIDER = '__toolbar-right__'

export type ToolbarSortEntry = ToolbarItem | typeof TOOLBAR_RIGHT_DIVIDER

/**
 * Reorders the combined sortable list `[...visibleLeft, DIVIDER, ...visibleRight]` by moving the
 * entry at `from` to `to`, then splits it back into full left and right lists while preserving
 * any platform-omitted items (such as `pin` on Windows, Linux or Web) in their original side.
 */
export function reorderToolbarLists(
  fullLeft: readonly ToolbarItem[],
  fullRight: readonly ToolbarItem[],
  from: number,
  to: number,
  options: { includePin?: boolean } = {},
): { toolbarLeft: ToolbarItem[]; toolbarRight: ToolbarItem[] } {
  const includePin = options.includePin ?? true
  const keep = (item: ToolbarItem): boolean => includePin || item !== 'pin'
  const visibleLeft = fullLeft.filter(keep)
  const visibleRight = fullRight.filter(keep)
  const entries: ToolbarSortEntry[] = [...visibleLeft, TOOLBAR_RIGHT_DIVIDER, ...visibleRight]
  if (
    from === to ||
    from < 0 ||
    from >= entries.length ||
    to < 0 ||
    to >= entries.length ||
    entries[from] === TOOLBAR_RIGHT_DIVIDER
  ) {
    return { toolbarLeft: [...fullLeft], toolbarRight: [...fullRight] }
  }
  const [moved] = entries.splice(from, 1)
  if (!moved) return { toolbarLeft: [...fullLeft], toolbarRight: [...fullRight] }
  entries.splice(to, 0, moved)

  const splitAt = entries.indexOf(TOOLBAR_RIGHT_DIVIDER)
  const nextLeft = entries
    .slice(0, splitAt)
    .filter((entry): entry is ToolbarItem => entry !== TOOLBAR_RIGHT_DIVIDER)
  const nextRight = entries
    .slice(splitAt + 1)
    .filter((entry): entry is ToolbarItem => entry !== TOOLBAR_RIGHT_DIVIDER)

  if (!includePin) {
    const pinLeftAt = fullLeft.indexOf('pin')
    if (pinLeftAt >= 0) {
      nextLeft.splice(Math.min(pinLeftAt, nextLeft.length), 0, 'pin')
    } else {
      const pinRightAt = fullRight.indexOf('pin')
      nextRight.splice(
        Math.min(pinRightAt >= 0 ? pinRightAt : nextRight.length, nextRight.length),
        0,
        'pin',
      )
    }
  }

  return { toolbarLeft: nextLeft, toolbarRight: nextRight }
}
