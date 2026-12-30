// Pure flowchart layout model for Overview rows, Workflows filter cards, and the detail pane.
// Reuses `src/shared/flow-layout.ts` directly without introducing a second graph layout algorithm.

import {
  estimateFlowLabelSize,
  headOf,
  intoJoin,
  layoutFlow,
  pathOf,
  sideways,
  type FlowEdge,
  type FlowEdgeRef,
  type FlowLabelSize,
  type FlowMetrics,
  type FlowRect,
  type Point,
} from './flow-layout'
import {
  DEFAULT_SEND_BACK_LIMIT,
  isBackArrow,
  outcomeName,
  stepName,
  WORKFLOW_FORMAT,
  type StepState,
  type TaskEnd,
  type TaskStatus,
  type TaskStepSummary,
  type TaskSummary,
  type TaskSummaryEdge,
  type TaskView,
  type Workflow,
  type WorkflowOutcome,
  type WorkflowStep,
} from './workflow'

export type OverviewFlowMode = 'compact' | 'expanded' | 'vertical'

/** Visual state of one step box in the Overview flowchart. */
export type OverviewFlowStepState = 'done' | 'now' | 'wait' | 'error' | 'cut' | 'todo'

export interface OverviewFlowLabels {
  /** Short badge text shown inside a waiting step in compact/expanded modes (e.g. "Waiting"). */
  wait: string
  /** Round label for compact/expanded nodes when rounds > 1 (e.g. "Round 2"). */
  round: (n: number) => string
  /** Short round badge for vertical nodes when rounds > 1 (e.g. "R2"). */
  shortRound: (n: number) => string
}

export interface OverviewFlowNode {
  id: string
  index: number
  step: TaskStepSummary
  label: string
  state: OverviewFlowStepState
  x: number
  y: number
  width: number
  height: number
  /** Compact mode: shrunk to a small circle/icon dot when horizontal room is tight. */
  tiny: boolean
  /** Vertical mode: true when the box is wide enough for its trailing agent/review icon. */
  showIcon: boolean
  /** True when this step requires human review (`mode === 'review'`). */
  review: boolean
}

export interface OverviewFlowLine {
  id: string
  path: string
  head: string | null
  joinDot: Point | null
  went: boolean
  back: boolean
  droppedEnd: boolean
}

export interface OverviewFlowEdgeLabel {
  id: string
  text: string
  went: boolean
  x: number
  y: number
  width: number
}

export interface OverviewFlowEnd {
  end: TaskEnd
  x: number
  y: number
  size: number
}

export interface OverviewFlowGraphLayout {
  kind: 'graph'
  /** Resolved rendering mode (`expanded` automatically degrades to `compact` when wider than room). */
  mode: OverviewFlowMode
  width: number
  height: number
  viewBox: string
  /** Minimum 0.72 zoom for vertical charts; 1 for horizontal charts. */
  zoom: number
  /** Largest number of steps sharing one parallel rank. */
  maxParallel: number
  nodes: OverviewFlowNode[]
  lines: OverviewFlowLine[]
  labels: OverviewFlowEdgeLabel[]
  ends: OverviewFlowEnd[]
}

export interface OverviewFlowLinearStep {
  id: string
  index: number
  step: TaskStepSummary
  label: string
  state: OverviewFlowStepState
  tiny: boolean
  review: boolean
}

export interface OverviewFlowLinearLayout {
  kind: 'linear'
  mode: OverviewFlowMode
  steps: OverviewFlowLinearStep[]
}

export type OverviewFlowLayout = OverviewFlowGraphLayout | OverviewFlowLinearLayout

const MIN_VERTICAL_ZOOM = 0.72

const COMPACT_METRICS: FlowMetrics = {
  nodeW: 24,
  nodeH: 0,
  endSize: 0,
  colGap: 5,
  rowGap: 24,
  laneStart: 9,
  laneGap: 8,
  labelRoom: 4,
  slot: 5,
  inset: 9,
  bend: 9,
  pad: 2,
}

const EXPANDED_METRICS: FlowMetrics = {
  nodeW: 46,
  nodeH: 116,
  endSize: 0,
  colGap: 8,
  rowGap: 28,
  laneStart: 14,
  laneGap: 12,
  labelRoom: 8,
  slot: 9,
  inset: 26,
  bend: 14,
  pad: 2,
}

