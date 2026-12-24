// Pure DAG swimlane layout, ref badge selection, search matching, and in-place remote-status
// updates for the unified Git History view.

import type { BranchGraphCommit, BranchGraphRef, GitStatus } from './git'

export type HistoryScope = 'branch' | 'all'

/** Maximum simultaneous branch lines drawn in the narrow side-panel History tab. */
export const HISTORY_GRAPH_MAX_SIDE_LANES = 4
/** CSS pixels between adjacent vertical branch rails at 100% interface scale. */
export const HISTORY_GRAPH_LANE_SPACING = 14
/** Stroke width of branch lines in CSS pixels at 100% interface scale. */
export const HISTORY_GRAPH_STROKE_WIDTH = 1.6
/** Commit dot radius in CSS pixels at 100% interface scale. */
export const HISTORY_GRAPH_DOT_RADIUS = 4.4
/** Height of one Git History row in CSS pixels at 100% interface scale. */
export const HISTORY_GRAPH_ROW_HEIGHT = 26

/** Synthetic row OID used for the uncommitted-changes row at the top of the graph. */
export const HISTORY_WIP_OID = '__kettu_wip__'

/**
 * Semantic lane color tokens from `tokens.css` (omitting lane-6 red, which stays reserved for
 * errors and conflicts).
 */
export const HISTORY_GRAPH_LANE_COLORS = [
  'var(--git-graph-lane-0)',
  'var(--git-graph-lane-1)',
  'var(--git-graph-lane-2)',
  'var(--git-graph-lane-3)',
  'var(--git-graph-lane-4)',
  'var(--git-graph-lane-5)',
  'var(--git-graph-lane-7)',
] as const

export const HISTORY_GRAPH_LANE_COLOR_COUNT = HISTORY_GRAPH_LANE_COLORS.length

/** Normalizes any color index into `0 .. HISTORY_GRAPH_LANE_COLOR_COUNT - 1`. */
export function historyLaneColorSlot(colorIndex: number): number {
  const n = HISTORY_GRAPH_LANE_COLOR_COUNT
  return ((colorIndex % n) + n) % n
}

/** Resolves a color index to its theme-aware semantic CSS variable. */
export function historyLaneColorVar(colorIndex: number): string {
  return HISTORY_GRAPH_LANE_COLORS[historyLaneColorSlot(colorIndex)]!
}

export interface HistoryGraphInputCommit {
  oid: string
  parents: readonly string[]
  onRemote?: boolean
}

export interface HistoryGraphOptions {
  /**
   * Maximum number of simultaneous visual columns. Any extra branches fold into the rightmost
   * column (`maxColumns - 1`) and keep its color until every branch sharing it ends. Omit for
   * unlimited columns (e.g. maximized views).
   */
  maxColumns?: number
  /**
   * Draws a single straight line in column 0 / color 0 ("This branch" first-parent scope),
   * preserving merge double-rings without opening extra lanes for secondary parents.
   */
  linear?: boolean
  /**
   * Current HEAD commit OID. When set in multi-lane ("All branches") mode, reserves column 0 and
   * control blue (color 0) for HEAD and its first-parent spine so newer commits on other branches
   * stay to the right instead of pushing the current branch out of column 0.
   */
  headOid?: string | null
  /**
   * When set (and at least one commit is laid out), prepends an uncommitted-changes (`wip`) row
   * at row 0 with a dashed line descending to this HEAD commit OID.
   */
  wipParentOid?: string | null
  /** Number of distinct color slots to cycle through. Defaults to 7. */
  colorCount?: number
}

export interface HistoryGraphRail {
  col: number
  color: number
  dashed?: boolean
}

export interface HistoryGraphEdge {
  fromCol: number
  toCol: number
  color: number
  dashed?: boolean
}

export interface HistoryGraphRow {
  oid: string
  row: number
  col: number
  color: number
  isMerge: boolean
  isRoot: boolean
  isWip: boolean
  passThrough: readonly HistoryGraphRail[]
  inEdges: readonly HistoryGraphEdge[]
  outEdges: readonly HistoryGraphEdge[]
  laneCount: number
}

interface ActiveLaneSlot {
  expectedOids: string[]
  color: number
  dashed: boolean
}

/**
 * Immutable incremental layout state supporting O(pageSize) appends as older commits load while
 * preserving referential identity for previously laid-out rows.
 */
export interface HistoryGraphLayoutState {
  readonly rows: readonly HistoryGraphRow[]
  readonly maxLanes: number
  readonly openLanes: readonly HistoryGraphRail[]
  readonly tailSlots: readonly (ActiveLaneSlot | null)[]
  readonly nextColor: number
  readonly colorCount: number
  readonly maxColumns: number | null
  readonly linear: boolean
  readonly headOid: string | null
  readonly wipParentOid: string | null
}

