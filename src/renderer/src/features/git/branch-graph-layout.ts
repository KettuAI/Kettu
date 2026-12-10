// Pure DAG swimlane layout algorithm for the read-only Git branch graph.

export interface GraphLayoutInputCommit {
  oid: string
  parents: readonly string[]
}

export interface GraphLayoutOptions {
  /** Number of distinct semantic color slots available for lanes. Defaults to 8. */
  colorCount?: number
}

export interface GraphLaneLine {
  col: number
  color: number
}

export interface GraphEdge {
  fromCol: number
  toCol: number
  color: number
}

export interface BranchGraphRowLayout {
  oid: string
  row: number
  /** Swimlane column index of this commit node. */
  col: number
  /** Semantic color slot index (0 .. colorCount - 1). */
  color: number
  /** True when the commit has two or more parents. */
  isMerge: boolean
  /** True when the commit has no parents (initial/root commit). */
  isRoot: boolean
  /** Vertical rails passing straight through this row without touching its commit node. */
  passThrough: GraphLaneLine[]
  /** Incoming segments from the top edge of this row into its commit node. */
  inEdges: GraphEdge[]
  /** Outgoing segments from this commit node to the bottom edge of this row. */
  outEdges: GraphEdge[]
  /** Number of lane columns occupied or crossed on this row. */
  laneCount: number
}

export interface BranchGraphLayout {
  rows: BranchGraphRowLayout[]
  /** Maximum lane count across all rows (0 when `commits` is empty). */
  maxLanes: number
  /** Active lanes still pointing downward after the last loaded row (used when `hasMore` is true). */
  openLanes: GraphLaneLine[]
}

/** Semantic CSS custom properties defined in tokens.css for branch graph lanes. */
export const BRANCH_GRAPH_LANE_COLORS = [
  'var(--git-graph-lane-0)',
  'var(--git-graph-lane-1)',
  'var(--git-graph-lane-2)',
  'var(--git-graph-lane-3)',
  'var(--git-graph-lane-4)',
  'var(--git-graph-lane-5)',
  'var(--git-graph-lane-6)',
  'var(--git-graph-lane-7)',
] as const

export const BRANCH_GRAPH_LANE_COUNT = BRANCH_GRAPH_LANE_COLORS.length

/** Normalizes any color index into `0 .. BRANCH_GRAPH_LANE_COUNT - 1`. */
export function laneColorSlot(colorIndex: number): number {
  return (
    ((colorIndex % BRANCH_GRAPH_LANE_COUNT) + BRANCH_GRAPH_LANE_COUNT) % BRANCH_GRAPH_LANE_COUNT
  )
}

/** Resolves a layout color slot index to its theme-aware semantic CSS variable. */
export function laneColorVar(colorIndex: number): string {
  return BRANCH_GRAPH_LANE_COLORS[laneColorSlot(colorIndex)]!
}

interface ActiveSlot {
  expectedOid: string
  color: number
  /** Immutable line descriptor reused across pass-through rows for this column and color. */
  line: GraphLaneLine
}

/**
 * Immutable layout snapshot supporting O(M) incremental appends as additional commit pages load,
 * while preserving exact referential identity for previously laid-out rows.
 */
export interface BranchGraphLayoutState extends BranchGraphLayout {
  readonly tailSlots: readonly (ActiveSlot | null)[]
  readonly nextColor: number
  readonly colorCount: number
}

function addExpectedCol(expectedCols: Map<string, number[]>, oid: string, col: number): void {
  const cols = expectedCols.get(oid)
  if (!cols) {
    expectedCols.set(oid, [col])
    return
  }
  let idx = cols.length
  while (idx > 0 && cols[idx - 1]! > col) idx--
  if (idx > 0 && cols[idx - 1] === col) return
  cols.splice(idx, 0, col)
}

function removeExpectedCol(expectedCols: Map<string, number[]>, oid: string, col: number): void {
  const cols = expectedCols.get(oid)
  if (!cols) return
  const idx = cols.indexOf(col)
  if (idx < 0) return
  if (cols.length === 1) {
    expectedCols.delete(oid)
  } else {
    cols.splice(idx, 1)
  }
}

function setSlot(
  slots: (ActiveSlot | null)[],
  expectedCols: Map<string, number[]>,
  col: number,
  expectedOid: string,
  color: number,
): void {
  const prev = slots[col] ?? null
  if (prev !== null) removeExpectedCol(expectedCols, prev.expectedOid, col)
  while (slots.length < col) slots.push(null)
  const line = prev !== null && prev.color === color ? prev.line : { col, color }
  slots[col] = { expectedOid, color, line }
  addExpectedCol(expectedCols, expectedOid, col)
}