const VERTICAL_METRICS: FlowMetrics = {
  nodeW: 196,
  nodeH: 30,
  endSize: 18,
  colGap: 8,
  rowGap: 19,
  laneStart: 14,
  laneGap: 12,
  labelRoom: 6,
  slot: 9,
  inset: 11,
  bend: 12,
  pad: 2,
}

/** Whether a step summary reflects at least one started round (used to distinguish stopped vs unreached). */
export function wasWorkflowStepStarted(
  step: Pick<TaskStepSummary, 'rounds' | 'startedAt' | 'sessionId'>,
): boolean {
  return step.rounds > 0 || step.startedAt !== null || step.sessionId !== null
}

/** Maps a host `StepState` + `TaskStatus` into the visual state used by Overview flowcharts. */
export function overviewFlowStepState(
  state: StepState,
  taskStatus: TaskStatus,
  step?: Pick<TaskStepSummary, 'rounds' | 'startedAt' | 'sessionId'>,
): OverviewFlowStepState {
  if (taskStatus === 'cancelled') {
    if (state === 'running' || state === 'needs_you' || state === 'waiting') return 'cut'
    if (state === 'not_reached' && step !== undefined && wasWorkflowStepStarted(step)) return 'cut'
  }
  switch (state) {
    case 'done':
      return 'done'
    case 'running':
      return 'now'
    case 'needs_you':
      return 'wait'
    case 'error':
      return 'error'
    case 'waiting':
    case 'not_reached':
      return 'todo'
  }
}

const CJK_CHAR = /[\u3400-\u9FFF\uF900-\uFAFF]/
const ASCII_ALNUM = /[A-Za-z0-9]/
const CJK_SLOT_RE = /\uE000(\d+)\uE001/g

function needsCjkLatinSpace(left: string, right: string): boolean {
  if (!left || !right) return false
  return (
    (CJK_CHAR.test(left) && ASCII_ALNUM.test(right)) ||
    (ASCII_ALNUM.test(left) && CJK_CHAR.test(right))
  )
}

/**
 * Formats a localized template by inserting a single space ONLY at the boundary between
 * surrounding Chinese template copy and each inserted value — never altering a single character
 * inside inserted commands, file paths, agent questions, step names, Bot names, or agent names.
 */
export function formatCjkBoundaries(render: (slot: (value: string) => string) => string): string {
  const values: string[] = []
  const rendered = render((value) => {
    const idx = values.length
    values.push(value)
    return `\uE000${idx}\uE001`
  })
  if (values.length === 0) return rendered

  let out = ''
  let lastIndex = 0
  CJK_SLOT_RE.lastIndex = 0
  for (let match = CJK_SLOT_RE.exec(rendered); match !== null; match = CJK_SLOT_RE.exec(rendered)) {
    const start = match.index
    const end = start + match[0].length
    const idx = Number(match[1])
    const value = values[idx] ?? ''
    out += rendered.slice(lastIndex, start)
    if (value.length > 0) {
      const prevChar = out.length > 0 ? out[out.length - 1]! : ''
      if (needsCjkLatinSpace(prevChar, value[0]!)) {
        out += ' '
      }
      out += value
      const nextChar = end < rendered.length ? rendered[end]! : ''
      if (nextChar !== '\uE000' && needsCjkLatinSpace(value[value.length - 1]!, nextChar)) {
        out += ' '
      }
    }
    lastIndex = end
  }
  out += rendered.slice(lastIndex)
  return out
}

/** Display label of one summary step (localized name when present, else raw name). */
export function summaryStepLabel(step: Pick<TaskStepSummary, 'name' | 'displayName'>): string {
  return step.displayName?.trim() || step.name
}

/**
 * Derives `TaskSummaryEdge[]` from a full `TaskView` when an older host omitted `TaskSummary.edges`.
 * Used only inside the detail pane after `tasks.get` has resolved.
 */