function normalizeMaxColumns(maxColumns: number | undefined): number | null {
  if (maxColumns === undefined || !Number.isFinite(maxColumns)) return null
  return Math.max(1, Math.trunc(maxColumns))
}

/** Creates an empty incremental History graph layout state. */
export function createEmptyHistoryGraphLayout(
  options: HistoryGraphOptions = {},
): HistoryGraphLayoutState {
  const colorCount = Math.max(1, Math.trunc(options.colorCount ?? HISTORY_GRAPH_LANE_COLOR_COUNT))
  const linear = options.linear === true
  const maxColumns = linear ? 1 : normalizeMaxColumns(options.maxColumns)
  const wipParentOid = options.wipParentOid ?? null
  const headOid = options.headOid ?? wipParentOid
  const reserveHeadLane = !linear && headOid !== null && (maxColumns === null || maxColumns > 1)
  return {
    rows: [],
    maxLanes: 0,
    openLanes: [],
    tailSlots: [],
    nextColor: reserveHeadLane && colorCount > 1 ? 1 : 0,
    colorCount,
    maxColumns,
    linear,
    headOid,
    wipParentOid,
  }
}

function addExpected(expectedCols: Map<string, number[]>, oid: string, col: number): void {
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

function removeExpected(expectedCols: Map<string, number[]>, oid: string, col: number): void {
  const cols = expectedCols.get(oid)
  if (!cols) return
  const idx = cols.indexOf(col)
  if (idx < 0) return
  if (cols.length === 1) expectedCols.delete(oid)
  else cols.splice(idx, 1)
}

function addSlotExpectation(
  slots: (ActiveLaneSlot | null)[],
  expectedCols: Map<string, number[]>,
  col: number,
  oid: string,
  color: number,
  dashed: boolean,
): number {
  while (slots.length <= col) slots.push(null)
  const existing = slots[col]!
  if (existing !== null) {
    if (!existing.expectedOids.includes(oid)) {
      existing.expectedOids.push(oid)
      addExpected(expectedCols, oid, col)
    }
    if (!dashed) existing.dashed = false
    return existing.color
  }
  slots[col] = { expectedOids: [oid], color, dashed }
  addExpected(expectedCols, oid, col)
  return color
}

function removeSlotExpectation(
  slots: (ActiveLaneSlot | null)[],
  expectedCols: Map<string, number[]>,
  col: number,
  oid: string,
): void {
  const slot = slots[col] ?? null
  if (slot === null) return
  const idx = slot.expectedOids.indexOf(oid)
  if (idx < 0) return
  slot.expectedOids.splice(idx, 1)
  removeExpected(expectedCols, oid, col)
  if (slot.expectedOids.length === 0) {
    slots[col] = null
  }
}

function findFreeColumn(
  slots: readonly (ActiveLaneSlot | null)[],
  excludeCol: number,
  overflowCol: number,
  minCol = 0,
): number {
  const dedicatedLimit = overflowCol >= 0 ? overflowCol : slots.length
  for (let col = minCol; col < dedicatedLimit; col++) {
    if (col !== excludeCol && (slots[col] ?? null) === null) return col
  }
  if (overflowCol >= 0) return overflowCol
  return Math.max(minCol, slots.length)
}

function pickLaneColor(
  slots: readonly (ActiveLaneSlot | null)[],
  col: number,
  colorCount: number,
  nextColor: { value: number },
  reserveZero = false,
): number {
  const count = Math.max(1, colorCount)
  const start = reserveZero && count > 1 ? 1 : 0
  const span = count - start
  const base = (((nextColor.value - start) % span) + span) % span
  const leftColor = col > 0 ? slots[col - 1]?.color : undefined
  const rightColor = col + 1 < slots.length ? slots[col + 1]?.color : undefined
  for (let attempt = 0; attempt < span; attempt++) {
    const candidate = start + ((base + attempt) % span)
    if (candidate !== leftColor && candidate !== rightColor) {
      nextColor.value = start + ((candidate - start + 1) % span)
      return candidate
    }
  }
  const fallback = start + base
  nextColor.value = start + ((base + 1) % span)
  return fallback
}

function trimTrailingNulls(slots: (ActiveLaneSlot | null)[]): void {
  while (slots.length > 0 && slots[slots.length - 1] === null) {
    slots.pop()
  }
}

function dedupeParents(rawParents: readonly string[]): readonly string[] {
  if (rawParents.length <= 1) return rawParents
  if (rawParents.length === 2) {
    return rawParents[0] === rawParents[1] ? [rawParents[0]!] : rawParents
  }
  const unique: string[] = []
  for (const parent of rawParents) {
    if (!unique.includes(parent)) unique.push(parent)
  }
  return unique
}

function pushUniqueEdge(edges: HistoryGraphEdge[], edge: HistoryGraphEdge): void {
  for (const existing of edges) {
    if (existing.fromCol === edge.fromCol && existing.toCol === edge.toCol) return
  }
  edges.push(edge)
}

function appendLinearLayout(
  prev: HistoryGraphLayoutState,
  commits: readonly HistoryGraphInputCommit[],
): HistoryGraphLayoutState {
  const addedRows: HistoryGraphRow[] = []
  const startRow = prev.rows.length
  let nextRow = startRow
  let prevWasWip = startRow > 0 && prev.rows[startRow - 1]!.isWip

  if (startRow === 0 && prev.wipParentOid !== null) {
    addedRows.push({
      oid: HISTORY_WIP_OID,
      row: nextRow++,
      col: 0,
      color: 0,
      isMerge: false,
      isRoot: false,
      isWip: true,
      passThrough: [],
      inEdges: [],
      outEdges: [{ fromCol: 0, toCol: 0, color: 0, dashed: true }],
      laneCount: 1,
    })
    prevWasWip = true
  }

  let hasOpenTail = false
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i]!
    const row = nextRow++
    const isRoot = commit.parents.length === 0
    const isMerge = commit.parents.length > 1
    const inEdges: HistoryGraphEdge[] =
      row > 0 ? [{ fromCol: 0, toCol: 0, color: 0, ...(prevWasWip ? { dashed: true } : {}) }] : []
    const outEdges: HistoryGraphEdge[] = isRoot ? [] : [{ fromCol: 0, toCol: 0, color: 0 }]
    addedRows.push({
      oid: commit.oid,
      row,
      col: 0,
      color: 0,
      isMerge,
      isRoot,
      isWip: false,
      passThrough: [],
      inEdges,
      outEdges,
      laneCount: 1,
    })
    prevWasWip = false
    hasOpenTail = !isRoot
  }

  const openLanes: HistoryGraphRail[] = hasOpenTail ? [{ col: 0, color: 0 }] : []
  return {
    ...prev,
    rows: prev.rows.length === 0 ? addedRows : prev.rows.concat(addedRows),
    maxLanes: 1,
    openLanes,
  }
}

