/**
 * Shared layout math for sidebar nested session/task/Swarm tree rows and connectors.
 *
 * A top-level row in a project folder starts at `INDENT_PAD` (30 px), with its 14 px icon centered
 * at `30 + 7 = 37 px`. Each nested level shifts content right by `NESTED_STEP` (22 px) and draws
 * its vertical tree connector under its parent's icon center (`37 px` for level 1, `59 px` for
 * level 2, etc.).
 */
export const ROW_PAD = 6
export const INDENT_PAD = 30
export const NESTED_STEP = 22
export const TREE_LINE_OFFSET = 7
/** Where TreeLine's 9 px tick ends past the parent's base padding: `TREE_LINE_OFFSET + 9`. */
export const TREE_TICK_END = 16
/** Hover tool button dimensions matching App Shell's `.ui-as-chat-row__tools` bar. */
export const ROW_TOOL_SIZE = 24
export const ROW_TOOL_GAP = 2
export const ROW_TOOLS_RIGHT = 4
/** Flex gap between items inside `.kettu-row-body` (`gap-2`). */
export const ROW_BODY_GAP = 8
/** Breathing room between trailing badges/text and the leftmost hover tool button. */
export const ROW_TOOLS_CLEARANCE = 4
/** Width of the plain-row gradient fade before the hover tools begin. */
export const ROW_MASK_FADE = 16

export type SidebarRowToolCount = 1 | 2 | 3

export interface SidebarRowToolsMetrics {
  /** Distance from the row's right edge to the left edge of the leftmost tool button. */
  toolsWidth: number
  /** Right margin applied to `.kettu-row-body` inside the 6 px row padding on badged rows. */
  bodyMarginRight: number
  /** Minimum width for a permanently reserved `.kettu-row-end` slot (`bodyMarginRight - ROW_BODY_GAP`). */
  endSlotMinWidth: number
  /** Total distance reserved from the row's right edge (`ROW_PAD + bodyMarginRight`). */
  totalRightInset: number
  /** Distance from `.kettu-row-body`'s right edge where plain-row fade starts (fully opaque). */
  maskFadeStart: number
  /** Distance from `.kettu-row-body`'s right edge where plain-row fade ends (fully transparent). */
  maskFadeEnd: number
}

/**
 * Counts how many trailing hover tool buttons a session row renders (`More`, plus optional
 * `Archive` and `Pin`). Returns `undefined` while inline renaming hides the tool bar.
 */
export function sidebarRowToolCount({
  renaming,
  canArchive,
  canPin = false,
}: {
  renaming: boolean
  canArchive: boolean
  canPin?: boolean
}): SidebarRowToolCount | undefined {
  if (renaming) return undefined
  return (1 + Number(canArchive) + Number(canPin)) as SidebarRowToolCount
}

/**
 * Computes the trailing hover-tool reservation geometry for a row with 1, 2, or 3 action buttons.
 * Matches `.ui-as-chat-row[data-has-tools]` rules in `styles/affect.css`.
 */
export function sidebarRowToolsMetrics(toolCount: SidebarRowToolCount): SidebarRowToolsMetrics {
  const toolsWidth = ROW_TOOLS_RIGHT + toolCount * ROW_TOOL_SIZE + (toolCount - 1) * ROW_TOOL_GAP
  const totalRightInset = toolsWidth + ROW_TOOLS_CLEARANCE
  const bodyMarginRight = totalRightInset - ROW_PAD
  const endSlotMinWidth = bodyMarginRight - ROW_BODY_GAP
  return {
    toolsWidth,
    bodyMarginRight,
    endSlotMinWidth,
    totalRightInset,
    maskFadeStart: bodyMarginRight + ROW_MASK_FADE,
    maskFadeEnd: bodyMarginRight,
  }
}

/**
 * Whether a session row renders interactive trailing badges (`SubagentBadge`, `WorktreeRowMark`,
 * `PrBadge`, or inline child toggle) that must reserve tool space rather than fading under tools.
 */
export function sidebarRowHasBadges({
  hasWorktreeBadge,
  hasPrBadge,
  hasSubagentBadge,
  inlineChildToggle,
}: {
  hasWorktreeBadge: boolean
  hasPrBadge: boolean
  hasSubagentBadge: boolean
  inlineChildToggle: boolean
}): boolean {
  return hasWorktreeBadge || hasPrBadge || hasSubagentBadge || inlineChildToggle
}

export type SidebarTreeBranch = 'middle' | 'last'

export interface SidebarRowLayout {
  base: number
  level: number
  pad: number
  treeBase: number | null
  treeLeft: number | null
}

/** Normalizes nesting depth for a sidebar row: 0 for top-level rows, >= 1 for branched rows. */
export function resolveTreeLevel(branch: SidebarTreeBranch | undefined, depth = 0): number {
  if (!branch) return 0
  return Math.max(1, depth)
}

/** Computes content padding and parent tree-line coordinates for a sidebar row at any depth. */
export function sidebarRowLayout({
  indent,
  branch,
  depth = 0,
}: {
  indent: boolean
  branch?: SidebarTreeBranch
  depth?: number
}): SidebarRowLayout {
  const base = indent ? INDENT_PAD : ROW_PAD
  const level = resolveTreeLevel(branch, depth)
  const pad = base + level * NESTED_STEP
  if (level === 0) {
    return { base, level, pad, treeBase: null, treeLeft: null }
  }
  const treeBase = base + (level - 1) * NESTED_STEP
  return {
    base,
    level,
    pad,
    treeBase,
    treeLeft: treeBase + TREE_LINE_OFFSET,
  }
}

/** Horizontal `left` coordinate for tree lines of direct children under a row padded at `parentPad`. */
export function nestedChildTreeLeft(parentPad: number): number {
  return parentPad + TREE_LINE_OFFSET
}

/**
 * Whether a row with children uses the inline `N ⌄` count toggle after the title instead of the
 * left chevron. Non-indented top-level rows would clip a left chevron, and branched rows would
 * overlap it with their parent's tree connector.
 */
export function usesInlineChildToggle({
  indent,
  branch,
  hasChildren,
}: {
  indent: boolean
  branch?: SidebarTreeBranch
  hasChildren: boolean
}): boolean {
  return hasChildren && (!indent || Boolean(branch))
}

/**
 * Whether the Swarm member at `index` closes its parent's vertical connector with a `└` turn.
 * When delegated child sessions follow in the same list, the line continues past the last member.
 */
export function isLastSwarmMember(
  index: number,
  memberCount: number,
  hasFollowingSiblings: boolean,
): boolean {
  return index === memberCount - 1 && !hasFollowingSiblings
}