export function taskViewToSummaryEdges(view: TaskView, locale?: string): TaskSummaryEdge[] {
  if (view.edges !== undefined) return view.edges
  const arrowCounts = new Map<string, number>()
  for (const arrow of view.arrows) {
    if (!arrow.outcome) continue
    arrowCounts.set(`${arrow.from}\0${arrow.outcome}`, arrow.taken)
  }
  const out: TaskSummaryEdge[] = []
  for (const step of view.workflow.steps) {
    for (const outcome of step.outcomes) {
      const back = isBackArrow(view.workflow, step.id, outcome)
      const taken = arrowCounts.get(`${step.id}\0${outcome.name}`) ?? 0
      const label = outcomeName(view.workflow, step.id, outcome.name, locale)
      out.push({
        from: step.id,
        outcome: outcome.name,
        ...(label !== outcome.name ? { label } : {}),
        to: [...outcome.to],
        ...(outcome.end ? { end: outcome.end } : {}),
        back,
        taken,
        ...(back ? { limit: outcome.limit ?? view.workflow.sendBackLimit } : {}),
      })
    }
  }
  return out
}

/** Localized `TaskStepSummary[]` enriched with `displayName` from `TaskView.workflow` on older hosts. */
export function taskViewSummarySteps(view: TaskView, locale?: string): TaskStepSummary[] {
  return view.steps.map((step) => {
    if (step.displayName) return step
    const localized = stepName(view.workflow, step.id, locale)
    return localized !== step.name ? { ...step, displayName: localized } : step
  })
}

function estimateTextWidth(text: string, px: number): number {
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
      width += px
    } else if ("ilItfrj1.,:;|' ".includes(ch)) {
      width += px * 0.38
    } else {
      width += px * 0.58
    }
  }
  return width
}

function compactSubtitle(
  state: OverviewFlowStepState,
  rounds: number,
  labels: OverviewFlowLabels,
): string {
  if (state === 'wait') return labels.wait
  if (rounds > 1) return labels.round(rounds)
  return ''
}

function compactNodeLength(
  label: string,
  state: OverviewFlowStepState,
  rounds: number,
  labels: OverviewFlowLabels,
): number {
  const iconRoom =
    state === 'done' ? 16 : state === 'now' ? 21 : state === 'cut' || state === 'error' ? 18 : 0
  const sub = compactSubtitle(state, rounds, labels)
  return Math.ceil(
    19 + iconRoom + estimateTextWidth(label, 12.5) + (sub ? 5 + estimateTextWidth(sub, 12) : 0),
  )
}

function verticalNodeWidthNeed(
  label: string,
  state: OverviewFlowStepState,
  rounds: number,
  includeTrailIcon: boolean,
  labels: OverviewFlowLabels,
): number {
  // 18px horizontal padding (9px each side) + leading glyph + 5px gap + bold 13px label
  // + optional R2 badge + optional trailing 13px agent/review icon + 5px gap.
  const leadW = state === 'todo' ? 0 : state === 'now' ? 21 : 18
  const nameW = estimateTextWidth(label, 13.5)
  const roundW = rounds > 1 ? 5 + estimateTextWidth(labels.shortRound(rounds), 11.5) : 0
  const trailW = includeTrailIcon ? 19 : 0
  return Math.ceil(20 + leadW + nameW + roundW + trailW)
}

interface PassThroughMeta {
  from: string
  to: string
  outcome: string
  went: boolean
}

interface ShapedFlow {
  workflow: Workflow
  rows: Map<string, number>
  passThroughs: Map<string, PassThroughMeta>
  edgeMeta: Map<string, TaskSummaryEdge>
  forkingSteps: Set<string>
}

function isEdgeBack(
  edge: TaskSummaryEdge,
  indexById: ReadonlyMap<string, number>,
  fromIndex: number,
): boolean {
  if (typeof edge.back === 'boolean') return edge.back
  return edge.to.some((target) => {
    const idx = indexById.get(target)
    return idx !== undefined && idx <= fromIndex
  })
}

function edgeWasTaken(
  edge: TaskSummaryEdge | undefined,
  fromState: OverviewFlowStepState | undefined,
  toState: OverviewFlowStepState | undefined,
  back: boolean,
  isEnd: boolean,
): boolean {
  if (!edge) return false
  if (back) return (edge.taken ?? 0) > 0
  if (isEnd) return (edge.taken ?? 0) > 0
  if (typeof edge.taken === 'number') {
    if (edge.taken > 0) return true
    // Older/partial snapshots may have taken=0 even after advancing; only trust taken when > 0.
    return false
  }
  return fromState === 'done' && toState !== undefined && toState !== 'todo'
}

/**
 * Shapes `TaskSummary.steps` and `TaskSummary.edges` into a `Workflow` accepted by `layoutFlow()`.
 * Inserts virtual pass-through nodes for asymmetric parallel branches so shorter branches run
 * straight beside longer sibling branches instead of detouring into an outer skip lane.
 */