/**
 * Purely extends an existing History graph layout with a newly appended page of topologically
 * ordered commits in O(commits.length) time without recomputing earlier rows.
 */
export function appendHistoryGraphLayout(
  prev: HistoryGraphLayoutState,
  commits: readonly HistoryGraphInputCommit[],
): HistoryGraphLayoutState {
  if (commits.length === 0) return prev
  if (prev.linear) return appendLinearLayout(prev, commits)

  const colorCount = prev.colorCount
  const overflowCol = prev.maxColumns !== null ? prev.maxColumns - 1 : -1
  const pinHead = prev.headOid !== null && (prev.maxColumns === null || prev.maxColumns > 1)
  const minFreeCol = pinHead ? 1 : 0
  const reserveColorZero = pinHead && colorCount > 1
  const slots: (ActiveLaneSlot | null)[] = prev.tailSlots.map((slot) =>
    slot === null
      ? null
      : { expectedOids: [...slot.expectedOids], color: slot.color, dashed: slot.dashed },
  )
  const expectedCols = new Map<string, number[]>()
  for (let col = 0; col < slots.length; col++) {
    const slot = slots[col]
    if (slot === null) continue
    for (const oid of slot.expectedOids) addExpected(expectedCols, oid, col)
  }

  const nextColor = { value: prev.nextColor }
  const startRow = prev.rows.length
  const includeWip = startRow === 0 && prev.wipParentOid !== null
  const work: Array<{ oid: string; parents: readonly string[]; isWip: boolean }> = []
  if (includeWip) {
    work.push({ oid: HISTORY_WIP_OID, parents: [prev.wipParentOid!], isWip: true })
  }
  for (const commit of commits) {
    work.push({ oid: commit.oid, parents: commit.parents, isWip: false })
  }

  const addedRows: HistoryGraphRow[] = new Array(work.length)
  let maxLanes = Math.max(1, prev.maxLanes)

  for (let offset = 0; offset < work.length; offset++) {
    const item = work[offset]!
    const row = startRow + offset
    const existingMatches = expectedCols.get(item.oid)
    const matchingCols = existingMatches ? [...existingMatches] : null
    const isPinnedHead = pinHead && (item.isWip || item.oid === prev.headOid)

    const inEdges: HistoryGraphEdge[] = []
    let commitCol: number
    let commitColor: number

    if (isPinnedHead) {
      commitCol = 0
      commitColor = 0
      if (matchingCols !== null) {
        for (const col of matchingCols) {
          const slot = slots[col]!
          inEdges.push({
            fromCol: col,
            toCol: 0,
            color: col === 0 ? 0 : slot.color,
            ...(slot.dashed ? { dashed: true } : {}),
          })
          removeSlotExpectation(slots, expectedCols, col, item.oid)
        }
      }
    } else if (matchingCols !== null && matchingCols.length > 0) {
      commitCol = matchingCols[0]!
      const primarySlot = slots[commitCol]!
      commitColor = primarySlot.color
      inEdges.push({
        fromCol: commitCol,
        toCol: commitCol,
        color: commitColor,
        ...(primarySlot.dashed ? { dashed: true } : {}),
      })
      removeSlotExpectation(slots, expectedCols, commitCol, item.oid)

      for (let i = 1; i < matchingCols.length; i++) {
        const extraCol = matchingCols[i]!
        const extraSlot = slots[extraCol]!
        inEdges.push({
          fromCol: extraCol,
          toCol: commitCol,
          color: extraSlot.color,
          ...(extraSlot.dashed ? { dashed: true } : {}),
        })
        removeSlotExpectation(slots, expectedCols, extraCol, item.oid)
      }
    } else {
      commitCol = findFreeColumn(slots, -1, overflowCol, minFreeCol)
      const activeAtCol = slots[commitCol] ?? null
      if (activeAtCol !== null) {
        // Overflow branch joining an already-active rightmost rail keeps that rail's color.
        commitColor = activeAtCol.color
      } else {
        commitColor = pickLaneColor(slots, commitCol, colorCount, nextColor, reserveColorZero)
      }
    }

    const passThrough: HistoryGraphRail[] = []
    for (let col = 0; col < slots.length; col++) {
      const slot = slots[col]
      if (slot === null) continue
      // Other lanes (and any remaining sibling branches sharing the rightmost overflow column)
      // pass straight through this row.
      passThrough.push({ col, color: slot.color, ...(slot.dashed ? { dashed: true } : {}) })
    }

    const uniqueParents = dedupeParents(item.parents)
    const outEdges: HistoryGraphEdge[] = []

    if (uniqueParents.length > 0) {
      const firstParent = uniqueParents[0]!
      const firstParentCols = expectedCols.get(firstParent)
      // Join an existing solid lane to the left so primary lines stay straight on the left.
      let leftExistingCol = -1
      if (!item.isWip && firstParentCols !== undefined) {
        for (const col of firstParentCols) {
          if (col < commitCol && !slots[col]?.dashed) {
            leftExistingCol = col
            break
          }
        }
      }

      if (leftExistingCol >= 0) {
        pushUniqueEdge(outEdges, {
          fromCol: commitCol,
          toCol: leftExistingCol,
          color: commitColor,
        })
      } else {
        const actualColor = addSlotExpectation(
          slots,
          expectedCols,
          commitCol,
          firstParent,
          commitColor,
          item.isWip,
        )
        pushUniqueEdge(outEdges, {
          fromCol: commitCol,
          toCol: commitCol,
          color: actualColor,
          ...(item.isWip ? { dashed: true } : {}),
        })
      }

      for (let p = 1; p < uniqueParents.length; p++) {
        const parentOid = uniqueParents[p]!
        const parentCols = expectedCols.get(parentOid)
        let existingCol = -1
        if (parentCols !== undefined) {
          for (const col of parentCols) {
            if (col !== commitCol && !slots[col]?.dashed) {
              existingCol = col
              break
            }
          }
        }

        if (existingCol >= 0) {
          pushUniqueEdge(outEdges, {
            fromCol: commitCol,
            toCol: existingCol,
            color: slots[existingCol]!.color,
          })
        } else {
          const targetCol = findFreeColumn(slots, commitCol, overflowCol, minFreeCol)
          const activeTarget = slots[targetCol] ?? null
          const branchColor =
            activeTarget !== null
              ? activeTarget.color
              : pickLaneColor(slots, targetCol, colorCount, nextColor, reserveColorZero)
          const actualColor = addSlotExpectation(
            slots,
            expectedCols,
            targetCol,
            parentOid,
            branchColor,
            false,
          )
          pushUniqueEdge(outEdges, {
            fromCol: commitCol,
            toCol: targetCol,
            color: actualColor,
          })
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
      oid: item.oid,
      row,
      col: commitCol,
      color: commitColor,
      isMerge: !item.isWip && item.parents.length > 1,
      isRoot: !item.isWip && item.parents.length === 0,
      isWip: item.isWip,
      passThrough,
      inEdges,
      outEdges,
      laneCount,
    }

    trimTrailingNulls(slots)
  }

  const openLanes: HistoryGraphRail[] = []
  for (let col = 0; col < slots.length; col++) {
    const slot = slots[col]
    if (slot !== null) {
      openLanes.push({ col, color: slot.color, ...(slot.dashed ? { dashed: true } : {}) })
    }
  }

  return {
    ...prev,
    rows: prev.rows.length === 0 ? addedRows : prev.rows.concat(addedRows),
    maxLanes,
    openLanes,
    tailSlots: slots,
    nextColor: nextColor.value,
  }
}

/** Computes a complete History graph layout in one pass. */
export function computeHistoryGraphLayout(
  commits: readonly HistoryGraphInputCommit[],
  options: HistoryGraphOptions = {},
): HistoryGraphLayoutState {
  const empty = createEmptyHistoryGraphLayout(options)
  if (commits.length === 0) return empty
  return appendHistoryGraphLayout(empty, commits)
}

/** Width and left center offset of the graph column in CSS pixels at 100% scale. */
export function historyGraphColumnMetrics(laneCount: number): {
  padLeft: number
  width: number
} {
  const lanes = Math.max(1, laneCount)
  if (lanes === 1) return { padLeft: 22, width: 44 }
  const padLeft = 18
  return {
    padLeft,
    width: padLeft + (lanes - 1) * HISTORY_GRAPH_LANE_SPACING + 16,
  }
}

export type HistoryGraphNodeKind = 'wip' | 'local' | 'remote' | 'merge'

export interface HistoryGraphSvgPath {
  colorIndex: number
  dashed: boolean
  d: string
}

export interface HistoryGraphSvgNode {
  oid: string
  cx: number
  cy: number
  colorIndex: number
  kind: HistoryGraphNodeKind
  isHead: boolean
}

export interface HistoryGraphViewportGeometry {
  height: number
  paths: readonly HistoryGraphSvgPath[]
  nodes: readonly HistoryGraphSvgNode[]
}

export interface BuildHistoryGraphGeometryInput {
  rows: readonly HistoryGraphRow[]
  /** Returns whether a commit OID is present on a remote (`false` draws a hollow dot). */
  isOnRemote: (oid: string) => boolean
  startIndex: number
  endIndex: number
  rowHeight: number
  laneSpacing: number
  padLeft: number
  headOid: string | null
  hasMore: boolean
  expandedRowIndex: number
  expandedHeight: number
}

interface VerticalSegment {
  col: number
  color: number
  dashed: boolean
  y1: number
  y2: number
}

function roundCoord(value: number): number {
  return Math.round(value * 100) / 100
}

/**
 * Builds batched SVG paths and node descriptors for a virtualized slice `[startIndex, endIndex)`
 * of History rows, accounting for any inline expanded commit panel so active rails continue
 * seamlessly past the details block.
 */
export function buildHistoryGraphGeometry(
  input: BuildHistoryGraphGeometryInput,
): HistoryGraphViewportGeometry {
  const {
    rows,
    isOnRemote,
    startIndex,
    endIndex,
    rowHeight,
    laneSpacing,
    padLeft,
    headOid,
    hasMore,
    expandedRowIndex,
    expandedHeight,
  } = input

  const clampedStart = Math.max(0, startIndex)
  const clampedEnd = Math.min(rows.length, Math.max(clampedStart, endIndex))
  const sliceCount = clampedEnd - clampedStart
  if (sliceCount === 0) return { height: 0, paths: [], nodes: [] }

  const rowTop = (index: number): number =>
    index * rowHeight + (expandedRowIndex >= 0 && index > expandedRowIndex ? expandedHeight : 0)
  const rowMid = (index: number): number => rowTop(index) + rowHeight / 2
  const xOf = (col: number): number => roundCoord(padLeft + col * laneSpacing)

  const sliceTop = rowTop(clampedStart)
  const sliceHeight = rowTop(clampedEnd) - sliceTop

  const bucketKey = (color: number, dashed: boolean): number =>
    historyLaneColorSlot(color) * 2 + (dashed ? 1 : 0)
  const bucketCount = HISTORY_GRAPH_LANE_COLOR_COUNT * 2
  const pathBuckets: string[][] = Array.from({ length: bucketCount }, () => [])
  const activeVertical = new Map<string, VerticalSegment>()

  const flushVertical = (seg: VerticalSegment): void => {
    const x = xOf(seg.col)
    pathBuckets[bucketKey(seg.color, seg.dashed)]!.push(
      `M${x} ${roundCoord(seg.y1)}V${roundCoord(seg.y2)}`,
    )
  }

  const pushVertical = (
    col: number,
    color: number,
    dashed: boolean,
    y1: number,
    y2: number,
  ): void => {
    if (y2 <= y1) return
    const key = `${col}:${color}:${dashed ? 1 : 0}`
    const prev = activeVertical.get(key)
    if (prev && Math.abs(prev.y2 - y1) < 0.01) {
      prev.y2 = y2
      return
    }
    if (prev) flushVertical(prev)
    activeVertical.set(key, { col, color, dashed, y1, y2 })
  }

  const pushCurve = (
    fromCol: number,
    toCol: number,
    color: number,
    dashed: boolean,
    y1: number,
    y2: number,
    atTop: boolean,
  ): void => {
    const x1 = xOf(fromCol)
    const x2 = xOf(toCol)
    const ry1 = roundCoord(y1)
    const ry2 = roundCoord(y2)
    const c = rowHeight * 0.62
    let d: string
    if (atTop) {
      const m = Math.min(y1 + rowHeight, y2)
      const rm = roundCoord(m)
      d = `M${x1} ${ry1}C${x1} ${roundCoord(y1 + c)} ${x2} ${roundCoord(m - c)} ${x2} ${rm}`
      if (y2 - m > 0.01) d += `V${ry2}`
    } else {
      const m = Math.max(y2 - rowHeight, y1)
      const rm = roundCoord(m)
      d = `M${x1} ${ry1}`
      if (m - y1 > 0.01) d += `V${rm}`
      d += `C${x1} ${roundCoord(m + c)} ${x2} ${roundCoord(y2 - c)} ${x2} ${ry2}`
    }
    pathBuckets[bucketKey(color, dashed)]!.push(d)
  }

  const gapStart = Math.max(0, clampedStart - 1)
  const gapEnd = Math.min(rows.length - 1, clampedEnd - 1)

  for (let r = gapStart; r <= gapEnd; r++) {
    const cur = rows[r]!
    const y1 = rowMid(r) - sliceTop

    if (r + 1 < rows.length) {
      const next = rows[r + 1]!
      const y2 = rowMid(r + 1) - sliceTop

      const curvingFromCols = new Set<number>()
      const nextContinuingCols = new Set<number>()
      for (const rail of next.passThrough) nextContinuingCols.add(rail.col)
      for (const edge of next.inEdges) {
        if (edge.fromCol !== edge.toCol) curvingFromCols.add(edge.fromCol)
        else nextContinuingCols.add(edge.fromCol)
      }

      const drawnStraightCols = new Set<string>()
      const emitStraight = (col: number, color: number, dashed: boolean): void => {
        const key = `${col}:${color}:${dashed ? 1 : 0}`
        if (drawnStraightCols.has(key)) return
        drawnStraightCols.add(key)
        pushVertical(col, color, dashed, y1, y2)
      }

      for (const edge of cur.outEdges) {
        const dashed = edge.dashed === true
        if (edge.fromCol !== edge.toCol) {
          pushCurve(edge.fromCol, edge.toCol, edge.color, dashed, y1, y2, true)
        } else if (!curvingFromCols.has(edge.fromCol) || nextContinuingCols.has(edge.fromCol)) {
          emitStraight(edge.fromCol, edge.color, dashed)
        }
      }

      for (const edge of next.inEdges) {
        if (edge.fromCol !== edge.toCol) {
          pushCurve(edge.fromCol, edge.toCol, edge.color, edge.dashed === true, y1, y2, false)
        }
      }

      for (const rail of cur.passThrough) {
        if (!curvingFromCols.has(rail.col) || nextContinuingCols.has(rail.col)) {
          emitStraight(rail.col, rail.color, rail.dashed === true)
        }
      }
    } else if (hasMore) {
      const y2 = rowTop(rows.length) - sliceTop
      const drawnStraightCols = new Set<string>()
      const emitStraight = (col: number, color: number, dashed: boolean): void => {
        const key = `${col}:${color}:${dashed ? 1 : 0}`
        if (drawnStraightCols.has(key)) return
        drawnStraightCols.add(key)
        pushVertical(col, color, dashed, y1, y2)
      }
      for (const edge of cur.outEdges) {
        const dashed = edge.dashed === true
        if (edge.fromCol !== edge.toCol) {
          pushCurve(edge.fromCol, edge.toCol, edge.color, dashed, y1, y2, true)
        } else {
          emitStraight(edge.fromCol, edge.color, dashed)
        }
      }
      for (const rail of cur.passThrough) {
        emitStraight(rail.col, rail.color, rail.dashed === true)
      }
    }
  }

  for (const seg of activeVertical.values()) flushVertical(seg)

  const paths: HistoryGraphSvgPath[] = []
  for (let colorIndex = 0; colorIndex < HISTORY_GRAPH_LANE_COLOR_COUNT; colorIndex++) {
    for (const dashed of [false, true]) {
      const segments = pathBuckets[bucketKey(colorIndex, dashed)]!
      if (segments.length > 0) {
        paths.push({ colorIndex, dashed, d: segments.join('') })
      }
    }
  }

  const nodes: HistoryGraphSvgNode[] = new Array(sliceCount)
  for (let i = 0; i < sliceCount; i++) {
    const row = rows[clampedStart + i]!
    const kind: HistoryGraphNodeKind = row.isWip
      ? 'wip'
      : row.isMerge
        ? 'merge'
        : isOnRemote(row.oid)
          ? 'remote'
          : 'local'
    nodes[i] = {
      oid: row.oid,
      cx: xOf(row.col),
      cy: roundCoord(rowMid(clampedStart + i) - sliceTop),
      colorIndex: historyLaneColorSlot(row.color),
      kind,
      isHead: !row.isWip && headOid !== null && row.oid === headOid,
    }
  }

  return { height: sliceHeight, paths, nodes }
}

export interface VisibleHistoryRef {
  key: string
  label: string
  title: string
  kind: BranchGraphRef['kind']
  current: boolean
}

export interface SelectHistoryRefsResult {
  visible: readonly VisibleHistoryRef[]
  overflowCount: number
  overflowTitle: string
}

function remoteShortLabel(ref: BranchGraphRef, remoteCount: number): string {
  if (remoteCount > 1) return ref.name
  if (ref.remote && ref.name.startsWith(`${ref.remote}/`)) {
    return ref.name.slice(ref.remote.length + 1)
  }
  const slash = ref.name.indexOf('/')
  return slash > 0 ? ref.name.slice(slash + 1) : ref.name
}

/**
 * Picks and formats the branch/tag labels shown on one History row:
 * - Hides the current branch's own label in `'branch'` scope (and detached HEAD there).
 * - Formats detached HEAD as the commit's short OID rather than raw `"HEAD"`.
 * - Omits remote refs already covered by a local branch; shows remote-only refs without the
 *   remote prefix when the repository has a single remote, or with it across multiple remotes.
 * - Keeps the current branch visible first when labels exceed `maxVisible`, folding the rest into
 *   `overflowCount`.
 */
export function selectVisibleHistoryRefs(
  refs: readonly BranchGraphRef[],
  options: {
    scope: HistoryScope
    shortOid: string
    remotes?: readonly string[]
    maxVisible?: number
  },
): SelectHistoryRefsResult {
  if (refs.length === 0) return { visible: [], overflowCount: 0, overflowTitle: '' }

  const { scope, shortOid, remotes, maxVisible = 2 } = options
  const localNames = new Set<string>()
  const seenRemotes = new Set<string>()
  for (const ref of refs) {
    if (ref.kind === 'local') localNames.add(ref.name)
    if (ref.kind === 'remote') {
      const remote = ref.remote ?? ref.name.split('/', 1)[0] ?? ''
      if (remote) seenRemotes.add(remote)
    }
  }
  const remoteCount =
    remotes !== undefined && remotes.length > 0 ? remotes.length : Math.max(1, seenRemotes.size)

  const filtered: VisibleHistoryRef[] = []
  for (const ref of refs) {
    if (scope === 'branch' && ref.current) continue
    if (ref.kind === 'remote') {
      if (ref.coveredByLocal) continue
      // Fallback for older hosts that do not send `coveredByLocal`: suppress same-commit match.
      if (ref.coveredByLocal === undefined && remoteCount <= 1) {
        const shortName = remoteShortLabel(ref, 1)
        if (localNames.has(shortName)) continue
      }
      filtered.push({
        key: `remote:${ref.name}`,
        label: remoteShortLabel(ref, remoteCount),
        title: ref.name,
        kind: 'remote',
        current: false,
      })
      continue
    }
    if (ref.kind === 'head') {
      filtered.push({
        key: `head:${shortOid}`,
        label: shortOid,
        title: shortOid,
        kind: 'head',
        current: true,
      })
      continue
    }
    filtered.push({
      key: `${ref.kind}:${ref.name}`,
      label: ref.name,
      title: ref.name,
      kind: ref.kind,
      current: ref.current,
    })
  }

  if (filtered.length === 0) return { visible: [], overflowCount: 0, overflowTitle: '' }

  // Ensure any current ref stays at the front when truncating.
  const limit = Math.max(1, maxVisible)
  if (filtered.length <= limit) {
    return { visible: filtered, overflowCount: 0, overflowTitle: '' }
  }
  const hasCurrent = filtered[0]!.current
  const keepCount = hasCurrent ? 1 : Math.min(limit, filtered.length)
  const visible = filtered.slice(0, keepCount)
  const hidden = filtered.slice(keepCount)
  return {
    visible,
    overflowCount: hidden.length,
    overflowTitle: hidden.map((item) => item.title).join(', '),
  }
}

/**
 * Updates `onRemote` in place across already-loaded commits after a push using the updated
 * `GitStatus`, without reloading the History list. Walks parents from newly pushed commits and
 * stops at commits already known to be on a remote. Returns the original array reference when
 * nothing changed.
 */
export function applyStatusRemoteState(
  commits: readonly BranchGraphCommit[],
  status: Pick<GitStatus, 'head' | 'upstream' | 'commits'>,
): readonly BranchGraphCommit[] {
  if (commits.length === 0) return commits

  const seeds: string[] = []
  if (status.head.oid && status.upstream !== null && status.upstream.ahead === 0) {
    seeds.push(status.head.oid)
  }
  for (const entry of status.commits) {
    if (entry.pushed) seeds.push(entry.oid)
  }
  if (seeds.length === 0) return commits

  const indexByOid = new Map<string, number>()
  for (let i = 0; i < commits.length; i++) {
    indexByOid.set(commits[i]!.oid, i)
  }

  const promoted = new Set<number>()
  const queue: string[] = []
  const visited = new Set<string>()

  for (const oid of seeds) {
    if (visited.has(oid)) continue
    visited.add(oid)
    const idx = indexByOid.get(oid)
    if (idx === undefined) continue
    if (commits[idx]!.onRemote === true) continue
    queue.push(oid)
  }

  while (queue.length > 0) {
    const oid = queue.pop()!
    const idx = indexByOid.get(oid)
    if (idx === undefined) continue
    const commit = commits[idx]!
    if (commit.onRemote === true) continue
    promoted.add(idx)
    for (const parent of commit.parents) {
      if (visited.has(parent)) continue
      visited.add(parent)
      const parentIdx = indexByOid.get(parent)
      if (parentIdx !== undefined && commits[parentIdx]!.onRemote !== true) {
        queue.push(parent)
      }
    }
  }

  if (promoted.size === 0) return commits

  return commits.map((commit, index) =>
    promoted.has(index) ? { ...commit, onRemote: true } : commit,
  )
}

/**
 * Returns the set of loaded commit OIDs reachable from `headOid` (including merged-in branches),
 * or `null` when `headOid` is absent or not yet among `commits`. Used in the All Branches view
 * so commits outside the current branch's ancestry read quieter.
 */
export function computeHeadAncestors(
  commits: readonly HistoryGraphInputCommit[],
  headOid: string | null,
): ReadonlySet<string> | null {
  if (!headOid || commits.length === 0) return null
  const byOid = new Map<string, readonly string[]>()
  for (const commit of commits) byOid.set(commit.oid, commit.parents)
  if (!byOid.has(headOid)) return null

  const reachable = new Set<string>([headOid])
  const stack: string[] = [headOid]
  while (stack.length > 0) {
    const oid = stack.pop()!
    const parents = byOid.get(oid)
    if (!parents) continue
    for (const parent of parents) {
      if (!reachable.has(parent) && byOid.has(parent)) {
        reachable.add(parent)
        stack.push(parent)
      }
    }
  }
  return reachable
}

/** Returns indices into `commits` matching a case-insensitive search query. */
export function matchHistoryCommits(
  commits: readonly BranchGraphCommit[],
  query: string,
): number[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const matches: number[] = []
  for (let i = 0; i < commits.length; i++) {
    const commit = commits[i]!
    if (
      commit.subject.toLowerCase().includes(needle) ||
      commit.authorName.toLowerCase().includes(needle) ||
      commit.authorEmail.toLowerCase().includes(needle) ||
      (commit.coAuthors?.some(
        (coAuthor) =>
          coAuthor.name.toLowerCase().includes(needle) ||
          coAuthor.email.toLowerCase().includes(needle),
      ) ??
        false) ||
      commit.shortOid.toLowerCase().includes(needle) ||
      commit.oid.toLowerCase().includes(needle) ||
      commit.refs.some((ref) => ref.name.toLowerCase().includes(needle))
    ) {
      matches.push(i)
    }
  }
  return matches
}
