// Where the flowchart draws a workflow: the steps in rows from the top, forward arrows going down and
// steps that run side by side in one row, arrows back on lanes beside the rows. Laid out from the
// Workflow's own order, since no graph layout library is part of the app. `sideways` turns a layout
// to run from the left instead.

import { isBackArrow, type Workflow, type TaskEnd } from './workflow'

/** Sizes the layout works in, across the rows (`nodeW`, `colGap`) and down them (the rest). */
export interface FlowMetrics {
  nodeW: number
  nodeH: number
  endSize: number
  colGap: number
  rowGap: number
  /** From the rows to the first lane, and between lanes. */
  laneStart: number
  laneGap: number
  /** Beyond the outermost lane, room for the labels that start at their lanes. */
  labelRoom: number
  /** Between arrows back that leave or enter one side of a step. */
  slot: number
  /** From a step's top or bottom to the first arrow back at its side. */
  inset: number
  /** From a step's side to an arrow back that leaves or enters it at its top or bottom. */
  bend: number
  pad: number
}

export type Point = [number, number]

export interface FlowRect {
  x: number
  y: number
  width: number
  height: number
}

export interface FlowLabelSize {
  width: number
  height: number
}

export interface FlowEdgeRef {
  id: string
  from: string
  to: string
  outcomes: string[]
  back: boolean
}

export interface FlowLayoutOptions {
  lengthOf?: (stepId: string) => number
  /** Measured or estimated label dimensions for an edge (back-arrows and skip-row lanes). */
  labelSizeOf?: (edge: FlowEdgeRef) => FlowLabelSize | null
  /** Minimum horizontal clearance between any node card and a lane's label (default 12). */
  labelCardGap?: number
  /** Minimum horizontal clearance between adjacent lane labels or lines (default 12). */
  labelGap?: number
}

export interface NodeBox {
  id: string
  x: number
  y: number
  row: number
  /** How far it runs down the rows: `nodeH`, or its row's longest step's when steps size apart. */
  length: number
}

export interface EndBox {
  end: TaskEnd
  x: number
  y: number
}

export interface FlowEdge {
  id: string
  from: string
  /** The outcomes it stands for; empty for a review sent back by the person. */
  outcomes: string[]
  /** A step's id, or `end:done` / `end:dropped`. */
  to: string
  back: boolean
  points: Point[]
  /** Where its label sits: centred on its lane or along the arrow. */
  label: Point
  /** Bounding box of the edge's rendered label when a label size was supplied; null otherwise. */
  labelBox: FlowRect | null
  align: 'center' | 'start' | 'end'
  /** Several arrows end at this point, which a dot marks. */
  join: boolean
}

export interface FlowLayout {
  width: number
  height: number
  nodes: NodeBox[]
  ends: EndBox[]
  edges: FlowEdge[]
}

const DEFAULT_LABEL_CARD_GAP = 12
const DEFAULT_LABEL_GAP = 12
const DEFAULT_SKIP_STEP = 6

const endKey = (end: TaskEnd) => `end:${end}`

/** Pure text-width fallback for environments without DOM measurement (SSR, tests, first pass). */
export function estimateFlowLabelSize(
  text: string,
  options?: { fontSize?: number; padX?: number; height?: number; maxWidth?: number },
): FlowLabelSize {
  const fontSize = options?.fontSize ?? 11
  const padX = options?.padX ?? 12
  const height = options?.height ?? 16
  const maxWidth = options?.maxWidth ?? 240
  let width = 0
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0
    if (
      (code >= 0x2e80 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe30 && code <= 0xfe4f) ||
      (code >= 0xff00 && code <= 0xffef) ||
      code > 0xffff
    ) {
      width += fontSize * 1.05
    } else if ("ilItfrj1.,:;|' ".includes(ch)) {
      width += fontSize * 0.38
    } else if ('WM@%mw'.includes(ch)) {
      width += fontSize * 0.85
    } else {
      width += fontSize * 0.58
    }
  }
  return {
    width: Math.min(maxWidth, Math.ceil(width + padX)),
    height,
  }
}

/** The row of each step: one below the lowest step an arrow forward comes from. */
function rowsOf(workflow: Workflow): Map<string, number> {
  const rows = new Map<string, number>()
  // Forward arrows only go to later steps, so one pass in order settles every row.
  workflow.steps.forEach((step, i) => {
    const from = workflow.steps
      .slice(0, i)
      .filter((s) =>
        s.outcomes.some((o) => !isBackArrow(workflow, s.id, o) && o.to.includes(step.id)),
      )
    const previous = i === 0 ? -1 : (rows.get(workflow.steps[i - 1]!.id) ?? 0)
    rows.set(
      step.id,
      from.length > 0 ? Math.max(...from.map((s) => rows.get(s.id)! + 1)) : previous + 1,
    )
  })
  return rows
}