function shapeSummaryFlow(
  steps: readonly TaskStepSummary[],
  edges: readonly TaskSummaryEdge[],
  sendBackLimit: number,
  stateById: ReadonlyMap<string, OverviewFlowStepState>,
  includeAllBackEdges: boolean,
  includeEnds: boolean,
): ShapedFlow {
  const indexById = new Map(steps.map((step, index) => [step.id, index]))
  const edgesByFrom = new Map<string, TaskSummaryEdge[]>()
  const edgeMeta = new Map<string, TaskSummaryEdge>()

  for (const rawEdge of edges) {
    if (!indexById.has(rawEdge.from)) continue
    const validTargets = rawEdge.to.filter((target) => indexById.has(target))
    const end = rawEdge.end ?? null
    if (validTargets.length === 0 && end === null) continue
    const edge: TaskSummaryEdge = { ...rawEdge, to: validTargets, end }
    const list = edgesByFrom.get(edge.from) ?? []
    list.push(edge)
    edgesByFrom.set(edge.from, list)
    edgeMeta.set(`${edge.from}\0${edge.outcome}`, edge)
  }

  // Forward ranks: each step sits one rank past the deepest forward predecessor.
  const rows = new Map<string, number>()
  steps.forEach((step, idx) => {
    let best = -1
    for (let p = 0; p < idx; p++) {
      const prev = steps[p]!
      const prevEdges = edgesByFrom.get(prev.id) ?? []
      const feeds = prevEdges.some((e) => !isEdgeBack(e, indexById, p) && e.to.includes(step.id))
      if (feeds) {
        best = Math.max(best, (rows.get(prev.id) ?? 0) + 1)
      }
    }
    rows.set(step.id, best >= 0 ? best : idx === 0 ? 0 : (rows.get(steps[idx - 1]!.id) ?? 0) + 1)
  })

  // Identify steps with multiple distinct forward outcomes (fork labels shown in expanded/vertical).
  const forkingSteps = new Set<string>()
  steps.forEach((step, idx) => {
    const forwardCount = (edgesByFrom.get(step.id) ?? []).filter(
      (e) => !isEdgeBack(e, indexById, idx),
    ).length
    if (forwardCount > 1) forkingSteps.add(step.id)
  })

  interface ShapedItem {
    id: string
    row: number
    from: string | undefined
    outcomes: WorkflowOutcome[]
  }

  const items: ShapedItem[] = []
  const passThroughs = new Map<string, PassThroughMeta>()
  let virtualSeq = 0

  steps.forEach((step, idx) => {
    const stepEdges = edgesByFrom.get(step.id) ?? []
    const forwardStepEdges = stepEdges.filter(
      (e) => !isEdgeBack(e, indexById, idx) && e.to.length > 0,
    )
    const outcomes: WorkflowOutcome[] = []

    for (const edge of stepEdges) {
      const back = isEdgeBack(edge, indexById, idx)
      if (edge.to.length === 0) {
        if (includeEnds && edge.end) {
          outcomes.push({ name: edge.outcome, to: [], end: edge.end, limit: null })
        }
        continue
      }
      if (back) {
        if (includeAllBackEdges || (edge.taken ?? 0) > 0) {
          outcomes.push({
            name: edge.outcome,
            to: [...edge.to],
            end: null,
            limit: edge.limit ?? null,
          })
        }
        continue
      }

      const targets = edge.to.map((targetId) => {
        // Keep genuine multi-way choice branches clear; only run straight pass-throughs for single-way chains.
        if (forwardStepEdges.length > 1) return targetId
        const fromRow = rows.get(step.id) ?? 0
        const targetRow = rows.get(targetId) ?? fromRow + 1
        if (targetRow <= fromRow + 1) return targetId
        const went = edgeWasTaken(
          edge,
          stateById.get(step.id),
          stateById.get(targetId),
          false,
          false,
        )
        let next = targetId
        for (let r = targetRow - 1; r > fromRow; r--) {
          const virtualId = `__kettu_pass_${++virtualSeq}__`
          passThroughs.set(virtualId, { from: step.id, to: targetId, outcome: edge.outcome, went })
          items.push({
            id: virtualId,
            row: r,
            from: step.id,
            outcomes: [{ name: '', to: [next], end: null, limit: null }],
          })
          next = virtualId
        }
        return next
      })
      outcomes.push({ name: edge.outcome, to: targets, end: null, limit: null })
    }

    let firstParent: string | undefined
    for (let p = 0; p < idx; p++) {
      const prev = steps[p]!
      const prevEdges = edgesByFrom.get(prev.id) ?? []
      if (prevEdges.some((e) => !isEdgeBack(e, indexById, p) && e.to.includes(step.id))) {
        firstParent = prev.id
        break
      }
    }
    items.push({ id: step.id, row: rows.get(step.id) ?? 0, from: firstParent, outcomes })
  })

  // Order items row-by-row keeping children aligned with their parent column to minimize crossings.
  const maxRow = Math.max(0, ...items.map((item) => item.row))
  const colById = new Map<string, number>()
  const shapedSteps: WorkflowStep[] = []

  for (let r = 0; r <= maxRow; r++) {
    const here = items
      .filter((item) => item.row === r)
      .map((item, k) => ({ item, score: (colById.get(item.from ?? '') ?? 0) * 100 + k }))
      .sort((a, b) => a.score - b.score)
      .map(({ item }) => item)

    here.forEach((item, col) => {
      colById.set(item.id, here.length > 1 ? col : 0)
      shapedSteps.push({
        id: item.id,
        name: item.id,
        prompt: '',
        by: 'agent',
        handIn: 'note',
        outcomes: item.outcomes,
        youReview: false,
        hint: null,
        reviewOf: [],
        tools: { mcp: [], skills: [] },
      })
    })
  }

  const workflow: Workflow = {
    format: WORKFLOW_FORMAT,
    name: '',
    description: '',
    locales: {},
    sendBackLimit,
    steps: shapedSteps,
  }

  return { workflow, rows, passThroughs, edgeMeta, forkingSteps }
}