function clearSlot(
  slots: (ActiveSlot | null)[],
  expectedCols: Map<string, number[]>,
  col: number,
): void {
  const prev = slots[col] ?? null
  if (prev === null) return
  removeExpectedCol(expectedCols, prev.expectedOid, col)
  slots[col] = null
}

function findFreeColumn(slots: readonly (ActiveSlot | null)[], excludeCol = -1): number {
  for (let col = 0; col < slots.length; col++) {
    if (col !== excludeCol && slots[col] === null) return col
  }
  return slots.length
}

function pickLaneColor(
  slots: readonly (ActiveSlot | null)[],
  col: number,
  colorCount: number,
  nextColor: { value: number },
): number {
  const count = Math.max(1, colorCount)
  const leftColor = col > 0 ? slots[col - 1]?.color : undefined
  const rightColor = col + 1 < slots.length ? slots[col + 1]?.color : undefined
  for (let attempt = 0; attempt < count; attempt++) {
    const candidate = (nextColor.value + attempt) % count
    if (candidate !== leftColor && candidate !== rightColor) {
      nextColor.value = (candidate + 1) % count
      return candidate
    }
  }
  const fallback = nextColor.value % count
  nextColor.value = (fallback + 1) % count
  return fallback
}

function trimTrailingNulls(slots: (ActiveSlot | null)[]): void {
  while (slots.length > 0 && slots[slots.length - 1] === null) {
    slots.pop()
  }
}

/** Creates an empty incremental branch graph layout state. */
export function createEmptyBranchGraphLayout(
  options: GraphLayoutOptions = {},
): BranchGraphLayoutState {
  const colorCount = Math.max(1, Math.trunc(options.colorCount ?? BRANCH_GRAPH_LANE_COUNT))
  return {
    rows: [],
    maxLanes: 0,
    openLanes: [],
    tailSlots: [],
    nextColor: 0,
    colorCount,
  }
}

/**
 * Purely extends an existing branch graph layout with a newly appended page of topologically
 * ordered commits in O(commits.length) time without recomputing earlier rows.
 */