/**
 * Lists every side-lane edge (back-arrows and skip-row forward arrows) with the exact edge ID
 * `layoutFlow` assigns, so callers can pre-measure their rendered label widths before layout.
 */
export function flowLaneEdges(workflow: Workflow): FlowEdgeRef[] {
  if (workflow.steps.length === 0) return []
  const rows = rowsOf(workflow)
  const rowCount = Math.max(...rows.values()) + 1
  const out: FlowEdgeRef[] = []

  for (const step of workflow.steps) {
    const fromRow = rows.get(step.id)!
    const ways: { key: string; names: string[]; targets: string[]; end: TaskEnd | null }[] = []
    for (const outcome of step.outcomes.filter((o) => !isBackArrow(workflow, step.id, o))) {
      const targets = outcome.end ? [endKey(outcome.end)] : outcome.to
      const key = targets.join('|')
      const way = ways.find((w) => w.key === key)
      if (way) way.names.push(outcome.name)
      else ways.push({ key, names: [outcome.name], targets, end: outcome.end })
    }
    const skipping = (way: (typeof ways)[number]) =>
      way.targets.some((to) => (rows.get(to) ?? rowCount) > fromRow + 1)
    ways.sort((a, b) => Number(skipping(b)) - Number(skipping(a)))
    for (const way of ways) {
      for (const to of way.targets) {
        const targetRow = way.end ? rowCount : (rows.get(to) ?? rowCount)
        if (targetRow <= fromRow + 1) continue
        out.push({
          id: `${step.id}/${way.key}/${to}`,
          from: step.id,
          to,
          outcomes: way.names,
          back: false,
        })
      }
    }
  }

  for (const step of workflow.steps) {
    for (const outcome of step.outcomes) {
      if (!isBackArrow(workflow, step.id, outcome)) continue
      for (const to of outcome.to) {
        out.push({
          id: `${step.id}/${outcome.name}/${to}/back`,
          from: step.id,
          to,
          outcomes: outcome.name ? [outcome.name] : [],
          back: true,
        })
      }
    }
    if (step.youReview) {
      out.push({
        id: `${step.id}//${step.id}/back`,
        from: step.id,
        to: step.id,
        outcomes: [],
        back: true,
      })
    }
  }

  return out
}

function validLabelSize(size: FlowLabelSize | null | undefined): FlowLabelSize | null {
  if (!size || !Number.isFinite(size.width) || !Number.isFinite(size.height)) return null
  if (size.width <= 0 || size.height <= 0) return null
  return size
}

function centeredBox(center: Point, size: FlowLabelSize | null): FlowRect | null {
  if (!size) return null
  return {
    x: center[0] - size.width / 2,
    y: center[1] - size.height / 2,
    width: size.width,
    height: size.height,
  }
}

interface LanePlacement {
  offsets: number[]
  sizes: (FlowLabelSize | null)[]
  room: number
}

/**
 * Places parallel side lanes outward from the node columns so each lane's label stays strictly
 * clear of every node card, any inner lane, and adjacent labels.
 */
function placeSideLanes(
  sizes: (FlowLabelSize | null)[],
  params: {
    laneStart: number
    laneGap: number
    labelRoom: number
    labelCardGap: number
    labelGap: number
    innerExtent: number
  },
): LanePlacement {
  if (sizes.length === 0) return { offsets: [], sizes: [], room: 0 }
  const { laneStart, laneGap, labelRoom, labelCardGap, labelGap, innerExtent } = params
  const offsets: number[] = []
  let hasMeasured = false
  for (let i = 0; i < sizes.length; i++) {
    const curr = sizes[i]!
    const currHalf = curr ? curr.width / 2 : 0
    if (curr) hasMeasured = true
    if (i === 0) {
      const fromCards = curr ? Math.max(laneStart, currHalf + labelCardGap) : laneStart
      const fromInner = innerExtent > 0 ? innerExtent + labelGap + currHalf : 0
      offsets.push(Math.max(fromCards, fromInner))
    } else {
      const prev = sizes[i - 1]!
      const prevHalf = prev ? prev.width / 2 : 0
      const labelStep = prev || curr ? prevHalf + currHalf + labelGap : 0
      offsets.push(offsets[i - 1]! + Math.max(laneGap, labelStep))
    }
  }
  const lastOffset = offsets[offsets.length - 1]!
  const lastSize = sizes[sizes.length - 1]!
  const lastHalf = lastSize ? lastSize.width / 2 : 0
  const room = hasMeasured
    ? Math.max(lastOffset + lastHalf + labelCardGap, lastOffset + laneGap / 2)
    : lastOffset + labelRoom
  return { offsets, sizes, room }
}