/**
 * Builds the flowchart geometry for a workflow task in Overview.
 * - When `task.edges` is absent (older host), returns a non-guessed `linear` step sequence.
 * - Otherwise lays out the real graph through `src/shared/flow-layout.ts`.
 */
export function buildOverviewFlow(params: {
  steps: readonly TaskStepSummary[]
  edges: readonly TaskSummaryEdge[] | undefined
  sendBackLimit?: number
  taskStatus: TaskStatus
  mode: OverviewFlowMode
  availableWidth: number
  labels: OverviewFlowLabels
}): OverviewFlowLayout {
  const { steps, edges, taskStatus, mode, labels } = params
  const sendBackLimit = params.sendBackLimit ?? DEFAULT_SEND_BACK_LIMIT
  const room = Math.max(180, Math.floor(params.availableWidth))

  const stateById = new Map<string, OverviewFlowStepState>()
  const labelById = new Map<string, string>()
  const stepById = new Map<string, { step: TaskStepSummary; index: number }>()

  steps.forEach((step, index) => {
    stateById.set(step.id, overviewFlowStepState(step.state, taskStatus, step))
    labelById.set(step.id, summaryStepLabel(step))
    stepById.set(step.id, { step, index })
  })

  // Older host without `edges`: list steps in order without guessing any arrows.
  if (edges === undefined || steps.length === 0) {
    const small = new Set<string>()
    if (mode === 'compact' && steps.length > 0) {
      const gap = 8
      const measureLinear = () =>
        steps.reduce((acc, s, i) => {
          const w = small.has(s.id)
            ? 24
            : compactNodeLength(labelById.get(s.id)!, stateById.get(s.id)!, s.rounds, labels)
          return acc + w + (i > 0 ? gap : 0)
        }, 0)
      for (const want of ['done', 'todo'] as const) {
        const order = want === 'done' ? steps : [...steps].reverse()
        for (const s of order) {
          if (measureLinear() <= room) break
          if (stateById.get(s.id) === want) small.add(s.id)
        }
      }
    }
    return {
      kind: 'linear',
      mode: mode === 'expanded' ? 'compact' : mode,
      steps: steps.map((step, index) => ({
        id: step.id,
        index,
        step,
        label: labelById.get(step.id)!,
        state: stateById.get(step.id)!,
        tiny: small.has(step.id),
        review: step.mode === 'review',
      })),
    }
  }

  const flat = mode !== 'vertical'
  const shaped = shapeSummaryFlow(
    steps,
    edges,
    sendBackLimit,
    stateById,
    mode !== 'compact',
    mode === 'vertical',
  )

  const rankCounts = new Map<number, number>()
  for (const r of shaped.rows.values()) {
    rankCounts.set(r, (rankCounts.get(r) ?? 0) + 1)
  }
  const maxParallel = Math.max(1, ...rankCounts.values())

  const hasVerticalTrailIcon = (step: TaskStepSummary, state: OverviewFlowStepState): boolean =>
    state === 'todo' ? step.mode === 'review' : maxParallel <= 3 && Boolean(step.agentId)

  const verticalBaseW =
    maxParallel > 4
      ? 76
      : maxParallel > 3
        ? 84
        : maxParallel > 2
          ? 104
          : maxParallel > 1
            ? 142
            : 196

  const verticalMaxNeedWithIcon =
    mode === 'vertical'
      ? Math.min(
          220,
          Math.max(
            verticalBaseW,
            ...steps.map((s) => {
              const st = stateById.get(s.id)!
              return verticalNodeWidthNeed(
                labelById.get(s.id)!,
                st,
                s.rounds,
                hasVerticalTrailIcon(s, st),
                labels,
              )
            }),
          ),
        )
      : verticalBaseW

  const verticalMaxNeedNoIcon =
    mode === 'vertical'
      ? Math.min(
          220,
          Math.max(
            maxParallel > 4 ? 72 : maxParallel > 3 ? 84 : 96,
            ...steps.map((s) => {
              const st = stateById.get(s.id)!
              return verticalNodeWidthNeed(labelById.get(s.id)!, st, s.rounds, false, labels)
            }),
          ),
        )
      : verticalBaseW

  const metrics: FlowMetrics =
    mode === 'compact'
      ? { ...COMPACT_METRICS, ...(room < 600 ? { rowGap: 15 } : {}) }
      : mode === 'expanded'
        ? { ...EXPANDED_METRICS }
        : {
            ...VERTICAL_METRICS,
            // Start wide enough for step labels + round badges + trailing icons; if 3+ parallel
            // columns exceed the pane width, shrink cleanly below (dropping icons before truncating).
            nodeW: verticalMaxNeedWithIcon,
          }

  const edgeWord = (edgeRef: Pick<FlowEdgeRef, 'from' | 'outcomes' | 'back'>): string => {
    if (mode === 'compact') return ''
    if (!stepById.has(edgeRef.from)) return ''
    if (!edgeRef.back && !shaped.forkingSteps.has(edgeRef.from)) return ''
    const parts: string[] = []
    for (const outcome of edgeRef.outcomes) {
      const meta = shaped.edgeMeta.get(`${edgeRef.from}\0${outcome}`)
      const base = meta?.label?.trim() || outcome
      if (!base) continue
      if (edgeRef.back && (meta?.taken ?? 0) > 0) {
        const limit = meta?.limit ?? sendBackLimit
        parts.push(`${base} ${meta!.taken}/${limit}`)
      } else {
        parts.push(base)
      }
    }
    return parts.join(' / ')
  }

  const labelSizeOf = (edgeRef: FlowEdgeRef): FlowLabelSize | null => {
    const text = edgeWord(edgeRef)
    if (!text) return null
    const estimated = estimateFlowLabelSize(text, {
      fontSize: 11,
      padX: 8,
      height: 14,
      maxWidth: 160,
    })
    return flat ? { width: estimated.height, height: estimated.width } : estimated
  }

  const small = new Set<string>()
  const runLayout = () => {
    const raw = layoutFlow(shaped.workflow, metrics, {
      lengthOf: flat
        ? (id) => {
            const entry = stepById.get(id)
            if (!entry) return 24
            if (small.has(id)) return 24
            if (mode === 'expanded') return 114
            return compactNodeLength(
              labelById.get(id)!,
              stateById.get(id)!,
              entry.step.rounds,
              labels,
            )
          }
        : undefined,
      labelSizeOf,
      labelCardGap: 5,
      labelGap: 5,
    })
    return flat ? sideways(raw) : raw
  }

  let layout = runLayout()

  // Vertical pane: when boxes widened for icons overflow `room`, narrow boxes smoothly so 3+
  // parallel columns stay legible (dropping trailing icons first, then truncating step names in CSS).
  if (mode === 'vertical' && layout.width > room) {
    const minNodeW = maxParallel > 4 ? 72 : maxParallel > 3 ? 84 : 96
    const overhead = Math.max(0, layout.width - metrics.nodeW * maxParallel)
    // Allow a gentle zoom (down to ~0.90) to preserve icons when almost fitting; otherwise drop
    // icons and fit cleanly within gentle zoom before falling back to CSS truncation.
    const maxWWithGentleZoom = Math.floor((room / 0.9 - overhead) / maxParallel)
    let nextW: number
    if (verticalMaxNeedWithIcon <= maxWWithGentleZoom) {
      nextW = verticalMaxNeedWithIcon
    } else if (verticalMaxNeedNoIcon <= maxWWithGentleZoom) {
      nextW = Math.max(minNodeW, verticalMaxNeedNoIcon)
    } else {
      nextW = Math.max(minNodeW, Math.min(verticalMaxNeedNoIcon, maxWWithGentleZoom))
    }
    if (nextW !== metrics.nodeW) {
      metrics.nodeW = nextW
      layout = runLayout()
    }
  }

  // Expanded horizontal chart in Workflows filter falls back to compact when it cannot fit cleanly.
  if (mode === 'expanded' && layout.width > room) {
    return buildOverviewFlow({
      steps,
      edges,
      sendBackLimit,
      taskStatus,
      mode: 'compact',
      availableWidth: room,
      labels,
    })
  }

  // Compact row strip: progressively shrink `done` (left-to-right), then `todo` (right-to-left).
  if (mode === 'compact') {
    for (const want of ['done', 'todo'] as const) {
      const order = want === 'done' ? steps : [...steps].reverse()
      for (const s of order) {
        if (layout.width <= room) break
        if (stateById.get(s.id) === want) {
          small.add(s.id)
          layout = runLayout()
        }
      }
    }
    if (layout.width > room && metrics.rowGap > 11) {
      metrics.rowGap = 11
      layout = runLayout()
    }
  }

  const boxOf = (node: { x: number; y: number; length: number }): FlowRect =>
    flat
      ? { x: node.x, y: node.y, width: node.length, height: metrics.nodeW }
      : { x: node.x, y: node.y, width: metrics.nodeW, height: node.length }

  const resolveEdgeWent = (edge: FlowEdge): boolean => {
    const passFrom = shaped.passThroughs.get(edge.from)
    if (passFrom) return passFrom.went
    const passTo = shaped.passThroughs.get(edge.to)
    if (passTo) return passTo.went
    const isEnd = edge.to.startsWith('end:')
    const fromState = stateById.get(edge.from)
    const toState = isEnd ? undefined : stateById.get(edge.to)
    return edge.outcomes.some((outcome) => {
      const meta = shaped.edgeMeta.get(`${edge.from}\0${outcome}`)
      return edgeWasTaken(meta, fromState, toState, edge.back, isEnd)
    })
  }

  const enrichedEdges = layout.edges.map((edge) => ({
    edge,
    went: resolveEdgeWent(edge),
    text: edgeWord(edge),
  }))

  const passLines: OverviewFlowLine[] = layout.nodes
    .filter((node) => shaped.passThroughs.has(node.id))
    .map((node) => {
      const meta = shaped.passThroughs.get(node.id)!
      const mid = metrics.nodeW / 2
      const points: Point[] = flat
        ? [
            [node.x, node.y + mid],
            [node.x + node.length, node.y + mid],
          ]
        : [
            [node.x + mid, node.y],
            [node.x + mid, node.y + node.length],
          ]
      return {
        id: `pass:${node.id}`,
        path: pathOf(points),
        head: null,
        joinDot: null,
        went: meta.went,
        back: false,
        droppedEnd: false,
      }
    })

  const realLayoutNodes = layout.nodes.filter((node) => stepById.has(node.id))

  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY
  const include = (x0: number, y0: number, x1: number, y1: number) => {
    if (x0 < minX) minX = x0
    if (y0 < minY) minY = y0
    if (x1 > maxX) maxX = x1
    if (y1 > maxY) maxY = y1
  }

  for (const node of realLayoutNodes) {
    const b = boxOf(node)
    include(b.x, b.y, b.x + b.width, b.y + b.height)
  }
  for (const { edge, text } of enrichedEdges) {
    for (const [px, py] of edge.points) include(px, py, px, py)
    if (text && edge.labelBox) {
      include(
        edge.labelBox.x,
        edge.labelBox.y,
        edge.labelBox.x + edge.labelBox.width,
        edge.labelBox.y + edge.labelBox.height,
      )
    }
  }
  if (mode === 'vertical') {
    const half = metrics.endSize / 2
    for (const end of layout.ends) {
      include(end.x - half, end.y - half, end.x + half, end.y + half)
    }
  }

  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 1
    maxY = 1
  }

  const padX = mode === 'vertical' ? 8 : 2
  const padY = mode === 'vertical' ? 4 : 2
  const x0 = Math.floor(minX) - padX
  const y0 = Math.floor(minY) - padY
  const width = Math.max(1, Math.ceil(maxX - x0 + padX))
  const height = Math.max(1, Math.ceil(maxY - y0 + padY))
  const cornerRadius = mode === 'compact' ? 6 : 8

  // Paint untaken edges first so taken edges draw cleanly on top at crossings.
  const sortedEdges = [...enrichedEdges].sort((a, b) => Number(a.went) - Number(b.went))
  const edgeLines: OverviewFlowLine[] = sortedEdges.map(({ edge, went }) => {
    const intoPass = shaped.passThroughs.has(edge.to)
    const joinInfo =
      edge.join && mode !== 'compact' && !intoPass && !edge.back ? intoJoin(edge.points) : null
    const pts = joinInfo ? joinInfo.points : edge.points
    const drawHead = !intoPass && !joinInfo && (mode !== 'compact' || edge.back)
    return {
      id: edge.id,
      path: pathOf(pts, cornerRadius),
      head: drawHead ? headOf(pts) : null,
      joinDot: joinInfo ? joinInfo.dot : null,
      went,
      back: edge.back,
      droppedEnd: edge.to === 'end:dropped',
    }
  })

  const edgeLabels: OverviewFlowEdgeLabel[] = enrichedEdges
    .filter((entry) => entry.text.length > 0 && entry.edge.labelBox !== null)
    .map(({ edge, went, text }) => ({
      id: edge.id,
      text,
      went,
      x: edge.labelBox!.x - x0,
      y: edge.labelBox!.y - y0,
      width: edge.labelBox!.width,
    }))

  const nodes: OverviewFlowNode[] = realLayoutNodes.map((node) => {
    const entry = stepById.get(node.id)!
    const b = boxOf(node)
    const label = labelById.get(node.id)!
    const state = stateById.get(node.id)!
    const showIcon =
      mode !== 'vertical'
        ? true
        : hasVerticalTrailIcon(entry.step, state) &&
          b.width >= verticalNodeWidthNeed(label, state, entry.step.rounds, true, labels)
    return {
      id: node.id,
      index: entry.index,
      step: entry.step,
      label,
      state,
      x: b.x - x0,
      y: b.y - y0,
      width: b.width,
      height: b.height,
      tiny: small.has(node.id),
      showIcon,
      review: entry.step.mode === 'review',
    }
  })

  const ends: OverviewFlowEnd[] =
    mode === 'vertical'
      ? layout.ends.map((end) => ({
          end: end.end,
          x: end.x - metrics.endSize / 2 - x0,
          y: end.y - metrics.endSize / 2 - y0,
          size: metrics.endSize,
        }))
      : []

  const zoom = mode === 'vertical' ? Math.max(MIN_VERTICAL_ZOOM, Math.min(1, room / width)) : 1

  return {
    kind: 'graph',
    mode,
    width,
    height,
    viewBox: `${x0} ${y0} ${width} ${height}`,
    zoom,
    maxParallel,
    nodes,
    lines: [...passLines, ...edgeLines],
    labels: edgeLabels,
    ends,
  }
}

/** Picks the default inspected step for a workflow: waiting/error first, then running, stopped, else last reached. */
export function defaultOverviewFlowStep(
  task: Pick<TaskSummary, 'steps' | 'status'>,
): string | null {
  if (task.steps.length === 0) return null
  const states = task.steps.map((step) => ({
    id: step.id,
    state: overviewFlowStepState(step.state, task.status, step),
  }))
  for (const target of ['wait', 'error', 'now', 'cut'] as const) {
    const found = states.find((item) => item.state === target)
    if (found) return found.id
  }
  const lastDone = [...states].reverse().find((item) => item.state === 'done')
  return lastDone?.id ?? task.steps[0]!.id
}