export function appendBranchGraphLayout(
  prev: BranchGraphLayoutState,
  commits: readonly GraphLayoutInputCommit[],
): BranchGraphLayoutState {
  if (commits.length === 0) return prev

  const colorCount = prev.colorCount
  const slots: (ActiveSlot | null)[] = [...prev.tailSlots]
  const expectedCols = new Map<string, number[]>()
  for (let col = 0; col < slots.length; col++) {
    const slot = slots[col]
    if (slot !== null) addExpectedCol(expectedCols, slot.expectedOid, col)
  }

  const nextColor = { value: prev.nextColor }
  const startRow = prev.rows.length
  const addedRows: BranchGraphRowLayout[] = new Array(commits.length)
  let maxLanes = Math.max(1, prev.maxLanes)

  for (let offset = 0; offset < commits.length; offset++) {
    const commit = commits[offset]!
    const row = startRow + offset
    const existingMatches = expectedCols.get(commit.oid)
    const matchingCols = existingMatches ? [...existingMatches] : null

    const inEdges: GraphEdge[] = []
    let commitCol: number
    let commitColor: number

    if (matchingCols !== null && matchingCols.length > 0) {
      commitCol = matchingCols[0]!
      commitColor = slots[commitCol]!.color
      inEdges.push({ fromCol: commitCol, toCol: commitCol, color: commitColor })
      // Additional lanes expecting this same commit converge into the leftmost matching lane.
      for (let i = 1; i < matchingCols.length; i++) {
        const extraCol = matchingCols[i]!
        const extraSlot = slots[extraCol]!
        inEdges.push({ fromCol: extraCol, toCol: commitCol, color: extraSlot.color })
        clearSlot(slots, expectedCols, extraCol)
      }
    } else {
      commitCol = findFreeColumn(slots)
      commitColor = pickLaneColor(slots, commitCol, colorCount, nextColor)
      setSlot(slots, expectedCols, commitCol, commit.oid, commitColor)
    }

    // Active rails unrelated to this commit continue straight through the row.
    const passThrough: GraphLaneLine[] = []
    for (let col = 0; col < slots.length; col++) {
      const slot = slots[col]
      if (slot !== null && col !== commitCol) {
        passThrough.push(slot.line)
      }
    }

    const rawParents = commit.parents
    let uniqueParents: readonly string[]
    if (rawParents.length <= 1) {
      uniqueParents = rawParents
    } else if (rawParents.length === 2) {
      uniqueParents = rawParents[0] === rawParents[1] ? [rawParents[0]!] : rawParents
    } else {
      const deduped: string[] = []
      for (const parent of rawParents) {
        if (!deduped.includes(parent)) deduped.push(parent)
      }
      uniqueParents = deduped
    }

    const outEdges: GraphEdge[] = []
    if (uniqueParents.length === 0) {
      // Root commit terminates its lane.
      clearSlot(slots, expectedCols, commitCol)
    } else {
      const firstParent = uniqueParents[0]!
      // Reuse an existing lane already expecting `firstParent` only if it lies to the left so the
      // primary trunk stays straight on the left rather than drifting rightward.
      const firstParentCols = expectedCols.get(firstParent)
      const leftExistingCol =
        firstParentCols !== undefined && firstParentCols[0]! < commitCol ? firstParentCols[0]! : -1

      if (leftExistingCol >= 0) {
        clearSlot(slots, expectedCols, commitCol)
        outEdges.push({ fromCol: commitCol, toCol: leftExistingCol, color: commitColor })
      } else {
        setSlot(slots, expectedCols, commitCol, firstParent, commitColor)
        outEdges.push({ fromCol: commitCol, toCol: commitCol, color: commitColor })
      }

      // Secondary parents (2-parent merges and octopus merges) fork out into their own lanes.
      for (let p = 1; p < uniqueParents.length; p++) {
        const parentOid = uniqueParents[p]!
        const parentCols = expectedCols.get(parentOid)
        let existingCol = -1
        if (parentCols !== undefined) {
          if (parentCols[0]! !== commitCol) existingCol = parentCols[0]!
          else if (parentCols.length > 1) existingCol = parentCols[1]!
        }

        if (existingCol >= 0) {
          outEdges.push({
            fromCol: commitCol,
            toCol: existingCol,
            color: slots[existingCol]!.color,
          })
        } else {
          const targetCol = findFreeColumn(slots, commitCol)
          const branchColor = pickLaneColor(slots, targetCol, colorCount, nextColor)
          setSlot(slots, expectedCols, targetCol, parentOid, branchColor)
          outEdges.push({ fromCol: commitCol, toCol: targetCol, color: branchColor })
        }
      }
    }

    let maxCol = commitCol
    for (const rail of passThrough) {
      if (rail.col > maxCol) maxCol = rail.col
    }
    for (const edge of inEdges) {
      if (edge.fromCol > maxCol) maxCol = edge.fromCol
      if (edge.toCol > maxCol) maxCol = edge.toCol
    }
    for (const edge of outEdges) {
      if (edge.fromCol > maxCol) maxCol = edge.fromCol
      if (edge.toCol > maxCol) maxCol = edge.toCol
    }

    const laneCount = maxCol + 1
    if (laneCount > maxLanes) maxLanes = laneCount

    addedRows[offset] = {
      oid: commit.oid,
      row,
      col: commitCol,
      color: commitColor,
      isMerge: rawParents.length > 1,
      isRoot: rawParents.length === 0,
      passThrough,
      inEdges,
      outEdges,
      laneCount,
    }

    trimTrailingNulls(slots)
  }

  const openLanes: GraphLaneLine[] = []
  for (let col = 0; col < slots.length; col++) {
    const slot = slots[col]
    if (slot !== null) openLanes.push(slot.line)
  }

  return {
    rows: prev.rows.length === 0 ? addedRows : prev.rows.concat(addedRows),
    maxLanes,
    openLanes,
    tailSlots: slots,
    nextColor: nextColor.value,
    colorCount,
  }
}

/**
 * Computes deterministic swimlane columns, color slots, pass-through rails, and fork/merge curves
 * for a topologically ordered list of commits (newest first).
 */
export function computeBranchGraphLayout(
  commits: readonly GraphLayoutInputCommit[],
  options: GraphLayoutOptions = {},
): BranchGraphLayout {
  if (commits.length === 0) {
    return { rows: [], maxLanes: 0, openLanes: [] }
  }
  const state = appendBranchGraphLayout(createEmptyBranchGraphLayout(options), commits)
  return {
    rows: state.rows,
    maxLanes: state.maxLanes,
    openLanes: state.openLanes,
  }
}