/**
 * Lays out the workflow; every coordinate is in the chart's own box, from its top left. With
 * `lengthOf`, each row runs as far down as its longest step needs instead of `nodeH`.
 */
export function layoutFlow(
  workflow: Workflow,
  m: FlowMetrics,
  options?: ((stepId: string) => number) | FlowLayoutOptions,
): FlowLayout {
  const opts: FlowLayoutOptions =
    typeof options === 'function' ? { lengthOf: options } : (options ?? {})
  const lengthOf = opts.lengthOf
  const labelSizeOf = opts.labelSizeOf
  const labelCardGap = opts.labelCardGap ?? DEFAULT_LABEL_CARD_GAP
  const labelGap = opts.labelGap ?? DEFAULT_LABEL_GAP
  const { nodeW: NODE_W, nodeH: NODE_H, endSize: END_SIZE, colGap: COL_GAP, rowGap: ROW_GAP } = m
  const {
    laneStart: LANE_START,
    laneGap: LANE_GAP,
    labelRoom: LABEL_ROOM,
    slot: SLOT,
    pad: PAD,
  } = m
  const rows = rowsOf(workflow)
  const rowCount = Math.max(...rows.values()) + 1
  const byRow: string[][] = Array.from({ length: rowCount }, () => [])
  for (const step of workflow.steps) byRow[rows.get(step.id)!]!.push(step.id)
  const ends: TaskEnd[] = (['dropped', 'done'] as const).filter((end) =>
    workflow.steps.some((s) => s.outcomes.some((o) => o.end === end)),
  )
  const widest = Math.max(...byRow.map((ids) => ids.length), ends.length)
  const rowsWidth = widest * NODE_W + (widest - 1) * COL_GAP

  // Collect forward ways up front so left-side skip-row lanes reserve exact width for their labels.
  const forwardWaysByStep = new Map<
    string,
    { key: string; names: string[]; targets: string[]; end: TaskEnd | null }[]
  >()
  const skipEdgeSizes = new Map<string, FlowLabelSize | null>()
  const skipEdgeOrder: string[] = []
  for (const step of workflow.steps) {
    const fromRow = rows.get(step.id)!
    const ways: { key: string; names: string[]; targets: string[]; end: TaskEnd | null }[] = []
    for (const outcome of step.outcomes.filter((o) => !isBackArrow(workflow, step.id, o))) {
      const targets = outcome.end ? [endKey(outcome.end)] : outcome.to
      const key = targets.join('|')
      const way = ways.find((w) => w.key === key)
      if (way) way.names.push(outcome.name)
      else ways.push({ key, names: [outcome.name], targets, end: outcome.end })
    }
    const skipping = (way: (typeof ways)[number]) =>
      way.targets.some((to) => (rows.get(to) ?? rowCount) > fromRow + 1)
    ways.sort((a, b) => Number(skipping(b)) - Number(skipping(a)))
    forwardWaysByStep.set(step.id, ways)
    for (const way of ways) {
      for (const to of way.targets) {
        const targetRow = way.end ? rowCount : (rows.get(to) ?? rowCount)
        if (targetRow <= fromRow + 1) continue
        const id = `${step.id}/${way.key}/${to}`
        const size = validLabelSize(
          labelSizeOf?.({ id, from: step.id, to, outcomes: way.names, back: false }),
        )
        skipEdgeSizes.set(id, size)
        skipEdgeOrder.push(id)
      }
    }
  }

  const skipOffsets = new Map<string, number>()
  let skipOuterExtent = 0
  let prevSkipOffset = 0
  let prevSkipSize: FlowLabelSize | null = null
  for (let i = 0; i < skipEdgeOrder.length; i++) {
    const id = skipEdgeOrder[i]!
    const size = skipEdgeSizes.get(id) ?? null
    const half = size ? size.width / 2 : 0
    let offset: number
    if (i === 0) {
      offset = size ? Math.max(LANE_START / 2, half + labelCardGap) : LANE_START / 2
    } else {
      const prevHalf = prevSkipSize ? prevSkipSize.width / 2 : 0
      const labelStep = prevSkipSize || size ? prevHalf + half + labelGap : 0
      offset = prevSkipOffset + Math.max(DEFAULT_SKIP_STEP, labelStep)
    }
    skipOffsets.set(id, offset)
    skipOuterExtent = Math.max(skipOuterExtent, offset + half)
    prevSkipOffset = offset
    prevSkipSize = size
  }

  // Arrows back, the shortest nearest the rows, each on its own lane at its side.
  const backs = workflow.steps.flatMap((s) =>
    s.outcomes
      .filter((o) => isBackArrow(workflow, s.id, o))
      .flatMap((o) => o.to.map((to) => ({ from: s.id, outcome: o.name, to }))),
  )
  for (const step of workflow.steps) {
    if (step.youReview) backs.push({ from: step.id, outcome: '', to: step.id })
  }
  const leftmost = (id: string) => {
    const row = byRow[rows.get(id)!]!
    return row.length > 1 && row[0] === id
  }
  const rightmost = (id: string) => {
    const row = byRow[rows.get(id)!]!
    return row[row.length - 1] === id
  }
  const sideOf = (back: { to: string }) => (leftmost(back.to) ? 'left' : 'right')
  const span = (back: { from: string; to: string }) => rows.get(back.from)! - rows.get(back.to)!
  const lanes = { left: [] as typeof backs, right: [] as typeof backs }
  for (const back of [...backs].sort((a, b) => span(a) - span(b))) lanes[sideOf(back)].push(back)

  const measureBack = (back: (typeof backs)[number]): FlowLabelSize | null => {
    const id = `${back.from}/${back.outcome}/${back.to}/back`
    const outcomes = back.outcome ? [back.outcome] : []
    return validLabelSize(labelSizeOf?.({ id, from: back.from, to: back.to, outcomes, back: true }))
  }

  const leftPlacement = placeSideLanes(lanes.left.map(measureBack), {
    laneStart: LANE_START,
    laneGap: LANE_GAP,
    labelRoom: LABEL_ROOM,
    labelCardGap,
    labelGap,
    innerExtent: skipOuterExtent,
  })
  const rightPlacement = placeSideLanes(lanes.right.map(measureBack), {
    laneStart: LANE_START,
    laneGap: LANE_GAP,
    labelRoom: LABEL_ROOM,
    labelCardGap,
    labelGap,
    innerExtent: 0,
  })

  // Arrows that skip rows forward go down a lane at the left.
  const defaultSkipRoom = (LANE_START * 5) / 6
  const skipRoom =
    skipOuterExtent > 0
      ? Math.max(defaultSkipRoom, skipOuterExtent + labelCardGap)
      : defaultSkipRoom
  const originX = PAD + Math.max(leftPlacement.room, skipRoom)
  const rowLength = byRow.map((ids) =>
    lengthOf ? Math.max(...ids.map((id) => lengthOf(id))) : NODE_H,
  )
  const rowTops = rowLength.reduce(
    (tops, length, i) => [...tops, tops[i]! + length + ROW_GAP],
    [PAD],
  )
  const rowY = (row: number) => rowTops[row]!
  const centred = (count: number, i: number, width: number) =>
    originX + (rowsWidth - (count * width + (count - 1) * COL_GAP)) / 2 + i * (width + COL_GAP)
  const nodes: NodeBox[] = byRow.flatMap((ids, row) =>
    ids.map((id, i) => ({
      id,
      row,
      x: centred(ids.length, i, NODE_W),
      y: rowY(row),
      length: rowLength[row]!,
    })),
  )
  const endTop = rowY(rowCount)
  const endBoxes: EndBox[] = ends.map((end, i) => ({
    end,
    x: centred(ends.length, i, NODE_W) + NODE_W / 2,
    y: endTop + END_SIZE / 2,
  }))
  const box = new Map(nodes.map((n) => [n.id, n]))
  const right = originX + rowsWidth

  const edges: FlowEdge[] = []
  const incoming = new Map<string, number>()
  const arrivals = new Map<FlowEdge, Point>()
  // Forward arrows: the outcomes of a step that lead to the same steps share one arrow, and each
  // arrow leaves the step's bottom at its own point. With one way on, its label sits under the
  // step; with several, by where each arrives, so they keep apart. An arrow that skips rows or ends
  // in a join keeps its label under the step too, since where it arrives it shares its run with
  // other arrows, whose labels would sit on the same spot.
  for (const step of workflow.steps) {
    const from = box.get(step.id)!
    const ways = forwardWaysByStep.get(step.id) ?? []
    ways.forEach((way, j) => {
      const exitX = from.x + (NODE_W * (j + 1)) / (ways.length + 1)
      const bottom = from.y + from.length
      const bus = bottom + ROW_GAP / 2 + (j - (ways.length - 1) / 2) * 8
      for (const to of way.targets) {
        const endBox = way.end ? endBoxes.find((e) => e.end === way.end) : undefined
        const target = box.get(to)
        const tx = endBox ? endBox.x : target!.x + NODE_W / 2
        const ty = endBox ? endBox.y - END_SIZE / 2 : target!.y
        const targetRow = endBox ? rowCount : target!.row
        const skips = targetRow > from.row + 1
        const id = `${step.id}/${way.key}/${to}`
        let points: Point[]
        let label: Point = [exitX, bottom + 14]
        let labelBox: FlowRect | null = null
        if (skips) {
          // Down the side, clear of the rows it passes and sized for any skip-lane label.
          const offset = skipOffsets.get(id) ?? LANE_START / 2 + j * DEFAULT_SKIP_STEP
          const lane = originX - offset
          const before = ty - ROW_GAP / 2
          points = [
            [exitX, bottom],
            [exitX, bus],
            [lane, bus],
            [lane, before],
            [tx, before],
            [tx, ty],
          ]
          const skipSize = skipEdgeSizes.get(id) ?? null
          if (skipSize) {
            label = [lane, (bus + before) / 2]
            labelBox = centeredBox(label, skipSize)
          }
        } else {
          points = [
            [exitX, bottom],
            [exitX, bus],
            [tx, bus],
            [tx, ty],
          ]
        }
        incoming.set(to, (incoming.get(to) ?? 0) + 1)
        const edge: FlowEdge = {
          id,
          from: step.id,
          outcomes: way.names,
          to,
          back: false,
          points,
          label,
          labelBox,
          align: 'center',
          join: false,
        }
        if (ways.length > 1 && !skips) arrivals.set(edge, [tx, ty - 14])
        edges.push(edge)
      }
    })
  }
  for (const edge of edges) {
    edge.join = (incoming.get(edge.to) ?? 0) > 1
    const arrival = arrivals.get(edge)
    if (arrival && !edge.join) edge.label = arrival
  }

  // Arrows back: out of the step's side, along its own lane, into the target's side, each leaving
  // and entering at a height of its own; the label sits centred on its vertical lane run.
  for (const side of ['left', 'right'] as const) {
    const placement = side === 'right' ? rightPlacement : leftPlacement
    const exits = new Map<string, number>()
    const entries = new Map<string, number>()
    lanes[side].forEach((back, i) => {
      const from = box.get(back.from)!
      const to = box.get(back.to)!
      const offset = placement.offsets[i]!
      const x = side === 'right' ? right + offset : originX - offset
      const dir = side === 'right' ? 1 : -1
      const open =
        side === 'right'
          ? rightmost
          : (id: string) => leftmost(id) || byRow[rows.get(id)!]!.length === 1
      const sideX = (n: NodeBox) => (side === 'right' ? n.x + NODE_W : n.x)
      const exit = exits.get(back.from) ?? 0
      const entry = entries.get(back.to) ?? 0
      exits.set(back.from, exit + 1)
      entries.set(back.to, entry + 1)
      const outY = from.y + from.length - m.inset - exit * SLOT
      const inY = to.y + m.inset + entry * SLOT
      const out: Point[] = open(back.from)
        ? [
            [sideX(from), outY],
            [x, outY],
          ]
        : [
            [sideX(from) - dir * (m.bend + exit * 12), from.y + from.length],
            [sideX(from) - dir * (m.bend + exit * 12), from.y + from.length + 12 + exit * 6],
            [x, from.y + from.length + 12 + exit * 6],
          ]
      const into: Point[] = open(back.to)
        ? [
            [x, inY],
            [sideX(to), inY],
          ]
        : [
            [x, to.y - 12 - entry * 6],
            [sideX(to) - dir * (m.bend + entry * 12), to.y - 12 - entry * 6],
            [sideX(to) - dir * (m.bend + entry * 12), to.y],
          ]
      const laneLabel: Point = [x, (out[out.length - 1]![1] + into[0]![1]) / 2]
      const labelSize = placement.sizes[i] ?? null
      edges.push({
        id: `${back.from}/${back.outcome}/${back.to}/back`,
        from: back.from,
        outcomes: back.outcome ? [back.outcome] : [],
        to: back.to,
        back: true,
        points: [...out, ...into],
        label: laneLabel,
        labelBox: centeredBox(laneLabel, labelSize),
        align: 'center',
        join: false,
      })
    })
  }

  return {
    width: right + rightPlacement.room + PAD,
    height: (ends.length ? endTop + END_SIZE + 22 : rowY(rowCount) - ROW_GAP) + PAD,
    nodes,
    ends: endBoxes,
    edges,
  }
}

/** Straight runs with rounded bends, as the tree lines of a thread's work are drawn. */
export function pathOf(points: Point[], radius = 8): string {
  let d = `M${points[0]![0]} ${points[0]![1]}`
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1]!
    const [x, y] = points[i]!
    const [nx, ny] = points[i + 1]!
    const k = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2)
    d += `L${x - Math.sign(x - px) * k} ${y - Math.sign(y - py) * k}Q${x} ${y} ${x + Math.sign(nx - x) * k} ${y + Math.sign(ny - y) * k}`
  }
  const [lx, ly] = points[points.length - 1]!
  return `${d}L${lx} ${ly}`
}

/** The arrowhead at a path's end, pointing the way its last run goes. */
export function headOf(points: Point[]): string {
  const [x, y] = points[points.length - 1]!
  const [px, py] = points[points.length - 2]!
  const dx = Math.sign(x - px)
  const dy = Math.sign(y - py)
  return dx
    ? `M${x - 5 * dx} ${y - 3.5}L${x} ${y}L${x - 5 * dx} ${y + 3.5}`
    : `M${x - 3.5} ${y - 5 * dy}L${x} ${y}L${x + 3.5} ${y - 5 * dy}`
}

/** A layout turned to run from the left: rows become columns and the lanes run above and below. */
export function sideways(layout: FlowLayout): FlowLayout {
  const turn = ([x, y]: Point): Point => [y, x]
  return {
    width: layout.height,
    height: layout.width,
    nodes: layout.nodes.map((n) => ({ ...n, x: n.y, y: n.x })),
    ends: layout.ends.map((e) => ({ ...e, x: e.y, y: e.x })),
    edges: layout.edges.map((e) => ({
      ...e,
      points: e.points.map(turn),
      label: turn(e.label),
      labelBox: e.labelBox
        ? {
            x: e.labelBox.y,
            y: e.labelBox.x,
            width: e.labelBox.height,
            height: e.labelBox.width,
          }
        : null,
    })),
  }
}

/**
 * Where a lane's label sits: prefers the arrow's interior vertical lane run (so wide horizontal
 * entry/exit runs on outer lanes never pull the label off its lane), else the longest run.
 */
export function laneMiddle(points: Point[]): Point {
  let bestVertical: [Point, Point] | null = null
  let bestVerticalLen = -1
  for (let i = 1; i < points.length - 2; i++) {
    const a = points[i]!
    const b = points[i + 1]!
    if (a[0] === b[0]) {
      const len = Math.abs(b[1] - a[1])
      if (len > bestVerticalLen) {
        bestVertical = [a, b]
        bestVerticalLen = len
      }
    }
  }
  if (bestVertical) {
    return [
      (bestVertical[0][0] + bestVertical[1][0]) / 2,
      (bestVertical[0][1] + bestVertical[1][1]) / 2,
    ]
  }
  let best: [Point, Point] = [points[0]!, points[1]!]
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i]!
    const b = points[i + 1]!
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    if (length > Math.hypot(best[1][0] - best[0][0], best[1][1] - best[0][1])) best = [a, b]
  }
  return [(best[0][0] + best[1][0]) / 2, (best[0][1] + best[1][1]) / 2]
}

/** An arrow into a join stops short of its dot, which sits where the arrows meet. */
export function intoJoin(points: Point[]): { points: Point[]; dot: Point } {
  const last = points.at(-1)!
  const before = points.at(-2)!
  const dx = Math.sign(last[0] - before[0])
  const dy = Math.sign(last[1] - before[1])
  return {
    points: [...points.slice(0, -1), [last[0] - dx * 7, last[1] - dy * 7]],
    dot: [last[0] - dx * 4, last[1] - dy * 4],
  }
}
